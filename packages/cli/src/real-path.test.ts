import assert from "node:assert/strict";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { isPlainFileInside, staysInside, withRealPath } from "./real-path.ts";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "okloom-real-path-")));
after(() => rmSync(root, { recursive: true, force: true }));

test("実体のパスならそれだけ、リンクなら実体のパスも返す。存在しなければ渡したパスだけ", () => {
  const real = join(root, "real");
  mkdirSync(real);
  assert.deepEqual(withRealPath(real), [real]);
  const link = join(root, "link");
  // Windows は管理者の権限なしで作れるジャンクションにする。ほかの OS では種類の指定は使われない
  symlinkSync(real, link, "junction");
  assert.deepEqual(withRealPath(link), [link, real]);
  const missing = join(root, "missing");
  assert.deepEqual(withRealPath(missing), [missing]);
});

test("リンクを通って root の外に出るパスと、別の名前のあるファイルを見分ける", () => {
  const inside = join(root, "inside");
  const outside = join(root, "outside");
  mkdirSync(join(inside, "dir"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(inside, "dir", "a.txt"), "a");
  writeFileSync(join(outside, "b.txt"), "b");
  symlinkSync(outside, join(inside, "out"), "junction");
  symlinkSync(join(root, "gone"), join(inside, "broken"), "junction");
  symlinkSync(join(inside, "dir"), join(inside, "alias"), "junction");

  assert.equal(staysInside(inside, inside), true);
  assert.equal(staysInside(inside, join(inside, "dir", "a.txt")), true);
  assert.equal(staysInside(inside, join(inside, "new", "deep", "c.txt")), true);
  assert.equal(staysInside(inside, join(inside, "alias", "a.txt")), true);
  assert.equal(staysInside(inside, outside), false);
  assert.equal(staysInside(inside, join(inside, "out")), false);
  assert.equal(staysInside(inside, join(inside, "out", "b.txt")), false);
  assert.equal(staysInside(inside, join(inside, "out", "new.txt")), false);
  assert.equal(staysInside(inside, join(inside, "broken", "x")), false);

  assert.equal(isPlainFileInside(inside, join(inside, "dir", "a.txt")), true);
  assert.equal(isPlainFileInside(inside, join(inside, "dir")), false);
  assert.equal(isPlainFileInside(inside, join(inside, "missing")), false);
  assert.equal(isPlainFileInside(inside, join(inside, "out", "b.txt")), false);
  linkSync(join(outside, "b.txt"), join(inside, "hard.txt"));
  assert.equal(isPlainFileInside(inside, join(inside, "hard.txt")), false);
});
