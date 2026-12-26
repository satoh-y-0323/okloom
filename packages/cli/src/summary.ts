/**
 * 組織のダッシュボードの部署と会社の層に渡す集計（docs/decisions.md「#349」の 3/3）。数え方・形の検証・重ね方だけの、
 * 純粋な関数。送る処理と読む処理はここに書かない。
 *
 * - 部署に渡すのは、リポジトリごとの週と月の数（RepositorySummary）。会社に渡すのは、部署ごとの月の数
 *   （DepartmentSummary）で、リポジトリの名前・原因の内訳・採点は入れない
 * - ログイン名・起動した人の数・Issue と PR の番号・題名・URL・理由の文は、どの層にも入れない。行と同じく、許した項目だけで
 *   新しく組み立て、読む側も同じ検証（summaryProblem）を通す
 * - 平均と割合は渡さず、足し合わせられる数（Totals）だけを渡す。割合は、ページを作るときに分子と分母から出す
 *
 * 二重に数えない決まり：1 つのものは、週にも月にも 1 回だけ入れる。
 * - 実行・費用・原因・止めた操作：始めた時刻
 * - Issue：最初の実行を始めた時刻（何週にまたがって進めても 1 件。結末は、いまのもの）
 * - マージとリバート：マージした時刻。判断までの時間：判断した時刻
 * - ベースに入った変更：コミットの時刻。1 つの PR のコミットがいくつあっても 1 件（最後のコミットの時刻）
 * 週（月曜始まり）と月は別々に数える。週は月をまたぐので、週を足しても月にはならない。区切りは UTC
 */

import type { EvalRow } from "./eval-rows.ts";
import { MERGE_UNKNOWN_CAUSE } from "./failure-causes.ts";
import type { PullRequestTimeline } from "./forge.ts";
import {
  type BaseCommit,
  findRevert,
  ISSUE_OUTCOMES,
  type IssueOutcome,
  outcomeOf,
} from "./metrics.ts";
import { REPOSITORY, VERSION } from "./row-format.ts";
import type { DeniedCounts, RunRow } from "./run-rows.ts";

export const SUMMARY_VERSION = 1;
/** 毎回計算し直す週の数。それより前は、送り先にある値を残す（PR の結末は、しばらくすれば動かない） */
export const RECOUNT_WEEKS = 13;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** 判断までの時間の区分（人が判断した PR）。中央値は足し合わせられないので、区分ごとの件数で渡す */
export const DECISION_BANDS = [
  { id: "hour", label: "1 時間まで", under: HOUR },
  { id: "day", label: "1 日まで", under: DAY },
  { id: "threeDays", label: "3 日まで", under: 3 * DAY },
  { id: "week", label: "1 週間まで", under: 7 * DAY },
  { id: "longer", label: "1 週間より長い", under: Number.POSITIVE_INFINITY },
] as const;
type DecisionBand = (typeof DECISION_BANDS)[number]["id"];

/** 足し合わせられる数。葉はどれも 0 以上の数で、項目を足すときは zeroTotals にも足す */
export type Totals = {
  readonly runs: number;
  /** 実行を送った clone の数（動かしている環境の数。clone を作り直すと増える） */
  readonly clones: number;
  readonly costUsd: number;
  readonly issues: Readonly<Record<IssueOutcome, number>>;
  /** 1 回でも人に回った Issue */
  readonly handedOffIssues: number;
  readonly merged: { readonly okloom: number; readonly human: number; readonly reverted: number };
  readonly decisions: Readonly<Record<DecisionBand, number>>;
  /** 費用か時間の上限で止めた実行 */
  readonly limitRuns: number;
  readonly denied: DeniedCounts;
  /** 止めた操作の数の記録がない実行（項目を足す前の行） */
  readonly deniedMissingRuns: number;
  /** ベースに入ったすべての変更と、そのうち Okloom の PR・検証の記録のあるもの・記録の有無がわからないもの */
  readonly base: {
    readonly changes: number;
    readonly okloom: number;
    readonly verified: number;
    readonly unknown: number;
  };
  /** ベースに入った変更を数えられなかったリポジトリの数。0 でなければ base は一部だけ */
  readonly baseMissing: number;
};

export const zeroTotals = (): Totals => ({
  runs: 0,
  clones: 0,
  costUsd: 0,
  issues: Object.fromEntries(ISSUE_OUTCOMES.map((o) => [o, 0])) as Record<IssueOutcome, number>,
  handedOffIssues: 0,
  merged: { okloom: 0, human: 0, reverted: 0 },
  decisions: { hour: 0, day: 0, threeDays: 0, week: 0, longer: 0 },
  limitRuns: 0,
  denied: { secrets: 0, protectedPaths: 0, commands: 0 },
  deniedMissingRuns: 0,
  base: { changes: 0, okloom: 0, verified: 0, unknown: 0 },
  baseMissing: 0,
});

type Numbers = { readonly [key: string]: number | Numbers };

function addNumbers(a: Numbers, b: Numbers): Numbers {
  return Object.fromEntries(
    Object.entries(a).map(([key, value]) => {
      const other = b[key];
      return [
        key,
        typeof value === "number" ? value + (other as number) : addNumbers(value, other as Numbers),
      ];
    }),
  );
}

export const sumTotals = (list: readonly Totals[]): Totals =>
  list.reduce((sum, totals) => addNumbers(sum, totals) as unknown as Totals, zeroTotals());

/** 失敗の原因 1 つと、それが 1 回以上あった実行の数 */
export type CauseCount = { readonly id: string; readonly runs: number };

/** 週か月 1 つ。start は始まりの日（UTC。週は月曜） */
export type RepositoryBucket = {
  readonly start: string;
  readonly totals: Totals;
  readonly causes: readonly CauseCount[];
};

/** 採点 1 回。事例は組の指紋だけ */
export type SummaryEval = Omit<EvalRow, "v" | "evalId" | "repository">;

export type RepositorySummary = {
  readonly v: typeof SUMMARY_VERSION;
  readonly kind: "repository";
  readonly repository: string;
  readonly generatedAt: string;
  readonly weeks: readonly RepositoryBucket[];
  readonly months: readonly RepositoryBucket[];
  readonly evals: readonly SummaryEval[];
};

export type DepartmentBucket = {
  readonly start: string;
  /** この月に実行のあったリポジトリの数（使っていないリポジトリの 0 も届くので、届いた数とは違う） */
  readonly repositories: number;
  readonly totals: Totals;
};

export type DepartmentSummary = {
  readonly v: typeof SUMMARY_VERSION;
  readonly kind: "department";
  /** 人が付けた部署の名前 */
  readonly name: string;
  readonly generatedAt: string;
  readonly months: readonly DepartmentBucket[];
};

export type Summary = RepositorySummary | DepartmentSummary;

// ---- 期間 ----

export type Unit = "week" | "month";

const dayOf = (time: number): string => new Date(time).toISOString().slice(0, 10);

/** 時刻の入る週（月曜）か月の、始まりの日（UTC） */
export function bucketStart(time: number, unit: Unit): string {
  const date = new Date(time);
  return unit === "month"
    ? `${date.toISOString().slice(0, 7)}-01`
    : dayOf(time - ((date.getUTCDay() + 6) % 7) * DAY);
}

/** 次の週か月の、始まりの日 */
export function nextStart(start: string, unit: Unit): string {
  const date = new Date(start);
  return unit === "week"
    ? dayOf(date.getTime() + 7 * DAY)
    : dayOf(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
}

/** 計算し直す最初の週か月。月は、最初の週にかかる月をまるごと数える */
export const recountFrom = (now: Date, unit: Unit): string =>
  bucketStart(Date.parse(bucketStart(now.getTime() - RECOUNT_WEEKS * 7 * DAY, "week")), unit);

/** 計算し直す範囲の始まりの時刻。これより前だけの出来事は読まなくてよい */
export const recountSince = (now: Date): Date =>
  new Date(Math.min(...(["week", "month"] as const).map((u) => Date.parse(recountFrom(now, u)))));

// ---- 数える ----

/** ベースの本流（first-parent）のコミット 1 つと、それを入れた PR の番号（PR を通さなければ null、読んでいなければ undefined） */
export type BaseChange = {
  readonly sha: string;
  readonly at: string;
  readonly pullRequest: number | null | undefined;
};

export type RepositoryInput = {
  /** `<ホスト>/<パス>` */
  readonly repository: string;
  /** clone（参照）ごとの行。ほかのリポジトリの行は数えない */
  readonly clones: readonly (readonly RunRow[])[];
  readonly evals: readonly EvalRow[];
  /** Okloom の PR の経過。読めなかった PR は入れない（結末は unknown） */
  readonly pullRequests: ReadonlyMap<number, PullRequestTimeline>;
  /** リバートを探すベースの履歴（古い順） */
  readonly commits: readonly BaseCommit[];
  /** 計算し直す範囲の、ベースに入ったコミット。数えられなければ null */
  readonly baseChanges: readonly BaseChange[] | null;
  readonly now: Date;
};

/** 費用か時間の上限で止めた原因か */
const isLimit = (cause: string | null): boolean =>
  cause !== null && (cause.startsWith("budget.") || cause === "staging.budget_exceeded");

/** 書き換えながら数えるための形 */
type Mutable<T> = { -readonly [K in keyof T]: T[K] extends object ? Mutable<T[K]> : T[K] };

/** リポジトリ 1 つの集計。計算し直す範囲だけを入れる（それより前は keepOlder で送り先の値を残す） */
export function summarizeRepository(input: RepositoryInput): RepositorySummary {
  const own = input.repository.toLowerCase();
  const cloneOf = new Map<string, number>();
  const rows = new Map<string, RunRow>();
  input.clones.forEach((list, index) => {
    for (const row of list) {
      // 同じ実行 ID が 2 つの参照にあれば、先の 1 つだけを数える
      if (row.repository.toLowerCase() !== own || rows.has(row.runId)) continue;
      rows.set(row.runId, row);
      cloneOf.set(row.runId, index);
    }
  });
  const sorted = [...rows.values()].sort(
    (a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt) || (a.runId < b.runId ? -1 : 1),
  );
  const buckets = (unit: Unit): RepositoryBucket[] => countBuckets(unit, sorted, cloneOf, input);
  return {
    v: SUMMARY_VERSION,
    kind: "repository",
    repository: input.repository,
    generatedAt: input.now.toISOString(),
    weeks: buckets("week"),
    months: buckets("month"),
    evals: [...new Map(input.evals.map((row) => [row.evalId, row])).values()]
      .filter((row) => row.repository.toLowerCase() === own)
      .sort((a, b) => Date.parse(a.finishedAt) - Date.parse(b.finishedAt))
      .slice(-MAX_EVALS)
      .map(({ v: _, evalId: __, repository: ___, ...rest }) => rest),
  };
}

function countBuckets(
  unit: Unit,
  rows: readonly RunRow[],
  cloneOf: ReadonlyMap<string, number>,
  input: RepositoryInput,
): RepositoryBucket[] {
  type Bucket = {
    totals: Mutable<Totals>;
    clones: Set<number>;
    causes: Map<string, number>;
  };
  const counted = new Map<string, Bucket>();
  const last = bucketStart(input.now.getTime(), unit);
  // 何もなかった週も 0 の週として入れる。入っていない週は「届いていない」と見分けられる
  for (let start = recountFrom(input.now, unit); start <= last; start = nextStart(start, unit)) {
    const totals = zeroTotals() as Mutable<Totals>;
    if (input.baseChanges === null) totals.baseMissing = 1;
    counted.set(start, { totals, clones: new Set(), causes: new Map() });
  }
  const at = (time: string): Bucket | undefined => counted.get(bucketStart(Date.parse(time), unit));

  const issues = new Map<number, RunRow[]>();
  for (const row of rows) {
    issues.set(row.issue, [...(issues.get(row.issue) ?? []), row]);
    const bucket = at(row.startedAt);
    if (bucket === undefined) continue;
    const { totals } = bucket;
    totals.runs += 1;
    totals.costUsd += row.costUsd;
    bucket.clones.add(cloneOf.get(row.runId) ?? -1);
    if (isLimit(row.cause)) totals.limitRuns += 1;
    if (row.denied === null) totals.deniedMissingRuns += 1;
    else {
      totals.denied.secrets += row.denied.secrets;
      totals.denied.protectedPaths += row.denied.protectedPaths;
      totals.denied.commands += row.denied.commands;
    }
    for (const id of new Set([...row.attemptCauses, ...(row.cause === null ? [] : [row.cause])])) {
      bucket.causes.set(id, (bucket.causes.get(id) ?? 0) + 1);
    }
  }

  const timelines = new Map([...input.pullRequests].map(([n, pr]) => [String(n), pr]));
  for (const issueRows of issues.values()) {
    const first = issueRows[0] as RunRow;
    const lastRow = issueRows.at(-1) as RunRow;
    const totals = at(first.startedAt)?.totals;
    if (totals === undefined) continue;
    const pullRequest = lastRow.pullRequest === null ? null : String(lastRow.pullRequest);
    totals.issues[outcomeOf({ ...lastRow, pullRequest }, timelines)] += 1;
    if (issueRows.some((r) => r.status === "needs_human" || r.handOffRules.length > 0)) {
      totals.handedOffIssues += 1;
    }
  }

  /** Okloom の PR の番号 → その PR を作った実行（新しいもの） */
  const okloomPrs = new Map<number, RunRow>();
  for (const row of rows) if (row.pullRequest !== null) okloomPrs.set(row.pullRequest, row);
  for (const [number, row] of okloomPrs) {
    const pr = input.pullRequests.get(number);
    if (pr === undefined || pr.state === "OPEN") continue;
    const decidedAt = pr.state === "MERGED" ? pr.mergedAt : pr.closedAt;
    const totals = decidedAt === null ? undefined : at(decidedAt)?.totals;
    if (decidedAt === null || totals === undefined) continue;
    if (pr.state === "MERGED") {
      // マージした側が分からない PR は、Okloom にも人にも数えない（#467）
      if (row.cause === MERGE_UNKNOWN_CAUSE) continue;
      totals.merged[row.mergedByOkloom ? "okloom" : "human"] += 1;
      if (findRevert(pr, input.commits) !== null) totals.merged.reverted += 1;
      if (row.mergedByOkloom) continue;
    }
    const waited = Date.parse(decidedAt) - Date.parse(pr.createdAt);
    const band = DECISION_BANDS.find(({ under }) => waited <= under) ?? DECISION_BANDS[4];
    totals.decisions[band.id] += 1;
  }

  // 1 つの PR のコミットは、まとめて 1 件にする（リベースと早送りのマージ）
  const changes = new Map<string, BaseChange>();
  /** PR を読んでいないコミットのある週と月。一部だけを数えて、割合に見せない */
  const uncounted = new Set<string>();
  for (const change of input.baseChanges ?? []) {
    if (change.pullRequest === undefined) {
      uncounted.add(bucketStart(Date.parse(change.at), unit));
      continue;
    }
    const key = change.pullRequest === null ? change.sha : `#${change.pullRequest}`;
    const known = changes.get(key);
    if (known === undefined || Date.parse(change.at) > Date.parse(known.at)) {
      changes.set(key, change);
    }
  }
  for (const change of changes.values()) {
    const base = at(change.at)?.totals.base;
    if (base === undefined || uncounted.has(bucketStart(Date.parse(change.at), unit))) continue;
    base.changes += 1;
    const row = change.pullRequest == null ? undefined : okloomPrs.get(change.pullRequest);
    if (row === undefined) continue;
    base.okloom += 1;
    if (row.verified === null) base.unknown += 1;
    else if (row.verified) base.verified += 1;
  }

  for (const start of uncounted) {
    const totals = counted.get(start)?.totals;
    if (totals !== undefined) totals.baseMissing = 1;
  }

  return [...counted].map(([start, { totals, clones, causes }]) => ({
    start,
    totals: { ...totals, clones: clones.size, costUsd: Math.round(totals.costUsd * 1e4) / 1e4 },
    causes: [...causes]
      .map(([id, runs]) => ({ id, runs }))
      .sort((a, b) => b.runs - a.runs || (a.id < b.id ? -1 : 1)),
  }));
}

/** 計算し直した範囲より前の週と月は、送り先にある値を残す */
export function keepOlder(
  old: RepositorySummary | null,
  next: RepositorySummary,
): RepositorySummary {
  const keep = (
    before: readonly RepositoryBucket[],
    after: readonly RepositoryBucket[],
  ): RepositoryBucket[] => {
    const from = after[0]?.start ?? "";
    return [...before.filter(({ start }) => start < from), ...after].slice(-MAX_BUCKETS);
  };
  return old === null
    ? next
    : { ...next, weeks: keep(old.weeks, next.weeks), months: keep(old.months, next.months) };
}

/** 部署のリポジトリに届いた集計から、会社に渡す月ごとの合計を作る。リポジトリの名前・原因・採点は入れない */
export function summarizeDepartment(
  name: string,
  repositories: readonly RepositorySummary[],
  now: Date,
): DepartmentSummary {
  const months = new Map<string, Totals[]>();
  for (const { start, totals } of repositories.flatMap((r) => r.months)) {
    months.set(start, [...(months.get(start) ?? []), totals]);
  }
  return {
    v: SUMMARY_VERSION,
    kind: "department",
    name,
    generatedAt: now.toISOString(),
    months: [...months]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([start, list]) => ({
        start,
        repositories: list.filter(({ runs }) => runs > 0).length,
        totals: sumTotals(list),
      })),
  };
}

// ---- 形の検証（送る側と読む側で同じ） ----

const MAX_BUCKETS = 600;
const MAX_EVALS = 200;
const CAUSE_ID = /^[A-Za-z][A-Za-z0-9_]{0,39}(?:\.[A-Za-z][A-Za-z0-9_]{0,39})?$/;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

type Check = (value: unknown) => boolean;
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text =
  (pattern: RegExp): Check =>
  (value) =>
    typeof value === "string" && pattern.test(value);
const isTime: Check = (value) => text(TIME)(value) && !Number.isNaN(Date.parse(value as string));
const isAmount: Check = (value) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
const isCount: Check = (value) => Number.isSafeInteger(value) && (value as number) >= 0;
/** 決まった項目だけを持ち、どれも形が合うか */
const shape =
  (checks: Readonly<Record<string, Check>>): Check =>
  (value) =>
    isObject(value) &&
    Object.keys(value).length === Object.keys(checks).length &&
    Object.entries(checks).every(([key, check]) => Object.hasOwn(value, key) && check(value[key]));
const listOf =
  (check: Check, max: number): Check =>
  (value) =>
    Array.isArray(value) && value.length <= max && value.every(check);
/** 期間の一覧。始まりの日が正しく、古い順で重なりがない */
const bucketsOf =
  (unit: Unit, checks: Readonly<Record<string, Check>>): Check =>
  (value) =>
    listOf(
      shape({
        start: (start) =>
          text(/^\d{4}-\d{2}-\d{2}$/)(start) &&
          !Number.isNaN(Date.parse(start as string)) &&
          bucketStart(Date.parse(start as string), unit) === start,
        ...checks,
      }),
      MAX_BUCKETS,
    )(value) &&
    (value as { start: string }[]).every(
      ({ start }, i, all) => i === 0 || (all[i - 1] as { start: string }).start < start,
    );

/** zeroTotals と同じ形で、葉がすべて 0 以上の数か（費用のほかは整数） */
function numbersLike(template: Numbers): Check {
  return shape(
    Object.fromEntries(
      Object.entries(template).map(([key, value]) => [
        key,
        typeof value !== "number" ? numbersLike(value) : key === "costUsd" ? isAmount : isCount,
      ]),
    ),
  );
}
const isTotals = numbersLike(zeroTotals());

const REPOSITORY_BUCKET = {
  totals: isTotals,
  causes: listOf(shape({ id: text(CAUSE_ID), runs: isCount }), 200),
};
const CHECKS: Readonly<Record<Summary["kind"], Readonly<Record<string, Check>>>> = {
  repository: {
    v: (value) => value === SUMMARY_VERSION,
    kind: (value) => value === "repository",
    repository: text(REPOSITORY),
    generatedAt: isTime,
    weeks: bucketsOf("week", REPOSITORY_BUCKET),
    months: bucketsOf("month", REPOSITORY_BUCKET),
    evals: listOf(
      shape({
        okloomVersion: text(VERSION),
        harnessCommit: text(/^[0-9a-f]{40,64}$/),
        dirty: (value) => typeof value === "boolean",
        caseSet: text(/^[0-9a-f]{64}$/),
        finishedAt: isTime,
        cases: isCount,
        runs: isCount,
        matched: isCount,
        costUsd: isAmount,
      }),
      MAX_EVALS,
    ),
  },
  department: {
    v: (value) => value === SUMMARY_VERSION,
    kind: (value) => value === "department",
    name: (value) => departmentNameProblem(value) === null,
    generatedAt: isTime,
    months: bucketsOf("month", { repositories: isCount, totals: isTotals }),
  },
};

/** 部署の名前として使えない理由。使えれば null */
export function departmentNameProblem(value: unknown): string | null {
  return typeof value === "string" &&
    /^[^\p{C}\p{Zl}\p{Zp}]{1,80}$/u.test(value) &&
    value.trim() === value
    ? null
    : "1〜80 文字で、制御文字と前後の空白のない名前にしてください";
}

/** 集計として受け付けられない理由。正しければ null。値そのものは理由に入れない */
export function summaryProblem(value: unknown, kind: Summary["kind"]): string | null {
  if (!isObject(value)) return "オブジェクトではありません";
  if (value.v !== SUMMARY_VERSION) return `集計の形の版が ${SUMMARY_VERSION} ではありません`;
  const checks = CHECKS[kind];
  if (Object.keys(value).some((key) => !Object.hasOwn(checks, key)))
    return "知らない項目があります";
  const bad = Object.entries(checks).find(([key, check]) => !check(value[key]))?.[0];
  return bad === undefined ? null : `${bad} の形が違います`;
}
