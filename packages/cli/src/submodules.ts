/**
 * サブモジュールの中の、追跡しているファイルの違いを見る（docs/decisions.md「#446」）。
 *
 * ランナーの git はサブモジュールをコミットの違いだけで見るので、中のソースの書き換えは出ない。ここでは、サブモジュールの
 * git の設定にあるプログラムを動かさないよう、git にはオブジェクトを読ませるだけにして、ファイルの中身をこちらで比べる。
 * 中の出力（追跡していないファイル）は数えない。改行の変換と Git LFS の本体は、同じ中身と見なす
 */
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { withoutCloudCredentials } from "./cloud-env.ts";
import {
  type GitObject,
  GitObjectError,
  isTreeEntry,
  parseTree,
  readObjects,
  treeOfCommit,
} from "./git.ts";
import { isLink, staysInside } from "./real-path.ts";
import { mustRunGit } from "./worktree-guard.ts";

/** オブジェクトを読むだけの git に渡す環境。認証情報を渡さず、足りないものをほかから取りに行かせない */
export const closedEnv = (): NodeJS.ProcessEnv => ({
  ...withoutCloudCredentials(process.env, { readTokens: false, testKeys: false }),
  GIT_NO_LAZY_FETCH: "1",
  // 許す接続の方法の一覧。ない名前だけを書いて、どれも許さない
  GIT_ALLOW_PROTOCOL: "none",
});

type Entry = { readonly mode: string; readonly path: string; readonly oid: string };

/** コミットの中のファイル。中身は ID で決まるので、このプロセスの間は覚えておく */
const listed = new Map<string, readonly Entry[]>();

function entriesOf(dir: string, commit: string): readonly Entry[] {
  const known = listed.get(commit);
  if (known !== undefined) return known;
  const read = (oids: readonly string[]) =>
    readObjects(oids, { cwd: dir, env: closedEnv() }).map((object, i) => {
      if (object === null) throw new GitObjectError(`git のオブジェクトがありません: ${oids[i]}`);
      return object;
    });
  const [root] = read([commit]);
  if (root === undefined) return [];
  const found: Entry[] = [];
  let level = [{ prefix: "", oid: treeOfCommit(root) }];
  while (level.length > 0) {
    const trees = read(level.map(({ oid }) => oid));
    level = level.flatMap(({ prefix }, i) => {
      const tree = trees[i];
      if (tree?.type !== "tree") throw new GitObjectError(`ディレクトリを読めません: ${commit}`);
      return parseTree(tree.data, tree.oid.length / 2).flatMap((entry) => {
        const path = `${prefix}${Buffer.from(entry.name, "latin1").toString("utf8")}`;
        if (isTreeEntry(entry)) return [{ prefix: `${path}/`, oid: entry.oid }];
        found.push({ mode: entry.mode, path, oid: entry.oid });
        return [];
      });
    });
  }
  listed.set(commit, found);
  return found;
}

const blobId = (data: Buffer, oid: string): string =>
  createHash(oid.length === 64 ? "sha256" : "sha1")
    .update(`blob ${data.length}\0`)
    .update(data)
    .digest("hex");

/** 前に比べた結果。mark は、書き直しを見分ける印と ID */
const compared = new Map<string, { readonly mark: string; readonly same: boolean }>();

/** 1 回にまとめて読むファイルの数 */
const BLOBS_AT_ONCE = 500;

/** コミットの中身のままでないファイル */
function changedEntries(dir: string, entries: readonly Entry[]): string[] {
  const changed: string[] = [];
  /** 中身の ID が合わず、Git LFS の本体かもしれないもの */
  const rest: { readonly entry: Entry; readonly mark: string }[] = [];
  const settle = (entry: Entry, mark: string, same: boolean): void => {
    compared.set(join(dir, entry.path), { mark, same });
    if (!same) changed.push(entry.path);
  };
  for (const entry of entries) {
    const file = join(dir, entry.path);
    const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (stat === undefined || !staysInside(dir, file)) {
      changed.push(entry.path);
    } else if (isLink(file)) {
      const id = blobId(Buffer.from(readlinkSync(file)), entry.oid);
      if (entry.mode !== "120000" || id !== entry.oid) changed.push(entry.path);
    } else if (!stat.isFile()) {
      changed.push(entry.path);
    } else {
      const mark = [entry.oid, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(" ");
      const before = compared.get(file);
      if (before?.mark === mark) {
        if (!before.same) changed.push(entry.path);
        continue;
      }
      const data = readFileSync(file);
      const lf = Buffer.from(data.toString("latin1").replaceAll("\r\n", "\n"), "latin1");
      if (blobId(data, entry.oid) === entry.oid || blobId(lf, entry.oid) === entry.oid) {
        settle(entry, mark, true);
      } else {
        rest.push({ entry, mark });
      }
    }
  }
  for (let i = 0; i < rest.length; i += BLOBS_AT_ONCE) {
    const part = rest.slice(i, i + BLOBS_AT_ONCE);
    const blobs = readObjects(
      part.map(({ entry }) => entry.oid),
      { cwd: dir, env: closedEnv() },
    );
    for (const [at, { entry, mark }] of part.entries()) {
      settle(entry, mark, isLfsContent(blobs[at] ?? null, join(dir, entry.path)));
    }
  }
  return changed;
}

/** コミットにあるのが Git LFS の参照で、file がその本体か */
function isLfsContent(blob: GitObject | null, file: string): boolean {
  if (blob === null || blob.data.length > 1024) return false;
  const body = /^version https:\/\/git-lfs[\s\S]*^oid sha256:([0-9a-f]{64})$/m.exec(
    blob.data.toString("utf8"),
  )?.[1];
  return (
    body !== undefined && createHash("sha256").update(readFileSync(file)).digest("hex") === body
  );
}

/** コミットの中のサブモジュールの、場所と指すコミット。コミットの ID で決まるので、このプロセスの間は覚えておく */
const links = new Map<string, readonly (readonly [path: string, oid: string])[]>();

function gitlinks(worktree: string, commit: string) {
  const known = links.get(commit);
  if (known !== undefined) return known;
  const found = mustRunGit(["ls-tree", "-r", "-z", "--full-tree", commit, "--"], { cwd: worktree })
    .split("\0")
    .flatMap((line) => {
      const [, oid, path] = /^160000 commit ([0-9a-f]+)\t(.+)$/s.exec(line) ?? [];
      return oid === undefined || path === undefined ? [] : [[path, oid] as const];
    });
  links.set(commit, found);
  return found;
}

/** paths のうち、サブモジュールそのものか、その中のもの。git では元に戻せない */
export function insideSubmodules(
  worktree: string,
  commit: string,
  paths: readonly string[],
): string[] {
  const found = gitlinks(worktree, commit);
  return paths.filter((path) =>
    found.some(([link]) => path === link || path.startsWith(`${link}/`)),
  );
}

export type SubmoduleState = {
  /** 中身の変わっている、追跡しているファイル（worktree のルートから） */
  readonly changed: readonly string[];
  /** 中身のあるサブモジュール */
  readonly filled: readonly string[];
};

/** path は dir の中のサブモジュール、name はその worktree のルートからの名前 */
function look(
  root: string,
  path: string,
  commit: string,
  name: string,
  filledBefore: ReadonlySet<string>,
): SubmoduleState {
  const dir = join(root, path);
  const alone = { changed: [name], filled: [] };
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  // まだ取り出していない。前に中身があったなら、消された
  const none = filledBefore.has(name) ? alone : { changed: [], filled: [] };
  if (stat === undefined) return none;
  // 中身を確かめられないものは、サブモジュールそのものを違いとして挙げる
  if (isLink(dir) || !stat.isDirectory() || !staysInside(root, dir)) return alone;
  const names = readdirSync(dir);
  if (names.length === 0) return none;
  if (!names.includes(".git")) return alone;
  try {
    const entries = entriesOf(dir, commit);
    const files = entries.filter(({ mode }) => mode !== "160000");
    const inner = entries
      .filter(({ mode }) => mode === "160000")
      .map((entry) => look(dir, entry.path, entry.oid, `${name}/${entry.path}`, filledBefore));
    return {
      changed: [
        ...changedEntries(dir, files).map((file) => `${name}/${file}`),
        ...inner.flatMap(({ changed }) => changed),
      ],
      filled: [name, ...inner.flatMap(({ filled }) => filled)],
    };
  } catch (error) {
    if (error instanceof GitObjectError) return { ...alone, filled: [name] };
    throw error;
  }
}

/**
 * コミットの指すサブモジュールの中の状態。skip は、指すコミットがもう違うと分かっているサブモジュール、filledBefore は、前に
 * 中身があったサブモジュール（空になっていれば違いに数える）
 */
export function submoduleState(
  worktree: string,
  commit: string,
  skip: ReadonlySet<string>,
  filledBefore: readonly string[],
): SubmoduleState {
  const before = new Set(filledBefore);
  const found = gitlinks(worktree, commit)
    .filter(([path]) => !skip.has(path))
    .map(([path, oid]) => look(worktree, path, oid, path, before));
  return {
    changed: found.flatMap(({ changed }) => changed).sort(),
    filled: found.flatMap(({ filled }) => filled),
  };
}
