/**
 * テストの品質の硬いルールの段（test-quality.ts。#347）を、本物の lizard（同梱のスタックパックの版とコマンド）で
 * 本物のサンプルアプリ（examples/api-ts・examples/cli-py）の写しにかけ、閾値の中の変更が通り、分岐の多い関数を足した
 * 変更が落ちることを確かめる。lizard の CSV の形が変わったときに、偽の lizard では気づけないのを補う。
 *
 * ミューテーションも、本物の道具（api-ts は Stryker、cli-py は mutmut。同梱のスタックパックの版とコマンド）で、setup
 * （npm ci・uv sync）をした写しにかけ、何も見つけないテストが候補に出ること（Stryker）・テストのない関数の変異が
 * 生き残りに出ること・見つけたテストを出さない道具では候補を出さずに未確認になること（mutmut）を確かめる。
 *
 * パラメータ化（道具を使わない）も同じ写しにかけ、定数だけが違うテストを足すと候補に出て、形の違うテストでは出ないことを
 * 確かめる（同梱のスタックパックの字句の知識が、本物のサンプルのテストのファイルで効くか）。
 *
 * ビルドの出力のような git の管理外の大きなファイルを置き、道具の写しに入らないことを、テストの中から確かめる。Vitest の
 * プロジェクトは、ほかの言語のルートの下に置いた小さなもので確かめる（#486。api-ts と一緒に動かす）。
 *
 * lizard は uvx、Stryker は npm、mutmut は uv で取ってきて動かすので、uv・npm とネットが要る。そのため環境変数 OKLOOM_TEST_QUALITY_SAMPLES にサンプルの
 * 名前（カンマ区切り）があるときだけ動かす。CI ではサンプルのジョブ（ci.yml）で動かす。
 *
 *   OKLOOM_TEST_QUALITY_SAMPLES=api-ts,cli-py node --import ./scripts/test-env.ts --test packages/cli/src/test-quality.samples.e2e.test.ts
 *
 * OKLOOM_TEST_QUALITY_SANDBOX=1 を足すと、同じ確かめを、道具を作業役のサンドボックス（sandbox.ts。enforce）で包んで行う
 * （#372。srt を入れた Linux・macOS だけ）。道具がサンドボックスの中で動ききることと、パックに書いたレジストリのほかに
 * つなごうとしないことを確かめる
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseConfig } from "./config.ts";
import { deniedHost, openSandbox } from "./sandbox.ts";
import { BUNDLED_PACKS_DIR, loadPacks } from "./stack-pack.ts";
import { runTestQuality, type TestQualityOptions } from "./test-quality.ts";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const selected = (process.env.OKLOOM_TEST_QUALITY_SAMPLES ?? "").split(",").map((n) => n.trim());
// scripts/test-env.ts が偽の道具に差し替える変数を除き、スタックパックの本物の lizard・Stryker・mutmut を使う
// node --test の子であることを示す NODE_TEST_CONTEXT も除く。残すと、Stryker が node --test で動かすプロジェクトの
// テストが TAP ではなく node:test の内部の形で結果を出し、変異ごとの結果が RuntimeError になる
const {
  OKLOOM_COMPLEXITY_COMMAND: _complexity,
  OKLOOM_MUTATION_COMMAND: _mutation,
  NODE_TEST_CONTEXT: _testContext,
  ...realEnv
} = process.env;
const workDir = mkdtempSync(join(tmpdir(), "okloom-test-quality-samples-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

/**
 * 段を動かす。OKLOOM_TEST_QUALITY_SANDBOX=1 なら、道具をサンドボックスで包み、道具ごとに包まれたことと、許した
 * 接続先のほかにつなごうとしないことを確かめる（macOS の記録には、止めても道具が動く操作（sysctl-read など）も入るので、
 * 接続先だけを見る）
 */
async function measureQuality(options: Omit<TestQualityOptions, "sandbox">) {
  if (process.env.OKLOOM_TEST_QUALITY_SANDBOX !== "1") {
    return runTestQuality({ ...options, sandbox: null });
  }
  const sandbox = await openSandbox({
    mode: "enforce",
    settings: options.config.sandbox,
    worktreeDir: options.worktreeDir,
    projectAbs: options.worktreeDir,
    gitCommonDir: join(options.worktreeDir, ".git"),
    packs: loadPacks(),
    env: realEnv,
  });
  try {
    assert.equal(sandbox.status, "active", JSON.stringify(sandbox.record(), null, 2));
    // okloom run と同じく、setup の範囲で依存のキャッシュの「元」を作ってから始める（setup はもう外で動かしてある）
    const setup = sandbox.scope("base-setup");
    (await setup.wrapper("setup", options.worktreeDir)?.wrap("true"))?.finish();
    setup.release();
    const result = await runTestQuality({ ...options, sandbox });
    const { commands } = sandbox.record();
    const detail = JSON.stringify({ commands, result }, null, 2);
    for (const stage of ["complexity", "mutation"] as const) {
      const wrapped = commands.some((c) => c.stage === stage);
      assert.equal(wrapped, result[stage].tools.length > 0, `${stage}: ${detail}`);
    }
    for (const command of commands) {
      assert.equal(command.status, "sandboxed", detail);
      assert.deepEqual(
        command.denied.map(deniedHost).filter((host) => host !== null),
        [],
        detail,
      );
    }
    return result;
  } finally {
    await sandbox.close();
  }
}

/** 分岐が branches 個ある関数 */
const SAMPLES = {
  "api-ts": {
    code: "src/notes.ts",
    test: "src/notes.test.ts",
    fn: (name: string, branches: number) =>
      [
        "",
        `export function ${name}(n: number): number {`,
        ...Array.from({ length: branches }, (_, i) => `  if (n === ${i}) return ${i * 2};`),
        "  return -1;",
        "}",
        "",
      ].join("\n"),
    testCase: (name: string) =>
      `\ntest("${name} を確かめる", () => {\n  assert.equal(1, 1);\n});\n`,
    /** 定数だけが違うテスト（same が true）か、形の違うテスト */
    shapedCases: (same: boolean) =>
      [1, 2, 3]
        .map((n) =>
          same || n === 1
            ? `\ntest("count ${n}", () => {\n  const notes = Array.from({ length: ${n} }, () => "x");\n  assert.equal(notes.length, ${n});\n});\n`
            : n === 2
              ? `\ntest("empty", () => {\n  assert.deepEqual([], []);\n});\n`
              : `\ntest("text", () => {\n  const text = "a".repeat(3);\n  assert.equal(text, "aaa");\n  assert.ok(text.startsWith("a"));\n});\n`,
        )
        .join(""),
  },
  "cli-py": {
    code: "src/csvsum/aggregate.py",
    test: "tests/unit/test_aggregate.py",
    fn: (name: string, branches: number) =>
      [
        "",
        "",
        `def ${name}(n: int) -> int:`,
        ...Array.from({ length: branches }, (_, i) => `    if n == ${i}:\n        return ${i * 2}`),
        "    return -1",
        "",
      ].join("\n"),
    testCase: (name: string) => `\n\ndef test_${name}() -> None:\n    assert 1 == 1\n`,
    /** 定数だけが違うテスト（same が true）か、形の違うテスト */
    shapedCases: (same: boolean) =>
      [1, 2, 3]
        .map((n) =>
          same || n === 1
            ? `\n\ndef test_count_${n}() -> None:\n    values = [${n}] * ${n}\n    assert sum(values) == ${n * n}\n`
            : n === 2
              ? `\n\ndef test_empty() -> None:\n    assert [] == []\n`
              : `\n\ndef test_text() -> None:\n    text = "a" * 3\n    assert text == "aaa"\n    assert text.startswith("a")\n`,
        )
        .join(""),
  },
} as const;

/** サンプルの git で管理しているファイルを一時的なリポジトリのルートに写し、1 つ目のコミットにする */
function copySample(sample: string, name: string): string {
  const dir = join(workDir, name);
  mkdirSync(dir, { recursive: true });
  const files = git(["ls-files", "-z", `examples/${sample}`], repoRoot)
    .split("\0")
    .filter(Boolean);
  for (const file of files) {
    const to = join(dir, file.slice(`examples/${sample}/`.length));
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(join(repoRoot, file), to);
  }
  git(["init", "--quiet", "--initial-branch=main"], dir);
  git(["config", "user.name", "okloom-test"], dir);
  git(["config", "user.email", "okloom-test@example.invalid"], dir);
  git(["add", "-A"], dir);
  git(["commit", "--quiet", "-m", "base"], dir);
  return dir;
}

/** 大きなビルドの出力の代わり（.gitignore にある置き場所に書く） */
function writeBigOutput(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "");
  truncateSync(path, 200 * 1024 * 1024);
}

for (const sample of ["api-ts", "cli-py"] as const) {
  describe(sample, { skip: !selected.includes(sample) }, () => {
    const s = SAMPLES[sample];
    const configText = readFileSync(
      join(repoRoot, "examples", sample, ".okloom", "config.json"),
      "utf8",
    );
    const parsed = parseConfig(configText, `examples/${sample}/.okloom/config.json`);
    const config = { ...parsed, modes: { ...parsed.modes, testQuality: "enforce" as const } };
    // 複雑さの確かめでは、ミューテーション（setup が要る）を動かさない
    const complexityOnly = { ...config, testQuality: { ...config.testQuality, mutation: false } };

    async function measure(name: string, branches: number) {
      const dir = copySample(sample, name);
      const baseRef = git(["rev-parse", "HEAD"], dir).trim();
      appendFileSync(join(dir, s.code), s.fn(name, branches));
      appendFileSync(join(dir, s.test), s.testCase(name));
      git(["add", "-A"], dir);
      git(["commit", "--quiet", "-m", name], dir);
      const headCommit = git(["rev-parse", "HEAD"], dir).trim();
      return measureQuality({
        worktreeDir: dir,
        baseRef,
        headCommit,
        projectDir: ".",
        config: complexityOnly,
        outDir: join(workDir, `${name}-out`),
        env: realEnv,
      });
    }

    /** テストのファイルに cases を足したコミットを作り、パラメータ化まで測る（道具を使わない観点なので setup は要らない） */
    async function shaped(name: string, cases: string) {
      const dir = copySample(sample, name);
      const baseRef = git(["rev-parse", "HEAD"], dir).trim();
      appendFileSync(join(dir, s.test), cases);
      git(["add", "-A"], dir);
      git(["commit", "--quiet", "-m", name], dir);
      const headCommit = git(["rev-parse", "HEAD"], dir).trim();
      return measureQuality({
        worktreeDir: dir,
        baseRef,
        headCommit,
        projectDir: ".",
        config: complexityOnly,
        outDir: join(workDir, `${name}-out`),
        env: realEnv,
      });
    }

    test("定数だけが違うテストを 3 つ足した変更は、パラメータ化の候補に出る（合否は変えない）", async () => {
      const result = await shaped(`${sample.replace("-", "_")}_same_shape`, s.shapedCases(true));
      const p = result.parameterize;
      assert.equal(p?.status, "measured", JSON.stringify(p, null, 2));
      assert.deepEqual(p?.unverified, []);
      assert.equal(p?.groups.length, 1, JSON.stringify(p, null, 2));
      assert.deepEqual(
        p?.groups[0]?.tests.map((t) => t.worker),
        [true, true, true],
      );
      assert.equal(result.status, "passed", JSON.stringify(result, null, 2));
    });

    test("形の違うテストを 3 つ足した変更は、パラメータ化の候補に出ない", async () => {
      const result = await shaped(`${sample.replace("-", "_")}_other_shape`, s.shapedCases(false));
      const p = result.parameterize;
      assert.equal(p?.status, "measured", JSON.stringify(p, null, 2));
      assert.deepEqual(p?.groups, [], JSON.stringify(p, null, 2));
      assert.deepEqual(p?.duplicates, [], JSON.stringify(p, null, 2));
      assert.equal(result.status, "passed", JSON.stringify(result, null, 2));
    });

    /** 写しで setup を動かしてから、files を足したコミットを作り、ミューテーションまで測る */
    async function mutate(name: string, files: Readonly<Record<string, string>>, big?: string) {
      const dir = copySample(sample, name);
      if (big !== undefined) writeBigOutput(join(dir, big));
      for (const command of config.setup) {
        const setup = spawnSync(command, {
          cwd: dir,
          shell: true,
          encoding: "utf8",
          timeout: 600_000,
        });
        assert.equal(setup.status, 0, `${command}: ${setup.stdout}\n${setup.stderr}`);
      }
      const baseRef = git(["rev-parse", "HEAD"], dir).trim();
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        appendFileSync(join(dir, path), text);
      }
      git(["add", "-A"], dir);
      git(["commit", "--quiet", "-m", name], dir);
      const headCommit = git(["rev-parse", "HEAD"], dir).trim();
      const result = await measureQuality({
        worktreeDir: dir,
        baseRef,
        headCommit,
        projectDir: ".",
        config,
        outDir: join(workDir, `${name}-out`),
        env: realEnv,
      });
      // 道具が worktree に何も残していない（git の管理外の setup の出力は除く）
      assert.equal(git(["status", "--porcelain"], dir), "", JSON.stringify(result.mutation));
      return result;
    }

    test("分岐の少ない関数とテストを足した変更は、本物の lizard で測って閾値の中になる", async () => {
      const result = await measure(`${sample.replace("-", "_")}_good`, 2);
      assert.equal(result.complexity.status, "measured", JSON.stringify(result, null, 2));
      assert.equal(result.complexity.tools[0]?.id, "lizard-complexity");
      assert.equal(result.complexity.tools[0]?.origin, "pack");
      assert.equal(result.status, "passed", JSON.stringify(result, null, 2));
      assert.equal(result.tests.added, 1, JSON.stringify(result.tests));
      assert.ok(result.complexity.delta > 0, JSON.stringify(result.complexity));
    });

    test("分岐が 16 個の関数（CCN 17）を足した変更は、上限 15 を超えて落ちる", async () => {
      const name = `${sample.replace("-", "_")}_bad`;
      const result = await measure(name, 16);
      assert.equal(result.status, "failed", JSON.stringify(result, null, 2));
      const [violation] = result.complexity.violations;
      assert.ok(violation, JSON.stringify(result.complexity));
      assert.equal(violation.name, name);
      assert.equal(violation.ccnAfter, 17);
    });

    if (sample === "api-ts") {
      test("作業役の変異を通るのに何も見つけないテストのファイルが候補に出て、確かめるテストは候補に出ない", async () => {
        const files = {
          "src/notes.ts":
            "\nexport function doubleOrZero(n: number): number {\n  if (n < 0) return 0;\n  return n * 2;\n}\n",
          "src/double.test.ts": [
            'import assert from "node:assert/strict";',
            'import { existsSync } from "node:fs";',
            'import { test } from "node:test";',
            'import { doubleOrZero } from "./notes.ts";',
            "",
            'test("ビルドの出力は写っていない", () => {',
            '  assert.ok(!existsSync(new URL("../e2e-results/big.bin", import.meta.url)));',
            "});",
            "",
            'test("doubleOrZero は 2 倍にし、負の数は 0 にする", () => {',
            "  assert.equal(doubleOrZero(3), 6);",
            "  assert.equal(doubleOrZero(-1), 0);",
            "  assert.equal(doubleOrZero(0), 0);",
            "});",
            "",
          ].join("\n"),
          "src/useless.test.ts": [
            'import { test } from "node:test";',
            'import { doubleOrZero } from "./notes.ts";',
            "",
            'test("doubleOrZero を呼ぶだけ", () => {',
            "  doubleOrZero(3);",
            "});",
            "",
          ].join("\n"),
        };
        const result = await mutate("api_ts_mutation", files, "e2e-results/big.bin");
        const m = result.mutation;
        assert.equal(m.status, "measured", JSON.stringify(m, null, 2));
        assert.deepEqual(m.excluded, {
          count: 1,
          examples: ["e2e-results"],
          overLimit: 0,
          copiedOnRetry: false,
        });
        assert.equal(m.tools[0]?.id, "stryker-mutation");
        assert.ok(m.counts.total > 0, JSON.stringify(m.counts));
        assert.ok(m.counts.detected > 0, JSON.stringify(m.counts));
        assert.equal(m.tests.unit, "file");
        assert.deepEqual(
          m.tests.candidates.map((t) => t.file),
          ["src/useless.test.ts"],
          JSON.stringify(m.tests, null, 2),
        );
        assert.ok(
          m.tests.effective.some((t) => t.file === "src/double.test.ts"),
          JSON.stringify(m.tests, null, 2),
        );
      });
    }

    if (sample === "api-ts") {
      test("ほかの言語のルートの下の Vitest のプロジェクトで、作業役の行の変異の結果がテスト 1 つずつ出る", async () => {
        const dir = join(workDir, "vitest_mutation");
        const ui = join(dir, "ui");
        const write = (path: string, text: string): void => {
          mkdirSync(dirname(join(dir, path)), { recursive: true });
          writeFileSync(join(dir, path), text);
        };
        write("Cargo.toml", '[package]\nname = "app"\nversion = "0.1.0"\n');
        write(".gitignore", "target/\nnode_modules/\n");
        // 版を決めた Vitest を、同梱の lock ファイルで入れる。道具はプロジェクトの側に残さない
        for (const name of ["package.json", "package-lock.json"]) {
          write(`ui/${name}`, readFileSync(join(BUNDLED_PACKS_DIR, "tools/stryker", name), "utf8"));
        }
        write("ui/src/sign.ts", "export const zero = 0;\n");
        const setup = spawnSync("npm ci --ignore-scripts --no-audit --no-fund", {
          cwd: ui,
          shell: true,
          encoding: "utf8",
          timeout: 600_000,
        });
        assert.equal(setup.status, 0, `${setup.stdout}\n${setup.stderr}`);
        rmSync(join(ui, "node_modules", "@stryker-mutator"), { recursive: true });
        writeBigOutput(join(dir, "target", "big.bin"));
        writeBigOutput(join(ui, "target", "big.bin"));
        git(["init", "--quiet", "--initial-branch=main"], dir);
        git(["config", "user.name", "okloom-test"], dir);
        git(["config", "user.email", "okloom-test@example.invalid"], dir);
        git(["add", "-A"], dir);
        git(["commit", "--quiet", "-m", "base"], dir);
        const baseRef = git(["rev-parse", "HEAD"], dir).trim();
        appendFileSync(
          join(ui, "src", "sign.ts"),
          '\nexport function sign(n: number): string {\n  if (n < 0) return "minus";\n  return "plus";\n}\n',
        );
        write(
          "ui/src/sign.test.ts",
          [
            'import { existsSync } from "node:fs";',
            'import { expect, test } from "vitest";',
            'import { sign } from "./sign.ts";',
            "",
            'test("符号", () => {',
            '  expect(existsSync("target")).toBe(false);',
            '  expect([sign(-1), sign(0), sign(1)]).toEqual(["minus", "plus", "plus"]);',
            "});",
            "",
            'test("呼ぶだけ", () => {',
            "  sign(1);",
            "});",
            "",
          ].join("\n"),
        );
        git(["add", "-A"], dir);
        git(["commit", "--quiet", "-m", "sign"], dir);
        const { mutation: m } = await measureQuality({
          worktreeDir: dir,
          baseRef,
          headCommit: git(["rev-parse", "HEAD"], dir).trim(),
          projectDir: ".",
          config: { ...config, tests: ["ui/src/**/*.test.ts"] },
          outDir: join(workDir, "vitest_mutation-out"),
          env: realEnv,
        });
        const detail = JSON.stringify(m, null, 2);
        assert.equal(m.status, "measured", detail);
        assert.equal(m.tools[0]?.id, "stryker-vitest-mutation", detail);
        assert.deepEqual(m.excluded, {
          count: 1,
          examples: ["target"],
          overLimit: 0,
          copiedOnRetry: false,
        });
        assert.ok(m.counts.detected > 0, detail);
        assert.equal(m.tests.unit, "test", detail);
        assert.deepEqual(
          m.tests.candidates.map((t) => t.name),
          ["呼ぶだけ"],
          detail,
        );
        assert.equal(git(["status", "--porcelain"], dir), "", detail);
      });
    }

    if (sample === "cli-py") {
      test("テストのない関数の変異が生き残りに出て、見つけたテストを出さない道具では何も見つけないテストを未確認にする", async () => {
        const result = await mutate("cli_py_mutation", {
          "src/csvsum/aggregate.py":
            "\n\ndef triple(n: int) -> int:\n    return n * 3\n\n\ndef untested(n: int) -> int:\n    return n + 7\n",
          "tests/unit/test_aggregate.py":
            "\n\ndef test_triple() -> None:\n    from csvsum.aggregate import triple\n\n    assert triple(2) == 6\n",
        });
        const m = result.mutation;
        if (process.env.OKLOOM_TEST_QUALITY_SANDBOX === "1" && process.platform === "darwin") {
          // mutmut は ProcessPoolExecutor を使うので、macOS のサンドボックスの中では動かない（#426）
          assert.equal(m.status, "failed", JSON.stringify(m, null, 2));
          assert.match(m.reason ?? "", /ProcessPoolExecutor.*sandbox\.outside/);
          assert.doesNotMatch(m.reason ?? "", /足りないかもしれないもの/);
          return;
        }
        assert.equal(m.status, "measured", JSON.stringify(m, null, 2));
        assert.equal(m.tools[0]?.id, "mutmut-mutation");
        assert.ok(m.counts.detected > 0, JSON.stringify(m.counts));
        assert.ok(
          m.survivors.some((s) => s.file === "src/csvsum/aggregate.py"),
          JSON.stringify(m.survivors, null, 2),
        );
        assert.equal(m.tests.candidates.length, 0);
        assert.match(m.tests.unverified ?? "", /見つけたテストを出しません/);
        assert.equal(result.status, "unverified", JSON.stringify(result, null, 2));
      });
    }
  });
}
