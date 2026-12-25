/**
 * PoC の証拠のうち、コミットして push してよいものを分ける（docs/decisions.md「#447」）。
 *
 * 証拠は書き換えない。載せるのは、文字として読めて、確かに公開しないほうがよいもの（秘密の値・手元の絶対パス。
 * outgoing.ts の createPrivateFinder）が見つからないファイルと、画像と動画だけにする。画像と動画は、名前ではなく中身で
 * 見分ける。中を確かめられないもの（zip・大きすぎるもの・読めないもの）は載せない。載せなかったファイルは、手元の実行記録に
 * 残る。作業役が自分でコミットした証拠（committedEvidence）も、同じ見分けにかける
 *
 * 限り：画面に写った文字と、ファイルの中に符号化や圧縮をして埋めたデータの中身は見分けられない
 */
import { readObjects } from "./git.ts";
import { createPrivateFinder, type OutgoingOptions } from "./outgoing.ts";
import { checkedCwd, mustRunGit } from "./worktree-guard.ts";

export const UNREADABLE_EVIDENCE = "中を確かめられない形";
/** これより大きいファイルは、中を確かめずに載せない */
export const MAX_CHECKED_BYTES = 64 * 1024 * 1024;

export type WithheldEvidence = {
  readonly path: string;
  /** 理由の種類。見つけた値は入れない */
  readonly reasons: readonly string[];
};

/** 画像と動画の先頭のバイト列（16 進。PNG・JPEG・GIF・WebP・BMP・WebM・MP4 と AVIF の仲間） */
const MEDIA =
  /^(?:89504e470d0a1a0a|ffd8ff|47494638(?:37|39)61|52494646.{8}57454250|424d.{8}0{8}|1a45dfa3|.{8}66747970)/;
const isMedia = (content: Buffer): boolean => MEDIA.test(content.subarray(0, 16).toString("hex"));

/** UTF-8 の文字として読む。画像と動画は、中に入っている文字を照らすために読む。どちらでもなければ null */
function readText(content: Buffer): string | null {
  if (content.length > MAX_CHECKED_BYTES) return null;
  if (isMedia(content)) return content.toString("utf8");
  if (content.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(content);
  } catch {
    return null;
  }
}

/** content が null のファイルは、読めなかったもの */
export function splitEvidence<T extends { readonly path: string; readonly content: Buffer | null }>(
  files: readonly T[],
  options: OutgoingOptions,
): {
  readonly publishable: (T & { readonly content: Buffer })[];
  readonly withheld: WithheldEvidence[];
} {
  const privateIn = createPrivateFinder(options);
  const publishable: (T & { readonly content: Buffer })[] = [];
  const withheld: WithheldEvidence[] = [];
  for (const file of files) {
    const { path, content } = file;
    const text = content === null ? null : readText(content);
    if (content === null || text === null) {
      withheld.push({ path, reasons: [UNREADABLE_EVIDENCE] });
      continue;
    }
    const reasons = [...new Set(privateIn(`${path}\n${text}`).map((item) => item.reason))];
    if (reasons.length === 0) publishable.push({ ...file, content });
    else withheld.push({ path, reasons });
  }
  return { publishable, withheld };
}

/**
 * base から head までのどれかのコミットで、証拠の置き場所（paths。worktree のルートから）に足した・書き換えたファイル。
 * 後のコミットで消したものも、push すれば履歴から読めるので数える。大文字と小文字の違いは問わない
 */
export function committedEvidence(input: {
  readonly worktree: string;
  readonly base: string;
  readonly head: string;
  readonly paths: readonly string[];
}): { readonly path: string; readonly content: Buffer | null }[] {
  const { worktree, base, head, paths } = input;
  const commits = mustRunGit(["rev-list", `${base}..${head}`], { cwd: worktree });
  if (commits.trim() === "" || paths.length === 0) return [];
  const changes = mustRunGit(
    [
      ...["diff-tree", "--stdin", "-r", "-m", "--root", "--raw", "--no-abbrev", "--no-renames"],
      ...["-z", "--"],
      ...paths.map((path) => `:(top,icase,literal)${path.replace(/\/+$/, "")}`),
    ],
    { cwd: worktree, input: commits },
  );
  const found = new Map<string, { id: string; path: string }>();
  for (const [, mode, id = "", path = ""] of changes.matchAll(
    /:\d+ (\d+) [0-9a-f]+ ([0-9a-f]+) [A-Z]\d*\0([^\0]+)\0/g,
  )) {
    // 消したもの（モードが 0）と、サブモジュールには中身がない
    if (mode !== "000000" && mode !== "160000") found.set(`${id} ${path}`, { id, path });
  }
  const files = [...found.values()];
  const objects = readObjects(
    files.map((file) => file.id),
    { cwd: checkedCwd(worktree) },
  );
  return files.map(({ path }, index) => ({ path, content: objects[index]?.data ?? null }));
}
