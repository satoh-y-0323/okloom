import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, test } from "node:test";
import {
  copiedBytes,
  formatBytes,
  leftMutationScratch,
  makeMutationScratch,
  saysNoSpace,
} from "./mutation-scratch.ts";

const root = mkdtempSync(join(tmpdir(), "okloom-mutation-scratch-"));
after(() => rmSync(root, { recursive: true, force: true }));

test("残った作業用の場所は、名前・印・中身の名前がすべて合うものだけを見分ける", () => {
  const worktree = join(root, "left");
  mkdirSync(worktree);
  const own = makeMutationScratch(worktree);
  mkdirSync(join(own, "tmp"));
  // 印がない・知らないものが入っている・名前だけ似ている
  mkdirSync(join(worktree, ".okloom-mutation-aaaaaa"));
  const mixed = makeMutationScratch(worktree);
  writeFileSync(join(mixed, "notes.txt"), "利用者のもの");
  writeFileSync(join(worktree, ".okloom-mutation-bbbbbb"), "ファイル");
  // 印の中身が違う
  const other = makeMutationScratch(worktree);
  writeFileSync(join(other, "okloom-scratch.json"), "{}");
  assert.deepEqual(leftMutationScratch(worktree), [basename(own)]);
});

test("写す大きさに、写さない名前のものとリンクの先を数えない", () => {
  const dir = join(root, "size");
  mkdirSync(join(dir, "src", "node_modules"), { recursive: true });
  writeFileSync(join(dir, "src", "a"), "x".repeat(100));
  writeFileSync(join(dir, "src", "node_modules", "b"), "x".repeat(1000));
  writeFileSync(join(dir, "c"), "x".repeat(10));
  assert.equal(copiedBytes(dir, ["src", "c", "gone"], ["node_modules"]), 110);
  assert.equal(copiedBytes(dir, ["src/node_modules/b"], ["node_modules"]), 0);
  assert.equal(formatBytes(110), "110 B");
  assert.equal(formatBytes(3 * 1024 ** 3), "3.0 GiB");
});

test("容量不足のエラーを、OS ごとの文から見分ける", () => {
  for (const text of [
    "Error: ENOSPC: no space left on device, write",
    "OSError: [Errno 28] No space left on device",
    "There is not enough space on the disk.",
    "EDQUOT: disk quota exceeded",
  ]) {
    assert.ok(saysNoSpace(text), text);
  }
  assert.ok(!saysNoSpace("There were failed tests in the initial test run."));
});
