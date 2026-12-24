/**
 * 作業役の動いた worktree で、外の git を動かす前に、worktree の git の設定が作ったときのままかを確かめる
 * （docs/decisions.md「サンドボックスで書ける場所の絞り込み」）。
 *
 * worktree を作った直後に guardWorktree で控え、ランナーの git の入り口が worktreeGit を通す。変わっていれば
 * WorktreeChangedError を投げ、git を動かさない（呼ぶ側は人に回す）。サンドボックスが off でも、効かない OS でも効く。
 * 確かめはファイルを読むだけで、git を起動しない
 */
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isLink } from "./real-path.ts";

/** worktree の git の設定が、作ったときから変わっている */
export class WorktreeChangedError extends Error {
  override name = "WorktreeChangedError";
}

/** 控えた worktree */
export type GuardedWorktree = {
  /** worktree のルート（実体のパス） */
  readonly root: string;
  /** worktree ごとの git のディレクトリ（<共通>/worktrees/<名前>） */
  readonly gitDir: string;
  /** git の共通ディレクトリ */
  readonly commonDir: string;
  readonly files: Readonly<Record<GuardedFile, string>>;
};

/** 中身を控えるファイル。worktree の .git と、worktree ごとの git のディレクトリの中の 3 つ */
type GuardedFile = ".git" | (typeof GIT_DIR_FILES)[number];

/** worktree ごとの git のディレクトリの中の、git の読む場所と設定を決めるファイル */
export const GIT_DIR_FILES = ["commondir", "gitdir", "config.worktree"] as const;

/** 控えた worktree。実体のパスと、控えたときに渡されたパスの両方で引く */
const guarded = new Map<string, GuardedWorktree>();

const keyOf = (path: string): string =>
  process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);

function remember(worktree: string, found: GuardedWorktree): void {
  for (const path of [worktree, found.root]) guarded.set(keyOf(path), found);
}

/** path か、その上のディレクトリで控えたもの */
function lookUp(path: string): GuardedWorktree | null {
  for (let dir = resolve(path); ; dir = dirname(dir)) {
    const found = guarded.get(keyOf(dir));
    if (found !== undefined) return found;
    if (dirname(dir) === dir) return null;
  }
}

function realOrNull(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

function kindOf(path: string): "file" | "directory" | "link" | "other" | null {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) return null;
  if (isLink(path)) return "link";
  return stat.isFile() ? "file" : stat.isDirectory() ? "directory" : "other";
}

/** ふつうのファイルの中身。ないファイルは空（空のファイルは、ないのと同じに扱う）。リンクやディレクトリなら null */
function textOf(path: string): string | null {
  const kind = kindOf(path);
  if (kind === null) return "";
  return kind === "file" ? readFileSync(path, "utf8").trim() : null;
}

/** 控える。形が worktree のものでなければ null（ふつうのチェックアウトの .git のディレクトリなど） */
function readWorktree(worktree: string): GuardedWorktree | null {
  const root = realOrNull(worktree);
  if (root === null) return null;
  const pointer = textOf(join(root, ".git"));
  const target = pointer === null ? null : /^gitdir: (.+)$/.exec(pointer)?.[1];
  if (pointer === null || target === null || target === undefined) return null;
  const gitDir = realOrNull(isAbsolute(target) ? target : resolve(root, target));
  if (gitDir === null) return null;
  const [commondir, gitdir, config] = GIT_DIR_FILES.map((name) => textOf(join(gitDir, name)));
  if (!commondir || !gitdir || config === undefined || config === null) return null;
  const commonDir = realOrNull(isAbsolute(commondir) ? commondir : resolve(gitDir, commondir));
  if (commonDir === null || dirname(gitDir) !== join(commonDir, "worktrees")) return null;
  return {
    root,
    gitDir,
    commonDir,
    files: { ".git": pointer, commondir, gitdir, "config.worktree": config },
  };
}

/** worktree を作った直後に呼ぶ。ここからの worktreeGit が、この worktree の中の git を確かめる */
export function guardWorktree(worktree: string): void {
  const found = readWorktree(worktree);
  if (found === null) {
    throw new WorktreeChangedError(`worktree の git の設定を読めません: ${worktree}`);
  }
  remember(worktree, found);
}

/** パスを含む、控えた worktree。控えた後に別の場所を指すようになったパスでも、控えたものを返す */
export function guardedWorktreeOf(path: string): GuardedWorktree | null {
  if (guarded.size === 0) return null;
  const real = realOrNull(path);
  if (real === null) return null;
  return lookUp(path) ?? lookUp(real);
}

/** パスを含む worktree。控えていれば控えたもの、なければいまの形から読む（ふつうのチェックアウトなら null） */
export function worktreeOf(path: string): GuardedWorktree | null {
  const known = guardedWorktreeOf(path);
  if (known !== null) return known;
  for (let dir = realOrNull(path); dir !== null; dir = dirname(dir)) {
    if (kindOf(join(dir, ".git")) !== null) return readWorktree(dir);
    if (dirname(dir) === dir) return null;
  }
  return null;
}

/** 控えたときから変わっている所の説明。変わっていなければ null */
function changeOf(entry: GuardedWorktree, cwd: string): string | null {
  const where = (name: GuardedFile): string =>
    name === ".git" ? join(entry.root, name) : join(entry.gitDir, name);
  const real = realOrNull(cwd);
  if (isLink(entry.root) || realOrNull(entry.root) !== entry.root) return "worktree のディレクトリ";
  if (real !== null && !isWithin(entry.root, real)) return "コマンドを動かすディレクトリ";
  if (realOrNull(entry.gitDir) !== entry.gitDir) return "worktree ごとの git のディレクトリ";
  for (const name of [".git", ...GIT_DIR_FILES] as const) {
    if (textOf(where(name)) !== entry.files[name]) return name;
  }
  // git はここにふつうのファイルとディレクトリだけを作る
  for (const name of readdirSync(entry.gitDir)) {
    if (kindOf(join(entry.gitDir, name)) === "link") return name;
  }
  const branch = /^ref: (refs\/.+)$/.exec(textOf(join(entry.gitDir, "HEAD")) ?? "")?.[1];
  const logs = [
    join(entry.gitDir, "logs", "HEAD"),
    ...(branch === undefined ? [] : pathsDown(entry.commonDir, `logs/${branch}`)),
    ...(branch === undefined ? [] : pathsDown(entry.commonDir, branch)),
  ];
  if (logs.some((path) => kindOf(path) === "link")) return "ブランチの記録";
  // worktree のルートからコマンドのディレクトリまでの間に、ほかの git のディレクトリがないこと
  const below = relative(entry.root, real ?? entry.root);
  for (const dir of pathsDown(entry.root, below.split(sep).join("/"))) {
    if (kindOf(join(dir, ".git")) !== null) return "プロジェクトのディレクトリの .git";
    if (["HEAD", "objects", "refs"].every((name) => kindOf(join(dir, name)) !== null)) {
      return "プロジェクトのディレクトリの中の git のディレクトリ";
    }
  }
  return null;
}

function isWithin(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** base の下の path へたどる途中と終わりのパス（base は含まない） */
function pathsDown(base: string, path: string): string[] {
  const parts = path.split("/").filter((part) => part !== "");
  return parts.map((_, i) => join(base, ...parts.slice(0, i + 1)));
}

const changedMessage = (what: string): string =>
  `worktree の git の設定が、作ったときから変わっていました（${what}）。git を動かさずに止めました`;

/** 控えた worktree の中なら、設定が変わっていないかを確かめる。変わっていれば投げる */
export function assertWorktreeUnchanged(cwd: string): void {
  const entry = guardedWorktreeOf(cwd);
  if (entry === null) return;
  const change = changeOf(entry, cwd);
  if (change !== null) throw new WorktreeChangedError(changedMessage(change));
}

/**
 * git を動かすほかの処理（設定をコミットから読む readConfigAtRef など。plugin と写しを共有していて、ここを使えない）に、
 * worktree を渡してよいかを確かめてから、そのまま返す
 */
export function checkedCwd(cwd: string): string {
  assertWorktreeUnchanged(cwd);
  return cwd;
}

/** サブモジュールは、コミットの違いだけを見る */
const NO_SUBMODULES = [
  "-c",
  "submodule.recurse=false",
  "-c",
  "push.recurseSubmodules=no",
  "-c",
  "diff.ignoreSubmodules=dirty",
] as const;

/**
 * 外の git の引数を、起動してよいかを確かめてから返す。控えた worktree の中でなければ、そのまま返す。
 * 中なら、サブモジュールをコミットの違いだけで見る引数を足す（.gitmodules の ignore は設定より優先されるので、
 * status と diff には引数でも渡す）
 */
export function worktreeGit(args: readonly string[], cwd: string): string[] {
  if (guardedWorktreeOf(cwd) === null) return [...args];
  assertWorktreeUnchanged(cwd);
  let at = 0;
  while (args[at] === "-c") at += 2;
  const command = args[at];
  const flags = command === "status" || command === "diff" ? ["--ignore-submodules=dirty"] : [];
  return [
    ...NO_SUBMODULES,
    ...args.slice(0, at),
    ...(command === undefined ? [] : [command]),
    ...flags,
    ...args.slice(at + 1),
  ];
}

/**
 * 前の実行が残した worktree（`okloom clean`）を、git が登録した通りの形なら控えて true を返す。リポジトリの
 * 共通ディレクトリの worktrees/ の中から、この worktree を指すものを探して照らし合わせる
 */
export function guardLeftWorktree(worktree: string, repoCommonDir: string): boolean {
  const found = isLink(worktree) ? null : readWorktree(worktree);
  const common = realOrNull(repoCommonDir);
  if (found === null || found.commonDir !== common) return false;
  if (realOrNull(found.files.gitdir) !== join(found.root, ".git")) return false;
  // git は worktree を作るときに、リポジトリの config.worktree を写す
  const config = found.files["config.worktree"];
  if (config !== "" && config !== textOf(join(common, "config.worktree"))) return false;
  if (changeOf(found, found.root) !== null) return false;
  remember(worktree, found);
  return true;
}
