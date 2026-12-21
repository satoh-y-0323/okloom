import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { main } from "./trial-summary.ts";

const root = mkdtempSync(join(tmpdir(), "okloom-trial-summary-"));
after(() => rmSync(root, { recursive: true, force: true }));

function write(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
}

const id = "20261210T000000Z-abcdef";
const runs = join(root, "runs");
const dir = join(runs, id);
write(join(dir, "run.json"), {
  version: 3,
  runId: id,
  repoRoot: "/repo",
  projectDir: "examples/cli-py",
  base: { branch: "main", commit: "b".repeat(40) },
  issue: { number: 40, title: "t", url: "u" },
  branch: `okloom/issue-40-${id}`,
  worktree: "/wt",
  maxFailures: 3,
  startedAt: "2026-12-10T00:00:00.000Z",
  finishedAt: "2026-12-10T00:05:00.400Z",
  durationMs: 300_400,
  status: "pr_created",
  reason: null,
  attempts: [
    {
      attempt: 1,
      startedAt: "2026-12-10T00:00:00.000Z",
      finishedAt: "2026-12-10T00:01:10.400Z",
      durationMs: 70_400,
      worker: {
        record: "worker-1.json",
        outcome: "ok",
        reason: null,
        durationMs: 61_400,
        numTurns: 7,
        costUsd: 0.5,
        sessionId: "s1",
      },
      headCommit: "1".repeat(40),
      gate: {
        dir: "gate-1",
        ok: false,
        stage: "e2e",
        kind: "command_failed",
        reason: "落ちた",
        durationMs: 9_000,
      },
      evaluator: null,
      outcome: "gate_failed",
      feedback: "落ちた",
    },
    {
      attempt: 2,
      startedAt: "2026-12-10T00:01:10.400Z",
      finishedAt: "2026-12-10T00:02:08.400Z",
      durationMs: 58_000,
      worker: {
        record: "worker-2.json",
        outcome: "ok",
        reason: null,
        durationMs: 30_000,
        numTurns: 3,
        costUsd: 0.25,
        sessionId: "s2",
      },
      headCommit: "2".repeat(40),
      gate: { dir: "gate-2", ok: true, stage: null, kind: null, reason: null, durationMs: 8_000 },
      evaluator: {
        dir: "evaluator-2",
        status: "pass",
        reason: "ok",
        durationMs: 20_000,
        costUsd: 0.125,
      },
      outcome: "passed",
      feedback: null,
      observed: [{ target: "e2e", kind: "command_failed", reason: "落ちたが observe" }],
      reports: [{ role: "worker", target: "gate", detail: "d" }],
    },
  ],
  commits: ["1".repeat(40), "2".repeat(40)],
  pullRequest: "https://github.com/o/r/pull/42",
  approval: { autoMerge: true, hits: [], changedFiles: 2, changedLines: 10 },
  merge: {
    status: "merged",
    reason: null,
    startedAt: "2026-12-10T00:04:00.000Z",
    finishedAt: "2026-12-10T00:05:00.000Z",
    lockWaitMs: 0,
    rounds: [
      {
        round: 1,
        base: "c".repeat(40),
        commit: "3".repeat(40),
        gate: {
          dir: "merge-1",
          ok: true,
          stage: null,
          kind: null,
          reason: null,
          durationMs: 5_000,
        },
        approval: { autoMerge: true, hits: [], changedFiles: 2, changedLines: 10 },
        outcome: "merged",
      },
    ],
    mergeCommit: "4".repeat(40),
    afterMerge: {
      commit: "4".repeat(40),
      gate: { dir: "merge-1", ok: true, stage: null, kind: null, reason: null, durationMs: 5_000 },
      issue: null,
    },
  },
  budget: { maxCostUsd: 5, maxDurationMs: 3_600_000, exceeded: null },
  modes: {
    check: "enforce",
    e2e: "observe",
    evaluator: "enforce",
    stopHook: "enforce",
    preToolUseHook: "enforce",
  },
});
const stop = (decision: string) =>
  JSON.stringify({
    time: "2026-12-10T00:01:00.000Z",
    sessionId: "s1",
    decision,
    blocks: 1,
    problems: [],
  });
write(join(dir, "stop-hook.jsonl"), `${stop("block")}\n${stop("pass")}\n${stop("pass")}\n`);
write(
  join(dir, "pre-tool-use-hook.jsonl"),
  `${JSON.stringify({
    time: "2026-12-10T00:00:30.000Z",
    sessionId: "s1",
    toolName: "Bash",
    decision: "deny",
    hits: [{ path: "tests/e2e/x.py", protectedBy: "保護されたパス" }],
    problems: [],
  })}\n`,
);
// M1 の記録（版 2）と、hook の記録だけが残った実行
write(join(runs, "20261209T000000Z-000000", "run.json"), {
  version: 2,
  runId: "20261209T000000Z-000000",
});
write(join(runs, "20261209T000001Z-000000", "stop-hook.jsonl"), `${stop("pass")}\n`);

function run(args: string[]): { code: number; out: string; err: string } {
  let out = "";
  let err = "";
  const code = main(
    args,
    (text) => {
      out += text;
    },
    (text) => {
      err += text;
    },
    root,
  );
  return { code, out, err };
}

test("実行記録と hook の記録（同じ場所）から、試行ごとの時間・費用と hook の判定の回数をまとめる", () => {
  const { code, out, err } = run(["--runs", runs]);
  assert.equal(code, 0);
  const lines = out.trim().split("\n");
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0] ?? ""), {
    runId: id,
    issue: 40,
    title: "t",
    projectDir: "examples/cli-py",
    status: "pr_created",
    seconds: 300,
    attempts: [
      {
        attempt: 1,
        outcome: "gate_failed",
        worker: { outcome: "ok", seconds: 61, turns: 7, costUsd: 0.5 },
        gate: "e2e/command_failed",
        gateSeconds: 9,
        evaluator: null,
        observed: [],
      },
      {
        attempt: 2,
        outcome: "passed",
        worker: { outcome: "ok", seconds: 30, turns: 3, costUsd: 0.25 },
        gate: "ok",
        gateSeconds: 8,
        evaluator: { status: "pass", seconds: 20, costUsd: 0.125 },
        observed: ["e2e/command_failed"],
      },
    ],
    costUsd: 0.88,
    pullRequest: "https://github.com/o/r/pull/42",
    stopHook: { block: 1, pass: 2 },
    preToolUseHook: { deny: 1 },
    deniedPaths: ["tests/e2e/x.py"],
    approval: { autoMerge: true, hits: [] },
    merge: {
      status: "merged",
      reason: null,
      rounds: [{ round: 1, outcome: "merged", gate: "ok" }],
      mergeCommit: "4".repeat(40),
      afterMerge: "ok",
    },
    budget: { maxCostUsd: 5, exceeded: null },
    // テストの品質の段（#347）より前の記録は、その段を off と読む
    nonEnforce: ["e2e=observe", "testQuality=off", "sandbox=off"],
    reports: 1,
  });
  // 読めない記録は、理由を標準エラーに出して飛ばす
  assert.match(err, /20261209T000000Z-000000\/run.json: 版 2 の記録です/);
  assert.match(err, /20261209T000001Z-000000\/run.json: run.json がありません/);
});

test("実行 ID を指定すると、その実行だけをまとめる", () => {
  const { code, out, err } = run(["--runs", runs, "none"]);
  assert.equal(code, 0);
  assert.equal(out, "");
  assert.match(err, /none\/run.json: 実行記録のディレクトリがありません/);
});

test("--runs を省くと、いまのディレクトリのリポジトリから決める。リポジトリの外なら使い方を出す", () => {
  const { code, err } = run([]);
  assert.equal(code, 2);
  assert.match(err, /git の共通ディレクトリがわかりません[\s\S]*使い方/);
});
