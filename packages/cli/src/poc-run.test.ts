import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pocBranchPrefix } from "./poc.ts";
import { removePrototypes } from "./poc-run.ts";
import { runGit } from "./worktree-guard.ts";
import { isRegisteredWorktree } from "./worktree-removal.ts";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "okloom-poc-run-")));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

function git(args: readonly string[], cwd: string): string {
  const result = runGit(args, { cwd });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

type Prototype = { readonly branch: string; readonly path: string; readonly commit: string };

/** origin のあるリポジトリと、Okloom のホームの中の試作の worktree */
function setup(name: string, options: readonly string[]) {
  const dir = join(root, name);
  const repo = join(dir, "repo");
  mkdirSync(dir);
  git(["init", "--quiet", "--initial-branch=main", repo], root);
  git(["config", "user.name", "t"], repo);
  git(["config", "user.email", "t@example.invalid"], repo);
  git(["commit", "--quiet", "--allow-empty", "-m", "base"], repo);
  git(["init", "--quiet", "--bare", join(dir, "origin.git")], root);
  git(["remote", "add", "origin", join(dir, "origin.git")], repo);
  const baseCommit = git(["rev-parse", "HEAD"], repo);
  const home = join(dir, "home");
  const worktrees = join(home, "repos", "x", "worktrees");
  mkdirSync(worktrees, { recursive: true });
  const prototypes = options.map((option): Prototype => {
    const branch = `${pocBranchPrefix(7)}${option}-r1`;
    const path = join(worktrees, option);
    git(["worktree", "add", "--quiet", "-b", branch, path], repo);
    writeFileSync(join(path, "app.txt"), `${option}\n`);
    git(["add", "."], path);
    git(["commit", "--quiet", "-m", option], path);
    git(["push", "--quiet", "origin", branch], path);
    return { branch, path, commit: git(["rev-parse", "HEAD"], path) };
  });
  let shown = "";
  /** onOutput は、残した試作を知らせるたびに呼ぶ */
  const clean = (onOutput: () => void = () => {}) => {
    shown = "";
    const say = (text: string): void => {
      shown += text;
      onOutput();
    };
    const comparison = { results: prototypes } as unknown as Parameters<
      typeof removePrototypes
    >[2][number];
    const result = removePrototypes(
      {
        repoRoot: repo,
        baseCommit,
        env: { ...process.env, OKLOOM_HOME: home },
        output: { stdout: say, stderr: say },
      },
      7,
      [comparison],
      () => true,
    );
    return { ...result, shown };
  };
  const names = (args: string[]): string[] =>
    git(args, repo)
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => line.replace(/^.*refs\/heads\//, ""));
  return {
    repo,
    prototypes,
    clean,
    /** origin と手元の、試作のブランチ */
    branches: () => [
      names(["ls-remote", "--heads", "origin"]),
      names(["for-each-ref", "--format=%(refname)", "refs/heads/okloom/"]),
    ],
  };
}

test("okloom poc の片付け：確かめた後に加えた変更があれば、worktree も手元と origin のブランチも残す（#439）", () => {
  const { prototypes, clean, branches } = setup("late", ["a", "b", "c", "d"]);
  const [first, edited, committed, plain] = prototypes as [
    Prototype,
    Prototype,
    Prototype,
    Prototype,
  ];
  // 始めから残すもの。残したことを知らせる間に、ほかの試作が変わる
  writeFileSync(join(first.path, "memo.txt"), "memo\n");
  let changed = false;
  const { removed, kept, shown } = clean(() => {
    if (changed) return;
    changed = true;
    writeFileSync(join(edited.path, "late.txt"), "late\n");
    writeFileSync(join(committed.path, "app.txt"), "late\n");
    git(["commit", "--quiet", "-am", "late"], committed.path);
  });
  assert.deepEqual(removed, [plain.branch], shown);
  assert.deepEqual(kept, [first.branch, edited.branch, committed.branch], shown);
  assert.equal(readFileSync(join(edited.path, "late.txt"), "utf8"), "late\n");
  assert.equal(readFileSync(join(committed.path, "app.txt"), "utf8"), "late\n");
  assert.equal(existsSync(plain.path), false);
  assert.deepEqual(branches(), [kept, kept]);
});

test("okloom poc の片付け：worktree のないブランチが確かめた後に進むか、取り出されれば残す（#439）", () => {
  const { repo, prototypes, clean, branches } = setup("late-branch", ["a", "b", "c", "d"]);
  const [first, moved, taken, plain] = prototypes as [Prototype, Prototype, Prototype, Prototype];
  writeFileSync(join(first.path, "memo.txt"), "memo\n");
  for (const { path } of [moved, taken, plain]) git(["worktree", "remove", path], repo);
  git(["config", `branch.${plain.branch}.description`, "x"], repo);
  const next = git(["commit-tree", "HEAD^{tree}", "-p", moved.commit, "-m", "late"], repo);
  let changed = false;
  const { removed, kept, shown } = clean(() => {
    if (changed) return;
    changed = true;
    git(["update-ref", `refs/heads/${moved.branch}`, next], repo);
    git(["worktree", "add", "--quiet", taken.path, taken.branch], repo);
  });
  assert.deepEqual(removed, [plain.branch], shown);
  assert.deepEqual(kept, [first.branch, moved.branch, taken.branch], shown);
  assert.deepEqual(branches(), [kept, kept]);
  assert.equal(git(["rev-parse", moved.branch], repo), next);
  assert.doesNotMatch(readFileSync(join(repo, ".git", "config"), "utf8"), /description/);
});

test("okloom poc の片付け：rebase か bisect の途中のブランチは、origin も手元も残して知らせる（#439）", () => {
  const { prototypes, clean, branches } = setup("busy", ["a", "b", "c"]);
  const [merge, apply, bisect] = prototypes as [Prototype, Prototype, Prototype];
  for (const [{ path }, mode] of [
    [merge, "--merge"],
    [apply, "--apply"],
  ] as const) {
    git(["checkout", "--quiet", "--detach", "HEAD~1"], path);
    writeFileSync(join(path, "app.txt"), "conflict\n");
    git(["add", "."], path);
    git(["commit", "--quiet", "-m", "conflict"], path);
    const onto = git(["rev-parse", "HEAD"], path);
    git(["checkout", "--quiet", "-"], path);
    assert.notEqual(runGit(["rebase", mode, onto], { cwd: path }).status, 0);
  }
  git(["bisect", "start"], bisect.path);
  git(["checkout", "--quiet", "--detach"], bisect.path);
  const all = prototypes.map(({ branch }) => branch);
  const { removed, kept, shown } = clean();
  assert.deepEqual([removed, kept], [[], all], shown);
  assert.deepEqual(branches(), [all, all]);
  assert.equal(shown.split("rebase か bisect の途中です").length, 4, shown);
});

test("okloom poc の片付け：開かれていて消し切れない worktree は登録を残し、もう一度片付けられる（#439）", {
  skip: process.platform !== "win32",
}, async () => {
  const { repo, prototypes, clean, branches } = setup("open", ["a"]);
  const { branch, path } = prototypes[0] as Prototype;
  // 作業ディレクトリにしている間、Windows ではそのディレクトリを消せない
  const child = spawn(process.execPath, ["-e", "process.stdin.resume(); console.log('ready')"], {
    cwd: path,
    stdio: ["pipe", "pipe", "ignore"],
  });
  try {
    await once(child.stdout, "data");
    const { removed, kept, shown } = clean();
    assert.deepEqual([removed, kept], [[], [branch]], shown);
    assert.match(shown, /okloom clean --worktree ".+"/);
    assert.match(shown, /閉じてから、もう一度片付けてください/);
    assert.deepEqual(branches(), [[branch], [branch]]);
    assert.ok(isRegisteredWorktree(repo, path));
  } finally {
    child.stdin.end();
    await once(child, "exit");
  }
  assert.deepEqual(clean().removed, [branch]);
  assert.equal(existsSync(path), false);
});
