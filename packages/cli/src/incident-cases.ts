/**
 * `okloom incident-cases`：直した障害を評価セットの事例にする PR を作る（docs/decisions.md「M6 #203」、
 * docs/architecture.md 10 章・11 章⑤）。
 *
 * - 対象：`okloom run` の実行記録のうち、障害の Issue（run.json の incident）で、報告の項目（incident.fields）を残し、
 *   検証ゲートで再現テストを確かめ（試行のゲートの reproduction.confirmed）、PR が MERGED になったもの。自動マージも
 *   人のマージも同じに扱う。同じ Issue の実行が複数あれば、マージした PR の新しい実行を使う
 * - 事例：`.okloom/evals/incident-<Issue 番号>/`。base は作業役が始めたコミット（run.json の base.commit。修正の前）、
 *   expect は solved、tags は incident（eval.ts が障害の Issue の流れで解かせる）。issue.md は取り込んだ時点の報告の
 *   項目（答えで埋めたものを含む）。checks は、ベースで落ちたコマンド（gate.json の reproduction.baseFailure）が
 *   終了コード 0 で終わること。再現テストはマージのコミットの中身を `repro/` に `.txt` を付けて置き（プロジェクトの
 *   テストやリンターに拾われないように）、command の check の files で採点のときだけ結果のコミットに置く。作業役には
 *   見せない（files.json は使わない）
 * - 調査キットの中身は入れない：作り方として調査キットの出力（実行記録の investigation/）は読まない。そのうえで、
 *   出力の行（空白を除いて MIN_LEAK_LINE 文字以上で、Issue の本文にない行）が事例のファイルに 1 行でも含まれていれば
 *   事例を作らない（評価セットはリポジトリに残るため）
 * - 状態は外部の正本に置く：ベースのブランチにもう事例がある、または作業ブランチ（okloom/incident-case-<番号>）の
 *   PR が開いていれば作らない
 * - `okloom incident-cases` だけなら候補と計画を示す（GitHub と git は読むだけ）。`--run` で、origin のベースのブランチ
 *   から一時的な worktree に事例ごとの作業ブランチを作り、事例を書いて形を確かめ（eval-set.ts の parseEvalCase）、
 *   case.json だけをプロジェクトの整形のコマンドで整えてコミットし、push して `okloom:needs-review` の PR を作る。
 *   自動マージしない。手元の作業ツリーとブランチは変えない
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { baseBranchHint, resolveBaseBranch } from "./base-branch.ts";
import { formatRecordedBaseline, formatterCommands } from "./baseline-format.ts";
import type { Output } from "./cli.ts";
import { ConfigError, readConfigAtRef } from "./config.ts";
import {
  EVAL_CASE_FILE,
  EVAL_CASE_VERSION,
  EVAL_DIR,
  EVAL_ISSUE_FILE,
  type EvalCaseFile,
  type EvalCaseFixture,
  INCIDENT_CASE_TAG,
  parseEvalCase,
} from "./eval-set.ts";
import { type Forge, ForgeError, LABEL_NEEDS_REVIEW, type PullRequestReviewed } from "./forge.ts";
import { GATE_RESULT_FILE } from "./gate.ts";
import { INCIDENT_FIELDS, type IncidentFields } from "./incident.ts";
import { INVESTIGATION_DIR } from "./investigation.ts";
import { isLocalPullRequestUrl } from "./local-forge.ts";
import { openForge } from "./open-forge.ts";
import { inspectRepository, shellExecutor } from "./readiness.ts";
import { type LoadedRun, readRunRecords, runsDirOf } from "./records.ts";

const REMOTE = "origin";

/** 調査キットの中身が混ざったとみなす行の長さ（空白を除いた文字数）。短い行（括弧・空行・よくある語）は照合しない */
export const MIN_LEAK_LINE = 20;

/** 事例の再現テストを置くディレクトリ（事例のディレクトリから） */
export const REPRO_DIR = "repro";

export const INCIDENT_CASES_HELP = `使い方: okloom incident-cases [オプション]

直した障害を、評価セットの事例（${EVAL_DIR}/incident-<Issue 番号>/）にする PR を作る。人が確かめて
マージするまで、評価セットには入らない。

対象（okloom run の実行記録から集める）:
  障害の Issue の実行で、報告の項目を記録に残し、検証ゲートで再現テストを確かめ、PR がマージされたもの
  （自動マージも人のマージも同じ）。ベースのブランチにもう事例があるか、事例の PR が開いていれば飛ばす

事例の中身:
  base     修正の前のコミット（作業役が始めたコミット）
  issue.md 取り込んだ時点の報告の項目（足りない情報の質問への答えを含む）
  checks   再現テストを採点のときだけ結果のコミットに置き、ベースで落ちたコマンドが通ること
  tags     ${INCIDENT_CASE_TAG}（okloom eval が障害の Issue と同じ流れで解かせる）
  調査キットで集めた内容は入れない。調査キットの出力の行が事例のファイルに混ざっていれば作らない

okloom incident-cases        候補と、--run で何をするかの計画を示す（GitHub と git は読むだけ）
okloom incident-cases --run  origin のベースのブランチから、一時的な git worktree に事例ごとの作業ブランチ
                             okloom/incident-case-<Issue 番号> を作り、事例を書いてコミットし、push して PR を
                             作る（${LABEL_NEEDS_REVIEW} を付け、自動マージしない）。手元の作業ツリーとブランチは変えない

終了コード: 0 = 計画を示した・PR を作った・候補がなかった、1 = 失敗した

オプション:
  --root <dir>    プロジェクトのディレクトリ（既定は今のディレクトリ）
  --base <branch> PR のベース（既定は origin の既定のブランチ。refs/remotes/origin/HEAD がなければ git ls-remote・gh で調べる）
  --repo <o/r>    PR を読み書きするリポジトリ（既定は gh が origin から決める）
  --run           事例の PR を作る
  -h, --help      この説明を表示する

環境変数:
  OKLOOM_GH       gh の代わりに起動するコマンド
`;

type GitResult = { ok: boolean; out: string; err: string };

function git(args: readonly string[], cwd: string): GitResult {
  const result = spawnSync("git", ["-c", "core.quotepath=off", ...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 256 * 1024 * 1024,
  });
  return {
    ok: result.error === undefined && result.status === 0,
    out: result.stdout ?? "",
    err: (result.stderr ?? "").trim() || (result.error?.message ?? ""),
  };
}

function mustGit(args: readonly string[], cwd: string): string {
  const result = git(args, cwd);
  if (!result.ok) throw new Error(`git ${args.join(" ")} が失敗しました: ${result.err}`);
  return result.out.trim();
}

/** コミットの中のファイルの中身（バイト列）。なければ null */
function showFile(commit: string, path: string, cwd: string): Buffer | null {
  const result = spawnSync("git", ["show", `${commit}:${path}`], {
    cwd,
    windowsHide: true,
    maxBuffer: 256 * 1024 * 1024,
  });
  return result.error === undefined && result.status === 0 ? result.stdout : null;
}

/** 事例の ID */
export function incidentCaseId(issue: number): string {
  return `incident-${issue}`;
}

/** 事例の PR の作業ブランチ */
export function incidentCaseBranch(issue: number): string {
  return `okloom/incident-case-${issue}`;
}

/** 実行記録から読んだ再現テストの確かめ */
export type ConfirmedReproduction = {
  /** 再現テスト（リポジトリのルートからのパス） */
  readonly tests: readonly string[];
  /** ベースで落ち、修正の後に通ったコマンド */
  readonly command: string;
};

/**
 * 実行記録の試行のうち、再現テストを確かめた最後のゲートから、再現テストとベースで落ちたコマンドを読む。
 * コマンドは gate.json（ゲートの出力先）の reproduction.baseFailure にある。読めなければ理由を返す
 */
export function confirmedReproduction(
  loaded: Pick<LoadedRun, "dir" | "run">,
): ConfirmedReproduction | { readonly problem: string } {
  const attempt = [...loaded.run.attempts]
    .reverse()
    .find((a) => a.gate?.reproduction?.confirmed === true);
  if (attempt === undefined || attempt.gate === null) {
    return { problem: "検証ゲートで再現テストを確かめた試行がない" };
  }
  const gatePath = join(loaded.dir, ...attempt.gate.dir.split("/"), GATE_RESULT_FILE);
  let gate: unknown;
  try {
    gate = JSON.parse(readFileSync(gatePath, "utf8"));
  } catch (error) {
    return {
      problem: `ゲートの結果（${attempt.gate.dir}/${GATE_RESULT_FILE}）を読めない: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const reproduction = (gate as { reproduction?: unknown }).reproduction as
    | { tests?: unknown; baseFailure?: { command?: unknown } | null }
    | null
    | undefined;
  const command = reproduction?.baseFailure?.command;
  const tests = Array.isArray(reproduction?.tests)
    ? reproduction.tests.flatMap((t: unknown) =>
        typeof t === "object" && t !== null && typeof (t as { path?: unknown }).path === "string"
          ? [(t as { path: string }).path]
          : [],
      )
    : [];
  if (typeof command !== "string" || command.trim() === "" || tests.length === 0) {
    return {
      problem: `ゲートの結果（${attempt.gate.dir}/${GATE_RESULT_FILE}）に、再現テストかベースで落ちたコマンドがない`,
    };
  }
  return { tests, command };
}

/** 事例の issue.md。取り込んだ時点の報告の項目を、障害用の Issue テンプレートの見出しで書く（空の欄は書かない） */
export function renderIncidentIssue(fields: IncidentFields): string {
  return `${INCIDENT_FIELDS.filter((field) => fields[field.id] !== "")
    .map((field) => `### ${field.label}\n\n${fields[field.id]}`)
    .join("\n\n")}\n`;
}

/** 事例の再現テストの置き場所（事例のディレクトリから）。同じ名前のファイルは番号で分ける */
export function reproFileNames(testsInProject: readonly string[]): string[] {
  const used = new Set<string>();
  return testsInProject.map((path) => {
    const name = basename(path);
    let candidate = `${REPRO_DIR}/${name}.txt`;
    for (let i = 2; used.has(candidate); i += 1) candidate = `${REPRO_DIR}/${i}-${name}.txt`;
    used.add(candidate);
    return candidate;
  });
}

/** 照合のために行をそろえる（空白を除く） */
function squashLine(line: string): string {
  return line.replace(/\s+/g, "");
}

/**
 * 調査キットの出力の行のうち、事例のファイルに混ざったもの（decisions.md「M6 #203」）。照合するのは、空白を除いて
 * MIN_LEAK_LINE 文字以上の行で、Issue の本文（公開の報告にもとからある行）に含まれないもの。返すのは
 * 混ざった行（重複なし、見つけた順）
 */
export function investigationLeaks(input: {
  readonly kitTexts: readonly string[];
  readonly issueText: string;
  readonly caseTexts: readonly string[];
}): string[] {
  const issue = squashLine(input.issueText);
  const cases = input.caseTexts.map(squashLine);
  const leaks: string[] = [];
  for (const text of input.kitTexts) {
    for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
      const squashed = squashLine(line);
      if (squashed.length < MIN_LEAK_LINE || issue.includes(squashed)) continue;
      if (cases.some((c) => c.includes(squashed)) && !leaks.includes(line.trim())) {
        leaks.push(line.trim());
      }
    }
  }
  return leaks;
}

/** 調査キットの出力（実行記録の investigation/ の中のファイル）。なければ空 */
function readKitTexts(runDir: string): string[] {
  const dir = join(runDir, INVESTIGATION_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(join(dir, entry.name), "utf8"));
}

/** 事例 1 件の中身 */
export type IncidentCaseDraft = {
  readonly id: string;
  readonly issue: { readonly number: number; readonly title: string; readonly url: string };
  readonly pullRequest: { readonly number: number; readonly url: string };
  readonly runId: string;
  readonly mergeCommit: string;
  readonly caseFile: EvalCaseFile;
  readonly issueText: string;
  /** 再現テスト。from は事例のディレクトリから、to はプロジェクトから */
  readonly repro: readonly (EvalCaseFixture & { readonly content: Buffer })[];
};

/** 事例にしなかった実行と理由 */
export type SkippedIncident = {
  readonly issue: number;
  readonly runId: string;
  readonly reason: string;
};

export type IncidentCollectResult = {
  readonly drafts: readonly IncidentCaseDraft[];
  readonly skipped: readonly SkippedIncident[];
};

/**
 * 事例にする障害を集め、事例の中身を作る。GitHub と git は読むだけ（足りないコミットの fetch だけ行う）。
 * exists は、事例の ID がベースのブランチにもうあるか
 */
export function collectIncidentCases(input: {
  readonly top: string;
  readonly projectDir: string;
  readonly base: string;
  readonly runs: readonly LoadedRun[];
  readonly openHeads: ReadonlySet<string>;
  readonly exists: (id: string) => boolean;
  readonly pullRequest: (url: string) => PullRequestReviewed;
}): IncidentCollectResult {
  const prefix = input.projectDir === "." ? "" : `${input.projectDir}/`;
  // Issue ごとに、PR のある実行を新しい順に並べる
  const byIssue = new Map<number, LoadedRun[]>();
  for (const loaded of input.runs) {
    const run = loaded.run;
    if (
      run.eval !== null ||
      run.incident === null ||
      run.pullRequest === null ||
      // お試しモードの手元の PR（decisions.md「M7 #230」）は置き場所にない
      isLocalPullRequestUrl(run.pullRequest) ||
      run.projectDir !== input.projectDir ||
      run.base.branch !== input.base
    ) {
      continue;
    }
    byIssue.set(run.issue.number, [loaded, ...(byIssue.get(run.issue.number) ?? [])]);
  }
  const drafts: IncidentCaseDraft[] = [];
  const skipped: SkippedIncident[] = [];
  for (const [number, runs] of [...byIssue].sort((a, b) => a[0] - b[0])) {
    const id = incidentCaseId(number);
    const latest = runs[0] as LoadedRun;
    const skip = (loaded: LoadedRun, reason: string): void => {
      skipped.push({ issue: number, runId: loaded.run.runId, reason });
    };
    if (input.exists(id)) {
      skip(latest, `${EVAL_DIR}/${id}/ がベースのブランチにもうある`);
      continue;
    }
    if (input.openHeads.has(incidentCaseBranch(number))) {
      skip(latest, `事例の PR（${incidentCaseBranch(number)}）が開いている`);
      continue;
    }
    let merged: { loaded: LoadedRun; pr: PullRequestReviewed } | null = null;
    for (const loaded of runs) {
      const pr = input.pullRequest(loaded.run.pullRequest as string);
      if (pr.state === "MERGED" && pr.mergeCommit !== null) {
        merged = { loaded, pr };
        break;
      }
    }
    if (merged === null) {
      skip(latest, "PR がマージされていない");
      continue;
    }
    const { loaded, pr } = merged;
    const run = loaded.run;
    const fields = run.incident?.fields ?? null;
    if (fields === null) {
      skip(loaded, "報告の項目が実行記録にない（記録する前の実行か、項目がそろう前に人に回った）");
      continue;
    }
    const reproduction = confirmedReproduction(loaded);
    if ("problem" in reproduction) {
      skip(loaded, reproduction.problem);
      continue;
    }
    const mergeCommit = pr.mergeCommit as string;
    if (!git(["cat-file", "-e", `${mergeCommit}^{commit}`], input.top).ok) {
      git(["fetch", "--quiet", REMOTE, input.base], input.top);
    }
    if (!git(["cat-file", "-e", `${run.base.commit}^{commit}`], input.top).ok) {
      skip(loaded, `修正の前のコミット ${run.base.commit} が手元にない`);
      continue;
    }
    const tests = reproduction.tests.filter((path) => path.startsWith(prefix));
    const names = reproFileNames(tests.map((path) => path.slice(prefix.length)));
    const repro: (EvalCaseFixture & { content: Buffer })[] = [];
    const lost: string[] = [];
    for (const [i, path] of tests.entries()) {
      const content = showFile(mergeCommit, path, input.top);
      if (content === null) lost.push(path);
      else repro.push({ from: names[i] as string, to: path.slice(prefix.length), content });
    }
    if (lost.length > 0 || repro.length === 0) {
      skip(
        loaded,
        lost.length > 0
          ? `再現テストがマージのコミット ${mergeCommit.slice(0, 12)} にない: ${lost.join(", ")}`
          : "プロジェクトの中に再現テストがない",
      );
      continue;
    }
    const issueText = renderIncidentIssue(fields);
    const caseFile: EvalCaseFile = {
      version: EVAL_CASE_VERSION,
      title: run.issue.title,
      base: run.base.commit,
      expect: "solved",
      checks: [
        {
          kind: "command",
          command: reproduction.command,
          exitCode: 0,
          files: repro.map(({ from, to }) => ({ from, to })),
        },
      ],
      tags: [INCIDENT_CASE_TAG],
      source: {
        issue: run.issue.url,
        note: `直した障害（PR #${pr.number}、実行 ${run.runId}）から okloom incident-cases で作った`,
      },
    };
    const checked = parseEvalCase(id, JSON.parse(JSON.stringify(caseFile)), issueText);
    if (checked.case === null) {
      skip(loaded, `事例の形が違う: ${checked.problems.join("、")}`);
      continue;
    }
    // 調査キットの中身が混ざっていないか（決定論の照合）
    const leaks = investigationLeaks({
      kitTexts: readKitTexts(loaded.dir),
      issueText,
      caseTexts: [issueText, ...repro.map((r) => r.content.toString("utf8"))],
    });
    if (leaks.length > 0) {
      skip(
        loaded,
        `調査キットで集めた内容が事例のファイルに混ざっている（${leaks.length} 行。評価セットはリポジトリに残るので作らない）`,
      );
      continue;
    }
    drafts.push({
      id,
      issue: run.issue,
      pullRequest: { number: pr.number, url: pr.url },
      runId: run.runId,
      mergeCommit,
      caseFile,
      issueText,
      repro,
    });
  }
  return { drafts, skipped };
}

/** 事例の PR の本文 */
export function formatIncidentCasePullRequestBody(input: {
  readonly draft: IncidentCaseDraft;
  readonly caseDir: string;
  readonly base: { readonly branch: string; readonly commit: string };
  readonly formatting: string;
}): string {
  const { draft } = input;
  const check = draft.caseFile.checks[0];
  return `## 関連 Issue

障害の Issue ${draft.issue.url}（${draft.issue.title}）を直した PR ${draft.pullRequest.url} から作った評価セットの事例です。

## 変更内容

\`${input.caseDir}/\` に事例を足します（\`okloom incident-cases --run\`。docs/decisions.md「M6 #203」）。

- \`${EVAL_CASE_FILE}\`：base は修正の前のコミット \`${draft.caseFile.base}\`、expect は solved、tags は \`${INCIDENT_CASE_TAG}\`（\`okloom eval\` が障害の Issue と同じ流れで解かせる）
- \`${EVAL_ISSUE_FILE}\`：取り込んだ時点の報告の項目（足りない情報の質問への答えを含む）
- 再現テスト：マージのコミット \`${draft.mergeCommit}\` の中身を \`${REPRO_DIR}/\` に置きます。採点のときだけ結果のコミットに置き、作業役には見せません
${draft.repro.map((r) => `  - \`${r.from}\` → \`${r.to}\``).join("\n")}
- checks：再現テストを置いて \`${check?.kind === "command" ? check.command : ""}\` が終了コード 0 で終わる（検証ゲートでベースで落ち、修正の後に通ったコマンド）

調査キットで集めた内容は入れていません。調査キットの出力の行（空白を除いて ${MIN_LEAK_LINE} 文字以上で、Issue の本文にない行）が、事例のファイルに含まれていないことを確かめました。

## 確かめてほしいこと

- \`${EVAL_ISSUE_FILE}\` に、評価セットに残してよくない内容（個人情報・秘密）がないか
- 再現テストが、報告の障害を確かめるものになっているか
- 整形：${input.formatting}

## 何で検証したか（証拠）

- 事例の形は \`parseEvalCase\`（\`okloom ready\` と \`okloom eval\` と同じ確かめ方）で確かめました
- 再現テストは、元の実行（\`${draft.runId}\`）の検証ゲートで、ベースで落ち修正の後に通ることを確かめたものです

## 追加した依存

なし

Okloom が作った PR です（\`${LABEL_NEEDS_REVIEW}\`。自動マージしません）。ベース: \`${input.base.branch}\`（\`${input.base.commit.slice(0, 12)}\`）
`;
}

export type IncidentCasesOptions = {
  readonly root: string;
  readonly run: boolean;
  readonly base?: string | undefined;
  readonly repo?: string | undefined;
  readonly env?: NodeJS.ProcessEnv;
};

export async function incidentCasesCommand(
  options: IncidentCasesOptions,
  output: Output,
): Promise<number> {
  const env = options.env ?? process.env;
  const say = (text: string): void => output.stderr(`okloom incident-cases: ${text}\n`);
  const info = inspectRepository(options.root);
  if (!info.ok) {
    say(info.reason);
    return 1;
  }
  const resolved = resolveBaseBranch(info.top, { base: options.base, repo: options.repo, env });
  if (!resolved.ok) {
    say(baseBranchHint(resolved.reason));
    return 1;
  }
  const base = resolved.branch;
  output.stdout(`ベースのブランチ: ${REMOTE}/${base}（${resolved.source}）\n`);
  let runsDir: string;
  try {
    runsDir = runsDirOf(info.top);
  } catch (error) {
    say(error instanceof Error ? error.message : String(error));
    return 1;
  }
  const { runs, skipped: unreadable } = readRunRecords(runsDir);
  for (const s of unreadable) {
    output.stderr(
      `読み飛ばしました: ${s.runId}/${s.file}${s.line === null ? "" : `:${s.line}`}: ${s.reason}\n`,
    );
  }
  const fetched = git(["fetch", "--quiet", REMOTE, base], info.top);
  if (!fetched.ok) {
    say(`${REMOTE} から ${base} を取得できません: ${fetched.err}`);
    return 1;
  }
  const baseRef = `refs/remotes/${REMOTE}/${base}`;
  const prefix = info.rootInRepo === "." ? "" : `${info.rootInRepo}/`;
  const forge = openForge({ cwd: info.top, repo: options.repo, env });
  let collected: IncidentCollectResult;
  try {
    collected = collectIncidentCases({
      top: info.top,
      projectDir: info.rootInRepo,
      base,
      runs,
      openHeads: new Set(forge.listOpenPullRequestHeads()),
      exists: (id) =>
        git(["cat-file", "-e", `${baseRef}:${prefix}${EVAL_DIR}/${id}/${EVAL_CASE_FILE}`], info.top)
          .ok,
      pullRequest: (url) => forge.pullRequestReviewed(url),
    });
  } catch (error) {
    say(`障害の実行を集められません: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  const { drafts, skipped } = collected;
  output.stdout(
    [
      `事例にする直した障害: ${drafts.length} 件${drafts.length === 0 ? "" : ":"}`,
      ...drafts.map(
        (d) =>
          `  ${d.id}: Issue #${d.issue.number}（${d.issue.title}）、PR #${d.pullRequest.number}、再現テスト ${d.repro.length} 件、実行 ${d.runId}`,
      ),
      ...(skipped.length === 0
        ? []
        : [
            `事例にしない障害の実行: ${skipped.length} 件`,
            ...skipped.map((s) => `  Issue #${s.issue}（実行 ${s.runId}）: ${s.reason}`),
          ]),
      "",
    ].join("\n"),
  );
  if (drafts.length === 0) return 0;
  if (!options.run) {
    output.stdout(
      [
        "--run を付けると、事例ごとに:",
        `  1. ${REMOTE}/${base} から、一時的な git worktree（OS の一時ディレクトリの下）に作業ブランチ okloom/incident-case-<Issue 番号> を作る。手元の作業ツリーとブランチは変えない`,
        `  2. ${EVAL_DIR}/incident-<Issue 番号>/ に ${EVAL_CASE_FILE}・${EVAL_ISSUE_FILE}・${REPRO_DIR}/ を書き、形を確かめる。${EVAL_CASE_FILE} だけをプロジェクトの整形のコマンドで整える（setup を動かしてから）`,
        `  3. コミットして ${REMOTE} に push し、PR を作る。PR には ${LABEL_NEEDS_REVIEW} を付け、自動マージしない`,
        "",
        "計画だけを示しました（何も書いていません）。事例の PR を作るなら --run を付けてください。",
        "",
      ].join("\n"),
    );
    return 0;
  }
  const baseCommit = mustGit(["rev-parse", "--verify", `${baseRef}^{commit}`], info.top);
  let failed = 0;
  try {
    forge.ensureLabels();
  } catch (error) {
    say(error instanceof Error ? error.message : String(error));
    return 1;
  }
  for (const draft of drafts) {
    const ok = await createCasePullRequest({
      draft,
      top: info.top,
      projectDir: info.rootInRepo,
      base,
      baseCommit,
      forge,
      output,
    });
    if (!ok) failed += 1;
  }
  return failed === 0 ? 0 : 1;
}

async function createCasePullRequest(input: {
  readonly draft: IncidentCaseDraft;
  readonly top: string;
  readonly projectDir: string;
  readonly base: string;
  readonly baseCommit: string;
  readonly forge: Forge;
  readonly output: Output;
}): Promise<boolean> {
  const { draft, top, projectDir, base, baseCommit, forge, output } = input;
  const say = (text: string): void =>
    output.stderr(`okloom incident-cases: ${draft.id}: ${text}\n`);
  const branch = incidentCaseBranch(draft.issue.number);
  const scratch = mkdtempSync(join(tmpdir(), "okloom-incident-case-"));
  const worktree = join(scratch, "worktree");
  // 前に push できずに手元に残った同じ名前のブランチは、ベースから作り直す
  const added = git(["worktree", "add", "--quiet", "-B", branch, worktree, baseCommit], top);
  if (!added.ok) {
    rmSync(scratch, { recursive: true, force: true });
    say(`一時的な worktree を作れません: ${added.err}`);
    return false;
  }
  let pushed = false;
  try {
    const projectAbs = projectDir === "." ? worktree : join(worktree, projectDir);
    const caseInProject = `${EVAL_DIR}/${draft.id}`;
    const caseInRepo = projectDir === "." ? caseInProject : `${projectDir}/${caseInProject}`;
    const caseAbs = join(projectAbs, ...caseInProject.split("/"));
    mkdirSync(join(caseAbs, REPRO_DIR), { recursive: true });
    writeFileSync(join(caseAbs, EVAL_CASE_FILE), `${JSON.stringify(draft.caseFile, null, 2)}\n`);
    writeFileSync(join(caseAbs, EVAL_ISSUE_FILE), draft.issueText);
    for (const r of draft.repro) writeFileSync(join(caseAbs, ...r.from.split("/")), r.content);
    const formatting = await formatCaseFile({
      worktree,
      projectAbs,
      projectDir,
      path: `${caseInRepo}/${EVAL_CASE_FILE}`,
      baseCommit,
    });
    mustGit(["add", "--force", "--", caseInRepo], worktree);
    mustGit(
      [
        "commit",
        "--quiet",
        "-m",
        `直した障害を評価セットの事例にする（${draft.id}、okloom incident-cases --run）`,
      ],
      worktree,
    );
    const pushResult = git(["push", "--quiet", REMOTE, `HEAD:refs/heads/${branch}`], worktree);
    if (!pushResult.ok) {
      say(
        `${REMOTE} に push できません（前の事例の PR を閉じたなら、${REMOTE} のブランチ ${branch} を消してください）: ${pushResult.err}。作業ブランチ ${branch} は手元に残しました`,
      );
      return false;
    }
    pushed = true;
    const url = forge.createPullRequest({
      base,
      head: branch,
      title: `直した障害を評価セットの事例にする：${draft.issue.title}（#${draft.issue.number}）`,
      body: formatIncidentCasePullRequestBody({
        draft,
        caseDir: caseInRepo,
        base: { branch: base, commit: baseCommit },
        formatting,
      }),
      labels: [LABEL_NEEDS_REVIEW],
    });
    output.stdout(
      `${draft.id}: 事例の PR を作りました（${LABEL_NEEDS_REVIEW}。自動マージしません。人が確かめてマージするまで評価セットに入りません）: ${url}\n`,
    );
    return true;
  } catch (error) {
    say(
      `${error instanceof ForgeError || error instanceof Error ? error.message : String(error)}${pushed ? `（ブランチ ${branch} は push しました）` : ""}`,
    );
    return false;
  } finally {
    git(["worktree", "remove", "--force", worktree], top);
    rmSync(scratch, { recursive: true, force: true });
    git(["worktree", "prune"], top);
    const unpushedCommit =
      !pushed && git(["rev-list", "-1", `${baseCommit}..${branch}`], top).out.trim() !== "";
    if (!unpushedCommit) git(["branch", "-D", branch], top);
  }
}

/**
 * case.json だけを、プロジェクトの整形のコマンドで整える（baseline-format.ts と同じ決め方）。コマンドがあれば、
 * ベースのコミットの設定の setup を先に動かす。setup が落ちたら Okloom の書き方のまま残す。説明の文を返す
 */
async function formatCaseFile(input: {
  readonly worktree: string;
  readonly projectAbs: string;
  readonly projectDir: string;
  readonly path: string;
  readonly baseCommit: string;
}): Promise<string> {
  const formatters = formatterCommands(input.worktree, input.projectDir);
  if (formatters.commands.length === 0) {
    return `整形のコマンドがないので、Okloom の書き方のままです（${formatters.reason ?? "理由なし"}）`;
  }
  const execute = shellExecutor(join(input.worktree, "..", "logs"));
  let setup: readonly string[];
  try {
    setup = readConfigAtRef({
      repoDir: input.worktree,
      ref: input.baseCommit,
      projectDir: input.projectDir,
    }).setup;
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return `設定を読めないので、Okloom の書き方のままです（${error.message}）`;
  }
  for (const command of setup) {
    const attempt = await execute(command, input.projectAbs, formatters.timeoutMs);
    if (attempt.exitCode !== 0) {
      return `setup（${command}）が通らなかったので、Okloom の書き方のままです`;
    }
  }
  const result = await formatRecordedBaseline({
    worktree: input.worktree,
    projectAbs: input.projectAbs,
    path: input.path,
    formatters,
    execute,
  });
  return result.note.replace("記録", EVAL_CASE_FILE);
}

/** `okloom incident-cases ...` の入口 */
export function incidentCasesEntry(
  args: readonly string[],
  output: Output,
): Promise<number> | number {
  let values: {
    root?: string | undefined;
    base?: string | undefined;
    repo?: string | undefined;
    run?: boolean | undefined;
    help?: boolean | undefined;
  };
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        root: { type: "string" },
        base: { type: "string" },
        repo: { type: "string" },
        run: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    output.stderr(
      `okloom incident-cases: ${error instanceof Error ? error.message : String(error)}\n\n${INCIDENT_CASES_HELP}`,
    );
    return 1;
  }
  if (values.help === true) {
    output.stdout(INCIDENT_CASES_HELP);
    return 0;
  }
  return incidentCasesCommand(
    {
      root: resolve(values.root ?? process.cwd()),
      run: values.run === true,
      base: values.base,
      repo: values.repo,
    },
    output,
  );
}
