/**
 * 同じ場所を指す、別の書き方のパス。
 *
 * OS が返すパスは、渡したパスと書き方が違うことがある。macOS の一時ディレクトリ（`/var/...` は
 * `/private/var/...` へのシンボリックリンク）、Linux のシンボリックリンク、Windows の 8.3 形式の短い名前など。
 * 子プロセスの `process.cwd()`、git、claude のツールの引数は実体のパスで返すので、渡したパスと比べたり
 * 置き換えたりするときは両方を使う。
 */

import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, sep } from "node:path";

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
 * path の実体が root の中にあるか。まだないパスは、あるところまでの親で決める。途中にリンク（Windows のジャンクションも）が
 * あって外を指すか、リンクの先がないなら false。作業役のコードが動いた場所でランナーがファイルを書く・消す・読む前に使う
 * （docs/decisions.md「#432」）
 */
export function staysInside(root: string, path: string): boolean {
  let current = path;
  while (lstatSync(current, { throwIfNoEntry: false }) === undefined) {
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
