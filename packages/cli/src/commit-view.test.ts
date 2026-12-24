import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { deflateSync } from "node:zlib";
import {
  commitIdOf,
  judgedNameStatus,
  judgedNumstat,
  judgedPatch,
  looksLikeText,
  openJudgedRepo,
  verifyCommits,
} from "./commit-view.ts";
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
function setup(
  before: Files,
  after: Files,
  format = "sha1",
): { repo: string; base: string; head: string } {
  const repo = join(dir, String(++count));
  mkdirSync(repo);
  git(repo, "init", "--quiet", "--initial-branch=main", `--object-format=${format}`);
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

const noSha256 = (): string | false => {
  const probe = spawnSync("git", ["init", "--quiet", "--bare", "--object-format=sha256", "p"], {
    cwd: dir,
  });
  return probe.status === 0 ? false : "この git は SHA-256 に対応していない";
};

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
  const head = commitIdOf(worktree, "HEAD");
  assert.equal(judgedNumstat(worktree, at.base, head), "1\t0\tb.txt\0");
  assert.match(judgedPatch(worktree, at.base, head).patch, /\+b/);
  for (const name of ["HEAD", "main", head.slice(0, 12), "--all"]) {
    for (const judge of [verifyCommits, judgedNumstat, judgedPatch, judgedNameStatus]) {
      assert.throws(() => judge(worktree, at.base, name), GitObjectError, name);
    }
  }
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

test("文字として扱うファイルが多くても、名前に特別な文字があっても、1 回の git で差分を出す", () => {
  const text = (n: number) => Buffer.from(`\ufeffline of text ${n}\n`, "utf16le");
  const names = [
    ...Array.from({ length: 600 }, (_, i) => `${"長い名前".repeat(8)}/${i}.txt`),
    "a[1]b.txt",
    "#x.txt",
    "!y.txt",
    " z .txt",
    ...(process.platform === "win32" ? [] : ['q"\\*?.txt', "tab\there.txt"]),
  ];
  const at = setup({ "x.txt": "1\n" }, Object.fromEntries(names.map((name, i) => [name, text(i)])));
  const lines = numstat(at);
  assert.equal(lines.length, names.length);
  assert.deepEqual(
    lines.filter((line) => line.startsWith("-")),
    [],
  );
});

test("SHA-256 のリポジトリでも同じに見る", { skip: noSha256() }, () => {
  const at = setup({ "a.txt": "1\n" }, { "a.txt": "1\n2\n" }, "sha256");
  assert.equal(at.head.length, 64);
  assert.deepEqual(numstat(at), ["1\t0\ta.txt"]);
});

test("差分を出す間に clone のオブジェクトが変わっても、確かめた中身で出す", () => {
  const at = setup({ "a.txt": "1\n" }, { "a.txt": "1\n2\n", "b.txt": "b\n" });
  const repo = openJudgedRepo(at.repo, at.base, at.head);
  try {
    rmSync(join(at.repo, ".git", "objects"), { recursive: true, force: true });
    assert.equal(
      repo.git(["diff", "--numstat", "-z", at.base, at.head]),
      "1\t0\ta.txt\x001\t0\tb.txt\0",
    );
    assert.equal(repo.git(["show", `${at.head}:a.txt`]), "1\n2\n");
  } finally {
    repo.close();
  }
});

test("差分の要約は、変わったパスと種類を挙げる", () => {
  const at = setup({ "a.txt": "1\n" }, { "a.txt": "2\n", "b.txt": "b\n" });
  assert.equal(judgedNameStatus(at.repo, at.base, at.head), "M\0a.txt\0A\0b.txt\0");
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
