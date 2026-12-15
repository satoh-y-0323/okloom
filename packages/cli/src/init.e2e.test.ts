/**
 * ビルドした CLI（dist/okloom.js）の `okloom init` を、examples の 2 つを写したリポジトリで動かす。
 * 検出・食い違いの表示・確認（直して --confirm）・確定した後の再検出（違いの表示）・--force を確かめ、
 * `.okloom/stack.json` のほかに何も書かない（コミットもしない）ことを確かめる。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { StackFile } from "./stack.ts";
import { runCli } from "./testing/cli-run.ts";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const workDir = mkdtempSync(join(tmpdir(), "okloom-init-e2e-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

const { NODE_TEST_CONTEXT: _, ...baseEnv } = process.env;

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function okloom(args: readonly string[], cwd: string) {
  const result = runCli(["init", ...args], {
    cwd,
    env: baseEnv,
  });
  return { ...result, code: result.status };
}

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

function readStack(root: string): StackFile {
  return JSON.parse(readFileSync(join(root, ".okloom", "stack.json"), "utf8"));
}

test("examples の 2 つを写したリポジトリで、検出・確認・再検出が通る", () => {
  const repo = join(workDir, "repo");
  mkdirSync(repo);
  git(["init", "--quiet"], repo);
  git(["config", "user.name", "okloom-test"], repo);
  git(["config", "user.email", "okloom-test@example.invalid"], repo);
  git(["config", "commit.gpgsign", "false"], repo);
  for (const file of git(["ls-files", "examples/web-ts", "examples/cli-py"], repoRoot).split(
    "\n",
  )) {
    write(repo, { [file]: readFileSync(join(repoRoot, file), "utf8") });
  }
  write(repo, {
    "package.json": JSON.stringify({ name: "root", engines: { node: ">=22 <23" } }),
    ".nvmrc": "20.11.0\n",
    "tools/gen/go.mod": "module example.invalid/gen\n\ngo 1.23\n",
    ".gitignore": "node_modules/\n",
    // 無視したディレクトリの中の package.json は見ない
    "node_modules/dep/package.json": JSON.stringify({ name: "dep" }),
  });
  git(["add", "-A"], repo);
  git(["commit", "--quiet", "-m", "初期"], repo);
  const head = git(["rev-parse", "HEAD"], repo);

  // --json --dry-run：書かずに JSON を出す
  const dry = okloom(["--root", repo, "--json", "--dry-run"], workDir);
  assert.equal(dry.code, 0, dry.detail);
  const detected: StackFile = JSON.parse(dry.stdout);
  assert.deepEqual(
    detected.projects.map((p) => [p.path, p.stacks.map((s) => s.ecosystem), p.unsupported]),
    [
      [".", ["node"], []],
      ["examples/cli-py", ["python"], []],
      ["examples/web-ts", ["node"], []],
      ["tools/gen", [], ["go.mod"]],
    ],
  );
  const cli = detected.projects[1]?.stacks[0];
  assert.equal(cli?.language.version.status, "detected");
  assert.equal(cli?.packageManager.name.status, "detected");
  const web = detected.projects[2]?.stacks[0];
  assert.equal(web?.language.name, "typescript");
  assert.deepEqual(
    web?.tools.map((t) => t.name),
    ["biome", "playwright"],
  );
  assert.equal(detected.confirmedAt, null);
  assert.match(dry.stderr, /--dry-run なので/, dry.detail);
  assert.equal(git(["status", "--porcelain"], repo), "");

  // 書き出す。食い違い（engines と .nvmrc）を根拠つきで示す
  const first = okloom([], repo);
  assert.equal(first.code, 0, first.detail);
  assert.match(first.stdout, /実行環境 node: 食い違い（>=22 <23 \/ 20\.11\.0）/, first.detail);
  assert.match(first.stdout, /- 20\.11\.0（\.nvmrc: 20\.11\.0）/, first.detail);
  assert.match(first.stdout, /対応していないスタックの印: go\.mod/, first.detail);
  assert.match(first.stdout, /食い違いが 1 件あります/, first.detail);
  assert.equal(
    git(["status", "--porcelain"], repo),
    "?? .okloom/",
    "書くのは .okloom/stack.json だけ",
  );
  assert.equal(git(["rev-parse", "HEAD"], repo), head, "コミットしない");
  assert.equal(readStack(repo).confirmedAt, null);

  // 食い違いが残っていれば確定しない
  const refused = okloom(["--confirm"], repo);
  assert.equal(refused.code, 1, refused.detail);
  assert.match(refused.stderr, /\. の node の実行環境 node の版/, refused.detail);

  // 利用者が直して確定する
  const stack = readStack(repo);
  const edited = JSON.parse(JSON.stringify(stack));
  edited.projects[0].stacks[0].runtime.version = { status: "manual", value: "22.12.0" };
  edited.projects[0].databases.push({
    name: "postgresql",
    version: { status: "manual", value: "16" },
  });
  writeFileSync(join(repo, ".okloom", "stack.json"), JSON.stringify(edited, null, 2));
  const confirmed = okloom(["--confirm"], repo);
  assert.equal(confirmed.code, 0, confirmed.detail);
  assert.match(confirmed.stdout, /実行環境 node: 22\.12\.0（人が指定）/, confirmed.detail);
  const saved = readStack(repo);
  assert.notEqual(saved.confirmedAt, null);
  assert.equal(saved.projects[0]?.databases[0]?.name, "postgresql");

  // リポジトリが変わったら、上書きせずに違いを示す（人が直した値は違いに出さない）
  write(repo, {
    "examples/web-ts/package.json": JSON.stringify({
      ...JSON.parse(readFileSync(join(repo, "examples/web-ts/package.json"), "utf8")),
      dependencies: { react: "^19.0.0" },
    }),
  });
  const again = okloom([], repo);
  assert.equal(again.code, 0, again.detail);
  assert.match(again.stdout, /に確定）は上書きしません/, again.detail);
  assert.match(
    again.stdout,
    /\+ examples\/web-ts の node のフレームワーク react の版: \^19\.0\.0/,
    again.detail,
  );
  assert.doesNotMatch(again.stdout, /実行環境 node の版/, again.detail);
  assert.deepEqual(readStack(repo), saved);

  // --force で作り直す（未確認に戻る）
  const forced = okloom(["--force"], repo);
  assert.equal(forced.code, 0, forced.detail);
  const rebuilt = readStack(repo);
  assert.equal(rebuilt.confirmedAt, null);
  assert.deepEqual(
    rebuilt.projects[2]?.stacks[0]?.frameworks.map((f) => f.name),
    ["react"],
  );
});

test("対応しているスタックがないディレクトリでも落ちずに不明を出す", () => {
  const plain = join(workDir, "plain");
  write(plain, { "README.md": "# x\n" });
  const result = okloom(["--dry-run"], plain);
  assert.equal(result.code, 0, result.detail);
  assert.match(result.stdout, /プロジェクト \./, result.detail);
  assert.match(result.stdout, /不明（対応しているスタックが見つからない）/, result.detail);
  assert.match(result.stdout, /DB: 不明/, result.detail);
});
