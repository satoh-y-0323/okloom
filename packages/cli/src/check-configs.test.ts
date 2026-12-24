import assert from "node:assert/strict";
import { test } from "node:test";
import { CHECK_CONFIG_TOOLS, isCheckConfigFile } from "./check-configs.ts";

test("check の設定のデータは、ID が重ならず、https の出典と取得日がある", () => {
  assert.equal(new Set(CHECK_CONFIG_TOOLS.map((t) => t.id)).size, CHECK_CONFIG_TOOLS.length);
  for (const tool of CHECK_CONFIG_TOOLS) {
    assert.ok(tool.files.length > 0 && tool.sources.length > 0, tool.id);
    for (const source of tool.sources) {
      assert.match(source.url, /^https:\/\//);
      assert.match(source.retrievedAt, /^\d{4}-\d{2}-\d{2}$/);
    }
  }
});

test("check の設定を名前で見分け、似た名前と一覧にないものは見分けない", () => {
  for (const path of [
    "tsconfig.json",
    "app/tsconfig.build.json",
    "conftest.py",
    ".github/workflows/ci.yml",
  ])
    assert.equal(isCheckConfigFile(path), true, path);
  for (const path of ["src/config.json", "workflows/ci.yml", "tsconfig.json.md", "unknown.lint"])
    assert.equal(isCheckConfigFile(path), false, path);
});
