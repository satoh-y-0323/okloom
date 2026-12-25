/**
 * サンドボックスで動かすコマンドの、依存のキャッシュの置き場所（docs/decisions.md「#407」）で、外で動かす段と、人が設定か版を
 * 直す場面の E2E。本筋は run-sandbox-cache.e2e.test.ts
 */
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { test } from "node:test";
import { evaluator, runOf } from "./testing/merge-e2e-fixture.ts";
import {
  cacheProject,
  DEMO_USER_FILE,
  tryDemo,
  visitsOf,
} from "./testing/sandbox-cache-e2e-fixture.ts";
import { skipUnlessActive, skipWhereUnsupported } from "./testing/sandbox-stages-e2e-fixture.ts";

test("外で動かす段（sandbox.outside）でも、依存の置き場所を利用者の場所と切り離す（#407）", {
  skip: skipWhereUnsupported,
}, (t) => {
  const p = cacheProject("outside", { cacheEnv: ["DEMO_CACHE"], outside: ["setup"] });
  const result = p.start(1, [p.worker(tryDemo("worker", { plant: true })), evaluator]);
  const run = runOf(p.f, 1);
  const visits = p.visits();
  const detail = `${visits.map((v) => JSON.stringify(v)).join("\n")}\n${result.detail}`;
  if (skipUnlessActive(t, run, detail)) return;
  assert.equal(result.status, 0, detail);
  const setups = visitsOf(visits, "setup");
  assert.ok(setups.length >= 2 && setups.every((v) => !v.inside), detail);
  assert.ok(
    visits.every((v) => v.place !== p.userDir),
    detail,
  );
  assert.ok(
    visits.every((v) => !v.found.includes("planted.txt")),
    detail,
  );
  assert.deepEqual(readdirSync(p.userDir), [DEMO_USER_FILE], detail);
});

test("置き場所を移していない道具が家に書けずに落ちたら、足りない場所と直し方を示す（#407）", {
  skip: skipWhereUnsupported,
}, (t) => {
  const p = cacheProject("unknown-tool", {}, { homeCache: true });
  const result = p.start(2, [p.worker({}), evaluator]);
  const run = runOf(p.f, 2);
  if (skipUnlessActive(t, run, result.detail)) return;
  assert.deepEqual(run.attempts, [], result.detail);
  const reason = run.environmentFailure?.reason ?? "";
  assert.match(reason, /`~\/\.demo-tool`/, result.detail);
  assert.match(reason, /sandbox\.cacheEnv に足す/, result.detail);
  assert.match(result.stderr, /sandbox\.cacheEnv に足す/, result.detail);
});

test("作業役の前の setup にだけ許す取得先が要る変更は、理由と直し方を作業役と人の両方に示して不合格にする（#407）", {
  skip: skipWhereUnsupported,
}, (t) => {
  const p = cacheProject("base-only-host", { cacheEnv: ["DEMO_CACHE"] }, { fetchLater: true });
  const result = p.start(3, [p.worker({}), evaluator]);
  const run = runOf(p.f, 3);
  if (skipUnlessActive(t, run, result.detail)) return;
  assert.equal(run.status, "needs_human", result.detail);
  const comments = (p.f.state().issues.find((i) => i.number === 3)?.comments ?? []).join("\n");
  for (const text of [run.attempts[0]?.gate?.reason ?? "", comments]) {
    assert.match(text, /storage\.googleapis\.com/, `${text}\n${result.detail}`);
    assert.match(text, /作業役の起動の前の setup にだけ許し/, `${text}\n${result.detail}`);
    assert.match(text, /先にベースのブランチに入れて/, `${text}\n${result.detail}`);
  }
});

test("中では動かないと分かっているもので E2E が落ちたら、作業役に直させずに直し方を添えて人に回し、sandbox.outside に足せば外で進む（#407）", {
  skip: skipWhereUnsupported,
}, (t) => {
  const mac = process.platform === "darwin";
  const inside = cacheProject("unsupported", { cacheEnv: ["DEMO_CACHE"] }, { noChromium: true });
  const failed = inside.start(4, [inside.worker({}), evaluator]);
  const run = runOf(inside.f, 4);
  if (skipUnlessActive(t, run, failed.detail)) return;
  assert.equal(run.status, "needs_human", failed.detail);
  assert.equal(run.attempts.length, 1, failed.detail);
  // 印は OS ごと。ほかの OS では、ふつうの失敗として扱う
  const gate = run.attempts[0]?.gate;
  assert.equal(gate?.kind, mac ? "sandbox_unsupported" : "command_failed", failed.detail);
  assert.equal(run.attempts[0]?.outcome, mac ? "blocked" : "gate_failed", failed.detail);
  assert.equal(/sandbox\.outside/.test(gate?.reason ?? ""), mac, failed.detail);

  const outside = cacheProject(
    "unsupported-outside",
    { cacheEnv: ["DEMO_CACHE"], outside: ["e2e"] },
    { noChromium: true },
  );
  const passed = outside.start(5, [outside.worker({}), evaluator]);
  const second = runOf(outside.f, 5);
  assert.equal(second.attempts[0]?.gate?.ok, true, passed.detail);
  assert.ok(
    second.approval?.hits.some((hit) => hit.rule === "sandbox_outside"),
    passed.detail,
  );
});
