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

test("E2E が変更に含まれないファイルを書き換えたら、ベースのコミットの E2E と比べ、変わらなければ評価役に確かめさせて人に回す。評価役が動かし直して違う中身になったことも、合格の後の指摘を聞く間のものも含めて示す", () => {
  const code = `if (existsSync("extra.json")) for (const f of ["gen.txt", "gen2.txt"]) writeFileSync(f, "e2e\\n");`;
  const f = fixture("e2e-new", withE2e(code, { "app/gen2.txt": "コミット\n" }));
  f.gh([issueOf(1)]);
  const differ = (file: string) => [
    [process.execPath, "-e", `require("node:fs").writeFileSync("${file}", "違う中身")`],
  ];
  const result = runSync(
    f,
    "app",
    [workerWith("ok", { "extra.json": "{}\n" }), { ...evaluator, commands: differ("gen.txt") }],
    [],
    {},
    {
      commands: differ("gen2.txt"),
      structuredOutput: { summary: JSON.stringify({ findings: [], looked: "" }) },
    },
  );
  assert.deepEqual(rewrittenItems(f, result), [
    "E2E: app/gen.txt（ベースのコミットの E2E では変わらないファイル）",
    "E2E: app/gen2.txt（ベースのコミットの E2E では変わらないファイル）",
    // 評価役の後の中身が、検証ゲートの記録と違う（#469）。gen2.txt は、合格の後の指摘を聞く間（#487）
    "評価役: app/gen.txt（評価役が動かし直したテストが、検証ゲートのときと違う中身に書き換えたファイル）",
    "評価役: app/gen2.txt（評価役が動かし直したテストが、検証ゲートのときと違う中身に書き換えたファイル）",
  ]);
  const { baseRewrites } = runOf(f, 1);
  assert.deepEqual([baseRewrites?.e2e?.paths, baseRewrites?.e2e?.reason], [[], null]);
  const [, judged] = callsOf(f);
  assert.match(judged?.prompt ?? "", /コミットの中身では満たされていない完了条件がないか/);
  assert.doesNotMatch(judged?.prompt ?? "", /変更のせいにせず/);
});

test("ベースのコミットの E2E でも書き換わるファイルなら、ふつうの動きとして、自動マージしてよいと判定する", () => {
  const f = fixture("e2e-usual", withE2e(`writeFileSync("gen.txt", "e2e\\n");`));
  f.gh([issueOf(1)]);
  const result = runSync(f, "app", [worker("ok"), evaluator], ["--no-merge"]);
  assert.equal(result.status, 0, result.detail);
  const record = runOf(f, 1);
  assert.equal(record.approval?.autoMerge, true, result.detail);
  assert.deepEqual(record.baseRewrites?.e2e?.paths, ["app/gen.txt"], result.detail);
  const [, judged] = callsOf(f);
  assert.match(judged?.prompt ?? "", /変更の前のコミットでも書き換わるので/, result.detail);
});

test("取り込んだ最新のベースで増えた書き換えは、そのベースのコミットと比べ、同じなら自動マージまで進む", () => {
  const f = fixture(
    "merge-usual",
    withE2e(`if (existsSync("side.json")) writeFileSync("gen.txt", "e2e\\n");`),
  );
  f.sideCommit({ "app/side.json": "{}\n" });
  f.gh([issueOf(1)]);
  const result = runSync(f, "app", [worker("ok", [f.pushSide()]), evaluator]);
  const { merge } = runOf(f, 1);
  assert.ok(merge, result.detail);
  assert.equal(merge.status, "merged", describeMerge(f, merge, [result]));
});

test("ident の属性のあるファイルの $Id$ の中を check が書き換えたら、元に戻して人に回す。コミットしたままの形は数えない", () => {
  // $Id$ のままのものと、中身のあるもの。直すファイル（old.c）と、新しく足すファイル
  const old = "// $Id: x.c,v 1.2 2001/02/03 someone Exp $";
  const f = fixture("ident", {
    "app/.gitattributes": "*.c ident\n",
    "app/id.c": "// $Id$\n",
    "app/old.c": "// $Id$\n",
  });
  f.gh([issueOf(1)]);
  const change = workerWith("ok", {
    "old.c": `${old} 2\n`,
    "new.c": `${old}\n`,
    "plain.c": "// $Id$ 2\n",
    "tests/t.cjs": write("id.c", "// $Id: check $\n"),
  });
  const result = runSync(f, "app", [change, evaluator]);
  // コミットしたままの形の 3 つは挙がらない
  assert.deepEqual(rewrittenItems(f, result), [
    "check: app/id.c（ベースのコミットの setup と check では変わらないファイル）",
  ]);
  assert.equal(runOf(f, 1).attempts.length, 1, result.detail);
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
