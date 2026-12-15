/**
 * 長く動く処理（いまは `okloom eval`）が、まだ動いているか途中で止まったかを、後から別のプロセス（`okloom clean`）が
 * 見分けるための印（docs/decisions.md「M4 #148」）。監査ログのロック（audit.ts）も、持ち主が止まったかをこの印で見分ける。
 *
 * 処理は始めに、自分の置き場所に `process.json`（PID・ホスト名・開始時刻）を書く。見分けるときは、
 * 開始がいまの OS の起動より前なら止まった（再起動で消えた）、同じホストで PID のプロセスがなければ止まった、
 * あれば動いているとみなす。ホスト名が違う（置き場所を別の機械と分け合っている）か、印がない・読めないときは
 * 分からない。PID が別のプロセスに使い回されていると「動いている」になるが、それは消さない側の誤りなので許す。
 * OS の起動時刻は `os.uptime()`、PID の確かめは `process.kill(pid, 0)` で、どちらも Windows・Linux・macOS で動く。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { hostname, uptime } from "node:os";
import { join } from "node:path";

export const PROCESS_FILE = "process.json";
export const PROCESS_MARK_VERSION = 1;

/** process.json の中身 */
export type ProcessMark = {
  readonly version: typeof PROCESS_MARK_VERSION;
  readonly pid: number;
  readonly hostname: string;
  /** ISO 8601 */
  readonly startedAt: string;
};

export type Liveness = {
  readonly state: "alive" | "stopped" | "unknown";
  /** 人に見せる理由 */
  readonly reason: string;
};

/** 開始時刻と OS の起動時刻の比べで、時計のずれと uptime の丸めを見込む幅 */
export const BOOT_MARGIN_MS = 60_000;

/** いまのプロセスの印 */
export function currentProcessMark(startedAt: Date = new Date()): ProcessMark {
  return {
    version: PROCESS_MARK_VERSION,
    pid: process.pid,
    hostname: hostname(),
    startedAt: startedAt.toISOString(),
  };
}

/** dir に、いまのプロセスの印を書く */
export function writeProcessMark(dir: string, startedAt: Date = new Date()): void {
  writeFileSync(
    join(dir, PROCESS_FILE),
    `${JSON.stringify(currentProcessMark(startedAt), null, 2)}\n`,
  );
}

/** dir の印を読む。ない・読めない・形が違えば null */
export function readProcessMark(dir: string): ProcessMark | null {
  const file = join(dir, PROCESS_FILE);
  if (!existsSync(file)) return null;
  return parseProcessMark(readFileSync(file, "utf8"));
}

/** 印の文を読む。JSON でない・形が違えば null（書きかけの空のファイルも null） */
export function parseProcessMark(text: string): ProcessMark | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (
    v.version !== PROCESS_MARK_VERSION ||
    typeof v.pid !== "number" ||
    !Number.isInteger(v.pid) ||
    v.pid <= 0 ||
    typeof v.hostname !== "string" ||
    typeof v.startedAt !== "string" ||
    Number.isNaN(Date.parse(v.startedAt))
  ) {
    return null;
  }
  return {
    version: PROCESS_MARK_VERSION,
    pid: v.pid,
    hostname: v.hostname,
    startedAt: v.startedAt,
  };
}

/** PID のプロセスがいまあるか。権限がなくて確かめられない（EPERM）ときは、あるとみなす */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** 見分けるのに使う、いまの機械の様子 */
export type HostState = {
  readonly hostname: string;
  /** OS が起動した時刻（ミリ秒） */
  readonly bootedAtMs: number;
  readonly isAlive: (pid: number) => boolean;
};

export function currentHost(now: number = Date.now()): HostState {
  return { hostname: hostname(), bootedAtMs: now - uptime() * 1000, isAlive: isProcessAlive };
}

/** 印から、動いているか止まったかを決める（純粋な関数） */
export function judgeLiveness(mark: ProcessMark | null, host: HostState): Liveness {
  if (mark === null) {
    return {
      state: "unknown",
      reason: `${PROCESS_FILE} がないか読めません（この版より前の okloom で動かしたか、始めてすぐ止まった）`,
    };
  }
  if (mark.hostname !== host.hostname) {
    return {
      state: "unknown",
      reason: `別の機械（${mark.hostname}）で動かしたので、動いているか確かめられません`,
    };
  }
  if (Date.parse(mark.startedAt) < host.bootedAtMs - BOOT_MARGIN_MS) {
    return { state: "stopped", reason: "OS の起動より前に始めたので、止まっています" };
  }
  if (!host.isAlive(mark.pid)) {
    return { state: "stopped", reason: `プロセス（PID ${mark.pid}）がもうありません` };
  }
  return { state: "alive", reason: `プロセス（PID ${mark.pid}）が動いています` };
}

/** dir の印を読んで、いまの機械で見分ける */
export function livenessOf(dir: string): Liveness {
  return judgeLiveness(readProcessMark(dir), currentHost());
}
