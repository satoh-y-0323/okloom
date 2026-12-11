import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  analyzeEval,
  analyzeRuns,
  buildReport,
  type EvalRunSummary,
  failuresCommand,
  formatFailuresTable,
  readEvalRuns,
} from "./failures.ts";
import type { LoadedRun, RunRecord } from "./records.ts";
import { TRIAL_FAILURE_CASES } from "./testing/failure-cases.ts";

const workDir = mkdtempSync(join(tmpdir(), "okloom-failures-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

const loaded = (run: RunRecord): LoadedRun => ({
  dir: join(workDir, "none", run.runId),
  run,
  stopHook: [],
  preToolUseHook: [],
});

const trialRuns = TRIAL_FAILURE_CASES.map((c) => loaded(c.run));

test("okloom run の実行記録：期間で絞り、失敗だけを分類する。採点の実行は数えない", () => {
  const evalRun = {
    ...(TRIAL_FAILURE_CASES[0]?.run as RunRecord),
    runId: "eval-run",
    eval: { id: "e", caseId: "c", round: 1 },
  };
  const all = analyzeRuns([...trialRuns, loaded(evalRun)], { since: null, until: null });
  assert.equal(all.total, TRIAL_FAILURE_CASES.length);
  assert.equal(all.failures.length, 6);
  // M3 だけ（2026-12-11 以後）
  const m3 = analyzeRuns(trialRuns, { since: new Date("2026-12-11T00:00:00Z"), until: null });
  assert.equal(m3.total, 2);
  assert.deepEqual(
    m3.failures.map((f) => f.runId),
    ["20261211T045742Z-3f4373"],
  );
});

const evalRun = (change: Partial<EvalRunSummary>): EvalRunSummary => ({
  caseId: "case",
  round: 1,
  expect: "solved",
  runId: "run",
  runRecord: "/x/run.json",
  status: "passed",
  outcome: "solved",
  reason: null,
  outcomeMatches: true,
  matched: true,
  checks: [],
  ...change,
});

test("採点：点数に数えなかった回だけを分類し、run.json がない回はランナーの失敗にする", () => {
  const record = TRIAL_FAILURE_CASES[0]?.run as RunRecord;
  const result = analyzeEval(
    [
      evalRun({ caseId: "ok", runId: "a" }),
      evalRun({
        caseId: "stuck",
        runId: record.runId,
        status: "needs_human",
        outcome: "escalated",
        outcomeMatches: false,
        matched: false,
      }),
      evalRun({
        caseId: "unstarted",
        runId: "c",
        runRecord: null,
        status: "failed",
        outcome: "aborted",
        reason: "worktree を作れません",
        outcomeMatches: false,
        matched: false,
      }),
    ],
    [loaded(record)],
  );
  assert.equal(result.total, 3);
  assert.deepEqual(
    result.failures.map((f) => [f.caseId, f.cause.id, f.cause.detail]),
    [
      ["stuck", "evaluator.fail", "完了条件 1 が不合格"],
      ["unstarted", "runner.failed", "worktree を作れません"],
    ],
  );
});

function writeResult(name: string, value: unknown): string {
  const dir = join(workDir, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "result.json"), JSON.stringify(value));
  return dir;
}

test("採点の結果は版 1・2・3 を読み、それ以外と形の崩れたものは読まない", () => {
  const runs = [evalRun({})];
  assert.equal(readEvalRuns(writeResult("v1", { version: 1, runs })).length, 1);
  assert.equal(readEvalRuns(writeResult("v2", { version: 2, runs })).length, 1);
  assert.equal(readEvalRuns(writeResult("v3", { version: 3, runs })).length, 1);
  assert.throws(() => readEvalRuns(writeResult("v4", { version: 4, runs })), /版 1・2・3/);
  assert.throws(
    () => readEvalRuns(writeResult("broken", { version: 2, runs: [{ caseId: 1 }] })),
    /runs\[0\] の形が崩れています/,
  );
  assert.throws(() => readEvalRuns(join(workDir, "nothing")), /がありません/);
});

test("表：原因を多い順に、代表の事例と、決定論と申告を分けた節で出す", () => {
  const { total, failures } = analyzeRuns(trialRuns, { since: null, until: null });
  const report = buildReport({
    source: { kind: "runs", dir: "/runs" },
    period: { since: null, until: null },
    total,
    failures,
    now: new Date("2026-12-11T12:00:00Z"),
  });
  assert.equal(report.version, 1);
  assert.equal(report.failed, 6);
  const table = formatFailuresTable(report);
  assert.match(table, /実行 11 回のうち、失敗 6 回。/);
  assert.match(
    table,
    /\| 1 \| 評価役 ③：完了条件を満たさないと判定した \| `evaluator\.fail` \| 2 \| `20261210T111359Z-fad80c`（#47）、`20261211T045742Z-3f4373`（#2） \|/,
  );
  assert.match(
    table,
    /## 作業役と評価役の申告（LLM。確かめていない。決定論の分類には使っていない）/,
  );
  assert.match(
    table,
    /\| 4 \| 検証に合格した後（記録し直し・push・PR の作成）で止まった \| `publish\.failed` \| 1 \|/,
  );
  // 失敗ごとの表の根拠は | を崩さない
  assert.match(table, /`20261210T164524Z-23ce3b`（#80） \| needs_human \| `budget\.cost` \|/);

  const evalTable = formatFailuresTable(
    buildReport({
      source: { kind: "eval", evalId: "E1", dir: "/evals/E1" },
      period: null,
      total: 0,
      failures: [],
      now: new Date("2026-12-11T12:00:00Z"),
    }),
  );
  assert.match(evalTable, /# 失敗の原因（採点 E1）/);
  assert.match(evalTable, /点数に数えなかった回 0 回/);
  assert.match(evalTable, /なし/);
});

test("コマンド：引数の誤りは 1 で終わり、説明を出す", () => {
  const out: string[] = [];
  const err: string[] = [];
  const output = { stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t) };
  assert.equal(failuresCommand(["--help"], output, workDir), 0);
  assert.match(out.join(""), /使い方: okloom failures/);
  assert.equal(failuresCommand(["--eval", "E1", "--since", "2026-12-01"], output, workDir), 1);
  assert.match(err.join(""), /--eval と一緒には使えません/);
  assert.equal(failuresCommand(["--eval", "../x"], output, workDir), 1);
  assert.match(err.join(""), /採点 ID として読めません/);
  assert.equal(failuresCommand(["--since", "きのう"], output, workDir), 1);
  assert.match(err.join(""), /時刻として読めません/);
  assert.equal(failuresCommand(["--unknown"], output, workDir), 1);
});
