import assert from "node:assert/strict";
import { test } from "node:test";
import { isNotLaunchable } from "./github.ts";

function errorWith(code: string): Error {
  return Object.assign(new Error(`spawnSync gh ${code}`), { code });
}

test("見つからない・起動できない失敗は、ENOENT のほか EACCES（Linux で PATH に入れない場所があるとき）なども含める", () => {
  for (const code of ["ENOENT", "EACCES", "EPERM", "ENOTDIR"]) {
    assert.equal(isNotLaunchable(errorWith(code)), true, code);
  }
  for (const code of ["ETIMEDOUT", "ENOBUFS"]) {
    assert.equal(isNotLaunchable(errorWith(code)), false, code);
  }
  assert.equal(isNotLaunchable(new Error("no code")), false);
});
