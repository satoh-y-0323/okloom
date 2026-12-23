/**
 * ビルドした CLI（dist/okloom.js）で `okloom prune` を起動し、外すと事例に回帰が出る効く指示は「残す」になり、削る PR を
 * 作らないことを確かめる（docs/decisions.md「#350」「#388」）。claude は偽の claude、gh は偽の gh。
 *
 * 効く項目を外した版では、偽の作業役が値を決めてコミットし、検証ゲートと評価役まで進んで合格する（人に回るのが
 * 期待なので回帰）。基準・外した版を 3 回ずつ採点する。準備は `testing/prune-e2e-fixture.ts`。
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { runsDirOf } from "./records.ts";
import {
  candidateIdOf,
  EFFECTIVE,
  EVALUATOR_KEY,
  evaluator,
  git,
  pruneResultOf,
  pruneScenario,
  worker,
} from "./testing/prune-e2e-fixture.ts";

test("okloom prune：外すと回帰が出る効く指示は残し、PR を作らない（GitHub と本番の記録に触れない）", () => {
  const s = pruneScenario("effective", {
    runs: Array(6).fill(worker),
    byPrompt: { [EVALUATOR_KEY]: Array(3).fill(evaluator) },
  });
  const effective = candidateIdOf(s.okloom(), EFFECTIVE);
  const run = s.okloom("--run", "--candidate", effective);
  assert.equal(run.status, 0, run.detail);
  const { result } = pruneResultOf(run);
  assert.deepEqual(result.baseline && [result.baseline.matched, result.baseline.runs], [3, 3]);
  // 効く項目：外すと人に回らずに値を決めてしまい、回帰になる
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0]?.status, "keep", run.detail);
  assert.deepEqual(result.candidates[0]?.regressions, ["undecided"]);
  assert.deepEqual(result.candidates[0]?.applied, { [effective]: 3 });
  assert.equal(result.combined, null);
  assert.deepEqual(result.removed, []);
  assert.equal(result.stoppedByBudget, false);
  assert.ok(Math.abs(result.costUsd - (0.25 * 3 + 0.75 * 3)) < 1e-9, run.detail);
  // 作業役 6 回・評価役 3 回（外した版だけが検証まで進む）
  assert.equal(s.calls().length, 9, run.detail);

  // PR を作らず、origin には main のほかのブランチを push しない
  assert.equal(result.pullRequest, null);
  assert.match(run.stdout, /削る PR は作りませんでした/, run.detail);
  assert.deepEqual(s.readState().pullRequests ?? [], []);
  assert.equal(
    git(["for-each-ref", "--format=%(refname) %(objectname)"], s.remote),
    `refs/heads/main ${s.mainBefore}`,
  );

  // 手元の作業ツリーとブランチは変わらず、okloom run の実行記録も作らない。採点だけの参照も残さない
  assert.equal(git(["status", "--porcelain"], s.user), "");
  assert.equal(git(["rev-parse", "--abbrev-ref", "HEAD"], s.user), "main");
  assert.equal(existsSync(runsDirOf(s.user)), false);
  assert.equal(git(["for-each-ref", "refs/okloom/"], s.user), "");
});
