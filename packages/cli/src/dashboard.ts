/**
 * `okloom dashboard`：チームのページ（HTML 1 枚）と、同じ数の JSON を手元のファイルに書く（docs/decisions.md「#349」）。
 *
 * 出すもの：いま人を待っているもの・期間の中の結末・詰まっている Issue・1 件あたりの費用・起動した人ごとの手がかり。
 * 材料はこの clone の実行記録（records.ts）と、置き場所の口（forge.ts）で読むいまのラベルと PR の経過。行を集める
 * リポジトリ（dashboard-send.ts）が決まっていれば、ほかの clone の実行も合わせる（team-runs.ts。「#349」の 2b）。
 * 数え方は `buildTeamDashboard` が入力だけから決める（決定論。時刻も渡す）。HTML は dashboard-html.ts が組み立てる。
 * 実行記録・PR・Issue は書き換えず、どこにも送らない（行を集めるリポジトリに送るのは dashboard-send.ts）。
 *
 * 人ごとの欄は、困っている人を助けるためのもの。件数は参考値で、必ず同じ期間のその人の実行の件数を母数として添える。
 * 順位・点数・割合・費用は人ごとに持たず、並びはログイン名の順に固定する。数える単位は実行（`okloom failures` の
 * 試行の数で数えると母数を超えうる）。ホスト名・手元のパスは、ページにも JSON にも入れない。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { APPROVAL_RULE_LABELS } from "./approval.ts";
import type { Output } from "./cli.ts";
import { formatTeamPage } from "./dashboard-html.ts";
import { readProjectSettings, readSentRows } from "./dashboard-send.ts";
import { causeLabel } from "./failure-causes.ts";
import {
  type Forge,
  ForgeError,
  LABEL_NEEDS_HUMAN,
  LABEL_NEEDS_REVIEW,
  LABEL_POC_READY,
  LABEL_QUARANTINED,
  LABEL_TECH_PROPOSED,
  LABEL_WAITING_INFO,
  type PullRequestTimeline,
} from "./forge.ts";
import { isLocalPullRequestUrl, LocalForge } from "./local-forge.ts";
import {
  ISSUE_OUTCOMES,
  type IssueOutcome,
  inPeriod,
  OUTCOME_LABELS,
  outcomeOf,
  type Period,
  parseTime,
  pullRequestLabel,
  readPullRequests,
  type Stats,
  statsOf,
} from "./metrics.ts";
import { gitConfig, openForge, parseRemoteUrl } from "./open-forge.ts";
import { readRunRecords, runsDirOf } from "./records.ts";
import { issueKey, mergeTeamRuns, type TeamRun, teamRunOf, teamRunsOfRows } from "./team-runs.ts";
import { withoutUserinfo } from "./unattended-git.ts";

/** JSON の版。形を変えたら上げる */
export const DASHBOARD_VERSION = 2;
export const TEAM_PAGE_FILE = "team.html";
export const TEAM_DATA_FILE = "team.json";
/** 期間を渡さないときの長さ（日） */
export const DEFAULT_DAYS = 7;
/** 続けてこの回数以上うまくいかなかった Issue を「詰まっている」とする */
export const STUCK_RUNS = 2;
/** 人ごとの欄に出す原因の数の上限 */
export const TOP_CAUSES = 3;

/** 人を待っている Issue の印と、画面に出す理由 */
export const WAITING_LABELS: Readonly<Record<string, string>> = {
  [LABEL_NEEDS_HUMAN]: "人に回した",
  [LABEL_WAITING_INFO]: "質問の返事を待っている",
  [LABEL_QUARANTINED]: "環境のせいで続けて失敗し、隔離した",
  [LABEL_POC_READY]: "PoC の案を人が選ぶのを待っている",
  [LABEL_TECH_PROPOSED]: "技術の候補を人が選ぶのを待っている",
};

/** Issue か PR を指す。url は http(s) だけ（お試しモードの URL は手元のパスなので null）。title は JSON に書かない */
export type ItemRef = {
  readonly kind: "issue" | "pull_request";
  readonly number: number;
  /** `#12`・`!3`・`手元 #1` */
  readonly name: string;
  readonly url: string | null;
  /** 読めなければ null（画面には番号だけを出す） */
  readonly title: string | null;
};

export type WaitingItem = ItemRef & {
  /** 付いている待ちのラベル。PR は、付いていなくても実行が終わって開いていれば待っている */
  readonly labels: readonly string[];
  /** 待ち始めた時刻（Issue は待ちのラベルが付いた時刻、PR は作った時刻）。わからなければ null */
  readonly since: string | null;
  readonly waitSeconds: number | null;
};

export type StuckItem = ItemRef & {
  /** 続けてうまくいかなかった実行の数 */
  readonly consecutiveFailures: number;
  readonly lastRunAt: string;
  readonly lastCause: string;
  readonly lastCauseLabel: string;
};

/** 理由 1 つと、それが 1 回以上あった実行の数 */
export type RunCount = { readonly id: string; readonly label: string; readonly runs: number };

export type PersonSection = {
  /** 起動した人（置き場所のログイン名）。読めなかった実行と、記録する前の実行は null */
  readonly login: string | null;
  /** 期間の中の、その人の実行の件数（参考値。下の件数の母数） */
  readonly runs: number;
  /** runs のうち、環境かランナーのせいで止まった実行の件数 */
  readonly environmentRuns: number;
  /** 多い失敗の原因（環境とランナーを除く。やり直して合格した試行も含む） */
  readonly causes: readonly RunCount[];
  /** 環境とランナーのせいの失敗 */
  readonly environmentCauses: readonly RunCount[];
  /** 人に回った理由（承認判定の規則と、結末を決めた原因） */
  readonly handOffs: readonly RunCount[];
  /** いま止まっているもの（期間に関係なく、最後に起動したのがこの人のもの） */
  readonly stalled: readonly WaitingItem[];
  /** stalled のほかに、詰まっている Issue（待ちのラベルが付かずに、続けてうまくいかなかったもの） */
  readonly stuck: readonly StuckItem[];
  /** 1 回目の試行で検証に合格した Issue の番号 */
  readonly firstAttemptPasses: readonly number[];
};

export type OutcomeIssue = ItemRef & {
  readonly outcome: IssueOutcome;
  readonly runs: number;
  readonly attempts: number;
  readonly costUsd: number;
  readonly durationSeconds: number;
  readonly pullRequests: readonly { readonly name: string; readonly url: string | null }[];
};

/** この clone の記録のほかに、何を合わせたか */
export type TeamSources = {
  /** none：行を集めるリポジトリを決めていない。read：読んで合わせた。failed：決めてあるが読めなかった */
  readonly collected: "none" | "read" | "failed";
  /** この clone のほかに、このリポジトリの行を送っている clone の数 */
  readonly otherClones: number;
  /** 読めずに除いた行と、行のファイルを読めなかった参照の数 */
  readonly unreadableRows: number;
  readonly unreadableRefs: number;
  /** ほかのリポジトリの実行なので、このページに入れなかった行の数 */
  readonly otherRepositoryRows: number;
};

export const LOCAL_ONLY: TeamSources = {
  collected: "none",
  otherClones: 0,
  unreadableRows: 0,
  unreadableRefs: 0,
  otherRepositoryRows: 0,
};

export type TeamDashboard = {
  readonly version: typeof DASHBOARD_VERSION;
  readonly layer: "team";
  readonly generatedAt: string;
  readonly period: { readonly since: string | null; readonly until: string | null };
  /** 読み飛ばした実行記録の数（run.json がない・形が崩れている） */
  readonly skippedRuns: number;
  readonly sources: TeamSources;
  readonly waiting: {
    /** 置き場所から、いまの状態をすべて読めたか。false なら items は足りないことがある */
    readonly complete: boolean;
    readonly items: readonly WaitingItem[];
  };
  readonly outcomes: {
    readonly runs: number;
    readonly issues: number;
    readonly byOutcome: Readonly<Record<IssueOutcome, number>>;
    /** 1 件あたりの費用（概算） */
    readonly costUsd: Stats;
    readonly perIssue: readonly OutcomeIssue[];
  };
  readonly stuck: { readonly complete: boolean; readonly items: readonly StuckItem[] };
  readonly people: readonly PersonSection[];
};

/** 待っているもの 1 つと、その実行を最後に起動した人を引く鍵（Issue の URL） */
export type WaitingInput = {
  readonly item: Omit<WaitingItem, "waitSeconds">;
  /** 実行記録の issue.url と照らす鍵。PR は、作った実行の issue.url */
  readonly issueUrl: string;
};

export type DashboardInput = {
  /** 期間で絞る前の実行（古い順。team-runs.ts の mergeTeamRuns） */
  readonly runs: readonly TeamRun[];
  readonly skippedRuns: number;
  readonly sources: TeamSources;
  /** 実行に題名のない Issue の題名。キーは issueKey */
  readonly titles: ReadonlyMap<string, string>;
  readonly pullRequests: ReadonlyMap<string, PullRequestTimeline>;
  readonly waiting: { readonly complete: boolean; readonly items: readonly WaitingInput[] };
  /** 詰まっている候補（stuckCandidates）のうち、開いていると確かめた Issue の URL */
  readonly open: { readonly complete: boolean; readonly issueUrls: ReadonlySet<string> };
  readonly period: Period;
  readonly now: Date;
};

// ---- 数え方（決定論） ----

/** 置き場所の画面の URL だけを通す。お試しモードの file: の URL は手元のパス（利用者名を含む）なので出さない */
const webUrl = (url: string): string | null => (/^https?:\/\//i.test(url) ? url : null);

const issueRef = (issue: { number: number; url: string; title: string | null }): ItemRef => ({
  kind: "issue",
  number: issue.number,
  name: `#${issue.number}`,
  url: webUrl(issue.url),
  title: issue.title,
});

/** 実行を Issue ごとに分ける（中は古い順） */
function byIssue(runs: readonly TeamRun[]): Map<string, TeamRun[]> {
  const map = new Map<string, TeamRun[]>();
  for (const run of runs) {
    const key = issueKey(run.issue.url);
    const list = map.get(key);
    if (list === undefined) map.set(key, [run]);
    else list.push(run);
  }
  return map;
}

/** 最後から続けて、PR にならずに終わった実行。人に回した・戻した・ランナーが失敗した */
function trailingFailures(issueRuns: readonly TeamRun[]): number {
  const isFailure = ({ status }: TeamRun): boolean =>
    status === "needs_human" || status === "returned" || status === "failed";
  return issueRuns.length - 1 - issueRuns.findLastIndex((run) => !isFailure(run));
}

/** 続けて STUCK_RUNS 回以上うまくいかなかった Issue の、最後の実行。開いているかは呼ぶ側が置き場所で確かめる */
export function stuckCandidates(runs: readonly TeamRun[]): TeamRun[] {
  return [...byIssue(runs).values()].flatMap((issueRuns) => {
    const last = issueRuns.at(-1);
    return last !== undefined && trailingFailures(issueRuns) >= STUCK_RUNS ? [last] : [];
  });
}

/** 原因の id（`<グループ>.<細目>`）が、環境かランナーのせいのものか */
const isEnvironment = (id: string): boolean => /^(?:environment|runner)\./.test(id);
const UNKNOWN_CAUSE = "unclassified.unknown";

/** 実行ごとの id の集まりから、id ごとの実行の数を多い順に並べる（同じ数なら id の順） */
function countRuns(perRun: readonly ReadonlySet<string>[], labelOf: (id: string) => string) {
  const counts = new Map<string, number>();
  for (const ids of perRun) for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
  return [...counts]
    .map(([id, runs]): RunCount => ({ id, label: labelOf(id), runs }))
    .sort((a, b) => b.runs - a.runs || (a.id < b.id ? -1 : 1));
}

const handOffLabel = (id: string): string =>
  Object.hasOwn(APPROVAL_RULE_LABELS, id)
    ? APPROVAL_RULE_LABELS[id as keyof typeof APPROVAL_RULE_LABELS]
    : causeLabel(id);

function personSection(
  login: string | null,
  runs: readonly TeamRun[],
  stalled: readonly WaitingItem[],
  stuck: readonly StuckItem[],
): PersonSection {
  const causes: Set<string>[] = [];
  const environmentCauses: Set<string>[] = [];
  const handOffs: Set<string>[] = [];
  let environmentRuns = 0;
  for (const run of runs) {
    const { cause } = run;
    if (cause !== null && isEnvironment(cause)) environmentRuns += 1;
    const all = [...run.attemptCauses, ...(cause === null ? [] : [cause])];
    causes.push(new Set(all.filter((id) => !isEnvironment(id))));
    environmentCauses.push(new Set(all.filter(isEnvironment)));
    const reasons = new Set(run.handOffRules);
    if (cause !== null && !isEnvironment(cause) && run.status !== "returned") reasons.add(cause);
    handOffs.push(reasons);
  }
  return {
    login,
    runs: runs.length,
    environmentRuns,
    causes: countRuns(causes, causeLabel).slice(0, TOP_CAUSES),
    environmentCauses: countRuns(environmentCauses, causeLabel),
    handOffs: countRuns(handOffs, handOffLabel),
    stalled,
    stuck,
    firstAttemptPasses: [
      ...new Set(runs.flatMap((run) => (run.firstAttemptPassed ? [run.issue.number] : []))),
    ].sort((a, b) => a - b),
  };
}

/** ログイン名の順（大文字と小文字を分けない。同じなら文字コードの順）。「不明」は最後。件数には依らない */
function compareLogins(a: string | null, b: string | null): number {
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  return x < y ? -1 : x > y ? 1 : a < b ? -1 : a > b ? 1 : 0;
}

/** Issue の題名。手元の新しい記録 → 置き場所で読んだもの。なければ null */
function titleOf(
  url: string,
  issues: ReadonlyMap<string, readonly TeamRun[]>,
  titles: ReadonlyMap<string, string>,
): string | null {
  const key = issueKey(url);
  const recorded = issues.get(key)?.findLast((run) => run.issue.title !== null);
  return recorded?.issue.title ?? titles.get(key) ?? null;
}

export function buildTeamDashboard(input: DashboardInput): TeamDashboard {
  const { now, period } = input;
  const issues = byIssue(input.runs);
  const lastRunOf = (url: string): TeamRun | undefined => issues.get(issueKey(url))?.at(-1);
  const inRange = input.runs.filter((run) => inPeriod(run.startedAt, period));
  /** 題名は、手元の新しい記録 → 置き場所で読んだもの */
  const titled = (issue: TeamRun["issue"]): TeamRun["issue"] => ({
    ...issue,
    title: titleOf(issue.url, issues, input.titles),
  });

  const waiting = input.waiting.items
    .map(({ item, issueUrl }) => ({
      item: {
        ...item,
        title: item.title ?? titleOf(issueUrl, issues, input.titles),
        waitSeconds:
          item.since === null
            ? null
            : Math.max(0, Math.round((now.getTime() - Date.parse(item.since)) / 1000)),
      } satisfies WaitingItem,
      run: lastRunOf(issueUrl),
    }))
    // 長く待っているものから。時刻がわからないものは最後
    .sort(
      (a, b) =>
        (b.item.waitSeconds ?? -1) - (a.item.waitSeconds ?? -1) || a.item.number - b.item.number,
    );

  const stuck = stuckCandidates(input.runs)
    .filter((run) => input.open.issueUrls.has(run.issue.url))
    .map((run) => {
      const cause = run.cause ?? UNKNOWN_CAUSE;
      return {
        item: {
          ...issueRef(titled(run.issue)),
          consecutiveFailures: trailingFailures(issues.get(issueKey(run.issue.url)) ?? []),
          lastRunAt: run.startedAt,
          lastCause: cause,
          lastCauseLabel: causeLabel(cause),
        } satisfies StuckItem,
        run,
      };
    })
    .sort(
      (a, b) =>
        b.item.consecutiveFailures - a.item.consecutiveFailures || a.item.number - b.item.number,
    );
  // 待ちのラベルが付いているものは、人ごとの欄で二重に出さない
  const waitingKeys = new Set(input.waiting.items.map((w) => issueKey(w.issueUrl)));
  const stuckOnly = stuck.filter(({ run }) => !waitingKeys.has(issueKey(run.issue.url)));

  const perIssue = [...byIssue(inRange).values()]
    .map((issueRuns): OutcomeIssue => {
      const last = issueRuns.at(-1) as TeamRun;
      const pullRequests = issueRuns.flatMap((run) => run.pullRequest ?? []);
      const sum = (of: (run: TeamRun) => number): number =>
        issueRuns.reduce((total, run) => total + of(run), 0);
      return {
        ...issueRef(titled(last.issue)),
        outcome: outcomeOf(last, input.pullRequests),
        runs: issueRuns.length,
        attempts: sum((run) => run.attempts),
        costUsd: sum((run) => run.costUsd),
        durationSeconds: Math.round(sum((run) => run.durationMs) / 1000),
        pullRequests: pullRequests.map((url) => ({
          name: pullRequestLabel(url),
          url: webUrl(url),
        })),
      };
    })
    .sort((a, b) => a.number - b.number || ((a.url ?? "") < (b.url ?? "") ? -1 : 1));
  const byOutcome = Object.fromEntries(ISSUE_OUTCOMES.map((o) => [o, 0])) as Record<
    IssueOutcome,
    number
  >;
  for (const issue of perIssue) byOutcome[issue.outcome] += 1;

  const logins = new Set<string | null>([
    ...inRange.map((run) => run.login),
    ...waiting.flatMap(({ run }) => (run === undefined ? [] : [run.login])),
    ...stuckOnly.map(({ run }) => run.login),
  ]);

  return {
    version: DASHBOARD_VERSION,
    layer: "team",
    generatedAt: now.toISOString(),
    period: {
      since: period.since?.toISOString() ?? null,
      until: period.until?.toISOString() ?? null,
    },
    skippedRuns: input.skippedRuns,
    sources: input.sources,
    waiting: { complete: input.waiting.complete, items: waiting.map(({ item }) => item) },
    outcomes: {
      runs: inRange.length,
      issues: perIssue.length,
      byOutcome,
      costUsd: statsOf(perIssue.map((issue) => issue.costUsd)),
      perIssue,
    },
    stuck: { complete: input.open.complete, items: stuck.map(({ item }) => item) },
    people: [...logins].sort(compareLogins).map((login) =>
      personSection(
        login,
        inRange.filter((run) => run.login === login),
        waiting.filter(({ run }) => run?.login === login).map(({ item }) => item),
        stuckOnly.filter(({ run }) => run.login === login).map(({ item }) => item),
      ),
    ),
  };
}

/** JSON にする。題名は書かない（ページを作る人が読む HTML にだけ出す） */
export function formatTeamData(dashboard: TeamDashboard): string {
  return `${JSON.stringify(dashboard, (key, value) => (key === "title" ? undefined : value), 2)}\n`;
}

// ---- 置き場所から読む ----

/** 置き場所 1 つと、そこに Issue がある実行 */
type Place = { readonly open: () => Forge; readonly runs: readonly TeamRun[] };

/** 実行の置き場所を分ける。お試しモードの実行はプロジェクトごとの手元の置き場所、ほかは origin から決まる置き場所 */
function placesOf(runs: readonly TeamRun[], cwd: string, repo: string | undefined): Place[] {
  const local = new Map<string, TeamRun[]>();
  const remote: TeamRun[] = [];
  for (const run of runs) {
    if (isLocalPullRequestUrl(run.issue.url)) {
      local.set(run.projectDir, [...(local.get(run.projectDir) ?? []), run]);
    } else remote.push(run);
  }
  const places: Place[] = [...local].map(([projectDir, projectRuns]) => ({
    open: () => new LocalForge({ repoRoot: cwd, projectDir, issueLabels: [] }),
    runs: projectRuns,
  }));
  // お試しモードだけの clone では、GitHub などに問い合わせない
  if (remote.length > 0 || places.length === 0) {
    places.push({ open: () => openForge({ cwd, repo }), runs: remote });
  }
  return places;
}

type Warn = (what: string, reason: string) => void;

type Now = Pick<DashboardInput, "waiting" | "open">;

/** いま人を待っているものと、詰まっている候補が開いているかを、置き場所から読む。読めないものは理由を warn に知らせる */
function readNow(places: readonly Place[], warn: Warn): Now {
  const items: WaitingInput[] = [];
  const openIssues = new Set<string>();
  let waitingComplete = true;
  let openComplete = true;
  const attempt = <T>(what: string, read: () => T): T | null => {
    try {
      return read();
    } catch (error) {
      if (!(error instanceof ForgeError)) throw error;
      warn(what, error.message);
      return null;
    }
  };
  for (const place of places) {
    const forge = attempt("置き場所", place.open);
    if (forge === null) {
      waitingComplete = false;
      openComplete = false;
      continue;
    }
    const waitingIssues = new Map<number, WaitingInput["item"] & { issueUrl: string }>();
    for (const label of Object.keys(WAITING_LABELS)) {
      const issues = attempt(`ラベル ${label} の Issue`, () => forge.listOpenIssues([label]));
      if (issues === null) {
        waitingComplete = false;
        continue;
      }
      for (const issue of issues) {
        const events = attempt(`Issue #${issue.number} のラベルの時刻`, () =>
          forge.labelEvents(issue.number, label),
        );
        const at = events?.at(-1)?.createdAt ?? null;
        const known = waitingIssues.get(issue.number);
        const since =
          known === undefined || known.since === null
            ? at
            : at === null || Date.parse(known.since) <= Date.parse(at)
              ? known.since
              : at;
        waitingIssues.set(issue.number, {
          ...issueRef(issue),
          labels: [...(known?.labels ?? []), label],
          since,
          issueUrl: issue.url,
        });
      }
    }
    for (const { issueUrl, ...item } of waitingIssues.values()) items.push({ item, issueUrl });

    // PR は、開いている PR のブランチを 1 回で読み、Okloom の実行が作ったものだけを 1 件ずつ読む
    const byBranch = new Map(
      place.runs.flatMap((run) => (run.pullRequest === null ? [] : [[run.branch, run]])),
    );
    const heads =
      byBranch.size === 0 ? [] : attempt("開いている PR", () => forge.listOpenPullRequestHeads());
    if (heads === null) waitingComplete = false;
    for (const head of new Set(heads ?? [])) {
      const run = byBranch.get(head);
      const url = run?.pullRequest ?? null;
      if (run === undefined || url === null) continue;
      const read = attempt(`PR ${pullRequestLabel(url)}`, () => ({
        view: forge.viewPullRequest(url),
        timeline: forge.pullRequestTimeline(url),
      }));
      if (read === null) {
        waitingComplete = false;
        continue;
      }
      // 実行が終わっていれば、開いている PR を動かすのは人だけ（承認判定・自動マージで人に回したもの、--no-merge と
      // お試しモードのもの）。実行中の PR は、人に回す印が付いているときだけ
      const handedOff = read.view.labels.includes(LABEL_NEEDS_REVIEW);
      if (read.view.state !== "OPEN" || (run.status === "running" && !handedOff)) continue;
      items.push({
        item: {
          kind: "pull_request",
          number: read.timeline.number,
          name: pullRequestLabel(url),
          url: webUrl(url),
          title: run.issue.title,
          labels: handedOff ? [LABEL_NEEDS_REVIEW] : [],
          since: read.timeline.createdAt,
        },
        issueUrl: run.issue.url,
      });
    }

    for (const { issue } of stuckCandidates(place.runs)) {
      const state = attempt(`Issue #${issue.number} の状態`, () => forge.issueState(issue.number));
      if (state === null) openComplete = false;
      else if (state === "OPEN") openIssues.add(issue.url);
    }
  }
  return {
    waiting: { complete: waitingComplete, items },
    open: { complete: openComplete, issueUrls: openIssues },
  };
}

/** 集めた行だけの実行など、題名のわからない Issue の題名を読む。読めなければ、番号だけを出すことを知らせる */
function readTitles(
  runs: readonly TeamRun[],
  now: Now,
  period: Period,
  forge: () => Forge,
  warn: Warn,
): Map<string, string> {
  const shown = [
    ...runs.filter((run) => inPeriod(run.startedAt, period)),
    ...stuckCandidates(runs).filter((run) => now.open.issueUrls.has(run.issue.url)),
  ].map((run) => run.issue);
  const issues = byIssue(runs);
  const titles = new Map<string, string>();
  for (const { item, issueUrl } of now.waiting.items) {
    if (item.kind === "issue" && item.title !== null) titles.set(issueKey(issueUrl), item.title);
    const run = issues.get(issueKey(issueUrl))?.at(-1);
    if (item.title === null && run !== undefined) shown.push(run.issue);
  }
  const missing = new Map(
    shown
      .filter(({ url }) => titleOf(url, issues, titles) === null)
      .map((issue) => [issueKey(issue.url), issue.number]),
  );
  const failed: string[] = [];
  for (const [key, number] of missing) {
    try {
      titles.set(key, forge().issueContent(number).title);
    } catch (error) {
      if (!(error instanceof ForgeError)) throw error;
      failed.push(error.message);
    }
  }
  if (failed.length > 0) {
    warn(`Issue ${failed.length} 件の題名（番号だけを出します）`, failed[0] ?? "");
  }
  return titles;
}

/** 行を集めるリポジトリから、ほかの clone の実行を読む。読めなければ理由を知らせ、この clone の記録だけにする */
async function readCollected(
  input: {
    readonly root: string;
    readonly base: string | undefined;
    readonly repo: string | undefined;
    readonly env: NodeJS.ProcessEnv;
  },
  warn: Warn,
): Promise<{ readonly runs: readonly TeamRun[]; readonly sources: TeamSources }> {
  const { root, env } = input;
  const failed = (reason: string) => {
    warn("ほかの clone の実行（この clone の記録だけで作ります）", reason);
    return { runs: [], sources: { ...LOCAL_ONLY, collected: "failed" as const } };
  };
  try {
    const { repoRoot, settings } = readProjectSettings(root, input.base, env, true);
    const sent = await readSentRows({ repoRoot, settings, env });
    if (sent === null) return { runs: [], sources: LOCAL_ONLY };
    const { clones, unreadableRows, unreadableRefs } = sent;
    let url: string | null = null;
    if (clones.some(({ rows }) => rows.length > 0)) {
      try {
        url = openForge({ cwd: root, repo: input.repo, env }).repositoryUrl?.() ?? null;
      } catch (error) {
        if (!(error instanceof ForgeError)) throw error;
        // 置き場所につながらなくても、origin の URL から選べる
        const origin = parseRemoteUrl(gitConfig(root, "remote.origin.url", env) ?? "");
        if (origin === null || input.repo !== undefined) return failed(error.message);
        url = `https://${origin.host}/${origin.path}`;
      }
    }
    const read = clones.map(({ own, rows }) => ({ own, ...teamRunsOfRows(rows, url ?? "") }));
    return {
      // 同じ実行 ID は後の一覧を使う。この clone の分が最後なので、ほかの人の行で置き換わらない
      runs: mergeTeamRuns(...read.map(({ runs }) => runs)),
      sources: {
        collected: "read",
        otherClones: read.filter(({ own, runs }) => !own && runs.length > 0).length,
        unreadableRows,
        unreadableRefs,
        otherRepositoryRows: read.reduce((sum, r) => sum + r.otherRepositoryRows, 0),
      },
    };
  } catch (error) {
    return failed(withoutUserinfo(error instanceof Error ? error.message : String(error)));
  }
}

// ---- コマンド ----

export const DASHBOARD_HELP = `使い方: okloom dashboard [オプション]

チームのページ（HTML 1 枚。${TEAM_PAGE_FILE}）と、同じ数の JSON（${TEAM_DATA_FILE}）を手元に書く（docs/decisions.md「#349」）。
出すもの：いま人を待っているもの、期間の中の結末、詰まっている Issue（続けて ${STUCK_RUNS} 回以上うまくいかなかった開いている
Issue）、1 件あたりの費用（概算）、起動した人ごとの手がかり（多い失敗の原因・人に回った理由・止まっているもの・
1 回目の試行で合格した Issue）。人ごとの件数は参考値で、困っている人を助けるためのもの。人の評価には使わない。

材料は、この clone の実行記録（git の共通ディレクトリの下の okloom/runs/）と、置き場所（GitHub・GitLab）のいまの
ラベルと PR。okloom rules などが作った PR は入らない。
行を集めるリポジトリ（設定の dashboard.repository か、git の設定 okloom.dashboardRepository）を決めていれば、そこに
送られた、同じリポジトリのほかの clone の実行も合わせる。題名は、ページを作る人の権限でその場で読む。読めない行は
除いて、数をページに出す。集めるリポジトリを読めなければ、この clone の記録だけで作る。
ページは外部のものを読み込まず、ファイルのまま開ける。ログイン名と Issue の題名が入る（JSON に題名は入れない）。
どこにも送らず、実行記録・PR・Issue は書き換えない。

サブコマンド:
  send   実行の要約の行を、チームの非公開のリポジトリに送る（詳しくは okloom dashboard send --help）

部署と会社のページ（数だけ。詳しくは okloom dashboard --layer department --help）:
  okloom dashboard --layer department|company --from <URL>

終了コード: 0 = 書いた、1 = 書けなかった（実行記録の置き場所がわからない、引数の誤り、書き込めない）
置き場所を読めなかったときは、理由を標準エラーに出し、読めた分だけでページを書く。

オプション:
  --since <時刻>   この時刻以後に始めた実行を数える（既定: --until の ${DEFAULT_DAYS} 日前。例: 2026-12-01）
  --until <時刻>   この時刻より前に始めた実行を数える（既定: いま）
  --out <場所>     書くディレクトリ（既定: git の共通ディレクトリの下の okloom/dashboard/）
  --root <dir>     プロジェクトの場所（既定: いまのディレクトリ）。行を集めるリポジトリの設定を読む
  --base <branch>  設定を読むベースのブランチ（既定: origin の既定のブランチ）
  --repo <o/r>     Issue と PR を読むリポジトリ（既定: origin から決める）
  -h, --help       この説明を表示する

環境変数:
  OKLOOM_GH        gh の代わりに起動するコマンド（GitHub）
  OKLOOM_GLAB      glab の代わりに起動するコマンド（GitLab）
`;

/** `okloom dashboard` の入口。終了コードを返す */
export async function dashboardCommand(
  args: readonly string[],
  output: Output,
  cwd: string = process.cwd(),
  now: Date = new Date(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const messageOf = (error: unknown): string =>
    error instanceof Error ? error.message : String(error);
  let values: {
    since?: string;
    until?: string;
    out?: string;
    repo?: string;
    root?: string;
    base?: string;
    help?: boolean;
  };
  let period: Period;
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        since: { type: "string" },
        until: { type: "string" },
        out: { type: "string" },
        repo: { type: "string" },
        root: { type: "string" },
        base: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: false,
    }));
    if (values.help === true) {
      output.stdout(DASHBOARD_HELP);
      return 0;
    }
    const until = parseTime(values.until, "until");
    period = {
      since:
        parseTime(values.since, "since") ??
        new Date((until ?? now).getTime() - DEFAULT_DAYS * 24 * 60 * 60 * 1000),
      until,
    };
  } catch (error) {
    output.stderr(`okloom dashboard: ${messageOf(error)}\n\n${DASHBOARD_HELP}`);
    return 1;
  }

  let runsDir: string;
  try {
    runsDir = runsDirOf(cwd);
  } catch (error) {
    output.stderr(`okloom dashboard: ${messageOf(error)}\n`);
    return 1;
  }
  const { runs, skipped } = readRunRecords(runsDir);
  for (const s of skipped) {
    output.stderr(
      `読み飛ばしました: ${s.runId}/${s.file}${s.line === null ? "" : `:${s.line}`}: ${s.reason}\n`,
    );
  }
  const warn = (what: string, reason: string): void =>
    output.stderr(`okloom dashboard: ${what}を読めません: ${reason}\n`);
  const root = resolve(cwd, values.root ?? ".");
  const collected = await readCollected({ root, base: values.base, repo: values.repo, env }, warn);
  const teamRuns = mergeTeamRuns(
    collected.runs,
    runs.flatMap((loaded) => teamRunOf(loaded) ?? []),
  );
  let pullRequests: Map<string, PullRequestTimeline>;
  try {
    pullRequests = readPullRequests(
      teamRuns.filter((run) => inPeriod(run.startedAt, period)),
      cwd,
      values.repo,
      (url, reason) =>
        warn(`PR の経過（結末を「${OUTCOME_LABELS.unknown}」に数えます）: ${url} `, reason),
    );
  } catch (error) {
    output.stderr(`okloom dashboard: ${messageOf(error)}\n`);
    return 1;
  }
  const current = readNow(placesOf(teamRuns, cwd, values.repo), warn);
  let forge: Forge | undefined;
  const titles = readTitles(
    teamRuns,
    current,
    period,
    () => {
      forge ??= openForge({ cwd, repo: values.repo });
      return forge;
    },
    warn,
  );
  const dashboard = buildTeamDashboard({
    runs: teamRuns,
    sources: collected.sources,
    titles,
    skippedRuns: new Set(skipped.filter((s) => s.line === null).map((s) => s.runId)).size,
    pullRequests,
    ...current,
    period,
    now,
  });

  const dir =
    values.out === undefined ? join(runsDir, "..", "dashboard") : resolve(cwd, values.out);
  const page = join(dir, TEAM_PAGE_FILE);
  const data = join(dir, TEAM_DATA_FILE);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(page, formatTeamPage(dashboard));
    writeFileSync(data, formatTeamData(dashboard));
  } catch (error) {
    output.stderr(`okloom dashboard: 書けません: ${messageOf(error)}\n`);
    return 1;
  }
  const { sources } = dashboard;
  if (sources.collected === "read") {
    const left = [
      ...(sources.unreadableRows > 0 ? [`読めない行 ${sources.unreadableRows} 行`] : []),
      ...(sources.unreadableRefs > 0 ? [`読めない参照 ${sources.unreadableRefs} 個`] : []),
      ...(sources.otherRepositoryRows > 0
        ? [`ほかのリポジトリの行 ${sources.otherRepositoryRows} 行`]
        : []),
    ];
    output.stdout(
      `ほかの clone ${sources.otherClones} 個の実行も合わせました${left.length === 0 ? "" : `（除いたもの: ${left.join("、")}）`}\n`,
    );
  }
  output.stdout(
    `チームのページ: ${page}\n同じ数の JSON: ${data}\n` +
      `人を待っているもの ${dashboard.waiting.items.length} 件、詰まっている Issue ${dashboard.stuck.items.length} 件、` +
      `期間の中の Issue ${dashboard.outcomes.issues} 件\n` +
      "ログイン名と Issue の題名が入っています。人ごとの欄は、困っている人を助けるためのもので、人の評価には使わないでください\n",
  );
  return 0;
}
