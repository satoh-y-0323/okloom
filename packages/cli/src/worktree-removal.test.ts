import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { LINK_KINDS, linkTarget } from "./testing/outside-link.ts";
import { guardWorktree } from "./worktree-guard.ts";
import {
  discardScratchWorktree,
  isRegisteredWorktree,
  removeWorktree,
  WorktreeRemovalError,
} from "./worktree-removal.ts";

const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "okloom-removal-")));
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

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
/** リポジトリと、その worktree と、worktree の外のディレクトリ */
function setup() {
  const root = join(dir, `${++count} 番`);
  const repo = join(root, "repo");
  const worktree = join(root, "wt");
  const outside = join(root, "outside");
  mkdirSync(join(repo, "app"), { recursive: true });
  mkdirSync(join(outside, "sub"), { recursive: true });
  writeFileSync(join(outside, "keep.txt"), "外\n");
  writeFileSync(join(outside, "sub", "keep.txt"), "外\n");
  git(repo, "init", "--quiet", "--initial-branch=main");
  writeFileSync(join(repo, "app", "a.txt"), "a\n");
  writeFileSync(join(repo, ".gitignore"), "ignored/\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "初期");
  git(repo, "worktree", "add", "--quiet", "-b", "work", worktree);
  const registration = join(repo, ".git", "worktrees", "wt");
  return { root, repo, worktree, outside, registration };
}

function refuses(run: () => void, message: RegExp): void {
  assert.throws(run, (error) => {
    assert.ok(error instanceof WorktreeRemovalError, String(error));
    assert.match(error.message, message);
    return true;
  });
}

function assertOutsideKept(outside: string): void {
  for (const path of ["keep.txt", "sub/keep.txt"]) {
    assert.equal(readFileSync(join(outside, path), "utf8"), "外\n");
  }
}

test("worktree の中のものと登録だけを消し、ブランチと外のディレクトリは残す", () => {
  const { repo, worktree, outside, registration } = setup();
  mkdirSync(join(worktree, "ignored", "deep"), { recursive: true });
  // Windows ではジャンクション、ほかの OS ではシンボリックリンクになる
  symlinkSync(outside, join(worktree, "ignored", "link"), "junction");
  symlinkSync(outside, join(worktree, "ignored", "deep", "link"), "junction");
  symlinkSync(join(outside, "ない"), join(worktree, "ignored", "dangling"), "junction");
  writeFileSync(join(worktree, "ignored", "read-only.txt"), "");
  chmodSync(join(worktree, "ignored", "read-only.txt"), 0o444);
  if (process.platform !== "win32") {
    symlinkSync("../../outside", join(worktree, "ignored", "relative"));
    symlinkSync(join(outside, "keep.txt"), join(worktree, "ignored", "file"));
  }
  removeWorktree(repo, worktree, { force: false });
  assert.ok(!existsSync(worktree));
  assert.ok(!existsSync(registration));
  assert.ok(existsSync(join(repo, "app", "a.txt")));
  assert.equal(git(repo, "branch", "--list", "work"), "work");
  assertOutsideKept(outside);
});

test("管理しているディレクトリがリンクに替わっていても、外のディレクトリは残す", () => {
  const { repo, worktree, outside } = setup();
  rmSync(join(worktree, "app"), { recursive: true });
  symlinkSync(outside, join(worktree, "app"), "junction");
  removeWorktree(repo, worktree, { force: true });
  assert.ok(!existsSync(worktree));
  assertOutsideKept(outside);
});

test("force でなければ、変更・管理外のファイル・サブモジュールのある worktree を消さない", () => {
  const { repo, worktree, registration } = setup();
  const extra = join(worktree, "new.txt");
  writeFileSync(extra, "");
  refuses(() => removeWorktree(repo, worktree, { force: false }), /コミットされていない変更/);
  rmSync(extra);
  writeFileSync(join(worktree, "app", "a.txt"), "b\n");
  refuses(() => removeWorktree(repo, worktree, { force: false }), /コミットされていない変更/);
  git(worktree, "checkout", "--quiet", "--", "app/a.txt");
  const head = git(worktree, "rev-parse", "HEAD");
  git(worktree, "update-index", "--add", "--cacheinfo", `160000,${head},sub`);
  refuses(() => removeWorktree(repo, worktree, { force: false }), /サブモジュール/);
  assert.ok(existsSync(worktree) && existsSync(registration));
  removeWorktree(repo, worktree, { force: true });
  assert.ok(!existsSync(worktree));
});

test("ロックした worktree は、force でも理由を示して消さない", () => {
  const { repo, worktree } = setup();
  git(repo, "worktree", "lock", "--reason", "使っている", worktree);
  refuses(() => removeWorktree(repo, worktree, { force: true }), /ロック.*使っている/);
  assert.ok(existsSync(join(worktree, "app", "a.txt")));
});

test("リポジトリの本体・ほかの場所・worktree の中・ほかのリポジトリの worktree は、force でも消さない", () => {
  const { repo, worktree, outside } = setup();
  const other = setup();
  for (const path of [repo, outside, join(worktree, "app"), other.worktree, join(repo, ".git")]) {
    refuses(() => removeWorktree(repo, path, { force: true }), /worktree ではない/);
    assert.ok(existsSync(path));
  }
});

test("worktree のパスがリンクに替わっていれば、リンクの先を消さない", () => {
  const { repo, worktree, outside } = setup();
  const second = `${worktree}-2`;
  git(repo, "worktree", "add", "--quiet", "--detach", second);
  for (const target of [outside, second]) {
    rmSync(worktree, { recursive: true, force: true });
    symlinkSync(target, worktree, "junction");
    refuses(() => removeWorktree(repo, worktree, { force: true }), /消しません/);
  }
  assertOutsideKept(outside);
  assert.ok(existsSync(join(second, "app", "a.txt")));
});

test(".git が登録と合わなければ消さない。この実行が控えた worktree なら消す", () => {
  const { repo, worktree } = setup();
  rmSync(join(worktree, ".git"));
  refuses(() => removeWorktree(repo, worktree, { force: true }), /登録と合わない/);
  const known = setup();
  guardWorktree(known.worktree);
  rmSync(join(known.worktree, ".git"));
  removeWorktree(known.repo, known.worktree, { force: true });
  assert.ok(!existsSync(known.worktree) && !existsSync(known.registration));
});

test("ディレクトリがもうなければ登録だけを消し、相対パスの登録も見つける", () => {
  const { repo, worktree, registration } = setup();
  rmSync(worktree, { recursive: true });
  removeWorktree(repo, worktree, { force: false });
  assert.ok(!existsSync(registration));
  const relative = setup();
  writeFileSync(join(relative.registration, "gitdir"), "../../../../wt/.git\n");
  // Windows の .git は隠しファイルで、上書きできない
  rmSync(join(relative.worktree, ".git"));
  writeFileSync(join(relative.worktree, ".git"), "gitdir: ../repo/.git/worktrees/wt\n");
  // 別の worktree からでも消せる
  const from = `${relative.worktree}-from`;
  git(relative.repo, "worktree", "add", "--quiet", "--detach", from);
  removeWorktree(from, relative.worktree, { force: false });
  assert.ok(!existsSync(relative.worktree) && !existsSync(relative.registration));
});

test("使われていて消し切れなければ、登録を消して失敗を返す", {
  skip: process.platform === "win32" ? false : "使用中のディレクトリを消せない OS だけ",
}, async () => {
  const { repo, worktree, registration } = setup();
  const child = spawn(
    process.execPath,
    ["-e", "console.log('ready'); setInterval(() => {}, 1000)"],
    { cwd: join(worktree, "app"), stdio: ["ignore", "pipe", "ignore"] },
  );
  try {
    await once(child.stdout, "data");
    refuses(() => removeWorktree(repo, worktree, { force: true }), /消し切れませんでした/);
    assert.ok(existsSync(worktree));
    assert.ok(!existsSync(registration));
    git(repo, "branch", "-D", "work");
  } finally {
    child.kill();
    await once(child, "exit");
  }
});

test("途中まで消した worktree は、keepForRetry なら登録を残し、もう一度消せる", {
  skip: process.platform === "win32" ? false : "使用中のディレクトリを消せない OS だけ",
}, async () => {
  for (const cwd of ["app", "."]) {
    const { repo, worktree, registration } = setup();
    const child = spawn(
      process.execPath,
      ["-e", "console.log('ready'); setInterval(() => {}, 1000)"],
      { cwd: join(worktree, cwd), stdio: ["ignore", "pipe", "ignore"] },
    );
    const remove = () => removeWorktree(repo, worktree, { force: true, keepForRetry: true });
    try {
      await once(child.stdout, "data");
      refuses(remove, /消し切れませんでした/);
      assert.ok(existsSync(worktree) && existsSync(registration));
    } finally {
      child.kill();
      await once(child, "exit");
    }
    remove();
    assert.ok(!existsSync(worktree) && !existsSync(registration));
    git(repo, "branch", "-D", "work");
  }
});

test("空のディレクトリだけが残った worktree と、親のディレクトリごとない worktree も、登録から見つけて消す", () => {
  const { repo, worktree, registration } = setup();
  rmSync(worktree, { recursive: true, force: true });
  mkdirSync(worktree);
  removeWorktree(repo, worktree, { force: false });
  assert.ok(!existsSync(worktree) && !existsSync(registration));

  const deep = join(dir, "gone", "deep", "wt");
  git(repo, "worktree", "add", "--quiet", "--detach", deep);
  rmSync(join(dir, "gone"), { recursive: true, force: true });
  assert.ok(isRegisteredWorktree(repo, deep));
  removeWorktree(repo, deep, { force: false });
  assert.ok(!isRegisteredWorktree(repo, deep));
});

test("一時ディレクトリの worktree は、.git が壊れていても一時ディレクトリごと消す", () => {
  const { root, repo, outside } = setup();
  const scratch = join(root, "scratch");
  const worktree = join(scratch, "worktree");
  git(repo, "worktree", "add", "--quiet", "--detach", worktree);
  symlinkSync(outside, join(worktree, "link"), "junction");
  rmSync(join(worktree, ".git"));
  discardScratchWorktree(repo, worktree, scratch);
  assert.ok(!existsSync(scratch));
  assert.ok(!git(repo, "worktree", "list").includes("scratch"));
  assertOutsideKept(outside);
});

test("worktree のパスが別の worktree へのリンクなら、先の worktree も登録も消さない", () => {
  for (const kind of LINK_KINDS) {
    const { repo, worktree, root, registration } = setup();
    const other = join(root, "other");
    git(repo, "worktree", "add", "--quiet", "--detach", other);
    rmSync(worktree, { recursive: true, force: true });
    symlinkSync(linkTarget(other, kind), worktree, "junction");
    refuses(
      () => removeWorktree(repo, worktree, { force: true }),
      /worktree のディレクトリではない/,
    );
    assert.ok(existsSync(join(other, "app", "a.txt")) && existsSync(registration), kind);
    removeWorktree(repo, other, { force: false });
    assert.ok(!existsSync(other));
  }
});
