// 秘密らしいファイルに当たりうるだけの、ふつうの絞り込み（`*.json`・`[0-9]*` など）を、実際のファイルで確かめる
// （docs/decisions.md「#485」）。PreToolUse hook とトレースの検査が使う。
//
// 読みうる場所の下をすべてたどり、絞り込みに当たる名前だけを照合にかける。.gitignore では外さない（Grep ツールは glob に
// 当たれば、無視されたファイルも読む）。確かめきれないときは unverified を返し、呼ぶ側は止める側に倒す。

import { type Dirent, readdirSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { globSegmentMatcher, secretPathCandidates } from "./config.ts";

/** 読みうる場所を決める材料 */
export type ReadPlaces = {
  /** コマンドを動かしうるディレクトリ。cd があれば、成功したときと失敗したときの両方 */
  readonly cwds: readonly string[];
  /** 同じコマンドのほかの語。ディレクトリとして実在するものを、読みうる場所にする */
  readonly words: readonly string[];
};

export type GlobCheck =
  | { readonly kind: "clear" }
  /** 当たる秘密らしいファイルがあった */
  | { readonly kind: "found"; readonly file: string; readonly pattern: string }
  /** 確かめきれなかった */
  | { readonly kind: "unverified"; readonly reason: string };

/** 確かめた結果の記録のファイル。hook の記録と同じ場所に置く */
export const SECRET_CHECK_FILE = "secret-checks.jsonl";

/** SECRET_CHECK_FILE の 1 行。ツールの呼び出し 1 回で、実際のファイルで確かめた絞り込み */
export type SecretCheckLine = {
  readonly time: string;
  readonly role: "worker" | "evaluator";
  readonly toolName: string;
  readonly toolUseId: string;
  readonly checks: readonly { readonly path: string; readonly result: GlobCheck["kind"] }[];
};

/** 1 回の呼び出しで見るファイルとディレクトリの数の上限 */
export const MAX_CHECKED_ENTRIES = 200_000;

export type GlobCheckOptions = {
  /** 実際のファイル（tree ならディレクトリ）が、読ませないものに当たるか。当たればパターン */
  readonly judge: (path: string, scope: "file" | "tree") => string | null;
  readonly platform: string;
  readonly maxEntries?: number;
};

/** 確かめきれなかった理由を持って、走査を抜ける */
class Unverified extends Error {}

const UNKNOWN_PLACE = "読む場所を決められない";

/** 場所を決めるのに見る語の数の上限 */
const MAX_WORDS = 1000;

/** たどり始める場所の数の上限 */
const MAX_ROOTS = 10_000;

/** shell-writes.ts が、展開できない部分と置き場所を決められない部分に付ける印 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: 印は制御文字
const MARKS = /[\u0000-\u0004]/;

const hasGlob = (text: string): boolean => /[*?[{]/.test(text);

/** ファイルがないことを示すエラーか。ほかのエラーは、あるかどうかを決められない */
function isAbsent(error: unknown): boolean {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  return ["ENOENT", "ENOTDIR", "ENAMETOOLONG", "ELOOP"].includes(String(code));
}

/** なければ undefined、あるかどうかを決められなければ Unverified */
function readable<T>(path: string, read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    if (isAbsent(error)) return undefined;
    const code = error instanceof Error && "code" in error ? `（${String(error.code)}）` : "";
    throw new Unverified(`${path} を読めない${code}`);
  }
}

/** ワイルドカードの前の、そのままのディレクトリ。ワイルドカードがなければパスそのもの */
function literalPart(path: string): string {
  const segments = path.split("/");
  const wild = segments.findIndex(hasGlob);
  if (wild === -1) return path;
  return segments.slice(0, wild).join("/") || (path.startsWith("/") ? "/" : ".");
}

/** `/proc` のすぐ下の名前。カーネルが決めるので、秘密らしいファイルを置けない（Windows の Git Bash の /proc も同じ） */
const isProcEntry = (path: string): boolean => /^\/proc\/[^/]+$/.test(path);

/** `\` を区切りとして読む形と、名前の一部として読む形（Windows の外） */
const spellings = (text: string): string[] => [text, text.replaceAll("\\", "/")];

/** 語 1 つが指しうる場所（ワイルドカードの前まで）。絶対パスにする前の形 */
function placesOf(word: string): string[] {
  const parts = [word, ...word.split(/[,;]/)].flatMap(secretPathCandidates);
  return [...new Set(parts.flatMap(spellings))]
    .filter((part) => !isProcEntry(part))
    .map(literalPart);
}

function absolutePlace(place: string, cwd: string, platform: string): string {
  if (MARKS.test(place) || /^~/.test(place)) throw new Unverified(UNKNOWN_PLACE);
  if (/^[A-Za-z]:\//.test(place)) return place;
  if (/^[A-Za-z]:/.test(place) && platform === "win32") throw new Unverified(UNKNOWN_PLACE);
  if (place.startsWith("/")) {
    // Windows では、シェルの `/tmp` などが指す場所は Node から見えない。`//` はネットワークの先
    if (platform === "win32") throw new Unverified(UNKNOWN_PLACE);
    return place;
  }
  if (MARKS.test(cwd) || /^~/.test(cwd)) throw new Unverified(UNKNOWN_PLACE);
  return resolve(cwd, place);
}

/**
 * 絞り込み globs（どれもふつうの絞り込み）が、places の中で秘密らしいファイルに当たるかを確かめる関数を作る。数の上限は、
 * 作った関数 1 つで分け合う
 */
export function createGlobChecker(
  options: GlobCheckOptions,
): (globs: readonly string[], places: ReadPlaces | undefined) => GlobCheck {
  const max = options.maxEntries ?? MAX_CHECKED_ENTRIES;
  const slashes = (path: string): string =>
    options.platform === "win32" ? path.replaceAll("\\", "/") : path;
  let entries = 0;
  // 1 つのコマンドの語は同じ places を分け合うので、同じ絞り込みは 1 回だけたどる
  const done = new WeakMap<ReadPlaces, Map<string, GlobCheck>>();

  /** root の下で、names のどれかに当たる名前を照らす */
  const walk = (
    root: string,
    names: readonly ((name: string) => boolean)[],
    seen: Set<string>,
  ): GlobCheck | null => {
    const start = readable(root, () => slashes(realpathSync.native(root)));
    if (start === undefined || seen.has(start)) return null;
    seen.add(start);
    // path は語とリンクの名前をたどった形、real は実体
    const rest = [{ path: slashes(root), real: start }];
    for (let dir = rest.pop(); dir !== undefined; dir = rest.pop()) {
      const { path, real } = dir;
      const listed: Dirent[] | undefined = readable(path, () =>
        readdirSync(real, { withFileTypes: true }),
      );
      for (const entry of listed ?? []) {
        if (++entries > max) throw new Unverified(`ファイルが ${max} 件を超えて多すぎる`);
        const child = `${path.replace(/\/$/, "")}/${entry.name}`;
        let childReal = `${real.replace(/\/$/, "")}/${entry.name}`;
        let isDir = entry.isDirectory();
        if (entry.isSymbolicLink()) {
          const link = childReal;
          const target = readable(child, () => realpathSync.native(link));
          if (target === undefined) continue;
          childReal = slashes(target);
          isDir = readable(child, () => statSync(target).isDirectory()) ?? false;
        }
        const name = entry.name.toLowerCase();
        if (names.some((matches) => matches(name))) {
          for (const form of new Set([child, childReal])) {
            const pattern = options.judge(form, isDir ? "tree" : "file");
            if (pattern !== null) return { kind: "found", file: child, pattern };
          }
        }
        if (!isDir || seen.has(childReal)) continue;
        seen.add(childReal);
        rest.push({ path: child, real: childReal });
      }
    }
    return null;
  };

  const check = (globs: readonly string[], places: ReadPlaces | undefined): GlobCheck => {
    if (places === undefined || places.cwds.length === 0 || places.words.length > MAX_WORDS)
      throw new Unverified(UNKNOWN_PLACE);
    const forms = globs.map((glob) => glob.replaceAll("\\", "/")).filter((g) => !isProcEntry(g));
    const lasts = new Set(
      forms.map((form) => {
        const last =
          form
            .replace(/(?:\/\.?)+$/, "")
            .split("/")
            .at(-1) ?? "";
        // `*.json/**` は、当たったディレクトリの中も読む
        if (last === "**") throw new Unverified(UNKNOWN_PLACE);
        return last.toLowerCase();
      }),
    );
    if (lasts.size === 0) return { kind: "clear" };
    const names = [...lasts].map(globSegmentMatcher);
    const roots = new Set<string>();
    const named = new Set([
      ...globs
        .flatMap(spellings)
        .filter((glob) => !isProcEntry(glob))
        .map(literalPart),
      ...places.words.flatMap(placesOf),
    ]);
    const up = [...named].filter((place) => /(?:^|\/)\.\.(?:\/|$)/.test(place));
    for (const cwd of places.cwds) {
      const dirs = [...named].map((place) => absolutePlace(place, cwd, options.platform));
      for (const dir of dirs) roots.add(dir);
      // `..` は、`-C <ディレクトリ>` で移った先と、リンクの先のディレクトリからも決まる
      if (up.length > 0)
        for (const dir of new Set([cwd, ...dirs]))
          for (const place of up) roots.add(`${dir}/${place}`);
      if (roots.size > MAX_ROOTS) throw new Unverified(UNKNOWN_PLACE);
    }
    const seen = new Set<string>();
    for (const root of roots) {
      if (readable(root, () => statSync(root).isDirectory()) !== true) continue;
      const found = walk(root, names, seen);
      if (found !== null) return found;
    }
    return { kind: "clear" };
  };

  return (globs, places) => {
    const key = globs.join("\n");
    const known = (places && done.get(places)) ?? new Map<string, GlobCheck>();
    if (places !== undefined) done.set(places, known);
    let result = known.get(key);
    if (result === undefined) {
      try {
        result = check(globs, places);
      } catch (error) {
        if (!(error instanceof Unverified)) throw error;
        result = { kind: "unverified", reason: error.message };
      }
      known.set(key, result);
    }
    return result;
  };
}
