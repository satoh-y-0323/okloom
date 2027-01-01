/**
 * `okloom init --first-e2e`：E2E のない既存のアプリに、本物のアプリを動かす最初の E2E を作り、PR にして人に回す
 * （docs/architecture.md 4 章。docs/decisions.md「#432」）。
 *
 * - `--first-e2e` だけなら計画を示すだけで、何も動かさず何も書かない。E2E がもう見つかっていれば断る
 * - `--run` を付けたときだけ、origin のベースのブランチから worktree に作業ブランチ `okloom/first-e2e-<実行 ID>` を作り、
 *   `okloom run` と同じ試行のループ（run.ts の attemptLoop）で作業役に作らせる。setup と check は設定か発見したもののうち
 *   ベースで通るもの、E2E は `okloom init --first-e2e-verify`（first-e2e.ts の verifyFirstE2e）で確かめる
 * - ①② の後に、繰り返しと、アプリを壊しての確かめ（first-e2e-check.ts）をする。通れば評価役が中身を判定する
 * - 合格したら、作業役の宣言を消し、E2E のコマンドを `.okloom/stack.json` の commands に書いて PR を作る。自動マージせず、
 *   確かめられなかったことがあれば okloom:needs-human も付ける。`.okloom/config.json` は書き換えない
 *
 * 実行記録は git の共通ディレクトリの下の `okloom/first-e2e/<実行 ID>/` に置き、`okloom metrics` などには数えない。
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { baseBranchHint, resolveBaseBranch } from "./base-branch.ts";
import { Budget } from "./budget.ts";
import { isCheckConfigFile } from "./check-configs.ts";
import type { Output } from "./cli.ts";
import { discoverCommands, type ProjectCommands } from "./command-discovery.ts";
import { assertReadyToPush, ownCommit, writeSetupState } from "./commit-view.ts";
import {
  CONFIG_FILE,
  MISSING_E2E_COMMAND,
  type OkloomConfig,
  readResolvedConfigFromFiles,
  validateConfig,
} from "./config.ts";
import { e2eMethodsOf, e2ePlatformOf } from "./e2e-methods.ts";
import {
  appFilesOf,
  FIRST_E2E_EVIDENCE_DIR,
  FIRST_E2E_FILE,
  type FirstE2eDeclaration,
  firstE2eSections,
  firstE2eWorkerSection,
  isTestFile,
  linkProblem,
  readFirstE2eDeclaration,
  verifyFirstE2e,
} from "./first-e2e.ts";
import {
  type BreakRecord,
  checkFirstE2e,
  commandCode,
  type FirstE2eCheckResult,
  MAX_BREAKS,
  outsideProcesses,
} from "./first-e2e-check.ts";
import { LABEL_NEEDS_HUMAN, LABEL_NEEDS_REVIEW } from "./forge.ts";
import { withHiddenSection } from "./hidden-changes.ts";
import { formatInitFiles } from "./init-format.ts";
import { withoutCredentials } from "./investigation.ts";
import { allPlatformCommands } from "./mobile-platforms.ts";
import { openForge } from "./open-forge.ts";
import { mkdirPrivate } from "./private-dir.ts";
import {
  DEFAULT_TIMEOUT_SECONDS,
  type Executor,
  inspectRepository,
  outcomeOf,
  shellExecutor,
  verdictLabel,
} from "./readiness.ts";
import { staysInside } from "./real-path.ts";
import { knownCostsUsd, RUN_RECORD_VERSION, runsDirOf } from "./records.ts";
import { cell } from "./report.ts";
import {
  attemptLoop,
  environmentFailureReason,
  finishOf,
  newRunId,
  openWorktreeSandbox,
  type PassedResult,
  RunLog,
  repoStateDir,
} from "./run.ts";
import { makeDirInside, realRoot, writeInside, writeJsonInside } from "./safe-write.ts";
import {
  type SandboxRecord,
  type SandboxScope,
  type SandboxSession,
  type SandboxStage,
  sandboxOutsideItems,
  sandboxUnverifiedItems,
} from "./sandbox.ts";
import {
  conflictsOf,
  type Project,
  readStackFile,
  STACK_FILE,
  type StackFile,
  writeStackFile,
} from "./stack.ts";
import { repoViewOf } from "./stack-detect.ts";
import { withoutStagingAliases } from "./staging.ts";
import { chooseStrategy } from "./strategy.ts";
import { discoverTestPaths } from "./test-paths.ts";
import { guardWorktree, runGit } from "./worktree-guard.ts";
import { dropLinks } from "./worktree-links.ts";
import { discardWorktree } from "./worktree-removal.ts";

const REMOTE = "origin";

export const FIRST_E2E_PR_TITLE = "Okloom の立ち上げ：最初の E2E";

export type FirstE2eOptions = {
  readonly root: string;
  readonly run: boolean;
  /** 対象のプロジェクト（stack.json の path）。1 つだけなら省ける */
  readonly project?: string | undefined;
  readonly base?: string | undefined;
  readonly repo?: string | undefined;
  readonly now: () => Date;
  readonly env?: NodeJS.ProcessEnv;
};

function git(args: readonly string[], cwd: string): { ok: boolean; out: string; err: string } {
  const result = runGit(args, {
    cwd,
    maxBuffer: 64 * 1024 * 1024,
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

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 最初の E2E の実行記録の置き場所。hook の stateDirOf と同じ決め方 */
export function firstE2eRunsDirOf(cwd: string): string {
  return join(runsDirOf(cwd), "..", "first-e2e");
}

function names(text: string): string[] {
  return text.split("\0").filter((name) => name !== "");
}

/** ベースから変わったファイルと、ベースのファイル（どちらもリポジトリのルートから） */
function filesSince(
  top: string,
  base: string,
  head: string,
): { changed: string[]; baseFiles: string[] } {
  return {
    changed: names(mustGit(["diff", "--name-only", "--no-renames", "-z", base, head], top)),
    baseFiles: names(mustGit(["ls-tree", "-r", "--full-tree", "--name-only", "-z", base], top)),
  };
}

type Target = {
  readonly stack: StackFile;
  readonly project: Project;
  readonly discovered: ProjectCommands;
  /** プロジェクトの設定。なければ null */
  readonly own: OkloomConfig | null;
};

/** 対象のプロジェクトを決め、E2E がまだないことを確かめる */
function targetOf(
  /** リポジトリ（か worktree）のルートと、そこから見た init の場所 */
  repo: { readonly top: string; readonly rootInRepo: string },
  stack: StackFile,
  wanted: string | undefined,
): { ok: true; value: Target } | { ok: false; reason: string } {
  const fail = (reason: string) => ({ ok: false as const, reason });
  const root = join(repo.top, repo.rootInRepo);
  if (stack.confirmedAt === null)
    return fail(`${STACK_FILE} が確定していません。okloom init --confirm で確定してください`);
  const conflicts = conflictsOf(stack);
  if (conflicts.length > 0) return fail(`食い違いが残っています: ${conflicts.join("、")}`);
  const paths = stack.projects.map((p) => p.path);
  const path = wanted === undefined ? undefined : posix.normalize(wanted.replaceAll("\\", "/"));
  if (path === undefined && paths.length !== 1)
    return fail(
      `プロジェクトが ${paths.length} 個あります。--project で 1 つ選んでください: ${paths.join("・")}`,
    );
  const index = path === undefined ? 0 : paths.indexOf(path.replace(/\/$/, "") || ".");
  const project = stack.projects[index];
  if (project === undefined)
    return fail(`プロジェクト ${wanted} は ${STACK_FILE} にありません（${paths.join("・")}）`);
  const discovered = discoverCommands(repoViewOf(root), stack)[index];
  if (discovered === undefined) return fail(`${project.path} のコマンドを調べられません`);
  let own: OkloomConfig | null = null;
  if (existsSync(join(root, project.path, CONFIG_FILE))) {
    try {
      own = readResolvedConfigFromFiles({
        repoDir: repo.top,
        projectDir: posix.join(repo.rootInRepo.replaceAll("\\", "/"), project.path),
        allowMissingE2e: true,
      }).config;
    } catch (error) {
      return fail(`${CONFIG_FILE} を読めません: ${messageOf(error)}`);
    }
  }
  const existing = [
    ...new Set([
      ...discovered.candidates.filter((c) => c.stage === "e2e").map((c) => c.command),
      ...(own === null
        ? []
        : [
            ...own.e2e.commands.filter((command) => command !== MISSING_E2E_COMMAND),
            ...allPlatformCommands(own),
          ]),
    ]),
  ];
  if (existing.length > 0)
    return fail(
      `プロジェクト ${project.path} にはもう E2E のコマンドがあります（${existing.join("・")}）。okloom init --commands --run で動かして確かめてください`,
    );
  const undecided = discovered.undecided.filter((u) => u.suggested === "e2e");
  if (undecided.length > 0)
    return fail(
      `プロジェクト ${project.path} には、E2E かもしれないコマンドがあります（${undecided.map((u) => u.command).join("・")}）。okloom init --commands の案内のとおり、${STACK_FILE} の commands で種類を決めてください`,
    );
  return { ok: true, value: { stack, project, discovered, own } };
}

/** ベースで動かす setup と check。設定があればそれ、なければ発見したもの */
function baseCommandsOf(target: Target): { setup: readonly string[]; check: readonly string[] } {
  if (target.own !== null) return { setup: target.own.setup, check: target.own.check.commands };
  const of = (stage: string): string[] =>
    target.discovered.candidates.filter((c) => c.stage === stage).map((c) => c.command);
  return { setup: of("setup"), check: of("check") };
}

/** いまあるテストの置き場所。設定の tests（なければ test-paths.ts の見つけ方）と、設定の e2e.tests */
function testsOf(target: Target, root: string): readonly string[] {
  const { own, project, discovered } = target;
  const found =
    own !== null && own.tests.length > 0
      ? own.tests
      : discoverTestPaths(
          repoViewOf(root),
          project.path,
          baseCommandsOf(target).check.map((command) => ({
            command,
            file:
              discovered.candidates.find((c) => c.command === command)?.sources[0]?.file ?? null,
          })),
          own?.e2e.tests ?? [],
          project.workspaces,
        ).found.map((f) => f.path);
  return [...found, ...(own?.e2e.tests ?? [])];
}

/** この枠組みと OS について、始める前から分かっている未確認のこと */
function knownUnverified(project: Project, platform: NodeJS.Platform): string[] {
  const methods = e2eMethodsOf(project);
  if (methods.length === 0)
    return [
      "枠組みごとの E2E の動かし方が、Okloom の同梱のデータにありません。道具と動かし方は、作業役が公式のページで調べたものです",
    ];
  const here = e2ePlatformOf(platform);
  return methods.flatMap((method) => {
    const how = here === null ? undefined : method.platforms[here];
    if (how === undefined)
      return [`${method.name} をこの OS で動かす方法が、Okloom の同梱のデータにありません`];
    return how.verified === null
      ? [`${method.name} をこの OS で動かす方法は、Okloom の開発では本物のアプリで確かめていません`]
      : [];
  });
}

function formatPlan(target: Target, base: string): string {
  const { project } = target;
  const commands = baseCommandsOf(target);
  const methods = e2eMethodsOf(project);
  const list = (items: readonly string[]): string =>
    items.length === 0 ? "なし" : items.join("・");
  return [
    "最初の E2E を作る計画（okloom init --first-e2e）",
    "",
    `プロジェクト: ${project.path}（E2E のコマンドは見つからない）`,
    `作業ブランチ: okloom/first-e2e-<実行 ID> を ${base} から作り、作業役に E2E を作らせる（okloom run と同じ試行のループ）`,
    `いまある setup: ${list(commands.setup)}`,
    `いまある check: ${list(commands.check)}（ベースで落ちるものは外し、PR に示す）`,
    `枠組みごとの動かし方: ${methods.length === 0 ? "同梱のデータにない。作業役が公式のページで調べ、「未確認」として人に回す" : methods.map((m) => m.name).join("・")}`,
    "変えないもの: いまある依存の定義ファイル（E2E の依存は新しいディレクトリの中に閉じる）。アプリ本体は原則変えない",
    "確かめ: そのままで 2 回続けて通るか・プロセスを残さないか・利用者のデータの置き場所が変わらないか",
    `  続けて、アプリのコードを一時的に 1 か所ずつ壊し、狙ったテストが落ちるかを見る（使い捨ての worktree で。多くて ${MAX_BREAKS} 回）`,
    `コマンド 1 回の上限: ${target.own?.commandTimeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS} 秒${target.own === null ? "（既定）" : ""}。検証ゲートの確かめは、E2E の準備・アプリのビルド・E2E を合わせて 1 回と数える`,
    `  ビルドに時間がかかって足りなければ、${CONFIG_FILE} の commandTimeoutSeconds に秒で書き、${base.split("（")[0]} に取り込んでから --run を付ける（e2e はまだ書かなくてよい。budget.maxMinutes も合わせて延ばす）`,
    "評価役: 本物のアプリの主な操作を確かめているか・アプリの変更が最小かなどを判定する",
    `PR: ${LABEL_NEEDS_REVIEW} を付けて人に回す（自動マージしない。確かめられなかったことがあれば ${LABEL_NEEDS_HUMAN} も）`,
    "",
  ].join("\n");
}

function runnerScript(): string {
  return fileURLToPath(new URL("./okloom.js", import.meta.url));
}

/** 検証ゲートに使う設定。プロジェクトの設定（サンドボックス・上限・守り）を引き継ぎ、E2E を確かめのコマンドにする */
function firstE2eConfigOf(
  own: OkloomConfig | null,
  setup: readonly string[],
  check: readonly string[],
  verify: string,
): OkloomConfig {
  let base = own;
  if (base === null) {
    const result = validateConfig({
      version: 1,
      setup: [],
      check: { commands: [verify] },
      e2e: { commands: [verify], evidence: [FIRST_E2E_EVIDENCE_DIR] },
      issueLabels: ["okloom"],
    });
    if (!result.ok) throw new Error(`設定を組めません: ${result.problems.join("、")}`);
    base = result.config;
  }
  return {
    ...base,
    setup,
    check: { ...base.check, commands: check },
    e2e: { commands: [verify], evidence: [FIRST_E2E_EVIDENCE_DIR], tests: [], platforms: {} },
    approval: null,
    vulnerabilityAlerts: { enabled: false },
    reviewFindings: { enabled: false },
    incident: null,
    investigation: null,
    perf: null,
    staging: null,
    modes: { ...base.modes, check: "enforce", e2e: "enforce", evaluator: "enforce" },
  };
}

/** 確かめのコマンドに渡す材料（実行記録の置き場所に書く） */
type VerifyInput = {
  readonly base: string;
  readonly projectPath: string;
  readonly project: Project;
  /** いまあるテストの置き場所 */
  readonly tests: readonly string[];
  readonly deny: readonly string[];
  readonly timeoutMs: number;
};

const BREAK_LABELS: Readonly<Record<BreakRecord["outcome"], string>> = {
  caught: "落ちた",
  survived: "**通ったまま**",
  invalid: "判定に使えない",
  swallowed: "**テストが落ちたか結果がないのに、成功で終わった**",
};

/** PR に並べる、worktree の外のプロセスの数の上限。全件は実行記録に残る */
const MAX_OUTSIDE_LISTED = 20;

export type Dropped = { readonly command: string; readonly outcome: string };

/** 最初の E2E の PR の本文 */
export function formatFirstE2ePullRequestBody(input: {
  readonly projectPath: string;
  readonly base: { readonly branch: string; readonly commit: string };
  readonly declaration: FirstE2eDeclaration;
  readonly result: FirstE2eCheckResult;
  readonly checks: readonly string[];
  readonly dropped: readonly Dropped[];
  /** 変えたファイルのうち、check の設定と見分けたもの（リポジトリのルートから） */
  readonly checkConfigs: readonly string[];
  readonly unverified: readonly string[];
  readonly hasConfig: boolean;
  readonly platform: string;
  readonly summary: string;
  readonly evaluation: string | null;
  readonly costUsd: number | null;
}): string {
  const { declaration: d, result } = input;
  const lines: string[] = [];
  lines.push(
    d.notRunnable !== null
      ? "> **この E2E は、まだ 1 回も動かしていません。** 理由は下の「未確認」にあります。人が動かして確かめてから取り込んでください。"
      : `> Okloom が、プロジェクト \`${input.projectPath}\` の最初の E2E を作りました。この機械（${input.platform}）で、アプリがそのままの状態で ${result.intactPasses} 回通りました。`,
  );
  if (input.dropped.length > 0) {
    lines.push(
      ">",
      `> **次の check は、ベースのコミットで落ちるので外しました。** この PR では確かめていません: ${input.dropped.map((c) => `\`${c.command}\`（${c.outcome}）`).join("・")}`,
    );
  }
  if (input.checkConfigs.length > 0) {
    lines.push(
      ">",
      `> **check（型・lint・テスト）の設定を変えています。** いまある check を弱めていないか、差分を見てください: ${input.checkConfigs.map((p) => `\`${p}\``).join("・")}`,
    );
  }
  if (input.unverified.length > 0) {
    lines.push(
      "",
      "## 未確認",
      "",
      "Okloom が確かめられなかったことです。人が確かめてください。",
      "",
    );
    for (const item of input.unverified) lines.push(`- ${item}`);
  }
  lines.push("", "## 動かし方", "");
  for (const command of d.setup) lines.push(`- 準備: \`${command}\``);
  lines.push(
    `- E2E: \`${d.command}\``,
    `- 証拠: ${d.evidence.map((e) => `\`${e}\``).join("・")}`,
    `- 起動の確かめ: ${cell(d.startup)}`,
    `- データの置き場所: ${d.data.how}${d.data.userPaths.length === 0 ? "（利用者のデータを持たないアプリと宣言）" : `（利用者のデータの場所: ${d.data.userPaths.map((p) => `\`${p}\``).join("・")}）`}`,
  );
  lines.push("", "## 壊れたアプリを見分けられるか", "");
  lines.push(
    "アプリのコードを一時的に 1 か所だけ壊して、狙ったテストが落ちるかを Okloom が確かめました。壊した変更は残していません。アプリが起動しなくなった壊し方は、落ちた数に入れていません。",
    "",
    "| 振る舞い | テスト | 壊した場所 | 壊し方 | 結果 |",
    "|---|---|---|---|---|",
  );
  for (const b of d.behaviors) {
    const tried = result.breaks.filter((r) => r.test === b.test);
    if (tried.length === 0)
      lines.push(`| ${cell(b.behavior)} | ${cell(b.test)} | — | — | 未確認 |`);
    for (const r of tried)
      lines.push(
        `| ${cell(b.behavior)} | ${cell(b.test)} | ${cell(r.path)}${r.line === null ? "" : `:${r.line}`} | ${cell(r.reason)} | ${BREAK_LABELS[r.outcome]}（${cell(r.detail)}） |`,
      );
  }
  const outside = outsideProcesses(result.leftovers.flatMap((run) => run.processes));
  if (outside.length > 0) {
    lines.push(
      "",
      "## E2E の後に止めた、worktree の外のプロセス",
      "",
      "実行ファイル・コマンドライン・作業ディレクトリのどれも worktree の外だったので、不合格にはしていません。ビルドの道具が常駐させたものなら、直さなくてかまいません。E2E が起動したブラウザーやアプリなら、E2E の後片付けで終わらせるように直してください（起動した後に作業ディレクトリを自分で移すものは、ここに出ます）。",
      "",
    );
    for (const p of outside.slice(0, MAX_OUTSIDE_LISTED))
      lines.push(`- PID ${p.pid}: ${commandCode(p.command) || "名前を読めない"}`);
    if (outside.length > MAX_OUTSIDE_LISTED)
      lines.push(`- ほか ${outside.length - MAX_OUTSIDE_LISTED} 件`);
  }
  lines.push("", "## アプリ本体の変更", "");
  if (d.appChanges.length === 0) lines.push("ありません。");
  for (const c of d.appChanges) lines.push(`- \`${c.name}\`: ${c.reason}`);
  lines.push("", "## 足した依存", "");
  if (d.dependencies.length === 0) lines.push("ありません。");
  for (const c of d.dependencies) lines.push(`- ${c.name}: ${c.reason}`);
  lines.push(
    "",
    `いまある依存の定義ファイルは変えていません（検証ゲートが確かめました）。E2E の依存は \`${d.directory}\` の中だけにあります。依存の一覧と理由は、作業役の申告です。`,
    "",
    "## いまある check",
    "",
    input.checks.length === 0
      ? "ベースで通る check がないので、動かしていません。"
      : `通りました: ${input.checks.map((c) => `\`${c}\``).join("・")}`,
  );
  lines.push("", "## 作業役のまとめ", "", input.summary === "" ? "（なし）" : input.summary);
  if (input.evaluation !== null) lines.push("", "## 評価役の判定", "", input.evaluation);
  if (d.sources.length > 0) {
    lines.push("", "## 作業役が読んだ公式のページ", "");
    for (const s of d.sources) lines.push(`- ${s.title}: ${s.url}（${s.retrievedAt} 取得）`);
  }
  lines.push(
    "",
    "## 取り込んだ後",
    "",
    `- \`${STACK_FILE}\` の commands に、上のコマンドを書いてあります。\`okloom init --commands --run\` をかけ直すと、準備の報告に E2E が入ります`,
  );
  if (input.hasConfig)
    lines.push(
      `- \`${CONFIG_FILE}\` は書き換えていません。\`setup\` に準備のコマンドを、\`e2e\` に次を書いてください`,
      "",
      "```json",
      JSON.stringify(
        { commands: [d.command], evidence: d.evidence, tests: [d.directory] },
        null,
        2,
      ),
      "```",
    );
  if (input.costUsd !== null) lines.push("", `claude の費用: $${input.costUsd.toFixed(2)}`);
  return `${lines.join("\n")}\n`;
}

export async function firstE2eCommand(options: FirstE2eOptions, output: Output): Promise<number> {
  const env = options.env ?? process.env;
  const fail = (reason: string): number => {
    output.stderr(`okloom init: ${reason}\n`);
    return 1;
  };
  const info = inspectRepository(options.root);
  if (!info.ok) return fail(info.reason);
  const resolved = resolveBaseBranch(info.top, { base: options.base, repo: options.repo, env });
  const local = readStackFile(options.root);
  if (!options.run) {
    if (!local.ok) return fail(local.reason);
    const target = targetOf(info, local.value, options.project);
    if (!target.ok) return fail(target.reason);
    output.stdout(
      formatPlan(
        target.value,
        resolved.ok
          ? `${REMOTE}/${resolved.branch}（${resolved.source}）`
          : `${REMOTE} の既定のブランチ（わからないので --base で指定する）`,
      ),
    );
    output.stdout(
      "計画だけを示しました（何も書いていません）。作るなら --run を付けてください。\n",
    );
    return 0;
  }
  if (!resolved.ok) return fail(baseBranchHint(resolved.reason));
  const base = resolved.branch;
  const fetched = git(["fetch", "--quiet", REMOTE, base], info.top);
  if (!fetched.ok) return fail(`${REMOTE} から ${base} を取得できません: ${fetched.err}`);
  const baseCommit = mustGit(
    ["rev-parse", "--verify", `refs/remotes/${REMOTE}/${base}^{commit}`],
    info.top,
  );
  const now = options.now();
  const runId = newRunId(now);
  const branch = `okloom/first-e2e-${runId}`;
  const worktree = join(repoStateDir(env, info.top), "worktrees", runId);
  mkdirPrivate(dirname(worktree));
  const added = git(["worktree", "add", "--quiet", "-b", branch, worktree, baseCommit], info.top);
  if (!added.ok) return fail(`worktree を作れません: ${added.err}`);
  guardWorktree(worktree);
  output.stdout(
    `ベースのブランチ: ${REMOTE}/${base}（${resolved.source}。${baseCommit.slice(0, 12)}）\nworktree: ${worktree}\nブランチ: ${branch}\n`,
  );
  let keep = true;
  try {
    const stackRoot = join(worktree, info.rootInRepo);
    // 確定した構成をまだ取り込んでいないリポジトリでは、手元のものを使う（PR に入る）
    const committed = existsSync(join(stackRoot, STACK_FILE)) ? readStackFile(stackRoot) : local;
    const target = committed.ok
      ? targetOf({ top: worktree, rootInRepo: info.rootInRepo }, committed.value, options.project)
      : { ok: false as const, reason: committed.reason };
    if (!target.ok) {
      keep = false;
      return fail(target.reason);
    }
    const exit = await build({
      options,
      output,
      env,
      top: info.top,
      rootInRepo: info.rootInRepo,
      base: { branch: base, commit: baseCommit },
      runId,
      branch,
      worktree,
      target: target.value,
      now,
    });
    if (exit === 0) keep = false;
    return exit;
  } catch (error) {
    return fail(messageOf(error));
  } finally {
    if (keep) {
      output.stdout(
        `worktree ${worktree}（ブランチ ${branch}）は調べられるよう残しました。要らなければ okloom clean --worktree "${worktree}" --branches --force で消してください\n`,
      );
    } else {
      discardWorktree(info.top, worktree);
      git(["branch", "-D", branch], info.top);
    }
  }
}

/** enforce のプロジェクトで、サンドボックスの外で動かしたことと、確かめられなかったこと */
function sandboxUnverified(what: string, record: SandboxRecord): string[] {
  if (record.mode !== "enforce") return [];
  if (record.status !== "active")
    return [
      `${what}：設定の modes.sandbox は enforce ですが、サンドボックスが効かないので外で動かしました（${record.reason ?? "理由の記録なし"}）`,
    ];
  return [
    ...sandboxOutsideItems(record).map(
      (item) => `${what}：サンドボックスの外で動かしました: ${item}`,
    ),
    ...sandboxUnverifiedItems(record).map((item) => `${what}：${item}`),
  ];
}

/** ベースのコミットで setup と check を 1 回ずつ動かし、落ちる check を分ける。setup が落ちたら理由を返す */
async function probeBase(input: {
  readonly top: string;
  readonly dir: string;
  readonly commit: string;
  readonly projectPath: string;
  /** ベースで動かす setup と check・サンドボックスの設定 */
  readonly config: OkloomConfig;
  readonly logDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly say: (text: string) => void;
}): Promise<
  | { ok: true; check: readonly string[]; dropped: readonly Dropped[]; unverified: string[] }
  | { ok: false; reason: string }
> {
  const { config } = input;
  if (config.check.commands.length === 0)
    return { ok: true, check: [], dropped: [], unverified: [] };
  mustGit(["worktree", "add", "--quiet", "--detach", input.dir, input.commit], input.top);
  guardWorktree(input.dir);
  let sandbox: SandboxSession | null = null;
  try {
    // 作業役・ゲートと同じく、プロジェクトの設定のサンドボックスで包む
    sandbox = await openWorktreeSandbox({
      config,
      worktree: input.dir,
      projectDir: input.projectPath,
      baseCommit: input.commit,
      env: input.env,
      runDir: input.logDir,
    });
    const shell = shellExecutor(input.logDir, input.env);
    const cwd = join(input.dir, input.projectPath);
    const execute = (scope: SandboxScope, stage: SandboxStage, command: string) =>
      shell(command, cwd, input.timeoutMs, scope.wrapper(stage, cwd) ?? undefined);
    const setup = sandbox.scope("base-setup");
    for (const command of config.setup) {
      input.say(`ベースの setup: ${command}\n`);
      const attempt = await execute(setup, "setup", command);
      if (outcomeOf(attempt) !== "pass")
        return {
          ok: false,
          reason: `ベースのコミットで setup の ${command} が通りません（${verdictLabel(outcomeOf(attempt))}）。直してからかけ直してください\n${attempt.outputTail}`,
        };
    }
    setup.release();
    const group = sandbox.scope("group");
    const check: string[] = [];
    const dropped: Dropped[] = [];
    for (const command of config.check.commands) {
      input.say(`ベースの check: ${command}\n`);
      const outcome = outcomeOf(await execute(group, "check", command));
      if (outcome === "pass") check.push(command);
      else {
        dropped.push({ command, outcome: verdictLabel(outcome) });
        input.say(`  → ${verdictLabel(outcome)}。この作業では外します\n`);
      }
    }
    group.release();
    await sandbox.settle();
    return {
      ok: true,
      check,
      dropped,
      unverified: sandboxUnverified("ベースの setup と check", sandbox.record()),
    };
  } finally {
    if (sandbox !== null) {
      const problem = await sandbox.close();
      if (problem !== null) input.say(`okloom: ${problem}\n`);
      if (sandbox.status !== "off") writeJsonInside(input.logDir, "sandbox.json", sandbox.record());
    }
    discardWorktree(input.top, input.dir);
  }
}

async function build(input: {
  readonly options: FirstE2eOptions;
  readonly output: Output;
  readonly env: NodeJS.ProcessEnv;
  readonly top: string;
  readonly rootInRepo: string;
  readonly base: { readonly branch: string; readonly commit: string };
  readonly runId: string;
  readonly branch: string;
  readonly worktree: string;
  readonly target: Target;
  readonly now: Date;
}): Promise<number> {
  const { options, output, env, top, base, runId, branch, worktree, target, now } = input;
  const { project, own } = target;
  const projectDir = posix.normalize(posix.join(input.rootInRepo, project.path));
  const workDir = join(worktree, projectDir);
  const stackRoot = join(worktree, input.rootInRepo);
  const runDir = join(firstE2eRunsDirOf(top), runId);
  mkdirPrivate(runDir);
  // 本番の認証情報は渡さない
  const childEnv: NodeJS.ProcessEnv = withoutStagingAliases(withoutCredentials(env, null));
  const timeoutMs = (own?.commandTimeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000;
  const found = baseCommandsOf(target);
  const verifyFile = join(runDir, "verify.json");
  const loopConfig = firstE2eConfigOf(
    own,
    found.setup,
    found.check,
    `"${process.execPath}" "${runnerScript()}" init --first-e2e-verify "${verifyFile}"`,
  );
  const probed = await probeBase({
    top,
    dir: `${worktree}-base`,
    commit: base.commit,
    projectPath: projectDir,
    config: loopConfig,
    logDir: join(runDir, "base"),
    env: childEnv,
    timeoutMs,
    say: output.stdout,
  });
  if (!probed.ok) {
    output.stderr(`okloom init: ${probed.reason}\n`);
    return 1;
  }
  const deny = own?.production.deny ?? [];
  const tests = testsOf(target, stackRoot);
  writeInside(
    runDir,
    verifyFile,
    `${JSON.stringify({ base: base.commit, projectPath: projectDir, project, tests, deny, timeoutMs } satisfies VerifyInput)}\n`,
  );
  const config = { ...loopConfig, check: { ...loopConfig.check, commands: probed.check } };
  const sections = firstE2eSections({
    projectPath: projectDir,
    droppedChecks: probed.dropped.map((d) => d.command),
  });
  const strategy = chooseStrategy({
    config,
    issue: { body: sections.goal, done: sections.done, labels: [], incident: null },
    history: null,
  });
  const issue = { number: 0, title: "最初の E2E", url: "" };
  const log = new RunLog(runDir, {
    version: RUN_RECORD_VERSION,
    runId,
    repoRoot: top,
    projectDir,
    base,
    issue,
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
    firstE2e: { result: null },
  });
  const finish = finishOf(log, base.commit, worktree);
  let checked: FirstE2eCheckResult | null = null;
  let breaksLeft = MAX_BREAKS;

  const passed = async (result: PassedResult): Promise<number> => {
    const read = readFirstE2eDeclaration(workDir);
    if (!read.ok || checked === null)
      throw new Error(
        `合格した E2E の宣言を読めません: ${read.ok ? "" : read.problems.join("、")}`,
      );
    const declaration = read.value;
    const checkConfigs = appFilesOf({
      declaration,
      projectPath: projectDir,
      changed: filesSince(worktree, base.commit, result.headCommit).changed,
    }).filter(isCheckConfigFile);
    const unverified = [
      ...probed.unverified,
      ...checked.unverified,
      ...knownUnverified(project, process.platform),
      ...declaration.platforms
        .filter((os) => os !== e2ePlatformOf(process.platform))
        .map((os) => `${os} での E2E：この機械では動かせないので、確かめていません`),
      ...declaration.unverified.map((text) => `作業役から: ${text}`),
    ];
    // 宣言を消し、E2E のコマンドを stack.json の commands に書く（作業役のコミットとは分ける）
    mustGit(["rm", "--quiet", "--", FIRST_E2E_FILE], workDir);
    const commands = [
      ...(project.commands ?? []),
      ...declaration.setup.map((command) => ({ command, stage: "setup" as const })),
      {
        command: declaration.command,
        stage: "e2e" as const,
        evidence: declaration.evidence,
      },
    ];
    const stackFile: StackFile = {
      ...target.stack,
      projects: target.stack.projects.map((p) => (p === project ? { ...p, commands } : p)),
    };
    // 作業役の書いたコードがあるので、ゲートと同じサンドボックスで包む
    const shell = shellExecutor(join(runDir, "final"), childEnv);
    const scope = result.sandbox.scope("group");
    const execute: Executor = (command, cwd, limit) =>
      shell(command, cwd, limit, scope.wrapper("check", cwd) ?? undefined);
    const stackPath = join(stackRoot, STACK_FILE);
    const inside = (path: string): void => {
      if (!staysInside(worktree, path)) throw new Error(linkProblem(relative(worktree, path)));
    };
    for (const path of [workDir, stackPath]) inside(path);
    const scratch = join(runDir, "format");
    writeStackFile(scratch, stackFile);
    const formatted = await formatInitFiles({
      localDir: scratch,
      worktreeDir: stackRoot,
      worktreeRoot: worktree,
      files: [STACK_FILE],
      projects: [target.discovered],
      execute,
      timeoutMs,
      say: output.stdout,
    });
    if (formatted !== "") output.stdout(`${formatted}\n`);
    // 整形のコマンドがほかのファイルを変えていれば戻し、Okloom のファイルだけを残す
    dropLinks(worktree);
    mustGit(
      [
        "checkout",
        "--quiet",
        result.headCommit,
        "--",
        ":/",
        `:(exclude,top)${posix.join(projectDir, FIRST_E2E_FILE)}`,
      ],
      worktree,
    );
    inside(stackPath);
    writeInside(worktree, stackPath, readFileSync(join(scratch, STACK_FILE)));
    mustGit(["add", "--", STACK_FILE], stackRoot);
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
        "最初の E2E のコマンドを Okloom の構成に書く",
      ],
      worktree,
    );
    // push するのは、作った直後に確かめたコミット。この後の check が HEAD を動かしても載せない（#446）
    const head = ownCommit(worktree, result.headCommit, [
      posix.join(projectDir, FIRST_E2E_FILE),
      relative(realRoot(worktree), join(realRoot(stackRoot), STACK_FILE))
        .split(sep)
        .join("/"),
    ]);
    const evidenceDir = resolve(workDir, FIRST_E2E_EVIDENCE_DIR);
    inside(evidenceDir);
    rmSync(evidenceDir, { recursive: true, force: true });
    // Okloom が足したコミットの後も、check が通ったままか。ゲートと同じく、setup の書き換えのある状態で動かす（#446）
    writeSetupState(worktree, { ...result.setupState, commit: head });
    for (const command of probed.check) {
      const outcome = outcomeOf(await execute(command, workDir, timeoutMs));
      if (outcome !== "pass")
        unverified.push(
          `Okloom が ${STACK_FILE} に E2E のコマンドを書いた後、check の \`${command}\` が通りません（${verdictLabel(outcome)}）。整形などを直してください`,
        );
    }
    scope.release();
    await result.sandbox.settle();
    if (result.sandbox.status !== "off") log.update({ sandbox: result.sandbox.record() });
    unverified.push(
      ...sandboxUnverified("作業役の起動から PR を作るまで", result.sandbox.record()),
    );
    assertReadyToPush(worktree, base.commit, head);
    const pushed = git(["push", "--quiet", REMOTE, `${head}:refs/heads/${branch}`], worktree);
    if (!pushed.ok) {
      const reason = `${REMOTE} に push できません: ${pushed.err}`;
      finish("failed", reason);
      output.stderr(`okloom init: ${reason}\n`);
      return 1;
    }
    const forge = openForge({ cwd: top, repo: options.repo, env });
    forge.ensureLabels();
    const costs = knownCostsUsd(log.record);
    const url = forge.createPullRequest({
      base: base.branch,
      head: branch,
      title: FIRST_E2E_PR_TITLE,
      body: withHiddenSection(
        formatFirstE2ePullRequestBody({
          projectPath: projectDir,
          base,
          declaration,
          result: checked,
          checks: probed.check,
          dropped: probed.dropped,
          checkConfigs,
          unverified,
          hasConfig: own !== null,
          platform: e2ePlatformOf(process.platform) ?? process.platform,
          summary: result.workerSummary,
          evaluation: result.evaluation?.verdict?.summary ?? null,
          costUsd: costs.length === 0 ? null : costs.reduce((sum, c) => sum + c, 0),
        }),
        worktree,
        base.commit,
        head,
      ),
      labels:
        unverified.length === 0 && probed.dropped.length === 0 && checkConfigs.length === 0
          ? [LABEL_NEEDS_REVIEW]
          : [LABEL_NEEDS_REVIEW, LABEL_NEEDS_HUMAN],
    });
    finish("pr_created", null, { pullRequest: url });
    output.stdout(`PR を作りました（${LABEL_NEEDS_REVIEW}。自動マージしません）: ${url}\n`);
    return 0;
  };

  try {
    return await attemptLoop({
      issue,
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
      firstE2e: {
        workerSection: firstE2eWorkerSection(project),
        check: async (request) => {
          const read = readFirstE2eDeclaration(workDir);
          if (!read.ok)
            return { feedback: read.problems.join("\n"), summary: "E2E の宣言を読めません" };
          const name = `first-e2e-${request.attempt}`;
          const logDir = makeDirInside(runDir, name);
          const result = await checkFirstE2e({
            ...request,
            declaration: read.value,
            config,
            repoTop: top,
            baseCommit: base.commit,
            dir: `${worktree}-first-e2e`,
            projectPath: projectDir,
            changed: filesSince(worktree, base.commit, request.headCommit).changed,
            logDir,
            env: childEnv,
            isTest: (path) => isTestFile(path, tests),
            breaksLeft,
            say: output.stdout,
          });
          checked = result;
          breaksLeft -= result.breaks.filter((b) => b.line !== null).length;
          writeJsonInside(logDir, "result.json", result);
          log.update({ firstE2e: { result: `${name}/result.json` } });
          const caught = result.breaks.filter((b) => b.outcome === "caught").length;
          return {
            feedback: result.problems.length === 0 ? null : result.problems.join("\n\n"),
            summary:
              result.problems.length === 0
                ? `E2E の確かめに合格（そのままで ${result.intactPasses} 回通り、壊すと落ちた振る舞い ${caught} 件、未確認 ${result.unverified.length} 件）`
                : `E2E の確かめで不合格: ${result.problems[0]?.split("\n")[0]}`,
          };
        },
      },
      outlet: {
        handOff: (headline) => {
          finish("needs_human", headline);
          const last = log.record.attempts.at(-1)?.feedback ?? "";
          output.stderr(
            `okloom init: 最初の E2E を作れませんでした: ${headline}\n${last === "" ? "" : `${last}\n`}`,
          );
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

/** `okloom init --first-e2e-verify <材料のファイル>`：検証ゲートの中の確かめ（利用者は使わない） */
export async function firstE2eVerifyCommand(
  file: string,
  cwd: string,
  output: Output,
): Promise<number> {
  let input: VerifyInput;
  try {
    input = JSON.parse(readFileSync(file, "utf8")) as VerifyInput;
  } catch (error) {
    output.stderr(`okloom init: 確かめの材料を読めません: ${messageOf(error)}\n`);
    return 1;
  }
  const scratch = mkdtempSync(join(tmpdir(), "okloom-first-e2e-verify-"));
  const result = await verifyFirstE2e({
    projectAbs: cwd,
    project: input.project,
    projectPath: input.projectPath,
    ...filesSince(cwd, input.base, "HEAD"),
    tests: input.tests,
    deny: input.deny,
    execute: shellExecutor(join(scratch, "logs")),
    timeoutMs: input.timeoutMs,
    env: process.env,
    say: output.stdout,
  }).finally(() => rmSync(scratch, { recursive: true, force: true }));
  if (result.ok) return 0;
  output.stderr(`最初の E2E で直すこと:\n${result.problems.map((p) => `- ${p}\n`).join("")}`);
  return 1;
}
