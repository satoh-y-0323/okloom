import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { mkdirPrivate } from "./private-dir.ts";

const root = mkdtempSync(join(tmpdir(), "okloom-private-"));
after(() => rmSync(root, { recursive: true, force: true }));
const modeOf = (path: string): number => statSync(path).mode & 0o777;
const posix = { skip: process.platform === "win32" ? "Windows は権限の形が違う" : false };

test("実行記録の置き場所は所有者だけが読め、前の版が作ったものも直す（#440）", posix, () => {
  const common = join(root, ".git");
  mkdirSync(join(common, "okloom", "runs", "old"), { recursive: true });
  writeFileSync(join(common, "HEAD"), "ref: refs/heads/main\n");
  chmodSync(common, 0o755);
  chmodSync(join(common, "okloom"), 0o755);
  mkdirPrivate(join(common, "okloom", "runs", "new"));
  assert.equal(modeOf(join(common, "okloom")), 0o700);
  assert.equal(modeOf(join(common, "okloom", "runs", "new")), 0o700);
  assert.equal(modeOf(common), 0o755);
});

test(
  "worktree の置き場所も所有者だけが読め、Okloom が作っていないディレクトリの権限は変えない",
  posix,
  () => {
    const state = join(root, "home", "repos", "app-1");
    mkdirSync(state, { recursive: true, mode: 0o755 });
    chmodSync(dirname(state), 0o755);
    mkdirPrivate(join(state, "worktrees"));
    assert.equal(modeOf(state), 0o700);
    assert.equal(modeOf(dirname(state)), 0o755);
    const other = join(root, "okloom");
    mkdirSync(other, { mode: 0o755 });
    chmodSync(other, 0o755);
    mkdirPrivate(join(other, "x"));
    assert.equal(modeOf(other), 0o755);
  },
);
