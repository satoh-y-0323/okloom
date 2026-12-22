/**
 * 作業役の後の段を包むサンドボックス（docs/decisions.md「#372」）で、人に回る場面の E2E：設定の sandbox.outside で外で動かした段・
 * サンドボックスの中で動かないベースの check・自動マージの前に最新のベースで変わったサンドボックスの設定。
 * 各段で止まることの確かめは run-sandbox-stages.e2e.test.ts
 */
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { test } from "node:test";
import { LABEL_NEEDS_REVIEW } from "./forge.ts";
import {
  CHECK,
  configOf,
  evaluator,
  fixture,
  git,
  issueOf,
  runOf,
  runSync,
  worker,
} from "./testing/merge-e2e-fixture.ts";
import {
  codeWorker,
  project,
  sandboxed,
  skipUnlessActive,
} from "./testing/sandbox-stages-e2e-fixture.ts";

test("sandbox.outside の段は外で動かし、記録して人に回す（#372）", (t) => {
  const { f, run: start, probes } = project("outside", { outside: ["perf", "complexity"] });
  const result = start(2, [codeWorker(f, false), evaluator]);
  const run = runOf(f, 2);
  const list = probes();
  const detail = `${list.map((p) => JSON.stringify(p)).join("\n")}\n${result.detail}`;
  if (!sandboxed) {
    // 効かない OS では外で動かしたことに数えない（効かない理由だけを残す）
    assert.equal(run.sandbox?.status, "unavailable", detail);
    assert.deepEqual(run.sandbox?.commands, [], detail);
    return;
  }
  if (skipUnlessActive(t, run, detail)) return;
  assert.equal(result.status, 0, detail);
  const insideOf = (stage: string) =>
    new Set(list.filter((p) => p.stage === stage).map((p) => p.inside));
  assert.deepEqual([...insideOf("perf")], [false], detail);
  assert.deepEqual([...insideOf("complexity")], [false], detail);
  assert.deepEqual([...insideOf("mutation")], [true], detail);
  assert.deepEqual([...insideOf("check")], [true], detail);
  assert.equal(run.perf?.sandbox, "outside", detail);
  assert.ok(
    run.approval?.hits.some((hit) => hit.rule === "sandbox_outside"),
    detail,
  );
  assert.equal(run.merge ?? null, null, detail);
  assert.deepEqual(f.state().pullRequests?.[0]?.labels, [LABEL_NEEDS_REVIEW], detail);
});

test("ベースの check がサンドボックスの中で動かなければ、作業役を起動せずに、ベースが壊れているとは限らないことを添えて人に回す（#372）", (t) => {
  if (!sandboxed) {
    t.skip("この OS ではサンドボックスが効かないので、中で落ちる場面を作れません");
    return;
  }
  const { f, run: start } = project(
    "base-check",
    {},
    `${CHECK}\n{\n  const { probe } = await import(process.env.PROBE_MODULE);\n  const { inside, connected } = probe("check");\n  if (inside && !connected) process.exit(9);\n}`,
  );
  const result = start(3, [codeWorker(f, false), evaluator]);
  const run = runOf(f, 3);
  if (skipUnlessActive(t, run, result.detail)) return;
  assert.equal(run.status, "needs_human", result.detail);
  assert.deepEqual(run.attempts, [], result.detail);
  assert.ok(
    run.baseCheck?.sandbox?.deniedHosts.some((host) => host.includes("example.com")),
    `${JSON.stringify(run.baseCheck, null, 2)}\n${result.detail}`,
  );
  assert.match(run.baseCheck?.reason ?? "", /ベースが壊れているのではなく/, result.detail);
  assert.match(run.baseCheck?.reason ?? "", /sandbox\.outside に check/, result.detail);
});

test("自動マージの前に最新のベースでサンドボックスの設定が変わっていたら、古い設定で回し直さずに人に回す（#372）", () => {
  const f = fixture("settings-changed");
  const config = { ...configOf("example:app"), modes: { sandbox: "enforce" } };
  const side = f.sideCommit({ "app/.okloom/config.json": `${JSON.stringify(config, null, 2)}\n` });
  f.gh([issueOf(4)]);
  const result = runSync(f, "app", [worker("ok", [f.pushSide()]), evaluator]);
  assert.equal(result.status, 0, result.detail);
  const run = runOf(f, 4);
  assert.equal(run.merge?.status, "needs_review", result.detail);
  assert.match(run.merge?.reason ?? "", /サンドボックスの設定/, result.detail);
  assert.deepEqual(
    run.merge?.rounds.map((r) => [r.outcome, r.gate]),
    [["escalated", null]],
    result.detail,
  );
  assert.equal(f.remoteMain(), side);
  assert.deepEqual(f.state().pullRequests?.[0]?.labels, [LABEL_NEEDS_REVIEW]);
  assert.equal(git(["status", "--porcelain"], realpathSync(run.worktree)), "");
});
