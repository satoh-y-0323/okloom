/**
 * 同じ場所を指す、別の書き方のパス。
 *
 * OS が返すパスは、渡したパスと書き方が違うことがある。macOS の一時ディレクトリ（`/var/...` は
 * `/private/var/...` へのシンボリックリンク）、Linux のシンボリックリンク、Windows の 8.3 形式の短い名前など。
 * 子プロセスの `process.cwd()`、git、claude のツールの引数は実体のパスで返すので、渡したパスと比べたり
 * 置き換えたりするときは両方を使う。
 */

import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** パスと、その実体のパス（シンボリックリンクと短い名前を解いたもの）。同じなら 1 つ。存在しなければ渡したパスだけ */
export function withRealPath(path: string): string[] {
  try {
    const real = realpathSync.native(path);
    return real === path ? [path] : [path, real];
  } catch {
    return [path];
  }
}

/**
 * プロセスを起動するディレクトリに使う、real（path の実体のパス）の書き方。Windows で real が `\\\\` で始まる（ネットワークの
 * 場所など）なら、cmd.exe がそこを作業ディレクトリにできないので、渡されたパスのままにする
 */
export function launchablePath(
  path: string,
  real: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return platform === "win32" && real.startsWith("\\\\") ? path : real;
}

/**
 * path そのものがリンク（シンボリックリンクか、Windows のジャンクション）か。なければ false。リンクの見分けは、すべてここを使う。
 * Windows では lstat だけで決めず、ディレクトリの実体が、親の実体の中の同じ名前のものかも見る。実体を読めなければ true
 */
export function isLink(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  // 行き先のないリンクは、Windows では親の一覧でも見る
  if (stat === undefined) return process.platform === "win32" && isListedAsLink(resolve(path));
  if (stat.isSymbolicLink()) return true;
  if (process.platform !== "win32" || !stat.isDirectory()) return false;
  const full = resolve(path);
  const parent = dirname(full);
  if (parent === full) return false;
  try {
    const real = realpathSync.native(full);
    const realParent = realpathSync.native(parent);
    if (dirname(real) !== realParent) return true;
    if (basename(real) === basename(full)) return false;
    // 大文字・小文字か短い名前（8.3 形式）の違いか、同じ親の中の別のものを指すリンク。後のものは、親の一覧にリンクとして出る
    return readdirSync(realParent, { withFileTypes: true }).some(
      (entry) => entry.isSymbolicLink() && realOrNull(join(realParent, entry.name)) === real,
    );
  } catch {
    return true;
  }
}

function isListedAsLink(full: string): boolean {
  const name = basename(full).toLowerCase();
  try {
    return readdirSync(dirname(full), { withFileTypes: true }).some(
      (entry) => entry.isSymbolicLink() && entry.name.toLowerCase() === name,
    );
  } catch {
    return false;
  }
}

function realOrNull(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

/**
 * path の実体が root の中にあるか。まだないパスは、あるところまでの親で決める。途中にリンク（Windows のジャンクションも）が
 * あって外を指すか、リンクの先がないなら false。root そのものがリンクでも false。作業役のコードが動いた場所でランナーがファイルを書く・消す・読む前に使う
 * （docs/decisions.md「#432」）
 */
export function staysInside(root: string, path: string): boolean {
  if (isLink(root)) return false;
  let current = path;
  while (lstatSync(current, { throwIfNoEntry: false }) === undefined) {
    if (isLink(current)) return false;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
  try {
    const rel = relative(realpathSync.native(root), realpathSync.native(current));
    return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  } catch {
    return false;
  }
}

/** root の中の通常のファイルか。リンクと、別の場所にも名前のあるファイル（ハードリンク）は false */
export function isPlainFileInside(root: string, path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat?.isFile() === true && stat.nlink === 1 && staysInside(root, path);
}
