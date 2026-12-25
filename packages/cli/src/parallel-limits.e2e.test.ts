/**
 * ビルドした CLI（dist/okloom.js）の `okloom run` で、Issue 単位の並列（decisions.md「M5 #168」）のうち、同時に進める数を
 * 絞る場面を通す：1 件が人に回ってもほかの Issue は統合まで進むこと・上限を設定の maxParallelIssues で変えられること。
 * 同時に進めて統合する本筋は parallel.e2e.test.ts、プロファイルが waterfall なら 1 件だけを進めることは
 * run-modes.e2e.test.ts。共通の準備は testing/parallel-e2e-fixture.ts（#360）
 */
import assert from "node:assert/strict";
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

test("並列：1 件が人に回っても、ほかの Issue は統合まで進む。上限は設定の maxParallelIssues で変えられる", async (t) => {
  const f = fixture("one-fails", { maxParallelIssues: 2 });
  f.gh([issueOf(1), issueOf(2), issueOf(3)]);
  const result = await f.run(
    {
      // #1 の作業役はコミットを作らずに終える（人に回る）
      [keyOf(1)]: [{ ...worker(1, "one"), writeFiles: {}, commands: [] }],
      [keyOf(2)]: [worker(2, "two"), evaluator],
    },
    t.signal,
  );
  assert.equal(result.status, 1, result.detail);
  assert.match(result.stdout, /2 件の Issue（#1・#2）を同時に進めます（上限 2 件）/, result.detail);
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
  assert.equal(runsOf(f).length, 2);
  const issues = f.state().issues;
  assert.ok(issues.find((i) => i.number === 1)?.labels.includes("okloom:needs-human"));
  assert.deepEqual(issues.find((i) => i.number === 3)?.labels, ["okloom", "example:app"]);
  assert.equal(
    git(["show", `${f.remoteMain()}:app/src/list.txt`], f.remote),
    BASE_LIST.replace("line-2", "two").trimEnd(),
  );
});
