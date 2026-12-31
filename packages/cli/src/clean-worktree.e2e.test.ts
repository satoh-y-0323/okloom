/**
 * `okloom clean --worktree <パス>`（docs/decisions.md「#435」）を、ビルドした CLI で動かす E2E。Okloom が作った worktree だけを
 * 1 つ片付け、ほかの worktree・リポジトリの本体・動いているもの・変更のあるものは理由を示して残す。
 * `okloom clean` が、worktree の外を指す証拠の置き場所に触れないことも確かめる。
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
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
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { cleanRun } from "./clean.ts";
import { makeMutationScratch } from "./mutation-scratch.ts";
import type { RunRecord } from "./records.ts";
import { type CliRun, runCli } from "./testing/cli-run.ts";
import { LINK_KINDS, linkTarget, makeOutside } from "./testing/outside-link.ts";

const workDir = realpathSync.native(mkdtempSync(join(tmpdir(), "okloom-clean-worktree-")));
after(() => rmSync(workDir, { recursive: true, force: true, maxRetries: 5 }));
const { NODE_TEST_CONTEXT: _, ...baseEnv } = process.env;

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function write(root: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

function setup(name: string, evidence = "out/results") {
  const root = join(workDir, name);
  const repo = join(root, "repo");
  const home = join(root, "home");
  const config = {
    version: 1,
    setup: [],
    check: { commands: ["node check.mjs"] },
    e2e: { commands: ["node e2e.mjs"], evidence: [evidence] },
    protectedPaths: [],
    issueLabels: ["okloom"],
  };
  write(repo, { ".okloom/config.json": JSON.stringify(config), "a.txt": "a\n" });
  git(["init", "--quiet", "--initial-branch=main"], repo);
  git(["config", "user.name", "okloom-test"], repo);
  git(["config", "user.email", "okloom-test@example.invalid"], repo);
  git(["add", "-A"], repo);
  git(["commit", "--quiet", "-m", "初期"], repo);
  const add = (path: string, ...args: string[]): string => {
    const worktree = join(root, path);
    git(["worktree", "add", "--quiet", ...args, worktree], repo);
    return worktree;
  };
  const clean = (...args: string[]): CliRun => cleanIn(repo, ...args);
  const cleanIn = (cwd: string, ...args: string[]): CliRun =>
    runCli(["clean", ...args], { cwd, env: { ...baseEnv, OKLOOM_HOME: home } });
  const record = (dir: string, worktree: string, status: string, branch?: string): void =>
    write(repo, { [`.git/okloom/${dir}/run.json`]: JSON.stringify({ worktree, status, branch }) });
  const branches = (): string => git(["branch", "--list", "okloom/*"], repo);
  return { root, repo, home, add, clean, cleanIn, record, branches };
}

test("Okloom のブランチの worktree を 1 つだけ片付ける。変更があれば --force、ブランチは --branches のときだけ", () => {
  const s = setup("one");
  const worktree = s.add("left", "-b", "okloom/scaffold-1");
  const other = s.add("other", "-b", "okloom/scaffold-2");
  const outside = makeOutside(join(s.root, "outside"), { "keep.txt": "外\n" });
  write(worktree, { "new.txt": "" });
  symlinkSync(outside.dir, join(worktree, "link"), "junction");
  s.record("scaffold/1", worktree, "failed", "okloom/scaffold-1");
  s.record("scaffold/2", other, "failed", "okloom/scaffold-2");

  const refused = s.clean("--worktree", worktree);
  assert.equal(refused.status, 1, refused.detail);
  assert.match(refused.stderr, /コミットされていない変更.*--force で消せます/, refused.detail);
  const dry = s.clean("--worktree", worktree, "--force", "--branches", "--dry-run");
  assert.equal(dry.status, 0, dry.detail);
  assert.match(dry.stdout, /消すもの: worktree .*left/, dry.detail);
  assert.ok(existsSync(join(worktree, "new.txt")));

  // パスは、動かしたディレクトリからの相対パスでもよい
  const done = s.clean("--worktree", "../left", "--force");
  assert.equal(done.status, 0, done.detail);
  assert.match(done.stdout, /消しました: worktree .*left/, done.detail);
  assert.ok(!existsSync(worktree) && existsSync(other));
  assert.match(s.branches(), /okloom\/scaffold-1/);
  const both = s.clean("--worktree", other, "--branches");
  assert.equal(both.status, 0, both.detail);
  assert.doesNotMatch(s.branches(), /okloom\/scaffold-2/);
  outside.assertKept();
});

test("Okloom の置き場所の中なら、ブランチのない worktree も片付ける。途中で止まったミューテーションの作業用の場所だけなら、先に消す", () => {
  const s = setup("home");
  const worktree = s.add("home/repos/repo-1/worktrees/1-perf-base", "--detach");
  // 作業用の場所の中のリンクはたどらない（#486）
  const outside = makeOutside(join(s.root, "outside"), { "keep.txt": "外\n" });
  const scratch = makeMutationScratch(worktree);
  write(scratch, { "tmp/sandbox/a.txt": "写し" });
  symlinkSync(outside.dir, join(scratch, "tmp", "node_modules"), "junction");
  write(worktree, { "new.txt": "" });
  const refused = s.clean("--worktree", worktree);
  assert.equal(refused.status, 1, refused.detail);
  assert.ok(existsSync(scratch));
  rmSync(join(worktree, "new.txt"));
  const done = s.clean("--worktree", worktree);
  assert.equal(done.status, 0, done.detail);
  assert.ok(!existsSync(worktree));
  outside.assertKept();
});

test("利用者の worktree・リポジトリの本体・worktree でない場所・ロックしたものは、--force でも消さない", () => {
  const s = setup("refuse");
  const mine = s.add("mine", "-b", "feature");
  const reviewed = s.add("review", "-b", "okloom/issue-9-x");
  const locked = s.add("locked", "-b", "okloom/issue-1-x");
  s.record("runs/1", locked, "passed", "okloom/issue-1-x");
  git(["worktree", "lock", locked], s.repo);
  for (const [path, reason] of [
    [mine, /Okloom が作った worktree ではありません/],
    [reviewed, /Okloom が作った worktree ではありません/],
    [s.repo, /登録された worktree ではありません/],
    [s.home, /登録された worktree ではありません/],
    [locked, /ロックされた worktree/],
  ] as const) {
    mkdirSync(path, { recursive: true });
    const result = s.clean("--worktree", path, "--force", "--branches");
    assert.equal(result.status, 1, result.detail);
    assert.match(result.stderr, reason, result.detail);
    assert.ok(existsSync(path));
  }
  assert.match(s.branches(), /okloom\/issue-1-x/);
  const mixed = s.clean("--worktree", mine, "--merge-lock");
  assert.equal(mixed.status, 1, mixed.detail);
  assert.match(mixed.stderr, /一緒に使えません/, mixed.detail);
});

test("実行記録が実行中の worktree は、--force を付けるまで消さない", () => {
  const s = setup("running");
  const worktree = s.add("wt", "-b", "okloom/security-1");
  s.record("security/GHSA-x/1", worktree, "running");
  const refused = s.clean("--worktree", worktree);
  assert.equal(refused.status, 1, refused.detail);
  assert.match(refused.stderr, /実行中（running）/, refused.detail);
  assert.ok(existsSync(worktree));
  const forced = s.clean("--worktree", worktree, "--force");
  assert.equal(forced.status, 0, forced.detail);
  assert.ok(!existsSync(worktree));
});

test("証拠の置き場所の途中が worktree の外へのリンクなら、証拠を消さず、worktree も --force まで残す", async () => {
  const s = setup("evidence");
  const worktree = s.add("wt", "-b", "okloom/issue-2-x");
  const outside = makeOutside(join(s.root, "outside"), { results: "外\n" });
  symlinkSync(outside.dir, join(worktree, "out"), "junction");
  const run = {
    worktree,
    branch: "okloom/issue-2-x",
    projectDir: ".",
    base: { commit: git(["rev-parse", "HEAD"], s.repo) },
  } as unknown as RunRecord;
  const options = { branches: false, force: false, dryRun: false };
  const kept = await cleanRun(s.repo, run, options);
  assert.match(kept.failed.join("\n"), /コミットされていない変更/);
  outside.assertKept();
  const forced = await cleanRun(s.repo, run, { ...options, force: true });
  assert.deepEqual(forced.failed, []);
  assert.ok(!existsSync(worktree));
  outside.assertKept();
  assert.equal(readFileSync(join(s.repo, "a.txt"), "utf8"), "a\n");
});

test("証拠の置き場所そのものがリンクなら、リンクだけを外して worktree を片付ける", async () => {
  const s = setup("evidence-itself", "out/");
  const worktree = s.add("wt", "-b", "okloom/issue-3-x");
  const outside = makeOutside(join(s.root, "outside"), { "keep.txt": "外\n" });
  symlinkSync(outside.dir, join(worktree, "out"), "junction");
  const run = {
    worktree,
    branch: "okloom/issue-3-x",
    projectDir: ".",
    base: { commit: git(["rev-parse", "HEAD"], s.repo) },
  } as unknown as RunRecord;
  const result = await cleanRun(s.repo, run, { branches: false, force: false, dryRun: false });
  assert.deepEqual(result.failed, []);
  assert.ok(!existsSync(worktree));
  outside.assertKept();
});

test("カレントディレクトリが worktree の中なら、何も消さずに断る", () => {
  const s = setup("inside");
  const worktree = s.add("wt", "-b", "okloom/issue-4-x");
  s.record("runs/4", worktree, "passed", "okloom/issue-4-x");
  mkdirSync(join(worktree, "sub"));
  for (const cwd of [worktree, join(worktree, "sub")]) {
    const result = s.cleanIn(cwd, "--worktree", worktree, "--force", "--branches");
    assert.equal(result.status, 1, result.detail);
    assert.match(result.stderr, /カレントディレクトリがこの worktree の中/, result.detail);
    assert.doesNotMatch(result.stderr, /--force で消せます/, result.detail);
  }
  assert.ok(existsSync(join(worktree, "a.txt")));
  assert.match(s.branches(), /okloom\/issue-4-x/);
});

test("ディレクトリがもうない worktree は、登録を消してからブランチを消す", () => {
  const s = setup("gone");
  const worktree = s.add("wt", "-b", "okloom/issue-5-x");
  s.record("runs/5", worktree, "passed", "okloom/issue-5-x");
  rmSync(worktree, { recursive: true, force: true });
  const dry = s.clean("--worktree", worktree, "--branches", "--dry-run");
  assert.equal(dry.status, 0, dry.detail);
  assert.match(dry.stdout, /消すもの: worktree の登録/, dry.detail);
  const done = s.clean("--worktree", worktree, "--branches");
  assert.equal(done.status, 0, done.detail);
  assert.match(done.stdout, /消しました: worktree の登録/, done.detail);
  assert.equal(s.branches(), "");
  assert.doesNotMatch(git(["worktree", "list"], s.repo), /okloom\/issue-5-x/);
});

test("断る worktree の中のプロセスは止めない。消すと決めたら止める。--dry-run も同じ確かめを通す", async () => {
  const s = setup("process");
  const worktree = s.add("wt", "-b", "okloom/issue-6-x");
  s.record("runs/6", worktree, "passed", "okloom/issue-6-x");
  // 作業ディレクトリを読めない Windows でも見つかるよう、コマンドラインに worktree のパスを含める
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", worktree], {
    cwd: s.root,
    stdio: "ignore",
  });
  const exited = once(child, "exit");
  after(() => child.kill("SIGKILL"));
  const refuse = (reason: RegExp, ...args: string[]): void => {
    for (const extra of [["--dry-run"], []]) {
      const result = s.clean("--worktree", worktree, ...args, ...extra);
      assert.equal(result.status, 1, result.detail);
      assert.match(result.stderr, reason, result.detail);
      assert.doesNotMatch(result.stdout, /プロセス|消すもの/, result.detail);
      assert.ok(child.exitCode === null && child.signalCode === null, result.detail);
    }
  };
  git(["worktree", "lock", worktree], s.repo);
  refuse(/ロックされた worktree/, "--force");
  git(["worktree", "unlock", worktree], s.repo);
  write(worktree, { "new.txt": "" });
  refuse(/コミットされていない変更/);

  const done = s.clean("--worktree", worktree, "--force");
  assert.equal(done.status, 0, done.detail);
  assert.match(done.stdout, new RegExp(String(child.pid)), done.detail);
  await exited;
  assert.ok(!existsSync(worktree));
});

test("--branches で消すのは、実行記録のブランチが worktree のブランチと同じときだけ", () => {
  const s = setup("branches");
  git(["branch", "okloom/issue-7-other"], s.repo);
  const switched = s.add("switched", "-b", "okloom/issue-7-x");
  s.record("runs/7", switched, "passed", "okloom/issue-7-x");
  git(["checkout", "--quiet", "okloom/issue-7-other"], switched);
  const result = s.clean("--worktree", switched, "--branches");
  assert.equal(result.status, 0, result.detail);
  assert.match(result.stdout, /残します: ブランチ .*実行の記録と違います/, result.detail);
  assert.match(s.branches(), /issue-7-other/);
  assert.match(s.branches(), /issue-7-x/);

  const unknown = s.add("home/repos/r/worktrees/8", "-b", "okloom/issue-8-x");
  const kept = s.clean("--worktree", unknown, "--branches");
  assert.equal(kept.status, 0, kept.detail);
  assert.match(kept.stdout, /残します: ブランチ okloom\/issue-8-x/, kept.detail);
  assert.ok(!existsSync(unknown));
  assert.match(s.branches(), /issue-8-x/);
});

test("記録を読めない worktree と、実行中の実行の補助の worktree は、--force を付けるまで消さない", () => {
  const s = setup("unknown");
  const home = "home/repos/r/worktrees";
  const cases: [string, RegExp][] = [];
  const broken = s.add(`${home}/run-a`, "-b", "okloom/issue-10-x");
  write(s.repo, { ".git/okloom/runs/run-a/run.json": '{"worktree":' });
  cases.push([broken, /実行記録を読めない/]);
  const missing = s.add(`${home}/run-b`, "--detach");
  mkdirSync(join(s.repo, ".git", "okloom", "poc", "3", "run-b"), { recursive: true });
  cases.push([missing, /実行記録を読めない/]);
  const parent = join(s.root, home, "run-c");
  s.record("runs/run-c", parent, "running", "okloom/issue-11-x");
  for (const suffix of ["perf-base", "base", "staging-cleanup"])
    cases.push([s.add(`${home}/run-c-${suffix}`, "--detach"), /実行中（running）/]);
  cases.push([s.add(`${home}/run-a-base`, "--detach"), /実行記録を読めない/]);
  for (const [worktree, reason] of cases) {
    const refused = s.clean("--worktree", worktree);
    assert.equal(refused.status, 1, refused.detail);
    assert.match(refused.stderr, reason, refused.detail);
    assert.ok(existsSync(worktree));
    const forced = s.clean("--worktree", worktree, "--force");
    assert.equal(forced.status, 0, forced.detail);
    assert.ok(!existsSync(worktree));
  }
});

test("worktree のパスが別の場所へのリンクなら、その場所のプロセスもファイルも変えずに断る", async () => {
  for (const kind of LINK_KINDS) {
    const s = setup(`linked-${kind}`);
    const worktree = s.add("wt", "-b", "okloom/issue-12-x");
    const other = s.add("other", "-b", "feature");
    s.record("runs/12", worktree, "passed", "okloom/issue-12-x");
    rmSync(worktree, { recursive: true, force: true });
    symlinkSync(linkTarget(other, kind), worktree, "junction");
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", other], {
      cwd: s.root,
      stdio: "ignore",
    });
    const exited = once(child, "exit");
    try {
      const run = {
        worktree,
        branch: "okloom/issue-12-x",
        projectDir: ".",
        base: { commit: git(["rev-parse", "HEAD"], s.repo) },
      } as unknown as RunRecord;
      for (const force of [false, true]) {
        const args = ["--worktree", worktree, "--branches", ...(force ? ["--force"] : [])];
        const result = s.clean(...args);
        assert.equal(result.status, 1, result.detail);
        assert.doesNotMatch(result.stdout, /プロセス/, result.detail);
        const all = await cleanRun(s.repo, run, { branches: true, force, dryRun: false });
        assert.deepEqual([all.removed, all.processes], [[], []]);
        assert.equal(all.failed.length, 2);
      }
      assert.ok(child.exitCode === null && child.signalCode === null);
      assert.ok(existsSync(join(other, "a.txt")));
      assert.match(s.branches(), /issue-12-x/);
    } finally {
      child.kill("SIGKILL");
      await exited;
    }
  }
});
