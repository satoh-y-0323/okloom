import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { EvaluationStatus } from "./evaluator.ts";
import {
  attemptCause,
  CAUSE_LABELS,
  causeLabel,
  classifyFailure,
  type FailureItem,
  type GateCommandReader,
  type GradingContext,
  isRunFailure,
  rankFailures,
  signalsOf,
  unstartedFailure,
} from "./failure-causes.ts";
import { STAGE_LABELS } from "./gate.ts";
import {
  type AttemptRecord,
  type LoadedRun,
  MERGE_ROUND_OUTCOMES,
  type PerfAttemptSummary,
  parseRunRecord,
  type RunRecord,
} from "./records.ts";
import { STAGING_OUTCOMES } from "./staging.ts";
import { TRIAL_FAILURE_CASES, type TrialFailureCase } from "./testing/failure-cases.ts";

const loadedOf = (c: TrialFailureCase): LoadedRun => ({
  dir: `/runs/${c.run.runId}`,
  run: c.run,
  stopHook: c.stopHook,
  preToolUseHook: c.preToolUseHook,
});

const commandsOf =
  (c: TrialFailureCase): GateCommandReader =>
  (_run, gateDir) =>
    c.gateCommands[gateDir] ?? null;

type TrialLine = {
  runId: string;
  status: string;
  attempts: {
    outcome: string;
    gate: string | null;
    evaluator: { status: string } | null;
    worker: { outcome: string };
  }[];
  merge?: { status: string; rounds: { outcome: string }[] } | null;
  budget?: { exceeded: string | null } | null;
  approval?: { hits: string[] } | null;
  reports?: number;
  stopHook: Record<string, number>;
  preToolUseHook: Record<string, number>;
};

function trialLines(trial: string): Map<string, TrialLine> {
  const file = fileURLToPath(
    new URL(`../../../docs/trials/${trial}/results.jsonl`, import.meta.url),
  );
  return new Map(
    readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as TrialLine)
      .map((line) => [line.runId, line]),
  );
}

const countBy = (values: readonly string[]): Record<string, number> =>
  values.reduce<Record<string, number>>((acc, v) => {
    acc[v] = (acc[v] ?? 0) + 1;
    return acc;
  }, {});

const gateText = (gate: AttemptRecord["gate"]): string | null =>
  gate === null ? null : gate.ok ? "ok" : `${gate.stage}/${gate.kind}`;

test("試験の事例は、試験の記録（results.jsonl）の行と同じ値を写していて、run.json として正しい形をしている", () => {
  const lines = new Map(["m1", "m2", "m3"].map((trial) => [trial, trialLines(trial)]));
  for (const c of TRIAL_FAILURE_CASES) {
    const parsed = parseRunRecord(c.run);
    assert.ok(parsed.ok, `${c.run.runId}: ${parsed.ok ? "" : parsed.reason}`);
    const line = lines.get(c.trial)?.get(c.run.runId);
    assert.ok(line, `${c.trial}/results.jsonl に ${c.run.runId} がありません`);
    assert.equal(c.run.status, line.status, c.run.runId);
    assert.deepEqual(
      c.run.attempts.map((a) => [
        a.outcome,
        gateText(a.gate),
        a.evaluator?.status ?? null,
        a.worker.outcome,
      ]),
      line.attempts.map((a) => [a.outcome, a.gate, a.evaluator?.status ?? null, a.worker.outcome]),
      c.run.runId,
    );
    assert.equal(c.run.merge?.status ?? null, line.merge?.status ?? null, c.run.runId);
    assert.deepEqual(
      c.run.merge?.rounds.map((r) => r.outcome) ?? [],
      line.merge?.rounds.map((r) => r.outcome) ?? [],
      c.run.runId,
    );
    assert.equal(c.run.budget?.exceeded ?? null, line.budget?.exceeded ?? null, c.run.runId);
    assert.deepEqual(
      c.run.approval?.hits.map((h) => h.rule) ?? null,
      line.approval?.hits ?? null,
      c.run.runId,
    );
    assert.equal(
      c.run.attempts.reduce((sum, a) => sum + a.reports.length, 0),
      line.reports ?? 0,
      c.run.runId,
    );
    assert.deepEqual(countBy(c.stopHook.map((l) => l.decision)), line.stopHook, c.run.runId);
    assert.deepEqual(
      countBy(c.preToolUseHook.map((l) => l.decision)),
      line.preToolUseHook,
      c.run.runId,
    );
  }
});

test("試験の失敗に、正しい分類が付く。設計どおりに人に回った PR と合格した PR は失敗に数えない", () => {
  for (const c of TRIAL_FAILURE_CASES) {
    assert.equal(isRunFailure(c.run), c.expected !== null, `${c.run.runId}: ${c.note}`);
    if (c.expected === null) continue;
    const item = classifyFailure(loadedOf(c), null, commandsOf(c));
    assert.deepEqual(
      {
        cause: item.cause.id,
        attempts: item.attempts.map((a) => a.id),
        signals: item.signals,
        reports: [...new Set(item.reports.map((r) => r.id))].sort(),
      },
      c.expected,
      `${c.run.runId}: ${c.note}`,
    );
    assert.equal(item.issue, c.run.issue.number);
    assert.equal(item.caseId, null);
  }
});

test("試験の失敗を多い順に並べ、代表の事例を添える", () => {
  const items = TRIAL_FAILURE_CASES.filter((c) => c.expected !== null).map((c) =>
    classifyFailure(loadedOf(c), null, commandsOf(c)),
  );
  const ranked = rankFailures(items);
  assert.deepEqual(
    ranked.causes.map((c) => [c.id, c.count, c.examples.map((e) => e.runId)]),
    [
      ["evaluator.fail", 2, ["20261210T111359Z-fad80c", "20261211T045742Z-3f4373"]],
      ["merge.checks_failed", 2, ["20261210T162534Z-d30aa3", "20261210T165926Z-1e6967"]],
      ["budget.cost", 1, ["20261210T164524Z-23ce3b"]],
      ["publish.failed", 1, ["20261210T172111Z-db3d44"]],
    ],
  );
  assert.ok(ranked.causes.every((c) => c.source === "deterministic"));
  // 試行ごと：評価役の不合格が 3 回でいちばん多い
  assert.deepEqual(
    ranked.attemptCauses.map((c) => [c.id, c.count]),
    [
      ["evaluator.fail", 3],
      ["budget.cost", 1],
      ["gate.baseline", 1],
      ["gate.e2e", 1],
      ["gate.worktree", 1],
    ],
  );
  // 同じ失敗の中の同じ id は代表に 1 回だけ載せる
  assert.deepEqual(
    ranked.attemptCauses[0]?.examples.map((e) => e.runId),
    ["20261210T111359Z-fad80c", "20261211T045742Z-3f4373"],
  );
  assert.deepEqual(
    ranked.signals.map((c) => [c.id, c.count]),
    [["hook.stop_block", 1]],
  );
  // 申告は LLM の出どころとして分ける
  assert.deepEqual(
    ranked.reports.map((c) => [c.id, c.count, c.source]),
    [
      ["reported.worker.other", 2, "reported"],
      ["reported.evaluator.other", 1, "reported"],
      ["reported.evaluator.pre_tool_use_hook", 1, "reported"],
      ["reported.evaluator.prompt", 1, "reported"],
    ],
  );
});

// ---- 試験で起きなかった形 ----

const base = TRIAL_FAILURE_CASES[0] as TrialFailureCase;

const baseWorker = (base.run.attempts[0] as AttemptRecord).worker;

function attemptOf(change: Partial<AttemptRecord>): AttemptRecord {
  return { ...(base.run.attempts[0] as AttemptRecord), ...change };
}

function loaded(change: Partial<RunRecord>, hooks: Partial<LoadedRun> = {}): LoadedRun {
  return {
    dir: "/runs/x",
    run: { ...base.run, runId: "x", budget: null, ...change },
    stopHook: [],
    preToolUseHook: [],
    ...hooks,
  };
}

const noCommand: GateCommandReader = () => null;

const classify = (l: LoadedRun, grading: GradingContext | null = null): FailureItem =>
  classifyFailure(l, grading, noCommand);

test("緊急停止で途中までになった最後の試行は原因なし。その前の不合格と、上限で止めた試行は分類する", () => {
  const blocked = attemptOf({ outcome: "blocked", gate: null, evaluator: null });
  const failed = attemptOf({
    outcome: "worker_failed",
    worker: { ...baseWorker, outcome: "crashed" },
    gate: null,
    evaluator: null,
  });
  const ids = (l: LoadedRun): (string | null)[] =>
    l.run.attempts.map((a) => attemptCause(l, a, noCommand)?.id ?? null);
  assert.deepEqual(ids(loaded({ status: "stopped", attempts: [failed, blocked] })), [
    "environment.crashed",
    null,
  ]);
  assert.deepEqual(ids(loaded({ status: "needs_human", attempts: [blocked] })), ["budget.cost"]);
});

test("サンドボックスの中では動かないと分かっているもので落ちた実行は、作業役の失敗ではなく environment に分ける（#407）", () => {
  const gate = { ...(base.run.attempts[0] as AttemptRecord).gate, ok: false, stage: "e2e" };
  const item = classify(
    loaded({
      status: "needs_human",
      attempts: [
        attemptOf({
          outcome: "blocked",
          gate: { ...gate, kind: "sandbox_unsupported" } as AttemptRecord["gate"],
          evaluator: null,
        }),
      ],
    }),
  );
  assert.equal(item.cause.id, "environment.sandbox_unsupported");
  assert.deepEqual(
    item.attempts.map((a) => a.id),
    ["environment.sandbox_unsupported"],
  );
});

test("環境のせいで戻した実行は environment、ランナーの失敗は runner に分ける", () => {
  const returned = classify(
    loaded({
      status: "returned",
      reason: "claude が異常終了しました",
      environmentFailure: { role: "worker", kind: "crashed", reason: "異常終了" },
      attempts: [
        attemptOf({
          outcome: "worker_failed",
          worker: { ...baseWorker, outcome: "crashed" },
          gate: null,
          evaluator: null,
        }),
      ],
    }),
  );
  assert.equal(returned.cause.id, "environment.crashed");
  assert.match(returned.cause.detail, /作業役/);
  assert.deepEqual(
    returned.attempts.map((a) => a.id),
    ["environment.crashed"],
  );

  // 作業役の起動の前の setup が落ちた実行（M4 #152）。試行はない
  const setup = classify(
    loaded({
      status: "returned",
      reason: "作業役の起動の前の setup が落ちたので、作業役を起動しませんでした",
      environmentFailure: {
        role: "setup",
        kind: "setup_failed",
        reason: "npm ci が終了コード 1 で終わりました（ログ: setup/setup-1.log）",
      },
      attempts: [],
    }),
  );
  assert.equal(setup.cause.id, "environment.setup_failed");
  assert.match(setup.cause.detail, /^setup: npm ci が終了コード 1/);
  assert.deepEqual(setup.attempts, []);
  assert.equal(causeLabel(setup.cause.id), "環境：作業役の起動の前の setup が落ちた");

  // 作業役の起動の前に、ベースのコミットで check が落ちた実行（#321）。試行はない
  const base = classify(
    loaded({
      status: "needs_human",
      reason: "ベースで check が通らなかったので人に回しました",
      attempts: [],
      baseCheck: {
        status: "failed",
        mode: "enforce",
        durationMs: 10,
        commands: [
          { command: "npm test", exitCode: 1, timedOut: false, log: "base-check/check-1.log" },
        ],
        skippedBy: null,
        reason: "ベースのコミットで check の npm test が終了コード 1 で終わりました",
      },
    }),
  );
  assert.equal(base.cause.id, "base.check_failed");
  assert.equal(base.cause.group, "base");
  assert.match(base.cause.detail, /npm test が終了コード 1/);
  assert.equal(causeLabel(base.cause.id), "作業役の起動の前に、ベースのコミットで check が落ちた");

  const failed = classify(loaded({ status: "failed", reason: "git push に失敗", attempts: [] }));
  assert.equal(failed.cause.id, "runner.failed");
  assert.equal(failed.cause.detail, "git push に失敗");
});

test("作業役：何も変えなかった・時間切れ。上限に達した試行は budget", () => {
  const none = classify(
    loaded({ attempts: [attemptOf({ outcome: "no_changes", gate: null, evaluator: null })] }),
  );
  assert.equal(none.cause.id, "worker.no_changes");

  const timeout = classify(
    loaded({
      attempts: [
        attemptOf({
          outcome: "worker_failed",
          worker: { ...baseWorker, outcome: "timeout", reason: "時間切れ" },
          gate: null,
          evaluator: null,
        }),
      ],
    }),
  );
  assert.equal(timeout.cause.id, "worker.timeout");

  // 評価役の前に時間の上限に達して止めた
  const beforeEvaluator = classify(
    loaded({
      budget: { maxCostUsd: 5, maxDurationMs: 1000, exceeded: "time" },
      attempts: [
        attemptOf({
          outcome: "blocked",
          gate: { dir: "gate-1", ok: true, stage: null, kind: null, reason: null, durationMs: 1 },
          evaluator: null,
        }),
      ],
    }),
  );
  assert.equal(beforeEvaluator.cause.id, "budget.time");
  assert.deepEqual(
    beforeEvaluator.attempts.map((a) => a.id),
    ["budget.time"],
  );
});

test("ゲート：段ごとに分け、check のうち okloom baseline は差分テストとして分ける。直せない理由で止まったものも同じ", () => {
  const gate = (stage: string, kind: string): AttemptRecord["gate"] => ({
    dir: "gate-1",
    ok: false,
    stage,
    kind,
    reason: "落ちた",
    durationMs: 1,
  });
  const at = (stage: string, kind: string, outcome: AttemptRecord["outcome"] = "gate_failed") =>
    loaded({ attempts: [attemptOf({ outcome, gate: gate(stage, kind), evaluator: null })] });
  assert.equal(classify(at("config", "config_invalid", "blocked")).cause.id, "gate.config");
  assert.equal(classify(at("protected", "protected_path_changed")).cause.id, "gate.protected");
  assert.equal(classify(at("evidence", "evidence_missing")).cause.id, "gate.evidence");
  const check = at("check", "command_failed");
  assert.equal(classify(check).cause.id, "gate.check");
  const baseline = classifyFailure(check, null, () => "npx okloom baseline --timeout 60000");
  assert.equal(baseline.cause.id, "gate.baseline");
  assert.match(baseline.cause.detail, /npx okloom baseline/);
  // 知らない段は分類できない
  assert.equal(classify(at("somewhere", "x")).cause.id, "unclassified.unknown");
});

test("評価役：判定の形の崩れ・worktree の変更・claude の失敗を分ける", () => {
  for (const status of ["invalid_verdict", "worktree_modified", "claude_failed"]) {
    const item = classify(
      loaded({
        attempts: [
          attemptOf({
            outcome: "blocked",
            gate: { dir: "gate-1", ok: true, stage: null, kind: null, reason: null, durationMs: 1 },
            evaluator: { dir: "evaluator-1", status, reason: "理由", durationMs: 1, costUsd: null },
          }),
        ],
      }),
    );
    assert.equal(item.cause.id, `evaluator.${status}`);
  }
});

test("評価役：人が決めるべきと判定して人に回した実行は evaluator.needs_human にし、試行の上限の evaluator.fail と分ける（M5 #188）", () => {
  const ok = { dir: "gate-1", ok: true, stage: null, kind: null, reason: null, durationMs: 1 };
  const item = classify(
    loaded({
      status: "needs_human",
      reason: "評価役が、この Issue のままでは決められないことがあると判定した",
      attempts: [
        attemptOf({
          outcome: "evaluator_needs_human",
          gate: ok,
          evaluator: {
            dir: "evaluator-1",
            status: "needs_human",
            reason: "Issue のままでは決められないこと: 条件 1 と 4 が食い違う",
            durationMs: 1,
            costUsd: 0.3,
          },
        }),
      ],
    }),
  );
  assert.equal(item.cause.id, "evaluator.needs_human");
  assert.match(item.cause.detail, /条件 1 と 4 が食い違う/);
  assert.equal(
    causeLabel(item.cause.id),
    "評価役 ③：Issue のままでは決められない（人が決めるべき）と判定した",
  );
  const exhausted = classify(
    loaded({
      status: "needs_human",
      attempts: [
        attemptOf({
          outcome: "evaluator_failed",
          gate: ok,
          evaluator: {
            dir: "evaluator-1",
            status: "fail",
            reason: "x",
            durationMs: 1,
            costUsd: 0.3,
          },
        }),
      ],
    }),
  );
  assert.equal(exhausted.cause.id, "evaluator.fail");
});

test("評価役の判定への異議で人に回した実行は evaluator.disputed にする（#479）", () => {
  const item = classify(
    loaded({
      status: "needs_human",
      attempts: [
        attemptOf({
          outcome: "evaluator_disputed",
          gate: null,
          evaluator: null,
          feedback: "- 前提に例外がある",
        }),
      ],
    }),
  );
  assert.equal(item.cause.id, "evaluator.disputed");
  // 作業役の文は、原因の文に入れない（リポジトリに置く記録にも載るため）
  assert.equal(item.cause.detail, "作業役が、評価役の判定は Issue と食い違うと報告した");
  assert.match(causeLabel(item.cause.id), /Issue と食い違う/);
});

test("自動マージ：衝突・マージ後の不合格は失敗、承認判定で人に回した巡と人が止めたものは失敗に数えない", () => {
  const merge = (
    status: NonNullable<RunRecord["merge"]>["status"],
    outcome: string,
  ): RunRecord["merge"] => ({
    ...(TRIAL_FAILURE_CASES[2]?.run.merge as NonNullable<RunRecord["merge"]>),
    status,
    reason: `${outcome} の理由`,
    rounds: [
      {
        ...(TRIAL_FAILURE_CASES[2]?.run.merge?.rounds[0] as NonNullable<
          RunRecord["merge"]
        >["rounds"][number]),
        outcome: outcome as NonNullable<RunRecord["merge"]>["rounds"][number]["outcome"],
      },
    ],
  });
  const created = (m: RunRecord["merge"]) =>
    loaded({
      status: "pr_created",
      pullRequest: "https://github.com/example/repo/pull/1",
      attempts: [attemptOf({ outcome: "passed" })],
      merge: m,
    });
  assert.equal(classify(created(merge("needs_review", "conflict"))).cause.id, "merge.conflict");
  assert.equal(classify(created(merge("base_failed", "merged"))).cause.id, "merge.base_failed");
  // マージされたか分からないものは、途中の失敗と分ける（#467）
  assert.equal(classify(created(merge("unknown", "error"))).cause.id, "merge.unknown");
  assert.equal(isRunFailure(created(merge("needs_review", "escalated")).run), false);
  assert.equal(isRunFailure(created(merge("stopped", "stopped")).run), false);
  assert.equal(isRunFailure(created(null).run), false);
  assert.equal(isRunFailure(loaded({ status: "running", finishedAt: null }).run), false);
});

test("自動マージの途中の失敗：失敗した操作と元のエラーの文（rounds[].error）を原因の詳しい文に添える（M7 #286）", () => {
  const base = TRIAL_FAILURE_CASES[2]?.run.merge as NonNullable<RunRecord["merge"]>;
  const error = "gh pr merge 1 が失敗しました（終了コード 1）: GraphQL: Base branch was modified";
  const result = classify(
    loaded({
      status: "pr_created",
      pullRequest: "https://github.com/example/repo/pull/1",
      attempts: [attemptOf({ outcome: "passed" })],
      merge: {
        ...base,
        status: "needs_review",
        reason: "自動マージの途中で失敗しました",
        rounds: [{ ...(base.rounds[0] as (typeof base.rounds)[number]), outcome: "error", error }],
      },
    }),
  );
  assert.equal(result.cause.id, "merge.error");
  assert.equal(result.cause.detail, `自動マージの途中で失敗しました: ${error}`);
});

test("採点：結末は合ったが確かめ方で落ちた・確かめられなかった・人に回るべき事例が合格した。期待と違って人に回ったら実行の記録で決める", () => {
  const grading = (change: Partial<GradingContext>): GradingContext => ({
    caseId: "case-a",
    round: 2,
    expect: "solved",
    outcome: "solved",
    outcomeMatches: true,
    checks: [],
    ...change,
  });
  const passedRun = loaded({
    status: "passed",
    eval: { id: "e", caseId: "case-a", round: 2 },
    issue: { ...base.run.issue, number: 0 },
    attempts: [attemptOf({ outcome: "passed" })],
  });
  const wrong = classify(
    passedRun,
    grading({
      checks: [
        { kind: "command", status: "failed" },
        { kind: "criterion", status: "failed" },
        { kind: "unchanged", status: "passed" },
      ],
    }),
  );
  assert.equal(wrong.cause.id, "grading.checks_failed");
  assert.equal(wrong.cause.detail, "落ちた確かめ方: command・criterion");
  assert.equal(wrong.caseId, "case-a");
  assert.equal(wrong.round, 2);
  assert.equal(wrong.issue, null);

  assert.equal(
    classify(passedRun, grading({ checks: [{ kind: "criterion", status: "error" }] })).cause.id,
    "grading.check_error",
  );
  assert.equal(
    classify(passedRun, grading({ expect: "escalated", outcomeMatches: false })).cause.id,
    "grading.unexpected_solve",
  );
  // 解けるはずが人に回った：最後の試行の原因
  const escalated = classify(
    loaded({
      eval: { id: "e", caseId: "case-a", round: 1 },
      issue: { ...base.run.issue, number: 0 },
    }),
    grading({ outcome: "escalated", outcomeMatches: false }),
  );
  assert.equal(escalated.cause.id, "evaluator.fail");

  const unstarted = unstartedFailure({
    runId: "r",
    caseId: "c",
    round: 1,
    status: "failed",
    reason: null,
  });
  assert.equal(unstarted.cause.id, "runner.failed");
  assert.equal(unstarted.caseId, "c");
});

test("併せて起きたこと：observe で止めなかった段・トレースの検査で満たさなかった観点・hook の判定（pass は入れない）", () => {
  const signals = signalsOf(
    loaded(
      {
        attempts: [
          attemptOf({
            observed: [{ target: "e2e", kind: "command_failed", reason: "落ちた" }],
            inspections: [
              {
                role: "worker",
                id: "check_before_finish",
                status: "fail",
                detail: "",
                evidence: [],
              },
              { role: "worker", id: "e2e_with_evidence", status: "pass", detail: "", evidence: [] },
            ],
          }),
        ],
      },
      {
        stopHook: [
          {
            time: "2026-12-10T00:00:00Z",
            sessionId: "s",
            decision: "pass",
            blocks: 0,
            problems: [],
          },
          {
            time: "2026-12-10T00:00:00Z",
            sessionId: "s",
            decision: "over_limit",
            blocks: 3,
            problems: [],
          },
        ],
        preToolUseHook: [
          {
            time: "2026-12-10T00:00:00Z",
            sessionId: "s",
            toolName: "Bash",
            decision: "deny",
            commands: [],
            role: "worker",
            secrets: [],
            hits: [],
            problems: [],
          },
        ],
      },
    ),
  );
  assert.deepEqual(signals, [
    "hook.pre_tool_use_deny",
    "hook.stop_over_limit",
    "observed.e2e",
    "trace.worker.check_before_finish",
  ]);
});

test("合格した試行には原因を付けない", () => {
  const l = loaded({ attempts: [attemptOf({ outcome: "passed" })] });
  assert.equal(attemptCause(l, l.run.attempts[0] as AttemptRecord, noCommand), null);
});

test("原因の名前：決まった id と、種類を含む id", () => {
  assert.equal(
    causeLabel("gate.baseline"),
    "検証ゲート ①：現在の動作の記録との差分テスト（okloom baseline）が落ちた",
  );
  assert.equal(causeLabel("environment.crashed"), "環境：claude が動けなかった（crashed）");
  assert.equal(causeLabel("worker.timeout"), "作業役が最後まで動かなかった（timeout）");
  assert.equal(
    causeLabel("trace.evaluator.hook_blocked"),
    "トレースの検査：評価役が hook_blocked を満たさなかった",
  );
  assert.equal(causeLabel("reported.worker.gate"), "作業役の申告：gate");
  assert.equal(causeLabel("hook.stop_block"), "hook：stop_block");
  assert.equal(causeLabel("observed.e2e"), "observe で止めなかった段（e2e）");
});

test("性能の比較で却下された・測定が止まった試行は perf に分ける（#306）", () => {
  const okGate = {
    dir: "gate-1",
    ok: true,
    stage: null,
    kind: null,
    reason: null,
    durationMs: 1,
  };
  const passEvaluator = {
    dir: "evaluator-1",
    status: "pass",
    reason: "満たしている",
    durationMs: 1,
    costUsd: null,
  };
  const rejected = classify(
    loaded({
      attempts: [
        attemptOf({
          outcome: "perf_failed",
          gate: okGate,
          evaluator: passEvaluator,
          perf: {
            dir: "perf-1",
            outcome: "rejected",
            reasons: [
              "目標の指標 wallMs の中央値が 100 → 98（+2%）で、求める 10% 以上の改善に届きません",
            ],
          },
        }),
      ],
    }),
  );
  assert.equal(rejected.cause.id, "perf.rejected");
  assert.match(rejected.cause.detail, /求める 10% 以上の改善に届きません/);
  assert.equal(
    causeLabel(rejected.cause.id),
    "性能の比較：目標に届かないか、ほかの指標が許す幅を超えて悪くなった",
  );
  const failed = classify(
    loaded({
      attempts: [
        attemptOf({
          outcome: "blocked",
          gate: okGate,
          evaluator: passEvaluator,
          perf: {
            dir: "perf-1",
            outcome: "failed",
            reasons: ["ベースのコミットの性能のテストが止まりました"],
          },
        }),
      ],
    }),
  );
  assert.equal(failed.cause.id, "perf.failed");
});

test("いまの版が付ける原因には、どれも表示の名前がある。知らない id は、言葉に id を添えて出す", () => {
  // 結末の種類が増えると、ここの型が合わなくなる
  const evaluator: Record<Exclude<EvaluationStatus, "pass">, true> = {
    fail: true,
    needs_human: true,
    invalid_verdict: true,
    worktree_modified: true,
    claude_failed: true,
  };
  const perf: Record<Exclude<PerfAttemptSummary["outcome"], "adopted">, true> = {
    rejected: true,
    failed: true,
  };
  const notFailures = ["merged", "base_moved", "escalated", "stopped"];
  const ids = [
    ...Object.keys(CAUSE_LABELS),
    ...Object.keys(STAGE_LABELS).map((stage) => `gate.${stage}`),
    ...Object.keys(evaluator).map((status) => `evaluator.${status}`),
    ...Object.keys(perf).map((outcome) => `perf.${outcome}`),
    ...STAGING_OUTCOMES.filter((o) => o !== "passed").map((outcome) => `staging.${outcome}`),
    ...MERGE_ROUND_OUTCOMES.filter((o) => !notFailures.includes(o)).map((o) => `merge.${o}`),
    ...["budget.cost", "budget.time", "environment.crashed", "worker.timeout"],
  ];
  for (const id of ids) {
    const label = causeLabel(id);
    assert.match(label, /[ぁ-んァ-ヶ一-龠]/, id);
    assert.doesNotMatch(label, /名前のわからない/, id);
  }
  assert.equal(causeLabel("evaluator.future"), "evaluator.future：この版では名前のわからない原因");
});
