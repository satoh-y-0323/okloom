/**
 * サンドボックスが止めた書き込みの記録が欠けたときの、案内の `okloom run` の E2E（docs/decisions.md「#407」）。
 *
 * macOS では、止めた操作が OS のログに残らないことがある。止めた操作を 1 件も記録しない偽の srt で同じ場面を起こし、
 * setup の出力から、書けなかった場所と直し方を示すことを確かめる。本物の srt での確かめは
 * run-sandbox-cache-help.e2e.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { SRT_VERSION } from "./sandbox.ts";
import { runCli } from "./testing/cli-run.ts";
import { cliWithFakeSrt } from "./testing/fake-srt.ts";
import {
  configOf,
  evaluator,
  fixture,
  issueOf,
  runArgs,
  runOf,
  worker,
} from "./testing/merge-e2e-fixture.ts";

test("止めた書き込みの記録が 1 件もなくても、setup の出力から、書けなかった場所と直し方を示す（#407）", {
  skip:
    process.platform !== "linux" && process.platform !== "darwin"
      ? "この OS では srt を使おうとしません"
      : false,
}, () => {
  const config = {
    ...configOf("example:app"),
    setup: ["node setup.mjs"],
    modes: { sandbox: "enforce", testQuality: "off" },
  };
  // 家には書かずに、書けなかったときの文だけを出して落ちる
  const setup = `import { homedir } from "node:os";
console.error(\`demo: \${homedir()}/.demo-tool/index: Operation not permitted\`);
process.exit(1);
`;
  const f = fixture("note", {
    "app/.okloom/config.json": `${JSON.stringify(config, null, 2)}\n`,
    "app/setup.mjs": setup,
  });
  f.gh([issueOf(1)]);
  const { args, options } = runArgs(f, "app", [worker("ok"), evaluator]);
  const result = runCli(args, { ...options, entry: cliWithFakeSrt("note", SRT_VERSION) });
  const run = runOf(f, 1);
  const detail = `${JSON.stringify(run.sandbox, null, 2)}\n${result.detail}`;
  assert.equal(run.sandbox?.status, "active", detail);
  assert.deepEqual(run.attempts, [], detail);
  const reason = run.environmentFailure?.reason ?? "";
  for (const text of [reason, result.stderr]) {
    assert.match(text, /出力によると.*`~\/\.demo-tool`.*sandbox\.cacheEnv に足す/, detail);
  }
  // 出力からの推測は、止めた操作の記録に混ぜない
  assert.deepEqual(run.sandbox?.commands.at(-1)?.denied, [], detail);
  // worktree を消した後の close でも、印が届いている（macOS）
  assert.ok(!run.sandbox?.unverified.some((text) => text.includes("読めているか")), detail);
});
