/**
 * 新規アプリの骨組み（`okloom init --scaffold`）と最初の E2E（`okloom init --first-e2e`）でも、検証から push までが同じ
 * コミットを扱うことの E2E（docs/decisions.md「#446」）。検証の間に HEAD が動けば PR を作らず、合格した後に動いたときは、
 * Okloom が確かめたコミットのほかを push しない。`okloom run` などは run-judged-commit.e2e.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { FakeRun } from "./testing/fake-claude.ts";
import type { FakeGhState } from "./testing/fake-gh.ts";
import {
  APP,
  appStack,
  BREAK_ADD,
  breaker,
  e2eScript,
  evaluator,
  worker,
} from "./testing/first-e2e-fixture.ts";
import { MOVE_HEAD } from "./testing/move-head.ts";
import { git, scaffoldFixture, stackFile } from "./testing/scaffold-e2e-fixture.ts";

const fixture = scaffoldFixture("okloom-init-judged-e2e-");
const MOVED =
  /コマンドの後に、worktree の HEAD が、Okloom の決めたコミット（[0-9a-f]{12}）から別のコミット/;
/** ES モジュールの中で動かす形 */
const MOVE = `import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
${MOVE_HEAD}`;
const pullRequests = (ghState: string) =>
  (JSON.parse(readFileSync(ghState, "utf8")) as FakeGhState).pullRequests ?? [];
const branches = (remote: string): string => git(["for-each-ref", "refs/heads/okloom"], remote);

test("最初の E2E：検証の間に HEAD が動いたら、PR を作らずに理由を示して止まる", () => {
  const { remote, user } = fixture.repo("e2e-moved", {
    "app.mjs": APP,
    ".okloom/stack.json": appStack({
      desktop: "electron",
      commands: [{ command: "node --check app.mjs", stage: "check" }],
    }),
  });
  const cli = fixture.cli("e2e-moved", [
    worker({
      files: {
        "first-e2e/move.cjs": MOVE_HEAD,
        "first-e2e/run.mjs": `import "./move.cjs";\n${e2eScript(false)}`,
      },
    }),
    breaker([BREAK_ADD]),
    evaluator,
  ]);
  const result = cli.run(user, "init", "--first-e2e", "--run");
  assert.equal(result.status, 1, result.detail);
  assert.match(result.stderr, MOVED, result.detail);
  assert.doesNotMatch(result.stderr, /^\s+at /m, result.detail);
  assert.deepEqual(pullRequests(cli.ghState), [], result.detail);
  assert.equal(branches(remote), "", result.detail);
});

test("最初の E2E：合格した後の check が HEAD を動かしても、確かめたコミットのほかは push しない", () => {
  const { remote, user } = fixture.repo("e2e-after", {
    "app.mjs": APP,
    // Okloom のコミットの後にだけ、空のコミットを足す check
    "check.mjs": `import { execFileSync } from "node:child_process";
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
if (git("log", "-1", "--format=%s").startsWith("最初の E2E のコマンド")) git("commit", "--quiet", "--allow-empty", "-m", "後から足したコミット");
`,
    ".okloom/stack.json": appStack({
      desktop: "electron",
      commands: [{ command: "node check.mjs", stage: "check" }],
    }),
  });
  const cli = fixture.cli("e2e-after", [worker({}), breaker([BREAK_ADD]), evaluator]);
  const result = cli.run(user, "init", "--first-e2e", "--run");
  assert.equal(result.status, 0, result.detail);
  assert.equal(pullRequests(cli.ghState).length, 1, result.detail);
  const pushed = git(["for-each-ref", "--format=%(subject)", "refs/heads/okloom"], remote);
  assert.equal(pushed, "最初の E2E のコマンドを Okloom の構成に書く", result.detail);
});

test("骨組み：検証の間に HEAD が動いたら、PR を作らずに理由を示して止まる", () => {
  const { remote, user } = fixture.repo("scaffold-moved", {
    "README.md": "# word count\n",
    ".okloom/stack.json": stackFile({
      ecosystem: "other",
      runtime: null,
      language: "go",
      languageVersion: "1.25",
      packageManager: "go",
    }),
  });
  const source = { url: "https://go.dev/doc/", title: "Go", retrievedAt: "2026-12-21" };
  const skeleton: FakeRun = {
    expect: { agent: "okloom:worker" },
    writeFiles: {
      "go.mod": "module example.invalid/wc\n\ngo 1.25\n",
      ".gitignore": "e2e-results/\nokloom-scaffold-evidence/\n",
      "README.md":
        "# word count\n\n## コマンド\n\n```shell\nnode scripts/setup.mjs\nnode scripts/check.mjs\nnode scripts/e2e.mjs\n```\n",
      "scripts/setup.mjs": 'console.log("ok");\n',
      "scripts/check.mjs": 'console.log("ok");\n',
      "scripts/e2e.mjs": `${MOVE}
const fs = require("node:fs");
fs.mkdirSync("e2e-results", { recursive: true });
fs.writeFileSync("e2e-results/output.txt", "3\\n");
`,
      "okloom-commands.json": `${JSON.stringify({
        version: 1,
        setup: [{ command: "node scripts/setup.mjs", sources: [source] }],
        check: [{ command: "node scripts/check.mjs", sources: [source] }],
        e2e: [{ command: "node scripts/e2e.mjs", sources: [source] }],
      })}\n`,
    },
    commands: [
      ["git", "add", "-A"],
      ["git", "commit", "--quiet", "-m", "骨組み"],
    ],
    result: "骨組みを作りました",
    costUsd: 0.5,
  };
  const cli = fixture.cli("scaffold-moved", [skeleton, evaluator]);
  const result = cli.run(user, "init", "--scaffold", "--run");
  assert.equal(result.status, 1, result.detail);
  assert.match(result.stderr, MOVED, result.detail);
  assert.doesNotMatch(result.stderr, /^\s+at /m, result.detail);
  assert.deepEqual(pullRequests(cli.ghState), [], result.detail);
  assert.equal(branches(remote), "", result.detail);
});
