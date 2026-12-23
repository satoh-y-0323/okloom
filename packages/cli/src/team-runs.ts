/**
 * チームのページ（dashboard.ts）が数える実行 1 件の形（docs/decisions.md「#349」の 2b）。この clone の実行記録
 * （records.ts）と、チームのリポジトリに集めた行（run-rows.ts）を同じ形にして、実行 ID で合わせる。
 *
 * - 同じ実行が両方にあれば、手元の記録を使う（題名があり、行にない実行中の実行も分かる）
 * - ページは 1 つのリポジトリのもの。集めた行のうち、ほかのリポジトリの行は入れず、数だけ返す
 * - 行には URL も題名もない。URL はリポジトリの URL と番号から組み立て、題名は呼ぶ側が置き場所で読む
 */
import { attemptCause, classifyFailure, isRunFailure } from "./failure-causes.ts";
import { parseRemoteUrl } from "./open-forge.ts";
import { type LoadedRun, type RunStatus, totalCostUsd } from "./records.ts";
import { branchNameOf } from "./run.ts";
import { placeOfIssue, type RunRow } from "./run-rows.ts";

export type TeamRun = {
  readonly runId: string;
  /** 題名は、集めた行だけの実行なら null */
  readonly issue: { readonly number: number; readonly url: string; readonly title: string | null };
  /** 起動した人のログイン名。わからなければ null */
  readonly login: string | null;
  readonly startedAt: string;
  readonly durationMs: number;
  readonly status: RunStatus;
  readonly attempts: number;
  readonly firstAttemptPassed: boolean;
  readonly mergedByOkloom: boolean;
  readonly costUsd: number;
  /** 結末を決めた原因の id。失敗でなければ null */
  readonly cause: string | null;
  /** 途中の試行で起きた原因の id */
  readonly attemptCauses: readonly string[];
  /** 人に回した承認判定の規則の id */
  readonly handOffRules: readonly string[];
  /** PR の URL */
  readonly pullRequest: string | null;
  readonly branch: string;
  /** お試しモードの置き場所を開くための、手元のプロジェクトの場所。集めた行は空 */
  readonly projectDir: string;
};

/** 同じ Issue の実行をまとめる鍵。URL の書き方（GitLab の issues と work_items など）の違いを除く */
export function issueKey(url: string): string {
  const place = placeOfIssue(url);
  const number = /\/(\d+)$/.exec(url)?.[1];
  return place === null || number === undefined
    ? url
    : `${place.repository.toLowerCase()}#${number}`;
}

/** 手元の実行記録から。採点の実行は null */
export function teamRunOf(loaded: LoadedRun): TeamRun | null {
  const { run } = loaded;
  if (run.eval !== null) return null;
  return {
    runId: run.runId,
    issue: { number: run.issue.number, url: run.issue.url, title: run.issue.title },
    login: run.launchedBy?.login ?? null,
    startedAt: run.startedAt,
    durationMs: run.durationMs ?? 0,
    status: run.status,
    attempts: run.attempts.length,
    firstAttemptPassed: run.attempts[0]?.outcome === "passed",
    mergedByOkloom: (run.merge?.mergeCommit ?? null) !== null,
    costUsd: totalCostUsd(run.attempts),
    cause: isRunFailure(run) ? classifyFailure(loaded).cause.id : null,
    attemptCauses: run.attempts.flatMap((attempt) => attemptCause(loaded, attempt)?.id ?? []),
    handOffRules: run.approval?.autoMerge === false ? run.approval.hits.map((hit) => hit.rule) : [],
    pullRequest: run.pullRequest,
    branch: run.branch,
    projectDir: run.projectDir,
  };
}

/** 集めた行のうち、repositoryUrl（`https://<ホスト>/<パス>`）のリポジトリの行から */
export function teamRunsOfRows(
  rows: readonly RunRow[],
  repositoryUrl: string,
): { readonly runs: readonly TeamRun[]; readonly otherRepositoryRows: number } {
  const base = repositoryUrl.replace(/\/+$/, "");
  const location = parseRemoteUrl(base);
  const repository = location === null ? null : `${location.host}/${location.path}`.toLowerCase();
  const own = rows.filter((row) => row.repository.toLowerCase() === repository);
  return {
    otherRepositoryRows: rows.length - own.length,
    runs: own.map((row) => {
      const [issues, pulls] =
        row.forge === "gitlab" ? ["-/issues", "-/merge_requests"] : ["issues", "pull"];
      return {
        runId: row.runId,
        issue: { number: row.issue, url: `${base}/${issues}/${row.issue}`, title: null },
        login: row.login,
        startedAt: row.startedAt,
        durationMs: row.durationMs,
        status: row.status,
        attempts: row.attempts,
        firstAttemptPassed: row.firstAttemptPassed,
        mergedByOkloom: row.mergedByOkloom,
        costUsd: row.costUsd,
        cause: row.cause,
        attemptCauses: row.attemptCauses,
        handOffRules: row.handOffRules,
        pullRequest: row.pullRequest === null ? null : `${base}/${pulls}/${row.pullRequest}`,
        branch: branchNameOf(row.issue, row.runId),
        projectDir: "",
      };
    }),
  };
}

/** 実行 ID で合わせ、始めた順に並べる。同じ実行 ID は後の一覧（手元）を使う */
export function mergeTeamRuns(...lists: readonly (readonly TeamRun[])[]): TeamRun[] {
  return [...new Map(lists.flat().map((run) => [run.runId, run])).values()].sort(
    (a, b) =>
      Date.parse(a.startedAt) - Date.parse(b.startedAt) ||
      (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0),
  );
}
