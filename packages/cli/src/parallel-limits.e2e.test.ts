/**
 * ビルドした CLI（dist/okloom.js）の `okloom run` で、Issue 単位の並列（decisions.md「M5 #168」）のうち、同時に進める数を
 * 絞る場面を通す：1 件が人に回ってもほかの Issue は統合まで進むこと・上限を設定の maxParallelIssues で変えられること・
 * プロファイルが waterfall なら 1 件だけを single で進めること。同時に進めて統合する本筋は parallel.e2e.test.ts。
 * 共通の準備は testing/parallel-e2e-fixture.ts（#360）
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  BASE_LIST,
  evaluator,
  fixture,
  git,
  issueOf,
  keyOf,
  runOf,
  runsOf,
  worker,
} from "./testing/parallel-e2e-fixture.ts";

test("並列：1 件が人に回っても、ほかの Issue は統合まで進む。上限は設定の maxParallelIssues で変えられる", async (t) => {
  const f = fixture("one-fails", { maxParallelIssues: 2 });
  f.gh([issueOf(1), issueOf(2), issueOf(3)]);
  const result = await f.run(
    {
      // #1 の作業役はコミットを作らずに終える（人に回る）
      [keyOf(1)]: [{ ...worker(1, "one"), writeFiles: {}, commands: [] }],
      [keyOf(2)]: [worker(2, "two"), evaluator],
    },
    t.signal,
  );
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

test("並列：プロファイルが waterfall なら、同時に進めてよい Issue があっても 1 件だけを single で進める", async (t) => {
  const f = fixture("waterfall", { profile: "waterfall" });
  f.gh([issueOf(1), issueOf(2)]);
  const result = await f.run({ [keyOf(1)]: [worker(1, "one"), evaluator] }, t.signal);
  assert.equal(result.status, 0, result.detail);
  assert.doesNotMatch(result.stdout, /同時に進めます/, result.detail);
  const run = runOf(f, 1);
  assert.equal(run.strategy?.structure, "single");
  assert.equal(run.strategy?.parallelAllowed, false);
  assert.equal(runsOf(f).length, 1);
  assert.deepEqual(f.state().issues.find((i) => i.number === 2)?.labels, ["okloom", "example:app"]);
});

test("並べて進める Issue の setup が、同じ git の設定と、worktree のパスの入った hook を書いても、どれも統合まで進む（#438）", async (t) => {
  const f = fixture("setup-hooks", { setup: ["node setup.cjs"] });
  // どの作業役も、ほかの作業役がそろうまで終わらない
  const barrier = { dir: join(f.dir, "barrier"), count: 3 };
  // 1 つ目より後の setup は、作業役が動き始めるのを待ってから書く
  writeFileSync(
    join(f.user, "app", "setup.cjs"),
    `const { execFileSync } = require("node:child_process");
const { existsSync, mkdirSync, writeFileSync } = require("node:fs");
const [first, working] = ${JSON.stringify([join(f.dir, "first-setup"), barrier.dir])};
if (existsSync(first)) {
  while (!existsSync(working)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
}
writeFileSync(first, "");
const config = (key, value) => execFileSync("git", ["config", key, value]);
config("core.hooksPath", ".husky/_");
config("filter.lfs.clean", "git-lfs clean -- %f");
config("filter.lfs.smudge", "git-lfs smudge -- %f");
config("submodule.lib.url", "https://example.invalid/lib.git");
const args = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
const hooks = execFileSync("git", args, { encoding: "utf8" }).trim() + "/hooks";
mkdirSync(hooks, { recursive: true });
writeFileSync(hooks + "/pre-commit", "#!/bin/sh\\n# " + process.cwd() + "\\n", { mode: 0o755 });
`,
  );
  git(["add", "-A"], f.user);
  git(["commit", "--quiet", "-m", "setup"], f.user);
  git(["push", "--quiet", "origin", "main"], f.user);
  f.gh([issueOf(1), issueOf(2), issueOf(3)]);
  const result = await f.run(
    {
      [keyOf(1)]: [worker(1, "one", barrier), evaluator],
      [keyOf(2)]: [worker(2, "two", barrier), evaluator],
      [keyOf(3)]: [worker(3, "three", barrier), evaluator],
    },
    t.signal,
  );
  assert.equal(result.status, 0, result.detail);
  for (const number of [1, 2, 3]) {
    assert.equal(runOf(f, number).merge?.status, "merged", result.detail);
  }
});
