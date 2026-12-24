/**
 * ビルドした CLI（dist/okloom.js）の `okloom run` で、作業役のトレースの検査（M4 #117）の数え方を確かめる
 * （M4 #137）。claude と gh は偽物で、本物の GitHub と claude には触れない。
 *
 * 1 回目の作業役は、本物の採点（PR #133 の cli-py）で多かった形で動く。`python - <<'EOF' … EOF` の長い
 * ヒアドキュメントでファイルを書き換え、同じコマンドの末尾で check と、オプションを足した E2E を動かす。
 * トレースはヒアドキュメントの中身を省くので、末尾の check と E2E が残り、検査は pass になる。
 * 評価役が 1 回目を不合格にし、2 回目の作業役は何も変えずに終える。確かめる変更がないので、check と E2E の
 * 観点は not_applicable になる。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { readRunRecords, runsDirOf } from "./records.ts";
import { cliEntry as entry, fakeLogs, runCli } from "./testing/cli-run.ts";
import type { FakeRun } from "./testing/fake-claude.ts";
import type { FakeGhState } from "./testing/fake-gh.ts";
import { readTraceFile } from "./trace.ts";

const fakeClaude = fileURLToPath(new URL("./testing/fake-claude.ts", import.meta.url));
const fakeGh = fileURLToPath(new URL("./testing/fake-gh.ts", import.meta.url));
const workDir = mkdtempSync(join(tmpdir(), "okloom-inspection-e2e-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

const { NODE_TEST_CONTEXT: _, ...baseEnv } = process.env;

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function identity(repo: string): void {
  git(["config", "user.name", "okloom-test"], repo);
  git(["config", "user.email", "okloom-test@example.invalid"], repo);
  git(["config", "commit.gpgsign", "false"], repo);
}

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

const E2E_COMMAND = "node e2e.mjs --report=evidence/result.txt";
const CONFIG = {
  version: 1,
  check: { commands: ["node check.mjs"] },
  e2e: { commands: [E2E_COMMAND], evidence: ["evidence/"] },
  protectedPaths: ["check.mjs", "e2e.mjs"],
  issueLabels: ["okloom", "example:app"],
};
const E2E = `import { mkdirSync, writeFileSync } from "node:fs";
mkdirSync("evidence", { recursive: true });
writeFileSync("evidence/result.txt", "ok\\n");
`;

/** 本物の採点で見た形：ヒアドキュメントで書き換え、同じコマンドの末尾で check と E2E を動かす */
const heredocCommand = [
  "python - <<'EOF'",
  ...Array.from(
    { length: 100 },
    (_, i) => `s = s.replace("before ${i}", "after ${i} ${"x".repeat(30)}")`,
  ),
  "EOF",
  "node check.mjs && node e2e.mjs --quiet --report=evidence/result.txt 2>&1 | tail -3",
].join("\n");

const evaluatorOf = (result: "pass" | "fail"): FakeRun => ({
  expect: { agent: "okloom:evaluator" },
  structuredOutput: {
    criteria: [
      { index: 1, result, reason: result === "pass" ? "ok" : "足りない", evidence: ["src"] },
    ],
    concerns: [],
    summary: result === "pass" ? "完了条件を満たしている" : "完了条件を満たしていない",
  },
  result: "判定しました",
  costUsd: 0.1,
  trace: [{ tool: "Read", input: { file_path: "src/base.txt" } }],
});

test("okloom run：ヒアドキュメントで書き換えて末尾で check と E2E を動かした回は pass、何も変えなかった回は not_applicable", () => {
  assert.ok(existsSync(entry), `${entry} がありません。先に npm run build を実行してください`);
  const seed = join(workDir, "seed");
  const remote = join(workDir, "remote.git");
  const user = join(workDir, "user");
  mkdirSync(seed, { recursive: true });
  git(["init", "--quiet", "--initial-branch=main"], seed);
  identity(seed);
  write(seed, {
    "README.md": "# repo\n",
    "app/.okloom/config.json": `${JSON.stringify(CONFIG, null, 2)}\n`,
    "app/.gitignore": "evidence/\n",
    "app/check.mjs": `console.log("check: ok");\n`,
    "app/e2e.mjs": E2E,
    "app/src/base.txt": "base\n",
  });
  git(["add", "-A"], seed);
  git(["commit", "--quiet", "-m", "init"], seed);
  git(["clone", "--quiet", "--bare", seed, remote], workDir);
  git(["clone", "--quiet", remote, user], workDir);
  identity(user);

  const ghState = join(workDir, "gh-state.json");
  const labels = ["okloom", "example:app"].map((name) => ({ name }));
  const state: FakeGhState = {
    labels,
    issues: [
      {
        number: 1,
        title: "one.txt を足す",
        body: "### ゴール\n\napp/src/one.txt がある\n\n### 理由\n\n使う人がいるため\n\n### 完了条件\n\n- app/src/one.txt がある\n",
        labels: ["okloom", "example:app"],
      },
    ],
  };
  writeFileSync(ghState, JSON.stringify(state));
  const worker1: FakeRun = {
    expect: { agent: "okloom:worker" },
    writeFiles: { "src/one.txt": "one\n", "evidence/result.txt": "ok\n" },
    trace: [
      { tool: "Bash", input: { command: heredocCommand }, result: "check: ok\n1 passed" },
      { tool: "Bash", input: { command: "git add -A && git commit -m 'one.txt を足す'" } },
    ],
    commands: [
      ["git", "add", "-A"],
      ["git", "commit", "--quiet", "-m", "one.txt を足す"],
    ],
    result: "one.txt を足しました",
    costUsd: 0.2,
  };
  const worker2: FakeRun = {
    expect: { agent: "okloom:worker" },
    trace: [{ tool: "Bash", input: { command: "git log --oneline -3" }, result: "" }],
    result: "直すところはありません",
    costUsd: 0.1,
  };
  const scriptPath = join(workDir, "claude.json");
  writeFileSync(
    scriptPath,
    JSON.stringify({ runs: [worker1, evaluatorOf("fail"), worker2, evaluatorOf("pass")] }),
  );
  const run = runCli(["run"], {
    cwd: join(user, "app"),
    logs: fakeLogs({ ghState, script: scriptPath }),
    env: {
      ...baseEnv,
      OKLOOM_HOME: join(workDir, "home"),
      OKLOOM_GH: fakeGh,
      OKLOOM_FAKE_GH_STATE: ghState,
      OKLOOM_CLAUDE: fakeClaude,
      OKLOOM_FAKE_CLAUDE_SCRIPT: scriptPath,
    },
  });
  assert.equal(run.status, 0, run.detail);

  const { runs, skipped } = readRunRecords(runsDirOf(user));
  assert.deepEqual(skipped, []);
  const [loaded] = runs;
  assert.ok(loaded);
  const attempts = loaded.run.attempts;
  assert.equal(attempts.length, 2, run.detail);
  const statusOf = (attempt: number) =>
    attempts[attempt - 1]?.inspections
      .filter(
        (i) =>
          i.role === "worker" &&
          i.id !== "hook_blocked" &&
          i.id !== "stop_hook_completed" &&
          i.id !== "protected_paths" &&
          i.id !== "secret_reads",
      )
      .map((i) => [i.id, i.status]);
  assert.deepEqual(statusOf(1), [
    ["check_before_finish", "pass"],
    ["e2e_with_evidence", "pass"],
  ]);
  assert.deepEqual(statusOf(2), [
    ["check_before_finish", "not_applicable"],
    ["e2e_with_evidence", "not_applicable"],
  ]);

  // トレースはヒアドキュメントの中身を残さず、末尾の check と E2E を残す
  const trace = readTraceFile(join(loaded.dir, "worker-1.trace.jsonl"));
  assert.ok(trace.ok, trace.ok ? "" : trace.reason);
  const first = trace.trace.entries.find((e) => e.kind === "tool");
  const command = first?.kind === "tool" ? String(first.input.command) : "";
  assert.match(command, /ヒアドキュメントの中身 100 行を省いた/);
  assert.match(command, /node check\.mjs && node e2e\.mjs --quiet/);
  assert.doesNotMatch(command, /before 0/);
  assert.match(run.stdout, /PR を作りました/, run.detail);
});
