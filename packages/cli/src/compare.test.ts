import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  type CompareResult,
  compareResults,
  decide,
  finishedRound,
  fisherOneSided,
  formatCompareTable,
  harnessMismatches,
  orderOf,
  parseComparePlan,
  readComparableEvalResult,
  readComparePlan,
  readRunStrategy,
  roundDirOf,
  type Side,
  withReasonChecks,
  withStrategies,
} from "./compare.ts";
import type { OkloomConfig } from "./config.ts";
import { EVAL_RESULT_FILE, type EvalResult, type EvalRunResult, summarizeEval } from "./eval.ts";
import type { EvalCase } from "./eval-set.ts";
import type { PreparedHarness } from "./harness.ts";
import type { ReasonCheck } from "./reason-check.ts";
import { writeRunRecord } from "./records.ts";
import { chooseStrategy } from "./strategy.ts";

/** 設定で effort を固定した、小さい Issue の構成と effort */
const fixedStrategy = (effort: OkloomConfig["effort"]) =>
  chooseStrategy({
    config: { effort, profile: "agile", approval: null, budget: { maxCostUsd: 5, maxMinutes: 60 } },
    issue: { body: "", done: "", labels: [], incident: null },
    history: null,
  });

import { TRIAL_FAILURE_CASES } from "./testing/failure-cases.ts";

const root = mkdtempSync(join(tmpdir(), "okloom-compare-"));
after(() => rmSync(root, { recursive: true, force: true }));

const close = (actual: number, expected: number): void =>
  assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} と ${expected} が違います`);

test("Fisher の正確検定（片側）：3 回ずつで全部合う・全部合わないに分かれたら p = 0.05", () => {
  close(fisherOneSided(0, 3, 3, 3, "up"), 1 / 20);
  close(fisherOneSided(3, 3, 0, 3, "down"), 1 / 20);
  // 向きが逆なら 1
  close(fisherOneSided(3, 3, 0, 3, "up"), 1);
  // 同じなら偶然の範囲
  close(fisherOneSided(9, 9, 9, 9, "up"), 1);
  close(fisherOneSided(5, 9, 5, 9, "down"), fisherOneSided(5, 9, 5, 9, "up"));
  // 1 回ずつでは、全部入れ替わっても偶然と区別できない
  close(fisherOneSided(0, 1, 1, 1, "up"), 1 / 2);
  // 9 件の事例を 3 回ずつ：旧 21/27、新 27/27
  assert.ok(fisherOneSided(21, 27, 27, 27, "up") < 0.05);
  assert.ok(fisherOneSided(25, 27, 27, 27, "up") > 0.05);
  close(fisherOneSided(0, 0, 0, 0, "up"), 1);
});

test("回ごとに順番を入れ替える：旧→新、新→旧、旧→新", () => {
  assert.deepEqual(orderOf(3), [
    ["old", "new"],
    ["new", "old"],
    ["old", "new"],
  ]);
  assert.deepEqual(orderOf(1), [["old", "new"]]);
});

const evalCase = (id: string): EvalCase => ({
  version: 1,
  id,
  title: `事例 ${id}`,
  base: "a".repeat(40),
  expect: "solved",
  checks: [],
  tags: [],
  body: "本文",
});

function runOf(caseId: string, matched: boolean, costUsd = 1): EvalRunResult {
  return {
    caseId,
    round: 1,
    expect: "solved",
    runId: `${caseId}-run`,
    runDir: `/runs/${caseId}`,
    runRecord: `/runs/${caseId}/run.json`,
    status: matched ? "passed" : "needs_human",
    outcome: matched ? "solved" : "escalated",
    reason: matched ? null : "人に回った",
    outcomeMatches: matched,
    checks: [],
    checksPassed: true,
    matched,
    approval: null,
    costUsd,
    gradingCostUsd: null,
    durationMs: 60_000,
    attempts: 1,
    inspections: [],
    headCommit: null,
  };
}

const commitOf: Record<Side, string> = { old: "1".repeat(40), new: "2".repeat(40) };

/** 1 回分の採点の結果。matched は事例ごとに合ったか */
function evalResult(side: Side, round: number, matched: Record<string, boolean>, cost = 1) {
  return summarizeEval({
    evalId: `${side}-${round}`,
    repoRoot: "/repo",
    projectDir: "app",
    harness: {
      okloomVersion: "0.0.0",
      commit: commitOf[side],
      dirty: false,
      source: "snapshot",
      pluginDir: `/h/${commitOf[side]}/plugin`,
    },
    startedAt: "2026-12-11T00:00:00.000Z",
    finishedAt: "2026-12-11T00:10:00.000Z",
    repeat: 1,
    cases: Object.keys(matched).map(evalCase),
    runs: Object.entries(matched).map(([id, m]) => runOf(id, m, cost)),
  });
}

function compare(results: Record<Side, EvalResult[]>, repeat: number): CompareResult {
  return compareResults({
    compareId: "C",
    repoRoot: "/repo",
    projectDir: "app",
    harnessRepo: "/okloom",
    startedAt: "2026-12-11T00:00:00.000Z",
    finishedAt: "2026-12-11T01:00:00.000Z",
    repeat,
    order: orderOf(repeat),
    harness: {
      old: { ref: "main", commit: commitOf.old, okloomVersion: "0.0.0" },
      new: { ref: "feature", commit: commitOf.new, okloomVersion: "0.0.0" },
    },
    results,
  });
}

const rounds = (
  side: Side,
  repeat: number,
  matched: (round: number) => Record<string, boolean>,
  cost = 1,
) => Array.from({ length: repeat }, (_, i) => evalResult(side, i + 1, matched(i + 1), cost));

test("差が出ない：新旧とも全部合えば回帰も改善もなく、点数からは決められない", () => {
  const all = () => ({ a: true, b: true, c: true });
  const result = compare({ old: rounds("old", 3, all), new: rounds("new", 3, all, 0.8) }, 3);
  assert.deepEqual(result.regressions, []);
  assert.deepEqual(result.improvements, []);
  assert.equal(result.old.matched, 9);
  assert.equal(result.new.matched, 9);
  assert.deepEqual(result.old.evalIds, ["old-1", "old-2", "old-3"]);
  close(result.new.meanCostUsd, 0.8);
  assert.equal(result.verdict.decision, "inconclusive");
  assert.match(result.verdict.reasons.join("\n"), /点数は同じ/);
  assert.match(result.verdict.reasons.join("\n"), /旧 \$1\.00、新 \$0\.80（-\$0\.20）/);
  assert.equal(
    result.cases.every((c) => c.change === "same" && c.pValue === 1),
    true,
  );
});

test("差が出る（改善）：回帰がなく、点数が上がり、偶然とは言いにくければ採用してよい", () => {
  // 旧は b と c が 3 回とも合わない。新は全部合う：旧 3/9、新 9/9
  const result = compare(
    {
      old: rounds("old", 3, () => ({ a: true, b: false, c: false })),
      new: rounds("new", 3, () => ({ a: true, b: true, c: true })),
    },
    3,
  );
  assert.deepEqual(result.regressions, []);
  assert.deepEqual(result.improvements, ["b", "c"]);
  assert.ok(result.significance.pValueUp < 0.05);
  assert.equal(result.significance.enoughRepeat, true);
  assert.equal(result.verdict.decision, "adopt");
  const b = result.cases.find((c) => c.id === "b");
  close(b?.pValue ?? 0, 1 / 20);
  assert.deepEqual(b?.old.outcomes, { solved: 0, escalated: 3, aborted: 0 });
});

test("差が出る（回帰）：旧では合い、新では合わない回が増えた事例があれば採用しない方がよい", () => {
  const result = compare(
    {
      old: rounds("old", 3, () => ({ a: true, b: false, c: true })),
      // 新は b を直したが、a が 1 回合わなくなった
      new: rounds("new", 3, (round) => ({ a: round !== 2, b: true, c: true })),
    },
    3,
  );
  assert.deepEqual(result.regressions, ["a"]);
  assert.deepEqual(result.improvements, ["b"]);
  assert.equal(result.verdict.decision, "reject");
  assert.match(result.verdict.reasons[0] ?? "", /回帰があります.*a/);
  const table = formatCompareTable(result);
  assert.match(table, /判定: \*\*採用しない方がよい\*\*/);
  assert.match(
    table,
    /- a（事例 a）: 旧 3\/3（100%） → 新 2\/3（67%）（p = 0\.500。偶然の範囲かもしれない）/,
  );
  assert.match(table, /\| b \| solved \| 0\/3（0%） \| 3\/3（100%） \| 改善 \| 0\.050 \|/);
  assert.match(table, /旧→新、新→旧、旧→新/);
});

test("点数が上がっても、回数が足りないか偶然の範囲なら決められない", () => {
  const once = compare(
    {
      old: rounds("old", 1, () => ({ a: true, b: false })),
      new: rounds("new", 1, () => ({ a: true, b: true })),
    },
    1,
  );
  assert.equal(once.significance.enoughRepeat, false);
  assert.equal(once.verdict.decision, "inconclusive");
  assert.match(once.verdict.reasons[0] ?? "", /3 回以上動かしていない/);

  const noisy = compare(
    {
      old: rounds("old", 3, (round) => ({ a: true, b: round !== 1 })),
      new: rounds("new", 3, () => ({ a: true, b: true })),
    },
    3,
  );
  assert.equal(noisy.verdict.decision, "inconclusive");
  assert.match(noisy.verdict.reasons[0] ?? "", /偶然の範囲かもしれない/);
});

test("判定：回帰がなくても点数が下がれば採用しない。途中で止まった回は注意として書く", () => {
  const side = (matched: number, aborted = 0) => ({
    matched,
    runs: 6,
    rate: matched / 6,
    aborted,
    meanCostUsd: 0,
  });
  const down = decide({
    old: side(6),
    new: side(5, 1),
    regressions: [],
    pValueUp: 1,
    pValueDown: 0.5,
    enoughRepeat: true,
  });
  assert.equal(down.decision, "reject");
  assert.match(down.reasons.join("\n"), /新の点数が旧より低い/);
  assert.match(down.reasons.join("\n"), /途中で止まった回があります（旧 0 回・新 1 回）/);
});

test("比べている間に評価セットの事例が変わったら比べない", () => {
  assert.throws(
    () =>
      compare(
        {
          old: [evalResult("old", 1, { a: true })],
          new: [evalResult("new", 1, { a: true, b: true })],
        },
        1,
      ),
    /評価セットが変わりました/,
  );
});

test("採点の結果が、用意したハーネスで動いたかを確かめる", () => {
  const harness: PreparedHarness = {
    ref: "main",
    commit: commitOf.old,
    dir: `/h/${commitOf.old}`,
    entry: `/h/${commitOf.old}/packages/cli/src/okloom.ts`,
    pluginDir: `/h/${commitOf.old}/plugin`,
    okloomVersion: "0.0.0",
    reused: false,
  };
  const ok = evalResult("old", 1, { a: true });
  assert.deepEqual(harnessMismatches(ok, harness), []);
  const wrong = {
    ...ok,
    harness: {
      ...ok.harness,
      source: "checkout" as const,
      commit: "9".repeat(40),
      pluginDir: null,
    },
  };
  assert.deepEqual(harnessMismatches(wrong, harness), [
    "ハーネスの場所が checkout",
    `ハーネスのコミットが ${"9".repeat(40)}`,
    "プラグインが 入っているもの",
  ]);
});

test("比べられる採点の結果は版 3 以上", () => {
  const dir = join(root, "r");
  mkdirSync(dir);
  const result = evalResult("old", 1, { a: true });
  writeFileSync(join(dir, EVAL_RESULT_FILE), JSON.stringify(result));
  assert.deepEqual(readComparableEvalResult(dir), result);
  writeFileSync(join(dir, EVAL_RESULT_FILE), JSON.stringify({ ...result, version: 2 }));
  assert.throws(() => readComparableEvalResult(dir), /版 3 以上/);
  assert.throws(() => readComparableEvalResult(join(root, "none")), /がありません/);
});

test("終わった回の見分け：result.json が読めれば終わった回、ない・書きかけ・形が違えば途中で止まった回", () => {
  const compareDir = join(root, "compare");
  const dir = roundDirOf(compareDir, "new", 2);
  assert.equal(dir, join(compareDir, "new", "round-2"));
  // まだ始めていない
  assert.equal(finishedRound(dir), undefined);
  mkdirSync(dir, { recursive: true });
  // 始めたが result.json を書く前に止まった
  assert.equal(finishedRound(dir), undefined);
  const result = evalResult("new", 2, { a: true });
  const json = JSON.stringify(result);
  // 書いている途中で止まった
  writeFileSync(join(dir, EVAL_RESULT_FILE), json.slice(0, json.length / 2));
  assert.equal(finishedRound(dir), undefined);
  // 形が違う
  writeFileSync(join(dir, EVAL_RESULT_FILE), JSON.stringify({ ...result, runs: undefined }));
  assert.equal(finishedRound(dir), undefined);
  writeFileSync(join(dir, EVAL_RESULT_FILE), json);
  assert.deepEqual(finishedRound(dir), result);
});

test("比較の計画：形を確かめ、順番が回数から決まるものと違えば続けない", () => {
  const plan = {
    version: 1,
    compareId: "c1",
    repoRoot: "/repo",
    projectDir: "app",
    harnessRepo: "/okloom",
    old: { ref: "main", commit: "1".repeat(40) },
    new: { ref: "topic", commit: "2".repeat(40) },
    cases: ["a"],
    repeat: 3,
    order: orderOf(3),
    startedAt: "2026-12-12T00:00:00.000Z",
  };
  // 版 1 の計画（パックの比較の前）は、ハーネスの比較として読む
  assert.deepEqual(parseComparePlan(plan), { ...plan, pack: null });
  const packPlan = {
    ...plan,
    version: 2,
    pack: {
      name: "acme",
      repo: "/packs/acme",
      old: null,
      new: { ref: "v2.0.0", commit: "3".repeat(40), version: "2.0.0" },
    },
  };
  assert.deepEqual(parseComparePlan(packPlan), packPlan);
  assert.throws(
    () => parseComparePlan({ ...packPlan, pack: { ...packPlan.pack, new: null } }),
    /pack の形が違う/,
  );
  assert.throws(() => parseComparePlan({ ...plan, order: orderOf(2) }), /order が回数から/);
  assert.throws(
    () => parseComparePlan({ ...plan, order: [["new", "old"], ...orderOf(3).slice(1)] }),
    /order が回数から/,
  );
  assert.throws(() => parseComparePlan({ ...plan, version: 3 }), /版が 3/);
  assert.throws(() => parseComparePlan({ ...plan, new: { ref: "topic" } }), /new がない/);
  assert.throws(() => parseComparePlan(null), /オブジェクトではありません/);

  const dir = join(root, "plan");
  assert.throws(() => readComparePlan(dir), /がありません/);
  mkdirSync(dir);
  writeFileSync(join(dir, "plan.json"), "{");
  assert.throws(() => readComparePlan(dir), /を読めません/);
  writeFileSync(join(dir, "plan.json"), JSON.stringify(plan));
  assert.deepEqual(readComparePlan(dir), { ...plan, pack: null });
});

test("評価役の理由の文の照らし合わせを、新旧・事例ごとに数えて並べる。判定には使わない（M4 #151）", () => {
  const omitted = { attempt: 1, status: "omitted" as const, paths: ["e2e/a.spec.ts"] };
  const mentioned = { ...omitted, status: "mentioned" as const };
  const withChecks = (result: EvalResult, checks: readonly ReasonCheck[]): EvalResult => ({
    ...result,
    runs: result.runs.map((run) => (run.caseId === "a" ? { ...run, reasonChecks: checks } : run)),
  });
  const result = compare(
    {
      old: rounds("old", 3, () => ({ a: true, b: true })).map((r, i) =>
        withChecks(r, [i === 0 ? mentioned : omitted]),
      ),
      new: rounds("new", 3, () => ({ a: true, b: true })).map((r, i) =>
        withChecks(r, [i === 0 ? omitted : mentioned]),
      ),
    },
    3,
  );
  assert.deepEqual(result.old.reasonChecks, { checked: 3, omitted: 2 });
  assert.deepEqual(result.new.reasonChecks, { checked: 3, omitted: 1 });
  const caseA = result.cases.find((c) => c.id === "a");
  assert.deepEqual(caseA?.old.reasonChecks, { checked: 3, omitted: 2 });
  assert.deepEqual(result.cases.find((c) => c.id === "b")?.new.reasonChecks, {
    checked: 0,
    omitted: 0,
  });
  assert.equal(result.verdict.decision, "inconclusive");
  const table = formatCompareTable(result);
  assert.match(table, /\| a \| 2\/3 \| 1\/3 \|/);
  assert.match(table, /\| 全体 \| 2\/3 \| 1\/3 \|/);
  assert.doesNotMatch(table, /\| b \| 0\/0/);
  assert.match(table, /一部しか拾えない/);
  assert.match(
    formatCompareTable(
      compare(
        { old: rounds("old", 1, () => ({ a: true })), new: rounds("new", 1, () => ({ a: true })) },
        1,
      ),
    ),
    /E2E のテストを変えて評価役が判定した試行はありません/,
  );
});

test("理由の文の照らし合わせは、採点したハーネスによらず実行記録から数え直す", () => {
  const result = evalResult("old", 1, { a: true });
  const stale = {
    ...result,
    runs: result.runs.map((run) => ({
      ...run,
      runDir: join(root, "no-run"),
      reasonChecks: [{ attempt: 1, status: "omitted" as const, paths: ["x"] }],
    })),
  };
  assert.deepEqual(
    withReasonChecks(stale).runs.map((run) => run.reasonChecks),
    [[]],
  );
});

test("構成と effort を、新旧・事例ごとに組み合わせの数で並べる。記録のない実行は「記録なし」（M5 #165）", () => {
  const high = fixedStrategy({ worker: "high", evaluator: null });
  const withStrategy = (result: EvalResult): EvalResult => ({
    ...result,
    runs: result.runs.map((run) => ({ ...run, strategy: run.caseId === "a" ? high : null })),
  });
  const result = compare(
    {
      old: rounds("old", 2, () => ({ a: true, b: true })),
      new: rounds("new", 2, () => ({ a: true, b: true })).map(withStrategy),
    },
    2,
  );
  assert.deepEqual(result.old.strategies, [{ strategy: "記録なし", runs: 4 }]);
  assert.deepEqual(result.new.strategies, [
    { strategy: "single・作業役 high（設定）・評価役 既定", runs: 2 },
    { strategy: "記録なし", runs: 2 },
  ]);
  const caseA = result.cases.find((c) => c.id === "a");
  assert.deepEqual(caseA?.new.strategies, [
    { strategy: "single・作業役 high（設定）・評価役 既定", runs: 2 },
  ]);
  const table = formatCompareTable(result);
  assert.match(table, /## 構成と effort（実行の数。判定には使わない）/);
  assert.match(table, /\| a \| 記録なし ×2 \| single・作業役 high（設定）・評価役 既定 ×2 \|/);
  assert.match(
    table,
    /\| 全体 \| 記録なし ×4 \| single・作業役 high（設定）・評価役 既定 ×2、記録なし ×2 \|/,
  );
});

test("選び方の規則が違う新旧：effort ごとの点数・費用・時間と、選んだ effort が新旧で違った事例を並べる。判定は変えない（M5 #169）", () => {
  const plain = fixedStrategy({ worker: null, evaluator: null });
  // 新のセレクタだけが、事例 a を大きいとみなして high に上げた
  const raised = chooseStrategy({
    config: {
      effort: { worker: null, evaluator: null },
      profile: "agile",
      approval: null,
      budget: { maxCostUsd: 5, maxMinutes: 60 },
    },
    issue: {
      body: "",
      done: Array.from({ length: 9 }, (_, i) => `- 条件 ${i + 1}`).join("\n"),
      labels: [],
      incident: null,
    },
    history: null,
  });
  const withStrategy =
    (side: Side) =>
    (result: EvalResult): EvalResult => ({
      ...result,
      runs: result.runs.map((run) => ({
        ...run,
        strategy: side === "new" && run.caseId === "a" ? raised : plain,
        costUsd: side === "new" && run.caseId === "a" ? 3 : run.costUsd,
      })),
    });
  const result = compare(
    {
      old: rounds("old", 3, () => ({ a: false, b: true })).map(withStrategy("old")),
      new: rounds("new", 3, () => ({ a: true, b: true })).map(withStrategy("new")),
    },
    3,
  );
  assert.equal(result.version, 5);
  assert.deepEqual(result.strategyChanges, ["a"]);
  const highKey = "single・作業役 high（セレクタ）・評価役 high（セレクタ）";
  const plainKey = "single・作業役 既定・評価役 既定";
  assert.deepEqual(
    result.old.byStrategy.map((g) => [g.strategy, g.matched, g.runs, g.costUsd]),
    [[plainKey, 3, 6, 6]],
  );
  assert.deepEqual(
    result.new.byStrategy.map((g) => [g.strategy, g.matched, g.runs, g.costUsd, g.meanCostUsd]),
    [
      [highKey, 3, 3, 9, 3],
      [plainKey, 3, 3, 3, 1],
    ],
  );
  assert.deepEqual(
    result.new.byStrategy.map((g) => g.cases.map((c) => c.id)),
    [["a"], ["b"]],
  );
  // 判定は点数と回帰だけで決める（effort の違いは使わない）
  const withoutStrategies = compare(
    {
      old: rounds("old", 3, () => ({ a: false, b: true })),
      new: rounds("new", 3, () => ({ a: true, b: true })),
    },
    3,
  );
  assert.equal(result.verdict.decision, withoutStrategies.verdict.decision);
  const table = formatCompareTable(result);
  assert.match(table, /## 選んだ構成と effort が新旧で違った事例（判定には使わない）/);
  assert.match(
    table,
    /\| a \| single・作業役 既定・評価役 既定 ×3 \| single・作業役 high（セレクタ）・評価役 high（セレクタ） ×3 \| 0\/3（0%） \| 3\/3（100%） \| \$1\.00 \| \$3\.00 \| 1 分 \| 1 分 \|/,
  );
  assert.doesNotMatch(
    table,
    /\| b \| single・作業役 既定・評価役 既定 ×3 \| single・作業役 既定・評価役 既定 ×3 \| 3\/3/,
  );
  assert.match(table, /## 構成と effort ごと（旧。判定には使わない）/);
  assert.match(
    table,
    /## 構成と effort ごと（新。判定には使わない）\n\n\| 構成と effort \|[^\n]*\n\|[^\n]*\n\| single・作業役 high（セレクタ）・評価役 high（セレクタ） \| 3\/3（100%） \| \$9\.00 \| \$3\.00 \| 1 分 \| 1\.0 \|/,
  );

  // 選んだ effort が同じなら「なし」
  const same = compare(
    {
      old: rounds("old", 1, () => ({ a: true })).map(withStrategy("old")),
      new: rounds("new", 1, () => ({ a: true })).map(withStrategy("old")),
    },
    1,
  );
  assert.deepEqual(same.strategyChanges, []);
  assert.match(
    formatCompareTable(same),
    /## 選んだ構成と effort が新旧で違った事例（判定には使わない）\n\nなし\n/,
  );
});

test("構成と effort は、採点したハーネスによらず実行記録（run.json）から読み直す（M5 #165）", () => {
  const base = TRIAL_FAILURE_CASES[0]?.run;
  assert.ok(base);
  const strategy = fixedStrategy({ worker: null, evaluator: "max" });
  const withDir = join(root, "strategy-run");
  mkdirSync(withDir, { recursive: true });
  writeRunRecord(withDir, { ...base, strategy });
  const oldDir = join(root, "strategy-old-run");
  mkdirSync(oldDir, { recursive: true });
  const { strategy: _, ...old } = { ...base, strategy: null };
  writeFileSync(join(oldDir, "run.json"), JSON.stringify(old));
  assert.deepEqual(readRunStrategy(join(withDir, "run.json")), strategy);
  assert.equal(readRunStrategy(join(oldDir, "run.json")), null);
  assert.equal(readRunStrategy(join(root, "no-run", "run.json")), null);
  assert.equal(readRunStrategy(null), null);

  const result = evalResult("new", 1, { a: true, b: true });
  const stale = {
    ...result,
    runs: result.runs.map((run) => ({
      ...run,
      runRecord: join(run.caseId === "a" ? withDir : oldDir, "run.json"),
      strategy: fixedStrategy({ worker: "low", evaluator: "low" }),
    })),
  };
  assert.deepEqual(
    withStrategies(stale).runs.map((run) => run.strategy),
    [strategy, null],
  );
});

test("採点のサンドボックスが新旧で違った事例を示す。同じなら示さない（#383）", () => {
  const record = (outside: boolean): NonNullable<EvalResult["runs"][number]["gradingSandbox"]> => ({
    mode: "enforce",
    status: "active",
    platform: "linux",
    reason: null,
    network: [],
    writable: [],
    commands: [
      {
        stage: "check",
        command: "npm test",
        status: outside ? "outside" : "sandboxed",
        reason: null,
        denied: [],
      },
    ],
    observedHosts: [],
    unverified: [],
  });
  const graded =
    (outside: boolean | null) =>
    (result: EvalResult): EvalResult => ({
      ...result,
      runs: result.runs.map((run) =>
        outside === null ? run : { ...run, gradingSandbox: record(outside) },
      ),
    });
  const tableOf = (old: boolean | null, next: boolean | null): string =>
    formatCompareTable(
      compare(
        {
          old: rounds("old", 1, () => ({ a: true })).map(graded(old)),
          new: rounds("new", 1, () => ({ a: true })).map(graded(next)),
        },
        1,
      ),
    );
  assert.match(tableOf(true, false), /\| a \| enforce：check は外 \| enforce：中 \|/);
  assert.match(
    tableOf(null, false),
    /\| a \| 記録なし（off か、記録を足す前の版） \| enforce：中 \|/,
  );
  assert.doesNotMatch(tableOf(false, false), /採点のサンドボックス/);
  assert.doesNotMatch(tableOf(null, null), /採点のサンドボックス/);
});
