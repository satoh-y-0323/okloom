/**
 * 評価役が判定のついでに気付いた、脆弱性と、完了条件にないバグ（docs/decisions.md「#474」）。判定や指摘に書いたものの写しも入る。合否・承認判定・ラベル・終了コード・
 * 作業役のやり直しには使わず、人が後で読むために手元の実行記録にだけ残す。
 *
 * - 評価役は、判定の応答の `noticed` に書く。欄の形は `--json-schema` で縛らない。縛ると、この欄の崩れだけで、評価役の
 *   書き直しや評価の失敗が起きるため。読むのはランナー（parseNoticed）で、崩れたものは理由を残して飛ばす
 * - 中身は、秘密を伏せて `evaluator-<n>/noticed.json` だけに書く。呼ぶ側に返すのは件数の要約（NoticedSummary）だけなので、
 *   run.json・PR の本文・コメント・監査ログ・集める行に中身は出ない
 * - 人が付ける印（当たっていた・外れていた）は、実行記録の `noticed-marks.jsonl` に書き足す。終わった記録は書き換えない
 */
import { lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isPlainFileInside } from "./real-path.ts";
import { redactBeforeCut } from "./redact.ts";
import { appendInside, createLockFile, writeJsonRecord } from "./safe-write.ts";

/** noticed.json の形の版。形を変えたら上げる */
export const NOTICED_VERSION = 1;
/** 評価役に渡す観点の版。noticedStep か noticedField の文を変えたら上げる（noticed.test.ts が、上げ忘れを見つける） */
export const NOTICED_GUIDE_VERSION = 2;
export const NOTICED_FILE = "noticed.json";
export const NOTICED_MARKS_FILE = "noticed-marks.jsonl";
/** noticed-marks.jsonl の行の形の版 */
export const NOTICED_MARK_VERSION = 1;

/** 1 回の評価で残す件数の上限 */
export const NOTICED_MAX = 5;
/** 場面を書く文の上限（文字） */
const TEXT_MAX = 500;
const PATH_MAX = 300;
/** 飛ばした理由を残す数の上限 */
const REASONS_MAX = 10;
/** 読む記録の上限。ランナーが書くものは、件数と長さの上限でずっと小さい */
const FILE_MAX_BYTES = 4 * 1024 * 1024;

export const NOTICED_KINDS = ["vulnerability", "uncovered_bug"] as const;
export type NoticedKind = (typeof NOTICED_KINDS)[number];
export const NOTICED_KIND_LABELS: Readonly<Record<NoticedKind, string>> = {
  vulnerability: "脆弱性",
  uncovered_bug: "完了条件にないバグ",
};

/** 確かめ方。ran：動かして確かめた。read：読んだだけ */
export const NOTICED_CHECKS = ["ran", "read"] as const;
export type NoticedCheck = (typeof NOTICED_CHECKS)[number];
export const NOTICED_CHECK_LABELS: Readonly<Record<NoticedCheck, string>> = {
  ran: "動かして確かめた",
  read: "読んだだけ",
};

export type NoticedItem = {
  /** 1 からの番号。印は「試行-番号」で付ける */
  readonly number: number;
  readonly kind: NoticedKind;
  readonly file: string;
  readonly line: number | null;
  /** 起こる条件 */
  readonly when: string;
  /** 起こること */
  readonly happens: string;
  readonly checked: NoticedCheck;
};

/** recorded：読めた（0 件を含む）。missing：応答に欄がない。malformed：欄が配列ではない。not_saved：記録を書けなかった */
export const NOTICED_STATUSES = ["recorded", "missing", "malformed", "not_saved"] as const;
export type NoticedStatus = (typeof NOTICED_STATUSES)[number];

/** 件数だけの要約。run.json に残し、PR の本文とコメントに使う */
export type NoticedSummary = {
  /** 記録のファイル。実行記録のディレクトリからの相対パス */
  readonly file: string;
  readonly status: NoticedStatus;
  readonly counts: Readonly<Record<NoticedKind, number>>;
  /** 形が崩れていて飛ばした数 */
  readonly skipped: number;
  /** 上限まで残した後にあった数。形は確かめていない */
  readonly omitted: number;
};

export type ParsedNoticed = {
  readonly status: Exclude<NoticedStatus, "not_saved">;
  readonly items: readonly NoticedItem[];
  readonly skipped: number;
  /** 飛ばした理由（先頭から）。評価役の書いた中身は入れない */
  readonly reasons: readonly string[];
  readonly omitted: number;
};

/** noticed.json の形 */
export type NoticedFile = ParsedNoticed & {
  readonly version: typeof NOTICED_VERSION;
  readonly guideVersion: number;
  readonly okloomVersion: string;
  /** 評価役の起動で動いたモデル。読めなければ空 */
  readonly models: readonly string[];
  readonly recordedAt: string;
};

// ---- 評価役に渡すもの ----

/** `noticed` の JSON Schema。説明だけを書き、型も必須も決めない（どんな値でも、評価役に書き直させない） */
export const NOTICED_SCHEMA = {
  description: "合否に使わない、気付いたことの配列。なければ空の配列",
  items: {
    description: "気付いたこと 1 件",
    properties: {
      kind: { description: NOTICED_KINDS.join(" か ") },
      file: { description: "リポジトリのルートからのパス" },
      line: { description: "行番号。決められなければ null" },
      when: { description: "起こる条件" },
      happens: { description: "起こること" },
      checked: { description: NOTICED_CHECKS.join(" か ") },
    },
  },
} as const;

/** 評価役のプロンプトの「やること」の最後の手順 */
export function noticedStep(step: number): string {
  return `${step}. 上の判定をすべて決めた後で、作業役の変更で入った脆弱性とバグのうち、判定のために見た範囲で気付いたものを noticed に写す。人が後で読む手元の記録にだけ残し、合否には使わない
   - criteria・concerns・summary などは、noticed を求められていないときと同じに書く。noticed に書くことで、判定や concerns を変えたり、書く場所を移したりしない
   - 判定や concerns に書いた脆弱性とバグも、もう一度 noticed に書く。どこにも書かなかったものは、noticed だけに書く
   - どの条件で何が起こるかを具体的に書けないもの、好みや書き方の指摘、変更の前からあってこの変更と関係のない問題は、noticed に書かない
   - noticed のために調べ直したり、コマンドを動かしたりしない
`;
}

/** 評価役のプロンプトの「返す形」の 1 項目 */
export function noticedField(step: number): string {
  return `- noticed: 上の ${step} で気付いたこと。なければ空の配列、多くても重いものから ${NOTICED_MAX} 件。kind は "vulnerability"（脆弱性）か "uncovered_bug"（完了条件に書かれていないバグ）、file はリポジトリのルートからのパス、line は行番号（決められなければ null）、when は起こる条件（入力・状態・操作）、happens はそのとき起こること、checked は判定のためにコマンドを動かしてその場面を見たなら "ran"、コードを読んだだけなら "read"`;
}

// ---- 応答を読む ----

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 応答から `noticed` を除いたもの。判定の形の検証に、この欄を見せない */
export function withoutNoticed(value: unknown): unknown {
  if (!isRecord(value) || !Object.hasOwn(value, "noticed")) return value;
  const { noticed: _, ...rest } = value;
  return rest;
}

/** 秘密を伏せてから切る。サロゲートペアの途中では切らない */
function clean(text: string, max: number): string {
  const redacted = redactBeforeCut(text.trim());
  if (redacted.length <= max) return redacted;
  return `${redacted.slice(0, max).replace(/[\uD800-\uDBFF]$/, "")}…（以下省略）`;
}

const nonEmpty = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

/** 評価役が絶対パスで書いたとき、worktree より前を除く */
function relativePath(path: string, worktree: string): string {
  const slashed = (text: string): string => text.replaceAll("\\", "/");
  const root = `${slashed(resolve(worktree))}/`;
  return slashed(path).toLowerCase().startsWith(root.toLowerCase())
    ? slashed(path).slice(root.length)
    : path;
}

/** 1 件を読む。形が崩れていれば、その理由（評価役の書いた中身は入れない） */
function readItem(item: unknown, number: number, worktree: string): NoticedItem | string {
  if (!isRecord(item)) return "オブジェクトではない";
  const { kind, file, line, when, happens, checked } = item;
  if (!(NOTICED_KINDS as readonly unknown[]).includes(kind)) return "kind が決めた値でない";
  if (!nonEmpty(file)) return "file がない";
  if (!nonEmpty(when)) return "when（起こる条件）がない";
  if (!nonEmpty(happens)) return "happens（起こること）がない";
  if (!(NOTICED_CHECKS as readonly unknown[]).includes(checked)) return "checked が決めた値でない";
  return {
    number,
    kind: kind as NoticedKind,
    file: clean(relativePath(file.trim(), worktree), PATH_MAX),
    line: Number.isSafeInteger(line) && (line as number) >= 1 ? (line as number) : null,
    when: clean(when, TEXT_MAX),
    happens: clean(happens, TEXT_MAX),
    checked: checked as NoticedCheck,
  };
}

/** 応答の `noticed` を読む。どんな値でも例外にしない */
export function parseNoticed(value: unknown, worktree: string): ParsedNoticed {
  const none = { items: [], skipped: 0, reasons: [], omitted: 0 };
  if (!isRecord(value) || value.noticed === undefined) return { status: "missing", ...none };
  let list = value.noticed;
  if (typeof list === "string") {
    // 型を決めない欄では、配列を JSON の文字列にして返すことがある
    try {
      list = JSON.parse(list);
    } catch {
      // 下で malformed にする
    }
  }
  if (!Array.isArray(list)) return { status: "malformed", ...none };
  const items: NoticedItem[] = [];
  const reasons: string[] = [];
  let skipped = 0;
  let omitted = 0;
  for (const [i, item] of (list as unknown[]).entries()) {
    if (items.length >= NOTICED_MAX) {
      // 残さないものは読まずに数えるだけにする（伏せる処理は、何万件もあると止まって見えるほどかかる）
      omitted += list.length - i;
      break;
    }
    const read = readItem(item, items.length + 1, worktree);
    if (typeof read === "string") {
      skipped += 1;
      if (reasons.length < REASONS_MAX) reasons.push(`${i + 1} 件目: ${read}`);
    } else items.push(read);
  }
  return { status: "recorded", items, skipped, reasons, omitted };
}

const countsOf = (items: readonly NoticedItem[]): Record<NoticedKind, number> => ({
  vulnerability: items.filter((item) => item.kind === "vulnerability").length,
  uncovered_bug: items.filter((item) => item.kind === "uncovered_bug").length,
});

/** claude の結果の JSON（modelUsage）から、動いたモデルの名前を読む */
export function modelsOf(raw: unknown): string[] {
  return isRecord(raw) && isRecord(raw.modelUsage) ? Object.keys(raw.modelUsage).sort() : [];
}

/** claude の起動の記録に、応答の文の代わりに残す文 */
const HIDDEN = `（応答の文は残しません。気付いたことは ${NOTICED_FILE} に、秘密を伏せて残します）`;

/** 数・真偽値と、ID・種類・時刻・モデルの名前のような空白のない短い文字だけでできているか（応答の文は入らない） */
function isPlainData(value: unknown): boolean {
  if (typeof value === "string") return /^[\w.:@/+[\]-]{0,200}$/.test(value);
  if (Array.isArray(value)) return value.every(isPlainData);
  if (isRecord(value)) {
    return Object.entries(value).every(([key, item]) => isPlainData(key) && isPlainData(item));
  }
  return true;
}

/**
 * claude の結果の JSON を、`noticed` の中身が残らない形にして起動の記録に使う。中身は structured_output のほかに、最後の応答の文
 * （result）や errors にも、いろいろな形で入りうる。そこで、残してよいと分かるものだけを残す：応答の文が入らない項目
 * （isPlainData）と、`noticed` を除いた残りが判定の欄だけ（verdictKeys）で、どこにも欄の名前が残らない structured_output
 */
export function withoutNoticedOutput(raw: unknown, verdictKeys: readonly string[]): unknown {
  if (!isRecord(raw)) return raw === null ? null : HIDDEN;
  const verdictOf = (value: unknown): unknown => {
    const rest = withoutNoticed(value);
    return isRecord(rest) &&
      Object.keys(rest).every((key) => verdictKeys.includes(key)) &&
      !/noticed/i.test(JSON.stringify(rest))
      ? rest
      : HIDDEN;
  };
  return Object.fromEntries(
    Object.entries(raw).flatMap(([key, value]) => {
      if (key === "structured_output") return [[key, verdictOf(value)]];
      if (key === "result" || key === "errors") return [[key, HIDDEN]];
      if (!isPlainData(key)) return [];
      return [[key, isPlainData(value) ? value : HIDDEN]];
    }),
  );
}

/**
 * 応答の `noticed` を読んで、評価役の出力先に記録を書き、件数の要約を返す。書けなくても判定に関わらないので、例外にしない
 */
export function recordNoticed(input: {
  readonly structuredOutput: unknown;
  /** claude の結果の JSON 全体 */
  readonly raw: unknown;
  readonly okloomVersion: string;
  readonly worktree: string;
  readonly outDir: string;
  /** 出力先の名前。要約の file に使う */
  readonly dir: string;
  readonly now: Date;
}): NoticedSummary {
  const file = `${input.dir}/${NOTICED_FILE}`;
  try {
    const parsed = parseNoticed(input.structuredOutput, input.worktree);
    const record: NoticedFile = {
      version: NOTICED_VERSION,
      guideVersion: NOTICED_GUIDE_VERSION,
      okloomVersion: input.okloomVersion,
      models: modelsOf(input.raw),
      recordedAt: input.now.toISOString(),
      ...parsed,
    };
    writeJsonRecord(input.outDir, NOTICED_FILE, record);
    const { status, items, skipped, omitted } = parsed;
    return { file, status, counts: countsOf(items), skipped, omitted };
  } catch {
    return { file, status: "not_saved", counts: countsOf([]), skipped: 0, omitted: 0 };
  }
}

// ---- 記録を読む ----

export type ReadNoticed =
  | { readonly ok: true; readonly file: NoticedFile }
  | { readonly ok: false; readonly reason: string };

function readText(dir: string, name: string): { text: string } | { reason: string } {
  const path = join(dir, name);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) return { reason: "ファイルがありません" };
  if (!isPlainFileInside(dir, path)) return { reason: "ふつうのファイルではないので読みません" };
  if (stat.size > FILE_MAX_BYTES) return { reason: "大きすぎるので読みません" };
  try {
    return { text: readFileSync(path, "utf8") };
  } catch (error) {
    return { reason: `読めません（${(error as NodeJS.ErrnoException).code ?? "不明"}）` };
  }
}

const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

function isNoticedItem(value: unknown): value is NoticedItem {
  return (
    isRecord(value) &&
    isCount(value.number) &&
    (NOTICED_KINDS as readonly unknown[]).includes(value.kind) &&
    typeof value.file === "string" &&
    (value.line === null || isCount(value.line)) &&
    typeof value.when === "string" &&
    typeof value.happens === "string" &&
    (NOTICED_CHECKS as readonly unknown[]).includes(value.checked)
  );
}

/** 実行記録の noticed.json を読む。知らない版と崩れたものは、理由を返す */
export function readNoticedFile(runDir: string, name: string): ReadNoticed {
  const read = readText(runDir, name);
  if ("reason" in read) return { ok: false, reason: read.reason };
  let value: unknown;
  try {
    value = JSON.parse(read.text);
  } catch {
    return { ok: false, reason: "JSON として読めません" };
  }
  if (!isRecord(value)) return { ok: false, reason: "形が崩れています" };
  if (value.version !== NOTICED_VERSION) {
    return {
      ok: false,
      reason: `この版の okloom では読めない形です（読めるのは版 ${NOTICED_VERSION}）`,
    };
  }
  const strings = (list: unknown): boolean =>
    Array.isArray(list) && list.every((item) => typeof item === "string");
  if (
    !isCount(value.guideVersion) ||
    typeof value.okloomVersion !== "string" ||
    typeof value.recordedAt !== "string" ||
    !strings(value.models) ||
    !strings(value.reasons) ||
    !(NOTICED_STATUSES as readonly unknown[]).includes(value.status) ||
    !isCount(value.skipped) ||
    !isCount(value.omitted) ||
    !Array.isArray(value.items) ||
    !value.items.every(isNoticedItem)
  ) {
    return { ok: false, reason: "形が崩れています" };
  }
  return { ok: true, file: value as NoticedFile };
}

// ---- 人が付ける印 ----

/** hit：当たっていた。miss：外れていた。clear：印を取り消した */
export const NOTICED_MARKS = ["hit", "miss", "clear"] as const;
export type NoticedMark = (typeof NOTICED_MARKS)[number];

/** 気付いたことの、実行の中での番号（試行-何件目） */
export const noticedId = (attempt: number, number: number): string => `${attempt}-${number}`;

/** 印を読む。同じ番号は最後の行が有効。読めない行は数だけ返す */
export function readNoticedMarks(runDir: string): {
  readonly marks: ReadonlyMap<string, Exclude<NoticedMark, "clear">>;
  readonly unreadable: number;
} {
  const marks = new Map<string, Exclude<NoticedMark, "clear">>();
  if (lstatSync(join(runDir, NOTICED_MARKS_FILE), { throwIfNoEntry: false }) === undefined) {
    return { marks, unreadable: 0 };
  }
  const read = readText(runDir, NOTICED_MARKS_FILE);
  if ("reason" in read) return { marks, unreadable: 1 };
  let unreadable = 0;
  for (const text of read.text.split("\n")) {
    if (text.trim() === "") continue;
    let line: unknown;
    try {
      line = JSON.parse(text);
    } catch {
      line = null;
    }
    if (
      !isRecord(line) ||
      line.version !== NOTICED_MARK_VERSION ||
      typeof line.id !== "string" ||
      !(NOTICED_MARKS as readonly unknown[]).includes(line.mark)
    ) {
      unreadable += 1;
    } else if (line.mark === "clear") marks.delete(line.id);
    else marks.set(line.id, line.mark as Exclude<NoticedMark, "clear">);
  }
  return { marks, unreadable };
}

/** 印を書き足す。書けなければ例外 */
export function appendNoticedMarks(
  runDir: string,
  entries: readonly { readonly id: string; readonly mark: NoticedMark }[],
  now: Date,
): void {
  try {
    createLockFile(join(runDir, NOTICED_MARKS_FILE), "");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const lines = entries.map(
    ({ id, mark }) =>
      `${JSON.stringify({ version: NOTICED_MARK_VERSION, id, mark, markedAt: now.toISOString() })}\n`,
  );
  // 前の書き込みが行の途中で止まっていても、つながらないように改行から始める
  if (!appendInside(runDir, NOTICED_MARKS_FILE, `\n${lines.join("")}`)) {
    throw new Error(`${NOTICED_MARKS_FILE} がふつうのファイルではないので書きません`);
  }
}

// ---- 1 回の実行をまとめて読む ----

/** 読むのに要る、実行記録の項目 */
export type NoticedRun = {
  readonly attempts: readonly {
    readonly attempt: number;
    readonly evaluator: { readonly status: string; readonly noticed?: NoticedSummary } | null;
  }[];
};

export type NoticedAttempt = {
  readonly attempt: number;
  /** その試行の評価に合格したか（実行記録の評価の結果から） */
  readonly passed: boolean;
  readonly read: ReadNoticed;
};

/** 気付いたことを評価役に頼んだ試行の記録。前の版の試行と、評価役が動いていない試行は入らない */
export function readNoticedAttempts(run: NoticedRun, runDir: string): NoticedAttempt[] {
  return run.attempts.flatMap(({ attempt, evaluator }) => {
    const summary = evaluator?.noticed;
    if (summary === undefined) return [];
    const read: ReadNoticed =
      summary.status === "not_saved"
        ? { ok: false, reason: "評価の後に記録を書けませんでした" }
        : readNoticedFile(runDir, summary.file);
    return [{ attempt, passed: evaluator?.status === "pass", read }];
  });
}

/**
 * recorded：読めた記録がある（0 件を含む）。none：評価役は動いたが、記録がない（この項目より前の版か、応答に欄がないか崩れていた）。
 * unreadable：記録はあるが、この版では 1 つも読めない。not_evaluated：評価役が動いていない
 */
export type NoticedRunState = "recorded" | "none" | "unreadable" | "not_evaluated";

export type RunNoticed = {
  readonly state: NoticedRunState;
  /** 読めた記録のほかに、読めない試行の記録もある */
  readonly partlyUnreadable: boolean;
  /** 読めない印がある。読めた印は使う */
  readonly marksUnreadable: boolean;
  /** 記録のある評価で使った観点の版（重複なし） */
  readonly guideVersions: readonly number[];
  readonly items: readonly {
    readonly guideVersion: number;
    readonly passed: boolean;
    readonly kind: NoticedKind;
    readonly mark: Exclude<NoticedMark, "clear"> | null;
  }[];
};

/** 記録を読まずに分かる状態 */
export function noticedWithoutRecord(run: NoticedRun): RunNoticed {
  const evaluated = run.attempts.some((attempt) => attempt.evaluator !== null);
  return {
    state: evaluated ? "none" : "not_evaluated",
    partlyUnreadable: false,
    marksUnreadable: false,
    guideVersions: [],
    items: [],
  };
}

/** 指標（okloom metrics）のために、1 回の実行の記録と印を読む */
export function readRunNoticed(run: NoticedRun, runDir: string): RunNoticed {
  const attempts = readNoticedAttempts(run, runDir);
  const files = attempts.flatMap(({ attempt, passed, read }) =>
    read.ok && read.file.status === "recorded" ? [{ attempt, passed, file: read.file }] : [],
  );
  const { marks, unreadable } = readNoticedMarks(runDir);
  const broken = attempts.some(({ read }) => !read.ok);
  const marksUnreadable = unreadable > 0;
  if (files.length === 0) {
    const none = { ...noticedWithoutRecord(run), marksUnreadable };
    return broken ? { ...none, state: "unreadable" } : none;
  }
  return {
    state: "recorded",
    partlyUnreadable: broken,
    marksUnreadable,
    guideVersions: [...new Set(files.map(({ file }) => file.guideVersion))].sort((a, b) => a - b),
    items: files.flatMap(({ attempt, passed, file }) =>
      file.items.map((item) => ({
        guideVersion: file.guideVersion,
        passed,
        kind: item.kind,
        mark: marks.get(noticedId(attempt, item.number)) ?? null,
      })),
    ),
  };
}

// ---- 指標 ----

export type NoticedGroup = {
  readonly guideVersion: number;
  /** 評価に合格した試行のものか。合格しなかった試行のものは、不合格の理由の写しを含む */
  readonly passed: boolean;
  readonly kind: NoticedKind;
  readonly items: number;
  readonly hit: number;
  readonly miss: number;
  readonly unmarked: number;
  /** hit / (hit + miss)。印がなければ null */
  readonly hitRate: number | null;
};

export type NoticedMetrics = {
  /** 実行の数。記録のない実行を 0 件と数えないために分ける */
  readonly runs: {
    readonly recorded: number;
    readonly none: number;
    readonly unreadable: number;
    readonly notEvaluated: number;
    /** recorded のうち、読めない試行の記録もある実行 */
    readonly partlyUnreadable: number;
    /** 読めない印がある実行。上のどれかにも数える */
    readonly marksUnreadable: number;
  };
  /** 観点の版・評価に合格したか・観点ごと。やり直した試行の分も数える */
  readonly groups: readonly NoticedGroup[];
};

export function tallyNoticed(runs: readonly RunNoticed[]): NoticedMetrics {
  const count = (state: NoticedRunState): number =>
    runs.filter((run) => run.state === state).length;
  const versions = [...new Set(runs.flatMap((run) => run.guideVersions))].sort((a, b) => a - b);
  const all = runs.flatMap((run) => run.items);
  return {
    runs: {
      recorded: count("recorded"),
      none: count("none"),
      unreadable: count("unreadable"),
      notEvaluated: count("not_evaluated"),
      partlyUnreadable: runs.filter((run) => run.partlyUnreadable).length,
      marksUnreadable: runs.filter((run) => run.marksUnreadable).length,
    },
    groups: versions.flatMap((guideVersion) =>
      [true, false].flatMap((passed) =>
        NOTICED_KINDS.map((kind) => {
          const items = all.filter(
            (i) => i.guideVersion === guideVersion && i.passed === passed && i.kind === kind,
          );
          const hit = items.filter((i) => i.mark === "hit").length;
          const miss = items.filter((i) => i.mark === "miss").length;
          return {
            guideVersion,
            passed,
            kind,
            items: items.length,
            hit,
            miss,
            unmarked: items.length - hit - miss,
            hitRate: hit + miss === 0 ? null : hit / (hit + miss),
          };
        }),
      ),
    ),
  };
}

/** okloom metrics の表の節。評価役の動いた実行がなければ空 */
export function formatNoticedTable({ runs, groups }: NoticedMetrics): string[] {
  if (runs.recorded + runs.none + runs.unreadable === 0) return [];
  const lines = [
    "## 評価役が気付いたこと（合否には使わない）",
    "",
    `記録のある実行 ${runs.recorded}、記録なし ${runs.none}（前の版の実行か、応答に欄がないか崩れていた）、この版では読めない ${runs.unreadable}、評価役が動いていない ${runs.notEvaluated}`,
    ...(runs.partlyUnreadable === 0
      ? []
      : [
          "",
          `記録のある実行のうち ${runs.partlyUnreadable} は、読めない試行の記録もあります。下の件数は、読めた試行の分だけです。`,
        ]),
    ...(runs.marksUnreadable === 0
      ? []
      : [
          "",
          `印のファイルに読めない行がある実行 ${runs.marksUnreadable}。読めた印だけを使っています。`,
        ]),
  ];
  if (groups.length === 0) return lines;
  lines.push(
    "",
    "やり直した試行の分も数えるので、同じ問題を 2 回以上数えることがあります。当たった割合の分母は、印を付けた件数です（`okloom noticed` で付けます）。評価に合格しなかった試行の分には、不合格の理由や指摘の写しも入ります。",
    "",
    "| 観点の版 | 評価 | 観点 | 件数 | 当たっていた | 外れていた | 印なし | 当たった割合 |",
    "|---:|---|---|---:|---:|---:|---:|---:|",
    ...groups.map(
      (g) =>
        `| ${g.guideVersion} | ${g.passed ? "合格" : "不合格"} | ${NOTICED_KIND_LABELS[g.kind]} | ${g.items} | ${g.hit} | ${g.miss} | ${g.unmarked} | ${g.hitRate === null ? "-" : `${(g.hitRate * 100).toFixed(1)}%（${g.hit}/${g.hit + g.miss}）`} |`,
    ),
  );
  return lines;
}

// ---- 件数だけの文 ----

/** 端末に出す 1 行。1 件もなければ空文字 */
export function formatNoticedLine(summary: NoticedSummary | undefined, runId: string): string {
  if (summary === undefined || NOTICED_KINDS.every((kind) => summary.counts[kind] === 0)) return "";
  return `評価役が気付いたこと（合否には使わない）: ${countsText(summary)}。okloom noticed ${runId} で読めます\n`;
}

const countsText = ({ counts }: NoticedSummary): string =>
  NOTICED_KINDS.map((kind) => `${NOTICED_KIND_LABELS[kind]} ${counts[kind]} 件`).join("、");

/**
 * PR の本文と人に回すコメントの節。件数と読み方だけで、中身は受け取らない。summary は最後の評価のもの、earlier はそれより前の
 * 試行に記録があるか。どちらもなければ空文字
 */
export function formatNoticedSection(
  summary: NoticedSummary | undefined,
  runId: string,
  earlier = false,
): string {
  if (summary === undefined && !earlier) return "";
  const rest =
    summary === undefined
      ? []
      : [
          ...(summary.skipped === 0 ? [] : [`形が崩れていて飛ばしたもの ${summary.skipped} 件`]),
          ...(summary.omitted === 0 ? [] : [`上限を超えて残さなかったもの ${summary.omitted} 件`]),
        ];
  const counts =
    summary?.status === "recorded"
      ? `最後の評価の件数：${countsText(summary)}。${rest.length === 0 ? "" : `ほかに、${rest.join("、")}。`}`
      : `最後の評価の記録がないので、件数はわかりません。${earlier ? "前の試行の評価には記録があります。" : ""}`;
  return [
    "### 評価役が気付いたこと",
    "",
    `${counts}合否と承認判定には使っていません。中身はここに書かず、Okloom を動かしたマシンの実行記録にだけ残しています。そのマシンのリポジトリの中で \`okloom noticed ${runId}\` を動かすと読めます。`,
  ].join("\n");
}
