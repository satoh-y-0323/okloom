/**
 * ランナーが、決めた場所（作業役やプロジェクトのコマンドが動いた worktree・実行記録の置き場所）の中のファイルを書く・写す・
 * 用意する入り口（docs/decisions.md「#439」）。
 *
 * - 決めた場所と、そこから書く先までの途中にリンク（Windows のジャンクションも）があれば、何も書かずに UnsafePathError を投げる
 * - 書いた後にも、途中のディレクトリが確かめたときのものかを見て、違えば書いたものを消して投げる
 * - 同じディレクトリに一時ファイルを新しく作り、rename で置き換える。書く先がリンクや、別の名前でも見えるファイルなら、
 *   先の中身に触れずに置き換わる。途中で止まっても、前の中身か新しい中身のどちらかが残る
 *
 * 通さない書き込みは、理由を scripts/file-write-calls.test.ts の一覧に書く。
 */
import { randomBytes } from "node:crypto";
import {
  type BigIntStats,
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  createWriteStream,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  type WriteStream,
  writeFileSync,
  writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isLink, isPlainFileInside } from "./real-path.ts";

/** 決めた場所の外に出うるので、書かずに止めた。文は利用者に見せる */
export class UnsafePathError extends Error {
  override name = "UnsafePathError";
}

/** コマンドの出力のログを書けなかった（ディスクがいっぱいなど）。文は公開されることがあるので、手元のパスを書かない */
export class LogWriteError extends Error {
  override name = "LogWriteError";
  constructor(
    path: string,
    cause: unknown,
    note: string | null = null,
    what = "コマンドの出力のログ",
  ) {
    const { code, message } = cause as NodeJS.ErrnoException;
    super(
      `${what}（${basename(path)}）を書けませんでした（${code ?? message}）${note === null ? "" : `。${note}`}。ディスクの空きと、実行記録の置き場所に書けるかを確かめてください`,
      { cause },
    );
  }
}

/** ディスクの側の理由で書けないときのエラー。権限などほかの理由は、書く側の不具合かもしれないので含めない */
const DISK_ERRORS: readonly string[] = ["ENOSPC", "EDQUOT", "EROFS", "EIO"];

/**
 * 記録を書けない環境の失敗なら、手元のパスを含まない文のエラーにして返す。ほかの失敗なら null。ディスクがいっぱいだと、
 * ログのほか、どの記録の書き込みも失敗しうる（docs/decisions.md「#461」）
 */
export function logWriteErrorOf(error: unknown): LogWriteError | null {
  if (error instanceof LogWriteError) return error;
  if (!(error instanceof Error)) return null;
  const { code, path } = error as NodeJS.ErrnoException;
  if (code === undefined || !DISK_ERRORS.includes(code)) return null;
  return new LogWriteError(path ?? "実行記録の置き場所", error, null, "記録");
}

/**
 * 印（ロック）のファイルを、排他で新しく作る。前からあれば、openSync の EEXIST をそのまま投げる。中身を書き切れなければ、持ち主を
 * 読めない印と開いたままの口を残さず、もとの理由の LogWriteError を投げる（docs/decisions.md「#461」）
 */
export function createLockFile(path: string, content: string): void {
  const fd = openSync(path, "wx");
  let open = true;
  try {
    const written = writeSync(fd, content);
    const size = Buffer.byteLength(content);
    if (written !== size) throw new Error(`${size} バイトのうち ${written} バイトだけ書けた`);
    open = false;
    closeSync(fd);
  } catch (error) {
    try {
      if (open) closeSync(fd);
    } catch {
      // もとの理由を伝える
    }
    try {
      unlinkSync(path);
    } catch {
      // 同じ
    }
    throw new LogWriteError(path, error, null, "順番の印");
  }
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

/** 書く先のディレクトリ。check は、途中のどれかが確かめたときのものでなくなっていれば投げる */
type Place = { readonly dir: string; readonly real: string; check(): void };

const identityOf = (path: string): BigIntStats | undefined =>
  lstatSync(path, { bigint: true, throwIfNoEntry: false });
const isSame = (a: BigIntStats | undefined, b: BigIntStats | undefined): boolean =>
  a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino;

/** root から parts までのディレクトリを用意し、どのディレクトリだったかを控える */
function placeInside(root: string, parts: readonly string[]): Place {
  const dir = ensureDirs(root, parts);
  const steps = [root, ...parts.map((_, i) => join(root, ...parts.slice(0, i + 1)))].map(
    (path) => ({ path, before: identityOf(path) }),
  );
  const check = (): void => {
    for (const { path, before } of steps) {
      const now = identityOf(path);
      if (now?.isDirectory() !== true || !isSame(before, now)) {
        throw new UnsafePathError(`${path} が、書いている間に別のものに替わったので止めました`);
      }
    }
  };
  let real = dir;
  try {
    real = realpathSync.native(dir);
  } catch {
    // なくなっていれば、次の check が止める
  }
  check();
  return { dir, real, check };
}

/**
 * コマンドの出力を書き足していくログを、新しいファイルとして開く。前からあるもの（リンクなら、リンクだけ）は消す。
 * ログの置き場所は、先に作ってあること。開けなければ LogWriteError を投げる。書けなくなっても例外にはせず、ストリームの
 * errored に残す。終わりに必ず closeLog で確かめる（docs/decisions.md「#461」）
 */
export function openLog(path: string): WriteStream {
  const place = placeInside(resolve(dirname(dirname(path))), [basename(dirname(path))]);
  const target = join(place.dir, basename(path));
  let fd: number;
  try {
    rmSync(target, { recursive: true, force: true, maxRetries: 3 });
    fd = openSync(target, "wx");
  } catch (error) {
    throw new LogWriteError(path, error);
  }
  try {
    place.check();
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  const log = createWriteStream(target, { fd });
  // 受けないと、書き込みの失敗 1 回で okloom ごと終わる
  log.on("error", () => {});
  return log;
}

/** openLog(path) のログを書き終えて閉じる。途中か、ここで書けなければ LogWriteError を投げる。note は、その文に添えること */
export async function closeLog(
  log: WriteStream,
  path: string,
  note: string | null = null,
): Promise<void> {
  if (!log.closed) {
    await new Promise<void>((done) => {
      log.once("close", () => done());
      log.end();
    });
  }
  if (log.errored !== null) throw new LogWriteError(path, log.errored, note);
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
  const place = placeInside(base, parts.slice(0, -1));
  const dir = join(place.dir, parts.at(-1) as string);
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  mkdirSync(dir);
  place.check();
  return dir;
}

/**
 * root の中の、前からあるふつうのファイルに書き足す。利用者が開いて見ていてもよく、途中で止まっても前の中身は残る。まだないか、
 * リンクか、別の名前でも見えるファイルなら、何もせずに false を返す
 */
export function appendInside(root: string, path: string, data: string): boolean {
  const base = resolve(root);
  const parts = partsInside(base, path);
  const place = placeInside(base, parts.slice(0, -1));
  const target = join(place.dir, parts.at(-1) as string);
  const before = identityOf(target);
  if (before?.isFile() !== true || before.nlink !== 1n) return false;
  const { O_WRONLY, O_APPEND, O_NOFOLLOW = 0 } = constants;
  const fd = openSync(target, O_WRONLY | O_APPEND | O_NOFOLLOW);
  try {
    place.check();
    if (!isSame(before, fstatSync(fd, { bigint: true }))) {
      throw new UnsafePathError(`${target} が、書いている間に別のものに替わったので止めました`);
    }
    writeFileSync(fd, data);
  } finally {
    closeSync(fd);
  }
  return true;
}

/** root の中の path を、先が target のリンクに置き換える。元からあったリンクを戻すときに使う */
export function linkInside(
  root: string,
  path: string,
  target: string,
  type: "file" | "dir" | "junction",
): void {
  const base = resolve(root);
  const parts = partsInside(base, path);
  const place = placeInside(base, parts.slice(0, -1));
  const link = join(place.dir, parts.at(-1) as string);
  rmSync(link, { recursive: isLink(link), force: true });
  symlinkSync(target, link, type);
  place.check();
}

/** root の中のファイルを消す（リンクなら、リンクだけ）。なければ何もしない。途中にリンクがあれば、消さずに投げる */
export function removeInside(root: string, path: string): void {
  const base = resolve(root);
  const parts = partsInside(base, path);
  let current = base;
  for (const part of ["", ...parts.slice(0, -1)]) {
    current = join(current, part);
    if (isLink(current)) {
      throw new UnsafePathError(`${current} がリンクなので、先のファイルを消さずに止めました`);
    }
    if (identityOf(current) === undefined) return;
  }
  const target = join(current, parts.at(-1) as string);
  // Windows では、ディレクトリへのリンクは recursive でないと消せない（先の中身は消さない）
  rmSync(target, { recursive: isLink(target), force: true });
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
  const place = placeInside(base, parts.slice(0, -1));
  const target = join(place.dir, parts.at(-1) as string);
  const temporary = join(place.dir, `.okloom-${randomBytes(8).toString("hex")}.tmp`);
  let created: BigIntStats | undefined;
  try {
    create(temporary);
    created = identityOf(temporary);
    place.check();
    if (created?.isFile() !== true) {
      throw new UnsafePathError(`${place.dir} が、書いている間に別のものに替わったので止めました`);
    }
    // 前からあるふつうのファイルの、実行できる印などを引き継ぐ
    const before = lstatSync(target, { throwIfNoEntry: false });
    if (process.platform !== "win32" && before?.isFile() === true)
      chmodSync(temporary, before.mode & 0o777);
    // Windows の rename は、ディレクトリへのリンクを置き換えられない
    if (process.platform === "win32" && isLink(target))
      rmSync(target, { recursive: true, force: true });
    const placed = record
      ? renameOver(temporary, target, RECORD_RENAME_ATTEMPTS) ||
        overwriteRecord(base, temporary, target)
      : renameOver(temporary, target, RENAME_ATTEMPTS);
    if (!placed) {
      throw new UnsafePathError(
        `${target} をほかのプログラムが開いているので、書かずに止めました。閉じてからもう一度動かしてください`,
      );
    }
    place.check();
  } catch (error) {
    discardMisplaced(place, basename(temporary), basename(target), created);
    throw error;
  } finally {
    rmSync(temporary, { force: true });
  }
  return target;
}

/** 書いている間に場所が替わって、別の場所にできた一時ファイルと、置き換えたファイルを消す。決めた場所のものは残す */
function discardMisplaced(
  place: Place,
  temporary: string,
  target: string,
  created: BigIntStats | undefined,
): void {
  rmSync(join(place.real, temporary), { force: true });
  let now: string;
  try {
    now = realpathSync.native(place.dir);
  } catch {
    return;
  }
  rmSync(join(now, temporary), { force: true });
  if (now !== place.real && isSame(created, identityOf(join(now, target))))
    rmSync(join(now, target), { force: true });
}

const RENAME_ATTEMPTS = 200;
/** 直接書いてよい実行記録では、並んで動くほかの処理を待たせないよう、この回数で直接書くほうに切り替える */
const RECORD_RENAME_ATTEMPTS = 5;
const RENAME_WAIT_MS = 10;

/**
 * from を to に置き換える。Windows では、ほかのプログラムが to を開いている間は断られるので、回数を決めてやり直す。
 * それでも開いたままなら false を返す
 */
function renameOver(from: string, to: string, attempts: number): boolean {
  for (let attempt = 1; ; attempt += 1) {
    try {
      renameSync(from, to);
      return true;
    } catch (error) {
      if (!isHeldOpen(error)) throw error;
      const stat = lstatSync(to, { throwIfNoEntry: false });
      if (stat !== undefined && !stat.isFile()) throw error;
      if (attempt === attempts) return false;
      waitForRename();
    }
  }
}

/** Windows で、ほかのプログラムが開いているので断られたか */
function isHeldOpen(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code ?? "";
  return process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(code);
}

function waitForRename(): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_WAIT_MS);
}

/**
 * 置き換えられなかった実行記録に、中身を直接書く。相手が書き込みも許していなければ、間を空けて、置き換えと直接の書き込みを
 * くり返す。別の名前でも見えるファイルか、上限まで開いたままなら false を返す
 */
function overwriteRecord(base: string, temporary: string, target: string): boolean {
  for (let attempt = RECORD_RENAME_ATTEMPTS; isPlainFileInside(base, target); attempt += 1) {
    try {
      copyFileSync(temporary, target);
      return true;
    } catch (error) {
      if (!isHeldOpen(error)) throw error;
    }
    if (attempt >= RENAME_ATTEMPTS) return false;
    waitForRename();
    if (renameOver(temporary, target, 1)) return true;
  }
  return false;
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
