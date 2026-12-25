/**
 * 作業役が、claude の記録の場所そのものをリンクに置き換えたときの `okloom run` の E2E（docs/decisions.md「#441」）。
 *
 * 次の起動（評価役）の前に見つけ、claude を起動せずに人に回す。置き換えられるかは OS のサンドボックスで変わるので、包まずに
 * 返す偽の srt で、どの OS でも同じ場面にする。claude の場所には作り物の CLAUDE_CONFIG_DIR を使う
 */
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { totalCostUsd } from "./records.ts";
import { SRT_VERSION } from "./sandbox.ts";
import { runCli } from "./testing/cli-run.ts";
import type { FakeCall } from "./testing/fake-claude.ts";
import { cliWithFakeSrt } from "./testing/fake-srt.ts";
import {
  configOf,
  evaluator,
  fixture,
  issueOf,
  runArgs,
  runOf,
  worker,
} from "./testing/merge-e2e-fixture.ts";

test("作業役が claude の記録の場所をリンクに置き換えたら、評価役を起動せずに人に回す（#441）", (t) => {
  if (process.platform === "win32") return t.skip("この OS では srt を使おうとしません");
  const entry = cliWithFakeSrt("pl", SRT_VERSION);
  const config = { ...configOf("example:app"), modes: { sandbox: "enforce" } };
  const f = fixture("pl", {
    "app/.okloom/config.json": `${JSON.stringify(config, null, 2)}\n`,
  });
  f.gh([issueOf(1)]);
  const home = join(f.dir, "claude-home");
  const target = join(f.dir, "swap-target");
  mkdirSync(target);
  // 自分の会話の記録の場所を消し、同じ名前のリンクにする
  const swap = `const fs = require("node:fs");
const place = ${JSON.stringify(`${join(home, "projects")}/`)} + process.cwd().replace(/[^A-Za-z0-9]/g, "-");
fs.rmdirSync(place);
fs.symlinkSync(${JSON.stringify(target)}, place);`;
  const { args, options } = runArgs(f, "app", [
    worker("ok", [[process.execPath, "-e", swap]]),
    evaluator,
  ]);
  const result = runCli(args, {
    ...options,
    env: { ...options.env, CLAUDE_CONFIG_DIR: home },
    entry,
  });
  const run = runOf(f, 1);
  const detail = `${JSON.stringify(run, null, 2)}\n${result.detail}`;
  assert.equal(run.sandbox?.status, "active", detail);
  assert.equal(run.status, "needs_human", detail);
  assert.match(
    run.reason ?? "",
    /claude が記録を書く場所が、ふつうのディレクトリではありません/,
    detail,
  );
  const agents = readFileSync(join(f.dir, "claude-script.json.calls.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as FakeCall).args)
    .flatMap((a) => (a.includes("--agent") ? [a[a.indexOf("--agent") + 1]] : []));
  assert.deepEqual(agents, ["okloom:worker"], detail);
  // 起動しなかった試行も、作業役の費用と一緒に残る
  assert.deepEqual(
    run.attempts.map((a) => a.outcome),
    ["blocked"],
    detail,
  );
  assert.ok(totalCostUsd(run) > 0, detail);
  assert.deepEqual(readdirSync(target), [], detail);
});
