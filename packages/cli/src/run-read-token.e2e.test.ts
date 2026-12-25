/**
 * 公開にも使えるレジストリのトークンを作業役と検証のコマンドに渡さず、人が別名（`OKLOOM_READ_<名前>`）で置いた読み取り専用の
 * トークンだけを渡すことと、その値が記録・ログ・PR に残らないことを `okloom run` で確かめる（docs/decisions.md「#418」）。
 * 共通の準備は testing/run-e2e-fixture.ts にある。
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readRunRecords, runsDirOf } from "./records.ts";
import {
  evaluator,
  issueOf,
  NPM_READ_TOKEN,
  pluginDir,
  scenario,
  user,
  workDir,
  worker,
} from "./testing/run-e2e-fixture.ts";

const PUBLISH_TOKEN = "fake-publish-0123456789abcdef";

const runOf = (issue: number) => {
  const run = readRunRecords(runsDirOf(user)).runs.find((r) => r.run.issue.number === issue)?.run;
  return run === undefined ? null : { run, dir: join(runsDirOf(user), run.runId) };
};

/** 偽の claude が、作業役の環境で動かしたコマンドの記録 */
const triesOf = (name: string): string => join(workDir, name, "claude-script.json.tries.jsonl");

/** ディレクトリの中で、文字列を含むファイル */
function filesWith(dir: string, text: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => readFileSync(path).includes(text));
}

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
          {
            name: "worker-env",
            command: [
              process.execPath,
              "-e",
              `process.exit(process.env.NPM_TOKEN === ${JSON.stringify(NPM_READ_TOKEN)} && !Object.keys(process.env).some((n) => n.startsWith("OKLOOM_READ_")) ? 0 : 1)`,
            ],
          },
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
  const found = runOf(418);
  assert.ok(found, result.detail);
  const { run, dir } = found;
  assert.deepEqual(
    run.attempts.map((a) => a.outcome),
    ["gate_failed", "passed"],
    result.detail,
  );
  assert.deepEqual(run.readTokens, ["NPM_TOKEN"], result.detail);

  const [tried] = readFileSync(triesOf("read-token"), "utf8").trim().split("\n");
  assert.equal(JSON.parse(tried ?? "").status, 0, result.detail);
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
  for (const value of [NPM_READ_TOKEN, PUBLISH_TOKEN]) {
    assert.deepEqual(filesWith(dir, value), [], result.detail);
    assert.ok(!JSON.stringify(s.state()).includes(value), result.detail);
    assert.ok(!`${result.stdout}${result.stderr}`.includes(value));
  }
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
  const found = runOf(419);
  assert.ok(found, result.detail);
  assert.match(found.run.environmentFailure?.reason ?? "", /OKLOOM_READ_NPM_TOKEN/, result.detail);
  assert.equal(found.run.readTokens, undefined, result.detail);
  assert.deepEqual(found.run.attempts, [], result.detail);
  assert.deepEqual(filesWith(found.dir, PUBLISH_TOKEN), [], result.detail);
  assert.equal(existsSync(triesOf("read-token-withheld")), false, result.detail);
});
