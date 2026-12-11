/**
 * ビルドした CLI（dist/okloom.js）の `okloom init --packs` を、examples の 2 つを写したリポジトリで動かす。
 * 確定の前は断る・合うパックを選ぶ・推奨設定の案（同じ・足す・違う値。違う値は書き換えない）・版ごとの注意点と
 * 出典・JSON の出力を確かめ、何も書かない（`.okloom/stack.json` のほかに作業ツリーが変わらない）ことを確かめる。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ProjectPacks } from "./init-packs.ts";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const entry = join(packageDir, "dist", "okloom.js");
const workDir = mkdtempSync(join(tmpdir(), "okloom-init-packs-e2e-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

const { NODE_TEST_CONTEXT: _, ...baseEnv } = process.env;

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function okloom(args: readonly string[], cwd: string) {
  const result = spawnSync(process.execPath, [entry, "init", ...args], {
    cwd,
    encoding: "utf8",
    env: baseEnv,
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

/** examples の 2 つを写した git のリポジトリ。web-ts の biome.json は vcs を外したものにする */
function exampleRepo(name: string): string {
  const repo = join(workDir, name);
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
  const biome = JSON.parse(readFileSync(join(repo, "examples/web-ts/biome.json"), "utf8"));
  biome.vcs = { enabled: false };
  write(repo, { "examples/web-ts/biome.json": `${JSON.stringify(biome, null, 2)}\n` });
  git(["add", "-A"], repo);
  git(["commit", "--quiet", "-m", "初期"], repo);
  return repo;
}

test("init --packs：確定の前は断り、確定した後は案と注意点を示して、何も書かない", () => {
  const repo = exampleRepo("repo");
  const before = okloom(["--root", repo, "--packs"], workDir);
  assert.equal(before.code, 1);
  assert.match(before.stderr, /\.okloom\/stack\.json がありません/);

  assert.equal(okloom(["--root", repo], workDir).code, 0);
  const unconfirmed = okloom(["--root", repo, "--packs"], workDir);
  assert.equal(unconfirmed.code, 1);
  assert.match(unconfirmed.stderr, /まだ確定していません/);
  const confirm = okloom(["--root", repo, "--confirm"], workDir);
  assert.equal(confirm.code, 0, confirm.stderr);

  const files = (): string =>
    git(["status", "--porcelain", "--untracked-files=all", "--ignored"], repo);
  const statusBefore = files();
  const result = okloom(["--root", repo, "--packs"], workDir);
  assert.equal(result.code, 0, result.stderr);
  const out = result.stdout;
  assert.match(out, /プロジェクト examples\/web-ts\n {2}\[node\] パック node-typescript/);
  assert.match(out, /プロジェクト examples\/cli-py\n {2}\[python\] パック python-uv/);
  assert.match(out, /取得から \d+ 日（2026-12-11。上限 180 日）/);
  // 推奨設定：あるファイルは書き換えず、違う値は並べるだけ、ないキーは足す案にする
  assert.match(out, /biome\.json（あるので書き換えず、ないキーを足す案だけを示す）/);
  assert.match(
    out,
    /違う: vcs\.enabled はいま false、推奨は true（書き換えない。変えるかは人が決める）/,
  );
  assert.match(out, /足す: vcs\.clientKind = "git"/);
  assert.match(
    out,
    /同じ: \$schema = "\.\/node_modules\/@biomejs\/biome\/configuration_schema\.json"/,
  );
  assert.match(
    out,
    /出典: https:\/\/biomejs\.dev\/configuration\/integrate-with-vcs\/（2026-12-11 取得/,
  );
  assert.match(out, /同じ: tool\.mypy\.strict = true/);
  // 版ごとの注意点と、当てはまり
  assert.match(out, /TypeScript 7 では、6\.0 で非推奨になった設定と書き方がエラーになり/);
  assert.match(out, /typescript 7\.0\.2（対象の版 >=7\.0\.0 <8 に入る）/);
  assert.match(out, /python 3\.14\.11（対象の版 >=3\.14,<3\.15 に入る）/);
  assert.match(out, /uv の版が 1 つに決まらない（不明。対象の版は >=0\.13\.0,<0\.14）/);
  assert.match(out, /何も書いていません/);
  assert.equal(files(), statusBefore);
  assert.equal(git(["log", "--oneline"], repo).split("\n").length, 1);

  // --json：パックを当てはめた結果と案
  const json = okloom(["--root", repo, "--packs", "--json"], workDir);
  assert.equal(json.code, 0, json.stderr);
  const { projects } = JSON.parse(json.stdout) as { projects: ProjectPacks[] };
  const web = projects.find((p) => p.path === "examples/web-ts");
  assert.deepEqual(
    web?.packs.map((p) => p.pack.id),
    ["node-typescript"],
  );
  const biomePlan = web?.settings.find((s) => s.file === "biome.json");
  assert.equal(biomePlan?.action, "update");
  assert.deepEqual(JSON.parse(biomePlan?.proposal ?? ""), {
    vcs: { clientKind: "git", useIgnoreFile: true },
  });
  assert.equal(files(), statusBefore);

  // 一緒に使えないオプション
  const mixed = okloom(["--root", repo, "--packs", "--commands"], workDir);
  assert.equal(mixed.code, 1);
  assert.match(
    mixed.stderr,
    /--packs は --commands・--confirm・--force・--dry-run と一緒に使えません/,
  );
});
