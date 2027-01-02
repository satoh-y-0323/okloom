/**
 * `okloom poc`：PoC の流れ（docs/architecture.md 3 章。docs/decisions.md「#344」）。新規アプリと既存アプリで共通。
 *
 * 何度動かしても、Issue のラベルと origin のブランチから次にすることを決める（cron などで定期に動かせる）。
 *
 * 1. 新しい PoC の Issue（ラベル okloom:poc）：書いた人の権限と見出し（poc.ts）を確かめ、案ごとに別々の worktree と
 *    ブランチ（`okloom/poc-<番号>-<案>-<実行 ID>`）で、`okloom run` と同じ試行のループ（run.ts の attemptLoop）を
 *    並べて動かす。検証は E2E のスモークテストと評価役だけに緩め（型・lint・テストは動かさない）、差分テスト・性能・
 *    ステージング・承認判定・PR・自動マージは動かさない。合格した試作は、証拠（poc/evidence/）を別のコミットに足して
 *    push する（PR は作らず、main にマージしない）。作れなかった試作も、コミットがあれば push する。全部が終わったら、
 *    案ごとの結果・指標・スクリーンショット・費用と時間を並べたコメントを Issue に書き、okloom:poc-ready を付ける
 * 2. 選ぶ（okloom:poc-ready）：比べた結果のコメントの後に、書き込み権限のある人が「## 選んだ案」「## 理由」を書いたら、
 *    ADR（設定の poc.adrDir。既定 docs/adr/<番号>-poc.md）を足す PR を作り（okloom:needs-review。自動マージしない）、
 *    選ばれなかった試作のブランチと worktree を片付けて okloom:poc-decided を付ける
 * 3. 捨てる日を過ぎた：残っている試作のブランチと worktree をすべて片付け、okloom:poc-discarded を付ける。選ばれて
 *    いなければ人に回す
 *
 * 本番の認証情報は、`okloom run` と同じく作業役・ゲート・評価役の環境から除く（cloud-env.ts と、ステージングの別名・
 * 調査キットの認証情報）。試作の実行記録は okloom/poc/<Issue 番号>/<実行 ID>/ に置き、`okloom metrics` には数えない。
 *
 * `okloom poc smoke` は、検証ゲートが試作のプロジェクトのディレクトリで動かす内部のコマンドで、作業役が書いた
 * poc/smoke.json のコマンドを動かす。
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Budget } from "./budget.ts";
import { assertUnchanged, inOkloomHome } from "./clean.ts";
import type { Output } from "./cli.ts";
import { withoutCloudCredentials } from "./cloud-env.ts";
import { commitFilesOn } from "./commit-files.ts";
import { assertReadyToPush } from "./commit-view.ts";
import {
  ConfigError,
  configPathInRepo,
  DEFAULT_POC_ADR_DIR,
  type OkloomConfig,
  POC_ENV,
  POC_EVIDENCE_DIR,
  projectCommandEnv,
  readResolvedConfigAtRef,
  validateConfig,
} from "./config.ts";
import {
  type Forge,
  ForgeError,
  type Issue,
  LABEL_IN_PROGRESS,
  LABEL_NEEDS_HUMAN,
  LABEL_NEEDS_REVIEW,
  LABEL_POC,
  LABEL_POC_DECIDED,
  LABEL_POC_DISCARDED,
  LABEL_POC_READY,
} from "./forge.ts";
import { createE2eTurn, type E2eTurn } from "./gate.ts";
import { hiddenInIncoming, hiddenIssueComment } from "./hidden-characters.ts";
import { withoutCredentials } from "./investigation.ts";
import { openForge } from "./open-forge.ts";
import { createOutgoing, unsafeReasons } from "./outgoing.ts";
import {
  adrDocument,
  adrPathOf,
  adrPullRequestBody,
  allFailedComment,
  answeredInvalidIds,
  COMPARISON_MARKER,
  type ComparisonData,
  comparisonComment,
  invalidChoiceComment,
  isPastDiscardDate,
  type LinkOf,
  optionOfBranch,
  POC_METRICS_FILE,
  POC_SMOKE_FILE,
  type PocChoice,
  type PocIssue,
  type PocOption,
  type PrototypeResult,
  parseChoice,
  parseComparisonData,
  parsePocIssue,
  parseSmokeFile,
  pocBranchOf,
  pocBranchPrefix,
  pocSections,
  pocWorkerSection,
  readMetrics,
  type SmokeSource,
  smokeSourceOf,
  WITHHELD_FILE,
} from "./poc.ts";
import { mkdirPrivate } from "./private-dir.ts";
import { productionCommandsIn } from "./production-commands.ts";
import {
  committedEvidence,
  MAX_CHECKED_BYTES,
  splitEvidence,
  type WithheldEvidence,
} from "./publishable-evidence.ts";
import { knownCostsUsd, RUN_RECORD_VERSION, readRunRecords, runsDirOf } from "./records.ts";
import { claimLockName, LockError, originLocks } from "./remote-lock.ts";
import { originRemote } from "./repo-remote.ts";
import {
  attemptLoop,
  environmentFailureReason,
  finishOf,
  newRunId,
  type PassedResult,
  RunError,
  RunLog,
  repoStateDir,
  unsafeCommitMessagesAt,
} from "./run.ts";
import { writeInside, writeJsonRecord } from "./safe-write.ts";
import { withoutStagingAliases } from "./staging.ts";
import { createStopGuard, STOP_EXIT_CODE, stopFileOf } from "./stop.ts";
import { chooseStrategy, withStructure } from "./strategy.ts";
import {
  commentWriters,
  issueWriters,
  judgeComment,
  judgeIssue,
  readPermissions,
  untrustedIssueComment,
} from "./trust.ts";
import {
  assertCloneSettled,
  guardWorktree,
  runGit,
  WorktreeChangedError,
} from "./worktree-guard.ts";
import {
  assertRemovable,
  canonical,
  isEmptyDir,
  removeWorktree,
  WorktreeRemovalError,
} from "./worktree-removal.ts";

export const POC_HELP = `使い方: okloom poc [オプション]

PoC の Issue（ラベル ${LABEL_POC}）を進める。何度動かしても、Issue のラベルと origin のブランチから次にすることを決める。

  新しい PoC の Issue  案ごとの試作を、別々の worktree とブランチで並べて作り、E2E のスモークテストと評価役で
                       確かめ、比べた結果（指標・スクリーンショット・費用と時間）を Issue にコメントする
                       （${LABEL_POC_READY}）。試作は push するが、PR は作らず main にマージしない
  選ぶのを待つ Issue   比べた結果のコメントの後に、書き込み権限のある人が「## 選んだ案」と「## 理由」を書いたら、
                       ADR を足す PR を作り（自動マージしない）、選ばれなかった試作を片付ける（${LABEL_POC_DECIDED}）
  捨てる日を過ぎた     残っている試作のブランチと worktree をすべて片付ける（${LABEL_POC_DISCARDED}）

PoC の Issue の見出し: ゴール・理由・案（### A：名前 で 2〜4 案）・比べる観点と指標（\`名前\` と、大きいほうが
よいか小さいほうがよいか）・捨てる日（YYYY-MM-DD）。任意で スモークテスト（コードブロックに 1 行 1 コマンド）・参考。
スモークテストは、Issue に書いたもの → 設定の E2E → 作業役が試作に書いた ${POC_SMOKE_FILE} の順に決める。

終了コード: 0 = 進めた（または進める Issue がない）、1 = 人に回した Issue か失敗がある、3 = 緊急停止中

オプション:
  --issue <番号>   この Issue だけを進める
  --project <dir>  リポジトリのルートから見たプロジェクトのディレクトリ（既定: いまのディレクトリ）
  --base <branch>  試作のベースのブランチ（既定: origin の既定のブランチ）
  --repo <o/r>     Issue を読むリポジトリ（既定: 環境変数 GH_REPO か origin から決める）
  -h, --help       この説明を表示する

環境変数は okloom run と同じ（okloom run --help）。お試しモード（--local）では使えない。
`;

export const POC_SMOKE_HELP = `使い方: okloom poc smoke --base <commit> [--measure-only]

検証ゲートが PoC の試作のプロジェクトのディレクトリで動かす内部のコマンド。作業役が書いた ${POC_SMOKE_FILE} の
setup → smoke → measure を、shell を通して順に動かす。--measure-only なら measure だけを動かし、${POC_SMOKE_FILE}
がなければ何もしない。本番に触れるコマンド（組み込みの規則と、--base のコミットの設定の production.deny）は
動かさない。
`;

/** okloom poc の入口 */
export async function pocEntry(
  args: readonly string[],
  output: Output,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): Promise<number> {
  if (args[0] === "smoke") return smokeCommand(args.slice(1), output, cwd);
  let values: {
    issue?: string;
    project?: string;
    base?: string;
    repo?: string;
    local?: boolean;
    help?: boolean;
  };
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        issue: { type: "string" },
        project: { type: "string" },
        base: { type: "string" },
        repo: { type: "string" },
        local: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    output.stderr(`okloom poc: ${messageOf(error)}\n\n${POC_HELP}`);
    return 1;
  }
  if (values.help === true) {
    output.stdout(POC_HELP);
    return 0;
  }
  if (values.local === true) {
    output.stderr(
      "okloom poc: お試しモード（--local）では使えません（手元のファイルの Issue には、人が案を選ぶコメントがありません）\n",
    );
    return 1;
  }
  let only: number | undefined;
  if (values.issue !== undefined) {
    only = Number(values.issue);
    if (!Number.isInteger(only) || only < 1) {
      output.stderr(`okloom poc: --issue には Issue の番号を指定してください: ${values.issue}\n`);
      return 1;
    }
  }
  try {
    return await executePoc(
      { issue: only, project: values.project, base: values.base, repo: values.repo },
      output,
      env,
      cwd,
    );
  } catch (error) {
    if (
      error instanceof RunError ||
      error instanceof ForgeError ||
      error instanceof ConfigError ||
      error instanceof WorktreeChangedError ||
      error instanceof LockError
    ) {
      output.stderr(`okloom poc: ${error.message}\n`);
      return 1;
    }
    throw error;
  }
}

type PocOptions = {
  readonly issue: number | undefined;
  readonly project: string | undefined;
  readonly base: string | undefined;
  readonly repo: string | undefined;
};

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function git(args: readonly string[], cwd: string): string {
  const result = runGit(args, {
    cwd,
  });
  if (result.error !== undefined)
    throw new RunError(`git を起動できません: ${result.error.message}`);
  if (result.status !== 0) {
    throw new RunError(`git ${args.join(" ")} が失敗しました: ${result.stderr.trim()}`);
  }
  return result.stdout.trim();
}

/** 試作の実行記録の置き場所（`<git の共通ディレクトリ>/okloom/poc/<Issue 番号>`）。hook の stateDirOf と同じ */
export function pocRunsDirOf(cwd: string, issueNumber: number): string {
  return join(runsDirOf(cwd), "..", "poc", String(issueNumber));
}

/** ADR の PR のブランチ（試作のブランチの頭と重ねない。片付けで消さないため） */
export function adrBranchOf(issueNumber: number, runId: string): string {
  return `okloom/adr-${issueNumber}-${runId}`;
}

/** 検証ゲートが動かす、作業役の poc/smoke.json を動かすコマンド（この CLI 自身） */
function smokeRunner(baseCommit: string, measureOnly: boolean): string {
  const script = fileURLToPath(new URL("./okloom.js", import.meta.url));
  return `"${process.execPath}" "${script}" poc smoke --base ${baseCommit}${measureOnly ? " --measure-only" : ""}`;
}

/**
 * ベースのコミットの設定（組織パックを重ねたもの）を読む。新規アプリの PoC では、ベースに設定がないことがある
 * （そのときは null。既定値で動かす）
 */
export function readPocConfig(
  repoDir: string,
  baseCommit: string,
  projectDir: string,
): OkloomConfig | null {
  const hasConfig =
    runGit(["cat-file", "-e", `${baseCommit}:${configPathInRepo(projectDir)}`], {
      cwd: repoDir,
    }).status === 0;
  return hasConfig
    ? readResolvedConfigAtRef({ repoDir, ref: baseCommit, projectDir }).config
    : null;
}

/** 設定のない（新規アプリの）PoC の土台の設定 */
function emptyConfig(): OkloomConfig {
  const result = validateConfig({
    version: 1,
    check: { commands: ["true"] },
    e2e: { commands: ["true"], evidence: [POC_EVIDENCE_DIR] },
    issueLabels: [LABEL_POC],
  });
  if (!result.ok) throw new RunError(`PoC の設定を組めません: ${result.problems.join("、")}`);
  return result.config;
}

/** 残した試作の worktree で、証拠の出力と見なす置き場所を決める設定 */
function withPocEvidence(project: OkloomConfig | null): OkloomConfig {
  const base = project ?? emptyConfig();
  const evidence = [...new Set([...base.e2e.evidence, POC_EVIDENCE_DIR])];
  return { ...base, e2e: { ...base.e2e, evidence } };
}

/**
 * 試作の検証に使う設定を組む（decisions.md「#344」）。check は動かさず、E2E はスモークテストだけにし、評価役は動かす。
 * 差分テスト・性能・ステージング・承認判定・障害の流れ・依存の脆弱性は使わない
 */
export function pocConfigOf(
  project: OkloomConfig | null,
  poc: PocIssue,
  source: SmokeSource,
  baseCommit: string,
): OkloomConfig {
  if (!/^[0-9a-f]{7,64}$/.test(baseCommit)) {
    throw new RunError(`ベースのコミット ID が不正です: ${baseCommit}`);
  }
  const base = project ?? emptyConfig();
  const commands =
    source === "issue"
      ? [...poc.smoke, smokeRunner(baseCommit, true)]
      : source === "config"
        ? [...base.e2e.commands, smokeRunner(baseCommit, true)]
        : [smokeRunner(baseCommit, false)];
  const evidence =
    source === "config"
      ? [...new Set([...base.e2e.evidence, POC_EVIDENCE_DIR])]
      : [POC_EVIDENCE_DIR];
  return {
    ...base,
    setup: project?.setup ?? [],
    check: { commands: [] },
    e2e: {
      commands,
      evidence,
      tests: [],
      platforms: source === "config" ? base.e2e.platforms : {},
    },
    approval: null,
    vulnerabilityAlerts: { enabled: false },
    incident: null,
    investigation: null,
    perf: null,
    staging: null,
    modes: { ...base.modes, check: "off", e2e: "enforce", evaluator: "enforce" },
  };
}

/** Issue の URL から、ブランチとファイルの画面への URL を作る（GitHub と GitLab。わからなければ作らない） */
export function linksOf(issueUrl: string): LinkOf {
  const encode = (path: string): string => path.split("/").map(encodeURIComponent).join("/");
  const github = /^(https:\/\/[^/]+\/[^/]+\/[^/]+)\/issues\/\d+$/.exec(issueUrl);
  if (github !== null && !issueUrl.includes("/-/")) {
    const root = github[1] ?? "";
    return {
      branch: (branch) => `${root}/tree/${encode(branch)}`,
      file: (branch, path) => `${root}/blob/${encode(branch)}/${encode(path)}?raw=true`,
    };
  }
  const gitlab = /^(https:\/\/.+)\/-\/issues\/\d+$/.exec(issueUrl);
  if (gitlab !== null) {
    const root = gitlab[1] ?? "";
    return {
      branch: (branch) => `${root}/-/tree/${encode(branch)}`,
      file: (branch, path) => `${root}/-/raw/${encode(branch)}/${encode(path)}`,
    };
  }
  return { branch: () => null, file: () => null };
}

const IMAGE = /\.(png|jpe?g|gif|webp|svg)$/i;

type Shared = {
  readonly env: NodeJS.ProcessEnv;
  readonly repoRoot: string;
  readonly projectDir: string;
  readonly baseBranch: string;
  readonly baseCommit: string;
  readonly config: OkloomConfig | null;
  readonly forge: Forge;
  readonly output: Output;
  readonly now: Date;
};

async function executePoc(
  options: PocOptions,
  output: Output,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<number> {
  const repoRoot = git(["rev-parse", "--show-toplevel"], cwd);
  const prefix = git(["rev-parse", "--show-prefix"], cwd).replace(/\/$/, "");
  const projectDir =
    (options.project ?? prefix)
      .replaceAll("\\", "/")
      .replace(/^\.\/?/, "")
      .replace(/\/+$/, "") || ".";
  const remote = originRemote(repoRoot, { repo: options.repo, env, git });
  const resolved = remote.resolveBase(options.base);
  if (!resolved.ok) throw new RunError(remote.baseHint(resolved.reason));
  const baseBranch = resolved.branch;
  const baseCommit = remote.baseCommit(baseBranch);
  const config = readPocConfig(repoRoot, baseCommit, projectDir);
  output.stdout(
    `ベースのブランチ: ${remote.baseLabel(baseBranch)}（${resolved.source}）。設定: ${config === null ? "なし（既定値で動かします）" : configPathInRepo(projectDir)}\n`,
  );
  const forge = openForge({ cwd: repoRoot, repo: options.repo, env });
  const stopGuard = createStopGuard(stopFileOf(repoRoot), forge, output);
  if (stopGuard("pick") !== null) {
    output.stderr("okloom poc: 緊急停止中なので、PoC を進めません。再開は okloom resume\n");
    return STOP_EXIT_CODE;
  }
  const issues = forge
    .listOpenIssues([LABEL_POC])
    .filter((issue) => options.issue === undefined || issue.number === options.issue);
  if (issues.length === 0) {
    output.stdout(`進める PoC の Issue はありません（ラベル: ${LABEL_POC}）\n`);
    return 0;
  }
  assertCloneSettled(repoRoot);
  forge.ensureLabels();
  const shared: Shared = {
    env,
    repoRoot,
    projectDir,
    baseBranch,
    baseCommit,
    config,
    forge,
    output,
    now: new Date(),
  };
  let exitCode = 0;
  for (const issue of issues) {
    const code = await processIssue(shared, issue, stopGuard);
    if (code === STOP_EXIT_CODE) return STOP_EXIT_CODE;
    if (code !== 0) exitCode = 1;
  }
  return exitCode;
}

/** Issue を人に回す */
function handOffIssue(shared: Shared, issue: Issue, body: string): number {
  shared.forge.comment(issue.number, body);
  shared.forge.editLabels(issue.number, {
    add: [LABEL_NEEDS_HUMAN],
    remove: [LABEL_IN_PROGRESS],
  });
  shared.output.stderr(`Issue #${issue.number} を人に回しました\n`);
  return 1;
}

async function processIssue(
  shared: Shared,
  listed: Issue,
  stopGuard: ReturnType<typeof createStopGuard>,
): Promise<number> {
  const { forge, output } = shared;
  const labels = forge.issueLabels(listed.number);
  const skip = [LABEL_IN_PROGRESS, LABEL_NEEDS_HUMAN, LABEL_POC_DISCARDED].find((label) =>
    labels.includes(label),
  );
  if (skip !== undefined) {
    output.stdout(`Issue #${listed.number} は ${skip} が付いているので飛ばします\n`);
    return 0;
  }
  // 書いた人と書き換えた人の全員に書き込み権限があるときだけ受け付ける（decisions.md「M2 #58」）
  const content = forge.issueContent(listed.number);
  const permissions = readPermissions(forge, issueWriters(content));
  const trust = judgeIssue(content, permissions);
  if (!trust.accepted) {
    return handOffIssue(shared, listed, untrustedIssueComment(trust.rejected, LABEL_NEEDS_HUMAN));
  }
  const issue: Issue = { ...listed, title: content.title, body: content.body, labels };
  const parsed = parsePocIssue(content.body);
  if (!parsed.ok) {
    return handOffIssue(
      shared,
      issue,
      `Okloom はこの PoC の Issue を進めませんでした。次を直してから、ラベル \`${LABEL_NEEDS_HUMAN}\` を外してください:\n\n${parsed.problems.map((p) => `- ${p}`).join("\n")}`,
    );
  }
  const poc = parsed.poc;
  if (isPastDiscardDate(poc.discardDate, shared.now))
    return discard(shared, issue, poc, permissions);
  if (labels.includes(LABEL_POC_DECIDED)) {
    output.stdout(
      `Issue #${issue.number} は案が選ばれています。選んだ案の試作は捨てる日（${poc.discardDate}）まで残します\n`,
    );
    return 0;
  }
  // 見えない文字に指示を隠した文を、作業役に渡さない（decisions.md「#481」）。片付けは止めない
  const hidden = hiddenInIncoming([
    { where: "題名", text: content.title },
    { where: "本文", text: content.body },
  ]);
  if (hidden.length > 0) {
    return handOffIssue(shared, issue, hiddenIssueComment(hidden, LABEL_NEEDS_HUMAN));
  }
  if (labels.includes(LABEL_POC_READY)) return decide(shared, issue, poc, permissions);
  return build(shared, issue, poc, stopGuard);
}

/** 1. 案ごとの試作を並べて作り、比べた結果をコメントする */
async function build(
  shared: Shared,
  issue: Issue,
  poc: PocIssue,
  stopGuard: ReturnType<typeof createStopGuard>,
): Promise<number> {
  const { forge, output, env, repoRoot } = shared;
  // 別の clone・別のマシンの実行と取り合わない（decisions.md「#334」）
  const locks = originLocks(repoRoot, env);
  const claimName = claimLockName(issue.number);
  const taken = locks.tryTake(claimName, {
    runId: newRunId(),
    takenAt: new Date().toISOString(),
    by: null,
  });
  if (taken.kind !== "taken") {
    output.stdout(`Issue #${issue.number} はほかの実行が進めているので飛ばします\n`);
    return 0;
  }
  try {
    forge.editLabels(issue.number, { add: [LABEL_IN_PROGRESS] });
    const source = smokeSourceOf(poc, shared.config?.e2e.commands ?? null);
    const config = pocConfigOf(shared.config, poc, source, shared.baseCommit);
    output.stdout(
      `PoC の Issue #${issue.number}「${issue.title}」の試作を ${poc.options.length} 案（${poc.options.map((o) => o.id).join("・")}）作ります（スモークテスト: ${source}）\n`,
    );
    const limit = Math.max(1, shared.config?.maxParallelIssues ?? 3);
    const e2eTurn = poc.options.length > 1 && limit > 1 ? createE2eTurn() : undefined;
    const results: PrototypeResult[] = new Array(poc.options.length);
    let next = 0;
    let stopped = false;
    const worker = async (): Promise<void> => {
      for (;;) {
        const index = next++;
        const option = poc.options[index];
        if (option === undefined) return;
        const result = await buildPrototype(shared, issue, poc, option, {
          config,
          source,
          e2eTurn,
          stopGuard,
          parallel: limit > 1 && poc.options.length > 1,
        });
        if (result === "stopped") stopped = true;
        else results[index] = result;
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, poc.options.length) }, worker));
    if (stopped) {
      forge.editLabels(issue.number, { remove: [LABEL_IN_PROGRESS] });
      output.stderr(`緊急停止の合図があったので、Issue #${issue.number} の試作を止めました\n`);
      return STOP_EXIT_CODE;
    }
    const data: ComparisonData = {
      version: 1,
      discardDate: poc.discardDate,
      smokeSource: source,
      metrics: poc.metrics,
      results,
    };
    const passed = results.filter((r) => r.status === "passed").length;
    if (passed === 0) {
      // 比べるものがないので、理由をコメントして人に回す（decisions.md「#344」）
      forge.comment(issue.number, allFailedComment(data, linksOf(issue.url)));
      forge.editLabels(issue.number, { add: [LABEL_NEEDS_HUMAN], remove: [LABEL_IN_PROGRESS] });
      output.stderr(
        `Issue #${issue.number} の試作をすべて作れなかったので、理由をコメントして人に回しました\n`,
      );
      return 1;
    }
    forge.comment(issue.number, comparisonComment(data, linksOf(issue.url)));
    forge.editLabels(issue.number, { add: [LABEL_POC_READY], remove: [LABEL_IN_PROGRESS] });
    output.stdout(
      `Issue #${issue.number} に比べた結果を書きました（動いた案 ${passed} / ${results.length}）。人が案を選ぶのを待ちます\n`,
    );
    return 0;
  } catch (error) {
    try {
      forge.editLabels(issue.number, { remove: [LABEL_IN_PROGRESS] });
    } catch {
      // 外せなくても、元の失敗を返す
    }
    throw error;
  } finally {
    await taken.release();
  }
}

/** 試作 1 つを作る */
async function buildPrototype(
  shared: Shared,
  issue: Issue,
  poc: PocIssue,
  option: PocOption,
  run: {
    readonly config: OkloomConfig;
    readonly source: SmokeSource;
    readonly e2eTurn: E2eTurn | undefined;
    readonly stopGuard: ReturnType<typeof createStopGuard>;
    readonly parallel: boolean;
  },
): Promise<PrototypeResult | "stopped"> {
  const { env, repoRoot, projectDir, baseCommit } = shared;
  const { config, source } = run;
  const output = prefixed(shared.output, `[案 ${option.id}] `);
  const runId = newRunId();
  const runDir = join(pocRunsDirOf(repoRoot, issue.number), runId);
  const worktree = join(repoStateDir(env, repoRoot), "worktrees", runId);
  const branch = pocBranchOf(issue.number, option.id, runId);
  mkdirPrivate(runDir);
  mkdirPrivate(dirname(worktree));
  git(["worktree", "add", "--quiet", "-b", branch, worktree, baseCommit], repoRoot);
  guardWorktree(worktree);
  const sections = pocSections(issue, poc, option, source);
  const single = chooseStrategy({
    config,
    issue: { body: issue.body, done: sections.done, labels: issue.labels, incident: null },
    history: null,
  });
  const numbers = poc.options.map((_, index) => index + 1);
  const strategy = run.parallel ? withStructure(single, "parallel", numbers) : single;
  output.stdout(`worktree: ${worktree}\nブランチ: ${branch}\n`);
  const log = new RunLog(runDir, {
    version: RUN_RECORD_VERSION,
    runId,
    repoRoot,
    projectDir,
    base: { branch: shared.baseBranch, commit: baseCommit },
    issue: { number: issue.number, title: issue.title, url: issue.url },
    branch,
    worktree,
    maxFailures: config.maxFailures,
    startedAt: new Date().toISOString(),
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
    poc: { issue: issue.number, option: option.id },
  });
  const finish = finishOf(log, baseCommit, worktree);
  // 本番の認証情報は渡さない（cloud-env.ts が claude とゲートで除くのに加え、ステージングの別名と調査キットの認証情報も）
  const childEnv: NodeJS.ProcessEnv = {
    ...withoutStagingAliases(withoutCredentials(env, shared.config?.investigation ?? null)),
    [POC_ENV]: String(issue.number),
  };
  const cost = (): number | null => {
    const known = knownCostsUsd(log.record);
    return known.length === 0 ? null : known.reduce((sum, c) => sum + c, 0);
  };
  const headOf = (): string => git(["rev-parse", "HEAD"], worktree);
  // 作業役が自分でコミットした証拠も、載せてよいかを確かめる（#447）。検証ゲートは管理下の証拠を断るが、作れなかった試作と、
  // 後のコミットで消した証拠は、ここで見つける
  const evidenceIn = (head: string): readonly WithheldEvidence[] =>
    splitEvidence(
      committedEvidence({
        worktree,
        base: baseCommit,
        head,
        paths: config.e2e.evidence.map((path) =>
          projectDir === "." ? path : `${projectDir}/${path}`,
        ),
      }),
      { cwd: worktree, env },
    ).withheld;
  /** 載せなかった証拠を、名前も伏せて端末に出し、すべてを実行記録に残す */
  const tellWithheld = (withheld: readonly WithheldEvidence[], place: string): void => {
    if (withheld.length === 0) return;
    const outgoing = createOutgoing({ cwd: worktree, env });
    const listed = withheld.map((w) => ({ ...w, path: outgoing(w.path, { markdown: false }) }));
    writeJsonRecord(runDir, WITHHELD_FILE, listed);
    for (const { path, reasons } of listed) {
      output.stderr(
        `証拠 ${path.replace(/\p{Cc}/gu, "?")} は、ブランチに載せませんでした（${reasons.join("・")}）。${place}に残っています\n`,
      );
    }
  };
  /** head がベースから進んでいれば push する。push したブランチを返す */
  const pushIfCommitted = (head: string): string | null => {
    if (head === baseCommit) return null;
    const { messages: unsafe } = unsafeCommitMessagesAt({
      worktree,
      base: { commit: baseCommit, branch: shared.baseBranch },
      baseIn: "origin",
      head,
      env,
      issue: issue.number,
    });
    if (unsafe.length > 0) {
      throw new Error(
        `コミットのメッセージに push してはいけないものがあります（${unsafe.map((m) => `${m.id}: ${unsafeReasons([m]).join("・")}`).join("、")}）`,
      );
    }
    assertReadyToPush(worktree, baseCommit, head);
    git(["push", "--quiet", "origin", `${head}:refs/heads/${branch}`], worktree);
    return branch;
  };
  let result: PrototypeResult | null = null;
  /** 合格して push したコミット */
  let judged: string | null = null;
  const failed = (reason: string): number => {
    let pushed: string | null = null;
    let head: string | null = null;
    let withheld: readonly WithheldEvidence[] = [];
    try {
      // 判定した（最後の回の）コミット。検証のコマンドが動かした HEAD ではない（#446）
      head = log.record.attempts.at(-1)?.headCommit ?? headOf();
      withheld = evidenceIn(head);
      if (withheld.length === 0) pushed = pushIfCommitted(head);
      else tellWithheld(withheld, `試作は push せず、worktree（${worktree}）のブランチ`);
    } catch (error) {
      output.stderr(`作れなかった試作を push できませんでした: ${messageOf(error)}\n`);
    }
    result = {
      option: option.id,
      name: option.name,
      status: "failed",
      reason,
      branch: pushed,
      commit: pushed === null ? null : head,
      metrics: readMetrics(null, poc.metrics),
      screenshots: [],
      ...(withheld.length === 0 ? {} : { withheld }),
      costUsd: cost(),
      durationMs: log.record.durationMs,
      summary: "",
    };
    return 1;
  };
  const passed = async (passedResult: PassedResult): Promise<number> => {
    const { gate } = passedResult;
    if (evidenceIn(passedResult.headCommit).length > 0) {
      const reason =
        "作業役のコミットの履歴に、公開しないほうがよい証拠があるので、push しませんでした";
      finish("needs_human", reason);
      return failed(reason);
    }
    // 合格した証拠を試作のブランチにコミットする（スクリーンショットを Issue から見られるように）
    const evidence = gate.evidence.filter((file) => file.path.startsWith(POC_EVIDENCE_DIR));
    // 公開しないほうがよいものが見つかったファイルは載せない（#447）
    const { publishable, withheld } = splitEvidence(
      evidence.map((file) => ({
        ...file,
        content:
          file.bytes > MAX_CHECKED_BYTES ? null : readFileSync(join(gate.outDir, file.stored)),
      })),
      { cwd: worktree, env },
    );
    // 作業ツリーには写し戻さず、判定したコミットの上に証拠だけを載せる（#439）
    const prefixPath = projectDir === "." ? "" : `${projectDir}/`;
    let head = passedResult.headCommit;
    if (publishable.length > 0) {
      head = commitFilesOn({
        worktree,
        branch,
        parent: passedResult.headCommit,
        files: publishable.map((file) => ({
          path: `${prefixPath}${file.path}`,
          content: file.content,
        })),
        message: `PoC の証拠（案 ${option.id}。Okloom が検証ゲートで集めたもの）\n`,
        identity: { name: "okloom", email: "okloom@users.noreply.github.com" },
      });
    }
    const metricsFile = evidence.find((file) => file.path === POC_METRICS_FILE);
    const metrics = readMetrics(
      metricsFile === undefined
        ? null
        : readFileSync(join(gate.outDir, metricsFile.stored), "utf8"),
      poc.metrics,
    );
    finish("passed", null);
    const pushed = pushIfCommitted(head);
    judged = head;
    result = {
      option: option.id,
      name: option.name,
      status: "passed",
      reason: null,
      branch: pushed,
      commit: pushed === null ? null : head,
      metrics,
      screenshots: publishable
        .filter((file) => file.kind === "image" || IMAGE.test(file.path))
        .map((file) => `${prefixPath}${file.path}`),
      ...(withheld.length === 0
        ? {}
        : {
            withheld: withheld.map((w) => ({ ...w, path: `${prefixPath}${w.path}` })),
            ...(publishable.some((file) => file.path !== POC_METRICS_FILE)
              ? {}
              : { evidenceMissing: true as const }),
          }),
      costUsd: cost(),
      durationMs: log.record.durationMs,
      summary: passedResult.evaluation?.verdict?.summary ?? passedResult.workerSummary,
    };
    tellWithheld(withheld, `実行記録（${gate.outDir}）`);
    output.stdout(`試作を push しました: ${branch}\n`);
    return 0;
  };
  try {
    await attemptLoop({
      issue: { number: issue.number, title: `${issue.title}（案 ${option.id}）`, url: issue.url },
      sections,
      config,
      projectDir,
      baseCommit,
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
      e2eTurn: run.e2eTurn,
      incident: null,
      poc: {
        workerSection: pocWorkerSection({ poc, source, smokeCommands: config.e2e.commands }),
      },
      stop: {
        guard: run.stopGuard,
        stopped: (stop) => {
          finish("stopped", "緊急停止の合図があったので止めました", { stop });
          return STOP_EXIT_CODE;
        },
      },
      outlet: {
        handOff: (headline) => {
          finish("needs_human", headline);
          return failed(headline);
        },
        returnIssue: (failure) => {
          const reason = environmentFailureReason(failure);
          finish("returned", reason, { environmentFailure: failure });
          return failed(reason);
        },
        passed,
      },
    });
  } catch (error) {
    if (log.record.status === "running") finish("failed", messageOf(error));
    failed(`ランナーが失敗しました: ${messageOf(error)}`);
  }
  if (log.record.status === "running") finish("failed", "結末を書かずに止まりました");
  // 片付けるときに、手元で進めたブランチと見分ける
  try {
    log.update({ poc: { issue: issue.number, option: option.id, commit: judged ?? headOf() } });
  } catch (error) {
    output.stderr(`試作のブランチの先頭を記録できませんでした: ${messageOf(error)}\n`);
  }
  if (log.record.status === "stopped") return "stopped";
  // push したら worktree は要らない。作れなかったものは調べられるよう残す（捨てる日に片付ける）
  if (log.record.status === "passed") {
    try {
      removeWorktree(repoRoot, worktree, { force: true });
    } catch (error) {
      output.stderr(`worktree を片付けられませんでした（${worktree}）: ${messageOf(error)}\n`);
    }
  }
  return (
    result ?? {
      option: option.id,
      name: option.name,
      status: "failed",
      reason: log.record.reason ?? "結末がわかりません",
      branch: null,
      commit: null,
      metrics: readMetrics(null, poc.metrics),
      screenshots: [],
      costUsd: cost(),
      durationMs: log.record.durationMs,
      summary: "",
    }
  );
}

function prefixed(output: Output, prefix: string): Output {
  const wrap = (write: (text: string) => void) => (text: string) =>
    write(
      text
        .split("\n")
        .map((line, index, lines) =>
          index === lines.length - 1 && line === "" ? "" : `${prefix}${line}`,
        )
        .join("\n"),
    );
  return { stdout: wrap(output.stdout), stderr: wrap(output.stderr) };
}

/** 2. 人の選んだ案を読み、ADR の PR を作って、選ばれなかった試作を片付ける */
function decide(
  shared: Shared,
  issue: Issue,
  poc: PocIssue,
  permissions: Map<string, import("./trust.ts").Permission>,
): number {
  const { forge, output } = shared;
  const { comments } = forge.issueComments(issue.number);
  readPermissions(forge, comments.flatMap(commentWriters), permissions);
  const trusted = (index: number): boolean =>
    judgeComment(comments[index] as (typeof comments)[number], permissions).accepted;
  const last = comparisonsIn(comments, trusted).at(-1);
  if (last === undefined) {
    return handOffIssue(
      shared,
      issue,
      `Okloom は、この PoC の比べた結果のコメントを見つけられませんでした。ラベル \`${LABEL_POC_READY}\` を外すと、次の \`okloom poc\` が試作を作り直します。`,
    );
  }
  const { index: comparisonIndex, data: comparison } = last;
  const answered = answeredInvalidIds(comments.filter((_, i) => trusted(i)).map((c) => c.body));
  let choice: { choice: PocChoice; chooser: string } | null = null;
  for (let index = comparisonIndex + 1; index < comments.length; index++) {
    const comment = comments[index];
    if (comment === undefined || comment.body.startsWith("<!-- okloom:")) continue;
    const parsed = parseChoice(
      comment.body,
      comparison.results.map((r) => r.option),
    );
    if (parsed === null) continue;
    if (!trusted(index)) {
      output.stdout(
        `Issue #${issue.number} の案を選ぶコメントを、書き込み権限のない人が書いたので使いません\n`,
      );
      continue;
    }
    if (!parsed.ok) {
      if (!answered.has(comment.id)) {
        forge.comment(issue.number, invalidChoiceComment(comment.id, parsed.reason));
      }
      output.stdout(
        `Issue #${issue.number} の案を選ぶコメントを読めませんでした: ${parsed.reason}\n`,
      );
      return 0;
    }
    const hidden = hiddenInIncoming([{ where: "案を選ぶコメント", text: comment.body }]);
    if (hidden.length > 0) {
      return handOffIssue(shared, issue, hiddenIssueComment(hidden, LABEL_NEEDS_HUMAN));
    }
    choice = { choice: parsed.choice, chooser: comment.author?.login ?? "（不明）" };
    break;
  }
  if (choice === null) {
    output.stdout(`Issue #${issue.number} は、人が案を選ぶのを待っています\n`);
    return 0;
  }
  const chosen = comparison.results.find((r) => r.option === choice.choice.option) ?? null;
  const url = createAdrPullRequest(shared, issue, poc, comparison, choice.choice, choice.chooser);
  const { removed, kept } = removePrototypes(
    shared,
    issue.number,
    comparisonsIn(comments, trusted).map((c) => c.data),
    (option) => option !== choice.choice.option,
  );
  forge.comment(
    issue.number,
    [
      `Okloom は、選んだ案（${choice.choice.option ?? "なし"}）と理由を ADR にした PR を作りました: ${url}`,
      "",
      "この PR は自動マージしません。中身を確かめてからマージしてください。マージするとこの Issue は閉じます。",
      "",
      removed.length === 0
        ? "片付けた試作はありません。"
        : `選ばれなかった試作を片付けました: ${removed.map((b) => `\`${shownBranch(b)}\``).join("、")}`,
      keptLine(kept),
      chosen?.branch == null
        ? ""
        : `選んだ案の試作 \`${chosen.branch}\` は、捨てる日（${poc.discardDate}）まで参考に残します。`,
    ]
      .join("\n")
      .trimEnd(),
  );
  forge.editLabels(issue.number, { add: [LABEL_POC_DECIDED], remove: [LABEL_POC_READY] });
  output.stdout(`Issue #${issue.number} の ADR の PR を作りました: ${url}\n`);
  return 0;
}

/** ADR を足す PR を作る（ベースの一時的な worktree で。手元の作業ツリーは変えない） */
function createAdrPullRequest(
  shared: Shared,
  issue: Issue,
  poc: PocIssue,
  data: ComparisonData,
  choice: PocChoice,
  chooser: string,
): string {
  const { env, repoRoot, projectDir, baseCommit, forge } = shared;
  const runId = newRunId();
  const branch = adrBranchOf(issue.number, runId);
  const worktree = join(repoStateDir(env, repoRoot), "worktrees", runId);
  mkdirPrivate(dirname(worktree));
  git(["worktree", "add", "--quiet", "-b", branch, worktree, baseCommit], repoRoot);
  try {
    const adrDir = shared.config?.poc.adrDir ?? DEFAULT_POC_ADR_DIR;
    const adrPath = adrPathOf(adrDir, issue.number);
    const repoPath = projectDir === "." ? adrPath : `${projectDir}/${adrPath}`;
    const file = join(worktree, repoPath);
    if (existsSync(file)) {
      throw new RunError(
        `ADR のファイルがもうあります（${repoPath}）。中身を確かめて、人が書き足してください`,
      );
    }
    writeInside(
      worktree,
      file,
      adrDocument({
        issue,
        poc,
        data,
        choice,
        chooser,
        date: shared.now.toISOString().slice(0, 10),
      }),
    );
    git(["add", "--", repoPath], worktree);
    git(
      [
        "-c",
        "user.name=okloom",
        "-c",
        "user.email=okloom@users.noreply.github.com",
        "commit",
        "--quiet",
        "--no-verify",
        "-m",
        `PoC #${issue.number} で選んだ案を ADR に残す`,
      ],
      worktree,
    );
    git(["push", "--quiet", "origin", `HEAD:refs/heads/${branch}`], worktree);
    const chosen = data.results.find((r) => r.option === choice.option) ?? null;
    return forge.createPullRequest({
      base: shared.baseBranch,
      head: branch,
      title: `ADR: ${issue.title}`,
      closes: issue.number,
      body: adrPullRequestBody({
        issue,
        adrPath: repoPath,
        choice,
        chosenBranch: chosen?.branch ?? null,
        poc,
        chosenName: chosen?.name ?? null,
      }),
      labels: [LABEL_NEEDS_REVIEW],
    });
  } finally {
    try {
      removeWorktree(repoRoot, worktree, { force: true });
      git(["branch", "-D", branch], repoRoot);
    } catch {
      // 片付けられなくても、PR は作れている
    }
  }
}

/** 比べた結果のコメント（書き込み権限のある人か Okloom が書いたもの）の、コメントの番目とデータ */
function comparisonsIn(
  comments: readonly { readonly body: string }[],
  trusted: (index: number) => boolean,
): { readonly index: number; readonly data: ComparisonData }[] {
  return comments.flatMap((comment, index) => {
    if (!comment.body.startsWith(COMPARISON_MARKER) || !trusted(index)) return [];
    const data = parseComparisonData(comment.body);
    return data === null ? [] : [{ index, data }];
  });
}

/** そのままシェルに渡しても、ほかの意味にならない名前 */
const PLAIN_NAME = /^[A-Za-z0-9._/-]+$/;
/** コマンドの " " の中に書いても、ほかの意味にならないパス */
const PLAIN_PATH = /^[^\p{C}"'`$%!]+$/u;
/** 人に見せる名前。表示が崩れる文字は ? にする */
const shownBranch = (branch: string): string => branch.replace(/[^\p{L}\p{N}._/-]/gu, "?");

/** 残したブランチを知らせる文。手元のパスは入れない（Issue に書く） */
function keptLine(kept: readonly string[]): string {
  return kept.length === 0
    ? ""
    : `origin か手元で変更されたか、手元で取り出されている、または Okloom が作ったままと確かめられないので、残したブランチ: ${kept.map((b) => `\`${shownBranch(b)}\``).join("、")}。要らなければ、中身を確かめてから消してください。`;
}

/**
 * 試作のブランチ（origin と手元）と worktree を片付ける。remove が true を返す案のものだけ。Okloom が作ったと分かるもの
 * だけを消し、利用者が取り出した worktree と、Okloom が作った後に進んだブランチは残して知らせる（#439）
 */
export function removePrototypes(
  shared: Pick<Shared, "repoRoot" | "output" | "env" | "baseCommit">,
  issueNumber: number,
  comparisons: readonly ComparisonData[],
  remove: (option: string | null) => boolean,
): { readonly removed: string[]; readonly kept: string[] } {
  const { repoRoot, output } = shared;
  const prefix = `refs/heads/${pocBranchPrefix(issueNumber)}`;
  const matches = (branch: string): boolean => remove(optionOfBranch(issueNumber, branch));
  const records = readRunRecords(pocRunsDirOf(repoRoot, issueNumber)).runs.map(({ run }) => run);
  /** branch の先頭が、Okloom の作ったコミット（かその前・ベース）か */
  const isOurs = (branch: string, tip: string): boolean => {
    const known = [
      shared.baseCommit,
      ...records
        .filter((record) => record.branch === branch)
        .flatMap((record) => [
          record.base.commit,
          record.poc?.commit,
          ...record.commits,
          ...record.attempts.map((attempt) => attempt.headCommit),
        ]),
      ...comparisons.flatMap((data) =>
        data.results.filter((result) => result.branch === branch).map((result) => result.commit),
      ),
    ].filter((commit): commit is string => typeof commit === "string" && commit !== "");
    return (
      known.includes(tip) ||
      known.some(
        (commit) =>
          runGit(["merge-base", "--is-ancestor", tip, commit], { cwd: repoRoot }).status === 0,
      )
    );
  };
  /** isOurs が false の理由。終わりまで進まなかった実行は、作ったコミットを記録していないことがある */
  const moved = (branch: string): string =>
    records.some((record) => record.branch === branch && record.status === "running")
      ? "途中で止まったか、まだ動いている実行のもので、Okloom が作ったままかを確かめられません"
      : "Okloom が作った後に進んでいます";

  // どちらかを消す前に、origin・worktree・手元のブランチをすべて確かめる
  const parts = new Map<string, PrototypePart[]>();
  const add = (branch: string, part: PrototypePart): void => {
    parts.set(branch, [...(parts.get(branch) ?? []), part]);
  };
  // 手元の worktree とブランチ（作れなかった試作は、調べられるよう worktree を残していた）
  const localTips = new Map(
    git(["for-each-ref", "--format=%(objectname) %(refname)", prefix.replace(/-$/, "-*")], repoRoot)
      .split("\n")
      .filter((line) => line !== "")
      .map((line): [string, string] => [
        line.slice(line.indexOf(" ") + 1 + "refs/heads/".length),
        line.slice(0, line.indexOf(" ")),
      ])
      .filter(([branch]) => matches(branch)),
  );
  const localTipOf = (branch: string): string =>
    runGit(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
      cwd: repoRoot,
    }).stdout.trim();
  for (const entry of git(["worktree", "list", "--porcelain"], repoRoot).split("\n\n")) {
    const path = /^worktree (.+)$/m.exec(entry)?.[1];
    const branch = /^branch refs\/heads\/(.+)$/m.exec(entry)?.[1];
    const tip = localTips.get(branch ?? "");
    if (path === undefined || branch === undefined || tip === undefined) continue;
    const record = records.find((item) => canonical(item.worktree) === canonical(path)) ?? null;
    const ours = record !== null || inOkloomHome(path, shared.env);
    const check = (configOf?: () => OkloomConfig): void => {
      assertRemovable(repoRoot, path, { force: true });
      if (existsSync(path) && !isEmptyDir(path)) assertUnchanged(repoRoot, path, record, configOf);
    };
    const problemOf = (): string | null => {
      if (!ours) return "Okloom の worktree ではない所で取り出されています";
      if (!isOurs(branch, tip) || localTipOf(branch) !== tip) return moved(branch);
      try {
        check(() =>
          withPocEvidence(
            readPocConfig(
              repoRoot,
              record?.base.commit ?? shared.baseCommit,
              record?.projectDir ?? ".",
            ),
          ),
        );
        return null;
      } catch (error) {
        return messageOf(error);
      }
    };
    add(branch, {
      where: `worktree（${path.replace(/\p{C}/gu, "?")}）`,
      hold: problemOf(),
      how: () => {
        // 利用者の worktree は、使っている人が片付ける
        if (!ours || !PLAIN_PATH.test(path))
          return { text: "取り出した worktree を片付ける", force: false };
        const command = `okloom clean --worktree "${path}"`;
        try {
          check();
          if (record !== null && record.status !== "running")
            return { text: command, force: false };
        } catch (error) {
          if (!(error instanceof WorktreeRemovalError) || error.next !== "force")
            return { text: "上の理由を解いてから worktree を片付ける", force: false };
        }
        return { text: `${command} --force`, force: true };
      },
      remove: () => {
        // 確かめてからここまでの間に、利用者が何か書いたかもしれない
        const problem = problemOf();
        if (problem !== null) throw new Error(problem);
        // 消し切れなければ、案内のコマンドでやり直せるように登録を残す
        removeWorktree(repoRoot, path, { force: true, keepForRetry: true });
      },
    });
  }
  const busy = (path: string): string =>
    `worktree（${path.replace(/\p{C}/gu, "?")}）で、rebase か bisect の途中です`;
  for (const [branch, tip] of localTips) {
    const working = workingIn(repoRoot, branch);
    add(branch, {
      where: "手元のブランチ",
      hold: !isOurs(branch, tip) ? moved(branch) : working === null ? null : busy(working),
      how: () => ({
        text: `${working === null ? "" : "rebase か bisect を終えてから "}git branch -D ${branch}`,
        force: false,
      }),
      remove: () => {
        const now = workingIn(repoRoot, branch);
        if (now !== null) throw new Error(busy(now));
        const ref = `refs/heads/${branch}`;
        if (
          git(["worktree", "list", "--porcelain"], repoRoot).split("\n").includes(`branch ${ref}`)
        ) {
          throw new Error("ほかの worktree で取り出されています");
        }
        // 確かめた先頭から進んでいれば、消さずに失敗させる
        git(["update-ref", "--no-deref", "-d", ref, tip], repoRoot);
        // git branch -D と同じく、ブランチの設定も消す（なければ失敗するだけ）
        runGit(["config", "--local", "--remove-section", `branch.${branch}`], { cwd: repoRoot });
      },
    });
  }
  for (const line of git(["ls-remote", "--heads", "origin"], repoRoot).split("\n")) {
    const [tip = "", ref = ""] = line.split("\t");
    const branch = ref.slice("refs/heads/".length);
    if (!ref.startsWith(prefix) || !matches(branch)) continue;
    add(branch, {
      where: "origin のブランチ",
      hold: isOurs(branch, tip) ? null : moved(branch),
      how: () => ({ text: `git push origin --delete ${branch}`, force: false }),
      remove: () => {
        // 確かめた後に進んでいれば、消さずに失敗させる
        const pushed = runGit(
          ["push", "--quiet", `--force-with-lease=${ref}:${tip}`, "origin", `:${ref}`],
          { cwd: repoRoot },
        );
        if (pushed.status !== 0) throw new Error(pushed.stderr.trim());
      },
    });
  }

  const removed: string[] = [];
  const kept: string[] = [];
  for (const [branch, all] of parts) {
    let left = all;
    let reasons = all.flatMap(({ where, hold }) => (hold === null ? [] : [`${where}: ${hold}`]));
    // 1 つでも残すものがあれば、その試作はすべて残す
    for (const part of reasons.length === 0 ? all : []) {
      try {
        part.remove();
        left = left.slice(1);
      } catch (error) {
        const retry = error instanceof WorktreeRemovalError && error.next === "retry";
        reasons = [
          `${part.where}: 消せませんでした: ${messageOf(error)}${retry ? "（使っているプログラムや端末を閉じてから、もう一度片付けてください）" : ""}`,
        ];
        break;
      }
    }
    if (left.length === 0) {
      removed.push(branch);
      continue;
    }
    kept.push(branch);
    const how = left.map((part) => part.how());
    const caution = how.some(({ force }) => force)
      ? "（--force は、コミットしていない変更も消します）"
      : "";
    output.stdout(
      `残しました: ${shownBranch(branch)}（${left.map(({ where }) => where).join("・")}）\n${[...new Set(reasons)].map((reason) => `  理由: ${reason}\n`).join("")}  要らなければ、中身を確かめてから消してください${
        PLAIN_NAME.test(branch)
          ? `${caution}:\n${how.map(({ text }) => `    ${text}\n`).join("")}`
          : "（名前にふつうでない文字があるので、コマンドは出しません）\n"
      }`,
    );
  }
  return { removed: removed.sort(), kept: kept.sort() };
}

/**
 * branch の rebase か bisect の途中の worktree。なければ null。途中の worktree は、git worktree list にも for-each-ref の
 * worktreepath にもブランチの名前が出ないので、git branch -D が断るときと同じ記録を読む
 */
function workingIn(repoRoot: string, branch: string): string | null {
  const common = git(["rev-parse", "--path-format=absolute", "--git-common-dir"], repoRoot);
  const read = (path: string): string => {
    try {
      return readFileSync(path, "utf8").trim();
    } catch {
      return "";
    }
  };
  const linked = join(common, "worktrees");
  const dirs = existsSync(linked) ? readdirSync(linked).map((name) => join(linked, name)) : [];
  const ref = `refs/heads/${branch}`;
  for (const dir of [common, ...dirs]) {
    const names = [
      read(join(dir, "rebase-merge", "head-name")),
      read(join(dir, "rebase-apply", "head-name")),
      read(join(dir, "BISECT_START")),
      // git rebase --update-refs で一緒に進めるブランチ
      ...read(join(dir, "rebase-merge", "update-refs")).split(/\r?\n/),
    ];
    if (names.some((name) => name === ref || name === branch))
      return dirname(dir === common ? common : read(join(dir, "gitdir")) || dir);
  }
  return null;
}

/** 試作 1 つの、消すものの 1 つ（worktree・手元のブランチ・origin のブランチ。この順に消し、消せなければ後ろも残す） */
type PrototypePart = {
  readonly where: string;
  /** 残す理由。消してよければ null */
  readonly hold: string | null;
  /** 人が消すときのコマンドか、すること。force は、コミットしていない変更も消すコマンドか */
  readonly how: () => { readonly text: string; readonly force: boolean };
  /** 消す。消せなければ投げる */
  readonly remove: () => void;
};

/** 3. 捨てる日を過ぎた試作をすべて片付ける */
function discard(
  shared: Shared,
  issue: Issue,
  poc: PocIssue,
  permissions: Map<string, import("./trust.ts").Permission>,
): number {
  const { forge, output } = shared;
  const decided = issue.labels.includes(LABEL_POC_DECIDED);
  const { comments } = forge.issueComments(issue.number);
  readPermissions(forge, comments.flatMap(commentWriters), permissions);
  const comparisons = comparisonsIn(
    comments,
    (index) => judgeComment(comments[index] as (typeof comments)[number], permissions).accepted,
  );
  const { removed, kept } = removePrototypes(
    shared,
    issue.number,
    comparisons.map((c) => c.data),
    () => true,
  );
  const lines = [
    `捨てる日（${poc.discardDate}）を過ぎたので、Okloom はこの PoC の試作を片付けました。`,
    "",
    removed.length === 0
      ? "消した試作はありません。"
      : `消したブランチ: ${removed.map((b) => `\`${shownBranch(b)}\``).join("、")}`,
    ...(kept.length === 0 ? [] : ["", keptLine(kept)]),
  ];
  if (!decided) {
    lines.push(
      "",
      "案が選ばれないまま捨てる日を過ぎたので、人に回します。続けるなら、捨てる日を延ばした新しい PoC の Issue を立ててください。",
    );
  }
  forge.comment(issue.number, lines.join("\n"));
  forge.editLabels(issue.number, {
    add: [LABEL_POC_DISCARDED, ...(decided ? [] : [LABEL_NEEDS_HUMAN])],
    remove: [LABEL_POC_READY, LABEL_IN_PROGRESS],
  });
  output.stdout(`Issue #${issue.number} の試作を片付けました（${removed.length} 本）\n`);
  return decided ? 0 : 1;
}

/** `okloom poc smoke`：作業役が書いた poc/smoke.json のコマンドを動かす（検証ゲートの E2E から呼ばれる） */
function smokeCommand(args: readonly string[], output: Output, cwd: string): number {
  if (args.includes("-h") || args.includes("--help")) {
    output.stdout(POC_SMOKE_HELP);
    return 0;
  }
  let values: { base?: string; "measure-only"?: boolean };
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: { base: { type: "string" }, "measure-only": { type: "boolean" } },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    output.stderr(`okloom poc smoke: ${messageOf(error)}\n\n${POC_SMOKE_HELP}`);
    return 1;
  }
  if (values.base === undefined || !/^[0-9a-f]{7,64}$/.test(values.base)) {
    output.stderr(
      `okloom poc smoke: --base にベースのコミット ID を渡してください\n\n${POC_SMOKE_HELP}`,
    );
    return 1;
  }
  const measureOnly = values["measure-only"] === true;
  // 設定の production.deny は、作業役が変えられないベースのコミットの設定（組織パックを重ねたもの）から読む
  let deny: readonly string[];
  try {
    const prefix = git(["rev-parse", "--show-prefix"], cwd).replace(/\/+$/, "");
    deny = readPocConfig(cwd, values.base, prefix === "" ? "." : prefix)?.production.deny ?? [];
  } catch (error) {
    output.stderr(`okloom poc smoke: ベースのコミットの設定を読めません: ${messageOf(error)}\n`);
    return 1;
  }
  const file = join(cwd, POC_SMOKE_FILE);
  if (!existsSync(file)) {
    if (measureOnly) return 0;
    output.stderr(
      `okloom poc smoke: ${POC_SMOKE_FILE} がありません。試作の中に {"setup": [...], "smoke": [...], "measure": [...]} を書いてコミットしてください\n`,
    );
    return 1;
  }
  const parsed = parseSmokeFile(readFileSync(file, "utf8"));
  if (!parsed.ok) {
    output.stderr(`okloom poc smoke: ${POC_SMOKE_FILE} を読めません: ${parsed.reason}\n`);
    return 1;
  }
  const { setup, smoke, measure } = parsed.value;
  if (!measureOnly && smoke.length === 0) {
    output.stderr(
      `okloom poc smoke: ${POC_SMOKE_FILE} の smoke にコマンドを 1 つ以上書いてください\n`,
    );
    return 1;
  }
  const commands = measureOnly ? measure : [...setup, ...smoke, ...measure];
  for (const command of commands) {
    // 本番に触れるコマンドは動かさない（M7 #233）
    const production = productionCommandsIn(command, deny);
    if (production.length > 0) {
      output.stderr(
        `okloom poc smoke: 本番に触れるコマンドなので動かしません: ${command}（${production.map((hit) => hit.rule).join("、")}）\n`,
      );
      return 1;
    }
    output.stdout(`$ ${command}\n`);
    const result = spawnSync(command, {
      cwd,
      // 直接動かしたときも、検証ゲートのコマンドと同じ環境にする（#460）
      env: projectCommandEnv(withoutCloudCredentials(process.env), command),
      shell: true,
      stdio: "inherit",
      windowsHide: true,
    });
    if (result.error !== undefined) {
      output.stderr(`okloom poc smoke: 起動できません: ${result.error.message}\n`);
      return 1;
    }
    if (result.status !== 0) {
      output.stderr(
        `okloom poc smoke: 落ちました（${result.signal === null ? `終了コード ${result.status}` : `シグナル ${result.signal}`}）: ${command}\n`,
      );
      return 1;
    }
  }
  return 0;
}
