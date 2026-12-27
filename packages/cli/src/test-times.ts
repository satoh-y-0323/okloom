/**
 * テストの時間：check と E2E の時間を、条件の同じ過去の実行と比べる（docs/decisions.md「#466」）。
 *
 * PR の本文と `okloom metrics` に示すだけで、合否・承認判定・ラベル・終了コードには使わない。
 *
 * - 数えるのは、PR まで進んだ `okloom run` の、合格した最後の試行の検証ゲートだけ。段が落ちた回と、E2E をやり直した回の
 *   E2E は数えない。採点・自動マージのゲートも数えない
 * - 比べるのは、プロジェクト・段のコマンド・マシン・同時に進めた Issue の件数・サンドボックスの同じ実行どうしだけ
 * - 新しい順に WINDOW 回までのうち、いちばん古い EDGE 回といちばん新しい EDGE 回の中央値を比べる。直前の数回と比べると、
 *   少しずつ延びる積み重なりが見えない
 * - テストの数は test-quality.ts が数えたものを使い、数えられなかった実行は「未確認」とする
 *
 * ホスト名と CPU の種類は、組を分けるためだけに使う。PR にも metrics にも出さず、metrics ではマシンの番号で見分ける。
 */
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { arch, cpus, platform } from "node:os";
import { join } from "node:path";
import type { GateResult } from "./gate.ts";
import {
  type AttemptRecord,
  parseRunRecord,
  RUN_RECORD_FILE,
  type RunConditions,
  type RunRecord,
  type StageTime,
  TIMED_STAGES,
  type TimedStage,
} from "./records.ts";
import { TESTS_NOT_COUNTED_LABELS, type TestsNotCounted } from "./test-quality.ts";

/** さかのぼる回数（この実行を含む） */
export const WINDOW = 50;
/** 古い側と新しい側の、中央値を取る回数 */
export const EDGE = 3;
/** これだけそろえば比べる */
export const MIN_RUNS = EDGE * 2;
/** 延びたと示す倍率（以上）。混んだマシンの揺れを延びと言わない幅（docs/decisions.md「#466」） */
export const LONGER_RATIO = 1.5;
/** 延びたと示す差（ミリ秒。以上） */
export const LONGER_MS = 10_000;

/**
 * 検証ゲートの check と E2E の時間。動かしていない段は入れない。通ったかは終了コードではなくゲートの判定で決める：
 * 差分テストが記録との違いを示して終わったのを、ゲートが評価役に渡して先へ進んだ段は、通った段に数える
 */
export function stageTimesOf(
  gate: Pick<GateResult, "commands" | "e2eRetry" | "passedStages">,
): StageTime[] {
  return TIMED_STAGES.flatMap((stage): StageTime[] => {
    const ran = gate.commands.filter((run) => run.stage === stage);
    if (ran.length === 0) return [];
    const passed = gate.passedStages.includes(stage);
    return [
      {
        stage,
        commands: ran.map((run) => run.command),
        // 時計が戻された回でも、読めない記録（負の時間）を残さない
        durationMs: Math.max(
          0,
          ran.reduce((sum, run) => sum + run.durationMs, 0),
        ),
        outcome:
          stage === "e2e" && gate.e2eRetry !== null ? "retried" : passed ? "passed" : "failed",
      },
    ];
  });
}

/** この実行の条件。concurrentIssues は、同時に進め始めた Issue の件数 */
export function conditionsOf(concurrentIssues: number): RunConditions {
  const list = cpus();
  return {
    platform: platform(),
    arch: arch(),
    // 数を読めない環境では空が返る
    cpus: Math.max(1, list.length),
    cpuModel: list[0]?.model.trim() ?? null,
    concurrentIssues,
  };
}

/** 増えた・減ったテストの数 */
export type TestDelta = {
  readonly added: number;
  readonly removed: number;
};

/** 比べる値 1 つ */
export type TimeSample = {
  readonly runId: string;
  readonly startedAt: string;
  readonly stage: TimedStage;
  /** 条件の同じ実行を見分ける鍵。ホスト名を含むので表示しない */
  readonly key: string;
  /** マシンを見分ける鍵。同じく表示せず、番号に置き換える */
  readonly machine: string;
  readonly projectDir: string;
  readonly commands: readonly string[];
  readonly conditions: RunConditions;
  readonly sandbox: string;
  readonly durationMs: number;
  /** テストの数。すべては数えられなかったら null（未確認） */
  readonly tests: TestDelta | null;
};

/**
 * 比べる値にできない理由。no_record：時間か条件の記録がない（前の版の実行など）。not_run：段を動かしていない。
 * failed：段が落ちた（observe で止めなかった）。retried：E2E をやり直した
 */
export const UNUSABLE_REASONS = ["no_record", "not_run", "failed", "retried"] as const;
export type UnusableReason = (typeof UNUSABLE_REASONS)[number];

const UNUSABLE_LABELS: Readonly<Record<UnusableReason, string>> = {
  no_record: "時間の記録がない",
  not_run: "動かしていない",
  failed: "落ちた（observe なので止めていない）",
  retried: "E2E をやり直した",
};

const lastAttempt = (run: RunRecord): AttemptRecord | null => run.attempts.at(-1) ?? null;

/** 作業役の変更で増減したテストの数。すべては数えられなかったら null */
export function testDeltaOf(run: RunRecord): TestDelta | null {
  const quality = lastAttempt(run)?.testQuality ?? null;
  return quality === null || quality.testsUnverified > 0 || quality.testsNotCounted !== undefined
    ? null
    : { added: quality.testsAdded, removed: quality.testsRemoved };
}

export function sampleOf(run: RunRecord, stage: TimedStage): TimeSample | UnusableReason {
  const stages = lastAttempt(run)?.gate?.stages;
  const conditions = run.conditions;
  const host = run.launchedBy?.host;
  if (stages === undefined || conditions === undefined || host === undefined) return "no_record";
  const time = stages.find((s) => s.stage === stage);
  if (time === undefined) return "not_run";
  if (time.outcome !== "passed") return time.outcome;
  const sandbox =
    run.sandbox === undefined || run.sandbox === null
      ? "off"
      : `${run.sandbox.mode}/${run.sandbox.status}`;
  const { platform, arch, cpus, cpuModel, concurrentIssues } = conditions;
  const machine = JSON.stringify([host, platform, arch, cpus, cpuModel]);
  return {
    runId: run.runId,
    // 記録の文字列は Date.parse が読み飛ばす文字を含められるので、読み直した時刻から作る
    startedAt: new Date(Date.parse(run.startedAt)).toISOString(),
    stage,
    key: JSON.stringify([run.projectDir, stage, time.commands, machine, concurrentIssues, sandbox]),
    machine,
    projectDir: run.projectDir,
    commands: time.commands,
    conditions,
    sandbox,
    durationMs: time.durationMs,
    tests: testDeltaOf(run),
  };
}

/** 過去の値に数える実行か（PR まで進み、最後の試行が合格した `okloom run`） */
export const isTimedRun = (run: RunRecord): boolean =>
  run.eval === null && run.status === "pr_created" && lastAttempt(run)?.outcome === "passed";

/** 端の EDGE 回の中央値と、その期間（実行を始めた時刻） */
export type TimeEdge = {
  readonly medianMs: number;
  readonly from: string;
  readonly to: string;
};

export type TimeComparison = {
  /** 比べた（足りなければ、見つかった）回数 */
  readonly runs: number;
  /** 比べた回のテストの増減の合計（数えられた回だけ）と、未確認の回数 */
  readonly tests: TestDelta & { readonly unverifiedRuns: number };
} & (
  | { readonly status: "insufficient" }
  | {
      readonly status: "compared";
      readonly oldest: TimeEdge;
      readonly newest: TimeEdge;
      /** 古い側からの変化（%）。古い側が 0 なら null */
      readonly changePercent: number | null;
      /** 示す幅を超えて延びた */
      readonly longer: boolean;
    }
);

function edgeOf(samples: readonly TimeSample[]): TimeEdge {
  const sorted = samples.map((s) => s.durationMs).sort((a, b) => a - b);
  return {
    medianMs: sorted[Math.floor(sorted.length / 2)] as number,
    from: (samples[0] as TimeSample).startedAt,
    to: (samples.at(-1) as TimeSample).startedAt,
  };
}

/** 開始の古い順。並べた実行は、後から始めたものが先に終わることがある */
const byStart = (a: TimeSample, b: TimeSample): number =>
  Date.parse(a.startedAt) - Date.parse(b.startedAt) ||
  (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0);

/** 条件の同じ値を比べる */
export function compareTimes(all: readonly TimeSample[]): TimeComparison {
  const samples = [...all].sort(byStart).slice(-WINDOW);
  const counted = samples.flatMap((s) => (s.tests === null ? [] : [s.tests]));
  const common = {
    runs: samples.length,
    tests: {
      added: counted.reduce((sum, t) => sum + t.added, 0),
      removed: counted.reduce((sum, t) => sum + t.removed, 0),
      unverifiedRuns: samples.length - counted.length,
    },
  };
  if (samples.length < MIN_RUNS) return { status: "insufficient", ...common };
  const oldest = edgeOf(samples.slice(0, EDGE));
  const newest = edgeOf(samples.slice(-EDGE));
  return {
    status: "compared",
    ...common,
    oldest,
    newest,
    changePercent:
      oldest.medianMs === 0
        ? null
        : Math.round(((newest.medianMs - oldest.medianMs) / oldest.medianMs) * 100),
    longer:
      newest.medianMs >= oldest.medianMs * LONGER_RATIO &&
      newest.medianMs - oldest.medianMs >= LONGER_MS,
  };
}

// ---- PR の本文 ----

/** この実行の 1 つの段 */
export type StageReport = {
  readonly stage: TimedStage;
  /** この実行の時間。動かしていない・記録がなければ null */
  readonly durationMs: number | null;
  /** この実行の値を比べに使えなければ、その理由 */
  readonly result: TimeComparison | UnusableReason;
};

export type TestTimesReport = {
  readonly stages: readonly StageReport[];
  /** この実行のテストの増減。数えていなければ（品質の段を動かしていない）null */
  readonly tests:
    | (TestDelta & {
        readonly unverifiedFiles: number;
        readonly notCounted: TestsNotCounted | null;
      })
    | null;
  /** 読めずに飛ばした過去の記録の数 */
  readonly skipped: number;
  /** 過去の記録をまったく読めなかった理由。読めたら null */
  readonly problem: string | null;
};

/** この実行（まだ PR を作っていない）を、過去の実行と比べる */
export function reportTimes(
  current: RunRecord,
  past: readonly RunRecord[],
  skipped = 0,
  problem: string | null = null,
): TestTimesReport {
  const earlier = past.filter((run) => run.runId !== current.runId && isTimedRun(run));
  const quality = lastAttempt(current)?.testQuality ?? null;
  return {
    stages: TIMED_STAGES.map((stage): StageReport => {
      const time = lastAttempt(current)?.gate?.stages?.find((s) => s.stage === stage);
      const own = sampleOf(current, stage);
      return {
        stage,
        durationMs: time?.durationMs ?? null,
        result:
          typeof own === "string"
            ? own
            : compareTimes([
                ...earlier.flatMap((run) => {
                  const sample = sampleOf(run, stage);
                  return typeof sample !== "string" && sample.key === own.key ? [sample] : [];
                }),
                own,
              ]),
      };
    }),
    tests:
      quality === null
        ? null
        : {
            added: quality.testsAdded,
            removed: quality.testsRemoved,
            unverifiedFiles: quality.testsUnverified,
            notCounted: quality.testsNotCounted ?? null,
          },
    skipped,
    problem,
  };
}

/**
 * 置き場所の過去の実行記録を読んで比べる。読めなくても例外にせず、理由を結果に入れる（PR は作る）。
 * 開けない・形の違う run.json は、その 1 件だけを飛ばして数える（records.ts の readRunRecords は、開けない 1 件で止まる）。
 * run.json のないディレクトリ（書く前に止まった実行など）は、読めない記録に数えない
 */
export function readTestTimes(current: RunRecord, runsDir: string): TestTimesReport {
  try {
    const past: RunRecord[] = [];
    let skipped = 0;
    for (const entry of readdirSync(runsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === current.runId) continue;
      const file = join(runsDir, entry.name, RUN_RECORD_FILE);
      try {
        if (lstatSync(file, { throwIfNoEntry: false }) === undefined) continue;
        const parsed = parseRunRecord(JSON.parse(readFileSync(file, "utf8")));
        if (parsed.ok && parsed.value.runId === entry.name) past.push(parsed.value);
        else skipped += 1;
      } catch {
        skipped += 1;
      }
    }
    return reportTimes(current, past, skipped);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return reportTimes(current, [], 0, code ?? "原因が分かりません");
  }
}

export const TIMED_STAGE_LABELS: Readonly<Record<TimedStage, string>> = {
  check: "check",
  e2e: "E2E",
};

/** ミリ秒を「8.4 秒」「1 分 5 秒」のように書く */
export function formatMs(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 59.95) return `${seconds.toFixed(1)} 秒`;
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)} 分 ${whole % 60} 秒`;
}

/** 端の中央値と期間（UTC の日付） */
export function formatEdge(edge: TimeEdge): string {
  const [from, to] = [edge.from.slice(0, 10), edge.to.slice(0, 10)];
  return `${formatMs(edge.medianMs)}（${from === to ? from : `${from}〜${to}`}）`;
}

export function formatChange(comparison: TimeComparison): string {
  if (comparison.status === "insufficient") return "—";
  const { changePercent } = comparison;
  if (changePercent === null) return "—";
  return `${changePercent > 0 ? "+" : ""}${changePercent}%`;
}

export function formatVerdict(comparison: TimeComparison): string {
  if (comparison.status === "insufficient") {
    return `比べられない（条件の同じ実行が ${comparison.runs} 回。${MIN_RUNS} 回から比べる）`;
  }
  return comparison.longer ? "**前より延びています**" : "示す幅を超えた延びはない";
}

/** 比べた回のテストの増減 */
export function formatTests({ runs, tests }: TimeComparison): string {
  if (tests.unverifiedRuns === runs) return "未確認";
  const unverified = tests.unverifiedRuns === 0 ? "" : `（未確認 ${tests.unverifiedRuns} 回）`;
  return `+${tests.added} / -${tests.removed}${unverified}`;
}

export const COMPARISON_NOTE = `条件（プロジェクト・コマンド・マシン・同時に進めた Issue の件数・サンドボックス）の同じ、PR まで進んだ実行を ${WINDOW} 回までさかのぼり、いちばん古い ${EDGE} 回といちばん新しい ${EDGE} 回の中央値を比べます。${LONGER_RATIO} 倍以上、かつ ${LONGER_MS / 1000} 秒以上の差を「延びた」と示します。マシンの混み具合でも変わるので、合否の判定には使いません。`;

/** PR の本文の節 */
export function formatTestTimesSection(report: TestTimesReport): string {
  const { tests } = report;
  const own =
    tests === null
      ? "未確認（テストの品質の段を動かしていません）"
      : tests.notCounted !== null
        ? `未確認（${TESTS_NOT_COUNTED_LABELS[tests.notCounted]}）`
        : tests.unverifiedFiles > 0
          ? `未確認（数え方のないテストのファイルが ${tests.unverifiedFiles} 個。ほかは +${tests.added} / -${tests.removed}）`
          : `+${tests.added} / -${tests.removed}`;
  const lines = [
    "### テストの時間（合否には使いません）",
    "",
    `この変更で増えた・減ったテスト：${own}`,
    "",
    `| 段 | この実行 | 古い ${EDGE} 回の中央値 | 新しい ${EDGE} 回の中央値 | 変化 | 比べた回のテストの増減 | 結果 |`,
    "|---|---:|---|---|---:|---|---|",
    ...report.stages.map(({ stage, durationMs, result }) => {
      const head = `| ${TIMED_STAGE_LABELS[stage]} | ${durationMs === null ? "—" : formatMs(durationMs)}`;
      if (typeof result === "string") {
        return `${head} | — | — | — | — | 比べられない（この実行：${UNUSABLE_LABELS[result]}） |`;
      }
      const edges =
        result.status === "insufficient"
          ? "— | —"
          : `${formatEdge(result.oldest)} | ${formatEdge(result.newest)}`;
      return `${head} | ${edges} | ${formatChange(result)} | ${formatTests(result)} | ${formatVerdict(result)} |`;
    }),
    "",
    COMPARISON_NOTE,
  ];
  if (report.skipped > 0)
    lines.push("", `読めない過去の実行記録を ${report.skipped} 件飛ばしました。`);
  if (report.problem !== null) {
    lines.push("", `過去の実行記録を読めなかったので、比べていません（${report.problem}）。`);
  }
  return lines.join("\n");
}

// ---- okloom metrics ----

/** 条件の同じ実行のまとまり 1 つ */
export type TestTimeGroup = {
  readonly projectDir: string;
  readonly stage: TimedStage;
  readonly commands: readonly string[];
  /** マシンの番号（1 から。最初の実行の古い順）。ホスト名と CPU の種類は出さず、番号だけで見分ける */
  readonly machine: number;
  readonly conditions: Omit<RunConditions, "cpuModel">;
  /** サンドボックスのモードと、効いたか（`enforce/active` など）。使っていなければ off */
  readonly sandbox: string;
  readonly comparison: TimeComparison;
};

export type TestTimes = {
  readonly groups: readonly TestTimeGroup[];
  /** PR まで進んだ実行のうち、比べる値にできなかったものの数（段と理由ごと） */
  readonly excluded: readonly {
    readonly stage: TimedStage;
    readonly reason: UnusableReason;
    readonly runs: number;
  }[];
};

/** 期間の中の実行を、条件ごとに分けて比べる */
export function groupTimes(runs: readonly RunRecord[]): TestTimes {
  const groups = new Map<string, TimeSample[]>();
  const excluded = new Map<string, number>();
  for (const run of runs.filter(isTimedRun)) {
    for (const stage of TIMED_STAGES) {
      const sample = sampleOf(run, stage);
      if (typeof sample === "string") {
        const id = `${stage} ${sample}`;
        excluded.set(id, (excluded.get(id) ?? 0) + 1);
      } else {
        groups.set(sample.key, [...(groups.get(sample.key) ?? []), sample]);
      }
    }
  }
  const machines = [
    ...new Set(
      [...groups.values()]
        .flat()
        .sort(byStart)
        .map((s) => s.machine),
    ),
  ];
  return {
    groups: [...groups.values()]
      .map((samples): TestTimeGroup => {
        const { projectDir, stage, commands, conditions, sandbox, machine } =
          samples[0] as TimeSample;
        const { cpuModel: _, ...shown } = conditions;
        return {
          projectDir,
          stage,
          commands,
          machine: machines.indexOf(machine) + 1,
          conditions: shown,
          sandbox,
          comparison: compareTimes(samples),
        };
      })
      .sort(
        (a, b) =>
          (a.projectDir < b.projectDir ? -1 : a.projectDir > b.projectDir ? 1 : 0) ||
          TIMED_STAGES.indexOf(a.stage) - TIMED_STAGES.indexOf(b.stage) ||
          a.machine - b.machine,
      ),
    excluded: TIMED_STAGES.flatMap((stage) =>
      UNUSABLE_REASONS.flatMap((reason) => {
        const count = excluded.get(`${stage} ${reason}`) ?? 0;
        return count === 0 ? [] : [{ stage, reason, runs: count }];
      }),
    ),
  };
}

const cell = (text: string): string => text.replaceAll("|", "\\|").replace(/\r?\n/g, " ");

/** `okloom metrics` の表の節 */
export function formatTestTimesTable({ groups, excluded }: TestTimes): string[] {
  if (groups.length === 0 && excluded.length === 0) return [];
  const lines = ["## テストの時間", "", COMPARISON_NOTE, ""];
  if (groups.length === 0) {
    lines.push("比べられない（時間の記録のある実行がありません）");
  } else {
    lines.push(
      `| プロジェクト | 段 | コマンド | 条件 | 回数 | 古い ${EDGE} 回の中央値 | 新しい ${EDGE} 回の中央値 | 変化 | テストの増減 | 結果 |`,
      "|---|---|---|---|---:|---|---|---:|---|---|",
    );
  }
  for (const group of groups) {
    const { projectDir, stage, commands, machine, conditions: c, sandbox, comparison } = group;
    const edges =
      comparison.status === "insufficient"
        ? "- | -"
        : `${formatEdge(comparison.oldest)} | ${formatEdge(comparison.newest)}`;
    lines.push(
      `| ${cell(projectDir)} | ${TIMED_STAGE_LABELS[stage]} | ${cell(commands.join(" ／ "))} | マシン ${machine}（${cell(c.platform)} ${cell(c.arch)}・${c.cpus} コア）・同時に ${c.concurrentIssues} 件・サンドボックス ${sandbox} | ${comparison.runs} | ${edges} | ${formatChange(comparison)} | ${formatTests(comparison)} | ${formatVerdict(comparison)} |`,
    );
  }
  if (excluded.length > 0) {
    lines.push(
      "",
      `比べる値に入れなかった実行：${excluded.map((e) => `${TIMED_STAGE_LABELS[e.stage]}・${UNUSABLE_LABELS[e.reason]} ${e.runs} 回`).join("、")}`,
    );
  }
  return lines;
}
