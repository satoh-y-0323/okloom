import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkNodeVersion, enginesRange, parseVersion } from "./node-version.ts";

test("版の文字列を読み取る", () => {
  assert.deepEqual(parseVersion("v26.15.0"), { major: 26, minor: 15, patch: 0 });
  assert.deepEqual(parseVersion("24.24.1"), { major: 24, minor: 24, patch: 1 });
  assert.equal(parseVersion("nightly"), undefined);
});

const accepted = ["v22.24.0", "v22.30.1", "v24.24.0", "v26.15.1", "v26.16.2", "v27.0.0", "v28.1.0"];
for (const version of accepted) {
  test(`${version} は動かしてよい`, () => {
    assert.deepEqual(checkNodeVersion(version), { ok: true });
  });
}

const rejected: ReadonlyArray<readonly [string, string]> = [
  ["v22.23.9", "脆弱性"],
  ["v24.22.1", "脆弱性"],
  ["v26.14.0", "脆弱性"],
  ["v26.15.0", "脆弱性"],
  ["v20.19.0", "対象外の系列"],
  ["v23.11.0", "対象外の系列"],
  ["v25.9.0", "対象外の系列"],
  ["garbage", "読み取れません"],
];
for (const [version, why] of rejected) {
  test(`${version} は止める（${why}）`, () => {
    const result = checkNodeVersion(version);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.match(result.reason, new RegExp(why));
      assert.match(result.reason, /v26\.15\.1 以上/);
    }
  });
}

test("engines の範囲は最低版の一覧から作る", () => {
  assert.equal(enginesRange(), ">=22.24.0 <23 || >=24.24.0 <25 || >=26.15.1");
});

for (const path of ["../package.json", "../../../package.json"]) {
  test(`${path} の engines が最低版の一覧と一致する`, () => {
    const packageJson = JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
    assert.equal(packageJson.engines.node, enginesRange());
  });
}
