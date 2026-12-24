import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { LINK_KINDS, type LinkKind, linkTarget, makeOutside } from "./testing/outside-link.ts";
import {
  assertNoLinkedDirs,
  dropLinks,
  removeCreatedPath,
  WorktreeLinksError,
} from "./worktree-links.ts";

const dir = mkdtempSync(join(tmpdir(), "okloom-links-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

let count = 0;
function setup(kind: LinkKind = "plain") {
  const root = join(dir, String(++count));
  const repo = join(root, "repo");
  mkdirSync(join(repo, "app", "src"), { recursive: true });
  git(repo, "init", "--quiet", "--initial-branch=main");
  git(repo, "config", "user.name", "okloom-test");
  git(repo, "config", "user.email", "okloom-test@example.invalid");
  git(repo, "config", "core.autocrlf", "false");
  writeFileSync(join(repo, "app", "src", "a.txt"), "a\n");
  writeFileSync(join(repo, "b.txt"), "b\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "初期");
  const outside = makeOutside(join(root, "outside"), { "a.txt": "外\n", "keep.txt": "外\n" }, kind);
  const link = (path: string): void => {
    rmSync(join(repo, path), { recursive: true, force: true });
    symlinkSync(outside.target, join(repo, path), "junction");
  };
  const restore = (): string[] => {
    const dropped = dropLinks(repo);
    git(repo, "reset", "--hard", "--quiet", "HEAD");
    git(repo, "clean", "-fdq");
    return dropped;
  };
  return { repo, outside, link, restore };
}

test("dropLinks：管理しているディレクトリとファイルにあるリンクを外し、git で元に戻せる。外の中身は変わらない", () => {
  for (const path of ["app", "app/src", "b.txt"]) {
    const { repo, outside, link, restore } = setup();
    link(path);
    link("untracked");
    assert.deepEqual(restore(), [path]);
    assert.equal(readFileSync(join(repo, "app", "src", "a.txt"), "utf8"), "a\n");
    assert.equal(readFileSync(join(repo, "b.txt"), "utf8"), "b\n");
    assert.equal(git(repo, "status", "--porcelain"), "");
    assert.ok(!existsSync(join(repo, "untracked")));
    outside.assertKept(path);
  }
  assert.deepEqual(setup().restore(), []);
});

test("git がリンクとして管理しているものは、別のリンクに替わっていても元のリンクに戻る", (t) => {
  const { repo, outside, link, restore } = setup();
  try {
    symlinkSync("app/src", join(repo, "alias"), "dir");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    return t.skip("この機械では、シンボリックリンクを作る権限がない");
  }
  git(repo, "config", "core.symlinks", "true");
  git(repo, "add", "alias");
  git(repo, "commit", "--quiet", "-m", "リンク");
  assert.match(git(repo, "ls-files", "--stage", "alias"), /^120000 /);
  assertNoLinkedDirs(repo, ["HEAD"]);
  const original = readlinkSync(join(repo, "alias"));
  restore();
  assert.equal(readlinkSync(join(repo, "alias")), original);
  link("alias");
  restore();
  assert.ok(lstatSync(join(repo, "alias")).isSymbolicLink());
  assert.equal(readlinkSync(join(repo, "alias")), original);
  assert.equal(git(repo, "status", "--porcelain"), "");
  outside.assertKept();
  // リンクからディレクトリに変わるコミットも、git に任せる
  const linked = git(repo, "rev-parse", "HEAD");
  rmSync(join(repo, "alias"), { recursive: true });
  mkdirSync(join(repo, "alias"));
  writeFileSync(join(repo, "alias", "c.txt"), "c\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "ディレクトリ");
  const directory = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "--quiet", "--detach", linked);
  assertNoLinkedDirs(repo, [directory]);
});

test("assertNoLinkedDirs：いまか、取り出すコミットで管理しているディレクトリがリンクなら投げ、リンクは残す", () => {
  const { repo, outside, link } = setup();
  const base = git(repo, "rev-parse", "HEAD");
  mkdirSync(join(repo, "later"));
  writeFileSync(join(repo, "later", "c.txt"), "c\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "足す");
  const next = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "--quiet", "--detach", base);
  assertNoLinkedDirs(repo, [base, next]);
  link("later");
  assertNoLinkedDirs(repo, [base]);
  assert.throws(() => assertNoLinkedDirs(repo, [next]), /リンクに替わっている.*later/);
  link("app/src");
  assert.throws(() => assertNoLinkedDirs(repo, [base]), /リンクに替わっている.*app\/src/);
  assert.ok(lstatSync(join(repo, "app", "src")).isSymbolicLink());
  outside.assertKept();
});

test("removeCreatedPath：コマンドが作ったリンクはリンクだけを外し、前からあったリンクの下には触れない", () => {
  const { repo, outside, link } = setup();
  link("new");
  removeCreatedPath(repo, "new/keep.txt", ["other"]);
  assert.ok(!existsSync(join(repo, "new")));
  link("old");
  removeCreatedPath(repo, "old/a.txt", ["old/keep.txt"]);
  assert.ok(existsSync(join(repo, "old", "a.txt")));
  writeFileSync(join(repo, "app", "made.txt"), "");
  removeCreatedPath(repo, "app/made.txt", []);
  assert.ok(!existsSync(join(repo, "app", "made.txt")));
  outside.assertKept();
});

test("中のディレクトリを渡しても、worktree の全体のリンクを確かめる", () => {
  for (const path of ["app/src", "b.txt"]) {
    const { repo, outside, link } = setup();
    link(path);
    if (path === "app/src")
      assert.throws(() => assertNoLinkedDirs(join(repo, "app"), ["HEAD"]), /: app\/src$/);
    assert.deepEqual(dropLinks(join(repo, "app")), [path]);
    git(repo, "reset", "--hard", "--quiet", "HEAD");
    assert.equal(git(repo, "status", "--porcelain"), "");
    outside.assertKept(path);
  }
});

test("どの種類のリンクも見分けて外す。自動マージの前の確かめと、作ったものの片付けも同じ", () => {
  for (const kind of LINK_KINDS) {
    const { repo, outside, link, restore } = setup(kind);
    link("app/src");
    assert.throws(() => assertNoLinkedDirs(repo, ["HEAD"]), WorktreeLinksError, kind);
    assert.deepEqual(restore(), ["app/src"], kind);
    assert.equal(git(repo, "status", "--porcelain"), "");
    link("made");
    removeCreatedPath(repo, "made/keep.txt", []);
    assert.ok(!existsSync(join(repo, "made")), kind);
    outside.assertKept(kind);
  }
});

test("worktree のディレクトリそのものがリンクに替わっていれば、先のものに触れずに断る", () => {
  for (const kind of LINK_KINDS) {
    const { repo } = setup();
    const at = join(dir, `root-link-${kind}`);
    symlinkSync(linkTarget(repo, kind), at, "junction");
    writeFileSync(join(repo, "made.txt"), "");
    for (const run of [
      () => dropLinks(at),
      () => assertNoLinkedDirs(at, ["HEAD"]),
      () => removeCreatedPath(at, "made.txt", []),
    ])
      assert.throws(run, WorktreeLinksError, kind);
    assert.ok(existsSync(join(repo, "made.txt")));
  }
});
