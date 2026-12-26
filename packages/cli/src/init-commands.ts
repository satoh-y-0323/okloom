/**
 * `okloom init --commands`：確定したスタックから setup・check・E2E のコマンドを見つけ（command-discovery.ts）、
 * どこで何を何回動かすかを示す。`--run` を付けたときだけ、一時的な git worktree で動かして
 * 準備の状況を報告し、`.okloom/readiness.json` に書く（readiness.ts。docs/decisions.md「M3 #91」）。
 */
import { isAbsolute, join, posix, relative } from "node:path";
import { BASELINE_COMMAND, BASELINE_FILE, existsBaseline } from "./baseline.ts";
import { commandTimeoutBudgetNotice, formatDuration } from "./budget.ts";
import type { Output } from "./cli.ts";
import { withheldKeysNote, withheldTokensNote } from "./cloud-env.ts";
import {
  type Candidate,
  commandsJson,
  discoverCommands,
  type ProjectCommands,
  sourceText,
  type Undecided,
  unownedCiCommands,
} from "./command-discovery.ts";
import {
  DEFAULT_COMMAND_TIMEOUT_SECONDS,
  DEFAULT_SANDBOX,
  type Mode,
  validateConfig,
} from "./config.ts";
import { evalSetSummary, readEvalSet } from "./eval-set.ts";
import { addBaselineCommands } from "./init-baseline.ts";
import { formatInitFiles } from "./init-format.ts";
import type { LockReader } from "./lock-hosts.ts";
import { hasUnknownLanguage } from "./project-markers.ts";
import {
  assessProject,
  attemptTimeOf,
  createTempWorktree,
  type Executor,
  type GapKind,
  inspectRepository,
  type ProjectReport,
  READINESS_FILE,
  READINESS_FILE_VERSION,
  type ReadinessFile,
  runProject,
  shareableReadiness,
  shellExecutor,
  verdictLabel,
  writeReadinessFile,
} from "./readiness.ts";
import { readProjectConfig } from "./ready.ts";
import { commitLockReader, repoStateDir } from "./run.ts";
import { realRoot } from "./safe-write.ts";
import { installedSrtVersion, openSandbox, srtGuide } from "./sandbox.ts";
import {
  checkEnforce,
  enforceLines,
  type SandboxEnforceCheck,
  unverifiedEnforce,
  withEnforceCheck,
  writtenSandboxMode,
} from "./sandbox-enforce.ts";
import { observationLines, openObserver } from "./sandbox-observe.ts";
import { readStackFile, STACK_FILE } from "./stack.ts";
import { repoViewOf } from "./stack-detect.ts";
import { WorktreeChangedError } from "./worktree-guard.ts";

export type CommandsOptions = {
  readonly root: string;
  readonly run: boolean;
  readonly runs: number;
  readonly timeoutSeconds: number;
  readonly json: boolean;
  readonly now: () => Date;
  /** テストでコマンドの実行を差し替える。既定は shell で動かす */
  readonly executor?: (logDir: string) => Executor;
  /**
   * 作業役が書いた `okloom-commands.json` を候補にするか（command-discovery.ts の DiscoverOptions）。新規アプリの骨組み
   * （init-scaffold.ts）だけが true にする。CLI の `okloom init --commands` では読まない
   */
  readonly declaredCommands?: boolean;
  /**
   * サンドボックス（srt）の案内を出し、`--run` で効けば observe でも動かして接続先の案を出すか（#374）。CLI の
   * `okloom init --commands` だけが true にする（骨組みでは出さない）
   */
  readonly observeSandbox?: boolean;
  /** テストで srt を差し替える。既定は sandbox.ts の openSandbox */
  readonly openSandbox?: typeof openSandbox;
};

function candidateLines(candidate: Candidate, runs: number): string[] {
  const times = candidate.stage === "setup" ? "" : `  ×${runs}`;
  const lines = [`  ${candidate.stage.padEnd(5)}  ${candidate.command}${times}`];
  lines.push(`         根拠: ${sourceText(candidate.sources)}`);
  if (candidate.note !== null) lines.push(`         変えたところ: ${candidate.note}`);
  return lines;
}

/** 対象にしないプロジェクトの外し方（取り込んだ外部のソースなど。#409） */
export const DROP_PROJECT_HINT = `対象にしないプロジェクト（取り込んだ外部のソースなど）は、${STACK_FILE} の projects から消す（消したままにすれば、init をかけ直しても戻らない。戻るのは --force で作り直したときだけ）`;

/** コマンドを動かして落ちたことを示す、足りないもの */
const FAILED_COMMAND_GAPS: readonly GapKind[] = [
  "setup-failed",
  "check-not-passing",
  "flaky",
  "e2e-not-passing",
];

const STAGE_LABELS = { setup: "setup", check: "check", e2e: "E2E" } as const;

/** 種類を決めていないコマンドと、種類の決め方（#409） */
function undecidedLines(undecided: readonly Undecided[]): string[] {
  if (undecided.length === 0) return [];
  const required = undecided.filter((u) => u.required);
  const lines = [
    required.length > 0
      ? `  種類（setup・check・E2E）を決めていないコマンド（${required.length} 個は、決めるまで準備完了にならない）:`
      : "  種類（setup・check・E2E）を決めていないコマンド（示すだけで、準備完了の判定には効かない）:",
  ];
  for (const u of undecided) {
    const guess =
      u.blocked !== null
        ? `（${u.blocked}）`
        : u.suggested !== null
          ? `（${STAGE_LABELS[u.suggested]} の見当）`
          : "";
    const optional = required.length > 0 && !u.required ? "（決めなくてもよい）" : "";
    lines.push(`    - ${u.command}${guess}${optional}`);
    lines.push(`         根拠: ${sourceText(u.sources)}`);
  }
  if (
    undecided.some((u) => u.required) ||
    undecided.every((u) => u.sources[0]?.kind === "readme")
  ) {
    lines.push(
      `    決め方: ${STACK_FILE} のこのプロジェクトに次を足し（すでに commands があれば中に足す）、stage を setup・check・e2e・skip（使わない）の`,
      "    どれかにして、okloom init --commands をかけ直す（--confirm のやり直しは要らない）。stage が空のものは、見当が付かなかったもの",
      "    （見当は、道具の名前とサブコマンドの語だけで付ける。オプションの意味は道具によって違うので見ない）。",
      "    そのままでは動かせないものは skip にし、手元で動く形に直したコマンドを別に足す。",
      ...commandsJson(undecided).map((l) => `      ${l}`),
    );
  }
  return lines;
}

/** コマンドのない段があるときの、書き足し方（Okloom が道具の知識を持たない言語のプロジェクトだけ。#409） */
function missingStageLines(project: ProjectCommands): string[] {
  const missing = (["check", "e2e"] as const).filter(
    (stage) =>
      !project.candidates.some((c) => c.stage === stage) &&
      !project.undecided.some((u) => u.suggested === stage),
  );
  if (missing.length === 0) return [];
  return [
    `  準備完了までに要るもの: ${missing.map((s) => STAGE_LABELS[s]).join(" と ")} のコマンド。${STACK_FILE} のこのプロジェクトの commands に書く（依存のインストールなどが要れば setup も）:`,
    ...missing.map((stage) =>
      stage === "check"
        ? '      { "command": "<型・lint・テストのコマンド>", "stage": "check" }'
        : '      { "command": "<E2E のコマンド>", "stage": "e2e", "evidence": ["<結果を書く場所>/"] }',
    ),
    ...(missing.includes("e2e")
      ? ["      evidence は、E2E が作ったファイルから Okloom が見分けられれば書かなくてよい"]
      : []),
  ];
}

/** どのプロジェクトの中でもない場所で動く CI のコマンド（#409） */
function unownedLines(commands: ReturnType<typeof unownedCiCommands>): string[] {
  if (commands.length === 0) return [];
  return [
    "どのプロジェクトのディレクトリでもない場所で動く CI のコマンド（候補にしていない）:",
    ...commands.map((c) => `  - ${c.command}（場所 ${c.dir}。${c.file}: ${c.detail}）`),
    `  Okloom で使うなら、${STACK_FILE} の projects に、その場所のプロジェクトを足す（形: { "path": "${commands[0]?.dir}", "stacks": [], "databases": [], "workspaces": [], "unsupported": [], "commands": [ … ] }）`,
    "",
  ];
}

/** 動かす前に示す計画 */
export function formatPlan(
  projects: readonly ProjectCommands[],
  location: { commit: string; uncommittedChanges: boolean },
  runs: number,
  timeoutSeconds: number,
  /** Okloom が道具の知識を持たない言語を含むプロジェクトのパス（#409） */
  unknown: ReadonlySet<string> = new Set(),
  unowned: ReturnType<typeof unownedCiCommands> = [],
): string {
  const lines = [
    `動かす場所: 一時的な git worktree（OS の一時ディレクトリの下）。コミット ${location.commit.slice(0, 12)} を取り出し、終わったら消す`,
    "  手元の作業ツリー（node_modules・.venv などを含む）は変えない。書くのは報告の .okloom/readiness.json だけ",
    location.uncommittedChanges
      ? "  手元にコミットしていない変更があるが、worktree には入らない"
      : "  手元にコミットしていない変更はない",
    "  依存のキャッシュ（npm・uv など）や E2E のブラウザなど、マシン全体の置き場所には書くことがある",
    `回数: setup は 1 回ずつ、check と E2E は ${runs} 回ずつ（結果が変われば不安定）。時間の上限は 1 回 ${timeoutSeconds} 秒`,
    `  回数は --runs、時間の上限は --timeout <秒> で変える（1〜86400）。既定の ${DEFAULT_COMMAND_TIMEOUT_SECONDS} 秒と違えば、設定の案の commandTimeoutSeconds に入れ、okloom run も同じ上限で止める`,
    "",
  ];
  for (const project of projects) {
    lines.push(`プロジェクト ${project.path}`);
    if (project.candidates.length === 0) lines.push("  動かすコマンドが見つからない");
    for (const candidate of project.candidates) lines.push(...candidateLines(candidate, runs));
    if (project.candidates.length > 0) {
      lines.push(
        `  候補を外す・種類を変えるときは、${STACK_FILE} のこのプロジェクトの commands に、同じコマンドを { "command": "…", "stage": "skip" } の形で書く（ほかの OS 用の、同じ確かめの重複など）`,
      );
    }
    for (const excluded of project.excluded) {
      lines.push(`  使わない: ${excluded.command}（${excluded.reason}）`);
      lines.push(`         根拠: ${sourceText(excluded.sources)}`);
    }
    lines.push(...undecidedLines(project.undecided));
    if (unknown.has(project.path)) lines.push(...missingStageLines(project));
    for (const note of project.notes) lines.push(`  メモ: ${note}`);
    lines.push("");
  }
  lines.push(...unownedLines(unowned));
  if (projects.length > 1) lines.push(DROP_PROJECT_HINT, "");
  return lines.join("\n");
}

/** 動かした結果 */
export function formatReport(report: ReadinessFile): string {
  const lines: string[] = [];
  for (const project of report.projects) {
    lines.push(`プロジェクト ${project.path}`);
    for (const result of project.commands) {
      const detail =
        result.reason !== null
          ? `（${result.reason}）`
          : result.verdict === "flaky"
            ? `（${result.outcomes.map(verdictLabel).join("→")}）`
            : "";
      lines.push(
        `  ${result.stage.padEnd(5)}  ${verdictLabel(result.verdict)}  ${result.command}${detail}`,
      );
      if (result.evidence.length > 0)
        lines.push(`         作ったファイル: ${result.evidence.join(", ")}`);
    }
    lines.push(
      `  準備完了の条件: チェックが通る ${project.criteria.checkPasses ? "○" : "×"} / E2E が 1 本以上通る ${project.criteria.e2ePasses ? "○" : "×"} / 評価セットがある ${project.criteria.evalSet ? "○" : "×"}`,
    );
    for (const found of project.tests?.found ?? []) {
      lines.push(
        `  単体テストなどの置き場所: ${found.path}（根拠: ${found.file === null ? "" : `${found.file}: `}${found.detail}）`,
      );
    }
    for (const excluded of project.tests?.excluded ?? []) {
      lines.push(`  置き場所に入れない: ${excluded.path}（${excluded.reason}）`);
    }
    const gaps = project.gaps;
    if (gaps.length > 0) {
      lines.push("  足りないもの:");
      for (const gap of gaps) lines.push(`    - ${gap.message}`);
    }
    if (project.sandbox !== undefined) {
      lines.push("  サンドボックス（observe で動かした結果）:");
      for (const line of observationLines(project.sandbox, project.commands))
        lines.push(`    ${line}`);
    }
    if (project.sandboxEnforce !== undefined) {
      lines.push("  サンドボックス（設定の案を enforce で動かした結果）:");
      for (const line of enforceLines(project.sandboxEnforce)) lines.push(`    ${line}`);
    }
    const attemptMs = attemptTimeOf(project);
    if (attemptMs > 0) {
      lines.push(
        `  検証の時間の目安: 1 回の試行で ${formatDuration(attemptMs)}（いちばん長かった回で、setup 1 回・check 2 回（作業役の終わりと検証ゲート）・E2E 1 回。作業役と評価役の時間は含まない）`,
      );
    }
    const checked = validateConfig(project.config);
    const notice = checked.ok ? commandTimeoutBudgetNotice(checked.config) : null;
    if (notice !== null) lines.push(`  注意: ${notice}`);
    lines.push(
      `  設定の案（${project.path === "." ? "" : `${project.path}/`}.okloom/config.json）${project.configProblems.length === 0 ? "：設定の検証を通る" : "：設定の検証を通らない"}`,
    );
    for (const line of JSON.stringify(project.config, null, 2).split("\n"))
      lines.push(`    ${line}`);
    lines.push("");
  }
  return lines.join("\n");
}

/**
 * 取り出したコミットのプロジェクトに差分テストの記録（M3 #92）があれば、`okloom baseline` を check の候補に足す。
 * `--baseline --run` は設定の案の check に足すので、報告でも動かしておかないと、`okloom ready` が
 * 「報告で動かしていない」で準備完了にしない（M3 #96）。記録をコミットする前（手元にだけある）は足さない
 */
export function withBaselineCandidate(found: ProjectCommands, projectAbs: string): ProjectCommands {
  if (!existsBaseline(projectAbs)) return found;
  if (found.candidates.some((c) => c.command === BASELINE_COMMAND)) return found;
  const prefix = found.path === "." ? "" : `${found.path}/`;
  const candidate: Candidate = {
    command: BASELINE_COMMAND,
    stage: "check",
    categories: ["test"],
    sources: [
      { kind: "baseline", file: `${prefix}${BASELINE_FILE}`, detail: "差分テストの記録がある" },
    ],
    note: null,
  };
  const setup = found.candidates.filter((c) => c.stage === "setup");
  const check = found.candidates.filter((c) => c.stage === "check");
  const e2e = found.candidates.filter((c) => c.stage === "e2e");
  return { ...found, candidates: [...setup, ...check, candidate, ...e2e] };
}

/** 一時的な worktree のコミットから、プロジェクトの lock ファイルを読む口（`okloom run` と同じ。#421） */
const lockReaderIn = (worktree: ReturnType<typeof createTempWorktree>, path: string): LockReader =>
  commitLockReader(
    worktree.dir,
    worktree.commit,
    posix.join(worktree.rootInRepo.replaceAll("\\", "/"), path),
  );

/** 設定の案を、`okloom run` と同じ場所（Okloom のホームの下）に新しく取り出した worktree で、enforce で確かめる（#420） */
async function enforceInFreshWorktree(
  options: CommandsOptions,
  project: ProjectReport,
  written: Mode | null,
  say: (text: string) => void,
): Promise<SandboxEnforceCheck> {
  let worktree: ReturnType<typeof createTempWorktree>;
  try {
    worktree = createTempWorktree(
      options.root,
      join(repoStateDir(process.env, options.root), "init"),
    );
  } catch (error) {
    return unverifiedEnforce(error instanceof Error ? error.message : String(error), written);
  }
  try {
    return await checkEnforce({
      open: options.openSandbox ?? openSandbox,
      config: project.config,
      written,
      worktreeDir: worktree.dir,
      scratch: worktree.scratch,
      projectAbs: join(worktree.dir, worktree.rootInRepo, project.path),
      readLock: lockReaderIn(worktree, project.path),
      execute: (options.executor ?? shellExecutor)(join(worktree.scratch, "logs")),
      timeoutMs: options.timeoutSeconds * 1000,
      say,
    });
  } finally {
    worktree.remove();
  }
}

export async function commandsCommand(options: CommandsOptions, output: Output): Promise<number> {
  const stack = readStackFile(options.root);
  if (!stack.ok) {
    output.stderr(`okloom init: ${stack.reason}\n`);
    return 1;
  }
  if (stack.value.confirmedAt === null) {
    output.stderr(
      `okloom init: ${STACK_FILE} がまだ確定していません。直して okloom init --confirm で確定してから --commands を使ってください\n`,
    );
    return 1;
  }
  const info = inspectRepository(options.root);
  if (!info.ok) {
    output.stderr(`okloom init: ${info.reason}\n`);
    return 1;
  }
  const view = repoViewOf(options.root);
  const discovered = discoverCommands(view, stack.value, {
    declared: options.declaredCommands === true,
  });
  const say = options.json ? output.stderr : output.stdout;
  const unknown = new Set(stack.value.projects.filter(hasUnknownLanguage).map((p) => p.path));
  say(
    formatPlan(
      discovered,
      info,
      options.runs,
      options.timeoutSeconds,
      unknown,
      unownedCiCommands(view, stack.value),
    ),
  );
  // すでにある設定と違う上限で確かめると、okloom run と結果が食い違う（decisions.md「#410」）
  for (const { path } of discovered) {
    const existing = readProjectConfig(join(options.root, path));
    if (existing?.ok !== true) continue;
    const seconds = existing.config.commandTimeoutSeconds;
    if (seconds === options.timeoutSeconds) continue;
    say(
      `メモ: プロジェクト ${path} の設定の commandTimeoutSeconds は ${seconds} 秒。okloom run と同じ上限で確かめるなら --timeout ${seconds} を付ける\n`,
    );
  }
  if (options.observeSandbox === true) {
    say(
      `${srtGuide({ installed: installedSrtVersion(), platform: process.platform, brief: false })}  効く環境なら、--run で setup の最初の 1 回と、通った check・E2E の 1 回を observe のサンドボックスで動かし、足りない接続先を設定の sandbox.allow の案にする。続けて、設定の案のコマンドを、新しく取り出した worktree（Okloom のホームの下。終わったら消す）で okloom run と同じ順（setup 2 回・check・E2E を 1 回ずつ）に enforce のサンドボックスで動かし、全部通れば設定の案に modes.sandbox: enforce を入れる\n\n`,
    );
  }
  if (!options.run) {
    if (options.json) output.stdout(`${JSON.stringify(discovered, null, 2)}\n`);
    say("まだ何も動かしていません。この計画で動かすなら、同じ指定に --run を付けてください。\n");
    return 0;
  }

  let worktree: ReturnType<typeof createTempWorktree>;
  try {
    worktree = createTempWorktree(options.root);
  } catch (error) {
    output.stderr(`okloom init: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  const projects: ProjectReport[] = [];
  let report: ReadinessFile;
  try {
    say(`worktree: ${worktree.dir}\n`);
    const execute = (options.executor ?? shellExecutor)(join(worktree.scratch, "logs"));
    /** サンドボックスで動かさない理由。null なら動かす */
    let unusable: string | null =
      options.observeSandbox === true ? null : "observeSandbox が false";
    for (const [index, project] of stack.value.projects.entries()) {
      const found = discovered[index] as ProjectCommands;
      const projectAbs = join(worktree.dir, worktree.rootInRepo, project.path);
      // 手元のチェックアウトで動かさないよう、worktree の中であることを確かめてから動かす
      const inside = relative(worktree.dir, projectAbs);
      if (inside.startsWith("..") || isAbsolute(inside)) {
        output.stderr(
          `okloom init: 動かす場所（${projectAbs}）が一時的な worktree の外なので、動かしません\n`,
        );
        return 1;
      }
      // 人が書いた sandbox は、コマンドと同じく取り出したコミットの設定から読む
      const existing = readProjectConfig(projectAbs);
      const settings = existing?.ok === true ? existing.config.sandbox : DEFAULT_SANDBOX;
      const opened =
        unusable === null
          ? await openObserver({
              open: options.openSandbox ?? openSandbox,
              settings,
              worktreeDir: worktree.dir,
              projectAbs,
              readLock: lockReaderIn(worktree, project.path),
              execute,
              say,
            })
          : null;
      if (opened?.ok === false) {
        // 効かない理由はマシンのもので、どのプロジェクトでも同じ
        unusable = opened.reason;
        say(
          `サンドボックスが効かないので、接続先の案は出さず、enforce で動くかは未確認とします: ${opened.reason}\n`,
        );
      }
      const observer = opened?.ok === true ? opened.observer : null;
      let results: Awaited<ReturnType<typeof runProject>>;
      try {
        results = await runProject(withBaselineCandidate(found, projectAbs), projectAbs, {
          runs: options.runs,
          timeoutMs: options.timeoutSeconds * 1000,
          execute,
          progress: say,
          unknownLanguage: unknown.has(project.path),
          ...(observer === null ? {} : { observer }),
        });
      } finally {
        await observer?.close();
      }
      // 評価セットも、コマンドと同じく取り出したコミットにあるものを数える
      const evalSet = readEvalSet(projectAbs);
      say(`  評価セット: ${evalSetSummary(evalSet)}\n`);
      const assessed = assessProject(
        project,
        found,
        results,
        view,
        evalSet,
        { settings, observation: observer?.result() ?? null },
        options.timeoutSeconds,
      );
      if (options.observeSandbox !== true) {
        projects.push(assessed);
        continue;
      }
      const written = writtenSandboxMode(projectAbs);
      const check =
        unusable === null
          ? await enforceInFreshWorktree(options, assessed, written, say)
          : unverifiedEnforce(unusable, written);
      projects.push(withEnforceCheck(assessed, check));
    }
    // 差分テストの記録（M3 #92）があるプロジェクトは、案の check に okloom baseline を足す
    const made = addBaselineCommands(options.root, {
      version: READINESS_FILE_VERSION,
      generatedAt: options.now().toISOString(),
      stackConfirmedAt: stack.value.confirmedAt,
      location: {
        kind: "worktree",
        commit: worktree.commit,
        uncommittedChanges: worktree.uncommittedChanges,
      },
      runs: options.runs,
      timeoutSeconds: options.timeoutSeconds,
      projects,
    });
    // 利用者か Okloom がコミットするファイルなので、書く前に文を直す（#447）
    report = shareableReadiness(made, worktree.dir);
    writeReadinessFile(realRoot(options.root), report);
    // 書き直した報告をそのままコミットしても、プロジェクトの整形の確かめが落ちないように整える（#194）
    const formatted = await formatInitFiles({
      localDir: options.root,
      worktreeDir: join(worktree.dir, worktree.rootInRepo),
      worktreeRoot: worktree.dir,
      files: [READINESS_FILE],
      projects,
      execute,
      timeoutMs: options.timeoutSeconds * 1000,
      say,
    });
    if (formatted !== "") say(`${formatted}\n`);
  } catch (error) {
    if (!(error instanceof WorktreeChangedError)) throw error;
    output.stderr(`okloom init: ${error.message}\n`);
    return 1;
  } finally {
    worktree.remove();
  }
  say(`\n${formatReport(report)}`);
  const withheld = withheldTokensNote(process.env);
  if (
    withheld !== null &&
    report.projects.some((project) => project.gaps.some((gap) => gap.kind === "setup-failed"))
  )
    say(`setup が落ちたとき: ${withheld}\n`);
  const keysNote = withheldKeysNote(process.env);
  if (
    keysNote !== null &&
    report.projects.some((p) => p.gaps.some((gap) => FAILED_COMMAND_GAPS.includes(gap.kind)))
  )
    say(`コマンドが落ちたとき: ${keysNote}\n`);
  if (options.json) output.stdout(`${JSON.stringify(report, null, 2)}\n`);
  say(
    `${READINESS_FILE} に書きました。worktree は消しました。準備完了かどうかは okloom ready で判定できます。\n`,
  );
  return 0;
}
