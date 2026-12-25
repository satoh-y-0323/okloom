/**
 * PoC の流れ（docs/architecture.md 3 章。docs/decisions.md「#344」）の、決定論の部分（純粋な処理）。
 *
 * - PoC の Issue（ラベル okloom:poc）の読み方：見出し「ゴール」「理由」「案」（`### A：名前` で 2〜4 案）「比べる観点と
 *   指標」（指標は `名前` と、大きいほうがよいか小さいほうがよいか）「捨てる日」（YYYY-MM-DD）と、任意の「スモークテスト」
 *   （コードブロックに 1 行 1 コマンド）・「参考」
 * - 試作ごとに作業役と評価役に渡す欄（ゴール・理由・完了条件）と、作業役のプロンプトに足す PoC の節
 * - スモークテストのコマンドの決め方：Issue に書いたもの → 設定の E2E → 作業役が試作に書いた poc/smoke.json の順
 * - 比べた結果のコメント（人が読む表と、ADR を作るための JSON）・人の選んだ案の読み方・ADR の文
 *
 * コマンドの流れ（試作・選ぶ・片付け）は poc-run.ts。
 */

import { POC_EVIDENCE_DIR } from "./config.ts";
import { dataMark, hiddenMark, readDataMark } from "./hidden-marks.ts";
import type { IssueSections } from "./issue.ts";
import { NO_RESPONSE, splitSections } from "./issue.ts";
import type { WithheldEvidence } from "./publishable-evidence.ts";
import { redactBeforeCut } from "./redact.ts";

/** 試作がスモークテストのコマンドを書くファイル（プロジェクトのディレクトリからの相対） */
export const POC_SMOKE_FILE = "poc/smoke.json";
/** 載せなかった証拠のすべての一覧（実行記録の置き場所の中） */
export const WITHHELD_FILE = "withheld-evidence.json";
/** スモークテストが指標の値を書くファイル（プロジェクトのディレクトリからの相対） */
export const POC_METRICS_FILE = `${POC_EVIDENCE_DIR}metrics.json`;
/** 案の数の下限と上限 */
export const MIN_POC_OPTIONS = 2;
export const MAX_POC_OPTIONS = 4;

/** 比べた結果のコメントの印（本文の先頭） */
export const COMPARISON_MARKER = hiddenMark("okloom:poc-comparison");
const DATA_PREFIX = "<!-- okloom:poc-data ";
/** 読めなかった選び方のコメントに返した印（同じコメントに 2 度返さない） */
const INVALID_MARKER_PREFIX = "<!-- okloom:poc-invalid ";

const HEADINGS = {
  goal: "ゴール",
  reason: "理由",
  options: "案",
  metrics: "比べる観点と指標",
  discard: "捨てる日",
  smoke: "スモークテスト",
  references: "参考",
} as const;

/** 選び方のコメントの見出し */
export const CHOICE_HEADINGS = { choice: "選んだ案", reason: "理由" } as const;
/** どの案も選ばないときに書く言葉 */
export const NO_CHOICE = "なし";

/** 案 1 つ */
export type PocOption = {
  /** A・B・C…（Issue の見出しの文字） */
  readonly id: string;
  readonly name: string;
  /** 見出しの下の説明。なければ空 */
  readonly description: string;
};

/** 指標 1 つ */
export type PocMetric = {
  readonly name: string;
  readonly better: "higher" | "lower";
};

/** 読んだ PoC の Issue */
export type PocIssue = {
  readonly goal: string;
  readonly reason: string;
  readonly options: readonly PocOption[];
  /** 「比べる観点と指標」の本文（観点の文を含む） */
  readonly perspectives: string;
  readonly metrics: readonly PocMetric[];
  /** 捨てる日（YYYY-MM-DD） */
  readonly discardDate: string;
  /** Issue に書いたスモークテストのコマンド。書いていなければ空 */
  readonly smoke: readonly string[];
  readonly references: string;
};

export type PocParse =
  | { readonly ok: true; readonly poc: PocIssue }
  | { readonly ok: false; readonly problems: readonly string[] };

const OPTION_HEADING = /^ {0,3}#{1,6}[ \t]+([A-Z])[ \t]*[：:][ \t]*(.+?)[ \t#]*$/;
const METRIC_NAME = /`([A-Za-z][A-Za-z0-9_.-]{0,63})`/;
const DATE = /\b(\d{4})-(\d{2})-(\d{2})\b/;

/** YYYY-MM-DD がある日付か */
function isValidDate(year: number, month: number, day: number): boolean {
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

/** 「案」の欄を案ごとに分ける */
function parseOptions(text: string): PocOption[] {
  const options: { id: string; name: string; lines: string[] }[] = [];
  let fence: string | undefined;
  for (const line of text.split("\n")) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch !== null) {
      const marker = fenceMatch[1] ?? "";
      if (fence === undefined) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
    }
    const heading = fence === undefined ? OPTION_HEADING.exec(line) : null;
    if (heading !== null) {
      options.push({ id: heading[1] ?? "", name: (heading[2] ?? "").trim(), lines: [] });
      continue;
    }
    options.at(-1)?.lines.push(line);
  }
  return options.map((o) => ({ id: o.id, name: o.name, description: o.lines.join("\n").trim() }));
}

/** 「比べる観点と指標」から指標を読む。指標の行は `名前` と向き（大きいほうがよい・小さいほうがよい）を持つ */
function parseMetrics(text: string, problems: string[]): PocMetric[] {
  const metrics: PocMetric[] = [];
  for (const line of text.split("\n")) {
    const name = METRIC_NAME.exec(line)?.[1];
    if (name === undefined) continue;
    const higher = /大きいほうがよい|大きいほど良い|higher is better/i.test(line);
    const lower = /小さいほうがよい|小さいほど良い|lower is better/i.test(line);
    if (higher === lower) {
      problems.push(
        `比べる観点と指標: 指標 \`${name}\` に、「大きいほうがよい」か「小さいほうがよい」のどちらか 1 つを書いてください`,
      );
      continue;
    }
    if (metrics.some((m) => m.name === name)) {
      problems.push(`比べる観点と指標: 指標 \`${name}\` が 2 回あります`);
      continue;
    }
    metrics.push({ name, better: higher ? "higher" : "lower" });
  }
  return metrics;
}

/** 「スモークテスト」の欄のコードブロックから、1 行 1 コマンドを読む */
function parseSmoke(text: string): string[] {
  const commands: string[] = [];
  let fence: string | undefined;
  for (const line of text.split("\n")) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch !== null) {
      const marker = fenceMatch[1] ?? "";
      if (fence === undefined) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
      continue;
    }
    if (fence !== undefined && line.trim() !== "") commands.push(line.trim());
  }
  return commands;
}

/** PoC の Issue の本文を読む。足りない・読めないものがあれば、そのすべてを返す */
export function parsePocIssue(body: string): PocParse {
  const found = splitSections(body, Object.values(HEADINGS));
  const text = (name: string): string => {
    const value = found.get(name) ?? "";
    return value === NO_RESPONSE ? "" : value;
  };
  const problems: string[] = [];
  const required = [
    HEADINGS.goal,
    HEADINGS.reason,
    HEADINGS.options,
    HEADINGS.metrics,
    HEADINGS.discard,
  ];
  for (const name of required) {
    if (text(name) === "") problems.push(`見出し「${name}」がないか、中身が空です`);
  }
  const options = parseOptions(text(HEADINGS.options));
  if (text(HEADINGS.options) !== "") {
    if (options.length < MIN_POC_OPTIONS || options.length > MAX_POC_OPTIONS) {
      problems.push(
        `案: \`### A：名前\` の形の見出しで、案を ${MIN_POC_OPTIONS}〜${MAX_POC_OPTIONS} 個書いてください（いま ${options.length} 個）`,
      );
    }
    const ids = options.map((o) => o.id);
    const duplicated = ids.filter((id, index) => ids.indexOf(id) !== index);
    if (duplicated.length > 0) {
      problems.push(`案: 同じ文字の案が 2 回あります（${[...new Set(duplicated)].join("・")}）`);
    }
  }
  const metrics = parseMetrics(text(HEADINGS.metrics), problems);
  if (text(HEADINGS.metrics) !== "" && metrics.length === 0) {
    problems.push(
      "比べる観点と指標: 測る指標を 1 つ以上、`名前`（英数字）と「大きいほうがよい」か「小さいほうがよい」で書いてください",
    );
  }
  let discardDate = "";
  if (text(HEADINGS.discard) !== "") {
    const match = DATE.exec(text(HEADINGS.discard));
    if (match === null || !isValidDate(Number(match[1]), Number(match[2]), Number(match[3]))) {
      problems.push("捨てる日: 日付を YYYY-MM-DD の形で書いてください");
    } else {
      discardDate = match[0];
    }
  }
  const smokeText = text(HEADINGS.smoke);
  const smoke = parseSmoke(smokeText);
  if (smokeText !== "" && smoke.length === 0) {
    problems.push(
      "スモークテスト: コマンドをコードブロック（```）の中に 1 行 1 つ書いてください。書かなければ設定の E2E か試作の poc/smoke.json を使います",
    );
  }
  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    poc: {
      goal: text(HEADINGS.goal),
      reason: text(HEADINGS.reason),
      options,
      perspectives: text(HEADINGS.metrics),
      metrics,
      discardDate,
      smoke,
      references: text(HEADINGS.references),
    },
  };
}

/** その日（UTC）が捨てる日を過ぎたか（捨てる日の当日はまだ過ぎていない） */
export function isPastDiscardDate(discardDate: string, now: Date): boolean {
  return now.toISOString().slice(0, 10) > discardDate;
}

/** 試作のブランチの名前の頭（Issue ごと）。片付けはこの頭で見つける */
export function pocBranchPrefix(issueNumber: number): string {
  return `okloom/poc-${issueNumber}-`;
}

/** 試作のブランチの名前。実行ごとに変え、作り直しても前のブランチを書き換えない */
export function pocBranchOf(issueNumber: number, optionId: string, runId: string): string {
  return `${pocBranchPrefix(issueNumber)}${optionId.toLowerCase()}-${runId}`;
}

/** ブランチの名前から案の文字を読む（試作のブランチでなければ null） */
export function optionOfBranch(issueNumber: number, branch: string): string | null {
  const prefix = pocBranchPrefix(issueNumber);
  if (!branch.startsWith(prefix)) return null;
  const match = /^([a-z])-/.exec(branch.slice(prefix.length));
  return match === null ? null : (match[1] ?? "").toUpperCase();
}

/** スモークテストのコマンドの出どころ */
export type SmokeSource = "issue" | "config" | "worker";

export const SMOKE_SOURCE_LABELS: Readonly<Record<SmokeSource, string>> = {
  issue: "Issue に書いたコマンド",
  config: "設定の E2E のコマンド",
  worker: `試作ごとに作業役が書いた ${POC_SMOKE_FILE}（中身を評価役が判定）`,
};

/** スモークテストの出どころを、Issue に書いたもの → 設定の E2E → 作業役の poc/smoke.json の順で決める */
export function smokeSourceOf(poc: PocIssue, configE2e: readonly string[] | null): SmokeSource {
  if (poc.smoke.length > 0) return "issue";
  if (configE2e !== null && configE2e.length > 0) return "config";
  return "worker";
}

function metricLabel(metric: PocMetric): string {
  return `\`${metric.name}\`（${metric.better === "higher" ? "大きいほうがよい" : "小さいほうがよい"}）`;
}

/** 試作 1 つの作業役と評価役に渡す欄。完了条件は Okloom が PoC の決まりから組む */
export function pocSections(
  issue: { readonly number: number },
  poc: PocIssue,
  option: PocOption,
  source: SmokeSource,
): IssueSections {
  const done = [
    `案 ${option.id}「${option.name}」のやり方で、ゴールを確かめられる最小の動く試作がある。ほかの案のやり方に置き換えていない`,
    "スモークテストが通り、比べる観点を、試作を実際に動かして確かめている",
    `試作を動かした様子のスクリーンショット（画面がないものは、動かした記録）が \`${POC_EVIDENCE_DIR}\` にある`,
    `\`${POC_METRICS_FILE}\` に、指標 ${poc.metrics.map(metricLabel).join("・")} の数値が、試作を動かして測った値で入っている`,
    ...(source === "worker"
      ? [
          `\`${POC_SMOKE_FILE}\` のスモークテストが、試作を実際に起動して比べる観点を確かめている（いつも通るだけのコマンドではない）`,
        ]
      : []),
    "本番の認証情報・本番の資源を使っていない",
  ];
  return {
    goal: `PoC（試作）：Issue #${issue.number} のゴールを、案 ${option.id}「${option.name}」で試す。\n\n${poc.goal}${
      option.description === ""
        ? ""
        : `\n\n案 ${option.id}「${option.name}」：\n${option.description}`
    }`,
    reason: poc.reason,
    done: done.map((line) => `- ${line}`).join("\n"),
    decide: "",
    prerequisites: `これは PoC の試作で、main にはマージしない。捨てる日（${poc.discardDate}）を過ぎたら消す`,
    references: `比べる観点と指標:\n${poc.perspectives}${poc.references === "" ? "" : `\n\n参考:\n${poc.references}`}`,
  };
}

/** 作業役のプロンプトに足す PoC の節（Okloom が書いた文だけ） */
export function pocWorkerSection(input: {
  readonly poc: PocIssue;
  readonly source: SmokeSource;
  readonly smokeCommands: readonly string[];
}): string {
  const metrics = input.poc.metrics.map((m) => `"${m.name}": 数値`).join(", ");
  const smoke =
    input.source === "worker"
      ? `- スモークテストは、あなたが試作の中に \`${POC_SMOKE_FILE}\` を書いてコミットしてください。形は \`{"setup": ["依存を入れるコマンド", …], "smoke": ["試作を起動して比べる観点を確かめるコマンド", …], "measure": ["指標を測って ${POC_METRICS_FILE} に書くコマンド", …]}\` です（setup と measure は省けます）。Okloom はプロジェクトのディレクトリで、setup → smoke → measure の順に shell を通して動かします。1 つでも落ちたら不合格です
- 評価役は、このスモークテストが試作を実際に起動して比べる観点を確かめているか（いつも通るだけのコマンドでないか）を判定します`
      : `- スモークテストのコマンドは決まっていて、あなたは変えられません（${input.source === "issue" ? "Issue に書いたもの" : "設定の E2E"}）。Okloom はプロジェクトのディレクトリで次のコマンドを動かします:
${input.smokeCommands.map((command) => `  - \`${command}\``).join("\n")}
- 指標をこのコマンドが測らないときは、\`${POC_SMOKE_FILE}\` に \`{"measure": ["指標を測って ${POC_METRICS_FILE} に書くコマンド", …]}\` を書いてコミットしてください。Okloom はスモークテストの後に measure を動かします`;
  return `## PoC（試作）
これは PoC の試作です。Issue のデータの goal にある 1 つの案だけを、動く形で素早く作ってください。作り込みより、比べる観点を確かめられることを優先します。
- 試作は main にマージされません。捨てる日を過ぎたら消えます。本番の実装は、人が案を選んだ後に作り直します
- 本番の認証情報・本番の資源（デプロイ・本番のデータベースなど）は使わないでください。手元で動くものだけで作ります
- Okloom は型・lint・単体テストを動かしません。確かめるのは、スモークテスト（E2E）と、その証拠と、評価役の判定です
${smoke}
- スモークテストは毎回、\`${POC_EVIDENCE_DIR}\` に試作を動かした様子のスクリーンショット（画面がないものは動かした記録）と、\`${POC_METRICS_FILE}\`（\`{${metrics}}\`）を書くようにしてください。\`${POC_EVIDENCE_DIR}\` はコミットしないでください（Okloom が検証の前に消し、合格した証拠を自分でコミットします）
`;
}

/** 作業役が試作に書く poc/smoke.json */
export type PocSmokeFile = {
  readonly setup: readonly string[];
  readonly smoke: readonly string[];
  readonly measure: readonly string[];
};

/** poc/smoke.json を読む。読めなければ理由 */
export function parseSmokeFile(
  text: string,
):
  | { readonly ok: true; readonly value: PocSmokeFile }
  | { readonly ok: false; readonly reason: string } {
  let value: unknown;
  try {
    value = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (error) {
    return {
      ok: false,
      reason: `JSON として読めません: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, reason: "オブジェクトにしてください" };
  }
  const record = value as Record<string, unknown>;
  const unknown = Object.keys(record).filter((key) => !["setup", "smoke", "measure"].includes(key));
  if (unknown.length > 0)
    return { ok: false, reason: `知らない項目があります: ${unknown.join(", ")}` };
  const list = (key: string): string[] | string => {
    const item = record[key];
    if (item === undefined) return [];
    if (!Array.isArray(item) || item.some((c) => typeof c !== "string" || c.trim() === "")) {
      return `${key}: コマンドの文字列の配列にしてください`;
    }
    return item as string[];
  };
  const setup = list("setup");
  const smoke = list("smoke");
  const measure = list("measure");
  for (const item of [setup, smoke, measure]) {
    if (typeof item === "string") return { ok: false, reason: item };
  }
  return {
    ok: true,
    value: { setup: setup as string[], smoke: smoke as string[], measure: measure as string[] },
  };
}

/** metrics.json を読む。指標ごとの数値（読めない・数でないものは null） */
export function readMetrics(
  text: string | null,
  metrics: readonly PocMetric[],
): Record<string, number | null> {
  let value: unknown = null;
  if (text !== null) {
    try {
      value = JSON.parse(text.replace(/^\uFEFF/, ""));
    } catch {
      value = null;
    }
  }
  const record =
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  return Object.fromEntries(
    metrics.map((m) => {
      const item = record[m.name];
      return [m.name, typeof item === "number" && Number.isFinite(item) ? item : null];
    }),
  );
}

/** 試作 1 つの結果（比べた結果のコメントと ADR の材料） */
export type PrototypeResult = {
  readonly option: string;
  readonly name: string;
  /** passed：スモークテストと評価役に合格した。failed：作れなかった */
  readonly status: "passed" | "failed";
  /** 作れなかった理由（合格なら null） */
  readonly reason: string | null;
  /** push したブランチ（コミットがなく push しなかったら null） */
  readonly branch: string | null;
  readonly commit: string | null;
  readonly metrics: Readonly<Record<string, number | null>>;
  /** スクリーンショット（ブランチの中のパス。リポジトリのルートから） */
  readonly screenshots: readonly string[];
  /** ブランチに載せなかった証拠（#447。なければ書かない。パスは screenshots と同じ形） */
  readonly withheld?: readonly WithheldEvidence[];
  /** screenshots と withheld に書ききれなかった数（コメントの JSON だけ） */
  readonly omitted?: { readonly screenshots: number; readonly withheld: number };
  /** 指標のほかに、ブランチに載せた証拠が 1 つもない（#447） */
  readonly evidenceMissing?: true;
  readonly costUsd: number | null;
  readonly durationMs: number | null;
  /** 作業役の要約か評価役の要約（Okloom が受け取った文。表には載せず、案ごとの節に引用する） */
  readonly summary: string;
};

/** 比べた結果のコメントに埋める JSON（ADR の材料） */
export type ComparisonData = {
  readonly version: 1;
  readonly discardDate: string;
  readonly smokeSource: SmokeSource;
  readonly metrics: readonly PocMetric[];
  readonly results: readonly PrototypeResult[];
};

/** 比べた結果のコメントから、Okloom が最後に埋めた JSON を読む。途中の文は読まない。読めなければ null */
export function parseComparisonData(body: string): ComparisonData | null {
  if (!body.startsWith(COMPARISON_MARKER)) return null;
  const value = readDataMark(body, DATA_PREFIX, "last") as ComparisonData | null;
  if (value?.version !== 1 || !Array.isArray(value.results) || !Array.isArray(value.metrics)) {
    return null;
  }
  return value;
}

/** 表のセルに入れる文（`|` と改行を崩れない形にする） */
function cell(text: string): string {
  return text.replace(/\r?\n/g, " ").replaceAll("|", "\\|");
}

function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 1000) / 1000);
}

function formatCost(costUsd: number | null): string {
  return costUsd === null ? "—" : `$${costUsd.toFixed(2)}`;
}

function formatDuration(durationMs: number | null): string {
  if (durationMs === null) return "—";
  const minutes = durationMs / 60_000;
  return minutes < 1
    ? `${Math.max(1, Math.round(durationMs / 1000))} 秒`
    : `${Math.round(minutes)} 分`;
}

/** 指標ごとにいちばんよい値の案（そろわなければなし） */
function bestOf(data: ComparisonData, metric: PocMetric): Set<string> {
  const values = data.results
    .filter((r) => r.status === "passed")
    .map((r) => ({ option: r.option, value: r.metrics[metric.name] ?? null }))
    .filter((v): v is { option: string; value: number } => v.value !== null);
  if (values.length < 2) return new Set();
  const best = (metric.better === "higher" ? Math.max : Math.min)(...values.map((v) => v.value));
  return new Set(values.filter((v) => v.value === best).map((v) => v.option));
}

/** 比べた表（コメントと ADR で同じもの） */
export function comparisonTable(data: ComparisonData, link: LinkOf): string {
  const header = [
    "案",
    "結果",
    ...data.metrics.map(
      (m) => `\`${m.name}\`（${m.better === "higher" ? "大きいほうがよい" : "小さいほうがよい"}）`,
    ),
    "費用",
    "時間",
    "ブランチ",
  ];
  const best = new Map(data.metrics.map((m) => [m.name, bestOf(data, m)]));
  const rows = data.results.map((r) => [
    cell(`${r.option}：${r.name}`),
    r.status !== "passed"
      ? "作れなかった"
      : r.evidenceMissing === true
        ? "動いた（証拠は載せていません）"
        : "動いた",
    ...data.metrics.map((m) => {
      const value = r.metrics[m.name] ?? null;
      if (value === null) return "—";
      return best.get(m.name)?.has(r.option) === true
        ? `**${formatNumber(value)}**`
        : formatNumber(value);
    }),
    formatCost(r.costUsd),
    formatDuration(r.durationMs),
    r.branch === null ? "（push なし）" : linkText(`\`${r.branch}\``, link.branch(r.branch)),
  ]);
  return [
    `| ${header.join(" | ")} |`,
    `|${header.map(() => "---").join("|")}|`,
    ...rows.map((row) => `| ${row.join(" | ")} |`),
  ].join("\n");
}

/** ブランチとファイルへのリンクの作り方（置き場所ごと。作れなければ null） */
export type LinkOf = {
  readonly branch: (branch: string) => string | null;
  readonly file: (branch: string, path: string) => string | null;
};

function linkText(text: string, url: string | null): string {
  return url === null ? text : `[${text}](${url})`;
}

/** 文を引用にする（Okloom が受け取った文は、引用で Okloom の文と分ける） */
function quote(text: string): string {
  return text
    .trim()
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}

/** コメントに並べる名前の、囲みを抜ける文字（制御文字と `` ` ``）を置き換える */
const inline = (text: string): string => text.replace(/[\p{Cc}`]/gu, "?");

/** 案ごとに並べる証拠の数の上限と、長い文の上限（文字）。1 つめで収まらなければ、次に進む */
const COMMENT_LIMITS = [
  { items: 20, chars: 8000 },
  { items: 5, chars: 1000 },
  { items: 0, chars: 200 },
] as const;
/** 置き場所の上限（65,000 文字）に、伏せる処理で延びる分の余裕を持たせる */
const COMMENT_BUDGET = 60_000;

/** コメントと、埋める JSON に載せる分だけにする。切る前に秘密を伏せる */
function trimmed(data: ComparisonData, limit: (typeof COMMENT_LIMITS)[number]): ComparisonData {
  const short = (text: string, max: number): string => {
    if (text.length <= max) return text;
    const safe = redactBeforeCut(text);
    return safe.length <= max ? safe : `${safe.slice(0, max)}…`;
  };
  return {
    ...data,
    results: data.results.map((result) => {
      const withheld = (result.withheld ?? []).slice(0, limit.items);
      const screenshots = result.screenshots.slice(0, limit.items);
      const omitted = {
        screenshots: result.screenshots.length - screenshots.length,
        withheld: (result.withheld?.length ?? 0) - withheld.length,
      };
      return {
        ...result,
        reason: result.reason === null ? null : short(result.reason, limit.chars),
        summary: short(result.summary, limit.chars),
        screenshots,
        ...(result.withheld === undefined
          ? {}
          : { withheld: withheld.map((w) => ({ ...w, path: short(w.path, 300) })) }),
        ...(omitted.screenshots + omitted.withheld === 0 ? {} : { omitted }),
      };
    }),
  };
}

/** 選び方と、終わりに埋める JSON が切り落とされない長さにする */
function fitted(data: ComparisonData, render: (data: ComparisonData) => string): string {
  let comment = "";
  for (const limit of COMMENT_LIMITS) {
    comment = render(trimmed(data, limit));
    if (comment.length <= COMMENT_BUDGET) break;
  }
  return comment;
}

/** ブランチに載せなかった証拠の行 */
function withheldLines(result: PrototypeResult): string[] {
  const more = result.omitted?.withheld ?? 0;
  const place =
    result.status === "passed"
      ? "元のファイルは、試作を動かした機械の実行記録にあります"
      : "作業役がコミットしていたので、試作を push していません";
  return [
    ...(result.withheld ?? []).map(
      ({ path, reasons }) =>
        `- ブランチに載せなかった証拠: \`${inline(path)}\`（${reasons.join("・")}。${place}）`,
    ),
    ...(more === 0
      ? []
      : [
          `- ブランチに載せなかった証拠は、ほか ${more} 件（すべての一覧は実行記録の \`${WITHHELD_FILE}\`）`,
        ]),
  ];
}

/** 比べた結果のコメント */
export const comparisonComment = (data: ComparisonData, link: LinkOf): string =>
  fitted(data, (shown) => renderComparison(shown, link));

function renderComparison(data: ComparisonData, link: LinkOf): string {
  const sections = data.results.map((r) => {
    const lines = [`### 案 ${r.option}：${r.name}`, ""];
    if (r.status === "failed")
      lines.push(`作れませんでした：${r.reason ?? "理由は実行記録にあります"}`, "");
    if (r.summary.trim() !== "") lines.push(quote(r.summary), "");
    for (const path of r.screenshots) {
      const url = r.branch === null ? null : link.file(r.branch, path);
      const name = inline(path);
      lines.push(
        url === null
          ? `- スクリーンショット: \`${name}\``
          : `![${cell(name).replace(/[[\]]/g, "\\$&")}](${url})`,
      );
    }
    const more = r.omitted?.screenshots ?? 0;
    if (more > 0) lines.push(`- スクリーンショットは、ほか ${more} 件（試作のブランチにあります）`);
    if (r.evidenceMissing === true) {
      lines.push(
        "- **この案の証拠は、ブランチに 1 つも載せていません**。ブランチとこのコメントだけでは、動いた様子を確かめられません。選ぶ前に、試作を動かした機械の実行記録で確かめてください",
      );
    } else if (r.screenshots.length + more === 0 && r.status === "passed")
      lines.push("- スクリーンショットはありません");
    lines.push(...withheldLines(r));
    return lines.join("\n").trimEnd();
  });
  return `${COMPARISON_MARKER}
## PoC の比べた結果

案ごとの試作を、別々のブランチで作りました。試作は main にマージしません。

- スモークテスト：${SMOKE_SOURCE_LABELS[data.smokeSource]}
- 捨てる日：${data.discardDate}（過ぎたら、Okloom が試作のブランチをすべて消します）
- 太字は、その指標でいちばんよい値です

${comparisonTable(data, link)}

${sections.join("\n\n")}

## 選び方
書き込み権限のある人が、このコメントの後に次の形でコメントしてください。次の \`okloom poc\` が、選んだ案と理由を ADR にした PR を作り、選ばれなかった試作を片付けます。どの案も採らないときは、選んだ案に「${NO_CHOICE}」と書きます。

\`\`\`
## ${CHOICE_HEADINGS.choice}
A

## ${CHOICE_HEADINGS.reason}
（選んだ理由）
\`\`\`
${dataMark(DATA_PREFIX, data)}`;
}

/**
 * すべての案が作れなかったときのコメント（人に回す）。比べるものがないので、選び方は載せず、案ごとの理由と表だけを
 * 載せる。比べた結果の印（COMPARISON_MARKER）を付けないので、選び方のコメントを待たない
 */
export const allFailedComment = (data: ComparisonData, link: LinkOf): string =>
  fitted(data, (shown) => renderAllFailed(shown, link));

function renderAllFailed(data: ComparisonData, link: LinkOf): string {
  const reasons = data.results.flatMap((r) => [
    `- 案 ${r.option}：${r.name}：${r.reason ?? "理由は実行記録にあります"}${r.branch === null ? "" : `（ブランチ \`${r.branch}\`）`}`,
    ...withheldLines(r).map((line) => `  ${line}`),
  ]);
  return `## PoC の試作をすべて作れませんでした

どの案の試作も、次の理由で使えるものにならなかったので、比べられるものがありません。人に回します。

${reasons.join("\n")}

${comparisonTable(data, link)}

Issue（案・比べる観点・スモークテスト）を直すか、環境を直してから、\`okloom:needs-human\` を外してください。次の \`okloom poc\` が試作を作り直します。`;
}

/** 人の選んだ案 */
export type PocChoice = {
  /** 選んだ案の文字。どの案も選ばなければ null */
  readonly option: string | null;
  readonly reason: string;
};

/** 選び方のコメントを読む。見出しがなければ null、見出しはあるが読めなければ理由 */
export function parseChoice(
  body: string,
  options: readonly string[],
):
  | { readonly ok: true; readonly choice: PocChoice }
  | { readonly ok: false; readonly reason: string }
  | null {
  const found = splitSections(body, [CHOICE_HEADINGS.choice, CHOICE_HEADINGS.reason]);
  if (!found.has(CHOICE_HEADINGS.choice)) return null;
  const value = (found.get(CHOICE_HEADINGS.choice) ?? "").split("\n")[0]?.trim() ?? "";
  const reason = found.get(CHOICE_HEADINGS.reason) ?? "";
  if (reason === "") {
    return { ok: false, reason: `見出し「${CHOICE_HEADINGS.reason}」がないか、中身が空です` };
  }
  if (value === NO_CHOICE) return { ok: true, choice: { option: null, reason } };
  const id = /^(?:案\s*)?([A-Za-z])(?:\s|[：:]|$)/.exec(value)?.[1]?.toUpperCase();
  if (id === undefined || !options.includes(id)) {
    return {
      ok: false,
      reason: `「${CHOICE_HEADINGS.choice}」には、${options.join("・")} のどれかか「${NO_CHOICE}」を書いてください（書いてあったもの: ${value === "" ? "空" : value}）`,
    };
  }
  return { ok: true, choice: { option: id, reason } };
}

/** 読めなかった選び方のコメントに返すコメント */
export function invalidChoiceComment(commentId: string, reason: string): string {
  return `${hiddenMark(`okloom:poc-invalid ${commentId}`)}
Okloom は、案を選んだコメントを読めませんでした：${reason}

比べた結果のコメントの「選び方」の形で、もう一度コメントしてください。`;
}

/** Okloom が読めなかったと返した選び方のコメントの ID */
export function answeredInvalidIds(bodies: readonly string[]): Set<string> {
  const ids = new Set<string>();
  for (const body of bodies) {
    if (!body.startsWith(INVALID_MARKER_PREFIX)) continue;
    const end = body.indexOf(" -->");
    if (end > 0) ids.add(body.slice(INVALID_MARKER_PREFIX.length, end));
  }
  return ids;
}

/** ADR のファイルのパス（プロジェクトのディレクトリからの相対） */
export function adrPathOf(adrDir: string, issueNumber: number): string {
  return `${adrDir}/${issueNumber}-poc.md`;
}

/** ADR の文 */
export function adrDocument(input: {
  readonly issue: { readonly number: number; readonly title: string; readonly url: string };
  readonly poc: PocIssue;
  readonly data: ComparisonData;
  readonly choice: PocChoice;
  readonly chooser: string;
  readonly date: string;
}): string {
  const { issue, poc, data, choice } = input;
  const chosen =
    choice.option === null ? null : data.results.find((r) => r.option === choice.option);
  const chosenOption = poc.options.find((o) => o.id === choice.option);
  const chosenLabel =
    choice.option === null
      ? `${NO_CHOICE}（どの案も採らない）`
      : `${choice.option}：${chosenOption?.name ?? chosen?.name ?? ""}`;
  const noLinks: LinkOf = { branch: () => null, file: () => null };
  const keep =
    chosen?.branch == null
      ? "試作はすべて片付けました。"
      : `選んだ案の試作のブランチ \`${chosen.branch}\` は、本番の実装の参考に捨てる日（${data.discardDate}）まで残し、その後 Okloom が消します。ほかの試作は片付けました。`;
  return `# ADR：${issue.title}

- 日付：${input.date}
- 状態：${choice.option === null ? "どの案も採らない" : "採用"}
- 選んだ案：${chosenLabel}
- 選んだ人：${input.chooser}
- PoC の Issue：${issue.url}

## 背景（ゴール）
${poc.goal}

## 理由
${poc.reason}

## 比べた案
${poc.options.map((o) => `- ${o.id}：${o.name}`).join("\n")}

比べる観点と指標：

${poc.perspectives}

スモークテスト：${SMOKE_SOURCE_LABELS[data.smokeSource]}

${comparisonTable(data, noLinks)}

## 決定
${chosenLabel}

${choice.reason}

## 試作の扱い
試作は main にマージしません（PoC の決まり：捨てるか作り直す）。${keep}
`;
}

/** ADR の PR の本文 */
export function adrPullRequestBody(input: {
  readonly issue: { readonly number: number; readonly title: string };
  readonly adrPath: string;
  readonly choice: PocChoice;
  readonly chosenBranch: string | null;
  readonly poc: PocIssue;
  readonly chosenName: string | null;
}): string {
  const draft =
    input.choice.option === null
      ? ""
      : `
## 本番の実装の Issue の下書き
試作はマージしません。本番の実装は、次のような Issue を人が立てて、作り直します（新規アプリなら、骨組みを作るときにこの ADR を使います）。

\`\`\`
## ゴール
${input.poc.goal.trim()}（案 ${input.choice.option}「${input.chosenName ?? ""}」で、本番の品質で作る）

## 理由
${input.adrPath} の ADR で、PoC の結果からこの案を選んだため。

## 完了条件
- （本番で満たすことを書く）

## 参考
- ADR: ${input.adrPath}
- PoC の Issue: #${input.issue.number}${input.chosenBranch === null ? "" : `\n- 試作のブランチ（捨てる日まで）: ${input.chosenBranch}`}
\`\`\`
`;
  return `## 関連 Issue
Closes #${input.issue.number}

## 変更内容
PoC「${input.issue.title}」で人が選んだ案と理由を、ADR（\`${input.adrPath}\`）に残します。Okloom が Issue の比べた結果のコメントと、選んだコメントから書きました。この PR は自動マージしません。中身を確かめてからマージしてください。
${draft}
## 検証
文書の追加だけです。比べた結果（スモークテスト・スクリーンショット・測った値）は PoC の Issue のコメントにあります。
`;
}
