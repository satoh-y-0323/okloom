/**
 * ビルドした CLI（dist/okloom.js）の `okloom run` で、Issue 単位の並列（decisions.md「M5 #168」）を通す。
 * 1 回の実行が、同時に進めてよい Issue を上限まで取り込み、Issue ごとの worktree で作業役を同時に動かし、
 * 検証ゲートの E2E を 1 つずつ動かし、自動マージの順番で 1 件ずつ統合することを確かめる。
 * GitHub は偽の gh、claude は偽の claude（Issue ごとの台本は byPrompt で分ける）、リモートは一時ディレクトリの
 * bare リポジトリ。偽の gh の `pr merge` は bare リポジトリのベースブランチを本当に進める。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { GATE_RESULT_FILE, type GateResult } from "./gate.ts";
import { type LoadedRun, readRunRecords, runsDirOf } from "./records.ts";
import { cliEntry as entry, fakeLogs, runCli } from "./testing/cli-run.ts";
import type { FakeRun } from "./testing/fake-claude.ts";
import type { FakeGhIssue, FakeGhState } from "./testing/fake-gh.ts";

const fakeClaude = fileURLToPath(new URL("./testing/fake-claude.ts", import.meta.url));
const fakeGh = fileURLToPath(new URL("./testing/fake-gh.ts", import.meta.url));
const workDir = mkdtempSync(join(tmpdir(), "okloom-parallel-e2e-"));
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

// ① は src/list.txt に broken の行があれば落ちる
const CHECK = `import { readFileSync } from "node:fs";
const list = readFileSync("src/list.txt", "utf8");
if (list.split("\\n").includes("broken")) {
  console.error("check: broken");
  process.exit(1);
}
console.log("check: ok");
`;
// ② はポートの代わりに、環境変数 OKLOOM_TEST_PORT のディレクトリを作れたときだけ動く。同時に 2 つ動くと
// 後のものが作れずに落ち、OKLOOM_TEST_PORT.collisions に記録を残す（E2E のやり直しで隠れないように）
const E2E = `import { appendFileSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
const port = process.env.OKLOOM_TEST_PORT;
try {
  mkdirSync(port);
} catch (error) {
  appendFileSync(port + ".collisions", process.cwd() + "\\n");
  console.error("e2e: port in use");
  process.exit(1);
}
try {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
  mkdirSync("evidence", { recursive: true });
  writeFileSync("evidence/result.txt", readFileSync("src/list.txt", "utf8"));
} finally {
  rmdirSync(port);
}
`;

/** 統合のときに git が自動で合わせられるよう、変える行のあいだに変えない行を挟む */
const BASE_LIST = ["line-1", "keep", "line-2", "keep", "line-3", "keep", "line-4", ""].join("\n");

function fixture(name: string, config: Record<string, unknown> = {}) {
  const dir = join(workDir, name);
  const seed = join(dir, "seed");
  const remote = join(dir, "remote.git");
  const user = join(dir, "user");
  mkdirSync(seed, { recursive: true });
  git(["init", "--quiet", "--initial-branch=main"], seed);
  identity(seed);
  write(seed, {
    "README.md": "# repo\n",
    "app/.okloom/config.json": `${JSON.stringify(
      {
        version: 1,
        check: { commands: ["node check.mjs"] },
        e2e: { commands: ["node e2e.mjs"], evidence: ["evidence/"] },
        protectedPaths: ["check.mjs", "e2e.mjs"],
        issueLabels: ["okloom", "example:app"],
        approval: { maxChangedFiles: 5, maxChangedLines: 50, escalateLabels: ["security"] },
        ...config,
      },
      null,
      2,
    )}\n`,
    "app/.gitignore": "evidence/\n",
    "app/check.mjs": CHECK,
    "app/e2e.mjs": E2E,
    "app/src/list.txt": BASE_LIST,
  });
  git(["add", "-A"], seed);
  git(["commit", "--quiet", "-m", "init"], seed);
  git(["clone", "--quiet", "--bare", seed, remote], dir);
  git(["clone", "--quiet", remote, user], dir);
  identity(user);
  const ghState = join(dir, "gh-state.json");
  const port = join(dir, "port");
  return {
    dir,
    remote,
    user,
    ghState,
    port,
    baseCommit: git(["rev-parse", "HEAD"], user),
    remoteMain: () => git(["rev-parse", "refs/heads/main"], remote),
    gh(issues: FakeGhIssue[]): void {
      const labels = ["okloom", "example:app", "security"].map((n) => ({ name: n }));
      const state: FakeGhState = { labels, issues };
      writeFileSync(ghState, JSON.stringify(state));
    },
    state: (): FakeGhState => JSON.parse(readFileSync(ghState, "utf8")) as FakeGhState,
    run(byPrompt: Record<string, FakeRun[]>) {
      const scriptPath = join(dir, "claude-script.json");
      writeFileSync(scriptPath, JSON.stringify({ runs: [], byPrompt }));
      return runCli(["run"], {
        cwd: join(user, "app"),
        timeout: 150_000,
        logs: fakeLogs({ ghState, script: scriptPath }),
        env: {
          ...baseEnv,
          OKLOOM_HOME: join(dir, "home"),
          OKLOOM_GH: fakeGh,
          OKLOOM_FAKE_GH_STATE: ghState,
          OKLOOM_CLAUDE: fakeClaude,
          OKLOOM_FAKE_CLAUDE_SCRIPT: scriptPath,
          OKLOOM_MERGE_POLL_MS: "20",
          OKLOOM_MERGE_TIMEOUT_MS: "60000",
          OKLOOM_TEST_PORT: port,
        },
      });
    },
  };
}
type Fixture = ReturnType<typeof fixture>;

const body = (goal: string): string =>
  `### ゴール\n\n${goal}\n\n### 理由\n\n使う人がいるため\n\n### 完了条件\n\n- src/list.txt の行が変わっている\n`;

const issueOf = (number: number, labels: string[] = []): FakeGhIssue => ({
  number,
  title: `行を変える（${number}）`,
  body: body(`行を変える（${number}）`),
  labels: ["okloom", "example:app", ...labels],
});

// 作業役が同時に動いていることの確かめ。待ち合わせのディレクトリに自分の印を置き、count 個そろうまで待つ。
// 作業役が 1 つずつしか動かなければ、そろわずに時間切れで落ちる
const BARRIER = `const { mkdirSync, readdirSync, writeFileSync } = require("node:fs");
const [dir, name, count] = process.argv.slice(1);
mkdirSync(dir, { recursive: true });
writeFileSync(dir + "/" + name, "");
const until = Date.now() + 60000;
while (readdirSync(dir).length < Number(count)) {
  if (Date.now() > until) { console.error("barrier: timed out"); process.exit(1); }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
}`;

/**
 * src/list.txt の line-<line> を value に変えてコミットする作業役。barrier を渡すと、同時に動くほかの作業役と
 * 待ち合わせてから終える
 */
function worker(
  line: number,
  value: string,
  barrier?: { readonly dir: string; readonly count: number },
): FakeRun {
  const content = BASE_LIST.replace(`line-${line}`, value);
  return {
    expect: { agent: "okloom:worker" },
    writeFiles: { "src/list.txt": content },
    commands: [
      ["git", "add", "-A"],
      ["git", "commit", "--quiet", "-m", `line-${line} を ${value} に`],
      ...(barrier === undefined
        ? []
        : [[process.execPath, "-e", BARRIER, barrier.dir, `line-${line}`, String(barrier.count)]]),
    ],
    result: `line-${line} を ${value} にしました`,
    costUsd: 0.5,
  };
}

const evaluator: FakeRun = {
  expect: { agent: "okloom:evaluator" },
  structuredOutput: {
    criteria: [{ index: 1, result: "pass", reason: "ok", evidence: ["src/list.txt"] }],
    concerns: [],
    summary: "完了条件を満たしている",
  },
  result: "判定しました",
  costUsd: 0.25,
};

/** 台本のキー。作業役と評価役のプロンプトのどちらにも「Issue #<番号> 」が入る（#1 と #10 は空白で見分ける） */
const keyOf = (number: number): string => `Issue #${number} `;

function runsOf(f: Fixture): LoadedRun["run"][] {
  const { runs, skipped } = readRunRecords(runsDirOf(f.user));
  assert.deepEqual(skipped, []);
  return runs.map((r) => r.run);
}

function runOf(f: Fixture, issue: number): LoadedRun["run"] {
  const found = runsOf(f).filter((r) => r.issue.number === issue);
  assert.equal(found.length, 1, `Issue #${issue} の実行記録`);
  const run = found[0];
  assert.ok(run);
  return run;
}

function gateOf(f: Fixture, runId: string, dir: string): GateResult {
  return JSON.parse(
    readFileSync(join(runsDirOf(f.user), runId, dir, GATE_RESULT_FILE), "utf8"),
  ) as GateResult;
}

test("並列：同時に進めてよい 3 件を同時に進め、E2E は 1 つずつ動かし、同じファイルの変更を 1 件ずつ取り込み直して統合する", () => {
  assert.ok(existsSync(entry), `${entry} がありません。先に npm run build を実行してください`);
  const f = fixture("three");
  // #2 はリスクのラベルがあるので同時に進めない（飛ばす）。#5 は上限（3 件）を超えるので取り込まない
  f.gh([issueOf(1), issueOf(2, ["security"]), issueOf(3), issueOf(4), issueOf(5)]);
  const barrier = { dir: join(f.dir, "barrier"), count: 3 };
  const result = f.run({
    [keyOf(1)]: [worker(1, "one", barrier), evaluator],
    [keyOf(3)]: [worker(2, "three", barrier), evaluator],
    [keyOf(4)]: [worker(4, "four", barrier), evaluator],
  });
  assert.equal(result.status, 0, result.detail);
  assert.match(
    result.stdout,
    /3 件の Issue（#1・#3・#4）を同時に進めます（上限 3 件）/,
    result.detail,
  );
  assert.match(
    result.stdout,
    /Issue #2 はほかの Issue と同時に進めないので、今回は取り込みません/,
    result.detail,
  );
  // 出力は Issue ごとに見分けられ、最後に各 Issue の結末が出る
  assert.match(result.stdout, /^\[#3\] 1 回目：作業役を起動します$/m, result.detail);
  for (const n of [1, 3, 4]) {
    assert.match(
      result.stdout,
      new RegExp(`^  Issue #${n}: PR をマージしました: .*終了コード 0$`, "m"),
      result.detail,
    );
  }

  // 取り込まなかった Issue には印を付けない
  const issues = f.state().issues;
  assert.deepEqual(issues.find((i) => i.number === 2)?.labels, [
    "okloom",
    "example:app",
    "security",
  ]);
  assert.deepEqual(issues.find((i) => i.number === 5)?.labels, ["okloom", "example:app"]);
  assert.equal(issues.find((i) => i.number === 5)?.state ?? "OPEN", "OPEN");

  const runs = [1, 3, 4].map((n) => runOf(f, n));
  assert.equal(runsOf(f).length, 3);
  // worktree・ブランチ・実行記録・費用は Issue ごと
  assert.equal(new Set(runs.map((r) => r.worktree)).size, 3);
  assert.equal(new Set(runs.map((r) => r.branch)).size, 3);
  for (const run of runs) {
    assert.equal(run.status, "pr_created");
    assert.equal(run.strategy?.structure, "parallel");
    assert.match(run.strategy?.reason ?? "", /^構成は parallel（Issue #1・#3・#4 を同時に進める）/);
    assert.equal(run.attempts.length, 1);
    assert.equal(run.attempts[0]?.worker.costUsd, 0.5);
    assert.equal(run.merge?.status, "merged", JSON.stringify(run.merge));
  }
  // 作業役は同時に動いた（3 つの作業役が待ち合わせをそろえて終えた）
  assert.equal(readdirSync(barrier.dir).length, 3);

  // E2E は 1 つずつ動いた：ポートの取り合いが起きず、やり直しもない
  assert.equal(existsSync(`${f.port}.collisions`), false, "E2E が重なりました");
  for (const run of runs) {
    assert.equal(gateOf(f, run.runId, "gate-1").e2eRetry, null);
  }

  // 統合は 1 件ずつ：順番を取った順に、前のマージが終わってから次が始まる。後の 2 件は進んだベースを取り込み、①② を回し直した
  const merges = runs
    .map((run) => {
      const merge = run.merge;
      assert.ok(merge);
      return { run, merge, acquired: Date.parse(merge.startedAt) + merge.lockWaitMs };
    })
    .sort((a, b) => a.acquired - b.acquired);
  for (const [index, current] of merges.entries()) {
    const previous = merges[index - 1];
    if (previous === undefined) continue;
    assert.ok(current.acquired >= Date.parse(previous.merge.finishedAt));
    const round = current.merge.rounds[0];
    assert.ok(round);
    assert.equal(round.base, previous.merge.mergeCommit);
    assert.equal(round.gate?.ok, true);
    assert.equal(gateOf(f, current.run.runId, "merge-1").e2eRetry, null);
  }
  const main = f.remoteMain();
  assert.equal(merges.at(-1)?.merge.mergeCommit, main);
  assert.equal(
    git(["show", `${main}:app/src/list.txt`], f.remote),
    ["one", "keep", "three", "keep", "line-3", "keep", "four"].join("\n"),
  );
});

test("並列：1 件が人に回っても、ほかの Issue は統合まで進む。上限は設定の maxParallelIssues で変えられる", () => {
  const f = fixture("one-fails", { maxParallelIssues: 2 });
  f.gh([issueOf(1), issueOf(2), issueOf(3)]);
  const result = f.run({
    // #1 の作業役はコミットを作らずに終える（人に回る）
    [keyOf(1)]: [{ ...worker(1, "one"), writeFiles: {}, commands: [] }],
    [keyOf(2)]: [worker(2, "two"), evaluator],
  });
  assert.equal(result.status, 1, result.detail);
  assert.match(result.stdout, /2 件の Issue（#1・#2）を同時に進めます（上限 2 件）/, result.detail);
  assert.match(
    result.stdout,
    /^ {2}Issue #1: 人に回しました（実行 ID .*） → 終了コード 1$/m,
    result.detail,
  );
  assert.match(
    result.stdout,
    /^ {2}Issue #2: PR をマージしました: .*終了コード 0$/m,
    result.detail,
  );
  assert.match(result.stderr, /^\[#1\] Issue #1 を人に回しました。/m, result.detail);
  assert.equal(runOf(f, 1).status, "needs_human");
  assert.equal(runOf(f, 2).merge?.status, "merged");
  assert.equal(runsOf(f).length, 2);
  const issues = f.state().issues;
  assert.ok(issues.find((i) => i.number === 1)?.labels.includes("okloom:needs-human"));
  assert.deepEqual(issues.find((i) => i.number === 3)?.labels, ["okloom", "example:app"]);
  assert.equal(
    git(["show", `${f.remoteMain()}:app/src/list.txt`], f.remote),
    BASE_LIST.replace("line-2", "two").trimEnd(),
  );
});

test("並列：プロファイルが waterfall なら、同時に進めてよい Issue があっても 1 件だけを single で進める", () => {
  const f = fixture("waterfall", { profile: "waterfall" });
  f.gh([issueOf(1), issueOf(2)]);
  const result = f.run({ [keyOf(1)]: [worker(1, "one"), evaluator] });
  assert.equal(result.status, 0, result.detail);
  assert.doesNotMatch(result.stdout, /同時に進めます/, result.detail);
  const run = runOf(f, 1);
  assert.equal(run.strategy?.structure, "single");
  assert.equal(run.strategy?.parallelAllowed, false);
  assert.equal(runsOf(f).length, 1);
  assert.deepEqual(f.state().issues.find((i) => i.number === 2)?.labels, ["okloom", "example:app"]);
});
