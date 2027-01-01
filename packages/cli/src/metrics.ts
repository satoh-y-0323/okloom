/**
 * `okloom metrics`：実行記録と置き場所（GitHub・GitLab）から、自動マージの判断の良し悪しを測る指標を出す（docs/decisions.md「M2 #61」）。
 *
 * 数えるもの（期間は実行を始めた時刻 `startedAt` で区切る）：
 * - 処理した Issue の数と結末（自動マージ・人がマージ・人に回した・人が閉じた・失敗・処理中）
 * - 1 件あたりの費用・時間・試行の回数
 * - Okloom の PR のうち、リバートされた割合（自動マージと人のマージに分けても出す）
 * - PR ができてから、マージまたは人の判断（マージ・閉じる）までの時間。判断待ちの PR は、いままでの経過
 * - check と E2E の時間（test-times.ts）。条件の同じ実行の、古い側と新しい側を比べたもの（#466）
 * - 作業役と評価役のトレースの検査（trace-inspection.ts）の結果を、役と観点ごとに試行で数えたもの（M4 #117）
 *
 * 読むもの：実行記録（records.ts の readRunRecords）、PR の経過（置き場所の口の `pullRequestTimeline`）、ベースブランチの履歴
 * （`git log`。リバートを見分ける）。数え方は `computeMetrics` が入力だけから決める（決定論。時刻も渡す）。
 * 実行記録・PR・Issue は書き換えない（ベースブランチの fetch だけ行う。`--no-fetch` で止める）。
 *
 * お試しモード（`okloom run --local`）の手元の PR（docs/decisions.md「M7 #230」「M7 #265」）は、GitHub などに聞かず
 * 手元の置き場所（local-forge.ts）で読む。ブランチが残っていれば判断待ち、記録したコミットがベースのブランチに
 * 取り込まれていれば人がマージした、ブランチが消えていれば人が閉じた、として数える。取り込んだ・捨てた時刻は、
 * Okloom がそれを初めて読んだ時刻（お試しの状態に残す）。
 * 経過を読めない PR は、理由を知らせて結末 unknown に数え、PR ごとの指標には入れない。
 *
 * リバートの見分け方（`findRevert`）：ベースブランチの履歴に、次のどれかに当たるコミットがあれば、その PR は
 * リバートされたとする。GitHub の Revert ボタンで作った PR をマージしたときも、`git revert` を直接 push した
 * ときも、ベースブランチにはこのどれかの形のコミットが残る。リバートをさらにリバートした（入れ直した）ときも、
 * リバートされたとして数える（判断が一度は間違っていたことに変わりはない）。
 * 1. 本文に `This reverts commit <sha>.`（`git revert` が書く）があり、<sha> が PR のマージのコミット
 * 2. 本文の行頭に `Reverts <owner>/<repo>#<番号>` か `Reverts #<番号>`（GitHub の Revert ボタンの PR の本文）
 * 3. 件名が `Revert "<PR のマージのコミットの件名>"` で始まる（本文を消したリバート）
 */
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { Output } from "./cli.ts";
import { MERGE_UNKNOWN_CAUSE } from "./failure-causes.ts";
import { type Forge, ForgeError, type PullRequestTimeline } from "./forge.ts";
import { mergeRequestRefOf } from "./gitlab.ts";
import { isLocalPullRequestUrl } from "./local-forge.ts";
import { openForge } from "./open-forge.ts";
import {
  RUN_STATUSES,
  type RunRecord,
  type RunStatus,
  readRunRecords,
  runsDirOf,
  totalCostUsd,
} from "./records.ts";
import { FINDING_IMPACTS, type FindingImpact, IMPACT_LABELS } from "./review-findings.ts";
import type {
  StagingCleanupStatus,
  StagingIdentityStatus,
  StagingRecordOutcome,
} from "./staging.ts";
import { leftStagingOf } from "./staging-cleanup.ts";
import { formatTestTimesTable, groupTimes, type TestTimes } from "./test-times.ts";
import { type InspectionTally, tallyInspections } from "./trace-inspection.ts";
import { runGit } from "./worktree-guard.ts";

/** JSON の出力の版。形を変えたら上げる */
export const METRICS_VERSION = 9;

/**
 * Issue の結末。期間の中の、その Issue の最後の実行で決める。
 * auto_merged：Okloom が自動マージした。human_merged：人に回した PR（または自動マージを止めた PR）を人がマージした。
 * escalated：人に回した（Issue を人に回した、または PR が開いたまま人の判断を待っている）。
 * rejected：PR を人がマージせずに閉じた。failed：ランナーが失敗した、または claude が環境のせいで動かず戻した。
 * in_progress：実行中。stopped：緊急停止（M7 #227）で PR を作る前に止め、取り込む前に戻した（再開の後の実行で決まる）。
 * unknown：PR を作ったが、PR の経過を読めなかった（M7 #265。版 3 で足した）か、マージされていても、Okloom と人の
 * どちらがマージしたか分からない（自動マージの結末が unknown。#467）
 */
export const ISSUE_OUTCOMES = [
  "auto_merged",
  "human_merged",
  "escalated",
  "rejected",
  "failed",
  "in_progress",
  "stopped",
  "unknown",
] as const;
export type IssueOutcome = (typeof ISSUE_OUTCOMES)[number];

export const OUTCOME_LABELS: Readonly<Record<IssueOutcome, string>> = {
  auto_merged: "自動マージ",
  human_merged: "人が承認してマージ",
  escalated: "人に回した（判断待ちを含む）",
  rejected: "人が閉じた（マージしない）",
  failed: "失敗",
  in_progress: "処理中",
  stopped: "緊急停止で止めた",
  unknown: "PR の経過か、マージした側が分からない",
};

/** リバートを見分けた規則（上の 1・2・3） */
export const REVERT_RULES = ["reverts_commit", "reverts_pull_request", "revert_subject"] as const;
export type RevertRule = (typeof REVERT_RULES)[number];

export type Period = {
  /** この時刻以後に始めた実行を数える。null なら制限しない */
  readonly since: Date | null;
  /** この時刻より前に始めた実行を数える。null なら制限しない */
  readonly until: Date | null;
};

/** ベースブランチの 1 コミット（古い順に渡す） */
export type BaseCommit = {
  readonly sha: string;
  /** コミットのメッセージ全体（件名と本文） */
  readonly message: string;
};

export type RevertEvidence = {
  /** リバートしたコミット */
  readonly commit: string;
  readonly rule: RevertRule;
};

export type MetricsInput = {
  readonly runs: readonly RunRecord[];
  /** Okloom の PR の経過。キーは PR の URL。経過を読めなかった PR は入れない（結末 unknown に数える） */
  readonly pullRequests: ReadonlyMap<string, PullRequestTimeline>;
  /** ベースブランチの履歴（古い順） */
  readonly commits: readonly BaseCommit[];
  readonly period: Period;
  readonly now: Date;
  /** 段の途中で止まり、片付けの残っている実行の ID（#468） */
  readonly stoppedStaging?: ReadonlySet<string>;
};

/** 数の要約。件数が 0 なら null */
export type Stats = {
  readonly count: number;
  readonly total: number | null;
  readonly mean: number | null;
  readonly median: number | null;
  readonly max: number | null;
};

export type Rate = {
  /** マージした PR の数（分母） */
  readonly merged: number;
  readonly reverted: number;
  /** reverted / merged。マージした PR がなければ null */
  readonly rate: number | null;
};

export type IssueMetrics = {
  readonly issue: number;
  readonly title: string;
  readonly url: string;
  readonly outcome: IssueOutcome;
  readonly runs: number;
  readonly attempts: number;
  readonly costUsd: number;
  /** 終わった実行の時間の合計。実行中の実行は数えない */
  readonly durationSeconds: number;
  readonly pullRequests: readonly string[];
  /**
   * 依存の脆弱性の対応の Issue（#298。版 4 で足した）なら、最後の実行のアラートと、何を何から何に上げたか。ほかは null
   */
  readonly vulnerability: VulnerabilityMetrics | null;
  /**
   * 性能の改善の Issue（#306。版 5 で足した）なら、最後の実行の最後の新旧の比較（採否・理由・目標の指標の中央値と
   * 揺れ・回数）。比べていなければ null
   */
  readonly perf: PerfMetrics | null;
  /**
   * ステージングへのデプロイの段（#311。版 6 で足した）を動かした Issue なら、最後の段の結末・身元・片付け
   * （`okloom clean --staging` のやり直しを含む）と、段で落ちた試行の数。動かしていなければ null
   */
  readonly staging: StagingMetrics | null;
};

/** ステージングへのデプロイの段の、Issue ごとの結果（run.json の staging と試行の結末） */
export type StagingMetrics = {
  /** 最後の段の結末（staging.ts の STAGING_RECORD_OUTCOMES） */
  readonly outcome: StagingRecordOutcome;
  readonly identity: StagingIdentityStatus;
  /** 最後の段の片付け。やり直して片付けたら done */
  readonly cleanup: StagingCleanupStatus;
  /** 片付けをやり直した回数 */
  readonly cleanupRetries: number;
  /** 段の片付けは落ちたが、やり直して片付けた */
  readonly cleanedByRetry: boolean;
  /** 段で落ちた試行（結末 staging_failed）の数。Issue の実行をすべて数える */
  readonly failedAttempts: number;
};

/** 性能の改善の Issue の、最後の新旧の比較（run.json の perf） */
export type PerfMetrics = {
  readonly outcome: "adopted" | "rejected";
  readonly reasons: readonly string[];
  readonly metric: string;
  readonly runs: number;
  readonly old: { readonly median: number; readonly min: number; readonly max: number };
  readonly new: { readonly median: number; readonly min: number; readonly max: number };
  readonly improvementPercent: number | null;
  readonly pValue: number;
};

/** okloom：Okloom が自動マージした。human：人がマージした・閉じた。unknown：マージした側が分からない（#467。版 7 で足した）。null：判断待ち */
/** 依存の脆弱性の対応の Issue の、アラートと上げた版（最後の実行の run.json の vulnerability） */
export type VulnerabilityMetrics = {
  readonly alert: number;
  readonly ghsaId: string;
  readonly package: string;
  readonly severity: string;
  /** ベースにあった脆弱な版。合格しなかった実行では空 */
  readonly from: readonly string[];
  /** 合格したコミットの版。合格しなかった実行では空 */
  readonly to: readonly string[];
  readonly bump: string | null;
};

export type Decider = "okloom" | "human" | "unknown";

export type PullRequestMetrics = {
  readonly url: string;
  readonly number: number;
  readonly issue: number;
  readonly runId: string;
  readonly state: PullRequestTimeline["state"];
  readonly decidedBy: Decider | null;
  readonly createdAt: string;
  /** マージ・閉じた時刻。開いていれば null */
  readonly decidedAt: string | null;
  /** 作ってから判断までの秒数。開いていれば、いま（now）までの経過 */
  readonly waitSeconds: number;
  readonly mergeCommit: string | null;
  /** マージした PR がリバートされていれば、その証拠 */
  readonly revert: RevertEvidence | null;
};

export type Metrics = {
  readonly version: typeof METRICS_VERSION;
  readonly generatedAt: string;
  readonly period: { readonly since: string | null; readonly until: string | null };
  readonly runs: {
    readonly total: number;
    readonly byStatus: Readonly<Record<IssueRunStatus, number>>;
    /** okloom retry でやり直した実行 */
    readonly retries: number;
    /** Issue を隔離した実行 */
    readonly quarantined: number;
  };
  readonly issues: {
    readonly total: number;
    readonly outcomes: Readonly<Record<IssueOutcome, number>>;
    /** 1 件あたり（Issue ごとの、期間の中の実行すべての合計） */
    readonly costUsd: Stats;
    readonly durationSeconds: Stats;
    readonly attempts: Stats;
  };
  readonly pullRequests: {
    /** 経過を読めた PR の数 */
    readonly total: number;
    /** 経過を読めなかった PR の URL（M7 #265。版 3 で足した項目） */
    readonly unreadable: readonly string[];
    readonly reverts: {
      readonly all: Rate;
      readonly okloom: Rate;
      readonly human: Rate;
    };
    /** PR ができてから判断までの秒数 */
    readonly decisionSeconds: {
      readonly okloom: Stats;
      readonly human: Stats;
      /** 判断待ち（開いている PR の、いままでの経過） */
      readonly pending: Stats;
    };
  };
  /**
   * トレースの検査の結果を、役と観点ごとに期間の中のすべての試行で数えたもの（M4 #117。版 2 で足した項目）。
   * トレースを残す前の試行は数に入らない
   */
  readonly inspections: readonly InspectionTally[];
  /** 依存の脆弱性の対応の Issue（#298。版 4 で足した）の数と結末。内訳は perIssue の vulnerability */
  readonly vulnerabilities: {
    readonly total: number;
    readonly outcomes: Readonly<Record<IssueOutcome, number>>;
  };
  /**
   * 性能の改善の Issue（#306。版 5 で足した）のうち、新旧を比べたものの数と、最後の比較の採否。内訳は perIssue の perf
   */
  readonly performance: {
    readonly total: number;
    readonly adopted: number;
    readonly rejected: number;
  };
  /**
   * ステージングへのデプロイの段（#311。版 6 で足した）を動かした Issue の数と、最後の段の合格・不合格、片付けが
   * 残っている数、やり直して片付けた数。内訳は perIssue の staging
   */
  readonly staging: {
    readonly total: number;
    readonly passed: number;
    readonly failed: number;
    readonly cleanupPending: number;
    readonly cleanedByRetry: number;
  };
  /** check と E2E の時間を、条件の同じ実行どうしで比べたもの（#466。版 8 で足した） */
  readonly testTimes: TestTimes;
  /** 合格の後の指摘（#487。版 9 で足した）を聞けた・聞けなかった実行の数と、影響ごとの指摘の数 */
  readonly reviewFindings: {
    readonly asked: number;
    readonly unavailable: number;
    readonly byImpact: Readonly<Record<FindingImpact, number>>;
    readonly dropped: number;
  };
  readonly perIssue: readonly IssueMetrics[];
  readonly perPullRequest: readonly PullRequestMetrics[];
};

// ---- 数え方（決定論） ----

export function statsOf(values: readonly number[]): Stats {
  if (values.length === 0) {
    return { count: 0, total: null, mean: null, median: null, max: null };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const total = sorted.reduce((sum, v) => sum + v, 0);
  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 1
      ? (sorted[mid] as number)
      : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
  return {
    count: sorted.length,
    total,
    mean: total / sorted.length,
    median,
    max: sorted[sorted.length - 1] as number,
  };
}

function rateOf(prs: readonly PullRequestMetrics[]): Rate {
  const merged = prs.filter((pr) => pr.state === "MERGED");
  const reverted = merged.filter((pr) => pr.revert !== null).length;
  return {
    merged: merged.length,
    reverted,
    rate: merged.length === 0 ? null : reverted / merged.length,
  };
}

export function inPeriod(startedAt: string, period: Period): boolean {
  const time = Date.parse(startedAt);
  return (
    (period.since === null || time >= period.since.getTime()) &&
    (period.until === null || time < period.until.getTime())
  );
}

/** PR の URL（`https://<host>/<owner>/<repo>/pull/<番号>`）から、リポジトリと番号を読む */
function pullRequestRef(url: string): { repo: string | null; number: number } | null {
  const match = /\/([^/]+)\/([^/]+)\/pull\/(\d+)\/?$/.exec(url);
  if (match === null) return null;
  return { repo: `${match[1]}/${match[2]}`.toLowerCase(), number: Number(match[3]) };
}

/** お試しモードの手元の PR の URL（`file:…/.okloom/outbox/<番号>.md#pr-<連番>`）の連番 */
const localPullRequestNumber = (url: string): number | null => {
  const match = isLocalPullRequestUrl(url) ? /#pr-(\d+)$/.exec(url) : null;
  return match?.[1] === undefined ? null : Number(match[1]);
};

/**
 * 表に書く PR の名前。GitHub の PR は `#<番号>`、GitLab の MR は `!<iid>`（GitLab の書き方）、手元の PR は
 * `手元 #<連番>`、読めない形は URL のまま（decisions.md「M7 #267」）
 */
export function pullRequestLabel(url: string): string {
  const local = localPullRequestNumber(url);
  if (local !== null) return `手元 #${local}`;
  const mergeRequest = mergeRequestRefOf(url);
  if (mergeRequest !== null) return `!${mergeRequest.iid}`;
  const ref = pullRequestRef(url);
  return ref === null ? url : `#${ref.number}`;
}

const subjectOf = (message: string): string => message.split("\n", 1)[0]?.trim() ?? "";

/**
 * マージした PR をリバートしたコミットを、ベースブランチの履歴（古い順）から探す。最初に当たったものを返す。
 * mergeCommit が null（マージしていない）なら探さない
 */
export function findRevert(
  pr: { readonly url: string; readonly mergeCommit: string | null },
  commits: readonly BaseCommit[],
): RevertEvidence | null {
  const { mergeCommit } = pr;
  if (mergeCommit === null) return null;
  const ref = pullRequestRef(pr.url);
  const merged = commits.find((c) => c.sha === mergeCommit);
  const mergedSubject = merged === undefined ? null : subjectOf(merged.message);
  for (const commit of commits) {
    if (commit.sha === mergeCommit) continue;
    for (const match of commit.message.matchAll(/This reverts commit ([0-9a-f]{7,40})\b/gi)) {
      const sha = (match[1] ?? "").toLowerCase();
      if (mergeCommit.toLowerCase().startsWith(sha)) {
        return { commit: commit.sha, rule: "reverts_commit" };
      }
    }
    if (ref !== null) {
      for (const match of commit.message.matchAll(/^Reverts (?:([\w.-]+\/[\w.-]+))?#(\d+)\b/gim)) {
        const repo = match[1]?.toLowerCase();
        if (Number(match[2]) === ref.number && (repo === undefined || repo === ref.repo)) {
          return { commit: commit.sha, rule: "reverts_pull_request" };
        }
      }
    }
    if (
      mergedSubject !== null &&
      subjectOf(commit.message).startsWith(`Revert "${mergedSubject}"`)
    ) {
      return { commit: commit.sha, rule: "revert_subject" };
    }
  }
  return null;
}

/**
 * `okloom run` の実行の結末。passed は評価セットの採点（`okloom eval`）の実行だけで、採点の記録は
 * 別の置き場所にあるので指標には入らない（decisions.md「M4 #116」）
 */
const ISSUE_RUN_STATUSES = RUN_STATUSES.filter(
  (s): s is Exclude<RunStatus, "passed"> => s !== "passed",
);
type IssueRunStatus = (typeof ISSUE_RUN_STATUSES)[number];

/**
 * 実行の結末と PR の経過から、Issue の結末を決める（Issue の最後の実行を渡す）。cause は実行の失敗の原因の id で、
 * 自動マージされたかが分からない実行を見分ける
 */
export function outcomeOf(
  run: Pick<RunRecord, "runId" | "status" | "pullRequest"> & {
    readonly mergedByOkloom: boolean;
    readonly cause: string | null;
  },
  pullRequests: ReadonlyMap<string, PullRequestTimeline>,
): IssueOutcome {
  switch (run.status) {
    case "running":
      return "in_progress";
    case "failed":
    case "returned":
      return "failed";
    case "needs_human":
      return "escalated";
    case "stopped":
      return "stopped";
    case "pr_created": {
      const pr = run.pullRequest === null ? undefined : pullRequests.get(run.pullRequest);
      if (pr === undefined) return "unknown";
      if (pr.state === "MERGED") {
        if (run.cause === MERGE_UNKNOWN_CAUSE) return "unknown";
        return run.mergedByOkloom ? "auto_merged" : "human_merged";
      }
      return pr.state === "CLOSED" ? "rejected" : "escalated";
    }
    case "passed":
      throw new Error(`採点の実行は指標に数えません（${run.runId}）`);
  }
}

/** Okloom の自動マージがマージした（merge.ts がマージのコミットを残した） */
const mergedByOkloom = (run: RunRecord): boolean => (run.merge?.mergeCommit ?? null) !== null;

/** 自動マージされたかが分からない（#467） */
const mergeUnknown = (run: RunRecord): boolean => run.merge?.status === "unknown";

const secondsBetween = (from: string, to: string | Date): number =>
  Math.max(
    0,
    Math.round(((to instanceof Date ? to.getTime() : Date.parse(to)) - Date.parse(from)) / 1000),
  );

/** 指標を数える。runs は期間で絞る前のものでよい（ここで絞る） */
/** 実行記録の依存の脆弱性の対応（#298）を指標の形にする。ほかの実行は null */
function vulnerabilityMetricsOf(run: RunRecord): VulnerabilityMetrics | null {
  const v = run.vulnerability ?? null;
  if (v === null) return null;
  return {
    alert: v.alert,
    ghsaId: v.ghsaId,
    package: v.package,
    severity: v.severity,
    from: v.update?.from ?? [],
    to: v.update?.to ?? [],
    bump: v.update?.bump ?? null,
  };
}

/** 実行記録の性能の比較（#306）を指標の形にする。比べていなければ null */
function perfMetricsOf(run: RunRecord): PerfMetrics | null {
  const p = run.perf ?? null;
  if (p === null) return null;
  const target = p.metrics.find((m) => m.metric === p.target.metric);
  if (target === undefined) return null;
  const pick = (s: { median: number; min: number; max: number }) => ({
    median: s.median,
    min: s.min,
    max: s.max,
  });
  return {
    outcome: p.outcome,
    reasons: p.reasons,
    metric: p.target.metric,
    runs: p.runs,
    old: pick(target.old),
    new: pick(target.new),
    improvementPercent: p.target.improvementPercent,
    pValue: p.target.pValue,
  };
}

function findingsTallyOf(runs: readonly RunRecord[]): Metrics["reviewFindings"] {
  const records = runs.flatMap((run) => run.reviewFindings ?? []);
  const findings = records.flatMap((record) => record.findings);
  const count = (impact: FindingImpact): number =>
    findings.filter((finding) => finding.impact === impact).length;
  return {
    asked: records.filter((record) => record.status === "asked").length,
    unavailable: records.filter((record) => record.status === "unavailable").length,
    byImpact: {
      guard: count("guard"),
      data_loss: count("data_loss"),
      irreversible: count("irreversible"),
      other: count("other"),
    },
    dropped: records.reduce((sum, record) => sum + record.dropped, 0),
  };
}

/**
 * ステージングの段の途中の記録のまま、終わっていない実行か（動いているか、止まったか）。片付けをやり直した実行は、
 * そのときに止まったと確かめてあるので除く
 */
const isMidStaging = (run: RunRecord): boolean =>
  run.status === "running" &&
  run.staging?.outcome === "interrupted" &&
  (run.staging.cleanup.retries ?? []).length === 0;

/** Issue の実行記録からステージングの段の結果を数える。段を動かしていなければ null */
function stagingMetricsOf(
  issueRuns: readonly RunRecord[],
  stopped: ReadonlySet<string>,
): StagingMetrics | null {
  // 段の途中の記録（interrupted）は、実行が止まったと確かめられたときだけ結果に数える（#468）
  const lastStaged = issueRuns.findLast(
    (run) =>
      run.staging !== undefined &&
      run.staging !== null &&
      (!isMidStaging(run) || stopped.has(run.runId)),
  );
  const staging = lastStaged?.staging ?? null;
  if (staging === null) return null;
  const retries = staging.cleanup.retries ?? [];
  return {
    outcome: staging.outcome,
    identity: staging.identity,
    cleanup: staging.cleanup.status,
    cleanupRetries: retries.length,
    cleanedByRetry: retries.some((retry) => retry.status === "done"),
    failedAttempts: issueRuns.reduce(
      (sum, run) =>
        sum + run.attempts.filter((attempt) => attempt.outcome === "staging_failed").length,
      0,
    ),
  };
}

export function computeMetrics(input: MetricsInput): Metrics {
  const runs = input.runs
    .filter((run) => run.eval === null && inPeriod(run.startedAt, input.period))
    .sort(
      (a, b) =>
        Date.parse(a.startedAt) - Date.parse(b.startedAt) ||
        (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0),
    );

  const byStatus = Object.fromEntries(ISSUE_RUN_STATUSES.map((s) => [s, 0])) as Record<
    IssueRunStatus,
    number
  >;
  for (const run of runs) if (run.status !== "passed") byStatus[run.status] += 1;

  // Issue ごと（URL で分ける。同じリポジトリのほかのプロジェクトの Issue も番号は共通）
  const byIssue = new Map<string, RunRecord[]>();
  for (const run of runs) {
    byIssue.set(run.issue.url, [...(byIssue.get(run.issue.url) ?? []), run]);
  }
  const perIssue: IssueMetrics[] = [...byIssue.values()].map((issueRuns) => {
    const last = issueRuns[issueRuns.length - 1] as RunRecord;
    return {
      issue: last.issue.number,
      title: last.issue.title,
      url: last.issue.url,
      outcome: outcomeOf(
        {
          ...last,
          mergedByOkloom: mergedByOkloom(last),
          cause: mergeUnknown(last) ? MERGE_UNKNOWN_CAUSE : null,
        },
        input.pullRequests,
      ),
      runs: issueRuns.length,
      attempts: issueRuns.reduce((sum, r) => sum + r.attempts.length, 0),
      costUsd: issueRuns.reduce((sum, r) => sum + totalCostUsd(r), 0),
      durationSeconds: Math.round(
        issueRuns.reduce((sum, r) => sum + (r.durationMs ?? 0), 0) / 1000,
      ),
      pullRequests: issueRuns.flatMap((r) => (r.pullRequest === null ? [] : [r.pullRequest])),
      vulnerability: vulnerabilityMetricsOf(last),
      perf: perfMetricsOf(last),
      staging: stagingMetricsOf(issueRuns, input.stoppedStaging ?? new Set()),
    };
  });
  perIssue.sort((a, b) => a.issue - b.issue || (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));

  const outcomes = Object.fromEntries(ISSUE_OUTCOMES.map((o) => [o, 0])) as Record<
    IssueOutcome,
    number
  >;
  for (const issue of perIssue) outcomes[issue.outcome] += 1;
  const vulnerabilityOutcomes = Object.fromEntries(ISSUE_OUTCOMES.map((o) => [o, 0])) as Record<
    IssueOutcome,
    number
  >;
  for (const issue of perIssue) {
    if (issue.vulnerability !== null) vulnerabilityOutcomes[issue.outcome] += 1;
  }

  // PR ごと（同じ PR を指す実行が複数あれば、最後の実行で数える）
  const prRuns = new Map<string, RunRecord>();
  for (const run of runs) if (run.pullRequest !== null) prRuns.set(run.pullRequest, run);
  const unreadable = [...prRuns.keys()].filter((url) => !input.pullRequests.has(url)).sort();
  const perPullRequest: PullRequestMetrics[] = [...prRuns.entries()].flatMap(([url, run]) => {
    const pr = input.pullRequests.get(url);
    if (pr === undefined) return [];
    const decidedAt =
      pr.state === "MERGED" ? pr.mergedAt : pr.state === "CLOSED" ? pr.closedAt : null;
    const decidedBy: Decider | null =
      pr.state === "OPEN"
        ? null
        : pr.state === "MERGED" && mergeUnknown(run)
          ? "unknown"
          : pr.state === "MERGED" && mergedByOkloom(run)
            ? "okloom"
            : "human";
    const mergeCommit =
      pr.state === "MERGED" ? (pr.mergeCommit ?? run.merge?.mergeCommit ?? null) : null;
    return {
      url,
      number: pr.number,
      issue: run.issue.number,
      runId: run.runId,
      state: pr.state,
      decidedBy,
      createdAt: pr.createdAt,
      decidedAt,
      waitSeconds: secondsBetween(pr.createdAt, decidedAt ?? input.now),
      mergeCommit,
      revert: findRevert({ url, mergeCommit }, input.commits),
    } satisfies PullRequestMetrics;
  });
  perPullRequest.sort((a, b) => a.number - b.number || (a.url < b.url ? -1 : 1));

  const waits = (filter: (pr: PullRequestMetrics) => boolean): Stats =>
    statsOf(perPullRequest.filter(filter).map((pr) => pr.waitSeconds));

  return {
    version: METRICS_VERSION,
    generatedAt: input.now.toISOString(),
    period: {
      since: input.period.since?.toISOString() ?? null,
      until: input.period.until?.toISOString() ?? null,
    },
    runs: {
      total: runs.length,
      byStatus,
      retries: runs.filter((r) => r.retryOf !== null).length,
      quarantined: runs.filter((r) => r.quarantined).length,
    },
    issues: {
      total: perIssue.length,
      outcomes,
      costUsd: statsOf(perIssue.map((i) => i.costUsd)),
      durationSeconds: statsOf(perIssue.map((i) => i.durationSeconds)),
      attempts: statsOf(perIssue.map((i) => i.attempts)),
    },
    pullRequests: {
      total: perPullRequest.length,
      unreadable,
      reverts: {
        all: rateOf(perPullRequest),
        okloom: rateOf(perPullRequest.filter((pr) => pr.decidedBy === "okloom")),
        human: rateOf(perPullRequest.filter((pr) => pr.decidedBy === "human")),
      },
      decisionSeconds: {
        okloom: waits((pr) => pr.decidedBy === "okloom"),
        human: waits((pr) => pr.decidedBy === "human"),
        pending: waits((pr) => pr.decidedBy === null),
      },
    },
    inspections: tallyInspections(
      runs.flatMap((run) => run.attempts.flatMap((attempt) => attempt.inspections)),
    ),
    vulnerabilities: {
      total: perIssue.filter((issue) => issue.vulnerability !== null).length,
      outcomes: vulnerabilityOutcomes,
    },
    performance: {
      total: perIssue.filter((issue) => issue.perf !== null).length,
      adopted: perIssue.filter((issue) => issue.perf?.outcome === "adopted").length,
      rejected: perIssue.filter((issue) => issue.perf?.outcome === "rejected").length,
    },
    staging: {
      total: perIssue.filter((issue) => issue.staging !== null).length,
      passed: perIssue.filter((issue) => issue.staging?.outcome === "passed").length,
      failed: perIssue.filter(
        (issue) => issue.staging !== null && issue.staging.outcome !== "passed",
      ).length,
      cleanupPending: perIssue.filter(
        (issue) => issue.staging?.cleanup === "failed" || issue.staging?.cleanup === "pending",
      ).length,
      cleanedByRetry: perIssue.filter((issue) => issue.staging?.cleanedByRetry === true).length,
    },
    testTimes: groupTimes(runs),
    reviewFindings: findingsTallyOf(runs),
    perIssue,
    perPullRequest,
  };
}

// ---- 表（人が読む。Markdown の表） ----

const STAGING_OUTCOME_LABELS: Readonly<Record<StagingRecordOutcome, string>> = {
  passed: "合格",
  denied: "production.deny に当たった",
  identity_failed: "身元が合わない",
  deploy_failed: "デプロイが落ちた",
  verify_failed: "確かめが落ちた",
  budget_exceeded: "上限",
  interrupted: "途中で止まった",
};
const STAGING_IDENTITY_LABELS: Readonly<Record<StagingIdentityStatus, string>> = {
  matched: "合った",
  mismatched: "合わない",
  failed: "落ちた",
  missing_credentials: "別名がない",
  not_run: "動かさず",
};
const STAGING_CLEANUP_LABELS: Readonly<Record<StagingCleanupStatus, string>> = {
  done: "済み",
  failed: "残っている",
  not_needed: "不要",
  pending: "残っている",
};

const usd = (value: number | null): string => (value === null ? "-" : `$${value.toFixed(2)}`);
const count = (value: number | null): string =>
  value === null ? "-" : Number.isInteger(value) ? String(value) : value.toFixed(1);

/** 秒を「1 時間 5 分」「42 秒」のように書く */
export function formatDuration(seconds: number | null): string {
  if (seconds === null) return "-";
  const s = Math.round(seconds);
  if (s < 60) return `${s} 秒`;
  const minutes = Math.floor(s / 60);
  if (minutes < 60) return `${minutes} 分 ${s % 60} 秒`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 時間 ${minutes % 60} 分`;
  return `${Math.floor(hours / 24)} 日 ${hours % 24} 時間`;
}

const rateText = ({ merged, reverted, rate }: Rate): string =>
  rate === null
    ? "-（マージした PR なし）"
    : `${(rate * 100).toFixed(1)}%（${reverted}/${merged}）`;

function statsRow(label: string, stats: Stats, format: (v: number | null) => string): string {
  return `| ${label} | ${stats.count} | ${format(stats.mean)} | ${format(stats.median)} | ${format(stats.max)} | ${format(stats.total)} |`;
}

const RULE_LABELS: Readonly<Record<RevertRule, string>> = {
  reverts_commit: "This reverts commit",
  reverts_pull_request: "Reverts #番号",
  revert_subject: 'Revert "件名"',
};

export function formatMetricsTable(m: Metrics): string {
  const lines: string[] = [];
  const period = `${m.period.since ?? "はじめ"} 〜 ${m.period.until ?? "いま"}`;
  lines.push(`# Okloom の指標（実行の開始: ${period}）`, "");
  lines.push(
    `実行 ${m.runs.total} 回（${ISSUE_RUN_STATUSES.map((s) => `${s} ${m.runs.byStatus[s]}`).join("、")}。` +
      `やり直し ${m.runs.retries}、隔離 ${m.runs.quarantined}）`,
    "",
  );
  lines.push(`## 処理した Issue（${m.issues.total} 件）`, "", "| 結末 | 件数 |", "|---|---:|");
  for (const outcome of ISSUE_OUTCOMES) {
    lines.push(`| ${OUTCOME_LABELS[outcome]} | ${m.issues.outcomes[outcome]} |`);
  }
  lines.push(
    "",
    "## 1 件あたり",
    "",
    "| | 件数 | 平均 | 中央値 | 最大 | 合計 |",
    "|---|---:|---:|---:|---:|---:|",
  );
  lines.push(statsRow("費用", m.issues.costUsd, usd));
  lines.push(statsRow("時間", m.issues.durationSeconds, formatDuration));
  lines.push(statsRow("試行の回数", m.issues.attempts, count));
  const { reverts, decisionSeconds } = m.pullRequests;
  lines.push(
    "",
    `## リバート率（Okloom の PR ${m.pullRequests.total} 件）`,
    "",
    "| マージした人 | リバート率 |",
    "|---|---:|",
  );
  lines.push(`| すべて | ${rateText(reverts.all)} |`);
  lines.push(`| Okloom（自動マージ） | ${rateText(reverts.okloom)} |`);
  lines.push(`| 人 | ${rateText(reverts.human)} |`);
  if (m.pullRequests.unreadable.length > 0) {
    lines.push(
      "",
      `経過を読めなかった PR（${m.pullRequests.unreadable.length} 件。リバート率と判断までの時間に数えていません）:`,
      "",
    );
    for (const url of m.pullRequests.unreadable) lines.push(`- ${url}`);
  }
  const reverted = m.perPullRequest.filter((pr) => pr.revert !== null);
  if (reverted.length > 0) {
    lines.push("", "リバートされた PR:", "");
    for (const pr of reverted) {
      lines.push(
        `- ${pullRequestLabel(pr.url)}（Issue #${pr.issue}）: ${pr.revert?.commit.slice(0, 12)}（${RULE_LABELS[pr.revert?.rule ?? "reverts_commit"]}）`,
      );
    }
  }
  lines.push(
    "",
    "## PR ができてから判断まで",
    "",
    "| 判断 | 件数 | 平均 | 中央値 | 最大 | 合計 |",
    "|---|---:|---:|---:|---:|---:|",
  );
  lines.push(statsRow("Okloom が自動マージ", decisionSeconds.okloom, formatDuration));
  lines.push(statsRow("人がマージ・閉じた", decisionSeconds.human, formatDuration));
  lines.push(statsRow("判断待ち（いままでの経過）", decisionSeconds.pending, formatDuration));
  if (m.inspections.length > 0) {
    lines.push(
      "",
      "## トレースの検査（試行ごと）",
      "",
      "| 役 | 観点 | 満たした | 満たさなかった | 当てはまらない |",
      "|---|---|---:|---:|---:|",
    );
    for (const t of m.inspections) {
      lines.push(`| ${t.role} | ${t.id} | ${t.pass} | ${t.fail} | ${t.notApplicable} |`);
    }
  }
  if (m.vulnerabilities.total > 0) {
    lines.push(
      "",
      `## 依存の脆弱性の対応（${m.vulnerabilities.total} 件）`,
      "",
      "| 結末 | 件数 |",
      "|---|---:|",
    );
    for (const outcome of ISSUE_OUTCOMES) {
      lines.push(`| ${OUTCOME_LABELS[outcome]} | ${m.vulnerabilities.outcomes[outcome]} |`);
    }
    lines.push(
      "",
      "| Issue | アラート | パッケージ | 重大度 | 上げた版 | 上げ幅 | 結末 |",
      "|---:|---|---|---|---|---|---|",
    );
    for (const issue of m.perIssue) {
      const v = issue.vulnerability;
      if (v === null) continue;
      const versions =
        v.from.length === 0 && v.to.length === 0
          ? "-"
          : `${v.from.join("・") || "-"} → ${v.to.join("・") || "（なし）"}`;
      lines.push(
        `| #${issue.issue} | #${v.alert}（${v.ghsaId}） | ${v.package} | ${v.severity} | ${versions} | ${v.bump ?? "-"} | ${OUTCOME_LABELS[issue.outcome]} |`,
      );
    }
  }
  if (m.performance.total > 0) {
    lines.push(
      "",
      `## 性能の改善（${m.performance.total} 件。採用 ${m.performance.adopted}・却下 ${m.performance.rejected}）`,
      "",
      "| Issue | 採否 | 目標の指標 | 旧の中央値（範囲） | 新の中央値（範囲） | 変化 | p 値 | 回数 | 理由 | 結末 |",
      "|---:|---|---|---|---|---:|---:|---:|---|---|",
    );
    const num = (n: number): string => (Number.isInteger(n) ? String(n) : n.toFixed(2));
    for (const issue of m.perIssue) {
      const p = issue.perf;
      if (p === null) continue;
      const change =
        p.improvementPercent === null
          ? "-"
          : `${p.improvementPercent >= 0 ? "+" : ""}${num(p.improvementPercent)}%`;
      lines.push(
        `| #${issue.issue} | ${p.outcome === "adopted" ? "採用" : "却下"} | ${p.metric} | ${num(p.old.median)}（${num(p.old.min)}〜${num(p.old.max)}） | ${num(p.new.median)}（${num(p.new.min)}〜${num(p.new.max)}） | ${change} | ${p.pValue < 0.001 ? p.pValue.toExponential(2) : p.pValue.toFixed(3)} | ${p.runs} | ${p.reasons.join(" / ").replaceAll("|", "\\|") || "-"} | ${OUTCOME_LABELS[issue.outcome]} |`,
      );
    }
  }
  if (m.staging.total > 0) {
    lines.push(
      "",
      `## ステージングへのデプロイ（${m.staging.total} 件。合格 ${m.staging.passed}・不合格 ${m.staging.failed}・片付けが残っている ${m.staging.cleanupPending}・やり直して片付けた ${m.staging.cleanedByRetry}）`,
      "",
      "| Issue | 最後の段 | 身元 | 片付け | やり直し | 段で落ちた試行 | 結末 |",
      "|---:|---|---|---|---:|---:|---|",
    );
    for (const issue of m.perIssue) {
      const st = issue.staging;
      if (st === null) continue;
      lines.push(
        `| #${issue.issue} | ${STAGING_OUTCOME_LABELS[st.outcome]} | ${STAGING_IDENTITY_LABELS[st.identity]} | ${STAGING_CLEANUP_LABELS[st.cleanup]}${st.cleanedByRetry ? "（やり直しで）" : ""} | ${st.cleanupRetries} | ${st.failedAttempts} | ${OUTCOME_LABELS[issue.outcome]} |`,
      );
    }
  }
  const { asked, unavailable, byImpact, dropped } = m.reviewFindings;
  if (asked + unavailable > 0) {
    lines.push(
      "",
      `## 合格の後の指摘（聞けた実行 ${asked}・聞けなかった実行 ${unavailable}。合否には使わない）`,
      "",
      "| 影響 | 件数 |",
      "|---|---:|",
      ...FINDING_IMPACTS.map((impact) => `| ${IMPACT_LABELS[impact]} | ${byImpact[impact]} |`),
      ...(dropped === 0 ? [] : [`| （形が合わず読めなかった） | ${dropped} |`]),
    );
  }
  const times = formatTestTimesTable(m.testTimes);
  if (times.length > 0) lines.push("", ...times);
  if (m.perIssue.length > 0) {
    lines.push(
      "",
      "## Issue ごと",
      "",
      "| Issue | 結末 | 実行 | 試行 | 費用 | 時間 | PR |",
      "|---:|---|---:|---:|---:|---:|---|",
    );
    for (const issue of m.perIssue) {
      const prs = issue.pullRequests.map(pullRequestLabel).join(" ");
      lines.push(
        `| #${issue.issue} | ${OUTCOME_LABELS[issue.outcome]} | ${issue.runs} | ${issue.attempts} | ${usd(issue.costUsd)} | ${formatDuration(issue.durationSeconds)} | ${prs || "-"} |`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

// ---- コマンド ----

export const METRICS_HELP = `使い方: okloom metrics [オプション]

実行記録（git の共通ディレクトリの下の okloom/runs/）と置き場所（GitHub・GitLab）から、指標を出す：
処理した Issue の数と結末、1 件あたりの費用・時間・試行の回数、Okloom の PR のリバート率、PR ができてから判断（マージ・閉じる）までの時間、
作業役と評価役のトレースの検査で、観点を満たした・満たさなかった試行の数、依存の脆弱性の対応（Dependabot alert から作った Issue）の
結末と、何を何から何に上げたか、check と E2E の時間が前の実行より延びているか、
合格の後の指摘を聞けた回・聞けなかった回と影響ごとの件数。
期間は実行を始めた時刻で区切る。リバートは、ベースブランチの履歴の \`This reverts commit <sha>\`・
\`Reverts <owner>/<repo>#<番号>\`・\`Revert "<件名>"\` で見分ける（docs/decisions.md「M2 #61」）。
お試しモード（okloom run --local）の手元の PR は、ブランチが残っていれば判断待ち、ベースのブランチに取り込んで
いれば人がマージした、ブランチを消していれば人が閉じた、として数える（取り込んだ・捨てた時刻は、Okloom が初めて
それを読んだ時刻）。経過を読めない PR は、理由を出して結末「PR の経過か、マージした側が分からない」に数える。
実行記録・PR・Issue は書き換えない。

終了コード: 0 = 出した、1 = 出せなかった（実行記録の置き場所がわからない、引数の誤り）

オプション:
  --since <時刻>   この時刻以後に始めた実行を数える（例: 2026-12-01、2026-12-01T09:00:00+09:00。
                   日付だけなら UTC の 0 時）
  --until <時刻>   この時刻より前に始めた実行を数える
  --launched-by <ログイン名>
                   この人が起動した実行だけを数える（チームで使うとき。実行記録の launchedBy。#334）
  --json           表の代わりに JSON（機械が読む形）を出す
  --repo <o/r>     PR を読むリポジトリ（既定: origin から決める）
  --no-fetch       リバートを探す前に、ベースブランチを fetch しない（手元の origin/<ブランチ> を読む）
  -h, --help       この説明を表示する

環境変数:
  OKLOOM_GH        gh の代わりに起動するコマンド（GitHub）
  OKLOOM_GLAB      glab の代わりに起動するコマンド（GitLab）
`;

export function parseTime(value: string | undefined, name: string): Date | null {
  if (value === undefined) return null;
  const time = Date.parse(value);
  if (Number.isNaN(time)) throw new Error(`--${name} が時刻として読めません: ${value}`);
  return new Date(time);
}

function git(args: readonly string[], cwd: string): { ok: boolean; out: string } {
  const result = runGit(args, {
    cwd,
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.error !== undefined) {
    return { ok: false, out: `git を起動できません: ${result.error.message}` };
  }
  return {
    ok: result.status === 0,
    out: result.status === 0 ? result.stdout : (result.stderr || result.stdout).trim(),
  };
}

/**
 * ベースブランチの履歴を古い順に読む。origin のブランチ（fetch した後）があればそれを、なければ手元のブランチを読む。
 * 読めなければ理由を返す
 */
export function readBaseCommits(
  cwd: string,
  branch: string,
  fetch: boolean,
): { commits: BaseCommit[]; warning: string | null } {
  let warning: string | null = null;
  if (fetch) {
    const fetched = git(["fetch", "--quiet", "origin", branch], cwd);
    if (!fetched.ok) {
      warning = `origin の ${branch} を fetch できません（手元の記録で数えます）: ${fetched.out}`;
    }
  }
  const ref = [`refs/remotes/origin/${branch}`, `refs/heads/${branch}`].find(
    (candidate) => git(["rev-parse", "--verify", "--quiet", candidate], cwd).ok,
  );
  if (ref === undefined) {
    return {
      commits: [],
      warning: `ベースブランチ ${branch} が手元にありません。リバートを数えません`,
    };
  }
  const log = git(["log", "--reverse", "--format=%H%x00%B%x1e", ref], cwd);
  if (!log.ok) {
    return { commits: [], warning: `${ref} の履歴を読めません: ${log.out}` };
  }
  const commits = log.out
    .split("\x1e")
    .map((entry) => entry.replace(/^\n/, ""))
    .filter((entry) => entry.includes("\0"))
    .map((entry) => {
      const [sha = "", message = ""] = entry.split("\0");
      return { sha: sha.trim(), message: message.trimEnd() };
    });
  return { commits, warning };
}

/**
 * 実行の PR の経過を読む。お試しモードの手元の PR（`file:` の URL）は、実行のプロジェクトの手元の置き場所で、
 * ほかは origin から決まる置き場所（GitHub・GitLab）で読む。置き場所は要るときにだけ開く（手元の PR だけなら gh を
 * 起動しない）。読めない PR は理由を unreadable に知らせて、結果に入れない
 */
export function readPullRequests(
  runs: readonly Pick<RunRecord, "pullRequest" | "projectDir">[],
  cwd: string,
  repo: string | undefined,
  unreadable: (url: string, reason: string) => void,
): Map<string, PullRequestTimeline> {
  const pullRequests = new Map<string, PullRequestTimeline>();
  const failed = new Set<string>();
  let remote: Forge | null = null;
  const locals = new Map<string, Forge>();
  const forgeOf = (run: Pick<RunRecord, "projectDir">, url: string): Forge => {
    if (!isLocalPullRequestUrl(url)) {
      remote ??= openForge({ cwd, repo });
      return remote;
    }
    let local = locals.get(run.projectDir);
    if (local === undefined) {
      // 状態は git の共通ディレクトリの下にあるので、どの worktree からでも同じものを読む
      local = openForge({
        kind: "local",
        repoRoot: cwd,
        projectDir: run.projectDir,
        issueLabels: [],
      });
      locals.set(run.projectDir, local);
    }
    return local;
  };
  for (const run of runs) {
    const url = run.pullRequest;
    if (url === null || pullRequests.has(url) || failed.has(url)) continue;
    try {
      pullRequests.set(url, forgeOf(run, url).pullRequestTimeline(url));
    } catch (error) {
      if (!(error instanceof ForgeError)) throw error;
      failed.add(url);
      unreadable(url, error.message);
    }
  }
  return pullRequests;
}

/** `okloom metrics` の入口。終了コードを返す */
export function metricsCommand(
  args: readonly string[],
  output: Output,
  cwd: string = process.cwd(),
  now: Date = new Date(),
): number {
  let values: {
    since?: string;
    until?: string;
    "launched-by"?: string;
    json?: boolean;
    repo?: string;
    "no-fetch"?: boolean;
    help?: boolean;
  };
  let period: Period;
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        since: { type: "string" },
        until: { type: "string" },
        "launched-by": { type: "string" },
        json: { type: "boolean" },
        repo: { type: "string" },
        "no-fetch": { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: false,
    }));
    if (values.help === true) {
      output.stdout(METRICS_HELP);
      return 0;
    }
    period = { since: parseTime(values.since, "since"), until: parseTime(values.until, "until") };
  } catch (error) {
    output.stderr(
      `okloom metrics: ${error instanceof Error ? error.message : String(error)}\n\n${METRICS_HELP}`,
    );
    return 1;
  }

  let runsDir: string;
  try {
    runsDir = runsDirOf(cwd);
  } catch (error) {
    output.stderr(`okloom metrics: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  const { runs: loaded, skipped } = readRunRecords(runsDir);
  for (const s of skipped) {
    output.stderr(
      `読み飛ばしました: ${s.runId}/${s.file}${s.line === null ? "" : `:${s.line}`}: ${s.reason}\n`,
    );
  }
  const launchedBy = values["launched-by"];
  const runs = loaded
    .map((l) => l.run)
    .filter((run) => inPeriod(run.startedAt, period))
    // 起動した人で絞る（#334）。起動した人を記録する前の実行は、誰のものかわからないので数えない
    .filter((run) => launchedBy === undefined || run.launchedBy?.login === launchedBy);

  const pullRequests = readPullRequests(runs, cwd, values.repo, (url, reason) =>
    output.stderr(
      `okloom metrics: PR の経過を読めません（結末を「${OUTCOME_LABELS.unknown}」に数えます）: ${url}: ${reason}\n`,
    ),
  );

  // リバートは、マージした PR のある実行のベースブランチの履歴から探す。origin から fetch するのは、
  // 置き場所（GitHub など）の PR をマージしたベースブランチだけ（お試しの手元の PR は手元のブランチに取り込む）
  const merged = runs.filter(
    (run) => run.pullRequest !== null && pullRequests.get(run.pullRequest)?.state === "MERGED",
  );
  const bases = new Set(merged.map((run) => run.base.branch));
  const fetched = new Set(
    merged
      .filter((run) => run.pullRequest !== null && !isLocalPullRequestUrl(run.pullRequest))
      .map((run) => run.base.branch),
  );
  const commits: BaseCommit[] = [];
  for (const branch of [...bases].sort()) {
    const read = readBaseCommits(cwd, branch, values["no-fetch"] !== true && fetched.has(branch));
    if (read.warning !== null) output.stderr(`okloom metrics: ${read.warning}\n`);
    commits.push(...read.commits);
  }

  const stoppedStaging = new Set(
    runs
      .filter(
        (run) => isMidStaging(run) && leftStagingOf(run, join(runsDir, run.runId)).kind === "left",
      )
      .map((run) => run.runId),
  );
  const metrics = computeMetrics({ runs, pullRequests, commits, period, now, stoppedStaging });
  output.stdout(
    values.json === true
      ? `${JSON.stringify(metrics, null, 2)}\n`
      : `${launchedBy === undefined ? "" : `起動した人: ${launchedBy} の実行だけを数えます\n`}${formatMetricsTable(metrics)}`,
  );
  return 0;
}
