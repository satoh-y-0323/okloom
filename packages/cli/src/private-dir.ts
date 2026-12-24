/**
 * Okloom の実行記録と証拠の置き場所を、動かした利用者だけが読めるディレクトリとして作る（docs/decisions.md「#440」）。
 * Linux と macOS では所有者だけの権限（0700）にする。Windows では権限を変えず、置き場所の親の権限に従う
 */
import { chmodSync, existsSync, mkdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/**
 * dir を作る。新しく作るディレクトリは 0700。git の共通ディレクトリの下の `okloom` の中なら `okloom` を、`~/.okloom` の
 * `repos/<リポジトリ>` の中ならそのディレクトリを、前の版が作ったものも 0700 に直す（その下は、ここで読めなくなる）
 */
export function mkdirPrivate(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") return;
  for (let path = resolve(dir); dirname(path) !== path; path = dirname(path)) {
    const parent = dirname(path);
    const ours =
      (basename(path) === "okloom" && existsSync(join(parent, "HEAD"))) ||
      (basename(parent) === "repos" && existsSync(join(path, "worktrees")));
    if (ours) closeToOthers(path);
  }
}

function closeToOthers(path: string): void {
  const stat = statSync(path);
  if ((stat.mode & 0o077) === 0 || stat.uid !== process.getuid?.()) return;
  chmodSync(path, 0o700);
}
