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
 *
 * PID は OS 全体で使い回される（手元の Windows では約 25 秒）。終わったプロセスの PID を後から止めると、ほかの
 * テストのファイルの git などを止める。Windows では、外から止められたプロセスは終了コード 1・シグナルなし・
 * 出力なしで終わるので、止められた側は理由の分からない失敗になる（Issue #301）。そこで、止める前に OS から
 * 読み直し、起動したときに控えた開始時刻か、コマンドラインの印が合うときだけ止める。
 *
 * 止まったかの確かめ（`waitStopped`・`remaining`）も、同じ見分け方をする（Issue #459）。別のプロセスが PID を
 * 使っていれば「止まった」と数え、本人か確かめられなければ「止まった」と数えない。
 */

import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { describeProcess, type ProcessInfo, processInfo } from "./left-process.ts";
import { pidAlive } from "./wait.ts";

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
 * 止めるプロセスが、テストが起動したものと同じかを見分ける材料。動いているうちに `processInfo` で読んだ
 * 開始時刻か、コマンドラインに入れた印のどちらか
 */
export type ExpectedProcess = { readonly started: string } | { readonly marker: string };

/** 読んだプロセスが、控えたものと同じか */
export function isExpectedProcess(info: ProcessInfo, expected: ExpectedProcess): boolean {
  return "started" in expected
    ? info.started === expected.started
    : info.command.includes(expected.marker);
}

/**
 * テストが起動したプロセスを止める。止める前に守りを確かめ、OS から読み直して控えたものと同じときだけ、
 * PID とコマンドライン・親・開始時刻を記録に書いてから止める。止めてはいけない PID なら止めずに例外を投げる。
 * もう終わっていれば（`kill_gone`）、PID が別のプロセスに使い回されていれば（`kill_skipped`）止めずに記録して返す
 */
export function killForTest(
  pid: number,
  why: string,
  log: ProcessLog,
  expected: ExpectedProcess,
): void {
  const reason = unsafePidReason(pid);
  if (reason !== null) {
    log.write("kill_refused", { pid, why, reason });
    throw new Error(`${why}: 止めません。${reason}`);
  }
  let info: ProcessInfo | null;
  try {
    info = processInfo(pid);
  } catch (error) {
    // 本人か確かめられないものは止めない
    log.write("kill_skipped", {
      pid,
      why,
      expected,
      reason: `読めない（${error instanceof Error ? error.message : String(error)}）`,
    });
    return;
  }
  if (info === null) {
    log.write("kill_gone", { pid, why });
    return;
  }
  const described = describeProcess(pid, info);
  if (!isExpectedProcess(info, expected)) {
    log.write("kill_skipped", { pid, why, expected, process: described });
    return;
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

/** 止まったかを確かめるプロセス */
export type StopTarget = {
  readonly pid: number;
  /**
   * 本人かを見分ける材料。印を入れられるものは印を使う。Linux と macOS の開始時刻は秒の単位で、読むたびに
   * ずれることがある
   */
  readonly expected: ExpectedProcess;
  /** 失敗の文で見分けるための名前 */
  readonly label?: string;
};

const nameOf = (target: StopTarget): string =>
  target.label === undefined ? "" : `${target.label} `;

/** 確かめられない PID（0・NaN・自分など）を「止まった」にしない */
function assertCheckable(target: StopTarget): void {
  const reason = unsafePidReason(target.pid);
  if (reason !== null) throw new Error(`${nameOf(target)}止まったかを確かめられません。${reason}`);
}

/**
 * まだ残っていれば、失敗の文に載せる説明（コマンドライン・親・開始時刻）。止まっていれば null。PID がなければ OS の
 * 一覧を読まない。別のプロセスが PID を使っていれば止まったと数え、本人か確かめられなければ残っていると数える
 */
export function remaining(
  target: StopTarget,
  read: (pid: number) => ProcessInfo | null = processInfo,
): string | null {
  const { pid, expected } = target;
  const name = nameOf(target);
  assertCheckable(target);
  if (!pidAlive(pid)) return null;
  let info: ProcessInfo | null;
  try {
    info = read(pid);
  } catch (error) {
    return `${name}PID ${pid}: 本人か確かめられない（${error instanceof Error ? error.message : String(error)}）`;
  }
  if (info === null) return null;
  const described = `${name}${describeProcess(pid, info)}`;
  if ("marker" in expected && info.command === "") return `${described}（本人か確かめられない）`;
  return isExpectedProcess(info, expected) ? described : null;
}

/** 上限を過ぎたので一覧を読まないものの説明。PID がなければ null。last は前に読んだときの説明 */
function unread(target: StopTarget, last: string | null): string | null {
  if (!pidAlive(target.pid)) return null;
  const before = last === null ? "" : `。前に読んだとき: ${last}`;
  return `${nameOf(target)}PID ${target.pid}: PID が残っている（上限を過ぎたので読んでいない）${before}`;
}

const POLL_MS = 20;
/** PID だけを見て待つ長さ。止まる途中のものを毎回 OS の一覧で読まないためのもので、合否には効かない */
const LOOK_EVERY_MS = 1_000;

/**
 * プロセスがどれも止まるまで待つ。limitMs（安全の上限）を過ぎたら、残ったものの説明を付けて落とす。
 * 一覧の読み取りは重い（Windows では 1 回に 1 秒近い）ので、しばらく PID が残っているときだけ読む。読み取りが
 * 答えないときに上限を何度も超えないよう、上限を過ぎた後に読むのは 1 件だけにする
 */
export async function waitStopped(
  what: string,
  targets: readonly StopTarget[],
  limitMs = 60_000,
  read?: (pid: number) => ProcessInfo | null,
): Promise<void> {
  // 上限を過ぎると読まずに決めるものがあるので、始めに全件を見る
  for (const target of targets) assertCheckable(target);
  const deadline = Date.now() + limitMs;
  let left: readonly { readonly target: StopTarget; readonly detail: string | null }[] =
    targets.map((target) => ({ target, detail: null }));
  for (;;) {
    const lookAt = Math.min(deadline, Date.now() + LOOK_EVERY_MS);
    while (Date.now() < lookAt && left.some(({ target }) => pidAlive(target.pid))) {
      await sleep(POLL_MS);
    }
    const found = left.flatMap(({ target, detail: last }, index) => {
      const late = index > 0 && Date.now() >= deadline;
      const detail = late ? unread(target, last) : remaining(target, read);
      return detail === null ? [] : [{ target, detail }];
    });
    if (found.length === 0) return;
    assert.ok(
      Date.now() < deadline,
      `${what}が止まるのを待ちきれませんでした\n${found.map((item) => item.detail).join("\n")}`,
    );
    left = found;
  }
}
