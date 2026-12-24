import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { deflateSync } from "node:zlib";
import { judgedNumstat, judgedPatch, looksLikeText, verifyCommits } from "./commit-view.ts";
import { GitObjectError } from "./git.ts";

const dir = mkdtempSync(join(tmpdir(), "okloom-view-"));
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

type Files = Readonly<Record<string, string | Buffer>>;
let count = 0;
/** before と after の 2 つのコミットのあるリポジトリ */
function setup(before: Files, after: Files): { repo: string; base: string; head: string } {
  const repo = join(dir, String(++count));
  mkdirSync(repo);
  git(repo, "init", "--quiet", "--initial-branch=main");
  git(repo, "config", "core.autocrlf", "false");
  const commit = (files: Files): string => {
    for (const [path, data] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), data);
    }
    git(repo, "add", "-A");
    git(repo, "commit", "--quiet", "-m", "x");
    return git(repo, "rev-parse", "HEAD");
  };
  return { repo, base: commit(before), head: commit(after) };
}

const numstat = (at: ReturnType<typeof setup>): string[] =>
  judgedNumstat(at.repo, at.base, at.head).split("\0").filter(Boolean);
/** ほとんどが文字にならないもの */
const BINARY = Buffer.from(Array.from({ length: 3000 }, (_, i) => (i * 151 + 128) % 256));

test("行の数は、head で足した属性に左右されず、ベースの属性には従う", () => {
  assert.deepEqual(
    numstat(setup({ "a.txt": "1\n" }, { ".gitattributes": "* -diff\n", "a.txt": "1\n2\n3\n" })),
    ["1\t0\t.gitattributes", "2\t0\ta.txt"],
  );
  const generated = { ".gitattributes": "gen/** -diff\n", "gen/x.txt": "1\n" };
  assert.deepEqual(numstat(setup(generated, { "gen/x.txt": "2\n", "a.txt": "1\n" })), [
    "1\t0\ta.txt",
    "-\t-\tgen/x.txt",
  ]);
});

test("HEAD などの名前は、利用者のチェックアウトではなく、渡した worktree のものを使う", () => {
  const at = setup({ "a.txt": "1\n" }, { "a.txt": "2\n" });
  const worktree = join(at.repo, "..", "linked");
  git(at.repo, "worktree", "add", "--quiet", "--detach", worktree, at.base);
  writeFileSync(join(worktree, "b.txt"), "b\n");
  git(worktree, "add", "-A");
  git(worktree, "commit", "--quiet", "-m", "b");
  assert.equal(judgedNumstat(worktree, at.base, "HEAD"), "1\t0\tb.txt\0");
  assert.match(judgedPatch(worktree, at.base, "HEAD").patch, /\+b/);
});

test("行の数は、利用者の設定の属性のファイルに左右されない", () => {
  const at = setup({ "a.txt": "1\n" }, { "a.txt": "2\n" });
  writeFileSync(join(at.repo, "..", "user-attributes"), "* -diff\n");
  git(at.repo, "config", "core.attributesFile", join(at.repo, "..", "user-attributes"));
  assert.deepEqual(numstat(at), ["1\t1\ta.txt"]);
});

test("NUL があっても、ほとんどが文字のファイルは、行を数えて差分を見せる。本物のバイナリは数えない", () => {
  const at = setup(
    { "a b.txt": "1\n", "image.bin": BINARY },
    { "a b.txt": "1\n\0\n見える行\n", "image.bin": Buffer.concat([BINARY, BINARY]) },
  );
  assert.deepEqual(numstat(at), ["2\t0\ta b.txt", "-\t-\timage.bin"]);
  const { patch, stat } = judgedPatch(at.repo, at.base, at.head);
  assert.match(patch, /\+見える行/);
  assert.match(patch, /Binary files a\/image\.bin and b\/image\.bin differ/);
  assert.match(stat, /a b\.txt +\| +2 \+\+/);
});

test("文字かどうかを、読めない文字の割合で決める", () => {
  assert.equal(looksLikeText(Buffer.from("const a = 1;\0\n")), true);
  assert.equal(looksLikeText(Buffer.from("日本語の文\n")), true);
  assert.equal(looksLikeText(BINARY), false);
  assert.equal(looksLikeText(Buffer.alloc(100)), false);
});

test("ディレクトリと変わったファイルの中身が、ID と合うことを確かめる", () => {
  const files = { "app/a.txt": "1\n", "same/b.txt": "b\n" };
  const ok = setup(files, { "app/a.txt": "2\n" });
  verifyCommits(ok.repo, ok.base, ok.head);
  for (const [name, type] of [
    ["HEAD:app/a.txt", "blob"],
    ["HEAD~1:app/a.txt", "blob"],
    ["HEAD:app", "tree"],
    ["HEAD:same", "tree"],
  ] as const) {
    const at = setup(files, { "app/a.txt": "2\n" });
    const id = git(at.repo, "rev-parse", name);
    const file = join(at.repo, ".git", "objects", id.slice(0, 2), id.slice(2));
    rmSync(file, { force: true });
    const data = type === "blob" ? "3\n" : "";
    writeFileSync(file, deflateSync(`${type} ${data.length}\0${data}`));
    assert.throws(() => verifyCommits(at.repo, at.base, at.head), GitObjectError, name);
  }
});
