/**
 * 組織のダッシュボードの部署と会社の層のコマンド（docs/decisions.md「#349」の 3/3）。
 *
 * `okloom dashboard --layer department`・`--layer company` が、届いた集計から、ページ（HTML 1 枚）と同じ数の JSON を書く。
 * どこにも送らない（送るのは summary-send.ts）。
 *
 * ページの数は `buildUpperDashboard` が入力だけから決める（決定論。時刻も渡す）。届いていないものを 0 と見せないように、
 * どの合計にも「何件中の何件の分か」を持たせる。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Output } from "./cli.ts";
import { messageOf, SendError } from "./dashboard-send.ts";
import { formatUpperPage } from "./dashboard-upper-html.ts";
import { causeLabel } from "./failure-causes.ts";
import { runsDirOf } from "./records.ts";
import {
  bucketStart,
  nextStart,
  RECOUNT_WEEKS,
  type Summary,
  type SummaryEval,
  sumTotals,
  type Totals,
  type Unit,
} from "./summary.ts";
import { type Arrived, PLAN_FILE, readSummaries, withWorkDir } from "./summary-send.ts";

/** JSON の版。形を変えたら上げる */
export const UPPER_VERSION = 1;
export const UPPER_TREND = { week: RECOUNT_WEEKS, month: 12 } as const;

export type Layer = "department" | "company";
const LAYERS: readonly string[] = ["department", "company"] satisfies Layer[];
export const LAYER_LABELS: Readonly<Record<Layer, { page: string; source: string }>> = {
  department: { page: "部署のページ", source: "リポジトリ" },
  company: { page: "会社のページ", source: "部署" },
};

/** 数の出どころ 1 つ（部署のページではリポジトリ、会社のページでは部署） */
export type SourceRow = {
  readonly name: string;
  /** 集計を作った時刻。一度も届いていなければ null */
  readonly generatedAt: string | null;
  /** 選んだ月の数。届いていない・その月の数がなければ null（0 とは分ける） */
  readonly totals: Totals | null;
  /** 選んだ月に実行のあったリポジトリの数（部署のページでは 1 か 0） */
  readonly repositories: number;
};

export type TrendPoint = {
  readonly start: string;
  /** この期間の数がある出どころの数 */
  readonly counted: number;
  readonly repositories: number;
  readonly totals: Totals;
};

/** 同じ事例の組を採点した結果。違う組の点数は並べて比べられないので、組ごとに分ける */
export type EvalGroup = {
  readonly caseSet: string;
  readonly cases: number;
  readonly results: readonly (Omit<SummaryEval, "caseSet" | "cases"> & {
    readonly repository: string;
  })[];
};

export type UpperDashboard = {
  readonly version: typeof UPPER_VERSION;
  readonly layer: Layer;
  readonly name: string | null;
  readonly generatedAt: string;
  /** 数える月の始まりの日（UTC） */
  readonly month: string;
  /** 月の途中か */
  readonly partial: boolean;
  readonly monthlyBudgetUsd: number | null;
  /** 来るはずのものと、届いたもの。名前の順 */
  readonly sources: readonly SourceRow[];
  readonly unreadable: number;
  /** 同じ名前で 2 つ以上届いた部署。二重に数えていることがある */
  readonly duplicates: readonly string[];
  readonly totals: Totals;
  readonly trend: { readonly unit: Unit; readonly points: readonly TrendPoint[] };
  /** 選んだ月の失敗の原因（部署のページだけ）。多い順 */
  readonly causes: readonly {
    readonly id: string;
    readonly label: string;
    readonly runs: number;
  }[];
  readonly evals: readonly EvalGroup[];
};

type Bucket = { readonly start: string; readonly totals: Totals; readonly repositories?: number };
/** 期間に実行のあったリポジトリの数。リポジトリの集計は数を持たないので、実行の数から決める */
const activeOf = (bucket: Bucket): number =>
  bucket.repositories ?? (bucket.totals.runs > 0 ? 1 : 0);
const nameOf = (summary: Summary): string =>
  summary.kind === "repository" ? summary.repository : summary.name;

export function buildUpperDashboard(input: {
  readonly layer: Layer;
  readonly arrived: Arrived<Summary>;
  /** 数える月の始まりの日 */
  readonly month: string;
  readonly now: Date;
}): UpperDashboard {
  const { layer, arrived, month, now } = input;
  const { summaries, plan } = arrived;
  const same = (a: string, b: string): boolean =>
    layer === "department" ? a.toLowerCase() === b.toLowerCase() : a === b;
  const bucket = (list: readonly Bucket[], start: string) => list.find((b) => b.start === start);

  const rows: SourceRow[] = summaries.map((summary) => {
    const found = bucket(summary.months, month);
    return {
      name: nameOf(summary),
      generatedAt: summary.generatedAt,
      totals: found?.totals ?? null,
      repositories: found === undefined ? 0 : activeOf(found),
    };
  });
  for (const name of plan.expected) {
    if (!rows.some((row) => same(row.name, name))) {
      rows.push({ name, generatedAt: null, totals: null, repositories: 0 });
    }
  }
  rows.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const unit: Unit = layer === "department" ? "week" : "month";
  const listOf = (summary: Summary): readonly Bucket[] =>
    summary.kind === "repository" && unit === "week" ? summary.weeks : summary.months;
  const monthEnd = Date.parse(nextStart(month, "month"));
  const starts: string[] = [];
  let start = bucketStart(Math.min(now.getTime(), monthEnd - 1), unit);
  while (starts.length < UPPER_TREND[unit]) {
    starts.unshift(start);
    start = bucketStart(Date.parse(start) - 1, unit);
  }

  const causes = new Map<string, number>();
  const groups = new Map<string, EvalGroup["results"][number][]>();
  const cases = new Map<string, number>();
  for (const summary of summaries) {
    if (summary.kind !== "repository") continue;
    for (const { id, runs } of summary.months.find((b) => b.start === month)?.causes ?? []) {
      causes.set(id, (causes.get(id) ?? 0) + runs);
    }
    for (const { caseSet, cases: size, ...rest } of summary.evals) {
      cases.set(caseSet, size);
      groups.set(caseSet, [
        ...(groups.get(caseSet) ?? []),
        { ...rest, repository: summary.repository },
      ]);
    }
  }
  const latest = (list: EvalGroup["results"]): number =>
    Math.max(...list.map((r) => Date.parse(r.finishedAt)));

  return {
    version: UPPER_VERSION,
    layer,
    name: plan.name,
    generatedAt: now.toISOString(),
    month,
    partial: now.getTime() < monthEnd,
    monthlyBudgetUsd: plan.monthlyBudgetUsd,
    sources: rows,
    unreadable: arrived.unreadable,
    duplicates: [
      ...new Set(rows.map(({ name }) => name).filter((name, i, all) => all.indexOf(name) !== i)),
    ],
    totals: sumTotals(rows.flatMap(({ totals }) => totals ?? [])),
    trend: {
      unit,
      points: starts.map((at) => {
        const found = summaries.flatMap((summary) => bucket(listOf(summary), at) ?? []);
        return {
          start: at,
          counted: found.length,
          repositories: found.reduce((sum, b) => sum + activeOf(b), 0),
          totals: sumTotals(found.map((b) => b.totals)),
        };
      }),
    },
    causes: [...causes]
      .map(([id, runs]) => ({ id, label: causeLabel(id), runs }))
      .sort((a, b) => b.runs - a.runs || (a.id < b.id ? -1 : 1)),
    evals: [...groups]
      .sort(([, a], [, b]) => latest(b) - latest(a))
      .map(([caseSet, results]) => ({
        caseSet,
        cases: cases.get(caseSet) ?? 0,
        results: results.sort((a, b) => Date.parse(b.finishedAt) - Date.parse(a.finishedAt)),
      })),
  };
}

// ---- コマンド ----

export const UPPER_PAGE_HELP = `使い方: okloom dashboard --layer department|company --from <URL> [オプション]

部署か会社の非公開のリポジトリに届いた集計から、ページ（HTML 1 枚）と同じ数の JSON を手元に書く（docs/decisions.md「#349」）。
部署のページ：リポジトリごとの自動マージ率とリバート率・費用の推移・失敗の原因・ハーネスの版ごとの採点の点数。
会社のページ：部署ごとの使われ方・費用の合計と予算・人に回った割合・止めた操作の数・検証の記録の付いた変更の割合。
届いていない集計は 0 とせず、「届いていない」と示す。どこにも送らない。

リポジトリの既定のブランチの ${PLAN_FILE} に、人が次を書ける（どれも省ける。予算は示すだけで、何も止めない）：
  { "name": "部署の名前", "monthlyBudgetUsd": 500, "expected": ["github.com/acme/api"] }
expected は集計が来るはずのもの（部署ではリポジトリの <ホスト>/<パス>、会社では部署の名前）。

終了コード: 0 = 書いた、1 = 書けなかった

オプション:
  --from <URL>       読むリポジトリ
  --month <YYYY-MM>  数える月（UTC。既定: いまの月）
  --out <場所>       書くディレクトリ（既定: clone の中なら git の共通ディレクトリの下の okloom/dashboard/、外ならいまのディレクトリ）
  -h, --help         この説明を表示する
`;

function pageDirOf(cwd: string): string {
  try {
    return join(runsDirOf(cwd), "..", "dashboard");
  } catch {
    return cwd;
  }
}

/** `okloom dashboard --layer <層>` の入口。終了コードを返す */
export async function upperPageCommand(
  args: readonly string[],
  output: Output,
  cwd: string = process.cwd(),
  now: Date = new Date(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const fail = (message: string): number => {
    output.stderr(`okloom dashboard: ${message}\n`);
    return 1;
  };
  try {
    const { values } = parseArgs({
      args: [...args],
      options: {
        layer: { type: "string" },
        from: { type: "string" },
        month: { type: "string" },
        out: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: false,
    });
    if (values.help === true) {
      output.stdout(UPPER_PAGE_HELP);
      return 0;
    }
    if (values.layer === undefined || !LAYERS.includes(values.layer)) {
      return fail("--layer は department か company にしてください");
    }
    const layer = values.layer as Layer;
    const { from } = values;
    if (from === undefined) return fail("--from に、読むリポジトリの URL を書いてください");
    const thisMonth = bucketStart(now.getTime(), "month");
    const month = values.month === undefined ? thisMonth : `${values.month}-01`;
    if (!/^\d{4}-(?:0[1-9]|1[0-2])-01$/.test(month) || month > thisMonth) {
      return fail("--month は、いままでの月を 2026-12 の形で書いてください");
    }
    const arrived = await withWorkDir(cwd, (workDir) =>
      readSummaries(
        {
          repository: from,
          kind: layer === "department" ? ("repository" as const) : ("department" as const),
          workDir,
          env,
          redirected: "warn",
        },
        (what, reason) => output.stderr(`okloom dashboard: ${what}を読めません: ${reason}\n`),
      ),
    );
    if (arrived.summaries.length === 0 && arrived.unreadable > 0) {
      throw new SendError(
        `読める集計がありません（読めない集計 ${arrived.unreadable} 件。--layer と --from の組み合わせも確かめてください）`,
      );
    }
    const dashboard = buildUpperDashboard({ layer, arrived, month, now });
    const dir = values.out === undefined ? pageDirOf(cwd) : resolve(cwd, values.out);
    const page = join(dir, `${layer}.html`);
    const data = join(dir, `${layer}.json`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(page, formatUpperPage(dashboard));
    writeFileSync(data, `${JSON.stringify(dashboard, null, 2)}\n`);
    const counted = dashboard.sources.filter(({ totals }) => totals !== null).length;
    output.stdout(
      `${LAYER_LABELS[layer].page}: ${page}\n同じ数の JSON: ${data}\n${month.slice(0, 7)} の数: ${LAYER_LABELS[layer].source} ${dashboard.sources.length} 件中 ${counted} 件の分\n`,
    );
    return 0;
  } catch (error) {
    return fail(messageOf(error));
  }
}
