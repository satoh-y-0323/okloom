/**
 * ミューテーションテストの道具の作業用の場所と、写させないもの・空きの確かめ（docs/decisions.md「#486」）。
 *
 * 作業用の場所は worktree のルートの直下に起動ごとに作る。ディスクにあり、サンドボックスの中から書け、依存を親の
 * ディレクトリに置くプロジェクトでも、写しの中のテストから依存が見つかるため。途中で止まって残ったものは、印の
 * ファイルと中身の名前で見分けて `okloom clean` が消す
 */
import { lstatSync, mkdtempSync, readdirSync, readFileSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { isLink } from "./real-path.ts";
import { writeInside } from "./safe-write.ts";
import { removeTree } from "./sandbox-cache.ts";
import type { MutationExcludeSpec } from "./stack-pack.ts";

const PREFIX = ".okloom-mutation-";
const NAME = /^\.okloom-mutation-[A-Za-z0-9]{6}$/;
const MARK = "okloom-scratch.json";
const MARK_TEXT = '{"okloom":"mutation"}\n';
/** 作業用の場所に置くもの。ほかの名前があれば、Okloom の置き場所とみなさない */
export const SCRATCH = {
  config: "config",
  report: "report.json",
  tmp: "tmp",
  tool: "tool",
} as const;
const ENTRIES: readonly string[] = [MARK, ...Object.values(SCRATCH)];

export function makeMutationScratch(worktreeDir: string): string {
  const dir = mkdtempSync(join(worktreeDir, PREFIX));
  try {
    writeInside(dir, MARK, MARK_TEXT);
  } catch (error) {
    removeTree(dir);
    throw error;
  }
  return dir;
}

/** 途中で止まった実行が worktree に残した作業用の場所の名前 */
export function leftMutationScratch(worktreeDir: string): string[] {
  return readdirSync(worktreeDir).filter((name) => {
    if (!NAME.test(name)) return false;
    const dir = join(worktreeDir, name);
    if (isLink(dir) || lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() !== true)
      return false;
    const mark = join(dir, MARK);
    const stat = lstatSync(mark, { throwIfNoEntry: false });
    // 大きさから見て、ほかのファイルやリンクは読まない
    if (stat?.isFile() !== true || isLink(mark) || stat.size !== MARK_TEXT.length) return false;
    if (readFileSync(mark, "utf8") !== MARK_TEXT) return false;
    return readdirSync(dir).every((entry) => ENTRIES.includes(entry));
  });
}

/** 1 つのパスを、道具に写させない書き方にする */
export function excludePattern(spec: MutationExcludeSpec, path: string): string {
  const escaped = [...path].map((c) => (spec.escape.includes(c) ? `\\${c}` : c)).join("");
  return spec.pattern.replaceAll("{path}", () => escaped);
}

/** paths（root からの相対）の、道具が写す大きさの合計。リンクはたどらず、読めないものは数えない */
export function copiedBytes(
  root: string,
  paths: readonly string[],
  neverCopied: readonly string[],
): number {
  let total = 0;
  const add = (path: string): void => {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat === undefined || isLink(path)) return;
    if (!stat.isDirectory()) {
      total += stat.size;
      return;
    }
    for (const name of readdirSync(path)) if (!neverCopied.includes(name)) add(join(path, name));
  };
  for (const path of paths) {
    if (path.split("/").some((part) => neverCopied.includes(part))) continue;
    try {
      add(join(root, path));
    } catch {
      // 読めないものは、道具も写せない
    }
  }
  return total;
}

/** dir のディスクの空き */
export function freeBytes(dir: string): number {
  const { bavail, bsize } = statfsSync(dir);
  return bavail * bsize;
}

/** OS が容量不足で返すエラー */
const NO_SPACE =
  /\b(ENOSPC|EDQUOT)\b|no space left on device|disk quota exceeded|not enough space on the disk/i;

export const saysNoSpace = (text: string): boolean => NO_SPACE.test(text);

export function formatBytes(bytes: number): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`;
}
