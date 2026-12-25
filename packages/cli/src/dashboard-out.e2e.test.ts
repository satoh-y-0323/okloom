/**
 * ビルドした CLI の `okloom dashboard` が失敗する場面（git のリポジトリの外・書けない場所・読めない引数）を確かめる。
 * ページと JSON の中身、`--out` と期間（`--since`）、置き場所を読めないときは dashboard.e2e.test.ts で確かめる。
 * 本物の GitHub と claude には触れない
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { scenario, workDir } from "./testing/run-e2e-fixture.ts";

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
