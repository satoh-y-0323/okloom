/**
 * 長く動く処理（いまは `okloom eval`）が、まだ動いているか途中で止まったかを、後から別のプロセス（`okloom clean`）が
 * 見分けるための印（docs/decisions.md「M4 #148」）。監査ログのロック（audit.ts）も、持ち主が止まったかをこの印で見分ける。
 *
 * 処理は始めに、自分の置き場所に `process.json`（PID・ホスト名・開始時刻）を書く。見分けるときは、
 * 開始がいまの OS の起動より前なら止まった（再起動で消えた）、同じホストで PID のプロセスがなければ止まった、
 * あれば動いているとみなす。ホスト名が違う（置き場所を別の機械と分け合っている）か、印がない・読めないときは
 * 分からない。PID が別のプロセスに使い回されていると「動いている」になるが、それは消さない側の誤りなので許す。
 * OS の起動時刻は `os.uptime()`、PID の確かめは `process.kill(pid, 0)` で、どちらも Windows・Linux・macOS で動く。
 *
 * 止まったと決めたら取り返しのつかないことをする所（自動マージの順番のロックの引き継ぎ・ステージングの一時環境の
 * 片付け）は、プロセスそのものの開始時刻まで比べる `judgeProcess` で見分ける（docs/decisions.md「#468」）。
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readlinkSync } from "node:fs";
import { hostname, tmpdir, uptime } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { writeJsonInside } from "./safe-write.ts";
import { windowsStartTimes } from "./windows-powershell.ts";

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
  writeJsonInside(dir, PROCESS_FILE, currentProcessMark(startedAt));
}

/** dir の印を読む。ない・読めない・形が違えば null */
export function readProcessMark(dir: string): ProcessMark | null {
  const text = readMark(dir);
  return text === null ? null : parseProcessMark(text);
}

function readMark(dir: string): string | null {
  const file = join(dir, PROCESS_FILE);
  return existsSync(file) ? readFileSync(file, "utf8") : null;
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

// ---- プロセスそのものの見分け（#468） ----

/**
 * プロセスそのものの印。PID は使い回されるので、開始した時刻も書く。
 *
 * - Linux：機械の ID（`/etc/machine-id`）・カーネルの起動ごとの ID（boot_id）・PID の名前空間・開始の刻み
 *   （`/proc/<PID>/stat` の 22 番目）
 * - Windows・macOS：プロセスが始まった時刻（ミリ秒）
 */
export type ProcessIdentity = {
  readonly pid: number;
  readonly host: string;
  readonly platform: string;
  /** 自分の開始を読めなければ null */
  readonly start: number | null;
  /** Linux だけ。機械の ID をそのまま残さないよう、ハッシュにしたもの */
  readonly machineId: string | null;
  readonly bootId: string | null;
  readonly pidNamespace: string | null;
};

/** OS に聞いた、プロセスの開始。PID のプロセスがないと確かめられたら gone、聞けなければ null */
export type ProcessStart = number | "gone" | null;

/** 見分けるのに使う、いまの機械への問い合わせ */
export type ProcessProbe = {
  readonly host: string;
  readonly platform: string;
  /** Linux だけ。読めなければ null */
  readonly machineId: string | null;
  readonly bootId: string | null;
  readonly pidNamespace: string | null;
  /** PID のプロセスがないと確かめられたか（ESRCH のときだけ true。ほかの失敗は false） */
  readonly gone: (pid: number) => boolean;
  readonly startOf: (pid: number) => ProcessStart;
};

/** Windows・macOS で、OS の答える開始が印よりこれだけ新しければ、別のプロセスとみなす（起動の間と、秒への丸めの分） */
export const START_MARGIN_MS = 5_000;
/** OS に開始時刻を聞くコマンドの安全の上限 */
const START_PROBE_TIMEOUT_MS = 30_000;

function tryRead(read: () => string): string | null {
  try {
    return read().trim() || null;
  } catch {
    return null;
  }
}

/** `/proc/<PID>/stat` の 22 番目（開始の刻み）。名前（2 番目）は空白と括弧を含みうるので、最後の `)` の後から数える */
export function parseStatStart(stat: string): number | null {
  const value = stat
    .slice(stat.lastIndexOf(")") + 1)
    .trim()
    .split(/\s+/)[19];
  return value !== undefined && /^\d+$/.test(value) ? Number(value) : null;
}

/** `ps -o lstart=`（LC_ALL=C・TZ=UTC）の答え（例：`Sun Dec 27 01:02:03 2026`）をミリ秒にする */
export function parseLstart(text: string): number | null {
  const m = /^\w{3} (\w{3}) +(\d+) (\d+:\d+:\d+) (\d{4})$/.exec(text.trim());
  if (m === null) return null;
  const at = Date.parse(`${m[2]} ${m[1]} ${m[4]} ${m[3]} GMT`);
  return Number.isNaN(at) ? null : at;
}

function startOfProcess(pid: number): number | null {
  if (process.platform === "linux") {
    const stat = tryRead(() => readFileSync(`/proc/${pid}/stat`, "utf8"));
    return stat === null ? null : parseStatStart(stat);
  }
  if (process.platform === "win32") {
    return windowsStartTimes([pid], START_PROBE_TIMEOUT_MS).get(pid) ?? null;
  }
  const result = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
    cwd: tmpdir(),
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
    timeout: START_PROBE_TIMEOUT_MS,
  });
  return result.error === undefined && result.status === 0 ? parseLstart(result.stdout) : null;
}

/** PID のプロセスがないと確かめられたか。権限などほかの理由で確かめられないときは、ないとは言わない */
function isGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** 機械の ID のハッシュ。置き場所を分け合う別の機械と見分けるためだけに使う */
function readMachineId(): string | null {
  const id = tryRead(() => readFileSync("/etc/machine-id", "utf8"));
  return id === null || !/^[0-9a-f]{32}$/.test(id)
    ? null
    : createHash("sha256").update(`okloom ${id}`).digest("hex");
}

export function currentProbe(): ProcessProbe {
  const linux = process.platform === "linux";
  return {
    host: hostname(),
    platform: process.platform,
    machineId: linux ? readMachineId() : null,
    bootId: linux ? tryRead(() => readFileSync("/proc/sys/kernel/random/boot_id", "utf8")) : null,
    pidNamespace: linux ? tryRead(() => readlinkSync("/proc/self/ns/pid")) : null,
    gone: isGone,
    startOf: (pid) => startOfProcess(pid) ?? (isGone(pid) ? "gone" : null),
  };
}

/** いまのプロセスの印 */
export function currentProcess(): ProcessIdentity {
  const { host, platform, machineId, bootId, pidNamespace } = currentProbe();
  const start = platform === "linux" ? startOfProcess(process.pid) : performance.timeOrigin;
  return { pid: process.pid, host, platform, start, machineId, bootId, pidNamespace };
}

function parseIdentity(value: unknown): ProcessIdentity | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  const text = (x: unknown): string | null => (typeof x === "string" && x !== "" ? x : null);
  const host = text(v.host);
  const platform = text(v.platform);
  if (host === null || platform === null) return null;
  if (typeof v.pid !== "number" || !Number.isInteger(v.pid) || v.pid <= 0) return null;
  return {
    pid: v.pid,
    host,
    platform,
    start: typeof v.start === "number" && Number.isFinite(v.start) ? v.start : null,
    machineId: text(v.machineId),
    bootId: text(v.bootId),
    pidNamespace: text(v.pidNamespace),
  };
}

/**
 * プロセスそのものの印から、動いているか止まったかを決める。止まったと言うのは、同じ機械・同じ OS・同じ PID の
 * 名前空間で、PID のプロセスがないか、開始の違う別のプロセスになっていると確かめられたときだけ。ほかは unknown にする
 */
export function judgeProcess(value: unknown, probe: ProcessProbe = currentProbe()): Liveness {
  const mark = parseIdentity(value);
  const unknown = (reason: string): Liveness => ({ state: "unknown", reason });
  if (mark === null) return unknown("動かしたプロセスの印がないか読めません");
  if (mark.host !== probe.host) {
    return unknown(`別の機械（${mark.host}）で動かしたので、動いているか確かめられません`);
  }
  if (mark.platform !== probe.platform) {
    return unknown(`別の OS（${mark.platform}）で動かしたので、動いているか確かめられません`);
  }
  if (mark.platform === "linux") {
    if (mark.pidNamespace === null || mark.pidNamespace !== probe.pidNamespace) {
      return unknown("別のコンテナなど（PID の名前空間が違う）で動かしたか、確かめられません");
    }
    if (mark.bootId === null || probe.bootId === null) {
      return unknown("OS の起動の ID を読めないので、動いているか確かめられません");
    }
    if (mark.bootId !== probe.bootId) {
      // 置き場所を分け合う別の機械も、起動の ID が違う
      if (mark.machineId === null || mark.machineId !== probe.machineId) {
        return unknown("OS の起動の ID が違い、同じ機械で動かしたかを確かめられません");
      }
      return { state: "stopped", reason: "OS の起動より前に始めたので、止まっています" };
    }
  }
  if (probe.gone(mark.pid)) {
    return { state: "stopped", reason: `プロセス（PID ${mark.pid}）がもうありません` };
  }
  if (mark.start === null) {
    return unknown(`印に開始時刻がなく、プロセス（PID ${mark.pid}）が同じものか確かめられません`);
  }
  const start = mark.pid === process.pid ? currentProcess().start : probe.startOf(mark.pid);
  if (start === null) return unknown(`プロセス（PID ${mark.pid}）の開始時刻を読めません`);
  if (start === "gone") {
    return { state: "stopped", reason: `プロセス（PID ${mark.pid}）がもうありません` };
  }
  const same =
    mark.platform === "linux" ? start === mark.start : start <= mark.start + START_MARGIN_MS;
  return same
    ? { state: "alive", reason: `プロセス（PID ${mark.pid}）が動いています` }
    : {
        state: "stopped",
        reason: `PID ${mark.pid} は、後から始まった別のプロセスです。動かしたプロセスは止まっています`,
      };
}

/** 段のコマンドの見張り役（Windows）。at は印を書いた時刻（ミリ秒）で、見張り役はこれより前に始まっている */
export type TiedKeeper = { readonly pid: number; readonly at: number };

/**
 * Windows で、段のコマンドが Okloom と一緒に終わると言えるか（leftover-processes.ts の tieCommands）。
 * unconfirmed：言えない。tied：見張り役が終わっていれば、どれも終わっている。ended：どれも終わったと確かめた
 */
export type CommandsMark =
  | { readonly state: "unconfirmed" | "ended" }
  | { readonly state: "tied"; readonly keepers: readonly TiedKeeper[] };

/** dir に、いまのプロセスの印を、開始時刻まで比べられる形で書く。commands は、Windows で動かした段のコマンドの様子 */
export function writeProcessIdentity(dir: string, commands?: CommandsMark): void {
  writeJsonInside(dir, PROCESS_FILE, {
    ...currentProcessMark(),
    process: currentProcess(),
    ...(commands === undefined ? {} : { commands }),
  });
}

/**
 * dir の印から、止まった実行の段のコマンドが残っていないと言えるかを決める（Windows）。言えなければ理由、言えれば null
 */
export function leftCommandsOf(dir: string, probe: ProcessProbe = currentProbe()): string | null {
  let mark: { readonly commands?: Partial<CommandsMark> & { readonly keepers?: unknown } } | null;
  try {
    mark = JSON.parse(readMark(dir) ?? "null") as typeof mark;
  } catch {
    mark = null;
  }
  const commands = mark?.commands;
  if (commands?.state === "ended") return null;
  const keepers = commands?.state === "tied" ? commands.keepers : undefined;
  const unsure = "ステージングの段のコマンドがまだ動いていないかを確かめられません";
  if (!Array.isArray(keepers) || keepers.length === 0) return unsure;
  for (const keeper of keepers as Partial<TiedKeeper>[]) {
    const { pid, at } = keeper;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || typeof at !== "number") {
      return unsure;
    }
    if (probe.gone(pid)) continue;
    const start = probe.startOf(pid);
    // 後から始まった別のプロセスが、同じ PID を使っている
    if (start === "gone" || (start !== null && start > at + START_MARGIN_MS)) continue;
    return `${unsure}（見張り役 PID ${pid} が終わっていません）`;
  }
  return null;
}

/** dir の印（writeProcessIdentity）を、いまの機械で見分ける */
export function processStateOf(dir: string, probe: ProcessProbe = currentProbe()): Liveness {
  try {
    const mark = JSON.parse(readMark(dir) ?? "null") as { readonly process?: unknown } | null;
    return judgeProcess(mark?.process, probe);
  } catch {
    return judgeProcess(null, probe);
  }
}
