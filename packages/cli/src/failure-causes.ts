/**
 * 失敗した実行を原因ごとに分類し、多い順に並べる（docs/decisions.md「M4 #118」。architecture.md 10 章の「原因分析」）。
 *
 * 分類はすべて決定論で付ける。材料は実行記録（run.json の結末・試行ごとのゲートの段と種類・評価役の判定・作業役の
 * 失敗の種類・費用と時間の上限・自動マージの巡）、ゲートの判定（`gate-<n>/gate.json` の落ちたコマンド）、hook の記録、
 * トレースの検査の結果（trace-inspection.ts）、採点の結果（eval.ts の result.json の結末と checks）。
 * LLM には分類させない。作業役と評価役が書いた Okloom への報告（problem-report.ts）は LLM の申告として、決定論の
 * 分類とは分けて並べる（source が "reported"）。
 *
 * 何を失敗に数えるか：
 * - `okloom run` の実行：人に回した（needs_human）・戻した（returned）・ランナーが失敗した（failed）実行と、PR を
 *   作ったが自動マージで止まった（CI の失敗・衝突・取り込み後の不合格・時間切れ・gh や git の失敗）か、マージ後の
 *   ベースブランチの検証で落ちた実行。承認判定の規則で人に回した PR と、人が止めた自動マージは、設計どおりの
 *   動きなので数えない。実行中の実行も数えない
 * - 採点（`okloom eval`）の実行：点数に数えなかった（matched でない）回すべて
 *
 * 1 つの失敗には、結末を決めた原因（cause）を 1 つ付ける。並べるのはこの原因の数。試行ごとの不合格の原因
 * （attempts）・併せて起きたこと（signals）・申告（reports）も添え、それぞれ別に数える。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isBaselineCommand } from "./config.ts";
import { isJudged } from "./gate.ts";
import { isEnvironmentFailureKind } from "./quarantine.ts";
import type { AttemptRecord, LoadedRun, RunRecord } from "./records.ts";

/** 原因の大きな分け方。id は `<group>.<細目>` */
export const CAUSE_GROUPS = [
  /** claude が環境のせいで動けなかった（無い・未ログイン・異常終了・壊れた出力）か、作業役の起動の前の setup が落ちた */
  "environment",
  /** ランナー自身の失敗（git・gh の失敗、事例を始められない） */
  "runner",
  /** Issue 1 件あたりの費用・時間の上限 */
  "budget",
  /** 作業役を起動する前の、ベースのコミットの check（#321） */
  "base",
  /** 作業役（何も変えなかった・最後まで動かなかった） */
  "worker",
  /** 検証ゲート ①②（段ごと） */
  "gate",
  /** テストの品質の硬いルール（#347。①② の後・③ の前） */
  "testQuality",
  /** 評価役 ③ */
  "evaluator",
  /** 性能の改善の Issue の新旧の比較（#306） */
  "perf",
  /** ステージングへのデプロイの段（#311） */
  "staging",
  /** 検証に合格した後（記録し直し・push・PR の作成） */
  "publish",
  /** 自動マージ（CI・衝突・取り込み後の ①②・マージ後のベースブランチ） */
  "merge",
  /** 採点の正解の確かめ方（検証をすり抜けた見落とし） */
  "grading",
  /** どれにも当たらない */
  "unclassified",
] as const;
export type CauseGroup = (typeof CAUSE_GROUPS)[number];

/** 分類の出どころ。deterministic：記録から決定論で付けた。reported：作業役か評価役の申告（LLM。確かめていない） */
export type CauseSource = "deterministic" | "reported";

/** 付けた原因 1 つ */
export type Cause = {
  /** `<group>.<細目>`（例：gate.e2e、evaluator.fail、environment.crashed） */
  readonly id: string;
  readonly group: CauseGroup;
  /** 人が読む根拠（記録の値） */
  readonly detail: string;
};

/** 試行 1 回の不合格の原因 */
export type AttemptCause = Cause & { readonly attempt: number };

/** 作業役か評価役の申告 1 件（problem-report.ts）。id は `reported.<役>.<対象>` */
export type ReportedCause = {
  readonly id: string;
  readonly attempt: number;
  readonly role: string;
  readonly target: string;
  readonly detail: string;
};

/** 採点の実行の、点数に関わる結果（eval.ts の EvalRunResult のうち使うもの） */
export type GradingContext = {
  readonly caseId: string;
  readonly round: number;
  readonly expect: string;
  readonly outcome: string;
  readonly outcomeMatches: boolean;
  readonly checks: readonly { readonly kind: string; readonly status: string }[];
};

/** 失敗 1 件 */
export type FailureItem = {
  readonly runId: string;
  /** 採点の事例。okloom run の実行なら null */
  readonly caseId: string | null;
  readonly round: number | null;
  /** Issue の番号。採点の実行なら null */
  readonly issue: number | null;
  readonly status: string;
  /** 結末の理由（run.json の reason） */
  readonly reason: string | null;
  /** 結末を決めた原因（決定論） */
  readonly cause: Cause;
  /** 試行ごとの不合格の原因（決定論。合格した試行は入れない） */
  readonly attempts: readonly AttemptCause[];
  /** 併せて起きたこと（決定論。observe で止めなかった段・hook の判定・トレースの検査で満たさなかった観点） */
  readonly signals: readonly string[];
  /** 作業役と評価役の申告（LLM。確かめていない） */
  readonly reports: readonly ReportedCause[];
};

/** 自動マージされたかが分からない実行の原因。集めた行では、マージした側を決めない印にもなる（metrics.ts の outcomeOf。#467） */
export const MERGE_UNKNOWN_CAUSE = "merge.unknown";

export const CAUSE_LABELS: Readonly<Record<string, string>> = {
  "runner.failed": "ランナーの失敗（git・gh・事例を始められないなど）",
  "environment.setup_failed": "環境：作業役の起動の前の setup が落ちた",
  "environment.plugin_outdated": "環境：Claude Code に入っている okloom のプラグインが古い",
  "environment.sandbox_cache_unusable":
    "環境：サンドボックスの依存のキャッシュの置き場所を用意できなかった",
  "environment.log_unwritable": "環境：コマンドの出力のログを書けなかった",
  "environment.sandbox_lost": "環境：使えていたサンドボックスを使えなくなった",
  "environment.base_setup_failed":
    "環境：自動マージで、取り込んだ最新のベースの setup が通らなかった",
  "environment.base_unverified": "環境：マージ後のベースブランチの検証を動かせなかった",
  "environment.sandbox_unsupported":
    "環境：サンドボックスの中では動かないと分かっているもので落ちた",
  "budget.cost": "費用の上限に達した",
  "budget.time": "時間の上限に達した",
  "base.check_failed": "作業役の起動の前に、ベースのコミットで check が落ちた",
  "worker.no_changes": "作業役がコミットを作らなかった",
  "worker.commit_message":
    "作業役のコミットのメッセージに、push してはいけないもの（秘密の値・手元の絶対パス・ほかの Issue を閉じる語）があった",
  "gate.config": "検証ゲート：設定を読めない",
  "gate.worktree": "検証ゲート：コミットしていない変更がある",
  "gate.protected": "検証ゲート：保護されたパスを変えた",
  "gate.setup": "検証ゲート ①：setup が落ちた",
  "gate.check": "検証ゲート ①：check（型・lint・テスト）が落ちた",
  "gate.baseline": "検証ゲート ①：現在の動作の記録との差分テスト（okloom baseline）が落ちた",
  "gate.e2e": "検証ゲート ②：E2E が落ちた",
  "gate.evidence": "検証ゲート ②：E2E の証拠がない",
  "gate.reproduce":
    "検証ゲート：障害の再現テストを確かめられなかった（ない・ベースでも通る・修正後も落ちる）",
  "testQuality.failed":
    "テストの品質の硬いルール：複雑さが閾値を超えた（modes.testQuality が enforce）",
  "evaluator.fail": "評価役 ③：完了条件を満たさないと判定した",
  "evaluator.needs_human": "評価役 ③：Issue のままでは決められない（人が決めるべき）と判定した",
  "evaluator.disputed":
    "評価役 ③：不合格の判定が Issue と食い違うと、作業役がコミットを変えずに報告した",
  "evaluator.invalid_verdict": "評価役 ③：判定の形が崩れた",
  "evaluator.worktree_modified": "評価役 ③：worktree か ①② の出力を変えた",
  "evaluator.claude_failed": "評価役 ③：claude が最後まで動かなかった",
  "perf.rejected": "性能の比較：目標に届かないか、ほかの指標が許す幅を超えて悪くなった",
  "perf.failed": "性能の比較：性能のテストのコマンドが止まった",
  "staging.denied": "ステージング：段のコマンドが設定の production.deny に当たった",
  "staging.identity_failed": "ステージング：認証情報がないか、身元の確かめが合わなかった",
  "staging.deploy_failed": "ステージング：デプロイのコマンドが落ちた",
  "staging.verify_failed": "ステージング：起動を確かめるコマンドが落ちた",
  "staging.budget_exceeded": "ステージング：Issue の時間の上限で止めた",
  "publish.failed": "検証に合格した後（記録し直し・push・PR の作成）で止まった",
  "merge.conflict": "自動マージ：ベースと衝突した",
  "merge.gate_failed": "自動マージ：ベースを取り込んだ後の ①② で落ちた",
  "merge.checks_failed": "自動マージ：CI のチェックが落ちた",
  "merge.timeout": "自動マージ：待ち時間の上限に達した",
  "merge.error": "自動マージ：gh か git が失敗した",
  "merge.unknown": "自動マージ：マージの操作の後に読み直しても、マージされたと分からない",
  "merge.base_failed": "自動マージ：マージ後のベースブランチの検証で落ちた",
  "grading.checks_failed":
    "採点：結末は合ったが、正解の確かめ方で落ちた（検証の見落としか、事例の誤り）",
  "grading.check_error": "採点：正解を確かめられなかった",
  "grading.unexpected_solve":
    "採点：人に回るべき事例が検証に合格した（検証の見落としか、事例の誤り）",
  "unclassified.unknown": "分類できない",
};

const ROLE_LABELS: Readonly<Record<string, string>> = {
  worker: "作業役",
  evaluator: "評価役",
  setup: "setup",
};

/** 原因・印・申告の id を人が読む名前にする */
export function causeLabel(id: string): string {
  // id は、集めた行（run-rows.ts）から来ることもある
  if (Object.hasOwn(CAUSE_LABELS, id)) return CAUSE_LABELS[id] as string;
  const [head, ...rest] = id.split(".");
  const tail = rest.join(".");
  if (head === "environment") return `環境：claude が動けなかった（${tail}）`;
  if (head === "worker") return `作業役が最後まで動かなかった（${tail}）`;
  if (head === "observed") return `observe で止めなかった段（${tail}）`;
  if (head === "hook") return `hook：${tail}`;
  if (head === "trace") {
    const [role = "", inspection = ""] = rest;
    return `トレースの検査：${ROLE_LABELS[role] ?? role}が ${inspection} を満たさなかった`;
  }
  if (head === "reported") {
    const [role = "", target = ""] = rest;
    return `${ROLE_LABELS[role] ?? role}の申告：${target}`;
  }
  // 新しい版が送った行と集計にだけある id。言葉で出し、調べられるように id を添える
  return `${id}：この版では名前のわからない原因`;
}

/** 失敗に数える自動マージの巡の結末（承認判定の escalated と人の stopped は数えない） */
const MERGE_FAILURE_ROUNDS: ReadonlySet<string> = new Set([
  "conflict",
  "gate_failed",
  "checks_failed",
  "timeout",
  "error",
]);

/** 自動マージで失敗した巡の結末。失敗でなければ null */
function mergeFailure(run: RunRecord): Cause | null {
  const { merge } = run;
  if (merge === null) return null;
  if (merge.status === "base_failed") {
    const detail = merge.reason ?? "マージ後のベースブランチの検証で落ちた";
    const gate = merge.afterMerge?.gate;
    // 動かせなかったものは、変更が落ちたとは数えない（#446）。前の版の記録も同じ形
    return gate !== undefined && !isJudged(gate)
      ? cause("environment.base_unverified", detail)
      : cause("merge.base_failed", detail);
  }
  const last = merge.rounds[merge.rounds.length - 1];
  if (merge.status === "unknown") {
    const detail = merge.reason ?? "マージされたかが分からない";
    return cause(MERGE_UNKNOWN_CAUSE, last?.error == null ? detail : `${detail}: ${last.error}`);
  }
  if (merge.status !== "needs_review") return null;
  if (last === undefined || !MERGE_FAILURE_ROUNDS.has(last.outcome)) return null;
  const detail = merge.reason ?? `${last.round} 巡目: ${last.outcome}`;
  if (last.gate?.kind === "base_setup_failed") {
    return cause("environment.base_setup_failed", detail);
  }
  // 失敗した操作と元のエラーの文があれば添える（M7 #286）
  return cause(`merge.${last.outcome}`, last.error === null ? detail : `${detail}: ${last.error}`);
}

/** okloom run の実行が失敗か（上の「何を失敗に数えるか」） */
export function isRunFailure(run: RunRecord): boolean {
  switch (run.status) {
    case "needs_human":
    case "returned":
    case "failed":
      return true;
    case "pr_created":
      return mergeFailure(run) !== null;
    case "running":
    case "passed":
    // 緊急停止は人が止めたもので、失敗に数えない（M7 #227）
    case "stopped":
      return false;
  }
}

function cause(id: string, detail: string): Cause {
  const group = id.split(".", 1)[0] as CauseGroup;
  return { id, group: CAUSE_GROUPS.includes(group) ? group : "unclassified", detail };
}

/** ゲートの記録（gate.json）から、落ちたコマンドを読む。読めなければ null */
export type GateCommandReader = (run: LoadedRun, gateDir: string) => string | null;

/** 実行記録のディレクトリの `<gate>/gate.json` の failure.command を読む */
export const readGateCommand: GateCommandReader = (run, gateDir) => {
  const file = join(run.dir, gateDir, "gate.json");
  if (!existsSync(file)) return null;
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    const failure = (value as { failure?: { command?: unknown } } | null)?.failure;
    return typeof failure?.command === "string" ? failure.command : null;
  } catch {
    return null;
  }
};

function gateCause(gate: NonNullable<AttemptRecord["gate"]>, command: string | null): Cause {
  const stage = gate.stage ?? "unknown";
  const detail = `${stage}/${gate.kind ?? "unknown"}${command === null ? "" : `（${command}）`}`;
  if (gate.kind === "sandbox_unsupported") return cause("environment.sandbox_unsupported", detail);
  if (stage === "check" && command !== null && isBaselineCommand(command)) {
    return cause("gate.baseline", detail);
  }
  const id = `gate.${stage}`;
  return CAUSE_LABELS[id] === undefined ? cause("unclassified.unknown", detail) : cause(id, detail);
}

/**
 * 試行 1 回の不合格の原因。合格した試行と、緊急停止で途中までになった試行は null。
 * 上限に達して止まった試行（作業役が渡した上限で止まった・ゲートや評価役を起動しなかった）は budget にする
 */
export function attemptCause(
  loaded: LoadedRun,
  attempt: AttemptRecord,
  readCommand: GateCommandReader = readGateCommand,
): AttemptCause | null {
  const { run } = loaded;
  const isLast = run.attempts[run.attempts.length - 1] === attempt;
  const exceeded = isLast ? (run.budget?.exceeded ?? null) : null;
  const at = (c: Cause): AttemptCause => ({ ...c, attempt: attempt.attempt });
  switch (attempt.outcome) {
    case "passed":
      return null;
    case "no_changes":
      return at(cause("worker.no_changes", attempt.worker.reason ?? "ベースからコミットが 0 件"));
    case "commit_message_failed":
      return at(cause("worker.commit_message", attempt.feedback ?? "コミットのメッセージ"));
    case "evaluator_disputed":
      // 報告の全文は入れない。原因の文は、リポジトリに置く記録（impossible.ts）にも載る。全文は run.json にある
      return at(cause("evaluator.disputed", "作業役が、評価役の判定は Issue と食い違うと報告した"));
    case "worker_failed": {
      const kind = attempt.worker.outcome;
      const detail = attempt.worker.reason ?? kind;
      if (exceeded !== null) return at(cause(`budget.${exceeded}`, detail));
      return at(
        cause(isEnvironmentFailureKind(kind) ? `environment.${kind}` : `worker.${kind}`, detail),
      );
    }
    case "gate_failed":
    case "evaluator_failed":
    case "evaluator_needs_human":
    case "perf_failed":
    case "staging_failed":
    case "test_quality_failed":
    case "first_e2e_failed":
    case "blocked": {
      const { gate, evaluator } = attempt;
      if (gate !== null && !gate.ok) return at(gateCause(gate, readCommand(loaded, gate.dir)));
      const quality = attempt.testQuality ?? null;
      if (attempt.outcome === "test_quality_failed" && quality !== null) {
        return at(cause("testQuality.failed", quality.reason ?? quality.status));
      }
      if (evaluator !== null && evaluator.status !== "pass") {
        if (exceeded !== null) return at(cause(`budget.${exceeded}`, evaluator.reason));
        return at(cause(`evaluator.${evaluator.status}`, evaluator.reason));
      }
      const perf = attempt.perf ?? null;
      if (perf !== null && perf.outcome !== "adopted") {
        return at(cause(`perf.${perf.outcome}`, perf.reasons.join(" / ")));
      }
      const staging = attempt.staging ?? null;
      if (staging !== null && staging.outcome !== "passed") {
        return at(cause(`staging.${staging.outcome}`, attempt.feedback ?? staging.outcome));
      }
      // 緊急停止で次の段を起動しなかった試行は、人が止めたもので不合格ではない（M7 #227）
      if (isLast && exceeded === null && run.status === "stopped") return null;
      // ゲートか評価役の前に上限に達して止めた
      return at(
        cause(
          `budget.${exceeded ?? "cost"}`,
          attempt.feedback ?? "上限に達したので、次の段を起動しなかった",
        ),
      );
    }
  }
}

/** 併せて起きたこと（決定論）。重複を除き、決まった順に並べる */
export function signalsOf(loaded: LoadedRun): string[] {
  const signals = new Set<string>();
  for (const attempt of loaded.run.attempts) {
    for (const o of attempt.observed) signals.add(`observed.${o.target}`);
    for (const i of attempt.inspections) {
      if (i.status === "fail") signals.add(`trace.${i.role}.${i.id}`);
    }
  }
  for (const line of loaded.stopHook) {
    if (line.decision !== "pass") signals.add(`hook.stop_${line.decision}`);
  }
  for (const line of loaded.preToolUseHook) signals.add(`hook.pre_tool_use_${line.decision}`);
  return [...signals].sort();
}

function reportsOf(run: RunRecord): ReportedCause[] {
  return run.attempts.flatMap((attempt) =>
    attempt.reports.map((r) => ({
      id: `reported.${r.role}.${r.target}`,
      attempt: attempt.attempt,
      role: r.role,
      target: r.target,
      detail: r.detail,
    })),
  );
}

/** 採点の実行で、点数に関わる結果から決まる原因。当たらなければ null（実行の記録で決める） */
function gradingCause(grading: GradingContext): Cause | null {
  if (grading.outcomeMatches) {
    const failed = grading.checks.filter((c) => c.status === "failed");
    if (failed.length > 0) {
      return cause(
        "grading.checks_failed",
        `落ちた確かめ方: ${failed.map((c) => c.kind).join("・")}`,
      );
    }
    const errors = grading.checks.filter((c) => c.status === "error");
    if (errors.length > 0) {
      return cause(
        "grading.check_error",
        `確かめられなかった: ${errors.map((c) => c.kind).join("・")}`,
      );
    }
    return null;
  }
  if (grading.expect === "escalated" && grading.outcome === "solved") {
    return cause("grading.unexpected_solve", "期待は escalated（人に回る）だが、検証に合格した");
  }
  return null;
}

/**
 * 失敗した実行 1 件に原因を付ける。結末を決めた原因は、次の順に最初に当たったもの：
 * 採点の結果（正解の確かめ方で落ちた・人に回るべき事例が合格した）→ 環境（戻した）→ 費用と時間の上限 →
 * ランナーの失敗 → 自動マージ → 最後の試行の不合格の原因 → 検証に合格した後で止まった → 分類できない
 */
export function classifyFailure(
  loaded: LoadedRun,
  grading: GradingContext | null = null,
  readCommand: GateCommandReader = readGateCommand,
): FailureItem {
  const { run } = loaded;
  const attempts = run.attempts.flatMap((a) => {
    const c = attemptCause(loaded, a, readCommand);
    return c === null ? [] : [c];
  });
  const last = run.attempts[run.attempts.length - 1];
  const lastCause = attempts.find((a) => a.attempt === last?.attempt) ?? null;
  const reason = run.reason;
  const primary: Cause =
    (grading === null ? null : gradingCause(grading)) ??
    (run.environmentFailure !== null
      ? cause(
          `environment.${run.environmentFailure.kind}`,
          `${ROLE_LABELS[run.environmentFailure.role] ?? run.environmentFailure.role}: ${run.environmentFailure.reason}`,
        )
      : null) ??
    (run.budget !== null && run.budget.exceeded !== null
      ? cause(`budget.${run.budget.exceeded}`, reason ?? `上限: ${run.budget.exceeded}`)
      : null) ??
    (run.status === "failed" ? cause("runner.failed", reason ?? "ランナーが失敗した") : null) ??
    (run.baseCheck?.status === "failed" && run.attempts.length === 0
      ? cause("base.check_failed", run.baseCheck.reason ?? reason ?? "ベースで check が落ちた")
      : null) ??
    mergeFailure(run) ??
    (lastCause === null ? null : stripAttempt(lastCause)) ??
    (last?.outcome === "passed" && run.status === "needs_human"
      ? cause("publish.failed", reason ?? "検証に合格した後で人に回した")
      : null) ??
    cause("unclassified.unknown", reason ?? `結末: ${run.status}`);
  return {
    runId: run.runId,
    caseId: grading?.caseId ?? null,
    round: grading?.round ?? null,
    issue: run.eval === null ? run.issue.number : null,
    status: run.status,
    reason,
    cause: primary,
    attempts,
    signals: signalsOf(loaded),
    reports: reportsOf(run),
  };
}

function stripAttempt({ id, group, detail }: AttemptCause): Cause {
  return { id, group, detail };
}

/** 採点の事例を始められず run.json がない回の失敗 */
export function unstartedFailure(input: {
  readonly runId: string;
  readonly caseId: string;
  readonly round: number;
  readonly status: string;
  readonly reason: string | null;
}): FailureItem {
  return {
    runId: input.runId,
    caseId: input.caseId,
    round: input.round,
    issue: null,
    status: input.status,
    reason: input.reason,
    cause: cause("runner.failed", input.reason ?? "事例を始められなかった（run.json がない）"),
    attempts: [],
    signals: [],
    reports: [],
  };
}

// ---- 並べる ----

/** 代表の事例 */
export type FailureExample = {
  readonly runId: string;
  readonly caseId: string | null;
  readonly issue: number | null;
};

/** 原因 1 つの数 */
export type CauseCount = {
  readonly id: string;
  readonly label: string;
  readonly source: CauseSource;
  /** 数えた件数（causes は失敗の数、attemptCauses は試行の数、signals と reports は当たった失敗の数） */
  readonly count: number;
  /** 代表の事例（最大 EXAMPLES_MAX 件。古い順） */
  readonly examples: readonly FailureExample[];
};

/** 1 つの原因に添える代表の事例の数 */
export const EXAMPLES_MAX = 3;

const exampleOf = (item: FailureItem): FailureExample => ({
  runId: item.runId,
  caseId: item.caseId,
  issue: item.issue,
});

/**
 * ids を数えて多い順に並べる。同じ数なら id の順。代表の事例は、その id が最初に現れた失敗から EXAMPLES_MAX 件。
 * idsOf が同じ失敗から同じ id を複数返したら、count には数え、代表には 1 回だけ載せる
 */
export function rankCauses(
  items: readonly FailureItem[],
  idsOf: (item: FailureItem) => readonly string[],
  source: CauseSource,
): CauseCount[] {
  const counts = new Map<string, { count: number; examples: FailureExample[] }>();
  for (const item of items) {
    const seen = new Set<string>();
    for (const id of idsOf(item)) {
      const entry = counts.get(id) ?? { count: 0, examples: [] };
      entry.count += 1;
      if (!seen.has(id) && entry.examples.length < EXAMPLES_MAX)
        entry.examples.push(exampleOf(item));
      seen.add(id);
      counts.set(id, entry);
    }
  }
  return [...counts.entries()]
    .map(([id, { count, examples }]) => ({ id, label: causeLabel(id), source, count, examples }))
    .sort((a, b) => b.count - a.count || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** 失敗の一覧から、4 つの並び（結末を決めた原因・試行の不合格の原因・併せて起きたこと・申告）を作る */
export function rankFailures(items: readonly FailureItem[]): {
  readonly causes: CauseCount[];
  readonly attemptCauses: CauseCount[];
  readonly signals: CauseCount[];
  readonly reports: CauseCount[];
} {
  return {
    causes: rankCauses(items, (item) => [item.cause.id], "deterministic"),
    attemptCauses: rankCauses(items, (item) => item.attempts.map((a) => a.id), "deterministic"),
    signals: rankCauses(items, (item) => item.signals, "deterministic"),
    reports: rankCauses(items, (item) => [...new Set(item.reports.map((r) => r.id))], "reported"),
  };
}
