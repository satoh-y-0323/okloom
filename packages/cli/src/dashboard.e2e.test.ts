/**
 * ビルドした CLI の `okloom dashboard` を、`okloom run` が本当に書いた実行記録と、偽の gh の Issue・PR で動かす
 * （docs/decisions.md「#349」）。alice と bob が 1 つの clone で Issue を進め、チームのページと JSON に、待っているもの・
 * 結末・詰まっている Issue・費用・人ごとの手がかりが出ること、ホスト名・手元のパスが出ないこと、記録と置き場所を
 * 書き換えないことを確かめる。続けて同じ実行記録で、`--out`・期間（`--since`）・置き場所を読めないときを確かめる。
 * 失敗の場面は dashboard-out.e2e.test.ts で確かめる。本物の GitHub と claude には触れない
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TeamDashboard } from "./dashboard.ts";
import { readRunRecords, runsDirOf } from "./records.ts";
import type { FakeRun } from "./testing/fake-claude.ts";
import {
  evaluator,
  git,
  issueOf,
  scenario,
  user,
  userStatusBefore,
  workDir,
  worker,
} from "./testing/run-e2e-fixture.ts";

const TITLE = `<script>alert("x")</script> を直す`;
/** コミットせずに終わる作業役。検証の前に人に回る */
const idle: FakeRun = {
  expect: { agent: "okloom:worker" },
  result: "変えるところがありません",
  costUsd: 0.5,
};

test("okloom dashboard：実行記録と置き場所から、チームのページと同じ数の JSON を書く。--out の場所に書き、期間と、置き場所を読めないことに従う", () => {
  const s = scenario(
    "dashboard",
    [issueOf(1, TITLE, ["okloom", "example:app", "security"])],
    // Issue 1：1 回目は check で落ち、2 回目で合格する。security のラベルで人に回る
    [worker("broken"), worker("ok"), evaluator(true), idle, idle, worker("ok"), evaluator(true)],
    { viewer: "alice" },
  );
  const first = s.run();
  assert.equal(first.status, 0, first.detail);

  // Issue 3（2 は PR の番号）：bob が 2 回続けて人に回す
  s.setState((state) => {
    state.viewer = "bob";
    state.issues.push(issueOf(3, "二つ目"));
  });
  const second = s.run();
  assert.equal(second.status, 1, second.detail);
  const runsDir = runsDirOf(user);
  const secondId = readRunRecords(runsDir).runs.at(-1)?.run.runId ?? "";
  const third = s.cli("retry", secondId);
  assert.equal(third.status, 1, third.detail);

  const { runs, skipped } = readRunRecords(runsDir);
  assert.deepEqual(skipped, []);
  assert.equal(runs.length, 3);
  // 動かした Okloom の版が残り、場所のパスは残らない（#349）
  for (const { run } of runs) {
    assert.equal(run.harness?.source, "checkout");
    assert.match(run.harness?.commit ?? "", /^[0-9a-f]{40}$/);
    assert.deepEqual(Object.keys(run.harness ?? {}).sort(), [
      "commit",
      "dirty",
      "okloomVersion",
      "source",
    ]);
  }

  const recordsBefore = runs.map(({ dir }) => readFileSync(join(dir, "run.json"), "utf8"));
  // views は偽の gh が PR を読んだ回数（読むだけでも増える）
  const forgeState = () => {
    const state = s.state();
    return { ...state, pullRequests: state.pullRequests?.map((pr) => ({ ...pr, views: 0 })) };
  };
  const stateBefore = forgeState();
  const made = s.cli("dashboard");
  assert.equal(made.status, 0, made.detail);
  const dir = join(runsDir, "..", "dashboard");
  const page = readFileSync(join(dir, "team.html"), "utf8");
  const data = readFileSync(join(dir, "team.json"), "utf8");
  const d = JSON.parse(data) as TeamDashboard;

  assert.equal(d.version, 2);
  assert.equal(d.waiting.complete, true, made.detail);
  assert.deepEqual(
    d.waiting.items.map((w) => [w.kind, w.labels]).sort(),
    [
      ["issue", ["okloom:needs-human"]],
      ["pull_request", ["okloom:needs-review"]],
    ],
    made.detail,
  );
  assert.ok(d.waiting.items.every((w) => w.waitSeconds !== null));
  assert.equal(d.outcomes.runs, 3);
  assert.equal(d.outcomes.issues, 2);
  assert.equal(d.outcomes.byOutcome.escalated, 2);
  // 作業役 0.5 × 2 ＋ 評価役 0.25 と、作業役 0.5 × 2
  assert.equal(d.outcomes.costUsd.total, 2.25);
  assert.deepEqual(
    d.stuck.items.map((i) => [i.number, i.consecutiveFailures, i.lastCause]),
    [[3, 2, "worker.no_changes"]],
  );
  assert.deepEqual(
    d.people.map((p) => [
      p.login,
      p.runs,
      p.environmentRuns,
      p.causes.map((c) => [c.id, c.runs]),
      p.handOffs.map((c) => [c.id, c.runs]),
      p.stalled.map((w) => w.kind),
      p.firstAttemptPasses,
    ]),
    [
      ["alice", 1, 0, [["gate.check", 1]], [["issue_label", 1]], ["pull_request"], []],
      ["bob", 2, 0, [["worker.no_changes", 2]], [["worker.no_changes", 2]], ["issue"], []],
    ],
  );

  const text = page.replace(/<[^>]*>/g, "");
  assert.match(text, /check（型・lint・テスト）が落ちた検証ゲート ①1 件中 1 件/);
  assert.match(text, /人の評価には使わないでください/);
  assert.match(page, /&lt;script&gt;alert\(&quot;x&quot;\)/);
  assert.doesNotMatch(page, /<script/i);
  assert.doesNotMatch(data, /script|二つ目/);
  // ホスト名と手元のパスは、ページにも JSON にも出ない
  const secrets = [hostname(), workDir, workDir.replaceAll("\\", "/"), "launchedBy", "projectDir"];
  for (const text of [page, data]) {
    for (const secret of secrets) assert.ok(!text.includes(secret), secret);
  }
  assert.ok(!data.includes(`"${userInfo().username}"`));

  // 読むだけ：実行記録・置き場所の状態・利用者の作業ツリーは変わらない
  assert.deepEqual(
    runs.map(({ dir: d2 }) => readFileSync(join(d2, "run.json"), "utf8")),
    recordsBefore,
  );
  assert.deepEqual(forgeState(), stateBefore);
  assert.equal(git(["status", "--porcelain"], user), userStatusBefore);

  // --out と期間：これから先の期間に実行はないが、待っているものは出る
  const out = join(workDir, "ページ 置き場");
  const future = s.cli("dashboard", "--since", "2999-01-01", "--out", out);
  assert.equal(future.status, 0, future.detail);
  const later = JSON.parse(readFileSync(join(out, "team.json"), "utf8")) as TeamDashboard;
  assert.equal(later.outcomes.issues, 0, future.detail);
  assert.equal(later.waiting.items.length, 2, future.detail);

  // 置き場所を読めなくても、PR のない（人に回った）実行も含めて、手元の記録の費用をすべて足す。
  // 足りないことを、標準エラーとページに示す
  const offline = scenario("dashboard-offline", [], [], {}, "app", {
    OKLOOM_GH: join(workDir, "no-such-gh"),
  }).cli("dashboard", "--out", out);
  assert.equal(offline.status, 0, offline.detail);
  assert.match(offline.stderr, /を読めません/, offline.detail);
  const partial = JSON.parse(readFileSync(join(out, "team.json"), "utf8")) as TeamDashboard;
  assert.equal(partial.waiting.complete, false);
  assert.equal(partial.outcomes.costUsd.total, 2.25);
  assert.equal(partial.outcomes.byOutcome.unknown, 1);
  assert.equal(partial.outcomes.byOutcome.escalated, 1);
  assert.match(
    readFileSync(join(out, "team.html"), "utf8"),
    /読めなかったものがあり/,
    offline.detail,
  );
});
