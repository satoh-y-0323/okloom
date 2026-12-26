import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import {
  checkContent,
  globToRegExp,
  isTarget,
  type PatternCheck,
  parseRuleChecks,
  RULE_CHECKS_FILE,
  renderRuleChecks,
  rulesCheckCommand,
} from "./rule-checks.ts";

const workDir = mkdtempSync(join(tmpdir(), "okloom-rule-checks-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

const base: PatternCheck = {
  id: "R1",
  rule: "console.log を残さない",
  files: ["src/**"],
  exclude: ["**/*.test.ts"],
  forbid: "console\\.log\\(",
  require: null,
  message: "console.log を残さない",
};

test("glob：** は 0 個以上のディレクトリ、* は / を含まない、/ のない glob はどこのファイル名にも当たる", () => {
  assert.ok(globToRegExp("src/**/*.ts").test("src/a.ts"));
  assert.ok(globToRegExp("src/**/*.ts").test("src/x/y/a.ts"));
  assert.ok(!globToRegExp("src/**/*.ts").test("lib/a.ts"));
  assert.ok(globToRegExp("src/*.ts").test("src/a.ts"));
  assert.ok(!globToRegExp("src/*.ts").test("src/x/a.ts"));
  assert.ok(globToRegExp("*.ts").test("src/x/a.ts"));
  assert.ok(globToRegExp("src/**").test("src/x/a.ts"));
  assert.ok(globToRegExp("a?.md").test("ab.md"));
  assert.ok(!globToRegExp("a.md").test("aXmd"), ". は文字どおり");
  assert.ok(globToRegExp("./src/*.ts").test("src/a.ts"));
});

test("対象：files に当たり exclude に当たらないもの。\\ 区切りも / にそろえる", () => {
  assert.ok(isTarget(base, "src/a.ts"));
  assert.ok(isTarget(base, "src\\x\\a.ts"));
  assert.ok(!isTarget(base, "src/a.test.ts"));
  assert.ok(!isTarget(base, "lib/a.ts"));
});

test("forbid は当たった行ごとに違反（同じ行は 1 つ）。改行は LF にそろえる", () => {
  const violations = checkContent(
    base,
    "src/a.ts",
    "a\r\nconsole.log(1); console.log(2)\r\nb\r\nconsole.log(3)\r\n",
  );
  assert.deepEqual(
    violations.map((v) => v.line),
    [2, 4],
  );
  assert.deepEqual(checkContent(base, "src/a.ts", "const a = 1;\n"), []);
});

test("require は当たらなければファイルに 1 つの違反。^ は行の頭", () => {
  const check = { ...base, forbid: null, require: "^// SPDX" };
  assert.deepEqual(checkContent(check, "src/a.ts", "// SPDX-License-Identifier: MIT\n"), []);
  assert.deepEqual(checkContent(check, "src/a.ts", "x\n// SPDX\n"), [], "m フラグ付き");
  assert.equal(checkContent(check, "src/a.ts", "export {};\n")[0]?.line, null);
});

test("ファイルの形：誤りを並べる", () => {
  const ok = parseRuleChecks(
    renderRuleChecks({ version: 1, source: ".okloom/rules.md", checks: [base] }),
  );
  assert.ok(ok.ok);
  // BOM の付いたファイルも同じに読む（パックの確かめと同じ。#462）
  const text = renderRuleChecks({ version: 1, source: ".okloom/rules.md", checks: [base] });
  assert.deepEqual(parseRuleChecks(`\uFEFF${text}`), ok);
  const bad = parseRuleChecks(
    JSON.stringify({
      version: 2,
      source: ".okloom/rules.md",
      checks: [
        { ...base, files: [], forbid: "(", extra: 1 },
        { ...base, forbid: null, require: null },
        base,
        { ...base, id: "R2", files: ["/abs"], exclude: ["../x"] },
      ],
    }),
  );
  assert.ok(!bad.ok);
  const problems = bad.problems.join("\n");
  for (const text of [
    "version は 1",
    "知らない項目 extra",
    "files: 1 つ以上",
    "正規表現として読めません",
    "どちらか一方",
    "R1 が 2 回",
    "絶対パス",
    ".. を含みます",
  ]) {
    assert.match(problems, new RegExp(text.replace(/[.()]/g, "\\$&")));
  }
  assert.ok(!parseRuleChecks("{").ok);
});

function git(args: readonly string[], cwd: string): void {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
}

function repo(name: string, files: Record<string, string>): string {
  const dir = join(workDir, name);
  mkdirSync(dir, { recursive: true });
  git(["init", "--quiet"], dir);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

function capture() {
  const out = { stdout: "", stderr: "" };
  return {
    out,
    output: { stdout: (t: string) => (out.stdout += t), stderr: (t: string) => (out.stderr += t) },
  };
}

test("okloom rules check：git が知っているファイルにかけ、違反を示して 1 で終わる。無視したファイルは見ない", () => {
  const checks = renderRuleChecks({ version: 1, source: ".okloom/rules.md", checks: [base] });
  const dir = repo("check", {
    [RULE_CHECKS_FILE]: checks,
    ".gitignore": "dist/\n",
    "src/a.ts": "export const a = 1;\nconsole.log(a);\n",
    "src/a.test.ts": "console.log(1);\n",
    "dist/src/b.ts": "console.log(1);\n",
  });
  const failed = capture();
  assert.equal(rulesCheckCommand(["--root", dir], failed.output), 1);
  assert.match(failed.out.stderr, /src\/a\.ts:2: \[R1\] console\.log を残さない/);
  assert.doesNotMatch(failed.out.stderr, /a\.test\.ts|dist/);

  writeFileSync(join(dir, "src/a.ts"), "export const a = 1;\n");
  const passed = capture();
  assert.equal(rulesCheckCommand(["--root", dir], passed.output), 0);
  assert.match(passed.out.stdout, /違反はありません（R1: 1 ファイル）/);
});

test("okloom rules check：ファイルがない・形が違うときは 1", () => {
  const missing = capture();
  assert.equal(rulesCheckCommand(["--root", repo("missing", {})], missing.output), 1);
  assert.match(missing.out.stderr, /がありません/);
  const broken = capture();
  assert.equal(
    rulesCheckCommand(["--root", repo("broken", { [RULE_CHECKS_FILE]: "{}" })], broken.output),
    1,
  );
  assert.match(broken.out.stderr, /形が違います/);
});
