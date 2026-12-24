/**
 * 作業役やプロジェクトのコマンドが動いた worktree を、git で戻す・書き換える前のリンクの扱い（docs/decisions.md「#435」）。
 * Windows のジャンクションもリンクとして扱う。
 *
 * - 戻すと決めている所（採点の前・整形やミューテーションテストの後）は、管理しているパスにあるリンクを dropLinks で外してから
 *   git に戻させる。git がリンクとして管理しているものも、git が元のリンクに戻す
 * - 残っている変更を捨ててはいけない所（自動マージの取り込み）は、assertNoLinkedDirs で確かめ、あれば git を動かさない
 */
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { isLink } from "./real-path.ts";
import { worktreeGit } from "./worktree-guard.ts";

/** リンクのために、worktree を書き換えずに止めた */
export class WorktreeLinksError extends Error {
  override name = "WorktreeLinksError";
}

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", worktreeGit(args, cwd), {
    cwd,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.status !== 0) {
    throw new WorktreeLinksError(
      `git ${args.join(" ")}: ${result.error?.message ?? result.stderr.trim()}`,
    );
  }
  return result.stdout;
}

/** worktree のディレクトリそのものがリンクに替わっていれば、中のものに触れずに投げる */
function assertNotLink(dir: string): void {
  if (isLink(dir))
    throw new WorktreeLinksError(
      "worktree のディレクトリがリンクに替わっているので、何も変えずに止めました",
    );
}

/** worktree のルート。渡されたのが中のディレクトリでも、パスをルートからにそろえる */
function rootOf(dir: string): string {
  assertNotLink(dir);
  return resolve(git(["rev-parse", "--show-toplevel"], dir).trim());
}

/** git が管理しているパス（index と、渡したコミット）。dirs は管理しているファイルの途中のディレクトリ */
function trackedPaths(
  worktree: string,
  commits: readonly string[],
): { readonly files: Set<string>; readonly links: Set<string>; readonly dirs: Set<string> } {
  const files = new Set<string>();
  const links = new Set<string>();
  const dirs = new Set<string>();
  const lists = [
    git(["ls-files", "--stage", "-z"], worktree),
    ...commits.map((commit) => git(["ls-tree", "-r", "-z", "--full-tree", commit], worktree)),
  ];
  for (const [i, list] of lists.entries()) {
    for (const entry of list.split("\0")) {
      const tab = entry.indexOf("\t");
      if (tab < 0) continue;
      const path = entry.slice(tab + 1);
      files.add(path);
      if (i === 0 && entry.startsWith("120000 ")) links.add(path);
      for (let at = path.lastIndexOf("/"); at > 0; at = path.lastIndexOf("/", at - 1)) {
        const dir = path.slice(0, at);
        if (dirs.has(dir)) break;
        dirs.add(dir);
      }
    }
  }
  return { files, links, dirs };
}

/**
 * 管理しているパスにあるリンクを外す（リンクの先には触れない）。この後、git で worktree を戻すこと。
 * 外せなければ投げるので、git を動かさない。外したパス（worktree のルートから）を返す
 */
export function dropLinks(dir: string): string[] {
  const worktree = rootOf(dir);
  const { files, dirs } = trackedPaths(worktree, ["HEAD"]);
  const dropped: string[] = [];
  // 短いパスから見る。外した所の下は、もうない
  for (const path of [...dirs, ...files].sort((a, b) => a.length - b.length)) {
    const abs = join(worktree, path);
    if (!isLink(abs)) continue;
    rmSync(abs, { recursive: true, force: true });
    if (isLink(abs)) throw new WorktreeLinksError(`worktree のリンクを外せませんでした: ${path}`);
    dropped.push(path);
  }
  return dropped;
}

/**
 * 管理しているディレクトリがリンクに替わっていれば投げる。commits は、これから取り出す・取り込むコミット。
 * git がリンクとして管理しているものは数えない
 */
export function assertNoLinkedDirs(dir: string, commits: readonly string[]): void {
  const worktree = rootOf(dir);
  const { links, dirs } = trackedPaths(worktree, commits);
  const found = [...dirs].filter((path) => !links.has(path) && isLink(join(worktree, path)));
  if (found.length > 0) {
    throw new WorktreeLinksError(
      `git で管理しているディレクトリがリンクに替わっているので、worktree を書き換えずに止めました: ${found.sort().join("、")}`,
    );
  }
}

/**
 * コマンドが新しく作った管理外のパス（worktree のルートから、`/` 区切り）を消す。途中がリンクなら、リンクだけを外す。
 * before は、コマンドの前からあった管理外のパス。前からあったリンクの下のものには触れない
 */
export function removeCreatedPath(worktree: string, path: string, before: Iterable<string>): void {
  assertNotLink(worktree);
  const parts = path.split("/").filter((part) => part !== "");
  for (let depth = 1; depth < parts.length; depth++) {
    const above = parts.slice(0, depth).join("/");
    if (!isLink(join(worktree, above))) continue;
    for (const old of before) if (old === above || old.startsWith(`${above}/`)) return;
    rmSync(join(worktree, above), { recursive: true, force: true });
    return;
  }
  rmSync(join(worktree, ...parts), { recursive: true, force: true });
}
