import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, parse, sep } from "node:path";
import { after, test } from "node:test";
import {
  isLink,
  isPlainFileInside,
  launchablePath,
  staysInside,
  withRealPath,
} from "./real-path.ts";
import { LINK_KINDS, linkTarget } from "./testing/outside-link.ts";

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

test("isLink：リンクだけを見分け、書き方の違うパスはリンクと見なさない", () => {
  const base = join(root, "isLink");
  const real = join(base, "Long Named Directory é");
  mkdirSync(real, { recursive: true });
  writeFileSync(join(real, "file.txt"), "");
  for (const path of [
    real,
    join(real, "file.txt"),
    join(base, "none"),
    `${real}${sep}`,
    join(root, ".", "isLink"),
    parse(root).root,
  ])
    assert.equal(isLink(path), false, path);
  // 大文字・小文字を区別しない場所（Windows・macOS の既定）と、文字の正規化を区別しない場所（macOS）
  for (const path of [real.toUpperCase(), real.normalize("NFD"), real.normalize("NFC")])
    if (existsSync(path)) assert.equal(isLink(path), false, path);
  if (process.platform === "win32") {
    const short = spawnSync("cmd.exe", ["/d", "/c", 'for %I in (".") do @echo %~sI'], {
      cwd: real,
      encoding: "utf8",
      windowsVerbatimArguments: true,
    }).stdout.trim();
    assert.ok(existsSync(short), short);
    assert.equal(isLink(short), false, short);
  }
  for (const kind of LINK_KINDS) {
    // 同じ親の中のもの・外のもの・もうないものを指すリンク
    const gone = join(base, `gone-${kind}`);
    mkdirSync(gone);
    for (const [name, to] of [
      ["sibling", real],
      ["parent", root],
      ["dangling", gone],
    ] as const) {
      const link = join(base, `${kind}-${name}`);
      symlinkSync(linkTarget(to, kind), link, "junction");
      if (name === "dangling") rmSync(gone, { recursive: true });
      assert.equal(isLink(link), true, `${kind} ${name}`);
      assert.equal(staysInside(link, join(link, "file.txt")), false, `${kind} ${name}`);
      rmSync(link, { recursive: true, force: true });
      assert.equal(isLink(link), false, `${kind} ${name} を消した後`);
    }
  }
});

test("起動に使うパスは実体にそろえ、Windows で実体がネットワークの場所なら渡されたパスのままにする", () => {
  const share = "\\\\server\\share\\app";
  assert.equal(launchablePath("Z:\\app", share, "win32"), "Z:\\app");
  assert.equal(launchablePath("C:\\link\\app", "D:\\app", "win32"), "D:\\app");
  assert.equal(launchablePath("/var/app", "/private/var/app", "darwin"), "/private/var/app");
  assert.equal(launchablePath("/link", "\\\\odd", "linux"), "\\\\odd");
});
