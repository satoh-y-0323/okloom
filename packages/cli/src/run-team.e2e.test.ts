/**
 * ビルドした CLI（dist/okloom.js）の `okloom run` で、チームで使う形（decisions.md「#334」）を通す。チームの
 * メンバーそれぞれのマシンを、同じ bare リポジトリを origin にした 2 つの clone（OKLOOM_HOME も別）で表し、
 * GitHub は 2 つの clone が共有する 1 つの偽の gh の状態、claude は clone ごとの偽の claude で表す。
 *
 * - 担当者で絞って取り込む（--assignee）
 * - 取り込みの印（origin の refs/okloom/claims/issue-<番号>）をほかの実行が持っていれば、取り込まずに次の Issue に進む
 * - 2 つの clone を同時に動かしても、同じ Issue を二重に取り込まず、マージは重ならず、後の PR は先のマージを
 *   取り込んで ①② をやり直してからマージされる
 * - 自動マージの順番の印（origin の refs/okloom/merge-lock）をほかの実行が持っていれば、消えるまで待つ。
 *   止まった実行の印は okloom clean --merge-lock で消せる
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
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { type LoadedRun, readRunRecords, runsDirOf } from "./records.ts";
import { claimLockName, MERGE_LOCK_NAME, originLocks } from "./remote-lock.ts";
import { cliEntry as entry, fakeLogs, runCli, startCli } from "./testing/cli-run.ts";
import type { FakeRun } from "./testing/fake-claude.ts";
import type { FakeGhIssue, FakeGhState } from "./testing/fake-gh.ts";
import { MERGE_SAFETY_TIMEOUT_MS } from "./testing/merge-timing.ts";
import { waitUntil } from "./testing/wait.ts";

const fakeClaude = fileURLToPath(new URL("./testing/fake-claude.ts", import.meta.url));
const fakeGh = fileURLToPath(new URL("./testing/fake-gh.ts", import.meta.url));
const workDir = mkdtempSync(join(tmpdir(), "okloom-team-e2e-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

const { NODE_TEST_CONTEXT: _, ...baseEnv } = process.env;

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 60_000 });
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
const E2E = `import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
mkdirSync("evidence", { recursive: true });
writeFileSync("evidence/result.txt", readFileSync("src/list.txt", "utf8"));
`;

/** 統合のときに git が自動で合わせられるよう、変える行のあいだに変えない行を挟む */
const BASE_LIST = ["line-1", "keep", "line-2", "keep", "line-3", ""].join("\n");

/** 1 つの origin と、メンバーそれぞれのマシンを表す 2 つの clone（alice と bob） */
function team(name: string) {
  const dir = join(workDir, name);
  const seed = join(dir, "seed");
  const remote = join(dir, "remote.git");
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
        // 1 回の okloom run は 1 件だけを進める（チームで同時に動かすのは、別々の clone）
        maxParallelIssues: 1,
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
  const ghState = join(dir, "gh-state.json");
  const member = (who: string) => {
    const clone = join(dir, who);
    git(["clone", "--quiet", remote, clone], dir);
    identity(clone);
    const script = join(dir, `${who}-claude.json`);
    const options = (byPrompt: Record<string, FakeRun[]>) => {
      writeFileSync(script, JSON.stringify({ runs: [], byPrompt }));
      return {
        cwd: join(clone, "app"),
        logs: fakeLogs({ ghState, script }),
        env: {
          ...baseEnv,
          OKLOOM_HOME: join(dir, `${who}-home`),
          OKLOOM_GH: fakeGh,
          OKLOOM_FAKE_GH_STATE: ghState,
          // gh でログインしている人は clone ごとに違う
          OKLOOM_FAKE_GH_VIEWER: who,
          OKLOOM_CLAUDE: fakeClaude,
          OKLOOM_FAKE_CLAUDE_SCRIPT: script,
          OKLOOM_MERGE_POLL_MS: "20",
          OKLOOM_MERGE_TIMEOUT_MS: MERGE_SAFETY_TIMEOUT_MS,
        },
      };
    };
    return {
      clone,
      run: (byPrompt: Record<string, FakeRun[]>, args: readonly string[] = []) =>
        runCli(["run", ...args], { ...options(byPrompt), timeout: 150_000 }),
      start: (byPrompt: Record<string, FakeRun[]>, args: readonly string[] = []) =>
        startCli(["run", ...args], options(byPrompt)),
      cli: (args: readonly string[]) => runCli(args, { ...options({}), timeout: 60_000 }),
      runs: (): LoadedRun["run"][] => {
        const { runs, skipped } = readRunRecords(runsDirOf(clone));
        assert.deepEqual(skipped, []);
        return runs.map((r) => r.run);
      },
    };
  };
  return {
    dir,
    remote,
    alice: member("alice"),
    bob: member("bob"),
    gh(issues: FakeGhIssue[], viewer = "alice", failOnce: FakeGhState["failOnce"] = []): void {
      const labels = ["okloom", "example:app", "security"].map((n) => ({ name: n }));
      const state: FakeGhState = {
        labels,
        issues,
        viewer,
        failOnce,
        permissions: { alice: "write", bob: "write", maintainer: "admin" },
      };
      writeFileSync(ghState, JSON.stringify(state));
    },
    state: (): FakeGhState => JSON.parse(readFileSync(ghState, "utf8")) as FakeGhState,
    remoteMain: () => git(["rev-parse", "refs/heads/main"], remote),
    /** origin の印（refs/okloom/ の参照） */
    remoteLocks: () => git(["for-each-ref", "--format=%(refname)", "refs/okloom/"], remote),
  };
}

const body = (goal: string): string =>
  `### ゴール\n\n${goal}\n\n### 理由\n\n使う人がいるため\n\n### 完了条件\n\n- src/list.txt の行が変わっている\n`;

const issueOf = (number: number, assignees: string[] = []): FakeGhIssue => ({
  number,
  title: `行を変える（${number}）`,
  body: body(`行を変える（${number}）`),
  labels: ["okloom", "example:app"],
  assignees,
});

// 2 つの clone の作業役が同時に動いていることの確かめ。待ち合わせのディレクトリに自分の印を置き、count 個そろうまで待つ
const BARRIER = `const { mkdirSync, readdirSync, writeFileSync } = require("node:fs");
const [dir, name, count] = process.argv.slice(1);
mkdirSync(dir, { recursive: true });
writeFileSync(dir + "/" + name, "");
const until = Date.now() + 60000;
while (readdirSync(dir).length < Number(count)) {
  if (Date.now() > until) { console.error("barrier: timed out"); process.exit(1); }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
}`;

/** src/list.txt の line-<line> を value に変えてコミットする作業役 */
function worker(
  line: number,
  value: string,
  barrier?: { readonly dir: string; readonly count: number },
): FakeRun {
  return {
    expect: { agent: "okloom:worker" },
    writeFiles: { "src/list.txt": BASE_LIST.replace(`line-${line}`, value) },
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

/** 台本のキー。作業役と評価役のプロンプトのどちらにも「Issue #<番号> 」が入る */
const keyOf = (number: number): string => `Issue #${number} `;

test("チーム：--assignee で、自分の担当の Issue だけを取り込む。ほかの実行が取り込みの印を持つ Issue は理由を出して飛ばして次に進み、印を消すと取り込む", () => {
  assert.ok(existsSync(entry), `${entry} がありません。先に npm run build を実行してください`);
  const t = team("assignee");
  // alice の担当は #1 と #4。#2 は担当者がいない
  t.gh([issueOf(1, ["alice"]), issueOf(2), issueOf(3, ["bob"]), issueOf(4, ["alice"])], "alice");
  // ほかのマシンの実行が #1 と #4 の印を取った直後（ラベルを付ける前）
  const locks = originLocks(t.bob.clone);
  for (const n of [1, 4]) {
    const held = locks.tryTake(claimLockName(n), {
      runId: "20261220T000000Z-b0b000",
      takenAt: "2026-12-20T00:00:00.000Z",
      by: "carol",
    });
    assert.equal(held.kind, "taken");
  }
  const skipped = (n: number): string =>
    `Issue #${n} はほかの実行が取り込んでいるので、取り込みません（実行 ID 20261220T000000Z-b0b000・carol・2026-12-20T00:00:00.000Z に取った。印: origin の refs/okloom/claims/issue-${n}）`;
  const untouched = (numbers: readonly number[], detail: string): void => {
    for (const n of numbers) {
      assert.deepEqual(
        t.state().issues.find((i) => i.number === n)?.labels,
        ["okloom", "example:app"],
        `#${n}\n${detail}`,
      );
    }
  };

  // ログイン名で絞る。alice の担当はどちらも印があるので、取り込めるものがない（#2 と #3 には進まない）
  const named = t.bob.run({}, ["--assignee", "alice"]);
  assert.equal(named.status, 0, named.detail);
  for (const n of [1, 4]) assert.ok(named.stdout.includes(skipped(n)), named.detail);
  assert.deepEqual(t.bob.runs(), [], named.detail);
  untouched([1, 2, 3, 4], named.detail);

  // 止まった実行の印は okloom clean --claim で消せる（持ち主を表示する）
  const cleaned = t.alice.cli(["clean", "--claim", "4"]);
  assert.equal(cleaned.status, 0, cleaned.detail);
  assert.match(
    cleaned.stdout,
    /印を消しました: origin の refs\/okloom\/claims\/issue-4（実行 ID 20261220T000000Z-b0b000・carol/,
    cleaned.detail,
  );
  assert.equal(t.remoteLocks(), "refs/okloom/claims/issue-1", cleaned.detail);

  // 自分（@me）で絞る。印の残る #1 は飛ばし、取り込みの途中で置き場所が失敗した #2 は戻して次に進み（#468）、
  // 印を消した #4 を取り込む。取り込めなかった Issue があるので、終了コードは 1
  const state = t.state();
  t.gh(
    state.issues.map((i) => (i.number === 2 ? { ...i, assignees: ["alice"] } : i)),
    "alice",
    [{ on: "issue edit", target: "2", stderr: "HTTP 502", exitCode: 1 }],
  );
  const result = t.alice.run({ [keyOf(4)]: [worker(3, "alice"), evaluator] }, [
    "--assignee",
    "@me",
    "--no-merge",
  ]);
  assert.equal(result.status, 1, result.detail);
  assert.match(result.stderr, /Issue #2 を取り込めませんでした。.*HTTP 502/, result.detail);
  assert.ok(result.stdout.includes(skipped(1)), result.detail);
  assert.match(result.stdout, /Issue #4「行を変える（4）」を取り込みました/, result.detail);
  assert.deepEqual(
    t.alice.runs().map((r) => r.issue.number),
    [4],
    result.detail,
  );
  untouched([1, 2, 3], result.detail);
  // 自分の印は終われば放し、ほかの実行の印は残す
  assert.equal(t.remoteLocks(), "refs/okloom/claims/issue-1", result.detail);

  // origin が印の作成を断ったら、残りの Issue を試さず、ラベルにも触れずに止める（#468）
  const hook = join(t.remote, "hooks", "pre-receive");
  mkdirSync(dirname(hook), { recursive: true });
  writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  t.gh([issueOf(5), issueOf(6)]);
  const refused = t.alice.run({});
  assert.equal(refused.status, 1, refused.detail);
  assert.deepEqual(
    refused.stderr.match(/取り込みの印を作れないので[^#]*#\d+/g),
    ["取り込みの印を作れないので、ほかの Issue も取り込みません（Issue #5"],
    refused.detail,
  );
  assert.deepEqual(
    t.state().issues.map((i) => i.labels),
    [issueOf(5).labels, issueOf(6).labels],
    refused.detail,
  );
  rmSync(hook);

  // お試しモードでは担当者で絞れない
  const local = t.alice.cli(["run", "--local", "--assignee", "@me"]);
  assert.equal(local.status, 1, local.detail);
  assert.match(local.stderr, /--assignee はお試しモード（--local）では使えません/, local.detail);
});

test("チーム：2 つの clone を同時に動かしても、同じ Issue を二重に取り込まず、マージは重ならず、後の PR は先のマージを取り込んで ①② をやり直す", async () => {
  const t = team("together");
  t.gh([issueOf(1), issueOf(2)]);
  // どちらの clone がどちらの Issue を取り込んでもよいよう、どちらの台本にも両方を書く。作業役は待ち合わせて、
  // 2 つの clone の実行が同時に進んでいることを確かめる
  const barrier = { dir: join(t.dir, "barrier"), count: 2 };
  const byPrompt = {
    [keyOf(1)]: [worker(1, "one", barrier), evaluator],
    [keyOf(2)]: [worker(2, "two", barrier), evaluator],
  };
  const alice = t.alice.start(byPrompt);
  const bob = t.bob.start(byPrompt);
  const [a, b] = await Promise.all([alice.done, bob.done]);
  assert.equal(a.status, 0, a.detail);
  assert.equal(b.status, 0, b.detail);
  // 2 つの作業役が待ち合わせをそろえて終えた（同時に動いた）
  assert.equal(readdirSync(barrier.dir).length, 2);

  // 1 つの Issue を取り込んだのは 1 つの clone だけ
  const runs = [...t.alice.runs(), ...t.bob.runs()];
  assert.deepEqual(runs.map((r) => r.issue.number).sort(), [1, 2], `${a.detail}\n${b.detail}`);
  for (const run of runs) {
    assert.equal(run.status, "pr_created");
    assert.equal(run.merge?.status, "merged", JSON.stringify(run.merge));
  }
  // マージは重ならない：順番を取った順に、先のマージが終わってから後のマージが始まる
  const merges = runs
    .map((run) => {
      const merge = run.merge;
      assert.ok(merge);
      return { run, merge, acquired: Date.parse(merge.startedAt) + merge.lockWaitMs };
    })
    .sort((x, y) => x.acquired - y.acquired);
  const [first, second] = merges;
  assert.ok(first && second);
  assert.ok(
    second.acquired >= Date.parse(first.merge.finishedAt),
    `${JSON.stringify(first.merge)}\n${JSON.stringify(second.merge)}`,
  );
  // 後の PR は、先のマージを取り込んで ①② をやり直してからマージした
  const round = second.merge.rounds[0];
  assert.ok(round);
  assert.equal(round.base, first.merge.mergeCommit);
  assert.equal(round.gate?.ok, true);
  const main = t.remoteMain();
  assert.equal(second.merge.mergeCommit, main);
  assert.equal(
    git(["show", `${main}:app/src/list.txt`], t.remote),
    ["one", "keep", "two", "keep", "line-3"].join("\n"),
  );
  // 印は残らない
  assert.equal(t.remoteLocks(), "");

  // 記録はマシン（clone）ごとに分かれ、実行記録と監査ログに起動した人（ログイン名とホスト名）が残る
  for (const [who, member] of [
    ["alice", t.alice],
    ["bob", t.bob],
  ] as const) {
    const [run] = member.runs();
    assert.deepEqual(run?.launchedBy, { login: who, host: hostname() });
    const audit = member.cli(["audit", "show", "--launched-by", who, "--json"]);
    assert.equal(audit.status, 0, audit.detail);
    const lines = JSON.parse(audit.stdout) as {
      event: { runId: string | null; type: string; data: Record<string, unknown> };
    }[];
    assert.ok(lines.length > 0, audit.detail);
    assert.ok(
      lines.every((line) => line.event.runId === run?.runId),
      audit.detail,
    );
    const started = lines.find((line) => line.event.type === "run_started");
    assert.deepEqual(started?.event.data.launchedBy, { login: who, host: hostname() });
    const other = member.cli(["audit", "show", "--launched-by", who === "alice" ? "bob" : "alice"]);
    assert.match(other.stdout, /当てはまる出来事はありません/, other.detail);
    const metrics = member.cli(["metrics", "--launched-by", who, "--no-fetch", "--json"]);
    assert.equal(metrics.status, 0, metrics.detail);
    assert.equal(
      (JSON.parse(metrics.stdout) as { runs: { total: number } }).runs.total,
      1,
      metrics.detail,
    );
    const none = member.cli(["metrics", "--launched-by", "carol", "--no-fetch", "--json"]);
    assert.equal(
      (JSON.parse(none.stdout) as { runs: { total: number } }).runs.total,
      0,
      none.detail,
    );
  }
  // 公開される文（PR の本文とコメント）にホスト名を書かない
  for (const pr of t.state().pullRequests ?? []) {
    assert.ok(!pr.body.includes(hostname()), pr.body);
  }
});

test("チーム：ほかのマシンの実行が自動マージの順番の印を持っていれば、消えるまでマージせずに待つ。止まった印は okloom clean --merge-lock で消せる", async () => {
  const t = team("merge-lock");
  t.gh([issueOf(1)]);
  const before = t.remoteMain();
  // bob のマシンの実行がマージの順番を持ったまま止まった
  const held = originLocks(t.bob.clone).tryTake(MERGE_LOCK_NAME, {
    runId: "20261220T000000Z-5ec0d0",
    takenAt: "2026-12-20T00:00:00.000Z",
    by: "bob",
  });
  assert.equal(held.kind, "taken");
  const alice = t.alice.start({ [keyOf(1)]: [worker(1, "one"), evaluator] });
  await waitUntil(
    "ほかの実行のマージを待つ表示",
    () =>
      alice
        .stdout()
        .includes(
          "ほかの実行（実行 ID 20261220T000000Z-5ec0d0・bob・2026-12-20T00:00:00.000Z に取った）のマージが終わるのを待っています（origin の refs/okloom/merge-lock）",
        ),
    120_000,
    () => alice.stdout(),
  );
  // 待っている間はマージしない
  assert.equal(t.remoteMain(), before);
  // alice の実行は #1 の取り込みの印を持っている。持ち主はログイン名だけで、ホスト名は書かない（公開のリポジトリでは誰でも読める）
  const claim = originLocks(t.bob.clone).holder(claimLockName(1));
  assert.equal(claim?.by, "alice");
  const claimText = git(["log", "-1", "--format=%B", "refs/okloom/claims/issue-1"], t.remote);
  assert.ok(!claimText.includes(hostname()), claimText);

  const dry = t.bob.cli(["clean", "--merge-lock", "--dry-run"]);
  assert.equal(dry.status, 0, dry.detail);
  assert.match(
    dry.stdout,
    /消す印: origin の refs\/okloom\/merge-lock（実行 ID 20261220T000000Z-5ec0d0/,
    dry.detail,
  );
  const cleaned = t.bob.cli(["clean", "--merge-lock"]);
  assert.equal(cleaned.status, 0, cleaned.detail);
  assert.match(
    cleaned.stdout,
    /印を消しました: origin の refs\/okloom\/merge-lock/,
    cleaned.detail,
  );

  const done = await alice.done;
  assert.equal(done.status, 0, done.detail);
  const [run] = t.alice.runs();
  assert.equal(run?.merge?.status, "merged", done.detail);
  assert.notEqual(t.remoteMain(), before);
  assert.equal(t.remoteLocks(), "");
});
