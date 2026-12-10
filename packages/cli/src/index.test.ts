import assert from "node:assert/strict";
import { test } from "node:test";
import { name } from "./index.ts";

test("パッケージ名を返す", () => {
  assert.equal(name, "okloom");
});
