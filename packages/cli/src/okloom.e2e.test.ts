/**
 * ビルドした CLI を実際に起動して確かめる。`npm run check` ではビルドの後に走る。
 * 最後のテストは、npm に公開するのと同じ tarball を作り、別のディレクトリに入れて npx で起動する。
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { describeRun, cliEntry as entry, runCli } from "./testing/cli-run.ts";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const ownVersion: string = JSON.parse(
  readFileSync(join(packageDir, "package.json"), "utf8"),
).version;

/** process.version を差し替えて、古い Node.js で起動された状況を作る */
function pretendNode(version: string): string {
  const code = `Object.defineProperty(process,"version",{value:"v${version}"});`;
  return `data:text/javascript,${encodeURIComponent(code)}`;
}

test("ビルド済みの CLI がある", () => {
  assert.ok(existsSync(entry), `${entry} がありません。先に npm run build を実行してください`);
});

test("ビルドした CLI が版を表示する", () => {
  const result = runCli(["--version"]);
  assert.equal(result.status, 0, result.detail);
  assert.equal(result.stdout, `${ownVersion}\n`, result.detail);
});

test("脆弱性が修正されていない Node.js では起動しない", () => {
  const result = runCli(["--version"], { nodeArgs: ["--import", pretendNode("24.22.1")] });
  assert.equal(result.status, 1, result.detail);
  assert.equal(result.stdout, "", result.detail);
  assert.match(result.stderr, /v24\.22\.1 には修正されていない脆弱性があります/, result.detail);
  assert.match(result.stderr, /https:\/\/nodejs\.org\//, result.detail);
});

const workDir = mkdtempSync(join(tmpdir(), "okloom-e2e-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

/**
 * npm を、いま動いている Node.js から直接呼ぶ。npm スクリプトから実行すると npm_execpath に
 * npm 本体のパスが入る。shell を通さないので、Windows でも引数がそのまま渡る。
 */
function npm(args: readonly string[], cwd: string) {
  const npmCli = process.env.npm_execpath;
  assert.ok(npmCli, "npm_execpath がありません。npm test か npm run check から実行してください");
  const started = performance.now();
  const result = spawnSync(process.execPath, [npmCli, ...args], { cwd, encoding: "utf8" });
  const detail = describeRun({
    command: `npm ${args.join(" ")}`,
    result,
    elapsedMs: performance.now() - started,
  });
  return { ...result, detail };
}

test("npm pack した tarball を入れて npx okloom で起動できる", () => {
  const pack = npm(["pack", "--json", "--pack-destination", workDir], packageDir);
  assert.equal(pack.status, 0, pack.detail);
  const [packed] = JSON.parse(pack.stdout) as Array<{
    filename: string;
    files: Array<{ path: string }>;
  }>;
  assert.ok(packed);
  const files = packed.files.map((file) => file.path);
  assert.ok(files.includes("dist/okloom.js"));
  assert.ok(!files.some((path) => path.endsWith(".ts")), `tarball に .ts が入っている: ${files}`);

  const tarball = join(workDir, packed.filename);
  const install = npm(["install", "--no-save", "--no-audit", "--no-fund", tarball], workDir);
  assert.equal(install.status, 0, install.detail);

  // npx は npm exec と同じ。--no でレジストリから取ってこない。-- の後ろは okloom に渡る
  const run = npm(["exec", "--no", "--", "okloom", "--version"], workDir);
  assert.equal(run.status, 0, run.detail);
  assert.equal(run.stdout.trim(), ownVersion, run.detail);

  // 同梱のスタックパック（packs/）も tarball に入り、入れた CLI から読める（M3 #93）
  assert.ok(files.includes("packs/node-typescript.json"), `tarball にパックがない: ${files}`);
  assert.ok(files.includes("packs/python-uv.json"), `tarball にパックがない: ${files}`);
  const project = join(workDir, "project");
  mkdirSync(project);
  writeFileSync(
    join(project, "package.json"),
    JSON.stringify({ name: "p", devDependencies: { typescript: "7.0.2" } }),
  );
  for (const args of [[], ["--confirm"], ["--packs"]]) {
    const init = npm(["exec", "--no", "--", "okloom", "init", "--root", project, ...args], workDir);
    assert.equal(init.status, 0, init.detail);
    if (args[0] === "--packs") assert.match(init.stdout, /パック node-typescript/, init.detail);
  }

  // 本番に触れる道具の一覧も tarball に入り、入れた CLI から読めて判定に使われる（#418）
  assert.ok(files.includes("dist/production-tools.json"), `tarball に一覧がない: ${files}`);
  writeFileSync(
    join(project, "Makefile"),
    "lint:\n\thelm lint chart\ntest:\n\thelm upgrade --install app chart\n",
  );
  for (const args of [["init"], ["add", "-A"], ["commit", "-m", "init"]])
    execFileSync(
      "git",
      ["-c", "user.name=okloom-test", "-c", "user.email=test@example.com", ...args],
      { cwd: project, stdio: "ignore" },
    );
  const commands = npm(
    ["exec", "--no", "--", "okloom", "init", "--root", project, "--commands"],
    workDir,
  );
  assert.equal(commands.status, 0, commands.detail);
  assert.match(commands.stdout, /make lint/, commands.detail);
  assert.match(commands.stdout, /make test.*helm upgrade.*helm template/s, commands.detail);
  assert.doesNotMatch(commands.stdout, /確かめられません/, commands.detail);
});
