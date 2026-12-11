import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { buildArgs, PLUGIN_DIR_ENV, withPluginDirFromEnv } from "./claude.ts";
import {
  describeRunningHarness,
  HARNESS_STAMP_FILE,
  HarnessError,
  harnessDifferences,
  harnessesDirOf,
  prepareHarness,
} from "./harness.ts";

const root = mkdtempSync(join(tmpdir(), "okloom-harness-"));
after(() => rmSync(root, { recursive: true, force: true }));

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function write(dir: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}

// ハーネスのリポジトリ：1 つ目は観察モードに対応する前、2 つ目と 3 つ目は対応したもの
const repo = join(root, "okloom");
mkdirSync(repo);
git(["init", "--quiet", "--initial-branch=main"], repo);
git(["config", "user.name", "okloom-test"], repo);
git(["config", "user.email", "okloom-test@example.invalid"], repo);
git(["config", "commit.gpgsign", "false"], repo);
write(repo, {
  "packages/cli/package.json": `${JSON.stringify({ name: "okloom", version: "0.1.0" })}\n`,
  "packages/cli/src/okloom.ts": "console.log('old');\n",
  "plugin/agents/worker.md": "旧の作業役\n",
  "docs/readme.md": "取り出さない\n",
});
git(["add", "-A"], repo);
git(["commit", "--quiet", "-m", "対応する前"], repo);
const before = git(["rev-parse", "HEAD"], repo);
write(repo, { "packages/cli/src/harness.ts": "export {};\n" });
git(["add", "-A"], repo);
git(["commit", "--quiet", "-m", "対応した"], repo);
const oldCommit = git(["rev-parse", "HEAD"], repo);
git(["tag", "old"], repo);
write(repo, {
  "plugin/agents/worker.md": "新の作業役\n",
  "packages/cli/package.json": `${JSON.stringify({ name: "okloom", version: "0.2.0" })}\n`,
});
git(["add", "-A"], repo);
git(["commit", "--quiet", "-m", "作業役を変える"], repo);
const newCommit = git(["rev-parse", "HEAD"], repo);

test("指定したコミットのハーネスを、git の共通ディレクトリの下の固定の場所に取り出す", () => {
  const h = prepareHarness(repo, "old");
  assert.equal(h.commit, oldCommit);
  assert.equal(h.dir, join(harnessesDirOf(repo), oldCommit));
  assert.equal(h.reused, false);
  assert.equal(h.okloomVersion, "0.1.0");
  assert.equal(h.entry, join(h.dir, "packages", "cli", "src", "okloom.ts"));
  assert.equal(h.pluginDir, join(h.dir, "plugin"));
  assert.equal(readFileSync(join(h.pluginDir, "agents", "worker.md"), "utf8"), "旧の作業役\n");
  // packages/cli と plugin だけを取り出す
  assert.equal(existsSync(join(h.dir, "docs")), false);
  const stamp = JSON.parse(readFileSync(join(h.dir, HARNESS_STAMP_FILE), "utf8"));
  assert.equal(stamp.commit, oldCommit);
  // リポジトリの index・作業ツリー・HEAD には触れない
  assert.equal(git(["status", "--porcelain"], repo), "");
  assert.equal(git(["rev-parse", "HEAD"], repo), newCommit);
  assert.equal(readFileSync(join(repo, "plugin", "agents", "worker.md"), "utf8"), "新の作業役\n");

  // 新旧は別の場所
  const n = prepareHarness(repo, "main");
  assert.equal(n.commit, newCommit);
  assert.notEqual(n.dir, h.dir);
  assert.equal(n.okloomVersion, "0.2.0");
  assert.equal(readFileSync(join(n.pluginDir, "agents", "worker.md"), "utf8"), "新の作業役\n");
});

test("コミットと同じなら使い回し、手で変えられていたら取り出し直す", () => {
  const first = prepareHarness(repo, oldCommit);
  const again = prepareHarness(repo, oldCommit);
  assert.equal(again.reused, true);
  assert.equal(again.dir, first.dir);

  // 中身を変える
  writeFileSync(join(first.pluginDir, "agents", "worker.md"), "書き換えた\n");
  assert.deepEqual(harnessDifferences(repo, first.dir, oldCommit), [
    "中身が変わったファイル: plugin/agents/worker.md",
  ]);
  const fixed = prepareHarness(repo, oldCommit);
  assert.equal(fixed.reused, false);
  assert.equal(readFileSync(join(fixed.pluginDir, "agents", "worker.md"), "utf8"), "旧の作業役\n");

  // ファイルを足す・消す
  writeFileSync(join(fixed.pluginDir, "extra.md"), "足した\n");
  unlinkSync(join(fixed.dir, "packages", "cli", "src", "okloom.ts"));
  assert.deepEqual(harnessDifferences(repo, fixed.dir, oldCommit), [
    "コミットにないファイル: plugin/extra.md",
    "なくなったファイル: packages/cli/src/okloom.ts",
  ]);
  assert.equal(prepareHarness(repo, oldCommit).reused, false);
  assert.equal(existsSync(join(fixed.pluginDir, "extra.md")), false);
});

test("ないコミットと、観察モードに対応する前のコミットは比べられない", () => {
  assert.throws(() => prepareHarness(repo, "no-such-ref"), HarnessError);
  assert.throws(() => prepareHarness(repo, "no-such-ref"), /--harness-repo/);
  assert.throws(() => prepareHarness(repo, before), /観察モードに対応する前のコミットです/);
});

test("動いているハーネス：取り出した場所なら目印のコミット、OKLOOM_PLUGIN_DIR を記録する", () => {
  const h = prepareHarness(repo, "old");
  const running = describeRunningHarness(
    { [PLUGIN_DIR_ENV]: h.pluginDir },
    join(h.dir, "packages", "cli"),
  );
  assert.deepEqual(running, {
    okloomVersion: "0.1.0",
    commit: oldCommit,
    dirty: false,
    source: "snapshot",
    pluginDir: h.pluginDir,
  });
});

test("動いているハーネス：Okloom のチェックアウトなら HEAD と、CLI かプラグインにコミットしていない変更があるか", () => {
  const packageDir = join(repo, "packages", "cli");
  assert.deepEqual(describeRunningHarness({}, packageDir), {
    okloomVersion: "0.2.0",
    commit: newCommit,
    dirty: false,
    source: "checkout",
    pluginDir: null,
  });
  // CLI とプラグインの外の変更は数えない
  writeFileSync(join(repo, "docs", "readme.md"), "変えた\n");
  assert.equal(describeRunningHarness({}, packageDir).dirty, false);
  writeFileSync(join(repo, "plugin", "agents", "worker.md"), "変えた\n");
  assert.equal(describeRunningHarness({}, packageDir).dirty, true);
  git(["checkout", "--", "."], repo);
});

/** Windows の 8.3 形式の短い名前（作れない環境では null） */
function shortPathOf(path: string): string | null {
  const result = spawnSync("cmd", ["/d", "/s", "/c", `"for %I in ("${path}") do @echo %~sI"`], {
    encoding: "utf8",
    windowsVerbatimArguments: true,
  });
  const short = result.status === 0 ? result.stdout.trim() : "";
  return short !== "" && existsSync(short) && short.toLowerCase() !== path.toLowerCase()
    ? short
    : null;
}

test("動いているハーネス：Windows の 8.3 形式の短い名前で動いていても、チェックアウトと見分ける", {
  skip: process.platform !== "win32",
}, (t) => {
  // CI の一時ディレクトリは C:\Users\RUNNER~1\... のような短い名前で、git は長い名前で返す
  const dir = join(root, "long-directory-name-for-8dot3");
  mkdirSync(dir);
  const short = shortPathOf(dir);
  if (short === null) {
    t.skip("8.3 形式の名前を作れないボリューム");
    return;
  }
  const clone = join(dir, "okloom");
  git(["clone", "--quiet", repo, clone], root);
  const running = describeRunningHarness({}, join(short, "okloom", "packages", "cli"));
  assert.equal(running.source, "checkout");
  assert.equal(running.commit, newCommit);
});

test("動いているハーネス：Okloom のリポジトリの中でなければ、コミットはわからない", () => {
  const elsewhere = join(root, "node_modules", "okloom");
  write(elsewhere, { "package.json": `${JSON.stringify({ name: "okloom", version: "9.9.9" })}\n` });
  assert.deepEqual(describeRunningHarness({}, elsewhere), {
    okloomVersion: "9.9.9",
    commit: "unknown",
    dirty: false,
    source: "unknown",
    pluginDir: null,
  });
});

test("OKLOOM_PLUGIN_DIR があれば、その起動だけ --plugin-dir で読ませる（pluginDirs の指定が先）", () => {
  const base = { cwd: ".", prompt: "p", timeoutMs: 1 };
  assert.deepEqual(
    buildArgs(withPluginDirFromEnv({ ...base, env: { [PLUGIN_DIR_ENV]: "/h/plugin" } })).slice(-2),
    ["--plugin-dir", "/h/plugin"],
  );
  assert.equal(
    buildArgs(withPluginDirFromEnv({ ...base, env: {} })).includes("--plugin-dir"),
    false,
  );
  assert.deepEqual(
    buildArgs(
      withPluginDirFromEnv({ ...base, env: { [PLUGIN_DIR_ENV]: "/h/plugin" }, pluginDirs: ["/x"] }),
    ).slice(-2),
    ["--plugin-dir", "/x"],
  );
});
