/**
 * `okloom run` の自動マージ（merge.ts）の E2E のうち、マージの順番と、マージの途中と後の失敗：マージ後の不合格・同時に動く 2 つの okloom run・自動マージの途中の失敗。
 * 順番を待つことは merge-clone-change.e2e.test.ts にもある。共通の準備は testing/merge-e2e-fixture.ts にある。
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import {
  describeMerge,
  evaluator,
  fixture,
  git,
  issueOf,
  runAsync,
  runOf,
  runSync,
  worker,
} from "./testing/merge-e2e-fixture.ts";
import { waitUntil } from "./testing/wait.ts";

test("マージ後の不合格：マージの直前に入ったほかの変更と合わせて落ちたら、自動ではリバートせず Issue を作って知らせる", () => {
  const f = fixture("after-merge-failed");
  // ほかの clone のマージが、Okloom の確認（ベースが進んでいないこと）とマージの間に入る
  const race = f.sideCommit({ "app/src/rules.txt": "no-ok\n" });
  git(["push", "--quiet", "origin", "HEAD:refs/race/main"], f.side);
  f.gh([issueOf(10)]);
  writeFileSync(f.ghState, JSON.stringify({ ...f.state(), raceBeforeMerge: race }));
  const result = runSync(f, "app", [worker("ok"), evaluator]);
  assert.equal(result.status, 1, result.detail);
  assert.match(result.stdout, /PR をマージしました/, result.detail);
  assert.match(
    result.stderr,
    /マージ後のベースブランチ（main、[0-9a-f]{7}）の検証ゲートで落ちました。Issue を作りました: (\S+)/,
    result.detail,
  );

  // main はリバートしない（両方の変更が入ったまま）
  const main = f.remoteMain();
  assert.equal(git(["rev-parse", `${main}^`], f.remote), race);
  assert.equal(git(["show", `${main}:app/src/value.txt`], f.remote), "ok");

  // Issue：タスクの見出しで、落ちた理由を載せ、人に回すラベルを付ける（Okloom は取り込まない）
  const created = f.state().issues.find((i) => i.number !== 10);
  assert.ok(created);
  assert.equal(
    created.title,
    `main が、Okloom の自動マージの後の検証で落ちました（${main.slice(0, 7)}）`,
  );
  assert.deepEqual(created.labels, ["okloom:needs-human"]);
  assert.match(
    created.body,
    /^## ゴール\n[\s\S]*\n## 理由\n[\s\S]*check: ok is not allowed[\s\S]*\n## 完了条件\n/,
  );
  assert.match(created.body, new RegExp(`リバートする|${main}`));

  const run = runOf(f, 10);
  assert.equal(run.status, "pr_created");
  const merge = run.merge;
  assert.ok(merge);
  assert.equal(merge.status, "base_failed");
  assert.match(merge.reason ?? "", /検証ゲートで落ちました/);
  assert.equal(merge.mergeCommit, main);
  assert.equal(merge.afterMerge?.commit, main);
  assert.equal(merge.afterMerge?.gate?.ok, false);
  assert.equal(merge.afterMerge?.gate?.kind, "command_failed");
  assert.match(merge.afterMerge?.issue ?? "", /\/issues\/\d+$/);
});

test("同時に動く 2 つの okloom run（別のプロジェクト）は、マージが重ならず、後のものは先のマージを取り込む", async () => {
  const f = fixture("concurrent");
  f.gh(
    [issueOf(8, "example:app"), issueOf(9, "example:app2")],
    [{ name: "ci", conclusion: "SUCCESS", pendingViews: 10 }],
  );
  const first = runAsync(f, "app", [worker("ok"), evaluator], "script-app.json");
  // 先の実行が Issue を取り込んだ（fetch を終えた）後に起動する。取り込みの fetch の重なりは M1 #22 の
  // 前提の外で、ここで確かめたいのはマージの順番
  await waitUntil("先の実行が Issue #8 を取り込むの", () =>
    Boolean(
      f
        .state()
        .issues.find((i) => i.number === 8)
        ?.labels.includes("okloom:in-progress"),
    ),
  );
  const second = runAsync(f, "app2", [worker("ok"), evaluator], "script-app2.json");
  const results = await Promise.all([first, second]);
  for (const result of results) {
    assert.equal(result.status, 0, result.detail);
  }
  const runs = [runOf(f, 8), runOf(f, 9)].map((run) => {
    const merge = run.merge;
    assert.ok(merge);
    assert.equal(merge.status, "merged", describeMerge(f, merge, results));
    return {
      acquired: Date.parse(merge.startedAt) + merge.lockWaitMs,
      finished: Date.parse(merge.finishedAt),
      merge,
    };
  });
  runs.sort((a, b) => a.acquired - b.acquired);
  const [earlier, later] = runs;
  assert.ok(earlier && later);
  // 後の実行が順番を取ったのは、先の実行がマージ後の検証まで終えた後
  assert.ok(later.acquired >= earlier.finished, JSON.stringify(runs));
  // main には両方の変更があり、後のマージの親は先のマージ
  const main = f.remoteMain();
  assert.equal(git(["show", `${main}:app/src/value.txt`], f.remote), "ok");
  assert.equal(git(["show", `${main}:app2/src/value.txt`], f.remote), "ok");
  assert.equal(later.merge.mergeCommit, main);
  assert.equal(git(["rev-parse", `${main}^`], f.remote), earlier.merge.mergeCommit);
});

test("自動マージの途中の失敗：失敗した操作と元のエラーの文を、実行記録・PR のコメント・標準エラーに残して人に回す（M7 #286）", () => {
  const f = fixture("merge-error");
  const stderr =
    "GraphQL: Base branch was modified. Review and try the merge again. (mergePullRequest)";
  f.gh([issueOf(11)], [], { failOnce: [{ args: ["pr", "merge"], stderr, exitCode: 1 }] });
  const result = runSync(f, "app", [worker("ok"), evaluator]);
  assert.equal(result.status, 0, result.detail);
  // 失敗した操作（コマンド）・終了コード・エラー出力
  const expected =
    /gh pr merge \S+ .*が失敗しました（終了コード 1）: GraphQL: Base branch was modified/;
  assert.match(
    result.stderr,
    new RegExp(`自動マージの途中で失敗しました: ${expected.source}`),
    result.detail,
  );

  const merge = runOf(f, 11).merge;
  assert.ok(merge, result.detail);
  assert.equal(merge.status, "needs_review", describeMerge(f, merge, [result]));
  assert.equal(merge.reason, "自動マージの途中で失敗しました");
  const last = merge.rounds.at(-1);
  assert.equal(last?.outcome, "error");
  assert.match(last?.error ?? "", expected, describeMerge(f, merge, [result]));
  // 読み直して、マージされていないことを確かめている（#467）
  assert.match(last?.error ?? "", /PR は開いたままで、マージされていませんでした/);
  assert.deepEqual(
    merge.rounds.filter((r) => r.outcome !== "error").map((r) => r.error),
    merge.rounds.slice(0, -1).map(() => null),
  );

  const [pr] = f.state().pullRequests ?? [];
  assert.equal(pr?.state ?? "OPEN", "OPEN");
  assert.deepEqual(pr?.labels, ["okloom:needs-review"]);
  assert.match(pr?.comments?.at(-1) ?? "", expected);

  // 同時に動く 2 つの okloom run のテストが落ちたときの失敗の文にも出る
  assert.match(describeMerge(f, merge, [result]), expected);

  // マージの操作が成功で返っても、PR が開いたままなら（マージキューなど）、マージ済みとせずに人に回す（#467）
  const before = f.remoteMain();
  f.gh([issueOf(12)], [], { queueMerge: true });
  const queued = runSync(f, "app", [worker("ok"), evaluator]);
  assert.equal(queued.status, 1, queued.detail);
  const waiting = runOf(f, 12).merge;
  assert.equal(waiting?.status, "unknown", queued.detail);
  assert.match(waiting?.reason ?? "", /受け付けられましたが、PR はまだマージされていません/);
  assert.equal(f.remoteMain(), before);
  assert.ok(f.state().issues[0]?.labels.includes("okloom:needs-human"), queued.detail);
  assert.match(f.state().pullRequests?.[0]?.comments?.at(-1) ?? "", /マージキューに入っているか/);

  // 判定と違う head でマージされていたら、PR と Issue で人に知らせ、Issue は閉じない（#467）
  f.gh([issueOf(13)], [], {
    defaultBranch: "develop",
    loseMergeReply: { stderr: "HTTP 502: Bad Gateway", mergedHead: "b".repeat(40) },
  });
  const elsewhere = runSync(f, "app", [worker("ok"), evaluator]);
  assert.equal(elsewhere.status, 0, elsewhere.detail);
  assert.equal(runOf(f, 13).merge?.status, "stopped", elsewhere.detail);
  assert.equal(runOf(f, 13).merge?.mergeCommit, null);
  const [issue] = f.state().issues;
  assert.equal(issue?.state ?? "OPEN", "OPEN");
  assert.ok(issue?.labels.includes("okloom:needs-human"), elsewhere.detail);
  assert.match(f.state().pullRequests?.[0]?.comments?.at(-1) ?? "", /違う形でマージされていました/);
});
