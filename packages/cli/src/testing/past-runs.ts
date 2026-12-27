/** check と E2E の時間（test-times.ts）のテストに使う、PR まで進んだ過去の実行の記録（#466） */
import { mkdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import type { AttemptRecord, GateSummary, RunRecord } from "../records.ts";
import { conditionsOf } from "../test-times.ts";

export type PastRun = {
  /** 何番目の実行か（1 から）。実行 ID・日付・Issue の番号を決める */
  readonly n: number;
  readonly checkMs: number;
  readonly e2eMs: number;
  readonly projectDir?: string;
  readonly check?: readonly string[];
  readonly e2e?: readonly string[];
  readonly gate?: Partial<GateSummary>;
  readonly attempt?: Partial<AttemptRecord>;
  readonly change?: Partial<RunRecord>;
};

/** 条件は、このテストを動かしているマシンから読む */
export function pastRun(p: PastRun): RunRecord {
  const at = new Date(Date.UTC(2026, 0, p.n)).toISOString();
  const attempt: AttemptRecord = {
    attempt: 1,
    startedAt: at,
    finishedAt: at,
    durationMs: 1,
    worker: {
      record: "worker-1.json",
      outcome: "ok",
      reason: null,
      durationMs: 1,
      numTurns: 1,
      costUsd: 0.1,
      sessionId: null,
    },
    headCommit: "0".repeat(40),
    gate: {
      dir: "gate-1",
      ok: true,
      stage: null,
      kind: null,
      reason: null,
      durationMs: p.checkMs + p.e2eMs,
      stages: [
        {
          stage: "check",
          commands: p.check ?? ["node check.mjs"],
          durationMs: p.checkMs,
          outcome: "passed",
        },
        {
          stage: "e2e",
          commands: p.e2e ?? ["node e2e.mjs"],
          durationMs: p.e2eMs,
          outcome: "passed",
        },
      ],
      ...p.gate,
    },
    evaluator: null,
    outcome: "passed",
    feedback: null,
    observed: [],
    reports: [],
    traces: [],
    inspections: [],
    ...p.attempt,
  };
  return {
    version: 3,
    runId: `20260101T000000Z-${String(p.n).padStart(6, "0")}`,
    repoRoot: "repo",
    projectDir: p.projectDir ?? "app",
    base: { branch: "main", commit: "0".repeat(40) },
    issue: { number: 9000 + p.n, title: "past", url: `https://example.com/issues/${9000 + p.n}` },
    branch: `okloom/past-${p.n}`,
    worktree: "past-worktree",
    maxFailures: 3,
    startedAt: at,
    finishedAt: at,
    durationMs: 1,
    status: "pr_created",
    reason: null,
    attempts: [attempt],
    commits: [],
    pullRequest: `https://example.com/pull/${9000 + p.n}`,
    approval: null,
    merge: null,
    budget: null,
    modes: null,
    verification: null,
    retryOf: null,
    environmentFailure: null,
    quarantined: false,
    readiness: null,
    eval: null,
    strategy: null,
    incident: null,
    investigation: null,
    stop: null,
    launchedBy: { login: "alice", host: hostname() },
    conditions: conditionsOf(1),
    ...p.change,
  };
}

/** 実行記録の置き場所に書く */
export function writePastRun(runsDir: string, run: RunRecord): void {
  const dir = join(runsDir, run.runId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "run.json"), JSON.stringify(run));
}
