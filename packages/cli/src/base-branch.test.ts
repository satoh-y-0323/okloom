import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSymref } from "./base-branch.ts";

test("git ls-remote --symref の出力から、HEAD が指すブランチを読む", () => {
  assert.equal(
    parseSymref("ref: refs/heads/main\tHEAD\n0123456789abcdef0123456789abcdef01234567\tHEAD\n"),
    "main",
  );
  assert.equal(parseSymref("ref: refs/heads/release/v1\tHEAD\r\n"), "release/v1");
  // HEAD が指すブランチがない（symref の行が出ない）・出力が空
  assert.equal(parseSymref("0123456789abcdef0123456789abcdef01234567\tHEAD\n"), null);
  assert.equal(parseSymref(""), null);
});
