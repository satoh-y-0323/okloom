import assert from "node:assert/strict";
import { test } from "node:test";
import {
  findSameShapeTests,
  formatParameterizeLines,
  lexTokens,
  type ParameterizeInput,
  sameShapeGroups,
  shapeTests,
} from "./parameterize.ts";
import { loadPacks, type TestShape, testDeclarationFor } from "./stack-pack.ts";

const packs = loadPacks();

function declarationOf(path: string): { pattern: string; shape: TestShape } {
  const found = testDeclarationFor(path, packs);
  assert.ok(found !== null, `${path} の見分け方がパックにない`);
  assert.ok(found.declaration.shape !== null, `${path} の shape がパックにない`);
  return { pattern: found.declaration.pattern, shape: found.declaration.shape };
}

/** 全部の行を作業役が足した（新しいファイル） */
function allAdded(text: string): Set<number> {
  return new Set(text.split("\n").map((_, i) => i + 1));
}

function input(path: string, text: string, added?: Set<number>): ParameterizeInput {
  return { path, text, added: added ?? allAdded(text) };
}

const TS_SAME_SHAPE = `import { test } from "node:test";
import assert from "node:assert/strict";
import { classify } from "./classify.ts";

test("small", () => {
  const result = classify(1); // 小さい
  assert.equal(result, "small");
});

test("medium", () => {
  const result = classify(50);
  assert.equal(result, "medium");
});

test("large", () => {
  /* 大きい */
  const result = classify(500);
  assert.equal(result, "large");
});

test("other", () => {
  const items = [1, 2, 3].map((x) => x * 2);
  assert.deepEqual(items, [2, 4, 6]);
});
`;

test("node-typescript：定数とコメントだけが違うテストを同じ形として 1 組にまとめ、違う形のテストは入れない", () => {
  const result = findSameShapeTests([input("tests/classify.test.ts", TS_SAME_SHAPE)], packs, 3);
  assert.equal(result.status, "measured");
  assert.deepEqual(result.unverified, []);
  assert.deepEqual(result.files, [
    {
      path: "tests/classify.test.ts",
      declaration: "node-typescript/node-test-declarations",
      tests: 4,
    },
  ]);
  assert.equal(result.groups.length, 1);
  const group = result.groups[0];
  assert.ok(group !== undefined);
  assert.deepEqual(
    group.tests.map((t) => [t.line, t.literals]),
    [
      [5, ["1", '"small"']],
      [10, ["50", '"medium"']],
      [15, ["500", '"large"']],
    ],
  );
  assert.match(group.parameterize, /t\.test\(\)/);
  assert.deepEqual(result.duplicates, []);
});

test("node-typescript：下限より少ない同じ形は候補にせず、定数まで同じテストは 2 つでも重複として示す", () => {
  const text = `test("a", () => {
  assert.equal(f(1), 2);
});

test("b", () => {
  assert.equal(f(1), 2);
});

test("c", () => {
  assert.equal(f(3), 4);
});
`;
  const result = findSameShapeTests([input("tests/f.test.ts", text)], packs, 4);
  assert.deepEqual(result.groups, []);
  assert.deepEqual(
    result.duplicates.map((d) => d.tests.map((t) => t.line)),
    [[1, 5]],
  );
  const three = findSameShapeTests([input("tests/f.test.ts", text)], packs, 3);
  assert.equal(three.groups.length, 1);
});

test("node-typescript の切り出し：describe の中のテストは、最後のテストも describe の閉じを含まずに切れる", () => {
  const { pattern, shape } = declarationOf("a.test.ts");
  const text = `describe("classify", () => {
  test("small", () => {
    assert.equal(classify(1), "small");
  });

  test("medium", () => {
    assert.equal(classify(50), "medium");
  });

  test("large", () => {
    assert.equal(classify(500), "large");
  });
});
`;
  const tests = shapeTests(text, pattern, shape);
  assert.deepEqual(
    tests.map((t) => [t.line, t.endLine]),
    [
      [2, 4],
      [6, 8],
      [10, 12],
    ],
  );
  assert.equal(new Set(tests.map((t) => t.shape)).size, 1);
});

test("node-typescript の切り出し：宣言の間にある補助の関数は、前のテストの本文に入れない", () => {
  const { pattern, shape } = declarationOf("a.test.ts");
  const text = `test("one", () => {
  assert.equal(twice(1), 2);
});

function twice(n: number): number {
  return n * 2;
}

test("two", () => {
  assert.equal(twice(2), 4);
});
`;
  const tests = shapeTests(text, pattern, shape);
  assert.deepEqual(
    tests.map((t) => [t.line, t.endLine]),
    [
      [1, 3],
      [9, 11],
    ],
  );
  assert.equal(tests[0]?.shape, tests[1]?.shape);
});

test("node-typescript の切り出し：1 行のテストは比べず、閉じの行のない続きの行は次のテストの宣言を含めない", () => {
  const { pattern, shape } = declarationOf("a.test.ts");
  const text = `test("one-line", () => assert.equal(f(1), 1));
test("continued", () =>
  assert.equal(f(2), 2));
test("next", () => {
  assert.equal(f(3), 3);
});
`;
  const tests = shapeTests(text, pattern, shape);
  assert.deepEqual(
    tests.map((t) => [t.line, t.endLine]),
    [
      [2, 3],
      [4, 6],
    ],
  );
});

test("node-typescript の字句：文字列の中のコメントの印と、コメントの中の宣言らしい文字を取り違えない", () => {
  const { pattern, shape } = declarationOf("a.test.ts");
  const text = `// test("commented out", () => {
test("url", () => {
  const url = "http://example.org/test(";
  assert.equal(url.length, 29); /* test( */
});
`;
  const tests = shapeTests(text, pattern, shape);
  assert.deepEqual(
    tests.map((t) => t.line),
    [2],
  );
  assert.deepEqual(tests[0]?.literals, ['"http://example.org/test("', "29"]);
  const tokens = lexTokens('const s = "a // b"; // note', shape);
  assert.deepEqual(
    tokens.map((t) => [t.kind, t.text]),
    [
      ["literal", '"a // b"'],
      ["comment", "// note"],
    ],
  );
});

const PY_SAME_SHAPE = `import pytest

from app import classify


def test_small():
    result = classify(1)  # 小さい
    assert result == "small"


def helper(n):
    return n * 2


def test_medium():
    result = classify(50)
    assert result == "medium"


class TestClassify:
    def test_large(self):
        result = classify(500)
        assert result == 'large'

    def test_huge(self):
        result = classify(5000)
        assert result == """huge"""
`;

test("python-uv：関数とクラスの中のメソッドを切り出し、補助の関数を本文に入れず、同じ形を字下げに依らずまとめる", () => {
  const { pattern, shape } = declarationOf("tests/test_app.py");
  const tests = shapeTests(PY_SAME_SHAPE, pattern, shape);
  assert.deepEqual(
    tests.map((t) => [t.line, t.endLine]),
    [
      [6, 8],
      [15, 17],
      [21, 23],
      [25, 27],
    ],
  );
  const result = findSameShapeTests([input("tests/test_app.py", PY_SAME_SHAPE)], packs, 3);
  assert.equal(result.status, "measured");
  // test_large と test_huge は self を受けるので、関数の 2 つとは形が違う
  assert.deepEqual(result.groups, []);
  const two = findSameShapeTests([input("tests/test_app.py", PY_SAME_SHAPE)], packs, 2);
  assert.deepEqual(
    two.groups.map((g) => g.tests.map((t) => [t.line, t.literals])),
    [
      [
        [6, ["1", '"small"']],
        [15, ["50", '"medium"']],
      ],
      [
        [21, ["500", "'large'"]],
        [25, ["5000", '"""huge"""']],
      ],
    ],
  );
  assert.match(two.groups[0]?.parameterize ?? "", /parametrize/);
});

test("python-uv の切り出し（近似の限界）：字下げより浅い行に続く複数行の文字列があると、本文がそこで切れる", () => {
  const { pattern, shape } = declarationOf("tests/test_app.py");
  const text = `def test_text():
    expected = """
first
"""
    assert render() == expected
`;
  const tests = shapeTests(text, pattern, shape);
  assert.deepEqual(
    tests.map((t) => [t.line, t.endLine]),
    [[1, 2]],
  );
});

test("作業役の責任：既存のテストだけの同じ形は示さず、作業役のテストが 1 つでも入れば既存のテストと一緒に示す", () => {
  const { pattern, shape } = declarationOf("a.test.ts");
  const tests = shapeTests(TS_SAME_SHAPE, pattern, shape);
  const none = sameShapeGroups("a.test.ts", tests, new Set([20, 21, 22, 23]), 3, "x");
  assert.deepEqual(none.groups, []);
  const one = sameShapeGroups("a.test.ts", tests, new Set([16]), 3, "x");
  assert.deepEqual(
    one.groups.map((g) => g.tests.map((t) => [t.line, t.worker])),
    [
      [
        [5, false],
        [10, false],
        [15, true],
      ],
    ],
  );
});

test("パックのない言語：断らずに未確認として記録し、ほかのファイルは確かめる", () => {
  const result = findSameShapeTests(
    [
      input(
        "tests/classify_test.go",
        'func TestSmall(t *testing.T) {\n\tif classify(1) != "small" {\n\t\tt.Fail()\n\t}\n}\n',
      ),
      input("tests/classify.test.ts", TS_SAME_SHAPE),
    ],
    packs,
    3,
  );
  assert.equal(result.status, "measured");
  assert.deepEqual(result.unverified, ["tests/classify_test.go"]);
  assert.deepEqual(result.files[0], {
    path: "tests/classify_test.go",
    declaration: null,
    tests: null,
  });
  assert.equal(result.groups.length, 1);
  const lines = formatParameterizeLines(result).join("\n");
  assert.match(lines, /近似の候補です/);
  assert.match(lines, /確かめていないテストのファイル：tests\/classify_test\.go/);
});

test("作業役のテストの変更がなければ no_files", () => {
  assert.equal(findSameShapeTests([], packs, 3).status, "no_files");
});
