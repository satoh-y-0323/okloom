/**
 * サンドボックスで動かすコマンドの、依存のキャッシュの置き場所（sandbox-cache.ts。docs/decisions.md「#407」）の E2E。
 * 言語に依らない形で確かめるため、環境変数 DEMO_CACHE の場所に書く小さな道具を使い、設定の sandbox.cacheEnv だけを書く。
 * 本物の srt の中で、作業役の後の段が「元」に書けないこと、作業役が置いたものが検証ゲートと評価役に届かないこと、
 * 利用者の場所が変わらないこと、終われば消えることを確かめる。Windows では、効かないので移さずに進むことと、
 * `okloom clean` が途中で止まった実行の残りを消すことを確かめる。人が直す場面は run-sandbox-cache-help.e2e.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runCli } from "./testing/cli-run.ts";
import { evaluator, runArgs, runOf } from "./testing/merge-e2e-fixture.ts";
import {
  cacheProject,
  DEMO_USER_FILE,
  tryDemo,
  visitsOf,
} from "./testing/sandbox-cache-e2e-fixture.ts";
import { sandboxed, skipUnlessActive } from "./testing/sandbox-stages-e2e-fixture.ts";

test("設定の sandbox.cacheEnv だけで依存の準備が通り、作業役が置いたものは検証に届かず、元と利用者の場所は変わらない（#407）", (t) => {
  const p = cacheProject("isolated", { cacheEnv: ["DEMO_CACHE"] });
  const worker = tryDemo("worker", { plant: true });
  const judge = { ...evaluator, ...tryDemo("evaluator", {}) };
  const result = p.start(1, [p.worker(worker), judge]);
  const run = runOf(p.f, 1);
  const visits = p.visits();
  const detail = `${visits.map((v) => JSON.stringify(v)).join("\n")}\n${JSON.stringify(run.sandbox, null, 2)}\n${result.detail}`;
  const left = `${run.worktree}-cache`;

  if (!sandboxed) {
    assert.equal(result.status, 0, detail);
    assert.equal(run.sandbox?.status, "unavailable", detail);
    assert.ok(visits.length > 0 && visits.every((v) => v.place === p.userDir), detail);
  } else {
    if (skipUnlessActive(t, run, detail)) return;
    assert.equal(result.status, 0, detail);
    assert.deepEqual(run.sandbox?.caches, [{ env: "DEMO_CACHE", place: "moved" }], detail);
    const [base, ...later] = visitsOf(visits, "setup");
    assert.ok(base, detail);
    assert.equal(base.place, join(left, "base-new", "DEMO_CACHE"), detail);
    assert.deepEqual(base.found, [], "空のキャッシュから始まる");
    assert.ok(later.length > 0, detail);
    const [work] = visitsOf(visits, "worker");
    assert.deepEqual(work?.found, ["from-setup.txt"], detail);
    // 作業役の後のどの段も、元の中身から始まり、作業役が置いたものを見ず、元に書けない
    for (const v of visits.slice(1)) {
      assert.equal(v.inside, true, detail);
      assert.equal(v.found.includes("planted.txt"), false, `${v.stage}\n${detail}`);
      assert.ok(v.found.includes("from-setup.txt"), `${v.stage}\n${detail}`);
      assert.equal(v.content, "setup", `${v.stage}\n${detail}`);
      assert.deepEqual(v.wroteBase, [false, false], `${v.stage} が元に書けました\n${detail}`);
    }
    assert.ok(visitsOf(visits, "evaluator").length > 0, detail);
    // 1 回のゲートの setup・check・E2E は、同じ場所を分け合う
    const gate = new Set(visits.filter((v) => v.place === later[0]?.place).map((v) => v.stage));
    assert.deepEqual([...gate].sort(), ["check", "e2e", "setup"], detail);
    // 終われば消える
    assert.equal(existsSync(left), false, detail);
    // 利用者の場所は変わらない
    assert.deepEqual(readdirSync(p.userDir), [DEMO_USER_FILE], detail);
  }

  // 途中で止まった実行の残りは okloom clean が消す
  mkdirSync(join(left, "use-1"), { recursive: true });
  writeFileSync(join(left, "use-1", "a.txt"), "x");
  const { options } = runArgs(p.f, "app", []);
  const dry = runCli(["clean", "--dry-run"], options);
  assert.match(dry.stdout, /消すもの: .*依存のキャッシュ/, dry.detail);
  assert.equal(existsSync(left), true, dry.detail);
  const clean = runCli(["clean"], options);
  assert.match(clean.stdout, /消しました: .*依存のキャッシュ/, clean.detail);
  assert.equal(existsSync(left), false, clean.detail);
});
