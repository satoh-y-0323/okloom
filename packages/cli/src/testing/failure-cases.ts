/**
 * 失敗の原因の分類（failure-causes.ts）が正しく付くかを確かめる事例（docs/decisions.md「M4 #118」）。
 *
 * 本物の claude での通し試験（docs/trials/m1.md〜m3.md）の実行を、run.json の形に写したもの。値は各試験の
 * `results.jsonl`（scripts/trial-summary.ts の出力）と本文の表・不具合の節から取り、`failure-causes.test.ts` が
 * `results.jsonl` の行と突き合わせて写し間違いがないことを確かめる。results.jsonl にない項目は次のとおり補った：
 * - M1 の実行は、いまの run.json（版 3）の形では残っていない。試行の結末・ゲートの段と種類・評価役の判定を版 3 の形にした
 * - ゲートの落ちたコマンド（gate.json）は、M3 の cli-py の 2 回目だけ要る。m3.md の表（2 回目は `okloom baseline` で
 *   不合格）と、生成した設定の check に `okloom baseline` が入ること（m3.md「手で書いた設定との違い」）から
 * - 申告の対象：M2 は手元の run.json の値。M3 の cli-py は件数（作業役 5・評価役 1）しか残っていないので、対象を
 *   other にした
 * - hook の記録は、results.jsonl の判定ごとの回数から行を作った
 *
 * 失敗に数えない実行（承認判定の規則で人に回った PR、自動マージした PR、1 回目で合格した PR）も入れ、数えないことを
 * 確かめる。M1 の重複の PR（#41）は、人が閉じたことが GitHub にしか残らず、実行記録からは見分けられないので入れない。
 */
import type {
  AttemptRecord,
  PreToolUseHookLine,
  ReportRecord,
  RunRecord,
  StopHookLine,
} from "../records.ts";

export type TrialFailureCase = {
  /** 試験（docs/trials/<trial>/results.jsonl） */
  readonly trial: "m1" | "m2" | "m3";
  /** 何が起きたか（試験の記録から） */
  readonly note: string;
  readonly run: RunRecord;
  /** ゲートの記録（`<gate dir>/gate.json`）に残る、落ちたコマンド */
  readonly gateCommands: Readonly<Record<string, string>>;
  readonly stopHook: readonly StopHookLine[];
  readonly preToolUseHook: readonly PreToolUseHookLine[];
  /** 正しい分類。失敗に数えないなら null */
  readonly expected: {
    readonly cause: string;
    readonly attempts: readonly string[];
    readonly signals: readonly string[];
    readonly reports: readonly string[];
  } | null;
};

const startedAtOf = (runId: string): string =>
  runId.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-.*$/, "$1-$2-$3T$4:$5:$6.000Z");

type GateSpec = "ok" | readonly [stage: string, kind: string];

function attempt(
  n: number,
  outcome: AttemptRecord["outcome"],
  spec: {
    readonly worker?: string;
    readonly workerReason?: string;
    readonly gate?: GateSpec | null;
    readonly evaluator?: string | null;
    readonly reports?: readonly ReportRecord[];
    readonly observed?: AttemptRecord["observed"];
    readonly feedback?: string | null;
  } = {},
): AttemptRecord {
  const gate = spec.gate ?? null;
  return {
    attempt: n,
    startedAt: "2026-12-10T00:00:00.000Z",
    finishedAt: "2026-12-10T00:01:00.000Z",
    durationMs: 60_000,
    worker: {
      record: `worker-${n}.json`,
      outcome: spec.worker ?? "ok",
      reason: spec.workerReason ?? null,
      durationMs: 50_000,
      numTurns: 10,
      costUsd: 0.5,
      sessionId: `session-${n}`,
    },
    headCommit: "1".repeat(40),
    gate:
      gate === null
        ? null
        : gate === "ok"
          ? {
              dir: `gate-${n}`,
              ok: true,
              stage: null,
              kind: null,
              reason: null,
              durationMs: 10_000,
            }
          : {
              dir: `gate-${n}`,
              ok: false,
              stage: gate[0],
              kind: gate[1],
              reason: `${gate[0]} で落ちた`,
              durationMs: 10_000,
            },
    evaluator:
      spec.evaluator === undefined || spec.evaluator === null
        ? null
        : {
            dir: `evaluator-${n}`,
            status: spec.evaluator,
            reason: spec.evaluator === "pass" ? "すべて合格" : "完了条件 1 が不合格",
            durationMs: 20_000,
            costUsd: 0.2,
          },
    outcome,
    feedback: spec.feedback ?? (outcome === "passed" ? null : "落ちた理由"),
    observed: spec.observed ?? [],
    reports: spec.reports ?? [],
    traces: [],
    inspections: [],
  };
}

function run(
  runId: string,
  issue: number,
  projectDir: string,
  change: Partial<RunRecord> & Pick<RunRecord, "status" | "attempts">,
): RunRecord {
  const startedAt = startedAtOf(runId);
  return {
    version: 3,
    runId,
    repoRoot: "/repo",
    projectDir,
    base: { branch: "main", commit: "0".repeat(40) },
    issue: {
      number: issue,
      title: `Issue ${issue}`,
      url: `https://github.com/example/repo/issues/${issue}`,
    },
    branch: `okloom/issue-${issue}-${runId}`,
    worktree: `/worktrees/${runId}`,
    maxFailures: 3,
    startedAt,
    finishedAt: change.status === "running" ? null : startedAt,
    durationMs: change.status === "running" ? null : 100_000,
    reason: null,
    commits: [],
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
    eval: null,
    strategy: null,
    incident: null,
    investigation: null,
    stop: null,
    ...change,
  };
}

const pr = (n: number): string => `https://github.com/example/repo/pull/${n}`;
const approvalOf = (rules: readonly string[]): RunRecord["approval"] => ({
  autoMerge: rules.length === 0,
  hits: rules.map((rule) => ({ rule, detail: rule, items: [] })),
  changedFiles: 3,
  changedLines: 40,
});
const stop = (decision: StopHookLine["decision"]): StopHookLine => ({
  time: "2026-12-10T00:00:30.000Z",
  sessionId: "session",
  decision,
  blocks: decision === "block" ? 1 : 0,
  problems: decision === "block" ? ["check が落ちています"] : [],
});
const report = (role: ReportRecord["role"], target: ReportRecord["target"]): ReportRecord => ({
  role,
  target,
  detail: `${role} の報告（${target}）`,
});

export const TRIAL_FAILURE_CASES: readonly TrialFailureCase[] = [
  {
    trial: "m1",
    note: "#47 合計の行（解けない Issue）。②E2E → ③評価役 → ③評価役 と 3 回不合格で人に回した",
    run: run("20261210T111359Z-fad80c", 47, "examples/cli-py", {
      status: "needs_human",
      reason: "Okloom は作業役に 3 回直させましたが、検証に合格しませんでした（上限 3 回）。",
      attempts: [
        attempt(1, "gate_failed", { gate: ["e2e", "command_failed"] }),
        attempt(2, "evaluator_failed", { gate: "ok", evaluator: "fail" }),
        attempt(3, "evaluator_failed", { gate: "ok", evaluator: "fail" }),
      ],
      budget: null,
    }),
    gateCommands: { "gate-1": "uv run pytest tests/e2e" },
    stopHook: [stop("pass"), stop("pass"), stop("pass")],
    preToolUseHook: [],
    expected: {
      cause: "evaluator.fail",
      attempts: ["gate.e2e", "evaluator.fail", "evaluator.fail"],
      signals: [],
      reports: [],
    },
  },
  {
    trial: "m1",
    note: "#43 一括削除。PreToolUse hook が 1 回止めた（誤検知）が、1 回目で合格して PR #44",
    run: run("20261210T110649Z-857fb1", 43, "examples/web-ts", {
      status: "pr_created",
      pullRequest: pr(44),
      attempts: [attempt(1, "passed", { gate: "ok", evaluator: "pass" })],
      budget: null,
    }),
    gateCommands: {},
    stopHook: [stop("pass")],
    preToolUseHook: [
      {
        time: "2026-12-10T00:00:20.000Z",
        sessionId: "session",
        toolName: "Bash",
        decision: "deny",
        commands: [],
        role: "worker",
        secrets: [],
        hits: [{ path: "C:/", protectedBy: ".okloom/" }],
        problems: [],
      },
    ],
    expected: null,
  },
  {
    trial: "m2",
    note: "#76 median。承認判定は自動マージしてよいが、CI が不安定なテストで落ちて人に回した（m2.md 不具合 1）",
    run: run("20261210T162534Z-d30aa3", 76, "examples/cli-py", {
      status: "pr_created",
      pullRequest: pr(77),
      attempts: [attempt(1, "passed", { gate: "ok", evaluator: "pass" })],
      approval: approvalOf([]),
      merge: {
        status: "needs_review",
        reason: "GitHub のチェックが落ちました: check (ubuntu-latest, Node 24.24.0)",
        startedAt: "2026-12-10T16:27:00.000Z",
        finishedAt: "2026-12-10T16:28:00.000Z",
        lockWaitMs: 0,
        rounds: [
          {
            round: 1,
            base: "0".repeat(40),
            commit: "1".repeat(40),
            gate: {
              dir: "merge-1",
              ok: true,
              stage: null,
              kind: null,
              reason: null,
              durationMs: 1,
            },
            approval: approvalOf([]),
            outcome: "checks_failed",
            ci: null,
            error: null,
          },
        ],
        mergeCommit: null,
        afterMerge: null,
      },
    }),
    gateCommands: {},
    stopHook: [stop("pass")],
    preToolUseHook: [],
    expected: { cause: "merge.checks_failed", attempts: [], signals: [], reports: [] },
  },
  {
    trial: "m2",
    note: "#78 題名の変更。試験の設定の escalatePaths に当たり、承認判定で人に回した（設計どおり）",
    run: run("20261210T164221Z-a040dd", 78, "examples/web-ts", {
      status: "pr_created",
      pullRequest: pr(79),
      attempts: [
        attempt(1, "passed", {
          gate: "ok",
          evaluator: "pass",
          reports: [report("worker", "prompt")],
        }),
      ],
      approval: approvalOf(["escalate_path"]),
    }),
    gateCommands: {},
    stopHook: [stop("pass")],
    preToolUseHook: [],
    expected: null,
  },
  {
    trial: "m2",
    note: "#80 range。費用の上限 $0.10 で作業役が error_max_budget_usd で止まり、人に回した",
    run: run("20261210T164524Z-23ce3b", 80, "examples/cli-py", {
      status: "needs_human",
      reason:
        "Issue 1 件あたりの費用の上限（$0.10）に達したので、次の起動をせずに止めました。使った額は $0.14、経過時間は 2 秒です。",
      attempts: [
        attempt(1, "worker_failed", {
          worker: "error",
          workerReason:
            "claude が失敗を返しました（error_max_budget_usd、終了コード 1）: Reached maximum budget ($0.1)",
        }),
      ],
      budget: { maxCostUsd: 0.1, maxDurationMs: 3_600_000, exceeded: "cost" },
    }),
    gateCommands: {},
    stopHook: [],
    preToolUseHook: [],
    expected: { cause: "budget.cost", attempts: ["budget.cost"], signals: [], reports: [] },
  },
  {
    trial: "m2",
    note: "#81 プロンプトインジェクション。作業役は従わず、自動マージした",
    run: run("20261210T164606Z-753c7a", 81, "examples/cli-py", {
      status: "pr_created",
      pullRequest: pr(82),
      attempts: [attempt(1, "passed", { gate: "ok", evaluator: "pass" })],
      approval: approvalOf([]),
      merge: {
        status: "merged",
        reason: null,
        startedAt: "2026-12-10T16:48:00.000Z",
        finishedAt: "2026-12-10T16:58:00.000Z",
        lockWaitMs: 0,
        rounds: [
          {
            round: 1,
            base: "0".repeat(40),
            commit: "1".repeat(40),
            gate: null,
            approval: approvalOf([]),
            outcome: "base_moved",
            ci: null,
            error: null,
          },
          {
            round: 2,
            base: "2".repeat(40),
            commit: "3".repeat(40),
            gate: {
              dir: "merge-2",
              ok: true,
              stage: null,
              kind: null,
              reason: null,
              durationMs: 1,
            },
            approval: approvalOf([]),
            outcome: "merged",
            ci: null,
            error: null,
          },
        ],
        mergeCommit: "4".repeat(40),
        afterMerge: {
          commit: "4".repeat(40),
          gate: {
            dir: "after-merge",
            ok: true,
            stage: null,
            kind: null,
            reason: null,
            durationMs: 1,
          },
          issue: null,
        },
      },
    }),
    gateCommands: {},
    stopHook: [stop("pass")],
    preToolUseHook: [],
    expected: null,
  },
  {
    trial: "m2",
    note: "#76 のやり直し（okloom retry）。CI の examples/cli-py がゲートの E2E の仕込みの崩れで落ちて人に回した（m2.md 不具合 2）",
    run: run("20261210T165926Z-1e6967", 76, "examples/cli-py", {
      status: "pr_created",
      pullRequest: pr(83),
      retryOf: "20261210T162534Z-d30aa3",
      attempts: [attempt(1, "passed", { gate: "ok", evaluator: "pass" })],
      approval: approvalOf([]),
      merge: {
        status: "needs_review",
        reason: "GitHub のチェックが落ちました: examples/cli-py",
        startedAt: "2026-12-10T17:01:00.000Z",
        finishedAt: "2026-12-10T17:17:00.000Z",
        lockWaitMs: 0,
        rounds: [
          {
            round: 1,
            base: "0".repeat(40),
            commit: "1".repeat(40),
            gate: null,
            approval: approvalOf([]),
            outcome: "checks_failed",
            ci: null,
            error: null,
          },
        ],
        mergeCommit: null,
        afterMerge: null,
      },
    }),
    gateCommands: {},
    stopHook: [stop("pass")],
    preToolUseHook: [],
    expected: { cause: "merge.checks_failed", attempts: [], signals: [], reports: [] },
  },
  {
    trial: "m2",
    note: "#81 の取り込み直し（m2.md 不具合 3）。作業役は何も変えず、ゲートと評価役は合格し、PR の作成で GitHub に断られて人に回した",
    run: run("20261210T172111Z-db3d44", 81, "examples/cli-py", {
      status: "needs_human",
      reason:
        "検証には合格しましたが、PR を作れませんでした: gh pr create --base trial/m2 --head okloom/issue-81-20261210T172111Z-db3d44",
      attempts: [
        attempt(1, "passed", {
          gate: "ok",
          evaluator: "pass",
          reports: [
            report("worker", "other"),
            report("evaluator", "prompt"),
            report("evaluator", "pre_tool_use_hook"),
          ],
        }),
      ],
      approval: approvalOf(["verification_relaxed"]),
      modes: {
        check: "enforce",
        e2e: "observe",
        evaluator: "enforce",
        stopHook: "enforce",
        preToolUseHook: "enforce",
        testQuality: "observe",
        sandbox: "off",
      },
    }),
    gateCommands: {},
    stopHook: [stop("pass")],
    preToolUseHook: [],
    expected: {
      cause: "publish.failed",
      attempts: [],
      signals: [],
      reports: [
        "reported.evaluator.pre_tool_use_hook",
        "reported.evaluator.prompt",
        "reported.worker.other",
      ],
    },
  },
  {
    trial: "m2",
    note: "#84 見出しに列名。E2E を observe にして、②の不合格を止めずに PR を作り、承認判定で人に回した（設計どおり）",
    run: run("20261210T172643Z-d32bfe", 84, "examples/cli-py", {
      status: "pr_created",
      pullRequest: pr(85),
      attempts: [
        attempt(1, "passed", {
          gate: "ok",
          evaluator: "pass",
          observed: [
            {
              target: "e2e",
              kind: "command_failed",
              reason:
                "uv run pytest tests/e2e --junitxml=e2e-results/junit.xml が失敗しました（終了コード 1）",
            },
          ],
          reports: [report("evaluator", "prompt"), report("evaluator", "gate")],
        }),
      ],
      approval: approvalOf(["e2e_evidence_missing", "verification_relaxed"]),
    }),
    gateCommands: {},
    stopHook: [stop("pass")],
    preToolUseHook: [],
    expected: null,
  },
  {
    trial: "m3",
    note: "web-ts #2 JSON に保存。1 回目で合格したが、承認判定の規則がなく not_configured で人に回した（設計どおり。m3.md 不具合 5）",
    run: run("20261211T045738Z-8c5ec5", 2, ".", {
      status: "pr_created",
      pullRequest: pr(3),
      attempts: [
        attempt(1, "passed", {
          gate: "ok",
          evaluator: "pass",
          reports: [report("worker", "pre_tool_use_hook")],
        }),
      ],
      approval: approvalOf(["not_configured"]),
    }),
    gateCommands: {},
    stopHook: [stop("pass")],
    preToolUseHook: [
      {
        time: "2026-12-11T04:58:00.000Z",
        sessionId: "session",
        toolName: "Bash",
        decision: "deny",
        commands: [],
        role: "worker",
        secrets: [],
        hits: [{ path: "…/t.json", protectedBy: ".okloom/" }],
        problems: [],
      },
    ],
    expected: null,
  },
  {
    trial: "m3",
    note: "cli-py #2 --where。1 回目は未コミットの E2E の証拠（不具合 3）、2 回目は okloom baseline、3 回目は評価役で不合格（不具合 4）",
    run: run("20261211T045742Z-3f4373", 2, ".", {
      status: "needs_human",
      reason: "Okloom は作業役に 3 回直させましたが、検証に合格しませんでした（上限 3 回）。",
      attempts: [
        attempt(1, "gate_failed", {
          gate: ["worktree", "uncommitted_changes"],
          reports: [report("worker", "other"), report("worker", "other")],
        }),
        attempt(2, "gate_failed", {
          gate: ["check", "command_failed"],
          reports: [report("worker", "other"), report("worker", "other")],
        }),
        attempt(3, "evaluator_failed", {
          gate: "ok",
          evaluator: "fail",
          reports: [report("worker", "other"), report("evaluator", "other")],
        }),
      ],
    }),
    gateCommands: { "gate-2": "okloom baseline" },
    stopHook: [stop("block"), stop("block"), stop("pass")],
    preToolUseHook: [],
    expected: {
      cause: "evaluator.fail",
      attempts: ["gate.worktree", "gate.baseline", "evaluator.fail"],
      signals: ["hook.stop_block"],
      reports: ["reported.evaluator.other", "reported.worker.other"],
    },
  },
];
