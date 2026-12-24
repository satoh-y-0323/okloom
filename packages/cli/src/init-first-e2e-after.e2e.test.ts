/**
 * 最初の E2E（`okloom init --first-e2e`。docs/decisions.md「#432」）の E2E のうち、PR を取り込んだ後。新しいディレクトリの中に
 * 閉じた依存を入れる準備のコマンドが、`okloom init --commands --run` の設定の案に入り、その設定の `okloom run` の
 * 新しい worktree でも動いて、E2E が通ることを確かめる。check の設定を変えた PR の示し方もここで見る。
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { LABEL_NEEDS_HUMAN, LABEL_NEEDS_REVIEW } from "./forge.ts";
import { firstE2eRunsDirOf } from "./init-first-e2e.ts";
import { runsDirOf } from "./records.ts";
import { describeRecords } from "./testing/cli-run.ts";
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
import { git, scaffoldFixture } from "./testing/scaffold-e2e-fixture.ts";

const fixture = scaffoldFixture("okloom-first-e2e-after-");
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

test("新しいディレクトリの依存を入れる準備が、取り込んだ後の init --commands --run と okloom run の両方で動く", () => {
  const { user } = fixture.repo("after", {
    "app.mjs": APP,
    "tsconfig.json": "{}\n",
    ".okloom/stack.json": appStack({
      desktop: "electron",
      commands: [{ command: "node --check app.mjs", stage: "check" }],
    }),
  });
  const make = fixture.cli("make", [
    worker({
      files: { ...DEPENDENCY, "tsconfig.json": '{ "files": [] }\n' },
      declaration: {
        setup: [SETUP],
        dependencies: [{ name: "memo-tool 1.0.0", reason: "E2E の道具" }],
        appChanges: [{ path: "tsconfig.json", reason: "E2E を型の確かめから外す" }],
      },
    }),
    breaker([BREAK_ADD]),
    evaluator,
  ]);
  const made = make.run(user, "init", "--first-e2e", "--run");
  assert.equal(made.status, 0, `${made.detail}\n${describeRecords(firstE2eRunsDirOf(user))}`);
  const pr = (JSON.parse(readFileSync(make.ghState, "utf8")) as FakeGhState).pullRequests?.[0];
  assert.ok(pr, made.detail);
  // check の設定の変更は、宣言があっても目立つ所に分けて示し、人に回す
  assert.match(pr.body, /check（型・lint・テスト）の設定を変えています。\*\*.*`tsconfig\.json`/);
  assert.deepEqual(pr.labels, [LABEL_NEEDS_REVIEW, LABEL_NEEDS_HUMAN]);

  // 人が取り込み、設定の案を確かめてコミットする
  git(["fetch", "--quiet", "origin", pr.head], user);
  git(["merge", "--quiet", "--ff-only", "FETCH_HEAD"], user);
  assert.equal(
    existsSync(join(user, "first-e2e", "node_modules")),
    false,
    "依存はまだ入っていない",
  );
  const init = make.run(user, "init", "--commands", "--run", "--runs", "2");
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
  const records = describeRecords(runsDirOf(user));
  assert.equal(done.status, 0, `${done.detail}\n${records}`);
  const state = JSON.parse(readFileSync(run.ghState, "utf8")) as FakeGhState;
  assert.equal(state.pullRequests?.length, 1, `${done.detail}\n${records}`);
  assert.match(state.pullRequests?.[0]?.body ?? "", /node first-e2e\/run\.mjs/);
});
