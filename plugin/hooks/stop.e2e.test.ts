// hooks.json に書いた通りに Stop hook を起動し、Claude Code と同じ形の入力を渡して確かめる。
// プラグインは install のときにビルドも npm install もされず、リポジトリの外（~/.claude/plugins の下）に置かれるので、
// plugin/ だけを一時ディレクトリに写し、そこから動かす。本物の claude は呼ばない。

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { systemFallbackEncoding } from "../lib/output-encoding.ts";

const pluginSource = fileURLToPath(new URL("..", import.meta.url));
const tempRoot = mkdtempSync(join(tmpdir(), "okloom-stop-e2e-"));
after(() => rmSync(tempRoot, { recursive: true, force: true }));

const pluginRoot = join(tempRoot, "plugin");
/** hooks.json に書く、プラグインの場所の置き換え文字列。 */
const PLUGIN_ROOT_VAR = ["$", "{CLAUDE_PLUGIN_ROOT}"].join("");
cpSync(pluginSource, pluginRoot, {
  recursive: true,
  filter: (source) => !source.endsWith(".test.ts"),
});

type CommandHook = { type: string; command: string; args?: string[]; timeout?: number };
const hooksJson = JSON.parse(readFileSync(join(pluginRoot, "hooks", "hooks.json"), "utf8")) as {
  hooks: { Stop?: { matcher?: string; hooks: CommandHook[] }[] };
};

function stopHook(): CommandHook {
  const hook = hooksJson.hooks.Stop?.[0]?.hooks[0];
  assert.ok(hook, "hooks.json に Stop hook がない");
  return hook;
}

/** Claude Code と同じように、exec form で ${CLAUDE_PLUGIN_ROOT} を置き換えて起動する。 */
function runHook(input: unknown, env: Record<string, string>) {
  const hook = stopHook();
  const expand = (value: string) => value.replaceAll(PLUGIN_ROOT_VAR, pluginRoot);
  const result = spawnSync(expand(hook.command), (hook.args ?? []).map(expand), {
    input: JSON.stringify(input),
    encoding: "utf8",
    env: { ...cleanEnv(), CLAUDE_PLUGIN_ROOT: pluginRoot, OKLOOM_HOOK_RECORDS: "hooks", ...env },
    timeout: 60_000,
  });
  assert.equal(result.status, 0, `hook が失敗した: ${result.stderr}`);
  return result.stdout.trim() === "" ? {} : JSON.parse(result.stdout);
}

/** テストを動かしている環境の OKLOOM_* を持ち込まない。 */
function cleanEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        !entry[0].startsWith("OKLOOM_") && entry[1] !== undefined,
    ),
  );
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=okloom-test", "-c", "user.email=test@example.com", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

function makeRepo(checkCommands = [`node -e "require('fs').accessSync('ok.txt')"`]): {
  repo: string;
  base: string;
} {
  const repo = mkdtempSync(join(tempRoot, "repo-"));
  git(repo, "init", "-q", "-b", "main");
  mkdirSync(join(repo, ".okloom"));
  writeFileSync(
    join(repo, ".okloom", "config.json"),
    JSON.stringify({
      version: 1,
      check: { commands: checkCommands },
      e2e: { commands: ["echo e2e"], evidence: ["out/"] },
      issueLabels: ["okloom"],
    }),
  );
  writeFileSync(join(repo, "ok.txt"), "ok\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  return { repo, base: git(repo, "rev-parse", "HEAD") };
}

function stopInput(cwd: string) {
  return {
    session_id: "0b1c2d3e-0000-4000-8000-000000000000",
    transcript_path: join(cwd, "t.jsonl"),
    cwd,
    permission_mode: "acceptEdits",
    hook_event_name: "Stop",
    stop_hook_active: false,
    last_assistant_message: "done",
    background_tasks: [],
    session_crons: [],
  };
}

test("hooks.json は Stop hook を exec form の node で、プラグインの中の .ts を指す", () => {
  const hook = stopHook();
  assert.equal(hook.type, "command");
  assert.equal(hook.command, "node");
  assert.deepEqual(hook.args, [`${PLUGIN_ROOT_VAR}/hooks/stop.ts`]);
});

test("OKLOOM_RUN_ID がなければ、何も出力せずに終わる", () => {
  const { repo } = makeRepo();
  writeFileSync(join(repo, "dirty.txt"), "x");
  assert.deepEqual(runHook(stopInput(repo), {}), {});
});

test("作業役として起動されたら、未コミットで止め、上限を超えたら通す", () => {
  const { repo, base } = makeRepo();
  const env = { OKLOOM_RUN_ID: "e2e-run", OKLOOM_BASE_COMMIT: base, OKLOOM_PROJECT_DIR: "." };
  assert.deepEqual(runHook(stopInput(repo), env), {});

  writeFileSync(join(repo, "dirty.txt"), "x");
  const first = runHook(stopInput(repo), env);
  assert.equal(first.decision, "block");
  assert.match(first.reason, /dirty\.txt/);
  assert.equal(runHook(stopInput(repo), env).decision, "block");
  const third = runHook(stopInput(repo), env);
  assert.equal(third.decision, undefined);
  assert.match(third.systemMessage, /通しました/);

  const log = join(git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"), "okloom");
  const lines = readFileSync(join(log, "runs", "e2e-run", "hooks", "stop-hook.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line).decision);
  assert.deepEqual(lines, ["pass", "block", "block", "over_limit"]);
});

/** 記録（stop-hook.jsonl）の行 */
function records(repo: string, runId: string): { decision: string; problems: string[] }[] {
  const log = join(git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"), "okloom");
  return readFileSync(join(log, "runs", runId, "hooks", "stop-hook.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

// 依存が入っていない worktree の tsc のように、ベースのままで見つからないコマンド
const MISSING_COMMAND = "okloom-missing-tool-135";

test("何も変えていなければ、依存がなくて落ちる check を動かさずに通す（M4 #135）", () => {
  const { repo, base } = makeRepo([MISSING_COMMAND]);
  const env = {
    OKLOOM_RUN_ID: "e2e-no-changes",
    OKLOOM_BASE_COMMIT: base,
    OKLOOM_PROJECT_DIR: ".",
  };
  assert.deepEqual(runHook(stopInput(repo), env), {});
  assert.deepEqual(
    records(repo, "e2e-no-changes").map((r) => [r.decision, r.problems]),
    [["pass", []]],
  );

  // 変更をコミットしたら、check を動かして止める
  writeFileSync(join(repo, "changed.txt"), "x");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "change");
  const blocked = runHook(stopInput(repo), env);
  assert.equal(blocked.decision, "block");
  assert.match(blocked.reason, new RegExp(MISSING_COMMAND));
});

test("日本語の Windows で cmd.exe が出すエラーは、止める理由と記録で文字化けしない（M4 #135）", {
  skip:
    systemFallbackEncoding() === "shift_jis" ? false : "ANSI コードページが 932 の Windows だけ",
}, () => {
  const { repo, base } = makeRepo([MISSING_COMMAND]);
  writeFileSync(join(repo, "changed.txt"), "x");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "change");
  const env = { OKLOOM_RUN_ID: "e2e-cp932", OKLOOM_BASE_COMMIT: base, OKLOOM_PROJECT_DIR: "." };
  const blocked = runHook(stopInput(repo), env);
  assert.equal(blocked.decision, "block");
  // cmd.exe の「'…' は、内部コマンドまたは外部コマンド、…として認識されていません。」
  assert.match(blocked.reason, /内部コマンドまたは外部コマンド/);
  assert.doesNotMatch(blocked.reason, /\uFFFD/);
  assert.match(records(repo, "e2e-cp932")[0]?.problems[0] ?? "", /内部コマンドまたは外部コマンド/);
});
