/**
 * ビルドした CLI（dist/okloom.js）で `okloom run` を起動し、Issue の取り込み → worktree → 作業役の
 * 起動 → コミットまでを通す。GitHub は偽の gh（状態は JSON ファイル）、claude は偽の claude に
 * 差し替え、リモートは一時ディレクトリの bare リポジトリにする。本物の GitHub と claude には触れない。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { FakeCall, FakeScript } from "./testing/fake-claude.ts";
import type { FakeGhState } from "./testing/fake-gh.ts";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const entry = join(packageDir, "dist", "okloom.js");
const fakeClaude = fileURLToPath(new URL("./testing/fake-claude.ts", import.meta.url));
const fakeGh = fileURLToPath(new URL("./testing/fake-gh.ts", import.meta.url));
const workDir = mkdtempSync(join(tmpdir(), "okloom-run-e2e-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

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

const config = {
  version: 1,
  check: { commands: ["node --test"] },
  e2e: { commands: ["node e2e.js"], evidence: ["e2e-results/"] },
  protectedPaths: ["e2e.js"],
  issueLabels: ["okloom", "example:app"],
};

const goodBody = (goal: string): string =>
  `### ゴール\n\n${goal}\n\n### 理由\n\n使う人がいるため\n\n### 完了条件\n\n- feature.txt がある\n\n### 参考\n\n_No response_`;

// リモート（bare）と、利用者の clone を作る。clone の後でリモートを 1 コミット進め、
// ランナーがリモートのベースブランチを fetch して使うことを確かめる
const seed = join(workDir, "seed");
const remote = join(workDir, "remote.git");
const user = join(workDir, "user");
mkdirSync(join(seed, "app", ".okloom"), { recursive: true });
git(["init", "--quiet", "--initial-branch=main"], seed);
identity(seed);
writeFileSync(join(seed, "README.md"), "# repo\n");
writeFileSync(join(seed, "app", ".okloom", "config.json"), `${JSON.stringify(config, null, 2)}\n`);
git(["add", "-A"], seed);
git(["commit", "--quiet", "-m", "init"], seed);
git(["clone", "--quiet", "--bare", seed, remote], workDir);
git(["clone", "--quiet", remote, user], workDir);
identity(user);
git(["remote", "add", "origin", remote], seed);
writeFileSync(join(seed, "app", "later.txt"), "pushed after the clone\n");
git(["add", "-A"], seed);
git(["commit", "--quiet", "-m", "later"], seed);
git(["push", "--quiet", "origin", "main"], seed);
const baseCommit = git(["rev-parse", "HEAD"], seed);

// 利用者の作業ツリーの設定を書き換えても、ランナーはベースのコミットの設定を使う
const userConfig = join(user, "app", ".okloom", "config.json");
writeFileSync(userConfig, JSON.stringify({ ...config, issueLabels: ["never-matches"] }));
const userStatusBefore = git(["status", "--porcelain"], user);

const home = join(workDir, "home");
const ghState = join(workDir, "gh-state.json");
const script = join(workDir, "claude-script.json");

const state: FakeGhState = {
  labels: [{ name: "okloom" }, { name: "example:app" }],
  issues: [
    {
      number: 1,
      title: "見出しが足りない",
      body: "### ゴール\n\nなにか\n",
      labels: ["okloom", "example:app"],
    },
    {
      number: 2,
      title: "feature を足す",
      body: goodBody("feature を足す"),
      labels: ["okloom", "example:app"],
    },
    {
      number: 3,
      title: "取り込み中",
      body: goodBody("x"),
      labels: ["okloom", "example:app", "okloom:in-progress"],
    },
    { number: 4, title: "別のプロジェクト", body: goodBody("x"), labels: ["okloom"] },
    {
      number: 5,
      title: "閉じた",
      body: goodBody("x"),
      labels: ["okloom", "example:app"],
      state: "CLOSED",
    },
  ],
};
writeFileSync(ghState, JSON.stringify(state));

const fakeScript: FakeScript = {
  runs: [
    {
      expect: {
        agent: "okloom:worker",
        allowedTools: "Bash,WebFetch,WebSearch",
        promptIncludes: ["Issue #2", '"goal": "feature を足す"', "- `node --test`", "- `e2e.js`"],
      },
      writeFiles: { "feature.txt": "implemented\n" },
      commands: [
        ["git", "add", "-A"],
        ["git", "commit", "--quiet", "-m", "feature を足す"],
      ],
      result: "feature を足してコミットしました",
      costUsd: 0.5,
    },
    // 2 回目の Issue #6：未ログイン（環境のせいなので、Issue は取り込む前に戻す）
    { apiError: "no_credential", result: "Not logged in · Please run /login", isError: true },
    // 3 回目の Issue #6：claude が失敗を返す（人に回す）
    { subtype: "error_max_turns", errors: ["ターン数の上限"] },
  ],
};
writeFileSync(script, JSON.stringify(fakeScript));

function okloomRun(args: readonly string[] = []) {
  return spawnSync(process.execPath, [entry, "run", ...args], {
    cwd: join(user, "app"),
    encoding: "utf8",
    env: {
      ...process.env,
      OKLOOM_HOME: home,
      OKLOOM_GH: fakeGh,
      OKLOOM_FAKE_GH_STATE: ghState,
      OKLOOM_CLAUDE: fakeClaude,
      OKLOOM_FAKE_CLAUDE_SCRIPT: script,
    },
  });
}

const readState = (): FakeGhState => JSON.parse(readFileSync(ghState, "utf8"));
const issue = (number: number) => readState().issues.find((i) => i.number === number);
const calls = (): FakeCall[] =>
  existsSync(`${script}.calls.jsonl`)
    ? readFileSync(`${script}.calls.jsonl`, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as FakeCall)
    : [];

test("Issue を 1 件取り込み、worktree で作業役を起動し、作業役のコミットが残る", () => {
  assert.ok(existsSync(entry), `${entry} がありません。先に npm run build を実行してください`);
  const result = okloomRun();
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /Issue #1 は見出しが足りないので取り込まず、人に回しました（理由、完了条件）/,
  );
  assert.match(result.stdout, /Issue #2「feature を足す」を取り込みました/);

  // GitHub：#1 は人に回してコメント、#2 は取り込み中、ほかは触らない
  assert.deepEqual(issue(1)?.labels, ["okloom", "example:app", "okloom:needs-human"]);
  assert.match(issue(1)?.comments?.[0] ?? "", /次の見出しがないか、中身が空です: 理由、完了条件/);
  assert.deepEqual(issue(2)?.labels, ["okloom", "example:app", "okloom:in-progress"]);
  assert.equal(issue(2)?.comments, undefined);
  for (const n of [3, 4, 5]) {
    assert.deepEqual(
      issue(n),
      state.issues.find((i) => i.number === n),
    );
  }
  assert.deepEqual(
    readState()
      .labels.map((l) => l.name)
      .sort(),
    ["example:app", "okloom", "okloom:in-progress", "okloom:needs-human"],
  );

  // 実行記録は Okloom のホームの下（worktree の外、git の管理外）にある
  const [call] = calls();
  assert.ok(call);
  const runId = call.env.OKLOOM_RUN_ID;
  assert.ok(runId);
  assert.match(runId, /^\d{8}T\d{6}Z-[0-9a-f]{6}$/);
  assert.deepEqual(call.env, {
    OKLOOM_HOME: home,
    OKLOOM_GH: fakeGh,
    OKLOOM_CLAUDE: fakeClaude,
    OKLOOM_RUN_ID: runId,
    OKLOOM_BASE_COMMIT: baseCommit,
    OKLOOM_PROJECT_DIR: "app",
  });
  assert.ok(call.args.includes("--permission-mode") && call.args.includes("acceptEdits"));

  const summaryLine = /実行記録: (.+)/.exec(result.stdout)?.[1]?.trim();
  assert.ok(summaryLine);
  assert.ok(summaryLine.startsWith(join(home, "repos")), summaryLine);
  const summary = JSON.parse(readFileSync(join(summaryLine, "run.json"), "utf8"));
  assert.equal(summary.runId, runId);
  assert.equal(summary.status, "committed");
  assert.equal(summary.projectDir, "app");
  assert.deepEqual(summary.base, { branch: "main", commit: baseCommit });
  assert.equal(summary.issue.number, 2);
  assert.equal(summary.worker.outcome, "ok");
  assert.equal(summary.worker.costUsd, 0.5);
  assert.equal(summary.commits.length, 1);
  assert.equal(summary.clean, true);
  const workerRecord = JSON.parse(readFileSync(join(summaryLine, "worker-1.json"), "utf8"));
  assert.equal(workerRecord.outcome, "ok");

  // worktree：ベースのコミット（fetch したリモートの先端）から作ったブランチに、作業役のコミットがある
  const worktree: string = summary.worktree;
  assert.equal(call.cwd, join(worktree, "app"));
  assert.equal(summary.branch, `okloom/issue-2-${runId}`);
  assert.equal(git(["rev-parse", "--abbrev-ref", "HEAD"], worktree), summary.branch);
  assert.equal(git(["rev-parse", "HEAD~1"], worktree), baseCommit);
  assert.equal(git(["log", "-1", "--format=%s"], worktree), "feature を足す");
  assert.equal(readFileSync(join(worktree, "app", "feature.txt"), "utf8"), "implemented\n");
  assert.ok(existsSync(join(worktree, "app", "later.txt")));

  // 利用者の作業ツリーは変わらない
  assert.equal(git(["status", "--porcelain"], user), userStatusBefore);
  assert.equal(existsSync(join(user, "app", "feature.txt")), false);
});

test("取り込める Issue がなければ、作業役を起動せずに終わる", () => {
  const result = okloomRun();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /取り込む Issue はありません/);
  assert.equal(calls().length, 1);
});

test("作業役が環境のせいで動けなければ Issue を戻し、claude が失敗を返せば人に回す", () => {
  const current = readState();
  current.issues.push({
    number: 6,
    title: "もう 1 つ",
    body: goodBody("もう 1 つ"),
    labels: ["okloom", "example:app"],
  });
  writeFileSync(ghState, JSON.stringify(current));

  const notLoggedIn = okloomRun();
  assert.equal(notLoggedIn.status, 1);
  assert.match(notLoggedIn.stderr, /ログインしていない/);
  assert.match(notLoggedIn.stderr, /Issue #6 を取り込む前に戻しました/);
  assert.deepEqual(issue(6)?.labels, ["okloom", "example:app"]);
  assert.equal(issue(6)?.comments, undefined);
  const firstWorktree = /worktree: (.+)/.exec(notLoggedIn.stdout)?.[1]?.trim();
  assert.ok(firstWorktree);
  assert.equal(existsSync(firstWorktree), false);
  assert.doesNotMatch(git(["branch", "--list", "okloom/issue-6-*"], user), /okloom/);

  const failed = okloomRun();
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /Issue #6 を人に回しました/);
  assert.deepEqual(issue(6)?.labels, ["okloom", "example:app", "okloom:needs-human"]);
  assert.match(issue(6)?.comments?.[0] ?? "", /作業役が終わりませんでした/);
  assert.match(issue(6)?.comments?.[0] ?? "", /error_max_turns/);
  assert.equal(calls().length, 3);
});
