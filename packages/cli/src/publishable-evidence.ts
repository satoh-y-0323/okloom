/**
 * PoC の証拠のうち、コミットして push してよいものを分ける（docs/decisions.md「#447」）。
 *
 * 証拠は書き換えない。載せるのは、文字として読めて、確かに公開しないほうがよいもの（秘密の値・手元の絶対パス。
 * outgoing.ts の createPrivateFinder）が見つからないファイルと、画像と動画だけにする。中を確かめられないもの（zip など）は
 * 載せない。載せなかったファイルは、手元の実行記録に残る
 *
 * 限り：画面に写った文字と、文字のファイルの中に符号化して埋めたデータの中身は見分けられない
 */
import { createPrivateFinder, type OutgoingOptions } from "./outgoing.ts";

export const UNREADABLE_EVIDENCE = "中を確かめられない形";

export type WithheldEvidence = {
  readonly path: string;
  /** 理由の種類。見つけた値は入れない */
  readonly reasons: readonly string[];
};

/** UTF-8 の文字として読む。読めなければ null */
function readText(content: Buffer): string | null {
  if (content.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(content);
  } catch {
    return null;
  }
}

/** 画像や動画のバイト列を、中に入っている文字を照らすために読む。長すぎて文字列にできなければ null */
function readRaw(content: Buffer): string | null {
  try {
    return content.toString("utf8");
  } catch {
    return null;
  }
}

export function splitEvidence<
  T extends { readonly path: string; readonly kind: string; readonly content: Buffer },
>(
  files: readonly T[],
  options: OutgoingOptions,
): { readonly publishable: T[]; readonly withheld: WithheldEvidence[] } {
  const privateIn = createPrivateFinder(options);
  const publishable: T[] = [];
  const withheld: WithheldEvidence[] = [];
  for (const file of files) {
    const media = file.kind === "image" || file.kind === "video";
    const text = readText(file.content) ?? (media ? readRaw(file.content) : null);
    const reasons =
      text === null
        ? [UNREADABLE_EVIDENCE]
        : [...new Set(privateIn(`${file.path}\n${text}`).map((item) => item.reason))];
    if (reasons.length === 0) publishable.push(file);
    else withheld.push({ path: file.path, reasons });
  }
  return { publishable, withheld };
}
