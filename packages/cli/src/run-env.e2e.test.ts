/**
 * `okloom run` がプロジェクトの check と E2E に、ランナーの内部の環境変数を見せないことを確かめる（#337）。
 * Okloom 自身を `okloom run --project .` で処理したとき、作業役の環境の OKLOOM_RUN_ID などと検証ゲートの
 * OKLOOM_BASELINE_REPORT がテストに漏れ、変更と関係のないテストが落ちた。本物の Claude Code が作業役に渡す
 * CLAUDE_PROJECT_DIR もテストまで受け継がれ、テストが動かした PreToolUse hook が本物のリポジトリに記録を書いた。
 * 作業役の起動の前に動かす setup で入れた依存が、同じ check に見えることも確かめる（M4 #152）。
 * 共通の準備は testing/run-e2e-fixture.ts にある。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readRunRecords, runsDirOf } from "./records.ts";
import {
  evaluator,
  git,
  identity,
  issueOf,
  pluginDir,
  scenario,
  user,
  workDir,
  worker,
  write,
} from "./testing/run-e2e-fixture.ts";

const readLines = (file: string): Record<string, unknown>[] =>
  readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);

test("ランナーの環境変数と setup：環境変数を Stop hook とゲートの check・E2E に見せず、hook は作業役の worktree のリポジトリに記録を書く（#337）。作業役の前に動かした setup の依存が check に見える（M4 #152）", () => {
  // ランナーを動かした Claude Code のプロジェクト（Okloom 自身を処理した作業役の worktree の代わり）
  const outer = join(workDir, "outer-project");
  mkdirSync(outer, { recursive: true });
  git(["init", "--quiet", "--initial-branch=main"], outer);
  identity(outer);
  write(outer, { "README.md": "# outer\n" });
  git(["add", "-A"], outer);
  git(["commit", "--quiet", "-m", "init"], outer);
  const outerCommon = git(
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    outer,
  ).trim();

  const s = scenario(
    "runner-env",
    [issueOf(90, "value を ok にする", ["okloom", "example:runner-env"])],
    [
      {
        ...worker("ok", ["`node setup.mjs`", "`npx` などを前に付けないでください"]),
        // 本物の claude と同じく、--plugin-dir のプラグインの Stop hook と PreToolUse hook を動かす
        stopHook: true,
        preToolUseHook: true,
        // hook が止めて記録に残す操作（記録の置き場所と、設定を読めたかを確かめる）
        trace: [{ tool: "Bash", input: { command: "git push" } }],
      },
      evaluator(true),
    ],
    {},
    "runner-env",
    { OKLOOM_PLUGIN_DIR: pluginDir, CLAUDE_PROJECT_DIR: outer },
  );
  const result = s.run("--no-merge");
  assert.equal(result.status, 0, result.detail);
  const run = readRunRecords(runsDirOf(user)).runs.find((r) => r.run.issue.number === 90)?.run;
  assert.ok(run, result.detail);
  assert.equal(run.status, "pr_created", result.detail);
  assert.deepEqual(
    run.attempts.map((a) => a.outcome),
    ["passed"],
    result.detail,
  );
  const runDir = join(runsDirOf(user), run.runId);

  // 作業役を起動する前に setup を動かし、続けてベースのコミットの check が通ってから起動した（#152・#321）
  assert.match(
    result.stdout,
    /作業役の起動の前に setup を動かします: node setup\.mjs\n[\s\S]*ベースのコミットで check を動かします: node deps-check\.mjs[\s\S]*1 回目：作業役を起動します/,
    result.detail,
  );
  assert.match(readFileSync(join(runDir, "setup", "setup-1.log"), "utf8"), /setup: installed/);
  assert.equal(run.environmentFailure, null);
  assert.equal(run.baseCheck?.status, "passed", result.detail);
  assert.deepEqual(
    run.baseCheck?.commands.map((c) => [c.command, c.exitCode]),
    [
      ["node deps-check.mjs", 0],
      ["node check.mjs", 0],
      ["node no-runner-env.mjs", 0],
    ],
    result.detail,
  );

  // Stop hook の check は、作業役の環境の OKLOOM_ の変数を見ず、setup の依存があるので通した
  assert.deepEqual(
    readLines(join(runDir, "hooks", "stop-hook.jsonl")).map((r) => [r.decision, r.problems]),
    [["pass", []]],
    result.detail,
  );
  // 検証ゲートの check と E2E は、OKLOOM_BASELINE_REPORT などを見ずに通した
  const gate = JSON.parse(readFileSync(join(runDir, "gate-1", "gate.json"), "utf8")) as {
    ok: boolean;
    commands: { command: string; exitCode: number | null }[];
  };
  assert.equal(gate.ok, true, result.detail);
  assert.deepEqual(
    gate.commands.filter((c) => c.command === "node no-runner-env.mjs").map((c) => c.exitCode),
    [0, 0],
    result.detail,
  );

  // PreToolUse hook は作業役の worktree のリポジトリ（user）の実行記録の置き場所に書き、設定を読めた（problems がない）
  const preToolUse = readLines(join(runDir, "hooks", "pre-tool-use-hook.jsonl"));
  assert.deepEqual(
    preToolUse.map((r) => [r.toolName, r.decision, r.problems]),
    [["Bash", "deny", []]],
    result.detail,
  );
  // ランナーを動かした Claude Code のプロジェクトには何も書かない
  assert.equal(existsSync(join(outerCommon, "okloom")), false, result.detail);
});
