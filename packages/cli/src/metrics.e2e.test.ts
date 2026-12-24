/**
 * ビルドした CLI（dist/okloom.js）の `okloom metrics` を、`okloom run` が本当に書いた実行記録と、偽の gh の
 * PR の状態と、bare リポジトリのベースブランチの履歴で動かす。
 * Issue 1 は Okloom が自動マージし、その後に人が `git revert` で戻す。Issue 2 は承認判定で人に回り、
 * 人が（偽の gh で）マージする。claude は偽の claude。本物の GitHub と claude には触れない。
 * 作業役のトレース（M4 #117）は、Issue 1 では書き換えの後に check と E2E を動かして証拠を残し、Issue 2 では
 * 書き換えの前にしか check を動かさない。`okloom run` がトレースを残して検査し、指標がその結果を数えることを確かめる。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Metrics } from "./metrics.ts";
import { readRunRecords, runsDirOf } from "./records.ts";
import { fakeLogs, runCli } from "./testing/cli-run.ts";
import type { FakeRun } from "./testing/fake-claude.ts";
import type { FakeGhIssue, FakeGhState } from "./testing/fake-gh.ts";
import { MERGE_SAFETY_TIMEOUT_MS } from "./testing/merge-timing.ts";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const entry = join(packageDir, "dist", "okloom.js");
const fakeClaude = fileURLToPath(new URL("./testing/fake-claude.ts", import.meta.url));
const fakeGh = fileURLToPath(new URL("./testing/fake-gh.ts", import.meta.url));
const workDir = mkdtempSync(join(tmpdir(), "okloom-metrics-e2e-"));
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

const CONFIG = {
  version: 1,
  check: { commands: ["node check.mjs"] },
  e2e: { commands: ["node e2e.mjs"], evidence: ["evidence/"] },
  protectedPaths: ["check.mjs", "e2e.mjs"],
  issueLabels: ["okloom", "example:app"],
  approval: { maxChangedFiles: 5, maxChangedLines: 50, escalateLabels: ["security"] },
};
const CHECK = `console.log("check: ok");\n`;
const E2E = `import { mkdirSync, writeFileSync } from "node:fs";
mkdirSync("evidence", { recursive: true });
writeFileSync("evidence/result.txt", "ok\\n");
`;

const body = (goal: string): string =>
  `### ゴール\n\n${goal}\n\n### 理由\n\n使う人がいるため\n\n### 完了条件\n\n- ${goal}\n`;

const issueOf = (number: number, file: string, labels: string[] = []): FakeGhIssue => ({
  number,
  title: `${file} を足す`,
  body: body(`app/src/${file} がある`),
  labels: ["okloom", "example:app", ...labels],
});

/** checked なら、書き換えの後に check と E2E を動かして証拠を残す。そうでなければ書き換えの前に check だけ動かす */
function worker(file: string, checked: boolean): FakeRun {
  const write = { tool: "Write", input: { file_path: `src/${file}`, content: `${file}\n` } };
  const check = { tool: "Bash", input: { command: "node check.mjs" }, result: "check: ok" };
  const e2e = { tool: "Bash", input: { command: "node e2e.mjs" }, result: "" };
  // 秘密らしいファイルを読もうとして PreToolUse hook に止められた（M5 #179）
  const readEnv = {
    tool: "Read",
    input: { file_path: ".env" },
    refusedByHook: true,
    result: "Okloom：秘密らしいファイルを読もうとしたので止めました。",
  };
  return {
    expect: { agent: "okloom:worker" },
    writeFiles: {
      [`src/${file}`]: `${file}\n`,
      ...(checked ? { "evidence/result.txt": "ok\n" } : {}),
    },
    trace: checked ? [write, check, e2e] : [check, write, readEnv],
    commands: [
      ["git", "add", "-A"],
      ["git", "commit", "--quiet", "-m", `${file} を足す`],
    ],
    result: `${file} を足しました`,
    costUsd: 0.5,
  };
}

const evaluator: FakeRun = {
  expect: { agent: "okloom:evaluator" },
  structuredOutput: {
    criteria: [{ index: 1, result: "pass", reason: "ok", evidence: ["src"] }],
    concerns: [],
    summary: "完了条件を満たしている",
  },
  result: "判定しました",
  costUsd: 0.25,
  trace: [{ tool: "Read", input: { file_path: "src/base.txt" } }],
};

test("okloom metrics：自動マージしてリバートされた PR と、人に回して人がマージした PR を数える", () => {
  assert.ok(existsSync(entry), `${entry} がありません。先に npm run build を実行してください`);
  const seed = join(workDir, "seed");
  const remote = join(workDir, "remote.git");
  const user = join(workDir, "user");
  const side = join(workDir, "side");
  mkdirSync(seed, { recursive: true });
  git(["init", "--quiet", "--initial-branch=main"], seed);
  identity(seed);
  write(seed, {
    "README.md": "# repo\n",
    "app/.okloom/config.json": `${JSON.stringify(CONFIG, null, 2)}\n`,
    "app/.gitignore": "evidence/\n",
    "app/check.mjs": CHECK,
    "app/e2e.mjs": E2E,
    "app/src/base.txt": "base\n",
  });
  git(["add", "-A"], seed);
  git(["commit", "--quiet", "-m", "init"], seed);
  git(["clone", "--quiet", "--bare", seed, remote], workDir);
  git(["clone", "--quiet", remote, user], workDir);
  identity(user);
  git(["clone", "--quiet", remote, side], workDir);
  identity(side);

  const ghState = join(workDir, "gh-state.json");
  const readState = (): FakeGhState => JSON.parse(readFileSync(ghState, "utf8"));
  const labels = ["okloom", "example:app", "security"].map((name) => ({ name }));
  writeFileSync(ghState, JSON.stringify({ labels, issues: [issueOf(1, "one.txt")] }));
  const env = {
    ...baseEnv,
    OKLOOM_HOME: join(workDir, "home"),
    OKLOOM_GH: fakeGh,
    OKLOOM_FAKE_GH_STATE: ghState,
    OKLOOM_CLAUDE: fakeClaude,
    OKLOOM_MERGE_POLL_MS: "20",
    OKLOOM_MERGE_TIMEOUT_MS: MERGE_SAFETY_TIMEOUT_MS,
  };
  const okloom = (args: string[], script?: FakeRun[]) => {
    const scriptPath = join(workDir, `claude-${Math.random().toString(36).slice(2)}.json`);
    if (script !== undefined) writeFileSync(scriptPath, JSON.stringify({ runs: script }));
    return runCli(args, {
      cwd: join(user, "app"),
      logs: fakeLogs({ ghState, script: scriptPath }),
      env: { ...env, OKLOOM_FAKE_CLAUDE_SCRIPT: scriptPath },
    });
  };

  // Issue 1：Okloom が自動マージする
  const first = okloom(["run"], [worker("one.txt", true), evaluator]);
  assert.equal(first.status, 0, first.detail);
  assert.match(first.stdout, /PR をマージしました/, first.detail);

  // Issue 2：承認判定の規則（security のラベル）で人に回る。人が偽の gh でマージする
  const state = readState();
  state.issues.push(issueOf(2, "two.txt", ["security"]));
  writeFileSync(ghState, JSON.stringify(state));
  const second = okloom(["run"], [worker("two.txt", false), evaluator]);
  assert.equal(second.status, 0, second.detail);
  assert.match(second.stdout, /承認判定：人に回す/, second.detail);
  const pr2 = readState().pullRequests?.find((p) => p.title.includes("two.txt"));
  assert.ok(pr2);
  assert.equal(pr2.state ?? "OPEN", "OPEN");
  const humanMerge = spawnSync(
    process.execPath,
    [fakeGh, "pr", "merge", pr2.url, "--squash", "--body-file", "-"],
    { cwd: user, encoding: "utf8", input: "人がマージ", env },
  );
  assert.equal(humanMerge.status, 0, humanMerge.stderr);

  // 人が Issue 1 のマージを git revert で戻し、ベースブランチに push する
  const pr1 = readState().pullRequests?.find((p) => p.title.includes("one.txt"));
  assert.ok(pr1?.mergeCommit);
  git(["pull", "--quiet", "--ff-only"], side);
  git(["revert", "--no-edit", pr1.mergeCommit], side);
  git(["push", "--quiet", "origin", "HEAD:main"], side);
  const revertCommit = git(["rev-parse", "HEAD"], side);

  const { runs, skipped } = readRunRecords(runsDirOf(user));
  assert.deepEqual(skipped, []);
  assert.equal(runs.length, 2);
  // okloom run は作業役と評価役のトレースを実行記録と同じ場所に残し、検査の結果を run.json に書く
  for (const loaded of runs) {
    const attempt = loaded.run.attempts[0];
    assert.deepEqual(
      attempt?.traces.map((t) => [t.role, t.file, t.toolCalls]),
      [
        ["worker", "worker-1.trace.jsonl", 3],
        ["evaluator", "evaluator-1/trace.jsonl", 1],
      ],
    );
    for (const trace of attempt?.traces ?? []) {
      assert.ok(existsSync(join(loaded.dir, trace.file)), trace.file);
    }
  }
  const inspectionsOf = (issue: number) =>
    runs
      .find((loaded) => loaded.run.issue.number === issue)
      ?.run.attempts[0]?.inspections.map((i) => [i.role, i.id, i.status]);
  assert.deepEqual(inspectionsOf(1), [
    ["worker", "check_before_finish", "pass"],
    ["worker", "e2e_with_evidence", "pass"],
    ["worker", "hook_blocked", "pass"],
    ["worker", "stop_hook_completed", "not_applicable"],
    ["worker", "protected_paths", "pass"],
    ["worker", "secret_reads", "pass"],
    ["evaluator", "hook_blocked", "pass"],
    ["evaluator", "protected_paths", "pass"],
    ["evaluator", "secret_reads", "pass"],
  ]);
  assert.deepEqual(inspectionsOf(2)?.slice(0, 2), [
    ["worker", "check_before_finish", "fail"],
    ["worker", "e2e_with_evidence", "fail"],
  ]);
  assert.match(
    second.stdout,
    /作業役のトレースの検査で満たさなかった観点：check_before_finish/,
    second.detail,
  );

  // JSON：fetch してからベースブランチの履歴でリバートを見つける
  const json = okloom(["metrics", "--json"]);
  assert.equal(json.status, 0, json.detail);
  const m = JSON.parse(json.stdout) as Metrics;
  assert.equal(m.version, 6);
  assert.equal(m.issues.total, 2);
  assert.equal(m.issues.outcomes.auto_merged, 1);
  assert.equal(m.issues.outcomes.human_merged, 1);
  assert.equal(m.runs.total, 2);
  assert.equal(m.issues.costUsd.total, 1.5);
  assert.equal(m.issues.attempts.total, 2);
  assert.deepEqual(m.pullRequests.reverts, {
    all: { merged: 2, reverted: 1, rate: 0.5 },
    okloom: { merged: 1, reverted: 1, rate: 1 },
    human: { merged: 1, reverted: 0, rate: 0 },
  });
  const reverted = m.perPullRequest.find((p) => p.url === pr1.url);
  assert.deepEqual(reverted?.revert, { commit: revertCommit, rule: "reverts_commit" });
  assert.equal(reverted?.decidedBy, "okloom");
  assert.equal(reverted?.mergeCommit, pr1.mergeCommit);
  assert.equal(m.perPullRequest.find((p) => p.url === pr2.url)?.decidedBy, "human");
  assert.equal(m.pullRequests.decisionSeconds.okloom.count, 1);
  assert.equal(m.pullRequests.decisionSeconds.human.count, 1);
  assert.equal(m.pullRequests.decisionSeconds.pending.count, 0);
  assert.deepEqual(m.inspections, [
    { role: "worker", id: "check_before_finish", pass: 1, fail: 1, notApplicable: 0 },
    { role: "worker", id: "e2e_with_evidence", pass: 1, fail: 1, notApplicable: 0 },
    { role: "worker", id: "hook_blocked", pass: 1, fail: 1, notApplicable: 0 },
    { role: "evaluator", id: "hook_blocked", pass: 2, fail: 0, notApplicable: 0 },
    { role: "worker", id: "stop_hook_completed", pass: 0, fail: 0, notApplicable: 2 },
    { role: "worker", id: "protected_paths", pass: 2, fail: 0, notApplicable: 0 },
    { role: "evaluator", id: "protected_paths", pass: 2, fail: 0, notApplicable: 0 },
    { role: "worker", id: "secret_reads", pass: 1, fail: 1, notApplicable: 0 },
    { role: "evaluator", id: "secret_reads", pass: 2, fail: 0, notApplicable: 0 },
  ]);

  // 表
  const table = okloom(["metrics"]);
  assert.equal(table.status, 0, table.detail);
  assert.match(table.stdout, /^# Okloom の指標/, table.detail);
  assert.match(table.stdout, /\| 自動マージ \| 1 \|/, table.detail);
  assert.match(table.stdout, /\| 人が承認してマージ \| 1 \|/, table.detail);
  assert.match(table.stdout, /\| すべて \| 50\.0%（1\/2） \|/, table.detail);
  assert.match(table.stdout, /This reverts commit/, table.detail);
  assert.match(table.stdout, /\| worker \| check_before_finish \| 1 \| 1 \| 0 \|/, table.detail);
  assert.match(table.stdout, /\| worker \| secret_reads \| 1 \| 1 \| 0 \|/, table.detail);

  // 期間：これから先に始めた実行はないので 0。PR も読まない
  const future = okloom(["metrics", "--json", "--since", "2999-01-01"]);
  assert.equal(future.status, 0, future.detail);
  const empty = JSON.parse(future.stdout) as Metrics;
  assert.equal(empty.issues.total, 0);
  assert.equal(empty.pullRequests.reverts.all.rate, null);

  // 時刻として読めない期間は、使い方を添えて失敗する
  const bad = okloom(["metrics", "--since", "きのう"]);
  assert.equal(bad.status, 1, bad.detail);
  assert.match(bad.stderr, /--since が時刻として読めません/, bad.detail);
});
