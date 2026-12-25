/** 検証の段が書き換えたファイルの分け方と、人に回すかの決め方（rewrites.ts。docs/decisions.md「#446」） */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  announceRewrites,
  combineRewrites,
  listRewrites,
  rewritesToReview,
  stageRewrites,
  unexplainedRewrites,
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

test("人に回すのは、変更と重なるものと、ベースのコミットの同じ段でも変わると確かめていないもの", () => {
  const rewrites = [
    stageRewrites("setup", ["gen", "own", "new"], ["own"]),
    stageRewrites("check", ["gen", "late"], []),
    stageRewrites("e2e", ["gen", "other"], []),
    stageRewrites("perf", ["gen", "other", "tool"], []),
  ];
  const own = "setup: own（この変更に含まれるファイル）";
  const only = (stage: string, path: string, at: string) =>
    `${stage}: ${path}（ベースのコミットの ${at} では変わらないファイル）`;
  const unknown = (stage: string, path: string) =>
    `${stage}: ${path}（ベースのコミットでも変わるかを確かめられなかったファイル）`;
  const e2e = (paths: string[] | null) => ({ paths, reason: null, durationMs: 1 });
  const base = { setup: ["gen"], check: [] };
  const first = [
    own,
    only("setup", "new", "setup と check"),
    only("check", "late", "setup と check"),
  ];
  assert.deepEqual(rewritesToReview(rewrites, { ...base, e2e: e2e(["other"]) }), [
    ...first,
    only("E2E", "gen", "E2E"),
    only("性能の比較", "tool", "setup・check・E2E"),
  ]);
  // ベースの E2E を動かしていないか、最後まで動かなかった
  assert.deepEqual(rewritesToReview(rewrites, base), [
    ...first,
    unknown("E2E", "gen"),
    unknown("E2E", "other"),
    only("性能の比較", "other", "setup と check"),
    only("性能の比較", "tool", "setup と check"),
  ]);
  assert.deepEqual(rewritesToReview(rewrites, { ...base, e2e: e2e(null) }).slice(3), [
    unknown("E2E", "gen"),
    unknown("E2E", "other"),
    unknown("性能の比較", "other"),
    unknown("性能の比較", "tool"),
  ]);
  // ベースの check を飛ばしたか、落ちた
  assert.deepEqual(rewritesToReview(rewrites.slice(0, 2), { setup: ["gen"], check: null }), [
    own,
    unknown("setup", "new"),
    unknown("check", "late"),
  ]);
  assert.equal(rewritesToReview(rewrites, null).length, 10);
  assert.deepEqual(rewritesToReview([], null), []);
});

test("説明できない書き換えだけを残し、変更と重なるものは落とさない", () => {
  const rewrites = [stageRewrites("check", ["gen", "late", "own"], ["own"])];
  assert.deepEqual(unexplainedRewrites(rewrites, { setup: ["gen", "own"], check: [] }), [
    { stage: "check", overlapping: ["own"], others: ["late"] },
  ]);
  assert.deepEqual(unexplainedRewrites([stageRewrites("e2e", ["a"], [])], null).length, 1);
});

test("一覧は、変更と重なるものを先に並べ、決めた件数で切る", () => {
  const paths = Array.from({ length: 9 }, (_, i) => `a${i}`);
  const item = stageRewrites("setup", [...paths, "z0", "z1"], ["z0", "z1"]);
  assert.equal(listRewrites(item, 3), "z0、z1、a0 ほか 8 件");
  assert.equal(
    listRewrites(stageRewrites("check", paths, paths), 5),
    "a0、a1、a2、a3、a4 ほか 4 件",
  );
  assert.match(announceRewrites([item])[0] ?? "", /^setup が書き換えた.*z0、z1、a0/);
});

test("ファイルの名前の改行と制御文字は、文字にして出す", () => {
  const name = "a\n- b\u001b[2J\u202ec\u0085.txt";
  const shown = "a\\u000a- b\\u001b[2J\\u202ec\\u0085.txt";
  const item = stageRewrites("e2e", [name], [name]);
  assert.equal(listRewrites(item, 5), shown);
  assert.deepEqual(rewritesToReview([item], null), [`E2E: ${shown}（この変更に含まれるファイル）`]);
});

test("サブモジュールの中の書き換えは、戻したものと分けて、戻していないと書く", () => {
  const item = stageRewrites("check", ["a.txt", "lib/b.c"], [], ["lib/b.c"]);
  assert.deepEqual(announceRewrites([item]), [
    "check が書き換えたファイルを、元に戻しました（a.txt）",
    "check がサブモジュールの中を書き換えました。サブモジュールの中は戻していません（lib/b.c）",
  ]);
  const inside = stageRewrites("setup", ["lib/b.c"], [], ["lib/b.c"]);
  assert.deepEqual(announceRewrites([inside]), [
    "setup がサブモジュールの中を書き換えました。サブモジュールの中は戻していません（lib/b.c）",
  ]);
  assert.deepEqual(combineRewrites([item, item]), [item]);
});
