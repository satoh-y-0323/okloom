/**
 * ビルドした CLI の `okloom misses` が、`okloom run` が本当に書いた実行記録と、偽の gh の PR と、bare リポジトリの
 * ベースブランチの履歴から、見落としの候補を集めるところまでを確かめる。claude は起動しない。集めた候補から PR を
 * 作るところは misses.e2e.test.ts で確かめる（分けた理由は docs/decisions.md「#393」）
 *
 * - Issue 1〜3 は承認判定で人に回る。Issue 1 は人がそのままマージし、後で git revert で戻す（自動マージした PR を
 *   戻す場面は misses.e2e.test.ts・misses-few.e2e.test.ts で確かめる）
 * - Issue 2・3 は、人が PR のブランチにコミットを足してからマージする。3 件とも計画に出る
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluator, issueOf, keyOf, missesScenario, worker } from "./testing/misses-e2e-fixture.ts";

test("okloom misses：リバートと人の修正の 3 件を、種類とレビューの数を付けて計画に出し、claude を起動しない", () => {
  const { okloom, humanMerge, humanFixAndMerge, humanRevert, review, candidateIds } =
    missesScenario(
      [issueOf(1, "src/api/a.js"), issueOf(2, "src/api/b.js"), issueOf(3, "src/c.txt")],
      ["src/"],
    );
  const made = okloom(["run"], {
    [keyOf(1)]: [worker("src/api/a.js", "export const a = (url) => fetch(url);\n"), evaluator],
    [keyOf(2)]: [worker("src/api/b.js", "export const b = (url) => fetch(url);\n"), evaluator],
    [keyOf(3)]: [worker("src/c.txt", "c\n"), evaluator],
  });
  assert.equal(made.status, 0, made.detail);
  assert.equal(made.stdout.match(/承認判定：人に回す/g)?.length, 3, made.detail);
  humanMerge("src/api/a.js");
  humanRevert("src/api/a.js");
  review("src/api/b.js");
  humanFixAndMerge(
    "src/api/b.js",
    {
      "app/src/api/b.js":
        "export const b = (url) => fetch(url, { signal: AbortSignal.timeout(5000) });\n",
    },
    "fetch にタイムアウトを付ける",
  );
  humanFixAndMerge("src/c.txt", { "app/src/c.txt": "c (fixed)\n" }, "c の中身を直す");

  // 計画だけ（claude を起動しない）
  const ids = candidateIds(["src/api/a.js", "src/api/b.js", "src/c.txt"]);
  const plan = okloom(["misses"]);
  assert.equal(plan.status, 0, plan.detail);
  assert.match(plan.stdout, /見落としの候補 3 件（PR 3 件）/, plan.detail);
  assert.match(
    plan.stdout,
    new RegExp(`${ids.get("src/api/a.js")}: PR #\\d+（Issue #1 .*）マージ後のリバート`),
    plan.detail,
  );
  assert.match(
    plan.stdout,
    new RegExp(
      `${ids.get("src/api/b.js")}: PR #\\d+（Issue #2 .*）人の修正、直したコミット 1 件、読んだレビュー 1 件（権限のない 1 件は読まない）`,
    ),
    plan.detail,
  );
  assert.match(
    plan.stdout,
    new RegExp(`${ids.get("src/c.txt")}: PR #\\d+（Issue #3 .*）人の修正`),
    plan.detail,
  );
  assert.match(plan.stdout, /計画だけを示しました/, plan.detail);
  assert.deepEqual(plan.calls, []);
});
