/**
 * `okloom init --baseline`：既存アプリの現在の動作を記録する入力を決め、どこで何を動かすかを示す。
 * `--run` を付けたときだけ、一時的な git worktree で setup（準備の状況の報告で通ったもの）を動かしてから
 * 入力を動かし、プロジェクトごとの `.okloom/baseline.json` に記録する（baseline.ts。docs/decisions.md「M3 #92」）。
 * 記録したプロジェクトは、`.okloom/readiness.json` の設定の案の check に `okloom baseline` を足す。
 */
import { isAbsolute, join, relative } from "node:path";
import {
  BASELINE_COMMAND,
  BASELINE_FILE,
  BASELINE_FILE_VERSION,
  type BaselineFile,
  type Case,
  type Detected,
  detectTarget,
  discoverCases,
  existsBaseline,
  readBaselineFile,
  recordCases,
  type Target,
  writeBaselineFile,
} from "./baseline.ts";
import type { Output } from "./cli.ts";
import { baselineKeysNote, withheldTokensNote } from "./cloud-env.ts";
import { formatInitFiles } from "./init-format.ts";
import {
  createTempWorktree,
  inspectRepository,
  outcomeOf,
  type ProjectReport,
  READINESS_FILE,
  type ReadinessFile,
  readReadinessFile,
  shellExecutor,
  verdictLabel,
  writeReadinessFile,
} from "./readiness.ts";
import { realRoot } from "./safe-write.ts";
import { withUncheckedCommand } from "./sandbox-enforce.ts";
import type { Evidence, Project } from "./stack.ts";
import { readStackFile, STACK_FILE } from "./stack.ts";
import { repoViewOf } from "./stack-detect.ts";
import { WorktreeChangedError } from "./worktree-guard.ts";

export type BaselineOptions = {
  readonly root: string;
  readonly run: boolean;
  readonly runs: number;
  readonly timeoutSeconds: number;
  readonly json: boolean;
  readonly now: () => Date;
  /** テストで環境変数を差し替える */
  readonly env?: NodeJS.ProcessEnv;
};

/** プロジェクトごとの計画 */
export type BaselinePlan = {
  readonly path: string;
  /** 記録の対象。記録できなければ null（reason に理由） */
  readonly target: Target | null;
  readonly reason: string | null;
  /** 先に動かす setup（準備の状況の報告で通ったもの） */
  readonly setup: readonly string[];
  /** 記録の前に決まる入力（利用者が足したものを含む） */
  readonly cases: readonly Case[];
  /** すでにある記録から引き継ぐもの */
  readonly kept: { readonly manual: number; readonly normalize: number; readonly target: boolean };
};

function projectDir(root: string, path: string): string {
  return path === "." ? root : join(root, path);
}

/** すでにある記録から、利用者が足した入力・正規化の規則・直した対象を引き継ぐ */
function previous(root: string, project: Project): ReturnType<typeof readBaselineFile> | null {
  const dir = projectDir(root, project.path);
  return existsBaseline(dir) ? readBaselineFile(dir) : null;
}

export function planProject(
  root: string,
  project: Project,
  readiness: ProjectReport | undefined,
): BaselinePlan | { error: string } {
  const view = repoViewOf(root);
  const old = previous(root, project);
  if (old !== null && !old.ok) {
    return {
      error: `${project.path === "." ? "" : `${project.path}/`}${old.reason}。直すか消してから動かしてください`,
    };
  }
  const setup = readiness?.config.setup ?? [];
  const detected = detectTarget(view, project);
  const target: Target | null =
    old?.ok === true ? old.value.target : detected.ok ? detected.value.target : null;
  const empty = { manual: 0, normalize: 0, target: false };
  if (target === null) {
    return {
      path: project.path,
      target: null,
      reason: detected.ok ? null : detected.reason,
      setup,
      cases: [],
      kept: empty,
    };
  }
  const names = detected.ok ? detected.value.names : [];
  const discovered = discoverCases(view, project.path, { target, names } satisfies Detected);
  const manual =
    old?.ok === true
      ? [...old.value.cases, ...old.value.excluded.map((e) => e.case)]
          .filter((c) => c.source === "manual")
          .map((c) => ({ ...c, expected: null }))
      : [];
  const manualIds = new Set(manual.map((c) => c.id));
  return {
    path: project.path,
    target,
    reason: null,
    setup,
    cases: [...discovered.filter((c) => !manualIds.has(c.id)), ...manual],
    kept: {
      manual: manual.length,
      normalize: old?.ok === true ? old.value.normalize.length : 0,
      target: old?.ok === true,
    },
  };
}

function evidenceText(evidence: readonly Evidence[]): string {
  return evidence.map((e) => `${e.file}: ${e.detail}`).join(" / ");
}

function inputText(c: Case): string {
  if (c.input.kind === "cli")
    return c.input.args.length === 0 ? "（引数なし）" : c.input.args.join(" ");
  return c.input.requests.map((r) => `${r.method} ${r.path}`).join(" → ");
}

function targetText(target: Target): string {
  return target.kind === "cli"
    ? `CLI: ${target.command} <引数>`
    : `Web: ${target.start}（${target.portEnv} に空いているポートを渡す）`;
}

/** 動かす前に示す計画 */
export function formatBaselinePlan(
  plans: readonly BaselinePlan[],
  location: { commit: string; uncommittedChanges: boolean },
  runs: number,
  timeoutSeconds: number,
): string {
  const lines = [
    `動かす場所: 一時的な git worktree（OS の一時ディレクトリの下）。コミット ${location.commit.slice(0, 12)} を取り出し、終わったら消す`,
    "  手元の作業ツリーは変えない。書くのは、プロジェクトごとの記録 .okloom/baseline.json と、報告の .okloom/readiness.json の設定の案だけ",
    location.uncommittedChanges
      ? "  手元にコミットしていない変更があるが、worktree には入らない"
      : "  手元にコミットしていない変更はない",
    `回数: 入力を足すために 1 回、それから全部の入力を ${runs} 回ずつ動かす（結果が変われば記録から外す）。時間の上限は 1 つの入力で ${timeoutSeconds} 秒`,
    "",
  ];
  for (const plan of plans) {
    lines.push(`プロジェクト ${plan.path}`);
    if (plan.target === null) {
      lines.push(`  記録しない: ${plan.reason}`);
      lines.push("");
      continue;
    }
    lines.push(
      `  対象 ${targetText(plan.target)}${plan.kept.target ? "（すでにある記録から引き継ぐ）" : ""}`,
    );
    if (plan.target.evidence.length > 0)
      lines.push(`         根拠: ${evidenceText(plan.target.evidence)}`);
    for (const command of plan.setup) lines.push(`  setup  ${command}`);
    if (plan.setup.length === 0)
      lines.push("  setup  なし（準備の状況の報告で通った setup がない）");
    for (const c of plan.cases) {
      lines.push(`  入力 ${c.id}: ${inputText(c)}`);
      lines.push(`         理由: ${c.reason}`);
      if (c.evidence.length > 0) lines.push(`         根拠: ${evidenceText(c.evidence)}`);
    }
    lines.push(
      plan.target.kind === "cli"
        ? "  記録のときに --help の出力を読み、選択肢ごとと出力ファイルのオプションで README の例を変えた入力を足す"
        : "  記録のときに画面の POST のフォームを読み、既定の値で送って、送った後の画面を開く入力を足す",
    );
    if (plan.kept.manual > 0 || plan.kept.normalize > 0) {
      lines.push(
        `  すでにある記録から、利用者が足した入力 ${plan.kept.manual} 件と正規化の規則 ${plan.kept.normalize} 件を引き継ぐ`,
      );
    }
    lines.push("");
  }
  return lines.join("\n");
}

/** 記録したプロジェクトの設定の案の check に `okloom baseline` を足す */
export function withBaselineCommand(report: ProjectReport): ProjectReport {
  if (report.config.check.commands.includes(BASELINE_COMMAND)) return report;
  // 報告で動かした（--commands --run が記録をコミットしたものから動かした）なら、結果のとおりにする。
  // 通らなかったものを案に足すと、案が通らないコマンドを含む
  if (report.commands.some((c) => c.stage === "check" && c.command === BASELINE_COMMAND)) {
    return report;
  }
  const checked = withUncheckedCommand(report, BASELINE_COMMAND);
  return {
    ...checked,
    notes: [
      ...checked.notes,
      `差分テストの記録（${BASELINE_FILE}）があるので、check に ${BASELINE_COMMAND} を足した。記録は .okloom/ の下なので、常に保護される`,
    ],
    config: {
      ...checked.config,
      check: { commands: [...checked.config.check.commands, BASELINE_COMMAND] },
    },
  };
}

/** 報告の設定の案に、記録のあるプロジェクトの `okloom baseline` を足す（init-commands.ts も使う） */
export function addBaselineCommands(root: string, report: ReadinessFile): ReadinessFile {
  return {
    ...report,
    projects: report.projects.map((p) =>
      existsBaseline(projectDir(root, p.path)) ? withBaselineCommand(p) : p,
    ),
  };
}

export async function baselineInitCommand(
  options: BaselineOptions,
  output: Output,
): Promise<number> {
  const stack = readStackFile(options.root);
  if (!stack.ok) {
    output.stderr(`okloom init: ${stack.reason}\n`);
    return 1;
  }
  if (stack.value.confirmedAt === null) {
    output.stderr(
      `okloom init: ${STACK_FILE} がまだ確定していません。直して okloom init --confirm で確定してから --baseline を使ってください\n`,
    );
    return 1;
  }
  const readiness = readReadinessFile(options.root);
  if (!readiness.ok) {
    output.stderr(
      `okloom init: ${readiness.reason}。記録の前に動かす setup を決めるため、先に okloom init --commands --run を動かしてください\n`,
    );
    return 1;
  }
  const info = inspectRepository(options.root);
  if (!info.ok) {
    output.stderr(`okloom init: ${info.reason}\n`);
    return 1;
  }
  const plans: BaselinePlan[] = [];
  for (const project of stack.value.projects) {
    const plan = planProject(
      options.root,
      project,
      readiness.value.projects.find((p) => p.path === project.path),
    );
    if ("error" in plan) {
      output.stderr(`okloom init: ${plan.error}\n`);
      return 1;
    }
    plans.push(plan);
  }
  const say = options.json ? output.stderr : output.stdout;
  say(formatBaselinePlan(plans, info, options.runs, options.timeoutSeconds));
  if (!options.run) {
    if (options.json) output.stdout(`${JSON.stringify(plans, null, 2)}\n`);
    say("まだ何も動かしていません。この計画で記録するなら、同じ指定に --run を付けてください。\n");
    return 0;
  }

  let worktree: ReturnType<typeof createTempWorktree>;
  try {
    worktree = createTempWorktree(options.root);
  } catch (error) {
    output.stderr(`okloom init: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  const recorded: { path: string; file: BaselineFile }[] = [];
  const failures: string[] = [];
  let formatted = "";
  try {
    say(`worktree: ${worktree.dir}\n`);
    const execute = shellExecutor(join(worktree.scratch, "logs"));
    for (const plan of plans) {
      if (plan.target === null) continue;
      const projectAbs = join(worktree.dir, worktree.rootInRepo, plan.path);
      const inside = relative(worktree.dir, projectAbs);
      if (inside.startsWith("..") || isAbsolute(inside)) {
        output.stderr(
          `okloom init: 動かす場所（${projectAbs}）が一時的な worktree の外なので、動かしません\n`,
        );
        return 1;
      }
      say(`${plan.path}（${projectAbs}）\n`);
      let setupFailed: string | null = null;
      for (const command of plan.setup) {
        say(`  setup ${command} …`);
        const attempt = await execute(
          command,
          projectAbs,
          // 報告でコマンドを動かしたときと同じ上限
          readiness.value.timeoutSeconds * 1000,
        );
        const outcome = outcomeOf(attempt);
        say(` ${verdictLabel(outcome)}\n`);
        if (outcome !== "pass") {
          const withheld = withheldTokensNote(options.env ?? process.env);
          setupFailed = `setup の ${command} が通らない（${verdictLabel(outcome)}）:\n${attempt.outputTail.slice(-2000)}${withheld === null ? "" : `\n${withheld}`}`;
          break;
        }
      }
      if (setupFailed !== null) {
        failures.push(`${plan.path}: ${setupFailed}`);
        continue;
      }
      const old = previous(
        options.root,
        stack.value.projects.find((p) => p.path === plan.path) as Project,
      );
      const rules = old?.ok === true ? old.value.normalize : [];
      const result = await recordCases(plan.target, plan.cases, projectAbs, {
        runs: options.runs,
        timeoutMs: options.timeoutSeconds * 1000,
        rules,
        progress: say,
        ...(options.env === undefined ? {} : { env: options.env }),
      });
      if (!result.ok) {
        failures.push(`${plan.path}: ${result.reason}`);
        continue;
      }
      recorded.push({
        path: plan.path,
        file: {
          version: BASELINE_FILE_VERSION,
          recordedAt: options.now().toISOString(),
          commit: worktree.commit,
          runs: options.runs,
          timeoutSeconds: options.timeoutSeconds,
          target: plan.target,
          normalize: rules,
          cases: result.value.cases,
          excluded: result.value.excluded,
        },
      });
    }
    for (const { path, file } of recorded)
      writeBaselineFile(realRoot(projectDir(options.root, path)), file);
    if (recorded.length > 0) {
      writeReadinessFile(
        realRoot(options.root),
        addBaselineCommands(options.root, readiness.value),
      );
      // 書いた記録と報告をそのままコミットしても、プロジェクトの整形の確かめが落ちないように整える（#194）
      formatted = await formatInitFiles({
        localDir: options.root,
        worktreeDir: join(worktree.dir, worktree.rootInRepo),
        worktreeRoot: worktree.dir,
        files: [
          READINESS_FILE,
          ...recorded.map(({ path }) =>
            path === "." ? BASELINE_FILE : `${path}/${BASELINE_FILE}`,
          ),
        ],
        projects: readiness.value.projects,
        execute,
        timeoutMs: readiness.value.timeoutSeconds * 1000,
        say,
      });
    }
  } catch (error) {
    if (!(error instanceof WorktreeChangedError)) throw error;
    output.stderr(`okloom init: ${error.message}\n`);
    return 1;
  } finally {
    worktree.remove();
  }

  const lines: string[] = [""];
  for (const { path, file } of recorded) {
    lines.push(
      `プロジェクト ${path}: ${file.cases.length} 件の入力を記録した（${path === "." ? "" : `${path}/`}${BASELINE_FILE}）`,
    );
    for (const c of file.cases) lines.push(`  記録 ${c.id}: ${inputText(c)}`);
    for (const e of file.excluded)
      lines.push(`  外した ${e.case.id}: ${inputText(e.case)}（${e.reason}）`);
  }
  for (const failure of failures) lines.push(`記録できなかった: ${failure}`);
  const incomplete = failures.length > 0 || recorded.some(({ file }) => file.excluded.length > 0);
  const keysNote = incomplete ? baselineKeysNote(options.env ?? process.env) : null;
  if (keysNote !== null) lines.push(keysNote);
  if (recorded.length > 0) {
    lines.push(
      `${READINESS_FILE} の設定の案の check に ${BASELINE_COMMAND} を足しました。記録は .okloom/ の下なので、設定の検証が常に保護します（作業役は書き換えられない）。`,
    );
  }
  if (formatted !== "") lines.push(formatted);
  lines.push("worktree は消しました。");
  say(`${lines.join("\n")}\n`);
  if (options.json) output.stdout(`${JSON.stringify(recorded, null, 2)}\n`);
  return failures.length === 0 ? 0 : 1;
}
