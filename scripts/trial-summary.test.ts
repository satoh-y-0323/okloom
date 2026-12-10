import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseResults, summarizeRun, totalRuns } from "./trial-summary.ts";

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

const script = fileURLToPath(new URL("./trial-summary.ts", import.meta.url));
const repoRoot = join(dirname(script), "..");

function runTotal(path: string) {
  return spawnSync(process.execPath, [script, "--total", path], { encoding: "utf8" });
}

test("合計は実行の数・結末ごとの数・時間・費用を足す。seconds が null の行は時間に入れず、費用は 2 桁に丸める", () => {
  const line = (status: string, seconds: number | null, costUsd: number) =>
    JSON.stringify({ runId: "x", status, seconds, costUsd });
  const { runs, errors } = parseResults(
    `${line("pr_created", 100, 0.1)}\r\n\n${line("needs_human", null, 0.2)}\n${line("pr_created", 50, 0.004)}\n`,
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(totalRuns(runs), {
    runs: 3,
    statuses: { pr_created: 2, needs_human: 1 },
    seconds: 150,
    costUsd: 0.3,
  });
  assert.deepEqual(totalRuns([]), { runs: 0, statuses: {}, seconds: 0, costUsd: 0 });
});

test("JSON として読めない行は、行番号を付けて errors に入れる", () => {
  const { runs, errors } = parseResults(`{"status":"pr_created"}\n{oops\n[1]\n`);
  assert.equal(runs.length, 1);
  assert.equal(errors.length, 2);
  assert.match(errors[0] ?? "", /^2 行目: /);
  assert.match(errors[1] ?? "", /^3 行目: /);
});

test("--total は M1 の results.jsonl から 7 回・797 秒・$4.73 を出す", () => {
  const result = runTotal(join(repoRoot, "docs", "trials", "m1", "results.jsonl"));
  assert.equal(result.status, 0, result.stderr);
  const total = JSON.parse(result.stdout);
  assert.equal(total.runs, 7);
  assert.equal(total.seconds, 797);
  assert.equal(total.costUsd, 4.73);
  assert.deepEqual(total.statuses, { pr_created: 6, needs_human: 1 });
});

test("--total はファイルが読めないときと読めない行があるとき、標準エラーに書いて 1 で終わる", () => {
  const missing = runTotal(join(root, "missing.jsonl"));
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, "");
  assert.match(missing.stderr, /missing\.jsonl を読めない/);

  const broken = join(root, "broken.jsonl");
  write(broken, `{"status":"pr_created","seconds":1,"costUsd":1}\nnot json\n`);
  const result = runTotal(broken);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /2 行目: /);
});
