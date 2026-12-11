import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { withRealPath } from "./real-path.ts";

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
