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
import { GitObjectError, isTreeEntry, parseTree, readObjects, treeOfCommit } from "./git.ts";
import { isLink, staysInside } from "./real-path.ts";
import { mustRunGit } from "./worktree-guard.ts";

/** オブジェクトを読むだけの git に渡す環境。認証情報を渡さず、足りないものをほかから取りに行かせない */
export const closedEnv = (): NodeJS.ProcessEnv => ({
  ...withoutCloudCredentials(process.env, { readTokens: false }),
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

/** 中身がコミットと同じと分かっているファイルの、書き直しを見分ける印と ID */
const same = new Map<string, string>();

/** コミットの中身のままか */
function isUnchanged(dir: string, entry: Entry): boolean {
  const file = join(dir, entry.path);
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (stat === undefined || !staysInside(dir, file)) return false;
  if (isLink(file)) {
    return (
      entry.mode === "120000" && blobId(Buffer.from(readlinkSync(file)), entry.oid) === entry.oid
    );
  }
  if (!stat.isFile()) return false;
  const mark = [entry.oid, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(" ");
  if (same.get(file) === mark) return true;
  const data = readFileSync(file);
  const matches =
    blobId(data, entry.oid) === entry.oid ||
    blobId(Buffer.from(data.toString("latin1").replaceAll("\r\n", "\n"), "latin1"), entry.oid) ===
      entry.oid ||
    isLfsContent(dir, entry.oid, data);
  if (matches) same.set(file, mark);
  return matches;
}

/** コミットにあるのが Git LFS の参照で、data がその本体か */
function isLfsContent(dir: string, oid: string, data: Buffer): boolean {
  const [blob] = readObjects([oid], { cwd: dir, env: closedEnv() });
  if (blob == null || blob.data.length > 1024) return false;
  const body = /^version https:\/\/git-lfs[\s\S]*^oid sha256:([0-9a-f]{64})$/m.exec(
    blob.data.toString("utf8"),
  )?.[1];
  return body !== undefined && createHash("sha256").update(data).digest("hex") === body;
}

function changedIn(root: string, path: string, commit: string): string[] {
  const dir = join(root, path);
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (stat === undefined) return [];
  // 中身を確かめられないものは、サブモジュールそのものを違いとして挙げる
  if (isLink(dir) || !stat.isDirectory() || !staysInside(root, dir)) return [path];
  const names = readdirSync(dir);
  // まだ取り出していない
  if (names.length === 0) return [];
  if (!names.includes(".git")) return [path];
  try {
    return entriesOf(dir, commit).flatMap((entry) =>
      entry.mode === "160000"
        ? changedIn(dir, entry.path, entry.oid).map((inner) => `${path}/${inner}`)
        : isUnchanged(dir, entry)
          ? []
          : [`${path}/${entry.path}`],
    );
  } catch (error) {
    if (error instanceof GitObjectError) return [path];
    throw error;
  }
}

/**
 * コミットの指すサブモジュールの中で、中身の変わっている追跡しているファイル（worktree のルートから）。skip は、指すコミットが
 * もう違うと分かっているサブモジュール
 */
export function submoduleChanges(
  worktree: string,
  commit: string,
  skip: ReadonlySet<string>,
): string[] {
  return mustRunGit(["ls-tree", "-r", "-z", "--full-tree", commit, "--"], { cwd: worktree })
    .split("\0")
    .flatMap((line) => {
      const [, oid, path] = /^160000 commit ([0-9a-f]+)\t(.+)$/s.exec(line) ?? [];
      return oid === undefined || path === undefined || skip.has(path)
        ? []
        : changedIn(worktree, path, oid);
    })
    .sort();
}
