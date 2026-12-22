/**
 * `okloom dashboard`：チームのページ（HTML 1 枚）と、同じ数の JSON を手元のファイルに書く（docs/decisions.md「#349」）。
 *
 * 出すもの：いま人を待っているもの・期間の中の結末・詰まっている Issue・1 件あたりの費用・起動した人ごとの手がかり。
 * 材料はこの clone の実行記録（records.ts）と、置き場所の口（forge.ts）で読むいまのラベルと PR の経過。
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
import {
  attemptCause,
  type Cause,
  causeLabel,
  classifyFailure,
  isRunFailure,
} from "./failure-causes.ts";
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
  computeMetrics,
  type IssueOutcome,
  inPeriod,
  OUTCOME_LABELS,
  type Period,
  parseTime,
  pullRequestLabel,
  readPullRequests,
  type Stats,
} from "./metrics.ts";
import { openForge } from "./open-forge.ts";
import { type LoadedRun, type RunRecord, readRunRecords, runsDirOf } from "./records.ts";

/** JSON の版。形を変えたら上げる */
export const DASHBOARD_VERSION = 1;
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
  readonly title: string;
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

export type TeamDashboard = {
  readonly version: typeof DASHBOARD_VERSION;
  readonly layer: "team";
  readonly generatedAt: string;
  readonly period: { readonly since: string | null; readonly until: string | null };
  /** 読み飛ばした実行記録の数（run.json がない・形が崩れている） */
  readonly skippedRuns: number;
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
  /** 期間で絞る前の実行（records.ts の並び＝古い順） */
  readonly runs: readonly LoadedRun[];
  readonly skippedRuns: number;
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

const issueRef = (issue: { number: number; url: string; title: string }): ItemRef => ({
  kind: "issue",
  number: issue.number,
  name: `#${issue.number}`,
  url: webUrl(issue.url),
  title: issue.title,
});

/** `okloom run` の実行を Issue ごとに分ける（Issue の URL で分ける。中は古い順） */
function byIssueUrl(runs: readonly LoadedRun[]): Map<string, LoadedRun[]> {
  const map = new Map<string, LoadedRun[]>();
  for (const loaded of runs) {
    if (loaded.run.eval !== null) continue;
    const list = map.get(loaded.run.issue.url);
    if (list === undefined) map.set(loaded.run.issue.url, [loaded]);
    else list.push(loaded);
  }
  return map;
}

/** 最後から続けて、PR にならずに終わった実行。人に回した・戻した・ランナーが失敗した */
function trailingFailures(issueRuns: readonly LoadedRun[]): number {
  const isFailure = ({ run }: LoadedRun): boolean =>
    run.status === "needs_human" || run.status === "returned" || run.status === "failed";
  return issueRuns.length - 1 - issueRuns.findLastIndex((loaded) => !isFailure(loaded));
}

/** 続けて STUCK_RUNS 回以上うまくいかなかった Issue の、最後の実行。開いているかは呼ぶ側が置き場所で確かめる */
export function stuckCandidates(runs: readonly LoadedRun[]): RunRecord[] {
  return [...byIssueUrl(runs).values()].flatMap((issueRuns) => {
    const last = issueRuns.at(-1);
    return last !== undefined && trailingFailures(issueRuns) >= STUCK_RUNS ? [last.run] : [];
  });
}

const isEnvironment = ({ group }: Cause): boolean => group === "environment" || group === "runner";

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
  runs: readonly LoadedRun[],
  stalled: readonly WaitingItem[],
  stuck: readonly StuckItem[],
): PersonSection {
  const causes: Set<string>[] = [];
  const environmentCauses: Set<string>[] = [];
  const handOffs: Set<string>[] = [];
  let environmentRuns = 0;
  for (const loaded of runs) {
    const { run } = loaded;
    const final = isRunFailure(run) ? classifyFailure(loaded).cause : null;
    if (final !== null && isEnvironment(final)) environmentRuns += 1;
    const all: Cause[] = run.attempts.flatMap((attempt) => attemptCause(loaded, attempt) ?? []);
    if (final !== null) all.push(final);
    causes.push(new Set(all.filter((c) => !isEnvironment(c)).map((c) => c.id)));
    environmentCauses.push(new Set(all.filter(isEnvironment).map((c) => c.id)));
    const reasons = new Set<string>();
    if (run.approval?.autoMerge === false) for (const h of run.approval.hits) reasons.add(h.rule);
    if (final !== null && !isEnvironment(final) && run.status !== "returned") reasons.add(final.id);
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
      ...new Set(
        runs.flatMap(({ run }) =>
          run.attempts[0]?.outcome === "passed" ? [run.issue.number] : [],
        ),
      ),
    ].sort((a, b) => a - b),
  };
}

/** ログイン名の順（大文字と小文字を分けない。同じなら文字コードの順）。「不明」は最後。件数には依らない */
function compareLogins(a: string | null, b: string | null): number {
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  return x < y ? -1 : x > y ? 1 : a < b ? -1 : a > b ? 1 : 0;
}

export function buildTeamDashboard(input: DashboardInput): TeamDashboard {
  const { now, period } = input;
  const issues = byIssueUrl(input.runs);
  const lastRunOf = (url: string): RunRecord | undefined => issues.get(url)?.at(-1)?.run;
  const inRange = input.runs.filter(
    ({ run }) => run.eval === null && inPeriod(run.startedAt, period),
  );

  const waiting = input.waiting.items
    .map(({ item, issueUrl }) => ({
      item: {
        ...item,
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
      const issueRuns = issues.get(run.issue.url) ?? [];
      const { cause } = classifyFailure(issueRuns.at(-1) as LoadedRun);
      return {
        item: {
          ...issueRef(run.issue),
          consecutiveFailures: trailingFailures(issueRuns),
          lastRunAt: run.startedAt,
          lastCause: cause.id,
          lastCauseLabel: causeLabel(cause.id),
        } satisfies StuckItem,
        run,
      };
    })
    .sort(
      (a, b) =>
        b.item.consecutiveFailures - a.item.consecutiveFailures || a.item.number - b.item.number,
    );
  // 待ちのラベルが付いているものは、人ごとの欄で二重に出さない
  const waitingUrls = new Set(input.waiting.items.map((w) => w.issueUrl));
  const stuckOnly = stuck.filter(({ run }) => !waitingUrls.has(run.issue.url));

  // リバートは部署の層で見るので、ベースブランチの履歴は渡さない
  const metrics = computeMetrics({
    runs: inRange.map((loaded) => loaded.run),
    pullRequests: input.pullRequests,
    commits: [],
    period,
    now,
  });

  const loginOf = (run: RunRecord): string | null => run.launchedBy?.login ?? null;
  const logins = new Set<string | null>([
    ...inRange.map(({ run }) => loginOf(run)),
    ...waiting.flatMap(({ run }) => (run === undefined ? [] : [loginOf(run)])),
    ...stuckOnly.map(({ run }) => loginOf(run)),
  ]);

  return {
    version: DASHBOARD_VERSION,
    layer: "team",
    generatedAt: now.toISOString(),
    period: metrics.period,
    skippedRuns: input.skippedRuns,
    waiting: { complete: input.waiting.complete, items: waiting.map(({ item }) => item) },
    outcomes: {
      runs: metrics.runs.total,
      issues: metrics.issues.total,
      byOutcome: metrics.issues.outcomes,
      costUsd: metrics.issues.costUsd,
      perIssue: metrics.perIssue.map((issue) => ({
        ...issueRef({ number: issue.issue, url: issue.url, title: issue.title }),
        outcome: issue.outcome,
        runs: issue.runs,
        attempts: issue.attempts,
        costUsd: issue.costUsd,
        durationSeconds: issue.durationSeconds,
        pullRequests: issue.pullRequests.map((url) => ({
          name: pullRequestLabel(url),
          url: webUrl(url),
        })),
      })),
    },
    stuck: { complete: input.open.complete, items: stuck.map(({ item }) => item) },
    people: [...logins].sort(compareLogins).map((login) =>
      personSection(
        login,
        inRange.filter(({ run }) => loginOf(run) === login),
        waiting
          .filter(({ run }) => run !== undefined && loginOf(run) === login)
          .map(({ item }) => item),
        stuckOnly.filter(({ run }) => loginOf(run) === login).map(({ item }) => item),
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
type Place = { readonly open: () => Forge; readonly runs: readonly LoadedRun[] };

/** 実行の置き場所を分ける。お試しモードの実行はプロジェクトごとの手元の置き場所、ほかは origin から決まる置き場所 */
function placesOf(runs: readonly LoadedRun[], cwd: string, repo: string | undefined): Place[] {
  const local = new Map<string, LoadedRun[]>();
  const remote: LoadedRun[] = [];
  for (const loaded of runs) {
    const { run } = loaded;
    if (run.eval !== null) continue;
    if (isLocalPullRequestUrl(run.issue.url)) {
      local.set(run.projectDir, [...(local.get(run.projectDir) ?? []), loaded]);
    } else remote.push(loaded);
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

type Now = Pick<DashboardInput, "waiting" | "open">;

/** いま人を待っているものと、詰まっている候補が開いているかを、置き場所から読む。読めないものは理由を warn に知らせる */
function readNow(places: readonly Place[], warn: (what: string, reason: string) => void): Now {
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
      place.runs.flatMap(({ run }) => (run.pullRequest === null ? [] : [[run.branch, run]])),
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

// ---- コマンド ----

export const DASHBOARD_HELP = `使い方: okloom dashboard [オプション]

チームのページ（HTML 1 枚。${TEAM_PAGE_FILE}）と、同じ数の JSON（${TEAM_DATA_FILE}）を手元に書く（docs/decisions.md「#349」）。
出すもの：いま人を待っているもの、期間の中の結末、詰まっている Issue（続けて ${STUCK_RUNS} 回以上うまくいかなかった開いている
Issue）、1 件あたりの費用（概算）、起動した人ごとの手がかり（多い失敗の原因・人に回った理由・止まっているもの・
1 回目の試行で合格した Issue）。人ごとの件数は参考値で、困っている人を助けるためのもの。人の評価には使わない。

材料は、この clone の実行記録（git の共通ディレクトリの下の okloom/runs/）と、置き場所（GitHub・GitLab）のいまの
ラベルと PR。ほかのマシンの実行は入らない。okloom rules などが作った PR も入らない。
ページは外部のものを読み込まず、ファイルのまま開ける。ログイン名と Issue の題名が入る（JSON に題名は入れない）。
どこにも送らず、実行記録・PR・Issue は書き換えない。

サブコマンド:
  send   実行の要約の行を、チームの非公開のリポジトリに送る（詳しくは okloom dashboard send --help）

終了コード: 0 = 書いた、1 = 書けなかった（実行記録の置き場所がわからない、引数の誤り、書き込めない）
置き場所を読めなかったときは、理由を標準エラーに出し、読めた分だけでページを書く。

オプション:
  --since <時刻>   この時刻以後に始めた実行を数える（既定: --until の ${DEFAULT_DAYS} 日前。例: 2026-12-01）
  --until <時刻>   この時刻より前に始めた実行を数える（既定: いま）
  --out <場所>     書くディレクトリ（既定: git の共通ディレクトリの下の okloom/dashboard/）
  --repo <o/r>     Issue と PR を読むリポジトリ（既定: origin から決める）
  -h, --help       この説明を表示する

環境変数:
  OKLOOM_GH        gh の代わりに起動するコマンド（GitHub）
  OKLOOM_GLAB      glab の代わりに起動するコマンド（GitLab）
`;

/** `okloom dashboard` の入口。終了コードを返す */
export function dashboardCommand(
  args: readonly string[],
  output: Output,
  cwd: string = process.cwd(),
  now: Date = new Date(),
): number {
  const messageOf = (error: unknown): string =>
    error instanceof Error ? error.message : String(error);
  let values: { since?: string; until?: string; out?: string; repo?: string; help?: boolean };
  let period: Period;
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        since: { type: "string" },
        until: { type: "string" },
        out: { type: "string" },
        repo: { type: "string" },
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
  const inRange = runs.filter(({ run }) => run.eval === null && inPeriod(run.startedAt, period));
  let pullRequests: Map<string, PullRequestTimeline>;
  try {
    pullRequests = readPullRequests(
      inRange.map(({ run }) => run),
      cwd,
      values.repo,
      (url, reason) =>
        warn(`PR の経過（結末を「${OUTCOME_LABELS.unknown}」に数えます）: ${url} `, reason),
    );
  } catch (error) {
    output.stderr(`okloom dashboard: ${messageOf(error)}\n`);
    return 1;
  }
  const dashboard = buildTeamDashboard({
    runs,
    skippedRuns: new Set(skipped.filter((s) => s.line === null).map((s) => s.runId)).size,
    pullRequests,
    ...readNow(placesOf(runs, cwd, values.repo), warn),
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
  output.stdout(
    `チームのページ: ${page}\n同じ数の JSON: ${data}\n` +
      `人を待っているもの ${dashboard.waiting.items.length} 件、詰まっている Issue ${dashboard.stuck.items.length} 件、` +
      `期間の中の Issue ${dashboard.outcomes.issues} 件\n` +
      "ログイン名と Issue の題名が入っています。人ごとの欄は、困っている人を助けるためのもので、人の評価には使わないでください\n",
  );
  return 0;
}
