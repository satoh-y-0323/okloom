import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { summarizeRun } from "./trial-summary.ts";

const root = mkdtempSync(join(tmpdir(), "okloom-trial-summary-"));
after(() => rmSync(root, { recursive: true, force: true }));

function write(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
}

test("実行記録と hook の記録から、試行ごとの時間・費用と hook の判定の回数をまとめる", () => {
  const runs = join(root, "runs");
  const gitDir = join(root, "git");
  const id = "20261210T000000Z-abcdef";
  const dir = join(runs, id);
  write(join(dir, "run.json"), {
    version: 2,
    runId: id,
    startedAt: "2026-12-10T00:00:00.000Z",
    finishedAt: "2026-12-10T00:05:00.400Z",
    projectDir: "examples/cli-py",
    issue: { number: 40, title: "t", url: "u" },
    status: "pr_created",
    pullRequest: "https://github.com/o/r/pull/42",
    attempts: [
      {
        attempt: 1,
        worker: { record: "worker-1.json", outcome: "ok", costUsd: 0.5 },
        gate: { dir: "gate-1", ok: false, stage: "e2e", kind: "command_failed" },
        evaluator: null,
        outcome: "gate_failed",
      },
      {
        attempt: 2,
        worker: { record: "worker-2.json", outcome: "ok", costUsd: 0.25 },
        gate: { dir: "gate-2", ok: true, stage: null, kind: null },
        evaluator: { dir: "evaluator-2", status: "pass", costUsd: 0.125 },
        outcome: "passed",
      },
    ],
  });
  write(join(dir, "worker-1.json"), { durationMs: 61_400, output: { num_turns: 7 } });
  write(join(dir, "gate-1", "gate.json"), { durationMs: 9_000 });
  write(join(dir, "worker-2.json"), { durationMs: 30_000, output: { num_turns: 3 } });
  write(join(dir, "gate-2", "gate.json"), { durationMs: 8_000 });
  write(join(dir, "evaluator-2", "claude.json"), { durationMs: 20_000 });
  const hooks = join(gitDir, "okloom", "runs", id);
  write(
    join(hooks, "stop-hook.jsonl"),
    `${JSON.stringify({ decision: "block" })}\n${JSON.stringify({ decision: "pass" })}\n${JSON.stringify({ decision: "pass" })}\n`,
  );
  write(
    join(hooks, "pre-tool-use-hook.jsonl"),
    `${JSON.stringify({ decision: "deny", hits: [{ path: "tests/e2e/x.py" }] })}\n`,
  );

  const summary = summarizeRun(runs, gitDir, id);
  assert.deepEqual(summary, {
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
      },
      {
        attempt: 2,
        outcome: "passed",
        worker: { outcome: "ok", seconds: 30, turns: 3, costUsd: 0.25 },
        gate: "ok",
        gateSeconds: 8,
        evaluator: { status: "pass", seconds: 20, costUsd: 0.125 },
      },
    ],
    costUsd: 0.88,
    pullRequest: "https://github.com/o/r/pull/42",
    stopHook: { block: 1, pass: 2 },
    preToolUseHook: { deny: 1 },
    deniedPaths: ["tests/e2e/x.py"],
  });
});

test("run.json のない実行 ID は null", () => {
  assert.equal(summarizeRun(join(root, "runs"), join(root, "git"), "none"), null);
});
