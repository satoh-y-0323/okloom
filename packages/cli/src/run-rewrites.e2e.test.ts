/**
 * 検証の段（setup・check・E2E）が管理しているファイルを書き換えたときの、記録・作業役と評価役への伝え方・承認判定と、元に戻せない
 * ときの人への回し方の E2E（docs/decisions.md「#446」）。共通の準備は testing/merge-e2e-fixture.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { LABEL_NEEDS_HUMAN, LABEL_NEEDS_REVIEW } from "./forge.ts";
import type { FakeRun } from "./testing/fake-claude.ts";
import {
  CHECK,
  configOf,
  describeMerge,
  evaluator,
  fixture,
  issueOf,
  runOf,
  runSync,
  worker,
} from "./testing/merge-e2e-fixture.ts";
import { callsOf, rewrittenItems, workerWith, write } from "./testing/rewrites-e2e-fixture.ts";

const withSetup = (code: string, files: Record<string, string> = {}) => ({
  "app/.okloom/config.json": JSON.stringify({
    ...configOf("example:app"),
    setup: ["node setup.cjs"],
  }),
  "app/setup.cjs": code,
  ...files,
});

test("setup が、ベースのコミットでは変えなかったファイルを書き換えたら、合格しても人に回す", () => {
  const f = fixture(
    "new-file",
    withSetup(
      `const fs = require("node:fs");
if (fs.existsSync("extra.json")) fs.writeFileSync("gen.txt", "extra\\n");
`,
      { "app/gen.txt": "コミット\n" },
    ),
  );
  f.gh([issueOf(1)]);
  const result = runSync(f, "app", [workerWith("ok", { "extra.json": "{}\n" }), evaluator]);
  assert.deepEqual(rewrittenItems(f, result), [
    "setup: app/gen.txt（ベースのコミットの setup と check では変わらないファイル）",
  ]);
  assert.deepEqual(runOf(f, 1).baseRewrites, { setup: [], check: [] }, result.detail);
});

test("落ちた段の書き換えも元に戻し、要るならコミットするよう作業役に返す", () => {
  const f = fixture("failed-stage");
  f.gh([issueOf(1)]);
  const failing = workerWith("ok", {
    "tests/t.cjs": `${write("src/value.txt", "check\n")}process.exit(1);\n`,
  });
  const retry: FakeRun = {
    ...workerWith("ok", { "tests/t.cjs": "// 直した\n" }),
    expect: {
      agent: "okloom:worker",
      promptIncludes: ["書き換えた中身が要るなら、コミットしてください: app/src/value.txt"],
    },
  };
  const result = runSync(f, "app", [failing, retry, evaluator], ["--no-merge"]);
  assert.equal(result.status, 0, result.detail);
  const record = runOf(f, 1);
  assert.equal(record.attempts.length, 2, result.detail);
  assert.equal(record.approval?.autoMerge, true, result.detail);
});

/** 管理しているファイルを書き換え、git が戻せない状態を残す */
const BREAKS = `
const run = (...args) => require("node:child_process").execFileSync("git", args, { encoding: "utf8" }).trim();
const leave = () => {
  require("node:fs").writeFileSync("src/value.txt", "check\\n");
  require("node:fs").writeFileSync(run("rev-parse", "--path-format=absolute", "--git-path", "index.lock"), "");
};
`;
const NOT_RESTORED = /元の状態に戻せませんでした.*index\.lock/s;

test("書き換えを元に戻せなければ、PR を作らずに、理由を書いて Issue を人に回す", () => {
  const f = fixture("stuck");
  f.gh([issueOf(1)]);
  const change = workerWith("ok", { "tests/t.cjs": `${BREAKS}leave();\n` });
  const result = runSync(f, "app", [change, evaluator]);
  assert.equal(result.status, 1, result.detail);
  const record = runOf(f, 1);
  assert.equal(record.status, "needs_human", result.detail);
  assert.match(record.reason ?? "", NOT_RESTORED, result.detail);
  assert.equal(f.state().pullRequests?.length ?? 0, 0, result.detail);
  const [issue] = f.state().issues;
  assert.ok(issue?.labels.includes(LABEL_NEEDS_HUMAN), result.detail);
  assert.match(issue?.comments?.join("\n") ?? "", NOT_RESTORED, result.detail);
});

test("ベースを取り込んだ後の検証で、書き換えを元に戻せなければ、PR に印と理由を付けて人に回す", () => {
  const f = fixture("stuck-merge", {
    "app/tests/t.cjs": `${BREAKS}if (run("log", "-1", "--format=%p").includes(" ")) leave();\n`,
  });
  f.sideCommit({ "app/src/other.txt": "other\n" });
  f.gh([issueOf(1)]);
  const result = runSync(f, "app", [worker("ok", [f.pushSide()]), evaluator]);
  const { merge } = runOf(f, 1);
  assert.ok(merge, result.detail);
  const detail = describeMerge(f, merge, [result]);
  assert.equal(merge.status, "needs_review", detail);
  const [pr] = f.state().pullRequests ?? [];
  assert.deepEqual(pr?.labels, [LABEL_NEEDS_REVIEW], detail);
  assert.match(pr?.comments?.at(-1) ?? "", NOT_RESTORED, detail);
});

test("マージした後の検証で、書き換えを元に戻せなければ、落ちたのではなく確かめられなかったと Issue で知らせる", () => {
  const f = fixture("stuck-after-merge", {
    "app/check.mjs": `import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
${CHECK}${BREAKS}
const branch = spawnSync("git", ["symbolic-ref", "--quiet", "HEAD"]).status === 0;
if (!branch && run("rev-parse", "HEAD") === run("ls-remote", "origin", "refs/heads/main").split(/\\s/)[0]) leave();
`,
  });
  f.gh([issueOf(1)]);
  const result = runSync(f, "app", [worker("ok"), evaluator]);
  assert.equal(result.status, 1, result.detail);
  const { merge } = runOf(f, 1);
  assert.ok(merge, result.detail);
  const detail = describeMerge(f, merge, [result]);
  assert.equal(merge.status, "base_failed", detail);
  const issue = f.state().issues.at(-1);
  assert.match(issue?.title ?? "", /検証できませんでした/, detail);
  assert.match(issue?.body ?? "", NOT_RESTORED, detail);
});

test("検証の間に clone の参照が想定と変わったら、評価役を起動せずに人に回す", () => {
  const f = fixture("refs-changed");
  f.gh([issueOf(1)]);
  const change = workerWith("ok", {
    "tests/t.cjs": `const git = (...args) => require("node:child_process").execFileSync("git", args, { encoding: "utf8" }).trim();
if (git("replace", "--list") === "") git("replace", "HEAD", "HEAD~1");
`,
  });
  const result = runSync(f, "app", [change, evaluator]);
  assert.equal(result.status, 1, result.detail);
  const record = runOf(f, 1);
  assert.equal(record.status, "needs_human", result.detail);
  assert.match(record.reason ?? "", /オブジェクトの置き換え refs\/replace\//, result.detail);
  assert.equal(callsOf(f).length, 1, result.detail);
});
