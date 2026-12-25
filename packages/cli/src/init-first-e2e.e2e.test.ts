/**
 * 最初の E2E（`okloom init --first-e2e`。docs/decisions.md「#432」）の E2E のうち、通る場合と、すでに E2E がある場合。
 * 見せかけの E2E は init-first-e2e-sham.e2e.test.ts、枠組みのデータがない場合は init-first-e2e-other.e2e.test.ts。
 * 本物の claude・GitHub は使わない。
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LABEL_NEEDS_REVIEW } from "./forge.ts";
import { firstE2eRunsDirOf } from "./init-first-e2e.ts";
import { describeRecords } from "./testing/cli-run.ts";
import type { FakeGhState } from "./testing/fake-gh.ts";
import {
  APP,
  appStack,
  BREAK_ADD,
  BREAK_STARTUP,
  breaker,
  evaluator,
  worker,
} from "./testing/first-e2e-fixture.ts";
import { git, scaffoldFixture } from "./testing/scaffold-e2e-fixture.ts";

const fixture = scaffoldFixture("okloom-first-e2e-", undefined, true);
const check = { command: "node --check app.mjs", stage: "check" };

test("すでに E2E があるプロジェクトは断り、動かし方を案内する", () => {
  const { user } = fixture.repo("existing", {
    "app.mjs": APP,
    ".okloom/stack.json": appStack({
      commands: [check, { command: "node e2e.mjs", stage: "e2e", evidence: ["out/"] }],
    }),
  });
  const result = fixture.cli("existing", []).run(user, "init", "--first-e2e");
  assert.equal(result.status, 1, result.detail);
  assert.match(result.stderr, /もう E2E のコマンドがあります（node e2e\.mjs）/);
  assert.match(result.stderr, /okloom init --commands --run/);
});

test("計画は何も書かず、--run で作った E2E を、壊すと落ちると確かめてから人に回す PR にする", () => {
  const { remote, user, main } = fixture.repo("pass", {
    "app.mjs": APP,
    ".okloom/stack.json": appStack({ desktop: "electron", commands: [check] }),
  });
  const cli = fixture.cli("pass", [
    worker({ promptIncludes: ["### Electron", "アプリを初めて起動する前に"] }),
    // 1 つ目はアプリが起動しなくなるので数えず、2 つ目で落ちる
    breaker([BREAK_STARTUP, BREAK_ADD]),
    evaluator,
  ]);

  const plan = cli.run(user, "init", "--first-e2e");
  assert.equal(plan.status, 0, plan.detail);
  assert.match(plan.stdout, /枠組みごとの動かし方: Electron/);
  assert.match(plan.stdout, /コマンド 1 回の上限: 600 秒/);
  assert.match(plan.stdout, /commandTimeoutSeconds/);
  assert.match(plan.stdout, /何も書いていません/);
  assert.equal(git(["status", "--porcelain"], user), "");
  assert.equal(git(["branch", "--list", "okloom/*"], user), "");

  const result = cli.run(user, "init", "--first-e2e", "--run");
  const records = describeRecords(firstE2eRunsDirOf(user));
  assert.equal(result.status, 0, `${result.detail}\n${records}`);
  assert.equal(git(["rev-parse", "main"], remote), main, "main は変わらない");

  const state = JSON.parse(readFileSync(cli.ghState, "utf8")) as FakeGhState;
  const pr = state.pullRequests?.[0];
  assert.ok(pr, result.detail);
  assert.deepEqual(pr.labels, [LABEL_NEEDS_REVIEW], pr.body);
  assert.doesNotMatch(pr.body, /## 未確認/);
  assert.match(pr.body, /そのままの状態で 3 回通りました/);
  assert.match(pr.body, /構文を壊す \| 判定に使えない（起動のテストが通らず/);
  assert.match(pr.body, /app\.mjs:11 \| 足したメモを保存しない \| 落ちた/);

  // 壊した変更と宣言は残らず、E2E のコマンドは stack.json に入る
  assert.equal(git(["show", `${pr.head}:app.mjs`], remote), APP.trim());
  const files = git(["ls-tree", "-r", "--name-only", pr.head], remote).split("\n");
  assert.deepEqual(files.sort(), [
    ".okloom/stack.json",
    "app.mjs",
    "first-e2e/.gitignore",
    "first-e2e/run.mjs",
  ]);
  const stack = JSON.parse(git(["show", `${pr.head}:.okloom/stack.json`], remote));
  assert.deepEqual(stack.projects[0].commands, [
    check,
    { command: "node first-e2e/run.mjs", stage: "e2e", evidence: ["first-e2e/results/"] },
  ]);
  assert.equal(existsSync(join(homedir(), ".okloom-test-memo-app")), false);
  assert.equal(git(["worktree", "list"], user).split("\n").length, 1, "worktree を残さない");
});
