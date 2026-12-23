/**
 * 部署と会社のページの HTML 1 枚を組み立てる（dashboard-upper.ts。docs/decisions.md「#349」の 3/3）。
 *
 * 見た目とエスケープはチームのページ（dashboard-html.ts）と同じものを使う。割合には必ず分子と分母を添え、届いていない・
 * 数えられないものは 0 ではなく言葉で出す。
 */
import {
  cause,
  html,
  longTime,
  type Markup,
  mark,
  NONE,
  OUTCOMES,
  pageOf,
  usd,
} from "./dashboard-html.ts";
import { LAYER_LABELS, type SourceRow, type UpperDashboard } from "./dashboard-upper.ts";
import { ISSUE_OUTCOMES } from "./metrics.ts";
import { DECISION_BANDS, nextStart, type Totals } from "./summary.ts";
import { SMALL_TEAM_NOTE } from "./summary-send.ts";

const TOP_CAUSES = 8;
const TOP_EVALS = 6;
const STALE_DAYS = 7;

const issuesOf = (t: Totals): number =>
  ISSUE_OUTCOMES.reduce((sum, outcome) => sum + t.issues[outcome], 0);
const mergedOf = (t: Totals): number => t.merged.okloom + t.merged.human;
const deniedOf = (t: Totals): number =>
  t.denied.secrets + t.denied.protectedPaths + t.denied.commands;

/** 割合。分母が 0 なら出さず、いつも分子と分母を添える */
const rate = (part: number, whole: number, unit = "件"): Markup =>
  whole === 0
    ? html`–`
    : html`${Math.round((part / whole) * 100)}%<small>${whole} ${unit}中 ${part} ${unit}</small>`;

/** 検証の記録のある割合。数えられなかったリポジトリしかなければ、0% にしない */
function verified(t: Totals): Markup {
  const { changes, verified: part } = t.base;
  if (changes === 0 && t.baseMissing > 0) return html`数えられません`;
  return rate(part, changes);
}

const monthName = (start: string): string =>
  `${Number(start.slice(0, 4))}年${Number(start.slice(5, 7))}月`;
const dayName = (day: string): string => `${Number(day.slice(5, 7))}/${Number(day.slice(8, 10))}`;

function summaryCard(d: UpperDashboard): Markup {
  const { totals: t } = d;
  const issues = issuesOf(t);
  const shown = ISSUE_OUTCOMES.filter((o) => t.issues[o] > 0);
  const counted = d.sources.filter((s) => s.totals !== null).length;
  const budget = d.monthlyBudgetUsd;
  const over = budget !== null && t.costUsd > budget;
  return html`<section class="card summary"><div><h2>${monthName(d.month)}の結果</h2>
<p class="figure"><b>${issues}</b> 件の Issue</p>${
    issues === 0
      ? NONE
      : html`<div class="split" aria-hidden="true">${shown.map(
          (o) => html`<i class="${OUTCOMES[o].tone}" style="flex-grow:${t.issues[o]}"></i>`,
        )}</div>
<ul class="legend">${shown.map((o) => html`<li>${mark(o)}<b>${t.issues[o]}</b></li>`)}</ul>`
  }<p class="sub">${LAYER_LABELS[d.layer].source} ${d.sources.length} 件中 ${counted} 件の分</p></div>
<div><h2>費用（概算）</h2><p class="figure"><b>${usd(t.costUsd)}</b>${
    budget === null ? "" : `予算 ${usd(budget)} のうち ${Math.round((t.costUsd / budget) * 100)}%`
  }</p>${
    budget === null
      ? html`<p class="sub">月の予算は決めていません。</p>`
      : html`<div class="meter ${over ? "bad" : "done"}" aria-hidden="true"><i style="inline-size:${Math.min(100, (t.costUsd / budget) * 100).toFixed(1)}%"></i></div>${
          over ? html`<p class="warn">月の予算を超えています。</p>` : NONE
        }`
  }</div></section>`;
}

function table(name: string, columns: readonly string[], rows: readonly (readonly Markup[])[]) {
  return html`<table class="nums" role="table" aria-label="${name}"><thead role="rowgroup"><tr role="row">${columns.map(
    (c) => html`<th role="columnheader" scope="col">${c}</th>`,
  )}</tr></thead><tbody role="rowgroup">${rows.map(
    ([head, ...cells]) =>
      html`<tr role="row"><th role="rowheader" scope="row">${head ?? NONE}</th>${cells.map(
        (value, i) => html`<td role="cell" data-label="${columns[i + 1] ?? ""}">${value}</td>`,
      )}</tr>`,
  )}</tbody></table>`;
}

/** 数がない・古いときの但し書き */
function freshness(s: SourceRow, d: UpperDashboard): string {
  if (s.generatedAt === null) return "まだ一度も届いていません";
  const at = Date.parse(s.generatedAt);
  if (s.totals === null) {
    return at < Date.parse(d.month)
      ? `この月の分はまだ届いていません（最後は ${longTime(s.generatedAt)}）`
      : "この月の数はありません";
  }
  const until = Math.min(Date.parse(d.generatedAt), Date.parse(nextStart(d.month, "month")));
  return until - at > STALE_DAYS * 86_400_000 ? `${longTime(s.generatedAt)} までの分` : "";
}

function sourcesCard(d: UpperDashboard): Markup {
  const { source } = LAYER_LABELS[d.layer];
  const department = d.layer === "department";
  const columns = department
    ? [source, "自動マージ", "リバート", "人に回った", "実行", "費用"]
    : [source, "リポジトリ", "実行", "環境", "人に回った", "止めた操作", "検証の記録", "費用"];
  const row = (s: SourceRow): Markup[] => {
    const note = freshness(s, d);
    const head = html`<bdi>${s.name}</bdi>${note === "" ? NONE : html`<small>${note}</small>`}`;
    const t = s.totals;
    if (t === null) return [head, ...columns.slice(1).map(() => html`–`)];
    const handedOff = rate(t.handedOffIssues, issuesOf(t));
    return department
      ? [
          head,
          rate(t.issues.auto_merged, issuesOf(t)),
          rate(t.merged.reverted, mergedOf(t)),
          handedOff,
          html`${t.runs}`,
          html`${usd(t.costUsd)}`,
        ]
      : [
          head,
          html`${s.repositories}`,
          html`${t.runs}`,
          html`${t.clones}`,
          handedOff,
          html`${deniedOf(t)}`,
          verified(t),
          html`${usd(t.costUsd)}`,
        ];
  };
  return html`<section class="card"><header><h2>${source}ごとの数</h2></header>${
    department ? html`<p class="sub">${SMALL_TEAM_NOTE}人の評価には使わないでください。</p>` : NONE
  }${
    d.sources.length === 0
      ? html`<p class="empty">まだ何も届いていません。</p>`
      : table(`${source}ごとの数`, columns, d.sources.map(row))
  }</section>`;
}

function trendCard(d: UpperDashboard): Markup {
  const { unit } = d.trend;
  // 使い始める前の期間は並べない（途中の欠けは残す）。初めて送るときも前の期間の 0 が届くので、届いたかではなく
  // 実行があったかで決める。一度も実行がなければ、届いた 0 を出す
  const used = d.trend.points.findIndex((p) => p.totals.runs > 0);
  const first = used < 0 ? d.trend.points.findIndex((p) => p.counted > 0) : used;
  const points = first < 0 ? [] : d.trend.points.slice(first);
  const max = Math.max(...points.map((p) => p.totals.costUsd), 0);
  const most = Math.max(...points.map((p) => p.counted), 0);
  const { source } = LAYER_LABELS[d.layer];
  const company = d.layer === "company";
  return html`<section class="card"><header><h2>${company ? "使われ方と費用の推移" : "費用の推移"}</h2><p class="count">${
    unit === "week" ? "週ごと（月曜から）" : "月ごと"
  }</p></header>${points.length === 0 ? html`<p class="empty">まだ何も届いていません。</p>` : NONE}<ol class="bars">${points.map(
    (p) => {
      const label = unit === "week" ? dayName(p.start) : monthName(p.start);
      if (p.counted === 0) {
        return html`<li><span class="when">${label}</span><span class="track"></span><span class="amount"><small>数がありません</small></span></li>`;
      }
      const width = max === 0 ? 0 : (p.totals.costUsd / max) * 100;
      const notes = [
        ...(company ? [`リポジトリ ${p.repositories}・環境 ${p.totals.clones}`] : []),
        `実行 ${p.totals.runs}`,
        ...(p.counted < most ? [`${source} ${p.counted} 件の分だけ`] : []),
      ].join("・");
      return html`<li><span class="when">${label}</span><span class="track"><i style="inline-size:${width.toFixed(1)}%"></i></span><span class="amount">${usd(p.totals.costUsd)}<small>${notes}</small></span></li>`;
    },
  )}</ol></section>`;
}

const line = (head: Markup | string, value: Markup | string | number): Markup =>
  html`<li><p>${head}</p><p class="of"><b>${value}</b></p></li>`;

/** 任せる範囲を広げる前に見る数 */
function watchCard(d: UpperDashboard): Markup {
  const { totals: t } = d;
  const { base } = t;
  const notes = [
    ...(t.baseMissing > 0 ? [`${t.baseMissing} 件のリポジトリの変更は数えられていません`] : []),
    ...(base.unknown > 0 ? [`${base.unknown} 件は記録の有無がわかりません`] : []),
  ].join("。");
  return html`<section class="card"><h2>任せ方を見直すための数</h2><ul class="counts">${[
    line("人の判断に回った Issue", rate(t.handedOffIssues, issuesOf(t))),
    line("マージの後にリバートした PR", rate(t.merged.reverted, mergedOf(t))),
    line("費用か時間の上限で止めた実行", rate(t.limitRuns, t.runs)),
    line(
      html`検証の記録の付いた変更${notes === "" ? NONE : html`<small>${notes}</small>`}`,
      verified(t),
    ),
  ]}</ul><h4>止めた危険な操作</h4><ul class="counts">${[
    line("秘密らしいファイルの読み取り", t.denied.secrets),
    line("保護されたファイルの書き換え", t.denied.protectedPaths),
    line("許していないコマンド", t.denied.commands),
  ]}</ul>${
    t.deniedMissingRuns === 0
      ? NONE
      : html`<p class="sub">記録のない実行 ${t.deniedMissingRuns} 件を除きます。</p>`
  }<h4>PR ができてから、人が判断するまで</h4><ul class="counts">${DECISION_BANDS.map((b) =>
    line(b.label, t.decisions[b.id]),
  )}</ul></section>`;
}

function causesCard(d: UpperDashboard): Markup {
  if (d.layer === "company") return NONE;
  return html`<section class="card"><h2>失敗の原因</h2>${
    d.causes.length === 0
      ? html`<p class="empty">この月に届いた失敗はありません。</p>`
      : html`<ul class="counts">${d.causes
          .slice(0, TOP_CAUSES)
          .map(
            (c) =>
              html`<li><p>${cause(c.label)}</p><p class="of">${d.totals.runs} 件中 <b>${c.runs}</b> 件</p></li>`,
          )}</ul>`
  }</section>`;
}

function evalsCard(d: UpperDashboard): Markup {
  if (d.evals.length === 0) return NONE;
  return html`<section class="card"><h2>ハーネスの版ごとの採点</h2><p class="sub">同じ事例の組の中でだけ比べられます。新しい順です。</p>${d.evals.map(
    (g) =>
      html`<h4>事例の組 ${g.caseSet.slice(0, 7)}（${g.cases} 件）</h4>${table(
        `事例の組 ${g.caseSet.slice(0, 7)}`,
        ["版", "リポジトリ", "期待に合った回", "費用", "採点した日"],
        g.results
          .slice(0, TOP_EVALS)
          .map((r) => [
            html`${r.okloomVersion}<small>${r.harnessCommit.slice(0, 7)}${r.dirty ? "（未コミットの変更あり）" : ""}</small>`,
            html`<bdi>${r.repository}</bdi>`,
            rate(r.matched, r.runs, "回"),
            html`${usd(r.costUsd)}`,
            html`${r.finishedAt.slice(0, 10)}`,
          ]),
      )}`,
  )}</section>`;
}

function warnings(d: UpperDashboard): Markup {
  const list = [
    ...(d.unreadable > 0
      ? [
          `読めない集計が ${d.unreadable} 件あります。その分を除いて作りました。新しい版の Okloom が書いた集計は、この Okloom を新しくすると読めます。`,
        ]
      : []),
    ...(d.duplicates.length > 0
      ? [
          `同じ名前の集計が 2 つ以上あり、二重に数えていることがあります：${d.duplicates.join("、")}`,
        ]
      : []),
  ];
  return html`${list.map((text) => html`<p class="warn">${text}</p>`)}`;
}

function guide(d: UpperDashboard): Markup {
  const { source } = LAYER_LABELS[d.layer];
  return html`<details class="card"><summary>このページの読み方</summary><dl>
<div><dt>数える期間</dt><dd>${monthName(d.month)}（UTC）${d.partial ? "。まだ途中です" : ""}。Issue は最初の実行を始めた月に、マージとリバートはマージした月に、実行と費用は始めた月に 1 回だけ数えます。週は月をまたぐので、足しても月の数にはなりません。</dd></div>
<div><dt>届いた数</dt><dd>${source}ごとに送られた集計だけで作っています。届いていないものは「–」にし、合計にも入れていません。ページは自動では新しくなりません。</dd></div>
<div><dt>自動マージ</dt><dd>Issue のうち、Okloom が自動でマージしたものです。まだ途中の Issue も分母に入ります。</dd></div>
<div><dt>人に回った</dt><dd>1 回でも人の判断に回った Issue です。その後にマージしたものも入ります。</dd></div>
${
  d.layer === "company"
    ? html`<div><dt>リポジトリ</dt><dd>その月に Okloom の実行があったリポジトリの数です。集計が届いていても、実行がなければ数えません。</dd></div>
`
    : NONE
}<div><dt>環境</dt><dd>Okloom を動かした clone の数で、人の数ではありません。1 人が 2 台で動かせば 2 つです。</dd></div>
<div><dt>検証の記録</dt><dd>ベースのブランチに入った変更のうち、Okloom の検証の記録があるものです。人が作った変更も分母に入ります。1 つの PR は、コミットがいくつあっても 1 件です。PR を通さない変更はコミットごとに 1 件と数えるので、直接 push するリポジトリでは割合が低く出ます。</dd></div>
<div><dt>費用</dt><dd>Claude Code が定価から計算した概算で、請求額ではありません。予算は示すだけで、超えても何も止めません。</dd></div>
</dl></details>`;
}

const STYLE = `
.meter{block-size:.75rem;border-radius:4px;background:var(--chip);overflow:hidden}.meter i{display:block;block-size:100%;border-radius:4px;background:var(--tone)}
.summary .sub{margin-block-start:1rem}
.nums td{white-space:nowrap}.nums :is(td,th) small{display:block}.nums :is(th,td):nth-child(2){text-align:end}.nums th:first-child{inline-size:auto}
.nums td{vertical-align:top}.nums th{vertical-align:top}
.bars{list-style:none;margin:1rem 0 0;padding:0;display:grid;grid-template-columns:max-content 1fr max-content;gap:.5rem 1rem}
.bars li{display:grid;grid-column:1/-1;grid-template-columns:subgrid;align-items:center;font-size:.9375rem;font-variant-numeric:tabular-nums}
.when{color:var(--ink2);white-space:nowrap}.track i{display:block;block-size:.75rem;border-radius:0 4px 4px 0;background:var(--link);min-inline-size:2px}
.amount{text-align:end;font-weight:600}.amount small{display:block}
.of{text-align:end}.of small{font-weight:400}h2+.counts{margin-block-start:.75rem}
@container (width<44rem){.nums tbody tr{grid-template-columns:repeat(auto-fit,minmax(6.5rem,1fr));justify-content:normal}
.nums :is(th,td):nth-child(2){text-align:start}.nums td:nth-child(2){grid-column:auto}
.nums td:nth-child(2)::before{content:attr(data-label);display:block;font-size:.75rem;color:var(--ink2)}}
@media (forced-colors:active){.meter i,.track i{forced-color-adjust:none}}
`;

export function formatUpperPage(d: UpperDashboard): string {
  const { page } = LAYER_LABELS[d.layer];
  const name = d.name ?? page;
  return pageOf(
    `Okloom ${page}`,
    html`<header class="top"><div><p class="brand">Okloom${d.name === null ? "" : `・${page}`}</p><h1><bdi>${name}</bdi></h1></div>
<div class="asof"><b>${longTime(d.generatedAt)} 時点</b><p class="sub">${monthName(d.month)}${d.partial ? "（途中）" : ""}の数</p></div></header>
${[warnings(d), summaryCard(d), sourcesCard(d)]}
<div class="pair">${[trendCard(d), watchCard(d)]}</div>
${[causesCard(d), evalsCard(d), guide(d)]}`,
    STYLE,
  );
}
