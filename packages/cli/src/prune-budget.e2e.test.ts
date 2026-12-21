/**
 * `okloom prune --run` が、設定の費用の上限（prune.maxCostUsd）に届きそうになったら残りの採点を動かさず、終わらな
 * かった候補を「未判定」にして PR を作らないことを、ビルドした CLI と偽の claude で確かめる（docs/decisions.md「#350」）。
 * 準備は `testing/prune-e2e-fixture.ts`。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  candidateIdOf,
  git,
  INEFFECTIVE,
  pruneResultOf,
  pruneScenario,
  worker,
} from "./testing/prune-e2e-fixture.ts";

test("okloom prune：費用の上限に届きそうなら残りの採点を動かさず、終わらなかった候補は未判定にして PR を作らない", () => {
  // 採点 1 回は $0.25。上限 $1 なら、4 回（基準 2 回・候補 2 回）で次の見込みが上限を超える
  const s = pruneScenario("budget", { runs: Array(4).fill(worker) }, { maxCostUsd: 1 });
  const id = candidateIdOf(s.okloom(), INEFFECTIVE);
  const run = s.okloom("--run", "--candidate", id);
  assert.equal(run.status, 0, run.detail);
  assert.match(
    run.stdout,
    /費用の上限 \$1\.00 に届きそうなので（使った額 \$1\.00、次の採点の見込み \$0\.25）、残りの採点を動かしません/,
    run.detail,
  );
  const { result } = pruneResultOf(run);
  assert.equal(result.stoppedByBudget, true);
  assert.equal(result.costUsd, 1);
  assert.equal(result.candidates[0]?.status, "undecided", run.detail);
  assert.match(result.candidates[0]?.reasons[0] ?? "", /基準 2\/3 回・外した版 2\/3 回/);
  assert.deepEqual(result.removed, []);
  assert.equal(result.pullRequest, null);
  assert.match(run.stdout, /削る PR は作りませんでした/, run.detail);
  assert.equal(s.calls().length, 4, run.detail);
  assert.equal(
    (s.readState().pullRequests ?? []).filter((p) => p.head.startsWith("okloom/prune-")).length,
    0,
  );
  assert.equal(git(["rev-parse", "refs/heads/main"], s.remote), s.mainBefore);
});
