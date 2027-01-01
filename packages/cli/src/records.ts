/**
 * 実行記録の置き場所・形・読み取り（docs/decisions.md「M2 #54」）。
 *
 * 1 回の `okloom run` の記録は、リポジトリの git の共通ディレクトリの下の
 * `okloom/runs/<実行 ID>/` に 1 か所にまとめる。
 * - ランナーが書くもの：`run.json`（実行全体の要約。形はこのファイルの `RunRecord`）、
 *   `setup/setup-<n>.log`（作業役の起動の前に動かした setup の出力。run.ts）、
 *   `worker-<n>.json`（作業役の起動の記録）、`worker-<n>.trace.jsonl`（作業役のトレース。trace.ts）、
 *   `gate-<n>/`（検証ゲート ①②）、`evaluator-<n>/`（③ 評価役。トレースは `trace.jsonl`）、`pr-body.md`（PR の本文）
 * - hook が書くもの：`hooks/` の `stop-hook.json`・`stop-hook.jsonl`（Stop hook）、`pre-tool-use-hook.jsonl`
 *   と `secret-checks.jsonl`（PreToolUse hook。後者は、ふつうの絞り込みを実際のファイルで確かめた結果。#485）。前の版は `hooks/` ではなくすぐ下に書いた。読む側はどちらも読む（#439）。hook は cwd から `git rev-parse --git-common-dir` で同じ場所を決める
 *   （plugin/lib/hook-common.ts の stateDirOf）ので、ランナーの設定を知らなくてよい
 *
 * `run.json` の形は版（`version`）で区別する。読む側（予算・指標・再実行・隔離・片付け・承認判定・集計）は
 * `readRunRecords` を通し、形を推測しない。壊れた記録・古い版の記録は、理由を添えて読み飛ばす。
 */

import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BASE_CHECK_STATUSES, type BaseCheckCommand, type BaseCheckRecord } from "./base-check.ts";
import { CI_VERDICTS, type CiExpectation } from "./ci-expectation.ts";
import {
  DEPENDENCY_RELATIONSHIPS,
  DEPENDENCY_SCOPES,
  EFFORTS,
  HOOK_RECORDS_DIR,
  INCIDENT_SEVERITIES,
  type IncidentSeverity,
  type LoadedPack,
  MODE_TARGETS,
  MODES,
  type Mode,
  type ModeTarget,
  VERSION_BUMPS,
  type VerificationModes,
  VULNERABILITY_SEVERITIES,
} from "./config.ts";
import type { SandboxProbeRecord } from "./gate.ts";
import { HIDDEN_SKIP_REASONS, type HiddenChanges } from "./hidden-changes.ts";
import type { HttpSummary } from "./http-evidence.ts";
import { INCIDENT_FIELD_IDS, type IncidentFields } from "./incident.ts";
import { INVESTIGATION_STATUSES, type InvestigationRecord } from "./investigation.ts";
import type { LoginRefreshRecord } from "./login-refresh.ts";
import { MUTATION_STATUSES, type MutationStatus } from "./mutation.ts";
import {
  PERF_SANDBOX,
  type PerfMachine,
  type PerfMetricSummary,
  type PerfRecord,
  type PerfStats,
} from "./perf.ts";
import {
  REPORT_ROLES,
  REPORT_TARGETS,
  type ReportRole,
  type ReportTarget,
} from "./problem-report.ts";
import { isPlainFileInside } from "./real-path.ts";
import { FINDING_IMPACTS, type ReviewFindingsRecord } from "./review-findings.ts";
import {
  type BaseE2eRewrites,
  type BaseRewrites,
  REWRITE_STAGES,
  type StageRewrites,
} from "./rewrites.ts";
import { writeJsonRecord } from "./safe-write.ts";
import { SANDBOX_STAGES, type SandboxRecord } from "./sandbox.ts";
import { SECRET_CHECK_FILE, type SecretCheckLine } from "./secret-files.ts";
import {
  STAGING_CLEANUP_RETRY_STATUSES,
  STAGING_CLEANUP_STATUSES,
  STAGING_IDENTITY_STATUSES,
  STAGING_OUTCOMES,
  STAGING_PHASES,
  STAGING_RECORD_OUTCOMES,
  type StagingAttemptSummary,
  type StagingCleanupRetry,
  type StagingRecord,
  type StagingStep,
} from "./staging.ts";
import { STOP_CHECKPOINTS, STOP_SOURCES, type StopRecord } from "./stop.ts";
import {
  BODY_BASES,
  type HistorySummary,
  type RoleEffort,
  STRATEGY_SOURCES,
  STRUCTURES,
  type StrategyRecord,
  type StrategySignals,
} from "./strategy.ts";
import {
  COMPLEXITY_STATUSES,
  type ComplexityStatus,
  TEST_QUALITY_STATUSES,
  TESTS_NOT_COUNTED,
  type TestQualityStatus,
  type TestsNotCounted,
} from "./test-quality.ts";
import { INSPECTION_STATUSES, type InspectionResult } from "./trace-inspection.ts";
import type { VulnerabilityRecord, VulnerabilityUpdate } from "./vulnerability.ts";
import { gitCommonDir } from "./worktree-guard.ts";

/** run.json の版。形を変えたら上げ、decisions.md に書く */
export const RUN_RECORD_VERSION = 3;
export const RUN_RECORD_FILE = "run.json";
export const STOP_HOOK_RECORD_FILE = "stop-hook.jsonl";
export const PRE_TOOL_USE_HOOK_RECORD_FILE = "pre-tool-use-hook.jsonl";

/**
 * 実行の結末。
 * running：実行中（またはランナーが記録を閉じる前に止まった）。pr_created：合格して PR を作った。
 * needs_human：Issue を人に回した（検証に合格しない、作業役には直せない理由、作業役の失敗、PR を作れない）。
 * returned：作業役か評価役の claude が環境のせい（無い・未ログイン・異常終了・壊れた出力）で動けず、
 * Issue を人に回さずに取り込む前に戻した（M2 #60。理由は environmentFailure、隔離したかは quarantined）。
 * failed：ランナー自身が途中で失敗した（git・gh の失敗など）。Issue の印は付いたままのことがある。
 * passed：評価セットの採点（`okloom eval`。M4 #116）で検証に合格し、承認判定まで済ませた。採点なので PR は作らない
 * （eval のある記録だけ）。PoC の試作（`okloom poc`。#344）でスモークテストと評価役に合格したときも passed（poc のある記録）
 * stopped：緊急停止の合図（stop.ts。M7 #227）で、PR を作る前の区切りで止まった。止めた人・時刻・区切りは stop。
 * Issue は取り込む前に戻し、worktree とブランチは残す。PR を作った後に自動マージを止めたときは pr_created のまま
 * で、stop と merge の status（stopped）に残す
 */
export const RUN_STATUSES = [
  "running",
  "pr_created",
  "needs_human",
  "returned",
  "failed",
  "passed",
  "stopped",
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

/** 1 回の試行（作業役 → ①② → ③）の結末 */
export const ATTEMPT_OUTCOMES = [
  /** ①②③ に合格した */
  "passed",
  /** ①② で落ちた。作業役に直させる */
  "gate_failed",
  /** ③ で落ちた。作業役に直させる */
  "evaluator_failed",
  /** 作業役には直せない理由で止まった（設定・git・評価役の起動・費用と時間の上限など）。人に回す */
  "blocked",
  /** 作業役が最後まで動かなかった（claude の失敗・時間切れなど） */
  "worker_failed",
  /**
   * 作業役が終わったが、ベースからコミットが 1 件もなかった。①②③ を起動せずに人に回す（M4 #86 で
   * 足した値。版は上げない。この値を知らない前の版の Okloom は、この記録を読み飛ばす）
   */
  "no_changes",
  /**
   * ③ の評価役が、Issue のままでは決められない（人が決めるべき）と判定した。作業役に直させずに人に回す
   * （M5 #188 で足した値。版は上げない）
   */
  "evaluator_needs_human",
  /**
   * ①②③ に合格したが、性能の改善の Issue（ラベル okloom:perf）で新旧の性能の比較が目標に届かなかった・ほかの指標が
   * 許す幅を超えて悪くなった・候補のコミットの性能のテストが止まった。作業役にやり直させる（#306 で足した値。版は上げない）
   */
  "perf_failed",
  /**
   * ①②③（と性能の比較）に合格したが、ステージングへのデプロイか起動の確かめが落ちた。作業役にやり直させる
   * （#311 で足した値。版は上げない）
   */
  "staging_failed",
  /**
   * ①② に合格したが、テストの品質の硬いルール（modes.testQuality が enforce）で閾値を超えた。作業役にやり直させる
   * （#347 で足した値。版は上げない）
   */
  "test_quality_failed",
  /**
   * ①② に合格したが、最初の E2E（`okloom init --first-e2e`）をランナーが確かめて、安定して通らない・アプリを壊しても
   * 落ちないなどが分かった。作業役にやり直させる（#432 で足した値。版は上げない）
   */
  "first_e2e_failed",
  /**
   * 作業役のコミットのメッセージに、push してはいけないもの（秘密の値・手元の絶対パス・ほかの Issue を閉じる語）があった。①②③ を起動せずに作業役にやり直させる
   * （#440 で足した値。版は上げない）
   */
  "commit_message_failed",
  /**
   * ③ が不合格にしたコミットのまま、作業役が、評価役の判定は Issue と食い違うと報告した。①②③ を起動せずに
   * 人に回す（#479 で足した値。版は上げない）
   */
  "evaluator_disputed",
] as const;
export type AttemptOutcome = (typeof ATTEMPT_OUTCOMES)[number];

/** 上限に達したもの（budget.ts）。cost：費用、time：時間 */
export const BUDGET_EXCEEDED = ["cost", "time"] as const;
export type BudgetExceeded = (typeof BUDGET_EXCEEDED)[number];

/** 時間を残す検証ゲートの段（test-times.ts） */
export const TIMED_STAGES = ["check", "e2e"] as const;
export type TimedStage = (typeof TIMED_STAGES)[number];
/** passed：1 回で通った。failed：落ちた。retried：E2E をやり直した（通ったかは e2eRetry） */
export const STAGE_TIME_OUTCOMES = ["passed", "failed", "retried"] as const;

/** 検証ゲートの段 1 つの時間（コマンドの時間の合計。E2E の順番待ちは含まない） */
export type StageTime = {
  readonly stage: TimedStage;
  /** 動かしたコマンド（順） */
  readonly commands: readonly string[];
  readonly durationMs: number;
  readonly outcome: (typeof STAGE_TIME_OUTCOMES)[number];
};

/** 時間を比べる条件（ホスト名は launchedBy、サンドボックスは sandbox にある） */
export type RunConditions = {
  readonly platform: string;
  readonly arch: string;
  readonly cpus: number;
  readonly cpuModel: string | null;
  /** 1 回の `okloom run` の中で同時に進め始めた Issue の件数（この Issue を含む） */
  readonly concurrentIssues: number;
};

/** ①② 検証ゲート 1 回の要約。段と種類は gate.ts が正本 */
export type GateSummary = {
  /** 出力先。実行記録のディレクトリからの相対パス */
  readonly dir: string;
  readonly ok: boolean;
  readonly stage: string | null;
  readonly kind: string | null;
  readonly reason: string | null;
  readonly durationMs: number;
  /**
   * E2E の段を同じコミットでやり直したなら、1 回目に落ちた理由とログ（gate.ts の E2eRetry の要約。
   * decisions.md「M4 #149」）。やり直していなければ null。#149 より前の記録にはない
   */
  readonly e2eRetry?: GateE2eRetrySummary | null;
  /**
   * 障害の Issue の再現テストの段を動かしたなら、その要約（gate.ts の Reproduction。decisions.md「M6 #200」）。
   * 動かしていなければ null。#200 より前の記録にはない
   */
  readonly reproduction?: GateReproductionSummary | null;
  /** 動かした check と E2E の時間（#466）。#466 より前の記録にはない */
  readonly stages?: readonly StageTime[];
  /** setup・check・E2E が書き換えた、管理しているファイル（rewrites.ts）。なければ省略。#446 より前の記録にはない */
  readonly rewrites?: readonly StageRewrites[];
};

/** 再現テストの要約。出力の全体はゲートの出力先の gate.json とログにある */
export type GateReproductionSummary = {
  /** ベースで落ち、修正の後に通ったことを確かめたか */
  readonly confirmed: boolean;
  /** 再現テスト（リポジトリのルートからのパス） */
  readonly tests: readonly string[];
  /** ベースで落ちたコマンドのログ。ゲートの出力先からの相対パス。落ちなければ null */
  readonly baseLogFile: string | null;
  /** 修正の後に通った同じコマンドのログ。ゲートの出力先からの相対パス。なければ null */
  readonly afterFixLogFile: string | null;
};

/** E2E のやり直しの要約 */
export type GateE2eRetrySummary = {
  /** やり直しで通ったか */
  readonly passed: boolean;
  /** 1 回目に落ちた種類（gate.ts の GateFailureKind） */
  readonly kind: string;
  /** 1 回目に落ちた理由 */
  readonly reason: string;
  /** 1 回目に落ちたコマンドのログ。ゲートの出力先からの相対パス */
  readonly logFile: string | null;
};

/**
 * 1 回の試行の記録。run.json の attempts に入り、PR の本文と人に回すコメントにも使う。
 * ゲートの段と種類・評価役の判定・作業役の失敗の種類は、それぞれ gate.ts・evaluator.ts・claude.ts が
 * 正本で、ここには文字列として写す
 */
export type AttemptRecord = {
  readonly attempt: number;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly worker: {
    /** 作業役の起動の記録。実行記録のディレクトリからの相対パス */
    readonly record: string;
    /** "ok" か、claude.ts の失敗の種類（"timeout" など） */
    readonly outcome: string;
    readonly reason: string | null;
    readonly durationMs: number;
    readonly numTurns: number | null;
    /** claude が返した費用（USD）。返さなかったら null */
    readonly costUsd: number | null;
    readonly sessionId: string | null;
  };
  /** 作業役が終わったときの HEAD */
  readonly headCommit: string;
  /** ①② 検証ゲート。作業役が失敗してゲートまで進まなければ null */
  readonly gate: GateSummary | null;
  /** ③ 評価役。①② に合格しなければ null */
  readonly evaluator: {
    readonly dir: string;
    /** "pass"・"fail" など（evaluator.ts の EvaluationStatus） */
    readonly status: string;
    readonly reason: string;
    readonly durationMs: number;
    readonly costUsd: number | null;
  } | null;
  readonly outcome: AttemptOutcome;
  /** 落ちた理由を作業役・人に向けて書いた文章。合格なら null */
  readonly feedback: string | null;
  /**
   * observe の段（check・e2e・evaluator）で止めなかったもの（M2 #59 で足した項目）。enforce なら
   * 不合格だった理由。この項目を足す前の記録は空（読むときは、無ければ空とみなす）
   */
  readonly observed: readonly ObservationRecord[];
  /**
   * 作業役と評価役が書いた、Okloom 自身の問題の報告（problem-report.ts。M2 #60 で足した項目）。
   * この項目を足す前の記録は空（読むときは、無ければ空とみなす）
   */
  readonly reports: readonly ReportRecord[];
  /**
   * 作業役と評価役のトレース（trace.ts。M4 #117 で足した項目）。この項目を足す前の記録は空（読むときは、
   * 無ければ空とみなす）
   */
  readonly traces: readonly TraceRecord[];
  /**
   * トレースの検査の結果（trace-inspection.ts。M4 #117 で足した項目）。合否には使わない。この項目を足す前の
   * 記録は空（読むときは、無ければ空とみなす）
   */
  readonly inspections: readonly InspectionResult[];
  /**
   * 性能の改善の Issue（#306 で足した項目）で、新旧の性能を比べたなら、その要約。比べていなければ null、この項目を
   * 足す前の記録とほかの Issue は省略（読むときは、無ければ null とみなす）
   */
  readonly perf?: PerfAttemptSummary | null;
  /**
   * ステージングへのデプロイの段（#311 で足した項目）を動かしたなら、その要約。動かしていなければ null、この項目を
   * 足す前の記録とステージングの設定のない実行は省略（読むときは、無ければ null とみなす）
   */
  readonly staging?: StagingAttemptSummary | null;
  /**
   * テストの品質の硬いルール（test-quality.ts。#347 で足した項目）を動かしたなら、その要約。動かしていなければ
   * （modes.testQuality が off・①② で落ちた）null、この項目を足す前の記録は省略（読むときは、無ければ null とみなす）
   */
  readonly testQuality?: TestQualityAttemptSummary | null;
  /**
   * 作業役の終わりの Stop hook の結末（#410 で足した項目）。hook が動かなかったなら null、この項目を足す前の記録は省略
   * （読むときは、無ければ null とみなす）
   */
  readonly stopHook?: StopHookSummary | null;
  /**
   * 検証ゲートの後の段（テストの品質の道具・性能の比較・ステージングなど）が書き換えて元に戻した、管理しているファイル
   * （rewrites.ts。#446 で足した項目）。なければ省略
   */
  readonly rewrites?: readonly StageRewrites[];
};

/** 作業役の終わりの Stop hook の結末 */
export const STOP_HOOK_OUTCOMES = [
  "pass",
  "over_limit",
  "observe",
  "unverified",
  "error",
  "block",
  "cancelled",
] as const;
export type StopHookSummary = {
  /**
   * 最後の判定（stop-hook.jsonl の decision）。cancelled は、Claude Code が hook を打ち切って判定も記録も残らなかった。
   * unverified と cancelled と error は、check を確かめられないまま作業役が終わっている
   */
  readonly outcome: (typeof STOP_HOOK_OUTCOMES)[number];
  /** 確かめられなかった・満たしていなかった理由。なければ null */
  readonly reason: string | null;
};

/** 1 回の試行のテストの品質の要約。中身は出力先の test-quality.json */
export type TestQualityAttemptSummary = {
  /** 出力先。実行記録のディレクトリからの相対パス */
  readonly dir: string;
  readonly mode: Mode;
  readonly status: TestQualityStatus;
  readonly reason: string | null;
  /** 増えた・減ったテストの数 */
  readonly testsAdded: number;
  readonly testsRemoved: number;
  /** 見分け方がパックになく数えなかったテストのファイルの数 */
  readonly testsUnverified: number;
  /** すべてのテストは数えられなかった理由（#466）。数えたか、#466 より前の記録では省略 */
  readonly testsNotCounted?: TestsNotCounted;
  readonly complexityStatus: ComplexityStatus;
  /** 測ったファイルの CCN の和の増減。測れなければ null */
  readonly complexityDelta: number | null;
  /** 閾値を超えた関数の数 */
  readonly violations: number;
  /** ミューテーションの状態（#347 の 2 つ目の PR で足した項目。足す前の記録にはない） */
  readonly mutationStatus?: MutationStatus;
  /** 作業役が足した行の変異のうち、テストが見つけなかった数。動かせなければ null */
  readonly mutantsSurvived?: number | null;
  /** 作業役のテストのうち、何も見つけないもの（削除か統合の候補）の数。見分けられなければ null */
  readonly uselessTests?: number | null;
  /** パラメータ化の候補（同じ形のテストのまとまり）の数（#347 の 3 つ目の PR で足した項目）。確かめなければ null */
  readonly sameShapeGroups?: number | null;
  /** 名前のほかは定数まで同じテストのまとまりの数。確かめなければ null */
  readonly duplicateTests?: number | null;
  /**
   * 評価役が何かに紐づくと判定した作業役のテストの数と、どれにも紐づかないと判定した数（#347 の 4 つ目の PR で足した項目）。
   * 評価役が判定しなかった回にはない
   */
  readonly linkedTests?: number;
  readonly unlinkedTests?: number;
};

/** 1 回の試行の性能の比較の要約。中身は run.json の perf（最後の比較）と、出力先の perf.json */
export type PerfAttemptSummary = {
  /** 出力先。実行記録のディレクトリからの相対パス */
  readonly dir: string;
  /** adopted・rejected は比べた結果、failed は測定が止まった */
  readonly outcome: "adopted" | "rejected" | "failed";
  readonly reasons: readonly string[];
};

/** 残したトレース 1 つ（trace.ts の TraceHeader の数） */
export type TraceRecord = {
  readonly role: ReportRole;
  /** トレースのファイル。実行記録のディレクトリからの相対パス */
  readonly file: string;
  readonly toolCalls: number;
  readonly omittedCalls: number;
};

/** Okloom 自身の問題の報告 1 件（problem-report.ts の ProblemReport） */
export type ReportRecord = {
  readonly role: ReportRole;
  readonly target: ReportTarget;
  readonly detail: string;
};

/**
 * 環境のせいで動けなかった役。worker と evaluator は claude（M2 #60）、setup は作業役の起動の前に Okloom が
 * worktree で動かす設定の setup のコマンド（M4 #152）
 */
export const ENVIRONMENT_FAILURE_ROLES = [...REPORT_ROLES, "setup"] as const;
export type EnvironmentFailureRole = (typeof ENVIRONMENT_FAILURE_ROLES)[number];

/**
 * 環境のせいで動けなかった役と種類（M2 #60）。種類は、claude なら claude.ts の ClaudeFailureKind、setup なら
 * `setup_failed`（M4 #152）
 */
export type EnvironmentFailureRecord = {
  readonly role: EnvironmentFailureRole;
  readonly kind: string;
  readonly reason: string;
};

/** observe で止めなかったもの 1 つ（verification.ts の Observation） */
export type ObservationRecord = {
  /** 段か hook（config.ts の MODE_TARGETS） */
  readonly target: ModeTarget;
  /** 落ちた種類（gate.ts の GateFailureKind、evaluator.ts の EvaluationStatus） */
  readonly kind: string;
  readonly reason: string;
};

/** PR に残した検証の記録（verification.ts。M2 #59） */
export type VerificationSummary = {
  /** 動かして合格した方法（tests・e2e・evaluator）。空なら「なし」 */
  readonly methods: readonly string[];
  /** observe で止めなかったものがあった段と hook */
  readonly observed: readonly ModeTarget[];
};

/**
 * 承認判定の結果（approval.ts の ApprovalDecision を写したもの）。規則の種類は approval.ts が正本で、
 * ここには文字列として写す
 */
export type ApprovalRecord = {
  /** true なら自動マージしてよい。false なら人に回した */
  readonly autoMerge: boolean;
  readonly hits: readonly {
    readonly rule: string;
    readonly detail: string;
    readonly items: readonly string[];
  }[];
  readonly changedFiles: number;
  readonly changedLines: number;
};

/**
 * 自動マージの結末（merge.ts）。
 * merged：マージし、マージ後のベースブランチの検証にも合格した。base_failed：マージしたが、マージ後の
 * ベースブランチの検証で落ちたか、検証できなかった（どちらかは reason に書く。Issue を作って人に知らせた）。needs_review：マージせずに PR を人に回した
 * （衝突・取り込み後の不合格・承認判定・CI・時間切れ・gh や git の失敗）。stopped：人が止めた
 * （PR に okloom:needs-review を付けた・PR を閉じた・人がマージした。判定と違う形でマージされていたときも）。unknown：マージの操作を送った後に読み直しても、
 * マージされたと分からない。マージしたとも、しなかったとも数えない（decisions.md「#467」）
 */
export const MERGE_STATUSES = [
  "merged",
  "base_failed",
  "needs_review",
  "stopped",
  "unknown",
] as const;
export type MergeStatus = (typeof MERGE_STATUSES)[number];

/**
 * 自動マージの 1 巡（最新のベースを取り込む → ①② → 承認判定 → push → CI を待つ → マージ）の結末。
 * base_moved は、マージの直前にベースが進んでいたので次の巡に進んだもの
 */
export const MERGE_ROUND_OUTCOMES = [
  "merged",
  "base_moved",
  "conflict",
  "gate_failed",
  "escalated",
  "checks_failed",
  "stopped",
  "timeout",
  "error",
] as const;
export type MergeRoundOutcome = (typeof MERGE_ROUND_OUTCOMES)[number];

export type MergeRoundRecord = {
  readonly round: number;
  /** 取り込んだベースブランチのコミット */
  readonly base: string;
  /** ベースを取り込んだ後の PR のコミット（取り込む必要がなければ判定済みのコミット）。衝突なら null */
  readonly commit: string | null;
  /** ①② をもう一度回した結果。ベースが動いておらず回す必要がない、または衝突したなら null */
  readonly gate: GateSummary | null;
  /** マージの直前の承認判定。そこまで進まなければ null */
  readonly approval: ApprovalRecord | null;
  readonly outcome: MergeRoundOutcome;
  /**
   * push したコミットに CI が来るはずかの判定と根拠（ci-expectation.ts。decisions.md「M7 #244」）。push まで
   * 進まなかった巡と、この項目を足す前の記録は null
   */
  readonly ci: CiExpectation | null;
  /**
   * outcome が error の巡で、失敗した操作と元のエラーの文（git・gh のコマンド・終了コード・エラー出力の要点）か、マージの操作の後に読み直して分かったこと。
   * マージの操作が失敗で返り、読み直して結末を決めた巡（merged・stopped）にも、その失敗の文が入る（decisions.md「#467」）。
   * ほかの巡と、この項目を足す前の記録は null（decisions.md「M7 #286」）
   */
  readonly error: string | null;
};

export type MergeRecord = {
  readonly status: MergeStatus;
  /** マージしなかった理由・マージ後に落ちた理由。合格してマージしたなら null */
  readonly reason: string | null;
  readonly startedAt: string;
  readonly finishedAt: string;
  /** マージの順番待ち（ほかの実行のマージが終わるのを待った時間）。startedAt から順番を取るまで */
  readonly lockWaitMs: number;
  readonly rounds: readonly MergeRoundRecord[];
  /** ベースブランチにできたコミット。マージしていないか、分からなければ null */
  readonly mergeCommit: string | null;
  /** マージ後のベースブランチの検証。マージしていないか、分からなければ null */
  readonly afterMerge: {
    /** 検証したベースブランチのコミット */
    readonly commit: string;
    /** ①② の結果。fetch などに失敗して動かせなければ null（検証できなかったとして Issue を作る） */
    readonly gate: GateSummary | null;
    /** 落ちたときに作った Issue の URL */
    readonly issue: string | null;
  } | null;
};

/** 実行全体の要約（run.json、版 3） */
export type RunRecord = {
  readonly version: typeof RUN_RECORD_VERSION;
  readonly runId: string;
  readonly repoRoot: string;
  readonly projectDir: string;
  readonly base: { readonly branch: string; readonly commit: string };
  readonly issue: {
    readonly number: number;
    readonly title: string;
    readonly url: string;
    /**
     * 取り込んだときに権限を確かめた書き手（M7 #228 で足した項目。監査ログの「Issue の書き手」）。採点・セキュリティ
     * 事案の修正の実行と、この項目を足す前の記録は省略か null（読むときは、無ければ null とみなす）
     */
    readonly writers?: IssueWriters | null;
  };
  readonly branch: string;
  readonly worktree: string;
  readonly maxFailures: number;
  readonly startedAt: string;
  /** 終わっていなければ null */
  readonly finishedAt: string | null;
  readonly durationMs: number | null;
  readonly status: RunStatus;
  /** 結末の理由（人に回した理由・戻した理由・失敗の理由）。PR を作ったときと実行中は null */
  readonly reason: string | null;
  readonly attempts: readonly AttemptRecord[];
  /** 終わったときの、ベースからのコミット（古い順） */
  readonly commits: readonly string[];
  /** 作った PR の URL */
  readonly pullRequest: string | null;
  /**
   * 承認判定（M2 #56 で足した項目）。検証に合格して判定したときだけ入る。合格していない実行と、
   * この項目を足す前の記録は null（読むときは、無ければ null とみなす）
   */
  readonly approval: ApprovalRecord | null;
  /**
   * 自動マージ（M2 #57 で足した項目）。承認判定で自動マージしてよいとされ、マージに進んだときだけ入る。
   * それ以外とこの項目を足す前の記録は null（読むときは、無ければ null とみなす）
   */
  readonly merge: MergeRecord | null;
  /**
   * Issue 1 件あたりの費用と時間の上限（M2 #55 で足した項目）。この項目を足す前の記録は null
   * （読むときは、無ければ null とみなす）。使った額と時間は attempts の各回の値を読む側で足す
   */
  readonly budget: BudgetRecord | null;
  /**
   * 検証の段と hook のモード（M2 #59 で足した項目）。実行を始めたときの設定の値。この項目を足す前の
   * 記録は null（読むときは、無ければ null とみなす。その頃はすべて enforce）
   */
  readonly modes: VerificationModes | null;
  /**
   * PR に残した検証の記録（M2 #59 で足した項目）。PR を作ったときだけ入る。それ以外とこの項目を
   * 足す前の記録は null
   */
  readonly verification: VerificationSummary | null;
  /**
   * `okloom retry` でやり直した実行なら、やり直しのもとにした実行 ID（M2 #60 で足した項目）。
   * それ以外とこの項目を足す前の記録は null
   */
  readonly retryOf: string | null;
  /**
   * claude が環境のせいで動けずに Issue を戻したとき（status が returned）の、役と種類と理由（M2 #60 で
   * 足した項目）。それ以外とこの項目を足す前の記録は null
   */
  readonly environmentFailure: EnvironmentFailureRecord | null;
  /**
   * この実行で Issue に隔離のラベルを付けたか（quarantine.ts。M2 #60 で足した項目）。
   * この項目を足す前の記録は false
   */
  readonly quarantined: boolean;
  /**
   * Issue を取り込む前に、ファイルだけで判定した準備完了の状況（ready.ts の judgeRunReadiness。M3 #95 で足した
   * 項目）。準備完了でなくても止めずに進む（警告だけ）。この項目を足す前の記録は null
   */
  readonly readiness: ReadinessRecord | null;
  /**
   * 評価セットの採点（`okloom eval`）の実行なら、採点 ID・事例・何回目か（M4 #116 で足した項目）。
   * 採点の実行は Issue を持たないので、issue の number は 0、url は事例の元の Issue（なければ空）。
   * `okloom run` の実行とこの項目を足す前の記録は null
   */
  readonly eval: EvalRunRef | null;
  /**
   * この実行の構成（単一か並列か）と、作業役・評価役の effort と、そう選んだ理由（strategy.ts。M5 #165 で足した
   * 項目）。この項目を足す前の記録は null（読むときは、無ければ null とみなす。その頃は single で effort は
   * claude の既定）
   */
  readonly strategy: StrategyRecord | null;
  /**
   * 障害の Issue なら、障害として見分けたラベル（incident.ts。M6 #199 で足した項目）。障害でない Issue・
   * 採点の実行・この項目を足す前の記録は null（読むときは、無ければ null とみなす）
   */
  readonly incident: IncidentRecord | null;
  /**
   * 調査キットで集めた結果（investigation.ts。M6 #202 で足した項目）。情報源ごとの状態・大きさ・切り詰め・
   * 伏せた数で、中身は残さない（伏せた中身は実行記録の置き場所の investigation/ にある）。集めなかった実行と
   * この項目を足す前の記録は null（読むときは、無ければ null とみなす）
   */
  readonly investigation: InvestigationRecord | null;
  /**
   * セキュリティ事案の修正（`okloom security --fix`。security-fix.ts。M6 #218 で足した項目）なら、アドバイザリーの
   * GHSA ID と一時的な非公開フォーク。Issue を持たないので、issue の number は 0・url は空。記録は okloom/runs ではなく
   * okloom/security/<GHSA ID>/<実行 ID>/ に置く。ほかの実行とこの項目を足す前の記録は null か省略
   */
  readonly security?: SecurityRunRef | null;
  /**
   * PoC の試作（`okloom poc`。poc-run.ts。#344 で足した項目）なら、PoC の Issue の番号と案の文字。記録は okloom/runs ではなく
   * okloom/poc/<Issue 番号>/<実行 ID>/ に置き、スモークテストと評価役に合格したら status は passed。ほかの実行とこの項目を
   * 足す前の記録は null か省略
   */
  readonly poc?: PocRunRef | null;
  /**
   * 新規アプリの骨組み（`okloom init --scaffold --run`。init-scaffold.ts。#346 で足した項目）なら、入力にした ADR の
   * パス（なければ null）。Issue を持たないので、issue の number は 0・url は空。記録は okloom/runs ではなく
   * okloom/scaffold/<実行 ID>/ に置く。ほかの実行とこの項目を足す前の記録は null か省略
   */
  readonly scaffold?: ScaffoldRunRef | null;
  /**
   * 既存のアプリの最初の E2E（`okloom init --first-e2e --run`。init-first-e2e.ts。#432 で足した項目）なら、最後の確かめの
   * 結果のファイル（まだなければ null）。記録は okloom/first-e2e/<実行 ID>/ に置く。ほかの実行は null か省略
   */
  readonly firstE2e?: FirstE2eRunRef | null;
  /**
   * 緊急停止で止まったとき（stop.ts。M7 #227 で足した項目）の、止まった区切り・見つけた時刻・合図（止めた人・時刻・
   * 理由）。status が stopped か、自動マージを止めた pr_created（閉じる前は running）の実行だけが持つ。それ以外とこの項目を足す前の
   * 記録は null（読むときは、無ければ null とみなす）
   */
  readonly stop: StopRecord | null;
  /**
   * 重ねた組織パックと版（ベースのコミットの設定から読んだもの。M7 #237 で足した項目）。上の層から順。
   * パックを重ねない実行は空、この項目を足す前の記録は省略（読むときは、無ければ空とみなす）
   */
  readonly packs?: readonly PackRecord[];
  /**
   * 起動した人（#334 で足した項目）。置き場所のログイン名（お試しモードは local。読めなければ null）と、動かした
   * マシンのホスト名。チームのメンバーそれぞれのマシンで動かしたときに、誰の実行かを記録だけで見分ける。
   * ホスト名は手元の記録と監査ログにだけ残し、PR の本文やコメントなど公開される文には書かない。この項目を足す前の記録と
   * 採点の実行は省略
   */
  readonly launchedBy?: LaunchedBy | null;
  /** check と E2E の時間を比べる条件（test-times.ts。#466 で足した項目）。`okloom run`・`okloom retry` の実行だけが持つ */
  readonly conditions?: RunConditions;
  /**
   * 動かした Okloom（ハーネス）の版（#349 で足した項目）。後から版ごとに結末を比べる材料。採点の実行（版は採点の
   * result.json の harness にある）と、この項目を足す前の記録は省略
   */
  readonly harness?: HarnessRecord;
  /**
   * 依存の脆弱性の対応の実行（vulnerability.ts。#298 で足した項目）なら、Dependabot alert の印と、合格したコミットで
   * 確かめた上げ幅。ほかの実行は null、この項目を足す前の記録は省略（読むときは、無ければ null とみなす）
   */
  readonly vulnerability?: VulnerabilityRecord | null;
  /**
   * 性能の改善の Issue（perf.ts。#306 で足した項目）なら、最後に新旧を比べた結果（測った値・回数・揺れ・採否と理由）。
   * 比べる前に終わった実行とほかの実行は null、この項目を足す前の記録は省略（読むときは、無ければ null とみなす）
   */
  readonly perf?: PerfRecord | null;
  /**
   * ステージングへのデプロイの段（staging.ts。#311 で足した項目）を動かしたなら、最後の段の結果（結末・身元の確かめ・
   * 動かしたコマンド・片付け・証拠）。動かす前に終わった実行とほかの実行は null、この項目を足す前の記録は省略
   * （読むときは、無ければ null とみなす）
   */
  readonly staging?: StagingRecord | null;
  /**
   * 作業役・評価役・検証ゲートのサンドボックス（sandbox.ts。#348 で足した項目）。モード・効いたか（効かなければ理由）・使おうとした srt の版・
   * 段ごとに許した接続先・書き込みを許した場所・コマンドごとの止めた操作・防げていないこと。modes.sandbox が off なら
   * 省略（読むときは、無ければ null とみなす）
   */
  readonly sandbox?: SandboxRecord | null;
  /**
   * 作業役を起動する前の、ベースのコミットの check（base-check.ts。#321 で足した項目）。結末・モード・かかった時間・
   * 動かしたコマンドと終了コードとログ・飛ばす明示をした人。setup の前に終わった実行とほかの実行は null、この項目を
   * 足す前の記録は省略（読むときは、無ければ null とみなす）
   */
  readonly baseCheck?: BaseCheckRecord | null;
  /**
   * 作業役の前にベースのコミットの setup と check が書き換えたファイルと、E2E の書き換えを確かめるために動かしたベースの
   * コミットの E2E の結果（rewrites.ts。#446 で足した項目）。承認判定が、作業役の
   * コミットでの書き換えと比べる。動かしていない実行と、この項目を足す前の記録は省略
   */
  readonly baseRewrites?: BaseRewrites;
  /**
   * 判定したコミットの差分に足された見えない文字の、場所・種類・文字の番号・数と、確かめなかったファイルと理由
   * （hidden-changes.ts。#481 で足した項目）。見えない文字そのものは残さない。承認判定まで進まなかった実行と、この項目を足す前の
   * 記録は省略
   */
  readonly hiddenCharacters?: HiddenChanges;
  /**
   * 合格の後に評価役の会話の続きで聞いた指摘（review-findings.ts。#487 で足した項目）。合否には使わない。聞く前に終わった実行・
   * 聞かない流れ（採点など）・設定で止めた実行と、この項目を足す前の記録は省略
   */
  readonly reviewFindings?: ReviewFindingsRecord;
  /**
   * 作業役と評価役の起動の直前に、サンドボックスの外でログインを更新した記録（login-refresh.ts）。動かした順。
   * modes.sandbox が enforce で効いている実行だけにあり、ほかの実行と、この項目を足す前の記録は省略
   */
  readonly loginRefreshes?: readonly LoginRefreshRecord[];
  /**
   * 検証ゲートの E2E が、サンドボックスの中で動かないためかもしれない手がかりで落ちたときに、ベースのコミットの E2E と
   * 比べた記録（gate.ts。#420 で足した項目）。比べていない実行と、この項目を足す前の記録は省略
   */
  readonly sandboxProbe?: SandboxProbeRecord;
  /**
   * 読み取り専用の別名（`OKLOOM_READ_<名前>`。cloud-env.ts。#418 で足した項目）から、作業役・評価役・検証のコマンドに渡した
   * 環境変数の名前。値は残さない。渡していない実行と、この項目を足す前の記録は省略
   */
  readonly readTokens?: readonly string[];
  /**
   * 別名（`OKLOOM_TEST_<名前>`。llm-keys.ts。#460 で足した項目）から、作業役と検証のコマンドに渡した LLM の鍵の環境変数の
   * 名前。値は残さない。渡していない実行と、この項目を足す前の記録は省略
   */
  readonly testKeys?: readonly string[];
  /** 環境にあったが、別名がないのでプロジェクトのコマンドに渡さなかった LLM の鍵の名前（#460）。なければ省略 */
  readonly withheldKeys?: readonly string[];
};

/** run.json に残す組織パック（M7 #237） */
/** 起動した人（#334） */
export type LaunchedBy = {
  /** 置き場所のログイン名（お試しモードは local）。読めなければ null */
  readonly login: string | null;
  /** 動かしたマシンのホスト名 */
  readonly host: string;
};

/** 動かした Okloom の版（#349。harness.ts の RunningHarness のうち、場所のパスを除いたもの） */
export type HarnessRecord = {
  readonly okloomVersion: string;
  /** ハーネスのコミット。わからなければ（npm で入れたものなど）"unknown" */
  readonly commit: string;
  /** コミットしていない変更が CLI かプラグインにあったか */
  readonly dirty: boolean;
  readonly source: (typeof HARNESS_SOURCES)[number];
};

export const HARNESS_SOURCES = ["snapshot", "checkout", "unknown"] as const;

export type PackRecord = {
  readonly name: string;
  /** 写しの版（`.okloom/packs/<名前>/<版>/` の版） */
  readonly version: string;
  /** 設定で版を固定していたか */
  readonly pinned: boolean;
  /** パックの `release`（なければ null） */
  readonly release: string | null;
  /** 写しの出どころ（source.json）。なければ null */
  readonly commit: string | null;
  readonly url: string | null;
  readonly ref: string | null;
};

/** 取り込んだ Issue の書き手（GitHub のログイン名。消えたアカウントなどで読めなければ null） */
export type IssueWriters = {
  /** 作った人 */
  readonly author: string | null;
  /** 題名か本文を書き換えた人（重複なし。作った人を含むことがある） */
  readonly editors: readonly (string | null)[];
};

/** run.json に残すセキュリティ事案の修正の印 */
export type SecurityRunRef = {
  readonly ghsaId: string;
  /** 一時的な非公開フォーク（`OWNER/REPO`） */
  readonly fork: string;
};

/** run.json に残す障害の Issue の印と重大度 */
export type IncidentRecord = {
  /** Issue のラベルのうち、設定の incident.labels に当たったもの（1 つ以上） */
  readonly labels: readonly string[];
  /** 重大度（incident.ts の incidentSeverityOf）。high の修正は承認判定で人に回す */
  readonly severity: IncidentSeverity;
  /** 重大度を決めたラベル。空なら設定の既定値（incident.defaultSeverity） */
  readonly severityLabels: readonly string[];
  /**
   * 足りない情報の質問への答えに使ったコメント（ノード ID と本文の指紋。decisions.md「M6 #201」）。取り込んだ後に
   * 書き換えられたか消されたら、承認判定で人に回す。答えを使わなかったときと、記録の前の run.json では空
   */
  readonly answers: readonly { readonly id: string; readonly digest: string }[];
  /**
   * 取り込んだ時点の報告の項目（incident.ts の INCIDENT_FIELDS。答えで埋めたものを含む。decisions.md「M6 #203」）。
   * 直した障害を評価セットの事例にする（incident-cases.ts）ときの issue.md の正本。必須項目がそろう前に人に回した
   * 実行と、記録の前の run.json では null
   */
  readonly fields?: IncidentFields | null;
};

/** 既存のアプリの最初の E2E の印（#432） */
export type FirstE2eRunRef = {
  /** 最後の確かめの結果（実行記録の置き場所からのパス）。確かめる前は null */
  readonly result: string | null;
};

/** 新規アプリの骨組みの印（#346） */
export type ScaffoldRunRef = {
  /** 入力にした ADR の、リポジトリのルートからのパス。なければ null */
  readonly adr: string | null;
};

/** 評価セットの採点の 1 回（eval.ts） */
/** PoC の試作の印（#344） */
export type PocRunRef = {
  readonly issue: number;
  /** 案の文字（A・B・C…） */
  readonly option: string;
  /** Okloom が作り終えたときの、試作のブランチの先頭（#439 で足した項目） */
  readonly commit?: string;
};

export type EvalRunRef = {
  /** 採点 ID（置き場所の okloom/evals/<採点 ID>/） */
  readonly id: string;
  /** 事例の ID（`.okloom/evals/<事例の ID>/`） */
  readonly caseId: string;
  /** 同じ事例の何回目か（1 から） */
  readonly round: number;
};

/** 準備完了の条件 */
export const READINESS_CRITERIA = ["check", "e2e", "evalSet"] as const;
export type ReadinessCriterion = (typeof READINESS_CRITERIA)[number];

/** run.json に残す準備完了の判定 */
export type ReadinessRecord = {
  readonly ready: boolean;
  /** 材料にした `.okloom/readiness.json`（リポジトリのルートからの相対パス）。見つからなければ null */
  readonly report: string | null;
  /** 満たしていない条件 */
  readonly unmet: readonly ReadinessCriterion[];
  /** 満たしていない理由（根拠） */
  readonly reasons: readonly string[];
};

/** 費用と時間の上限と、上限に達して止めたか（budget.ts） */
export type BudgetRecord = {
  readonly maxCostUsd: number;
  readonly maxDurationMs: number;
  /** 上限に達して人に回したなら、達したもの（"cost" か "time"）。そうでなければ null */
  readonly exceeded: BudgetExceeded | null;
};

/** Stop hook の判定 1 回分（plugin/lib/stop-hook.ts の StopHookEvent のうち、読む側が使う項目） */
export type StopHookLine = {
  readonly time: string;
  readonly sessionId: string;
  /** observe：設定のモードが observe なので、条件を満たしていないが止めずに通した（M2 #59）。
   * unverified：時間が足りず check を終えられなかったので、確かめずに通した（#410）
   */
  readonly decision: "block" | "pass" | "over_limit" | "error" | "observe" | "unverified";
  readonly blocks: number;
  readonly problems: readonly string[];
};

/** PreToolUse hook の判定 1 回分（plugin/lib/pre-tool-use-hook.ts の PreToolUseEvent のうち、読む側が使う項目） */
export type PreToolUseHookLine = {
  readonly time: string;
  readonly sessionId: string;
  readonly toolName: string;
  /** observe：設定のモードが observe なので、止めるはずのものを止めずに通した（M2 #59） */
  readonly decision: "deny" | "error" | "observe";
  readonly hits: readonly { readonly path: string; readonly protectedBy: string }[];
  /** 止めた、作業役に許さないコマンド（M2 #58。それより前の記録は空。#349 から読む） */
  readonly commands: readonly { readonly command: string; readonly rule: string }[];
  /** 作業役か評価役か（M5 #179 より前の記録は作業役） */
  readonly role: "worker" | "evaluator";
  /** 読もうとした秘密らしいファイル（M5 #179。それより前の記録は空） */
  readonly secrets: readonly { readonly path: string; readonly pattern: string }[];
  readonly problems: readonly string[];
};

/** 読めた 1 回の実行の記録 */
export type LoadedRun = {
  readonly dir: string;
  readonly run: RunRecord;
  readonly stopHook: readonly StopHookLine[];
  readonly preToolUseHook: readonly PreToolUseHookLine[];
};

/** 読み飛ばした記録と理由。line は JSON Lines の行番号（1 から） */
export type SkippedRecord = {
  readonly runId: string;
  readonly file: string;
  readonly line: number | null;
  readonly reason: string;
};

export type ReadRunsResult = {
  readonly runs: readonly LoadedRun[];
  readonly skipped: readonly SkippedRecord[];
};

/**
 * 実行記録の置き場所（`<git の共通ディレクトリ>/okloom/runs`）。cwd はリポジトリか、その worktree の中。
 * hook（plugin/lib/hook-common.ts の stateDirOf）と同じ決め方で、worktree をまたいで 1 つになる
 */
export function runsDirOf(cwd: string): string {
  const result = gitCommonDir(cwd);
  if (result.error !== undefined) {
    throw new Error(`git を起動できません: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(
      `git の共通ディレクトリがわかりません（${cwd}）: ${result.stderr.trim() || `終了コード ${result.status}`}`,
    );
  }
  return join(result.stdout.trim(), "okloom", "runs");
}

/**
 * 評価セットの採点の置き場所（`<git の共通ディレクトリ>/okloom/evals`。decisions.md「M4 #116」）。採点ごとに
 * `<採点 ID>/` を作り、その下の `runs/<実行 ID>/` に実行記録を書く。hook（plugin/lib/hook-common.ts の stateDirOf）は
 * 環境変数 OKLOOM_EVAL_ID があれば同じ場所に書く。`okloom run` の実行記録（runsDirOf）とは分け、指標に混ぜない
 */
export function evalsDirOf(cwd: string): string {
  return join(runsDirOf(cwd), "..", "evals");
}

/** 採点 1 回の実行記録の置き場所（`<evalsDirOf>/<採点 ID>/runs`） */
export function evalRunsDirOf(cwd: string, evalId: string): string {
  return join(evalsDirOf(cwd), evalId, "runs");
}

/** run.json を書く。書く前に形を検証し、崩れていれば例外（ランナーの不具合） */
export function writeRunRecord(dir: string, record: RunRecord): void {
  const checked = parseRunRecord(record);
  if (!checked.ok) {
    throw new Error(`run.json の形が崩れています: ${checked.reason}`);
  }
  writeJsonRecord(dir, RUN_RECORD_FILE, record);
}

// ---- 検証 ----

type Json = Record<string, unknown>;
type Check<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

class ShapeError extends Error {}

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function objectAt(value: unknown, path: string): Json {
  if (!isObject(value)) throw new ShapeError(`${path} がオブジェクトではありません`);
  return value;
}

function stringAt(object: Json, key: string, path: string): string {
  const value = object[key];
  if (typeof value !== "string") throw new ShapeError(`${path}.${key} が文字列ではありません`);
  return value;
}

function nullableStringAt(object: Json, key: string, path: string): string | null {
  return object[key] === null ? null : stringAt(object, key, path);
}

function numberAt(object: Json, key: string, path: string): number {
  const value = object[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ShapeError(`${path}.${key} が数ではありません`);
  }
  return value;
}

function nullableNumberAt(object: Json, key: string, path: string): number | null {
  return object[key] === null ? null : numberAt(object, key, path);
}

function integerAt(object: Json, key: string, path: string, min: number): number {
  const value = numberAt(object, key, path);
  if (!Number.isInteger(value) || value < min) {
    throw new ShapeError(`${path}.${key} が ${min} 以上の整数ではありません`);
  }
  return value;
}

function timeAt(object: Json, key: string, path: string): string {
  const value = stringAt(object, key, path);
  if (Number.isNaN(Date.parse(value))) throw new ShapeError(`${path}.${key} が時刻ではありません`);
  return value;
}

function booleanAt(object: Json, key: string, path: string): boolean {
  const value = object[key];
  if (typeof value !== "boolean") throw new ShapeError(`${path}.${key} が真偽値ではありません`);
  return value;
}

function oneOf<T extends string>(object: Json, key: string, path: string, values: readonly T[]): T {
  const value = stringAt(object, key, path);
  if (!(values as readonly string[]).includes(value)) {
    throw new ShapeError(`${path}.${key} が ${values.join("・")} のどれでもありません: ${value}`);
  }
  return value as T;
}

function arrayAt(object: Json, key: string, path: string): readonly unknown[] {
  const value = object[key];
  if (!Array.isArray(value)) throw new ShapeError(`${path}.${key} が配列ではありません`);
  return value;
}

function stringsAt(object: Json, key: string, path: string): string[] {
  return arrayAt(object, key, path).map((item, i) => {
    if (typeof item !== "string")
      throw new ShapeError(`${path}.${key}[${i}] が文字列ではありません`);
    return item;
  });
}

function rewritesAt(object: Json, path: string): StageRewrites[] {
  return arrayAt(object, "rewrites", path).map((item, i) => {
    const rp = `${path}.rewrites[${i}]`;
    const o = objectAt(item, rp);
    return {
      stage: oneOf(o, "stage", rp, REWRITE_STAGES),
      overlapping: stringsAt(o, "overlapping", rp),
      others: stringsAt(o, "others", rp),
      ...(o.inSubmodules === undefined ? {} : { inSubmodules: stringsAt(o, "inSubmodules", rp) }),
    };
  });
}

function gateSummaryOf(value: unknown, path: string): GateSummary {
  const g = objectAt(value, path);
  return {
    dir: stringAt(g, "dir", path),
    ok: booleanAt(g, "ok", path),
    stage: nullableStringAt(g, "stage", path),
    kind: nullableStringAt(g, "kind", path),
    reason: nullableStringAt(g, "reason", path),
    durationMs: numberAt(g, "durationMs", path),
    ...(g.stages === undefined
      ? {}
      : {
          stages: arrayAt(g, "stages", path).map((item, i): StageTime => {
            const sp = `${path}.stages[${i}]`;
            const s = objectAt(item, sp);
            const durationMs = numberAt(s, "durationMs", sp);
            if (durationMs < 0) throw new ShapeError(`${sp}.durationMs が負の値です`);
            return {
              stage: oneOf(s, "stage", sp, TIMED_STAGES),
              commands: stringsAt(s, "commands", sp),
              durationMs,
              outcome: oneOf(s, "outcome", sp, STAGE_TIME_OUTCOMES),
            };
          }),
        }),
    ...(g.rewrites === undefined ? {} : { rewrites: rewritesAt(g, path) }),
    ...(g.e2eRetry === undefined
      ? {}
      : {
          e2eRetry:
            g.e2eRetry === null
              ? null
              : (() => {
                  const r = objectAt(g.e2eRetry, `${path}.e2eRetry`);
                  const rp = `${path}.e2eRetry`;
                  return {
                    passed: booleanAt(r, "passed", rp),
                    kind: stringAt(r, "kind", rp),
                    reason: stringAt(r, "reason", rp),
                    logFile: nullableStringAt(r, "logFile", rp),
                  };
                })(),
        }),
    ...(g.reproduction === undefined
      ? {}
      : {
          reproduction:
            g.reproduction === null
              ? null
              : (() => {
                  const rp = `${path}.reproduction`;
                  const r = objectAt(g.reproduction, rp);
                  return {
                    confirmed: booleanAt(r, "confirmed", rp),
                    tests: stringsAt(r, "tests", rp),
                    baseLogFile: nullableStringAt(r, "baseLogFile", rp),
                    afterFixLogFile: nullableStringAt(r, "afterFixLogFile", rp),
                  };
                })(),
        }),
  };
}

function conditionsAt(value: unknown, path: string): RunConditions {
  const c = objectAt(value, path);
  return {
    platform: stringAt(c, "platform", path),
    arch: stringAt(c, "arch", path),
    cpus: integerAt(c, "cpus", path, 1),
    cpuModel: nullableStringAt(c, "cpuModel", path),
    concurrentIssues: integerAt(c, "concurrentIssues", path, 1),
  };
}

function attemptOf(value: unknown, path: string): AttemptRecord {
  const a = objectAt(value, path);
  const w = objectAt(a.worker, `${path}.worker`);
  const wp = `${path}.worker`;
  const gate = a.gate === null ? null : gateSummaryOf(a.gate, `${path}.gate`);
  const evaluator =
    a.evaluator === null
      ? null
      : (() => {
          const e = objectAt(a.evaluator, `${path}.evaluator`);
          const ep = `${path}.evaluator`;
          return {
            dir: stringAt(e, "dir", ep),
            status: stringAt(e, "status", ep),
            reason: stringAt(e, "reason", ep),
            durationMs: numberAt(e, "durationMs", ep),
            costUsd: nullableNumberAt(e, "costUsd", ep),
          };
        })();
  return {
    attempt: integerAt(a, "attempt", path, 1),
    startedAt: timeAt(a, "startedAt", path),
    finishedAt: timeAt(a, "finishedAt", path),
    durationMs: numberAt(a, "durationMs", path),
    worker: {
      record: stringAt(w, "record", wp),
      outcome: stringAt(w, "outcome", wp),
      reason: nullableStringAt(w, "reason", wp),
      durationMs: numberAt(w, "durationMs", wp),
      numTurns: nullableNumberAt(w, "numTurns", wp),
      costUsd: nullableNumberAt(w, "costUsd", wp),
      sessionId: nullableStringAt(w, "sessionId", wp),
    },
    headCommit: stringAt(a, "headCommit", path),
    gate,
    evaluator,
    outcome: oneOf(a, "outcome", path, ATTEMPT_OUTCOMES),
    feedback: nullableStringAt(a, "feedback", path),
    observed:
      a.observed === undefined
        ? []
        : arrayAt(a, "observed", path).map((item, i) => {
            const op = `${path}.observed[${i}]`;
            const o = objectAt(item, op);
            return {
              target: oneOf(o, "target", op, MODE_TARGETS),
              kind: stringAt(o, "kind", op),
              reason: stringAt(o, "reason", op),
            };
          }),
    reports:
      a.reports === undefined
        ? []
        : arrayAt(a, "reports", path).map((item, i) => {
            const rp = `${path}.reports[${i}]`;
            const r = objectAt(item, rp);
            return {
              role: oneOf(r, "role", rp, REPORT_ROLES),
              target: oneOf(r, "target", rp, REPORT_TARGETS),
              detail: stringAt(r, "detail", rp),
            };
          }),
    traces:
      a.traces === undefined
        ? []
        : arrayAt(a, "traces", path).map((item, i) => {
            const tp = `${path}.traces[${i}]`;
            const t = objectAt(item, tp);
            return {
              role: oneOf(t, "role", tp, REPORT_ROLES),
              file: stringAt(t, "file", tp),
              toolCalls: integerAt(t, "toolCalls", tp, 0),
              omittedCalls: integerAt(t, "omittedCalls", tp, 0),
            };
          }),
    inspections:
      a.inspections === undefined
        ? []
        : arrayAt(a, "inspections", path).map((item, i) => {
            const ip = `${path}.inspections[${i}]`;
            const r = objectAt(item, ip);
            return {
              role: oneOf(r, "role", ip, REPORT_ROLES),
              id: stringAt(r, "id", ip),
              status: oneOf(r, "status", ip, INSPECTION_STATUSES),
              detail: stringAt(r, "detail", ip),
              evidence: stringsAt(r, "evidence", ip),
            };
          }),
    ...(a.stopHook === undefined
      ? {}
      : {
          stopHook: a.stopHook === null ? null : stopHookSummaryAt(a.stopHook, `${path}.stopHook`),
        }),
    ...(a.rewrites === undefined ? {} : { rewrites: rewritesAt(a, path) }),
    ...(a.perf === undefined
      ? {}
      : {
          perf:
            a.perf === null
              ? null
              : (() => {
                  const pp = `${path}.perf`;
                  const o = objectAt(a.perf, pp);
                  return {
                    dir: stringAt(o, "dir", pp),
                    outcome: oneOf(o, "outcome", pp, ["adopted", "rejected", "failed"] as const),
                    reasons: stringsAt(o, "reasons", pp),
                  };
                })(),
        }),
    ...(a.testQuality === undefined
      ? {}
      : {
          testQuality:
            a.testQuality === null
              ? null
              : (() => {
                  const qp = `${path}.testQuality`;
                  const o = objectAt(a.testQuality, qp);
                  return {
                    dir: stringAt(o, "dir", qp),
                    mode: oneOf(o, "mode", qp, MODES),
                    status: oneOf(o, "status", qp, TEST_QUALITY_STATUSES),
                    reason: o.reason === null ? null : stringAt(o, "reason", qp),
                    testsAdded: integerAt(o, "testsAdded", qp, 0),
                    testsRemoved: integerAt(o, "testsRemoved", qp, 0),
                    testsUnverified: integerAt(o, "testsUnverified", qp, 0),
                    ...(o.testsNotCounted === undefined
                      ? {}
                      : {
                          testsNotCounted: oneOf(o, "testsNotCounted", qp, TESTS_NOT_COUNTED),
                        }),
                    complexityStatus: oneOf(o, "complexityStatus", qp, COMPLEXITY_STATUSES),
                    complexityDelta:
                      o.complexityDelta === null
                        ? null
                        : integerAt(o, "complexityDelta", qp, Number.MIN_SAFE_INTEGER),
                    violations: integerAt(o, "violations", qp, 0),
                    ...(o.mutationStatus === undefined
                      ? {}
                      : {
                          mutationStatus: oneOf(o, "mutationStatus", qp, MUTATION_STATUSES),
                          mutantsSurvived:
                            o.mutantsSurvived === null || o.mutantsSurvived === undefined
                              ? null
                              : integerAt(o, "mutantsSurvived", qp, 0),
                          uselessTests:
                            o.uselessTests === null || o.uselessTests === undefined
                              ? null
                              : integerAt(o, "uselessTests", qp, 0),
                        }),
                    ...(o.sameShapeGroups === undefined
                      ? {}
                      : {
                          sameShapeGroups:
                            o.sameShapeGroups === null
                              ? null
                              : integerAt(o, "sameShapeGroups", qp, 0),
                          duplicateTests:
                            o.duplicateTests === null || o.duplicateTests === undefined
                              ? null
                              : integerAt(o, "duplicateTests", qp, 0),
                        }),
                    ...(o.unlinkedTests === undefined
                      ? {}
                      : {
                          linkedTests: integerAt(o, "linkedTests", qp, 0),
                          unlinkedTests: integerAt(o, "unlinkedTests", qp, 0),
                        }),
                  };
                })(),
        }),
    ...(a.staging === undefined
      ? {}
      : {
          staging:
            a.staging === null
              ? null
              : (() => {
                  const sp = `${path}.staging`;
                  const o = objectAt(a.staging, sp);
                  return {
                    dir: stringAt(o, "dir", sp),
                    outcome: oneOf(o, "outcome", sp, STAGING_OUTCOMES),
                    cleanup: oneOf(o, "cleanup", sp, STAGING_CLEANUP_STATUSES),
                  };
                })(),
        }),
  };
}

function lockOf(value: unknown, path: string): NonNullable<SandboxRecord["lock"]> {
  const o = objectAt(value, path);
  return {
    baseSetupOnly: stringsAt(o, "baseSetupOnly", path),
    notAllowed: arrayAt(o, "notAllowed", path).map((item, i) => {
      const np = `${path}.notAllowed[${i}]`;
      const n = objectAt(item, np);
      return { host: stringAt(n, "host", np), reason: stringAt(n, "reason", np) };
    }),
    unreadable: stringsAt(o, "unreadable", path),
  };
}

function sandboxOf(value: unknown, path: string): SandboxRecord {
  const o = objectAt(value, path);
  return {
    mode: oneOf(o, "mode", path, MODES),
    status: oneOf(o, "status", path, ["active", "unavailable", "off"] as const),
    platform: stringAt(o, "platform", path),
    reason: nullableStringAt(o, "reason", path),
    ...(o.srt === undefined
      ? {}
      : {
          srt: (() => {
            const sp = `${path}.srt`;
            const s = objectAt(o.srt, sp);
            return {
              version: nullableStringAt(s, "version", sp),
              required: stringAt(s, "required", sp),
            };
          })(),
        }),
    network: arrayAt(o, "network", path).map((item, i) => {
      const np = `${path}.network[${i}]`;
      const n = objectAt(item, np);
      return { stage: oneOf(n, "stage", np, SANDBOX_STAGES), hosts: stringsAt(n, "hosts", np) };
    }),
    writable: stringsAt(o, "writable", path),
    ...(o.caches === undefined
      ? {}
      : {
          caches: arrayAt(o, "caches", path).map((item, i) => {
            const cp = `${path}.caches[${i}]`;
            const c = objectAt(item, cp);
            return {
              env: stringAt(c, "env", cp),
              place: oneOf(c, "place", cp, ["moved", "user"] as const),
            };
          }),
        }),
    ...(o.lock === undefined ? {} : { lock: lockOf(o.lock, `${path}.lock`) }),
    ...(o.lost === true ? { lost: true as const } : {}),
    commands: arrayAt(o, "commands", path).map((item, i) => {
      const cp = `${path}.commands[${i}]`;
      const c = objectAt(item, cp);
      return {
        stage: oneOf(c, "stage", cp, SANDBOX_STAGES),
        command: stringAt(c, "command", cp),
        status: oneOf(c, "status", cp, ["sandboxed", "outside"] as const),
        reason: nullableStringAt(c, "reason", cp),
        denied: stringsAt(c, "denied", cp),
        ...(c.rerecord === true ? { rerecord: true as const } : {}),
        ...(c.unrouted === undefined
          ? {}
          : { unrouted: c.unrouted === null ? null : numberAt(c, "unrouted", cp) }),
        ...(c.unsettled === true ? { unsettled: true as const } : {}),
      };
    }),
    observedHosts: stringsAt(o, "observedHosts", path),
    unverified: stringsAt(o, "unverified", path),
  };
}

function stagingOf(value: unknown, path: string): StagingRecord {
  const o = objectAt(value, path);
  const cp = `${path}.cleanup`;
  const c = objectAt(o.cleanup, cp);
  return {
    dir: stringAt(o, "dir", path),
    name: stringAt(o, "name", path),
    headCommit: stringAt(o, "headCommit", path),
    outcome: oneOf(o, "outcome", path, STAGING_RECORD_OUTCOMES),
    reason: nullableStringAt(o, "reason", path),
    identity: oneOf(o, "identity", path, STAGING_IDENTITY_STATUSES),
    steps: arrayAt(o, "steps", path).map((item, i): StagingStep => {
      const stp = `${path}.steps[${i}]`;
      const st = objectAt(item, stp);
      const exitCode = st.exitCode;
      if (exitCode !== null && (typeof exitCode !== "number" || !Number.isInteger(exitCode))) {
        throw new ShapeError(`${stp}.exitCode が整数か null ではありません`);
      }
      return {
        phase: oneOf(st, "phase", stp, STAGING_PHASES),
        command: stringAt(st, "command", stp),
        exitCode,
        signal: nullableStringAt(st, "signal", stp),
        timedOut: booleanAt(st, "timedOut", stp),
        durationMs: numberAt(st, "durationMs", stp),
        log: stringAt(st, "log", stp),
        ...(st.logIncomplete === undefined || !booleanAt(st, "logIncomplete", stp)
          ? {}
          : { logIncomplete: true }),
      };
    }),
    cleanup: {
      status: oneOf(c, "status", cp, STAGING_CLEANUP_STATUSES),
      failedCommands: stringsAt(c, "failedCommands", cp),
      ...(c.retries === undefined
        ? {}
        : {
            retries: arrayAt(c, "retries", cp).map((item, i): StagingCleanupRetry => {
              const rp = `${cp}.retries[${i}]`;
              const r = objectAt(item, rp);
              return {
                at: stringAt(r, "at", rp),
                status: oneOf(r, "status", rp, STAGING_CLEANUP_RETRY_STATUSES),
                failedCommands: stringsAt(r, "failedCommands", rp),
                reason: nullableStringAt(r, "reason", rp),
                dir: stringAt(r, "dir", rp),
              };
            }),
          }),
    },
    evidence: arrayAt(o, "evidence", path).map((item, i) => {
      const ep = `${path}.evidence[${i}]`;
      const e = objectAt(item, ep);
      let http: HttpSummary | null = null;
      if (e.http !== null && e.http !== undefined) {
        const hp = `${ep}.http`;
        const h = objectAt(e.http, hp);
        const statuses: Record<string, number> = {};
        for (const [status, n] of Object.entries(objectAt(h.statuses, `${hp}.statuses`))) {
          if (typeof n !== "number" || !Number.isInteger(n)) {
            throw new ShapeError(`${hp}.statuses.${status} が整数ではありません`);
          }
          statuses[status] = n;
        }
        http = { requests: integerAt(h, "requests", hp, 0), statuses };
      }
      return { path: stringAt(e, "path", ep), bytes: integerAt(e, "bytes", ep, 0), http };
    }),
    startedAt: stringAt(o, "startedAt", path),
    durationMs: numberAt(o, "durationMs", path),
  };
}

function perfStatsOf(value: unknown, path: string): PerfStats {
  const o = objectAt(value, path);
  return {
    values: arrayAt(o, "values", path).map((item, i) => {
      if (typeof item !== "number" || !Number.isFinite(item)) {
        throw new ShapeError(`${path}.values[${i}] が数ではありません`);
      }
      return item;
    }),
    median: numberAt(o, "median", path),
    min: numberAt(o, "min", path),
    max: numberAt(o, "max", path),
    q1: numberAt(o, "q1", path),
    q3: numberAt(o, "q3", path),
  };
}

function perfMachineOf(value: unknown, path: string): PerfMachine {
  const o = objectAt(value, path);
  return {
    platform: stringAt(o, "platform", path),
    arch: stringAt(o, "arch", path),
    cpus: integerAt(o, "cpus", path, 0),
    cpuModel: nullableStringAt(o, "cpuModel", path),
    totalMemoryBytes: numberAt(o, "totalMemoryBytes", path),
    nodeVersion: stringAt(o, "nodeVersion", path),
  };
}

function perfOf(value: unknown, path: string): PerfRecord {
  const o = objectAt(value, path);
  const t = objectAt(o.target, `${path}.target`);
  const tp = `${path}.target`;
  return {
    outcome: oneOf(o, "outcome", path, ["adopted", "rejected"] as const),
    reasons: stringsAt(o, "reasons", path),
    target: {
      metric: stringAt(t, "metric", tp),
      minImprovementPercent: numberAt(t, "minImprovementPercent", tp),
      improvementPercent: nullableNumberAt(t, "improvementPercent", tp),
      pValue: numberAt(t, "pValue", tp),
      ok: booleanAt(t, "ok", tp),
    },
    guards: arrayAt(o, "guards", path).map((item, i) => {
      const gp = `${path}.guards[${i}]`;
      const g = objectAt(item, gp);
      return {
        metric: stringAt(g, "metric", gp),
        maxRegressionPercent: numberAt(g, "maxRegressionPercent", gp),
        regressionPercent: nullableNumberAt(g, "regressionPercent", gp),
        ok: booleanAt(g, "ok", gp),
      };
    }),
    metrics: arrayAt(o, "metrics", path).map((item, i): PerfMetricSummary => {
      const mp = `${path}.metrics[${i}]`;
      const m = objectAt(item, mp);
      return {
        metric: stringAt(m, "metric", mp),
        direction: oneOf(m, "direction", mp, ["lower", "higher"] as const),
        old: perfStatsOf(m.old, `${mp}.old`),
        new: perfStatsOf(m.new, `${mp}.new`),
        improvementPercent: nullableNumberAt(m, "improvementPercent", mp),
      };
    }),
    dir: stringAt(o, "dir", path),
    runs: integerAt(o, "runs", path, 1),
    warmup: integerAt(o, "warmup", path, 0),
    order: stringsAt(o, "order", path),
    baseCommit: stringAt(o, "baseCommit", path),
    headCommit: stringAt(o, "headCommit", path),
    machine: perfMachineOf(o.machine, `${path}.machine`),
    // #372 より前の記録にはない
    ...(o.sandbox === undefined ? {} : { sandbox: oneOf(o, "sandbox", path, PERF_SANDBOX) }),
  };
}

function issueWritersOf(value: unknown, path: string): IssueWriters {
  const o = objectAt(value, path);
  const editors = arrayAt(o, "editors", path).map((editor, i) => {
    if (editor !== null && typeof editor !== "string") {
      throw new ShapeError(`${path}.editors[${i}] が文字列か null ではありません`);
    }
    return editor;
  });
  return { author: nullableStringAt(o, "author", path), editors };
}

function harnessRecordOf(value: unknown, path: string): HarnessRecord {
  const o = objectAt(value, path);
  return {
    okloomVersion: stringAt(o, "okloomVersion", path),
    commit: stringAt(o, "commit", path),
    dirty: booleanAt(o, "dirty", path),
    source: oneOf(o, "source", path, HARNESS_SOURCES),
  };
}

/** 重ねたパック（readResolvedConfigAtRef の packs）を run.json に残す形にする */
export function packRecordsOf(packs: readonly LoadedPack[]): PackRecord[] {
  return packs.map((pack) => ({
    name: pack.name,
    version: pack.version,
    pinned: pack.pinned,
    release: pack.release,
    commit: pack.source?.commit ?? null,
    url: pack.source?.url ?? null,
    ref: pack.source?.ref ?? null,
  }));
}

function packRecordOf(value: unknown, path: string): PackRecord {
  const o = objectAt(value, path);
  return {
    name: stringAt(o, "name", path),
    version: stringAt(o, "version", path),
    pinned: booleanAt(o, "pinned", path),
    release: nullableStringAt(o, "release", path),
    commit: nullableStringAt(o, "commit", path),
    url: nullableStringAt(o, "url", path),
    ref: nullableStringAt(o, "ref", path),
  };
}

function stopOf(value: unknown, path: string): StopRecord {
  const s = objectAt(value, path);
  const signals = arrayAt(s, "signals", path).map((item, i) => {
    const sp = `${path}.signals[${i}]`;
    const o = objectAt(item, sp);
    return {
      source: oneOf(o, "source", sp, STOP_SOURCES),
      by: nullableStringAt(o, "by", sp),
      at: nullableStringAt(o, "at", sp),
      reason: nullableStringAt(o, "reason", sp),
      issue: nullableStringAt(o, "issue", sp),
    };
  });
  if (signals.length === 0) throw new ShapeError(`${path}.signals が空です`);
  return {
    checkpoint: oneOf(s, "checkpoint", path, STOP_CHECKPOINTS),
    detectedAt: timeAt(s, "detectedAt", path),
    signals,
  };
}

function baseE2eRewritesOf(value: unknown, path: string): BaseE2eRewrites {
  const o = objectAt(value, path);
  return {
    paths: o.paths === null ? null : stringsAt(o, "paths", path),
    reason: nullableStringAt(o, "reason", path),
    durationMs: numberAt(o, "durationMs", path),
  };
}

function baseRewritesOf(value: unknown, path: string): BaseRewrites {
  const o = objectAt(value, path);
  return {
    setup: o.setup === null ? null : stringsAt(o, "setup", path),
    check: o.check === null ? null : stringsAt(o, "check", path),
    ...(o.e2e === undefined ? {} : { e2e: baseE2eRewritesOf(o.e2e, `${path}.e2e`) }),
  };
}

function hiddenChangesOf(value: unknown, path: string): HiddenChanges {
  const o = objectAt(value, path);
  return {
    findings: arrayAt(o, "findings", path).map((entry, i) => {
      const at = `${path}.findings[${i}]`;
      const f = objectAt(entry, at);
      return {
        path: stringAt(f, "path", at),
        line: f.line === null ? null : integerAt(f, "line", at, 1),
        kinds: stringsAt(f, "kinds", at),
        codes: stringsAt(f, "codes", at),
        count: integerAt(f, "count", at, 1),
      };
    }),
    messages: arrayAt(o, "messages", path).map((entry, i) => {
      const at = `${path}.messages[${i}]`;
      const m = objectAt(entry, at);
      return {
        commit: stringAt(m, "commit", at),
        line: integerAt(m, "line", at, 1),
        kinds: stringsAt(m, "kinds", at),
        codes: stringsAt(m, "codes", at),
        count: integerAt(m, "count", at, 1),
      };
    }),
    more: booleanAt(o, "more", path),
    skipped: arrayAt(o, "skipped", path).map((entry, i) => {
      const at = `${path}.skipped[${i}]`;
      const s = objectAt(entry, at);
      return { path: stringAt(s, "path", at), reason: oneOf(s, "reason", at, HIDDEN_SKIP_REASONS) };
    }),
  };
}

function baseCheckOf(value: unknown, path: string): BaseCheckRecord {
  const o = objectAt(value, path);
  return {
    status: oneOf(o, "status", path, BASE_CHECK_STATUSES),
    mode: oneOf(o, "mode", path, MODES),
    durationMs: numberAt(o, "durationMs", path),
    commands: arrayAt(o, "commands", path).map((item, i): BaseCheckCommand => {
      const cp = `${path}.commands[${i}]`;
      const c = objectAt(item, cp);
      const exitCode = c.exitCode;
      if (exitCode !== null && (typeof exitCode !== "number" || !Number.isInteger(exitCode))) {
        throw new ShapeError(`${cp}.exitCode が整数か null ではありません`);
      }
      return {
        command: stringAt(c, "command", cp),
        exitCode,
        timedOut: booleanAt(c, "timedOut", cp),
        log: stringAt(c, "log", cp),
      };
    }),
    skippedBy: nullableStringAt(o, "skippedBy", path),
    reason: nullableStringAt(o, "reason", path),
    // サンドボックスの中で落ちた記録だけにある（#372）
    ...(o.sandbox === undefined
      ? {}
      : { sandbox: baseCheckSandboxOf(o.sandbox, `${path}.sandbox`) }),
  };
}

function baseCheckSandboxOf(value: unknown, path: string): NonNullable<BaseCheckRecord["sandbox"]> {
  const s = objectAt(value, path);
  return {
    deniedHosts: stringsAt(s, "deniedHosts", path),
    deniedWrites: integerAt(s, "deniedWrites", path, 0),
  };
}

function reviewFindingsOf(value: unknown, path: string): ReviewFindingsRecord {
  const o = objectAt(value, path);
  return {
    status: oneOf(o, "status", path, ["asked", "unavailable"] as const),
    kind: nullableStringAt(o, "kind", path),
    reason: nullableStringAt(o, "reason", path),
    attempt: integerAt(o, "attempt", path, 1),
    dir: nullableStringAt(o, "dir", path),
    durationMs: numberAt(o, "durationMs", path),
    costUsd: nullableNumberAt(o, "costUsd", path),
    findings: arrayAt(o, "findings", path).map((item, i) => {
      const at = `${path}.findings[${i}]`;
      const f = objectAt(item, at);
      return {
        what: stringAt(f, "what", at),
        steps: stringsAt(f, "steps", at),
        code: stringsAt(f, "code", at),
        impact: oneOf(f, "impact", at, FINDING_IMPACTS),
        origin: f.origin === null ? null : oneOf(f, "origin", at, ["change", "before"] as const),
        chosen: nullableStringAt(f, "chosen", at),
      };
    }),
    dropped: integerAt(o, "dropped", path, 0),
  };
}

function loginRefreshOf(value: unknown, path: string): LoginRefreshRecord {
  const o = objectAt(value, path);
  return {
    before: oneOf(o, "before", path, ["worker", "evaluator"] as const),
    attempt: integerAt(o, "attempt", path, 1),
    status: oneOf(o, "status", path, ["ok", "failed", "skipped"] as const),
    kind: nullableStringAt(o, "kind", path),
    reason: nullableStringAt(o, "reason", path),
    durationMs: numberAt(o, "durationMs", path),
    costUsd: nullableNumberAt(o, "costUsd", path),
  };
}

function sandboxProbeOf(value: unknown, path: string): SandboxProbeRecord {
  const o = objectAt(value, path);
  const cluesAt = (key: "clues" | "baseClues") =>
    arrayAt(o, key, path).map((item, i) => {
      const at = `${path}.${key}[${i}]`;
      const clue = objectAt(item, at);
      return {
        kind: oneOf(clue, "kind", at, ["localhost", "unix_socket", "unrouted"] as const),
        target: nullableStringAt(clue, "target", at),
      };
    });
  return {
    baseCommit: stringAt(o, "baseCommit", path),
    outcome: oneOf(o, "outcome", path, ["same", "different", "passed", "not_run"] as const),
    clues: cluesAt("clues"),
    baseClues: cluesAt("baseClues"),
    durationMs: numberAt(o, "durationMs", path),
    commands: arrayAt(o, "commands", path).map((item, i) => {
      const at = `${path}.commands[${i}]`;
      const c = objectAt(item, at);
      return {
        stage: oneOf(c, "stage", at, ["setup", "e2e"] as const),
        command: stringAt(c, "command", at),
        exitCode: nullableNumberAt(c, "exitCode", at),
        timedOut: booleanAt(c, "timedOut", at),
        logFile: stringAt(c, "logFile", at),
      };
    }),
    reason: nullableStringAt(o, "reason", path),
  };
}

function environmentFailureOf(value: unknown, path: string): EnvironmentFailureRecord {
  const e = objectAt(value, path);
  return {
    role: oneOf(e, "role", path, ENVIRONMENT_FAILURE_ROLES),
    kind: stringAt(e, "kind", path),
    reason: stringAt(e, "reason", path),
  };
}

function evalRefOf(value: unknown, path: string): EvalRunRef {
  const r = objectAt(value, path);
  return {
    id: stringAt(r, "id", path),
    caseId: stringAt(r, "caseId", path),
    round: integerAt(r, "round", path, 1),
  };
}

function readinessOf(value: unknown, path: string): ReadinessRecord {
  const r = objectAt(value, path);
  return {
    ready: booleanAt(r, "ready", path),
    report: nullableStringAt(r, "report", path),
    unmet: arrayAt(r, "unmet", path).map((item, i) => {
      if (!READINESS_CRITERIA.includes(item as ReadinessCriterion)) {
        throw new ShapeError(
          `${path}.unmet[${i}]: ${READINESS_CRITERIA.join("・")} のどれでもありません`,
        );
      }
      return item as ReadinessCriterion;
    }),
    reasons: arrayAt(r, "reasons", path).map((item, i) => {
      if (typeof item !== "string")
        throw new ShapeError(`${path}.reasons[${i}]: 文字列ではありません`);
      return item;
    }),
  };
}

function roleEffortOf(value: unknown, path: string): RoleEffort {
  const o = objectAt(value, path);
  const effort = o.effort === null ? null : oneOf(o, "effort", path, EFFORTS);
  return { effort, source: oneOf(o, "source", path, STRATEGY_SOURCES) };
}

function strategyOf(value: unknown, path: string): StrategyRecord {
  const o = objectAt(value, path);
  return {
    structure: oneOf(o, "structure", path, STRUCTURES),
    parallelAllowed:
      o.parallelAllowed === undefined || o.parallelAllowed === null
        ? null
        : booleanAt(o, "parallelAllowed", path),
    worker: roleEffortOf(o.worker, `${path}.worker`),
    evaluator: roleEffortOf(o.evaluator, `${path}.evaluator`),
    signals:
      o.signals === undefined || o.signals === null
        ? null
        : signalsOf(o.signals, `${path}.signals`),
    reason: stringAt(o, "reason", path),
  };
}

function historyOf(value: unknown, path: string): HistorySummary {
  const o = objectAt(value, path);
  return {
    runs: integerAt(o, "runs", path, 0),
    retriedRuns: integerAt(o, "retriedRuns", path, 0),
    sameIssueExhausted: integerAt(o, "sameIssueExhausted", path, 0),
    averageCostUsd: nullableNumberAt(o, "averageCostUsd", path),
  };
}

function signalsOf(value: unknown, path: string): StrategySignals {
  const o = objectAt(value, path);
  return {
    criteria: integerAt(o, "criteria", path, 0),
    bodyChars: integerAt(o, "bodyChars", path, 0),
    // M6 #213 で足した項目。足す前の記録は本文の全体を数えていた
    bodyBasis: o.bodyBasis === undefined ? "body" : oneOf(o, "bodyBasis", path, BODY_BASES),
    large: booleanAt(o, "large", path),
    riskLabels: stringsAt(o, "riskLabels", path),
    history: o.history === null ? null : historyOf(o.history, `${path}.history`),
    struggled: booleanAt(o, "struggled", path),
    costCapped: booleanAt(o, "costCapped", path),
  };
}

function modesOf(value: unknown, path: string): VerificationModes {
  const m = objectAt(value, path);
  const modes = {} as Record<ModeTarget, Mode>;
  for (const target of MODE_TARGETS) {
    // testQuality（#347）・sandbox（#348）より前の記録にはない。その段はなかったので off として読む
    modes[target] =
      (target === "testQuality" || target === "sandbox") && m[target] === undefined
        ? "off"
        : oneOf(m, target, path, MODES);
  }
  return modes;
}

function verificationOf(value: unknown, path: string): VerificationSummary {
  const v = objectAt(value, path);
  return {
    methods: stringsAt(v, "methods", path),
    observed: stringsAt(v, "observed", path).map((target, i) => {
      if (!(MODE_TARGETS as readonly string[]).includes(target)) {
        throw new ShapeError(
          `${path}.observed[${i}] が ${MODE_TARGETS.join("・")} のどれでもありません: ${target}`,
        );
      }
      return target as ModeTarget;
    }),
  };
}

function budgetOf(value: unknown, path: string): BudgetRecord {
  const b = objectAt(value, path);
  const maxCostUsd = numberAt(b, "maxCostUsd", path);
  const maxDurationMs = numberAt(b, "maxDurationMs", path);
  if (maxCostUsd <= 0 || maxDurationMs <= 0) {
    throw new ShapeError(`${path} の上限が 0 より大きくありません`);
  }
  return {
    maxCostUsd,
    maxDurationMs,
    exceeded: b.exceeded === null ? null : oneOf(b, "exceeded", path, BUDGET_EXCEEDED),
  };
}

function vulnerabilityOf(value: unknown, path: string): VulnerabilityRecord {
  const o = objectAt(value, path);
  const nullableOneOf = <T extends string>(key: string, values: readonly T[]): T | null =>
    o[key] === null || o[key] === undefined ? null : oneOf(o, key, path, values);
  return {
    alert: numberAt(o, "alert", path),
    ghsaId: stringAt(o, "ghsaId", path),
    cveId: nullableStringAt(o, "cveId", path),
    ecosystem: stringAt(o, "ecosystem", path),
    package: stringAt(o, "package", path),
    manifest: stringAt(o, "manifest", path),
    severity: oneOf(o, "severity", path, VULNERABILITY_SEVERITIES),
    relationship: nullableOneOf("relationship", DEPENDENCY_RELATIONSHIPS),
    scope: nullableOneOf("scope", DEPENDENCY_SCOPES),
    vulnerableRange: stringAt(o, "vulnerableRange", path),
    patched: stringAt(o, "patched", path),
    update:
      o.update === null || o.update === undefined
        ? null
        : vulnerabilityUpdateOf(o.update, `${path}.update`),
  };
}

function vulnerabilityUpdateOf(value: unknown, path: string): VulnerabilityUpdate {
  const o = objectAt(value, path);
  return {
    from: stringsAt(o, "from", path),
    to: stringsAt(o, "to", path),
    bump: o.bump === null ? null : oneOf(o, "bump", path, [...VERSION_BUMPS, "removed"] as const),
    fixed: booleanAt(o, "fixed", path),
    problems: stringsAt(o, "problems", path),
  };
}

function incidentOf(value: unknown, path: string): IncidentRecord {
  const o = objectAt(value, path);
  const labels = stringsAt(o, "labels", path);
  if (labels.length === 0) throw new ShapeError(`${path}.labels が空です`);
  return {
    labels,
    severity: oneOf(o, "severity", path, INCIDENT_SEVERITIES),
    severityLabels: stringsAt(o, "severityLabels", path),
    answers:
      o.answers === undefined
        ? []
        : arrayAt(o, "answers", path).map((item, i) => {
            const a = objectAt(item, `${path}.answers[${i}]`);
            return {
              id: stringAt(a, "id", `${path}.answers[${i}]`),
              digest: stringAt(a, "digest", `${path}.answers[${i}]`),
            };
          }),
    fields:
      o.fields === undefined || o.fields === null
        ? null
        : incidentFieldsOf(o.fields, `${path}.fields`),
  };
}

function incidentFieldsOf(value: unknown, path: string): IncidentFields {
  const o = objectAt(value, path);
  return Object.fromEntries(
    INCIDENT_FIELD_IDS.map((id) => {
      if (typeof o[id] !== "string") throw new ShapeError(`${path}.${id} が文字列ではありません`);
      return [id, o[id]];
    }),
  ) as IncidentFields;
}

function investigationOf(value: unknown, path: string): InvestigationRecord {
  const o = objectAt(value, path);
  return {
    collectedAt: stringAt(o, "collectedAt", path),
    dir: stringAt(o, "dir", path),
    maxTotalBytes: integerAt(o, "maxTotalBytes", path, 1),
    totalBytes: integerAt(o, "totalBytes", path, 0),
    sources: arrayAt(o, "sources", path).map((item, i) => {
      const sp = `${path}.sources[${i}]`;
      const s = objectAt(item, sp);
      const redactions = objectAt(s.redactions, `${sp}.redactions`);
      return {
        id: stringAt(s, "id", sp),
        kind: oneOf(s, "kind", sp, ["command", "file"] as const),
        status: oneOf(s, "status", sp, INVESTIGATION_STATUSES),
        detail: nullableStringAt(s, "detail", sp),
        originalBytes: integerAt(s, "originalBytes", sp, 0),
        bytes: integerAt(s, "bytes", sp, 0),
        truncated: booleanAt(s, "truncated", sp),
        redactions: Object.fromEntries(
          Object.keys(redactions).map((kind) => [
            kind,
            integerAt(redactions, kind, `${sp}.redactions`, 0),
          ]),
        ),
      };
    }),
  };
}

function stopHookSummaryAt(value: unknown, path: string): StopHookSummary {
  const o = objectAt(value, path);
  return {
    outcome: oneOf(o, "outcome", path, STOP_HOOK_OUTCOMES),
    reason: nullableStringAt(o, "reason", path),
  };
}

function approvalOf(value: unknown, path: string): ApprovalRecord {
  const a = objectAt(value, path);
  return {
    autoMerge: booleanAt(a, "autoMerge", path),
    hits: arrayAt(a, "hits", path).map((hit, i) => {
      const h = objectAt(hit, `${path}.hits[${i}]`);
      const hp = `${path}.hits[${i}]`;
      return {
        rule: stringAt(h, "rule", hp),
        detail: stringAt(h, "detail", hp),
        items: stringsAt(h, "items", hp),
      };
    }),
    changedFiles: integerAt(a, "changedFiles", path, 0),
    changedLines: integerAt(a, "changedLines", path, 0),
  };
}

function ciExpectationOf(value: unknown, path: string): CiExpectation {
  const c = objectAt(value, path);
  const unnamedPath = `${path}.unnamed`;
  const unnamed = c.unnamed === undefined ? null : objectAt(c.unnamed, unnamedPath);
  return {
    verdict: oneOf(c, "verdict", path, CI_VERDICTS),
    requiredChecks: stringsAt(c, "requiredChecks", path),
    workflows: stringsAt(c, "workflows", path),
    // ここから removed までは、足す前の記録にはない（#453）
    pushWorkflows: c.pushWorkflows === undefined ? [] : stringsAt(c, "pushWorkflows", path),
    countsPush: c.countsPush === undefined ? false : booleanAt(c, "countsPush", path),
    unnamed:
      unnamed === null
        ? { pullRequest: 0, push: 0, knownNames: [] }
        : {
            pullRequest: integerAt(unnamed, "pullRequest", unnamedPath, 0),
            push: integerAt(unnamed, "push", unnamedPath, 0),
            knownNames: stringsAt(unnamed, "knownNames", unnamedPath),
          },
    removed: c.removed === undefined ? [] : stringsAt(c, "removed", path),
    reasons: stringsAt(c, "reasons", path),
  };
}

function mergeOf(value: unknown, path: string): MergeRecord {
  const m = objectAt(value, path);
  const after =
    m.afterMerge === null
      ? null
      : (() => {
          const a = objectAt(m.afterMerge, `${path}.afterMerge`);
          const ap = `${path}.afterMerge`;
          return {
            commit: stringAt(a, "commit", ap),
            gate: a.gate === null ? null : gateSummaryOf(a.gate, `${ap}.gate`),
            issue: nullableStringAt(a, "issue", ap),
          };
        })();
  return {
    status: oneOf(m, "status", path, MERGE_STATUSES),
    reason: nullableStringAt(m, "reason", path),
    startedAt: timeAt(m, "startedAt", path),
    finishedAt: timeAt(m, "finishedAt", path),
    lockWaitMs: numberAt(m, "lockWaitMs", path),
    rounds: arrayAt(m, "rounds", path).map((round, i) => {
      const rp = `${path}.rounds[${i}]`;
      const r = objectAt(round, rp);
      return {
        round: integerAt(r, "round", rp, 1),
        base: stringAt(r, "base", rp),
        commit: nullableStringAt(r, "commit", rp),
        gate: r.gate === null ? null : gateSummaryOf(r.gate, `${rp}.gate`),
        approval: r.approval === null ? null : approvalOf(r.approval, `${rp}.approval`),
        outcome: oneOf(r, "outcome", rp, MERGE_ROUND_OUTCOMES),
        ci: r.ci === undefined || r.ci === null ? null : ciExpectationOf(r.ci, `${rp}.ci`),
        error: r.error === undefined ? null : nullableStringAt(r, "error", rp),
      };
    }),
    mergeCommit: nullableStringAt(m, "mergeCommit", path),
    afterMerge: after,
  };
}

/**
 * run.json の中身（JSON.parse 済み）を検証する。版が違うもの・形が崩れたものは、理由を返す。
 * 知らない項目は無視する（同じ版のうちに項目を足しても、古い読み手が読めるように）
 */
export function parseRunRecord(value: unknown): Check<RunRecord> {
  try {
    const r = objectAt(value, "run.json");
    const p = "run.json";
    if (r.version !== RUN_RECORD_VERSION) {
      const version = typeof r.version === "number" ? `版 ${r.version} の` : "版のない";
      return {
        ok: false,
        reason: `${version}記録です。読めるのは版 ${RUN_RECORD_VERSION} だけです（版 2 以前は M1 の形。decisions.md「M2 #54」）`,
      };
    }
    const base = objectAt(r.base, `${p}.base`);
    const issue = objectAt(r.issue, `${p}.issue`);
    const record: RunRecord = {
      version: RUN_RECORD_VERSION,
      runId: stringAt(r, "runId", p),
      repoRoot: stringAt(r, "repoRoot", p),
      projectDir: stringAt(r, "projectDir", p),
      base: {
        branch: stringAt(base, "branch", `${p}.base`),
        commit: stringAt(base, "commit", `${p}.base`),
      },
      issue: {
        number: integerAt(
          issue,
          "number",
          `${p}.issue`,
          (r.eval === undefined || r.eval === null) &&
            (r.security === undefined || r.security === null) &&
            (r.scaffold === undefined || r.scaffold === null) &&
            (r.firstE2e === undefined || r.firstE2e === null)
            ? 1
            : 0,
        ),
        title: stringAt(issue, "title", `${p}.issue`),
        url: stringAt(issue, "url", `${p}.issue`),
        // 足す前の記録は省略のまま読む（書いた形のまま読み戻せるように）
        ...(issue.writers === undefined
          ? {}
          : {
              writers:
                issue.writers === null ? null : issueWritersOf(issue.writers, `${p}.issue.writers`),
            }),
      },
      branch: stringAt(r, "branch", p),
      worktree: stringAt(r, "worktree", p),
      maxFailures: integerAt(r, "maxFailures", p, 1),
      startedAt: timeAt(r, "startedAt", p),
      finishedAt: r.finishedAt === null ? null : timeAt(r, "finishedAt", p),
      durationMs: nullableNumberAt(r, "durationMs", p),
      status: oneOf(r, "status", p, RUN_STATUSES),
      reason: nullableStringAt(r, "reason", p),
      attempts: arrayAt(r, "attempts", p).map((a, i) => attemptOf(a, `${p}.attempts[${i}]`)),
      commits: stringsAt(r, "commits", p),
      pullRequest: nullableStringAt(r, "pullRequest", p),
      approval:
        r.approval === undefined || r.approval === null
          ? null
          : approvalOf(r.approval, `${p}.approval`),
      merge: r.merge === undefined || r.merge === null ? null : mergeOf(r.merge, `${p}.merge`),
      budget:
        r.budget === undefined || r.budget === null ? null : budgetOf(r.budget, `${p}.budget`),
      modes: r.modes === undefined || r.modes === null ? null : modesOf(r.modes, `${p}.modes`),
      verification:
        r.verification === undefined || r.verification === null
          ? null
          : verificationOf(r.verification, `${p}.verification`),
      retryOf: r.retryOf === undefined ? null : nullableStringAt(r, "retryOf", p),
      environmentFailure:
        r.environmentFailure === undefined || r.environmentFailure === null
          ? null
          : environmentFailureOf(r.environmentFailure, `${p}.environmentFailure`),
      quarantined: r.quarantined === undefined ? false : booleanAt(r, "quarantined", p),
      readiness:
        r.readiness === undefined || r.readiness === null
          ? null
          : readinessOf(r.readiness, `${p}.readiness`),
      eval: r.eval === undefined || r.eval === null ? null : evalRefOf(r.eval, `${p}.eval`),
      strategy:
        r.strategy === undefined || r.strategy === null
          ? null
          : strategyOf(r.strategy, `${p}.strategy`),
      incident:
        r.incident === undefined || r.incident === null
          ? null
          : incidentOf(r.incident, `${p}.incident`),
      // 無ければ省く（セキュリティ事案の修正の記録だけが持つ）
      ...(r.security === undefined || r.security === null
        ? {}
        : {
            security: {
              ghsaId: stringAt(objectAt(r.security, `${p}.security`), "ghsaId", `${p}.security`),
              fork: stringAt(objectAt(r.security, `${p}.security`), "fork", `${p}.security`),
            },
          }),
      investigation:
        r.investigation === undefined || r.investigation === null
          ? null
          : investigationOf(r.investigation, `${p}.investigation`),
      // 無ければ省く（PoC の試作の記録だけが持つ）
      ...(r.poc === undefined || r.poc === null
        ? {}
        : {
            poc: {
              issue: integerAt(objectAt(r.poc, `${p}.poc`), "issue", `${p}.poc`, 1),
              option: stringAt(objectAt(r.poc, `${p}.poc`), "option", `${p}.poc`),
              ...(objectAt(r.poc, `${p}.poc`).commit === undefined
                ? {}
                : { commit: stringAt(objectAt(r.poc, `${p}.poc`), "commit", `${p}.poc`) }),
            },
          }),
      // 無ければ省く（新規アプリの骨組みの記録だけが持つ）
      ...(r.scaffold === undefined || r.scaffold === null
        ? {}
        : {
            scaffold: {
              adr: nullableStringAt(objectAt(r.scaffold, `${p}.scaffold`), "adr", `${p}.scaffold`),
            },
          }),
      // 無ければ省く（最初の E2E の記録だけが持つ）
      ...(r.firstE2e === undefined || r.firstE2e === null
        ? {}
        : {
            firstE2e: {
              result: nullableStringAt(
                objectAt(r.firstE2e, `${p}.firstE2e`),
                "result",
                `${p}.firstE2e`,
              ),
            },
          }),
      stop: r.stop === undefined || r.stop === null ? null : stopOf(r.stop, `${p}.stop`),
      ...(r.launchedBy === undefined
        ? {}
        : {
            launchedBy:
              r.launchedBy === null
                ? null
                : {
                    login: nullableStringAt(
                      objectAt(r.launchedBy, `${p}.launchedBy`),
                      "login",
                      `${p}.launchedBy`,
                    ),
                    host: stringAt(
                      objectAt(r.launchedBy, `${p}.launchedBy`),
                      "host",
                      `${p}.launchedBy`,
                    ),
                  },
          }),
      ...(r.conditions === undefined
        ? {}
        : { conditions: conditionsAt(r.conditions, `${p}.conditions`) }),
      ...(r.harness === undefined ? {} : { harness: harnessRecordOf(r.harness, `${p}.harness`) }),
      ...(r.packs === undefined
        ? {}
        : {
            packs: arrayAt(r, "packs", p).map((pack, i) => packRecordOf(pack, `${p}.packs[${i}]`)),
          }),
      ...(r.vulnerability === undefined
        ? {}
        : {
            vulnerability:
              r.vulnerability === null
                ? null
                : vulnerabilityOf(r.vulnerability, `${p}.vulnerability`),
          }),
      ...(r.perf === undefined
        ? {}
        : { perf: r.perf === null ? null : perfOf(r.perf, `${p}.perf`) }),
      ...(r.staging === undefined
        ? {}
        : { staging: r.staging === null ? null : stagingOf(r.staging, `${p}.staging`) }),
      ...(r.sandbox === undefined
        ? {}
        : { sandbox: r.sandbox === null ? null : sandboxOf(r.sandbox, `${p}.sandbox`) }),
      ...(r.baseCheck === undefined
        ? {}
        : {
            baseCheck: r.baseCheck === null ? null : baseCheckOf(r.baseCheck, `${p}.baseCheck`),
          }),
      ...(r.baseRewrites === undefined
        ? {}
        : { baseRewrites: baseRewritesOf(r.baseRewrites, `${p}.baseRewrites`) }),
      ...(r.hiddenCharacters === undefined
        ? {}
        : { hiddenCharacters: hiddenChangesOf(r.hiddenCharacters, `${p}.hiddenCharacters`) }),
      ...(r.reviewFindings === undefined
        ? {}
        : { reviewFindings: reviewFindingsOf(r.reviewFindings, `${p}.reviewFindings`) }),
      ...(r.loginRefreshes === undefined
        ? {}
        : {
            loginRefreshes: arrayAt(r, "loginRefreshes", p).map((entry, i) =>
              loginRefreshOf(entry, `${p}.loginRefreshes[${i}]`),
            ),
          }),
      ...(r.sandboxProbe === undefined
        ? {}
        : { sandboxProbe: sandboxProbeOf(r.sandboxProbe, `${p}.sandboxProbe`) }),
      ...(r.readTokens === undefined ? {} : { readTokens: stringsAt(r, "readTokens", p) }),
      ...(r.testKeys === undefined ? {} : { testKeys: stringsAt(r, "testKeys", p) }),
      ...(r.withheldKeys === undefined ? {} : { withheldKeys: stringsAt(r, "withheldKeys", p) }),
    };
    if (
      record.approval !== null &&
      record.approval.autoMerge !== (record.approval.hits.length === 0)
    ) {
      return {
        ok: false,
        reason: "run.json の approval.autoMerge と、当たった規則（hits）が合いません",
      };
    }
    if ((record.finishedAt === null) !== (record.status === "running")) {
      return {
        ok: false,
        reason: `run.json の status（${record.status}）と finishedAt が合いません`,
      };
    }
    if (record.merge !== null) {
      const { merge } = record;
      const merged = merge.status === "merged" || merge.status === "base_failed";
      if (record.pullRequest === null || record.approval?.autoMerge !== true) {
        return {
          ok: false,
          reason:
            "run.json の merge があるのに、PR がないか、承認判定が自動マージしてよいではありません",
        };
      }
      if (merged !== (merge.mergeCommit !== null) || merged !== (merge.afterMerge !== null)) {
        return {
          ok: false,
          reason: `run.json の merge.status（${merge.status}）と、mergeCommit・afterMerge が合いません`,
        };
      }
    }
    if (record.environmentFailure !== null && record.status !== "returned") {
      return {
        ok: false,
        reason: `run.json の environmentFailure があるのに、status が returned ではありません（${record.status}）`,
      };
    }
    if (record.quarantined && record.environmentFailure === null) {
      return {
        ok: false,
        reason: "run.json の quarantined が true なのに、environmentFailure がありません",
      };
    }
    if (record.status === "passed" && record.eval === null && record.poc == null) {
      return { ok: false, reason: "run.json の status が passed なのに、eval も poc もありません" };
    }
    if (record.poc != null && (record.status === "pr_created" || record.pullRequest !== null)) {
      return { ok: false, reason: "run.json の poc（PoC の試作）なのに、PR を作っています" };
    }
    if (record.eval !== null && (record.status === "pr_created" || record.pullRequest !== null)) {
      return { ok: false, reason: "run.json の eval（採点の実行）なのに、PR を作っています" };
    }
    if (record.eval !== null && record.issue.number !== 0) {
      return {
        ok: false,
        reason: "run.json の eval（採点の実行）なのに、issue.number が 0 ではありません",
      };
    }
    if (record.security != null && (record.eval !== null || record.issue.number !== 0)) {
      return {
        ok: false,
        reason:
          "run.json の security（セキュリティ事案の修正）なのに、eval があるか issue.number が 0 ではありません",
      };
    }
    // 自動マージの結末は、実行を閉じる前（running）に残す。止めた理由も一緒に持てる（#467）
    const mergeKept = record.status === "running" && record.merge !== null;
    if (
      (record.status === "stopped") !== (record.stop !== null) &&
      record.status !== "pr_created" &&
      !mergeKept
    ) {
      return {
        ok: false,
        reason: `run.json の status（${record.status}）と stop が合いません`,
      };
    }
    if (
      (record.status === "pr_created" || mergeKept) &&
      record.stop !== null &&
      record.merge?.status !== "stopped"
    ) {
      return {
        ok: false,
        reason:
          "run.json の stop があるのに、PR を作った実行の merge.status が stopped ではありません",
      };
    }
    if (record.status === "pr_created" && record.pullRequest === null) {
      return {
        ok: false,
        reason: "run.json の status が pr_created なのに pullRequest がありません",
      };
    }
    return { ok: true, value: record };
  } catch (error) {
    if (error instanceof ShapeError) return { ok: false, reason: error.message };
    throw error;
  }
}

const STOP_DECISIONS = ["block", "pass", "over_limit", "error", "observe", "unverified"] as const;
const PRE_TOOL_USE_DECISIONS = ["deny", "error", "observe"] as const;

function parseStopHookLine(value: unknown): StopHookLine {
  const o = objectAt(value, "行");
  return {
    time: timeAt(o, "time", "行"),
    sessionId: stringAt(o, "sessionId", "行"),
    decision: oneOf(o, "decision", "行", STOP_DECISIONS),
    blocks: integerAt(o, "blocks", "行", 0),
    problems: stringsAt(o, "problems", "行"),
  };
}

function parsePreToolUseHookLine(value: unknown): PreToolUseHookLine {
  const o = objectAt(value, "行");
  return {
    time: timeAt(o, "time", "行"),
    sessionId: stringAt(o, "sessionId", "行"),
    toolName: stringAt(o, "toolName", "行"),
    decision: oneOf(o, "decision", "行", PRE_TOOL_USE_DECISIONS),
    hits: arrayAt(o, "hits", "行").map((hit, i) => {
      const h = objectAt(hit, `行.hits[${i}]`);
      return {
        path: stringAt(h, "path", `行.hits[${i}]`),
        protectedBy: stringAt(h, "protectedBy", `行.hits[${i}]`),
      };
    }),
    commands: (o.commands === undefined ? [] : arrayAt(o, "commands", "行")).map((command, i) => {
      const c = objectAt(command, `行.commands[${i}]`);
      return {
        command: stringAt(c, "command", `行.commands[${i}]`),
        rule: stringAt(c, "rule", `行.commands[${i}]`),
      };
    }),
    role:
      o.role === undefined ? "worker" : oneOf(o, "role", "行", ["worker", "evaluator"] as const),
    secrets: (o.secrets === undefined ? [] : arrayAt(o, "secrets", "行")).map((secret, i) => {
      const s = objectAt(secret, `行.secrets[${i}]`);
      return {
        path: stringAt(s, "path", `行.secrets[${i}]`),
        pattern: stringAt(s, "pattern", `行.secrets[${i}]`),
      };
    }),
    problems: stringsAt(o, "problems", "行"),
  };
}

/** 実行記録のディレクトリの stop-hook.jsonl の、読める行。読まなかった理由は skipped に足す */
export function readStopHookLines(runDir: string, skipped: SkippedRecord[] = []): StopHookLine[] {
  return readLines(runDir, "", STOP_HOOK_RECORD_FILE, parseStopHookLine, skipped);
}

const SECRET_CHECK_RESULTS = ["clear", "found", "unverified"] as const;

function parseSecretCheckLine(value: unknown): SecretCheckLine {
  const o = objectAt(value, "行");
  return {
    time: timeAt(o, "time", "行"),
    role: oneOf(o, "role", "行", ["worker", "evaluator"] as const),
    toolName: stringAt(o, "toolName", "行"),
    toolUseId: stringAt(o, "toolUseId", "行"),
    checks: arrayAt(o, "checks", "行").map((check, i) => {
      const c = objectAt(check, `行.checks[${i}]`);
      return {
        path: stringAt(c, "path", `行.checks[${i}]`),
        result: oneOf(c, "result", `行.checks[${i}]`, SECRET_CHECK_RESULTS),
      };
    }),
  };
}

/** 実行記録のディレクトリの secret-checks.jsonl の、読める行（#485）。読まなかった理由は skipped に足す */
export function readSecretCheckLines(
  runDir: string,
  skipped: SkippedRecord[] = [],
): SecretCheckLine[] {
  return readLines(runDir, "", SECRET_CHECK_FILE, parseSecretCheckLine, skipped);
}

/** 読む hook の記録の上限。hook の記録は、作業役のサンドボックスの中から書ける（docs/decisions.md「#439」） */
export const HOOK_RECORDS_MAX_BYTES = 64 * 1024 * 1024;

function readLines<T>(
  dir: string,
  runId: string,
  file: string,
  parse: (value: unknown) => T,
  skipped: SkippedRecord[],
): T[] {
  // 前の版の hook は、実行記録のディレクトリのすぐ下に書いた
  const path = [join(dir, HOOK_RECORDS_DIR, file), join(dir, file)].find(
    (candidate) => lstatSync(candidate, { throwIfNoEntry: false }) !== undefined,
  );
  if (path === undefined) return [];
  if (!isPlainFileInside(dir, path)) {
    skipped.push({ runId, file, line: null, reason: "ふつうのファイルではないので読みません" });
    return [];
  }
  if (lstatSync(path).size > HOOK_RECORDS_MAX_BYTES) {
    skipped.push({
      runId,
      file,
      line: null,
      reason: `${HOOK_RECORDS_MAX_BYTES / 1024 / 1024} MiB を超えているので読みません`,
    });
    return [];
  }
  const lines: T[] = [];
  readFileSync(path, "utf8")
    .split("\n")
    .forEach((text, i) => {
      if (text.trim() === "") return;
      try {
        lines.push(parse(JSON.parse(text)));
      } catch (error) {
        if (!(error instanceof ShapeError || error instanceof SyntaxError)) throw error;
        skipped.push({ runId, file, line: i + 1, reason: error.message });
      }
    });
  return lines;
}

/**
 * 実行記録を読む。ids を省くと、置き場所の中をすべて読む。runs は開始時刻（startedAt）の順、同じなら実行 ID の順に
 * 並べる（実行 ID は秒までの時刻と乱数なので、同じ秒の実行では ID の順が実行の順にならない）。skipped は実行 ID の順。
 * run.json が無い・JSON として読めない・版が違う・形が崩れた実行と、hook の記録の崩れた行は、
 * 理由を添えて skipped に入れ、ほかは読み続ける。記録を書き換えない
 */
export function readRunRecords(runsDir: string, ids?: readonly string[]): ReadRunsResult {
  const runs: LoadedRun[] = [];
  const skipped: SkippedRecord[] = [];
  const targets =
    ids ??
    (existsSync(runsDir)
      ? readdirSync(runsDir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
          .sort()
      : []);
  for (const runId of targets) {
    const dir = join(runsDir, runId);
    const file = join(dir, RUN_RECORD_FILE);
    if (!existsSync(file)) {
      skipped.push({
        runId,
        file: RUN_RECORD_FILE,
        line: null,
        reason: existsSync(dir)
          ? "run.json がありません（hook の記録だけが残った M1 の実行か、ランナーが run.json を書く前に止まった実行）"
          : "実行記録のディレクトリがありません",
      });
      continue;
    }
    let parsed: Check<RunRecord>;
    try {
      parsed = parseRunRecord(JSON.parse(readFileSync(file, "utf8")));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      parsed = { ok: false, reason: `JSON として読めません: ${error.message}` };
    }
    if (!parsed.ok) {
      skipped.push({ runId, file: RUN_RECORD_FILE, line: null, reason: parsed.reason });
      continue;
    }
    if (parsed.value.runId !== runId) {
      skipped.push({
        runId,
        file: RUN_RECORD_FILE,
        line: null,
        reason: `run.json の runId（${parsed.value.runId}）がディレクトリの名前と違います`,
      });
      continue;
    }
    runs.push({
      dir,
      run: parsed.value,
      stopHook: readLines(dir, runId, STOP_HOOK_RECORD_FILE, parseStopHookLine, skipped),
      preToolUseHook: readLines(
        dir,
        runId,
        PRE_TOOL_USE_HOOK_RECORD_FILE,
        parsePreToolUseHookLine,
        skipped,
      ),
    });
  }
  runs.sort(
    (a, b) =>
      Date.parse(a.run.startedAt) - Date.parse(b.run.startedAt) ||
      (a.run.runId < b.run.runId ? -1 : a.run.runId > b.run.runId ? 1 : 0),
  );
  return { runs, skipped };
}

/** 費用を数える、実行の記録の項目 */
export type CostedRun = Pick<RunRecord, "attempts" | "loginRefreshes" | "reviewFindings">;

/** claude が返した費用（作業役・評価役・起動の前のログインの更新・合格の後の指摘）。返さなかった分は入らない */
export function knownCostsUsd(run: CostedRun): number[] {
  return [
    ...run.attempts.flatMap((a) => [a.worker.costUsd, a.evaluator?.costUsd]),
    ...(run.loginRefreshes ?? []).map((refresh) => refresh.costUsd),
    run.reviewFindings?.costUsd,
  ].filter((cost): cost is number => typeof cost === "number");
}

/** 1 回の実行の claude の費用の合計。claude が返さなかった分は 0 として足す */
export function totalCostUsd(run: CostedRun): number {
  return knownCostsUsd(run).reduce((sum, cost) => sum + cost, 0);
}
