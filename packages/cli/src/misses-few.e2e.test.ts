/**
 * ビルドした CLI の `okloom misses` が、ルールの案を作らない場面と、ベースのブランチの見つけ方を確かめる。案を作って
 * PR にするところは misses.e2e.test.ts で確かめる（分けた理由は docs/decisions.md「#393」）
 *
 * - Issue 1 は Okloom が自動マージし、人が git revert で戻す。見落としのある PR が 1 件だけなので、案を作らない
 */
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runCli } from "./testing/cli-run.ts";
import {
  baseEnv,
  evaluator,
  git,
  identity,
  issueOf,
  missesScenario,
  workDir,
  worker,
} from "./testing/misses-e2e-fixture.ts";

test("okloom misses：自動マージしてリバートされた PR が 1 件だけなら、案を作らず claude を起動しない", () => {
  const { okloom, humanRevert } = missesScenario([issueOf(1, "src/api/a.js")]);
  const made = okloom(
    ["run"],
    [worker("src/api/a.js", "export const a = (url) => fetch(url);\n"), evaluator],
  );
  assert.equal(made.status, 0, made.detail);
  assert.match(made.stdout, /PR をマージしました/, made.detail);
  humanRevert("src/api/a.js");

  const tooFew = okloom(["misses", "--run"]);
  assert.equal(tooFew.status, 0, tooFew.detail);
  assert.match(tooFew.stdout, /見落としの候補 1 件（PR 1 件）/, tooFew.detail);
  assert.match(tooFew.stdout, /2 件に足りないので、ルールの案は作りません/, tooFew.detail);
  assert.deepEqual(tooFew.calls, []);
});

test("origin/HEAD がなくても、git ls-remote で origin の既定のブランチを見つけて示す（#194）", () => {
  const origin = join(workDir, "nohead-origin.git");
  const repo = join(workDir, "nohead");
  git(["init", "--quiet", "--bare", "--initial-branch=main", origin], workDir);
  mkdirSync(repo);
  git(["init", "--quiet", "--initial-branch=main"], repo);
  identity(repo);
  git(["commit", "--quiet", "--allow-empty", "-m", "init"], repo);
  git(["remote", "add", "origin", origin], repo);
  git(["push", "--quiet", "-u", "origin", "main"], repo);
  const result = runCli(["misses"], {
    cwd: repo,
    env: { ...baseEnv, OKLOOM_HOME: join(workDir, "home-nohead") },
  });
  assert.equal(result.status, 0, result.detail);
  assert.match(
    result.stdout,
    /ベースのブランチ: origin\/main（origin の HEAD から（git ls-remote））/,
    result.detail,
  );
});
