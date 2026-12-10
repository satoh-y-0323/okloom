import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Budget,
  exceededBy,
  formatBudgetSection,
  formatDuration,
  formatExceededHeadline,
  launchLimits,
} from "./budget.ts";

/** 時計を手で進められる予算 */
function budgetAt(maxCostUsd: number, maxMinutes: number) {
  let now = 1_000_000;
  const budget = new Budget({ maxCostUsd, maxMinutes }, now, () => now);
  return {
    budget,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

test("使った額は claude が返した値を足し、返さなかった起動は回数だけ数える", () => {
  const { budget, advance } = budgetAt(2, 10);
  budget.add(0.5);
  budget.add(null);
  budget.add(0.25);
  advance(90_000);
  assert.deepEqual(budget.status(), {
    maxCostUsd: 2,
    maxDurationMs: 600_000,
    spentUsd: 0.75,
    unknownCostRuns: 1,
    elapsedMs: 90_000,
    remainingUsd: 1.25,
    remainingMs: 510_000,
  });
});

test("起動に渡す上限は、残りの費用（セント未満を切り捨て）と、役ごとの上限と残りの時間の短いほう", () => {
  const { budget, advance } = budgetAt(5, 60);
  budget.add(1.234);
  advance(10 * 60_000);
  assert.deepEqual(launchLimits(budget.status(), 60 * 60_000), {
    maxBudgetUsd: 3.76,
    timeoutMs: 50 * 60_000,
  });
  assert.deepEqual(launchLimits(budget.status(), 30 * 60_000), {
    maxBudgetUsd: 3.76,
    timeoutMs: 30 * 60_000,
  });
  // 小数の誤差で 1 セント落とさない
  const exact = budgetAt(0.3, 1).budget;
  exact.add(0.1);
  assert.equal(launchLimits(exact.status(), 60_000).maxBudgetUsd, 0.2);
});

test("残りが 1 セント未満か 1 秒未満なら上限に達した（両方なら費用）", () => {
  const cost = budgetAt(1, 1);
  assert.equal(exceededBy(cost.budget.status()), null);
  cost.budget.add(0.995);
  assert.equal(exceededBy(cost.budget.status()), "cost");

  const time = budgetAt(1, 1);
  time.advance(59_000);
  assert.equal(exceededBy(time.budget.status()), null);
  time.advance(500);
  assert.equal(exceededBy(time.budget.status()), "time");
  // 超えても残りは 0 で止まる
  time.advance(10_000);
  assert.equal(time.budget.status().remainingMs, 0);

  const both = budgetAt(1, 1);
  both.budget.add(1.5);
  both.advance(120_000);
  assert.equal(exceededBy(both.budget.status()), "cost");
  assert.equal(both.budget.status().remainingUsd, 0);
});

test("プロンプトの節に、上限・使った額・残り・この起動の上限を書く", () => {
  const { budget, advance } = budgetAt(5, 60);
  budget.add(0.5);
  budget.add(null);
  advance(192_000);
  const status = budget.status();
  const section = formatBudgetSection(status, launchLimits(status, 30 * 60_000));
  assert.match(section, /^## 予算/);
  assert.match(
    section,
    /上限 \$5\.00、これまでに使った額 \$0\.50（費用を返さずに終わった起動が 1 回/,
  );
  assert.match(section, /残り \$4\.50。この起動は \$4\.50 を超えると止まります/);
  assert.match(
    section,
    /上限 60 分、これまでに 3 分 12 秒（検証ゲートのコマンドの時間を含む）、残り 56 分 48 秒/,
  );
  assert.match(section, /この起動は 30 分で止まります/);
});

test("人に回すときの 1 文に、達した上限と使った額と経過時間を書く", () => {
  const { budget, advance } = budgetAt(2, 30);
  budget.add(2.1);
  advance(61_000);
  assert.equal(
    formatExceededHeadline("cost", budget.status()),
    "Issue 1 件あたりの費用の上限（$2.00）に達したので、次の起動をせずに止めました。使った額は $2.10、経過時間は 1 分 1 秒です。",
  );
  assert.match(formatExceededHeadline("time", budget.status()), /時間の上限（30 分）に達した/);
});

test("時間の書き方", () => {
  assert.equal(formatDuration(0), "0 秒");
  assert.equal(formatDuration(12_999), "12 秒");
  assert.equal(formatDuration(60_000), "1 分");
  assert.equal(formatDuration(3_661_000), "61 分 1 秒");
});
