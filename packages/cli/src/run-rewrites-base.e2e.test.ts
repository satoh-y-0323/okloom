/**
 * 検証の段の書き換えを、ベースのコミットの E2E と比べる場面と、ident の属性のあるファイル・サブモジュールの中の書き換えの E2E
 * （docs/decisions.md「#446」）。共通の部品は testing/rewrites-e2e-fixture.ts
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  configOf,
  describeMerge,
  E2E,
  evaluator,
  fixture,
  git,
  identity,
  issueOf,
  runOf,
  runSync,
  worker,
} from "./testing/merge-e2e-fixture.ts";
import { callsOf, rewrittenItems, workerWith, write } from "./testing/rewrites-e2e-fixture.ts";

/** E2E の終わりに code を動かすプロジェクト。gen.txt は管理しているファイル */
const withE2e = (code: string, files: Record<string, string> = {}) => ({
  "app/gen.txt": "コミット\n",
  "app/e2e.mjs": `${E2E}import { existsSync } from "node:fs";\n${code}\n`,
  ...files,
});

test("E2E が変更に含まれないファイルを書き換えたら、ベースのコミットの E2E と比べ、変わらなければ評価役に確かめさせて人に回す", () => {
  const code = `if (existsSync("extra.json")) writeFileSync("gen.txt", "e2e\\n");`;
  const f = fixture("e2e-new", withE2e(code));
  f.gh([issueOf(1)]);
  const result = runSync(f, "app", [workerWith("ok", { "extra.json": "{}\n" }), evaluator]);
  assert.deepEqual(rewrittenItems(f, result), [
    "E2E: app/gen.txt（ベースのコミットの E2E では変わらないファイル）",
  ]);
  const { baseRewrites } = runOf(f, 1);
  assert.deepEqual([baseRewrites?.e2e?.paths, baseRewrites?.e2e?.reason], [[], null]);
  const [, judged] = callsOf(f);
  assert.match(judged?.prompt ?? "", /コミットの中身では満たされていない完了条件がないか/);
  assert.doesNotMatch(judged?.prompt ?? "", /変更のせいにせず/);
});

test("ベースのコミットの E2E でも書き換わるファイルなら、ふつうの動きとして、自動マージまで進む", () => {
  const f = fixture("e2e-usual", withE2e(`writeFileSync("gen.txt", "e2e\\n");`));
  f.gh([issueOf(1)]);
  const result = runSync(f, "app", [worker("ok"), evaluator]);
  assert.equal(result.status, 0, result.detail);
  const record = runOf(f, 1);
  assert.equal(record.merge?.status, "merged", result.detail);
  assert.deepEqual(record.baseRewrites?.e2e?.paths, ["app/gen.txt"], result.detail);
  const [, judged] = callsOf(f);
  assert.match(judged?.prompt ?? "", /変更の前のコミットでも書き換わるので/, result.detail);
});

test("E2E が何も書き換えなければ、ベースのコミットの E2E を動かさない", () => {
  const f = fixture("e2e-clean");
  f.gh([issueOf(1)]);
  const result = runSync(f, "app", [worker("ok"), evaluator], ["--no-merge"]);
  assert.equal(result.status, 0, result.detail);
  assert.deepEqual(runOf(f, 1).baseRewrites, { setup: [], check: [] }, result.detail);
});

test("ベースのコミットの E2E が落ちて比べられなければ、人に回す", () => {
  const code = `if (!existsSync("extra.json")) process.exit(1);
writeFileSync("gen.txt", "e2e\\n");`;
  const f = fixture("e2e-unknown", withE2e(code));
  f.gh([issueOf(1)]);
  const result = runSync(f, "app", [workerWith("ok", { "extra.json": "{}\n" }), evaluator]);
  assert.deepEqual(rewrittenItems(f, result), [
    "E2E: app/gen.txt（ベースのコミットでも変わるかを確かめられなかったファイル）",
  ]);
  const { baseRewrites } = runOf(f, 1);
  assert.equal(baseRewrites?.e2e?.paths, null, result.detail);
  assert.match(baseRewrites?.e2e?.reason ?? "", /E2E がやり直しても落ちました/, result.detail);
});

test("取り込んだ最新のベースで増えた書き換えは、そのベースのコミットと比べ、同じなら自動マージまで進み、違えば人に回す", () => {
  const cases = [
    { name: "merge-usual", when: `existsSync("side.json")`, status: "merged" },
    {
      name: "merge-new",
      when: `existsSync("side.json") && existsSync("extra.json")`,
      status: "needs_review",
    },
  ];
  for (const { name, when, status } of cases) {
    const f = fixture(name, withE2e(`if (${when}) writeFileSync("gen.txt", "e2e\\n");`));
    f.sideCommit({ "app/side.json": "{}\n" });
    f.gh([issueOf(1)]);
    const change = worker("ok", [f.pushSide()]);
    const files = { ...change.writeFiles, "extra.json": "{}\n" };
    const result = runSync(f, "app", [{ ...change, writeFiles: files }, evaluator]);
    const { merge } = runOf(f, 1);
    assert.ok(merge, result.detail);
    const detail = describeMerge(f, merge, [result]);
    assert.equal(merge.status, status, detail);
    if (status === "merged") continue;
    const comment = f.state().pullRequests?.[0]?.comments?.at(-1) ?? "";
    assert.match(comment, /E2E: app\/gen\.txt（ベースのコミットの E2E では変わらない/, detail);
  }
});

test("ident の属性のあるファイルの $Id$ の中を check が書き換えたら、元に戻して人に回す。コミットしたままの形は数えない", () => {
  const files = { "app/.gitattributes": "*.c ident\n", "app/id.c": "// $Id$\n" };
  const quiet = fixture("ident-quiet", files);
  quiet.gh([issueOf(1)]);
  // $Id$ のままのものと、中身のあるもの。直すファイルと、新しく足すファイル
  const old = "// $Id: x.c,v 1.2 2001/02/03 someone Exp $";
  const change = { "id.c": `${old} 2\n`, "new.c": `${old}\n`, "plain.c": "// $Id$ 2\n" };
  const passed = runSync(quiet, "app", [workerWith("ok", change), evaluator], ["--no-merge"]);
  assert.equal(passed.status, 0, passed.detail);
  assert.equal(runOf(quiet, 1).approval?.autoMerge, true, passed.detail);

  const f = fixture("ident", files);
  f.gh([issueOf(1)]);
  const tests = { "tests/t.cjs": write("id.c", "// $Id: check $\n") };
  const result = runSync(f, "app", [workerWith("ok", tests), evaluator]);
  assert.deepEqual(rewrittenItems(f, result), [
    "check: app/id.c（ベースのコミットの setup と check では変わらないファイル）",
  ]);
});

test("check がサブモジュールの中を書き換えたら、戻していないことを人と評価役に知らせ、人に回す", () => {
  const f = fixture("submodule");
  const lib = join(f.dir, "lib");
  mkdirSync(lib);
  git(["init", "--quiet", "--initial-branch=main"], lib);
  identity(lib);
  writeFileSync(join(lib, "a.txt"), "1\n");
  git(["add", "-A"], lib);
  git(["commit", "--quiet", "-m", "lib"], lib);
  const local = ["-c", "protocol.file.allow=always", "submodule"];
  git([...local, "add", "--quiet", lib.replaceAll("\\", "/"), "app/lib"], f.side);
  const setup = [`git ${local.join(" ")} --quiet update --init`];
  const config = JSON.stringify({ ...configOf("example:app"), setup });
  f.sideCommit({ "app/.okloom/config.json": config });
  git(f.pushSide().slice(1), f.side);
  git(["pull", "--quiet", "--no-recurse-submodules"], f.user);
  f.gh([issueOf(1)]);
  const change = workerWith("ok", { "tests/t.cjs": write("lib/a.txt", "check\n") });
  const result = runSync(f, "app", [change, evaluator]);
  assert.deepEqual(rewrittenItems(f, result), [
    "check: app/lib/a.txt（ベースのコミットの setup と check では変わらないファイル）",
    // 中は戻さないので、後の段にも挙がる
    "E2E: app/lib/a.txt（ベースのコミットの E2E では変わらないファイル）",
    "テストの品質の道具: app/lib/a.txt（ベースのコミットの setup・check・E2E では変わらないファイル）",
  ]);
  assert.match(result.stdout, /サブモジュールの中は戻していません（app\/lib\/a\.txt）/);
  assert.doesNotMatch(result.stdout, /元に戻しました/);
  const [, judged] = callsOf(f);
  assert.match(judged?.prompt ?? "", /中は戻していません。いま見えるのは書き換えた後の中身です/);
});
