/**
 * チームのページの HTML 1 枚を組み立てる（dashboard.ts。docs/decisions.md「#349」）。
 *
 * - 外部のものを読み込まず、スクリプトも使わない（CSP で禁じる）。ファイルのまま開ける
 * - 記録から来た文字列（題名・ログイン名など）は、`html` のテンプレートが必ずエスケープする。そのまま入れられるのは
 *   `html` が返した Markup だけなので、呼ぶ側がエスケープを忘れても HTML にはならない
 * - 人ごとの欄は、受け取った並び（ログイン名の順）のまま出す。割合・順位・費用・棒は出さない
 * - 時間は眺めるために丸める。細かい値は JSON にある
 * - 説明は最後の「このページの読み方」に閉じてまとめる。人の評価に使わないという注意書きだけは、いつも見える所に置く
 */
import {
  type ItemRef,
  type PersonSection,
  type RunCount,
  STUCK_RUNS,
  type TeamDashboard,
  TOP_CAUSES,
  WAITING_LABELS,
  type WaitingItem,
} from "./dashboard.ts";
import { ISSUE_OUTCOMES, type IssueOutcome } from "./metrics.ts";

export class Markup {
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
}
type Part = string | number | Markup | readonly Markup[];

export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function render(part: Part): string {
  if (part instanceof Markup) return part.text;
  if (typeof part === "string" || typeof part === "number") return escapeHtml(String(part));
  return part.map((p) => p.text).join("");
}

export function html(strings: TemplateStringsArray, ...parts: readonly Part[]): Markup {
  return new Markup(strings.reduce((out, text, i) => out + render(parts[i - 1] as Part) + text));
}

export const NONE = html``;

export const usd = (value: number | null): string =>
  value === null ? "-" : `$${value.toFixed(2)}`;

const two = (n: number): string => String(n).padStart(2, "0");

/** `12月22日`。ページを作った年と違うときだけ、年も書く */
function shortDay(iso: string, generatedAt: string): string {
  const d = new Date(iso);
  const year = d.getFullYear();
  const day = `${d.getMonth() + 1}月${d.getDate()}日`;
  return year === new Date(generatedAt).getFullYear() ? day : `${year}年${day}`;
}
/** 作った機械の時間帯で `2026年12月22日 14:05` */
export function longTime(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${two(d.getHours())}:${two(d.getMinutes())}`;
}
/** 時間帯も付ける。夏時間のある場所では日によって変わるので、時刻ごとに書く */
export function zonedTime(iso: string): string {
  const offset = -new Date(iso).getTimezoneOffset();
  const abs = Math.abs(offset);
  return `${longTime(iso)}（UTC${offset < 0 ? "-" : "+"}${two(Math.floor(abs / 60))}:${two(abs % 60)}）`;
}

/** 眺めるための時間。1 分以上なら秒を、0 の下の桁を書かない（細かい値は JSON にある） */
function roughDuration(seconds: number): string {
  const s = Math.round(seconds);
  if (s < 60) return `${s} 秒`;
  const minutes = Math.floor(s / 60);
  if (minutes < 60) return `${minutes} 分`;
  const hours = Math.floor(minutes / 60);
  const pair = (a: string, b: number, unit: string) => (b === 0 ? a : `${a} ${b} ${unit}`);
  return hours < 24
    ? pair(`${hours} 時間`, minutes % 60, "分")
    : pair(`${Math.floor(hours / 24)} 日`, hours % 24, "時間");
}

const link = (text: Part, url: string | null): Markup =>
  url === null ? html`${text}` : html`<a href="${url}" rel="noreferrer noopener">${text}</a>`;

/** 題名を読めなければ、番号だけを出す */
const title = (ref: ItemRef): Markup =>
  link(
    ref.title === null
      ? html`${ref.kind === "issue" ? "Issue" : "PR"} ${ref.name}`
      : html`<bdi>${ref.title}</bdi> <span class="no">${ref.name}</span>`,
    ref.url,
  );

type Tone = "done" | "soft" | "wait" | "bad" | "idle";
/** 結末の色と短い名前。色だけで見分けさせず、必ず名前と一緒に出す */
export const OUTCOMES: Readonly<Record<IssueOutcome, { tone: Tone; label: string }>> = {
  auto_merged: { tone: "done", label: "自動マージ" },
  human_merged: { tone: "soft", label: "人が承認してマージ" },
  escalated: { tone: "wait", label: "人に回した" },
  rejected: { tone: "bad", label: "人が閉じた" },
  failed: { tone: "bad", label: "失敗" },
  in_progress: { tone: "idle", label: "処理中" },
  stopped: { tone: "idle", label: "緊急停止で止めた" },
  unknown: { tone: "idle", label: "PR の経過か、マージした側が分からない" },
};
export const mark = (outcome: IssueOutcome): Markup =>
  html`<span class="mark ${OUTCOMES[outcome].tone}">${OUTCOMES[outcome].label}</span>`;

/** `検証ゲート ②：E2E が落ちた` の前半（どの段か）を小さく分ける */
export function cause(label: string): Markup {
  const at = label.indexOf("：");
  return at < 0
    ? html`<span>${label}</span>`
    : html`<span>${label.slice(at + 1)}</span><small>${label.slice(0, at)}</small>`;
}

const reasons = (w: WaitingItem): string =>
  w.kind === "pull_request"
    ? "PR の確認とマージを待っている"
    : w.labels.map((label) => WAITING_LABELS[label] ?? label).join("・");
const waited = (w: WaitingItem): string =>
  w.waitSeconds === null ? "不明" : roughDuration(w.waitSeconds);

const incomplete = (complete: boolean): Markup =>
  complete
    ? NONE
    : html`<p class="warn">置き場所（GitHub・GitLab）から読めなかったものがあり、足りないことがあります。理由は、ページを作ったときの端末に出ています。</p>`;

/** 見出しと件数。件数は、全部を読めていなければ「以上」を付ける */
const heading = (text: string, count: number, complete: boolean): Markup =>
  html`<header><h2>${text}</h2><p class="count"><b>${count}</b> 件${complete ? "" : "以上"}</p></header>`;

const row = (head: Part, sub: Part, value: Part, unit: Part): Markup =>
  html`<li><div class="what"><p class="title">${head}</p><p class="sub">${sub}</p></div><p class="value">${value}<small>${unit}</small></p></li>`;

const empty = (complete: boolean): Markup =>
  html`<p class="empty">${complete ? "ありません。" : "読めた範囲にはありません。"}</p>`;

function waitingCard(d: TeamDashboard): Markup {
  const { items, complete } = d.waiting;
  return html`<section class="card">${heading("いま人を待っているもの", items.length, complete)}${incomplete(complete)}${
    items.length === 0
      ? empty(complete)
      : html`<ul class="rows">${items.map((w) =>
          row(title(w), reasons(w), waited(w), "待ち"),
        )}</ul>`
  }</section>`;
}

function stuckCard(d: TeamDashboard): Markup {
  const { items, complete } = d.stuck;
  return html`<section class="card">${heading("詰まっている Issue", items.length, complete)}${incomplete(complete)}${
    items.length === 0
      ? empty(complete)
      : html`<ul class="rows">${items.map((s) =>
          row(
            title(s),
            `${s.lastCauseLabel}・最後は ${shortDay(s.lastRunAt, d.generatedAt)}`,
            `${s.consecutiveFailures} 回`,
            "続けて不調",
          ),
        )}</ul>`
  }</section>`;
}

const NO_RUNS = html`<p class="empty">この期間に始めた実行はありません。</p>`;

function summaryCard(d: TeamDashboard): Markup {
  const { byOutcome, issues, costUsd: c } = d.outcomes;
  const shown = ISSUE_OUTCOMES.filter((o) => byOutcome[o] > 0);
  if (issues === 0) return html`<section class="card"><h2>この期間の結果</h2>${NO_RUNS}</section>`;
  return html`<section class="card summary"><div><h2>この期間の結果</h2>
<p class="figure"><b>${issues}</b> 件の Issue</p>
<div class="split" aria-hidden="true">${shown.map(
    (o) => html`<i class="${OUTCOMES[o].tone}" style="flex-grow:${byOutcome[o]}"></i>`,
  )}</div>
<ul class="legend">${shown.map((o) => html`<li>${mark(o)}<b>${byOutcome[o]}</b></li>`)}</ul></div>
<div><h2>1 件あたりの費用（概算）</h2><p class="figure"><b>${usd(c.median)}</b> 中央値</p>
<dl class="stats"><div><dt>平均</dt><dd>${usd(c.mean)}</dd></div><div><dt>最大</dt><dd>${usd(c.max)}</dd></div><div><dt>合計</dt><dd>${usd(c.total)}</dd></div></dl></div></section>`;
}

const COLUMNS = ["Issue", "結末", "実行", "試行", "費用", "時間", "PR"] as const;

function issuesCard(d: TeamDashboard): Markup {
  if (d.outcomes.issues === 0) return NONE;
  const cell = (i: number, value: Part): Markup =>
    html`<td role="cell" data-label="${COLUMNS[i] ?? ""}">${value}</td>`;
  return html`<section class="card"><header><h2>Issue ごとの結果</h2></header>
<table role="table"><thead role="rowgroup"><tr role="row">${COLUMNS.map(
    (c) => html`<th role="columnheader" scope="col">${c}</th>`,
  )}</tr></thead><tbody role="rowgroup">${d.outcomes.perIssue.map(
    (i) =>
      html`<tr role="row"><th role="rowheader" scope="row">${title(i)}</th>${[
        cell(1, mark(i.outcome)),
        cell(2, i.runs),
        cell(3, i.attempts),
        cell(4, usd(i.costUsd)),
        cell(5, roughDuration(i.durationSeconds)),
        cell(
          6,
          i.pullRequests.length === 0
            ? "–"
            : i.pullRequests.map((pr) => html`${link(pr.name, pr.url)} `),
        ),
      ]}</tr>`,
  )}</tbody></table></section>`;
}

/** 件数には、必ず母数（その人の実行の件数）を添える */
const counts = (head: string, list: readonly RunCount[], runs: number): Markup =>
  list.length === 0
    ? NONE
    : html`<h4>${head}</h4><ul class="counts">${list.map(
        (c) =>
          html`<li><p>${cause(c.label)}</p><p class="of">${runs} 件中 <b>${c.runs}</b> 件</p></li>`,
      )}</ul>`;

/** complete は、いま止まっているものを置き場所からすべて読めたか */
function personCard(p: PersonSection, complete: boolean): Markup {
  const stalled = [
    ...p.stalled.map(
      (w) =>
        html`<li><p>${title(w)}<small>${reasons(w)}</small></p><p class="of">${waited(w)}</p></li>`,
    ),
    ...p.stuck.map(
      (s) =>
        html`<li><p>${title(s)}<small>${s.lastCauseLabel}</small></p><p class="of">続けて ${s.consecutiveFailures} 回</p></li>`,
    ),
  ];
  const quiet =
    stalled.length + p.causes.length + p.environmentCauses.length + p.handOffs.length === 0;
  return html`<article class="card"><header><h3><bdi>${p.login ?? "不明"}</bdi></h3><p class="count">${
    p.runs === 0 ? "この期間の実行なし" : html`実行 <b>${p.runs}</b> 件`
  }</p></header>${
    p.login === null
      ? html`<p class="sub">起動した人を読めなかった実行と、記録する前の版の実行です。</p>`
      : NONE
  }${
    p.environmentRuns === 0
      ? NONE
      : html`<p class="sub">うち ${p.environmentRuns} 件は環境のせいで止まりました。</p>`
  }${stalled.length === 0 ? NONE : html`<h4>いま止まっているもの</h4><ul class="counts">${stalled}</ul>`}${[
    counts("環境を直すと助かるもの", p.environmentCauses, p.runs),
    counts("多い失敗の原因", p.causes, p.runs),
    counts("人に回った理由", p.handOffs, p.runs),
  ]}${quiet ? html`<p class="empty">${complete ? "" : "読めた範囲では、"}止まっているものも、失敗もありません。</p>` : NONE}${
    p.firstAttemptPasses.length === 0
      ? NONE
      : html`<h4>1 回目の試行で合格した Issue</h4><p class="passes">${p.firstAttemptPasses.map(
          (n) => html`<span>#${n}</span> `,
        )}</p>`
  }</article>`;
}

/** ほかの clone の記録を合わせられなかったことと、除いた行。読み飛ばされないように、結果より上に出す */
function sourceWarnings({ sources: s }: TeamDashboard): Markup {
  const unreadable = [
    ...(s.unreadableRows > 0 ? [`読めない行が ${s.unreadableRows} 行`] : []),
    ...(s.unreadableRefs > 0 ? [`記録を読めない clone が ${s.unreadableRefs} 個`] : []),
  ];
  if (s.collected === "failed") {
    return html`<p class="warn">ほかの人の記録を読めなかったので、このマシンの記録だけで作りました。理由は、ページを作ったときの端末に出ています。</p>`;
  }
  return unreadable.length === 0
    ? NONE
    : html`<p class="warn">集めた記録に、${unreadable.join("、")}あります。その分を除いて作りました。新しい版の Okloom が書いた行は、この Okloom を新しくすると読めます。</p>`;
}

const sourceName = ({ sources: s }: TeamDashboard): string =>
  s.collected === "read"
    ? s.otherClones === 0
      ? "このマシンの記録だけ（ほかの記録はまだ届いていません）"
      : `このマシンと、ほかの ${s.otherClones} か所の記録`
    : "このマシンの記録だけ";

function sourceGuide({ sources: s }: TeamDashboard): string {
  if (s.collected !== "read") {
    return "この clone の実行記録だけで作り、ほかの clone やマシンの実行は入っていません。";
  }
  const other =
    s.otherRepositoryRows === 0
      ? ""
      : `ほかのリポジトリの実行 ${s.otherRepositoryRows} 件は入れていません。`;
  return `この clone の実行記録と、チームのリポジトリに送られた、同じリポジトリの実行を合わせています。ほかの人の実行中のものと、まだ送られていないものは入っていません。${other}`;
}

function peopleSection(d: TeamDashboard): Markup {
  return html`<section class="people"><h2>起動した人ごとの手がかり</h2>
<p class="lead">困っている人を助けるための欄です。人の評価には使わないでください。件数は参考値で、Issue の難しさや担当で変わります。</p>${
    d.people.length === 0
      ? html`<div class="card">${NO_RUNS}</div>`
      : html`<div class="grid">${d.people.map((p) =>
          personCard(p, d.waiting.complete && d.stuck.complete),
        )}</div>`
  }</section>`;
}

/** いつも出さなくてよい説明は、ここにまとめて閉じておく */
function guide(d: TeamDashboard): Markup {
  const since = d.period.since === null ? "はじめ" : zonedTime(d.period.since);
  const period = `${since} 〜 ${zonedTime(d.period.until ?? d.generatedAt)}`;
  return html`<details class="card"><summary>このページの読み方</summary><dl>
<div><dt>数える実行</dt><dd>${period}の間に始めたもの。${sourceGuide(d)}ページは自動では新しくなりません。</dd></div>
<div><dt>いま人を待っているもの</dt><dd>期間に関係なく、ページを作ったときの状態です。長く待っているものから並べています。okloom rules などのコマンドが作った PR は入りません。</dd></div>
<div><dt>詰まっている Issue</dt><dd>開いている Issue のうち、最後の ${STUCK_RUNS} 回以上の実行が続けて、人に回った・環境のせいで戻った・失敗したものです。期間に関係なく数えます。</dd></div>
<div><dt>結末</dt><dd>Issue ごとに、期間の中の最後の実行で決めます。「人に回した」は判断待ちを含みます。</dd></div>
<div><dt>費用</dt><dd>Claude Code が定価から計算した概算で、請求額ではありません。サブスクリプションでは、この額を払うわけではありません。</dd></div>
<div><dt>起動した人</dt><dd>okloom run を動かした人で、Issue を書いた人や担当者とは限りません。並びはログイン名の順です。</dd></div>
<div><dt>人ごとの件数</dt><dd>その原因が 1 回以上あった実行の数で、やり直して合格した実行も含みます。原因は多いものから ${TOP_CAUSES} つまでです。1 回の実行が複数の原因や理由に当たることがあるので、足しても実行の件数とは合いません。</dd></div>
</dl></details>`;
}

const STYLE = `
:root{color-scheme:light dark;
--page:light-dark(#f5f6f8,#0e0f11);--surface:light-dark(#fff,#191b1e);--ink:light-dark(#16181d,#eceef1);--ink2:light-dark(#5b616e,#a3a9b5);
--line:light-dark(#e9ebef,#2a2d32);--link:light-dark(#1b5fc1,#86b8fb);--warn:light-dark(#8a4b00,#f3b862);--chip:light-dark(#f0f2f5,#25282d);
--done:light-dark(#12924f,#2fb673);--soft:light-dark(#7cc7a1,#1f6b47);--wait:light-dark(#f0a51e,#e6a32c);--bad:light-dark(#d43d3d,#ec6a66);--idle:light-dark(#9aa1ad,#737a86);
--shadow:light-dark(rgb(20 25 40/.06),transparent)}
body,h1,h2,h3,h4,p,ul,dl,dd{margin:0}ul{padding:0;list-style:none}
body{background:var(--page);color:var(--ink);font-family:system-ui,"Hiragino Sans","Yu Gothic UI","Noto Sans CJK JP",sans-serif;line-height:1.6;overflow-wrap:anywhere}
main{max-inline-size:72rem;margin-inline:auto;padding:clamp(1.5rem,4vw,3.5rem) clamp(1rem,3vw,2rem) 4rem;display:grid;gap:1.5rem}
main>*{min-inline-size:0}
a{color:inherit;text-decoration:none;text-underline-offset:.25em}a:hover{text-decoration:underline}
a .no,td a{color:var(--link)}.no{font-size:.8125rem;font-weight:500;color:var(--ink2);white-space:nowrap}
:is(a,summary):focus-visible{outline:2px solid var(--link);outline-offset:3px;border-radius:4px}
h1{font-size:clamp(1.75rem,1.4rem + 1.4vw,2.375rem);line-height:1.25;letter-spacing:-.01em}
h2{font-size:1.0625rem;font-weight:650}h3{font-size:1.125rem;font-weight:650}
h4{font-size:.8125rem;font-weight:600;color:var(--ink2);margin-block:1.25rem .25rem}
small,.sub,.count,.empty,.lead{font-size:.8125rem;color:var(--ink2)}small{font-weight:400}
.top{display:flex;flex-wrap:wrap;gap:1rem 2rem;align-items:end;justify-content:space-between;margin-block-end:.5rem}
.brand{font-size:.875rem;font-weight:650;color:var(--ink2)}
.asof{text-align:end}@media (width<40rem){.asof{text-align:start}}.asof b{display:block;font-size:1.0625rem;font-weight:650}
.card{background:var(--surface);border-radius:1.25rem;padding:clamp(1.25rem,2.5vw,1.75rem);box-shadow:0 1px 2px var(--shadow),0 8px 24px var(--shadow);container-type:inline-size;min-inline-size:0}
.card>header{display:flex;gap:1rem;align-items:baseline;justify-content:space-between}
.count{white-space:nowrap}.count b{font-size:1.375rem;font-weight:650;color:var(--ink)}
.warn{color:var(--warn);font-size:.875rem;margin-block-start:.5rem}.empty{margin-block-start:1rem}
.summary{container-type:normal;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,17rem),1fr));gap:2rem clamp(2rem,5vw,4rem)}
.figure{color:var(--ink2);font-size:.9375rem;margin-block:.25rem .75rem}.figure b{font-size:2.75rem;font-weight:650;line-height:1.2;letter-spacing:-.02em;color:var(--ink);margin-inline-end:.25rem}
.split{display:flex;gap:3px;block-size:.75rem}.split i{flex:1 1 0;min-inline-size:.5rem;border-radius:4px;background:var(--tone)}
.done{--tone:var(--done)}.soft{--tone:var(--soft)}.wait{--tone:var(--wait)}.bad{--tone:var(--bad)}.idle{--tone:var(--idle)}
.mark{display:inline-flex;gap:.5rem;align-items:center}.mark::before{content:"";flex:none;inline-size:.625rem;block-size:.625rem;border-radius:50%;background:var(--tone)}
.mark.bad::before{border-radius:2px}.mark.wait::before{border-radius:50% 50% 50% 0}
.legend{display:flex;flex-wrap:wrap;gap:.5rem 1.5rem;margin-block-start:1rem;font-size:.875rem}.legend li{display:flex;gap:.5rem}
.stats{display:flex;flex-wrap:wrap;gap:.75rem 2rem}.stats dt{font-size:.8125rem;color:var(--ink2)}.stats dd{font-size:1.0625rem;font-weight:600}
.pair{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,24rem),1fr));gap:1.5rem}
.rows{margin-block-start:.5rem}.rows li{display:flex;gap:1.5rem;justify-content:space-between;padding-block:.875rem}
.rows li:not(:last-child){border-block-end:1px solid var(--line)}.rows li:last-child{padding-block-end:0}
.what{min-inline-size:0}.title{font-weight:550}.value{text-align:end;white-space:nowrap;font-weight:600}.value small{display:block}
table{inline-size:100%;border-collapse:collapse;margin-block-start:.75rem;font-size:.9375rem;font-variant-numeric:tabular-nums}
thead th{font-size:.8125rem;font-weight:500;color:var(--ink2)}
th,td{padding:.75rem .75rem;text-align:end;white-space:nowrap}tbody tr{border-block-start:1px solid var(--line)}
th:first-child{padding-inline-start:0;text-align:start;white-space:normal;inline-size:45%}tbody th{font-weight:550}
:is(th,td):nth-child(2){text-align:start}:is(th,td):last-child{padding-inline-end:0}tbody tr:last-child>*{padding-block-end:0}
@container (width<44rem){table,tbody,thead{display:block}thead tr{position:absolute;inline-size:1px;block-size:1px;overflow:hidden;clip-path:inset(50%)}
tbody tr{display:grid;grid-template-columns:repeat(5,auto);justify-content:space-between;gap:.5rem;padding-block:1rem}tbody :is(th,td){display:block;padding:0;text-align:start;inline-size:auto}
tbody th:first-child{grid-column:1/-1;inline-size:auto}td:not(:nth-child(2))::before{content:attr(data-label);display:block;font-size:.75rem;color:var(--ink2)}td:nth-child(2){grid-column:1/-1}}
.people{margin-block-start:1.5rem}.people>h2{font-size:1.375rem}.lead{font-size:.9375rem;margin-block:.25rem 1.25rem;max-inline-size:60rem}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,26rem),1fr));gap:1.5rem}
.counts li{display:flex;gap:1rem;justify-content:space-between;padding-block:.375rem;font-size:.9375rem}.counts small{display:block}
.of{white-space:nowrap;color:var(--ink2);font-size:.875rem}.of b{color:var(--ink);font-weight:650}
.passes{display:flex;flex-wrap:wrap;gap:.375rem;margin-block-start:.5rem}.passes span{background:var(--chip);border-radius:99px;padding:.125rem .75rem;font-size:.875rem}
summary{cursor:pointer;font-weight:600}details dl{display:grid;gap:1rem;margin-block-start:1.25rem;font-size:.875rem}
details dt{font-weight:600}details dd{color:var(--ink2);max-inline-size:50rem}
@media (prefers-contrast:more){:root{--ink2:var(--ink);--line:var(--ink)}}
@media (forced-colors:active){.card{border:1px solid CanvasText}.mark::before,.split i{forced-color-adjust:none}}
@media print{body{background:none}.card{box-shadow:none;border:1px solid var(--line);break-inside:avoid}}
`;

/** 中身を、ページ 1 枚の HTML にする。style は、共通の見た目に足す CSS */
export function pageOf(title: string, body: Markup, style = ""): string {
  return html`<!doctype html>
<html lang="ja"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><meta name="referrer" content="no-referrer">
<title>${title}</title><style>${new Markup(STYLE + style)}</style></head><body><main>
${body}
</main></body></html>
`.text;
}

export function formatTeamPage(d: TeamDashboard): string {
  const since = d.period.since === null ? "はじめ" : shortDay(d.period.since, d.generatedAt);
  const days = `${since} 〜 ${shortDay(d.period.until ?? d.generatedAt, d.generatedAt)}の実行`;
  return pageOf(
    "Okloom チームのページ",
    html`<header class="top"><div><p class="brand">Okloom</p><h1>チームのページ</h1></div>
<div class="asof"><b>${longTime(d.generatedAt)} 時点</b><p class="sub">${days}・${sourceName(d)}${
      d.skippedRuns === 0 ? "" : `（読めない記録 ${d.skippedRuns} 件を除く）`
    }</p></div></header>
${[sourceWarnings(d), summaryCard(d)]}
<div class="pair">${[waitingCard(d), stuckCard(d)]}</div>
${[issuesCard(d), peopleSection(d), guide(d)]}`,
  );
}
