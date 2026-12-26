import assert from "node:assert/strict";
import { test } from "node:test";
import type { RepoView } from "./stack-detect.ts";
import { discoverTestPaths, overlapsE2e } from "./test-paths.ts";

function viewOf(files: Record<string, string>): RepoView {
  return { files: Object.keys(files), read: (path) => files[path] ?? null };
}

test("discoverTestPaths：通った check のコマンドの引数を、package.json の scripts をたどって見つける", () => {
  const view = viewOf({
    "app/package.json": JSON.stringify({
      scripts: {
        check: "npm run typecheck && npm test",
        typecheck: "tsc",
        test: 'node --test "src/**/*.test.ts"',
      },
    }),
    "app/src/a.ts": "",
    "app/src/a.test.ts": "",
    "app/e2e/a.spec.ts": "",
    "app/tests/old.test.ts": "",
  });
  const report = discoverTestPaths(
    view,
    "app",
    [{ command: "npm run check", file: "app/package.json" }],
    ["e2e/"],
  );
  assert.deepEqual(report.found, [
    {
      path: "src/**/*.test.ts",
      basis: "command",
      file: "app/package.json",
      detail:
        "通った check のコマンド `npm run check` → scripts.check → scripts.test → node --test の引数 src/**/*.test.ts",
    },
  ]);
  assert.deepEqual(report.excluded, []);
});

test("discoverTestPaths：pytest の引数のディレクトリ。E2E と重なる引数は入れず、理由を残す", () => {
  const view = viewOf({
    "tests/unit/test_a.py": "",
    "tests/e2e/test_b.py": "",
    "pyproject.toml": '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
  });
  const report = discoverTestPaths(
    view,
    ".",
    [
      { command: "uv run ruff check", file: null },
      { command: "uv run pytest -k 'not slow' tests/unit ./tests/e2e/", file: "README.md" },
    ],
    ["tests/e2e/"],
  );
  assert.deepEqual(
    report.found.map((f) => [f.path, f.basis]),
    [["tests/unit/", "command"]],
  );
  assert.deepEqual(
    report.excluded.map((e) => e.path),
    ["tests/e2e/"],
  );
});

test("discoverTestPaths：パスを渡さない flutter test・dart test は、道具の既定の test/", () => {
  const view = viewOf({
    "app/pubspec.yaml": "name: app\n",
    "app/test/a_test.dart": "",
    "app/integration_test/b_test.dart": "",
  });
  const report = discoverTestPaths(
    view,
    "app",
    [
      { command: "flutter analyze", file: null },
      { command: "flutter test --coverage", file: "app/README.md" },
    ],
    ["integration_test/"],
  );
  assert.deepEqual(report.found, [
    {
      path: "test/",
      basis: "command",
      file: "app/README.md",
      detail:
        "通った check のコマンド `flutter test --coverage` → flutter test の既定の置き場所 test/",
    },
  ]);
  // パスを渡せば、渡したものだけ。test/ がなければ既定は出さない
  const named = discoverTestPaths(
    view,
    "app",
    [{ command: "dart test test/a_test.dart", file: null }],
    [],
  );
  assert.deepEqual(
    named.found.map((f) => [f.path, f.basis]),
    [["test/a_test.dart", "command"]],
  );
  const none = discoverTestPaths(
    viewOf({ "pubspec.yaml": "name: app\n", "lib/a.dart": "" }),
    ".",
    [{ command: "flutter test", file: null }],
    [],
  );
  assert.deepEqual(none.found, []);
});

test("discoverTestPaths：コマンドに場所がなければ pytest の testpaths、それもなければディレクトリの名前", () => {
  const checks = [{ command: "uv run pytest", file: null }];
  const config = discoverTestPaths(
    viewOf({
      "pytest.ini": "[pytest]\naddopts = -q\ntestpaths =\n    unit\n    e2e\n",
      "unit/test_a.py": "",
      "e2e/test_b.py": "",
    }),
    ".",
    checks,
    ["e2e/"],
  );
  assert.deepEqual(
    config.found.map((f) => [f.path, f.basis, f.file]),
    [["unit/", "runner-config", "pytest.ini"]],
  );
  assert.deepEqual(
    config.excluded.map((e) => e.path),
    ["e2e/"],
  );

  // testpaths が E2E と重なるだけなら、ディレクトリの名前に進む。tests/ は E2E を含むので入れない
  const dirs = discoverTestPaths(
    viewOf({
      "pyproject.toml": '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
      "tests/e2e/test_b.py": "",
      "tests/test_c.py": "",
      "lib/test/a.py": "",
      "lib/test/deep/test/b.py": "",
      "src/x/__tests__/a.test.js": "",
      "nested/package.json": "{}",
      "nested/tests/a.js": "",
    }),
    ".",
    checks,
    ["tests/e2e/"],
  );
  assert.deepEqual(
    dirs.found.map((f) => [f.path, f.basis]),
    [
      ["lib/test/", "directory"],
      ["**/__tests__/", "directory"],
    ],
  );
  assert.deepEqual(
    dirs.excluded.map((e) => e.path),
    ["tests/"],
  );

  const none = discoverTestPaths(viewOf({ "src/a.ts": "" }), ".", [], []);
  assert.deepEqual(none, { found: [], excluded: [] });
});

test("overlapsE2e：ディレクトリは包み合い、ワイルドカードは当たるファイルと固定の部分で見る", () => {
  const files = ["e2e/a.spec.ts", "src/a.test.ts", "e2e/b.test.ts"];
  assert.equal(overlapsE2e("e2e/unit/", ["e2e/"], files), "e2e/");
  assert.equal(overlapsE2e("src/", ["e2e/"], files), null);
  assert.equal(overlapsE2e("src/**/*.test.ts", ["e2e/"], files), null);
  assert.equal(overlapsE2e("**/*.test.ts", ["e2e/"], files), "e2e/");
  assert.equal(overlapsE2e("E2E/*.ts", ["e2e/"], []), "e2e/");
  assert.equal(overlapsE2e("test/*", ["test/e2e/"], ["test/a.js", "test/e2e/b.js"]), null);
});

test("discoverTestPaths：1 つのファイルの E2E と同じディレクトリのほかのテストは、置き場所に入れる（#409）", () => {
  const view = viewOf({ "tests/e2e.foo": "", "tests/unit.foo": "", "main.foo": "" });
  assert.deepEqual(
    discoverTestPaths(view, ".", [], ["tests/e2e.foo"]).found.map((f) => f.path),
    ["tests/"],
  );
  const alone = viewOf({ "tests/e2e.foo": "", "main.foo": "" });
  assert.deepEqual(discoverTestPaths(alone, ".", [], ["tests/e2e.foo"]).found, []);
});
