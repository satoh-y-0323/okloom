/**
 * 偽の gh・偽の glab の状態のファイルの読み書きを、同時に動く複数のプロセスのあいだで 1 つずつにするロック。
 * 状態の隣のディレクトリ（`<状態>.lock`）を作れたプロセスだけが読み書きする。
 *
 * 放すのは 1 回だけ。本体が終われば `finally` で放し、本体の中の `process.exit` で終わるときだけ exit の
 * ときに放す。放した後に exit でもう一度消すと、そのあいだにほかのプロセスが取ったロックを消してしまい
 * （Windows では消すのが EPERM で拒まれて終了コード 1 になり、ほかでは黙って排他が崩れる）、#286 の
 * 落ち方になった（docs/decisions.md「#286」）。
 *
 * 消すのが Windows で一時的に拒まれたら（ほかのプロセスが同じ名前を開いている・ウイルス対策の検査）、
 * 決めた回数だけ消し直す。それでも消せなければ、エラー出力に書いて本体の終了コードのまま終わる
 * （残った印は、ほかのプロセスが待ちの上限で「状態の印が消えません」と名前を挙げて止まる）。
 *
 * npm の依存を持たず、ビルドもしない。公開する tarball には入れない。
 */
import { mkdirSync, rmdirSync } from "node:fs";

/** ロックの操作。テストで失敗を模すために差し替える */
export type StateLockFs = {
  readonly mkdir: (path: string) => void;
  readonly rmdir: (path: string) => void;
};

const realFs: StateLockFs = {
  mkdir: (path) => mkdirSync(path),
  rmdir: (path) => rmdirSync(path),
};

/** 消すのを一時的に拒まれたとみなすエラー（Windows で開かれている・消している途中） */
const TRANSIENT_REMOVE_ERRORS = new Set(["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"]);

/** 消し直す回数の上限 */
export const REMOVE_ATTEMPTS = 20;

/** 取れなかったときに待つ上限。止まったときに抜け出すための安全の上限 */
const ACQUIRE_LIMIT_MS = 30_000;

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * ロックのディレクトリを消す。消えた（無い）か、拒まれ続けて上限の回数に達するまで消し直す。
 * 消せたら null、消せなければ最後のエラー
 */
export function removeLock(lock: string, fs: StateLockFs = realFs): Error | null {
  let last: Error | null = null;
  for (let attempt = 1; attempt <= REMOVE_ATTEMPTS; attempt++) {
    try {
      fs.rmdir(lock);
      return null;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (code === "ENOENT") return null;
      last = error as Error;
      if (!TRANSIENT_REMOVE_ERRORS.has(code)) return last;
      pause(10 * attempt);
    }
  }
  return last;
}

/**
 * ロックを取って body を動かし、放す。取れなければ待ち、上限を過ぎたら onTimeout を呼ぶ
 * （偽の gh・偽の glab は失敗の終了コードで終わる）
 */
export function withStateLock(
  lock: string,
  body: () => void,
  onTimeout: (message: string) => never,
  fs: StateLockFs = realFs,
): void {
  const started = Date.now();
  for (;;) {
    try {
      fs.mkdir(lock);
      break;
    } catch {
      if (Date.now() - started > ACQUIRE_LIMIT_MS) onTimeout(`状態の印が消えません: ${lock}`);
      pause(20);
    }
  }
  let held = true;
  const release = (): void => {
    if (!held) return;
    held = false;
    process.off("exit", release);
    const error = removeLock(lock, fs);
    if (error !== null) {
      process.stderr.write(`fake: 状態の印を消せませんでした: ${lock}: ${error.message}\n`);
    }
  };
  // 本体の中の process.exit は finally を通らないので、そのときだけ exit で放す
  process.on("exit", release);
  try {
    body();
  } finally {
    release();
  }
}
