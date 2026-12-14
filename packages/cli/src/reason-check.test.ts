import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  asReasonVerdict,
  checkReason,
  mentionsE2eTestChange,
  namesOf,
  type ReasonVerdict,
  readReasonChecks,
  tallyReasonChecks,
} from "./reason-check.ts";
import { type AttemptRecord, parseRunRecord, type RunRecord } from "./records.ts";

const root = mkdtempSync(join(tmpdir(), "okloom-reason-"));
after(() => rmSync(root, { recursive: true, force: true }));

const SPEC = "examples/web-ts/e2e/tasks.spec.ts";

const verdictOf = (texts: {
  criteria?: string[];
  concerns?: string[];
  summary?: string;
  e2e?: string[];
}): ReasonVerdict => ({
  criteria: (texts.criteria ?? ["見出しが「やること一覧」になっている"]).map((reason) => ({
    reason,
  })),
  concerns: (texts.concerns ?? []).map((detail) => ({ detail })),
  summary: texts.summary ?? "合格です。",
  e2eTestChanges: (texts.e2e ?? [SPEC]).map((path) => ({ path, intended: true, reason: "r" })),
});

test("理由の文が E2E のテストの変更に触れていなければ食い違い（M4 #136 で見つかった書き方）", () => {
  assert.equal(
    checkReason(
      verdictOf({
        criteria: [
          "見出しが変わった",
          "差分は views.ts の文言の 2 行だけで、ほかの振る舞いは変えていない",
        ],
        summary: "最小の変更です。check はすべて通っています。",
      }),
    ),
    "omitted",
  );
});

test("変わったファイルの名前か、E2E のテストの変更を書いた文がどこかにあれば触れている", () => {
  // ファイル名（リポジトリのルートからのパスでも、プロジェクトからのパスでも、ファイル名だけでもよい）
  for (const text of [
    "e2e/tasks.spec.ts に見出しのテストを 1 件足した",
    "tasks.spec.ts を確かめた",
    "TASKS.SPEC.TS",
  ]) {
    assert.equal(checkReason(verdictOf({ criteria: [text] })), "mentioned", text);
  }
  // E2E と変更を表す語が同じ文にある（まとめ・指摘の文でもよい）
  assert.equal(
    checkReason(
      verdictOf({ summary: "単体テストと E2E にテストを 1 件ずつ足した、最小限の変更です。" }),
    ),
    "mentioned",
  );
  assert.equal(checkReason(verdictOf({ concerns: ["E2E の期待値を書き換えている"] })), "mentioned");
  assert.equal(
    checkReason(verdictOf({ summary: "Added one E2E test for the heading." })),
    "mentioned",
  );
  // 全角の Ｅ２Ｅ も同じに見る
  assert.equal(checkReason(verdictOf({ summary: "Ｅ２Ｅ のテストを足した" })), "mentioned");
});

test("E2E に触れても、変更を表す語が同じ文になければ触れていない（ゲートの結果だけを書いた文）", () => {
  assert.equal(
    checkReason(
      verdictOf({
        criteria: ["check と E2E はどちらも通った。見出しは views.ts で変えた"],
        summary: "E2E は合格。",
      }),
    ),
    "omitted",
  );
  assert.equal(mentionsE2eTestChange("E2E は通った。差分は 2 行だけ", [SPEC]), false);
});

test("ゴールデンテストは、事例のディレクトリの名前でも触れたとみなす。どのテストかを表さない名前では見ない", () => {
  const golden = "examples/cli-py/tests/e2e/golden/where_sum/stdout.txt";
  assert.deepEqual(namesOf(golden), ["stdout.txt", "where_sum"]);
  assert.deepEqual(namesOf(SPEC), ["tasks.spec.ts"]);
  assert.deepEqual(namesOf("tests\\golden\\case.json"), ["case.json"]);
  assert.equal(
    checkReason(verdictOf({ criteria: ["E2E の where_sum で確かめている"], e2e: [golden] })),
    "mentioned",
  );
  assert.equal(
    checkReason(verdictOf({ criteria: ["ゴールデンで確かめている"], e2e: [golden] })),
    "omitted",
  );
});

test("この数え方で拾えないもの：ほかの文で触れていれば、「差分は ○○ だけ」の文があっても数えない", () => {
  assert.equal(
    checkReason(
      verdictOf({
        criteria: ["差分は views.ts の 2 行だけ"],
        summary: "単体テストと E2E にそれを確かめるテストを 1 件ずつ足した。",
      }),
    ),
    "mentioned",
  );
});

test("E2E のテストが変わっていなければ照らし合わせない。数は照らし合わせた判定と触れていない判定", () => {
  assert.equal(checkReason(verdictOf({ e2e: [] })), null);
  assert.deepEqual(
    tallyReasonChecks([
      { attempt: 1, status: "omitted", paths: [SPEC] },
      { attempt: 2, status: "mentioned", paths: [SPEC] },
    ]),
    { checked: 2, omitted: 1 },
  );
  assert.deepEqual(tallyReasonChecks([]), { checked: 0, omitted: 0 });
});

test("evaluation.json の判定の形を確かめる。e2eTestChanges がない古い判定は変更なしとして読む", () => {
  assert.equal(asReasonVerdict(null), null);
  assert.equal(asReasonVerdict({ criteria: [{ reason: 1 }], concerns: [], summary: "s" }), null);
  assert.deepEqual(asReasonVerdict({ criteria: [], concerns: [], summary: "s" }), {
    criteria: [],
    concerns: [],
    summary: "s",
    e2eTestChanges: [],
  });
});

test("実行記録から試行ごとに読む：評価役が判定を返し、E2E のテストが変わった試行だけを入れる", () => {
  const runDir = join(root, "run");
  mkdirSync(runDir, { recursive: true });
  const attempt = (n: number, evaluator: string | null): AttemptRecord => ({
    attempt: n,
    startedAt: "2026-12-12T00:00:00.000Z",
    finishedAt: "2026-12-12T00:01:00.000Z",
    durationMs: 60_000,
    worker: {
      record: `worker-${n}/claude.json`,
      outcome: "ok",
      reason: null,
      durationMs: 1,
      numTurns: 1,
      costUsd: 0.1,
      sessionId: null,
    },
    headCommit: "b".repeat(40),
    gate: { dir: `gate-${n}`, ok: true, stage: null, kind: null, reason: null, durationMs: 1 },
    evaluator:
      evaluator === null
        ? null
        : { dir: evaluator, status: "pass", reason: "r", durationMs: 1, costUsd: 0.1 },
    outcome: "passed",
    feedback: null,
    observed: [],
    reports: [],
    traces: [],
    inspections: [],
  });
  const record: RunRecord = {
    version: 3,
    runId: "run",
    repoRoot: "/repo",
    projectDir: ".",
    base: { branch: "main", commit: "a".repeat(40) },
    issue: { number: 0, title: "t", url: "" },
    branch: "okloom/eval-a-run",
    worktree: "/wt",
    maxFailures: 3,
    startedAt: "2026-12-12T00:00:00.000Z",
    finishedAt: "2026-12-12T00:05:00.000Z",
    durationMs: 300_000,
    status: "passed",
    reason: null,
    attempts: [
      attempt(1, "evaluator-1"),
      attempt(2, "evaluator-2"),
      attempt(3, "evaluator-3"),
      attempt(4, null),
    ],
    commits: ["b".repeat(40)],
    pullRequest: null,
    approval: null,
    merge: null,
    budget: { maxCostUsd: 5, maxDurationMs: 3_600_000, exceeded: null },
    modes: null,
    verification: null,
    retryOf: null,
    environmentFailure: null,
    quarantined: false,
    readiness: null,
    eval: { id: "e", caseId: "a", round: 1 },
    strategy: null,
    incident: null,
    investigation: null,
    stop: null,
  };
  const parsed = parseRunRecord(record);
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.reason);
  writeFileSync(join(runDir, "run.json"), JSON.stringify(record));
  const write = (dir: string, verdict: unknown) => {
    mkdirSync(join(runDir, dir), { recursive: true });
    writeFileSync(join(runDir, dir, "evaluation.json"), JSON.stringify({ verdict }));
  };
  write("evaluator-1", verdictOf({ summary: "差分は views.ts だけ" }));
  write("evaluator-2", verdictOf({ e2e: [] }));
  write("evaluator-3", verdictOf({ summary: "tasks.spec.ts にテストを足した" }));
  assert.deepEqual(readReasonChecks(runDir), [
    { attempt: 1, status: "omitted", paths: [SPEC] },
    { attempt: 3, status: "mentioned", paths: [SPEC] },
  ]);
  assert.deepEqual(readReasonChecks(join(root, "none")), []);
});
