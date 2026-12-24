/**
 * プロジェクトがもともと使っている git の hook のうち、ランナーの git では動かないものを見つけて知らせる
 * （docs/decisions.md「#438」）。ランナーの git は hook を動かさない。作業役のコミットでは、いままでどおり動く。
 * 判定には効かず、何も止めない
 */
import { type Dirent, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { runGit } from "./worktree-guard.ts";

/** ランナーの git（worktree の作成・ベースの取り込み・push）が、ふつうなら動かす hook */
const RUNNER_HOOKS = new Set(["post-checkout", "pre-merge-commit", "post-merge", "pre-push"]);

/** 利用者の設定の hook の置き場所。なければ git の共通ディレクトリの hooks/ */
function hooksDirOf(repoRoot: string): string | null {
  const configured = runGit(
    ["config", "--type=path", "--show-origin", "-z", "--get-all", "core.hooksPath"],
    { cwd: repoRoot },
  )
    .stdout.split("\0")
    .slice(0, -1);
  let found: string | null = null;
  for (let i = 0; i + 1 < configured.length; i += 2) {
    // ランナーの git が引数で渡す値は除く
    if (configured[i] !== "command line:") found = configured[i + 1] ?? null;
  }
  if (found !== null) return resolve(repoRoot, found);
  const common = runGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd: repoRoot,
  });
  return common.status === 0 ? join(common.stdout.trim(), "hooks") : null;
}

/** 呼び出しの文だけの行と、注釈・空行を除いて、Git LFS の hook だけが書いてあるか */
function isOnlyLfs(text: string): boolean {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
  return lines.length > 0 && lines.every((line) => /\bgit[- ]lfs\b/.test(line));
}

/** ランナーの git では動かない、プロジェクトの hook の名前 */
export function skippedHooks(repoRoot: string): string[] {
  const configured = hooksDirOf(repoRoot);
  if (configured === null) return [];
  // husky は、すべての名前の入り口を `_/` に置き、プロジェクトの hook をその 1 つ上に置く
  // （https://typicode.github.io/husky/how-to.html）
  const dir = basename(configured) === "_" ? dirname(configured) : configured;
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => RUNNER_HOOKS.has(entry.name) && !entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => {
      try {
        return !isOnlyLfs(readFileSync(join(dir, name), "utf8"));
      } catch {
        return true;
      }
    })
    .sort();
}

/** `okloom run` の始めと `okloom ready` が出す案内。なければ null */
export function projectHooksNotice(repoRoot: string): string | null {
  const names = skippedHooks(repoRoot);
  if (names.length === 0) return null;
  return `このリポジトリの git の hook（${names.join("・")}）は、Okloom が自分で動かす git（worktree の作成・ベースの取り込み・push）では動きません。作業役のコミットの hook はいままでどおり動きます。hook で確かめていることがあれば、設定の check に入れてください`;
}
