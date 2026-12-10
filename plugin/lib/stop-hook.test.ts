import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { runStopHook, type StopHookEvent, stateDirOf } from "./stop-hook.ts";

const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=okloom-test", "-c", "user.email=test@example.com", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

/** check が「ok.txt があれば通る」設定を、projectDir に置いたリポジトリを作る。ベースのコミット ID を返す。 */
function makeRepo(
  projectDir = ".",
  extra: Record<string, unknown> = {},
): { repo: string; base: string } {
  const repo = mkdtempSync(join(tmpdir(), "okloom-stop-"));
  tempDirs.push(repo);
  git(repo, "init", "-q", "-b", "main");
  mkdirSync(join(repo, projectDir, ".okloom"), { recursive: true });
  writeFileSync(
    join(repo, projectDir, ".okloom", "config.json"),
    JSON.stringify({
      version: 1,
      check: { commands: [`node -e "require('fs').accessSync('ok.txt')"`] },
      e2e: { commands: ["echo e2e"], evidence: ["out/"] },
      issueLabels: ["okloom"],
      ...extra,
    }),
  );
  writeFileSync(join(repo, projectDir, "ok.txt"), "ok\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  return { repo, base: git(repo, "rev-parse", "HEAD") };
}

function envOf(base: string, extra: Record<string, string> = {}) {
  return { OKLOOM_RUN_ID: "run-1", OKLOOM_BASE_COMMIT: base, ...extra };
}

function input(cwd: string, sessionId = "session-1") {
  return {
    session_id: sessionId,
    transcript_path: join(cwd, "transcript.jsonl"),
    cwd,
    permission_mode: "default",
    hook_event_name: "Stop",
    stop_hook_active: false,
    last_assistant_message: "終わりました",
  };
}

function events(repo: string, runId = "run-1"): StopHookEvent[] {
  const file = join(stateDirOf(repo, runId), "stop-hook.jsonl");
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as StopHookEvent);
}

test("OKLOOM_RUN_ID がなければ何もしない（ふだんの Claude Code）", () => {
  const { repo } = makeRepo();
  writeFileSync(join(repo, "dirty.txt"), "x");
  assert.deepEqual(runStopHook(input(repo), { env: {} }), {});
  assert.deepEqual(runStopHook(undefined, { env: { OKLOOM_RUN_ID: "" } }), {});
});

test("チェックが通り、未コミットの変更もなければ通す", () => {
  const { repo, base } = makeRepo();
  assert.deepEqual(runStopHook(input(repo), { env: envOf(base) }), {});
  assert.deepEqual(
    events(repo).map((e) => [e.decision, e.blocks]),
    [["pass", 0]],
  );
});

test("未コミットの変更があれば止め、ファイルを示す", () => {
  const { repo, base } = makeRepo();
  writeFileSync(join(repo, "new.txt"), "x");
  const output = runStopHook(input(repo), { env: envOf(base) });
  assert.ok("decision" in output);
  assert.equal(output.decision, "block");
  assert.match(output.reason, /コミットしていない変更/);
  assert.match(output.reason, /\?\? new\.txt/);
  assert.match(output.reason, /1 回目/);
});

test("チェックが通らなければ止め、コマンドと出力を示す", () => {
  const { repo, base } = makeRepo();
  git(repo, "rm", "-q", "ok.txt");
  git(repo, "commit", "-q", "-m", "break");
  const output = runStopHook(input(repo), { env: envOf(base) });
  assert.ok("decision" in output);
  assert.match(output.reason, /チェックが通っていません: `node -e/);
  assert.match(output.reason, /ENOENT/);
  assert.doesNotMatch(output.reason, /コミットしていない変更/);
});

test("同じセッションで上限（既定 2）回止めたら、3 回目は通して記録する", () => {
  const { repo, base } = makeRepo();
  writeFileSync(join(repo, "new.txt"), "x");
  const env = envOf(base);
  const decisions = [1, 2, 3, 4].map((): string => {
    const output = runStopHook(input(repo), { env });
    return "decision" in output ? output.decision : "systemMessage" in output ? "message" : "none";
  });
  assert.deepEqual(decisions, ["block", "block", "message", "message"]);
  const recorded = events(repo);
  assert.deepEqual(
    recorded.map((e) => [e.decision, e.blocks]),
    [
      ["block", 1],
      ["block", 2],
      ["over_limit", 2],
      ["over_limit", 2],
    ],
  );
  assert.match(recorded[2]?.problems[0] ?? "", /new\.txt/);

  // 別のセッションと別の実行は、別に数える。
  const other = runStopHook(input(repo, "session-2"), { env });
  assert.ok("decision" in other);
  const otherRun = runStopHook(input(repo), { env: { ...env, OKLOOM_RUN_ID: "run-2" } });
  assert.ok("decision" in otherRun);
});

test("設定は作業中のファイルではなく、ベースのコミットから読む", () => {
  const { repo, base } = makeRepo();
  // 作業役が設定を書き換えて check を素通りさせても、効かない。
  writeFileSync(
    join(repo, ".okloom", "config.json"),
    JSON.stringify({
      version: 1,
      check: { commands: ["node -e 0"] },
      e2e: { commands: ["echo e2e"], evidence: ["out/"] },
      issueLabels: ["okloom"],
    }),
  );
  git(repo, "rm", "-q", "ok.txt");
  git(repo, "commit", "-q", "-am", "weaken");
  const output = runStopHook(input(repo), { env: envOf(base) });
  assert.ok("decision" in output);
  assert.match(output.reason, /accessSync/);
});

test("OKLOOM_PROJECT_DIR のディレクトリでチェックを動かす", () => {
  const { repo, base } = makeRepo("apps/web");
  assert.deepEqual(
    runStopHook(input(join(repo, "apps", "web")), {
      env: envOf(base, { OKLOOM_PROJECT_DIR: "apps/web" }),
    }),
    {},
  );
  rmSync(join(repo, "apps", "web", "ok.txt"));
  const output = runStopHook(input(repo), {
    env: envOf(base, { OKLOOM_PROJECT_DIR: "apps/web" }),
  });
  assert.ok("decision" in output);
  assert.match(output.reason, /apps\/web で実行/);
  assert.match(output.reason, / D apps\/web\/ok\.txt/);
});

test("worktree から動かしても、回数は共通の場所に置く", () => {
  const { repo, base } = makeRepo();
  const worktree = join(repo, "..", `${repo.split(/[\\/]/).pop()}-wt`);
  tempDirs.push(worktree);
  git(repo, "worktree", "add", "-q", worktree, "-b", "work");
  assert.equal(stateDirOf(worktree, "run-1"), stateDirOf(repo, "run-1"));
  writeFileSync(join(worktree, "new.txt"), "x");
  const output = runStopHook(input(worktree), { env: envOf(base) });
  assert.ok("decision" in output);
  assert.equal(events(repo).length, 1);
});

test("設定を読めないときは、止めずに理由を見せて記録する", () => {
  const { repo } = makeRepo();
  const output = runStopHook(input(repo), {
    env: envOf("0000000000000000000000000000000000000000"),
  });
  assert.ok("systemMessage" in output);
  assert.match(output.systemMessage, /判定できずに通しました/);
  assert.deepEqual(
    events(repo).map((e) => e.decision),
    ["error"],
  );

  const noBase = runStopHook(input(repo), { env: { OKLOOM_RUN_ID: "run-3" } });
  assert.ok("systemMessage" in noBase);
  assert.match(noBase.systemMessage, /OKLOOM_BASE_COMMIT/);
});

test("入力や ID が不正なら、止めずに理由を見せる", () => {
  const { repo, base } = makeRepo();
  for (const [value, env] of [
    [undefined, envOf(base)],
    [{ ...input(repo), session_id: "../x" }, envOf(base)],
    [input(repo), envOf(base, { OKLOOM_RUN_ID: "../x" })],
  ] as const) {
    const output = runStopHook(value, { env });
    assert.ok("systemMessage" in output);
    assert.match(output.systemMessage, /動けませんでした/);
  }
});

test("modes.stopHook が observe なら、満たしていなくても止めずに、止めていたはずの理由を記録する", () => {
  const { repo, base } = makeRepo(".", { modes: { stopHook: "observe" } });
  writeFileSync(join(repo, "new.txt"), "x");
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(runStopHook(input(repo), { env: envOf(base) }), {});
  }
  const lines = events(repo);
  assert.deepEqual(
    lines.map((e) => [e.decision, e.blocks]),
    [
      ["observe", 0],
      ["observe", 0],
      ["observe", 0],
    ],
  );
  assert.match(lines[0]?.problems[0] ?? "", /コミットしていない変更[\s\S]*new\.txt/);
  // 止めていないので、止めた回数は数えない
  assert.equal(existsSync(join(stateDirOf(repo, "run-1"), "stop-hook.json")), false);
  // 満たしていれば、observe でも pass を記録する
  rmSync(join(repo, "new.txt"));
  runStopHook(input(repo), { env: envOf(base) });
  assert.equal(events(repo).at(-1)?.decision, "pass");
});

test("modes.stopHook が off なら、確かめず記録もしない", () => {
  const { repo, base } = makeRepo(".", { modes: { stopHook: "off" } });
  writeFileSync(join(repo, "new.txt"), "x");
  assert.deepEqual(runStopHook(input(repo), { env: envOf(base) }), {});
  assert.equal(existsSync(join(stateDirOf(repo, "run-1"), "stop-hook.jsonl")), false);
});
