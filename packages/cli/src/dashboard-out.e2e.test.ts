/**
 * ビルドした CLI の `okloom dashboard` の、ページの置き場所（`--out`）と期間（`--since`）、置き場所を読めないとき、
 * 失敗する場面を、`okloom run` が本当に書いた実行記録と、偽の gh の Issue・PR で確かめる。ページと JSON の中身は
 * dashboard.e2e.test.ts で確かめる（分けた理由は docs/decisions.md「#393」）。本物の GitHub と claude には触れない
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { TeamDashboard } from "./dashboard.ts";
import { evaluator, issueOf, scenario, workDir, worker } from "./testing/run-e2e-fixture.ts";

test("okloom dashboard：git のリポジトリの外では、理由を示して何も書かない", () => {
  const outside = join(workDir, "outside");
  mkdirSync(outside, { recursive: true });
  const s = scenario("dashboard-outside", [], [], {}, join("..", "outside"));
  const result = s.cli("dashboard", "--out", join(outside, "page"));
  assert.equal(result.status, 1, result.detail);
  assert.match(result.stderr, /git の共通ディレクトリがわかりません/, result.detail);
  assert.ok(!existsSync(join(outside, "page")));
});

test("okloom dashboard：書けない場所と、読めない引数は、理由を示して失敗する", () => {
  const s = scenario("dashboard-errors", [], []);
  const file = join(workDir, "file.txt");
  writeFileSync(file, "x");
  const unwritable = s.cli("dashboard", "--out", join(file, "sub"));
  assert.equal(unwritable.status, 1, unwritable.detail);
  assert.match(unwritable.stderr, /書けません/, unwritable.detail);
  const bad = s.cli("dashboard", "--since", "きのう");
  assert.equal(bad.status, 1, bad.detail);
  assert.match(bad.stderr, /--since が時刻として読めません/, bad.detail);
});

test("okloom dashboard：--out の場所に書き、期間と、置き場所を読めないことに従う", () => {
  const large = worker("ok");
  const extraFiles = Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`src/extra-${n}.txt`, "x\n"]));
  // Issue 1 は変えたファイルの数（上限 5）で人に回る PR、Issue 2 は人に回っている Issue（ここでは動かさない）、
  // Issue 3 は --no-merge で
  // 止めた PR になる。リスクのラベルで人に回すと 1 件ずつしか進まないので、1 と 3 を同時に進められる規則を使う
  const s = scenario(
    "dashboard-out",
    [
      issueOf(1, "一つ目"),
      issueOf(2, "二つ目", ["okloom", "example:app", "okloom:needs-human"]),
      issueOf(3, "三つ目"),
    ],
    {
      "Issue #1 ": [
        { ...large, writeFiles: { ...large.writeFiles, ...extraFiles } },
        evaluator(true),
      ],
      "Issue #3 ": [worker("ok"), evaluator(true)],
    },
  );
  const noMerge = s.run("--no-merge");
  assert.equal(noMerge.status, 0, noMerge.detail);

  // --no-merge で止めた PR も、印は付かないが、人がマージするまで動かないので待っているものに入る
  const out = join(workDir, "ページ 置き場");
  const again = s.cli("dashboard", "--out", out);
  assert.equal(again.status, 0, again.detail);
  const pulls = (
    JSON.parse(readFileSync(join(out, "team.json"), "utf8")) as TeamDashboard
  ).waiting.items.filter((w) => w.kind === "pull_request");
  assert.deepEqual(pulls.map((w) => w.labels).sort(), [[], ["okloom:needs-review"]], again.detail);

  // --out と期間：これから先の期間に実行はないが、待っているものは出る
  const future = s.cli("dashboard", "--since", "2999-01-01", "--out", out);
  assert.equal(future.status, 0, future.detail);
  const later = JSON.parse(readFileSync(join(out, "team.json"), "utf8")) as TeamDashboard;
  assert.equal(later.outcomes.issues, 0);
  assert.equal(later.waiting.items.length, 3);

  // 置き場所を読めなくても、手元の記録の分だけでページを書き、足りないことを示す
  const broken = scenario("dashboard-offline", [], [], {}, "app", {
    OKLOOM_GH: join(workDir, "no-such-gh"),
  });
  const offline = broken.cli("dashboard", "--out", out);
  assert.equal(offline.status, 0, offline.detail);
  assert.match(offline.stderr, /を読めません/, offline.detail);
  const partial = JSON.parse(readFileSync(join(out, "team.json"), "utf8")) as TeamDashboard;
  assert.equal(partial.waiting.complete, false);
  // 0.75（作業役 0.5 ＋ 評価役 0.25）の実行 2 件の合計
  assert.equal(partial.outcomes.costUsd.total, 1.5);
  assert.equal(partial.outcomes.byOutcome.unknown, 2);
  assert.match(readFileSync(join(out, "team.html"), "utf8"), /読めなかったものがあり/);
});
