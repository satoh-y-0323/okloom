/**
 * Okloom が作った worktree の片付け（docs/decisions.md「#435」）。worktree を消す所は、すべてここを通す
 * （scripts/worktree-removal-calls.test.ts が確かめる）。
 *
 * 消すのは worktree の中のものと、その worktree の git の登録だけ。中にあるリンク（Windows のジャンクションも）は、リンクだけを
 * 消す。消す前に `git worktree remove` と同じことを確かめ、合わなければ何も消さずに WorktreeRemovalError を投げる。
 */
import { spawnSync } from "node:child_process";
import { chmodSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isLink } from "./real-path.ts";
import { removeTree } from "./sandbox-cache.ts";
import { guardedWorktreeOf, worktreeGit } from "./worktree-guard.ts";

/** worktree を片付けられなかった。文は利用者に見せる */
export class WorktreeRemovalError extends Error {
  override name = "WorktreeRemovalError";
  /** 次にできること。force は、中身を確かめてから --force、retry は、使っているものを閉じてからもう一度 */
  readonly next: "force" | "retry" | null;
  constructor(message: string, options: ErrorOptions & { next?: "force" | "retry" } = {}) {
    super(message, options);
    this.next = options.next ?? null;
  }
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

/**
 * 実体のパス。path そのものがリンクなら、先ではなくリンクのある場所を返す。まだない（もうない）パスは、あるところまでの親の
 * 実体のパスで決める
 */
export function canonical(path: string): string | null {
  const full = resolve(path);
  for (let head = isLink(full) ? dirname(full) : full; ; head = dirname(head)) {
    try {
      return join(realpathSync.native(head), relative(head, full));
    } catch {
      if (dirname(head) === head) return null;
    }
  }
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

/** 消すと失うもの（サブモジュールと、ignoreChanges でなければコミットしていない変更・管理外のファイル）があれば投げる */
function assertClean(root: string, registration: string, ignoreChanges: boolean): void {
  const modules = join(registration, "modules");
  const hasModules =
    lstatSync(modules, { throwIfNoEntry: false })?.isDirectory() === true &&
    readdirSync(modules).length > 0;
  if (hasModules || /^160000 /m.test(git(["ls-files", "--stage"], root))) {
    throw new WorktreeRemovalError("サブモジュールのある worktree は、確かめずには消しません", {
      next: "force",
    });
  }
  if (!ignoreChanges && git(["status", "--porcelain=v1"], root) !== "") {
    throw new WorktreeRemovalError(
      "コミットされていない変更か、git の管理外のファイルがあるので消しません",
      { next: "force" },
    );
  }
}

type RemovalOptions = {
  /** コミットされていない変更があっても消す */
  readonly force: boolean;
};

type Removal = {
  readonly root: string;
  readonly registration: string;
  readonly commonDir: string;
};

/** worktree とその登録。このリポジトリに登録がなければ null */
function findWorktree(repoDir: string, worktree: string): Removal | null {
  const commonDir = canonical(
    git(["rev-parse", "--path-format=absolute", "--git-common-dir"], repoDir).trim(),
  );
  const root = canonical(worktree);
  const registration = commonDir === null || root === null ? null : registrationOf(commonDir, root);
  return commonDir === null || root === null || registration === null
    ? null
    : { root, registration, commonDir };
}

/** このリポジトリに登録された worktree か。ディレクトリがもうなくてもよい */
export function isRegisteredWorktree(repoDir: string, worktree: string): boolean {
  try {
    return findWorktree(repoDir, worktree) !== null;
  } catch {
    return false;
  }
}

/** 途中まで消して、空のディレクトリだけが残ったもの */
export function isEmptyDir(path: string): boolean {
  return (
    lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true &&
    !isLink(path) &&
    readdirSync(path).length === 0
  );
}

/**
 * 消してよい worktree かを確かめる（何も変えない）。だめなら WorktreeRemovalError を投げる。
 * ignoreChanges は、コミットされていない変更を呼ぶ側が見たとき（サブモジュールは確かめる）
 */
export function assertRemovable(
  repoDir: string,
  worktree: string,
  options: RemovalOptions & { readonly ignoreChanges?: boolean },
): Removal {
  const path = resolve(worktree);
  const found = findWorktree(repoDir, path);
  if (found === null) {
    throw new WorktreeRemovalError(`このリポジトリの worktree ではないので消しません: ${path}`);
  }
  const { root, registration, commonDir } = found;
  const lock = lstatSync(join(registration, "locked"), { throwIfNoEntry: false });
  if (lock !== undefined) {
    const why = fileText(join(registration, "locked"));
    throw new WorktreeRemovalError(
      `ロックされた worktree なので消しません${why ? `（理由: ${why}）` : ""}: ${path}`,
    );
  }
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined && !isLink(path)) return found;
  if (stat?.isDirectory() !== true || isLink(path) || isInside(root, commonDir)) {
    throw new WorktreeRemovalError(`worktree のディレクトリではないので消しません: ${path}`);
  }
  if (isEmptyDir(root)) return found;
  // この実行が作って控えた worktree は、.git が壊されていても、どの登録のものか分かっている
  if (!pointsTo(root, registration) && guardedWorktreeOf(root)?.gitDir !== registration) {
    throw new WorktreeRemovalError(`worktree の .git が登録と合わないので消しません: ${path}`);
  }
  if (!options.force) assertClean(root, registration, options.ignoreChanges === true);
  return found;
}

/** worktree の中のものを消し、最後に .git とディレクトリを消す（途中で止まっても、どの登録のものかが残る） */
function removeRoot(root: string): void {
  if (lstatSync(root, { throwIfNoEntry: false }) === undefined) return;
  try {
    chmodSync(root, 0o700);
  } catch {
    // 変えられなくても、消せるかは次で決まる
  }
  for (const name of readdirSync(root)) if (name !== ".git") removeTree(join(root, name));
  removeTree(join(root, ".git"));
  removeTree(root);
}

/**
 * worktree を消す。repoDir は、同じリポジトリのチェックアウトか worktree。force でなければ、コミットされていない変更があると
 * 消さない。リポジトリの本体・登録のない場所・ロックした worktree は、force でも消さない。もうディレクトリがなければ登録だけを
 * 消す。途中で消せなくなっても登録は消し、残った場所を書いて投げる。keepForRetry なら、登録を残し、もう一度消せるようにする
 */
export function removeWorktree(
  repoDir: string,
  worktree: string,
  options: RemovalOptions & { readonly keepForRetry?: boolean },
): void {
  const { root, registration } = assertRemovable(repoDir, worktree, options);
  let failure: unknown = null;
  try {
    removeRoot(root);
  } catch (error) {
    failure = error;
  }
  if (failure === null || options.keepForRetry !== true) {
    try {
      removeTree(registration);
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure !== null) {
    throw new WorktreeRemovalError(
      `消し切れませんでした: ${failure instanceof Error ? failure.message : String(failure)}`,
      { cause: failure, ...(options.keepForRetry === true ? { next: "retry" } : {}) },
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
