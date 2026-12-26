/**
 * 公開にも使えるレジストリのトークンを作業役と検証のコマンドに渡さず、人が別名（`OKLOOM_READ_<名前>`）で置いた読み取り専用の
 * トークンだけを渡すことと、その値が記録・ログ・PR に残らないことを `okloom run` で確かめる（docs/decisions.md「#418」）。
 * 共通の準備は testing/run-e2e-fixture.ts、確かめの部品は testing/secret-e2e.ts にある。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runsDirOf } from "./records.ts";
import {
  evaluator,
  issueOf,
  pluginDir,
  runsOf,
  scenario,
  user,
  worker,
} from "./testing/run-e2e-fixture.ts";
import { assertNotLeaked, expectEnv, NPM_READ_TOKEN } from "./testing/secret-e2e.ts";

const PUBLISH_TOKEN = "fake-publish-0123456789abcdef";

test("読み取り専用の別名：元の名前で setup・作業役・hook・ゲートに渡し、名前だけを記録に残し、値はどこにも残さない", () => {
  const s = scenario(
    "read-token",
    [issueOf(418, "value を ok にする", ["okloom", "example:read-token"])],
    [
      // 1 回目は check が落ち、値を含む出力が Stop hook の記録とゲートの指摘に入る
      {
        ...worker("broken"),
        stopHook: true,
        tryCommands: [
          expectEnv("worker", { NPM_TOKEN: NPM_READ_TOKEN, OKLOOM_READ_NPM_TOKEN: undefined }),
        ],
        trace: [{ tool: "Bash", input: { command: `echo ${NPM_READ_TOKEN}` } }],
      },
      { ...worker("ok"), result: `終わりました（${NPM_READ_TOKEN}）` },
      evaluator(true),
    ],
    {},
    "read-token",
    {
      OKLOOM_PLUGIN_DIR: pluginDir,
      NPM_TOKEN: PUBLISH_TOKEN,
      OKLOOM_READ_NPM_TOKEN: NPM_READ_TOKEN,
    },
  );
  const result = s.run("--no-merge");
  assert.equal(result.status, 0, result.detail);
  assert.match(result.stdout, /読み取り専用として置かれたトークンを.*: NPM_TOKEN（/, result.detail);
  const run = runsOf(418)[0]?.run;
  assert.ok(run, result.detail);
  const dir = join(runsDirOf(user), run.runId);
  assert.deepEqual(
    run.attempts.map((a) => a.outcome),
    ["gate_failed", "passed"],
    result.detail,
  );
  assert.deepEqual(run.readTokens, ["NPM_TOKEN"], result.detail);

  assert.deepEqual(s.tries(), [["worker", 0]], result.detail);
  // Stop hook の check も同じ値を受け取り、出力は伏せて残す
  assert.match(
    readFileSync(join(dir, "hooks", "stop-hook.jsonl"), "utf8"),
    /show \[REDACTED:NPM_TOKEN\]/,
    result.detail,
  );
  assert.match(
    readFileSync(join(dir, "setup", "setup-1.log"), "utf8"),
    /token=\[REDACTED:NPM_TOKEN\]/,
    result.detail,
  );
  assertNotLeaked([NPM_READ_TOKEN, PUBLISH_TOKEN], { dir, state: s.state(), result });
});

test("別名を置かずに setup が落ちたら、渡さなかった名前と別名の置き方を案内し、作業役を起動しない", () => {
  const s = scenario(
    "read-token-withheld",
    [issueOf(419, "value を ok にする", ["okloom", "example:read-token"])],
    [],
    {},
    "read-token",
    { NPM_TOKEN: PUBLISH_TOKEN },
  );
  const result = s.run("--no-merge");
  assert.notEqual(result.status, 0, result.detail);
  assert.match(result.stderr, /NPM_TOKEN .*OKLOOM_READ_NPM_TOKEN に置いて/, result.detail);
  const run = runsOf(419)[0]?.run;
  assert.ok(run, result.detail);
  assert.match(run.environmentFailure?.reason ?? "", /OKLOOM_READ_NPM_TOKEN/, result.detail);
  assert.equal(run.readTokens, undefined, result.detail);
  assert.deepEqual(run.attempts, [], result.detail);
  const dir = join(runsDirOf(user), run.runId);
  assertNotLeaked([PUBLISH_TOKEN], { dir, state: s.state(), result });
  assert.deepEqual(s.calls(), [], result.detail);
});
