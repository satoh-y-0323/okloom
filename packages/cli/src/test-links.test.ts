import assert from "node:assert/strict";
import { test } from "node:test";
import { loadPacks } from "./stack-pack.ts";
import { formatTestLinksLines, listWorkerTests, summarizeTestLinks } from "./test-links.ts";

const packs = loadPacks();

const TS = `import { test } from "node:test";
import assert from "node:assert/strict";
import { due } from "./due.ts";

test("期限のないタスクは「なし」", () => {
  assert.equal(due(null), "なし");
});

test("期限を日付で表示する", () => {
  assert.equal(due("2026-12-21"), "12/21");
});

test("1 行で書いたテスト", () => assert.ok(due));
`;

test("作業役が足した・変えたテスト（本文が足した行に重なるもの）だけを、1 行のテストも含めて一覧にする", () => {
  // 2 つ目のテストの本文の 1 行と、1 行のテストだけを作業役が足した
  const result = listWorkerTests(
    [{ path: "src/due.test.ts", text: TS, added: new Set([10, 13]) }],
    packs,
  );
  assert.equal(result.status, "listed");
  assert.deepEqual(result.tests, [
    {
      id: "src/due.test.ts:9",
      file: "src/due.test.ts",
      line: 9,
      name: 'test("期限を日付で表示する", () => {',
    },
    {
      id: "src/due.test.ts:13",
      file: "src/due.test.ts",
      line: 13,
      name: 'test("1 行で書いたテスト", () => assert.ok(due));',
    },
  ]);
  assert.equal(result.omitted, 0);
  assert.deepEqual(result.unverified, []);
  assert.match(summarizeTestLinks(result), /評価役が判定する作業役のテスト 2 個$/);
});

test("Python のテストの関数とクラスのメソッドも一覧にする", () => {
  const text = `import pytest

def test_total():
    assert total([1, 2]) == 3


class TestFormat:
    def test_csv(self):
        assert fmt("csv") == "a,b"
`;
  const result = listWorkerTests(
    [{ path: "tests/test_report.py", text, added: new Set([4, 9]) }],
    packs,
  );
  assert.deepEqual(
    result.tests.map((t) => t.id),
    ["tests/test_report.py:3", "tests/test_report.py:8"],
  );
});

test("見分け方がパックにない言語のテストのファイルは断らず未確認に、上限を超えた分は数だけ残す", () => {
  const many = Array.from(
    { length: 5 },
    (_, i) => `test("t${i}", () => {\n  ok(${i});\n});\n`,
  ).join("\n");
  const result = listWorkerTests(
    [
      { path: "tests/due_test.go", text: "func TestDue(t *testing.T) {\n}\n", added: new Set([1]) },
      {
        path: "src/many.test.ts",
        text: many,
        added: new Set(many.split("\n").map((_, i) => i + 1)),
      },
    ],
    packs,
    3,
  );
  assert.equal(result.status, "listed");
  assert.deepEqual(result.unverified, ["tests/due_test.go"]);
  assert.equal(result.tests.length, 3);
  assert.equal(result.omitted, 2);
  const lines = formatTestLinksLines(result).join("\n");
  assert.match(lines, /上限（100 個）を超えて評価役に判定させていないテストが 2 個あります/);
  assert.match(lines, /紐づけを確かめていないテストのファイル：tests\/due_test\.go/);
});

test("作業役のテストのファイルがなければ no_files", () => {
  const result = listWorkerTests([], packs);
  assert.equal(result.status, "no_files");
  assert.equal(summarizeTestLinks(result), "テストの紐づけ：作業役のテストの変更なし");
});
