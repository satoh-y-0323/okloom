/** 検証の段が書き換えたファイルの分け方と、人に回すかの決め方（rewrites.ts。docs/decisions.md「#446」） */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  announceRewrites,
  combineRewrites,
  listRewrites,
  rewritesToReview,
  stageRewrites,
} from "./rewrites.ts";

test("書き換えたパスを、変更と重なるかで分ける。サブモジュールの中は、そのサブモジュールの変更と重なる", () => {
  assert.deepEqual(
    stageRewrites("check", ["lib/a.c", "src/b", "src/a", "src/a"], ["lib", "src/a"]),
    {
      stage: "check",
      overlapping: ["lib/a.c", "src/a"],
      others: ["src/b"],
    },
  );
  assert.deepEqual(stageRewrites("check", ["src/ab"], ["src/a"]).overlapping, []);
});

test("同じ段のものを合わせて動かす順に並べ、何も書き換えていない段を除く", () => {
  const list = [
    stageRewrites("e2e", ["x"], []),
    stageRewrites("setup", [], []),
    stageRewrites("check", ["b"], []),
    stageRewrites("check", ["a", "b"], ["b"]),
  ];
  assert.deepEqual(combineRewrites(list), [
    { stage: "check", overlapping: ["b"], others: ["a"] },
    { stage: "e2e", overlapping: [], others: ["x"] },
  ]);
});

test("人に回すのは、変更と重なるものと、ベースの setup と check では変わらないもの。ベースと比べられない段は、重なるものだけ", () => {
  const rewrites = [
    stageRewrites("setup", ["gen", "own", "new"], ["own"]),
    stageRewrites("check", ["gen", "late"], []),
    stageRewrites("e2e", ["other"], []),
  ];
  const own = "setup: own（この変更に含まれるファイル）";
  const only = (stage: string, path: string) =>
    `${stage}: ${path}（ベースのコミットの setup と check では変わらないファイル）`;
  assert.deepEqual(rewritesToReview(rewrites, { setup: ["gen"], check: [] }), [
    own,
    only("setup", "new"),
    only("check", "late"),
  ]);
  assert.deepEqual(rewritesToReview(rewrites, { setup: ["gen"], check: null }), [
    own,
    only("setup", "new"),
  ]);
  assert.deepEqual(rewritesToReview(rewrites, null), [own]);
  assert.deepEqual(rewritesToReview([], { setup: [], check: [] }), []);
});

test("一覧は、変更と重なるものを省かずに先に並べる", () => {
  const paths = Array.from({ length: 9 }, (_, i) => `a${i}`);
  const item = stageRewrites("setup", [...paths, "z0", "z1"], ["z0", "z1"]);
  assert.equal(listRewrites(item, 1), "z0、z1、a0 ほか 8 件");
  assert.match(announceRewrites([item])[0] ?? "", /^setup が書き換えた.*z0、z1、a0/);
});
