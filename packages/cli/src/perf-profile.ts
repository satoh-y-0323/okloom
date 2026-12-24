/**
 * `okloom perf propose` のうち、入力だけから決まる部分（docs/decisions.md「#306」）。
 *
 * - Node の `.cpuprofile` を、自分の時間の長い関数の上位の表にまとめる
 * - 出力の中の手元の絶対パスを、プロジェクトからの相対のパスに直す
 * - claude の改善案の形を確かめ、触るファイルと根拠を決定論で確かめる
 * - 決まった形の Issue（ゴール・理由・完了条件。目標と許す幅は設定から入れる）を組み立てる
 */

import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { PERF_BUILTIN_METRIC, type PerfSettings } from "./config.ts";
import { hiddenMark } from "./hidden-marks.ts";
import { formatNumber } from "./perf.ts";

/** `.cpuprofile` の表に載せる関数の数 */
export const PROFILE_TOP_FUNCTIONS = 30;
/** 集めるプロファイラーの出力の上限（バイト。全体） */
export const PROFILE_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
/** 1 回で作る Issue の数の既定と上限 */
export const DEFAULT_PROPOSALS = 3;
export const MAX_PROPOSALS = 10;
/** 根拠の断片の最小の長さ（短すぎる断片はどこにでも当たる） */
export const MIN_EVIDENCE_LENGTH = 3;
/** Issue の本文の印。同じ案の Issue を作り直さない */
export const PROPOSAL_MARKER = /<!-- okloom:perf-proposal ([0-9a-f]{12}) -->/;

// ---- .cpuprofile ----

type CallFrame = {
  readonly functionName: string;
  readonly url: string;
  readonly lineNumber: number;
};

export type ProfileFunction = {
  readonly functionName: string;
  readonly url: string;
  /** 1 から数えた行。分からなければ null */
  readonly line: number | null;
  readonly selfMs: number;
  readonly percent: number;
};

export type ProfileSummary = {
  readonly totalMs: number;
  readonly functions: readonly ProfileFunction[];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** 表に載せない枠（全体の根と、何もしていない時間） */
const SKIPPED_FRAMES = new Set(["(root)", "(idle)"]);

/**
 * Node の `.cpuprofile`（Chrome DevTools の CPU プロファイルの形）を、自分の時間の長い順の関数の一覧にまとめる。
 * 自分の時間は samples と timeDeltas から数え、なければ hitCount を全体の時間で割り振る。同じ関数（名前・場所・行）
 * の別々の呼び出しの経路は 1 つにまとめる。形が違えば理由を返す
 */
export function summarizeCpuProfile(
  raw: unknown,
  top: number = PROFILE_TOP_FUNCTIONS,
): { ok: true; summary: ProfileSummary } | { ok: false; reason: string } {
  if (!isRecord(raw) || !Array.isArray(raw.nodes)) {
    return { ok: false, reason: "nodes の配列がありません（.cpuprofile の形ではありません）" };
  }
  const frames = new Map<number, CallFrame>();
  const hits = new Map<number, number>();
  for (const node of raw.nodes) {
    if (!isRecord(node) || typeof node.id !== "number" || !isRecord(node.callFrame)) {
      return { ok: false, reason: "nodes に id と callFrame のない項目があります" };
    }
    const frame = node.callFrame;
    frames.set(node.id, {
      functionName: typeof frame.functionName === "string" ? frame.functionName : "",
      url: typeof frame.url === "string" ? frame.url : "",
      lineNumber: typeof frame.lineNumber === "number" ? frame.lineNumber : -1,
    });
    hits.set(node.id, typeof node.hitCount === "number" ? node.hitCount : 0);
  }
  // 自分の時間（マイクロ秒）
  const selfUs = new Map<number, number>();
  const samples = Array.isArray(raw.samples) ? raw.samples : [];
  const deltas = Array.isArray(raw.timeDeltas) ? raw.timeDeltas : [];
  if (samples.length > 0 && deltas.length === samples.length) {
    // timeDeltas[i] は samples[i] の前の時間。次の標本までの時間をその標本の関数に数える
    for (let i = 0; i < samples.length; i++) {
      const id = samples[i];
      const next = i + 1 < deltas.length ? deltas[i + 1] : 0;
      if (typeof id !== "number" || typeof next !== "number" || next < 0) continue;
      selfUs.set(id, (selfUs.get(id) ?? 0) + next);
    }
  } else {
    const totalHits = [...hits.values()].reduce((a, b) => a + b, 0);
    const span =
      typeof raw.endTime === "number" && typeof raw.startTime === "number"
        ? raw.endTime - raw.startTime
        : 0;
    const perHit = totalHits > 0 && span > 0 ? span / totalHits : 1000;
    for (const [id, count] of hits) selfUs.set(id, count * perHit);
  }
  const grouped = new Map<string, { frame: CallFrame; us: number }>();
  let totalUs = 0;
  for (const [id, us] of selfUs) {
    const frame = frames.get(id);
    if (frame === undefined || SKIPPED_FRAMES.has(frame.functionName) || us <= 0) continue;
    totalUs += us;
    const key = `${frame.functionName}\u0000${frame.url}\u0000${frame.lineNumber}`;
    const entry = grouped.get(key);
    if (entry === undefined) grouped.set(key, { frame, us });
    else entry.us += us;
  }
  const functions = [...grouped.values()]
    .sort(
      (a, b) =>
        b.us - a.us ||
        a.frame.url.localeCompare(b.frame.url) ||
        a.frame.functionName.localeCompare(b.frame.functionName),
    )
    .slice(0, top)
    .map(({ frame, us }) => ({
      functionName: frame.functionName === "" ? "(無名)" : frame.functionName,
      url: frame.url,
      line: frame.lineNumber >= 0 ? frame.lineNumber + 1 : null,
      selfMs: us / 1000,
      percent: totalUs > 0 ? (us / totalUs) * 100 : 0,
    }));
  return { ok: true, summary: { totalMs: totalUs / 1000, functions } };
}

const cell = (text: string): string => text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

/** まとめた一覧を Markdown の表にする（file は表の見出しに出すファイルの名前） */
export function formatProfileSummary(file: string, summary: ProfileSummary): string {
  return [
    `# ${file} の自分の時間の長い関数（上位 ${summary.functions.length} 件）`,
    "",
    `何もしていない時間を除いた全体: ${formatNumber(summary.totalMs)} ms`,
    "",
    "| 順位 | 関数 | 場所 | 自分の時間（ms） | 割合 |",
    "|---:|---|---|---:|---:|",
    ...summary.functions.map(
      (f, index) =>
        `| ${index + 1} | ${cell(f.functionName)} | ${cell(f.url === "" ? "(場所なし)" : `${f.url}${f.line === null ? "" : `:${f.line}`}`)} | ${formatNumber(f.selfMs)} | ${f.percent.toFixed(1)}% |`,
    ),
    "",
  ].join("\n");
}

// ---- 手元のパス ----

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** パスの書き方の違い（区切り・file: の URL）を並べる */
function pathVariants(path: string): string[] {
  const forward = path.replace(/\\/g, "/");
  const back = path.replace(/\//g, "\\");
  const url = pathToFileURL(path).href;
  return [...new Set([path, forward, back, url, decodeURI(url)])];
}

/**
 * 出力の中の手元の絶対パスを置き換える。replacements は「絶対パス → 置き換える文字列」で、置き換える文字列が空なら
 * パスとその後の区切りを消す（プロジェクトからの相対のパスになる）。長いパスから先に当てる。Windows では大文字と
 * 小文字を区別しない
 */
export function relativizePaths(
  text: string,
  replacements: readonly { readonly path: string; readonly replace: string }[],
  platform: NodeJS.Platform = process.platform,
): string {
  const flags = platform === "win32" ? "gi" : "g";
  const variants = replacements
    .filter((r) => r.path !== "")
    .flatMap((r) => pathVariants(r.path).map((variant) => ({ variant, replace: r.replace })))
    .sort((a, b) => b.variant.length - a.variant.length);
  let out = text;
  for (const { variant, replace } of variants) {
    const pattern = new RegExp(`${escapeRegExp(variant)}([\\\\/])?`, flags);
    out = out.replace(pattern, (_match: string, sep: string | undefined) =>
      replace === "" ? (sep === undefined ? "." : "") : `${replace}${sep === undefined ? "" : "/"}`,
    );
  }
  return out;
}

/** 本文に残ってはいけない手元のパス（区切りの違いを含む）。見つかったものを返す */
export function findLocalPaths(text: string, paths: readonly string[]): string[] {
  const normalized = text.replace(/\\/g, "/").toLowerCase();
  const found = paths.filter((path) => {
    if (path === "") return false;
    return pathVariants(path).some((v) => normalized.includes(v.replace(/\\/g, "/").toLowerCase()));
  });
  // 利用者の家のディレクトリらしい絶対パス
  if (
    /(^|[\s`'"(])(?:[a-z]:\/(?:users|documents and settings)\/|\/users\/|\/home\/)/.test(normalized)
  ) {
    found.push("利用者のディレクトリらしい絶対パス");
  }
  return [...new Set(found)];
}

// ---- 改善案 ----

export type PerfProposalDraft = {
  readonly title: string;
  readonly goal: string;
  readonly reason: string;
  readonly approach: string;
  readonly files: readonly string[];
  readonly evidence: readonly string[];
};

const textField = { type: "string", minLength: 1 };

/** claude の最後の応答の形（`--json-schema`） */
export const PERF_PROPOSAL_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["proposals"],
  properties: {
    proposals: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title", "goal", "reason", "approach", "files", "evidence"],
        properties: {
          title: textField,
          goal: textField,
          reason: textField,
          approach: textField,
          files: { type: "array", minItems: 1, items: textField },
          evidence: { type: "array", minItems: 1, items: textField },
        },
      },
    },
  },
};

const nonEmpty = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

/** claude の応答を読む。形が違えば理由を返す */
export function parsePerfProposals(
  raw: unknown,
): { ok: true; proposals: PerfProposalDraft[] } | { ok: false; reason: string } {
  if (!isRecord(raw) || !Array.isArray(raw.proposals)) {
    return { ok: false, reason: "応答に proposals の配列がありません" };
  }
  const proposals: PerfProposalDraft[] = [];
  for (const [index, item] of raw.proposals.entries()) {
    const at = `proposals[${index}]`;
    if (!isRecord(item)) return { ok: false, reason: `${at} がオブジェクトではありません` };
    for (const key of ["title", "goal", "reason", "approach"] as const) {
      if (!nonEmpty(item[key])) return { ok: false, reason: `${at}.${key} が空です` };
    }
    for (const key of ["files", "evidence"] as const) {
      const list = item[key];
      if (!Array.isArray(list) || list.length === 0 || !list.every(nonEmpty)) {
        return { ok: false, reason: `${at}.${key} は空でない文字列の配列にしてください` };
      }
    }
    proposals.push({
      title: (item.title as string).trim(),
      goal: (item.goal as string).trim(),
      reason: (item.reason as string).trim(),
      approach: (item.approach as string).trim(),
      files: (item.files as string[]).map((f) => f.trim()),
      evidence: (item.evidence as string[]).map((e) => e.trim()),
    });
  }
  return { ok: true, proposals };
}

/** 触るファイルの書き方をそろえる（`./` と `\` を直す）。プロジェクトの外や絶対パスなら null */
export function normalizeProjectPath(path: string): string | null {
  const forward = path.replace(/\\/g, "/").replace(/^(\.\/)+/, "");
  if (forward === "" || forward.startsWith("/") || /^[A-Za-z]:/.test(forward)) return null;
  if (forward.split("/").some((s) => s === ".." || s === "")) return null;
  return forward;
}

/** 案の印（触るファイルと根拠から決まる） */
export function proposalKey(draft: Pick<PerfProposalDraft, "files" | "evidence">): string {
  const files = draft.files.map((f) => normalizeProjectPath(f) ?? f).sort();
  const evidence = [...draft.evidence].sort();
  return createHash("sha256")
    .update(JSON.stringify([files, evidence]))
    .digest("hex")
    .slice(0, 12);
}

/** Issue の本文の印を読む */
export function proposalKeyOf(body: string): string | null {
  return PROPOSAL_MARKER.exec(body)?.[1] ?? null;
}

/**
 * 案を決定論で確かめる。触るファイルはベースのコミットのプロジェクトにあるファイル（fileExists で確かめる）、
 * 根拠はプロファイラーの出力（まとめた表・ログ・集めたファイル）に文字どおり出てくる断片に限る。
 * 合わない理由を返す（空なら合う）
 */
export function screenPerfProposal(
  draft: PerfProposalDraft,
  input: { readonly fileExists: (path: string) => boolean; readonly corpus: string },
): string[] {
  const reasons: string[] = [];
  for (const file of draft.files) {
    const normalized = normalizeProjectPath(file);
    if (normalized === null) {
      reasons.push(`触るファイル ${file} がプロジェクトの中の相対のパスではありません`);
    } else if (!input.fileExists(normalized)) {
      reasons.push(`触るファイル ${normalized} がベースのコミットにありません`);
    }
  }
  for (const fragment of draft.evidence) {
    if (fragment.length < MIN_EVIDENCE_LENGTH) {
      reasons.push(`根拠「${fragment}」が短すぎます（${MIN_EVIDENCE_LENGTH} 文字以上）`);
    } else if (!input.corpus.includes(fragment)) {
      reasons.push(`根拠「${fragment}」がプロファイラーの出力にありません`);
    }
  }
  return reasons;
}

// ---- Issue ----

const TITLE_MAX = 80;

export function perfIssueTitle(draft: PerfProposalDraft): string {
  const title = draft.title.replace(/\s+/g, " ").trim();
  const short = title.length > TITLE_MAX ? `${title.slice(0, TITLE_MAX - 1)}…` : title;
  return `性能の改善: ${short}`;
}

const code = (text: string): string => `\`${text.replace(/`/g, "'")}\``;

const DIRECTION_LABELS = { lower: "小さいほど良い", higher: "大きいほど良い" } as const;

/** 完了条件（設定から決定論で組む） */
export function perfCompletionCriteria(settings: PerfSettings): string[] {
  // wallMs は設定に書かなくても小さいほど良い（config.ts の perfOf が足す）
  const direction = (metric: string): string =>
    DIRECTION_LABELS[settings.metrics[metric] ?? settings.metrics[PERF_BUILTIN_METRIC] ?? "lower"];
  return [
    `目標の指標 ${code(settings.target.metric)}（${direction(settings.target.metric)}）の中央値が ${settings.target.minImprovementPercent}% 以上良くなり、Mann–Whitney の U 検定で p < 0.05（Okloom がベースと新しいコミットを同じマシンで交互に、新旧それぞれ ${settings.runs} 回測る。暖機の 1 回は数えない）`,
    ...settings.guards.map(
      (g) =>
        `悪化させてはいけない指標 ${code(g.metric)}（${direction(g.metric)}）の中央値の悪化が ${g.maxRegressionPercent}% 以内`,
    ),
    "設定の check と E2E が通り、利用者から見た振る舞いを変えない",
  ];
}

/** Issue の本文 */
export function perfIssueBody(input: {
  readonly draft: PerfProposalDraft;
  readonly settings: PerfSettings;
  readonly baseCommit: string;
  readonly runId: string;
}): string {
  const { draft, settings } = input;
  const files = draft.files.map((f) => normalizeProjectPath(f) ?? f);
  return [
    hiddenMark(`okloom:perf-proposal ${proposalKey(draft)}`),
    "## ゴール",
    "",
    draft.goal,
    "",
    `目標の指標 ${code(settings.target.metric)} を ${settings.target.minImprovementPercent}% 以上改善する（新旧の中央値で比べる）。`,
    "",
    "## 理由",
    "",
    draft.reason,
    "",
    `ベースのコミット ${input.baseCommit.slice(0, 12)} でプロファイラーを動かした結果から、\`okloom perf propose\` が作った案です。`,
    "",
    "## 完了条件",
    "",
    ...perfCompletionCriteria(settings).map((c) => `- ${c}`),
    "",
    "## 参考",
    "",
    `- 改善の方向（案）: ${draft.approach}`,
    `- 触るファイル: ${files.map(code).join("、")}`,
    `- プロファイルの根拠: ${draft.evidence.map(code).join("、")}`,
    `- 記録: \`okloom perf propose\` の実行 ${input.runId}（git の共通ディレクトリの下の okloom/perf/${input.runId}/）`,
    "",
  ].join("\n");
}
