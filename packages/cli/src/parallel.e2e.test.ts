/**
 * ビルドした CLI（dist/okloom.js）の `okloom run` で、Issue 単位の並列（decisions.md「M5 #168」）の本筋を通す。
 * 1 回の実行が、同時に進めてよい Issue を上限まで取り込み、Issue ごとの worktree で作業役を同時に動かし、
 * 検証ゲートの E2E を 1 つずつ動かし、自動マージの順番で 1 件ずつ統合することを確かめる。
 * 同時に進める数を絞る場面（人に回る・上限・waterfall）は parallel-limits.e2e.test.ts。共通の準備は
 * testing/parallel-e2e-fixture.ts（#360）
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  entry,
  evaluator,
  fixture,
  gateOf,
  git,
  issueOf,
  keyOf,
  runOf,
  runsOf,
  worker,
} from "./testing/parallel-e2e-fixture.ts";

test("並列：同時に進めてよい 3 件を同時に進め、E2E は 1 つずつ動かし、同じファイルの変更を 1 件ずつ取り込み直して統合する", async (t) => {
  assert.ok(existsSync(entry), `${entry} がありません。先に npm run build を実行してください`);
  const f = fixture("three");
  // #2 はリスクのラベルがあるので同時に進めない（飛ばす）。#5 は上限（3 件）を超えるので取り込まない
  f.gh([issueOf(1), issueOf(2, ["security"]), issueOf(3), issueOf(4), issueOf(5)]);
  const barrier = { dir: join(f.dir, "barrier"), count: 3 };
  const result = await f.run(
    {
      [keyOf(1)]: [worker(1, "one", barrier), evaluator],
      [keyOf(3)]: [worker(2, "three", barrier), evaluator],
      [keyOf(4)]: [worker(4, "four", barrier), evaluator],
    },
    t.signal,
  );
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

test("並列：作業役が動いている間に、ほかの Issue の実行がブランチ・push・fetch・マージで clone を変えても、人に回さない（#438）", async (t) => {
  const f = fixture("clone-changes");
  f.gh([issueOf(1), issueOf(3)]);
  const slow = worker(4, "four");
  // #1 のマージまで（ブランチの作成・コミット・push・fetch・ベースの前進）が、#3 の作業役の動いている間に終わる
  const waitForMerge = `const { spawnSync } = require("node:child_process");
const git = (...args) => {
  const r = spawnSync("git", args, { encoding: "utf8" });
  if (r.status !== 0) { console.error("git " + args.join(" ") + " → " + (r.status ?? r.signal) + "\\n" + r.stderr); process.exit(1); }
  return r.stdout.trim();
};
const until = Date.now() + 600000;
const merged = () => {
  const main = git("ls-remote", "origin", "refs/heads/main").split(/\\s/)[0];
  // 同じ参照を同時に取ると、後になった側の git fetch は失敗で終わる。Okloom がマージの後に取り終えてから動かす
  return main !== process.argv[1] && git("rev-parse", "refs/remotes/origin/main") === main;
};
while (!merged()) {
  if (Date.now() > until) { console.error("merge: timed out"); process.exit(1); }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
}
git("fetch", "--quiet", "origin");
git("branch", "okloom/other-run", "origin/main");
git("push", "--quiet", "--set-upstream", "origin", "okloom/other-run");`;
  const barrier = { dir: join(f.dir, "barrier"), count: 2 };
  const [add = [], commit = [], wait = []] = worker(4, "four", barrier).commands ?? [];
  const result = await f.run(
    {
      [keyOf(1)]: [worker(1, "one", barrier), evaluator],
      [keyOf(3)]: [
        {
          ...slow,
          commands: [add, commit, wait, [process.execPath, "-e", waitForMerge, f.baseCommit]],
        },
        evaluator,
      ],
    },
    t.signal,
  );
  assert.equal(result.status, 0, result.detail);
  for (const n of [1, 3]) {
    const record = runOf(f, n);
    assert.equal(record.attempts.length, 1, result.detail);
    assert.equal(record.merge?.status, "merged", result.detail);
  }
  assert.equal(
    git(["rev-parse", "--abbrev-ref", "okloom/other-run@{upstream}"], f.user),
    "origin/okloom/other-run",
    result.detail,
  );
});
