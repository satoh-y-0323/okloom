/**
 * LLM の API の鍵をプロジェクトのコマンドに渡さず、人が別名（`OKLOOM_TEST_<名前>`）で置いたものだけを作業役・Stop hook・
 * ベースの check・検証ゲートに渡すこと、評価役には渡さないこと、渡した値と渡さなかった名前が人目に触れる所に出ないことを
 * `okloom run` で確かめる（docs/decisions.md「#460」）。同じ 1 回の実行で、レジストリのトークンは、人が別名
 * （`OKLOOM_READ_<名前>`）で置いた読み取り専用のものだけを setup・作業役・hook・ゲートに渡し、値を残さないことも確かめる
 * （「#418」）。共通の準備は testing/run-e2e-fixture.ts、確かめの部品は testing/secret-e2e.ts にある。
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
import { assertNotLeaked, expectEnv, LLM_TEST_KEYS, NPM_READ_TOKEN } from "./testing/secret-e2e.ts";

const OWN_KEY = "fake-own-0123456789abcdef";
const PUBLISH_TOKEN = "fake-publish-0123456789abcdef";

test("別名で置いた LLM の鍵と読み取り専用のトークン：置いたものだけを渡し、評価役に鍵を渡さず、名前だけを手元に残して値はどこにも残さない", () => {
  const s = scenario(
    "test-key",
    [issueOf(460, "value を ok にする", ["okloom", "example:test-key"])],
    [
      // 1 回目は check が落ち、値を含む出力が Stop hook の記録とゲートの指摘に入る
      {
        ...worker("broken"),
        stopHook: true,
        tryCommands: [
          expectEnv("worker", {
            ANTHROPIC_API_KEY: OWN_KEY,
            OKLOOM_TEST_ANTHROPIC_API_KEY: LLM_TEST_KEYS.ANTHROPIC_API_KEY,
            OPENAI_API_KEY: LLM_TEST_KEYS.OPENAI_API_KEY,
            OKLOOM_TEST_OPENAI_API_KEY: undefined,
            GEMINI_API_KEY: undefined,
          }),
          expectEnv("worker-token", {
            NPM_TOKEN: NPM_READ_TOKEN,
            OKLOOM_READ_NPM_TOKEN: undefined,
          }),
        ],
        trace: [{ tool: "Bash", input: { command: `echo ${NPM_READ_TOKEN}` } }],
      },
      {
        ...worker("ok"),
        result: `終わりました（${LLM_TEST_KEYS.ANTHROPIC_API_KEY} ${NPM_READ_TOKEN}）`,
      },
      {
        ...evaluator(true),
        expect: {
          agent: "okloom:evaluator",
          promptIncludes: ["あなたの環境にはその鍵がありません"],
        },
        tryCommands: [
          expectEnv("evaluator", {
            ANTHROPIC_API_KEY: OWN_KEY,
            OKLOOM_TEST_ANTHROPIC_API_KEY: undefined,
            OPENAI_API_KEY: undefined,
            OKLOOM_TEST_OPENAI_API_KEY: undefined,
            GEMINI_API_KEY: undefined,
          }),
          expectEnv("evaluator-token", {
            NPM_TOKEN: NPM_READ_TOKEN,
            OKLOOM_READ_NPM_TOKEN: undefined,
          }),
        ],
      },
    ],
    {},
    "test-key",
    {
      OKLOOM_PLUGIN_DIR: pluginDir,
      ANTHROPIC_API_KEY: OWN_KEY,
      OPENAI_API_KEY: OWN_KEY,
      GEMINI_API_KEY: OWN_KEY,
      OKLOOM_TEST_OPENAI_API_KEY: LLM_TEST_KEYS.OPENAI_API_KEY,
      OKLOOM_TEST_ANTHROPIC_API_KEY: LLM_TEST_KEYS.ANTHROPIC_API_KEY,
      NPM_TOKEN: PUBLISH_TOKEN,
      OKLOOM_READ_NPM_TOKEN: NPM_READ_TOKEN,
    },
  );
  const result = s.run("--no-merge");
  assert.equal(result.status, 0, result.detail);
  const because = (what: string): string => `${what}\n${result.detail}`;
  assert.match(
    result.stdout,
    /渡します: ANTHROPIC_API_KEY・OPENAI_API_KEY（/,
    because("渡す LLM の鍵の名前を端末に示していません"),
  );
  assert.match(
    result.stdout,
    /読み取り専用として置かれたトークンを.*: NPM_TOKEN（/,
    because("渡すトークンの名前を端末に示していません"),
  );
  const run = runsOf(460)[0]?.run;
  assert.ok(run, result.detail);
  assert.deepEqual(
    run.attempts.map((a) => a.outcome),
    ["gate_failed", "passed"],
    result.detail,
  );
  assert.deepEqual(
    run.testKeys,
    ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"],
    because("渡した LLM の鍵の名前の記録が違います"),
  );
  assert.deepEqual(
    run.withheldKeys,
    ["GEMINI_API_KEY"],
    because("渡さなかった鍵の名前の記録が違います"),
  );
  assert.deepEqual(run.readTokens, ["NPM_TOKEN"], because("渡したトークンの名前の記録が違います"));

  assert.deepEqual(
    s.tries(),
    [
      ["worker", 0],
      ["worker-token", 0],
      ["evaluator", 0],
      ["evaluator-token", 0],
    ],
    because("作業役か評価役の環境が違います（worker・evaluator：LLM の鍵、-token：トークン）"),
  );
  // Stop hook の check も検証ゲートと同じ値を受け取り、出力は伏せて残す
  const dir = join(runsDirOf(user), run.runId);
  const stopHook = readFileSync(join(dir, "hooks", "stop-hook.jsonl"), "utf8");
  assert.match(
    stopHook,
    /show \[REDACTED:OPENAI_API_KEY\]\\nshow \[REDACTED:ANTHROPIC_API_KEY\]/,
    because("Stop hook の check に LLM の鍵が渡っていないか、伏せていません"),
  );
  assert.match(
    stopHook,
    /show \[REDACTED:NPM_TOKEN\]/,
    because("Stop hook の check にトークンが渡っていないか、伏せていません"),
  );
  assert.match(
    readFileSync(join(dir, "setup", "setup-1.log"), "utf8"),
    /token=\[REDACTED:NPM_TOKEN\]/,
    because("setup にトークンが渡っていないか、伏せていません"),
  );

  // 渡さなかった名前は、落ちたときに端末に 1 回だけ出し、作業役への差し戻しと Issue・PR には出さない
  assert.equal(result.stderr.split("OKLOOM_TEST_GEMINI_API_KEY").length, 2, result.detail);
  const feedback = run.attempts.map((a) => a.feedback ?? "").join("\n");
  assert.match(feedback, /show \[REDACTED:OPENAI_API_KEY\]/, result.detail);
  assert.doesNotMatch(feedback, /GEMINI_API_KEY/, result.detail);
  assert.doesNotMatch(JSON.stringify(s.state()), /GEMINI_API_KEY/, result.detail);
  const places = { dir, state: s.state() };
  assertNotLeaked([OWN_KEY, ...Object.values(LLM_TEST_KEYS)], {
    ...places,
    result: { ...result, detail: because("LLM の鍵の値が残っています") },
  });
  assertNotLeaked([NPM_READ_TOKEN, PUBLISH_TOKEN], {
    ...places,
    result: { ...result, detail: because("トークンの値が残っています") },
  });
});
