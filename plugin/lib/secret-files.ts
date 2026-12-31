// 秘密らしいファイルに当たりうるだけの、ふつうの絞り込み（`*.json`・`[0-9]*` など）を、実際のファイルで確かめる
// （docs/decisions.md「#485」）。PreToolUse hook とトレースの検査が使う。
//
// 読みうる場所の下をすべてたどり、絞り込みに当たる名前だけを照合にかける。.gitignore では外さない（Grep ツールは glob に
// 当たれば、無視されたファイルも読む）。確かめきれないときは unverified を返し、呼ぶ側は止める側に倒す。

import { type Dirent, readdirSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import {
  braceListOverflows,
  expandBraces,
  globSegmentMatcher,
  secretPathCandidates,
} from "./config.ts";

/** 読みうる場所を決める材料 */
export type ReadPlaces = {
  /** コマンドを動かしうるディレクトリ。cd があれば、成功したときと失敗したときの両方 */
  readonly cwds: readonly string[];
  /** 同じコマンドのほかの語。ディレクトリとして実在するものを、読みうる場所にする */
  readonly words: readonly string[];
  /** コマンドの形から、読む場所を決められないと分かっているときの理由 */
  readonly undecided?: string;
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

/** 1 回の呼び出しで見るファイルとディレクトリの数の上限。同じディレクトリは 1 回だけ数える */
export const MAX_CHECKED_ENTRIES = 200_000;

export type GlobCheckOptions = {
  /** 実際のファイル（tree ならディレクトリ）が、読ませないものに当たるか。当たればパターン */
  readonly judge: (path: string, scope: "file" | "tree") => string | null;
  readonly platform: string;
  readonly maxEntries?: number;
  /** 読んだディレクトリの一覧。いくつかの呼び出しを続けて確かめるときに分け合う */
  readonly listings?: Listings;
};

/** ディレクトリの中の 1 つ。real は実体のパス */
type Entry = { readonly name: string; readonly real: string; readonly isDir: boolean };

/** 実体のパスごとの、ディレクトリの中の一覧 */
export type Listings = Map<string, readonly Entry[]>;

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

/** 文字にできないバイトのある名前（U+FFFD になる）は、中があっても開けない。/proc と /sys の中身は、読むたびに変わる */
function openable(path: string): void {
  if (/^\/(?:proc|sys)(?:\/|$)/.test(path)) throw new Unverified(`${path} の中は決められない`);
  if (path.includes("\uFFFD")) throw new Unverified(`${path} の名前を読めない`);
}

/** ワイルドカードの前の、そのままのディレクトリ。ワイルドカードがなければパスそのもの */
function literalPart(path: string): string {
  const segments = path.split("/");
  const wild = segments.findIndex(hasGlob);
  if (wild === -1) return path;
  return segments.slice(0, wild).join("/") || (path.startsWith("/") ? "/" : ".");
}

/** ワイルドカードの後ろに `..` か決められない部分があるか、`..` にもなるワイルドカード（`.*`・`.?`）があるか */
function leavesPlace(path: string): boolean {
  const segments = path.split("/");
  const wild = segments.findIndex(hasGlob);
  if (wild === -1) return false;
  return segments
    .slice(wild)
    .some(
      (segment) =>
        segment === ".." ||
        MARKS.test(segment) ||
        (segment.startsWith(".") && hasGlob(segment) && globSegmentMatcher(segment)("..")),
    );
}

/** `\` を区切りとして読む形と、Windows の外では名前の一部として読む形 */
const spellings = (text: string, platform: string): string[] => {
  const slashed = text.replaceAll("\\", "/");
  return platform === "win32" ? [slashed] : [text, slashed];
};

/** 語 1 つが指しうる場所（ワイルドカードの前まで）。絶対パスにする前の形 */
function placesOf(word: string, platform: string): string[] {
  if (braceListOverflows(word)) throw new Unverified(UNKNOWN_PLACE);
  const parts = expandBraces(word)
    .flatMap((form) => [form, ...form.split(/[,;]/)])
    .flatMap(secretPathCandidates);
  return [...new Set(parts.flatMap((part) => spellings(part, platform)))].map((part) => {
    if (leavesPlace(part)) throw new Unverified(UNKNOWN_PLACE);
    return literalPart(part);
  });
}

/** 絶対パスならそのまま、相対パスなら null。どこを指すかを決められなければ Unverified */
function anchored(place: string, platform: string): string | null {
  openable(place);
  if (MARKS.test(place) || /^~/.test(place)) throw new Unverified(UNKNOWN_PLACE);
  if (/^[A-Za-z]:\//.test(place)) return place;
  if (/^[A-Za-z]:/.test(place) && platform === "win32") throw new Unverified(UNKNOWN_PLACE);
  if (!place.startsWith("/")) return null;
  // Windows では、シェルの `/tmp` などが指す場所は Node から見えない。`//` はネットワークの先
  if (platform === "win32") throw new Unverified(UNKNOWN_PLACE);
  return place;
}

function absolutePlace(place: string, cwd: string, platform: string): string {
  const absolute = anchored(place, platform);
  if (absolute !== null) return absolute;
  const base = anchored(platform === "win32" ? cwd.replaceAll("\\", "/") : cwd, platform);
  if (base === null) throw new Unverified(UNKNOWN_PLACE);
  return resolve(base, place);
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
  const tooMany = `ファイルが ${max} 件を超えて多すぎる`;
  const listings: Listings = options.listings ?? new Map();
  let entries = 0;
  const counted = new Set<string>();
  // 1 つのコマンドの語は同じ places を分け合うので、同じ絞り込みは 1 回だけたどる
  const done = new WeakMap<ReadPlaces, Map<string, GlobCheck>>();

  /** ディレクトリの中の一覧。なければ空 */
  const list = (path: string, real: string): readonly Entry[] => {
    openable(real);
    let listed = listings.get(real);
    if (listed === undefined) {
      const found: Dirent[] =
        readable(path, () => readdirSync(real, { withFileTypes: true })) ?? [];
      if (found.length > max) throw new Unverified(tooMany);
      listed = found.flatMap((entry) => {
        const { name } = entry;
        const child = `${path.replace(/\/$/, "")}/${name}`;
        const own = `${real.replace(/\/$/, "")}/${name}`;
        if (!entry.isSymbolicLink()) return [{ name, real: own, isDir: entry.isDirectory() }];
        const target = readable(child, () => realpathSync.native(own));
        if (target === undefined) return [];
        openable(target);
        const isDir = readable(child, () => statSync(target).isDirectory()) ?? false;
        return [{ name, real: slashes(target), isDir }];
      });
      listings.set(real, listed);
    }
    if (!counted.has(real)) {
      counted.add(real);
      entries += listed.length;
      if (entries > max) throw new Unverified(tooMany);
    }
    return listed;
  };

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
      for (const { name, real: childReal, isDir } of list(path, real)) {
        const child = `${path.replace(/\/$/, "")}/${name}`;
        if (names.some((matches) => matches(name.toLowerCase()))) {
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
    if (places?.undecided !== undefined) throw new Unverified(places.undecided);
    if (places === undefined || places.cwds.length === 0 || places.words.length > MAX_WORDS)
      throw new Unverified(UNKNOWN_PLACE);
    const forms = globs.map((glob) => glob.replaceAll("\\", "/"));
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
    const names = [...lasts].map(globSegmentMatcher);
    const roots = new Set<string>();
    const named = new Set<string>();
    for (const word of [...globs, ...places.words]) {
      for (const place of placesOf(word, options.platform)) named.add(place);
      if (named.size > MAX_ROOTS) throw new Unverified(UNKNOWN_PLACE);
    }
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
