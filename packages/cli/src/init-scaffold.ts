/**
 * `okloom init --scaffold`：技術選定で選んだ構成（確定した `.okloom/stack.json` と ADR）から、新規アプリの起動できる骨組みを
 * 作り、PR にして人に回す（docs/architecture.md 4 章。docs/decisions.md「#346」）。
 *
 * - `--scaffold` だけなら、入力の確かめと計画を示すだけで、何も動かさず何も書かない
 * - `--run` を付けたときだけ、origin のベースのブランチから worktree に作業ブランチ `okloom/scaffold-<実行 ID>` を作り、
 *   `okloom run` と同じ試行のループ（run.ts の attemptLoop）で作業役に骨組みを作らせる。検証ゲートはランナーが組んだ設定で、
 *   setup・check・E2E を `okloom init --scaffold-verify <段>`（scaffold.ts の verifyScaffold）が既存のコマンドの発見で
 *   見つけて動かし、依存の監査・stack.json の版との照らし合わせ・E2E の証拠を見る。評価役は完了条件を判定する
 * - 合格したら、同梱の共通の評価セットを骨組みのコミットをベースに写してコミットし、`okloom init --commands --run` と同じ処理で
 *   コマンドを動かして `.okloom/readiness.json` と `.okloom/config.json` を足してコミットし、`okloom ready` と同じ判定で
 *   準備完了かを見る。push して `okloom:needs-review` の PR を作る（自動マージしない。準備完了でなければ okloom:needs-human も）
 * - 作業役と検証の環境では、依存を公開から 7 日以上たった版にだけ解決させる（scaffold.ts の resolutionEnv。環境変数は
 *   スタックパックのデータ）。本番の認証情報は `okloom run` と同じく渡さない
 * - 言語ごとの知識のパックがない言語も断らない。作業役が公式のページで調べ、決定論で確かめられない部分（scaffold.ts の
 *   unverifiedOf）を PR の本文に「未確認」と書き、okloom:needs-human を付けて人に回す
 *
 * 実行記録は git の共通ディレクトリの下の `okloom/scaffold/<実行 ID>/` に置き、`okloom metrics` などには数えない。
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { baseBranchHint, resolveBaseBranch } from "./base-branch.ts";
import { Budget } from "./budget.ts";
import type { Output } from "./cli.ts";
import { discoverCommands } from "./command-discovery.ts";
import { assertReadyToPush, ownCommit } from "./commit-view.ts";
import { CONFIG_FILE, type OkloomConfig, validateConfig } from "./config.ts";
import { LABEL_NEEDS_HUMAN, LABEL_NEEDS_REVIEW } from "./forge.ts";
import { withHiddenSection } from "./hidden-changes.ts";
import { commandsCommand } from "./init-commands.ts";
import { withoutCredentials } from "./investigation.ts";
import { openForge } from "./open-forge.ts";
import { mkdirPrivate } from "./private-dir.ts";
import { renderConfig } from "./project-layer.ts";
import {
  DEFAULT_RUNS,
  DEFAULT_TIMEOUT_SECONDS,
  type Executor,
  inspectRepository,
  outcomeOf,
  READINESS_FILE,
  readReadinessFile,
  shellExecutor,
  verdictLabel,
} from "./readiness.ts";
import { formatReady, judgeReadiness, type ReadyResult } from "./ready.ts";
import { knownCostsUsd, RUN_RECORD_VERSION, runsDirOf } from "./records.ts";
import {
  attemptLoop,
  environmentFailureReason,
  finishOf,
  newRunId,
  type PassedResult,
  RunLog,
  repoStateDir,
} from "./run.ts";
import { writeInside } from "./safe-write.ts";
import {
  COMMON_EVAL_PREFIX,
  commonEvalTemplates,
  installCommonEvals,
  type LockedDependency,
  languageLabel,
  lockedDependencies,
  registryUrlOf,
  resolutionCutoff,
  resolutionEnv,
  SCAFFOLD_EVIDENCE_DIR,
  type ScaffoldTarget,
  scaffoldSections,
  scaffoldTargetOf,
  scaffoldWorkerSection,
  stackSummary,
  unverifiedOf,
  type VerifyStage,
  verifyScaffold,
} from "./scaffold.ts";
import {
  DECLARED_STAGES,
  parseScaffoldCommands,
  SCAFFOLD_COMMANDS_FILE,
} from "./scaffold-commands.ts";
import { readStackFile, STACK_FILE, type StackFile } from "./stack.ts";
import { repoViewOf } from "./stack-detect.ts";
import { withoutStagingAliases } from "./staging.ts";
import { chooseStrategy } from "./strategy.ts";
import { guardWorktree, runGit } from "./worktree-guard.ts";
import { discardWorktree } from "./worktree-removal.ts";

const REMOTE = "origin";

/** 骨組みの PR の題名 */
export const SCAFFOLD_PR_TITLE = "Okloom の立ち上げ：新規アプリの骨組み";

export type ScaffoldOptions = {
  readonly root: string;
  readonly run: boolean;
  /** 入力にする ADR の、リポジトリのルートからのパス。なければ undefined */
  readonly adr?: string | undefined;
  readonly base?: string | undefined;
  readonly repo?: string | undefined;
  readonly now: () => Date;
  readonly env?: NodeJS.ProcessEnv;
  /** 合格の後にコマンドを動かす回数と、1 回の時間の上限（秒） */
  readonly runs?: number;
  readonly timeoutSeconds?: number;
};

function git(args: readonly string[], cwd: string): { ok: boolean; out: string; err: string } {
  const result = runGit(args, {
    cwd,
  });
  return {
    ok: result.error === undefined && result.status === 0,
    out: (result.stdout ?? "").trim(),
    err: (result.stderr ?? "").trim() || (result.error?.message ?? ""),
  };
}

function mustGit(args: readonly string[], cwd: string): string {
  const result = git(args, cwd);
  if (!result.ok) throw new Error(`git ${args.join(" ")} が失敗しました: ${result.err}`);
  return result.out;
}

/** Okloom が足すコミット（評価セットと設定）。作業役のコミットと分けて、書いた者がわかるようにする */
function commitAsOkloom(message: string, cwd: string): void {
  mustGit(
    [
      "-c",
      "user.name=okloom",
      "-c",
      "user.email=okloom@users.noreply.github.com",
      "commit",
      "--quiet",
      "--no-verify",
      "-m",
      message,
    ],
    cwd,
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 骨組みの実行記録の置き場所（`<git の共通ディレクトリ>/okloom/scaffold`）。hook の stateDirOf と同じ決め方 */
export function scaffoldRunsDirOf(cwd: string): string {
  return join(runsDirOf(cwd), "..", "scaffold");
}

/** 検証ゲートが動かす、骨組みの確かめのコマンド（この CLI 自身） */
function verifyRunner(stage: VerifyStage | "setup"): string {
  const script = fileURLToPath(new URL("./okloom.js", import.meta.url));
  return `"${process.execPath}" "${script}" init --scaffold-verify ${stage}`;
}

/**
 * 骨組みの検証に使う設定を組む（decisions.md「#346」）。setup・check・E2E は確かめのコマンドで、中で骨組みのコマンドを
 * 見つけて動かす。評価役は動かす。差分テスト・性能・ステージング・承認判定・障害の流れ・依存の脆弱性のアラートは使わない
 */
export function scaffoldConfigOf(): OkloomConfig {
  const result = validateConfig({
    version: 1,
    setup: [verifyRunner("setup")],
    check: { commands: [verifyRunner("check")] },
    e2e: { commands: [verifyRunner("e2e")], evidence: [SCAFFOLD_EVIDENCE_DIR] },
    issueLabels: ["okloom"],
  });
  if (!result.ok) throw new Error(`骨組みの設定を組めません: ${result.problems.join("、")}`);
  const base = result.config;
  return {
    ...base,
    approval: null,
    vulnerabilityAlerts: { enabled: false },
    incident: null,
    investigation: null,
    perf: null,
    staging: null,
    modes: { ...base.modes, check: "enforce", e2e: "enforce", evaluator: "enforce" },
  };
}

/** 計画（何も書かない） */
function formatPlan(input: {
  readonly target: ScaffoldTarget;
  readonly adr: string | null;
  readonly base: string;
  readonly now: Date;
}): string {
  const { target, adr, base, now } = input;
  const templates = commonEvalTemplates();
  return [
    "新規アプリの骨組みを作る計画（okloom init --scaffold）",
    "",
    `入力: ${REMOTE} のベースのブランチの ${STACK_FILE}（--run では手元ではなく ${base} の中身を読む）${adr === null ? "" : ` と ADR ${adr}`}`,
    stackSummary(target),
    "",
    `作業ブランチ: okloom/scaffold-<実行 ID> を ${base} から作り、作業役に骨組みを作らせる（okloom run と同じ試行のループ。3 回まで）`,
    ...(target.knowledge === null
      ? [
          `言語ごとの知識: ${languageLabel(target)} のスタックパックがない。作業役が公式のページで調べて作り、コマンドを出典付きで okloom-commands.json に書く`,
          `依存の版: 作業役が公式のレジストリで、${resolutionCutoff(now)} より前に公開された版を選ぶ（Okloom は絞れない）`,
          "検証ゲート: コマンドの発見（okloom init --commands と同じ。作業役が書いたコマンドを含む）で setup・check・E2E を見つけて動かす",
          "  依存の監査・版の照らし合わせ: 未確認（パックがない）",
        ]
      : [
          `言語ごとの知識: スタックパック ${target.knowledge.packId}`,
          `依存の版: 公式のレジストリで、${resolutionCutoff(now)} より後に公開された版を選ばない（${target.knowledge.scaffold.resolutionEnv.names.join("・")}。公開から 7 日以上）`,
          "検証ゲート: コマンドの発見（okloom init --commands と同じ）で setup・check・E2E を見つけて動かす",
          `  依存の監査: ${target.knowledge.scaffold.audit.command}（既知の脆弱性があれば作業役に差し戻す）`,
          `  ${STACK_FILE} に書いた版と、lock ファイルで解決した版を照らし合わせる`,
        ]),
    "  E2E の証拠（画面のあるアプリはスクリーンショットの画像）",
    "評価役: 完了条件（構成と ADR に合うか・check に型・lint・テストがあるか・E2E が本物のアプリを確かめているか）を判定する",
    `合格の後: 共通の評価セット ${templates.length} 件（${templates.map((t) => `${COMMON_EVAL_PREFIX}${t.id}`).join("・")}）を .okloom/evals/ に写し、`,
    `  コマンドを ${DEFAULT_RUNS} 回ずつ動かして ${READINESS_FILE} と ${CONFIG_FILE} を作り、okloom ready と同じ判定で準備完了かを見る`,
    `PR: ${LABEL_NEEDS_REVIEW} を付けて人に回す（自動マージしない。準備完了でないか未確認の項目があれば ${LABEL_NEEDS_HUMAN} も）`,
    "",
  ].join("\n");
}

/** ADR を読む（リポジトリのルートからのパス）。dir はリポジトリのルートに当たる場所 */
function readAdr(
  dir: string,
  adr: string | undefined,
): { path: string; text: string } | string | null {
  if (adr === undefined) return null;
  const path = posix.normalize(adr.split("\\").join("/"));
  if (path.startsWith("../") || posix.isAbsolute(path)) {
    return `--adr はリポジトリのルートからの相対パスにしてください: ${adr}`;
  }
  const abs = join(dir, path);
  if (!existsSync(abs)) return `ADR ${path} が ${REMOTE} のベースのブランチにありません`;
  return { path, text: readFileSync(abs, "utf8") };
}

function cell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

/** 依存の監査の結果 */
export type AuditResult = {
  readonly command: string;
  readonly outcome: string;
  readonly outputTail: string;
};

/** 骨組みの PR の本文 */
export function formatScaffoldPullRequestBody(input: {
  readonly target: ScaffoldTarget;
  readonly adr: string | null;
  readonly base: { readonly branch: string; readonly commit: string };
  readonly skeletonCommit: string;
  readonly evals: readonly string[];
  readonly configWritten: boolean;
  readonly configProblems: readonly string[];
  readonly ready: ReadyResult | null;
  readonly readyProblem: string | null;
  readonly dependencies: readonly LockedDependency[] | null;
  readonly fetchedOn: string;
  readonly cutoff: string;
  readonly audit: AuditResult | null;
  readonly unverified: readonly string[];
  /** 作業役が書いたコマンドの宣言（okloom-commands.json の中身）。なければ null */
  readonly declared?: string | null;
  /** 宣言のファイルを設定のコミットで消したか */
  readonly declaredRemoved?: boolean;
  readonly summary: string;
  readonly evaluation: string | null;
  readonly costUsd: number | null;
}): string {
  const { target } = input;
  const ready = input.ready?.ready === true;
  const lines: string[] = [];
  lines.push(
    ready
      ? "> Okloom が新規アプリの骨組みを作りました。`okloom ready` と同じ判定で準備完了です。"
      : "> **準備完了になっていません。** 下の「準備完了の判定」を見て直してから取り込んでください。",
  );
  if (input.unverified.length > 0) {
    lines.push(
      "> **Okloom が決定論で確かめられなかった項目があります。** 下の「未確認」を人が確かめてから取り込んでください。",
    );
  }
  lines.push(
    "> **squash しないで取り込んでください**（merge commit か rebase）。初期の評価セットのベースは、この PR の骨組みのコミットです。squash するとコミットが消え、`okloom ready` が評価セットを使えないと判定します。",
  );
  lines.push(
    "",
    "## 入力",
    "",
    `- 構成: \`${STACK_FILE}\`（${input.base.branch} の ${input.base.commit.slice(0, 12)}。人が確定した値）`,
  );
  lines.push(`- ADR: ${input.adr === null ? "なし" : `\`${input.adr}\``}`);
  lines.push("", stackSummary(target));
  lines.push("", "## コミット", "");
  lines.push(
    `1. 骨組み（作業役。検証ゲートと評価役に合格）… ${input.skeletonCommit.slice(0, 12)} まで`,
    `2. 初期の評価セット（Okloom。同梱の共通の評価セットをベース ${input.skeletonCommit.slice(0, 12)} で写したもの）`,
    `3. 設定と準備の報告（Okloom。\`okloom init --commands --run\` と同じ処理の結果）`,
  );
  if (input.unverified.length > 0) {
    lines.push("", "## 未確認", "");
    for (const item of input.unverified) lines.push(`- ${item}`);
  }
  const declared =
    input.declared === undefined || input.declared === null
      ? null
      : parseScaffoldCommands(input.declared);
  if (declared !== null) {
    lines.push("", "## 作業役が書いたコマンドと出典", "");
    if (!declared.ok) {
      lines.push(`\`${SCAFFOLD_COMMANDS_FILE}\` を読めません: ${declared.reason}`);
    } else {
      for (const stage of DECLARED_STAGES) {
        for (const entry of declared.value[stage]) {
          lines.push(`- ${stage} \`${entry.command}\``);
          for (const source of entry.sources) {
            lines.push(`  - ${source.title}: ${source.url}（${source.retrievedAt} 取得）`);
          }
        }
      }
    }
    lines.push(
      "",
      input.declaredRemoved === true
        ? `\`${SCAFFOLD_COMMANDS_FILE}\` は、設定（\`${CONFIG_FILE}\`）を作ったので、設定と準備の報告のコミットで消しました。これからは \`${CONFIG_FILE}\` が正本です。`
        : `\`${SCAFFOLD_COMMANDS_FILE}\` は、設定を作れなかったので残しました。`,
    );
  }
  lines.push("", "## 作業役のまとめ", "", input.summary === "" ? "（なし）" : input.summary);
  if (input.evaluation !== null) lines.push("", "## 評価役の判定", "", input.evaluation);
  lines.push("", "## 依存と版", "");
  const knowledge = target.knowledge;
  lines.push(
    knowledge === null
      ? `言語ごとの知識のパックがないので、Okloom は版を日付で絞れず、lock ファイルも読めません。作業役が公式のレジストリで ${input.cutoff} より前に公開された版を選んだと書いたものです（未確認）。取得日は ${input.fetchedOn} です。`
      : `版は公式のレジストリで解決しました。作業役と検証の環境では、${input.cutoff} より後に公開された版を選ばない設定（${knowledge.scaffold.resolutionEnv.names.join("・")}。パック ${knowledge.packId}）にしています。取得日は ${input.fetchedOn} です。`,
  );
  if (knowledge === null) {
    // 依存の表は lock ファイルの読み方があるときだけ
  } else if (input.dependencies === null) {
    lines.push("", "lock ファイルを読めませんでした。");
  } else if (input.dependencies.length === 0) {
    lines.push("", "直接の依存はありません。");
  } else {
    lines.push("", "| 依存 | 版 | 種類 | 出典 |", "|---|---|---|---|");
    for (const dep of input.dependencies) {
      lines.push(
        `| ${cell(dep.name)} | ${cell(dep.version)} | ${dep.dev ? "開発用" : "本体"} | ${registryUrlOf(knowledge.scaffold.registryUrl, dep)} |`,
      );
    }
  }
  lines.push("", "## 依存の監査", "");
  if (input.audit === null) {
    lines.push(
      "未確認：言語ごとの知識のパックに監査のコマンドがないので、Okloom は動かしていません。",
    );
  } else {
    lines.push(`\`${input.audit.command}\`: ${input.audit.outcome}`);
    if (input.audit.outputTail !== "") {
      lines.push("", "```text", input.audit.outputTail.trimEnd(), "```");
    }
  }
  lines.push("", "## 初期の評価セット", "");
  lines.push(
    "Okloom に同梱した共通の評価セット（どのスタックの新規アプリにも書ける事例）を写しました。アプリに合わせて事例を足し、合わない事例は消してください。",
    "",
  );
  for (const file of input.evals.filter((f) => f.endsWith("/case.json")))
    lines.push(`- \`${file}\``);
  lines.push("", "## 設定", "");
  lines.push(
    input.configWritten
      ? `\`${CONFIG_FILE}\` を、通ったコマンドから作りました（\`${READINESS_FILE}\` の案と同じ）。`
      : `\`${CONFIG_FILE}\` を作れませんでした: ${input.configProblems.join("。")}`,
  );
  lines.push("", "## 準備完了の判定", "");
  if (input.ready !== null) {
    lines.push("```text", formatReady(input.ready).trimEnd(), "```");
  } else {
    lines.push(`判定できませんでした: ${input.readyProblem ?? "わからない"}`);
  }
  lines.push("", "## 人が確かめること", "");
  lines.push(
    "- 骨組みが選んだ構成と ADR に合っているか。不要な依存・ファイルがないか",
    "- E2E の証拠（スクリーンショット）にアプリが写っているか。E2E が本物のアプリを起動しているか",
    "- 依存の版と監査の結果",
    "- 評価セットの事例がこのアプリに合うか",
    "- 取り込んだ後に `okloom init --project-layer --run` でプロジェクト層（CLAUDE.md・verify スキル）を作る",
  );
  if (input.costUsd !== null) lines.push("", `claude の費用: $${input.costUsd.toFixed(2)}`);
  return `${lines.join("\n")}\n`;
}

/** 作業役が書いたコマンドの宣言のファイルの中身。なければ null */
function readDeclared(projectAbs: string): string | null {
  const path = join(projectAbs, SCAFFOLD_COMMANDS_FILE);
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

/** 依存の監査を動かした結果（コマンドはパックのデータ） */
async function runAudit(
  execute: Executor,
  command: string,
  dir: string,
  timeoutMs: number,
): Promise<AuditResult> {
  const attempt = await execute(command, dir, timeoutMs);
  return { command, outcome: verdictLabel(outcomeOf(attempt)), outputTail: attempt.outputTail };
}

function prefixed(output: Output, prefix: string): Output {
  const wrap =
    (write: (text: string) => void) =>
    (text: string): void => {
      write(
        text
          .split("\n")
          .map((line, i, all) => (line === "" && i === all.length - 1 ? line : `${prefix}${line}`))
          .join("\n"),
      );
    };
  return { stdout: wrap(output.stdout), stderr: wrap(output.stderr) };
}

export async function scaffoldCommand(options: ScaffoldOptions, output: Output): Promise<number> {
  const env = options.env ?? process.env;
  const info = inspectRepository(options.root);
  if (!info.ok) {
    output.stderr(`okloom init: ${info.reason}\n`);
    return 1;
  }
  if (info.rootInRepo !== ".") {
    output.stderr(
      `okloom init: --scaffold はリポジトリのルート（${info.top}）で動かしてください。${STACK_FILE} はルートに置きます\n`,
    );
    return 1;
  }
  const resolved = resolveBaseBranch(info.top, { base: options.base, repo: options.repo, env });
  const now = options.now();

  if (!options.run) {
    const local = readStackFile(options.root);
    if (!local.ok) {
      output.stderr(`okloom init: ${local.reason}\n`);
      return 1;
    }
    const target = scaffoldTargetOf(local.value, (path) =>
      existsSync(join(options.root, local.value.projects[0]?.path ?? ".", path)),
    );
    if (!target.ok) {
      output.stderr(
        `okloom init: この ${STACK_FILE} からは骨組みを作りません:\n${target.problems.map((p) => `  - ${p}\n`).join("")}`,
      );
      return 1;
    }
    const adr = readAdr(options.root, options.adr);
    if (typeof adr === "string") {
      output.stderr(`okloom init: ${adr}\n`);
      return 1;
    }
    output.stdout(
      formatPlan({
        target: target.value,
        adr: adr?.path ?? null,
        base: resolved.ok
          ? `${REMOTE}/${resolved.branch}（${resolved.source}）`
          : `${REMOTE} の既定のブランチ（わからないので --base で指定する）`,
        now,
      }),
    );
    output.stdout(
      "計画だけを示しました（何も書いていません）。作るなら --run を付けてください。\n",
    );
    return 0;
  }

  if (!resolved.ok) {
    output.stderr(`okloom init: ${baseBranchHint(resolved.reason)}\n`);
    return 1;
  }
  const base = resolved.branch;
  const fetched = git(["fetch", "--quiet", REMOTE, base], info.top);
  if (!fetched.ok) {
    output.stderr(`okloom init: ${REMOTE} から ${base} を取得できません: ${fetched.err}\n`);
    return 1;
  }
  const baseCommit = mustGit(
    ["rev-parse", "--verify", `refs/remotes/${REMOTE}/${base}^{commit}`],
    info.top,
  );
  const runId = newRunId(now);
  const branch = `okloom/scaffold-${runId}`;
  const worktree = join(repoStateDir(env, info.top), "worktrees", runId);
  mkdirPrivate(dirname(worktree));
  const added = git(["worktree", "add", "--quiet", "-b", branch, worktree, baseCommit], info.top);
  if (!added.ok) {
    output.stderr(`okloom init: worktree を作れません: ${added.err}\n`);
    return 1;
  }
  guardWorktree(worktree);
  output.stdout(
    `ベースのブランチ: ${REMOTE}/${base}（${resolved.source}。${baseCommit.slice(0, 12)}）\nworktree: ${worktree}\nブランチ: ${branch}\n`,
  );
  let keepWorktree = true;
  const removeWorktree = (): void => {
    discardWorktree(info.top, worktree);
    git(["branch", "-D", branch], info.top);
  };
  try {
    const stack = readStackFile(worktree);
    if (!stack.ok) {
      output.stderr(`okloom init: ${REMOTE}/${base} の ${stack.reason}\n`);
      keepWorktree = false;
      return 1;
    }
    const projectPath = stack.value.projects[0]?.path ?? ".";
    const target = scaffoldTargetOf(stack.value, (path) =>
      existsSync(join(worktree, projectPath, path)),
    );
    if (!target.ok) {
      output.stderr(
        `okloom init: ${REMOTE}/${base} の ${STACK_FILE} からは骨組みを作りません:\n${target.problems.map((p) => `  - ${p}\n`).join("")}`,
      );
      keepWorktree = false;
      return 1;
    }
    const adr = readAdr(worktree, options.adr);
    if (typeof adr === "string") {
      output.stderr(`okloom init: ${adr}\n`);
      keepWorktree = false;
      return 1;
    }
    const exit = await build({
      options,
      output,
      env,
      top: info.top,
      base: { branch: base, commit: baseCommit },
      runId,
      branch,
      worktree,
      target: target.value,
      stackFile: stack.value,
      adr,
      now,
    });
    if (exit === 0) keepWorktree = false;
    return exit;
  } catch (error) {
    output.stderr(`okloom init: ${messageOf(error)}\n`);
    return 1;
  } finally {
    if (keepWorktree) {
      output.stdout(
        `worktree ${worktree}（ブランチ ${branch}）は調べられるよう残しました。要らなければ okloom clean --worktree "${worktree}" --branches --force で消してください\n`,
      );
    } else {
      removeWorktree();
    }
  }
}

async function build(input: {
  readonly options: ScaffoldOptions;
  readonly output: Output;
  readonly env: NodeJS.ProcessEnv;
  readonly top: string;
  readonly base: { readonly branch: string; readonly commit: string };
  readonly runId: string;
  readonly branch: string;
  readonly worktree: string;
  readonly target: ScaffoldTarget;
  readonly stackFile: StackFile;
  readonly adr: { path: string; text: string } | null;
  readonly now: Date;
}): Promise<number> {
  const { options, output, env, top, base, runId, branch, worktree, target, stackFile, adr, now } =
    input;
  const projectDir = target.project.path;
  const workDir = projectDir === "." ? worktree : join(worktree, projectDir);
  const runDir = join(scaffoldRunsDirOf(top), runId);
  mkdirPrivate(runDir);
  const config = scaffoldConfigOf();
  const sections = scaffoldSections(target, adr);
  const strategy = chooseStrategy({
    config,
    issue: { body: sections.goal, done: sections.done, labels: [], incident: null },
    history: null,
  });
  const log = new RunLog(runDir, {
    version: RUN_RECORD_VERSION,
    runId,
    repoRoot: top,
    projectDir,
    base,
    issue: { number: 0, title: "新規アプリの骨組み", url: "" },
    branch,
    worktree,
    maxFailures: config.maxFailures,
    startedAt: now.toISOString(),
    finishedAt: null,
    durationMs: null,
    status: "running",
    reason: null,
    attempts: [],
    commits: [],
    pullRequest: null,
    approval: null,
    merge: null,
    budget: {
      maxCostUsd: config.budget.maxCostUsd,
      maxDurationMs: config.budget.maxMinutes * 60_000,
      exceeded: null,
    },
    modes: config.modes,
    verification: null,
    retryOf: null,
    environmentFailure: null,
    quarantined: false,
    readiness: null,
    eval: null,
    strategy,
    incident: null,
    investigation: null,
    stop: null,
    scaffold: { adr: adr?.path ?? null },
  });
  const finish = finishOf(log, base.commit, worktree);
  // 本番の認証情報は渡さない。依存は公開から 7 日以上たった版にだけ解決させる（decisions.md「#346」）
  const childEnv: NodeJS.ProcessEnv = {
    ...withoutStagingAliases(withoutCredentials(env, null)),
    ...resolutionEnv(target, now),
  };
  const cost = (): number | null => {
    const known = knownCostsUsd(log.record);
    return known.length === 0 ? null : known.reduce((sum, c) => sum + c, 0);
  };
  const runs = options.runs ?? DEFAULT_RUNS;
  const timeoutSeconds = options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;

  const passed = async (result: PassedResult): Promise<number> => {
    const skeletonCommit = result.headCommit;
    output.stdout(
      `骨組みが合格しました（${skeletonCommit.slice(0, 12)}）。評価セットと設定を足します\n`,
    );
    // 1. 共通の評価セット（ベースは骨組みのコミット）
    const evals = installCommonEvals(workDir, skeletonCommit);
    mustGit(["add", "--", ...evals], workDir);
    commitAsOkloom("初期の評価セット（Okloom に同梱した共通の評価セット）", workDir);
    // push するのは、作った直後に確かめたコミット。この後のコマンドが HEAD を動かしても載せない（#446）
    const inRepo = (paths: readonly string[]): string[] =>
      paths.map((path) => posix.join(projectDir, path));
    let head = ownCommit(worktree, skeletonCommit, inRepo(evals));
    // 2. コマンドを動かして報告と設定を作る（okloom init --commands --run と同じ処理）
    // 作業役が書いたコマンドの宣言（パックのない言語）を、消す前に読んでおく。未確認の項目と PR の本文に出典を残す
    const discovered =
      discoverCommands(repoViewOf(workDir), stackFile, { declared: true })[0] ?? null;
    const unverified = unverifiedOf(target, discovered);
    const declaredText = readDeclared(workDir);
    const commandsExit = await commandsCommand(
      {
        root: workDir,
        run: true,
        runs,
        timeoutSeconds,
        json: false,
        now: options.now,
        declaredCommands: true,
      },
      prefixed(output, "  "),
    );
    const readiness = readReadinessFile(workDir);
    const report = readiness.ok
      ? (readiness.value.projects.find((p) => p.path === ".") ?? null)
      : null;
    const rendered = renderConfig(report);
    const configProblems = readiness.ok
      ? rendered.problems
      : [`${READINESS_FILE} を作れませんでした（終了コード ${commandsExit}）: ${readiness.reason}`];
    const added = [READINESS_FILE];
    if (rendered.text !== null) {
      writeInside(workDir, CONFIG_FILE, rendered.text);
      added.push(CONFIG_FILE);
    }
    const present = added.filter((file) => existsSync(join(workDir, file)));
    // 宣言のファイルは、設定（.okloom/config.json）を作ったら消す。設定の正本は .okloom/config.json で、
    // 出典は PR の本文と準備の報告（readiness.json の根拠）に残す（decisions.md「#346」）
    const removeDeclared = declaredText !== null && rendered.text !== null;
    if (removeDeclared) mustGit(["rm", "--quiet", "--", SCAFFOLD_COMMANDS_FILE], workDir);
    if (present.length > 0 || removeDeclared) {
      if (present.length > 0) mustGit(["add", "--", ...present], workDir);
      commitAsOkloom("Okloom の設定と準備の報告（okloom init --commands --run）", workDir);
      const written = removeDeclared ? [...present, SCAFFOLD_COMMANDS_FILE] : present;
      head = ownCommit(worktree, head, inRepo(written));
    }
    // 3. 準備完了の判定（okloom ready と同じ）
    const judged = judgeReadiness(workDir);
    const ready = judged.ok ? judged.result : null;
    output.stdout(
      ready === null
        ? `準備完了を判定できませんでした: ${judged.ok ? "" : judged.reason}\n`
        : `準備完了の判定: ${ready.ready ? "準備完了" : "準備完了ではない"}\n`,
    );
    // 4. 依存と監査（PR の本文に載せる）
    const scratch = mkdtempSync(join(tmpdir(), "okloom-scaffold-"));
    const knowledge = target.knowledge;
    let audit: AuditResult | null = null;
    try {
      if (knowledge !== null) {
        audit = await runAudit(
          shellExecutor(join(scratch, "logs")),
          knowledge.scaffold.audit.command,
          workDir,
          timeoutSeconds * 1000,
        );
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
    const dependencies =
      knowledge === null ? null : lockedDependencies(workDir, knowledge.scaffold.lockReader);
    // 5. push して PR
    assertReadyToPush(worktree, base.commit, head);
    const pushed = git(["push", "--quiet", REMOTE, `${head}:refs/heads/${branch}`], worktree);
    if (!pushed.ok) {
      finish("failed", `${REMOTE} に push できません: ${pushed.err}`);
      output.stderr(`okloom init: ${REMOTE} に push できません: ${pushed.err}\n`);
      return 1;
    }
    const forge = openForge({ cwd: top, repo: options.repo, env });
    forge.ensureLabels();
    const url = forge.createPullRequest({
      base: base.branch,
      head: branch,
      title: SCAFFOLD_PR_TITLE,
      body: withHiddenSection(
        formatScaffoldPullRequestBody({
          target,
          adr: adr?.path ?? null,
          base,
          skeletonCommit,
          evals,
          configWritten: rendered.text !== null,
          configProblems,
          ready,
          readyProblem: judged.ok ? null : judged.reason,
          dependencies,
          fetchedOn: now.toISOString().slice(0, 10),
          cutoff: resolutionCutoff(now),
          audit,
          unverified,
          declared: declaredText,
          declaredRemoved: removeDeclared,
          summary: result.workerSummary,
          evaluation: result.evaluation?.verdict?.summary ?? null,
          costUsd: cost(),
        }),
        worktree,
        base.commit,
        head,
      ),
      labels:
        ready?.ready === true && unverified.length === 0
          ? [LABEL_NEEDS_REVIEW]
          : [LABEL_NEEDS_REVIEW, LABEL_NEEDS_HUMAN],
    });
    finish("pr_created", null, { pullRequest: url });
    output.stdout(
      `PR を作りました（${LABEL_NEEDS_REVIEW}。自動マージしません。squash しないで取り込んでください）: ${url}\n`,
    );
    return 0;
  };

  try {
    return await attemptLoop({
      issue: { number: 0, title: "新規アプリの骨組み", url: "" },
      sections,
      config,
      projectDir,
      baseCommit: base.commit,
      baseIn: "origin",
      branch,
      worktree,
      runDir,
      env: childEnv,
      output,
      log,
      budget: new Budget(config.budget, Date.parse(log.record.startedAt)),
      stackNotes: undefined,
      strategy,
      incident: null,
      scaffold: { workerSection: scaffoldWorkerSection(target, now) },
      outlet: {
        handOff: (headline) => {
          finish("needs_human", headline);
          output.stderr(`okloom init: 骨組みを作れませんでした: ${headline}\n`);
          return 1;
        },
        returnIssue: (failure) => {
          const reason = environmentFailureReason(failure);
          finish("returned", reason, { environmentFailure: failure });
          output.stderr(`okloom init: ${reason}\n`);
          return 1;
        },
        passed,
      },
    });
  } catch (error) {
    if (log.record.status === "running") finish("failed", messageOf(error));
    throw error;
  } finally {
    if (log.record.status === "running") finish("failed", "結末を書かずに止まりました");
  }
}

/** `okloom init --scaffold-verify <段>`：検証ゲートの中で骨組みを確かめる（scaffold.ts の verifyScaffold） */
export async function scaffoldVerifyCommand(
  stage: string,
  cwd: string,
  output: Output,
): Promise<number> {
  if (stage !== "setup" && stage !== "check" && stage !== "e2e") {
    output.stderr(`okloom init: --scaffold-verify は setup・check・e2e のどれかです: ${stage}\n`);
    return 1;
  }
  const top = git(["rev-parse", "--show-toplevel"], cwd);
  if (!top.ok) {
    output.stderr(`okloom init: git のリポジトリの中で動かしてください: ${top.err}\n`);
    return 1;
  }
  const repoTop = resolve(top.out);
  const stack = readStackFile(repoTop);
  if (!stack.ok) {
    output.stderr(`okloom init: ${stack.reason}\n`);
    return 1;
  }
  const scratch = mkdtempSync(join(tmpdir(), "okloom-scaffold-verify-"));
  try {
    const result = await verifyScaffold({
      stage,
      stack: stack.value,
      repoTop,
      execute: shellExecutor(join(scratch, "logs")),
      timeoutMs: DEFAULT_TIMEOUT_SECONDS * 1000,
      say: output.stdout,
    });
    if (result.ok) return 0;
    output.stderr(
      `骨組みの確かめ（${stage}）で直すこと:\n${result.problems.map((p) => `- ${p}\n`).join("")}`,
    );
    return 1;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
