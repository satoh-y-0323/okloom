/**
 * 検証の段（setup・check）が管理しているファイルを書き換えたときの、記録・作業役と評価役への伝え方・承認判定と、元に戻せない
 * ときの人への回し方の E2E（docs/decisions.md「#446」）。共通の準備は testing/merge-e2e-fixture.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { LABEL_NEEDS_HUMAN, LABEL_NEEDS_REVIEW } from "./forge.ts";
import type { CliRun } from "./testing/cli-run.ts";
import type { FakeCall, FakeRun } from "./testing/fake-claude.ts";
import {
  CHECK,
  configOf,
  describeMerge,
  evaluator,
  type Fixture,
  fixture,
  issueOf,
  runOf,
  runSync,
  worker,
} from "./testing/merge-e2e-fixture.ts";

/** value のほかに、ファイルを足す作業役 */
const workerWith = (value: string, files: Record<string, string>): FakeRun => {
  const base = worker(value);
  return { ...base, writeFiles: { ...base.writeFiles, ...files } };
};
const callsOf = (f: Fixture): FakeCall[] =>
  readFileSync(join(f.dir, "claude-script.json.calls.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as FakeCall);

/** 合格したが、規則 files_rewritten で人に回り、マージしていない。当たった項目を返す */
function rewrittenItems(f: Fixture, result: CliRun): readonly string[] {
  const record = runOf(f, 1);
  assert.equal(record.status, "pr_created", result.detail);
  assert.equal(record.merge, null, result.detail);
  const [pr] = f.state().pullRequests ?? [];
  assert.deepEqual(pr?.labels, [LABEL_NEEDS_REVIEW], result.detail);
  assert.deepEqual(
    record.approval?.hits.map((hit) => hit.rule),
    ["files_rewritten"],
    result.detail,
  );
  const items = record.approval?.hits[0]?.items ?? [];
  for (const item of items) assert.ok(pr?.body.includes(item), result.detail);
  return items;
}

const write = (path: string, text: string) =>
  `require("node:fs").writeFileSync(${JSON.stringify(path)}, ${JSON.stringify(text)});\n`;

test("check が、この変更に含まれるファイルを書き換えたら、元に戻して知らせ、評価役に確かめさせ、合格しても人に回す", () => {
  const f = fixture("own-file");
  f.gh([issueOf(1)]);
  const change = workerWith("wrong", { "tests/t.cjs": write("src/value.txt", "ok\n") });
  const result = runSync(f, "app", [change, evaluator]);
  assert.deepEqual(rewrittenItems(f, result), [
    "check: app/src/value.txt（この変更に含まれるファイル）",
  ]);
  assert.match(result.stdout, /書き換えたファイルを、元に戻しました（app\/src\/value\.txt）/);
  const [, judged] = callsOf(f);
  assert.match(judged?.prompt ?? "", /コミットの中身では満たされていない完了条件がないか/);
  assert.doesNotMatch(judged?.prompt ?? "", /変更のせいにせず/);
  // 評価役の git にも、ランナーと同じコミットを見せる
  assert.equal(judged?.gitEnv?.GIT_NO_REPLACE_OBJECTS, "1", result.detail);
  assert.equal(judged?.gitEnv?.GIT_GRAFT_FILE, "/dev/null", result.detail);
});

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

test("setup が多くのファイルを書き換えても、この変更に含まれるファイルは省かずに出し、人に回す", () => {
  const names = Array.from({ length: 60 }, (_, i) => `a/${String(i).padStart(2, "0")}.txt`);
  const f = fixture(
    "many-files",
    withSetup(
      `const fs = require("node:fs");
for (const name of fs.readdirSync("a")) fs.writeFileSync("a/" + name, "setup\\n");
fs.writeFileSync("src/value.txt", "ok\\n");
`,
      Object.fromEntries(names.map((name) => [`app/${name}`, "コミット\n"])),
    ),
  );
  f.gh([issueOf(1)]);
  const result = runSync(f, "app", [worker("wrong"), evaluator]);
  assert.deepEqual(rewrittenItems(f, result), [
    "setup: app/src/value.txt（この変更に含まれるファイル）",
  ]);
  const own = /setup（61 件。はじめの 1 件は、この変更に含まれるファイル）：app\/src\/value\.txt、/;
  assert.match(f.state().pullRequests?.[0]?.body ?? "", own, result.detail);
  const [, judged] = callsOf(f);
  assert.ok(judged?.prompt?.includes(JSON.stringify(["app/src/value.txt"])), result.detail);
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
  assert.match(record.reason ?? "", /オブジェクトの置き換え/, result.detail);
  assert.equal(callsOf(f).length, 1, result.detail);
});
