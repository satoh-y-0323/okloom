/**
 * 組織のダッシュボードに集める、実行 1 件の要約の行（docs/decisions.md「#349」の 2a）。
 *
 * 行は、許した項目だけで新しく組み立てる（RunRecord を写してから消すのではない）。文字列は、決まった形の検証を通した
 * ものだけを入れる。題名・本文・理由の文・URL・ホスト名・手元のパス・ブランチの名前・コミット・Issue の書き手は
 * 入れない。読む側も同じ検証（parseRow）を通す。項目を足すときは、公開してよいものかを決めてから ROW_KEYS に足す。
 *
 * 送るのは `okloom run`・`okloom retry` の終わった実行だけ。採点・PoC・骨組み・セキュリティ事案・お試しモードの実行は
 * 送らない（rowOf が null を返す）。送るはずの実行を行にできなければ、黙って落とさず例外にする。
 */
import { APPROVAL_RULE_LABELS } from "./approval.ts";
import { attemptCause, CAUSE_LABELS, classifyFailure, isRunFailure } from "./failure-causes.ts";
import { parseRemoteUrl } from "./open-forge.ts";
import { type LoadedRun, RUN_STATUSES, type RunStatus, totalCostUsd } from "./records.ts";
import { decodeLines, REPOSITORY, VERSION } from "./row-format.ts";

/** 行の形の版。形を変えたら上げる */
export const ROW_VERSION = 1;

export type RunRow = {
  readonly v: typeof ROW_VERSION;
  readonly runId: string;
  readonly forge: "github" | "gitlab";
  /** `<ホスト>/<パス>` */
  readonly repository: string;
  readonly issue: number;
  readonly pullRequest: number | null;
  /** 起動した人のログイン名。わからなければ null */
  readonly login: string | null;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly status: RunStatus;
  readonly attempts: number;
  readonly firstAttemptPassed: boolean;
  /** Okloom が自動マージしたか */
  readonly mergedByOkloom: boolean;
  readonly costUsd: number;
  /** 結末を決めた原因の id（failure-causes.ts）。失敗でなければ null */
  readonly cause: string | null;
  /** 途中の試行で起きた原因の id（重複なし） */
  readonly attemptCauses: readonly string[];
  /** 人に回した承認判定の規則の id（approval.ts） */
  readonly handOffRules: readonly string[];
  readonly okloomVersion: string | null;
  /**
   * 検証の記録（run.json の verification）を残したか。PR を作っていない実行と、記録がない実行は false。この項目を足す前に
   * 送られた行にはなく、null として読む（docs/decisions.md「#349」の 3/3）
   */
  readonly verified: boolean | null;
  /** hook が止めた操作の数（observe で通したものは数えない）。この項目を足す前に送られた行は null */
  readonly denied: DeniedCounts | null;
};

/** hook が止めた操作の数。1 回の操作が 2 つの種類に当たることがある */
export type DeniedCounts = {
  /** 秘密らしいファイルの読み取り */
  readonly secrets: number;
  /** 保護されたパスへの書き込み */
  readonly protectedPaths: number;
  /** 作業役に許さないコマンド */
  readonly commands: number;
};
export const DENIED_KINDS = ["secrets", "protectedPaths", "commands"] as const;

/** 後から足した項目。ない行も受け付けて null として読む（行の形は公開した版に入る前なので、版は上げない） */
const ADDED_KEYS = ["verified", "denied"] as const satisfies readonly (keyof RunRow)[];

type Checks = { readonly [K in keyof RunRow]: (value: unknown) => boolean };

const matches =
  (pattern: RegExp) =>
  (value: unknown): boolean =>
    typeof value === "string" && pattern.test(value);
const orNull =
  (check: (value: unknown) => boolean) =>
  (value: unknown): boolean =>
    value === null || check(value);
const count = (value: unknown): boolean => Number.isSafeInteger(value) && (value as number) >= 0;
const amount = (value: unknown): boolean =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
const isBoolean = (value: unknown): boolean => typeof value === "boolean";
const time = (value: unknown): boolean =>
  matches(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/)(value) &&
  !Number.isNaN(Date.parse(value as string));
/** 原因と規則の id。新しい版の Okloom の行も読めるように、一覧ではなく形で確かめる（書く側は一覧の id だけにする） */
const id = matches(/^[A-Za-z][A-Za-z0-9_]{0,39}(?:\.[A-Za-z][A-Za-z0-9_]{0,39})?$/);
const ids = (value: unknown): boolean =>
  Array.isArray(value) && value.length <= 100 && value.every(id);

/** 止めた操作の数の形。決まった 3 つの項目だけ */
export function isDeniedCounts(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const counts = value as Record<string, unknown>;
  return (
    Object.keys(counts).length === DENIED_KINDS.length &&
    DENIED_KINDS.every((kind) => Object.hasOwn(counts, kind) && count(counts[kind]))
  );
}

const LOGIN = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,254}(?:\[bot\])?$/;

/** 項目ごとの検証。ここにない項目のある行は受け付けない */
const CHECKS: Checks = {
  v: (value) => value === ROW_VERSION,
  runId: matches(/^[0-9A-Za-z][0-9A-Za-z-]{0,63}$/),
  forge: (value) => value === "github" || value === "gitlab",
  repository: matches(REPOSITORY),
  issue: (value) => count(value) && value !== 0,
  pullRequest: orNull((value) => count(value) && value !== 0),
  login: orNull(matches(LOGIN)),
  startedAt: time,
  finishedAt: time,
  durationMs: amount,
  // running は終わっていない実行、passed は採点の実行で、どちらも行にしない
  status: (value) =>
    (RUN_STATUSES as readonly unknown[]).includes(value) &&
    value !== "running" &&
    value !== "passed",
  attempts: count,
  firstAttemptPassed: isBoolean,
  mergedByOkloom: isBoolean,
  costUsd: amount,
  cause: orNull(id),
  attemptCauses: ids,
  handOffRules: ids,
  okloomVersion: orNull(matches(VERSION)),
  verified: orNull(isBoolean),
  denied: orNull(isDeniedCounts),
};

/** 行の項目の一覧（この順に書く） */
export const ROW_KEYS = Object.keys(CHECKS) as readonly (keyof RunRow)[];

/** 行として受け付けられない理由。正しければ null。値そのものは理由に入れない */
export function rowProblem(value: unknown): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return "オブジェクトではありません";
  }
  const row = value as Record<string, unknown>;
  if (row.v !== ROW_VERSION) return `行の形の版が ${ROW_VERSION} ではありません`;
  if (Object.keys(row).some((key) => !Object.hasOwn(CHECKS, key))) return "知らない項目があります";
  const bad = ROW_KEYS.find((key) =>
    Object.hasOwn(row, key)
      ? !CHECKS[key](row[key])
      : !(ADDED_KEYS as readonly string[]).includes(key),
  );
  return bad === undefined ? null : `${bad} の形が違います`;
}

/** Issue の URL から、置き場所の種類とリポジトリを読む。お試しモードの file: などは null */
export function placeOfIssue(url: string): Pick<RunRow, "forge" | "repository"> | null {
  const match = /^(https?:\/\/[^?#]+?)(\/-)?\/(?:issues|work_items)\/\d+$/i.exec(url);
  const location = match === null ? null : parseRemoteUrl(match[1] ?? "");
  if (match === null || location === null) return null;
  return {
    forge: match[2] === undefined ? "github" : "gitlab",
    repository: `${location.host}/${location.path}`,
  };
}

const known = (table: Readonly<Record<string, string>>, value: string, fallback: string): string =>
  Object.hasOwn(table, value) ? value : fallback;
const causeId = (value: string): string => known(CAUSE_LABELS, value, causeFamily(value));

/** 一覧にない細目（environment.<種類> など）は、形の合うものだけを残す。種類はコードの決まった値で、文ではない */
function causeFamily(value: string): string {
  return /^(?:environment|worker)\.[a-z_]{1,40}$/.test(value) ? value : "unclassified.unknown";
}

/** hook が止めた操作を種類ごとに数える（作業役と評価役） */
export function deniedCountsOf(lines: LoadedRun["preToolUseHook"]): DeniedCounts {
  const denied = lines.filter((line) => line.decision === "deny");
  return {
    secrets: denied.filter((line) => line.secrets.length > 0).length,
    protectedPaths: denied.filter((line) => line.hits.length > 0).length,
    commands: denied.filter((line) => line.commands.length > 0).length,
  };
}

/** 実行 1 件の行。送らない実行は null。送るはずの実行が行の形に合わなければ例外（値は文に入れない） */
export function rowOf(loaded: LoadedRun): RunRow | null {
  const { run } = loaded;
  if (run.status === "running" || run.finishedAt === null) return null;
  if (run.eval !== null || run.security != null || run.poc != null || run.scaffold != null) {
    return null;
  }
  const place = placeOfIssue(run.issue.url);
  if (place === null) return null;
  const pullRequest = /\/(?:pull|merge_requests)\/(\d+)$/.exec(run.pullRequest ?? "")?.[1];
  const login = run.launchedBy?.login ?? null;
  const version = run.harness?.okloomVersion ?? null;
  const row: RunRow = {
    v: ROW_VERSION,
    runId: run.runId,
    ...place,
    issue: run.issue.number,
    pullRequest: pullRequest === undefined ? null : Number(pullRequest),
    login: login !== null && LOGIN.test(login) ? login : null,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    durationMs: run.durationMs ?? Date.parse(run.finishedAt) - Date.parse(run.startedAt),
    status: run.status,
    attempts: run.attempts.length,
    firstAttemptPassed: run.attempts[0]?.outcome === "passed",
    mergedByOkloom: run.merge !== null && run.merge.mergeCommit !== null,
    costUsd: totalCostUsd(run.attempts),
    cause: isRunFailure(run) ? causeId(classifyFailure(loaded).cause.id) : null,
    attemptCauses: [
      ...new Set(
        run.attempts.flatMap((attempt) => {
          const cause = attemptCause(loaded, attempt);
          return cause === null ? [] : [causeId(cause.id)];
        }),
      ),
    ],
    handOffRules:
      run.approval?.autoMerge === false
        ? [
            ...new Set(
              run.approval.hits.map((hit) => known(APPROVAL_RULE_LABELS, hit.rule, "unknown")),
            ),
          ]
        : [],
    okloomVersion: version !== null && VERSION.test(version) ? version : null,
    verified: (run.verification ?? null) !== null,
    denied: deniedCountsOf(loaded.preToolUseHook),
  };
  const problem = rowProblem(row);
  if (problem !== null) throw new Error(`行にできません: ${problem}`);
  return row;
}

/** 行を JSON Lines にする（実行 ID の順）。形の検証を通らない行があれば例外（送る文字列はここだけで作る） */
export function encodeRows(rows: readonly RunRow[]): string {
  return [...rows]
    .sort((a, b) => (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0))
    .map((row) => {
      const problem = rowProblem(row);
      if (problem !== null) throw new Error(`送れない行です: ${problem}`);
      return `${JSON.stringify(row, [...ROW_KEYS, ...DENIED_KINDS])}\n`;
    })
    .join("");
}

/** 行を読む。後から足した項目のない行は、その項目を null にする */
export function decodeRows(text: string): {
  readonly rows: readonly RunRow[];
  readonly problems: readonly string[];
} {
  const { rows, problems } = decodeLines<RunRow>(text, rowProblem);
  return {
    rows: rows.map((row) => ({
      ...row,
      verified: row.verified ?? null,
      denied: row.denied ?? null,
    })),
    problems,
  };
}

/** 実行 ID で合わせる。同じ実行 ID は後の一覧（手元）の行を使う */
export function mergeRows(...lists: readonly (readonly RunRow[])[]): RunRow[] {
  return [...new Map(lists.flat().map((row) => [row.runId, row])).values()];
}
