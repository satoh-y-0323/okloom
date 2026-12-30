/**
 * 差分で増えた行・新しいファイルの名前・コミットのメッセージに、見えない文字が隠されていないかを確かめる
 * （docs/decisions.md「#481」）。
 *
 * 判定するコミットのファイルの中身を直接読むので、git の属性（差分を出さない指定など）には左右されない。止めるものの見分けは
 * hidden-characters.ts。同じ中身の行がベースの同じファイルか、この変更で消えたファイル（名前の変更）にあれば、元からある行とみなす。
 * ファイルの種類や言語では分けない。UTF-16 か UTF-32 の BOM があれば、その文字コードと UTF-8 の両方で読む。すべては確かめられない
 * ファイル（バイナリなど）は skipped に残し、PR の本文で知らせる
 */
import { isUtf8 } from "node:buffer";
import { changedContents, commitMessages, unreadableShare } from "./commit-view.ts";
import {
  formatHiddenRun,
  type HiddenRun,
  hiddenInLine,
  hiddenInText,
  linesOf,
  MAX_FOUND,
  showHidden,
} from "./hidden-characters.ts";
import { isLfsPointer } from "./publishable-evidence.ts";

/** すべては確かめなかった理由と、人が読む名前 */
const SKIP_LABELS = {
  not_utf8: "文字として読めない所がある",
  binary: "バイナリ",
  too_large: "大きすぎる",
  submodule: "サブモジュール",
  lfs: "Git LFS のポインター",
} as const;
export type HiddenSkipReason = keyof typeof SKIP_LABELS;
export const HIDDEN_SKIP_REASONS = Object.keys(SKIP_LABELS) as readonly HiddenSkipReason[];

/** 差分の中の、止めるもの 1 つ。path の中の見えない文字と制御文字も、番号の表記にしてある */
export type HiddenFinding = HiddenRun & {
  readonly path: string;
  /** 行（1 から）。ファイルの名前にあれば null */
  readonly line: number | null;
};

/** コミットのメッセージの中の、止めるもの 1 つ */
export type HiddenInMessage = HiddenRun & {
  readonly commit: string;
  /** メッセージの中の行（1 から） */
  readonly line: number;
};

export type HiddenChanges = {
  readonly findings: readonly HiddenFinding[];
  readonly messages: readonly HiddenInMessage[];
  /** 数の上限（ファイルとメッセージごとに 20、全体で 100 ずつ）で、残していないものがあるか */
  readonly more: boolean;
  /**
   * すべては確かめなかったファイル。not_utf8 は文字として読めない所があり、読めた所を確かめたもの。binary は、すべては確かめられない
   * バイナリ。lfs はポインターだけを確かめたもの。ほかは中身を確かめていない
   */
  readonly skipped: readonly { readonly path: string; readonly reason: HiddenSkipReason }[];
};

/** 全体で残す数の上限 */
const MAX_FINDINGS = 100;
/** 1 つの文字列にして読むファイルの大きさの上限 */
const MAX_BYTES = 256 * 1024 * 1024;
/** NUL があっても、文字として読めない所がこの割合までなら、テキストとして確かめる。実物で測って決めた（2026-12-31） */
const MAX_UNREADABLE = 0.02;
/** バイナリで使う、1 つの並びの長さと、1 つのファイルで増えた並びの合計。実物で測って決めた（2026-12-31） */
const BINARY_RUN = 32;
const BINARY_TOTAL = 512;
/** Git LFS のポインターとみなす大きさの上限 */
const MAX_POINTER_BYTES = 4096;

/** 1 つの読み方で読んだ行。runsOnly なら、バイナリの決まりで見る */
type Reading = { readonly lines: readonly string[]; readonly runsOnly: boolean };
type Read = { readonly readings: readonly Reading[]; readonly skipped: HiddenSkipReason | null };

/** 1 つの文字コードで読んだ文と、すべて正しく読めたか */
type Decoded = { readonly text: string; readonly valid: boolean };

function decodeUtf16(data: Buffer, encoding: "utf-16le" | "utf-16be"): Decoded {
  try {
    return { text: new TextDecoder(encoding, { fatal: true }).decode(data), valid: true };
  } catch {
    return { text: new TextDecoder(encoding).decode(data), valid: false };
  }
}

function decodeUtf32(data: Buffer, little: boolean): Decoded {
  const parts: string[] = [];
  let codes: number[] = [];
  let valid = data.length % 4 === 0;
  for (let at = 0; at + 4 <= data.length; at += 4) {
    const code = little ? data.readUInt32LE(at) : data.readUInt32BE(at);
    const known = code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff);
    valid &&= known;
    codes.push(known ? code : 0xfffd);
    if (codes.length === 8192) {
      parts.push(String.fromCodePoint(...codes));
      codes = [];
    }
  }
  return { text: parts.join("") + String.fromCodePoint(...codes), valid };
}

/** BOM の示す文字コードと、BOM の長さ。UTF-32 の小さい側の BOM は、UTF-16 の BOM で始まる */
const MARKS: readonly {
  readonly mark: readonly number[];
  readonly decode: (data: Buffer) => Decoded;
}[] = [
  // UTF-16 より前に置く。UTF-32 として正しく読めれば、UTF-16 では読まない
  { mark: [0xff, 0xfe, 0, 0], decode: (data) => decodeUtf32(data, true) },
  { mark: [0, 0, 0xfe, 0xff], decode: (data) => decodeUtf32(data, false) },
  { mark: [0xff, 0xfe], decode: (data) => decodeUtf16(data, "utf-16le") },
  { mark: [0xfe, 0xff], decode: (data) => decodeUtf16(data, "utf-16be") },
];

/** バイナリの決まりで見るファイルか */
const isBinary = (data: Buffer): boolean =>
  data.includes(0) && !isUtf8(data) && unreadableShare(data) > MAX_UNREADABLE;

/** バイナリの決まりで見る読み方に、テキストの決まりなら止まるものがあるか */
const isPartial = ({ lines, runsOnly }: Reading): boolean =>
  runsOnly && lines.some((line) => hiddenInLine(line, 1).length > 0);

/** 中身を行に分けて読む */
function readLines(data: Buffer | null): Read {
  if (data === null || data.length === 0) return { readings: [], skipped: null };
  if (data.length > MAX_BYTES) return { readings: [], skipped: "too_large" };
  const marked = MARKS.filter(({ mark }) => mark.every((byte, i) => data[i] === byte));
  if (marked.length > 0) {
    const wide: Reading[] = [];
    let valid = false;
    for (const { mark, decode } of marked) {
      const decoded = decode(data.subarray(mark.length));
      wide.push({ lines: linesOf(decoded.text), runsOnly: !decoded.valid });
      valid = decoded.valid;
      if (valid) break;
    }
    const rest = data.subarray(Math.min(...marked.map(({ mark }) => mark.length)));
    const narrow = { lines: linesOf(rest.toString("utf8")), runsOnly: isBinary(rest) };
    const unread = (!valid && !isUtf8(rest)) || wide.some(isPartial);
    return {
      readings: [...wide, narrow],
      skipped: isPartial(narrow) ? "binary" : unread ? "not_utf8" : null,
    };
  }
  const text = data.toString("utf8");
  const lfs = data.length <= MAX_POINTER_BYTES && isLfsPointer(text);
  const runsOnly = isBinary(data);
  return {
    readings: [{ lines: linesOf(text), runsOnly }],
    skipped: runsOnly ? "binary" : lfs ? "lfs" : isUtf8(data) ? null : "not_utf8",
  };
}

/** 止めるものがある行の、中身と数 */
function hiddenLines({ readings }: Read): Map<string, number> {
  const counts = new Map<string, number>();
  for (const line of readings.flatMap(({ lines }) => lines)) {
    if (hiddenInLine(line, 1).length > 0) counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return counts;
}

/** 増えた行 */
type AddedLine = { readonly line: string; readonly number: number };

/** 止めるものがある行のうち、元からある行を除いたもの */
function* addedLines(
  { lines, runsOnly }: Reading,
  isKnown: (line: string) => boolean,
): Generator<AddedLine> {
  for (const [index, line] of lines.entries()) {
    if (hiddenInLine(line, 1, runsOnly).length > 0 && !isKnown(line)) {
      yield { line, number: index + 1 };
    }
  }
}

/** 増えた行の並びが、バイナリで止める長さか */
function hasLongRuns(added: readonly AddedLine[]): boolean {
  let total = 0;
  for (const { line } of added) {
    for (const { count } of hiddenInLine(line, Number.POSITIVE_INFINITY, true)) {
      total += count;
      if (count >= BINARY_RUN || total >= BINARY_TOTAL) return true;
    }
  }
  return false;
}

/** counts に残っていれば 1 つ使う */
function take(counts: Map<string, number>, line: string): boolean {
  const left = counts.get(line) ?? 0;
  if (left > 0) counts.set(line, left - 1);
  return left > 0;
}

/** 報告に出すパス。改行などの制御文字・囲みを閉じる文字・見えない文字を、番号の表記にする */
const shownPath = (path: string): string =>
  showHidden(
    path.replace(
      /[\p{Cc}\u2028\u2029`]/gu,
      (char) => `[U+${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}]`,
    ),
  );

/** base から head までに増えた行・増えた名前・コミットのメッセージにある、止めるもの。base と head はコミットの ID */
export function hiddenChangesAt(worktree: string, base: string, head: string): HiddenChanges {
  const changes = changedContents(worktree, base, head);
  const gone = new Map<string, number>();
  for (const { before, after, submodule } of changes) {
    if (before === null || after !== null || submodule) continue;
    for (const [line, count] of hiddenLines(readLines(before))) {
      gone.set(line, (gone.get(line) ?? 0) + count);
    }
  }
  const findings: HiddenFinding[] = [];
  const skipped: { path: string; reason: HiddenSkipReason }[] = [];
  let more = false;
  for (const change of changes) {
    if (change.after === null && !change.submodule) continue;
    const path = shownPath(change.path);
    const found: HiddenFinding[] = [];
    if (change.newName !== null) {
      // 名前に改行があっても、1 行として見る
      for (const run of hiddenInLine(change.newName.replace(/[\r\n]/g, " "), MAX_FOUND)) {
        found.push({ path, line: null, ...run });
      }
    }
    if (change.submodule) skipped.push({ path, reason: "submodule" });
    else {
      const { readings, skipped: reason } = readLines(change.after);
      if (reason !== null) skipped.push({ path, reason });
      let known: Map<string, number> | null = null;
      const isKnown = (line: string): boolean => {
        known ??= hiddenLines(readLines(change.before));
        return take(known, line) || take(gone, line);
      };
      for (const reading of readings) {
        // 前の読み方で見つかっていれば、同じものを違う読み方で重ねて挙げない
        if (found.some(({ line }) => line !== null)) break;
        let added: Iterable<AddedLine> = addedLines(reading, isKnown);
        if (reading.runsOnly) {
          const all = [...added];
          if (!hasLongRuns(all)) continue;
          added = all;
        }
        for (const { line, number } of added) {
          const runs = hiddenInLine(line, MAX_FOUND + 1, reading.runsOnly);
          found.push(...runs.map((run) => ({ path, line: number, ...run })));
          if (found.length > MAX_FOUND) break;
        }
      }
    }
    more ||= found.length > MAX_FOUND;
    findings.push(...found.slice(0, MAX_FOUND));
  }
  const messages = commitMessages(worktree, head, [base]).flatMap(({ id, message }) => {
    const found = hiddenInText(message, MAX_FOUND + 1);
    more ||= found.length > MAX_FOUND;
    return found.slice(0, MAX_FOUND).map((run) => ({ commit: id, ...run }));
  });
  return {
    findings: findings.slice(0, MAX_FINDINGS),
    messages: messages.slice(0, MAX_FINDINGS),
    more: more || findings.length > MAX_FINDINGS || messages.length > MAX_FINDINGS,
    skipped,
  };
}

/** 承認判定の規則 hidden_characters に渡す、人が読む 1 行ずつ。なければ空 */
export function hiddenItems({ findings, messages, more }: HiddenChanges): string[] {
  return [
    ...findings.map(
      ({ path, line, ...run }) =>
        `${path} ${line === null ? "（ファイルの名前）" : `の ${line} 行目`}：${formatHiddenRun(run)}`,
    ),
    ...messages.map(
      ({ commit, line, ...run }) =>
        `コミット ${commit.slice(0, 7)} のメッセージの ${line} 行目：${formatHiddenRun(run)}`,
    ),
    ...(more ? ["ほかにもあります"] : []),
  ];
}

/** 名前を並べる、すべては確かめなかったファイルの数の上限 */
const MAX_SKIPPED = 5;

/** すべては確かめなかったファイルを知らせる、PR の本文の 1 行。なければ空 */
export function hiddenSkippedLine({ skipped }: HiddenChanges): string {
  if (skipped.length === 0) return "";
  const shown = skipped
    .slice(0, MAX_SKIPPED)
    .map(({ path, reason }) => `\`${path}\`（${SKIP_LABELS[reason]}）`);
  const rest =
    skipped.length > MAX_SKIPPED ? ` ほか（一覧は \`run.json\` の \`hiddenCharacters\`）` : "";
  return `見えない文字があるかを、すべては確かめられなかったファイル：${skipped.length} 件。${shown.join("、")}${rest}`;
}

/** いつも人に回す PR（骨組みなど）の本文に、見えない文字の節を足す。知らせるものがなければ、本文のまま */
export function withHiddenSection(
  body: string,
  worktree: string,
  base: string,
  head: string,
): string {
  const changes = hiddenChangesAt(worktree, base, head);
  const items = hiddenItems(changes);
  const parts = [
    ...(items.length === 0
      ? []
      : [
          `差分かコミットのメッセージに、画面に表示されない文字の並びか、文字の向きを変える文字があります。中身を確かめてください:\n\n${items
            .slice(0, MAX_FOUND)
            .map((item) => `- \`${item}\``)
            .join("\n")}`,
        ]),
    ...(changes.skipped.length === 0 ? [] : [hiddenSkippedLine(changes)]),
  ];
  return parts.length === 0
    ? body
    : `${body.trimEnd()}\n\n### 見えない文字\n\n${parts.join("\n\n")}\n`;
}
