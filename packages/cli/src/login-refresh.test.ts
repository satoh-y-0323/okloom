import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  LOGIN_REFRESH_PROMPT,
  LOGIN_REFRESH_SYSTEM_PROMPT,
  type LoginRefresh,
  refreshLogin,
} from "./login-refresh.ts";
import type { FakeCall, FakeRun } from "./testing/fake-claude.ts";

const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "okloom-login-refresh-")));
after(() => rmSync(dir, { recursive: true, force: true }));
const fakeClaude = fileURLToPath(new URL("./testing/fake-claude.ts", import.meta.url));

const jsonLines = <T>(file: string): T[] =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as T)
    : [];

let count = 0;
async function refresh(
  authMethod: string,
  run: FakeRun,
  env: NodeJS.ProcessEnv = {},
): Promise<{
  result: LoginRefresh;
  calls: FakeCall[];
  launches: { args: string[] }[];
  parent: string;
}> {
  const root = join(dir, String(++count));
  const parent = join(root, "worktrees");
  mkdirSync(parent, { recursive: true });
  const script = join(root, "script.json");
  writeFileSync(script, JSON.stringify({ runs: [run] }));
  const result = await refreshLogin({
    before: "worker",
    attempt: 1,
    parentDir: parent,
    maxBudgetUsd: 1.5,
    env: {
      ...process.env,
      OKLOOM_CLAUDE: fakeClaude,
      OKLOOM_FAKE_CLAUDE_SCRIPT: script,
      OKLOOM_FAKE_CLAUDE_AUTH_METHOD: authMethod,
      ...env,
    },
  });
  return {
    result,
    calls: jsonLines(`${script}.calls.jsonl`),
    launches: jsonLines(`${script}.launches.jsonl`),
    parent,
  };
}

test("外の依頼は決まった文だけを渡し、ツール・MCP・プラグイン・設定・hook・CLAUDE.md を効かせない", async () => {
  const { result, calls, parent } = await refresh(
    "claude.ai",
    { result: "ok", costUsd: 0.001 },
    {
      OKLOOM_PLUGIN_DIR: join(dir, "plugin"),
      OKLOOM_RUN_ID: "run-id",
      OKLOOM_BASE_COMMIT: "base",
      OKLOOM_PROJECT_DIR: "app",
      OKLOOM_STAGING_TOKEN: "staging",
      GH_TOKEN: "gh",
      GITHUB_TOKEN: "github",
    },
  );
  assert.equal(calls.length, 1);
  const [call] = calls as [FakeCall];
  assert.deepEqual(call.args, [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-hook-events",
    "--settings",
    '{"disableClaudeAiConnectors":true}',
    "--model",
    "haiku",
    "--max-budget-usd",
    "1.5",
    "--effort",
    "low",
    "--safe-mode",
    "--tools",
    "",
    "--setting-sources",
    "",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--system-prompt",
    LOGIN_REFRESH_SYSTEM_PROMPT,
  ]);
  assert.equal(call.prompt, LOGIN_REFRESH_PROMPT);
  // 環境は作業役と同じく、クラウド・GitHub・ステージングの認証情報を除く。hook の見分けの変数も渡さない
  for (const name of [
    "OKLOOM_RUN_ID",
    "OKLOOM_BASE_COMMIT",
    "OKLOOM_PROJECT_DIR",
    "OKLOOM_STAGING_TOKEN",
  ]) {
    assert.equal(call.env[name], undefined, name);
  }
  for (const name of ["GH_TOKEN", "GITHUB_TOKEN"]) {
    assert.equal(call.gitEnv[name], undefined, name);
  }
  // 毎回作る空のディレクトリで動かし、終わったら消す。親の git のリポジトリは見せない
  assert.equal(dirname(realpathOf(call.cwd)), parent);
  assert.equal(call.gitEnv.GIT_CEILING_DIRECTORIES, parent);
  assert.deepEqual(readdirSync(parent), []);
  const { durationMs, ...record } = result.record;
  assert.ok(durationMs > 0);
  assert.deepEqual(record, {
    before: "worker",
    attempt: 1,
    status: "ok",
    kind: null,
    reason: null,
    costUsd: 0.001,
  });
  assert.equal(result.notLoggedIn, false);
});

/** 消えた後の一時ディレクトリも、親は実体のパスで比べる */
const realpathOf = (path: string): string =>
  join(realpathSync.native(dirname(path)), path.slice(dirname(path).length + 1));

test("claude.ai のログインでない認証なら、依頼を動かさない", async () => {
  for (const method of ["api_key", "oauth_token", "third_party"]) {
    const { result, calls, launches } = await refresh(method, { result: "ok" });
    assert.deepEqual(calls, []);
    assert.deepEqual(
      launches.map((launch) => launch.args),
      [["auth", "status"]],
    );
    assert.equal(result.record.status, "skipped");
    assert.match(result.record.reason ?? "", new RegExp(method));
    assert.equal(result.notLoggedIn, false);
  }
});

test("ログインしていなければ止め、ほかの失敗は理由を残して先に進む", async () => {
  const none = await refresh("none", { isError: true, apiError: "no_credential", result: "x" });
  assert.equal(none.result.notLoggedIn, true);
  assert.equal(none.result.record.kind, "not_logged_in");

  const failed = await refresh("claude.ai", { rawStdout: "", stderr: "overloaded", exitCode: 1 });
  assert.equal(failed.result.notLoggedIn, false);
  assert.equal(failed.result.record.status, "failed");
  assert.equal(failed.result.record.kind, "crashed");
  assert.match(failed.result.record.reason ?? "", /overloaded/);
  assert.equal(failed.result.record.costUsd, null);
});
