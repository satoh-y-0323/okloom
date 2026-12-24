import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { LINK_KINDS, linkTarget } from "./testing/outside-link.ts";
import {
  assertWorktreeUnchanged,
  guardLeftWorktree,
  guardWorktree,
  WorktreeChangedError,
  worktreeGit,
} from "./worktree-guard.ts";

const dir = mkdtempSync(join(tmpdir(), "okloom-guard-"));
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
/** ディレクトリ app のあるリポジトリと、その worktree */
function setup(): { repo: string; common: string; worktree: string; gitDir: string } {
  const root = join(dir, String(++count));
  const repo = join(root, "repo");
  const worktree = join(root, "wt");
  mkdirSync(join(repo, "app"), { recursive: true });
  git(repo, "init", "--quiet", "--initial-branch=main");
  writeFileSync(join(repo, "app", "a.txt"), "a\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "初期");
  git(repo, "worktree", "add", "--quiet", "-b", "work", worktree);
  const common = join(repo, ".git");
  return { repo, common, worktree, gitDir: join(common, "worktrees", "wt") };
}

test("控えていない場所では、git の引数を変えない", () => {
  const { worktree } = setup();
  assert.deepEqual(worktreeGit(["status"], worktree), ["status"]);
});

test("ふつうに編集・コミット・ブランチの切り替えをしても、変わったとは見なさない", () => {
  const { worktree, gitDir } = setup();
  guardWorktree(worktree);
  writeFileSync(join(worktree, "app", "a.txt"), "b\n");
  git(worktree, "commit", "--quiet", "-am", "直す");
  git(worktree, "checkout", "--quiet", "-b", "other");
  git(worktree, "commit", "--quiet", "--allow-empty", "-m", "空");
  // 空のファイルは、ないのと同じ
  writeFileSync(join(gitDir, "config.worktree"), "");
  assertWorktreeUnchanged(worktree);
  assertWorktreeUnchanged(join(worktree, "app"));
  assert.equal(git(worktree, ...worktreeGit(["status", "--porcelain"], worktree)), "");
});

test("worktree の git の設定が変わっていれば、git の引数を返さずに例外にする", () => {
  const changes: Record<string, (at: ReturnType<typeof setup>) => void> = {
    ".git": (at) => {
      const text = readFileSync(join(at.worktree, ".git"), "utf8");
      rmSync(join(at.worktree, ".git"));
      writeFileSync(join(at.worktree, ".git"), text.replace("worktrees/wt", "worktrees/other"));
    },
    ".git をなくす": (at) => rmSync(join(at.worktree, ".git")),
    ".git をディレクトリにする": (at) => {
      rmSync(join(at.worktree, ".git"));
      mkdirSync(join(at.worktree, ".git"));
    },
    commondir: (at) => writeFileSync(join(at.gitDir, "commondir"), "../../other\n"),
    gitdir: (at) => writeFileSync(join(at.gitDir, "gitdir"), "/other/.git\n"),
    "config.worktree": (at) =>
      writeFileSync(join(at.gitDir, "config.worktree"), "[core]\n\tbare = false\n"),
    "app/.git": (at) => mkdirSync(join(at.worktree, "app", ".git")),
    "app の中の git のディレクトリ": (at) => {
      writeFileSync(join(at.worktree, "app", "HEAD"), "ref: refs/heads/main\n");
      for (const name of ["objects", "refs"]) mkdirSync(join(at.worktree, "app", name));
    },
  };
  for (const [name, change] of Object.entries(changes)) {
    const at = setup();
    guardWorktree(at.worktree);
    assertWorktreeUnchanged(join(at.worktree, "app"));
    change(at);
    assert.throws(
      () => worktreeGit(["status"], join(at.worktree, "app")),
      WorktreeChangedError,
      name,
    );
  }
});

test("git の記録の場所がリンクに変わっていれば、例外にする", {
  skip: process.platform === "win32" ? "Windows ではリンクを作る権限が要る" : false,
}, () => {
  for (const pick of [
    (at: ReturnType<typeof setup>) => join(at.gitDir, "logs", "HEAD"),
    (at: ReturnType<typeof setup>) => join(at.common, "logs", "refs", "heads", "work"),
  ]) {
    const at = setup();
    guardWorktree(at.worktree);
    assertWorktreeUnchanged(at.worktree);
    rmSync(pick(at), { force: true });
    symlinkSync(join(at.repo, "target"), pick(at));
    assert.throws(() => assertWorktreeUnchanged(at.worktree), WorktreeChangedError);
  }
});

test("status と diff は、サブモジュールをコミットの違いだけで見る", () => {
  const { worktree } = setup();
  const sub = join(worktree, "sub");
  mkdirSync(sub);
  git(sub, "init", "--quiet");
  writeFileSync(join(sub, "x.txt"), "x\n");
  git(sub, "add", "x.txt");
  git(sub, "commit", "--quiet", "-m", "sub");
  git(worktree, "add", "sub");
  git(worktree, "commit", "--quiet", "-m", "sub を足す");
  guardWorktree(worktree);
  writeFileSync(join(sub, "x.txt"), "y\n");
  assert.notEqual(git(worktree, "status", "--porcelain"), "");
  assert.equal(git(worktree, ...worktreeGit(["status", "--porcelain"], worktree)), "");
  git(sub, "commit", "--quiet", "-am", "sub を進める");
  assert.match(
    git(worktree, ...worktreeGit(["-c", "core.quotepath=false", "diff", "--name-only"], worktree)),
    /^sub$/,
  );
});

test("前の実行が残した worktree は、リポジトリに登録した形のときだけ控える", () => {
  const ok = setup();
  assert.equal(guardLeftWorktree(ok.worktree, ok.common), true);
  const other = setup();
  assert.equal(guardLeftWorktree(other.worktree, ok.common), false);
  writeFileSync(join(other.gitDir, "config.worktree"), "[core]\n\tbare = false\n");
  assert.equal(guardLeftWorktree(other.worktree, other.common), false);
});

test("控えた worktree のパスが別の場所を指すようになれば、git の引数を返さずに例外にする", () => {
  for (const kind of LINK_KINDS) {
    const { worktree } = setup();
    const other = setup().repo;
    guardWorktree(worktree);
    const sub = join(worktree, "app");
    rmSync(sub, { recursive: true });
    symlinkSync(linkTarget(other, kind), sub, "junction");
    assert.throws(() => worktreeGit(["status"], sub), WorktreeChangedError, kind);
    rmSync(worktree, { recursive: true });
    symlinkSync(linkTarget(other, kind), worktree, "junction");
    for (const path of [worktree, join(worktree, "app")])
      assert.throws(() => worktreeGit(["reset", "--hard"], path), WorktreeChangedError, kind);
  }
});
