/**
 * 作業役のサンドボックス（sandbox.ts。docs/decisions.md「#372」）の、作業役の後の段の E2E。性能の比較・テストの品質の道具
 * （複雑さとミューテーション）・自動マージの前と後の検証ゲートのやり直し・作業役の前のベースの check を、偽の道具で動かし、
 * どの段でも外への書き込みと許していない接続が止まることを確かめる。Windows では、効かない理由が残り、設定の sandbox.outside
 * の段も外で動かしたことに数えず、いまの守りでマージまで進むことを確かめる（Windows で飛ばすほかの
 * run-sandbox*.e2e.test.ts の代表。#457）。人に回る場面は run-sandbox-stages-human.e2e.test.ts
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { evaluator, runOf } from "./testing/merge-e2e-fixture.ts";
import {
  codeWorker,
  outsideFile,
  project,
  sandboxed,
  skipUnlessActive,
  toolPlace,
} from "./testing/sandbox-stages-e2e-fixture.ts";

test("性能の比較・テストの品質の道具・自動マージの前と後のやり直し・ベースの check は、外に書けず、許していない接続先に接続できない（#372）", (t) => {
  const {
    f,
    run: start,
    probes,
  } = project(
    "stages",
    // 効かない OS では、外で動かす段の設定があっても人に回さないことも確かめる
    sandboxed ? {} : { outside: ["perf", "complexity"] },
  );
  f.sideCommit({ "app/src/other.txt": "other\n" });
  const result = start(1, [codeWorker(f, true), evaluator]);
  const run = runOf(f, 1);
  const list = probes();
  const detail = `${list.map((p) => JSON.stringify(p)).join("\n")}\n${JSON.stringify(run.sandbox, null, 2)}\n${result.detail}`;

  if (sandboxed && skipUnlessActive(t, run, detail)) return;
  assert.equal(result.status, 0, detail);
  assert.equal(run.merge?.status, "merged", `${JSON.stringify(run.merge, null, 2)}\n${detail}`);
  // どの段も動いた
  for (const stage of ["check", "complexity", "mutation", "perf"]) {
    assert.ok(
      list.some((p) => p.stage === stage),
      `${stage} の記録がありません\n${detail}`,
    );
  }
  if (!sandboxed) {
    // 効かない OS：理由を残して、いまの守りで進む。包まずに測ったことも残す
    assert.equal(run.sandbox?.status, "unavailable", detail);
    assert.match(run.sandbox?.reason ?? "", /Windows のネイティブでは効きません/, detail);
    assert.equal(run.perf?.sandbox, "off", detail);
    assert.deepEqual(run.sandbox?.commands, [], detail);
    assert.deepEqual(run.approval?.hits, [], detail);
    assert.ok(list.every((p) => !p.inside && p.caches.every((c) => !toolPlace(c))));
    return;
  }

  // どの段の、どの起動も、中で動いて、外への書き込みと接続が止まった
  for (const p of list) {
    assert.deepEqual(
      { inside: p.inside, wrote: p.wrote, connected: p.connected },
      { inside: true, wrote: false, connected: false },
      `${p.stage}（${p.head}）\n${detail}`,
    );
  }
  assert.equal(existsSync(outsideFile), false, detail);
  // check は、ベースのコミット・判定したコミット・ベースを取り込んだコミット・マージ後のベースのどれでも包まれた
  const checkHeads = new Set(list.filter((p) => p.stage === "check").map((p) => p.head));
  for (const [name, head] of [
    ["ベース", run.base.commit],
    ["判定したコミット", run.attempts.at(-1)?.headCommit],
    ["取り込んだコミット", run.merge?.rounds[0]?.commit],
    ["マージ後のベース", run.merge?.afterMerge?.commit],
  ] as const) {
    assert.ok(head && checkHeads.has(head), `${name}（${head}）の check がありません\n${detail}`);
  }
  // 性能の比較は、新旧の両方を包む
  assert.equal(new Set(list.filter((p) => p.stage === "perf").map((p) => p.cwd)).size, 2, detail);
  assert.equal(run.perf?.sandbox, "inside", detail);
  // 道具の置き場所は起動ごとに分けた実行ごとの場所で、終わったら消えている
  const caches = (stage: string): string[] =>
    list
      .filter((p) => p.stage === stage)
      .flatMap((p) => p.caches)
      .filter(toolPlace);
  assert.ok(caches("complexity").length >= 2, detail);
  assert.ok(caches("mutation").length >= 1, detail);
  for (const cache of [...caches("complexity"), ...caches("mutation")]) {
    assert.equal(existsSync(cache), false, `${cache} が残っています\n${detail}`);
  }
  // 記録：段ごとの許した接続先と、止めた接続先
  const hostsOf = (stage: string) => run.sandbox?.network.find((n) => n.stage === stage)?.hosts;
  assert.deepEqual(hostsOf("perf"), [], detail);
  assert.deepEqual(hostsOf("complexity"), ["files.pythonhosted.org", "pypi.org"], detail);
  assert.deepEqual(hostsOf("mutation"), ["registry.npmjs.org"], detail);
  for (const stage of ["check", "complexity", "mutation", "perf"]) {
    const commands = run.sandbox?.commands.filter((c) => c.stage === stage) ?? [];
    assert.ok(commands.length > 0 && commands.every((c) => c.status === "sandboxed"), detail);
    assert.ok(
      commands.some((c) => c.denied.some((line) => line.includes("example.com"))),
      `${stage} の止めた接続先が記録されていません\n${detail}`,
    );
  }
  const [pr] = f.state().pullRequests ?? [];
  assert.match(pr?.body ?? "", /新旧ともサンドボックスの中で測りました/, detail);
});
