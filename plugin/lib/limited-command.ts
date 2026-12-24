// 時間の上限を付けて、コマンドを shell で 1 つ動かす（Stop hook の check。docs/decisions.md「#410」）。
//
// spawnSync の timeout はシェルだけを止め、その子孫（テストの道具など）を残す。ここでは検証ゲート
// （packages/cli/src/gate.ts の executeCommand）と同じ順番で、子孫ごと止める：止める合図 → KILL_GRACE_MS の猶予 → 強制。
// Windows は猶予なしで taskkill /T /F。プラグインは npm の依存もビルドも持てないので、要る分だけをここに持つ。
// 止めきれなかったものは、作業役の claude が終わった後に、ランナーの後始末（leftover-processes.ts）が止める。

import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import type { Readable } from "node:stream";

/** 止める合図の後、強制的に止めるまでの猶予 */
export const KILL_GRACE_MS = 5_000;
const PROBE_TIMEOUT_MS = 10_000;
/** 出力の種類ごとに持っておく末尾の量（バイト）。使うのは末尾だけなので、長い出力をすべては持たない */
const OUTPUT_KEEP_BYTES = 1024 * 1024;

export type LimitedResult = {
  readonly exitCode: number | null;
  readonly signal: string | null;
  /** 時間の上限で止めた */
  readonly timedOut: boolean;
  /** 起動できなかったときのエラー */
  readonly spawnError: string | null;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
};

/** pid の子孫（POSIX だけ。Windows は taskkill /T がたどる）。読めなければ空 */
function descendantsOf(pid: number): number[] {
  const ps = spawnSync("ps", ["-A", "-o", "pid=", "-o", "ppid="], {
    cwd: tmpdir(),
    encoding: "utf8",
    timeout: PROBE_TIMEOUT_MS,
  });
  if (typeof ps.stdout !== "string") return [];
  const children = new Map<number, number[]>();
  for (const line of ps.stdout.split("\n")) {
    const [child, parent] = line.trim().split(/\s+/).map(Number);
    if (child === undefined || parent === undefined || Number.isNaN(parent)) continue;
    children.set(parent, [...(children.get(parent) ?? []), child]);
  }
  const found: number[] = [];
  const queue = [pid];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const child of children.get(next) ?? []) {
      if (found.includes(child)) continue;
      found.push(child);
      queue.push(child);
    }
  }
  return found;
}

function signalAll(pids: readonly number[], signal: "SIGTERM" | "SIGKILL"): void {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch {
      // すでに終わっている
    }
  }
}

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** 止める合図を受けた子孫が終わるのを KILL_GRACE_MS まで待ち、残ったものを強制的に止める */
async function finishDescendants(pids: readonly number[]): Promise<void> {
  const deadline = Date.now() + KILL_GRACE_MS;
  while (pids.some(isAlive) && Date.now() < deadline) {
    await new Promise((wait) => setTimeout(wait, 100));
  }
  signalAll(pids.filter(isAlive), "SIGKILL");
}

function killTree(
  child: ChildProcess,
  descendants: readonly number[],
  signal: "SIGTERM" | "SIGKILL",
) {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      windowsHide: true,
      timeout: PROBE_TIMEOUT_MS,
    });
    return;
  }
  // プロセスグループと、別のグループに移った子孫
  signalAll([-child.pid, ...descendants], signal);
}

/** ストリームの末尾だけを持つ */
function keepTail(stream: Readable): () => Buffer {
  let chunks: Buffer[] = [];
  let bytes = 0;
  stream.on("data", (chunk: Buffer) => {
    chunks.push(chunk);
    bytes += chunk.length;
    if (bytes > OUTPUT_KEEP_BYTES * 2) {
      const kept = Buffer.concat(chunks).subarray(-OUTPUT_KEEP_BYTES);
      chunks = [kept];
      bytes = kept.length;
    }
  });
  return () => Buffer.concat(chunks);
}

/** コマンドを shell で動かし、終わるか、時間の上限で子孫ごと止めるまで待つ */
export function runLimited(
  command: string,
  options: {
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly timeoutMs: number;
  },
): Promise<LimitedResult> {
  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd: options.cwd,
      env: options.env,
      shell: true,
      stdio: ["ignore", "pipe", "pipe"],
      // プロセスグループごと止めるため
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    const stdout = keepTail(child.stdout);
    const stderr = keepTail(child.stderr);
    let timedOut = false;
    let spawnError: string | null = null;
    /** 時間切れのときに止めた子孫。別のプロセスグループに移ったものも、ここから直接止める */
    let descendants: number[] = [];
    const timers: NodeJS.Timeout[] = [];
    let settled = false;
    const settle = (exitCode: number | null, signal: string | null): void => {
      if (settled) return;
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      resolve({
        exitCode,
        signal,
        timedOut,
        spawnError,
        stdout: stdout(),
        stderr: stderr(),
      });
    };
    timers.push(
      setTimeout(() => {
        timedOut = true;
        descendants =
          child.pid === undefined || process.platform === "win32" ? [] : descendantsOf(child.pid);
        killTree(child, descendants, "SIGTERM");
        timers.push(
          setTimeout(() => {
            killTree(child, descendants, "SIGKILL");
            // 親をたどれない子孫が出力のパイプを持ったままだと close が来ない。判定を返せるよう、待つのをやめる
            timers.push(
              setTimeout(() => {
                child.stdout.destroy();
                child.stderr.destroy();
                child.unref();
                settle(child.exitCode, child.signalCode);
              }, KILL_GRACE_MS),
            );
          }, KILL_GRACE_MS),
        );
      }, options.timeoutMs),
    );
    child.on("error", (error) => {
      spawnError = error.message;
      if (child.pid === undefined) settle(null, null);
    });
    child.on("close", (exitCode, signal) => {
      // シェルが終わっても、止める合図を無視した子孫が残っていることがある
      if (descendants.length === 0) settle(exitCode, signal);
      else void finishDescendants(descendants).then(() => settle(exitCode, signal));
    });
  });
}
