/**
 * `okloom init --project-layer`：プロジェクト層（リポジトリの地図の CLAUDE.md・verify スキル）と
 * `.okloom/config.json` を生成し、作業ブランチにコミットして PR を作る（docs/decisions.md「M3 #94」）。
 *
 * - `--project-layer` だけなら、材料・生成するファイルと置き方（既存があれば案）・ブランチと PR の計画を
 *   示すだけで、何も動かさず何も書かない
 * - `--run` を付けたときだけ、origin のベースのブランチから一時的な worktree に作業ブランチを作り、
 *   材料（`.okloom/` の stack・readiness・baseline）を写し、claude（読み取りだけ）に地図と観点の下書きを
 *   書かせ、決定論の部分と組み立ててコミットし、push して PR を作る（`okloom:needs-review` を付け、
 *   自動マージしない）。手元の作業ツリーとブランチは変えず、worktree は終わったら消す
 * - 既存の CLAUDE.md・verify スキル・設定は書き換えず、案を `.okloom/proposals/` の下に置いて、差分を
 *   PR の本文に載せる
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { baseBranchHint, resolveBaseBranch } from "./base-branch.ts";
import { BASELINE_FILE, detectTarget, readBaselineFile } from "./baseline.ts";
import { type ClaudeRun, runClaude } from "./claude.ts";
import type { Output } from "./cli.ts";
import { REWRITES_REASON } from "./command-discovery.ts";
import { commitIdOf } from "./commit-view.ts";
import { CONFIG_FILE, type OkloomConfig, parseConfig } from "./config.ts";
import { LABEL_NEEDS_REVIEW } from "./forge.ts";
import { withHiddenSection } from "./hidden-changes.ts";
import {
  DEFAULT_INCIDENT_LABEL,
  INCIDENT_TEMPLATE_FILE,
  renderIncidentTemplate,
} from "./incident.ts";
import { planPacks } from "./init-packs.ts";
import { openForge } from "./open-forge.ts";
import {
  buildLayerPrompt,
  CLAUDE_MD,
  checkSkillFile,
  draftConfigOf,
  formatLayerPullRequestBody,
  type GeneratedFile,
  LAYER_SCHEMA,
  type LayerCheck,
  type LayerMaterials,
  type LayerStep,
  PROPOSALS_DIR,
  type ProjectMaterials,
  parseLayerDraft,
  renderClaudeMd,
  renderConfig,
  renderVerifySkill,
  skippedLayerCheck,
  summarizeLayerCheck,
  VERIFY_SKILL_FILE,
  VERIFY_SKILL_NAME,
} from "./project-layer.ts";
import {
  type Executor,
  inspectRepository,
  outcomeOf,
  type ProjectReport,
  READINESS_FILE,
  type ReadinessFile,
  readReadinessFile,
  shellExecutor,
  verdictLabel,
} from "./readiness.ts";
import { makeDirInside, writeInside } from "./safe-write.ts";
import { readStackFile, STACK_FILE, type StackFile } from "./stack.ts";
import { repoViewOf } from "./stack-detect.ts";
import { loadPacks, type StackPack } from "./stack-pack.ts";
import { runGit } from "./worktree-guard.ts";
import { dropLinks } from "./worktree-links.ts";
import { discardScratchWorktree } from "./worktree-removal.ts";

const REMOTE = "origin";
/** claude の時間の上限の既定値（ミリ秒） */
export const DEFAULT_LAYER_TIMEOUT_MS = 20 * 60_000;
/** claude の費用の上限の既定値（USD） */
export const DEFAULT_LAYER_BUDGET_USD = 5;
const LAYER_TOOLS = ["Read", "Grep", "Glob"];

export type ProjectLayerOptions = {
  readonly root: string;
  readonly run: boolean;
  /** ベースのブランチ。省略時は origin の既定のブランチ */
  readonly base?: string | undefined;
  /** 対象のリポジトリ（`OWNER/REPO`）。省略時は GH_REPO か origin から決める */
  readonly repo?: string | undefined;
  readonly now: () => Date;
  readonly env?: NodeJS.ProcessEnv;
  /** テストで差し替える。既定は同梱のパック */
  readonly packs?: readonly StackPack[];
  /** setup・整形・check を動かす関数。テストで差し替える。既定は shell で動かす */
  readonly executor?: (logDir: string) => Executor;
};

function git(
  args: readonly string[],
  cwd: string,
): { ok: boolean; out: string; err: string; status: number | null } {
  const result = runGit(args, { cwd });
  return {
    ok: result.error === undefined && result.status === 0,
    out: (result.stdout ?? "").trim(),
    err: (result.stderr ?? "").trim() || (result.error?.message ?? ""),
    status: result.status,
  };
}

function mustGit(args: readonly string[], cwd: string): string {
  const result = git(args, cwd);
  if (!result.ok) throw new Error(`git ${args.join(" ")} が失敗しました: ${result.err}`);
  return result.out;
}

/** 生成するファイルの、プロジェクトのディレクトリからのパスと作り方 */
const LAYER_FILES = [
  { file: CLAUDE_MD, origin: "claude" },
  { file: VERIFY_SKILL_FILE, origin: "claude" },
  { file: CONFIG_FILE, origin: "deterministic" },
] as const;

/** 障害用の Issue テンプレートの、init をかけたディレクトリからのパス（テンプレートはリポジトリのルートに置く） */
function incidentTemplatePath(rootInRepo: string): string {
  return rootInRepo === "."
    ? INCIDENT_TEMPLATE_FILE
    : posix.relative(rootInRepo, INCIDENT_TEMPLATE_FILE);
}

/** テンプレートが自動で付けるラベル：各プロジェクトの設定の案の incident.labels を合わせたもの */
function incidentLabelsOfProjects(projects: readonly ProjectMaterials[]): string[] {
  const labels = projects.flatMap((p) =>
    p.report === null ? [] : (draftConfigOf(p.report).incident?.labels ?? []),
  );
  return labels.length === 0 ? [DEFAULT_INCIDENT_LABEL] : [...new Set(labels)];
}

/** init をかけたディレクトリからのパス（`.` のプロジェクトは前に何も付けない） */
function inRoot(projectPath: string, file: string): string {
  return projectPath === "." ? file : posix.join(projectPath, file);
}

function stamp(date: Date): string {
  return date
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
}

/** 材料（init が書いたもの）を読む。足りなければ理由 */
function readInputs(
  root: string,
): { ok: true; stack: StackFile; readiness: ReadinessFile } | { ok: false; reason: string } {
  const stack = readStackFile(root);
  if (!stack.ok)
    return { ok: false, reason: `${stack.reason}。先に okloom init で検出してください` };
  if (stack.value.confirmedAt === null) {
    return {
      ok: false,
      reason: `${STACK_FILE} が確定していません。okloom init --confirm で確定してください`,
    };
  }
  const readiness = readReadinessFile(root);
  if (!readiness.ok) {
    return {
      ok: false,
      reason: `${readiness.reason}。先に okloom init --commands --run でコマンドを動かしてください`,
    };
  }
  return { ok: true, stack: stack.value, readiness: readiness.value };
}

/** 材料をまとめる。dir は init をかけたディレクトリに当たる場所（worktree か手元） */
function gatherMaterials(
  dir: string,
  baselineFrom: string,
  inputs: { stack: LayerMaterials["stack"]; readiness: LayerMaterials["readiness"] },
  packs: readonly StackPack[],
  now: Date,
): LayerMaterials {
  const view = repoViewOf(dir);
  const packPlans = planPacks(dir, inputs.stack.projects, packs, now);
  const projects: ProjectMaterials[] = inputs.stack.projects.map((project) => {
    const report = inputs.readiness.projects.find((p) => p.path === project.path) ?? null;
    const baselinePath = join(baselineFrom, project.path, BASELINE_FILE);
    const baseline = existsSync(baselinePath)
      ? readBaselineFile(join(baselineFrom, project.path))
      : null;
    const detected = detectTarget(view, project);
    return {
      project,
      report,
      baseline: baseline?.ok === true ? baseline.value : null,
      app: detected.ok ? detected.value.target : null,
      appReason: detected.ok ? null : detected.reason,
      packs: packPlans.find((p) => p.path === project.path) ?? null,
    };
  });
  return { stack: inputs.stack, readiness: inputs.readiness, projects };
}

/** 材料のファイル（init をかけたディレクトリからのパス） */
function materialFiles(root: string, materials: LayerMaterials): string[] {
  const files = [STACK_FILE, READINESS_FILE];
  for (const p of materials.projects) {
    const file = inRoot(p.project.path, BASELINE_FILE);
    if (existsSync(join(root, file))) files.push(file);
  }
  return files;
}

/** 計画（何も書かない） */
function formatPlan(
  root: string,
  materials: LayerMaterials,
  baseLabel: string,
  exists: (file: string) => boolean | null,
  incidentTemplate: string,
): string {
  const lines = [
    "材料:",
    `  ${STACK_FILE}（${materials.stack.confirmedAt} に確定）`,
    `  ${READINESS_FILE}（コミット ${materials.readiness.location.commit.slice(0, 12)} で動かした報告）`,
  ];
  for (const p of materials.projects) {
    lines.push(
      `  ${inRoot(p.project.path, BASELINE_FILE)}: ${p.baseline === null ? "なし（現在の動作の記録は材料に入らない）" : `${p.baseline.cases.length} 件の入力`}`,
    );
  }
  lines.push("  スタックパック（同梱のもの）", "", "生成するもの（プロジェクトごと）:");
  for (const p of materials.projects) {
    lines.push(`  プロジェクト ${p.project.path}`);
    for (const { file, origin } of LAYER_FILES) {
      const path = inRoot(p.project.path, file);
      const there = exists(path);
      const how =
        origin === "claude"
          ? "claude の下書き（地図・観点）＋決定論"
          : "決定論（コマンドの報告の案）";
      const place =
        there === null
          ? "ベースのブランチにあるかは --run のときに確かめる"
          : there
            ? `既存があるので書き換えず、案を ${posix.join(PROPOSALS_DIR, path)} に置く`
            : "新しく置く";
      lines.push(`    ${path}：${how}。${place}`);
    }
    const config = renderConfig(p.report);
    if (config.text === null) {
      lines.push(
        `    設定を作れないので、--run は PR を作らずに止まる: ${config.problems.join("。")}。直してから okloom init --commands --run をやり直す`,
      );
    }
  }
  const template = exists(incidentTemplate);
  lines.push(
    "  リポジトリのルート",
    `    ${incidentTemplate}：決定論（障害用の Issue テンプレート。必須項目と、自動で付ける障害のラベル ${incidentLabelsOfProjects(materials.projects).join("・")}）。${
      template === null
        ? "ベースのブランチにあるかは --run のときに確かめる"
        : template
          ? `既存があるので書き換えず、案を ${posix.join(PROPOSALS_DIR, incidentTemplate.replace(/^(\.\.\/)+/, ""))} に置く`
          : "新しく置く"
    }`,
  );
  lines.push(
    "",
    "--run を付けると:",
    `  1. ${baseLabel} から、一時的な git worktree（OS の一時ディレクトリの下）に作業ブランチ okloom/init-<時刻>-<乱数> を作る。手元の作業ツリーとブランチは変えない`,
    `  2. 材料（${materialFiles(root, materials).join("・")}）を手元から worktree に写す`,
    `  3. claude を読み取りだけのツール（${LAYER_TOOLS.join("・")}）で 1 回起動し、概要・地図・E2E の観点の下書きを JSON で受け取る（費用の上限 $${DEFAULT_LAYER_BUDGET_USD}）。形を確かめ、通らなければ何も push しない`,
    "  4. 設定を作ったプロジェクトごとに、worktree の中で設定の setup → 整形のコマンド（コマンドの報告で「ファイルを書き換える」として check から外したもの）→ 設定の check を動かす。整形は Okloom が書いたファイルの変更だけを残す。check が通らなければ、PR の本文に書く",
    `  5. 生成したものと材料をコミットして ${REMOTE} に push し、PR を作る。PR には ${LABEL_NEEDS_REVIEW} を付け、自動マージしない`,
    "  6. worktree を消す（push できたら手元の作業ブランチも消す）",
    "",
  );
  return lines.join("\n");
}

/** 既存のファイルとの差分（unified diff）。dir の中の相対パスで比べる */
function diffFiles(dir: string, oldPath: string, newPath: string): string {
  const result = runGit(["diff", "--no-index", "--no-color", "--", oldPath, newPath], {
    cwd: dir,
  });
  return (result.stdout ?? "").trim();
}

/** 生成したものを置く。既存があれば書き換えずに案を置く */
function place(
  worktree: string,
  root: string,
  path: string,
  text: string,
  origin: GeneratedFile["origin"],
): GeneratedFile {
  const target = join(root, path);
  if (!existsSync(target)) {
    writeInside(worktree, target, text);
    return { path, origin, placement: "create", proposalPath: null, diff: null };
  }
  if (readFileSync(target, "utf8").replaceAll("\r\n", "\n") === text) {
    return { path, origin, placement: "unchanged", proposalPath: null, diff: null };
  }
  // リポジトリのルートに置くもの（障害用の Issue テンプレート）は、init をかけたディレクトリの外のことがある
  const proposalPath = posix.join(PROPOSALS_DIR, path.replace(/^(\.\.\/)+/, ""));
  writeInside(worktree, join(root, proposalPath), text);
  return {
    path,
    origin,
    placement: "proposal",
    proposalPath,
    diff: diffFiles(root, path, proposalPath),
  };
}

function readText(path: string): string | null {
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

type CheckContext = {
  /** worktree のルート */
  readonly worktree: string;
  /** init をかけたディレクトリ（worktree の中） */
  readonly dir: string;
  /** Okloom が書いたファイル（dir からのパス） */
  readonly ours: readonly string[];
  readonly execute: Executor;
  readonly timeoutMs: number;
  readonly say: (text: string) => void;
};

/**
 * PR の中身で、プロジェクトの setup・整形・check を動かす（docs/decisions.md「M3 #104」）。
 * 設定は worktree に置いたもの（既存があって案にしたときは既存のもの）で、マージした後に効くものと同じ。
 * 整形のコマンドは、コマンドの報告で「ファイルを書き換える」として check から外したもの。動かした後、
 * Okloom が書いたファイル以外への変更は戻す（ベースのブランチで check が通るなら、ふつうは何も変わらない）
 */
async function checkProject(
  context: CheckContext,
  projectPath: string,
  report: ProjectReport | null,
): Promise<LayerCheck> {
  const { worktree, dir, ours, execute, timeoutMs, say } = context;
  const projectAbs = join(dir, projectPath);
  const configPath = join(projectAbs, CONFIG_FILE);
  const configText = readText(configPath);
  if (configText === null) {
    return skippedLayerCheck(projectPath, `${CONFIG_FILE} がないので、check を動かしていない`);
  }
  let config: OkloomConfig;
  try {
    config = parseConfig(configText, inRoot(projectPath, CONFIG_FILE));
  } catch (error) {
    return skippedLayerCheck(
      projectPath,
      `${CONFIG_FILE} を読めないので、check を動かしていない: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  say(`プロジェクト ${projectPath}: この PR の中身で setup・整形・check を動かします\n`);
  const run = async (command: string): Promise<LayerStep> => {
    const attempt = await execute(command, projectAbs, timeoutMs);
    const step = { command, outcome: outcomeOf(attempt), outputTail: attempt.outputTail };
    say(`  ${command}: ${verdictLabel(step.outcome)}\n`);
    return step;
  };
  const setup: LayerStep[] = [];
  for (const command of config.setup) {
    const step = await run(command);
    setup.push(step);
    if (step.outcome !== "pass")
      return summarizeLayerCheck(projectPath, { setup, formatters: [], check: [] });
  }
  const formatters: (LayerStep & { formatted: string[] })[] = [];
  const fixers = (report?.excluded ?? []).filter((e) => e.reason === REWRITES_REASON);
  for (const { command } of fixers) {
    // Okloom のファイルを index に入れておき、整形の後に index と違うファイルを見る
    mustGit(["add", "--", ...ours], dir);
    const before = new Map(ours.map((file) => [file, readText(join(dir, file))]));
    const step = await run(command);
    // init の場所がサブディレクトリでも、worktree の全体を戻す
    dropLinks(worktree);
    const kept = new Set(ours.map((file) => join(dir, file)));
    const others = mustGit(["diff", "--name-only", "-z"], worktree)
      .split("\0")
      .filter((f) => f !== "" && !(kept.has(join(worktree, f)) && existsSync(join(worktree, f))));
    if (others.length > 0) mustGit(["checkout", "--", ...others], worktree);
    formatters.push({
      ...step,
      formatted: ours.filter((file) => readText(join(dir, file)) !== before.get(file)),
    });
  }
  const check: LayerStep[] = [];
  for (const command of config.check.commands) check.push(await run(command));
  return summarizeLayerCheck(projectPath, { setup, formatters, check });
}

export async function projectLayerCommand(
  options: ProjectLayerOptions,
  output: Output,
): Promise<number> {
  const env = options.env ?? process.env;
  const inputs = readInputs(options.root);
  if (!inputs.ok) {
    output.stderr(`okloom init: ${inputs.reason}\n`);
    return 1;
  }
  const info = inspectRepository(options.root);
  if (!info.ok) {
    output.stderr(`okloom init: ${info.reason}\n`);
    return 1;
  }
  const now = options.now();
  const packs = options.packs ?? loadPacks();
  const resolved = resolveBaseBranch(info.top, { base: options.base, repo: options.repo, env });

  if (!options.run) {
    const base = resolved.ok ? resolved.branch : null;
    const materials = gatherMaterials(options.root, options.root, inputs, packs, now);
    const ref = base === null ? null : `refs/remotes/${REMOTE}/${base}`;
    const haveRef =
      ref !== null && git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], info.top).ok;
    const exists = (file: string): boolean | null => {
      if (!haveRef || ref === null) return null;
      const inRepo = info.rootInRepo === "." ? file : posix.join(info.rootInRepo, file);
      return git(["cat-file", "-e", `${ref}:${inRepo}`], info.top).ok;
    };
    output.stdout(
      formatPlan(
        options.root,
        materials,
        resolved.ok
          ? `${REMOTE}/${resolved.branch}（${resolved.source}）`
          : `${REMOTE} の既定のブランチ（わからないので --base で指定する）`,
        exists,
        incidentTemplatePath(info.rootInRepo),
      ),
    );
    output.stdout(
      "計画だけを示しました（何も書いていません）。作るなら --run を付けてください。\n",
    );
    return 0;
  }

  // 設定を作れないプロジェクトがあれば、PR を作らない（マージしても check が通らず、okloom ready も通らない）
  const unconfigurable = inputs.stack.projects.flatMap((project) => {
    const report = inputs.readiness.projects.find((p) => p.path === project.path) ?? null;
    const config = renderConfig(report);
    if (config.text !== null) return [];
    const failing = (report?.commands ?? [])
      .filter((c) => c.verdict !== "pass")
      .map((c) => `${c.stage} の \`${c.command}\`（${verdictLabel(c.verdict)}）`);
    return [{ path: project.path, problems: config.problems, failing }];
  });
  if (unconfigurable.length > 0) {
    output.stderr(
      [
        `okloom init: ${CONFIG_FILE} を作れないプロジェクトがあるので、PR を作りません（claude も起動していません）:`,
        ...unconfigurable.flatMap((c) => [
          `  - プロジェクト ${c.path}: ${c.problems.join("。")}`,
          ...(c.failing.length === 0 ? [] : [`    通らなかったコマンド: ${c.failing.join("、")}`]),
        ]),
        `次にすること: 通らないコマンドを直して（足りないものは okloom ready でも確かめられます）okloom init --commands --run をやり直し、もう一度 okloom init --project-layer --run を実行してください。`,
        "",
      ].join("\n"),
    );
    return 1;
  }
  if (!resolved.ok) {
    output.stderr(`okloom init: ${baseBranchHint(resolved.reason)}\n`);
    return 1;
  }
  const base = resolved.branch;
  output.stdout(`ベースのブランチ: ${REMOTE}/${base}（${resolved.source}）\n`);
  const fetched = git(["fetch", "--quiet", REMOTE, base], info.top);
  if (!fetched.ok) {
    output.stderr(`okloom init: ${REMOTE} から ${base} を取得できません: ${fetched.err}\n`);
    return 1;
  }
  const baseCommit = mustGit(
    ["rev-parse", "--verify", `refs/remotes/${REMOTE}/${base}^{commit}`],
    info.top,
  );
  const branch = `okloom/init-${stamp(now)}-${randomBytes(3).toString("hex")}`;
  const scratch = mkdtempSync(join(tmpdir(), "okloom-layer-"));
  const worktree = join(scratch, "worktree");
  const added = git(["worktree", "add", "--quiet", "-b", branch, worktree, baseCommit], info.top);
  if (!added.ok) {
    rmSync(scratch, { recursive: true, force: true });
    output.stderr(`okloom init: 一時的な worktree を作れません: ${added.err}\n`);
    return 1;
  }
  let pushed = false;
  try {
    const dir = info.rootInRepo === "." ? worktree : join(worktree, info.rootInRepo);
    if (dir !== worktree) makeDirInside(worktree, dir);
    output.stdout(
      `作業ブランチ ${branch} を ${REMOTE}/${base}（${baseCommit.slice(0, 12)}）から作りました\n`,
    );

    // 材料を手元から写す。手元の内容が正本（init が書いたもの）
    const files: GeneratedFile[] = [];
    const localMaterials = gatherMaterials(options.root, options.root, inputs, packs, now);
    for (const file of materialFiles(options.root, localMaterials)) {
      const target = join(dir, file);
      const existed = existsSync(target);
      const same =
        existed && readFileSync(target, "utf8") === readFileSync(join(options.root, file), "utf8");
      if (!same) {
        writeInside(worktree, target, readFileSync(join(options.root, file)));
      }
      files.push({
        path: file,
        origin: "material",
        placement: same ? "unchanged" : existed ? "updated" : "create",
        proposalPath: null,
        diff: null,
      });
    }
    // 起動方法の検出とパックの当てはめは、ベースのブランチの中身で行う
    const materials = gatherMaterials(dir, options.root, inputs, packs, now);

    output.stdout("claude に地図と E2E の観点の下書きを書かせています（読み取りだけ）…\n");
    const run: ClaudeRun = await runClaude({
      cwd: dir,
      prompt: buildLayerPrompt(materials),
      timeoutMs: DEFAULT_LAYER_TIMEOUT_MS,
      tools: LAYER_TOOLS,
      allowedTools: LAYER_TOOLS,
      permissionMode: "dontAsk",
      jsonSchema: LAYER_SCHEMA,
      settingSources: ["user"],
      strictMcpConfig: true,
      maxBudgetUsd: DEFAULT_LAYER_BUDGET_USD,
      env,
    });
    if (!run.ok) {
      output.stderr(
        `okloom init: claude が下書きを返しませんでした: ${run.reason}\n何も push していません。\n`,
      );
      return 1;
    }
    const draft = parseLayerDraft(
      run.output.structuredOutput,
      materials.projects.map((p) => p.project.path),
      (projectPath, entry) => existsSync(join(dir, projectPath, entry)),
    );
    if (!draft.ok) {
      output.stderr(
        `okloom init: claude の下書きの形が違うので使いません。何も push していません:\n${draft.problems.map((p) => `  - ${p}\n`).join("")}`,
      );
      return 1;
    }

    const date = now.toISOString().slice(0, 10);
    const configProblems: { path: string; problems: string[] }[] = [];
    const generated: { path: string; text: string; origin: GeneratedFile["origin"] }[] = [];
    for (const [index, p] of materials.projects.entries()) {
      const projectDraft = draft.value.projects[index];
      if (projectDraft === undefined) continue;
      const skill = renderVerifySkill(p, projectDraft, date);
      const skillProblems = checkSkillFile(skill, VERIFY_SKILL_NAME);
      if (skillProblems.length > 0) {
        output.stderr(
          `okloom init: 組み立てた ${inRoot(p.project.path, VERIFY_SKILL_FILE)} の書式が違います。何も push していません:\n${skillProblems.map((s) => `  - ${s}\n`).join("")}`,
        );
        return 1;
      }
      generated.push(
        {
          path: inRoot(p.project.path, CLAUDE_MD),
          text: renderClaudeMd(p, projectDraft, date),
          origin: "claude",
        },
        { path: inRoot(p.project.path, VERIFY_SKILL_FILE), text: skill, origin: "claude" },
      );
      const config = renderConfig(p.report);
      if (config.text === null)
        configProblems.push({ path: p.project.path, problems: config.problems });
      else
        generated.push({
          path: inRoot(p.project.path, CONFIG_FILE),
          text: config.text,
          origin: "deterministic",
        });
    }
    // 障害用の Issue テンプレート（リポジトリに 1 つ。decisions.md「M6 #199」）。自動で付けるラベルは設定の案と同じ
    generated.push({
      path: incidentTemplatePath(info.rootInRepo),
      text: renderIncidentTemplate(incidentLabelsOfProjects(materials.projects)),
      origin: "deterministic",
    });
    for (const g of generated) files.push(place(worktree, dir, g.path, g.text, g.origin));
    const ours = files.flatMap((f) =>
      f.proposalPath === null ? [f.path] : [f.path, f.proposalPath],
    );

    // マージした後に check が通るかを、PR を作る前に確かめる（M3 #104）
    const execute = (options.executor ?? shellExecutor)(join(scratch, "logs"));
    const checks: LayerCheck[] = [];
    for (const p of materials.projects) {
      checks.push(
        await checkProject(
          {
            worktree,
            dir,
            ours,
            execute,
            timeoutMs: inputs.readiness.timeoutSeconds * 1000,
            say: (text) => output.stdout(text),
          },
          p.project.path,
          p.report,
        ),
      );
    }

    // setup などが作ったファイルは入れず、Okloom が書いたファイルだけをコミットする
    mustGit(["add", "--", ...ours], dir);
    if (git(["diff", "--cached", "--quiet"], worktree).ok) {
      output.stdout(`${REMOTE}/${base} と同じ内容なので、コミットも PR も作りません。\n`);
      return 0;
    }
    mustGit(
      ["commit", "--quiet", "-m", "Okloom のプロジェクト層と設定（okloom init --project-layer）"],
      worktree,
    );
    // push した後に組み立てで落ちて、PR のないブランチが残らないようにする
    const body = withHiddenSection(
      formatLayerPullRequestBody({
        materials,
        files,
        configProblems,
        base: { branch: base, commit: baseCommit },
        claudeCostUsd: run.output.costUsd,
        checks,
      }),
      worktree,
      baseCommit,
      commitIdOf(worktree, "HEAD"),
    );
    const pushResult = git(["push", "--quiet", REMOTE, `HEAD:refs/heads/${branch}`], worktree);
    if (!pushResult.ok) {
      output.stderr(
        `okloom init: ${REMOTE} に push できません: ${pushResult.err}\n作業ブランチ ${branch} は手元に残しました。\n`,
      );
      return 1;
    }
    pushed = true;
    const forge = openForge({ cwd: info.top, repo: options.repo, env });
    let url: string;
    try {
      forge.ensureLabels();
      url = forge.createPullRequest({
        base,
        head: branch,
        title: "Okloom の立ち上げ：プロジェクト層と設定",
        body,
        labels: [LABEL_NEEDS_REVIEW],
      });
    } catch (error) {
      output.stderr(
        `okloom init: ブランチ ${branch} は push しましたが、PR を作れませんでした: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      return 1;
    }
    for (const f of files.filter((f) => f.placement === "proposal")) {
      output.stdout(`既存の ${f.path} は書き換えず、案を ${f.proposalPath} に置きました\n`);
    }
    for (const c of configProblems) {
      output.stdout(`プロジェクト ${c.path} の設定は作れませんでした: ${c.problems.join("。")}\n`);
    }
    for (const c of checks.filter((c) => c.status === "failed")) {
      output.stdout(
        `プロジェクト ${c.path}: この PR の中身では check が通りません（${c.reason}）。PR の本文に書きました。直してからマージしてください\n`,
      );
    }
    output.stdout(
      `PR を作りました（${LABEL_NEEDS_REVIEW}。自動マージしません。人が確かめてマージしてください）: ${url}\n`,
    );
    return 0;
  } catch (error) {
    output.stderr(`okloom init: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  } finally {
    discardScratchWorktree(info.top, worktree, scratch);
    // push できたブランチと、何もコミットしなかったブランチは手元に残さない（push できなかったコミットは残す）
    const unpushedCommit =
      !pushed && git(["rev-list", "-1", `${baseCommit}..${branch}`], info.top).out !== "";
    if (!unpushedCommit) git(["branch", "-D", branch], info.top);
  }
}
