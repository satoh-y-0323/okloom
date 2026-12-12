import assert from "node:assert/strict";
import { test } from "node:test";
import type { AttemptRecord, RunRecord } from "./records.ts";
import {
  bodyChars,
  chooseStrategy,
  countCriteria,
  countStrategies,
  effortOption,
  formatStrategy,
  type HistorySummary,
  type StrategyInput,
  summarizeHistory,
  withFixedEffort,
  withStructure,
} from "./strategy.ts";

type Config = StrategyInput["config"];

const CONFIG: Config = {
  effort: { worker: null, evaluator: null },
  profile: "agile",
  approval: {
    maxChangedFiles: 10,
    maxChangedLines: 300,
    escalatePaths: [],
    escalateLabels: ["risky"],
  },
  budget: { maxCostUsd: 5, maxMinutes: 60 },
};

const criteria = (n: number): string =>
  Array.from({ length: n }, (_, i) => `- 条件 ${i + 1}`).join("\n");

/** 完了条件が n 個で、本文がおよそ chars 文字の Issue */
const issueOf = (n: number, chars = 600, labels: readonly string[] = []) => {
  const done = criteria(n);
  const head = `## ゴール\nよくする\n\n## 理由\nいる\n\n## 完了条件\n${done}\n`;
  return { body: head + "あ".repeat(Math.max(0, chars - [...head].length)), done, labels };
};

const QUIET: HistorySummary = {
  runs: 10,
  retriedRuns: 0,
  sameIssueExhausted: 0,
  averageCostUsd: 0.75,
};

const choose = (
  overrides: Partial<Omit<StrategyInput, "config">> & { readonly config?: Partial<Config> } = {},
) =>
  chooseStrategy({
    issue: overrides.issue ?? issueOf(6),
    history: overrides.history === undefined ? QUIET : overrides.history,
    config: { ...CONFIG, ...overrides.config },
  });

test("完了条件は、字下げのない箇条書きの項目を数える。入れ子・コードブロックの中・ただの文は数えない", () => {
  const done = [
    "- 1 つ目",
    "  - 入れ子は数えない",
    "* 2 つ目",
    "+ 3 つ目",
    "1. 4 つ目",
    "2) 5 つ目",
    "説明の文",
    "```",
    "- コードの中",
    "```",
    "-",
    "-なし",
  ].join("\r\n");
  assert.equal(countCriteria(done), 5);
  assert.equal(countCriteria(""), 0);
});

test("本文の文字数は、前後の空白を除いてコードポイントで数え、CRLF を 1 文字にする", () => {
  assert.equal(bodyChars("  あい\r\nう😀  \n"), 5);
});

// 事例の表。評価セット（examples/*/.okloom/evals/）の大きさに合わせた（docs/decisions.md「M5 #167」）
const CASES: ReadonlyArray<{
  readonly name: string;
  readonly input: Parameters<typeof choose>[0];
  readonly effort: "high" | null;
  readonly parallel: boolean;
  readonly reason: RegExp;
}> = [
  {
    name: "ふつうの Issue（m1-agg-max：完了条件 6・約 460 文字）は既定のまま、並列してよい",
    input: { issue: issueOf(6, 456) },
    effort: null,
    parallel: true,
    reason:
      /大きくもリスクもなく、過去にも詰まっていない（完了条件 6 個・本文 456 文字。.*）ので、effort は claude の既定/,
  },
  {
    name: "小さい Issue（m4-skip-mypy：完了条件 4・約 300 文字）も下げない",
    input: { issue: issueOf(4, 295) },
    effort: null,
    parallel: true,
    reason: /effort は claude の既定/,
  },
  {
    name: "完了条件が 8 個で本文が 649 文字なら、まだ大きくない",
    input: { issue: issueOf(8, 649) },
    effort: null,
    parallel: true,
    reason: /effort は claude の既定/,
  },
  {
    name: "完了条件が 9 個（m4-due-date）なら、本文が短くても大きい。high にし、並列しない",
    input: { issue: issueOf(9, 600) },
    effort: "high",
    parallel: false,
    reason:
      /ほかの Issue と同時に進めない（大きい）。大きい（完了条件 9 個・本文 600 文字。9 個以上か 650 文字以上で大きいとみなす）ので、effort を high に上げる/,
  },
  {
    name: "本文が 650 文字以上（m3-persist：完了条件 7・689 文字）なら大きい",
    input: { issue: issueOf(7, 689) },
    effort: "high",
    parallel: false,
    reason: /大きい（完了条件 7 個・本文 689 文字/,
  },
  {
    name: "設定の approval.escalateLabels のラベルが付いていればリスクがある",
    input: { issue: issueOf(5, 500, ["okloom", "risky"]) },
    effort: "high",
    parallel: false,
    reason:
      /ほかの Issue と同時に進めない（リスクがある）。リスクがある（ラベル risky）ので、effort を high に上げる/,
  },
  {
    name: "前に人に回した印（okloom:needs-review）が付いていればリスクがある",
    input: { issue: issueOf(5, 500, ["okloom:needs-review"]) },
    effort: "high",
    parallel: false,
    reason: /リスクがある（ラベル okloom:needs-review）/,
  },
  {
    name: "approval を書いていなくても、人に回した印はリスクとみなす",
    input: { issue: issueOf(5, 500, ["okloom:needs-human"]), config: { approval: null } },
    effort: "high",
    parallel: false,
    reason: /リスクがある（ラベル okloom:needs-human）/,
  },
  {
    name: "同じ Issue の前の実行が不合格の上限で人に回っていれば high。大きくもリスクもないので並列はしてよい",
    input: { history: { ...QUIET, sameIssueExhausted: 1 } },
    effort: "high",
    parallel: true,
    reason: /同じ Issue の前の実行が不合格の上限で人に回った（1 回）ので、effort を high に上げる/,
  },
  {
    name: "最近の実行の 3 割以上で 2 回以上の試行が要ったら high",
    input: { history: { ...QUIET, runs: 10, retriedRuns: 3 } },
    effort: "high",
    parallel: true,
    reason: /最近の実行 10 件のうち 3 件で 2 回以上の試行が要った（30% 以上）/,
  },
  {
    name: "3 割に届かなければ上げない",
    input: { history: { ...QUIET, runs: 10, retriedRuns: 2 } },
    effort: null,
    parallel: true,
    reason: /2 回以上の試行 2 件/,
  },
  {
    name: "上げる理由があっても、平均費用が予算の上限の半分を超えていれば上げない",
    input: { issue: issueOf(11, 888), history: { ...QUIET, averageCostUsd: 2.6 } },
    effort: null,
    parallel: false,
    reason:
      /大きい.*が、最近の 1 件あたりの平均費用 \$2\.60 が予算の上限 \$5\.00 の半分を超えているので、effort は上げずに claude の既定/s,
  },
  {
    name: "平均費用がちょうど半分なら上げる",
    input: { issue: issueOf(11, 888), history: { ...QUIET, averageCostUsd: 2.5 } },
    effort: "high",
    parallel: false,
    reason: /effort を high に上げる/,
  },
  {
    name: "過去の実行記録を使わない（okloom eval）なら、大きさとリスクだけで決める",
    input: { issue: issueOf(6), history: null },
    effort: null,
    parallel: true,
    reason: /過去の実行記録は使わない/,
  },
  {
    name: "記録がまだなければ、過去には詰まっていない",
    input: { history: { runs: 0, retriedRuns: 0, sameIssueExhausted: 0, averageCostUsd: null } },
    effort: null,
    parallel: true,
    reason: /過去の実行記録は 30 日以内にない/,
  },
  {
    name: "waterfall では、小さくても並列しない",
    input: { config: { profile: "waterfall" } },
    effort: null,
    parallel: false,
    reason: /ほかの Issue と同時に進めない（プロファイルが waterfall）/,
  },
];

for (const c of CASES) {
  test(`判定：${c.name}`, () => {
    const strategy = choose(c.input);
    assert.equal(strategy.structure, "single");
    assert.equal(strategy.parallelAllowed, c.parallel);
    const role =
      c.effort === null
        ? { effort: null, source: "default" }
        : { effort: c.effort, source: "selector" };
    assert.deepEqual(strategy.worker, role);
    assert.deepEqual(strategy.evaluator, role);
    assert.match(strategy.reason, c.reason);
    assert.match(strategy.reason, /^構成は single（Issue を 1 つずつ進める）。/);
  });
}

test("判定の材料を残す", () => {
  const strategy = choose({ issue: issueOf(9, 1000, ["risky", "okloom"]) });
  assert.deepEqual(strategy.signals, {
    criteria: 9,
    bodyChars: 1000,
    large: true,
    riskLabels: ["risky"],
    history: QUIET,
    struggled: false,
    costCapped: false,
  });
});

test("設定で固定した役はセレクタより優先し、固定していない役だけをセレクタが選ぶ", () => {
  const strategy = choose({
    issue: issueOf(9),
    config: { effort: { worker: "low", evaluator: null } },
  });
  assert.deepEqual(strategy.worker, { effort: "low", source: "config" });
  assert.deepEqual(strategy.evaluator, { effort: "high", source: "selector" });
  assert.match(strategy.reason, /作業役は設定（effort\.worker）で low に固定（設定を優先）/);
  assert.deepEqual(effortOption(strategy.worker), { effort: "low" });
  assert.deepEqual(effortOption(strategy.evaluator), { effort: "high" });
  assert.equal(formatStrategy(strategy), "single・作業役 low（設定）・評価役 high（セレクタ）");

  const quiet = choose({ config: { effort: { worker: null, evaluator: "max" } } });
  assert.deepEqual(quiet.worker, { effort: null, source: "default" });
  assert.deepEqual(effortOption(quiet.worker), {});
  assert.equal(formatStrategy(quiet), "single・作業役 既定・評価役 max（設定）");
});

const attempt = (outcome: AttemptRecord["outcome"], cost = 0.3): AttemptRecord =>
  ({
    outcome,
    worker: { costUsd: cost },
    evaluator: outcome === "gate_failed" ? null : { costUsd: 0.1 },
  }) as AttemptRecord;

const run = (
  startedAt: string,
  options: {
    readonly issue?: number;
    readonly status?: RunRecord["status"];
    readonly attempts?: readonly AttemptRecord[];
    readonly projectDir?: string;
  } = {},
): RunRecord =>
  ({
    projectDir: options.projectDir ?? ".",
    issue: { number: options.issue ?? 1, title: "", url: "" },
    status: options.status ?? "pr_created",
    startedAt,
    maxFailures: 3,
    attempts: options.attempts ?? [attempt("passed")],
  }) as RunRecord;

test("過去の実行記録は、同じプロジェクトの終わった実行を 30 日以内・新しい順に 20 件まで数える", () => {
  const now = new Date("2026-12-12T00:00:00Z");
  const recent = Array.from({ length: 22 }, (_, i) =>
    run(`2026-12-11T${String(i).padStart(2, "0")}:00:00Z`, {
      // 古い 2 件（0 時と 1 時）は 20 件からあふれる
      attempts: i < 2 ? [attempt("gate_failed"), attempt("passed")] : [attempt("passed")],
    }),
  );
  const summary = summarizeHistory(
    [
      ...recent,
      run("2026-11-11T00:00:00Z", { attempts: [attempt("gate_failed"), attempt("passed")] }),
      run("2026-12-11T23:30:00Z", { status: "returned" }),
      run("2026-12-11T23:40:00Z", { status: "running" }),
      run("2026-12-11T23:50:00Z", { projectDir: "examples/web-ts" }),
      run("2026-12-12T01:00:00Z"),
    ],
    { projectDir: ".", issueNumber: 7, now },
  );
  assert.equal(summary.runs, 20);
  assert.equal(summary.retriedRuns, 0);
  assert.equal(summary.sameIssueExhausted, 0);
  assert.equal(summary.averageCostUsd?.toFixed(2), "0.40");
});

test("同じ Issue の実行が、作業役に直させる不合格の上限で人に回ったかを数える", () => {
  const now = new Date("2026-12-12T00:00:00Z");
  const exhausted = [attempt("gate_failed"), attempt("evaluator_failed"), attempt("gate_failed")];
  const summary = summarizeHistory(
    [
      run("2026-12-10T00:00:00Z", { issue: 7, status: "needs_human", attempts: exhausted }),
      // 別の Issue の上限は数えない
      run("2026-12-10T01:00:00Z", { issue: 8, status: "needs_human", attempts: exhausted }),
      // 上限に達する前に止まった（blocked）のは数えない
      run("2026-12-10T02:00:00Z", {
        issue: 7,
        status: "needs_human",
        attempts: [attempt("gate_failed"), attempt("blocked")],
      }),
    ],
    { projectDir: ".", issueNumber: 7, now },
  );
  assert.equal(summary.runs, 3);
  assert.equal(summary.retriedRuns, 3);
  assert.equal(summary.sameIssueExhausted, 1);
  assert.deepEqual(summarizeHistory([], { projectDir: ".", issueNumber: 7, now }), {
    runs: 0,
    retriedRuns: 0,
    sameIssueExhausted: 0,
    averageCostUsd: null,
  });
});

test("構成と effort を組み合わせごとに数える。記録のない実行は「記録なし」", () => {
  const fixed = choose({ config: { effort: { worker: "low", evaluator: "low" } } });
  const none = choose();
  assert.deepEqual(countStrategies([fixed, none, fixed, null, undefined]), [
    { strategy: "single・作業役 low（設定）・評価役 low（設定）", runs: 2 },
    { strategy: "single・作業役 既定・評価役 既定", runs: 1 },
    { strategy: "記録なし", runs: 2 },
  ]);
  assert.deepEqual(countStrategies([]), []);
});

test("実際に並べた構成を記録に入れる。理由の先頭の構成の文も書き換え、ほかは変えない（M5 #168）", () => {
  const single = choose();
  assert.equal(single.structure, "single");
  assert.match(single.reason, /^構成は single（Issue を 1 つずつ進める）。/);
  const parallel = withStructure(single, "parallel", [1, 3, 4]);
  assert.equal(parallel.structure, "parallel");
  assert.equal(
    parallel.reason,
    single.reason.replace(
      "構成は single（Issue を 1 つずつ進める）",
      "構成は parallel（Issue #1・#3・#4 を同時に進める）",
    ),
  );
  assert.deepEqual({ ...parallel, structure: "single", reason: single.reason }, single);
  assert.equal(formatStrategy(parallel), "parallel・作業役 既定・評価役 既定");
  assert.deepEqual(withStructure(single, "single", [1]), single);
});

test("採点で effort を固定する：作業役と評価役の両方をその値にし、設定の固定より優先する。判定の材料は残す（M5 #169）", () => {
  const selected = choose({
    issue: issueOf(9),
    config: { effort: { worker: "max", evaluator: null } },
  });
  assert.equal(withFixedEffort(selected, "selector"), selected);

  const low = withFixedEffort(selected, "low");
  assert.deepEqual(low.worker, { effort: "low", source: "eval" });
  assert.deepEqual(low.evaluator, { effort: "low", source: "eval" });
  assert.equal(low.structure, "single");
  assert.equal(low.parallelAllowed, selected.parallelAllowed);
  assert.deepEqual(low.signals, selected.signals);
  assert.match(low.reason, /^採点で effort を固定した（okloom eval --effort low）/);
  assert.ok(low.reason.includes(`セレクタなら：${selected.reason}`));
  assert.deepEqual(effortOption(low.worker), { effort: "low" });
  assert.equal(formatStrategy(low), "single・作業役 low（採点で固定）・評価役 low（採点で固定）");

  const fallback = withFixedEffort(selected, "default");
  assert.deepEqual(fallback.worker, { effort: null, source: "eval" });
  assert.deepEqual(effortOption(fallback.evaluator), {});
  // セレクタが選んだ既定（出どころ default）と見分ける
  assert.equal(
    formatStrategy(fallback),
    "single・作業役 既定（採点で固定）・評価役 既定（採点で固定）",
  );
  assert.equal(formatStrategy(choose()), "single・作業役 既定・評価役 既定");
});
