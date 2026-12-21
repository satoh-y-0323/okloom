/**
 * ビルドした CLI（dist/okloom.js）で `okloom prune` を起動し、効く指示は残り、効かない指示だけが削る PR に入ることを
 * 確かめる（docs/decisions.md「#350」）。claude は偽の claude、gh は偽の gh で、本物の GitHub と claude には触れない。
 *
 * プロジェクトの CLAUDE.md の 2 つの項目のうち、効く項目（偽の作業役の振る舞いを変える）と効かない項目を選び、
 * 基準・効く項目を外した版・効かない項目を外した版を 3 回ずつ採点する。準備は `testing/prune-e2e-fixture.ts`。
 * 採点 9 回のうち 6 回は作業役だけで終わる形にして、CLI を起動する時間を 180 秒の上限から離す（decisions.md「M7 #274」）。
 * 費用の上限で止まる場面は `prune-budget.e2e.test.ts`、ハーネスの指示は `prune-harness.e2e.test.ts`。
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { PRUNE_RESULT_FILE, prunesDirOf } from "./prune.ts";
import { runsDirOf } from "./records.ts";
import {
  candidateIdOf,
  EFFECTIVE,
  EVALUATOR_KEY,
  evaluator,
  git,
  INEFFECTIVE,
  pruneResultOf,
  pruneScenario,
  worker,
} from "./testing/prune-e2e-fixture.ts";

test("okloom prune：効く指示は残し、外しても点数が下がらない指示だけを外した PR を作る（GitHub と本番の記録に触れない）", () => {
  const s = pruneScenario("effective", {
    runs: Array(9).fill(worker),
    byPrompt: { [EVALUATOR_KEY]: Array(3).fill(evaluator) },
  });

  // 計画：候補を ID 付きで並べ、選んでいなければそう言う。claude は起動せず、何も書かない
  const plan = s.okloom();
  assert.equal(plan.status, 0, plan.detail);
  const effective = candidateIdOf(plan, EFFECTIVE);
  const ineffective = candidateIdOf(plan, INEFFECTIVE);
  assert.match(plan.stdout, /プロジェクトの節 {2}app\/CLAUDE\.md {2}「## 決まり」/, plan.detail);
  assert.match(plan.stdout, /比べる候補を選んでいません/, plan.detail);
  const planned = s.okloom("--candidate", effective, "--candidate", ineffective);
  assert.equal(planned.status, 0, planned.detail);
  assert.match(
    planned.stdout,
    /採点の回数: 事例 1 件 × 各版 3 回 × （基準 1 ＋ 候補 2）= 9 回/,
    planned.detail,
  );
  // 過去の採点の記録がないので、見積もれないと理由を出し、上限だけで止める
  assert.match(
    planned.stdout,
    /見積もり: 見積もれません（このリポジトリに採点の記録（okloom eval）がありません）。費用の上限 \$50\.00 だけで止めます/,
    planned.detail,
  );
  assert.equal(s.calls().length, 0);
  assert.equal(existsSync(prunesDirOf(s.user)), false);
  // 選んでいなければ --run は動かさない
  assert.equal(s.okloom("--run").status, 1);

  // 採点して PR を作る
  const run = s.okloom("--run", "--candidate", effective, "--candidate", ineffective);
  assert.equal(run.status, 0, run.detail);
  const { file, result } = pruneResultOf(run);
  assert.equal(file, join(prunesDirOf(s.user), result.pruneId, PRUNE_RESULT_FILE));
  assert.equal(result.harness.source, "running");
  assert.deepEqual(result.baseline && [result.baseline.matched, result.baseline.runs], [3, 3]);
  const byId = new Map(result.candidates.map((c) => [c.candidate.id, c]));
  // 効く項目：外すと人に回らずに値を決めてしまい、回帰になる
  assert.equal(byId.get(effective)?.status, "keep", run.detail);
  assert.deepEqual(byId.get(effective)?.regressions, ["undecided"]);
  assert.deepEqual(byId.get(effective)?.applied, { [effective]: 3 });
  // 効かない項目：外しても同じ
  assert.equal(byId.get(ineffective)?.status, "removable", run.detail);
  assert.deepEqual(byId.get(ineffective)?.applied, { [ineffective]: 3 });
  assert.equal(result.combined, null);
  assert.deepEqual(result.removed, [ineffective]);
  assert.equal(result.stoppedByBudget, false);
  assert.ok(Math.abs(result.costUsd - (0.25 * 6 + 0.75 * 3)) < 1e-9, run.detail);
  // 作業役 9 回・評価役 3 回（効く項目を外した版だけが検証まで進む）
  assert.equal(s.calls().length, 12, run.detail);

  // 人に回す PR：needs-review を付け、効かない項目だけを外す。ベースブランチは変えない
  const pr = s.readState().pullRequests?.find((p) => p.head.startsWith("okloom/prune-"));
  assert.ok(pr, run.detail);
  assert.deepEqual(pr.labels, ["okloom:needs-review"]);
  assert.match(pr.title, /効かない指示を削る（1 件/);
  assert.match(pr.body, new RegExp(`\\| ${ineffective} \\| .* \\| 削ってよい \\|`));
  assert.match(pr.body, new RegExp(`\\| ${effective} \\| .* \\| 残す \\|`));
  assert.match(pr.body, /この回数で見分けられる悪化/);
  assert.equal(git(["rev-parse", "refs/heads/main"], s.remote), s.mainBefore);
  assert.deepEqual(
    git(["diff", "--name-only", `refs/heads/main...refs/heads/${pr.head}`], s.remote).split("\n"),
    ["app/CLAUDE.md"],
  );
  const pruned = git(["show", `refs/heads/${pr.head}:app/CLAUDE.md`], s.remote);
  assert.match(pruned, new RegExp(EFFECTIVE));
  assert.doesNotMatch(pruned, /古い道具/);

  // 手元の作業ツリーとブランチは変わらず、okloom run の実行記録も作らない。採点だけの参照も残さない
  assert.equal(git(["status", "--porcelain"], s.user), "");
  assert.equal(git(["rev-parse", "--abbrev-ref", "HEAD"], s.user), "main");
  assert.equal(existsSync(runsDirOf(s.user)), false);
  assert.equal(git(["for-each-ref", "refs/okloom/"], s.user), "");
});
