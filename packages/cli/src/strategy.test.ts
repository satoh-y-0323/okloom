import assert from "node:assert/strict";
import { test } from "node:test";
import { chooseStrategy, countStrategies, effortOption, formatStrategy } from "./strategy.ts";

test("設定で effort を固定していなければ、どちらの役も claude の既定にし、構成は single", () => {
  const strategy = chooseStrategy({ effort: { worker: null, evaluator: null } });
  assert.deepEqual(
    { ...strategy, reason: "" },
    {
      structure: "single",
      worker: { effort: null, source: "default" },
      evaluator: { effort: null, source: "default" },
      reason: "",
    },
  );
  assert.match(strategy.reason, /構成は single/);
  assert.match(strategy.reason, /作業役の effort は設定で固定していないので claude の既定/);
  assert.deepEqual(effortOption(strategy.worker), {});
  assert.equal(formatStrategy(strategy), "single・作業役 既定・評価役 既定");
});

test("設定で固定した役は、その値を設定から選んだものとして残す", () => {
  const strategy = chooseStrategy({ effort: { worker: "high", evaluator: null } });
  assert.deepEqual(strategy.worker, { effort: "high", source: "config" });
  assert.deepEqual(strategy.evaluator, { effort: null, source: "default" });
  assert.match(strategy.reason, /作業役の effort は設定（effort\.worker）で high に固定/);
  assert.match(strategy.reason, /評価役の effort は設定で固定していないので claude の既定/);
  assert.deepEqual(effortOption(strategy.worker), { effort: "high" });
  assert.deepEqual(effortOption(strategy.evaluator), {});
  assert.equal(formatStrategy(strategy), "single・作業役 high（設定）・評価役 既定");
});

test("構成と effort を組み合わせごとに数える。記録のない実行は「記録なし」", () => {
  const fixed = chooseStrategy({ effort: { worker: "low", evaluator: "low" } });
  const none = chooseStrategy({ effort: { worker: null, evaluator: null } });
  assert.deepEqual(countStrategies([fixed, none, fixed, null, undefined]), [
    { strategy: "single・作業役 low（設定）・評価役 low（設定）", runs: 2 },
    { strategy: "single・作業役 既定・評価役 既定", runs: 1 },
    { strategy: "記録なし", runs: 2 },
  ]);
  assert.deepEqual(countStrategies([]), []);
});
