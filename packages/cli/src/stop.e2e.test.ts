/**
 * ビルドした CLI（dist/okloom.js）で、緊急停止（`okloom stop`・`okloom resume`。stop.ts。decisions.md「M7 #227」）を
 * 通す。止めている間 `okloom run` が Issue を取り込まないこと、動いている実行が次の区切り（検証ゲートの前・自動マージ）
 * で止まり、worktree・ブランチ・PR を残して止めた人と時刻を実行記録に残すこと、再開すると取り込み直すことを確かめる。
 * GitHub は偽の gh、claude は偽の claude、リモートは一時ディレクトリの bare リポジトリ。本物の GitHub と claude には
 * 触れない。実行の途中の停止は、作業役の台本の中で `okloom stop` を動かして作る（人が別の端末で止めた場面）。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { type LoadedRun, readRunRecords, runsDirOf } from "./records.ts";
import { STOP_EXIT_CODE, stopFileOf } from "./stop.ts";
import { cliEntry as entry, fakeLogs, runCli } from "./testing/cli-run.ts";
import type { FakeRun } from "./testing/fake-claude.ts";
import type { FakeGhIssue, FakeGhIssueEdit, FakeGhState } from "./testing/fake-gh.ts";
import { MERGE_SAFETY_TIMEOUT_MS } from "./testing/merge-timing.ts";

const fakeClaude = fileURLToPath(new URL("./testing/fake-claude.ts", import.meta.url));
const fakeGh = fileURLToPath(new URL("./testing/fake-gh.ts", import.meta.url));
const workDir = mkdtempSync(join(tmpdir(), "okloom-stop-e2e-"));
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

const config = {
  version: 1,
  check: { commands: ["node check.mjs"] },
  e2e: { commands: ["node e2e.mjs"], evidence: ["evidence/"] },
  protectedPaths: ["check.mjs", "e2e.mjs"],
  issueLabels: ["okloom", "example:app"],
  approval: { maxChangedFiles: 5, maxChangedLines: 50, escalateLabels: ["security"] },
};

const CHECK = `import { readFileSync } from "node:fs";
console.log("check: " + readFileSync("src/value.txt", "utf8").trim());
`;
const E2E = `import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
mkdirSync("evidence", { recursive: true });
writeFileSync("evidence/result.txt", readFileSync("src/value.txt", "utf8"));
`;

const BODY =
  "### ゴール\n\nvalue を ok にする\n\n### 理由\n\n使う人がいるため\n\n### 完了条件\n\n- src/value.txt が ok になっている\n";

const issue = (number: number): FakeGhIssue => ({
  number,
  title: `value を ok にする（${number}）`,
  body: BODY,
  labels: ["okloom", "example:app"],
});

function fixture(name: string) {
  const dir = join(workDir, name);
  const seed = join(dir, "seed");
  const remote = join(dir, "remote.git");
  const user = join(dir, "user");
  mkdirSync(seed, { recursive: true });
  git(["init", "--quiet", "--initial-branch=main"], seed);
  identity(seed);
  write(seed, {
    "README.md": "# repo\n",
    "app/.okloom/config.json": `${JSON.stringify(config, null, 2)}\n`,
    "app/.gitignore": "evidence/\n",
    "app/check.mjs": CHECK,
    "app/e2e.mjs": E2E,
    "app/src/value.txt": "base\n",
  });
  git(["add", "-A"], seed);
  git(["commit", "--quiet", "-m", "init"], seed);
  git(["clone", "--quiet", "--bare", seed, remote], dir);
  git(["clone", "--quiet", remote, user], dir);
  identity(user);
  const ghState = join(dir, "gh-state.json");
  const scriptPath = join(dir, "claude-script.json");
  const env = {
    ...baseEnv,
    OKLOOM_HOME: join(dir, "home"),
    OKLOOM_GH: fakeGh,
    OKLOOM_FAKE_GH_STATE: ghState,
    OKLOOM_CLAUDE: fakeClaude,
    OKLOOM_FAKE_CLAUDE_SCRIPT: scriptPath,
    OKLOOM_MERGE_POLL_MS: "20",
    OKLOOM_MERGE_TIMEOUT_MS: MERGE_SAFETY_TIMEOUT_MS,
  };
  return {
    dir,
    remote,
    user,
    ghState,
    gh(state: Omit<FakeGhState, "labels">): void {
      const labels = ["okloom", "example:app", "security"].map((n) => ({ name: n }));
      writeFileSync(ghState, JSON.stringify({ labels, ...state }));
    },
    state: (): FakeGhState => JSON.parse(readFileSync(ghState, "utf8")) as FakeGhState,
    /** 偽の claude を起動した回数 */
    claudeCalls: (): number => {
      const file = `${scriptPath}.calls.jsonl`;
      return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).length : 0;
    },
    /** okloom のコマンドを利用者の clone の app で動かす。runs は偽の claude の台本 */
    okloom(args: readonly string[], runs: FakeRun[] = []) {
      // 台本の何回目かは呼び出しの記録の行数で決まるので、台本を変えるときは記録も消す
      writeFileSync(scriptPath, JSON.stringify({ runs }));
      rmSync(`${scriptPath}.calls.jsonl`, { force: true });
      return runCli(args, {
        cwd: join(user, "app"),
        logs: fakeLogs({ ghState, script: scriptPath }),
        env,
      });
    },
    runs: (): LoadedRun["run"][] => {
      const { runs, skipped } = readRunRecords(runsDirOf(user));
      assert.deepEqual(skipped, []);
      return runs.map((r) => r.run);
    },
  };
}

function worker(extra: string[][] = []): FakeRun {
  return {
    expect: { agent: "okloom:worker" },
    writeFiles: { "src/value.txt": "ok\n" },
    commands: [["git", "add", "-A"], ["git", "commit", "--quiet", "-m", "value を ok"], ...extra],
    result: "value を ok にしました",
    costUsd: 0.5,
  };
}

const evaluator: FakeRun = {
  expect: { agent: "okloom:evaluator" },
  structuredOutput: {
    criteria: [{ index: 1, result: "pass", reason: "ok", evidence: ["src/value.txt"] }],
    concerns: [],
    summary: "完了条件を満たしている",
  },
  result: "判定しました",
  costUsd: 0.25,
};

test("手元の合図：止めている間は Issue を取り込まず（終了コード 3）、resume --local で再開すると取り込む", () => {
  assert.ok(existsSync(entry), `${entry} がありません。先に npm run build を実行してください`);
  const f = fixture("local");
  f.gh({ issues: [issue(1)] });

  const stop = f.okloom(["stop", "--local", "--reason", "設定を見直す"]);
  assert.equal(stop.status, 0, stop.detail);
  const file = stopFileOf(f.user);
  const saved = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  assert.equal(saved.reason, "設定を見直す");
  assert.match(String(saved.by), /okloom-test/);
  assert.ok(!Number.isNaN(Date.parse(String(saved.at))));

  const status = f.okloom(["stop", "--status"]);
  assert.equal(status.status, STOP_EXIT_CODE, status.detail);
  assert.match(status.stdout, /緊急停止中です/, status.detail);
  assert.match(status.stdout, /設定を見直す/, status.detail);

  const blocked = f.okloom(["run"], [worker(), evaluator]);
  assert.equal(blocked.status, STOP_EXIT_CODE, blocked.detail);
  assert.match(blocked.stderr, /緊急停止中なので、Issue を取り込みません/, blocked.detail);
  assert.match(blocked.stderr, /設定を見直す/, blocked.detail);
  // 取り込んでいない：印も実行記録も claude の起動もない
  assert.deepEqual(f.state().issues[0]?.labels, ["okloom", "example:app"]);
  assert.deepEqual(f.runs(), []);
  assert.equal(f.claudeCalls(), 0);

  const resume = f.okloom(["resume", "--local"]);
  assert.equal(resume.status, 0, resume.detail);
  assert.equal(existsSync(file), false);
  const status2 = f.okloom(["stop", "--status"]);
  assert.equal(status2.status, 0, status2.detail);

  const run = f.okloom(["run"], [worker(), evaluator]);
  assert.equal(run.status, 0, run.detail);
  assert.match(run.stdout, /PR をマージしました/, run.detail);
});

test("ラベルの一覧を読めなくても okloom stop は止める。知らせは標準エラーにだけ出す（#399）", () => {
  const f = fixture("labels-unread");
  f.gh({
    issues: [issue(1)],
    failOnce: [{ args: ["label", "list"], stderr: "HTTP 502: Bad Gateway", exitCode: 1 }],
  });
  const stop = f.okloom(["stop", "--reason", "本番で障害"]);
  assert.equal(stop.status, 0, stop.detail);
  assert.match(stop.stdout, /Okloom を止めました/, stop.detail);
  assert.match(stop.stderr, /^ラベルの一覧を読めないので、.*HTTP 502/m, stop.detail);
  assert.doesNotMatch(stop.stdout, /ラベルの一覧/, stop.detail);
  assert.deepEqual(f.state().issues.at(-1)?.labels, ["okloom:stop"]);
});

test("途中で止まる：作業役の間に GitHub で止めると、検証ゲートの前で止まって途中を残し、再開すると取り込み直す", () => {
  const f = fixture("midway");
  f.gh({ issues: [issue(2)] });
  const base = git(["rev-parse", "refs/heads/main"], f.remote);

  // 作業役が動いている間に、人が別の端末で okloom stop を動かす
  const stopping = [process.execPath, entry, "stop", "--reason", "本番で障害"];
  const first = f.okloom(["run"], [worker([stopping]), evaluator]);
  assert.equal(first.status, STOP_EXIT_CODE, first.detail);
  assert.match(first.stdout, /緊急停止の合図があったので、検証ゲートの前で止めます/, first.detail);
  // 評価役は起動しない
  assert.equal(f.claudeCalls(), 1);

  const [stopped] = f.runs();
  assert.ok(stopped);
  assert.equal(stopped.status, "stopped");
  assert.equal(stopped.pullRequest, null);
  assert.equal(stopped.stop?.checkpoint, "gate");
  const [signal] = stopped.stop?.signals ?? [];
  assert.equal(signal?.source, "github");
  assert.equal(signal?.by, "maintainer");
  assert.ok(!Number.isNaN(Date.parse(signal?.at ?? "")));
  assert.match(signal?.reason ?? "", /本番で障害/);
  assert.match(signal?.issue ?? "", /\/issues\/3$/);
  assert.match(stopped.reason ?? "", /検証ゲートの前で止めました/);
  // 試行は、ゲートを動かさなかったものとして残す
  assert.deepEqual(
    stopped.attempts.map((a) => [a.outcome, a.gate]),
    [["blocked", null]],
  );
  // worktree とブランチ（作業役のコミット）を残す。push も PR もしない
  assert.ok(existsSync(stopped.worktree));
  assert.equal(stopped.commits.length, 1);
  assert.equal(git(["rev-parse", stopped.branch], f.user), stopped.commits[0]);
  assert.equal(git(["rev-parse", "refs/heads/main"], f.remote), base);
  assert.deepEqual(f.state().pullRequests ?? [], []);
  // Issue は取り込む前に戻し、止めたことをコメントする（合図の Issue の題名は写さない）
  const target = f.state().issues.find((i) => i.number === 2);
  assert.deepEqual(target?.labels, ["okloom", "example:app"]);
  const comment = target?.comments?.at(-1) ?? "";
  assert.match(comment, /緊急停止の合図を見つけたので、検証ゲートの前で/);
  assert.match(comment, new RegExp(stopped.branch));
  assert.doesNotMatch(comment, /本番で障害/);

  // 止めている間は取り込まない
  const blocked = f.okloom(["run"], [worker(), evaluator]);
  assert.equal(blocked.status, STOP_EXIT_CODE, blocked.detail);
  assert.equal(f.runs().length, 1);

  // 再開：停止の Issue を閉じ、ラベルを外す
  const resume = f.okloom(["resume"]);
  assert.equal(resume.status, 0, resume.detail);
  const stopIssue = f.state().issues.find((i) => i.number === 3);
  assert.equal(stopIssue?.state, "CLOSED");
  assert.deepEqual(stopIssue?.labels, []);

  const second = f.okloom(["run"], [worker(), evaluator]);
  assert.equal(second.status, 0, second.detail);
  const runs = f.runs();
  assert.deepEqual(
    runs.map((r) => r.status),
    ["stopped", "pr_created"],
  );
  assert.equal(runs[1]?.merge?.status, "merged");
});

test("自動マージを止める：PR を作った後に止めると、マージせずに PR を人に回し、実行記録に止めたことを残す", () => {
  const f = fixture("merge");
  // 停止の Issue（まだラベルなし）。PR を作った直後に、書き込み権限のある人が okloom:stop を付ける
  const stopIssue: FakeGhIssue = { number: 50, title: "デプロイを止める", body: "", labels: [] };
  const edit: FakeGhIssueEdit = {
    on: "pr create",
    issue: 50,
    addLabels: ["okloom:stop"],
    editor: "operator",
  };
  f.gh({ issues: [issue(4), stopIssue], issueEdits: [edit], permissions: { operator: "write" } });
  const base = git(["rev-parse", "refs/heads/main"], f.remote);

  const result = f.okloom(["run"], [worker(), evaluator]);
  assert.equal(result.status, STOP_EXIT_CODE, result.detail);
  assert.match(result.stdout, /承認判定：自動マージしてよい/, result.detail);
  assert.match(
    result.stdout,
    /緊急停止の合図があったので、自動マージを止めて PR を人に回します/,
    result.detail,
  );
  // マージしない
  assert.equal(git(["rev-parse", "refs/heads/main"], f.remote), base);
  const [pr] = f.state().pullRequests ?? [];
  assert.equal(pr?.state ?? "OPEN", "OPEN");
  assert.deepEqual(pr?.labels, ["okloom:needs-review"]);
  assert.match(
    pr?.comments?.at(-1) ?? "",
    /緊急停止の合図を見つけたので、この PR の自動マージを止めました/,
  );

  const [run] = f.runs();
  assert.equal(run?.status, "pr_created");
  assert.equal(run?.merge?.status, "stopped");
  assert.deepEqual(
    run?.merge?.rounds.map((r) => r.outcome),
    ["stopped"],
  );
  assert.equal(run?.stop?.checkpoint, "merge");
  assert.equal(run?.stop?.signals[0]?.by, "operator");
  assert.equal(run?.stop?.signals[0]?.reason, "デプロイを止める");
});

test("止められる人：書き込み権限のない人が okloom:stop を付けても止まらず、無視したことを警告する", () => {
  const f = fixture("untrusted");
  const fake: FakeGhIssue = {
    number: 60,
    title: "止めて",
    body: "",
    labels: ["okloom:stop"],
    author: "outsider",
    labelEvents: [{ label: "okloom:stop", actor: "outsider", createdAt: "2026-12-14T00:00:00Z" }],
  };
  f.gh({ issues: [issue(5), fake], permissions: { outsider: "read" } });

  const status = f.okloom(["stop", "--status"]);
  assert.equal(status.status, 0, status.detail);
  assert.match(
    status.stdout,
    /無視した合図: Issue #60.*outsider に書き込み権限がありません（read）/,
    status.detail,
  );

  const result = f.okloom(["run"], [worker(), evaluator]);
  assert.equal(result.status, 0, result.detail);
  assert.match(result.stderr, /停止の合図を無視しました: Issue #60/, result.detail);
  // 同じ合図の警告は 1 回だけ
  assert.equal(result.stderr.match(/停止の合図を無視しました/g)?.length, 1, result.detail);
  assert.match(result.stdout, /PR をマージしました/, result.detail);
});
