/**
 * 同じ場所を指す、別の書き方のパス。
 *
 * OS が返すパスは、渡したパスと書き方が違うことがある。macOS の一時ディレクトリ（`/var/...` は
 * `/private/var/...` へのシンボリックリンク）、Linux のシンボリックリンク、Windows の 8.3 形式の短い名前など。
 * 子プロセスの `process.cwd()`、git、claude のツールの引数は実体のパスで返すので、渡したパスと比べたり
 * 置き換えたりするときは両方を使う。
 */

import { realpathSync } from "node:fs";

/** パスと、その実体のパス（シンボリックリンクと短い名前を解いたもの）。同じなら 1 つ。存在しなければ渡したパスだけ */
export function withRealPath(path: string): string[] {
  try {
    const real = realpathSync.native(path);
    return real === path ? [path] : [path, real];
  } catch {
    return [path];
  }
}
