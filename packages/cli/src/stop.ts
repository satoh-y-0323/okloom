/**
 * 緊急停止（decisions.md「M7 #227」）。人が 1 つの操作で、動いている Okloom の無人の作業（`okloom run`・`okloom retry`・
 * 自動マージ）を止め、再開するまで新しい作業を始めないようにする。
 *
 * 合図は 2 か所に置け、どちらか 1 つでもあれば止まる。
 * - 置き場所（GitHub・GitLab）：ラベル `okloom:stop` の付いた開いている Issue。ラベルを付けた人（タイムラインの LabeledEvent の実行者）に
 *   書き込み権限（write・admin）があるときだけ有効。権限のない人・bot・読めない人が付けたものは無視して警告を出す
 * - 手元：git の共通ディレクトリの下の `okloom/STOP`（JSON。止めた人・時刻・理由）。ランナーの機械に入れる人なら誰でも
 *
 * ランナーは決まった区切り（Issue の取り込み・setup・作業役・検証ゲート・評価役・PR の作成・自動マージの各巡と CI 待ち・
 * マージの直前）の前に合図を読む。動いている claude は途中で止めない。置き場所の合図を読めなければ（gh・glab の失敗など）、
 * 止まっているものとして扱う（安全側）。合図の中身（Issue の題名など）は記録と表示にだけ使い、LLM には渡さない。
 */

import { existsSync, readFileSync, rmSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { recordAuditEvent } from "./audit.ts";
import type { Output } from "./cli.ts";
import { type Forge, ForgeError, LABEL_STOP } from "./forge.ts";
import { openForge } from "./open-forge.ts";
import { mkdirPrivate } from "./private-dir.ts";
import { realRoot, writeJsonInside } from "./safe-write.ts";
import { TRUSTED_PERMISSIONS, userNameCheck } from "./trust.ts";
import { gitCommonDir, runGit } from "./worktree-guard.ts";

/** 止まっているときの `okloom run`・`okloom retry`・`okloom stop --status` の終了コード */
export const STOP_EXIT_CODE = 3;

/** 合図を読む区切り */
export const STOP_CHECKPOINTS = [
  /** Issue を取り込む前 */
  "pick",
  /** 作業役の前の setup の前 */
  "setup",
  /** 各回の作業役の前 */
  "worker",
  /** 検証ゲートの前 */
  "gate",
  /** 評価役の前 */
  "evaluator",
  /** 性能の比較の前（decisions.md「#306」） */
  "perf",
  /** ステージングへのデプロイの前（decisions.md「#311」） */
  "staging",
  /** 合格の後の指摘を聞く前（decisions.md「#487」） */
  "review_findings",
  /** push して PR を作る前 */
  "pull_request",
  /** 自動マージの各巡の前・CI を待つ間・マージの直前 */
  "merge",
] as const;
export type StopCheckpoint = (typeof STOP_CHECKPOINTS)[number];

export const CHECKPOINT_LABELS: Readonly<Record<StopCheckpoint, string>> = {
  pick: "Issue の取り込みの前",
  setup: "setup の前",
  worker: "作業役の前",
  gate: "検証ゲートの前",
  evaluator: "評価役の前",
  perf: "性能の比較の前",
  staging: "ステージングへのデプロイの前",
  review_findings: "合格の後の指摘を聞く前",
  pull_request: "PR の作成の前",
  merge: "自動マージ",
};

/**
 * 合図の出どころ。置き場所の合図は置き場所の種類（github・gitlab）、手元の停止のファイルは local。古い実行記録の
 * "github" はそのまま GitHub の合図として読む（decisions.md「M7 #267」）
 */
export const STOP_SOURCES = ["github", "gitlab", "local"] as const;
export type StopSource = (typeof STOP_SOURCES)[number];

/** 合図の出どころ・監査ログの停止と再開の scope の表示の名前 */
export const STOP_SOURCE_NAMES: Readonly<Record<StopSource, string>> = {
  github: "GitHub",
  gitlab: "GitLab",
  local: "手元",
};

/** 置き場所の合図の出どころ。GitLab は gitlab、ほか（kind のない口を含む）は github */
export function forgeStopSource(forge: Pick<Forge, "kind">): "github" | "gitlab" {
  return forge.kind === "gitlab" ? "gitlab" : "github";
}

/** 有効な停止の合図 1 つ */
export type StopSignal = {
  readonly source: StopSource;
  /** 止めた人（置き場所はユーザー名、手元は OS のユーザー名と git の user.name）。読めなければ null */
  readonly by: string | null;
  /** 止めた時刻（ISO 8601）。読めなければ null */
  readonly at: string | null;
  /** 理由（置き場所は Issue の題名、手元はファイルの reason）。合図を読めなかったときはその理由 */
  readonly reason: string | null;
  /** 置き場所の合図の Issue の URL。手元の合図は null */
  readonly issue: string | null;
};

/** 実行記録（run.json の stop）に残す、止まったときの記録 */
export type StopRecord = {
  /** 止まった区切り */
  readonly checkpoint: StopCheckpoint;
  /** ランナーが合図を見つけた時刻 */
  readonly detectedAt: string;
  /** 見つけた合図（1 つ以上） */
  readonly signals: readonly StopSignal[];
};

/** 合図を読んだ結果 */
export type StopState = {
  /** 有効な合図。空なら止まっていない */
  readonly signals: readonly StopSignal[];
  /** 無視した合図（権限のない人が付けたラベルなど）の説明 */
  readonly ignored: readonly string[];
};

/**
 * 手元の合図のファイル（`<git の共通ディレクトリ>/okloom/STOP`。実行記録の okloom/runs の隣）。worktree の中から
 * 読んでも同じ場所になる。records.ts を読み込むと型の循環になるので、ここで git に聞く
 */
export function stopFileOf(cwd: string): string {
  const common = gitCommonDir(cwd);
  if (common.status !== 0) throw new Error(`git の共通ディレクトリがわかりません（${cwd}）`);
  return join(common.stdout.trim(), "okloom", "STOP");
}

/** 手元の合図のファイルの中身 */
type LocalStopFile = {
  readonly by: string | null;
  readonly at: string;
  readonly reason: string | null;
};

/** 手元の合図を読む。ファイルがなければ null。読めない・形が違うファイルも合図とみなす（安全側） */
export function readLocalStop(file: string): StopSignal | null {
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
    return {
      source: "local",
      by: text(raw.by),
      at: text(raw.at),
      reason: text(raw.reason),
      issue: null,
    };
  } catch (error) {
    return {
      source: "local",
      by: null,
      at: null,
      reason: `停止のファイルを読めません（${file}）: ${error instanceof Error ? error.message : String(error)}`,
      issue: null,
    };
  }
}

/** 手元で止めた人：OS のユーザー名と、git の user.name（あれば） */
export function localStopper(cwd: string): string {
  let os = "";
  try {
    os = userInfo().username;
  } catch {
    // 読めなくても止める
  }
  const result = runGit(["config", "user.name"], {
    cwd,
  });
  const gitName = result.status === 0 ? result.stdout.trim() : "";
  const parts = [
    os === "" ? null : `OS のユーザー ${os}`,
    gitName === "" ? null : `git の user.name ${gitName}`,
  ];
  return parts.filter((p) => p !== null).join("・") || "不明";
}

/** 手元の合図を書く。すでにあれば上書きする（最後に止めた人と理由を残す） */
export function writeLocalStop(file: string, content: LocalStopFile): void {
  mkdirPrivate(dirname(file));
  // 置き場所（git の共通ディレクトリの下の okloom）を利用者が別の場所へのリンクにしていれば、それに従う
  writeJsonInside(realRoot(dirname(file)), basename(file), content);
}

/** 置き場所から読むもの（テストで差し替えられるように、口の一部だけ） */
export type StopReader = Pick<
  Forge,
  "kind" | "listOpenIssues" | "labelEvents" | "permissionOf" | "isUserName"
>;

/** 置き場所（GitHub・GitLab）の合図を読む。読めなければ ForgeError を投げる */
export function readForgeStop(forge: StopReader): StopState {
  const source = forgeStopSource(forge);
  const signals: StopSignal[] = [];
  const ignored: string[] = [];
  for (const issue of forge.listOpenIssues([LABEL_STOP])) {
    const last = forge.labelEvents(issue.number, LABEL_STOP).at(-1);
    const where = `Issue #${issue.number}（${issue.url}）`;
    if (last === undefined) {
      ignored.push(`${where}：${LABEL_STOP} を付けた人がわかりません`);
      continue;
    }
    const actor = last.actor;
    if (
      actor === null ||
      actor.type !== "User" ||
      actor.login === null ||
      !userNameCheck(forge)(actor.login)
    ) {
      ignored.push(
        `${where}：${LABEL_STOP} を付けたのが人のアカウントではありません（${actor?.type ?? "不明"} ${actor?.login ?? ""}）`.trimEnd(),
      );
      continue;
    }
    const permission = forge.permissionOf(actor.login);
    if (!TRUSTED_PERMISSIONS.has(permission)) {
      ignored.push(
        `${where}：${LABEL_STOP} を付けた ${actor.login} に書き込み権限がありません（${permission}）`,
      );
      continue;
    }
    signals.push({
      source,
      by: actor.login,
      at: last.createdAt,
      reason: issue.title,
      issue: issue.url,
    });
  }
  return { signals, ignored };
}

/** 手元と置き場所の合図を読む。置き場所を読めなければ、読めなかったことを合図とする（安全側） */
export function readStop(file: string, forge: StopReader | null): StopState {
  const local = readLocalStop(file);
  let remote: StopState = { signals: [], ignored: [] };
  if (forge !== null) {
    try {
      remote = readForgeStop(forge);
    } catch (error) {
      if (!(error instanceof ForgeError)) throw error;
      remote = {
        signals: [
          {
            source: forgeStopSource(forge),
            by: null,
            at: null,
            reason: `${STOP_SOURCE_NAMES[forgeStopSource(forge)]} の停止の合図を読めませんでした（止まっているものとして扱います）: ${error.message}`,
            issue: null,
          },
        ],
        ignored: [],
      };
    }
  }
  return {
    signals: [...(local === null ? [] : [local]), ...remote.signals],
    ignored: remote.ignored,
  };
}

/**
 * 見つけた合図のうち、置き場所の合図を読めなかっただけのもの（readStop が足す。Issue を持たない）を除く。残らなければ
 * null。止まるかどうかには使わない（読めなければ止まる）。マージの操作を送った後に、待つのをやめるかだけに使う（#467）
 */
export function confirmedStopOf(stop: StopRecord | null): StopRecord | null {
  const signals = (stop?.signals ?? []).filter((s) => s.source === "local" || s.issue !== null);
  return stop === null || signals.length === 0 ? null : { ...stop, signals };
}

/** 合図 1 つの説明（1 行） */
export function formatStopSignal(signal: StopSignal): string {
  const where =
    signal.source === "local"
      ? "手元の停止のファイル"
      : signal.issue === null
        ? STOP_SOURCE_NAMES[signal.source]
        : signal.issue;
  const who = signal.by === null ? "" : `・止めた人 ${signal.by}`;
  const when = signal.at === null ? "" : `・${signal.at}`;
  const why = signal.reason === null || signal.reason === "" ? "" : `・理由「${signal.reason}」`;
  return `${where}${who}${when}${why}`;
}

/** 止まったときの、run.json の reason に書く文 */
export function formatStopReason(stop: StopRecord): string {
  return `緊急停止の合図があったので、${CHECKPOINT_LABELS[stop.checkpoint]}で止めました（${stop.signals.map(formatStopSignal).join(" / ")}）`;
}

/** 止まった Issue のコメント。合図の Issue の題名や理由は書かない（外の人が書いた文を Okloom のコメントに写さない） */
export function formatStoppedIssueComment(input: {
  readonly runId: string;
  readonly branch: string;
  readonly stop: StopRecord;
}): string {
  const sources = input.stop.signals.map((signal) =>
    signal.source === "local"
      ? "- ランナーの機械の停止のファイル"
      : signal.issue === null
        ? `- ${STOP_SOURCE_NAMES[signal.source]} の停止の合図を読めなかった（止まっているものとして扱った）`
        : `- ${signal.issue}${signal.by === null ? "" : `（${signal.by}）`}`,
  );
  return [
    `Okloom は緊急停止の合図を見つけたので、${CHECKPOINT_LABELS[input.stop.checkpoint]}でこの Issue の作業を止めました（実行 ID \`${input.runId}\`）。`,
    "",
    "合図：",
    ...sources,
    "",
    `途中の作業は手元のブランチ \`${input.branch}\` と worktree に残しています（okloom clean で片付けられます）。\`okloom:in-progress\` を外したので、再開した（\`okloom resume\`）後の okloom run が、ベースの最新から取り込み直します。`,
  ].join("\n");
}

/** 自動マージを止めたときの PR のコメント */
export function formatStoppedPullRequestComment(input: {
  readonly runId: string;
  readonly stop: StopRecord;
}): string {
  return [
    `Okloom は緊急停止の合図を見つけたので、この PR の自動マージを止めました（実行 ID \`${input.runId}\`）。`,
    "",
    "再開しても、Okloom はこの PR を自動ではマージしません。中身を確かめて、人がマージするか閉じてください。",
  ].join("\n");
}

/** 区切りごとに合図を読み、止まっていれば記録を返す */
export type StopGuard = (checkpoint: StopCheckpoint) => StopRecord | null;

/** 実行中の区切りで使う StopGuard を作る。無視した合図は、同じものを 1 回だけ警告する */
export function createStopGuard(file: string, forge: StopReader, output: Output): StopGuard {
  const warned = new Set<string>();
  return (checkpoint) => {
    const state = readStop(file, forge);
    for (const line of state.ignored) {
      if (warned.has(line)) continue;
      warned.add(line);
      output.stderr(`okloom: 警告: 停止の合図を無視しました: ${line}\n`);
    }
    if (state.signals.length === 0) return null;
    return { checkpoint, detectedAt: new Date().toISOString(), signals: state.signals };
  };
}

function git(args: readonly string[], cwd: string): string | null {
  const result = runGit(args, { cwd });
  return result.status === 0 ? result.stdout.trim() : null;
}

export const STOP_HELP = `使い方: okloom stop [オプション]

Okloom の無人の作業（okloom run・okloom retry・自動マージ）を緊急停止する。動いている実行は次の区切り
（作業役・検証ゲート・評価役・PR の作成・自動マージの前）で止まり、途中の worktree・ブランチ・PR を残す。
再開するまで、okloom run は Issue を取り込まず、自動マージもしない（終了コード ${STOP_EXIT_CODE}）。再開は okloom resume。

既定では置き場所（GitHub・GitLab）に、ラベル ${LABEL_STOP} の付いた停止の Issue を作る（どの機械のランナーも止まる）。置き場所の画面で
開いている Issue に ${LABEL_STOP} を付けても同じ。合図が効くのは、ラベルを付けた人に書き込み権限があるときだけ。

終了コード: 0 = 止めた（--status なら、止まっていない）、${STOP_EXIT_CODE} = 止まっている（--status だけ）、1 = 失敗

オプション:
  --reason <text>  止める理由（停止の Issue の題名・手元のファイルに残す）
  --local          置き場所ではなく、この機械の停止のファイル（git の共通ディレクトリの下の okloom/STOP）に書く。
                   この機械のランナーだけが止まる。置き場所を使えないときにも効く
  --status         止めずに、いまの合図（と無視した合図）を表示する
  --repo <o/r>     停止の Issue を作る・読むリポジトリ（既定: origin から決める）
  -h, --help       この説明を表示する

手順は docs/emergency-stop.md。
`;

export const RESUME_HELP = `使い方: okloom resume [オプション]

緊急停止を解く。停止の Issue（ラベル ${LABEL_STOP} の付いた開いている Issue）にコメントしてラベルを外して閉じ、
この機械の停止のファイルを消す。止まった実行の Issue は、次の okloom run がベースの最新から取り込み直す。
自動マージを止めた PR は自動ではマージしない（人がマージするか閉じる）。

終了コード: 0 = 再開した、1 = 失敗（合図が残っている）

オプション:
  --local          この機械の停止のファイルだけを消す（置き場所の合図は残す）
  --repo <o/r>     停止の Issue のリポジトリ（既定: origin から決める）
  -h, --help       この説明を表示する
`;

/** `okloom stop` の入口。終了コードを返す */
export function stopCommand(
  args: readonly string[],
  output: Output,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
  now: () => Date = () => new Date(),
): number {
  let values: { reason?: string; local?: boolean; status?: boolean; repo?: string; help?: boolean };
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        reason: { type: "string" },
        local: { type: "boolean" },
        status: { type: "boolean" },
        repo: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    output.stderr(
      `okloom stop: ${error instanceof Error ? error.message : String(error)}\n\n${STOP_HELP}`,
    );
    return 1;
  }
  if (values.help === true) {
    output.stdout(STOP_HELP);
    return 0;
  }
  const repoRoot = git(["rev-parse", "--show-toplevel"], cwd);
  if (repoRoot === null) {
    output.stderr("okloom stop: git のリポジトリの中で動かしてください\n");
    return 1;
  }
  const file = stopFileOf(repoRoot);
  const forge = openForge({ cwd: repoRoot, repo: values.repo, env });
  if (values.status === true) {
    const state = readStop(file, values.local === true ? null : forge);
    for (const line of state.ignored) output.stdout(`無視した合図: ${line}\n`);
    if (state.signals.length === 0) {
      output.stdout("緊急停止の合図はありません（Okloom は動けます）\n");
      return 0;
    }
    output.stdout(
      `緊急停止中です:\n${state.signals.map((s) => `  - ${formatStopSignal(s)}\n`).join("")}`,
    );
    return STOP_EXIT_CODE;
  }
  const reason = values.reason?.trim() || null;
  if (values.local === true) {
    writeLocalStop(file, { by: localStopper(repoRoot), at: now().toISOString(), reason });
    recordAuditEvent(
      repoRoot,
      env,
      {
        type: "stop",
        runId: null,
        issue: null,
        pr: null,
        ghsa: null,
        data: { scope: "local", reason },
      },
      output,
      now(),
    );
    output.stdout(
      `この機械の Okloom を止めました（${file}）。動いている実行は次の区切りで止まります。再開は okloom resume --local\n`,
    );
    return 0;
  }
  try {
    forge.ensureLabels();
    const url = forge.createIssue({
      title: `Okloom の緊急停止${reason === null ? "" : `：${reason}`}`.slice(0, 200),
      body: [
        "Okloom の緊急停止の合図です（`okloom stop` が作りました）。",
        "",
        `この Issue が開いていて \`${LABEL_STOP}\` が付いている間、okloom run は Issue を取り込まず、自動マージもしません。動いている実行は次の区切りで止まります。`,
        "",
        "再開するには `okloom resume` を動かすか、この Issue を閉じてください。手順は docs/emergency-stop.md にあります。",
      ].join("\n"),
      labels: [LABEL_STOP],
    });
    recordAuditEvent(
      repoRoot,
      env,
      {
        type: "stop",
        runId: null,
        issue: null,
        pr: null,
        ghsa: null,
        data: { scope: forgeStopSource(forge), reason, url },
      },
      output,
      now(),
    );
    output.stdout(
      `Okloom を止めました（${url}）。動いている実行は次の区切りで止まります。再開は okloom resume\n`,
    );
    return 0;
  } catch (error) {
    if (!(error instanceof ForgeError)) throw error;
    output.stderr(
      `okloom stop: ${STOP_SOURCE_NAMES[forgeStopSource(forge)]} に停止の合図を置けませんでした: ${error.message}\nこの機械のランナーだけでも止めるなら okloom stop --local を使ってください\n`,
    );
    return 1;
  }
}

/** `okloom resume` の入口。終了コードを返す */
export function resumeCommand(
  args: readonly string[],
  output: Output,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): number {
  let values: { local?: boolean; repo?: string; help?: boolean };
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        local: { type: "boolean" },
        repo: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    output.stderr(
      `okloom resume: ${error instanceof Error ? error.message : String(error)}\n\n${RESUME_HELP}`,
    );
    return 1;
  }
  if (values.help === true) {
    output.stdout(RESUME_HELP);
    return 0;
  }
  const repoRoot = git(["rev-parse", "--show-toplevel"], cwd);
  if (repoRoot === null) {
    output.stderr("okloom resume: git のリポジトリの中で動かしてください\n");
    return 1;
  }
  const file = stopFileOf(repoRoot);
  if (existsSync(file)) {
    rmSync(file, { force: true });
    output.stdout(`この機械の停止のファイルを消しました（${file}）\n`);
    recordAuditEvent(
      repoRoot,
      env,
      { type: "resume", runId: null, issue: null, pr: null, ghsa: null, data: { scope: "local" } },
      output,
    );
  }
  if (values.local === true) return 0;
  const forge = openForge({ cwd: repoRoot, repo: values.repo, env });
  try {
    for (const issue of forge.listOpenIssues([LABEL_STOP])) {
      forge.comment(issue.number, "`okloom resume` で緊急停止を解きました。");
      forge.editLabels(issue.number, { remove: [LABEL_STOP] });
      forge.closeIssue(issue.number);
      output.stdout(`停止の Issue #${issue.number} を閉じました（${issue.url}）\n`);
      recordAuditEvent(
        repoRoot,
        env,
        {
          type: "resume",
          runId: null,
          issue: null,
          pr: null,
          ghsa: null,
          data: { scope: forgeStopSource(forge), url: issue.url },
        },
        output,
      );
    }
  } catch (error) {
    if (!(error instanceof ForgeError)) throw error;
    output.stderr(
      `okloom resume: ${STOP_SOURCE_NAMES[forgeStopSource(forge)]} の停止の合図を外せませんでした: ${error.message}\n`,
    );
    return 1;
  }
  output.stdout("Okloom を再開しました。次の okloom run から Issue を取り込みます\n");
  return 0;
}
