/**
 * テストの品質の硬いルールの段（test-quality.ts。#347）を、本物の lizard（同梱のスタックパックの版とコマンド）で
 * 本物のサンプルアプリ（examples/api-ts・examples/cli-py）の写しにかけ、閾値の中の変更が通り、分岐の多い関数を足した
 * 変更が落ちることを確かめる。lizard の CSV の形が変わったときに、偽の lizard では気づけないのを補う。
 *
 * lizard は uvx で取ってきて動かすので、uv とネットが要る。そのため環境変数 OKLOOM_TEST_QUALITY_SAMPLES にサンプルの
 * 名前（カンマ区切り）があるときだけ動かす。CI ではサンプルのジョブ（ci.yml）で動かす。
 *
 *   OKLOOM_TEST_QUALITY_SAMPLES=api-ts,cli-py node --import ./scripts/test-env.ts --test packages/cli/src/test-quality.samples.e2e.test.ts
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
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseConfig } from "./config.ts";
import { runTestQuality } from "./test-quality.ts";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const selected = (process.env.OKLOOM_TEST_QUALITY_SAMPLES ?? "").split(",").map((n) => n.trim());
// scripts/test-env.ts が偽の lizard に差し替える変数を除き、スタックパックの本物の lizard を使う
const { OKLOOM_COMPLEXITY_COMMAND: _, ...realEnv } = process.env;
const workDir = mkdtempSync(join(tmpdir(), "okloom-test-quality-samples-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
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

for (const sample of ["api-ts", "cli-py"] as const) {
  describe(sample, { skip: !selected.includes(sample) }, () => {
    const s = SAMPLES[sample];
    const configText = readFileSync(
      join(repoRoot, "examples", sample, ".okloom", "config.json"),
      "utf8",
    );
    const parsed = parseConfig(configText, `examples/${sample}/.okloom/config.json`);
    const config = { ...parsed, modes: { ...parsed.modes, testQuality: "enforce" as const } };

    async function measure(name: string, branches: number) {
      const dir = copySample(sample, name);
      const baseRef = git(["rev-parse", "HEAD"], dir).trim();
      appendFileSync(join(dir, s.code), s.fn(name, branches));
      appendFileSync(join(dir, s.test), s.testCase(name));
      git(["add", "-A"], dir);
      git(["commit", "--quiet", "-m", name], dir);
      const headCommit = git(["rev-parse", "HEAD"], dir).trim();
      return runTestQuality({
        worktreeDir: dir,
        baseRef,
        headCommit,
        projectDir: ".",
        config,
        outDir: join(workDir, `${name}-out`),
        env: realEnv,
      });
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
  });
}
