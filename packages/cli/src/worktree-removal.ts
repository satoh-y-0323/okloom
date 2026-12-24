/**
 * Okloom が作った worktree の片付け（docs/decisions.md「#435」）。worktree を消す所は、すべてここを通す
 * （scripts/worktree-removal-calls.test.ts が確かめる）。
 *
 * 消すのは worktree の中のものと、その worktree の git の登録だけ。中にあるリンク（Windows のジャンクションも）は、リンクだけを
 * 消す。消す前に `git worktree remove` と同じことを確かめ、合わなければ何も消さずに WorktreeRemovalError を投げる。
 */
import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { removeTree } from "./sandbox-cache.ts";
import { guardedWorktreeOf, worktreeGit } from "./worktree-guard.ts";

/** worktree を片付けられなかった。文は利用者に見せる */
export class WorktreeRemovalError extends Error {
  override name = "WorktreeRemovalError";
}

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", worktreeGit(args, cwd), {
    cwd,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.status !== 0) {
    const detail = result.error?.message ?? (result.stderr || result.stdout).trim();
    throw new WorktreeRemovalError(`git ${args.join(" ")}: ${detail}`);
  }
  return result.stdout;
}

/** 実体のパス。まだない（もうない）パスは、親の実体のパスで決める */
export function canonical(path: string): string | null {
  for (const [head, tail] of [
    [path, ""],
    [dirname(path), basename(path)],
  ] as const) {
    try {
      return join(realpathSync.native(head), tail);
    } catch {
      // 親で決める
    }
  }
  return null;
}

export function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** ふつうのファイルの中身。なければ（リンクやディレクトリでも）null */
function fileText(path: string): string | null {
  if (lstatSync(path, { throwIfNoEntry: false })?.isFile() !== true) return null;
  return readFileSync(path, "utf8").trim();
}

/** worktree を指す git の登録（<共通>/worktrees/<名前>）。なければ null */
function registrationOf(commonDir: string, root: string): string | null {
  const parent = join(commonDir, "worktrees");
  if (lstatSync(parent, { throwIfNoEntry: false })?.isDirectory() !== true) return null;
  for (const entry of readdirSync(parent, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(parent, entry.name);
    const target = fileText(join(dir, "gitdir"));
    // worktree.useRelativePaths なら、登録のディレクトリからの相対パス
    if (target !== null && canonical(dirname(resolve(dir, target))) === root) return dir;
  }
  return null;
}

/** worktree の .git が、その登録を指しているか */
function pointsTo(root: string, registration: string): boolean {
  const target = /^gitdir: (.+)$/.exec(fileText(join(root, ".git")) ?? "")?.[1];
  return target !== undefined && canonical(resolve(root, target)) === registration;
}

/** 消すと失うもの（コミットしていない変更・管理外のファイル・サブモジュール）があれば投げる */
function assertClean(root: string, registration: string): void {
  const modules = join(registration, "modules");
  const hasModules =
    lstatSync(modules, { throwIfNoEntry: false })?.isDirectory() === true &&
    readdirSync(modules).length > 0;
  if (hasModules || /^160000 /m.test(git(["ls-files", "--stage"], root))) {
    throw new WorktreeRemovalError("サブモジュールのある worktree は、確かめずには消しません");
  }
  if (git(["status", "--porcelain=v1"], root) !== "") {
    throw new WorktreeRemovalError(
      "コミットされていない変更か、git の管理外のファイルがあるので消しません",
    );
  }
}

/**
 * worktree を消す。repoDir は、同じリポジトリのチェックアウトか worktree。force でなければ、コミットされていない変更があると
 * 消さない。リポジトリの本体・登録のない場所・ロックした worktree は、force でも消さない。もうディレクトリがなければ登録だけを
 * 消す。途中で消せなくなっても登録は消し、残った場所を書いて投げる
 */
export function removeWorktree(
  repoDir: string,
  worktree: string,
  options: { readonly force: boolean },
): void {
  const path = resolve(worktree);
  const commonDir = canonical(
    git(["rev-parse", "--path-format=absolute", "--git-common-dir"], repoDir).trim(),
  );
  const root = canonical(path);
  const registration = commonDir === null || root === null ? null : registrationOf(commonDir, root);
  if (commonDir === null || root === null || registration === null) {
    throw new WorktreeRemovalError(`このリポジトリの worktree ではないので消しません: ${path}`);
  }
  const lock = lstatSync(join(registration, "locked"), { throwIfNoEntry: false });
  if (lock !== undefined) {
    const why = fileText(join(registration, "locked"));
    throw new WorktreeRemovalError(
      `ロックされた worktree なので消しません${why ? `（理由: ${why}）` : ""}: ${path}`,
    );
  }
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat !== undefined) {
    if (!stat.isDirectory() || isInside(root, commonDir)) {
      throw new WorktreeRemovalError(`worktree のディレクトリではないので消しません: ${path}`);
    }
    // この実行が作って控えた worktree は、.git が壊されていても、どの登録のものか分かっている
    if (!pointsTo(root, registration) && guardedWorktreeOf(root)?.gitDir !== registration) {
      throw new WorktreeRemovalError(`worktree の .git が登録と合わないので消しません: ${path}`);
    }
    if (!options.force) assertClean(root, registration);
  }
  let failure: unknown = null;
  for (const target of [root, registration]) {
    try {
      removeTree(target);
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure !== null) {
    throw new WorktreeRemovalError(
      `消し切れませんでした: ${failure instanceof Error ? failure.message : String(failure)}`,
      { cause: failure },
    );
  }
}

/** 使い捨ての worktree を消す。片付けられなくても、呼ぶ側の結末は変えない */
export function discardWorktree(repoDir: string, worktree: string): void {
  try {
    removeWorktree(repoDir, worktree, { force: true });
  } catch {
    // 残っても動きは変わらない（ディレクトリだけが消えていれば、登録は prune が消す）
  }
  pruneWorktrees(repoDir);
}

/**
 * 一時ディレクトリ scratch の中に作った worktree を、一時ディレクトリごと消す。worktree を片付けられなくても先に進み、
 * 一時ディレクトリを消せなければ投げる
 */
export function discardScratchWorktree(repoDir: string, worktree: string, scratch: string): void {
  try {
    removeWorktree(repoDir, worktree, { force: true });
  } catch {
    // 下で一時ディレクトリごと消し、登録は prune が消す
  }
  rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  pruneWorktrees(repoDir);
}

/** ディレクトリがもうない worktree の登録を消す。失敗しても動きは変わらない */
export function pruneWorktrees(repoDir: string): void {
  try {
    git(["worktree", "prune"], repoDir);
  } catch {
    // 登録が残るだけ
  }
}
