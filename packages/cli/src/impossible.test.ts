import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { CheckResult, EvalCaseSummary, EvalResult, EvalRunResult } from "./eval.ts";
import type { FailureItem } from "./failure-causes.ts";
import {
  applyEval,
  type CaseJudgement,
  evidenceOf,
  formatImpossibleMarkdown,
  formatImpossibleReport,
  type HarnessRef,
  IMPOSSIBLE_VERSION,
  type ImpossibleEvidence,
  type ImpossibleFile,
  impossibleCommand,
  judgeCases,
  parseImpossibleFile,
} from "./impossible.ts";

const workDir = mkdtempSync(join(tmpdir(), "okloom-impossible-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

const harness = (commit: string): HarnessRef => ({ okloomVersion: "0.1.0", commit, dirty: false });

function summary(id: string, expect: "solved" | "escalated" = "solved"): EvalCaseSummary {
  return {
    id,
    title: `事例 ${id}`,
    expect,
    tags: [],
    matched: 0,
    runs: 0,
    rate: 0,
    outcomes: { solved: 0, escalated: 0, aborted: 0 },
    costUsd: 0,
    durationMs: 0,
    attempts: 0,
  };
}

function run(
  caseId: string,
  round: number,
  matched: boolean,
  checks: readonly CheckResult[] = [],
  outcome: EvalRunResult["outcome"] = "escalated",
): EvalRunResult {
  return {
    caseId,
    round,
    expect: "solved",
    runId: `${caseId}-${round}`,
    runDir: join(workDir, "runs", `${caseId}-${round}`),
    runRecord: null,
    status: matched ? "passed" : "needs_human",
    outcome: matched ? "solved" : outcome,
    reason: matched ? null : "検証ゲートに 2 回落ちた",
    outcomeMatches: matched,
    checks,
    checksPassed: true,
    matched,
    approval: null,
    costUsd: 1,
    gradingCostUsd: null,
    durationMs: 1000,
    attempts: 2,
    inspections: [],
    headCommit: null,
  };
}

function failure(runId: string, id: string, attempts: readonly string[] = []): FailureItem {
  const group = id.split(".")[0] as FailureItem["cause"]["group"];
  return {
    runId,
    caseId: null,
    round: null,
    issue: null,
    status: "needs_human",
    reason: null,
    cause: { id, group, detail: `${id} の根拠` },
    attempts: attempts.map((a, i) => ({ id: a, group, detail: "", attempt: i + 1 })),
    signals: [],
    reports: [],
  };
}

test("解けなかった：期待が solved の事例が 1 回も合わず、1 回以上は実際に挑んで落ちた", () => {
  const result = {
    cases: [summary("hard"), summary("flaky"), summary("down"), summary("human", "escalated")],
    runs: [
      run("hard", 1, false),
      run("hard", 2, false),
      run("flaky", 1, false),
      run("flaky", 2, true),
      run("down", 1, false, [], "aborted"),
      run("human", 1, false, [], "solved"),
    ],
  };
  const failures = [
    failure("hard-1", "gate.e2e"),
    // 2 回目は環境のせいで止まった。1 回目に挑んで落ちたので、解けなかったに数える
    failure("hard-2", "environment.not_logged_in"),
    failure("flaky-1", "evaluator.fail"),
    failure("down-1", "runner.failed"),
    failure("human-1", "grading.unexpected_solve"),
  ];
  assert.deepEqual(
    judgeCases(result, failures).map((j) => [j.caseId, j.verdict, j.matched, j.runs, j.tried]),
    [
      ["hard", "unsolved", 0, 2, 1],
      ["flaky", "solved", 1, 2, 2],
      ["down", "undetermined", 0, 1, 0],
      // 人に回るべき事例は対象外（okloom failures が検証の見落としとして数える）
      ["human", "not_applicable", 0, 1, 1],
    ],
  );
});

function evidence(evalId: string, finishedAt: string): ImpossibleEvidence {
  return {
    evalId,
    finishedAt,
    baseCommit: "a".repeat(40),
    harness: harness(`h-${evalId}`),
    task: { title: "事例 hard", body: "### ゴール\n\n難しいこと\n" },
    prompt: { runId: "hard-1", text: "あなたは Okloom の作業役です。" },
    runs: [
      {
        runId: `${evalId}-run`,
        round: 1,
        outcome: "escalated",
        reason: "検証ゲートに 2 回落ちた",
        cause: { id: "gate.e2e", detail: "e2e/command_failed（npm run e2e）" },
        attemptCauses: ["gate.e2e", "gate.e2e"],
        failedChecks: [],
        record: `okloom/evals/${evalId}/runs/${evalId}-run/`,
      },
    ],
  };
}

const judged = (caseId: string, verdict: CaseJudgement["verdict"], matched = 0): CaseJudgement => ({
  caseId,
  expect: "solved",
  matched,
  runs: 2,
  tried: verdict === "undetermined" ? 0 : 2,
  verdict,
});

const empty: ImpossibleFile = { version: IMPOSSIBLE_VERSION, projectDir: "app", entries: [] };

test("記録して、次の採点で解けるようになったら移し、また解けなければ戻す", () => {
  const first = applyEval(empty, {
    evalId: "e1",
    finishedAt: "2026-12-12T01:00:00.000Z",
    harness: harness("h-e1"),
    judgements: [judged("hard", "unsolved"), judged("easy", "solved", 2)],
    evidence: new Map([["hard", evidence("e1", "2026-12-12T01:00:00.000Z")]]),
  });
  assert.deepEqual(
    first.changes.map((c) => [c.caseId, c.kind]),
    [["hard", "recorded"]],
  );
  assert.equal(first.file.entries.length, 1);
  assert.equal(first.file.entries[0]?.status, "unsolved");
  assert.equal(first.file.entries[0]?.firstEvalId, "e1");

  // また解けなかった：証拠を新しくして、履歴を足す
  const second = applyEval(first.file, {
    evalId: "e2",
    finishedAt: "2026-12-12T02:00:00.000Z",
    harness: harness("h-e2"),
    judgements: [judged("hard", "unsolved")],
    evidence: new Map([["hard", evidence("e2", "2026-12-12T02:00:00.000Z")]]),
  });
  assert.deepEqual(
    second.changes.map((c) => c.kind),
    ["still_unsolved"],
  );
  assert.equal(second.file.entries[0]?.evidence.evalId, "e2");
  assert.equal(second.file.entries[0]?.firstEvalId, "e1");

  // 解けるようになった：証拠は最後に解けなかった採点のまま残す
  const third = applyEval(second.file, {
    evalId: "e3",
    finishedAt: "2026-12-12T03:00:00.000Z",
    harness: harness("h-e3"),
    judgements: [judged("hard", "solved", 1)],
    evidence: new Map(),
  });
  assert.deepEqual(
    third.changes.map((c) => [c.kind, c.matched, c.runs]),
    [["resolved", 1, 2]],
  );
  const entry = third.file.entries[0];
  assert.equal(entry?.status, "solved");
  assert.equal(entry?.evidence.evalId, "e2");
  assert.deepEqual(
    entry?.history.map((h) => [h.evalId, h.matched]),
    [
      ["e1", 0],
      ["e2", 0],
      ["e3", 1],
    ],
  );

  // 同じ採点・古い採点は反映しない
  for (const [evalId, finishedAt] of [
    ["e3", "2026-12-12T03:00:00.000Z"],
    ["e0", "2026-12-12T00:00:00.000Z"],
  ] as const) {
    const again = applyEval(third.file, {
      evalId,
      finishedAt,
      harness: harness("h"),
      judgements: [judged("hard", "unsolved")],
      evidence: new Map([["hard", evidence(evalId, finishedAt)]]),
    });
    assert.deepEqual(
      again.changes.map((c) => c.kind),
      ["skipped"],
    );
    assert.deepEqual(again.file, third.file);
  }

  // また解けなくなった・判定できなかった
  const fourth = applyEval(third.file, {
    evalId: "e4",
    finishedAt: "2026-12-12T04:00:00.000Z",
    harness: harness("h-e4"),
    judgements: [judged("hard", "unsolved"), judged("down", "undetermined")],
    evidence: new Map([["hard", evidence("e4", "2026-12-12T04:00:00.000Z")]]),
  });
  assert.deepEqual(
    fourth.changes.map((c) => [c.caseId, c.kind]),
    [
      ["hard", "relapsed"],
      ["down", "undetermined"],
    ],
  );
  assert.equal(fourth.file.entries.length, 1);
  assert.equal(fourth.file.entries[0]?.status, "unsolved");

  // 解けた事例がまた解けた
  const fifth = applyEval(third.file, {
    evalId: "e5",
    finishedAt: "2026-12-12T05:00:00.000Z",
    harness: harness("h-e5"),
    judgements: [judged("hard", "solved", 2)],
    evidence: new Map(),
  });
  assert.deepEqual(
    fifth.changes.map((c) => c.kind),
    ["still_solved"],
  );
});

test("IMPOSSIBLE.md：項目をすべて書き、本文の囲みを崩さず、解けるようになった事例を分けて示す", () => {
  const withFence: ImpossibleEvidence = {
    ...evidence("e1", "2026-12-12T01:00:00.000Z"),
    task: { title: "題名 | 縦棒", body: "### ゴール\n\n```js\nx\n```\n" },
    runs: [
      {
        ...evidence("e1", "2026-12-12T01:00:00.000Z").runs[0],
        failedChecks: [{ index: 0, kind: "command", status: "failed", detail: "出力が違う" }],
      } as ImpossibleEvidence["runs"][number],
    ],
  };
  const recorded = applyEval(empty, {
    evalId: "e1",
    finishedAt: "2026-12-12T01:00:00.000Z",
    harness: harness("h-e1"),
    judgements: [judged("hard", "unsolved"), judged("other", "unsolved")],
    evidence: new Map([
      ["hard", withFence],
      ["other", { ...evidence("e1", "2026-12-12T01:00:00.000Z"), prompt: null }],
    ]),
  }).file;
  const md = formatImpossibleMarkdown(recorded);
  assert.match(md, /^# 解けなかった事例（IMPOSSIBLE\.md）\n/);
  assert.match(md, /手で直さないでください/);
  assert.match(md, /- 解けていない事例: 2 件\n- 解けるようになった事例: 0 件/);
  assert.match(md, /### `hard` 題名 \\\| 縦棒/);
  assert.match(md, /- 文脈: ベースのコミット `a{40}`、ハーネス okloom 0\.1\.0（コミット `h-e1`）/);
  assert.match(md, /\| 1 \| `e1-run` \| escalated \| `gate\.e2e` 検証ゲート ②：E2E が落ちた \|/);
  assert.match(md, /1: `gate\.e2e`、2: `gate\.e2e`/);
  assert.match(md, /- 1 回目 checks\[0\]（command）failed: 出力が違う/);
  assert.match(md, /- 1 回目: `okloom\/evals\/e1\/runs\/e1-run\/`/);
  // 本文に ``` があれば、より長い囲みにする
  assert.match(md, /````markdown\n### ゴール\n\n```js\nx\n```\n````/);
  assert.match(md, /```text\nあなたは Okloom の作業役です。\n```/);
  assert.match(md, /（作業役を起動する前に止まったか、起動の記録がない）/);
  assert.match(md, /## 解けるようになった事例\n\nなし\n$/);

  const resolved = applyEval(recorded, {
    evalId: "e2",
    finishedAt: "2026-12-12T02:00:00.000Z",
    harness: { okloomVersion: "0.2.0", commit: "b".repeat(40), dirty: true },
    judgements: [judged("hard", "solved", 1)],
    evidence: new Map(),
  }).file;
  const after = formatImpossibleMarkdown(resolved);
  assert.match(after, /- 解けていない事例: 1 件\n- 解けるようになった事例: 1 件/);
  const solvedPart = after.slice(after.indexOf("## 解けるようになった事例"));
  assert.match(
    solvedPart,
    /### `hard`[^\n]*\n\n- 解けるようになった: 採点 `e2` で 1\/2 回合った（okloom 0\.2\.0（コミット `b{12}`、コミットしていない変更あり））/,
  );
  assert.match(
    solvedPart,
    /\| `e2` \| 2026-12-12T02:00:00\.000Z \| okloom 0\.2\.0[^|]*\| 1\/2 \| 2 \|/,
  );
  // 解けていない事例がなくなったら、そう書く
  const allSolved = resolved.entries.filter((e) => e.status === "solved");
  assert.match(
    formatImpossibleMarkdown({ ...resolved, entries: allSolved }),
    /## 解けていない事例\n\nなし\n/,
  );
  // 書き直しても同じ（決定論）
  assert.equal(formatImpossibleMarkdown(resolved), after);
});

test("impossible.json の形を確かめる", () => {
  const recorded = applyEval(empty, {
    evalId: "e1",
    finishedAt: "2026-12-12T01:00:00.000Z",
    harness: harness("h"),
    judgements: [judged("hard", "unsolved")],
    evidence: new Map([["hard", evidence("e1", "2026-12-12T01:00:00.000Z")]]),
  }).file;
  assert.deepEqual(parseImpossibleFile(JSON.parse(JSON.stringify(recorded))), recorded);
  assert.equal(parseImpossibleFile([]), "JSON のオブジェクトではありません");
  assert.equal(parseImpossibleFile({ ...recorded, version: 2 }), "版が 1 ではありません");
  assert.equal(
    parseImpossibleFile({ ...recorded, entries: [{ ...recorded.entries[0], status: "maybe" }] }),
    "entries[0] の形が崩れています",
  );
  assert.equal(
    parseImpossibleFile({ ...recorded, entries: [{ ...recorded.entries[0], history: [] }] }),
    "entries[0] の形が崩れています",
  );
});

test("証拠：合わなかった回の原因と失敗したチェック、最初に記録のある回のプロンプト、ベースのコミットを集める", () => {
  const runsDir = join(workDir, "evidence-runs");
  // 1 回目は作業役を起動する前に止まった（worker-1.json がない）。2 回目のプロンプトを使う
  mkdirSync(join(runsDir, "hard-2"), { recursive: true });
  writeFileSync(
    join(runsDir, "hard-2", "worker-1.json"),
    JSON.stringify({ prompt: "2 回目のプロンプト" }),
  );
  const failedCheck: CheckResult = {
    index: 1,
    kind: "command",
    status: "failed",
    detail: "node show.mjs: 標準出力が違います",
    log: "checks/check-2.log",
  };
  const passedCheck: CheckResult = { ...failedCheck, index: 0, status: "passed", detail: "ok" };
  const result: Pick<EvalResult, "evalId" | "finishedAt" | "harness" | "cases" | "runs"> = {
    evalId: "e9",
    finishedAt: "2026-12-12T09:00:00.000Z",
    harness: {
      okloomVersion: "0.1.0",
      commit: "c".repeat(40),
      dirty: false,
      source: "checkout",
      pluginDir: "/somewhere/plugin",
    },
    cases: [summary("hard")],
    runs: [
      run("hard", 1, false, [], "aborted"),
      run("hard", 2, false, [passedCheck, failedCheck], "solved"),
    ],
  };
  const got = evidenceOf({
    result,
    caseId: "hard",
    failures: [
      failure("hard-1", "environment.crashed"),
      failure("hard-2", "grading.checks_failed", ["gate.check"]),
    ],
    loaded: [],
    runsDir,
    body: "本文",
    caseBase: "d".repeat(40),
  });
  assert.deepEqual(got.harness, { okloomVersion: "0.1.0", commit: "c".repeat(40), dirty: false });
  assert.equal(got.baseCommit, "d".repeat(40));
  assert.deepEqual(got.prompt, { runId: "hard-2", text: "2 回目のプロンプト" });
  assert.deepEqual(got.task, { title: "事例 hard", body: "本文" });
  assert.deepEqual(
    got.runs.map((r) => [r.runId, r.cause.id, r.attemptCauses, r.failedChecks.length, r.record]),
    [
      ["hard-1", "environment.crashed", [], 0, "okloom/evals/e9/runs/hard-1/"],
      ["hard-2", "grading.checks_failed", ["gate.check"], 1, "okloom/evals/e9/runs/hard-2/"],
    ],
  );
  assert.deepEqual(got.runs[1]?.failedChecks[0], {
    index: 1,
    kind: "command",
    status: "failed",
    detail: "node show.mjs: 標準出力が違います",
  });
});

test("出力：変化を種類ごとにまとめ、書かなかったらそう示す", () => {
  const text = formatImpossibleReport({
    evalId: "e1",
    projectDir: "app",
    written: [],
    judgements: [],
    changes: [
      { caseId: "a", kind: "resolved", matched: 1, runs: 3 },
      { caseId: "b", kind: "recorded", matched: 0, runs: 3 },
    ],
    unsolved: 1,
    solved: 1,
  });
  assert.match(text, /記録するものがないので、ファイルは書いていません。/);
  assert.match(
    text,
    /- 新しく記録した（解けなかった）: b（0\/3 回合った）\n- 解けるようになった: a（1\/3 回合った）/,
  );
});

test("引数の誤り", () => {
  const out: string[] = [];
  const err: string[] = [];
  const output = { stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t) };
  assert.equal(impossibleCommand([], output, workDir), 1);
  assert.match(err.join(""), /--eval <採点 ID> を指定してください/);
  assert.equal(impossibleCommand(["--eval", "../x"], output, workDir), 1);
  assert.match(err.join(""), /採点 ID として読めません/);
  assert.equal(impossibleCommand(["--help"], output, workDir), 0);
  assert.match(out.join(""), /使い方: okloom impossible --eval <採点 ID>/);
});
