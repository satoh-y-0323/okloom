/**
 * Okloom を動かしてよい git の版（docs/decisions.md「#438」）。古い git は、知らない引数を断らずに違う意味に読むことがあり
 * （`rev-parse --path-format` は 2.31 から）、差分や設定を確かめられない。黙って別の動きにせず、書き換える操作の前に止める
 */
import { runGit } from "./worktree-guard.ts";

export const MINIMUM_GIT = { major: 2, minor: 31 } as const;

/** `git --version` の出力から、動かせない理由。動かしてよければ null */
export function gitVersionProblem(text: string): string | null {
  const need = `git ${MINIMUM_GIT.major}.${MINIMUM_GIT.minor} 以上に更新してください。https://git-scm.com/`;
  const match = /^git version (\d+)\.(\d+)/.exec(text.trim());
  if (match === null) return `git の版（${text.trim() || "出力なし"}）を読み取れません。${need}`;
  const [major, minor] = [Number(match[1]), Number(match[2])];
  if (major > MINIMUM_GIT.major || (major === MINIMUM_GIT.major && minor >= MINIMUM_GIT.minor)) {
    return null;
  }
  return `git ${major}.${minor} では、判定するコミットの中身と差分を確かめられません。${need}`;
}

/** 使う git の版で動かせない理由。git を起動できないときは、呼んだ操作自身の失敗に任せて null */
export function installedGitProblem(): string | null {
  const result = runGit(["--version"], { cwd: process.cwd() });
  return result.error !== undefined ? null : gitVersionProblem(result.stdout);
}
