/**
 * テストが止める・片付けるプロセスの記録と、止める前の守り（Issue #287）。
 *
 * テストのプロセスが結果を報告せずに終わると、node:test は「test failed」だけを出し、そのテストが何を止めたかは
 * 残らない。そこで、止める前の PID とコマンドラインと、片付けのコマンドの前後を、git の管理外の
 * `test-results/process-log/<テストのファイル名>-<PID>.jsonl` に同期で 1 行ずつ書く。プロセスが途中で終わっても、
 * 最後に書いた行まで残る。置き場所は `scripts/test-env.ts` が環境変数 `TEST_PROCESS_LOG` で渡し、
 * `npm test` の始めに `scripts/reset-process-log.ts` が古い記録を 1 回だけ消す。
 * 記録は原因を調べる補助なので、書けなくてもテストを落とさない。置き場所を作り直して 1 回だけ書き直し、それでも
 * 書けなければ標準エラーに 1 回だけ警告を出して続ける（Issue #300）。ファイルのプロセスが結果を出さずに終わったときは、`scripts/exit-reporter.ts`
 * がこの記録を終わり方と一緒にテストの出力に載せる。環境変数がなければ（`node --test` を直接動かした）書かない。
 *
 * PID の 0 は、Windows では自分自身、Linux・macOS ではプロセスグループの全体を指す。PID のファイルを中身が
 * 書かれる前に読むと `Number("")` が 0 になり、`process.kill(0, "SIGKILL")` がテストのプロセスを黙って終わらせる
 * （#287 の原因の見込み）。止める前に、正の整数で、自分でも親でもないことを確かめる。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describeProcess, processInfo } from "./left-process.ts";

/** 記録の置き場所を渡す環境変数 */
export const PROCESS_LOG_ENV = "TEST_PROCESS_LOG";

export type ProcessLog = {
  /** 記録のファイル。置き場所が渡されていなければ null（何も書かない） */
  readonly file: string | null;
  /** 1 行を同期で書き足す */
  write(event: string, fields?: Record<string, unknown>): void;
};

/** テストのファイル（`import.meta.url`）ごとの記録。ファイル名はテストのファイル名と、このプロセスの PID */
export function processLog(testUrl: string, env: NodeJS.ProcessEnv = process.env): ProcessLog {
  const dir = env[PROCESS_LOG_ENV];
  const file =
    dir === undefined || dir === ""
      ? null
      : join(dir, `${basename(fileURLToPath(testUrl))}-${process.pid}.jsonl`);
  let warned = false;
  const append = (target: string, text: string): void => {
    mkdirSync(dirname(target), { recursive: true });
    appendFileSync(target, text);
  };
  return {
    file,
    write(event, fields = {}) {
      if (file === null) return;
      const line = { time: new Date().toISOString(), testPid: process.pid, event, ...fields };
      const text = `${JSON.stringify(line)}\n`;
      try {
        append(file, text);
      } catch {
        // 置き場所を作ってから書くまでの間に消された（Issue #300）などは、作り直して 1 回だけ書き直す
        try {
          append(file, text);
        } catch (error) {
          if (!warned) {
            warned = true;
            process.stderr.write(
              `テストのプロセスの記録を書けませんでした（${file}）。テストは続けます: ${error instanceof Error ? error.message : String(error)}\n`,
            );
          }
        }
      }
    },
  };
}

/** PID のファイルを読む。正の整数が書き終わっていなければ null（作られた直後の空のファイルを含む） */
export function readPidFile(file: string): number | null {
  if (!existsSync(file)) return null;
  const text = readFileSync(file, "utf8").trim();
  if (!/^\d+$/.test(text)) return null;
  const pid = Number(text);
  return pid > 0 ? pid : null;
}

/** テストが止めてはいけない PID なら理由。止めてよければ null */
export function unsafePidReason(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) {
    return `PID ${pid} は正の整数ではありません（0 は Windows では自分自身、Linux・macOS ではプロセスグループの全体を指します）`;
  }
  if (pid === process.pid) return `PID ${pid} はこのテストのプロセスです`;
  if (pid === process.ppid) return `PID ${pid} はこのテストを動かしているプロセスです`;
  return null;
}

/**
 * テストが起動したプロセスを止める。止める前に守りを確かめ、PID とコマンドライン・親・開始時刻を記録に書く。
 * 止めてはいけない PID なら止めずに例外を投げる。もう終わっていれば（ESRCH）そう記録して返す
 */
export function killForTest(pid: number, why: string, log: ProcessLog): void {
  const reason = unsafePidReason(pid);
  if (reason !== null) {
    log.write("kill_refused", { pid, why, reason });
    throw new Error(`${why}: 止めません。${reason}`);
  }
  let described: string;
  try {
    described = describeProcess(pid, processInfo(pid));
  } catch (error) {
    described = `PID ${pid}: 読めない（${error instanceof Error ? error.message : String(error)}）`;
  }
  log.write("kill", { pid, why, process: described });
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    log.write("kill_failed", { pid, why, code });
    if (code !== "ESRCH") throw error;
  }
}
