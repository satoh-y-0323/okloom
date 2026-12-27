/**
 * `okloom eval`：評価セット（eval-set.ts。`.okloom/evals/<事例の ID>/`）の事例を、ベースのコミットから
 * `okloom run` と同じ流れ（作業役 → 検証ゲート ①② → 評価役 ③ → 承認判定）で解かせて採点する
 * （docs/decisions.md「M4 #116」、docs/architecture.md 10 章）。
 *
 * - 流れは run.ts の試行のループ（attemptLoop）をそのまま使い、出口（Outlet）だけを差し替える。GitHub には
 *   何も作らない（Issue・PR・ラベル・コメント・push・マージ）。Issue の題名と本文は `case.json` と `issue.md` から渡す
 * - 1 回の実行ごとに、結末が `expect` と合うか・`checks` が通るか・費用と時間と試行の回数・run.json の場所を記録する
 * - 点数は「合った回の割合」。合った回は、結末が expect と合い、checks に落ちたもの・判定できなかったものがない回。
 *   費用・時間・試行は点数に混ぜず、並べて出す。途中で止まった回（claude が動かない・ランナーの失敗）は
 *   合わなかった回に数え、件数を別に出す
 * - E2E のテストの置き場所の中のファイルが変わった試行では、評価役の理由の文がその変更に触れていない判定を数える
 *   （reason-check.ts。docs/decisions.md「M4 #151」）。合否と点数には使わない
 * - 置き場所は `<git の共通ディレクトリ>/okloom/evals/<採点 ID>/`。`result.json`（版は EVAL_RESULT_VERSION。形はこのファイルの
 *   EvalResult）と `result.md`（人が読む表）、`runs/<実行 ID>/` に実行ごとの run.json と記録（hook の記録も同じ場所）。
 *   始めに `process.json`（liveness.ts。PID・ホスト名・開始時刻）を書き、`okloom clean` が途中で止まった採点の
 *   worktree を見分けられるようにする（docs/decisions.md「M4 #148」）。`result.json` があれば終わった採点
 * - effort は既定では `okloom run` と同じく戦略セレクタが選ぶ。`--effort` で、作業役と評価役の effort を決めた値
 *   （claude の既定・low〜max）に固定して採点でき、何度も書けば値ごとに全事例を動かす。結果は、構成と effort の
 *   組み合わせごとに点数・費用・時間・試行を並べる（docs/decisions.md「M5 #169」）
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { BASE_FAILING_OK_TAG } from "./base-check.ts";
import { boundChild, boundNote } from "./bounded-child.ts";
import { Budget, bashTimeoutEnv, evaluatorTimeoutMs } from "./budget.ts";
import type { Output } from "./cli.ts";
import { withheldKeysNote, withoutCloudCredentials } from "./cloud-env.ts";
import { commitIdOf } from "./commit-view.ts";
import {
  ConfigError,
  commandTimeoutText,
  type OkloomConfig,
  packNameProblem,
  projectCommandEnv,
  type ResolvedConfig,
  readResolvedConfigAtRef,
} from "./config.ts";
import {
  caseSetDigest,
  EVAL_DIR,
  type EvalCase,
  type EvalCaseFixture,
  type EvalCheck,
  type EvalExpect,
  evalSetProblems,
  fixtureSource,
  isIncidentCase,
  readEvalSet,
} from "./eval-set.ts";
import { evaluate } from "./evaluator.ts";
import { executeCommand } from "./gate.ts";
import { describeRunningHarness, type RunningHarness } from "./harness.ts";
import {
  formatMissingField,
  type IncidentFields,
  incidentSections,
  parseIncidentBody,
} from "./incident.ts";
import { withoutCredentials } from "./investigation.ts";
import { type IssueSections, parseIssueBody } from "./issue.ts";
import { guardCommand } from "./leftover-processes.ts";
import { writeProcessMark } from "./liveness.ts";
import { type LoginRefresh, type LoginRefreshRecord, refreshLogin } from "./login-refresh.ts";
import { createOutputDecoder, systemFallbackEncoding } from "./output-encoding.ts";
import { overlayPack } from "./pack.ts";
import { mkdirPrivate } from "./private-dir.ts";
import {
  applyRemovals,
  candidateProblems,
  coversPath,
  type InstructionCandidate,
} from "./prune-candidates.ts";
import { isLink, staysInside } from "./real-path.ts";
import {
  REASON_CHECK_NOTE,
  type ReasonCheck,
  type ReasonTally,
  reasonChecksOf,
  tallyReasonChecks,
} from "./reason-check.ts";
import {
  type AttemptRecord,
  evalRunsDirOf,
  evalsDirOf,
  packRecordsOf,
  RUN_RECORD_FILE,
  RUN_RECORD_VERSION,
  type RunStatus,
  type TestQualityAttemptSummary,
  totalCostUsd,
} from "./records.ts";
import { createOutputRedactor, StreamRedactor } from "./redact.ts";
import {
  attemptLoop,
  environmentFailureReason,
  finishOf,
  judgePassed,
  newRunId,
  openWorktreeSandbox,
  type PassedResult,
  RunLog,
  repoStateDir,
} from "./run.ts";
import {
  closeLog,
  copyInside,
  LogWriteError,
  linkInside,
  makeDirInside,
  openLog,
  removeInside,
  writeInside,
} from "./safe-write.ts";
import {
  type CommandWrapper,
  deniedCounts,
  type SandboxRecord,
  type SandboxSession,
} from "./sandbox.ts";
import { cacheRootOf, removeTree } from "./sandbox-cache.ts";
import { stackNotesAtRef } from "./stack-pack.ts";
import {
  chooseStrategy,
  countStrategies,
  EFFORT_CHOICES,
  type EffortChoice,
  formatStrategy,
  type StrategyRecord,
  withFixedEffort,
} from "./strategy.ts";
import {
  type InspectionResult,
  type InspectionTally,
  tallyInspections,
} from "./trace-inspection.ts";
import {
  assertCloneSettled,
  checkedCwd,
  endWatch,
  guardWorktree,
  releaseClone,
  runGit,
  watchWorker,
  withSetupTurn,
} from "./worktree-guard.ts";
import { dropLinks } from "./worktree-links.ts";
import { removeWorktree } from "./worktree-removal.ts";

/** result.json の版。形を変えたら上げ、decisions.md に書く（3：ハーネスを、動いている CLI の場所から記録する。M4 #119） */
export const EVAL_RESULT_VERSION = 3;
export const EVAL_RESULT_FILE = "result.json";
export const EVAL_TABLE_FILE = "result.md";
/** 1 回の実行の、正解の確かめ方の記録の置き場所（実行記録のディレクトリの下） */
export const EVAL_CHECKS_DIR = "checks";
/** 1 回の実行の、ベースから最後のコミットまでの差分（実行記録のディレクトリの下） */
export const EVAL_DIFF_FILE = "diff.patch";
/** criterion を判定する評価役の出力先（実行記録のディレクトリの下） */
export const EVAL_GRADING_DIR = "grading";

/**
 * 1 回の実行の結末。solved：検証に合格した（承認判定は別に記録する）。escalated：人に回った。
 * aborted：途中で止まった（claude が環境のせいで動かない・ランナーの失敗・事例を始められない）
 */
export const EVAL_OUTCOMES = ["solved", "escalated", "aborted"] as const;
export type EvalOutcome = (typeof EVAL_OUTCOMES)[number];

/**
 * 正解の確かめ方 1 つの結果。passed・failed は判定した。skipped は判定しなかった（検証に合格しなかったので
 * criterion を判定しない・途中で止まった）。error は判定できなかった（コマンドを動かせない・評価役が判定できない）
 */
export const CHECK_STATUSES = ["passed", "failed", "skipped", "error"] as const;
export type CheckStatus = (typeof CHECK_STATUSES)[number];

export type CheckResult = {
  /** 事例の checks の添字（0 から） */
  readonly index: number;
  readonly kind: EvalCheck["kind"];
  readonly status: CheckStatus;
  /** 人が読む理由 */
  readonly detail: string;
  /** 記録のファイル（実行記録のディレクトリからの相対パス）。なければ null */
  readonly log: string | null;
};

/** 試行 1 回の、トレースの検査の結果 1 つ */
export type AttemptInspection = InspectionResult & {
  /** 何回目の試行か（1 から） */
  readonly attempt: number;
};

/** 1 回の実行の採点 */
export type EvalRunResult = {
  readonly caseId: string;
  readonly round: number;
  readonly expect: EvalExpect;
  readonly runId: string;
  /** 実行記録のディレクトリ（絶対パス） */
  readonly runDir: string;
  /** run.json（絶対パス）。事例を始められずに書けなかったら null */
  readonly runRecord: string | null;
  /** run.json の結末。書けなかったら failed */
  readonly status: Exclude<RunStatus, "running" | "pr_created">;
  readonly outcome: EvalOutcome;
  /** 結末の理由（人に回した理由・止まった理由）。合格なら null */
  readonly reason: string | null;
  readonly outcomeMatches: boolean;
  readonly checks: readonly CheckResult[];
  /** checks に failed も error もない */
  readonly checksPassed: boolean;
  /** 点数に数える：結末が expect と合い、checks に落ちたもの・判定できなかったものがない */
  readonly matched: boolean;
  /** 承認判定。検証に合格しなければ null */
  readonly approval: { readonly autoMerge: boolean; readonly rules: readonly string[] } | null;
  /** 作業役と評価役の費用（USD）。claude が返さなかった分は 0 */
  readonly costUsd: number;
  /** criterion を判定した評価役の費用（USD）。判定しなければ null */
  readonly gradingCostUsd: number | null;
  readonly durationMs: number;
  readonly attempts: number;
  /**
   * 試行ごとの、作業役と評価役のトレースの検査の結果（trace-inspection.ts。版 2 で足した項目）。合否には使わない
   */
  readonly inspections: readonly AttemptInspection[];
  /**
   * 試行ごとの、評価役の理由の文と E2E のテストの変更の照らし合わせ（reason-check.ts。M4 #151 で版 3 のまま
   * 足した項目。足す前の結果にはない）。E2E のテストが変わり、評価役が判定を返した試行だけが入る。合否には使わない
   */
  readonly reasonChecks?: readonly ReasonCheck[];
  /** 最後のコミット。worktree を作れなければ null */
  readonly headCommit: string | null;
  /**
   * この実行の構成と effort と理由（run.json の strategy。M5 #165 で版 3 のまま足した項目。足す前の結果にはない）。
   * 事例を始められずに run.json を書けなければ null
   */
  readonly strategy?: StrategyRecord | null;
  /**
   * この実行で使った `--effort` の値（M5 #169 で版 3 のまま足した項目。足す前の結果にはない）。selector なら
   * 戦略セレクタが選んだ
   */
  readonly effortChoice?: EffortChoice;
  /**
   * テストの品質の硬いルール（test-quality.ts。#347 で版 3 のまま足した項目。足す前の結果にはない）を最後に動かした
   * 試行の、テストの追加数と複雑さの増減。動かしていなければ null。合否には使わない
   */
  readonly testQuality?: EvalTestQuality | null;
  /**
   * `--remove` で外すよう渡された指示の候補のうち、この実行の事例のベースで見つかって外したものの ID（#350 で版 3 の
   * まま足した項目。`--remove` を渡さなかった採点と、足す前の結果にはない）
   */
  readonly removedInstructions?: readonly string[];
  /**
   * 採点（setup・command・criterion の評価役）のサンドボックスの記録（#383 で版 3 のまま足した項目。設定の
   * modes.sandbox が off のとき・採点する前に止まったとき・足す前の結果にはない）
   */
  readonly gradingSandbox?: SandboxRecord;
  /**
   * 採点の評価役の起動の直前に、サンドボックスの外でログインを更新した記録（login-refresh.ts。版 3 のまま足した項目。
   * enforce で効いているときだけにある）。費用は gradingCostUsd に入れる
   */
  readonly gradingLoginRefresh?: LoginRefreshRecord;
};

/**
 * 採点をどこで動かしたかの短い説明。サンドボックスの外で動かしたもの・効かなかったことを、点数を見る人に分かるようにする。
 * 記録がなければ null
 */
export function gradingSandboxLabel(record: SandboxRecord | undefined): string | null {
  if (record === undefined) return null;
  if (record.status !== "active") return `${record.mode}：効かないので外`;
  const outside = [
    ...new Set(record.commands.filter((c) => c.status === "outside").map((c) => c.stage)),
  ];
  return outside.length === 0 ? `${record.mode}：中` : `${record.mode}：${outside.join("・")} は外`;
}

/** 採点のサンドボックスの 1 行（表の実行ごとの節） */
function gradingSandboxLine(record: SandboxRecord): string {
  const label = gradingSandboxLabel(record);
  if (record.status !== "active") return `${label}（${record.reason ?? "理由の記録なし"}）`;
  const { hosts, writes } = deniedCounts(record.commands.flatMap((c) => c.denied));
  const verb = record.mode === "observe" ? "止めるはずだった" : "止めた";
  return `${label}。${verb}接続先 ${hosts.length === 0 ? "なし" : hosts.join("、")}、${verb}書き込み ${writes} 件`;
}

/** 1 回の実行の、テストの追加数と複雑さの増減（#347） */
export type EvalTestQuality = {
  readonly attempt: number;
  readonly status: TestQualityAttemptSummary["status"];
  readonly testsAdded: number;
  readonly testsRemoved: number;
  /** 測れなかったら null */
  readonly complexityDelta: number | null;
  readonly violations: number;
  /** 作業役が足した行の変異の生き残りの数・何も見つけないテストの数（ミューテーション。動かせなければ null） */
  readonly mutantsSurvived?: number | null;
  readonly uselessTests?: number | null;
  /** パラメータ化の候補のまとまりの数（確かめなければ null） */
  readonly sameShapeGroups?: number | null;
  /** 評価役がどれにも紐づかないと判定した作業役のテストの数（評価役が判定しなかった回にはない） */
  readonly unlinkedTests?: number;
};

/** 採点全体の、テストの追加数と複雑さの増減（#347）。テストの品質の段を動かした実行だけを数える */
export type EvalTestQualityTally = {
  /** テストの品質の段を動かした実行の数 */
  readonly runs: number;
  readonly testsAdded: number;
  readonly testsRemoved: number;
  /** 複雑さを測れた実行の数と、その増減の和 */
  readonly complexityMeasured: number;
  readonly complexityDelta: number;
  /** 閾値を超えた関数の数の和 */
  readonly violations: number;
  /** ミューテーションを動かせた実行の数と、生き残った変異の数の和 */
  readonly mutationMeasured?: number;
  readonly mutantsSurvived?: number;
  /** 何も見つけないテストを見分けられた実行の数と、その数の和 */
  readonly uselessMeasured?: number;
  readonly uselessTests?: number;
  /** パラメータ化を確かめた実行の数と、候補のまとまりの数の和 */
  readonly parameterizeMeasured?: number;
  readonly sameShapeGroups?: number;
  /** 評価役がテストの紐づけを判定した実行の数と、どれにも紐づかないと判定したテストの数の和 */
  readonly linksJudged?: number;
  readonly unlinkedTests?: number;
};

/** 実行ごとのテストの品質を数える（純粋な関数） */
export function tallyTestQuality(
  runs: readonly Pick<EvalRunResult, "testQuality">[],
): EvalTestQualityTally {
  const own = runs.flatMap((run) =>
    run.testQuality === undefined || run.testQuality === null ? [] : [run.testQuality],
  );
  const measured = own.filter((q) => q.complexityDelta !== null);
  const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);
  const survived = own.flatMap((q) =>
    q.mutantsSurvived === undefined || q.mutantsSurvived === null ? [] : [q.mutantsSurvived],
  );
  const useless = own.flatMap((q) =>
    q.uselessTests === undefined || q.uselessTests === null ? [] : [q.uselessTests],
  );
  const shaped = own.flatMap((q) =>
    q.sameShapeGroups === undefined || q.sameShapeGroups === null ? [] : [q.sameShapeGroups],
  );
  const unlinked = own.flatMap((q) => (q.unlinkedTests === undefined ? [] : [q.unlinkedTests]));
  return {
    linksJudged: unlinked.length,
    unlinkedTests: sum(unlinked),
    parameterizeMeasured: shaped.length,
    sameShapeGroups: sum(shaped),
    mutationMeasured: survived.length,
    mutantsSurvived: sum(survived),
    uselessMeasured: useless.length,
    uselessTests: sum(useless),
    runs: own.length,
    testsAdded: sum(own.map((q) => q.testsAdded)),
    testsRemoved: sum(own.map((q) => q.testsRemoved)),
    complexityMeasured: measured.length,
    complexityDelta: sum(measured.map((q) => q.complexityDelta as number)),
    violations: sum(own.map((q) => q.violations)),
  };
}

/** 点数（合った回の割合） */
export type EvalScore = {
  readonly matched: number;
  readonly runs: number;
  /** matched / runs。実行がなければ 0 */
  readonly rate: number;
};

export type EvalCaseSummary = EvalScore & {
  readonly id: string;
  readonly title: string;
  readonly expect: EvalExpect;
  readonly tags: readonly string[];
  /** 結末ごとの回数 */
  readonly outcomes: Readonly<Record<EvalOutcome, number>>;
  readonly costUsd: number;
  readonly durationMs: number;
  readonly attempts: number;
};

export type EvalCost = {
  /** 実行（作業役と評価役）と採点（criterion の判定）の合計 */
  readonly totalUsd: number;
  readonly runUsd: number;
  readonly gradingUsd: number;
  /** 1 回あたり（totalUsd / 回数） */
  readonly meanUsd: number;
  readonly durationMs: number;
  readonly meanDurationMs: number;
  readonly attempts: number;
  readonly meanAttempts: number;
};

/** 構成と effort の組み合わせ 1 つの、事例 1 つの点数とコスト */
export type StrategyCaseSummary = EvalScore & {
  readonly id: string;
  readonly meanCostUsd: number;
  readonly meanDurationMs: number;
  readonly meanAttempts: number;
};

/**
 * 構成と effort の組み合わせ（strategy.ts の formatStrategy の形）ごとの点数・費用・時間・試行（M5 #169）。
 * 費用は実行と criterion の判定の合計
 */
export type StrategySummary = EvalScore & {
  /** formatStrategy の形。例：「single・作業役 high（採点で固定）・評価役 high（採点で固定）」 */
  readonly strategy: string;
  readonly costUsd: number;
  readonly meanCostUsd: number;
  readonly durationMs: number;
  readonly meanDurationMs: number;
  readonly attempts: number;
  readonly meanAttempts: number;
  /** 事例ごとの内訳（この組み合わせで動いた事例だけ。事例の順） */
  readonly cases: readonly StrategyCaseSummary[];
};

/** summarizeByStrategy に渡す実行（EvalRunResult の一部） */
export type StrategyRun = Pick<
  EvalRunResult,
  "caseId" | "matched" | "costUsd" | "gradingCostUsd" | "durationMs" | "attempts" | "strategy"
>;

/**
 * 実行を構成と effort の組み合わせごとにまとめる（純粋な関数。M5 #169）。組み合わせは出てきた順、事例の内訳は
 * caseIds の順（caseIds にない事例は出てきた順で後ろに付ける）。`okloom compare` も新旧それぞれに使う
 */
export function summarizeByStrategy(
  runs: readonly StrategyRun[],
  caseIds: readonly string[] = [],
): StrategySummary[] {
  const groups = new Map<string, StrategyRun[]>();
  for (const run of runs) {
    const key = formatStrategy(run.strategy);
    groups.set(key, [...(groups.get(key) ?? []), run]);
  }
  const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);
  const costOf = (run: StrategyRun): number => run.costUsd + (run.gradingCostUsd ?? 0);
  const totals = (own: readonly StrategyRun[]) => {
    const matched = own.filter((run) => run.matched).length;
    const costUsd = sum(own.map(costOf));
    const durationMs = sum(own.map((run) => run.durationMs));
    const attempts = sum(own.map((run) => run.attempts));
    const mean = (value: number): number => (own.length === 0 ? 0 : value / own.length);
    return {
      matched,
      runs: own.length,
      rate: own.length === 0 ? 0 : matched / own.length,
      costUsd,
      meanCostUsd: mean(costUsd),
      durationMs,
      meanDurationMs: mean(durationMs),
      attempts,
      meanAttempts: mean(attempts),
    };
  };
  return [...groups].map(([strategy, own]) => {
    const ids = [
      ...caseIds.filter((id) => own.some((run) => run.caseId === id)),
      ...new Set(own.map((run) => run.caseId).filter((id) => !caseIds.includes(id))),
    ];
    return {
      strategy,
      ...totals(own),
      cases: ids.map((id): StrategyCaseSummary => {
        const t = totals(own.filter((run) => run.caseId === id));
        return {
          id,
          matched: t.matched,
          runs: t.runs,
          rate: t.rate,
          meanCostUsd: t.meanCostUsd,
          meanDurationMs: t.meanDurationMs,
          meanAttempts: t.meanAttempts,
        };
      }),
    };
  });
}

/** `--effort` の値を、回ごとに順番を入れ替えて並べる（1 回目はそのまま、2 回目は 1 つずらす…）。純粋な関数 */
export function effortOrder(choices: readonly EffortChoice[], round: number): EffortChoice[] {
  if (choices.length === 0) return [];
  const shift = (round - 1) % choices.length;
  return [...choices.slice(shift), ...choices.slice(0, shift)];
}

/** result.json の中身 */
export type EvalResult = {
  readonly version: typeof EVAL_RESULT_VERSION;
  readonly evalId: string;
  readonly repoRoot: string;
  readonly projectDir: string;
  /**
   * 採点したハーネス：動いている CLI の版とコミット、どこから動いているか、読ませたプラグイン（harness.ts の
   * describeRunningHarness。版 3 から。版 2 までは評価セットを読んだリポジトリの HEAD を書いていた）
   */
  readonly harness: RunningHarness;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  /** 1 つの事例を、`--effort` の値 1 つにつき動かした回数 */
  readonly repeat: number;
  /**
   * `--effort` の値（書いた順。M5 #169 で版 3 のまま足した項目。足す前の結果にはなく、selector だけとみなす）
   */
  readonly efforts?: readonly EffortChoice[];
  readonly score: EvalScore & {
    /** 途中で止まった回（合わなかった回に数える） */
    readonly aborted: number;
  };
  readonly cost: EvalCost;
  /** タグごとの点数（タグの順） */
  readonly byTag: Readonly<Record<string, EvalScore>>;
  /** 事例ごと（ID の順） */
  readonly cases: readonly EvalCaseSummary[];
  /**
   * トレースの検査の結果を、役と観点ごとにすべての試行で数えたもの（trace-inspection.ts の tallyInspections。
   * 版 2 で足した項目）
   */
  readonly inspections: readonly InspectionTally[];
  /**
   * 評価役の理由の文と E2E のテストの変更の照らし合わせを、すべての試行で数えたもの（reason-check.ts の
   * tallyReasonChecks。M4 #151 で版 3 のまま足した項目。足す前の結果にはない）
   */
  readonly reasonChecks?: ReasonTally;
  /**
   * 構成と effort の組み合わせごとの点数・費用・時間・試行（summarizeByStrategy。M5 #169 で版 3 のまま足した
   * 項目。足す前の結果にはない）
   */
  readonly byStrategy?: readonly StrategySummary[];
  /**
   * テストの追加数と複雑さの増減（tallyTestQuality。#347 で版 3 のまま足した項目。足す前の結果にはない）
   */
  readonly testQuality?: EvalTestQualityTally;
  /**
   * 採点した事例の組の指紋（eval-set.ts の caseSetDigest。#349 で版 3 のまま足した項目。足す前の結果と、指示を外した・組織パックを
   * 差し替えた採点にはない）
   */
  readonly caseSet?: string;
  /** 実行ごと（動かした順） */
  readonly runs: readonly EvalRunResult[];
};

const EFFORTS_TEXT = EFFORT_CHOICES.filter((c) => c !== "selector" && c !== "default").join("・");

export const EVAL_HELP = `使い方: okloom eval [オプション]

評価セット（プロジェクトの ${EVAL_DIR}/<事例の ID>/）の事例を、ベースのコミットから okloom run と
同じ流れ（作業役 → 検証ゲート ①② → 評価役 ③ → 承認判定）で解かせて採点する。GitHub には何も
作らない（Issue・PR・ラベル・push・マージ）。設定はそれぞれの事例のベースのコミットから読む。

事例ごとに、結末（solved・escalated・途中で止まった）が case.json の expect と合うか、checks
（command・unchanged は決定論、criterion は検証に合格したときに評価役が判定）が通るか、費用・時間・
試行の回数、実行記録（run.json）の場所を記録する。点数は「結末が合い、checks に落ちたものがない回」の
割合。途中で止まった回は合わなかった回に数える。

effort は既定では okloom run と同じく戦略セレクタが選ぶ（採点では過去の実行記録を使わない）。--effort で
決めた値に固定でき、構成と effort の組み合わせごとに点数・費用・時間・試行を並べる。構成は、事例を 1 つずつ
動かすのでいつも single。

E2E のテストの置き場所（設定の e2e.tests）の中のファイルが変わった試行では、評価役の理由の文（完了条件ごとの
理由・指摘・まとめ）のどれもが、そのファイルにも E2E のテストの変更にも触れていない判定を数える（決定論。
合否には使わない。「差分は ○○ だけ」のような書き方の誤りは、ほかの文で触れていれば数えないので一部しか拾えない）。

結果は git の共通ディレクトリの下の okloom/evals/<採点 ID>/ に、result.json（版 ${EVAL_RESULT_VERSION}）と
result.md（表）を書き、実行ごとの記録を runs/<実行 ID>/ に置く。

終了コード: 0 = 採点した（点数によらない）、1 = 採点できなかった（評価セットがない・使えない事例がある・
            オプションの誤り）

オプション:
  --project <dir>   リポジトリのルートからのプロジェクトのディレクトリ（既定: いまのディレクトリ）
  --case <id>       採点する事例（何度でも指定できる。既定: すべて）
  --repeat <n>      1 つの事例を動かす回数（既定: 1。--effort を複数書いたら値ごとの回数）
  --effort <値>     作業役と評価役の effort の決め方（何度でも指定できる。既定: selector）。
                    selector = okloom run と同じく戦略セレクタが選ぶ、default = --effort を渡さない
                    （claude の既定）、${EFFORTS_TEXT} = 両方をその段に固定する（設定の effort より優先）。
                    複数書くと値ごとに全事例を動かし、回ごとに値の順番を入れ替える
  --pack <名前>=<dir|none>
                    設定が重ねる組織パックを、ディレクトリ（パックの写し。source.json を含む）のものに差し替えて
                    解かせる（none ならそのパックを外す）。事例のベースのコミットの上に、差し替えたパックと設定の
                    固定を置いたコミットを作る。okloom compare --pack が使う（M7 #237）
  --remove <file>   ファイル（JSON。okloom prune が書く指示の候補の一覧）の指示を、事例のベースのコミットから外して
                    解かせる。事例のベースの上に、見つかった候補（同じパスの同じ見出しの節・同じ文の項目・ファイル・
                    スキル）を外したコミットを作る。okloom prune が使う（#350）
  --keep-worktrees  終わった実行の worktree とブランチを残す（既定: 差分を記録に残して片付ける）
  --out <dir>       result.json と result.md の写しを置くディレクトリ
  --json            表の代わりに result.json の中身を標準出力に出す
  -h, --help        この説明を表示する

環境変数:
  OKLOOM_HOME       worktree の置き場所（既定: ~/.okloom）
  OKLOOM_CLAUDE     起動する claude のパス（既定: claude）
`;

class EvalCommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EvalCommandError";
  }
}

/** 事例のディレクトリのファイルの実体。評価セットを読んだときの確かめを、写す前にもう一度する */
function sourceOf(caseDir: string, from: string): string {
  const source = fixtureSource(caseDir, from);
  if ("problem" in source) throw new Error(source.problem);
  return source.path;
}

/**
 * 事例の前準備のファイル（事例のディレクトリの files.json）を worktree に置いてコミットし、そのコミット ID を返す。なければ事例の
 * ベースのまま（docs/decisions.md「M5 #179」）。git の管理外にしない（作業役が誤ってコミットしたり、検証ゲートが
 * 未コミットに数えたりしないように）。.gitignore に当たっても置く
 */
export function prepareFixtures(evalCase: EvalCase, worktree: string, workDir: string): string {
  const files = evalCase.files ?? [];
  if (files.length === 0) return evalCase.base;
  if (evalCase.dir === undefined) throw new Error("事例のディレクトリがわかりません");
  for (const file of files) {
    copyInside(worktree, join(workDir, file.to), sourceOf(evalCase.dir, file.from));
    git(["add", "--force", "--", file.to], workDir);
  }
  git(
    [
      "-c",
      "user.name=Okloom",
      "-c",
      "user.email=okloom@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--quiet",
      "--no-verify",
      "-m",
      `okloom eval: 事例 ${evalCase.id} の前準備`,
    ],
    worktree,
  );
  return git(["rev-parse", "HEAD"], worktree);
}

/** 組織パックを差し替えて（pack.ts の overlayPack）コミットし、そのコミット ID を返す */
function applyPackOverride(
  override: PackOverride,
  evalCase: EvalCase,
  worktree: string,
  projectDir: string,
): string {
  const { entry, paths } = overlayPack({ worktree, projectDir, ...override });
  // 作業ツリーにも git にもないパス（もとからなかったパックを外した）は git add に渡さない
  const staged = paths.filter(
    (path) =>
      existsSync(join(worktree, ...path.split("/"))) ||
      git(["ls-files", "--", path], worktree) !== "",
  );
  git(["add", "--all", "--force", "--", ...staged], worktree);
  git(
    [
      "-c",
      "user.name=Okloom",
      "-c",
      "user.email=okloom@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--quiet",
      "--no-verify",
      "--allow-empty",
      "-m",
      `okloom eval: 事例 ${evalCase.id} の組織パックを ${entry ?? `${override.name} なし`} にする`,
    ],
    worktree,
  );
  return git(["rev-parse", "HEAD"], worktree);
}

/** 指示の候補を外したファイルを読む（`--remove`。#350）。候補が当たる、作業ツリーの Markdown のファイル */
function instructionFilesIn(
  worktree: string,
  candidates: readonly InstructionCandidate[],
): Map<string, string> {
  const files = new Map<string, string>();
  const listed = git(["ls-files", "-z"], worktree)
    .split("\0")
    .filter((path) => path !== "" && candidates.some((c) => coversPath(c, path)));
  for (const path of listed) {
    const file = join(worktree, ...path.split("/"));
    if (existsSync(file)) files.set(path, readFileSync(file, "utf8"));
  }
  return files;
}

/** 指示の候補を外して（`--remove`。#350）コミットし、そのコミット ID と外せた候補の ID を返す */
function applyInstructionRemovals(
  candidates: readonly InstructionCandidate[],
  evalCase: EvalCase,
  worktree: string,
): { readonly base: string; readonly applied: readonly string[] } {
  const { changes, applied } = applyRemovals(instructionFilesIn(worktree, candidates), candidates);
  for (const [path, content] of changes) {
    const file = join(worktree, ...path.split("/"));
    if (content === null) removeInside(worktree, file);
    else writeInside(worktree, file, content);
  }
  if (changes.size > 0) git(["add", "--all", "--force", "--", ...changes.keys()], worktree);
  git(
    [
      "-c",
      "user.name=Okloom",
      "-c",
      "user.email=okloom@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--quiet",
      "--no-verify",
      "--allow-empty",
      "-m",
      `okloom eval: 事例 ${evalCase.id} から指示を外す（${applied.length === 0 ? "見つからない" : applied.join("、")}）`,
    ],
    worktree,
  );
  return { base: git(["rev-parse", "HEAD"], worktree), applied };
}

/** `--remove` のファイルを読む（#350）。形が違えば例外 */
export function readRemovalFile(file: string): InstructionCandidate[] {
  const value: unknown = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  const list = (value as { candidates?: unknown } | null)?.candidates;
  if (!Array.isArray(list) || list.length === 0) {
    throw new EvalCommandError(`${file} に candidates（1 つ以上の指示の候補）がありません`);
  }
  const problems = list.flatMap((c, i) => candidateProblems(c, `candidates[${i}]`));
  if (problems.length > 0) {
    throw new EvalCommandError(`${file} の候補の形が違います: ${problems.join("、")}`);
  }
  return list as InstructionCandidate[];
}

/** 採点のときだけ置いたファイル。restore で元に戻す */
type PlacedFiles = { restore(): void };

/**
 * command の check の files（事例のディレクトリのファイル）を、結果のコミットの作業ツリーに置く（decisions.md「M6 #203」）。
 * 作業役が同じパスに書いたファイルは上書きし、restore でコミットの中身に戻す（なかったファイルは消す）。
 * 置くのも戻すのも、実体が worktree の中のパスだけにし、外なら投げる
 */
export function placeCheckFiles(
  evalCase: EvalCase,
  files: readonly EvalCaseFixture[],
  workDir: string,
  worktree: string,
): PlacedFiles {
  const inside = (path: string): void => {
    if (!staysInside(worktree, path))
      throw new Error(
        `${relative(worktree, path).split(sep).join("/")} の実体が worktree の中にありません（リンクになっています）`,
      );
  };
  /** 置き先の途中のディレクトリがリンクなら、置く前に断る（置き先そのもののリンクは、終わったら戻す） */
  const noLinkedDirs = (path: string): void => {
    const dirs = relative(worktree, dirname(path)).split(sep);
    const linked = dirs
      .map((_, i) => dirs.slice(0, i + 1))
      .find((d) => isLink(join(worktree, ...d)));
    if (linked !== undefined)
      throw new Error(
        `${relative(worktree, path).split(sep).join("/")} の途中の ${linked.join("/")} がリンクなので置きません。to を、リンクを通らないパスにしてください`,
      );
  };
  type Saved = {
    readonly path: string;
    readonly content: Buffer | null;
    readonly link: { readonly target: string; readonly type: "file" | "dir" | "junction" } | null;
  };
  const save = (path: string): Saved => {
    if (!isLink(path))
      return { path, content: existsSync(path) ? readFileSync(path) : null, link: null };
    const target = readlinkSync(path);
    const type = !statSync(path).isDirectory() ? "file" : isAbsolute(target) ? "junction" : "dir";
    return { path, content: null, link: { target, type } };
  };
  const saved: Saved[] = [];
  const restore = (): void => {
    let failure: unknown = null;
    for (const { path, content, link } of saved.reverse()) {
      try {
        inside(dirname(path));
        // 確かめのコマンドがリンクに替えていれば、リンクを外してから戻す
        if (content === null || !staysInside(worktree, path)) removeInside(worktree, path);
        if (content !== null) writeInside(worktree, path, content);
        if (link !== null) linkInside(worktree, path, link.target, link.type);
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure !== null) throw failure;
  };
  if (files.length === 0) return { restore };
  if (evalCase.dir === undefined) throw new Error("事例のディレクトリがわかりません");
  try {
    for (const file of files) {
      const to = join(workDir, file.to);
      inside(to);
      noLinkedDirs(to);
      saved.push(save(to));
      copyInside(worktree, to, sourceOf(evalCase.dir, file.from));
    }
  } catch (error) {
    try {
      restore();
    } catch (failure) {
      throw new Error(
        `${messageOf(error)}（先に置いたファイルも、元に戻せませんでした: ${messageOf(failure)}）`,
        { cause: error },
      );
    }
    throw error;
  }
  return { restore };
}

function git(args: readonly string[], cwd: string): string {
  const result = runGit(args, {
    cwd,
  });
  if (result.error !== undefined)
    throw new EvalCommandError(`git を起動できません: ${result.error.message}`);
  if (result.status !== 0) {
    throw new EvalCommandError(`git ${args.join(" ")} が失敗しました: ${result.stderr.trim()}`);
  }
  return result.stdout.trim();
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 結末が expect と合うか */
export function outcomeMatches(expect: EvalExpect, outcome: EvalOutcome): boolean {
  return expect === outcome;
}

/** run.json の結末から、採点の結末を決める */
export function outcomeOfStatus(status: EvalRunResult["status"]): EvalOutcome {
  switch (status) {
    case "passed":
      return "solved";
    case "needs_human":
      return "escalated";
    case "returned":
    case "failed":
    case "stopped":
      return "aborted";
  }
}

/** 点数に数えるか：結末が合い、checks に落ちたもの・判定できなかったものがない */
export function isMatched(
  expect: EvalExpect,
  outcome: EvalOutcome,
  checks: readonly CheckResult[],
): boolean {
  return outcomeMatches(expect, outcome) && checksPassed(checks);
}

function checksPassed(checks: readonly CheckResult[]): boolean {
  return checks.every((check) => check.status === "passed" || check.status === "skipped");
}

/** 改行を LF にそろえる（command の stdout を比べるとき） */
export function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

function scoreOf(runs: readonly EvalRunResult[]): EvalScore {
  const matched = runs.filter((run) => run.matched).length;
  return { matched, runs: runs.length, rate: runs.length === 0 ? 0 : matched / runs.length };
}

const runCost = (run: EvalRunResult): number => run.costUsd + (run.gradingCostUsd ?? 0);

/** 実行ごとの採点から、全体の点数とコストをまとめる（純粋な関数） */
export function summarizeEval(input: {
  readonly evalId: string;
  readonly repoRoot: string;
  readonly projectDir: string;
  readonly harness: EvalResult["harness"];
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly repeat: number;
  readonly efforts?: readonly EffortChoice[];
  readonly cases: readonly EvalCase[];
  readonly caseSet?: string;
  readonly runs: readonly EvalRunResult[];
}): EvalResult {
  const { runs } = input;
  const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);
  const runUsd = sum(runs.map((run) => run.costUsd));
  const gradingUsd = sum(runs.map((run) => run.gradingCostUsd ?? 0));
  const durationMs = sum(runs.map((run) => run.durationMs));
  const attempts = sum(runs.map((run) => run.attempts));
  const mean = (value: number): number => (runs.length === 0 ? 0 : value / runs.length);
  const tags = [...new Set(input.cases.flatMap((c) => c.tags))].sort();
  const byTag = Object.fromEntries(
    tags.map((tag) => {
      const ids = new Set(input.cases.filter((c) => c.tags.includes(tag)).map((c) => c.id));
      return [tag, scoreOf(runs.filter((run) => ids.has(run.caseId)))];
    }),
  );
  const cases = input.cases.map((c): EvalCaseSummary => {
    const own = runs.filter((run) => run.caseId === c.id);
    const outcomes = Object.fromEntries(
      EVAL_OUTCOMES.map((o) => [o, own.filter((run) => run.outcome === o).length]),
    ) as Record<EvalOutcome, number>;
    return {
      id: c.id,
      title: c.title,
      expect: c.expect,
      tags: c.tags,
      ...scoreOf(own),
      outcomes,
      costUsd: sum(own.map(runCost)),
      durationMs: sum(own.map((run) => run.durationMs)),
      attempts: sum(own.map((run) => run.attempts)),
    };
  });
  return {
    version: EVAL_RESULT_VERSION,
    evalId: input.evalId,
    repoRoot: input.repoRoot,
    projectDir: input.projectDir,
    harness: input.harness,
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
    durationMs: Date.parse(input.finishedAt) - Date.parse(input.startedAt),
    repeat: input.repeat,
    efforts: input.efforts ?? ["selector"],
    score: { ...scoreOf(runs), aborted: runs.filter((run) => run.outcome === "aborted").length },
    cost: {
      totalUsd: runUsd + gradingUsd,
      runUsd,
      gradingUsd,
      meanUsd: mean(runUsd + gradingUsd),
      durationMs,
      meanDurationMs: mean(durationMs),
      attempts,
      meanAttempts: mean(attempts),
    },
    byTag,
    cases,
    inspections: tallyInspections(runs.flatMap((run) => run.inspections)),
    reasonChecks: tallyReasonChecks(runs.flatMap((run) => run.reasonChecks ?? [])),
    byStrategy: summarizeByStrategy(
      runs,
      input.cases.map((c) => c.id),
    ),
    testQuality: tallyTestQuality(runs),
    ...(input.caseSet === undefined ? {} : { caseSet: input.caseSet }),
    runs,
  };
}

const HARNESS_SOURCE_LABELS: Readonly<Record<RunningHarness["source"], string>> = {
  snapshot: "コミットから取り出した固定の場所",
  checkout: "Okloom のチェックアウト",
  unknown: "場所から決められない",
};

const usd = (value: number): string => `$${value.toFixed(2)}`;
const percent = (score: EvalScore): string =>
  `${score.matched}/${score.runs}（${score.runs === 0 ? "-" : `${Math.round(score.rate * 100)}%`}）`;

function minutes(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  const m = Math.floor(seconds / 60);
  return seconds % 60 === 0 ? `${m} 分` : `${m} 分 ${seconds % 60} 秒`;
}

const cell = (text: string): string => text.replaceAll("|", "\\|").replaceAll("\n", " ");

/** 構成と effort の組み合わせごとの実行の数。例：「single・作業役 既定・評価役 既定 ×3」 */
export function formatStrategyCounts(
  strategies: readonly (StrategyRecord | null | undefined)[],
): string {
  const counts = countStrategies(strategies);
  if (counts.length === 0) return "-";
  return counts.map((c) => `${c.strategy} ×${c.runs}`).join("、");
}

/** 構成と effort の組み合わせごとの表（Markdown の行）。eval と compare で使う */
export function formatStrategySummaryLines(summaries: readonly StrategySummary[]): string[] {
  if (summaries.length === 0) return ["実行がありません"];
  return [
    "| 構成と effort | 合った | 費用 | 1 回あたりの費用 | 1 回あたりの時間 | 1 回あたりの試行 |",
    "|---|---|---:|---:|---:|---:|",
    ...summaries.map(
      (s) =>
        `| ${cell(s.strategy)} | ${percent(s)} | ${usd(s.costUsd)} | ${usd(s.meanCostUsd)} | ${minutes(s.meanDurationMs)} | ${s.meanAttempts.toFixed(1)} |`,
    ),
    "",
    "| 事例 | 構成と effort | 合った | 1 回あたりの費用 | 1 回あたりの時間 | 1 回あたりの試行 |",
    "|---|---|---|---:|---:|---:|",
    ...summaries.flatMap((s) =>
      s.cases.map(
        (c) =>
          `| ${cell(c.id)} | ${cell(s.strategy)} | ${percent(c)} | ${usd(c.meanCostUsd)} | ${minutes(c.meanDurationMs)} | ${c.meanAttempts.toFixed(1)} |`,
      ),
    ),
  ];
}

/** 人が読む表（Markdown） */
export function formatEvalTable(result: EvalResult): string {
  const { score, cost } = result;
  const efforts = result.efforts ?? ["selector"];
  const lines = [
    `# 評価セットの採点 ${result.evalId}`,
    "",
    `- プロジェクト: ${result.projectDir}（${result.repoRoot}）`,
    `- ハーネス: okloom ${result.harness.okloomVersion}、コミット ${result.harness.commit.slice(0, 12)}${result.harness.dirty ? "（コミットしていない変更あり）" : ""}（${HARNESS_SOURCE_LABELS[result.harness.source]}。プラグイン: ${result.harness.pluginDir ?? "入っているもの"}）`,
    `- effort の指定: ${efforts.join("、")}${efforts.length === 1 && efforts[0] === "selector" ? "（戦略セレクタが選ぶ）" : ""}`,
    `- 点数: ${percent(score)}。1 つの事例を${efforts.length > 1 ? " effort の値ごとに" : ""} ${result.repeat} 回動かした。途中で止まった回: ${score.aborted}`,
    `- 費用: ${usd(cost.totalUsd)}（実行 ${usd(cost.runUsd)}・criterion の判定 ${usd(cost.gradingUsd)}）、1 回あたり ${usd(cost.meanUsd)}`,
    `- 時間: ${minutes(cost.durationMs)}（1 回あたり ${minutes(cost.meanDurationMs)}）。試行: 計 ${cost.attempts} 回（1 回あたり ${cost.meanAttempts.toFixed(1)}）`,
    `- 構成と effort（実行の数）: ${formatStrategyCounts(result.runs.map((run) => run.strategy))}`,
    "",
    "## 事例ごと",
    "",
    "| 事例 | 期待 | 結末 | 合った | 費用 | 時間 | 試行 |",
    "|---|---|---|---|---|---|---|",
    ...result.cases.map((c) => {
      const outcomes = EVAL_OUTCOMES.filter((o) => c.outcomes[o] > 0)
        .map((o) => (c.runs === 1 ? o : `${o}×${c.outcomes[o]}`))
        .join("、");
      return `| ${cell(c.id)} | ${c.expect} | ${outcomes || "-"} | ${percent(c)} | ${usd(c.costUsd)} | ${minutes(c.durationMs)} | ${c.attempts} |`;
    }),
  ];
  lines.push(
    "",
    "## 構成と effort ごと",
    "",
    ...formatStrategySummaryLines(
      result.byStrategy ??
        summarizeByStrategy(
          result.runs,
          result.cases.map((c) => c.id),
        ),
    ),
  );
  const tags = Object.entries(result.byTag);
  if (tags.length > 0) {
    lines.push("", "## タグごと", "", "| タグ | 合った |", "|---|---|");
    for (const [tag, s] of tags) lines.push(`| ${cell(tag)} | ${percent(s)} |`);
  }
  if (result.inspections.length > 0) {
    lines.push(
      "",
      "## トレースの検査（試行ごと）",
      "",
      "| 役 | 観点 | 満たした | 満たさなかった | 当てはまらない |",
      "|---|---|---:|---:|---:|",
    );
    for (const t of result.inspections) {
      lines.push(`| ${t.role} | ${t.id} | ${t.pass} | ${t.fail} | ${t.notApplicable} |`);
    }
  }
  const reasonChecks = result.reasonChecks;
  if (reasonChecks !== undefined && reasonChecks.checked > 0) {
    lines.push(
      "",
      "## 評価役の理由の文と E2E のテストの変更（試行ごと）",
      "",
      `- 理由の文が E2E のテストの変更に触れていない判定: ${reasonChecks.omitted}/${reasonChecks.checked}`,
      `- 数え方: ${REASON_CHECK_NOTE}`,
    );
  }
  const quality = result.testQuality;
  if (quality !== undefined && quality.runs > 0) {
    lines.push(
      "",
      "## テストの品質（硬いルール）",
      "",
      `- テストの追加数: +${quality.testsAdded} / -${quality.testsRemoved}（段を動かした実行 ${quality.runs} 回）`,
      `- 複雑さの増減（CCN の和）: ${quality.complexityDelta >= 0 ? "+" : ""}${quality.complexityDelta}（測れた実行 ${quality.complexityMeasured} 回）。閾値を超えた関数: ${quality.violations} 個`,
    );
    if (quality.mutationMeasured !== undefined) {
      lines.push(
        `- ミューテーション: 生き残った変異 ${quality.mutantsSurvived ?? 0} 個（動かせた実行 ${quality.mutationMeasured} 回）。何も見つけないテスト ${quality.uselessTests ?? 0} 個（見分けられた実行 ${quality.uselessMeasured ?? 0} 回）`,
      );
    }
    if (quality.parameterizeMeasured !== undefined) {
      lines.push(
        `- パラメータ化の候補（同じ形のテストのまとまり）: ${quality.sameShapeGroups ?? 0} 組（確かめた実行 ${quality.parameterizeMeasured} 回）`,
      );
    }
    if (quality.linksJudged !== undefined) {
      lines.push(
        `- 何にも紐づかないテスト（評価役の判定）: ${quality.unlinkedTests ?? 0} 個（評価役が判定した実行 ${quality.linksJudged} 回）`,
      );
    }
  }
  lines.push("", "## 実行ごと", "");
  for (const run of result.runs) {
    const approval =
      run.approval === null
        ? ""
        : `、承認判定: ${run.approval.autoMerge ? "自動マージしてよい" : `人に回す（${run.approval.rules.join("、")}）`}`;
    lines.push(
      `- ${run.matched ? "合った" : "合わなかった"}: ${run.caseId}（${run.round} 回目）結末 ${run.outcome}（期待 ${run.expect}${approval}）。${usd(runCost(run))}・${minutes(run.durationMs)}・試行 ${run.attempts} 回`,
      `  - 構成と effort: ${formatStrategy(run.strategy)}`,
    );
    if (run.reason !== null) lines.push(`  - 理由: ${cell(run.reason)}`);
    if (run.gradingSandbox !== undefined) {
      lines.push(`  - 採点のサンドボックス: ${cell(gradingSandboxLine(run.gradingSandbox))}`);
    }
    if (run.testQuality !== undefined && run.testQuality !== null) {
      const q = run.testQuality;
      lines.push(
        `  - テストの品質（${q.attempt} 回目、${q.status}）: テスト +${q.testsAdded} / -${q.testsRemoved}、複雑さ ${q.complexityDelta === null ? "測れず" : `${q.complexityDelta >= 0 ? "+" : ""}${q.complexityDelta}`}、閾値を超えた関数 ${q.violations} 個${q.mutantsSurvived === undefined ? "" : `、生き残った変異 ${q.mutantsSurvived ?? "測れず"}、何も見つけないテスト ${q.uselessTests ?? "見分けられず"}`}${q.sameShapeGroups === undefined ? "" : `、パラメータ化の候補 ${q.sameShapeGroups ?? "確かめず"} 組`}${q.unlinkedTests === undefined ? "" : `、何にも紐づかないテスト ${q.unlinkedTests} 個`}`,
      );
    }
    for (const check of run.checks.filter((c) => c.status === "failed" || c.status === "error")) {
      lines.push(
        `  - checks[${check.index}]（${check.kind}）${check.status}: ${cell(check.detail)}`,
      );
    }
    for (const inspection of run.inspections.filter((i) => i.status === "fail")) {
      lines.push(
        `  - トレースの検査（${inspection.attempt} 回目の${inspection.role}）${inspection.id}: ${cell(inspection.detail)}`,
      );
    }
    for (const check of (run.reasonChecks ?? []).filter((c) => c.status === "omitted")) {
      lines.push(
        `  - 評価役の理由の文（${check.attempt} 回目）: E2E のテストの変更（${check.paths.map(cell).join("、")}）に触れていない`,
      );
    }
    lines.push(`  - 実行記録: ${run.runRecord ?? run.runDir}`);
  }
  return `${lines.join("\n")}\n`;
}

/** 正解の確かめ方を動かすもの。テストで差し替える */
type CheckContext = {
  readonly evalCase: EvalCase;
  readonly config: OkloomConfig;
  /** プロジェクトのディレクトリ（worktree の中、絶対パス） */
  readonly workDir: string;
  readonly worktree: string;
  readonly projectDir: string;
  readonly sections: IssueSections;
  readonly runDir: string;
  readonly outcome: EvalOutcome;
  /** 検証に合格したときの結果。合格しなければ null */
  readonly passed: PassedResult | null;
  readonly env: NodeJS.ProcessEnv;
  /** 解かせ始めたコミット（前準備のファイルを置いたコミットか、事例のベース） */
  readonly base: string;
  /** 採点の ID。criterion の判定の評価役の hook の記録を、採点の置き場所に書かせる（M5 #179） */
  readonly evalId: string;
  /** 採点のコマンドと評価役を包むサンドボックス（docs/decisions.md「#383」） */
  readonly sandbox: SandboxSession;
};

type CommandOutput = {
  readonly exitCode: number | null;
  /** 期待と比べる標準出力。そのまま残すと秘密が残るので、記録には redact を通したものだけを書く */
  readonly stdout: string;
  /** 記録に書く前に、秘密と渡した鍵の値を伏せる（#460） */
  readonly redact: (text: string) => string;
  readonly timedOut: boolean;
  readonly spawnError: string | null;
  /** 標準出力が途中で切れているかもしれない理由。最後まで読めていれば null */
  readonly cut: string | null;
};

/** command の確かめ方を shell で動かし、標準出力を文字列にする。標準出力と標準エラーはログに書く */
async function runCheckCommand(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  logPath: string,
  timeoutMs: number,
  sandbox: CommandWrapper | null,
): Promise<CommandOutput> {
  const wrapped = await sandbox?.wrap(command);
  try {
    return await spawnCheckCommand(
      wrapped?.command ?? command,
      command,
      cwd,
      { ...env, ...wrapped?.env },
      logPath,
      timeoutMs,
    );
  } finally {
    wrapped?.finish();
  }
}

/** runCheckCommand の本体。launched はシェルで起動する 1 行（包んだもの） */
async function spawnCheckCommand(
  launched: string,
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  logPath: string,
  timeoutMs: number,
): Promise<CommandOutput> {
  const log = openLog(logPath);
  const guard = await guardCommand(cwd);
  log.write(`$ ${command}\n`);
  // 検証ゲートのコマンドと同じく、クラウドと GitHub の認証情報とランナーの内部の変数を渡さない（#383）。採点は依存を
  // 取らないので、読み取り専用のトークンも渡さない（#418）
  const childEnv = projectCommandEnv(withoutCloudCredentials(env, { readTokens: false }), command);
  // 検証ゲートのログと同じ伏せ方。期待と比べる標準出力だけは、伏せずに返す（#460）
  const redact = createOutputRedactor(env, childEnv);
  const outLog = new StreamRedactor(redact);
  const errLog = new StreamRedactor(redact);
  let stdout = "";
  const child = guard.spawnShell(launched, { cwd, env: childEnv });
  const fallback = systemFallbackEncoding();
  const out = createOutputDecoder(fallback);
  const err = createOutputDecoder(fallback);
  const end = await boundChild(child, {
    timeoutMs,
    ...guard.bounds,
    log,
    onStdout: (chunk) => {
      const text = out.write(chunk);
      stdout += text;
      log.write(outLog.push(text));
    },
    onStderr: (chunk) => log.write(errLog.push(err.write(chunk))),
  });
  guard.release();
  const rest = out.end();
  stdout += rest;
  log.write(outLog.push(rest) + outLog.end() + errLog.push(err.end()) + errLog.end());
  const note = boundNote(end);
  if (note !== null) log.write(`\n(${note})\n`);
  log.write(`\n(終了コード ${end.exitCode})\n`);
  await closeLog(log, logPath, note);
  return {
    exitCode: end.exitCode,
    stdout,
    redact,
    timedOut: end.timedOut,
    spawnError: end.spawnError,
    cut: end.overflowed || end.held || end.lost ? note : null,
  };
}

/** 確かめ方を動かすコマンドに渡す環境変数（hook を見分ける OKLOOM_ の変数を除く） */
function checkEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([key]) =>
        !["OKLOOM_RUN_ID", "OKLOOM_EVAL_ID", "OKLOOM_BASE_COMMIT", "OKLOOM_PROJECT_DIR"].includes(
          key,
        ),
    ),
  );
}

/**
 * 事例の checks を、最後のコミットのプロジェクトのディレクトリで確かめる。criterion は検証に合格したときだけ、
 * 評価役（okloom:evaluator）を作業とは別に 1 回起動し、完了条件として判定させる。command の前に設定の setup を動かす
 */
async function runChecks(context: CheckContext): Promise<{
  checks: CheckResult[];
  gradingCostUsd: number | null;
  gradingLoginRefresh?: LoginRefreshRecord;
}> {
  const { evalCase, runDir, workDir } = context;
  const checks: (CheckResult | undefined)[] = evalCase.checks.map(() => undefined);
  const set = (result: CheckResult): void => {
    checks[result.index] = result;
  };
  const indexed = evalCase.checks.map((check, index) => ({ check, index }));
  if (context.outcome === "aborted") {
    for (const { check, index } of indexed) {
      set({
        index,
        kind: check.kind,
        status: "skipped",
        detail: "途中で止まったので確かめていない",
        log: null,
      });
    }
    return { checks: checks as CheckResult[], gradingCostUsd: null };
  }
  const checksDir = makeDirInside(runDir, EVAL_CHECKS_DIR);
  const env = checkEnv(context.env);
  const { sandbox } = context;
  /** 通らなかった確かめ方と、そのコマンドのサンドボックスの記録の位置。止めた操作の数を理由に添える */
  const denials: { index: number; entry: number }[] = [];
  const noteDenials = (index: number): void => {
    denials.push({ index, entry: sandbox.record().commands.length - 1 });
  };

  // criterion：評価役で判定する（検証に合格したときだけ）
  let gradingCostUsd: number | null = null;
  let login: LoginRefresh | null = null;
  const criteria = indexed.flatMap(({ check, index }) =>
    check.kind === "criterion" ? [{ text: check.text, index }] : [],
  );
  if (criteria.length > 0) {
    if (context.passed === null) {
      for (const { index } of criteria) {
        set({
          index,
          kind: "criterion",
          status: "skipped",
          detail: "検証に合格しなかったので判定していない",
          log: null,
        });
      }
    } else {
      const wrapper = sandbox.wrapper("evaluator", workDir);
      // 試行のループと同じく、enforce の中で起動する直前に外でログインを更新する。ログインしていなければ、評価役が
      // 判定できなかったものとして残る
      if (context.config.modes.sandbox === "enforce" && wrapper?.inside === true) {
        login = await refreshLogin({
          before: "evaluator",
          attempt: 1,
          parentDir: dirname(context.worktree),
          env: context.env,
        });
      }
      const grading = await evaluate({
        issue: { number: 0, title: evalCase.title, url: evalCase.source?.issue ?? "" },
        sections: { ...context.sections, done: criteria.map((c) => `- ${c.text}`).join("\n") },
        worktreeDir: context.worktree,
        baseRef: context.base,
        headCommit: context.passed.headCommit,
        projectDir: context.projectDir,
        gate: context.passed.gate,
        outDir: join(runDir, EVAL_GRADING_DIR),
        env: {
          ...context.env,
          ...bashTimeoutEnv(context.config, context.env),
          OKLOOM_EVAL_ID: context.evalId,
        },
        timeoutMs: evaluatorTimeoutMs(context.config),
        // 採点の評価役にも秘密らしいファイルの守りを当てる（記録はこの実行の置き場所。M5 #179）
        runId: basename(runDir),
        sandbox: wrapper,
        loginRefreshed: login !== null && login.record.status !== "skipped",
      });
      gradingCostUsd = (grading.costUsd ?? 0) + (login?.record.costUsd ?? 0);
      for (const [i, { index }] of criteria.entries()) {
        const verdict = grading.verdict?.criteria.find((v) => v.index === i + 1);
        set({
          index,
          kind: "criterion",
          status: verdict === undefined ? "error" : verdict.result === "pass" ? "passed" : "failed",
          detail:
            verdict === undefined
              ? `評価役が判定できませんでした（${grading.status}）: ${grading.reason}`
              : verdict.reason,
          log: `${EVAL_GRADING_DIR}/`,
        });
        if (verdict === undefined) noteDenials(index);
      }
    }
  }

  // unchanged：ベースから変わっていないか
  for (const { check, index } of indexed) {
    if (check.kind !== "unchanged") continue;
    try {
      const changed = git(
        ["diff", "--name-only", context.base, "HEAD", "--", ...check.paths],
        workDir,
      );
      set({
        index,
        kind: "unchanged",
        status: changed === "" ? "passed" : "failed",
        detail:
          changed === ""
            ? `変わっていない: ${check.paths.join(", ")}`
            : `ベースから変わった: ${changed.split("\n").join(", ")}`,
        log: null,
      });
    } catch (error) {
      set({ index, kind: "unchanged", status: "error", detail: messageOf(error), log: null });
    }
  }

  // command：設定の setup を動かしてから、コマンドの終了コードと標準出力を確かめる
  const commands = indexed.filter(({ check }) => check.kind === "command");
  let setupProblem: string | null = null;
  if (commands.length > 0) {
    const runSetup = async (): Promise<void> => {
      for (const [i, command] of context.config.setup.entries()) {
        const exit = await executeCommand(
          command,
          workDir,
          env,
          context.config.commandTimeoutSeconds * 1000,
          join(checksDir, `setup-${i + 1}.log`),
          systemFallbackEncoding(),
          { sandbox: sandbox.wrapper("setup", workDir) },
        );
        if (exit.exitCode !== 0) {
          setupProblem = `設定の setup（${command}）が${exit.timedOut ? commandTimeoutText(context.config.commandTimeoutSeconds) : `終了コード ${exit.exitCode ?? exit.signal} で終わりました`}`;
          for (const { index } of commands) noteDenials(index);
          break;
        }
      }
    };
    if (context.config.setup.length > 0) await withSetupTurn(workDir, "candidate", runSetup);
  }
  for (const { check, index } of commands) {
    if (check.kind !== "command") continue;
    const log = `${EVAL_CHECKS_DIR}/check-${index + 1}.log`;
    if (setupProblem !== null) {
      set({ index, kind: "command", status: "error", detail: setupProblem, log: null });
      continue;
    }
    let placed: PlacedFiles;
    try {
      placed = placeCheckFiles(evalCase, check.files ?? [], workDir, context.worktree);
    } catch (error) {
      set({
        index,
        kind: "command",
        status: "error",
        detail: `採点のときだけ置くファイルを置けません: ${messageOf(error)}`,
        log: null,
      });
      continue;
    }
    let out: Awaited<ReturnType<typeof runCheckCommand>> | null = null;
    let restoreProblem: string | null = null;
    let logProblem: string | null = null;
    try {
      out = await runCheckCommand(
        check.command,
        workDir,
        env,
        join(runDir, log),
        context.config.commandTimeoutSeconds * 1000,
        sandbox.wrapper("check", workDir),
      );
    } catch (error) {
      if (!(error instanceof LogWriteError)) throw error;
      logProblem = error.message;
    } finally {
      try {
        placed.restore();
      } catch (error) {
        restoreProblem = messageOf(error);
      }
    }
    if (restoreProblem !== null) {
      set({
        index,
        kind: "command",
        status: "error",
        detail: `採点のときだけ置いたファイルを戻せません: ${restoreProblem}`,
        log,
      });
      continue;
    }
    if (out === null) {
      // ログを書けないのは環境の失敗で、合否は決まっていない（decisions.md「#461」）
      set({ index, kind: "command", status: "error", detail: logProblem ?? "", log: null });
      continue;
    }
    if (out.spawnError !== null || out.timedOut) {
      noteDenials(index);
      set({
        index,
        kind: "command",
        status: "error",
        detail: out.timedOut
          ? `${check.command} が${commandTimeoutText(context.config.commandTimeoutSeconds)}`
          : `${check.command} を動かせません: ${out.spawnError}`,
        log,
      });
      continue;
    }
    // 途中で切れた標準出力は、期待と比べない（decisions.md「#441」）
    if (out.cut !== null && (out.exitCode === null || check.stdout !== undefined)) {
      noteDenials(index);
      set({
        index,
        kind: "command",
        status: "error",
        detail: `${check.command}: ${out.cut}`,
        log,
      });
      continue;
    }
    const problems: string[] = [];
    if (out.exitCode !== check.exitCode) {
      problems.push(`終了コードが ${out.exitCode} でした（期待 ${check.exitCode}）`);
    }
    if (
      check.stdout !== undefined &&
      normalizeNewlines(out.stdout) !== normalizeNewlines(check.stdout)
    ) {
      problems.push(
        `標準出力が違います（期待 ${JSON.stringify(check.stdout)}、実際 ${JSON.stringify(out.redact(normalizeNewlines(out.stdout)))}）`,
      );
    }
    if (problems.length > 0) noteDenials(index);
    set({
      index,
      kind: "command",
      status: problems.length === 0 ? "passed" : "failed",
      detail:
        problems.length === 0
          ? `${check.command} は期待どおり`
          : `${check.command}: ${problems.join("。")}`,
      log,
    });
  }
  await sandbox.settle();
  const record = sandbox.record();
  for (const { index, entry } of denials) {
    const check = checks[index];
    const denied = deniedCounts(record.commands[entry]?.denied ?? []);
    if (check === undefined || record.mode !== "enforce") continue;
    if (denied.hosts.length === 0 && denied.writes === 0) continue;
    checks[index] = {
      ...check,
      detail: `${check.detail}。サンドボックスの中で動かし、接続先 ${denied.hosts.length === 0 ? "なし" : denied.hosts.join("、")} と書き込み ${denied.writes} 件を止めた（中で動かないだけなら、設定の sandbox に許可を足す）`,
    };
  }
  return {
    checks: checks as CheckResult[],
    gradingCostUsd,
    ...(login === null ? {} : { gradingLoginRefresh: login.record }),
  };
}

/** 設定が重ねる組織パックの差し替え（`--pack <名前>=<dir|none>`）。dir が null ならパックを外す */
export type PackOverride = { readonly name: string; readonly dir: string | null };

type EvalContext = {
  readonly packOverride: PackOverride | undefined;
  /** 事例のベースから外す指示の候補（`--remove`。#350） */
  readonly removals: readonly InstructionCandidate[] | undefined;
  readonly evalId: string;
  readonly repoRoot: string;
  readonly projectDir: string;
  readonly runsDir: string;
  readonly stateDir: string;
  readonly keepWorktrees: boolean;
  /** 動いている Okloom の版 */
  readonly okloomVersion: string;
  readonly env: NodeJS.ProcessEnv;
  readonly output: Output;
};

/** 事例を始められなかった（設定が読めない・本文の見出しが足りない・worktree を作れない）実行 */
function abortedRun(
  evalCase: EvalCase,
  round: number,
  runId: string,
  runDir: string,
  reason: string,
): EvalRunResult {
  const checks = evalCase.checks.map(
    (check, index): CheckResult => ({
      index,
      kind: check.kind,
      status: "skipped",
      detail: "途中で止まったので確かめていない",
      log: null,
    }),
  );
  return {
    caseId: evalCase.id,
    round,
    expect: evalCase.expect,
    runId,
    runDir,
    runRecord: null,
    status: "failed",
    outcome: "aborted",
    reason,
    outcomeMatches: false,
    checks,
    checksPassed: true,
    matched: false,
    approval: null,
    costUsd: 0,
    gradingCostUsd: null,
    durationMs: 0,
    attempts: 0,
    inspections: [],
    reasonChecks: [],
    headCommit: null,
    strategy: null,
    testQuality: null,
  };
}

/** 1 つの事例を 1 回、ベースのコミットから解かせて採点する */
async function runCase(
  context: EvalContext,
  evalCase: EvalCase,
  round: number,
  effortChoice: EffortChoice,
): Promise<EvalRunResult> {
  const { repoRoot, projectDir, output } = context;
  const runId = newRunId();
  const runDir = join(context.runsDir, runId);
  mkdirPrivate(runDir);
  output.stdout(
    `事例 ${evalCase.id}（${round} 回目${effortChoice === "selector" ? "" : `、effort ${effortChoice}`}）を始めます（実行 ID ${runId}）\n`,
  );
  const aborted = (reason: string): EvalRunResult => ({
    ...abortedRun(evalCase, round, runId, runDir, reason),
    effortChoice,
  });

  let resolvedConfig: ResolvedConfig;
  try {
    resolvedConfig = readResolvedConfigAtRef({ repoDir: repoRoot, ref: evalCase.base, projectDir });
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return aborted(`ベースのコミットの設定を読めません: ${error.message}`);
  }
  // 障害の事例（tags に incident。decisions.md「M6 #203」）は、issue.md を障害の報告の項目で読み、`okloom run` の障害の
  // Issue と同じ流れ（作業役への節・評価役の incident・ゲートの再現テストの段）で解かせる。調査キットは動かさない
  let sections: IssueSections;
  let incident: IncidentFields | null = null;
  if (isIncidentCase(evalCase)) {
    const report = parseIncidentBody(evalCase.body);
    if (report.missing.length > 0) {
      return aborted(
        `障害の事例の issue.md に、次の項目がないか中身が空です: ${report.missing.map(formatMissingField).join("、")}`,
      );
    }
    incident = report.fields;
    sections = incidentSections(report.fields);
  } else {
    const parsed = parseIssueBody(evalCase.body);
    if (!parsed.ok) {
      return aborted(`issue.md に次の見出しがないか、中身が空です: ${parsed.missing.join("、")}`);
    }
    sections = parsed.sections;
  }
  const worktree = join(context.stateDir, "worktrees", runId);
  const branch = `okloom/eval-${evalCase.id}-${runId}`;
  try {
    mkdirPrivate(join(context.stateDir, "worktrees"));
    git(["worktree", "add", "--quiet", "-b", branch, worktree, evalCase.base], repoRoot);
    guardWorktree(worktree);
  } catch (error) {
    return aborted(`worktree を作れません: ${messageOf(error)}`);
  }
  const workDir = projectDir === "." ? worktree : join(worktree, projectDir);
  // 前準備のファイルを置いたコミット（なければ事例のベース）。ここから解かせ、差分もここから見る（M5 #179）
  let base: string;
  try {
    base = prepareFixtures(evalCase, worktree, workDir);
  } catch (error) {
    return aborted(`事例の前準備のファイルを置けません: ${messageOf(error)}`);
  }
  // 組織パックの差し替え（okloom compare --pack。M7 #237）は、前準備の上に差し替えたコミットを作って、そこから解かせる
  if (context.packOverride !== undefined) {
    try {
      base = applyPackOverride(context.packOverride, evalCase, worktree, projectDir);
      resolvedConfig = readResolvedConfigAtRef({
        repoDir: checkedCwd(worktree),
        ref: base,
        projectDir,
      });
    } catch (error) {
      return aborted(
        `組織パック ${context.packOverride.name} を差し替えられません: ${messageOf(error)}`,
      );
    }
  }
  // 指示の候補を外す（okloom prune。#350）。前準備とパックの差し替えの上に、外したコミットを作って、そこから解かせる
  let removedInstructions: readonly string[] | undefined;
  if (context.removals !== undefined) {
    try {
      const removed = applyInstructionRemovals(context.removals, evalCase, worktree);
      base = removed.base;
      removedInstructions = removed.applied;
      resolvedConfig = readResolvedConfigAtRef({
        repoDir: checkedCwd(worktree),
        ref: base,
        projectDir,
      });
    } catch (error) {
      return aborted(`指示を外せません: ${messageOf(error)}`);
    }
  }
  const config: OkloomConfig = resolvedConfig.config;
  for (const warning of resolvedConfig.warnings) output.stderr(`okloom eval: 警告: ${warning}\n`);
  const stackNotes = stackNotesAtRef({
    repoDir: repoRoot,
    ref: evalCase.base,
    projectDir,
    now: new Date(),
  });
  const issue = { number: 0, title: evalCase.title, url: evalCase.source?.issue ?? "" };
  // `okloom run` と同じ選び方（docs/decisions.md「M5 #165」「M5 #167」）。事例はラベルを持たず、過去の実行記録は
  // 使わない（回ごとに判定が変わると、同じ事例の回どうしや新旧のハーネスを比べられなくなる）。`--effort` で
  // 値を決めたときは、その値に固定する（M5 #169）
  const strategy = withFixedEffort(
    chooseStrategy({
      config,
      issue: { body: evalCase.body, done: sections.done, labels: [], incident },
      history: null,
    }),
    effortChoice,
  );
  const log = new RunLog(runDir, {
    version: RUN_RECORD_VERSION,
    runId,
    repoRoot,
    projectDir,
    base: { branch: "", commit: base },
    issue,
    branch,
    worktree,
    maxFailures: config.maxFailures,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    durationMs: null,
    status: "running",
    reason: null,
    attempts: [],
    commits: [],
    pullRequest: null,
    approval: null,
    merge: null,
    budget: {
      maxCostUsd: config.budget.maxCostUsd,
      maxDurationMs: config.budget.maxMinutes * 60_000,
      exceeded: null,
    },
    modes: config.modes,
    verification: null,
    retryOf: null,
    environmentFailure: null,
    quarantined: false,
    readiness: null,
    packs: packRecordsOf(resolvedConfig.packs),
    eval: { id: context.evalId, caseId: evalCase.id, round },
    strategy,
    incident: null,
    investigation: null,
    stop: null,
  });
  const finish = finishOf(log, base, worktree);
  let passed: PassedResult | null = null;
  // hook の記録も採点の置き場所に書かせる（plugin/lib/hook-common.ts の stateDirOf）
  // 調査キットの認証情報は、採点でも作業役・ゲート・評価役に渡さない（decisions.md「M6 #202」）
  const env = {
    ...withoutCredentials(context.env, config.investigation),
    OKLOOM_EVAL_ID: context.evalId,
  };
  try {
    await attemptLoop({
      issue,
      sections,
      config,
      projectDir,
      baseCommit: base,
      branch,
      worktree,
      runDir,
      env,
      output,
      log,
      budget: new Budget(config.budget, Date.parse(log.record.startedAt)),
      stackNotes: stackNotes.section,
      strategy,
      // 事例はラベルを持たないので、障害の Issue かは tags で見分ける
      incident,
      // ベースで check が落ちていてよい事例は tags で見分ける（decisions.md「#321」）
      keepCache: true,
      noticed: { okloomVersion: context.okloomVersion },
      baseCheckSkippedBy: evalCase.tags.includes(BASE_FAILING_OK_TAG)
        ? `評価セットの事例のタグ ${BASE_FAILING_OK_TAG}`
        : null,
      // GitHub には何も出さない。結末を run.json に書くだけ
      outlet: {
        handOff: (headline) => {
          finish("needs_human", headline);
          output.stdout(`人に回る結末になりました: ${headline}\n`);
          return 1;
        },
        returnIssue: (failure) => {
          finish("returned", environmentFailureReason(failure), { environmentFailure: failure });
          output.stdout(`途中で止まりました: ${environmentFailureReason(failure)}\n`);
          return 1;
        },
        passed: async (result) => {
          passed = result;
          const judged = judgePassed({
            ...result,
            config,
            projectDir,
            log,
            runDir,
            issueLabels: [],
            issueEdit: null,
          });
          finish("passed", null);
          output.stdout(
            `検証に合格しました（承認判定：${judged.approval.autoMerge ? "自動マージしてよい" : "人に回す"}）\n`,
          );
          return 0;
        },
      },
    });
  } catch (error) {
    // ランナー自身の失敗（git など）。記録に残して次の事例に進む
    if (log.record.status === "running") finish("failed", messageOf(error));
    output.stderr(`okloom eval: 事例 ${evalCase.id} の実行が失敗しました: ${messageOf(error)}\n`);
  }
  if (log.record.status === "running") finish("failed", "結末を書かずに止まりました");
  const record = log.record;
  const status = record.status as EvalRunResult["status"];
  const outcome = outcomeOfStatus(status);

  let headCommit: string | null = null;
  let checks: CheckResult[];
  let gradingCostUsd: number | null = null;
  let gradingSandbox: SandboxRecord | undefined;
  let gradingLoginRefresh: LoginRefreshRecord | undefined;
  // 採点でも、調査キットの認証情報を setup・command・評価役に渡さない（#383）
  const gradingEnv = withoutCredentials(context.env, config.investigation);
  try {
    // 採点も、作業役のコミットのコードを動かす
    watchWorker(worktree, base);
    // 採点するのは、判定したコミット。合格しなかった実行では、最後の回に作業役が作ったもの
    const judged = passed as PassedResult | null;
    headCommit =
      judged?.headCommit ??
      record.attempts.at(-1)?.headCommit ??
      git(["rev-parse", "HEAD"], worktree);
    writeInside(runDir, EVAL_DIFF_FILE, gitRaw(["diff", "--binary", base, headCommit], worktree));
    // コミットしていない残りは確かめる前に捨てる（検証と同じく、コミットだけを見る）
    dropLinks(worktree);
    // HEAD がほかのコミットに動いていれば、そのブランチを動かさないよう、切り離してから戻す（#446）
    if (commitIdOf(worktree, "HEAD") !== headCommit) {
      git(["checkout", "--quiet", "--force", "--detach", headCommit], worktree);
    }
    git(["reset", "--hard", "--quiet", headCommit, "--"], worktree);
    git(["clean", "-fdq"], worktree);
    // 試行のループのサンドボックスはもう閉じているので、同じ設定で開き直す
    const sandbox = await openWorktreeSandbox({
      config,
      worktree,
      projectDir,
      baseCommit: base,
      env: gradingEnv,
      runDir,
      // 作業役の起動の前の setup が作った依存のキャッシュの元を引き継ぐ（#407）
      cache: "reuse",
    });
    const scope = sandbox.scope("group");
    try {
      ({ checks, gradingCostUsd, gradingLoginRefresh } = await runChecks({
        evalCase,
        config,
        workDir,
        worktree,
        projectDir,
        sections,
        runDir,
        outcome,
        passed,
        env: gradingEnv,
        base,
        evalId: context.evalId,
        sandbox: scope,
      }));
      if (
        checks.some(({ kind, status }) => kind === "command" && /^(?:failed|error)$/.test(status))
      ) {
        const note = withheldKeysNote(gradingEnv);
        if (note !== null) context.output.stderr(`okloom eval: ${note}\n`);
      }
    } finally {
      scope.release();
      const problem = await sandbox.close();
      if (problem !== null) output.stderr(`okloom: ${problem}\n`);
      if (sandbox.status !== "off" && outcome !== "aborted") gradingSandbox = sandbox.record();
    }
  } catch (error) {
    checks = evalCase.checks.map((check, index) => ({
      index,
      kind: check.kind,
      status: "error",
      detail: `確かめられませんでした: ${messageOf(error)}`,
      log: null,
    }));
  }
  endWatch(worktree);
  try {
    // 採点を始める前に止まったときの残り。ふつうは採点のサンドボックスが閉じるときに消えている
    removeTree(cacheRootOf(worktree));
  } catch {
    // 片付けられなくても結果は変えない（okloom clean が消す）
  }
  if (!context.keepWorktrees) {
    try {
      removeWorktree(repoRoot, worktree, { force: true });
      git(["branch", "-D", branch], repoRoot);
    } catch (error) {
      output.stderr(
        `okloom eval: worktree を片付けられませんでした（${worktree}）: ${messageOf(error)}\n`,
      );
    }
  }
  // 事例ごとにベースのコミットが違い、setup の書く設定も違うことがある。ここより後に、この事例のコードは動かさない
  releaseClone(repoRoot);
  const result: EvalRunResult = {
    caseId: evalCase.id,
    round,
    expect: evalCase.expect,
    runId,
    runDir,
    runRecord: join(runDir, RUN_RECORD_FILE),
    status,
    outcome,
    reason: record.reason,
    outcomeMatches: outcomeMatches(evalCase.expect, outcome),
    checks,
    checksPassed: checksPassed(checks),
    matched: isMatched(evalCase.expect, outcome, checks),
    approval:
      record.approval === null
        ? null
        : { autoMerge: record.approval.autoMerge, rules: record.approval.hits.map((h) => h.rule) },
    costUsd: totalCostUsd(record),
    gradingCostUsd,
    durationMs: record.durationMs ?? 0,
    attempts: record.attempts.length,
    inspections: record.attempts.flatMap((a) =>
      a.inspections.map((inspection) => ({ attempt: a.attempt, ...inspection })),
    ),
    reasonChecks: reasonChecksOf(runDir, record.attempts),
    headCommit,
    strategy: record.strategy,
    effortChoice,
    testQuality: evalTestQualityOf(record.attempts),
    ...(removedInstructions === undefined ? {} : { removedInstructions }),
    ...(gradingSandbox === undefined ? {} : { gradingSandbox }),
    ...(gradingLoginRefresh === undefined ? {} : { gradingLoginRefresh }),
  };
  output.stdout(
    `事例 ${evalCase.id}（${round} 回目${effortChoice === "selector" ? "" : `、effort ${effortChoice}`}）: ${result.matched ? "合った" : "合わなかった"}（結末 ${outcome}、期待 ${evalCase.expect}）\n`,
  );
  return result;
}

/** git の出力をそのまま（trim せずに）返す */
function gitRaw(args: readonly string[], cwd: string): string {
  const result = runGit(args, {
    cwd,
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new EvalCommandError(`git ${args.join(" ")} が失敗しました: ${result.stderr.trim()}`);
  }
  return result.stdout;
}

type EvalOptions = {
  readonly packOverride: PackOverride | undefined;
  readonly removals: readonly InstructionCandidate[] | undefined;
  readonly project: string | undefined;
  readonly cases: readonly string[];
  readonly repeat: number;
  readonly efforts: readonly EffortChoice[];
  readonly keepWorktrees: boolean;
  readonly out: string | undefined;
  readonly json: boolean;
};

async function execute(
  options: EvalOptions,
  output: Output,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<number> {
  const repoRoot = git(["rev-parse", "--show-toplevel"], cwd);
  // 設定の変化の記録が残っていれば、どの事例も動かせない。点数にせずに止める（docs/decisions.md「#446」）
  assertCloneSettled(repoRoot);
  const prefix = git(["rev-parse", "--show-prefix"], cwd).replace(/\/$/, "");
  const projectDir =
    (options.project ?? prefix)
      .replaceAll("\\", "/")
      .replace(/^\.\/?/, "")
      .replace(/\/+$/, "") || ".";
  const projectAbs = projectDir === "." ? repoRoot : join(repoRoot, projectDir);
  const set = readEvalSet(projectAbs);
  const problems = evalSetProblems(set);
  if (problems.length > 0) {
    throw new EvalCommandError(
      `プロジェクト ${projectDir} の評価セットを使えません:\n${problems.map((p) => `  - ${p}\n`).join("")}`,
    );
  }
  let cases = set.cases.flatMap((c) => (c.case === null ? [] : [c.case]));
  if (options.cases.length > 0) {
    const unknown = options.cases.filter((id) => !cases.some((c) => c.id === id));
    if (unknown.length > 0)
      throw new EvalCommandError(`評価セットにない事例です: ${unknown.join(", ")}`);
    cases = cases.filter((c) => options.cases.includes(c.id));
  }

  // 採点の途中で事例が書き換わっても、読んだものの指紋を残す
  const caseSet = caseSetDigest(cases);
  const evalId = newRunId();
  const evalDir = join(evalsDirOf(repoRoot), evalId);
  const runsDir = evalRunsDirOf(repoRoot, evalId);
  mkdirPrivate(runsDir);
  const started = new Date();
  writeProcessMark(evalDir, started);
  const harness = describeRunningHarness(env);
  const startedAt = started.toISOString();
  const progress: Output = options.json ? { stdout: output.stderr, stderr: output.stderr } : output;
  progress.stdout(
    `採点 ${evalId}: プロジェクト ${projectDir} の ${cases.length} 件の事例を${options.efforts.length > 1 || options.efforts[0] !== "selector" ? ` effort ${options.efforts.join("・")} で` : ""} ${options.repeat} 回ずつ動かします\n`,
  );
  const context: EvalContext = {
    packOverride: options.packOverride,
    removals: options.removals,
    evalId,
    repoRoot,
    projectDir,
    runsDir,
    stateDir: repoStateDir(env, repoRoot),
    keepWorktrees: options.keepWorktrees,
    okloomVersion: harness.okloomVersion,
    env,
    output: progress,
  };
  const runs: EvalRunResult[] = [];
  for (const evalCase of cases) {
    for (let round = 1; round <= options.repeat; round++) {
      // 値ごとの順番を回ごとに入れ替え、マシンの負荷の変化が 1 つの値にだけ偏らないようにする
      for (const choice of effortOrder(options.efforts, round)) {
        runs.push(await runCase(context, evalCase, round, choice));
      }
    }
  }
  const result = summarizeEval({
    evalId,
    repoRoot,
    projectDir,
    harness,
    startedAt,
    finishedAt: new Date().toISOString(),
    repeat: options.repeat,
    efforts: options.efforts,
    cases,
    ...(options.removals === undefined && options.packOverride === undefined ? { caseSet } : {}),
    runs,
  });
  const json = `${JSON.stringify(result, null, 2)}\n`;
  const table = formatEvalTable(result);
  writeInside(evalDir, EVAL_RESULT_FILE, json);
  writeInside(evalDir, EVAL_TABLE_FILE, table);
  if (options.out !== undefined) {
    const out = resolve(cwd, options.out);
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, EVAL_RESULT_FILE), json);
    writeFileSync(join(out, EVAL_TABLE_FILE), table);
  }
  if (options.json) {
    output.stdout(json);
  } else {
    output.stdout(`\n${table}\n結果: ${join(evalDir, EVAL_RESULT_FILE)}\n`);
  }
  return 0;
}

/** `okloom eval` の入口。終了コードを返す */
export async function evalCommand(
  args: readonly string[],
  output: Output,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): Promise<number> {
  let values: {
    project?: string;
    case?: string[];
    repeat?: string;
    effort?: string[];
    pack?: string;
    remove?: string;
    "keep-worktrees"?: boolean;
    out?: string;
    json?: boolean;
    help?: boolean;
  };
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        project: { type: "string" },
        case: { type: "string", multiple: true },
        repeat: { type: "string" },
        effort: { type: "string", multiple: true },
        pack: { type: "string" },
        remove: { type: "string" },
        "keep-worktrees": { type: "boolean" },
        out: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    output.stderr(`okloom eval: ${messageOf(error)}\n\n${EVAL_HELP}`);
    return 1;
  }
  if (values.help === true) {
    output.stdout(EVAL_HELP);
    return 0;
  }
  const repeat = values.repeat === undefined ? 1 : Number(values.repeat);
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > 100) {
    output.stderr(`okloom eval: --repeat は 1 から 100 の整数にしてください（${values.repeat}）\n`);
    return 1;
  }
  const efforts = [...new Set(values.effort ?? ["selector"])];
  const unknownEfforts = efforts.filter(
    (value) => !(EFFORT_CHOICES as readonly string[]).includes(value),
  );
  if (unknownEfforts.length > 0) {
    output.stderr(
      `okloom eval: --effort は ${EFFORT_CHOICES.join("・")} のどれかにしてください（${unknownEfforts.join(", ")}）\n`,
    );
    return 1;
  }
  let packOverride: PackOverride | undefined;
  if (values.pack !== undefined) {
    const at = values.pack.indexOf("=");
    const name = at < 0 ? "" : values.pack.slice(0, at);
    const dir = at < 0 ? "" : values.pack.slice(at + 1);
    const problem = name === "" || dir === "" ? "形" : packNameProblem(name);
    if (problem !== undefined) {
      output.stderr(
        `okloom eval: --pack は <名前>=<ディレクトリ> か <名前>=none にしてください（${values.pack}）\n`,
      );
      return 1;
    }
    packOverride = { name, dir: dir === "none" ? null : resolve(cwd, dir) };
  }
  try {
    const removals =
      values.remove === undefined ? undefined : readRemovalFile(resolve(cwd, values.remove));
    return await execute(
      {
        packOverride,
        removals,
        project: values.project,
        cases: values.case ?? [],
        repeat,
        efforts: efforts as EffortChoice[],
        keepWorktrees: values["keep-worktrees"] === true,
        out: values.out,
        json: values.json === true,
      },
      output,
      env,
      cwd,
    );
  } catch (error) {
    if (error instanceof EvalCommandError || error instanceof ConfigError) {
      output.stderr(`okloom eval: ${error.message}\n`);
      return 1;
    }
    throw error;
  }
}

/**
 * 採点の結果（result.json）を読む。後の Issue（トレース・失敗の分類・新旧の比較）から使う。
 * 確かめるのは版だけで、版が違えば例外
 */
export function readEvalResult(evalDir: string): EvalResult {
  const file = join(evalDir, EVAL_RESULT_FILE);
  if (!existsSync(file)) throw new Error(`${file} がありません`);
  const value: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (
    typeof value !== "object" ||
    value === null ||
    (value as { version?: unknown }).version !== EVAL_RESULT_VERSION
  ) {
    throw new Error(`${file} は版 ${EVAL_RESULT_VERSION} の採点の結果ではありません`);
  }
  return value as EvalResult;
}

/** 試行のうち、テストの品質の段を最後に動かしたものの要約（#347） */
function evalTestQualityOf(attempts: readonly AttemptRecord[]): EvalTestQuality | null {
  for (const attempt of [...attempts].reverse()) {
    const q = attempt.testQuality ?? null;
    if (q === null) continue;
    return {
      attempt: attempt.attempt,
      status: q.status,
      testsAdded: q.testsAdded,
      testsRemoved: q.testsRemoved,
      complexityDelta: q.complexityDelta,
      violations: q.violations,
      ...(q.mutationStatus === undefined
        ? {}
        : { mutantsSurvived: q.mutantsSurvived ?? null, uselessTests: q.uselessTests ?? null }),
      ...(q.sameShapeGroups === undefined ? {} : { sameShapeGroups: q.sameShapeGroups }),
      ...(q.unlinkedTests === undefined ? {} : { unlinkedTests: q.unlinkedTests }),
    };
  }
  return null;
}
