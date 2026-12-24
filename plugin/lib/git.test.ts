import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import {
  contentStatus,
  execGit,
  GitObjectError,
  gitInvocation,
  listDirsAtCommit,
  readAtCommit,
  readFileAtCommit,
  readObjects,
  spawnGit,
} from "./git.ts";

const dir = mkdtempSync(join(tmpdir(), "okloom-git-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync(
    "git",
    ["-c", "user.name=okloom-test", "-c", "user.email=okloom-test@example.invalid", ...args],
    { cwd, encoding: "utf8" },
  );
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

let count = 0;
/** ディレクトリ app とその中のファイルのあるリポジトリ */
function setup(...init: string[]): string {
  const repo = join(dir, String(++count));
  mkdirSync(join(repo, "app", "deep"), { recursive: true });
  git(repo, "init", "--quiet", "--initial-branch=main", ...init);
  git(repo, "config", "core.autocrlf", "false");
  writeFileSync(join(repo, "app", "a.txt"), "本物\n");
  writeFileSync(join(repo, "app", "deep", "b.txt"), "b\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "初期");
  return repo;
}

/** 緩いオブジェクトのファイルを、ほかの中身に替える */
function overwrite(repo: string, id: string, type: string, data: Buffer): void {
  const file = join(repo, ".git", "objects", id.slice(0, 2), id.slice(2));
  assert.ok(existsSync(file));
  rmSync(file, { force: true });
  writeFileSync(file, deflateSync(Buffer.concat([Buffer.from(`${type} ${data.length}\0`), data])));
}

test("コミットの中のファイルとディレクトリを読む。ないものは null と空", () => {
  for (const format of ["sha1", "sha256"]) {
    const cwd = setup(`--object-format=${format}`);
    assert.equal(readFileAtCommit("HEAD", "app/a.txt", { cwd }), "本物\n");
    assert.equal(readFileAtCommit("HEAD", "app/deep/b.txt", { cwd }), "b\n");
    assert.equal(readFileAtCommit("HEAD", "app/none.txt", { cwd }), null);
    assert.equal(readFileAtCommit("HEAD", "none/a.txt", { cwd }), null);
    assert.equal(readFileAtCommit("HEAD", "app/a.txt/x", { cwd }), null);
    assert.equal(readFileAtCommit("HEAD", "app", { cwd }), null);
    assert.deepEqual(listDirsAtCommit("HEAD", "app", { cwd }), ["deep"]);
    assert.deepEqual(listDirsAtCommit("HEAD", "", { cwd }), ["app"]);
    assert.deepEqual(listDirsAtCommit("HEAD", "none", { cwd }), []);
    assert.deepEqual(readObjects(["HEAD:none"], { cwd }), [null]);
    assert.throws(() => readAtCommit("none", ["app"], { cwd }), GitObjectError);
  }
});

test("オブジェクトの置き換えがあっても、コミットの ID が指す中身を読む", () => {
  const cwd = setup();
  writeFileSync(join(cwd, "other.txt"), "別\n");
  const other = git(cwd, "hash-object", "-w", "other.txt");
  git(cwd, "replace", git(cwd, "rev-parse", "HEAD:app/a.txt"), other);
  assert.equal(git(cwd, "show", "HEAD:app/a.txt"), "別");
  assert.equal(readFileAtCommit("HEAD", "app/a.txt", { cwd }), "本物\n");
  assert.equal(execGit(["show", "HEAD:app/a.txt"], { cwd }), "本物\n");
});

test("中身のハッシュが ID と合わないオブジェクトは、使わずに例外にする", () => {
  for (const name of ["HEAD:app/a.txt", "HEAD:app", "HEAD^{tree}"]) {
    const cwd = setup();
    const id = git(cwd, "rev-parse", name);
    const isBlob = name.endsWith(".txt");
    // ディレクトリは、同じ形の別のもの（deep だけを指す）に替える
    const data = isBlob
      ? Buffer.from("別\n")
      : (readObjects(["HEAD:app/deep"], { cwd })[0]?.data ?? Buffer.alloc(0));
    overwrite(cwd, id, isBlob ? "blob" : "tree", data);
    assert.throws(() => readFileAtCommit("HEAD", "app/a.txt", { cwd }), GitObjectError, name);
  }
});

test("リポジトリの hook・fsmonitor・外の差分の道具・textconv を動かさない", () => {
  const cwd = setup();
  const mark = join(dir, `ran-${count}.txt`).replaceAll("\\", "/");
  const tool = join(cwd, "tool.sh").replaceAll("\\", "/");
  writeFileSync(tool, `#!/bin/sh\necho ran >> '${mark}'\n`, { mode: 0o755 });
  mkdirSync(join(cwd, "hooks"));
  for (const name of ["post-checkout", "pre-commit"]) {
    copyFileSync(tool, join(cwd, "hooks", name));
  }
  writeFileSync(join(cwd, ".gitattributes"), "*.txt diff=x\n");
  for (const [key, value] of [
    ["core.hooksPath", "hooks"],
    ["core.fsmonitor", tool],
    ["diff.external", tool],
    ["diff.x.textconv", tool],
  ] as const) {
    git(cwd, "config", key, value);
  }
  writeFileSync(join(cwd, "app", "a.txt"), "変えた\n");
  assert.match(execGit(["diff"], { cwd }), /\+変えた/);
  assert.match(execGit(["status", "--porcelain"], { cwd }), /app\/a\.txt/);
  execGit(["checkout", "--quiet", "-b", "other"], { cwd });
  assert.equal(existsSync(mark), false, existsSync(mark) ? readFileSync(mark, "utf8") : "");
});

test("受け継いだ環境変数が、ほかのリポジトリや index を指していても使わない", () => {
  const cwd = setup();
  const other = setup();
  writeFileSync(join(other, "app", "a.txt"), "別\n");
  git(other, "commit", "--quiet", "-am", "別");
  const env = {
    ...process.env,
    GIT_DIR: join(other, ".git"),
    GIT_INDEX_FILE: join(other, ".git", "index"),
    GIT_OBJECT_DIRECTORY: join(other, ".git", "objects"),
  };
  // 呼ぶ側が自分で足したものは、黙って捨てずに断る
  assert.throws(() => readFileAtCommit("HEAD", "app/a.txt", { cwd, env }), /GIT_DIR を環境変数/);
  const before = { ...process.env };
  try {
    Object.assign(process.env, env);
    assert.equal(readFileAtCommit("HEAD", "app/a.txt", { cwd }), "本物\n");
    assert.equal(readFileAtCommit("HEAD", "app/a.txt", { cwd, env: { ...env } }), "本物\n");
  } finally {
    for (const name of ["GIT_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY"]) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
  }
  const call = gitInvocation(["status"], env);
  assert.equal(call.env.GIT_DIR, undefined);
  assert.equal(call.env.GIT_NO_REPLACE_OBJECTS, "1");
});

test("コミットの中身と作業ツリーの違いを、index の印に関係なく見つける", () => {
  for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
    const cwd = setup();
    assert.deepEqual(contentStatus(cwd, "HEAD"), []);
    git(cwd, "update-index", flag, "app/a.txt");
    writeFileSync(join(cwd, "app", "a.txt"), "変えた\n");
    writeFileSync(join(cwd, "new.txt"), "新しい\n");
    assert.equal(git(cwd, "status", "--porcelain", "-uno"), "");
    assert.deepEqual(contentStatus(cwd, "HEAD"), [" M app/a.txt", "?? new.txt"], flag);
    // 利用者の index は変えない
    assert.match(git(cwd, "ls-files", "-v", "app/a.txt"), /^(?:h|S) /);
  }
});

test("動かすディレクトリに置いた git ではなく、PATH の git を動かす", {
  skip: process.platform === "win32" ? false : "動かすディレクトリから探すのは Windows だけ",
}, () => {
  const cwd = setup();
  // node を git.exe の名前で置く。動けば、git の引数を知らずに失敗する
  const fake = join(cwd, "git.exe");
  try {
    linkSync(process.execPath, fake);
  } catch {
    copyFileSync(process.execPath, fake);
  }
  assert.equal(spawnGit(["rev-parse", "--is-inside-work-tree"], { cwd }).stdout.trim(), "true");

  // git のほかのプログラムも、CLI と hook の入り口で呼ぶ searchProgramsInPathOnly の後は、PATH からだけ探す。
  // プロジェクトのコマンドには、その印を渡さない
  const program = join(cwd, "only-here.exe");
  linkSync(fake, program);
  const code = `
import { spawnSync } from "node:child_process";
import { searchProgramsInPathOnly, withoutSearchMark } from ${JSON.stringify(new URL("./git.ts", import.meta.url).href)};
const run = () => spawnSync("only-here", ["--version"], { cwd: ${JSON.stringify(cwd)} }).error?.code ?? "ran";
const before = run();
searchProgramsInPathOnly();
const inherited = Object.keys(withoutSearchMark(process.env)).some((k) => /NoDefaultCurrentDirectory/i.test(k));
console.log(before, run(), inherited);`;
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^NoDefaultCurrentDirectoryInExePath$/i.test(name),
    ),
  );
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    cwd: fileURLToPath(new URL(".", import.meta.url)),
    encoding: "utf8",
    env,
  });
  assert.equal(result.stdout.trim(), "ran ENOENT false", result.stderr);
});
