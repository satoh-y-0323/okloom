/**
 * ランナーが、決めた場所（作業役やプロジェクトのコマンドが動いた worktree・実行記録の置き場所）の中のファイルを書く・写す・
 * 用意する入り口（docs/decisions.md「#439」）。
 *
 * - 決めた場所と、そこから書く先までの途中にリンク（Windows のジャンクションも）があれば、何も書かずに UnsafePathError を投げる
 * - 同じディレクトリに一時ファイルを新しく作り、rename で置き換える。書く先がリンクや、別の名前でも見えるファイルなら、
 *   先の中身に触れずに置き換わる。途中で止まっても、前の中身か新しい中身のどちらかが残る
 *
 * 通さない書き込みは、理由を scripts/file-write-calls.test.ts の一覧に書く。
 */
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  constants,
  copyFileSync,
  createWriteStream,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  type WriteStream,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isLink, isPlainFileInside } from "./real-path.ts";

/** 決めた場所の外に出うるので、書かずに止めた。文は利用者に見せる */
export class UnsafePathError extends Error {
  override name = "UnsafePathError";
}

/** 利用者が指した場所の実体。そこへ行くまでの置き方（リンク）は、利用者の決めたものに従う。まだなければそのまま返す */
export function realRoot(path: string): string {
  return lstatSync(path, { throwIfNoEntry: false }) === undefined
    ? resolve(path)
    : realpathSync.native(path);
}

/** root から path までの、途中のディレクトリと最後の名前。root の外か root そのものなら投げる */
function partsInside(root: string, path: string): string[] {
  const rel = relative(root, resolve(root, path));
  const parts = rel.split(sep);
  if (rel === "" || parts[0] === ".." || isAbsolute(rel)) {
    throw new UnsafePathError(`決めた場所の外なので書きません: ${path}`);
  }
  return parts;
}

/** dir がふつうのディレクトリであることを確かめる。なければ作る */
function ensureDir(dir: string, shown: string, recursive: boolean): void {
  const refuse = (what: string): never => {
    throw new UnsafePathError(
      `${shown} が${what}なので、先に書かずに止めました。ふつうのディレクトリに戻してください`,
    );
  };
  if (isLink(dir)) refuse("リンク");
  if (lstatSync(dir, { throwIfNoEntry: false }) === undefined) {
    try {
      mkdirSync(dir, { recursive });
    } catch (error) {
      // 並んで動く処理が先に作った
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (isLink(dir)) refuse("リンク");
  }
  if (lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() !== true)
    refuse("ディレクトリではないもの");
}

function ensureDirs(root: string, parts: readonly string[]): string {
  // 決めた場所より上は、利用者の決めた置き方（リンクもありうる）に従う
  ensureDir(root, root, true);
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    ensureDir(current, relative(root, current).replaceAll("\\", "/"), false);
  }
  return current;
}

/**
 * コマンドの出力を書き足していくログを、新しいファイルとして開く。前からあるもの（リンクなら、リンクだけ）は消す。
 * ログの置き場所は、先に作ってあること
 */
export function openLog(path: string): WriteStream {
  const target = join(
    makeDirInside(dirname(dirname(path)), basename(dirname(path))),
    basename(path),
  );
  rmSync(target, { recursive: true, force: true, maxRetries: 3 });
  return createWriteStream(target, { fd: openSync(target, "wx") });
}

/** root の中のディレクトリを、途中も含めて作る。もうあればそのまま使う。path は root からの相対パスか絶対パス。絶対パスを返す */
export function makeDirInside(root: string, path: string): string {
  const base = resolve(root);
  return ensureDirs(base, partsInside(base, path));
}

/** root の中に、空のディレクトリを用意する。前からあるものは消す（リンクなら、リンクだけを外す） */
export function freshDirInside(root: string, path: string): string {
  const base = resolve(root);
  const parts = partsInside(base, path);
  const dir = join(ensureDirs(base, parts.slice(0, -1)), parts.at(-1) as string);
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  mkdirSync(dir);
  return dir;
}

/**
 * 同じディレクトリに一時ファイルを作り、書く先を置き換える。record は、Windows でほかのプログラムが開いたままで置き換え
 * られないときに、中身を直接書いてよいか（writeRecord だけ）
 */
function replaceInside(
  root: string,
  path: string,
  create: (temporary: string) => void,
  record = false,
): string {
  const base = resolve(root);
  const parts = partsInside(base, path);
  const dir = ensureDirs(base, parts.slice(0, -1));
  const target = join(dir, parts.at(-1) as string);
  const temporary = join(dir, `.okloom-${randomBytes(8).toString("hex")}.tmp`);
  try {
    create(temporary);
    // 前からあるふつうのファイルの、実行できる印などを引き継ぐ
    const before = lstatSync(target, { throwIfNoEntry: false });
    if (process.platform !== "win32" && before?.isFile() === true)
      chmodSync(temporary, before.mode & 0o777);
    // Windows の rename は、ディレクトリへのリンクを置き換えられない
    if (process.platform === "win32" && isLink(target))
      rmSync(target, { recursive: true, force: true });
    if (!renameOver(temporary, target)) {
      if (!record || !isPlainFileInside(base, target)) {
        throw new UnsafePathError(
          `${target} をほかのプログラムが開いているので、書かずに止めました。閉じてからもう一度動かしてください`,
        );
      }
      copyFileSync(temporary, target);
    }
  } finally {
    rmSync(temporary, { force: true });
  }
  return target;
}

const RENAME_ATTEMPTS = 200;
const RENAME_WAIT_MS = 10;

/**
 * from を to に置き換える。Windows では、ほかのプログラムが to を開いている間は断られるので、回数を決めてやり直す。
 * それでも開いたままなら false を返す
 */
function renameOver(from: string, to: string): boolean {
  for (let attempt = 1; ; attempt += 1) {
    try {
      renameSync(from, to);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(code)) throw error;
      const stat = lstatSync(to, { throwIfNoEntry: false });
      if (stat !== undefined && !stat.isFile()) throw error;
      if (attempt === RENAME_ATTEMPTS) return false;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_WAIT_MS);
    }
  }
}

/** root の中の path に data を書く。path は root からの相対パスか絶対パス。書いた場所の絶対パスを返す */
export function writeInside(root: string, path: string, data: string | Uint8Array): string {
  return replaceInside(root, path, (temporary) =>
    writeFileSync(temporary, data, { flag: "wx", flush: true }),
  );
}

/** JSON を、字下げと最後の改行を付けて書く */
export function writeJsonInside(root: string, path: string, value: unknown): string {
  return writeInside(root, path, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * ランナーの実行記録（作業役の worktree の外の、ランナーだけが書く場所）を書く。writeInside と同じだが、Windows で
 * 利用者が記録を開いて見ているだけで実行を落とさないように、置き換えられなければ中身を直接書く
 */
export function writeRecord(root: string, path: string, data: string | Uint8Array): string {
  return replaceInside(
    root,
    path,
    (temporary) => writeFileSync(temporary, data, { flag: "wx", flush: true }),
    true,
  );
}

/** 実行記録の JSON を、字下げと最後の改行を付けて書く */
export function writeJsonRecord(root: string, path: string, value: unknown): string {
  return writeRecord(root, path, `${JSON.stringify(value, null, 2)}\n`);
}

/** ふつうのファイル from を、root の中の path に写す。from がリンクなら、先を写さずに投げる */
export function copyInside(root: string, path: string, from: string): string {
  if (isLink(from) || lstatSync(from, { throwIfNoEntry: false })?.isFile() !== true) {
    throw new UnsafePathError(`ふつうのファイルではないので写しません: ${from}`);
  }
  return replaceInside(root, path, (temporary) =>
    copyFileSync(from, temporary, constants.COPYFILE_EXCL),
  );
}
