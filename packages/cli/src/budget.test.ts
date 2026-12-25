import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Budget,
  baseCompareMs,
  bashTimeoutEnv,
  commandTimeoutBudgetNotice,
  evaluatorTimeoutMs,
  exceededBy,
  formatBudgetSection,
  formatDuration,
  formatExceededHeadline,
  launchLimits,
  mergeExtraMs,
  workerTimeoutMs,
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

const MINUTE = 60_000;

test("コマンドの上限を 10 分より延ばすと、作業役は 2 回分、評価役は 1 回分だけ上限が延びる。10 分以下では変わらない（#410）", () => {
  const limits = (commandTimeoutSeconds: number) => [
    workerTimeoutMs({ commandTimeoutSeconds }) / MINUTE,
    evaluatorTimeoutMs({ commandTimeoutSeconds }) / MINUTE,
  ];
  assert.deepEqual(limits(1), [60, 30]);
  assert.deepEqual(limits(600), [60, 30]);
  assert.deepEqual(limits(1200), [80, 40]);
  assert.deepEqual(limits(3600), [160, 80]);
});

test("自動マージの上限に足すのは、延ばした分 × コマンドの数 × 検証ゲートの 2 回分（#410）", () => {
  const config = {
    setup: ["setup"],
    check: { commands: ["lint", "test"] },
    e2e: {
      commands: ["e2e"],
      evidence: [],
      tests: [],
      platforms: { android: { commands: ["android-1", "android-2"] } },
    },
  };
  assert.equal(mergeExtraMs({ ...config, commandTimeoutSeconds: 600 }), 0);
  assert.equal(mergeExtraMs({ ...config, commandTimeoutSeconds: 660 }), 3 * 6 * MINUTE);
});

test("ベースのコミットと比べる時間は、残りから評価役の分を除いたもの。残りが少なければ半分まで（#446）", () => {
  const compare = (minutes: number, commandTimeoutSeconds = 600) =>
    baseCompareMs({ remainingMs: minutes * MINUTE }, { commandTimeoutSeconds });
  assert.equal(compare(100), 70 * MINUTE);
  assert.equal(compare(100, 1200), 60 * MINUTE);
  assert.equal(compare(40), 20 * MINUTE);
  assert.equal(compare(0), 0);
});

test("作業役と評価役の Bash の上限は、延ばしたときだけ渡し、利用者のもっと長い値はそのままにする（#410）", () => {
  const long = { commandTimeoutSeconds: 1200 };
  assert.deepEqual(bashTimeoutEnv({ commandTimeoutSeconds: 600 }, {}), {});
  assert.deepEqual(bashTimeoutEnv(long, {}), { BASH_MAX_TIMEOUT_MS: "1200000" });
  assert.deepEqual(bashTimeoutEnv(long, { BASH_MAX_TIMEOUT_MS: "900000" }), {
    BASH_MAX_TIMEOUT_MS: "1200000",
  });
  assert.deepEqual(bashTimeoutEnv(long, { BASH_MAX_TIMEOUT_MS: "x" }), {
    BASH_MAX_TIMEOUT_MS: "1200000",
  });
  assert.deepEqual(bashTimeoutEnv(long, { BASH_MAX_TIMEOUT_MS: "3600000" }), {});
});

test("延ばした作業役の上限が Issue 1 件の時間の上限を超えるときだけ、budget.maxMinutes の見直しを知らせる（#410）", () => {
  const notice = (commandTimeoutSeconds: number, maxMinutes: number) =>
    commandTimeoutBudgetNotice({ commandTimeoutSeconds, budget: { maxCostUsd: 5, maxMinutes } });
  // 延ばしていなければ、予算が短くても何も言わない（いままでどおり）
  assert.equal(notice(600, 10), null);
  assert.equal(notice(1200, 80), null);
  assert.match(notice(1200, 79) ?? "", /1200 秒.*79 分.*80 分.*budget\.maxMinutes も見直して/);
});

test("プロンプトの予算の節に、延ばしたコマンドの上限を書く。既定なら書かない（#410）", () => {
  const status = budgetAt(5, 120).budget.status();
  const limits = launchLimits(status, 80 * MINUTE);
  assert.equal(formatBudgetSection(status, limits, 600), formatBudgetSection(status, limits));
  assert.match(formatBudgetSection(status, limits, 1200), /1200 秒/);
});
