/**
 * 性能の改善のループの測定と判定（docs/decisions.md「#306」）。
 *
 * ラベル `okloom:perf` の Issue で、評価役の合格の後に、ベースのコミットと候補のコミットの 2 つの worktree で設定の
 * `perf.commands` を交互に動かし（暖機の 1 回は捨てる）、指標を決定論で読む。指標は、Okloom が渡すファイル
 * （環境変数 OKLOOM_PERF_RESULT）にコマンドが書いた JSON の数と、Okloom が測るコマンドの時間（wallMs）。
 *
 * 採用するのは、目標の指標の中央値が決めた割合以上良くなり、Mann–Whitney の U 検定（正確な値・片側）で
 * p < 0.05、かつ悪化させてはいけない指標の中央値が許す幅を超えて悪くならないときだけ。合否は測った値で決め、
 * 経った時間には頼らない（wallMs を目標にするのは利用者の選び方で、テストでは数える指標と偽の測定値を使う）。
 */
import { existsSync, readFileSync } from "node:fs";
import { arch, cpus, platform, totalmem } from "node:os";
import { join } from "node:path";
import { PERF_BUILTIN_METRIC, type PerfDirection, type PerfSettings } from "./config.ts";
import { type CommandExit, executeCommand } from "./gate.ts";
import { systemFallbackEncoding } from "./output-encoding.ts";
import { makeDirInside, removeInside } from "./safe-write.ts";
import type { CommandWrapper, SandboxSession } from "./sandbox.ts";

/** 比較ごとの出力先（`perf-<n>/`）に書く、判定と回ごとの値 */
export const PERF_RESULT_FILE = "perf.json";

/** コマンドに結果のファイルを渡す環境変数 */
export const PERF_RESULT_ENV = "OKLOOM_PERF_RESULT";
/** コマンドが結果のファイルを書くディレクトリ（性能の比較の置き場所の中）。サンドボックスの中からはここだけに書ける */
const PERF_RESULTS_DIR = "results";

/** 改善が偶然でないとみなす p 値の上限（これより小さいとき） */
export const PERF_SIGNIFICANCE = 0.05;

/** 測ったものの側。old はベースのコミット、new は候補のコミット */
export type PerfSide = "old" | "new";

/** 1 回の測定。warmup の回は判定に使わない */
export type PerfRun = {
  readonly side: PerfSide;
  /** 0 は暖機、1 から runs までが数える回 */
  readonly round: number;
  readonly values: Readonly<Record<string, number>>;
};

/** 測ったマシン（揺れを読むための記録） */
export type PerfMachine = {
  readonly platform: string;
  readonly arch: string;
  readonly cpus: number;
  readonly cpuModel: string | null;
  readonly totalMemoryBytes: number;
  readonly nodeVersion: string;
};

/** 指標 1 つの新旧の値と揺れ */
export type PerfMetricSummary = {
  readonly metric: string;
  readonly direction: PerfDirection;
  readonly old: PerfStats;
  readonly new: PerfStats;
  /**
   * 良い向きに数えた変化の割合（%。正なら良くなった）。旧の中央値が 0 で比べられなければ null
   */
  readonly improvementPercent: number | null;
};

export type PerfStats = {
  readonly values: readonly number[];
  readonly median: number;
  readonly min: number;
  readonly max: number;
  /** 四分位（第 1・第 3） */
  readonly q1: number;
  readonly q3: number;
};

export type PerfOutcome = "adopted" | "rejected";

/** 新旧の比較の判定 */
export type PerfJudgment = {
  readonly outcome: PerfOutcome;
  /** 却下した理由（採用なら空） */
  readonly reasons: readonly string[];
  readonly target: {
    readonly metric: string;
    readonly minImprovementPercent: number;
    readonly improvementPercent: number | null;
    /** Mann–Whitney の U 検定（正確な値・片側。新のほうが良い向き）の p 値 */
    readonly pValue: number;
    readonly ok: boolean;
  };
  readonly guards: readonly {
    readonly metric: string;
    readonly maxRegressionPercent: number;
    /** 悪い向きに数えた変化の割合（%。正なら悪くなった）。比べられなければ null */
    readonly regressionPercent: number | null;
    readonly ok: boolean;
  }[];
  readonly metrics: readonly PerfMetricSummary[];
};

/** run.json の perf（採用か却下を決めた最後の比較） */
export type PerfRecord = PerfJudgment & {
  /** 測った出力（ログと結果のファイル）。実行記録のディレクトリからの相対パス */
  readonly dir: string;
  readonly runs: number;
  /** 捨てた暖機の回数（新旧それぞれ） */
  readonly warmup: number;
  /** 動かした順（`old-0` は旧の暖機） */
  readonly order: readonly string[];
  readonly baseCommit: string;
  readonly headCommit: string;
  readonly machine: PerfMachine;
  /** サンドボックスの中で測ったか（#372 で足した項目。古い記録にはなく、そのころは包んでいない） */
  readonly sandbox?: PerfSandbox;
};

/**
 * 測ったときのサンドボックス。inside：新旧とも中で測った。outside：設定の sandbox.outside で外で測った。
 * off：サンドボックスを使っていないか、この環境では効かない。包むと起動と見張りの時間が乗るので、違うものどうしの
 * 値は比べられない
 */
export const PERF_SANDBOX = ["inside", "outside", "off"] as const;
export type PerfSandbox = (typeof PERF_SANDBOX)[number];

/** 測定が途中で止まった（コマンドが落ちた・結果が読めない） */
export type PerfFailure = {
  readonly side: PerfSide;
  readonly round: number;
  readonly command: string;
  readonly reason: string;
  /** ログ。測った出力のディレクトリからの相対パス。なければ null */
  readonly logFile: string | null;
};

export type PerfMeasurement =
  | { readonly ok: true; readonly runs: readonly PerfRun[]; readonly order: readonly string[] }
  | { readonly ok: false; readonly failure: PerfFailure; readonly order: readonly string[] };

/** 結果のファイルを読み、要る指標（wallMs のほか）の数を返す。読めなければ理由を投げる */
export function parsePerfResult(text: string, required: readonly string[]): Record<string, number> {
  let value: unknown;
  try {
    value = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new Error(
      `結果のファイルが JSON として読めません: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(
      '結果のファイルは、指標の名前と数のオブジェクトにしてください（例: { "heapBytes": 1234 }）',
    );
  }
  const record = value as Record<string, unknown>;
  const result: Record<string, number> = {};
  for (const metric of required) {
    const n = record[metric];
    if (typeof n !== "number" || !Number.isFinite(n)) {
      throw new Error(`結果のファイルに指標 ${metric} の数がありません`);
    }
    result[metric] = n;
  }
  return result;
}

/** 判定に要る指標（目標と悪化させてはいけない指標。wallMs は Okloom が測る） */
export function judgedMetrics(settings: PerfSettings): string[] {
  return [settings.target.metric, ...settings.guards.map((g) => g.metric)];
}

/** コマンドに書かせる指標（判定と記録に使う、wallMs のほかの指標） */
function reportedMetrics(settings: PerfSettings): string[] {
  return [...new Set([...Object.keys(settings.metrics), ...judgedMetrics(settings)])].filter(
    (metric) => metric !== PERF_BUILTIN_METRIC,
  );
}

/** 数の並びの分位（線形補間） */
function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return Number.NaN;
  const pos = (sorted.length - 1) * q;
  const lower = Math.floor(pos);
  const upper = Math.ceil(pos);
  const a = sorted[lower] as number;
  const b = sorted[upper] as number;
  return a + (b - a) * (pos - lower);
}

export function statsOf(values: readonly number[]): PerfStats {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    values: [...values],
    median: quantile(sorted, 0.5),
    min: sorted[0] ?? Number.NaN,
    max: sorted[sorted.length - 1] ?? Number.NaN,
    q1: quantile(sorted, 0.25),
    q3: quantile(sorted, 0.75),
  };
}

/** 良い向きに数えた変化の割合（%）。旧が 0 なら、同じなら 0、違えば null（割合で比べられない） */
export function improvementOf(
  oldMedian: number,
  newMedian: number,
  direction: PerfDirection,
): number | null {
  if (oldMedian === 0) return newMedian === 0 ? 0 : null;
  const change = ((newMedian - oldMedian) / Math.abs(oldMedian)) * 100;
  return direction === "lower" ? -change : change;
}

/**
 * Mann–Whitney の U 検定の、正確な片側の p 値。「新のほうが良い向きにずれている」を対立仮説にする。
 * 同じ値は平均の順位にし、新旧の値を合わせた並びのすべての分け方（組み合わせ）の中で、新の順位の和が観測した
 * 値と同じかそれより良い向きにある割合を数える（同じ値があっても正確な、条件付きの値）
 */
export function mannWhitneyP(
  oldValues: readonly number[],
  newValues: readonly number[],
  direction: PerfDirection,
): number {
  const n = newValues.length;
  const all = [
    ...oldValues.map((value) => ({ value, side: "old" as const })),
    ...newValues.map((value) => ({ value, side: "new" as const })),
  ].sort((a, b) => a.value - b.value);
  // 平均の順位を 2 倍して整数にする
  const doubledRanks: number[] = new Array(all.length);
  for (let i = 0; i < all.length; ) {
    let j = i;
    while (
      j + 1 < all.length &&
      (all[j + 1] as { value: number }).value === (all[i] as { value: number }).value
    )
      j++;
    const doubled = i + 1 + (j + 1);
    for (let k = i; k <= j; k++) doubledRanks[k] = doubled;
    i = j + 1;
  }
  let observed = 0;
  all.forEach((item, index) => {
    if (item.side === "new") observed += doubledRanks[index] as number;
  });
  // counts[k] は、k 個を選んだときの順位の和（2 倍）ごとの分け方の数
  const maxSum = doubledRanks.reduce((sum, rank) => sum + rank, 0);
  let counts: number[][] = Array.from({ length: n + 1 }, () => new Array(maxSum + 1).fill(0));
  (counts[0] as number[])[0] = 1;
  for (const rank of doubledRanks) {
    const next = counts.map((row) => [...row]);
    for (let k = 0; k < n; k++) {
      const row = counts[k] as number[];
      const target = next[k + 1] as number[];
      for (let sum = 0; sum + rank <= maxSum; sum++) {
        const c = row[sum] as number;
        if (c !== 0) target[sum + rank] = (target[sum + rank] as number) + c;
      }
    }
    counts = next;
  }
  const row = counts[n] as number[];
  let total = 0;
  let extreme = 0;
  row.forEach((count, sum) => {
    total += count;
    // lower が良いなら新の順位が小さいほど良い。higher なら大きいほど良い
    if (direction === "lower" ? sum <= observed : sum >= observed) extreme += count;
  });
  return total === 0 ? 1 : extreme / total;
}

/** 新旧の測定から、採用か却下かを決める */
export function judgePerf(settings: PerfSettings, runs: readonly PerfRun[]): PerfJudgment {
  const counted = runs.filter((run) => run.round > 0);
  const valuesOf = (side: PerfSide, metric: string): number[] =>
    counted.filter((run) => run.side === side).map((run) => run.values[metric] as number);
  const metricNames = [
    ...new Set([PERF_BUILTIN_METRIC, ...judgedMetrics(settings), ...Object.keys(settings.metrics)]),
  ];
  const metrics: PerfMetricSummary[] = metricNames.map((metric) => {
    const direction = settings.metrics[metric] ?? "lower";
    const oldStats = statsOf(valuesOf("old", metric));
    const newStats = statsOf(valuesOf("new", metric));
    return {
      metric,
      direction,
      old: oldStats,
      new: newStats,
      improvementPercent: improvementOf(oldStats.median, newStats.median, direction),
    };
  });
  const summaryOf = (metric: string): PerfMetricSummary =>
    metrics.find((m) => m.metric === metric) as PerfMetricSummary;
  const reasons: string[] = [];
  const t = summaryOf(settings.target.metric);
  const pValue = mannWhitneyP(t.old.values, t.new.values, t.direction);
  const enough =
    t.improvementPercent !== null && t.improvementPercent >= settings.target.minImprovementPercent;
  const significant = pValue < PERF_SIGNIFICANCE;
  if (!enough) {
    reasons.push(
      `目標の指標 ${t.metric} の中央値が ${formatNumber(t.old.median)} → ${formatNumber(t.new.median)}（${formatPercent(t.improvementPercent)}）で、求める ${settings.target.minImprovementPercent}% 以上の改善に届きません`,
    );
  } else if (!significant) {
    reasons.push(
      `目標の指標 ${t.metric} の改善（${formatPercent(t.improvementPercent)}）が、揺れの範囲を出ません（Mann–Whitney の U 検定 p = ${formatP(pValue)}。${PERF_SIGNIFICANCE} より小さいことを求めます）`,
    );
  }
  const guards = settings.guards.map((guard) => {
    const g = summaryOf(guard.metric);
    const regressionPercent = g.improvementPercent === null ? null : -g.improvementPercent;
    const ok = regressionPercent !== null && regressionPercent <= guard.maxRegressionPercent;
    if (!ok) {
      reasons.push(
        regressionPercent === null
          ? `悪化させてはいけない指標 ${g.metric} の中央値が ${formatNumber(g.old.median)} → ${formatNumber(g.new.median)} で、旧が 0 なので割合で比べられません`
          : `悪化させてはいけない指標 ${g.metric} の中央値が ${formatNumber(g.old.median)} → ${formatNumber(g.new.median)}（${formatNumber(regressionPercent)}% 悪化）で、許す ${guard.maxRegressionPercent}% を超えました`,
      );
    }
    return {
      metric: guard.metric,
      maxRegressionPercent: guard.maxRegressionPercent,
      regressionPercent,
      ok,
    };
  });
  return {
    outcome: reasons.length === 0 ? "adopted" : "rejected",
    reasons,
    target: {
      metric: t.metric,
      minImprovementPercent: settings.target.minImprovementPercent,
      improvementPercent: t.improvementPercent,
      pValue,
      ok: enough && significant,
    },
    guards,
    metrics,
  };
}

/**
 * 動かす順。新旧それぞれ暖機を 1 回（旧 → 新）動かしてから、奇数の回は旧 → 新、偶数の回は新 → 旧の順に動かす
 * （同じマシンのほかの負荷が片方にだけ偏らないように。decisions.md「M4 #119」と同じ考え方）
 */
export function perfOrder(runs: number): { side: PerfSide; round: number }[] {
  const order: { side: PerfSide; round: number }[] = [
    { side: "old", round: 0 },
    { side: "new", round: 0 },
  ];
  for (let round = 1; round <= runs; round++) {
    const sides: PerfSide[] = round % 2 === 1 ? ["old", "new"] : ["new", "old"];
    for (const side of sides) order.push({ side, round });
  }
  return order;
}

/** コマンドを動かす口（テストで差し替える） */
export type PerfExecute = (
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  logPath: string,
  sandbox: CommandWrapper | null,
) => Promise<CommandExit>;

/**
 * 測るコマンドを動かす既定の口。出力のうち UTF-8 として読めない行だけを encoding で読み直してログに書く
 * （Windows の Python などは OS の文字コードで書く。検証ゲートと同じ。docs/decisions.md「#318」）
 */
function executeWith(encoding: string | null): PerfExecute {
  return (command, cwd, env, timeoutMs, logPath, sandbox) =>
    executeCommand(command, cwd, env, timeoutMs, logPath, encoding, { sandbox: sandbox ?? null });
}

/** ベースのコミットを測る worktree。workDir は、その中のプロジェクトのディレクトリ */
export type PerfBase = { readonly worktree: string; readonly workDir: string };

/**
 * ベースのコミットを測る worktree で動かすコマンドの包み方。作業役の worktree はセッションがいつも全体を書けるようにするので、
 * プロジェクトがサブディレクトリにあっても同じになるよう、ベースの worktree も全体を書けるようにする（docs/decisions.md「#372」）
 */
export function perfBaseWrapper(
  session: SandboxSession,
  stage: "setup" | "perf",
  base: PerfBase,
  writable: readonly string[] = [],
): CommandWrapper | null {
  return session.wrapper(stage, base.workDir, { writable: [base.worktree, ...writable] });
}

/**
 * 性能の比較の新旧の包み方。outDir は measurePerf に渡すもの。sessions は新旧の範囲（SandboxSession の scope）で、
 * 依存のキャッシュを側ごとに分け、暖機から最後の回まで使い続ける（回ごとに空に戻すと、暖機の意味がなくなる。#407）
 */
export function perfWrappers(
  sessions: Readonly<Record<PerfSide, SandboxSession>>,
  base: PerfBase,
  workDir: string,
  outDir: string,
): Record<PerfSide, CommandWrapper | null> {
  const writable = [join(outDir, PERF_RESULTS_DIR)];
  return {
    old: perfBaseWrapper(sessions.old, "perf", base, writable),
    new: sessions.new.wrapper("perf", workDir, { writable }),
  };
}

/**
 * 新旧を交互に測る。outDir に回ごとの結果のファイル（`results/<side>-<round>.json`）とログ（`<side>-<round>-<n>.log`）を書く。
 * どれかのコマンドが落ちるか結果が読めなければ、そこで止めて理由を返す。timeoutMs は 1 つのコマンドの上限
 */
export async function measurePerf(input: {
  readonly settings: PerfSettings;
  readonly dirs: Readonly<Record<PerfSide, string>>;
  readonly outDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: () => number;
  readonly execute?: PerfExecute;
  /**
   * コマンドの出力のうち、UTF-8 として読めない行を読み直す文字コード（WHATWG Encoding の名前）。null なら
   * 読み直さない。省略するとこの OS の文字コード（output-encoding.ts の systemFallbackEncoding）。
   * UTF-8 として読める行はどちらでもそのまま残す。execute を渡したときは使わない
   */
  readonly outputEncoding?: string | null;
  /**
   * コマンドを包むサンドボックス（docs/decisions.md「#372」）。比べ方が偏らないよう、新旧の両方を同じように包む。
   * 包む準備と後片付けは wallMs に入れない（中での起動の時間は入る）。null なら包まない
   */
  readonly sandbox: Readonly<Record<PerfSide, CommandWrapper | null>> | null;
  /** 時計（ミリ秒）。テストで差し替える */
  readonly now?: () => number;
}): Promise<PerfMeasurement> {
  const { settings, dirs, outDir } = input;
  const execute =
    input.execute ??
    executeWith(
      input.outputEncoding === undefined ? systemFallbackEncoding() : input.outputEncoding,
    );
  const now = input.now ?? (() => performance.now());
  makeDirInside(outDir, PERF_RESULTS_DIR);
  const required = reportedMetrics(settings);
  const runs: PerfRun[] = [];
  const order: string[] = [];
  for (const { side, round } of perfOrder(settings.runs)) {
    const name = `${side}-${round}`;
    order.push(name);
    const resultFile = join(outDir, PERF_RESULTS_DIR, `${name}.json`);
    removeInside(outDir, resultFile);
    const env = { ...input.env, [PERF_RESULT_ENV]: resultFile };
    let wallMs = 0;
    for (const [index, command] of settings.commands.entries()) {
      const logName = `${name}-${index + 1}.log`;
      const wrapped = (await input.sandbox?.[side]?.wrap(command)) ?? null;
      let exit: CommandExit;
      try {
        const started = now();
        exit = await execute(
          command,
          dirs[side],
          env,
          input.timeoutMs(),
          join(outDir, logName),
          wrapped === null
            ? null
            : {
                inside: true,
                wrap: async () => ({
                  command: wrapped.command,
                  env: wrapped.env,
                  finish: () => {},
                }),
              },
        );
        // Windows は、コマンドを見張りに入れる時間を除いた、コマンドの側の時間を使う（decisions.md「#441」）
        wallMs += exit.elapsedMs ?? now() - started;
      } finally {
        wrapped?.finish();
      }
      const problem = exitProblem(exit);
      if (problem !== null) {
        return {
          ok: false,
          failure: { side, round, command, reason: problem, logFile: logName },
          order,
        };
      }
    }
    let values: Record<string, number> = {};
    if (required.length > 0) {
      if (!existsSync(resultFile)) {
        return {
          ok: false,
          failure: {
            side,
            round,
            command: settings.commands.join(" && "),
            reason: `コマンドが結果のファイル（環境変数 ${PERF_RESULT_ENV}）を書きませんでした`,
            logFile: null,
          },
          order,
        };
      }
      try {
        values = parsePerfResult(readFileSync(resultFile, "utf8"), required);
      } catch (error) {
        return {
          ok: false,
          failure: {
            side,
            round,
            command: settings.commands.join(" && "),
            reason: error instanceof Error ? error.message : String(error),
            logFile: null,
          },
          order,
        };
      }
    }
    runs.push({ side, round, values: { ...values, [PERF_BUILTIN_METRIC]: Math.round(wallMs) } });
  }
  return { ok: true, runs, order };
}

function exitProblem(exit: CommandExit): string | null {
  if (exit.spawnError !== null) return `起動できませんでした: ${exit.spawnError}`;
  if (exit.timedOut) return "時間の上限で止めました";
  if (exit.exitCode !== 0) {
    return `終了コード ${exit.exitCode ?? `null（シグナル ${exit.signal ?? "不明"}）`} で終わりました`;
  }
  return null;
}

export function machineOf(): PerfMachine {
  const list = cpus();
  return {
    platform: platform(),
    arch: arch(),
    cpus: list.length,
    cpuModel: list[0]?.model.trim() ?? null,
    totalMemoryBytes: totalmem(),
    nodeVersion: process.version,
  };
}

export function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

function formatPercent(value: number | null): string {
  if (value === null) return "比べられない";
  return `${value >= 0 ? "+" : ""}${formatNumber(value)}%`;
}

function formatP(value: number): string {
  return value < 0.001 ? value.toExponential(2) : value.toFixed(3);
}

/** 指標ごとの新旧の表（Markdown） */
export function formatPerfTable(judgment: PerfJudgment): string {
  const lines = [
    "| 指標 | 良い向き | 旧の中央値 | 新の中央値 | 変化（良い向き） | 旧の範囲 | 新の範囲 |",
    "|---|---|---|---|---|---|---|",
  ];
  for (const m of judgment.metrics) {
    lines.push(
      `| ${m.metric} | ${m.direction === "lower" ? "小さいほど良い" : "大きいほど良い"} | ${formatNumber(m.old.median)} | ${formatNumber(m.new.median)} | ${formatPercent(m.improvementPercent)} | ${formatNumber(m.old.min)}〜${formatNumber(m.old.max)} | ${formatNumber(m.new.min)}〜${formatNumber(m.new.max)} |`,
    );
  }
  return lines.join("\n");
}

/** 判定の要約（PR の本文・人に回すコメント・作業役への返し） */
export function formatPerfJudgment(judgment: PerfJudgment): string {
  const t = judgment.target;
  const head =
    judgment.outcome === "adopted"
      ? `採用：目標の指標 ${t.metric} が ${formatPercent(t.improvementPercent)}（求める ${t.minImprovementPercent}% 以上、p = ${formatP(t.pValue)}）`
      : `却下：${judgment.reasons.join(" / ")}`;
  return `${head}\n\n${formatPerfTable(judgment)}`;
}

/** 作業役に返す文 */
export function formatPerfFeedback(judgment: PerfJudgment): string {
  return [
    "検証ゲートと評価役には合格しましたが、新旧の性能の比較で採用できませんでした。",
    ...judgment.reasons.map((reason) => `- ${reason}`),
    "",
    formatPerfTable(judgment),
  ].join("\n");
}

/** 測定が止まったときに作業役に返す文 */
export function formatPerfFailureFeedback(failure: PerfFailure): string {
  return `新旧の性能の比較で、候補のコミットの性能のテスト（${failure.command}）が止まりました: ${failure.reason}`;
}

/** PR の本文の「性能」の節 */
export function formatPerfSection(record: PerfRecord): string {
  const m = record.machine;
  return [
    "## 性能",
    "",
    formatPerfJudgment(record),
    "",
    `新旧それぞれ ${record.runs} 回（暖機の ${record.warmup} 回を除く）、旧 ${record.baseCommit.slice(0, 7)} と新 ${record.headCommit.slice(0, 7)} を交互に測りました。マシン: ${m.platform}/${m.arch}・CPU ${m.cpus} 個・Node ${m.nodeVersion}`,
    ...(record.sandbox === "inside"
      ? [
          "",
          "新旧ともサンドボックスの中で測りました。中での起動と見張りの時間が値に乗るので、サンドボックスの外で測ったほかの記録の値とは比べられません。",
        ]
      : []),
  ].join("\n");
}

/** 作業役に渡す、性能の改善の Issue の節 */
export function perfWorkerSection(settings: PerfSettings): string {
  const guards =
    settings.guards.length === 0
      ? "なし"
      : settings.guards.map((g) => `${g.metric}（${g.maxRegressionPercent}% まで）`).join("、");
  return [
    "## 性能の改善（ラベル okloom:perf）",
    "",
    "この Issue は性能の改善です。検証ゲートと評価役に合格した後、Okloom がベースのコミットとあなたのコミットを同じマシンで交互に測り、採用か却下かを決めます。",
    `- 性能のテストのコマンド: ${settings.commands.map((c) => `\`${c}\``).join("、")}（環境変数 ${PERF_RESULT_ENV} のファイルに指標の JSON を書きます。${PERF_BUILTIN_METRIC} はコマンドの時間）`,
    `- 目標: ${settings.target.metric} を中央値で ${settings.target.minImprovementPercent}% 以上良くする（新旧それぞれ ${settings.runs} 回測り、揺れの範囲を出ること）`,
    `- 悪化させてはいけない指標と許す幅: ${guards}`,
    "- 振る舞いは変えません（検証ゲートと現在の動作の記録の差分テストが確かめます）。性能のテストのコマンドと、その測り方は変えないでください",
  ].join("\n");
}
