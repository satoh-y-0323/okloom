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
  statSync,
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
  parseTree,
  readAtCommit,
  readFileAtCommit,
  readObjects,
  spawnGit,
  withoutSearchMark,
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

test("コミットの中で改行の形がそろっていないファイルは、取り出したままなら違いに数えない", () => {
  const cwd = setup();
  git(cwd, "config", "core.autocrlf", "false");
  writeFileSync(join(cwd, "crlf.txt"), "1\r\n2\r\n");
  git(cwd, "add", "-A");
  git(cwd, "commit", "--quiet", "-m", "CRLF のまま");
  writeFileSync(join(cwd, ".gitattributes"), "*.txt text\n");
  git(cwd, "add", ".gitattributes");
  git(cwd, "commit", "--quiet", "-m", "属性");
  assert.deepEqual(contentStatus(cwd, "HEAD"), []);
  // 利用者のチェックアウトの下のディレクトリからでも同じ
  assert.deepEqual(contentStatus(join(cwd, "app"), "HEAD"), []);
  writeFileSync(join(cwd, "crlf.txt"), "1\r\n3\r\n");
  assert.deepEqual(contentStatus(cwd, "HEAD"), [" M crlf.txt"]);
});

test("ident の属性のあるファイルは、$Id$ の中も比べる", () => {
  const cwd = setup();
  writeFileSync(join(cwd, ".gitattributes"), "app/*.c ident\n");
  writeFileSync(join(cwd, "app", "id.c"), "// $Id$\n");
  git(cwd, "add", "-A");
  git(cwd, "commit", "--quiet", "-m", "ident");
  const file = join(cwd, "app", "id.c");
  const strict = () => contentStatus(cwd, "HEAD", undefined, undefined, undefined, true);
  // 作業役がコミットしたままの形は、未コミットに数えない
  assert.deepEqual(contentStatus(cwd, "HEAD"), []);
  assert.deepEqual(strict(), [" M app/id.c"]);
  rmSync(file);
  git(cwd, "checkout", "--", "app/id.c");
  assert.match(readFileSync(file, "utf8"), /\$Id: [0-9a-f]{40} \$/);
  assert.deepEqual(strict(), []);
  writeFileSync(file, "// $Id: 書き換え $\n");
  assert.deepEqual(strict(), [" M app/id.c"]);
  // 未コミットの確かめでは、git の status と同じく $Id: … $ の中を数えない。外の違いは数える
  assert.deepEqual(contentStatus(cwd, "HEAD"), []);
  writeFileSync(file, "// $Id: 書き換え $ 2\n");
  assert.deepEqual(contentStatus(join(cwd, "app"), "HEAD"), [" M app/id.c"]);
});

test("中身のある $Id: … $ のあるファイルを直しても足しても、コミットした後は未コミットに数えない（#446）", () => {
  const cwd = setup();
  const file = (name: string) => join(cwd, "app", name);
  // ほかの版管理の形の $Id: … $ を、ident の属性より前にコミットしたファイル
  writeFileSync(file("old.c"), "// $Id: old.c,v 1.2 2001/02/03 someone Exp $\nint a;\n");
  git(cwd, "add", "-A");
  git(cwd, "commit", "--quiet", "-m", "前");
  writeFileSync(join(cwd, ".gitattributes"), "app/*.c ident\n");
  git(cwd, "add", ".gitattributes");
  git(cwd, "commit", "--quiet", "-m", "ident");
  writeFileSync(file("old.c"), readFileSync(file("old.c"), "utf8").replace("int a", "int b"));
  writeFileSync(file("new.c"), "// $Id: new.c,v 1.1 2001/02/03 someone Exp $\n");
  assert.deepEqual(contentStatus(cwd, "HEAD").sort(), [" M app/old.c", "?? app/new.c"]);
  git(cwd, "add", "-A");
  git(cwd, "commit", "--quiet", "-m", "変更");
  assert.equal(git(cwd, "status", "--porcelain"), "");
  assert.deepEqual(contentStatus(cwd, "HEAD"), []);
});

test("grafts の案内を出さず、hook の置き場所はどの OS でもファイルを置けない所にする", () => {
  const cwd = setup();
  const result = spawnGit(["log", "-1", "--format=%s"], { cwd });
  assert.equal(result.stderr, "");
  const setting = gitInvocation(["status"]).args.find((arg) => arg.startsWith("core.hooksPath="));
  const place = setting?.slice("core.hooksPath=".length) ?? "";
  assert.equal(statSync(place).isDirectory(), false);
  assert.throws(() => writeFileSync(join(place, "post-checkout"), "x"));
});

test("UTF-8 でない名前も、別々の名前として見分ける", () => {
  const oid = Buffer.alloc(20, 1);
  const entry = (name: number[]) =>
    Buffer.concat([Buffer.from("100644 "), Buffer.from(name), Buffer.from([0]), oid]);
  const names = parseTree(Buffer.concat([entry([0xe9]), entry([0xe8])]), 20).map((e) => e.name);
  assert.equal(new Set(names).size, 2);
  const cwd = setup();
  mkdirSync(join(cwd, "app", "日本語"));
  writeFileSync(join(cwd, "app", "日本語", "名前.txt"), "x\n");
  git(cwd, "add", "-A");
  git(cwd, "commit", "--quiet", "-m", "x");
  assert.equal(readFileAtCommit("HEAD", "app/日本語/名前.txt", { cwd }), "x\n");
  assert.ok(listDirsAtCommit("HEAD", "app", { cwd }).includes("日本語"));
});

test("Okloom が足したプログラムの探し方の印は、Okloom の中から動かした Okloom でも除く", () => {
  const added = { NoDefaultCurrentDirectoryInExePath: "1", OKLOOM_SEARCH_PATH_ONLY: "1", A: "a" };
  assert.deepEqual(withoutSearchMark(added), { A: "a" });
  // 利用者が自分で付けた印は残す
  const own = { NoDefaultCurrentDirectoryInExePath: "1", A: "a" };
  assert.deepEqual(withoutSearchMark(own), own);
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
      ([name]) => !/^(?:NoDefaultCurrentDirectoryInExePath|OKLOOM_SEARCH_PATH_ONLY)$/i.test(name),
    ),
  );
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    cwd: fileURLToPath(new URL(".", import.meta.url)),
    encoding: "utf8",
    env,
  });
  assert.equal(result.stdout.trim(), "ran ENOENT false", result.stderr);
});
