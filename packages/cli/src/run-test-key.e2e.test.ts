/**
 * LLM の API の鍵をプロジェクトのコマンドに渡さず、人が別名（`OKLOOM_TEST_<名前>`）で置いたものだけを作業役・Stop hook・
 * ベースの check・検証ゲートに渡すこと、評価役には渡さないこと、渡した値と渡さなかった名前が人目に触れる所に出ないことを
 * `okloom run` で確かめる（docs/decisions.md「#460」）。共通の準備は testing/run-e2e-fixture.ts にある。
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readRunRecords, runsDirOf } from "./records.ts";
import {
  evaluator,
  issueOf,
  LLM_TEST_KEYS,
  pluginDir,
  scenario,
  user,
  workDir,
  worker,
} from "./testing/run-e2e-fixture.ts";

const OWN_KEY = "fake-own-0123456789abcdef";

/** 環境変数が決めた値（undefined なら、ない）かを確かめるコマンド */
const expectEnv = (name: string, expected: Readonly<Record<string, string | undefined>>) => ({
  name,
  command: [
    process.execPath,
    "-e",
    `const wrong = ${JSON.stringify(Object.entries(expected).map(([k, v]) => [k, v ?? null]))}.filter(([k, v]) => (process.env[k] ?? null) !== v); if (wrong.length > 0) { console.error(wrong.map(([k]) => k).join(",")); process.exit(1); }`,
  ],
});

test("LLM の鍵：別名で置いたものだけを作業役・hook・ゲートに渡し、評価役には渡さず、名前は手元だけに残す", () => {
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
        ],
      },
      { ...worker("ok"), result: `終わりました（${LLM_TEST_KEYS.ANTHROPIC_API_KEY}）` },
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
    },
  );
  const result = s.run("--no-merge");
  assert.equal(result.status, 0, result.detail);
  assert.match(result.stdout, /渡します: ANTHROPIC_API_KEY・OPENAI_API_KEY（/, result.detail);
  const runs = readRunRecords(runsDirOf(user)).runs.map((loaded) => loaded.run);
  const run = runs.find((r) => r.issue.number === 460);
  assert.ok(run, result.detail);
  assert.deepEqual(
    run.attempts.map((a) => a.outcome),
    ["gate_failed", "passed"],
    result.detail,
  );
  assert.deepEqual(run.testKeys, ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"], result.detail);
  assert.deepEqual(run.withheldKeys, ["GEMINI_API_KEY"], result.detail);

  const tries = readFileSync(join(workDir, "test-key", "claude-script.json.tries.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    tries.map(({ name, status }) => [name, status]),
    [
      ["worker", 0],
      ["evaluator", 0],
    ],
    result.detail,
  );
  // Stop hook の check も検証ゲートと同じ値を受け取り、出力は伏せて残す
  const dir = join(runsDirOf(user), run.runId);
  assert.match(
    readFileSync(join(dir, "hooks", "stop-hook.jsonl"), "utf8"),
    /show \[REDACTED:OPENAI_API_KEY\]\\nshow \[REDACTED:ANTHROPIC_API_KEY\]/,
    result.detail,
  );

  // 渡さなかった名前は、落ちたときに端末に 1 回だけ出し、作業役への差し戻しと Issue・PR には出さない
  assert.equal(result.stderr.split("OKLOOM_TEST_GEMINI_API_KEY").length, 2, result.detail);
  const feedback = run.attempts.map((a) => a.feedback ?? "").join("\n");
  assert.match(feedback, /show \[REDACTED:OPENAI_API_KEY\]/, result.detail);
  assert.doesNotMatch(feedback, /GEMINI_API_KEY/, result.detail);
  const published = JSON.stringify(s.state());
  assert.doesNotMatch(published, /GEMINI_API_KEY/, result.detail);

  const files = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
  for (const value of [OWN_KEY, ...Object.values(LLM_TEST_KEYS)]) {
    assert.deepEqual(
      files.filter((path) => readFileSync(path).includes(value)),
      [],
      result.detail,
    );
    assert.ok(!published.includes(value), result.detail);
    assert.ok(!`${result.stdout}${result.stderr}`.includes(value));
  }
});
