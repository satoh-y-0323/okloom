import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { PerfSettings } from "./config.ts";
import type { CommandExit } from "./gate.ts";
import { systemFallbackEncoding } from "./output-encoding.ts";
import {
  formatPerfSection,
  improvementOf,
  judgePerf,
  machineOf,
  mannWhitneyP,
  measurePerf,
  PERF_RESULT_ENV,
  type PerfExecute,
  type PerfRun,
  parsePerfResult,
  perfOrder,
  perfWorkerSection,
  statsOf,
} from "./perf.ts";

const settings: PerfSettings = {
  commands: ["node perf.ts"],
  runs: 5,
  metrics: { wallMs: "lower", comparisons: "lower", indexEntries: "lower" },
  target: { metric: "comparisons", minImprovementPercent: 10 },
  guards: [{ metric: "indexEntries", maxRegressionPercent: 5 }],
  profile: null,
};

/** 新旧の数え方の値から、暖機を含む回の並びを作る */
function runsOf(
  oldValues: readonly Record<string, number>[],
  newValues: readonly Record<string, number>[],
): PerfRun[] {
  return [
    { side: "old", round: 0, values: { wallMs: 1, comparisons: 1, indexEntries: 1 } },
    { side: "new", round: 0, values: { wallMs: 1, comparisons: 1, indexEntries: 1 } },
    ...oldValues.map((values, i) => ({ side: "old" as const, round: i + 1, values })),
    ...newValues.map((values, i) => ({ side: "new" as const, round: i + 1, values })),
  ];
}

const repeat = (n: number, values: Record<string, number>): Record<string, number>[] =>
  Array.from({ length: n }, () => ({ ...values }));

test("Mann–Whitney の U 検定：全部が入れ替わったときの正確な片側の p 値は 1 / 組み合わせの数（#306）", () => {
  // 5 回ずつ：C(10,5) = 252
  assert.equal(mannWhitneyP([10, 11, 12, 13, 14], [1, 2, 3, 4, 5], "lower"), 1 / 252);
  // 4 回ずつ：C(8,4) = 70。3 回ずつは 1/20 = 0.05 で、p < 0.05 を満たせない（最小を 4 にした理由）
  assert.equal(mannWhitneyP([10, 11, 12, 13], [1, 2, 3, 4], "lower"), 1 / 70);
  assert.equal(mannWhitneyP([10, 11, 12], [1, 2, 3], "lower"), 1 / 20);
  // 向きが逆なら、良い向きにはずれていない
  assert.equal(mannWhitneyP([10, 11, 12, 13, 14], [1, 2, 3, 4, 5], "higher"), 1);
  assert.equal(mannWhitneyP([1, 2, 3, 4, 5], [10, 11, 12, 13, 14], "higher"), 1 / 252);
  // 揺れない指標：新旧がすべて同じなら p = 1、新がすべて良ければ 1/252（同じ値は平均の順位）
  assert.equal(mannWhitneyP([7, 7, 7, 7, 7], [7, 7, 7, 7, 7], "lower"), 1);
  assert.equal(mannWhitneyP([9, 9, 9, 9, 9], [3, 3, 3, 3, 3], "lower"), 1 / 252);
  // 重なりのある並びは、その中間
  const mixed = mannWhitneyP([5, 6, 7, 8, 9], [4, 5, 6, 7, 8], "lower");
  assert.ok(mixed > 0.05 && mixed < 0.5, String(mixed));
});

test("中央値・四分位・改善の割合（#306）", () => {
  assert.deepEqual(statsOf([5, 1, 3, 2, 4]), {
    values: [5, 1, 3, 2, 4],
    median: 3,
    min: 1,
    max: 5,
    q1: 2,
    q3: 4,
  });
  assert.equal(statsOf([1, 2, 3, 4]).median, 2.5);
  assert.equal(improvementOf(200, 150, "lower"), 25);
  assert.equal(improvementOf(200, 250, "lower"), -25);
  assert.equal(improvementOf(100, 120, "higher"), 20);
  assert.equal(improvementOf(0, 0, "lower"), 0);
  assert.equal(improvementOf(0, 5, "lower"), null);
});

test("目標に届き、揺れの範囲を出て、ほかの指標が許す幅の中なら採用する（#306）", () => {
  const judgment = judgePerf(
    settings,
    runsOf(
      repeat(5, { wallMs: 30, comparisons: 1000, indexEntries: 100 }),
      repeat(5, { wallMs: 31, comparisons: 50, indexEntries: 104 }),
    ),
  );
  assert.equal(judgment.outcome, "adopted");
  assert.deepEqual(judgment.reasons, []);
  assert.equal(judgment.target.improvementPercent, 95);
  assert.equal(judgment.target.pValue, 1 / 252);
  assert.deepEqual(judgment.guards, [
    { metric: "indexEntries", maxRegressionPercent: 5, regressionPercent: 4, ok: true },
  ]);
  // 暖機の回（round 0）は数えない
  const comparisons = judgment.metrics.find((m) => m.metric === "comparisons");
  assert.deepEqual(comparisons?.old.values, [1000, 1000, 1000, 1000, 1000]);
});

test("目標が足りない・揺れの範囲・ほかの指標が悪くなるときは却下し、理由を残す（#306）", () => {
  const notEnough = judgePerf(
    settings,
    runsOf(
      repeat(5, { wallMs: 30, comparisons: 1000, indexEntries: 100 }),
      repeat(5, { wallMs: 30, comparisons: 950, indexEntries: 100 }),
    ),
  );
  assert.equal(notEnough.outcome, "rejected");
  assert.match(
    notEnough.reasons.join("\n"),
    /comparisons の中央値が 1000 → 950（\+5%）で、求める 10% 以上/,
  );

  const noisy = judgePerf(
    settings,
    runsOf(
      [100, 200, 300, 400, 500].map((c) => ({ wallMs: 1, comparisons: c, indexEntries: 1 })),
      [90, 150, 250, 380, 520].map((c) => ({ wallMs: 1, comparisons: c, indexEntries: 1 })),
    ),
  );
  assert.equal(noisy.outcome, "rejected");
  assert.equal(noisy.target.improvementPercent, 16.666666666666664);
  assert.match(noisy.reasons.join("\n"), /揺れの範囲を出ません（Mann–Whitney の U 検定 p = /);

  const guard = judgePerf(
    settings,
    runsOf(
      repeat(5, { wallMs: 30, comparisons: 1000, indexEntries: 100 }),
      repeat(5, { wallMs: 30, comparisons: 10, indexEntries: 1100 }),
    ),
  );
  assert.equal(guard.outcome, "rejected");
  assert.equal(guard.target.ok, true);
  assert.match(
    guard.reasons.join("\n"),
    /悪化させてはいけない指標 indexEntries の中央値が 100 → 1100（1000% 悪化）で、許す 5% を超えました/,
  );
});

test("動かす順：暖機を新旧 1 回ずつ、その後は奇数の回が旧 → 新、偶数の回が新 → 旧（#306）", () => {
  assert.deepEqual(
    perfOrder(4).map((o) => `${o.side}-${o.round}`),
    ["old-0", "new-0", "old-1", "new-1", "new-2", "old-2", "old-3", "new-3", "new-4", "old-4"],
  );
});

test("結果のファイルの読み取り：要る指標の数がなければ理由を投げる（#306）", () => {
  assert.deepEqual(parsePerfResult('\uFEFF{"a": 1, "b": 2.5, "c": "x"}', ["a", "b"]), {
    a: 1,
    b: 2.5,
  });
  assert.throws(() => parsePerfResult("{", ["a"]), /JSON として読めません/);
  assert.throws(() => parsePerfResult("[1]", ["a"]), /指標の名前と数のオブジェクト/);
  assert.throws(() => parsePerfResult('{"a": "1"}', ["a"]), /指標 a の数がありません/);
});

/** 偽のコマンド：環境変数の結果のファイルに、側ごとに決めた値を書く。呼び出しの順を残す */
function fakeExecute(
  valuesOf: (cwd: string, call: number) => Record<string, unknown> | null,
  exit: (cwd: string, call: number) => Partial<CommandExit> = () => ({}),
): { execute: PerfExecute; calls: string[] } {
  const calls: string[] = [];
  const execute: PerfExecute = async (command, cwd, env, _timeoutMs, logPath) => {
    calls.push(cwd);
    writeFileSync(logPath, `${command}\n`);
    const values = valuesOf(cwd, calls.length);
    const file = env[PERF_RESULT_ENV];
    if (values !== null && file !== undefined) writeFileSync(file, JSON.stringify(values));
    return {
      exitCode: 0,
      signal: null,
      timedOut: false,
      spawnError: null,
      outputTail: "",
      ...exit(cwd, calls.length),
    };
  };
  return { execute, calls };
}

test("measurePerf：コマンドの側で測った時間があれば、見張りの用意を含む時計の差ではなくそれを使う（#441）", async () => {
  const outDir = mkdtempSync(join(tmpdir(), "okloom-perf-"));
  try {
    const { execute } = fakeExecute(
      () => ({ comparisons: 1, indexEntries: 1 }),
      (cwd) => ({ elapsedMs: cwd === "OLD" ? 1000 : 700 }),
    );
    let clock = 0;
    const measured = await measurePerf({
      sandbox: null,
      settings: { ...settings, runs: 4 },
      dirs: { old: "OLD", new: "NEW" },
      outDir,
      env: {},
      timeoutMs: () => 1000,
      execute,
      now: () => {
        clock += 5000;
        return clock;
      },
    });
    assert.ok(measured.ok);
    for (const run of measured.runs)
      assert.equal(run.values.wallMs, run.side === "old" ? 1000 : 700);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("measurePerf：新旧の worktree で交互に動かし、結果のファイルと時計の差（wallMs）を読む（#306）", async () => {
  const outDir = mkdtempSync(join(tmpdir(), "okloom-perf-"));
  try {
    const { execute, calls } = fakeExecute((cwd) =>
      cwd === "OLD"
        ? { comparisons: 1000, indexEntries: 100 }
        : { comparisons: 40, indexEntries: 100 },
    );
    // 偽の時計：呼ばれるたびに 7 ミリ秒進む
    let clock = 0;
    const measured = await measurePerf({
      sandbox: null,
      settings: { ...settings, runs: 4 },
      dirs: { old: "OLD", new: "NEW" },
      outDir,
      env: {},
      timeoutMs: () => 1000,
      execute,
      now: () => {
        clock += 7;
        return clock;
      },
    });
    assert.ok(measured.ok);
    assert.deepEqual(calls, ["OLD", "NEW", "OLD", "NEW", "NEW", "OLD", "OLD", "NEW", "NEW", "OLD"]);
    assert.equal(measured.runs.length, 10);
    assert.deepEqual(measured.runs[2], {
      side: "old",
      round: 1,
      values: { comparisons: 1000, indexEntries: 100, wallMs: 7 },
    });
    assert.equal(readFileSync(join(outDir, "new-2-1.log"), "utf8"), "node perf.ts\n");
    const judgment = judgePerf({ ...settings, runs: 4 }, measured.runs);
    assert.equal(judgment.outcome, "adopted");
    assert.equal(judgment.target.pValue, 1 / 70);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("measurePerf：新旧の両方を包み、包む準備と後片付けの時間を wallMs に入れない（#372）", async () => {
  const outDir = mkdtempSync(join(tmpdir(), "okloom-perf-"));
  try {
    let clock = 0;
    const launched: string[] = [];
    let finished = 0;
    const wrapperOf = (side: string) => ({
      inside: true,
      wrap: async (command: string) => {
        clock += 1_000;
        return {
          command: `${side}: ${command}`,
          env: {},
          finish: () => {
            clock += 1_000;
            finished++;
          },
        };
      },
    });
    const measured = await measurePerf({
      settings: {
        ...settings,
        runs: 1,
        metrics: {},
        target: { metric: "wallMs", minImprovementPercent: 10 },
        guards: [],
      },
      dirs: { old: "OLD", new: "NEW" },
      outDir,
      env: {},
      timeoutMs: () => 1000,
      sandbox: { old: wrapperOf("old"), new: wrapperOf("new") },
      execute: async (command, _cwd, _env, _timeoutMs, _logPath, sandbox) => {
        const wrapped = await sandbox?.wrap(command);
        launched.push(wrapped?.command ?? "包んでいない");
        clock += 5;
        wrapped?.finish();
        return { exitCode: 0, signal: null, timedOut: false, spawnError: null, outputTail: "" };
      },
      now: () => clock,
    });
    assert.ok(measured.ok);
    assert.deepEqual(
      launched,
      ["old", "new", "old", "new"].map((side) => `${side}: node perf.ts`),
    );
    assert.deepEqual(
      measured.runs.map((run) => run.values.wallMs),
      [5, 5, 5, 5],
    );
    assert.equal(finished, 4);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("measurePerf：コマンドが落ちる・結果のファイルを書かない・指標がないときは、側と回と理由を返して止める（#306）", async () => {
  const outDir = mkdtempSync(join(tmpdir(), "okloom-perf-"));
  try {
    const failed = await measurePerf({
      sandbox: null,
      settings,
      dirs: { old: "OLD", new: "NEW" },
      outDir,
      env: {},
      timeoutMs: () => 1000,
      ...fakeExecute(
        () => ({ comparisons: 1, indexEntries: 1 }),
        (cwd, call) => (cwd === "NEW" && call > 2 ? { exitCode: 3 } : {}),
      ),
    });
    assert.ok(!failed.ok);
    assert.deepEqual(failed.failure, {
      side: "new",
      round: 1,
      command: "node perf.ts",
      reason: "終了コード 3 で終わりました",
      logFile: "new-1-1.log",
    });
    const missing = await measurePerf({
      sandbox: null,
      settings,
      dirs: { old: "OLD", new: "NEW" },
      outDir,
      env: {},
      timeoutMs: () => 1000,
      ...fakeExecute(() => null),
    });
    assert.ok(!missing.ok);
    assert.equal(missing.failure.side, "old");
    assert.equal(missing.failure.round, 0);
    assert.match(
      missing.failure.reason,
      /結果のファイル（環境変数 OKLOOM_PERF_RESULT）を書きませんでした/,
    );
    const noMetric = await measurePerf({
      sandbox: null,
      settings,
      dirs: { old: "OLD", new: "NEW" },
      outDir,
      env: {},
      timeoutMs: () => 1000,
      ...fakeExecute(() => ({ comparisons: 1 })),
    });
    assert.ok(!noMetric.ok);
    assert.match(noMetric.failure.reason, /指標 indexEntries の数がありません/);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("PR の本文の節と作業役への節に、目標・許す幅・測った値・マシンを書く（#306）", () => {
  const judgment = judgePerf(
    settings,
    runsOf(
      repeat(5, { wallMs: 30, comparisons: 1000, indexEntries: 100 }),
      repeat(5, { wallMs: 31, comparisons: 50, indexEntries: 100 }),
    ),
  );
  const section = formatPerfSection({
    ...judgment,
    dir: "perf-1",
    runs: 5,
    warmup: 1,
    order: [],
    baseCommit: "a".repeat(40),
    headCommit: "b".repeat(40),
    machine: machineOf(),
  });
  assert.match(section, /^## 性能/);
  assert.match(section, /採用：目標の指標 comparisons が \+95%（求める 10% 以上、p = 0\.004）/);
  assert.match(section, /\| comparisons \| 小さいほど良い \| 1000 \| 50 \| \+95% \|/);
  assert.match(
    section,
    /新旧それぞれ 5 回（暖機の 1 回を除く）、旧 aaaaaaa と新 bbbbbbb を交互に測りました/,
  );
  const worker = perfWorkerSection(settings);
  assert.match(worker, /comparisons を中央値で 10% 以上良くする/);
  assert.match(worker, /indexEntries（5% まで）/);
  assert.match(worker, /OKLOOM_PERF_RESULT/);
});

/** UTF-8 の行と、cp932（Windows の日本語の ANSI コードページ）で書いた行を、標準出力とエラー出力に出すスクリプト */
const ENCODING_SCRIPT = `process.stdout.write("ユーティーエフ\\n");
process.stderr.write(Buffer.from([0x83, 0x58, 0x83, 0x5e, 0x83, 0x62, 0x83, 0x4e, 0x0a]));`;
/** cp932 で書いた「スタック」の行 */
const CP932_LINE = Buffer.from([0x83, 0x58, 0x83, 0x5e, 0x83, 0x62, 0x83, 0x4e]);

/** 本物のコマンドで新旧を測り、回ごとのログを返す */
async function measureWithEncoding(outputEncoding?: string | null): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), "okloom-perf-enc-"));
  try {
    writeFileSync(join(dir, "enc.mjs"), ENCODING_SCRIPT);
    const outDir = join(dir, "out");
    const measured = await measurePerf({
      sandbox: null,
      settings: {
        ...settings,
        commands: ["node enc.mjs"],
        runs: 1,
        metrics: { wallMs: "lower" },
        target: { metric: "wallMs", minImprovementPercent: 10 },
        guards: [],
      },
      dirs: { old: dir, new: dir },
      outDir,
      env: process.env,
      timeoutMs: () => 60_000,
      ...(outputEncoding === undefined ? {} : { outputEncoding }),
    });
    assert.ok(measured.ok, JSON.stringify(measured, null, 2));
    assert.deepEqual(measured.order, ["old-0", "new-0", "old-1", "new-1"]);
    return measured.order.map((name) => readFileSync(join(outDir, `${name}-1.log`), "utf8"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("measurePerf：測るコマンドの出力は、UTF-8 として読めない行だけを指定の文字コードで読み直し、UTF-8 の行はそのまま残す（#318）", async () => {
  // Windows の Python は、パイプへの出力を cp932 で書く。どの OS でも、文字コードを決めて渡せば同じに読める
  const logs = await measureWithEncoding("shift_jis");
  for (const log of logs) {
    assert.match(log, /ユーティーエフ\r?\n/);
    assert.match(log, /スタック\r?\n/);
    assert.equal(log.includes("\uFFFD"), false, log);
  }
});

test("measurePerf：読み直す文字コードを渡さなければ、この OS の文字コードを使う（UTF-8 のロケールの Linux・macOS は読み直さない）（#318）", async () => {
  const fallback = systemFallbackEncoding();
  const logs = await measureWithEncoding();
  // UTF-8 として読める行は、どの OS でもそのまま。読めない行は、この OS の文字コードで読む（null なら
  // UTF-8 として読み、読めないところは置き換え文字になる。これまでと同じ）
  const expected = new TextDecoder(fallback ?? "utf-8").decode(CP932_LINE);
  for (const log of logs) {
    assert.match(log, /ユーティーエフ\r?\n/);
    assert.equal(log.includes(`${expected}\n`), true, `${fallback}: ${log}`);
  }
});
