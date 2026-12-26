/**
 * 偽の claude が worktree に残すプロセス（台本の `leaveProcesses`）と、それが残っているかの確かめ（Issue #257）。
 *
 * PID は OS 全体で使い回される。止めたプロセスの PID を後から確かめると、同じ PID の別のプロセス（ほかの
 * テストの git やシステムのプロセス）を「残っている」と取り違え、テストの後片付けではそれを止めてしまう。そこで
 * 残すプロセスのコマンドラインに PID のファイルごとの印を入れ、PID が生きていて印もあるときだけ「残っている」と
 * みなす。合わなかったときの失敗の文には、その PID のコマンドライン・親・開始時刻を載せる。
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

/** 残すプロセスの中身。標準入出力を持たず（claude の出力のパイプを閉じるため）、止められるまで動く */
export const LEFT_PROCESS_CODE = "setInterval(() => {}, 1000)";

/** PID のファイルごとの印。英数字と - だけにして、OS ごとのコマンドラインの書き方に左右されないようにする */
export function leftMarker(pidFile: string): string {
  return `okloom-left-${createHash("sha256").update(resolve(pidFile)).digest("hex").slice(0, 16)}`;
}

/** 残すプロセスに `node -e` で渡すコード（印をコメントで持つ） */
export function leftProcessCode(pidFile: string): string {
  return `${LEFT_PROCESS_CODE} // ${leftMarker(pidFile)}`;
}

/** OS から読んだプロセス 1 つ */
export type ProcessInfo = {
  readonly pid: number;
  readonly ppid: number;
  /** 開始時刻（OS の書き方のまま） */
  readonly started: string;
  /** コマンドライン。読めなければ空 */
  readonly command: string;
};

const PROBE_TIMEOUT_MS = 30_000;

/** PID のプロセスを OS から読む。いなければ（POSIX は終わって回収待ちのものも）null、読めなければ例外 */
export function processInfo(pid: number): ProcessInfo | null {
  if (process.platform === "win32") {
    const script =
      "$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.Encoding]::UTF8;" +
      `Get-CimInstance Win32_Process -Filter "ProcessId=${Math.trunc(pid)}" | ForEach-Object { [pscustomobject]@{p=[int]$_.ProcessId;q=[int]$_.ParentProcessId;t=[string]$_.CreationDate.ToString('o');c=[string]$_.CommandLine} } | ConvertTo-Json -Compress`;
    const result = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
      { cwd: tmpdir(), encoding: "utf8", timeout: PROBE_TIMEOUT_MS, windowsHide: true },
    );
    if (result.status !== 0) {
      throw new Error(`プロセスの一覧を読めません: ${result.error ?? result.stderr}`);
    }
    const text = result.stdout.replace(/^\uFEFF/, "").trim();
    if (text === "") return null;
    const value = JSON.parse(text) as { p: number; q: number; t: string; c: string };
    return { pid: value.p, ppid: value.q, started: value.t, command: value.c ?? "" };
  }
  const result = spawnSync(
    "ps",
    [
      "-ww",
      "-o",
      "pid=",
      "-o",
      "ppid=",
      "-o",
      "stat=",
      "-o",
      "lstart=",
      "-o",
      "command=",
      "-p",
      String(pid),
    ],
    {
      cwd: tmpdir(),
      encoding: "utf8",
      timeout: PROBE_TIMEOUT_MS,
      env: { ...process.env, LC_ALL: "C" },
    },
  );
  const text = result.stdout?.trim() ?? "";
  // ps は、見つからないと何も書かずに 1 を返す
  if (result.status === 1 && text === "" && result.stderr.trim() === "") return null;
  const row = parsePsRow(text);
  if (row === undefined) {
    throw new Error(`プロセスの一覧を読めません: ${result.error ?? (result.stderr || text)}`);
  }
  return row;
}

/**
 * ps の 1 行を読む。終わって回収待ちのものは null、読めない形なら undefined。コマンドラインを取れないとき、ps は空では
 * なく `-` や `[名前]`・`(名前)` を書くので、空にそろえる
 */
export function parsePsRow(text: string): ProcessInfo | null | undefined {
  const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s?(.*)$/.exec(
    text,
  );
  if (match === null) return undefined;
  if (match[3]?.startsWith("Z")) return null;
  const command = (match[5] ?? "").trim();
  return {
    pid: Number(match[1]),
    ppid: Number(match[2]),
    started: match[4] ?? "",
    command: /^(?:-|\[.*\]|\(.*\))$/.test(command) ? "" : command,
  };
}

/** 読んだプロセスが、印の付いた残したプロセスか */
export function isLeftProcess(info: ProcessInfo | null, marker: string): boolean {
  return info?.command.includes(marker) === true;
}

/** 失敗の文に載せる 1 行 */
export function describeProcess(pid: number, info: ProcessInfo | null): string {
  if (info === null) return `PID ${pid}: 動いていない`;
  return `PID ${pid}: 親 ${info.ppid}、開始 ${info.started}、コマンドライン ${info.command === "" ? "（読めない）" : info.command}`;
}

/** PID のファイルが指す残したプロセスの状態 */
export type LeftState = {
  readonly pidFile: string;
  /** ファイルがないか読めなければ null */
  readonly pid: number | null;
  /** PID が生きていて、コマンドラインに印がある */
  readonly own: boolean;
  /** 残っている。本人か確かめられないもの（コマンドラインを取れない）も、止まったとはせずに数える */
  readonly alive: boolean;
  /** 失敗の文に載せる説明 */
  readonly detail: string;
};

export function leftProcessState(
  pidFile: string,
  read: (pid: number) => ProcessInfo | null = processInfo,
): LeftState {
  const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : Number.NaN;
  if (!Number.isInteger(pid) || pid <= 0) {
    return { pidFile, pid: null, own: false, alive: false, detail: `${pidFile}: PID を読めない` };
  }
  const info = read(pid);
  const own = isLeftProcess(info, leftMarker(pidFile));
  const unknown = info?.command === "";
  const identity = unknown
    ? "（本人か確かめられない）"
    : info === null || own
      ? ""
      : `（印 ${leftMarker(pidFile)} がないので別のプロセス）`;
  return {
    pidFile,
    pid,
    own,
    alive: own || unknown,
    detail: `${describeProcess(pid, info)}${identity}`,
  };
}

/** 印の付いた残したプロセスがまだ動いていれば止める。使い回された別のプロセスと、本人か確かめられないものは止めない */
export function stopLeftProcess(pidFile: string): void {
  const state = leftProcessState(pidFile);
  if (!state.own || state.pid === null) return;
  try {
    process.kill(state.pid, "SIGKILL");
  } catch {
    // もう止まっている
  }
}
