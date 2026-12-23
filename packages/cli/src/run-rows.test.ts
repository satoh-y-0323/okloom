import assert from "node:assert/strict";
import { test } from "node:test";
import { APPROVAL_RULES } from "./approval.ts";
import { CAUSE_LABELS } from "./failure-causes.ts";
import type { LoadedRun, RunRecord } from "./records.ts";
import {
  decodeRows,
  encodeRows,
  mergeRows,
  ROW_KEYS,
  type RunRow,
  rowOf,
  rowProblem,
} from "./run-rows.ts";

/** 送ってはいけない文字列の目印 */
const MARK = "LEAK-MARK";

/** 決まった値でない文字列の欄を、すべて目印にした実行記録 */
function loaded(change: Partial<Record<keyof RunRecord, unknown>> = {}): LoadedRun {
  const attempt = {
    attempt: 1,
    outcome: "evaluator_failed",
    worker: { outcome: "ok", reason: MARK, costUsd: 1.5, sessionId: MARK, finalMessage: MARK },
    gate: { ok: true, stage: null, kind: null, dir: MARK },
    evaluator: { status: "fail", reason: MARK, costUsd: 0.5, summary: MARK },
    feedback: MARK,
    inspections: [{ id: MARK, role: "worker", status: "fail", detail: MARK }],
    observed: [],
    reports: [{ role: "worker", target: MARK, detail: MARK }],
    commit: MARK,
  };
  const run = {
    version: 3,
    runId: "20261222T010203Z-abc123",
    repoRoot: `/home/${MARK}/repo`,
    projectDir: MARK,
    base: { branch: MARK, commit: MARK },
    issue: {
      number: 5,
      title: MARK,
      url: "https://github.com/example/repo/issues/5",
      writers: { author: MARK, editors: [MARK] },
    },
    branch: MARK,
    worktree: `/tmp/${MARK}`,
    maxFailures: 3,
    startedAt: "2026-12-22T01:02:03.000Z",
    finishedAt: "2026-12-22T01:03:03.000Z",
    durationMs: 60_000,
    status: "needs_human",
    reason: MARK,
    attempts: [attempt],
    commits: [MARK],
    pullRequest: "https://github.com/example/repo/pull/7",
    approval: {
      autoMerge: false,
      hits: [
        { rule: "dependency_files", detail: MARK, items: [MARK] },
        { rule: MARK, detail: MARK, items: [MARK] },
      ],
      changedFiles: 1,
      changedLines: 1,
    },
    merge: {
      status: "needs_review",
      reason: MARK,
      rounds: [{ round: 1, outcome: "escalated", base: MARK, commit: MARK, error: MARK }],
      mergeCommit: null,
      afterMerge: null,
    },
    budget: null,
    retryOf: MARK,
    environmentFailure: null,
    quarantined: false,
    eval: null,
    incident: { labels: [MARK], severity: "low", severityLabels: [MARK], fields: { what: MARK } },
    investigation: { sources: [{ id: MARK, reason: MARK }] },
    packs: [{ name: MARK, version: MARK, url: MARK, ref: MARK }],
    launchedBy: { login: "alice", host: MARK },
    harness: { okloomVersion: "0.2.0", commit: MARK, dirty: true, source: "checkout" },
    vulnerability: { package: MARK },
    baseCheck: { status: "passed", reason: MARK },
    ...change,
  } as unknown as RunRecord;
  return { dir: `/nowhere/${MARK}`, stopHook: [], preToolUseHook: [], run };
}

const row = (runId: string, change: Partial<RunRow> = {}): RunRow => ({
  ...(rowOf(loaded()) as RunRow),
  runId,
  ...change,
});

test("行には許した項目だけが入り、実行記録のほかの文字列は 1 つも残らない", () => {
  const made = rowOf(loaded());
  assert.deepEqual(made, {
    v: 1,
    runId: "20261222T010203Z-abc123",
    forge: "github",
    repository: "github.com/example/repo",
    issue: 5,
    pullRequest: 7,
    login: "alice",
    startedAt: "2026-12-22T01:02:03.000Z",
    finishedAt: "2026-12-22T01:03:03.000Z",
    durationMs: 60_000,
    status: "needs_human",
    attempts: 1,
    firstAttemptPassed: false,
    mergedByOkloom: false,
    costUsd: 2,
    cause: "evaluator.fail",
    attemptCauses: ["evaluator.fail"],
    handOffRules: ["dependency_files", "unknown"],
    okloomVersion: "0.2.0",
    verified: false,
    denied: { secrets: 0, protectedPaths: 0, commands: 0 },
  });
  assert.doesNotMatch(encodeRows([made as RunRow]), new RegExp(MARK));
});

test("形の決まった欄に別の文字が入っていても、null にするか、行にしない", () => {
  const odd = rowOf(
    loaded({
      launchedBy: { login: `${MARK} <a@example.invalid>`, host: MARK },
      harness: { okloomVersion: MARK },
    }),
  );
  assert.equal(odd?.login, null);
  assert.equal(odd?.okloomVersion, null);
  assert.throws(
    () => rowOf(loaded({ runId: `../${MARK}` })),
    (error: Error) => /runId の形が違います/.test(error.message) && !error.message.includes(MARK),
  );
});

test("送る項目の一覧（増やすときは、公開の範囲を決めてからここも直す）", () => {
  assert.deepEqual(ROW_KEYS, [
    "v",
    "runId",
    "forge",
    "repository",
    "issue",
    "pullRequest",
    "login",
    "startedAt",
    "finishedAt",
    "durationMs",
    "status",
    "attempts",
    "firstAttemptPassed",
    "mergedByOkloom",
    "costUsd",
    "cause",
    "attemptCauses",
    "handOffRules",
    "okloomVersion",
    "verified",
    "denied",
  ]);
});

test("検証の記録の有無と、hook が止めた操作の数だけを入れ、止めた中身は入れない", () => {
  const line = { decision: "deny", hits: [], commands: [], secrets: [], problems: [MARK] };
  const run = loaded({ verification: { verifiedBy: [MARK] } });
  const made = rowOf({
    ...run,
    preToolUseHook: [
      { ...line, secrets: [{ path: MARK, pattern: MARK }] },
      {
        ...line,
        hits: [{ path: MARK, protectedBy: MARK }],
        commands: [{ command: MARK, rule: MARK }],
      },
      { ...line, decision: "observe", commands: [{ command: MARK, rule: MARK }] },
    ],
  } as unknown as LoadedRun);
  assert.equal(made?.verified, true);
  assert.deepEqual(made?.denied, { secrets: 1, protectedPaths: 1, commands: 1 });
  assert.doesNotMatch(encodeRows([made as RunRow]), new RegExp(MARK));
});

test("検証の記録と止めた操作の数を足す前に送られた行は、記録なし（null）として読める", () => {
  const { verified: _, denied: __, ...old } = row("r1");
  const decoded = decodeRows(`${JSON.stringify(old)}\n`);
  assert.deepEqual(decoded.problems, []);
  assert.deepEqual(decoded.rows, [{ ...old, verified: null, denied: null }]);
  // 足した項目のほかは、なければ読めない行のまま
  const { cause: ___, ...broken } = old;
  assert.equal(decodeRows(`${JSON.stringify(broken)}\n`).problems.length, 1);
  for (const denied of [{ secrets: 1 }, { ...row("r1").denied, path: MARK }, { secrets: MARK }]) {
    assert.match(rowProblem({ ...old, denied }) ?? "", /denied の形が違います/);
  }
});

test("原因と承認判定の規則の id は、どれも行に入れられる", () => {
  for (const cause of [...Object.keys(CAUSE_LABELS), "environment.usage_limit"]) {
    assert.equal(rowProblem(row("r1", { cause, attemptCauses: [cause] })), null, cause);
  }
  assert.equal(rowProblem(row("r1", { handOffRules: [...APPROVAL_RULES] })), null);
});

test("採点・PoC・骨組み・セキュリティ事案・お試しモードと、終わっていない実行は送らない", () => {
  const issue = { number: 1, title: "", url: "file:///home/a/repo/.okloom/inbox/1-a.md" };
  for (const change of [
    { eval: { id: "e", caseId: "c", round: 1 } },
    { poc: { issue: 1, option: "A" } },
    { scaffold: { adr: null } },
    { security: { ghsaId: "GHSA-xxxx", fork: "a/b" } },
    { issue },
    { status: "running", finishedAt: null },
  ]) {
    assert.equal(rowOf(loaded(change)), null, JSON.stringify(change));
  }
});

test("GitLab の入れ子のグループとポートのあるホストを読む", () => {
  const made = rowOf(
    loaded({
      issue: { number: 3, title: "", url: "https://git.example.test:8443/g/sub/app/-/issues/3" },
      pullRequest: "https://git.example.test:8443/g/sub/app/-/merge_requests/9",
    }),
  );
  assert.equal(made?.forge, "gitlab");
  assert.equal(made?.repository, "git.example.test:8443/g/sub/app");
  assert.equal(made?.pullRequest, 9);
});

test("読む側も同じ検証をし、知らない項目・違う形・別の版の行を受け付けない", () => {
  const good = row("r1");
  assert.equal(rowProblem(good), null);
  for (const bad of [
    { ...good, title: MARK },
    { ...good, login: "<script>" },
    { ...good, cause: "a b" },
    { ...good, costUsd: -1 },
    { ...good, startedAt: "yesterday" },
    { ...good, v: 2 },
    null,
    [],
  ]) {
    assert.notEqual(rowProblem(bad), null, JSON.stringify(bad));
    assert.doesNotMatch(rowProblem(bad) ?? "", new RegExp(MARK));
  }
  assert.throws(() => encodeRows([{ ...good, title: MARK } as RunRow]), /送れない行/);
  const decoded = decodeRows(`${JSON.stringify(good)}\n{壊れた\n${JSON.stringify({ v: 2 })}\n`);
  assert.deepEqual(decoded.rows, [good]);
  assert.equal(decoded.problems.length, 2);
});

test("実行 ID で合わせ、同じ実行は後の行を使い、順番は実行 ID で決まる", () => {
  const merged = mergeRows([row("b"), row("a", { attempts: 9 })], [row("a"), row("c")]);
  assert.deepEqual(
    decodeRows(encodeRows(merged)).rows.map((r) => [r.runId, r.attempts]),
    [
      ["a", 1],
      ["b", 1],
      ["c", 1],
    ],
  );
  assert.equal(encodeRows(merged), encodeRows([...merged].reverse()));
});
