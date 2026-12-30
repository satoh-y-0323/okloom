/**
 * 最初の E2E（`okloom init --first-e2e`。docs/decisions.md「#432」）の E2E のうち、通る場合と、すでに E2E がある場合。
 * 通る場合は、PR を取り込んだ後まで続ける。新しいディレクトリの中に閉じた依存を入れる準備のコマンドが、
 * `okloom init --commands --run` の設定の案に入り、その設定の `okloom run` の新しい worktree でも動くことを確かめる。
 * 見せかけの E2E は init-first-e2e-sham.e2e.test.ts、枠組みのデータがない場合と check の設定を変えた場合は
 * init-first-e2e-other.e2e.test.ts。
 * 本物の claude・GitHub は使わない。
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LABEL_NEEDS_REVIEW } from "./forge.ts";
import { firstE2eRunsDirOf } from "./init-first-e2e.ts";
import { runsDirOf } from "./records.ts";
import { describeRecords } from "./testing/cli-run.ts";
import type { FakeGhState } from "./testing/fake-gh.ts";
import {
  APP,
  appStack,
  BREAK_ADD,
  BREAK_STARTUP,
  breaker,
  e2eScript,
  evaluator,
  worker,
} from "./testing/first-e2e-fixture.ts";
import { git, scaffoldFixture } from "./testing/scaffold-e2e-fixture.ts";

const fixture = scaffoldFixture("okloom-first-e2e-", undefined, true);
const check = { command: "node check.mjs", stage: "check" };
/** check が HEAD を動かした印（worktree の外） */
const movedMark = join(fixture.workDir, "moved");
/** Okloom のコミットの後にだけ、空のコミットを足して HEAD を動かす check */
const MOVING_CHECK = `import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
if (git("log", "-1", "--format=%s").startsWith("最初の E2E のコマンド")) {
  git("commit", "--quiet", "--allow-empty", "-m", "後から足したコミット");
  writeFileSync(${JSON.stringify(movedMark)}, "");
}
`;
const SETUP = "npm ci --prefix first-e2e";
const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

/** E2E のディレクトリの中に閉じた依存（手元のパッケージなので、ネットワークを使わない） */
const DEPENDENCY = {
  "first-e2e/.gitignore": "results/\nnode_modules/\n",
  "first-e2e/package.json": json({
    name: "first-e2e",
    private: true,
    dependencies: { "memo-tool": "file:tool" },
  }),
  "first-e2e/package-lock.json": json({
    name: "first-e2e",
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": { name: "first-e2e", dependencies: { "memo-tool": "file:tool" } },
      "node_modules/memo-tool": { resolved: "tool", link: true },
      tool: { name: "memo-tool", version: "1.0.0" },
    },
  }),
  "first-e2e/tool/package.json": json({
    name: "memo-tool",
    version: "1.0.0",
    type: "module",
    exports: "./index.mjs",
  }),
  "first-e2e/tool/index.mjs": "export const ready = true;\n",
  "first-e2e/run.mjs": `import { ready } from "memo-tool";\nif (!ready) process.exit(1);\n${e2eScript(false)}`,
};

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

test("計画は何も書かず、--run で作った E2E を、壊すと落ちると確かめてから、確かめたコミットだけの PR にする（#446）。取り込んだ後の init --commands --run と okloom run でも、依存を入れる準備から動く", () => {
  const { remote, user, main } = fixture.repo("pass", {
    "app.mjs": APP,
    "check.mjs": MOVING_CHECK,
    ".okloom/stack.json": appStack({ desktop: "electron", commands: [check] }),
  });
  const cli = fixture.cli("pass", [
    worker({
      promptIncludes: ["### Electron", "アプリを初めて起動する前に"],
      files: { ...DEPENDENCY, "first-e2e/notes.txt": "あ\ufe01\ufe02\n" },
      declaration: {
        setup: [SETUP],
        dependencies: [{ name: "memo-tool 1.0.0", reason: "E2E の道具" }],
      },
    }),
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
  // 見えない文字の場所を並べる（#481）
  assert.match(pr.body, /### 見えない文字\n[^#]*first-e2e\/notes\.txt の 1 行目：異体字セレクター/);
  assert.match(pr.body, /構文を壊す \| 判定に使えない（起動のテストが通らず/);
  assert.match(pr.body, /app\.mjs:11 \| 足したメモを保存しない \| 落ちた/);

  // 合格した後の check が HEAD を動かしても、確かめたコミットのほかは push しない（#446）
  assert.ok(existsSync(movedMark), `check が HEAD を動かしていない\n${result.detail}`);
  assert.equal(
    git(["for-each-ref", "--format=%(subject)", "refs/heads/okloom"], remote),
    "最初の E2E のコマンドを Okloom の構成に書く",
    result.detail,
  );

  // 壊した変更と宣言は残らず、E2E のコマンドは stack.json に入る
  assert.equal(git(["show", `${pr.head}:app.mjs`], remote), APP.trim());
  const files = git(["ls-tree", "-r", "--name-only", pr.head], remote).split("\n");
  assert.deepEqual(files.sort(), [
    ".okloom/stack.json",
    "app.mjs",
    "check.mjs",
    ...[...Object.keys(DEPENDENCY), "first-e2e/notes.txt"].sort(),
  ]);
  const stack = JSON.parse(git(["show", `${pr.head}:.okloom/stack.json`], remote));
  assert.deepEqual(stack.projects[0].commands, [
    check,
    { command: SETUP, stage: "setup" },
    { command: "node first-e2e/run.mjs", stage: "e2e", evidence: ["first-e2e/results/"] },
  ]);
  assert.equal(existsSync(join(homedir(), ".okloom-test-memo-app")), false);
  assert.equal(git(["worktree", "list"], user).split("\n").length, 1, "worktree を残さない");

  // 人が取り込み、設定の案を確かめてコミットする
  git(["fetch", "--quiet", "origin", pr.head], user);
  git(["merge", "--quiet", "--no-ff", "-m", "最初の E2E を取り込む", "FETCH_HEAD"], user);
  assert.equal(
    existsSync(join(user, "first-e2e", "node_modules")),
    false,
    "依存はまだ入っていない",
  );
  const init = cli.run(user, "init", "--commands", "--run", "--runs", "2");
  assert.equal(init.status, 0, init.detail);
  const report = JSON.parse(readFileSync(join(user, ".okloom", "readiness.json"), "utf8"));
  const [{ config }] = report.projects;
  assert.deepEqual(config.setup, [SETUP], init.detail);
  assert.deepEqual(config.e2e.commands, ["node first-e2e/run.mjs"]);
  assert.deepEqual(config.e2e.evidence, ["first-e2e/results/"]);
  writeFileSync(join(user, ".okloom", "config.json"), json(config));
  git(["add", "-A"], user);
  git(["commit", "--quiet", "-m", "Okloom の設定"], user);
  git(["push", "--quiet", "origin", "main"], user);

  // その設定の okloom run の新しい worktree でも、依存を入れてから E2E が通る
  const run = fixture.cli("run", [
    {
      expect: { agent: "okloom:worker" },
      writeFiles: { "app.mjs": APP.replace('"memo 1"', '"memo 1" + ""') },
      commands: [
        ["git", "add", "-A"],
        ["git", "commit", "--quiet", "-m", "版の表示を直す"],
      ],
      result: "直しました",
      costUsd: 0.1,
    },
    {
      expect: { agent: "okloom:evaluator" },
      structuredOutput: {
        criteria: [
          {
            index: 1,
            result: "pass",
            reason: "E2E が通っている",
            evidence: ["first-e2e/results/junit.xml"],
          },
        ],
        concerns: [],
        summary: "問題ない",
      },
      result: "判定しました",
      costUsd: 0.1,
    },
  ]);
  writeFileSync(
    run.ghState,
    JSON.stringify({
      labels: [{ name: "okloom" }],
      issues: [
        {
          number: 1,
          title: "版の表示を直す",
          body: "## ゴール\n\n版を表示する\n\n## 理由\n\n試験\n\n## 完了条件\n\n- [ ] 版が表示される\n",
          labels: ["okloom"],
        },
      ],
    } satisfies FakeGhState),
  );
  const done = run.run(user, "run");
  const runRecords = describeRecords(runsDirOf(user));
  assert.equal(done.status, 0, `${done.detail}\n${runRecords}`);
  const after = JSON.parse(readFileSync(run.ghState, "utf8")) as FakeGhState;
  assert.equal(after.pullRequests?.length, 1, `${done.detail}\n${runRecords}`);
  assert.match(after.pullRequests?.[0]?.body ?? "", /node first-e2e\/run\.mjs/);
});
