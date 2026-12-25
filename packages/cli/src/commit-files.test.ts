import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { CommitFilesError, commitFilesOn } from "./commit-files.ts";

const base = realpathSync.native(mkdtempSync(join(tmpdir(), "okloom-commit-files-")));
after(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }));

function repo(name: string): {
  readonly dir: string;
  readonly git: (...args: string[]) => string;
  readonly head: string;
} {
  const dir = join(base, name);
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", dir]);
  const git = (...args: string[]): string =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git("config", "user.name", "tester");
  git("config", "user.email", "tester@example.invalid");
  git("config", "core.autocrlf", "false");
  writeFileSync(join(dir, "app.txt"), "app\n");
  writeFileSync(join(dir, "record.json"), "{}\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "base");
  return { dir, git, head: git("rev-parse", "HEAD") };
}

test("決めたファイルだけを、決めたコミットの上に載せる", () => {
  const { dir, git, head } = repo("only");
  // 使っている index にほかの変更が入っていても、混ざらない
  writeFileSync(join(dir, "app.txt"), "changed\n");
  git("add", "app.txt");
  const commit = commitFilesOn({
    worktree: dir,
    branch: "main",
    parent: head,
    files: [
      { path: "record.json", content: Buffer.from('{"a":1}\n') },
      { path: "docs/証拠 1.png", content: Buffer.from([0, 255, 10]) },
    ],
    message: "記録\n\n本文\n",
    identity: { name: "okloom", email: "okloom@example.invalid" },
  });
  assert.equal(git("rev-parse", "main"), commit);
  assert.equal(git("rev-parse", `${commit}^`), head);
  assert.deepEqual(git("diff", "--name-only", "-z", head, commit).split("\0").filter(Boolean), [
    "docs/証拠 1.png",
    "record.json",
  ]);
  assert.equal(git("show", `${commit}:app.txt`), "app");
  assert.equal(git("cat-file", "-s", `${commit}:docs/証拠 1.png`), "3");
  assert.equal(
    git("log", "-1", "--format=%an <%ae>|%s|%b"),
    "okloom <okloom@example.invalid>|記録|本文",
  );
  // 使っている index には、載せた分だけが入り、前からの変更は残る
  assert.equal(git("diff", "--cached", "--name-only"), "app.txt");
});

test("中身が親と同じなら、コミットを作らない", () => {
  const { dir, git, head } = repo("same");
  const files = [{ path: "record.json", content: Buffer.from("{}\n") }];
  assert.equal(
    commitFilesOn({ worktree: dir, branch: "main", parent: head, files, message: "x" }),
    head,
  );
  assert.equal(git("rev-parse", "HEAD"), head);
});

test("ブランチが決めたコミットを指していなければ、進めない", () => {
  const { dir, git, head } = repo("moved");
  git("commit", "--quiet", "--allow-empty", "-m", "後から");
  const moved = git("rev-parse", "HEAD");
  const files = [{ path: "record.json", content: Buffer.from("[]\n") }];
  assert.throws(
    () => commitFilesOn({ worktree: dir, branch: "main", parent: head, files, message: "x" }),
    CommitFilesError,
  );
  assert.equal(git("rev-parse", "HEAD"), moved);
});

test("署名の設定（commit.gpgSign）と、前からの実行できる印は、git commit と同じく引き継ぐ", () => {
  const { dir, git, head } = repo("signed");
  git("update-index", "--chmod=+x", "record.json");
  git("commit", "--quiet", "-m", "実行できる");
  const parent = git("rev-parse", "HEAD");
  const signer = join(base, "signer.sh");
  writeFileSync(
    signer,
    '#!/bin/sh\ncat >/dev/null\necho "[GNUPG:] SIG_CREATED " >&2\necho "-----BEGIN PGP SIGNATURE-----"\necho test\necho "-----END PGP SIGNATURE-----"\n',
    { mode: 0o755 },
  );
  git("config", "gpg.program", signer.replaceAll("\\", "/"));
  const next = (parentId: string, n: number): string =>
    commitFilesOn({
      worktree: dir,
      branch: "main",
      parent: parentId,
      files: [{ path: "record.json", content: Buffer.from(`{"a":${n}}\n`) }],
      message: "記録\n",
    });
  const plain = next(parent, 1);
  assert.doesNotMatch(git("cat-file", "commit", plain), /gpgsig/);
  git("config", "commit.gpgSign", "true");
  const signed = next(plain, 2);
  assert.match(git("cat-file", "commit", signed), /gpgsig -----BEGIN PGP SIGNATURE-----/);
  assert.match(git("cat-file", "commit", signed), /^author tester <tester@example\.invalid>/m);
  assert.match(git("ls-tree", signed, "record.json"), /^100755 /);
  assert.equal(git("rev-parse", "main"), signed);
  assert.notEqual(head, signed);
});

test("進めるのは決めたブランチだけで、ほかのブランチを取り出していれば何も進めない", () => {
  const { dir, git, head } = repo("other");
  git("branch", "mine");
  git("symbolic-ref", "HEAD", "refs/heads/mine");
  for (const content of ["[]\n", "{}\n"]) {
    const files = [{ path: "record.json", content: Buffer.from(content) }];
    assert.throws(
      () => commitFilesOn({ worktree: dir, branch: "main", parent: head, files, message: "x" }),
      CommitFilesError,
    );
  }
  assert.equal(git("rev-parse", "mine"), head);
  assert.equal(git("rev-parse", "main"), head);
});

test("git の設定で中身が変わるなら、改行と Git LFS のポインターのほかは、コミットしない", () => {
  const { dir, git, head } = repo("filters");
  const commit = (path: string, content: string, parent = head): string =>
    commitFilesOn({
      worktree: dir,
      branch: "main",
      parent,
      files: [{ path, content: Buffer.from(content) }],
      message: "x",
    });
  writeFileSync(join(dir, ".gitattributes"), "*.json working-tree-encoding=UTF-16LE\n*.txt text\n");
  assert.throws(() => commit("record.json", '{"a":1}\n'), CommitFilesError);
  assert.equal(git("rev-parse", "main"), head);
  const id = commit("lines.txt", "a\r\nb\r\n");
  assert.equal(git("cat-file", "-s", `${id}:lines.txt`), "4");
});
