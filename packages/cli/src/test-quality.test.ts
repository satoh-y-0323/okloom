import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { type OkloomConfig, validateConfig } from "./config.ts";
import type { SandboxSession } from "./sandbox.ts";
import { loadPacks, qualityToolsFor } from "./stack-pack.ts";
import {
  compareComplexity,
  complexityCommandFromEnv,
  countTestDeclarations,
  formatTestQualityFeedback,
  formatTestQualitySection,
  parseAddedLines,
  parseLizardCsv,
  runTestQuality,
  TEST_QUALITY_RESULT_FILE,
  type TestQualityResult,
  testQualityAttemptSummary,
} from "./test-quality.ts";

const FAKE_LIZARD = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-lizard.ts");
let dir: string;

before(() => {
  dir = mkdtempSync(join(tmpdir(), "okloom-test-quality-unit-"));
});
after(() => {
  rmSync(dir, { recursive: true, force: true });
});

function configOf(extra: Record<string, unknown> = {}): OkloomConfig {
  const result = validateConfig({
    version: 1,
    check: { commands: ["true"] },
    e2e: { commands: ["true"], evidence: ["out/"], tests: ["e2e/"] },
    tests: ["src/**/*.test.ts", "tests/"],
    issueLabels: ["okloom"],
    testQuality: { complexityCommand: [process.execPath, FAKE_LIZARD] },
    ...extra,
  });
  assert.ok(result.ok, JSON.stringify(result));
  return result.config;
}

function git(args: readonly string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", timeout: 30_000 });
}

/** ベースのコミットと HEAD のコミットを作り、両方の ID を返す */
function repoWith(
  name: string,
  base: Record<string, string>,
  head: Record<string, string | null>,
): { repo: string; baseRef: string; headCommit: string } {
  const repo = join(dir, name);
  mkdirSync(repo, { recursive: true });
  git(["init", "-q", "-b", "main"], repo);
  git(["config", "user.email", "test@example.com"], repo);
  git(["config", "user.name", "test"], repo);
  git(["config", "core.autocrlf", "false"], repo);
  const write = (files: Record<string, string | null>): void => {
    for (const [path, text] of Object.entries(files)) {
      const target = join(repo, path);
      if (text === null) rmSync(target);
      else {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, text);
      }
    }
    git(["add", "-A"], repo);
    git(["commit", "-q", "--allow-empty", "-m", "c"], repo);
  };
  write(base);
  const baseRef = git(["rev-parse", "HEAD"], repo).trim();
  write(head);
  return { repo, baseRef, headCommit: git(["rev-parse", "HEAD"], repo).trim() };
}

async function measure(
  name: string,
  base: Record<string, string>,
  head: Record<string, string | null>,
  config: OkloomConfig = configOf(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<TestQualityResult> {
  const { repo, baseRef, headCommit } = repoWith(name, base, head);
  return runTestQuality({
    sandbox: null,
    worktreeDir: repo,
    baseRef,
    headCommit,
    projectDir: ".",
    config,
    outDir: join(dir, `${name}-out`),
    env,
  });
}

const SIMPLE = "export function add(a, b) {\n  return a + b;\n}\n";
const BRANCHY = (n: number): string =>
  `export function pick(x) {\n${Array.from({ length: n }, (_, i) => `  if (x === ${i}) return ${i};\n`).join("")}  return -1;\n}\n`;

test("lizard の CSV を読む：引用符の中のカンマと、形の合わない行（道具の知らせ）を飛ばす", () => {
  const csv = [
    "Installed 3 packages in 700ms",
    '9,4,127,4,9,"render@42-50@src/cli.py","src/cli.py","render","render( a , b )",42,50',
    '1,1,6,1,1,"(anonymous)@67-67@src\\notes.ts","src\\notes.ts","(anonymous)","(anonymous)",67,67',
  ].join("\r\n");
  assert.deepEqual(parseLizardCsv(csv), [
    { ccn: 4, params: 4, file: "src/cli.py", name: "render", start: 42, end: 50 },
    { ccn: 1, params: 1, file: "src/notes.ts", name: "(anonymous)", start: 67, end: 67 },
  ]);
});

test("テストの宣言を数える：見分け方はスタックパックのデータ（Node の test・it、Python の def test_）。パックにない言語は null", () => {
  const packs = loadPacks();
  assert.equal(
    countTestDeclarations(
      "a.test.ts",
      'test("a", () => {});\nit.skip("b", () => {});\ndescribe("c", () => { it("d", () => {}); });\nconst latest = 1;\n',
      packs,
    ),
    3,
  );
  assert.equal(
    countTestDeclarations(
      "t.py",
      "def test_a():\n    pass\n\nasync def test_b():\n    pass\ndef helper():\n",
      packs,
    ),
    2,
  );
  assert.equal(countTestDeclarations("a_test.go", "func TestA(t *testing.T) {}", packs), null);
  // パックがなければ、知っている言語でも数えない（コードに言語の知識を持たない）
  assert.equal(countTestDeclarations("a.test.ts", 'test("a", () => {});\n', []), null);
});

test("git diff -U0 から足した行を読む", () => {
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,0 +2,2 @@",
    "+x",
    "+y",
    "@@ -5 +8 @@",
    "-old",
    "+new",
    "--- a/gone.ts",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
  ].join("\n");
  assert.deepEqual([...(parseAddedLines(diff).get("src/a.ts") ?? [])], [2, 3, 8]);
});

test("複雑さの比べ方：変わった関数だけを見て、増えの上限と関数の上限を超えたものを示す", () => {
  const fn = (name: string, ccn: number, start: number, end: number) => ({
    ccn,
    params: 1,
    file: "a.ts",
    name,
    start,
    end,
  });
  const { functions, violations } = compareComplexity(
    [fn("same", 3, 1, 5), fn("grow", 2, 6, 10), fn("big", 20, 11, 20), fn("bump", 14, 21, 30)],
    [
      fn("same", 3, 1, 5),
      fn("grow", 9, 6, 16),
      fn("big", 20, 17, 26),
      fn("bump", 16, 27, 40),
      fn("fresh", 16, 41, 60),
    ],
    new Map([["a.ts", new Set([7, 20, 30, 45])]]),
    { maxCcnIncrease: 5, maxFunctionCcn: 15 },
  );
  // same は足した行を含まないので見ない。big は足した行を含むが CCN が増えていないので閾値の外
  assert.deepEqual(
    functions.map((f) => f.name),
    ["grow", "big", "bump", "fresh"],
  );
  assert.deepEqual(
    violations.map((v) => v.name),
    ["grow", "bump", "fresh"],
  );
  assert.match(violations[0]?.reason ?? "", /2 から 9 に 7 増え/);
});

test("同梱のパックの道具は、変わったファイルの拡張子で選び、合わないものは選ばない", () => {
  const chosen = qualityToolsFor(
    "complexity",
    ["src/a.ts", "app/b.py", "c.go", "d.tsx"],
    loadPacks(),
  );
  assert.equal(chosen.length, 1);
  assert.equal(chosen[0]?.tool.name, "lizard");
  assert.equal(chosen[0]?.tool.version, "1.26.1");
  assert.deepEqual(chosen[0]?.paths, ["src/a.ts", "app/b.py", "d.tsx"]);
});

test("閾値の中の変更は passed。テストの数の増えを数え、結果をファイルにも書く", async () => {
  const result = await measure(
    "passed",
    { "src/a.ts": SIMPLE, "src/a.test.ts": 'test("a", () => {});\n' },
    {
      "src/a.ts": `${SIMPLE}export function sub(a, b) {\n  return a > b ? a - b : 0;\n}\n`,
      "src/a.test.ts": 'test("a", () => {});\ntest("b", () => {});\nit("c", () => {});\n',
      "README.md": "# x\n",
    },
  );
  assert.equal(result.status, "passed", JSON.stringify(result));
  assert.equal(result.mode, "observe");
  assert.deepEqual(
    { added: result.tests.added, removed: result.tests.removed },
    { added: 2, removed: 0 },
  );
  assert.equal(result.complexity.status, "measured");
  assert.equal(result.complexity.tools[0]?.origin, "config");
  assert.equal(result.complexity.delta, 2);
  assert.deepEqual(result.complexity.unmeasured, []);
  const written = JSON.parse(
    readFileSync(join(dir, "passed-out", TEST_QUALITY_RESULT_FILE), "utf8"),
  ) as TestQualityResult;
  assert.equal(written.status, "passed");
  assert.match(formatTestQualitySection(result), /テストの数：\+2 \/ -0/);
});

test("ミューテーションの行：名前は 1 行の短い形でコードの囲みに入れ、並べるのは 20 個までにする", async () => {
  const result = await measure("names", { "src/a.ts": SIMPLE }, { "README.md": "# x\n" });
  const name = `a\r\n## 見出し\n\u{200b}\u{200b}\`x\`${"長".repeat(200)}`;
  const judged = (i: number) => ({
    file: "src/a.test.ts",
    name: `${i} ${name}`,
    covered: 1,
    killed: 0,
  });
  const many = Array.from({ length: 23 }, (_, i) => judged(i));
  const survivor = {
    file: "src/a\n.ts",
    startLine: 1,
    endLine: 2,
    mutator: "Block\nStatement",
    replacement: "a |\n b",
    outcome: "survived" as const,
    rawStatus: "Survived",
    coveredBy: null,
    killedBy: null,
  };
  const linesFor = (tests: Partial<TestQualityResult["mutation"]["tests"]>) =>
    formatTestQualitySection({
      ...result,
      mutation: {
        ...result.mutation,
        status: "measured",
        survivors: [survivor],
        tests: { ...result.mutation.tests, unit: "test", ...tests },
      },
    }).split("\n");
  const SHOWN = /`src\/a\.test\.ts` `0 a {1,2}## 見出し \[U\+200B[^`]*'x'長+…`/;

  const undetermined = linesFor({ undetermined: many });
  const line = undetermined.find((l) => l.includes("判定できない")) ?? "";
  assert.match(line, SHOWN);
  assert.match(line, / ほか 3 個（実行記録の test-quality\.json）$/);
  assert.equal(line.split("`src/a.test.ts`").length - 1, 20, line);

  const candidates = linesFor({ candidates: many });
  const shown = candidates.filter((l) => l.startsWith("  - `"));
  assert.equal(shown.length, 20, candidates.join("\n"));
  assert.match(shown[0] ?? "", SHOWN);
  assert.ok(candidates.includes("  - ほか 3 個（実行記録の test-quality.json）"));

  const unnamed = linesFor({ candidates: [{ ...judged(0), name: "" }] });
  assert.ok(
    unnamed.some((l) => l.startsWith("  - `src/a.test.ts` (名前なし)（")),
    unnamed.join("\n"),
  );

  for (const lines of [undetermined, candidates]) {
    assert.ok(
      !lines.some((l) => l.startsWith("## 見出し") || /[\r\u200b]/.test(l)),
      lines.join("\n"),
    );
    assert.ok(lines.includes("- `src/a .ts:1-2` `Block Statement`（`a |  b`）"), lines.join("\n"));
  }
});

test("関数の CCN を増えの上限より増やすと failed。理由に関数と CCN を書く", async () => {
  const result = await measure("failed", { "src/a.ts": BRANCHY(1) }, { "src/a.ts": BRANCHY(8) });
  assert.equal(result.status, "failed");
  assert.equal(result.complexity.violations.length, 1);
  assert.match(formatTestQualityFeedback(result), /src\/a\.ts:1 pick：CCN が 2 から 9 に 7 増え/);
  // 設定で上限を緩めれば通る
  const relaxed = await measure(
    "relaxed",
    { "src/a.ts": BRANCHY(1) },
    { "src/a.ts": BRANCHY(8) },
    configOf({
      testQuality: {
        maxCcnIncrease: 10,
        complexityCommand: [process.execPath, FAKE_LIZARD],
      },
    }),
  );
  assert.equal(relaxed.status, "passed");
});

test("道具を起動できない・失敗した・時間切れなら unverified。テストの数は数える", async () => {
  const missing = await measure(
    "missing",
    { "src/a.ts": SIMPLE },
    { "src/a.ts": BRANCHY(1), "tests/test_x.py": "def test_a():\n    pass\n" },
    configOf({ testQuality: { complexityCommand: ["okloom-no-such-lizard-tool"] } }),
  );
  assert.equal(missing.status, "unverified");
  assert.equal(missing.complexity.status, "unavailable");
  assert.equal(missing.tests.added, 1);

  const failed = await measure(
    "tool-failed",
    { "src/a.ts": SIMPLE },
    { "src/a.ts": BRANCHY(1) },
    configOf(),
    {
      ...process.env,
      OKLOOM_FAKE_LIZARD_EXIT: "3",
    },
  );
  assert.equal(failed.complexity.status, "failed");
  assert.match(failed.reason ?? "", /終了コード 3/);

  const timeout = await measure(
    "timeout",
    { "src/a.ts": SIMPLE },
    { "src/a.ts": BRANCHY(1) },
    configOf({
      testQuality: { timeoutMs: 1, complexityCommand: [process.execPath, FAKE_LIZARD] },
    }),
    { ...process.env, OKLOOM_FAKE_LIZARD_SLEEP_MS: "60000" },
  );
  assert.equal(timeout.status, "unverified");
  assert.equal(timeout.complexity.status, "timeout");
});

test("道具の抑制のコメントを足した変更は unverified。前からあるものは数えず、閾値を超えていれば failed のまま（#441）", async () => {
  const withComment = (code: string, comment: string): string =>
    code.replace("{\n", `{\n  // ${comment}\n`);
  const comments = {
    "src/file.js": "#lizard forgive global",
    "src/function.js": "#lizard forgives",
    "src/generated.js": "GENERATED CODE",
    "src/metric.js": "#lizard forgives(cyclomatic_complexity)",
    // ふつうのコメントは、道具と同じく抑制とみなさない
    "src/plain.js": "generated code goes to dist/",
  };
  const files = Object.keys(comments);
  const result = await measure(
    "suppress",
    Object.fromEntries(files.map((file) => [file, SIMPLE])),
    Object.fromEntries(
      Object.entries(comments).map(([file, comment]) => [file, withComment(SIMPLE, comment)]),
    ),
  );
  const suppressed = files.filter((file) => file !== "src/plain.js").map((file) => `${file}:2`);
  assert.equal(result.status, "unverified");
  assert.deepEqual([...(result.complexity.suppressed ?? [])].sort(), suppressed);
  assert.match(result.reason ?? "", /抑制/);
  for (const at of suppressed) assert.ok(result.reason?.includes(at), `${at}: ${result.reason}`);

  const kept = withComment(SIMPLE, "#lizard forgives");
  const old = await measure(
    "suppress-old",
    { "src/a.js": kept },
    { "src/a.js": `${kept}export const x = 1;\n` },
  );
  assert.equal(old.status, "passed");
  assert.deepEqual(old.complexity.suppressed, []);

  const exceeded = await measure(
    "suppress-exceeded",
    { "src/a.js": SIMPLE },
    { "src/a.js": withComment(BRANCHY(20), "#lizard forgives") },
  );
  assert.equal(exceeded.status, "failed");
});

test("コードを変えていなければ測らずに passed。合う道具のないコードのファイルがあれば unverified", async () => {
  const docs = await measure(
    "docs",
    { "README.md": "a\n" },
    { "README.md": "b\n" },
    configOf({ testQuality: {} }),
  );
  assert.equal(docs.status, "passed");
  assert.equal(docs.complexity.status, "no_files");

  const go = await measure(
    "go",
    { "main.go": "package main\n" },
    { "main.go": "package main\nfunc main() {}\n" },
    configOf({ testQuality: {} }),
  );
  assert.equal(go.status, "unverified");
  assert.equal(go.complexity.status, "unavailable");
  assert.deepEqual(go.complexity.unmeasured, ["main.go"]);
});

test("テストの宣言の見分け方がパックにない言語のテストのファイルは数えず、確かめられなかったとする", async () => {
  // .go は複雑さの道具（設定のコマンド）では測れるが、テストの宣言の見分け方は同梱のパックにない
  const result = await measure(
    "go-test",
    { "src/a.ts": SIMPLE },
    { "src/a.ts": SIMPLE, "tests/a_test.go": "func TestA(t *testing.T) {}\n" },
    configOf(),
  );
  assert.equal(result.status, "unverified", JSON.stringify(result, null, 2));
  assert.deepEqual(result.tests.unverified, ["tests/a_test.go"]);
  assert.deepEqual(result.tests.files, [
    { path: "tests/a_test.go", declaration: null, before: null, after: null },
  ]);
  assert.match(result.reason ?? "", /見分け方がスタックパックになく/);
});

test("テストの置き場所の設定がない・差分を読めないときは、数えていないと残し、合否は変えない（#466）", async () => {
  const files = { "src/a.test.ts": 'test("a", () => {});\n' };
  const unset = await measure("no-test-paths", {}, files, configOf({ tests: [] }));
  assert.equal(unset.status, "passed", "置き場所の設定がないだけでは止めない");
  assert.equal(testQualityAttemptSummary("d", unset).testsNotCounted, "no_test_paths");
  assert.match(formatTestQualitySection(unset), /テストの数：未確認（テストの置き場所の設定/);

  const set = await measure("test-paths", {}, files);
  assert.equal(set.tests.added, 1);
  assert.equal("testsNotCounted" in testQualityAttemptSummary("d", set), false);

  // リポジトリの外を指すパスでは、git diff が落ちる
  const { repo, baseRef, headCommit } = repoWith("diff-fails", {}, files);
  const failed = await runTestQuality({
    sandbox: null,
    worktreeDir: repo,
    baseRef,
    headCommit,
    projectDir: "../outside",
    config: configOf(),
    outDir: join(dir, "diff-fails-out"),
    env: process.env,
  });
  assert.equal(testQualityAttemptSummary("d", failed).testsNotCounted, "git_failed");
});

test("OKLOOM_COMPLEXITY_COMMAND はパックの道具の起動のしかただけを差し替え、選び方（拡張子）は変えない", async () => {
  assert.deepEqual(complexityCommandFromEnv({ OKLOOM_COMPLEXITY_COMMAND: '["a","b"]' }), [
    "a",
    "b",
  ]);
  assert.equal(complexityCommandFromEnv({ OKLOOM_COMPLEXITY_COMMAND: "not json" }), null);
  assert.equal(complexityCommandFromEnv({}), null);
  const result = await measure(
    "env-command",
    { "src/a.ts": SIMPLE },
    { "src/a.ts": BRANCHY(1), "src/b.mjs": SIMPLE },
    configOf({ testQuality: {} }),
    { ...process.env, OKLOOM_COMPLEXITY_COMMAND: JSON.stringify([process.execPath, FAKE_LIZARD]) },
  );
  assert.equal(result.complexity.tools[0]?.id, "lizard-complexity");
  assert.equal(result.complexity.tools[0]?.origin, "env");
  // .mjs は同梱のパックの lizard の対象の拡張子ではないので、差し替えても測らない
  assert.deepEqual(result.complexity.unmeasured, ["src/b.mjs"]);
});

test("複雑さとミューテーションの道具のどちらにも、サンドボックスを、道具のレジストリを添えて渡す（#372）", async () => {
  const { repo, baseRef, headCommit } = repoWith(
    "sandbox-both",
    { "src/a.js": SIMPLE, "src/a.test.js": 'test("a", () => {});\n' },
    { "src/a.js": `${SIMPLE}${BRANCHY(1)}`, "src/a.test.js": 'test("b", () => {});\n' },
  );
  const wrapped: string[] = [];
  const asked = new Map<string, readonly string[]>();
  const caches = new Map<string, readonly string[]>();
  const session: SandboxSession = {
    status: "active",
    wrapper: (stage, _cwd, extra) => {
      asked.set(stage, extra?.hosts ?? []);
      caches.set(stage, extra?.toolCacheEnv ?? []);
      return {
        inside: false,
        wrap: async (command) => {
          wrapped.push(stage);
          return { command, env: {}, finish: () => {} };
        },
      };
    },
    scope: () => assert.fail("範囲は使わない"),
    failureNote: async () => null,
    workerNotes: () => [],
    outside: () => {},
    unrouted: () => {},
    record: () => assert.fail("記録は使わない"),
    settle: async () => {},
    decideLost: () => {},
    close: async () => null,
  };
  // 複雑さもスタックパックの道具で動かす（偽の道具への差し替えは scripts/test-env.ts）
  const config = configOf({ testQuality: {} });
  await runTestQuality({
    worktreeDir: repo,
    baseRef,
    headCommit,
    projectDir: ".",
    config,
    outDir: join(dir, "sandbox-both-out"),
    env: process.env,
    sandbox: session,
  });
  assert.deepEqual([...new Set(wrapped)], ["complexity", "mutation"]);
  assert.deepEqual(asked.get("complexity"), ["pypi.org", "files.pythonhosted.org"]);
  assert.deepEqual(asked.get("mutation"), ["registry.npmjs.org"]);
  // 道具を取ってきて置く場所は、包む側が起動ごとの空の場所に移す（#407）
  assert.deepEqual(caches.get("complexity"), ["UV_CACHE_DIR", "UV_TOOL_DIR"]);
  assert.deepEqual(caches.get("mutation"), ["npm_config_cache"]);
});
