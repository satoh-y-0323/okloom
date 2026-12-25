/** 偽の claude が、落ちた原因をエラー出力の最後の 1 行に残し、一時ファイルを残さないこと */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { FakeRun } from "./fake-claude.ts";

const fakeClaude = fileURLToPath(new URL("./fake-claude.ts", import.meta.url));
const workDir = mkdtempSync(join(tmpdir(), "okloom-fake-claude-test-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

/** 台本の 1 回分を動かし、終了コード・エラー出力の最後の行・一時ディレクトリに残ったものを返す */
function launch(name: string, run: FakeRun) {
  const cwd = join(workDir, name);
  const temp = join(cwd, "temp");
  mkdirSync(join(cwd, "dir"), { recursive: true });
  mkdirSync(temp);
  const script = join(cwd, "script.json");
  writeFileSync(script, JSON.stringify({ runs: [run] }));
  const settings = JSON.stringify({ disableClaudeAiConnectors: true });
  const args = ["-p", "--output-format", "json", "--settings", settings];
  const result = spawnSync(process.execPath, [fakeClaude, ...args], {
    cwd,
    encoding: "utf8",
    input: "x",
    env: {
      ...process.env,
      OKLOOM_FAKE_CLAUDE_SCRIPT: script,
      ENABLE_CLAUDEAI_MCP_SERVERS: "false",
      TMPDIR: temp,
      TEMP: temp,
      TMP: temp,
    },
  });
  return {
    status: result.status,
    last: result.stderr.trim().split("\n").at(-1) ?? "",
    left: readdirSync(temp),
  };
}
const node = (code: string) => ["node", "-e", code];

test("コマンドの一時ファイルを残さず、落ちたコマンドのエラー出力を最後の 1 行に入れる", () => {
  const passed = launch("passed", { commands: [node(""), node("console.error('途中')")] });
  assert.deepEqual([passed.status, passed.left], [0, []], passed.last);
  const failed = launch("failed", { commands: [node("console.error('原因');process.exit(3)")] });
  assert.deepEqual([failed.status, failed.left], [2, []], failed.last);
  assert.match(failed.last, /^fake-claude: コマンドが失敗しました.*: 3: 原因$/);
});

test("例外で落ちたら、例外の文を最後の 1 行に出す", () => {
  // ディレクトリをファイルとして書こうとして落ちる
  const thrown = launch("thrown", { writeFiles: { dir: "x" } });
  assert.equal(thrown.status, 1, thrown.last);
  assert.match(thrown.last, /^fake-claude: 例外で落ちました: E[A-Z]+/);
});
