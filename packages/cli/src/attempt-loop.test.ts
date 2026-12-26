/**
 * 試行のループ（run.ts の attemptLoop）が、サンドボックスを開いた所で止まる場面（docs/decisions.md「#461」）。srt を差し替えて、
 * 決まった順番で起こす。ループの本体は `okloom run` の E2E で確かめる
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { validateConfig } from "./config.ts";
import type { EnvironmentFailureRecord, RunRecord } from "./records.ts";
import { attemptLoop, type LoopContext, openWorktreeSandbox, RunLog } from "./run.ts";
import { LogWriteError, UnsafePathError } from "./safe-write.ts";
import { SANDBOX_LOST, SandboxLostError } from "./sandbox.ts";
import { failRecordWrites } from "./testing/fail-log-writes.ts";
import { TRIAL_FAILURE_CASES } from "./testing/failure-cases.ts";
import { fakeManager } from "./testing/fake-srt-manager.ts";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "okloom-attempt-loop-")));
after(() => rmSync(root, { recursive: true, force: true }));

const [sample] = TRIAL_FAILURE_CASES;
assert.ok(sample);
const running: RunRecord = {
  ...sample.run,
  status: "running",
  finishedAt: null,
  durationMs: null,
  reason: null,
  attempts: [],
  approval: null,
  merge: null,
  pullRequest: null,
  environmentFailure: null,
  quarantined: false,
};

let count = 0;
function loop(srt: LoopContext["srt"], sandbox: "enforce" | "observe" = "enforce") {
  const dir = join(root, String(++count));
  const worktree = join(dir, "work");
  const runDir = join(dir, "run");
  mkdirSync(runDir, { recursive: true });
  const git = (...args: string[]): string => {
    const id = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
    const result = spawnSync("git", [...id, ...args], { cwd: dir, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git("init", "--quiet", worktree);
  git("-C", worktree, "commit", "--quiet", "--allow-empty", "-m", "init");
  const checked = validateConfig({
    version: 1,
    // 動かせば落ちるので、起動しなかったことが結末から分かる
    setup: ["exit 1"],
    check: { commands: ["exit 1"] },
    e2e: { commands: ["exit 1"], evidence: ["evidence/"] },
    protectedPaths: [],
    issueLabels: ["okloom"],
    modes: { sandbox },
  });
  assert.ok(checked.ok, JSON.stringify(checked));
  const { config } = checked;
  const errors: string[] = [];
  const log = new RunLog(runDir, running, (text) => errors.push(text));
  const returned: EnvironmentFailureRecord[] = [];
  const context = {
    config,
    projectDir: ".",
    baseCommit: git("-C", worktree, "rev-parse", "HEAD"),
    worktree,
    runDir,
    env: {},
    srt,
    output: { stdout: () => {}, stderr: (text: string) => errors.push(text) },
    log,
    outlet: {
      handOff: (headline: string) => assert.fail(headline),
      returnIssue: (failure: EnvironmentFailureRecord) => {
        returned.push(failure);
        return 1;
      },
      passed: () => assert.fail("合格した"),
    },
  } as unknown as LoopContext;
  return { context, log, returned, errors };
}

test("サンドボックスを開いた直後の記録を書けなくても、閉じて srt を片付け、環境の失敗として戻す（#461）", async () => {
  const fake = fakeManager();
  const { context, returned, errors } = loop(fake.srt);
  const restore = failRecordWrites(/"sandbox"/);
  try {
    assert.equal(await attemptLoop(context), 1, errors.join(""));
  } finally {
    restore();
  }
  assert.deepEqual(
    returned.map(({ kind }) => kind),
    ["log_unwritable"],
  );
  assert.deepEqual(fake.events, ["始める", "片付ける"]);
});

test("enforce で、使えていた srt を使えなければ、何も起動せずに環境の失敗として戻す。observe は続ける（#461）", async () => {
  const fake = fakeManager();
  const first = await openWorktreeSandbox(loop(fake.srt).context);
  assert.equal(first.status, "active", first.record().reason ?? "");
  fake.manager.wrapWithSandbox = async () => {
    throw new Error("動かない");
  };
  const { context, log, returned, errors } = loop(fake.srt);
  assert.equal(await attemptLoop(context), 1, errors.join(""));
  assert.deepEqual(
    returned.map(({ kind }) => kind),
    ["sandbox_lost"],
  );
  assert.match(returned[0]?.reason ?? "", /包まずには動かさず/);
  const { sandbox } = log.record;
  assert.equal(sandbox?.lost, true);
  // 包まずに動かしたとは書かない
  assert.equal(sandbox?.unverified.includes(SANDBOX_LOST), false);
  // 採点なども同じ入り口で止まる
  await assert.rejects(openWorktreeSandbox(loop(fake.srt).context), SandboxLostError);
  await first.close();
  const observed = await openWorktreeSandbox(loop(fake.srt, "observe").context);
  assert.equal(observed.status, "unavailable");
  assert.equal(observed.record().lost, true);
});

test("enforce でも、一度も使えていない srt なら、いままでどおり理由を記録して外で動かす（#461）", async () => {
  const fake = fakeManager({
    wrapWithSandbox: async () => {
      throw new Error("動かない");
    },
  });
  const session = await openWorktreeSandbox(loop(fake.srt).context);
  assert.equal(session.status, "unavailable");
  assert.equal("lost" in session.record(), false);
});

test("どの例外で止まっても、ステージングの片付けが落ちていれば人に回す。片付いていれば、そのまま投げる（#461）", async () => {
  for (const status of ["failed", "done"] as const) {
    const { context, log } = loop(undefined);
    const failedCommands = status === "failed" ? ["node cleanup.mjs"] : [];
    log.update({
      staging: {
        dir: "staging-1",
        name: "okloom-test-1",
        headCommit: context.baseCommit,
        outcome: "verify_failed",
        reason: "リンクに替わっていた",
        identity: "matched",
        steps: [],
        cleanup: { status, failedCommands },
        evidence: [],
        startedAt: running.startedAt,
        durationMs: 1,
      },
    });
    const headlines: string[] = [];
    const stopped = attemptLoop({
      ...context,
      get env(): NodeJS.ProcessEnv {
        throw new UnsafePathError("リンクに替わっていた");
      },
      outlet: {
        ...context.outlet,
        handOff: (headline: string) => {
          headlines.push(headline);
          return 1;
        },
      },
    });
    if (status === "failed") {
      assert.equal(await stopped, 1);
      assert.match(
        headlines.join(""),
        /リンクに替わっていた。.*okloom-test-1.*node cleanup\.mjs.*残った資源/,
      );
    } else {
      await assert.rejects(stopped, UnsafePathError);
      assert.deepEqual(headlines, []);
    }
  }
});

test("実行記録：前に書けなかったことで、別の失敗を飲み込まない（#461）", () => {
  const { log, errors } = loop(undefined);
  const restore = failRecordWrites(/./);
  try {
    assert.equal(log.keep({}), false);
    assert.throws(() => log.update({}), LogWriteError);
  } finally {
    restore();
  }
  assert.ok(log.problem);
  assert.match(errors.join(""), /ENOSPC/);
  // 形の崩れは、ディスクの失敗ではない
  assert.throws(() => log.keep({ status: "x" as RunRecord["status"] }), /形が崩れています/);
  assert.equal(log.problem, null);
  assert.equal(log.keep({ status: "running" }), true);
});
