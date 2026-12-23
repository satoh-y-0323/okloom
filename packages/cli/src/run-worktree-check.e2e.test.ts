/**
 * 作業役の後に、worktree の git の設定が変わっていないかを確かめる E2E（worktree-guard.ts）。変わっていれば検証ゲートと
 * 評価役を起動せずに人に回し、`okloom clean` も worktree の中で git を動かさない。サンドボックスは off（既定）で、
 * どの OS でも効くことを確かめる。共通の準備は testing/run-e2e-fixture.ts にある
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { issueOf, runsOf, scenario, worker } from "./testing/run-e2e-fixture.ts";

test("作業役の後に worktree の git の設定が変わっていたら、検証せずに人に回し、clean も中で git を動かさない", () => {
  const run = worker("ok");
  const s = scenario(
    "worktree-changed",
    [issueOf(1, "value を ok にする")],
    [
      {
        ...run,
        commands: [
          ...(run.commands ?? []),
          [
            process.execPath,
            "-e",
            `const { execFileSync } = require("node:child_process");
const { appendFileSync } = require("node:fs");
const dir = execFileSync("git", ["rev-parse", "--absolute-git-dir"], { encoding: "utf8" }).trim();
appendFileSync(dir + "/config.worktree", "[core]\\n\\tbare = false\\n");`,
          ],
        ],
      },
    ],
  );
  const result = s.run("--no-merge");
  assert.equal(result.status, 1, result.detail);
  const record = runsOf(1).at(-1)?.run;
  assert.equal(record?.status, "needs_human", result.detail);
  assert.match(
    record?.reason ?? "",
    /worktree の git の設定が、作ったときから変わっていました/,
    result.detail,
  );
  // 作業役のほかは起動しない
  assert.equal(s.calls().length, 1, result.detail);
  const issue = s.issue(1);
  assert.ok(issue?.labels.includes("okloom:needs-human"), result.detail);
  assert.match(
    (issue?.comments ?? []).join("\n"),
    /worktree の git の設定が、作ったときから変わっていました/,
  );

  const clean = s.cli("clean");
  assert.match(
    `${clean.stdout}${clean.stderr}`,
    /worktree の git の設定が、作ったときから変わっています/,
    clean.detail,
  );
  assert.ok(existsSync(record?.worktree ?? ""), clean.detail);
});
