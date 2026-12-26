/**
 * チームで使う印（remote-lock.ts。decisions.md「#334」）を、手元の bare リポジトリを origin にした 2 つの clone と、
 * お試しモードの手元のファイルで確かめる
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { cleanCommand } from "./clean.ts";
import {
  claimLockName,
  cleanLockCommand,
  formatOwner,
  LockError,
  type LockOwner,
  LockRefusedError,
  localLocks,
  MERGE_LOCK_NAME,
  originLocks,
  releaseFile,
  waitForLock,
} from "./remote-lock.ts";
import { failRecordWrites } from "./testing/fail-log-writes.ts";
import { fakeClock } from "./testing/fake-clock.ts";

const workDir = mkdtempSync(join(tmpdir(), "okloom-remote-lock-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 60_000 });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

/** bare リポジトリと、それを origin にした 2 つの clone */
function clones(name: string): { remote: string; a: string; b: string } {
  const dir = join(workDir, name);
  const remote = join(dir, "remote.git");
  git(["init", "--quiet", "--bare", remote], workDir);
  const a = join(dir, "a");
  const b = join(dir, "b");
  git(["clone", "--quiet", remote, a], workDir);
  git(["clone", "--quiet", remote, b], workDir);
  return { remote, a, b };
}

const owner = (runId: string, by: string | null = null): LockOwner => ({
  runId,
  takenAt: "2026-12-20T00:00:00.000Z",
  by,
});

test("origin の印：1 つの clone だけが取れ、ほかの clone は持ち主を読める。放すと取れる", async () => {
  const { remote, a, b } = clones("basic");
  const name = claimLockName(7);
  const first = originLocks(a).tryTake(name, owner("run-a", "alice"));
  assert.equal(first.kind, "taken");
  const second = originLocks(b).tryTake(name, owner("run-b"));
  assert.deepEqual(second, { kind: "held", owner: owner("run-a", "alice") });
  assert.deepEqual(originLocks(b).holder(name), owner("run-a", "alice"));
  // 印はブランチではない参照
  assert.match(
    git(["for-each-ref", "--format=%(refname)"], remote),
    /^refs\/okloom\/claims\/issue-7$/m,
  );
  assert.equal(git(["branch", "--list"], remote), "");

  if (first.kind === "taken") await first.release();
  assert.equal(originLocks(b).holder(name), undefined);
  const third = originLocks(b).tryTake(name, owner("run-b"));
  assert.equal(third.kind, "taken");
  // 自分の印でなければ放しても消えない（a の放す関数は、b の印を消さない）
  if (first.kind === "taken") await first.release();
  assert.deepEqual(originLocks(a).holder(name), owner("run-b"));
});

test("origin の印：人が消すと（okloom clean・retry --force）、持ち主にかかわらず消える", () => {
  const { a, b } = clones("remove");
  const taken = originLocks(a).tryTake(MERGE_LOCK_NAME, owner("stuck"));
  assert.equal(taken.kind, "taken");
  assert.equal(originLocks(b).remove(MERGE_LOCK_NAME), true);
  assert.equal(originLocks(b).holder(MERGE_LOCK_NAME), undefined);
  assert.equal(originLocks(b).remove(MERGE_LOCK_NAME), false);
});

test("origin の印：4 つのプロセスが同時に取りに行っても、取れるのは 1 つだけ", async () => {
  const { a } = clones("race");
  const dirs = [0, 1, 2, 3].map((i) => {
    const dir = join(workDir, "race", `c${i}`);
    git(["clone", "--quiet", join(workDir, "race", "remote.git"), dir], workDir);
    return dir;
  });
  const script = `import { originLocks } from ${JSON.stringify(new URL("./remote-lock.ts", import.meta.url).href)};
const result = originLocks(process.argv[1]).tryTake("claims/issue-1", { runId: process.argv[2], takenAt: "t", by: null });
process.stdout.write(result.kind);`;
  const results = await Promise.all(
    dirs.map(
      (dir, i) =>
        new Promise<string>((resolve, reject) => {
          const child = spawn(
            process.execPath,
            ["--input-type=module", "-e", script, dir, `r${i}`],
            {
              stdio: ["ignore", "pipe", "pipe"],
            },
          );
          let out = "";
          let err = "";
          child.stdout.on("data", (chunk) => {
            out += chunk;
          });
          child.stderr.on("data", (chunk) => {
            err += chunk;
          });
          child.on("error", reject);
          child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(err))));
        }),
    ),
  );
  assert.deepEqual(results.filter((r) => r === "taken").length, 1, results.join(","));
  assert.deepEqual(results.filter((r) => r === "held").length, 3, results.join(","));
  const holder = originLocks(a).holder("claims/issue-1");
  assert.ok(holder !== undefined && holder !== null);
  assert.equal(results[Number(holder.runId.slice(1))], "taken");
});

test("origin の印：origin がなければ、印を作れない理由を LockError で返す", () => {
  const dir = join(workDir, "no-origin");
  git(["init", "--quiet", dir], workDir);
  assert.throws(() => originLocks(dir).tryTake(MERGE_LOCK_NAME, owner("x")), LockError);
});

test("順番を待つ：印が消えたら取る。持ち主は 1 回だけ知らせる。安全の上限を過ぎたら null", async () => {
  const { a, b } = clones("wait");
  const held = originLocks(a).tryTake(MERGE_LOCK_NAME, owner("first"));
  assert.equal(held.kind, "taken");
  const clock = fakeClock();
  const told: (LockOwner | null)[] = [];
  const timedOut = await waitForLock(
    originLocks(b),
    MERGE_LOCK_NAME,
    owner("second"),
    { pollMs: 10, timeoutMs: 30 },
    (o) => told.push(o),
    clock,
  );
  assert.equal(timedOut, null);
  assert.deepEqual(told, [owner("first")]);

  // 待っている間に先の持ち主が放すと取れる
  let polls = 0;
  const releasing = {
    now: () => clock.now(),
    sleep: async (ms: number) => {
      polls++;
      if (polls === 2 && held.kind === "taken") await held.release();
      await clock.sleep(ms);
    },
  };
  const got = await waitForLock(
    originLocks(b),
    MERGE_LOCK_NAME,
    owner("second"),
    { pollMs: 10, timeoutMs: 10_000 },
    () => {},
    releasing,
  );
  assert.ok(got !== null);
  assert.deepEqual(originLocks(a).holder(MERGE_LOCK_NAME), owner("second"));
  await got.release();
  assert.equal(originLocks(a).holder(MERGE_LOCK_NAME), undefined);
});

test("お試しモードの印：git の共通ディレクトリの下のファイルを排他で作る", async () => {
  const dir = join(workDir, "local");
  git(["init", "--quiet", dir], workDir);
  const locks = localLocks(dir);
  const name = claimLockName(3);
  const first = locks.tryTake(name, owner("one", "local"));
  assert.equal(first.kind, "taken");
  assert.deepEqual(locks.tryTake(name, owner("two")), {
    kind: "held",
    owner: owner("one", "local"),
  });
  assert.match(locks.where(name), /okloom[\\/]locks[\\/]claims[\\/]issue-3$/);
  if (first.kind === "taken") await first.release();
  assert.equal(locks.holder(name), undefined);
  assert.equal(locks.tryTake(name, owner("two")).kind, "taken");
  assert.equal(locks.remove(name), true);
  assert.equal(locks.remove(name), false);
  // 書けなければ、持ち主を読めない印を残さない（#461）
  const restore = failRecordWrites(/"three"/);
  try {
    assert.throws(() => locks.tryTake(name, owner("three")), /順番の印.*ENOSPC/);
  } finally {
    restore();
  }
  assert.equal(locks.tryTake(name, owner("four")).kind, "taken");
});

test("持ち主の表示", () => {
  assert.equal(
    formatOwner(owner("20261220T000000Z-abcdef", "alice")),
    "実行 ID 20261220T000000Z-abcdef・alice・2026-12-20T00:00:00.000Z に取った",
  );
  assert.equal(formatOwner(null), "持ち主は読めません");
});

/** origin の git-receive-pack を、受け取って済ませた後に返事を捨てて失敗で終わるものに替える */
function loseReplies(clone: string): void {
  const script = join(dirname(clone), "lost.mjs");
  writeFileSync(
    script,
    `import { spawn } from "node:child_process";
const child = spawn("git", ["receive-pack", process.argv.at(-1)], { stdio: ["pipe", "pipe", "inherit"] });
let received = false;
process.stdin.on("data", (data) => { received = true; child.stdin.write(data); });
process.stdin.on("end", () => child.stdin.end());
child.stdout.on("data", (data) => { if (!received) process.stdout.write(data); });
child.on("close", () => process.exit(1));
`,
  );
  const slash = (path: string): string => path.replaceAll("\\", "/");
  git(
    ["config", "remote.origin.receivepack", `"${slash(process.execPath)}" "${slash(script)}"`],
    clone,
  );
}

test("origin の印：push の返事だけが失われても、参照が自分の作ったものなら取れたと扱い、外すときも消えていれば終わる（#468）", async () => {
  const { a, b } = clones("lost-reply");
  loseReplies(a);
  const name = claimLockName(5);
  const clock = fakeClock();
  const locks = originLocks(a, process.env, assert.fail, clock);
  const taken = locks.tryTake(name, owner("run-a"));
  assert.equal(taken.kind, "taken");
  assert.deepEqual(originLocks(b).holder(name), owner("run-a"));
  if (taken.kind === "taken") await taken.release();
  assert.equal(originLocks(b).holder(name), undefined);
  assert.equal(clock.sleeps(), 0);

  // ほかの実行の印なら、同じ持ち主の文でも取れたとは扱わない
  assert.equal(originLocks(b).tryTake(name, owner("run-a")).kind, "taken");
  assert.deepEqual(locks.tryTake(name, owner("run-a")), { kind: "held", owner: owner("run-a") });
});

test("origin の印：外せなければ 3 回まで試し、okloom clean のコマンドを示す（#468）", async () => {
  const { a, b } = clones("stuck");
  const clock = fakeClock();
  const warned: string[] = [];
  const locks = originLocks(a, process.env, (text) => warned.push(text), clock);
  const claim = locks.tryTake(claimLockName(12), owner("run-a"));
  assert.equal(claim.kind, "taken");
  // origin が push を受け付けなくなった
  const hook = join(
    git(["rev-parse", "--absolute-git-dir"], join(dirname(a), "remote.git")),
    "hooks",
  );
  mkdirSync(hook, { recursive: true });
  writeFileSync(join(hook, "pre-receive"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  if (claim.kind === "taken") await claim.release();
  assert.equal(clock.now(), 2_000);
  assert.equal(warned.length, 1);
  assert.match(warned[0] ?? "", /okloom clean --claim 12 で外してください/);
  assert.deepEqual(originLocks(b).holder(claimLockName(12)), owner("run-a"));
});

test("印を消す：示した持ち主と違っていれば消さない（#468）", () => {
  const { a, b } = clones("shown");
  const dir = join(workDir, "shown-local");
  git(["init", "--quiet", dir], workDir);
  for (const [take, clean] of [
    [originLocks(a), originLocks(b)],
    [localLocks(dir), localLocks(dir)],
  ] as const) {
    assert.equal(take.tryTake(MERGE_LOCK_NAME, owner("new")).kind, "taken");
    assert.equal(clean.remove(MERGE_LOCK_NAME, owner("old")), false, clean.kind);
    assert.deepEqual(clean.holder(MERGE_LOCK_NAME), owner("new"), clean.kind);
    assert.equal(clean.remove(MERGE_LOCK_NAME, owner("new")), true, clean.kind);
  }
});

test("手元の印：放すとき読めなければ、自分のものと確かめられるまで消さない（#468）", async () => {
  const dir = mkdtempSync(join(workDir, "release-"));
  const file = join(dir, "lock");
  // 読めない（ディレクトリになっている）間は消さず、試し直す
  mkdirSync(file);
  const clock = fakeClock();
  assert.equal(await releaseFile(file, "own", clock), false);
  assert.equal(clock.now(), 2_000);
  assert.ok(existsSync(file));
  rmSync(file, { recursive: true });
  assert.equal(await releaseFile(file, "own", clock), true, "もうない");
  writeFileSync(file, "other");
  assert.equal(await releaseFile(file, "own", clock), true, "ほかの実行のもの");
  assert.equal(readFileSync(file, "utf8"), "other");
  writeFileSync(file, "own");
  assert.equal(await releaseFile(file, "own", clock), true);
  assert.equal(existsSync(file), false);
  assert.equal(clock.now(), 2_000);
});

test("origin の印：作るのを断られた失敗は、つながらない失敗と見分けられる（#468）", () => {
  const { a } = clones("refused");
  const remote = join(dirname(a), "remote.git");
  const hooks = join(git(["rev-parse", "--absolute-git-dir"], remote), "hooks");
  mkdirSync(hooks, { recursive: true });
  writeFileSync(join(hooks, "pre-receive"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  assert.throws(() => originLocks(a).tryTake(claimLockName(1), owner("run-a")), LockRefusedError);
  git(["config", "remote.origin.url", join(dirname(a), "missing.git")], a);
  assert.throws(
    () => originLocks(a).tryTake(claimLockName(1), owner("run-a")),
    (error) => error instanceof LockError && !(error instanceof LockRefusedError),
  );
});

test("お試しモードの取り込みの印を外すコマンドは --local を付ける（#468）", () => {
  assert.equal(cleanLockCommand(claimLockName(7), "origin"), "okloom clean --claim 7");
  assert.equal(cleanLockCommand(claimLockName(7), "local"), "okloom clean --claim 7 --local");
  assert.equal(cleanLockCommand(MERGE_LOCK_NAME, "local"), "okloom clean --merge-lock");
});

test("okloom clean --claim は origin の印だけを、--local を付けるとお試しモードの印だけを消す（#468）", async () => {
  const { a } = clones("clean");
  const name = claimLockName(7);
  const [origin, local] = [originLocks(a), localLocks(a)];
  const out: string[] = [];
  const output = {
    stdout: (text: string) => void out.push(text),
    stderr: (text: string) => void out.push(text),
  };
  const clean = async (...args: string[]): Promise<string> => {
    out.length = 0;
    const code = await cleanCommand(args, output, a);
    return `${code}: ${out.join("")}`;
  };
  const held = () => [origin.holder(name)?.runId, local.holder(name)?.runId];
  assert.equal(origin.tryTake(name, owner("run-o")).kind, "taken");
  assert.equal(local.tryTake(name, owner("run-l")).kind, "taken");
  assert.match(await clean("--claim", "7"), /^0: 印を消しました: origin の .*run-o/);
  assert.deepEqual(held(), [undefined, "run-l"]);
  assert.equal(origin.tryTake(name, owner("run-o")).kind, "taken");
  assert.match(await clean("--claim", "7", "--local"), /^0: 印を消しました: .*run-l/);
  assert.deepEqual(held(), ["run-o", undefined]);

  assert.match(await clean("--local"), /^1: .*--claim と一緒に/);
  git(["remote", "remove", "origin"], a);
  assert.equal(local.tryTake(name, owner("run-l")).kind, "taken");
  assert.match(await clean("--claim", "7"), /^1: .*--local を付けて/);
  assert.deepEqual(local.holder(name), owner("run-l"));
});
