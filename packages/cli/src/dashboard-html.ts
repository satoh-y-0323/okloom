/**
 * チームのページの HTML 1 枚を組み立てる（dashboard.ts。docs/decisions.md「#349」）。
 *
 * - 外部のものを読み込まず、スクリプトも使わない（CSP で禁じる）。ファイルのまま開ける
 * - 記録から来た文字列（題名・ログイン名など）は、`html` のテンプレートが必ずエスケープする。そのまま入れられるのは
 *   `html` が返した Markup だけなので、呼ぶ側がエスケープを忘れても HTML にはならない
 * - 人ごとの欄は、受け取った並び（ログイン名の順）のまま出す。割合・順位・費用・棒は出さない
 */
import {
  type ItemRef,
  type PersonSection,
  type RunCount,
  type StuckItem,
  type TeamDashboard,
  TOP_CAUSES,
  WAITING_LABELS,
  type WaitingItem,
} from "./dashboard.ts";
import { formatDuration, ISSUE_OUTCOMES, OUTCOME_LABELS } from "./metrics.ts";

class Markup {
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

function html(strings: TemplateStringsArray, ...parts: readonly Part[]): Markup {
  return new Markup(strings.reduce((out, text, i) => out + render(parts[i - 1] as Part) + text));
}

const NONE = html``;

const usd = (value: number | null): string => (value === null ? "-" : `$${value.toFixed(2)}`);

/** 作った機械の時間帯で `2026-12-22 14:05（UTC+09:00）` と書く */
export function formatTime(iso: string): string {
  const d = new Date(iso);
  const two = (n: number): string => String(n).padStart(2, "0");
  const offset = -d.getTimezoneOffset();
  const abs = Math.abs(offset);
  return (
    `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}` +
    `（UTC${offset < 0 ? "-" : "+"}${two(Math.floor(abs / 60))}:${two(abs % 60)}）`
  );
}

function link(name: string, url: string | null): Markup {
  return url === null
    ? html`${name}`
    : html`<a href="${url}" rel="noreferrer noopener">${name}</a>`;
}

const item = (ref: ItemRef): Markup => html`${link(ref.name, ref.url)} <bdi>${ref.title}</bdi>`;

const reasons = (w: WaitingItem): string =>
  w.kind === "pull_request"
    ? "PR の確認とマージを待っている"
    : w.labels.map((label) => WAITING_LABELS[label] ?? label).join("・");
const waited = (w: WaitingItem): string =>
  w.waitSeconds === null ? "不明" : formatDuration(w.waitSeconds);
const stuckText = (s: StuckItem): string =>
  `続けて ${s.consecutiveFailures} 回うまくいっていない。最後の原因は「${s.lastCauseLabel}」`;

function table(heads: readonly [string, "text" | "num"][], rows: readonly (readonly Part[])[]) {
  const cls = (i: number): string => heads[i]?.[1] ?? "text";
  return html`<div class="scroll"><table><thead><tr>${heads.map(
    ([head, kind]) => html`<th scope="col" class="${kind}">${head}</th>`,
  )}</tr></thead><tbody>${rows.map(
    (row) => html`<tr>${row.map((cell, i) => html`<td class="${cls(i)}">${cell}</td>`)}</tr>`,
  )}</tbody></table></div>`;
}

const incomplete = (complete: boolean): Markup =>
  complete
    ? NONE
    : html`<p class="warn">⚠ 置き場所（GitHub・GitLab）から読めなかったものがあり、足りないことがあります。理由は、ページを作ったときの端末に出ています。</p>`;

function waitingSection(d: TeamDashboard): Markup {
  const { items, complete } = d.waiting;
  return html`<section><h2>いま人を待っているもの</h2>${incomplete(complete)}${
    items.length === 0
      ? html`<p>${complete ? "ありません。" : "読めた範囲にはありません。"}</p>`
      : table(
          [
            ["Issue・PR", "text"],
            ["待っていること", "text"],
            ["待っている時間", "num"],
          ],
          items.map((w) => [item(w), reasons(w), waited(w)]),
        )
  }<p class="note">期間に関係なく、ページを作ったときの状態です。長く待っているものから並べています。okloom rules などのコマンドが作った PR は入りません。</p></section>`;
}

function stuckSection(d: TeamDashboard): Markup {
  const { items, complete } = d.stuck;
  return html`<section><h2>詰まっている Issue</h2>${incomplete(complete)}${
    items.length === 0
      ? html`<p>${complete ? "ありません。" : "読めた範囲にはありません。"}</p>`
      : table(
          [
            ["Issue", "text"],
            ["続けてうまくいかなかった回数", "num"],
            ["最後の原因", "text"],
            ["最後の実行", "text"],
          ],
          items.map((s) => [
            item(s),
            s.consecutiveFailures,
            s.lastCauseLabel,
            formatTime(s.lastRunAt),
          ]),
        )
  }<p class="note">開いている Issue のうち、最後の 2 回以上の実行が続けて、人に回った・環境のせいで戻った・失敗したものです。期間に関係なく数えます。</p></section>`;
}

function outcomesSection(d: TeamDashboard): Markup {
  const { byOutcome, issues, perIssue } = d.outcomes;
  const max = Math.max(1, ...ISSUE_OUTCOMES.map((o) => byOutcome[o]));
  const shown = ISSUE_OUTCOMES.filter((o) => byOutcome[o] > 0);
  return html`<section><h2>期間の中の結末</h2>${
    issues === 0
      ? html`<p>この期間に始めた実行はありません。</p>`
      : html`<div class="bars">${shown.map(
          (o) =>
            html`<div class="bar-row"><span>${OUTCOME_LABELS[o]}</span><span class="track"><span class="bar" style="width:${((byOutcome[o] / max) * 100).toFixed(1)}%"></span></span><span class="num">${byOutcome[o]} 件</span></div>`,
        )}</div>${table(
          [
            ["Issue", "text"],
            ["結末", "text"],
            ["実行", "num"],
            ["試行", "num"],
            ["費用（概算）", "num"],
            ["時間", "num"],
            ["PR", "text"],
          ],
          perIssue.map((i) => [
            item(i),
            OUTCOME_LABELS[i.outcome],
            i.runs,
            i.attempts,
            usd(i.costUsd),
            formatDuration(i.durationSeconds),
            i.pullRequests.length === 0
              ? "-"
              : i.pullRequests.map((pr) => html`${link(pr.name, pr.url)} `),
          ]),
        )}`
  }<p class="note">Issue ごとに、期間の中の最後の実行で決めます。</p></section>`;
}

function costSection(d: TeamDashboard): Markup {
  const c = d.outcomes.costUsd;
  return html`<section><h2>1 件あたりの費用（概算）</h2>${
    c.count === 0
      ? html`<p>この期間に始めた実行はありません。</p>`
      : table(
          [
            ["Issue", "num"],
            ["中央値", "num"],
            ["平均", "num"],
            ["最大", "num"],
            ["合計", "num"],
          ],
          [[`${c.count} 件`, usd(c.median), usd(c.mean), usd(c.max), usd(c.total)]],
        )
  }<p class="note">Claude Code が定価から計算した概算で、請求額ではありません。サブスクリプションでは、この額を払うわけではありません。</p></section>`;
}

/** 件数には、必ず母数（その人の実行の件数）を添える */
const counts = (list: readonly RunCount[], runs: number): Markup =>
  list.length === 0
    ? html`<p class="none">ありません。</p>`
    : html`<ul>${list.map((c) => html`<li>${c.label} ${c.runs} 件（実行 ${runs} 件のうち）</li>`)}</ul>`;

function personArticle(p: PersonSection): Markup {
  const total =
    p.runs === 0
      ? "この期間に始めた実行はありません"
      : `参考値：実行 ${p.runs} 件${p.environmentRuns === 0 ? "" : `（環境のせいで止まった ${p.environmentRuns} 件を含む）`}`;
  const stalled = [
    ...p.stalled.map((w) => html`<li>${item(w)}（${reasons(w)}。${waited(w)}）</li>`),
    ...p.stuck.map((s) => html`<li>${item(s)}（${stuckText(s)}）</li>`),
  ];
  return html`<article><h3><bdi>${p.login ?? "不明"}</bdi></h3><p class="none">${total}</p>${
    p.login === null
      ? html`<p class="none">起動した人を読めなかった実行と、記録する前の版の実行です。</p>`
      : NONE
  }<h4>いま止まっているもの</h4>${
    stalled.length === 0 ? html`<p class="none">ありません。</p>` : html`<ul>${stalled}</ul>`
  }${
    p.runs === 0
      ? NONE
      : html`<h4>多い失敗の原因（${TOP_CAUSES} つまで）</h4>${counts(p.causes, p.runs)}${
          p.environmentCauses.length === 0
            ? NONE
            : html`<h4>環境を直すと助かるもの</h4>${counts(p.environmentCauses, p.runs)}`
        }<h4>人に回った理由</h4>${counts(p.handOffs, p.runs)}<h4>1 回目の試行で検証に合格した Issue</h4><p class="none">${
          p.firstAttemptPasses.length === 0
            ? "ありません。"
            : p.firstAttemptPasses.map((n) => `#${n}`).join("、")
        }</p>`
  }</article>`;
}

function peopleSection(d: TeamDashboard): Markup {
  return html`<section><h2>起動した人ごとの手がかり</h2>
<p class="notice">この欄は、困っている人を助けるためのものです。人の評価には使わないでください。件数は参考値です。失敗の件数は、添えてある実行の件数と一緒に読んでください。件数は、Issue の難しさや担当で変わります。</p>${
    d.people.length === 0
      ? html`<p>この期間に始めた実行はありません。</p>`
      : html`<div class="people">${d.people.map(personArticle)}</div>`
  }<p class="note">並びはログイン名の順です。「起動した人」は okloom run を動かした人で、Issue を書いた人や担当者とは限りません。件数は、その原因が 1 回以上あった実行の数で、やり直して合格した実行も含みます。1 回の実行が複数の原因や理由に当たることがあるので、足しても実行の件数とは合いません。</p></section>`;
}

const STYLE = `
:root{color-scheme:light;--page:#f6f6f5;--surface:#fff;--ink:#191919;--ink2:#5c5c5c;--line:#dedede;--bar:#257de0;--track:#ececeb;--link:#1a5fb4;--warn:#8a4b00}
@media (prefers-color-scheme:dark){:root{color-scheme:dark;--page:#111;--surface:#191919;--ink:#efefef;--ink2:#a8a8a8;--line:#383838;--bar:#338ced;--track:#2a2a2a;--link:#7ab4f5;--warn:#f0b35a}}
*{box-sizing:border-box}
body{margin:0;background:var(--page);color:var(--ink);font:15px/1.7 system-ui,"Hiragino Sans","Yu Gothic UI","Noto Sans CJK JP",sans-serif}
main{max-width:1080px;margin:0 auto;padding:24px 16px 48px}
h1{font-size:24px;margin:0}h2{font-size:18px;margin:0 0 12px}h3{font-size:16px;margin:0}h4{font-size:13px;margin:12px 0 2px}
.made{font-size:20px;font-weight:600;margin:4px 0}
p{margin:4px 0}.note,.none{color:var(--ink2);font-size:13px}.note{margin-top:10px}
.warn{color:var(--warn);font-weight:600}
.notice{border-left:4px solid var(--bar);padding:4px 12px;margin-bottom:12px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;margin:20px 0}
.tile,section{background:var(--surface);border:1px solid var(--line);border-radius:8px}
.tile{padding:12px 16px}.tile span{display:block;color:var(--ink2);font-size:13px}.tile strong{font-size:26px;font-weight:600}
section{padding:18px 20px;margin-bottom:16px}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%}
th,td{padding:6px 10px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--ink2);font-size:13px;font-weight:600;white-space:nowrap}
.text{text-align:left;overflow-wrap:anywhere}.num{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
a{color:var(--link)}ul{margin:2px 0;padding-left:20px}
.bars{margin-bottom:16px}.bar-row{display:grid;grid-template-columns:minmax(9em,16em) 1fr 4em;gap:10px;align-items:center;padding:3px 0}
.track{background:var(--track);height:12px;border-radius:0 4px 4px 0}.bar{display:block;height:12px;background:var(--bar);border-radius:0 4px 4px 0}
.people{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:12px}
article{border:1px solid var(--line);border-radius:8px;padding:12px 16px;overflow-wrap:anywhere}
@media print{body{background:none}section,.tile,article{break-inside:avoid}}
`;

export function formatTeamPage(d: TeamDashboard): string {
  const period = `${d.period.since === null ? "はじめ" : formatTime(d.period.since)} 〜 ${d.period.until === null ? "作った時刻" : formatTime(d.period.until)}`;
  const tile = (label: string, value: string): Markup =>
    html`<div class="tile"><span>${label}</span><strong>${value}</strong></div>`;
  const partial = (complete: boolean, n: number): string => `${n} 件${complete ? "" : "以上"}`;
  const page = html`<!doctype html>
<html lang="ja"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer">
<title>Okloom チームのページ</title><style>${new Markup(STYLE)}</style></head><body><main>
<header><h1>Okloom チームのページ</h1><p class="made">作成：${formatTime(d.generatedAt)}</p>
<p>数える実行：${period}の間に始めたもの</p>
<p class="note">この clone の実行記録だけで作りました。ほかのマシンの実行は入っていません。ページは自動では新しくなりません。${
    d.skippedRuns === 0 ? "" : `読めない実行記録 ${d.skippedRuns} 件は数えていません。`
  }</p></header>
<div class="tiles">${[
    tile("人を待っているもの", partial(d.waiting.complete, d.waiting.items.length)),
    tile("詰まっている Issue", partial(d.stuck.complete, d.stuck.items.length)),
    tile("期間の中の Issue", `${d.outcomes.issues} 件`),
    tile("1 件あたりの費用の中央値（概算）", usd(d.outcomes.costUsd.median)),
  ]}</div>
${[waitingSection(d), stuckSection(d), outcomesSection(d), costSection(d), peopleSection(d)]}
</main></body></html>
`;
  return page.text;
}
