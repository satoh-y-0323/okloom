/**
 * チームで使う印（remote-lock.ts。decisions.md「#334」）を、手元の bare リポジトリを origin にした 2 つの clone と、
 * お試しモードの手元のファイルで確かめる
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  claimLockName,
  formatOwner,
  LockError,
  type LockOwner,
  localLocks,
  MERGE_LOCK_NAME,
  originLocks,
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
