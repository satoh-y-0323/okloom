/**
 * 検証の段の書き換えを、ベースのコミットの E2E と比べるときの、やり直しと時間の上限の E2E（docs/decisions.md「#446」）。
 * 共通の部品は testing/rewrites-e2e-fixture.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type * as Gate from "./gate.ts";
import {
  describeMerge,
  E2E,
  evaluator,
  type Fixture,
  fixture,
  git,
  issueOf,
  runOf,
  runSync,
  worker,
} from "./testing/merge-e2e-fixture.ts";
import { workerWith } from "./testing/rewrites-e2e-fixture.ts";

const { runGate }: typeof Gate = await import(
  pathToFileURL(join(import.meta.dirname, "..", "dist", "gate.js")).href
);

/** 変更（extra.json）のない所では base を動かし、続けて gen.txt を書き換える E2E */
const project = (base: string) => ({
  "app/gen.txt": "コミット\n",
  "app/e2e.mjs": `${E2E}import { appendFileSync, existsSync } from "node:fs";
if (!existsSync("extra.json")) {
  ${base}
}
writeFileSync("gen.txt", "e2e\\n");
`,
});
/** E2E の終わらないベース */
const HANG = "setInterval(() => {}, 1000); await new Promise(() => {});";

/** extra.json を足したコミットに、比べる時間を決めて検証ゲートを動かす */
function gate(f: Fixture, remainingMs: number, e2eTurn?: Gate.E2eTurn) {
  const base = git(["rev-parse", "HEAD"], f.side);
  f.sideCommit({ "app/extra.json": "{}\n" });
  return runGate({
    worktreeDir: f.side,
    baseRef: base,
    projectDir: "app",
    outDir: join(f.dir, "gate"),
    env: process.env,
    sandbox: null,
    e2eTurn,
    baseRewrites: { known: { setup: [], check: [] }, remainingMs: () => remainingMs },
  });
}

test("ベースのコミットの E2E が 1 回だけ落ちたら、やり直して比べる", async () => {
  const f = fixture(
    "retry",
    project(`if (!existsSync("tried")) { writeFileSync("tried", ""); process.exit(1); }`),
  );
  const result = await gate(f, 600_000);
  assert.equal(result.ok, true);
  assert.deepEqual(result.baseRewrites?.e2e?.paths, ["app/gen.txt"]);
});

test("ベースのコミットの E2E が、比べるのに使える時間で終わらなければ、確かめられなかったとして先に進む", async () => {
  const f = fixture("hang", project(HANG));
  const result = await gate(f, 3_000);
  assert.equal(result.ok, true);
  assert.equal(result.baseRewrites?.e2e?.paths, null);
  assert.match(result.baseRewrites?.e2e?.reason ?? "", /比べる時間が足りませんでした/);
});

test("E2E の順番が来ないまま比べる時間を使い切ったら、待たずに進み、後で来た順番は次に渡す", async () => {
  const f = fixture("turn", project(""));
  let asked = 0;
  let open: (release: () => void) => void = () => {};
  const second = new Promise<() => void>((resolve) => {
    open = resolve;
  });
  // 1 回目は判定するコミットの E2E、2 回目がベース
  const result = await gate(f, 3_000, async () => (++asked === 1 ? () => {} : second));
  assert.equal(result.ok, true);
  assert.match(result.baseRewrites?.e2e?.reason ?? "", /比べる時間が足りませんでした/);
  assert.equal(asked, 2);
  await new Promise<void>((resolve) => open(resolve));
});

test("ベースの E2E で確かめられなかった結果は、次の試行に持ち越さず、もう一度比べる", () => {
  // 1 回目の試行の間（やり直しを含めて 2 回）だけ落ちる
  const f = fixture(
    "carry",
    project(`const file = process.env.OKLOOM_TEST_COUNT;
  if (!existsSync(file) || readFileSync(file, "utf8").length < 2) {
    appendFileSync(file, "x");
    process.exit(1);
  }`),
  );
  f.gh([issueOf(1)]);
  const failed = {
    ...evaluator,
    structuredOutput: {
      criteria: [{ index: 1, result: "fail", reason: "まだ", evidence: ["src/value.txt"] }],
      concerns: [],
      summary: "満たしていない",
    },
  };
  const env = { OKLOOM_TEST_COUNT: join(f.dir, "count.txt") };
  const runs = [workerWith("ok", { "extra.json": "{}\n" }), failed, worker("ok2"), evaluator];
  const result = runSync(f, "app", runs, ["--no-merge"], env);
  const record = runOf(f, 1);
  assert.equal(record.attempts.length, 2, result.detail);
  assert.match(result.stdout, /確かめられませんでした：.*やり直しても落ちました/, result.detail);
  assert.deepEqual(record.baseRewrites?.e2e?.paths, ["app/gen.txt"], result.detail);
  assert.equal(record.approval?.autoMerge, true, result.detail);
  assert.equal(readFileSync(env.OKLOOM_TEST_COUNT, "utf8"), "xx", result.detail);
});

test("自動マージの間の比べは、自動マージの残り時間で切り上げ、PR を人に回す", () => {
  // 取り込んだ最新のベース（side.json）の E2E だけが終わらない
  const f = fixture("merge-limit", {
    "app/gen.txt": "コミット\n",
    "app/e2e.mjs": `${E2E}import { existsSync } from "node:fs";
if (existsSync("side.json")) {
  if (!existsSync("extra.json")) { ${HANG} }
  writeFileSync("gen.txt", "e2e\\n");
}
`,
  });
  f.sideCommit({ "app/side.json": "{}\n" });
  f.gh([issueOf(1)]);
  const change = worker("ok", [f.pushSide()]);
  const files = { ...change.writeFiles, "extra.json": "{}\n" };
  const result = runSync(f, "app", [{ ...change, writeFiles: files }, evaluator], [], {
    OKLOOM_MERGE_TIMEOUT_MS: "20000",
  });
  const { merge } = runOf(f, 1);
  assert.ok(merge, result.detail);
  assert.equal(merge.status, "needs_review", describeMerge(f, merge, [result]));
  const comment = f.state().pullRequests?.[0]?.comments?.at(-1) ?? "";
  assert.match(comment, /E2E: app\/gen\.txt（ベースのコミットでも変わるかを確かめられなかった/);
});
