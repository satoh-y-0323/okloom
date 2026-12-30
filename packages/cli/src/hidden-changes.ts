/**
 * 差分で増えた行と、新しいファイルの名前に、見えない文字が隠されていないかを確かめる（docs/decisions.md「#481」）。
 *
 * 判定するコミットのファイルの中身を直接読むので、git の属性（差分を出さない指定など）には左右されない。止めるものの見分けは
 * hidden-characters.ts。同じ中身の行がベースの同じファイルか、この変更で消えたファイル（名前の変更）にあれば、元からある行とみなす。
 * ファイルの種類や言語では分けない。UTF-16 の BOM があれば UTF-16 としても読む
 */
import { isUtf8 } from "node:buffer";
import { changedContents, looksLikeText } from "./commit-view.ts";
import {
  formatHiddenRun,
  type HiddenRun,
  hiddenInLine,
  linesOf,
  MAX_FOUND,
  showHidden,
} from "./hidden-characters.ts";

/** 確かめなかった（か、一部しか確かめられなかった）理由 */
export const HIDDEN_SKIP_REASONS = ["not_utf8", "binary", "too_large", "submodule"] as const;
export type HiddenSkipReason = (typeof HIDDEN_SKIP_REASONS)[number];

/** 差分の中の、止めるもの 1 つ。path の中の見えない文字も、番号の表記にしてある */
export type HiddenFinding = HiddenRun & {
  readonly path: string;
  /** 行（1 から）。ファイルの名前にあれば null */
  readonly line: number | null;
};

export type HiddenChanges = {
  readonly findings: readonly HiddenFinding[];
  /** 数の上限（ファイルごとに 20、全体で 100）で、残していないものがあるか */
  readonly more: boolean;
  /**
   * 確かめなかったファイル。not_utf8 は UTF-8 として読めない所があり読めた所だけを確かめたもの、binary は中身のほとんどが
   * 文字でないもの
   */
  readonly skipped: readonly { readonly path: string; readonly reason: HiddenSkipReason }[];
};

/** 全体で残す数の上限 */
const MAX_FINDINGS = 100;
/** 1 つの文字列にして読むファイルの大きさの上限 */
const MAX_BYTES = 256 * 1024 * 1024;

type Read = { readonly lines: readonly string[]; readonly skipped: HiddenSkipReason | null };

/** 中身を行に分けて読む */
function readLines(data: Buffer | null): Read {
  if (data === null || data.length === 0) return { lines: [], skipped: null };
  if (data.length > MAX_BYTES) return { lines: [], skipped: "too_large" };
  const utf16 =
    data[0] === 0xff && data[1] === 0xfe
      ? "utf-16le"
      : data[0] === 0xfe && data[1] === 0xff
        ? "utf-16be"
        : null;
  if (utf16 !== null) {
    const wide = linesOf(new TextDecoder(utf16).decode(data));
    // BOM だけを UTF-16 にして、中身は UTF-8 のファイルも見逃さない
    if (hiddenLines(wide).size > 0 || !looksLikeText(data)) return { lines: wide, skipped: null };
    return { lines: linesOf(data.toString("utf8")), skipped: null };
  }
  if (!looksLikeText(data)) return { lines: [], skipped: "binary" };
  return { lines: linesOf(data.toString("utf8")), skipped: isUtf8(data) ? null : "not_utf8" };
}

/** 止めるものがある行の、中身と数 */
function hiddenLines(lines: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const line of lines) {
    if (hiddenInLine(line, 1).length > 0) counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return counts;
}

/** counts に残っていれば 1 つ使う */
function take(counts: Map<string, number>, line: string): boolean {
  const left = counts.get(line) ?? 0;
  if (left > 0) counts.set(line, left - 1);
  return left > 0;
}

/** base から head までに増えた行と、増えた名前にある、止めるもの。base と head はコミットの ID */
export function hiddenChangesAt(worktree: string, base: string, head: string): HiddenChanges {
  const changes = changedContents(worktree, base, head);
  const gone = new Map<string, number>();
  for (const { before, after, submodule } of changes) {
    if (before === null || after !== null || submodule) continue;
    for (const [line, count] of hiddenLines(readLines(before).lines)) {
      gone.set(line, (gone.get(line) ?? 0) + count);
    }
  }
  const findings: HiddenFinding[] = [];
  const skipped: { path: string; reason: HiddenSkipReason }[] = [];
  let more = false;
  for (const change of changes) {
    const path = showHidden(change.path);
    if (change.after === null && !change.submodule) continue;
    const found: HiddenFinding[] = [];
    if (change.before === null) {
      // 名前に改行があっても、1 行として見る
      for (const run of hiddenInLine(change.path.replace(/[\r\n]/g, " "), MAX_FOUND)) {
        found.push({ path, line: null, ...run });
      }
    }
    if (change.submodule) skipped.push({ path, reason: "submodule" });
    else {
      const { lines, skipped: reason } = readLines(change.after);
      if (reason !== null) skipped.push({ path, reason });
      let known: Map<string, number> | null = null;
      for (const [index, line] of lines.entries()) {
        const runs = hiddenInLine(line, MAX_FOUND + 1);
        if (runs.length === 0) continue;
        known ??= hiddenLines(readLines(change.before).lines);
        if (take(known, line) || take(gone, line)) continue;
        found.push(...runs.map((run) => ({ path, line: index + 1, ...run })));
        if (found.length > MAX_FOUND) break;
      }
    }
    more ||= found.length > MAX_FOUND;
    findings.push(...found.slice(0, MAX_FOUND));
  }
  return {
    findings: findings.slice(0, MAX_FINDINGS),
    more: more || findings.length > MAX_FINDINGS,
    skipped,
  };
}

/** 承認判定の規則 hidden_characters に渡す、人が読む 1 行ずつ。なければ空 */
export function hiddenItems({ findings, more }: HiddenChanges): string[] {
  return [
    ...findings.map(
      ({ path, line, ...run }) =>
        `${path} ${line === null ? "（ファイルの名前）" : `の ${line} 行目`}：${formatHiddenRun(run)}`,
    ),
    ...(more ? ["ほかにもあります"] : []),
  ];
}

/** いつも人に回す PR（骨組みなど）の本文に足す節。止めるものがなければ空 */
export function hiddenSection(worktree: string, base: string, head: string): string {
  const items = hiddenItems(hiddenChangesAt(worktree, base, head));
  if (items.length === 0) return "";
  return `### 見えない文字\n\n差分に、画面に表示されない文字の並びか、文字の向きを変える文字があります。中身を確かめてください:\n\n${items
    .slice(0, MAX_FOUND)
    .map((item) => `- \`${item}\``)
    .join("\n")}`;
}
