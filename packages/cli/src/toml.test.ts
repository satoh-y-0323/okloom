import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseToml, TomlError } from "./toml.ts";

test("表・表の配列・点のキー・文字列・数・配列・インラインの表を読む", () => {
  const doc = parseToml(`# コメント
title = "a \\"b\\" \\u00e9"
literal = 'C:\\path'
multi = """
1 行目
2 行目 \\
  続き"""
raw = '''
そのまま \\n'''
n = 1_000
f = 1.5
on = true
date = 1979-05-27T07:32:00Z
local = 1979-05-27 07:32:00
site."google.com" = true

[project]
name = "x"
deps = [
  "a>=1", # コメント
  "b",
]

[project.urls]
home = { url = "https://example.invalid", ok = false }

[[package]]
name = "p1"
version = "1.0"

[[package]]
name = "p2"
dependencies = [{ name = "p1" }]
`);
  assert.equal(doc.title, 'a "b" é');
  assert.equal(doc.literal, "C:\\path");
  assert.equal(doc.multi, "1 行目\n2 行目 続き");
  assert.equal(doc.raw, "そのまま \\n");
  assert.equal(doc.n, 1000);
  assert.equal(doc.f, 1.5);
  assert.equal(doc.on, true);
  assert.equal(doc.date, "1979-05-27T07:32:00Z");
  assert.equal(doc.local, "1979-05-27 07:32:00");
  assert.deepEqual(doc.site, { "google.com": true });
  assert.deepEqual(doc.project, {
    name: "x",
    deps: ["a>=1", "b"],
    urls: { home: { url: "https://example.invalid", ok: false } },
  });
  assert.deepEqual(doc.package, [
    { name: "p1", version: "1.0" },
    { name: "p2", dependencies: [{ name: "p1" }] },
  ]);
});

test("サンプルの pyproject.toml と uv.lock を読める", () => {
  const pyproject = parseToml(
    readFileSync(new URL("../../../examples/cli-py/pyproject.toml", import.meta.url), "utf8"),
  );
  assert.deepEqual((pyproject.project as Record<string, unknown>)["requires-python"], ">=3.14.11");
  const lock = parseToml(
    readFileSync(new URL("../../../examples/cli-py/uv.lock", import.meta.url), "utf8"),
  );
  assert.ok(Array.isArray(lock.package));
});

test("CRLF の改行でも読む", () => {
  assert.deepEqual(parseToml('[a]\r\nb = "c"\r\n'), { a: { b: "c" } });
});

test("読めない書き方は行番号つきの TomlError", () => {
  assert.throws(() => parseToml('a = "閉じない\n'), TomlError);
  assert.throws(() => parseToml("a = 1\nb 2\n"), /2 行目/);
  assert.throws(() => parseToml("[a\n"), TomlError);
  assert.throws(() => parseToml("a = [1 2]\n"), TomlError);
});
