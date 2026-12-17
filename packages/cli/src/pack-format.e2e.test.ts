/**
 * 組織パックの写しとプロジェクトの整形（docs/decisions.md「M7 #271」）の E2E。ビルドした CLI で、プロジェクトの
 * Biome の整形と違う書き方のパックを `okloom pack add`・`update` で写し、次を確かめる。
 *
 * - 写しはパックのコミットと同じ中身のまま置く（Okloom が書き換えない）
 * - add・update の出力に、写しを整形・lint の対象から外す案内が出る
 * - 外していないプロジェクトでは、写しのせいで `biome check` が落ちる（#239 の試験で起きたこと）
 * - 案内のとおり biome.json で外すと、add の後も update（設定の固定の書き換え）の後も `biome check` が通る
 *
 * Biome はルートの開発の依存（package.json の @biomejs/biome）を使う
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { PACK_FORMAT_HINT } from "./pack.ts";
import { cliEntry, runCli } from "./testing/cli-run.ts";

const baseEnv = (() => {
  const { NODE_TEST_CONTEXT: _, ...rest } = process.env;
  return rest;
})();
const biome = fileURLToPath(
  new URL("../../../node_modules/@biomejs/biome/bin/biome", import.meta.url),
);
const workDir = realpathSync.native(mkdtempSync(join(tmpdir(), "okloom-pack-format-e2e-")));
after(() => rmSync(workDir, { recursive: true, force: true }));

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 60_000 });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(["init", "--quiet", "--initial-branch=main"], dir);
  git(["config", "user.name", "okloom-test"], dir);
  git(["config", "user.email", "okloom-test@example.invalid"], dir);
  git(["config", "commit.gpgsign", "false"], dir);
  git(["config", "core.autocrlf", "false"], dir);
}

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

function commit(dir: string, message: string, tag?: string): void {
  git(["add", "-A"], dir);
  git(["commit", "--quiet", "-m", message], dir);
  if (tag !== undefined) git(["tag", tag], dir);
}

/** パックの作り手の書き方：4 つの空白で字下げし、短い配列も 1 行に収めない（Biome の整形と違う） */
const authorJson = (value: unknown) => `${JSON.stringify(value, null, 4)}\n`;
const packJson = (release: string) =>
  authorJson({
    version: 1,
    name: "acme",
    release,
    layer: "company",
    settings: { protectedPaths: ["contracts/"], check: { commands: ["node -e 0"] } },
  });

const packSource = join(workDir, "acme-pack");
initRepo(packSource);
write(packSource, { "okloom-pack.json": packJson("1.0.0") });
commit(packSource, "v1", "v1.0.0");
write(packSource, { "okloom-pack.json": packJson("2.0.0") });
commit(packSource, "v2", "v2.0.0");

const project = join(workDir, "project");
initRepo(project);
write(project, {
  "biome.json": `${JSON.stringify({ formatter: { indentStyle: "space", indentWidth: 2 } })}\n`,
  ".okloom/config.json": `${JSON.stringify({ version: 1, packs: ["acme@1.0.0"], check: { commands: ["node -e 0"] }, e2e: { commands: ["node -e 0"], evidence: ["evidence/"] } })}\n`,
  "src/index.js": 'export const value = "base";\n',
});

function runBiome(args: readonly string[]) {
  return spawnSync(process.execPath, [biome, ...args], {
    cwd: project,
    encoding: "utf8",
    timeout: 120_000,
  });
}

function cli(args: readonly string[]) {
  return runCli(args, {
    cwd: project,
    env: { ...baseEnv, OKLOOM_HOME: join(workDir, "home"), OKLOOM_GH: join(workDir, "no-gh-here") },
  });
}

test("写しはパックのコミットのまま置き、案内のとおり整形の対象から外せば、add と update の後も biome check が通る", () => {
  assert.ok(
    existsSync(cliEntry),
    `${cliEntry} がありません。先に npm run build を実行してください`,
  );
  assert.ok(existsSync(biome), `${biome} がありません。ルートで npm ci を実行してください`);
  // プロジェクトの書き方を Biome の整形にそろえてからコミットする
  const formatted = runBiome(["format", "--write", "."]);
  assert.equal(formatted.status, 0, formatted.stdout + formatted.stderr);
  commit(project, "init");
  const before = runBiome(["check", "."]);
  assert.equal(before.status, 0, before.stdout + before.stderr);

  const added = cli(["pack", "add", packSource, "--ref", "v1.0.0"]);
  assert.equal(added.status, 0, added.detail);
  assert.ok(added.stdout.includes(PACK_FORMAT_HINT), added.detail);
  // 写しはパックのコミットとバイトで同じ
  const copied = join(project, ".okloom", "packs", "acme", "1.0.0", "okloom-pack.json");
  assert.equal(readFileSync(copied, "utf8"), packJson("1.0.0"));

  // 外していなければ、写しのせいで落ちる（#239 の試験で起きたこと）
  const failing = runBiome(["check", "."]);
  assert.notEqual(failing.status, 0, failing.stdout + failing.stderr);
  assert.match(
    failing.stdout + failing.stderr,
    /\.okloom[\\/]packs[\\/]acme[\\/]1\.0\.0[\\/]okloom-pack\.json/,
  );

  // 案内のとおり外すと通る
  write(project, {
    "biome.json": `${JSON.stringify({ files: { includes: ["**", "!**/.okloom/packs"] }, formatter: { indentStyle: "space", indentWidth: 2 } })}\n`,
  });
  const reformatted = runBiome(["format", "--write", "biome.json"]);
  assert.equal(reformatted.status, 0, reformatted.stdout + reformatted.stderr);
  const passing = runBiome(["check", "."]);
  assert.equal(passing.status, 0, passing.stdout + passing.stderr);
  commit(project, "acme@1.0.0 を入れる");

  // update も案内を出し、設定の固定の書き換えはプロジェクトの書き方を崩さない
  const updated = cli(["pack", "update", "acme", "--ref", "v2.0.0"]);
  assert.equal(updated.status, 0, updated.detail);
  assert.ok(updated.stdout.includes(PACK_FORMAT_HINT), updated.detail);
  assert.equal(
    readFileSync(join(project, ".okloom", "packs", "acme", "2.0.0", "okloom-pack.json"), "utf8"),
    packJson("2.0.0"),
  );
  assert.match(readFileSync(join(project, ".okloom", "config.json"), "utf8"), /"acme@2\.0\.0"/);
  const afterUpdate = runBiome(["check", "."]);
  assert.equal(afterUpdate.status, 0, afterUpdate.stdout + afterUpdate.stderr);
});
