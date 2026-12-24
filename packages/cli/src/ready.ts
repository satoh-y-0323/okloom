/**
 * `okloom ready`：準備完了の条件（チェックが通る・E2E が 1 本以上通る・評価セットがある。architecture.md 4 章）を、
 * ファイルだけから決定論で判定する（docs/decisions.md「M3 #95」）。コマンドは動かさず、何も書かない。
 *
 * - チェックと E2E：`okloom init --commands --run` の報告（`.okloom/readiness.json`）にある、実際に動かした結果。
 *   プロジェクトに `.okloom/config.json` があれば、設定のコマンドが報告で通ったかを見る（無人運転のループが動かすのは
 *   設定のコマンドなので）。なければ報告の判定をそのまま使う
 * - 評価セット：プロジェクトの `.okloom/evals/`（eval-set.ts）を、いまのファイルから読む
 *
 * プロセスプロファイル（設定の profile。M5 #166）は条件ではないが、無人運転の動き（自動マージするか・並列するか）を
 * 決めるので、プロジェクトごとに示す。設定がなければ既定の agile。
 *
 * 報告は動かしたときのコミットのものなので、いまの HEAD と違えば、そのことを根拠に添える（不合格にはしない）。
 * プロジェクトの verify スキルに、#343 より前の init が写した汎用の観点の節が残っていれば、消してよいと添える（不合格にはしない）。
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { commandTimeoutBudgetNotice } from "./budget.ts";
import type { Output } from "./cli.ts";
import { commandsHowTo, FIRST_E2E_HINT } from "./command-discovery.ts";
import {
  CONFIG_FILE,
  ConfigError,
  DEFAULT_PROFILE,
  type OkloomConfig,
  type ProcessProfile,
  parseConfig,
} from "./config.ts";
import { type EvalSet, evalSetProblems, evalSetSummary, readEvalSet } from "./eval-set.ts";
import { installedGitProblem } from "./git-version.ts";
import { allPlatformCommands } from "./mobile-platforms.ts";
import { projectHooksNotice, skippedHooks } from "./project-hooks.ts";
import { CORE_VERIFY_SKILL, legacyGenericHeadings, VERIFY_SKILL_FILE } from "./project-layer.ts";
import {
  type CommandResult,
  evidenceProblem,
  type ProjectReport,
  READINESS_FILE,
  type ReadinessFile,
  readReadinessFile,
  verdictLabel,
} from "./readiness.ts";
import type { ReadinessCriterion, ReadinessRecord } from "./records.ts";
import { installedSrtVersion, SRT_VERSION, srtGuide } from "./sandbox.ts";
import { enforceMachineNotice } from "./sandbox-enforce.ts";
import { runGit } from "./worktree-guard.ts";

export const READY_HELP = `使い方: okloom ready [オプション]

準備完了の条件（チェックが通る・E2E が 1 本以上通る・評価セットがある）を、プロジェクトごとに判定し、
条件ごとの合否と根拠を表示する。コマンドは動かさず、何も書かない。

  チェックと E2E   ${READINESS_FILE}（okloom init --commands --run の報告）の、実際に動かした結果を見る。
                   プロジェクトに ${CONFIG_FILE} があれば、設定の check のコマンドがすべて通り、設定の E2E の
                   コマンドが 1 本以上通って証拠を作ったかを見る。なければ報告の判定を使う
  評価セット       プロジェクトの .okloom/evals/ に使える事例が 1 件以上あり、使えない事例がないか。
                   事例は <ID>/case.json と <ID>/issue.md の 2 つのファイル（形は docs/decisions.md「M3 #95」）

プロセスプロファイル（${CONFIG_FILE} の profile。agile・waterfall）も示す。準備完了の判定には効かない。
設定がなければ既定の agile。

報告がいまの HEAD より古ければ、そのことを示す。動かし直すときは okloom init --commands --run を使う。

プロジェクトの verify スキル（.claude/skills/verify/SKILL.md）に、前の版の okloom init が写した汎用の観点の節が
残っていれば、消してよいことを示す（判定には効かない）。

作業役のサンドボックスに要る sandbox-runtime（srt）が入っているかも示す（判定には効かない）。設定の
modes.sandbox が off でないのに入っていないか版が違えば、入れ方も示す（Okloom は入れない）。

Okloom が自分で動かす git では動かない、プロジェクトの git の hook（pre-push など）があれば示す（判定には効かない）。

終了コード: 0 = すべてのプロジェクトが準備完了、1 = 準備完了でないプロジェクトがある・判定できない

オプション:
  --root <dir>   ${READINESS_FILE} のあるディレクトリ（okloom init をかけたディレクトリ。既定は今のディレクトリ）
  --json         判定を JSON で出す
  -h, --help     この説明を表示する
`;

/** 条件 1 つの判定。reasons は根拠（通ったときも落ちたときも書く） */
export type CriterionJudgement = {
  readonly ok: boolean;
  readonly reasons: readonly string[];
};

export type ProjectReadiness = {
  readonly path: string;
  readonly ready: boolean;
  readonly check: CriterionJudgement;
  readonly e2e: CriterionJudgement;
  readonly evalSet: CriterionJudgement;
  /**
   * プロセスプロファイル。設定がなければ既定の agile、設定が不正で読めなければ null。判定には効かない（M5 #166）
   */
  readonly profile: ProcessProfile | null;
  /** 判定には効かない添え書き（報告が古いなど） */
  readonly notes: readonly string[];
};

export type ReadyResult = {
  readonly ready: boolean;
  /** 材料にした報告 */
  readonly report: { readonly generatedAt: string; readonly commit: string };
  readonly projects: readonly ProjectReadiness[];
};

/** 設定を読んだ結果。ファイルがなければ null */
export type ProjectConfig =
  | { readonly ok: true; readonly config: OkloomConfig }
  | { readonly ok: false; readonly reason: string }
  | null;

function resultText(result: CommandResult): string {
  const times = result.outcomes.length > 0 ? `（${result.outcomes.length} 回）` : "";
  const reason = result.reason !== null ? `（${result.reason}）` : "";
  return `${result.command}: ${verdictLabel(result.verdict)}${times}${reason}`;
}

function findResult(project: ProjectReport, stage: "check" | "e2e", command: string) {
  return project.commands.find((r) => r.stage === stage && r.command === command);
}

/** 種類を決めていないコマンド（#409）が残っていれば、設定があってもチェックの条件を満たさない */
function judgeCheck(project: ProjectReport, config: ProjectConfig): CriterionJudgement {
  const judged = judgeCheckCommands(project, config);
  const undecided = (project.undecided ?? []).filter((u) => u.required);
  if (undecided.length === 0) return judged;
  return {
    ok: false,
    reasons: [
      ...judged.reasons,
      `種類（setup・check・E2E）を決めていないコマンドがある: ${undecided.map((u) => u.command).join("、")}`,
      `${commandsHowTo(project.path)}。そのまま貼れる形は okloom init --commands が示す`,
    ],
  };
}

function howTo(project: ProjectReport, stage: "check" | "e2e"): string[] {
  return project.unknownLanguage === true ? [commandsHowTo(project.path, stage)] : [];
}

function judgeCheckCommands(project: ProjectReport, config: ProjectConfig): CriterionJudgement {
  const ran = project.commands.filter((r) => r.stage === "check");
  if (config === null) {
    return {
      ok: project.criteria.checkPasses,
      reasons: [
        `${CONFIG_FILE} がないので、報告の判定を使う`,
        ...(ran.length === 0
          ? ["check のコマンドが見つからなかった", ...howTo(project, "check")]
          : ran.map(resultText)),
      ],
    };
  }
  if (!config.ok) return { ok: false, reasons: [config.reason] };
  if (config.config.modes.check === "off") {
    return {
      ok: false,
      reasons: [`${CONFIG_FILE} の modes.check が off で、チェックを動かさない`],
    };
  }
  const commands = config.config.check.commands;
  if (commands.length === 0) {
    return { ok: false, reasons: [`${CONFIG_FILE} に check のコマンドがない`] };
  }
  const reasons: string[] = [];
  let ok = true;
  for (const command of commands) {
    const result = findResult(project, "check", command);
    if (result === undefined) {
      ok = false;
      reasons.push(`${command}: 報告で動かしていない（設定にだけある）`);
    } else {
      if (result.verdict !== "pass") ok = false;
      reasons.push(resultText(result));
    }
  }
  return { ok, reasons };
}

function judgeE2e(project: ProjectReport, config: ProjectConfig): CriterionJudgement {
  const ran = project.commands.filter((r) => r.stage === "e2e");
  const withEvidence = (r: CommandResult): string =>
    r.verdict === "pass"
      ? r.evidence.length > 0
        ? `${resultText(r)}、証拠 ${r.evidence.join(", ")}`
        : r.evidenceCandidates !== undefined || r.evidenceMissing !== undefined
          ? `${resultText(r)}、${evidenceProblem(r, project.path, true)}`
          : `${resultText(r)}、証拠を作らない`
      : resultText(r);
  if (config === null) {
    return {
      ok: project.criteria.e2ePasses,
      reasons: [
        `${CONFIG_FILE} がないので、報告の判定を使う`,
        ...(ran.length === 0
          ? ["E2E のコマンドが見つからなかった", FIRST_E2E_HINT, ...howTo(project, "e2e")]
          : ran.map(withEvidence)),
      ],
    };
  }
  if (!config.ok) return { ok: false, reasons: [config.reason] };
  if (config.config.modes.e2e === "off") {
    return { ok: false, reasons: [`${CONFIG_FILE} の modes.e2e が off で、E2E を動かさない`] };
  }
  // スマホの OS ごとの E2E（M7 #235）も数える。この機械で動かせない OS のものは、確かめていないことを示す
  const commands = [...config.config.e2e.commands, ...allPlatformCommands(config.config)];
  if (commands.length === 0) {
    return { ok: false, reasons: [`${CONFIG_FILE} に E2E のコマンドがない`, FIRST_E2E_HINT] };
  }
  const reasons: string[] = [];
  let ok = false;
  for (const command of commands) {
    const result = findResult(project, "e2e", command);
    if (result === undefined) {
      reasons.push(`${command}: 報告で動かしていない（設定にだけある）`);
      continue;
    }
    if (result.unverifiedPlatform !== undefined) {
      reasons.push(
        `${command}: この機械で動かせない OS なので確かめていない（${result.unverifiedPlatform}）。okloom run はこの OS を未確認として人に回す`,
      );
      continue;
    }
    if (result.verdict === "pass" && result.evidence.length > 0) ok = true;
    reasons.push(withEvidence(result));
  }
  return { ok, reasons };
}

function judgeEvalSet(evalSet: EvalSet): CriterionJudgement {
  const problems = evalSetProblems(evalSet);
  if (problems.length === 0) return { ok: true, reasons: [evalSetSummary(evalSet)] };
  const usable = evalSet.cases.some((c) => c.case !== null);
  return { ok: false, reasons: [...(usable ? [evalSetSummary(evalSet)] : []), ...problems] };
}

/**
 * 1 つのプロジェクトの準備完了を判定する（純粋な関数）。head はいまの HEAD のコミット（わからなければ null）
 */
export function judgeProject(
  report: ReadinessFile,
  project: ProjectReport,
  config: ProjectConfig,
  evalSet: EvalSet,
  head: string | null,
  verifySkill: string | null = null,
): ProjectReadiness {
  const check = judgeCheck(project, config);
  const e2e = judgeE2e(project, config);
  const evals = judgeEvalSet(evalSet);
  const notes: string[] = [];
  if (head !== null && head !== report.location.commit) {
    notes.push(
      `チェックと E2E の結果は、コミット ${report.location.commit.slice(0, 12)} で動かしたもの（${report.generatedAt}）。いまの HEAD は ${head.slice(0, 12)}。動かし直すなら okloom init --commands --run`,
    );
  }
  const legacy = verifySkill === null ? [] : legacyGenericHeadings(verifySkill);
  if (legacy.length > 0) {
    notes.push(
      `${VERIFY_SKILL_FILE} に、前の版の okloom init が写した汎用の観点の節（${legacy.map((h) => `「${h.replace(/^## /, "")}」`).join("・")}）が残っている。いまは Okloom のプラグインのスキル ${CORE_VERIFY_SKILL} が持つので、節ごと消してよい（残すと、こちらが優先されて古い文が効き続ける）`,
    );
  }
  const timeoutNotice = config?.ok === true ? commandTimeoutBudgetNotice(config.config) : null;
  if (timeoutNotice !== null) notes.push(timeoutNotice);
  const enforceNotice = config?.ok === true ? enforceMachineNotice(project, config.config) : null;
  if (enforceNotice !== null) notes.push(enforceNotice);
  return {
    path: project.path,
    ready: check.ok && e2e.ok && evals.ok,
    check,
    e2e,
    evalSet: evals,
    profile: config === null ? DEFAULT_PROFILE : config.ok ? config.config.profile : null,
    notes,
  };
}

/** プロジェクトの設定を読む。ファイルがなければ null */
export function readProjectConfig(projectDir: string): ProjectConfig {
  const path = join(projectDir, ...CONFIG_FILE.split("/"));
  if (!existsSync(path)) return null;
  try {
    return { ok: true, config: parseConfig(readFileSync(path, "utf8"), CONFIG_FILE) };
  } catch (error) {
    return {
      ok: false,
      reason:
        error instanceof ConfigError
          ? `${CONFIG_FILE} が不正（${error.problems.join("、")}）`
          : `${CONFIG_FILE} を読めません: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** プロジェクトの verify スキルの文。なければ null */
function readVerifySkill(projectDir: string): string | null {
  const path = join(projectDir, ...VERIFY_SKILL_FILE.split("/"));
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function headOf(root: string): string | null {
  const result = runGit(["rev-parse", "--verify", "HEAD"], {
    cwd: root,
  });
  return result.status === 0 ? result.stdout.trim() : null;
}

/** root（init をかけたディレクトリ）の報告とファイルから、すべてのプロジェクトを判定する */
export function judgeReadiness(
  root: string,
):
  | { readonly ok: true; readonly result: ReadyResult }
  | { readonly ok: false; readonly reason: string } {
  const read = readReadinessFile(root);
  if (!read.ok) return read;
  const report = read.value;
  const head = headOf(root);
  const projects = report.projects.map((project) => {
    const dir = join(root, project.path);
    return judgeProject(
      report,
      project,
      readProjectConfig(dir),
      readEvalSet(dir),
      head,
      readVerifySkill(dir),
    );
  });
  return {
    ok: true,
    result: {
      ready: projects.length > 0 && projects.every((p) => p.ready),
      report: { generatedAt: report.generatedAt, commit: report.location.commit },
      projects,
    },
  };
}

/** プロジェクトからリポジトリのルートまでさかのぼって、最初に報告のあるディレクトリ。なければ null */
function reportRootOf(repoRoot: string, projectAbs: string): string | null {
  let root = projectAbs;
  while (!existsSync(join(root, ...READINESS_FILE.split("/")))) {
    const parent = dirname(root);
    if (relative(repoRoot, root) === "" || parent === root) return null;
    root = parent;
  }
  return root;
}

/** `okloom run` が出す、報告で enforce を確かめた OS がこの機械と違うという注意（#420）。モードは変えない。なければ null */
export function runEnforceNotice(
  repoRoot: string,
  projectDir: string,
  config: OkloomConfig,
): string | null {
  const projectAbs = projectDir === "." ? repoRoot : join(repoRoot, projectDir);
  const root = reportRootOf(repoRoot, projectAbs);
  const read = root === null ? null : readReadinessFile(root);
  if (root === null || read?.ok !== true) return null;
  const path = relative(root, projectAbs).replaceAll("\\", "/") || ".";
  return enforceMachineNotice(
    read.value.projects.find((p) => p.path === path),
    config,
  );
}

/**
 * `okloom run` が Issue を取り込む前に使う判定（M3 #95）。プロジェクトのディレクトリからリポジトリのルートまで
 * さかのぼって、最初に見つかった `.okloom/readiness.json` の、そのプロジェクトの結果で判定する。
 * 準備完了でなくても run は止めない（警告と run.json の記録だけ）。projectDir はルートからの相対パス
 */
export function judgeRunReadiness(repoRoot: string, projectDir: string): ReadinessRecord {
  const projectAbs = projectDir === "." ? repoRoot : join(repoRoot, projectDir);
  const root = reportRootOf(repoRoot, projectAbs);
  if (root === null) {
    return {
      ready: false,
      report: null,
      unmet: ["check", "e2e", "evalSet"],
      reasons: [
        `${READINESS_FILE} が見つからない（okloom init --commands --run で作る）。チェックと E2E が通るかを確かめていない`,
      ],
    };
  }
  const reportPath = relative(repoRoot, join(root, READINESS_FILE)).replaceAll("\\", "/");
  const read = readReadinessFile(root);
  if (!read.ok) {
    return {
      ready: false,
      report: reportPath,
      unmet: ["check", "e2e", "evalSet"],
      reasons: [read.reason],
    };
  }
  const path = relative(root, projectAbs).replaceAll("\\", "/") || ".";
  const project = read.value.projects.find((p) => p.path === path);
  if (project === undefined) {
    return {
      ready: false,
      report: reportPath,
      unmet: ["check", "e2e", "evalSet"],
      reasons: [`${reportPath} に、このプロジェクト（${path}）の結果がない`],
    };
  }
  const judged = judgeProject(
    read.value,
    project,
    readProjectConfig(projectAbs),
    readEvalSet(projectAbs),
    headOf(repoRoot),
  );
  const criteria: readonly [ReadinessCriterion, string, CriterionJudgement][] = [
    ["check", "チェックが通る", judged.check],
    ["e2e", "E2E が 1 本以上通る", judged.e2e],
    ["evalSet", "評価セットがある", judged.evalSet],
  ];
  const unmet = criteria.filter(([, , j]) => !j.ok);
  return {
    ready: judged.ready,
    report: reportPath,
    unmet: unmet.map(([key]) => key),
    reasons: unmet.map(([, label, j]) => `${label}: ${j.reasons.join("、")}`),
  };
}

/** プロファイルが無人運転の動きをどう変えるか */
export function profileText(profile: ProcessProfile | null): string {
  if (profile === null) return `${CONFIG_FILE} が不正で読めない`;
  return profile === "waterfall"
    ? "waterfall（合格した PR も自動マージせず人に回す。Issue 単位の並列をしない）"
    : "agile（合格した PR は承認判定の規則で自動マージする）";
}

function criterionLines(label: string, judgement: CriterionJudgement): string[] {
  return [
    `  ${judgement.ok ? "○" : "×"} ${label}`,
    ...judgement.reasons.map((reason) => `      ${reason}`),
  ];
}

export function formatReady(result: ReadyResult): string {
  const lines: string[] = [];
  for (const project of result.projects) {
    lines.push(`プロジェクト ${project.path}: ${project.ready ? "準備完了" : "準備完了でない"}`);
    lines.push(...criterionLines("チェックが通る", project.check));
    lines.push(...criterionLines("E2E が 1 本以上通る", project.e2e));
    lines.push(...criterionLines("評価セットがある", project.evalSet));
    lines.push(`  プロファイル: ${profileText(project.profile)}`);
    for (const note of project.notes) lines.push(`  メモ: ${note}`);
    lines.push("");
  }
  if (result.projects.length === 0) lines.push(`${READINESS_FILE} にプロジェクトがない`, "");
  lines.push(
    result.ready
      ? "すべてのプロジェクトが準備完了です。"
      : "準備完了でないプロジェクトがあります。",
  );
  return `${lines.join("\n")}\n`;
}

export function readyCommand(args: readonly string[], output: Output): number {
  let values: { root?: string; json?: boolean; help?: boolean };
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        root: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    output.stderr(
      `okloom ready: ${error instanceof Error ? error.message : String(error)}\n\n${READY_HELP}`,
    );
    return 1;
  }
  if (values.help === true) {
    output.stdout(READY_HELP);
    return 0;
  }
  const root = resolve(values.root ?? ".");
  const judged = judgeReadiness(root);
  if (!judged.ok) {
    output.stderr(`okloom ready: ${judged.reason}\n`);
    return 1;
  }
  // サンドボックスは条件ではなくマシンの状態なので、判定（judgeReadiness）の外で足す（decisions.md「#374」）
  const installed = installedSrtVersion();
  if (values.json === true) {
    const sandbox = { srt: { installed, required: SRT_VERSION } };
    output.stdout(
      `${JSON.stringify({ ...judged.result, sandbox, gitProblem: installedGitProblem(), skippedGitHooks: skippedHooks(root) }, null, 2)}\n`,
    );
  } else {
    const used = judged.result.projects.some((project) => {
      const config = readProjectConfig(join(root, project.path));
      return config?.ok === true && config.config.modes.sandbox !== "off";
    });
    const hooks = installedGitProblem() ?? projectHooksNotice(root);
    output.stdout(
      `${formatReady(judged.result)}${hooks === null ? "" : `\nメモ: ${hooks}\n`}\n${srtGuide({ installed, platform: process.platform, brief: !used })}`,
    );
  }
  return judged.result.ready ? 0 : 1;
}
