/**
 * ビルドした起動部分（dist/claude.js）を、偽の claude で E2E として確かめる。
 * ランナーが作業役を起動する流れ（git の作業ディレクトリで、ファイルを書き換えてコミットし、
 * 結果と実行記録を受け取る）をそのまま通す。本物の claude は呼ばない。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type * as Claude from "./claude.ts";
import type { FakeScript } from "./testing/fake-claude.ts";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const built = join(packageDir, "dist", "claude.js");
const fakeClaude = fileURLToPath(new URL("./testing/fake-claude.ts", import.meta.url));
const workDir = mkdtempSync(join(tmpdir(), "okloom-claude-e2e-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test("偽の claude はビルドの成果物に入らない", () => {
  assert.ok(existsSync(built), `${built} がありません。先に npm run build を実行してください`);
  assert.equal(existsSync(join(packageDir, "dist", "testing")), false);
});

test("ビルドした起動部分で、偽の claude がファイルを書き換えてコミットし、結果と記録を返す", async () => {
  const { runClaude }: typeof Claude = await import(pathToFileURL(built).href);

  const repo = join(workDir, "repo");
  mkdirSync(repo);
  git(["init", "--quiet", "--initial-branch=main"], repo);
  git(["config", "user.name", "okloom-test"], repo);
  git(["config", "user.email", "okloom-test@example.invalid"], repo);
  git(["config", "commit.gpgsign", "false"], repo);
  writeFileSync(join(repo, "README.md"), "# sample\n");
  git(["add", "-A"], repo);
  git(["commit", "--quiet", "-m", "init"], repo);

  const script: FakeScript = {
    version: "2.1.341 (Claude Code)",
    runs: [
      {
        expect: { agent: "okloom:worker", promptIncludes: ["Issue #1"] },
        writeFiles: { "src/feature.txt": "implemented\n" },
        commands: [
          ["git", "add", "-A"],
          ["git", "commit", "--quiet", "-m", "feature を足す"],
        ],
        result: "feature を足してコミットしました",
        costUsd: 0.42,
      },
    ],
  };
  const scriptFile = join(workDir, "script.json");
  writeFileSync(scriptFile, JSON.stringify(script));
  const recordFile = join(workDir, "runs", "run-1", "worker-1.json");

  const result = await runClaude({
    cwd: repo,
    prompt: "Issue #1 のゴール・理由・完了条件",
    timeoutMs: 60_000,
    agent: "okloom:worker",
    allowedTools: ["Read", "Edit", "Bash(git *)"],
    env: { ...process.env, OKLOOM_CLAUDE: fakeClaude, OKLOOM_FAKE_CLAUDE_SCRIPT: scriptFile },
    recordFile,
  });

  assert.ok(result.ok, result.ok ? "" : result.reason);
  assert.equal(result.output.result, "feature を足してコミットしました");
  assert.equal(result.output.costUsd, 0.42);
  assert.match(result.output.sessionId, /^[0-9a-f-]{36}$/);
  assert.equal(git(["log", "-1", "--format=%s"], repo).trim(), "feature を足す");
  assert.equal(git(["status", "--porcelain"], repo), "");

  const record = JSON.parse(readFileSync(recordFile, "utf8"));
  assert.equal(record.claudeVersion, "2.1.341 (Claude Code)");
  assert.equal(record.command, fakeClaude);
  assert.deepEqual(record.args, [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-hook-events",
    "--settings",
    '{"disableClaudeAiConnectors":true}',
    "--agent",
    "okloom:worker",
    "--allowedTools",
    "Read,Edit,Bash(git *)",
  ]);
  assert.equal(record.outcome, "ok");
});
