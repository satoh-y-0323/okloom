import assert from "node:assert/strict";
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

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "okloom-poc-run-")));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

function git(args: readonly string[], cwd: string): string {
  const result = runGit(args, { cwd });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

test("okloom poc の片付け：確かめた後に加えた変更があれば、worktree も手元と origin のブランチも残す（#439）", () => {
  const repo = join(root, "repo");
  git(["init", "--quiet", "--initial-branch=main", repo], root);
  git(["config", "user.name", "t"], repo);
  git(["config", "user.email", "t@example.invalid"], repo);
  git(["commit", "--quiet", "--allow-empty", "-m", "base"], repo);
  git(["init", "--quiet", "--bare", join(root, "origin.git")], root);
  git(["remote", "add", "origin", join(root, "origin.git")], repo);
  const baseCommit = git(["rev-parse", "HEAD"], repo);
  const home = join(root, "home");
  const worktrees = join(home, "repos", "x", "worktrees");
  mkdirSync(worktrees, { recursive: true });
  const make = (option: string): { branch: string; path: string; commit: string } => {
    const branch = `${pocBranchPrefix(7)}${option}-r1`;
    const path = join(worktrees, option);
    git(["worktree", "add", "--quiet", "-b", branch, path], repo);
    writeFileSync(join(path, "app.txt"), `${option}\n`);
    git(["add", "."], path);
    git(["commit", "--quiet", "-m", option], path);
    git(["push", "--quiet", "origin", branch], path);
    return { branch, path, commit: git(["rev-parse", "HEAD"], path) };
  };
  const [first, edited, committed, plain] = ["a", "b", "c", "d"].map(make) as [
    ReturnType<typeof make>,
    ReturnType<typeof make>,
    ReturnType<typeof make>,
    ReturnType<typeof make>,
  ];
  // 始めから残すもの。残したことを知らせる間に、ほかの試作が変わる
  writeFileSync(join(first.path, "memo.txt"), "memo\n");
  let changed = false;
  let shown = "";
  const { removed, kept } = removePrototypes(
    {
      repoRoot: repo,
      baseCommit,
      env: { ...process.env, OKLOOM_HOME: home },
      output: {
        stdout: (text) => {
          shown += text;
          if (changed) return;
          changed = true;
          writeFileSync(join(edited.path, "late.txt"), "late\n");
          writeFileSync(join(committed.path, "app.txt"), "late\n");
          git(["commit", "--quiet", "-am", "late"], committed.path);
        },
        stderr: (text) => {
          shown += text;
        },
      },
    },
    7,
    [
      { results: [first, edited, committed, plain] } as unknown as Parameters<
        typeof removePrototypes
      >[2][number],
    ],
    () => true,
  );
  assert.deepEqual(removed, [plain.branch], shown);
  assert.deepEqual(kept, [first.branch, edited.branch, committed.branch], shown);
  assert.equal(readFileSync(join(edited.path, "late.txt"), "utf8"), "late\n");
  assert.equal(readFileSync(join(committed.path, "app.txt"), "utf8"), "late\n");
  assert.equal(existsSync(plain.path), false);
  const names = (args: string[]): string[] =>
    git(args, repo)
      .split("\n")
      .map((line) => line.replace(/^.*refs\/heads\//, ""));
  assert.deepEqual(names(["ls-remote", "--heads", "origin"]), kept);
  assert.deepEqual(names(["for-each-ref", "--format=%(refname)", "refs/heads/okloom/"]), kept);
});
