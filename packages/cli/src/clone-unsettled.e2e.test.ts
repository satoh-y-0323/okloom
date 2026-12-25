/**
 * git の設定の変化の記録（`okloom/clone-changed.json`）が残っているとき、作業役を動かすどのコマンドも、理由と直し方の文で
 * 止まり、`okloom eval` は採点せずに失敗で終わることの E2E（docs/decisions.md「#446」）。`okloom run` は
 * run-clone-settings.e2e.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { LABEL_POC } from "./forge.ts";
import { runCli } from "./testing/cli-run.ts";
import { appStack } from "./testing/first-e2e-fixture.ts";
import {
  evaluator,
  fixture,
  git,
  gitScript,
  issueOf,
  runArgs,
  runSync,
  worker,
} from "./testing/merge-e2e-fixture.ts";
import { scaffoldFixture, stackFile } from "./testing/scaffold-e2e-fixture.ts";

const f = fixture("commands", {
  "app/.okloom/stack.json": appStack({
    commands: [
      { command: "node check.mjs", stage: "check" },
      { command: "node e2e.mjs", stage: "e2e", evidence: ["evidence/"] },
    ],
  }),
  "app/.okloom/rules.md": "# ルール\n\n- 値は小文字で書く\n",
  "app/.okloom/evals/value/case.json": JSON.stringify({
    version: 1,
    id: "value",
    title: "value を ok にする",
    base: "HEAD",
    expected: "solved",
    checks: [{ type: "command", command: "node check.mjs" }],
  }),
});
const POC = `## ゴール\n決める\n\n## 理由\n速さ\n\n## 案\n### A：一つ目\n一つ目\n\n### B：二つ目\n二つ目

## 比べる観点と指標\n- \`startup_ms\`：起動の時間（小さいほうがよい）\n\n## 捨てる日\n2099-12-31\n`;
f.gh([issueOf(1), { number: 7, title: "作り方", body: POC, labels: [LABEL_POC] }]);
// プロジェクト層が読む準備の報告。設定が変わる前に作っておく
const ready = runCli(["init", "--commands", "--run", "--runs", "1"], runArgs(f, "app", []).options);
assert.ok(existsSync(join(f.user, "app", ".okloom", "readiness.json")), ready.detail);
const change = worker("ok", [gitScript(`git("config", "core.fsmonitor", "secret-value");`)]);
const first = runSync(f, "app", [change, evaluator], ["--no-merge"]);
assert.equal(first.status, 1, first.detail);
const okloomDir = join(f.user, ".git", "okloom");
assert.ok(existsSync(join(okloomDir, "clone-changed.json")), first.detail);

for (const args of [
  ["init", "--project-layer", "--run"],
  ["init", "--first-e2e", "--run"],
  ["rules", "--run"],
  ["poc", "--issue", "7"],
  ["eval"],
]) {
  test(`記録が残っている間、okloom ${args.join(" ")} は理由と直し方を示して止まる`, () => {
    const { options } = runArgs(f, "app", []);
    const result = runCli(args, options);
    assert.equal(result.status, 1, result.detail);
    assert.match(
      result.stderr,
      /そのまま残っています（core\.fsmonitor）.*元に戻してください.*okloom\/clone-changed\.json/,
      result.detail,
    );
    assert.doesNotMatch(result.stderr, /^\s+at /m, result.detail);
    assert.doesNotMatch(result.detail, /secret-value/);
    assert.equal(git(["for-each-ref", "refs/heads/okloom"], f.remote), "", result.detail);
    // 採点の結果を残さない
    const evals = join(okloomDir, "evals");
    assert.deepEqual(existsSync(evals) ? readdirSync(evals) : [], [], result.detail);
  });
}

test("記録が読めないときも、okloom init --scaffold --run は理由と直し方を示して止まる", () => {
  const scaffold = scaffoldFixture("okloom-unsettled-e2e-");
  const { user } = scaffold.repo("scaffold", {
    ".okloom/stack.json": stackFile({
      ecosystem: "other",
      runtime: null,
      language: "go",
      languageVersion: "1.25",
      packageManager: "go",
    }),
  });
  mkdirSync(join(user, ".git", "okloom"), { recursive: true });
  writeFileSync(join(user, ".git", "okloom", "clone-changed.json"), "{");
  const result = scaffold.cli("scaffold", []).run(user, "init", "--scaffold", "--run");
  assert.equal(result.status, 1, result.detail);
  assert.match(result.stderr, /そのまま残っています（読めない記録）/, result.detail);
  assert.doesNotMatch(result.stderr, /^\s+at /m, result.detail);
});
