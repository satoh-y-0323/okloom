/**
 * ビルドした CLI（dist/okloom.js）の `okloom run` で、Issue 単位の並列（decisions.md「M5 #168」）のうち、同時に進める数を
 * 絞る場面を通す：1 件が人に回っても、1 件がログを、1 件が実行記録を書けずに人に回っても（#461）、ほかの Issue は統合まで進むこと・上限を設定の maxParallelIssues で変えられること。
 * 同時に進めて統合する本筋は parallel.e2e.test.ts、プロファイルが waterfall なら 1 件だけを進めることは
 * run-modes.e2e.test.ts。共通の準備は testing/parallel-e2e-fixture.ts（#360）
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import {
  BASE_LIST,
  evaluator,
  fixture,
  git,
  issueOf,
  keyOf,
  runOf,
  runsOf,
  worker,
} from "./testing/parallel-e2e-fixture.ts";

test("並列：1 件が人に回り、1 件がコマンドのログを、1 件が実行記録を書けずに人に回っても、ほかの Issue は統合まで進む。上限は設定の maxParallelIssues で変えられる", async (t) => {
  const f = fixture("one-fails", { maxParallelIssues: 5 }, () => ({
    // check が中身を出力し、#3 の作業役の書いた行でログの書き込みが失敗する
    "app/check.mjs":
      'import { readFileSync } from "node:fs";\nconsole.log(readFileSync("src/list.txt", "utf8"));\n',
  }));
  f.gh([issueOf(1), issueOf(2), issueOf(3), issueOf(4), issueOf(5), issueOf(6)]);
  const result = await f.run(
    {
      // #1 の作業役はコミットを作らずに終える（人に回る）
      [keyOf(1)]: [{ ...worker(1, "one"), writeFiles: {}, commands: [] }],
      [keyOf(4)]: [worker(4, "four"), evaluator],
      [keyOf(5)]: [worker(4, "five"), evaluator],
      [keyOf(2)]: [worker(2, "two"), evaluator],
      [keyOf(3)]: [worker(3, "no-space")],
    },
    t.signal,
    {
      NODE_OPTIONS: `--import=${new URL("./testing/fail-log-writes.ts", import.meta.url).href}`,
      TEST_FAIL_LOG_WRITES: "no-space",
      // #4 の run.json は、最初の試行を残すときから書けない。#5 は、PR を作った後から書けない
      TEST_FAIL_RECORD_WRITES: '"number": 4,[^]*"attempt": 1|"number": 5,[^]*"pullRequest": "',
    },
  );
  assert.equal(result.status, 1, result.detail);
  assert.match(
    result.stdout,
    /5 件の Issue（#1・#2・#3・#4・#5）を同時に進めます（上限 5 件）/,
    result.detail,
  );
  assert.match(
    result.stdout,
    /^ {2}Issue #1: 人に回しました（実行 ID .*） → 終了コード 1$/m,
    result.detail,
  );
  assert.match(
    result.stdout,
    /^ {2}Issue #2: PR をマージしました: .*終了コード 0$/m,
    result.detail,
  );
  assert.match(result.stderr, /^\[#1\] Issue #1 を人に回しました。/m, result.detail);
  assert.equal(runOf(f, 1).status, "needs_human");
  assert.equal(runOf(f, 2).merge?.status, "merged");
  const unwritable = runOf(f, 3);
  assert.equal(unwritable.status, "returned", result.detail);
  assert.equal(unwritable.environmentFailure?.kind, "log_unwritable", result.detail);
  assert.match(unwritable.reason ?? "", /check-1\.log.*ENOSPC/, result.detail);
  assert.match(result.stdout, /^ {2}Issue #4: 人に回しました.*終了コード 1$/m, result.detail);
  assert.match(
    result.stderr,
    /^\[#4\] okloom: 実行記録（run\.json）を書けませんでした（ENOSPC）/m,
    result.detail,
  );
  // PR を作った後なら、Issue は戻さず、自動マージしないで PR を人に回す
  assert.match(
    result.stderr,
    /^\[#5\] okloom: 実行記録（run\.json）.*自動マージせずに/m,
    result.detail,
  );
  const handedOff = (f.state().pullRequests ?? []).filter((pr) =>
    pr.labels?.includes("okloom:needs-review"),
  );
  assert.deepEqual(
    handedOff.map((pr) => pr.state ?? "OPEN"),
    ["OPEN"],
    result.detail,
  );
  assert.equal(runsOf(f).length, 5);
  const issues = f.state().issues;
  // 終わりまで実行記録を書けなかった #4 も、戻してくり返さずに人に回す
  for (const number of [1, 4]) {
    const labels = issues.find((i) => i.number === number)?.labels ?? [];
    assert.ok(labels.includes("okloom:needs-human"), result.detail);
    assert.equal(labels.includes("okloom:in-progress"), false, result.detail);
  }
  // 戻した #3 と、PR を作った #5、上限を超えて取り込まなかった #6
  for (const number of [3, 5, 6]) {
    assert.deepEqual(issues.find((i) => i.number === number)?.labels, ["okloom", "example:app"]);
  }
  assert.equal(
    git(["show", `${f.remoteMain()}:app/src/list.txt`], f.remote),
    BASE_LIST.replace("line-2", "two").trimEnd(),
  );
});

test("並列：1 件の自動マージの結果を確かめられなければ、分からないと記録して人に回し、ほかの Issue は統合まで進む。次の実行は取り込み直さない（#467）", async (t) => {
  const f = fixture("merge-unknown");
  f.gh([issueOf(1), issueOf(2)]);
  // 先にマージした方の返事と、続く読み直しがすべて失敗する。main は既定のブランチではないので、マージされても
  // Issue は開いたまま残る
  const stderr = "HTTP 502: Bad Gateway";
  writeFileSync(
    f.ghState,
    JSON.stringify({
      ...f.state(),
      defaultBranch: "develop",
      loseMergeReply: { stderr, failNextViews: 3 },
    }),
  );
  const result = await f.run(
    { [keyOf(1)]: [worker(1, "one"), evaluator], [keyOf(2)]: [worker(2, "two"), evaluator] },
    t.signal,
  );
  assert.equal(result.status, 1, result.detail);
  const lost = [1, 2].find((n) => runOf(f, n).merge?.status === "unknown");
  assert.ok(lost, result.detail);
  const other = lost === 1 ? 2 : 1;
  const run = runOf(f, lost);
  assert.equal(run.status, "pr_created");
  assert.equal(run.merge?.mergeCommit, null);
  assert.equal(run.merge?.rounds.at(-1)?.outcome, "error");
  assert.match(
    run.merge?.rounds.at(-1)?.error ?? "",
    /gh pr merge .*HTTP 502[\s\S]*PR を読めません/,
  );
  assert.match(
    result.stdout,
    new RegExp(`Issue #${lost}: .*自動マージされたかを確かめられず.*終了コード 1`),
    result.detail,
  );
  const pr = f.state().pullRequests?.find((p) => p.url === run.pullRequest);
  assert.deepEqual(pr?.labels, ["okloom:needs-review"]);
  assert.match(pr?.comments?.at(-1) ?? "", /マージされたかを確かめられませんでした/);

  // ほかの Issue は、実際にはマージされていた変更を取り込んで進む
  assert.equal(runOf(f, other).merge?.status, "merged", result.detail);
  assert.equal(
    git(["show", `${f.remoteMain()}:app/src/list.txt`], f.remote),
    BASE_LIST.replace("line-1", "one").replace("line-2", "two").trimEnd(),
  );

  const issue = f.state().issues.find((i) => i.number === lost);
  assert.equal(issue?.state ?? "OPEN", "OPEN");
  assert.ok(issue?.labels.includes("okloom:needs-human"), result.detail);
  const again = await f.run({}, t.signal);
  assert.equal(again.status, 0, again.detail);
  assert.match(again.stdout, /取り込む Issue はありません/, again.detail);
});
