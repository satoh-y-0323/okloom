/**
 * E2E の証拠の置き場所の中のファイルの一覧（docs/decisions.md「#469」）。検証ゲートの証拠集めと、作業役の前後の比べが使う。
 *
 * リンクはたどらないので、置き場所の外を見ず、必ず終わる。読めないものは飛ばす。どちらも、数えなかったものとして返す
 */
import { lstatSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { isLink, staysInside } from "./real-path.ts";

/** 証拠に数えなかったもの。パスはプロジェクトのディレクトリから、`/` 区切り */
export type SkippedEvidence = {
  readonly path: string;
  readonly reason: "link" | "unreadable";
};

export type EvidenceList = {
  /** プロジェクトのディレクトリからの相対パス、`/` 区切り。置き場所ごとに名前の順 */
  readonly files: readonly string[];
  readonly skipped: readonly SkippedEvidence[];
};

export function listEvidenceFiles(projectAbs: string, places: readonly string[]): EvidenceList {
  const files = new Set<string>();
  const skipped = new Map<string, SkippedEvidence["reason"]>();
  const visit = (path: string, place: boolean): void => {
    const abs = resolve(projectAbs, path);
    try {
      const stat = lstatSync(abs, { throwIfNoEntry: false });
      if (stat === undefined) return;
      if (isLink(abs) || (place && !staysInside(projectAbs, abs))) {
        skipped.set(path, "link");
      } else if (stat.isFile()) {
        files.add(path);
      } else if (stat.isDirectory()) {
        const names = readdirSync(abs).sort((a, b) => (a < b ? -1 : 1));
        for (const name of names) visit(join(path, name).replaceAll("\\", "/"), false);
      }
    } catch {
      skipped.set(path, "unreadable");
    }
  };
  // 末尾の / を外し、リンクの先ではなくリンクそのものを見る
  for (const place of places) visit(place.replaceAll("\\", "/").replace(/\/+$/, ""), true);
  return {
    files: [...files],
    skipped: [...skipped].map(([path, reason]) => ({ path, reason })),
  };
}
