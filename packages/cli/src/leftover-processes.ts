/**
 * 作業役と評価役の claude が終わった後に、worktree の中で起動されたまま残ったプロセスを見つけて止める
 * （docs/decisions.md「M5 #185」）。
 *
 * 見つけ方は OS ごとに違う。どれも npm の依存を足さず、OS に入っているもので済ませる。
 * - Linux・macOS：作業ディレクトリが worktree の中のもの（Linux は `/proc/<pid>/cwd`、macOS は `lsof -d cwd`）と、
 *   コマンドラインに worktree のパスを含むもの（`ps`）。親が先に終わって孤児になったものや、別のプロセスグループ・
 *   セッションに移ったものも捕まる
 * - Windows：ほかのプロセスの作業ディレクトリを読む標準の方法がないので、claude をジョブオブジェクトに入れ、
 *   ジョブに残ったものを止める（`startJobKeeper`）。途中の親が先に終わっても子孫はジョブに残る。加えて、
 *   コマンドラインに worktree のパスを含むもの（`Get-CimInstance Win32_Process`）も探す。PowerShell の言語制限
 *   モードなどでジョブを使えなければ、コマンドラインだけで探し、警告を残す
 *
 * Okloom 自身のプロセスとその親（祖先）は、見つけても止めない。
 * 止め方は、見つけたものすべてに SIGTERM を送り、`KILL_GRACE_MS` 待って残ったものに SIGKILL を送り、もう
 * `KILL_GRACE_MS` 待つ。Windows は猶予なしで止める（ジョブの終了と `taskkill /F`）。止められなかったものは
 * 記録して警告するだけで、実行は失敗にしない。
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readlinkSync, statSync } from "node:fs";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { type Bounds, KILL_GRACE_MS } from "./bounded-child.ts";
import { withoutCloudCredentials } from "./cloud-env.ts";
import { GATED_COMMAND_ENV } from "./config.ts";
import type { CommandsMark, TiedKeeper } from "./liveness.ts";

import { isLink, withRealPath } from "./real-path.ts";
import { createOutputRedactor } from "./redact.ts";
import { cacheRootOf } from "./sandbox-cache.ts";
import { runPowerShell, spawnPowerShell, windowsStartTimes } from "./windows-powershell.ts";
import { guardedWorktreeOf } from "./worktree-guard.ts";

/** 記録に残すコマンドの長さの上限 */
const COMMAND_MAX_CHARS = 300;
const PROBE_TIMEOUT_MS = 30_000;

/**
 * プロセスが worktree と結び付くか（docs/decisions.md「#454」）。inside：実行ファイル・コマンドライン・作業ディレクトリの
 * どれかが中。outside：3 つとも読めて、どれも外（自分の置き場所で常駐するビルドの道具など）。unknown：決められない
 */
export type ProcessPlace = "inside" | "outside" | "unknown";

/** 見つけて止めようとした、残っていたプロセス 1 つ */
export type LeftoverProcess = {
  readonly pid: number;
  /** コマンドの要約（秘密を伏せ、長ければ切る）。読めなければ空 */
  readonly command: string;
  /** 見つけた手がかり。ジョブに残っていた・作業ディレクトリが worktree の中・コマンドラインに worktree のパス */
  readonly foundBy: "job" | "cwd" | "command_line";
  /** worktree と結び付くか。places を渡して調べたときだけ書く */
  readonly place?: ProcessPlace;
  /** 止まったか。false なら、止めようとしたが残った */
  readonly stopped: boolean;
};

/** 後始末の結果。実行記録に残す */
export type LeftoverSweep = {
  /** 探した worktree */
  readonly dir: string;
  readonly processes: readonly LeftoverProcess[];
  /** 見つけ方が欠けたとき（ジョブを使えない・lsof を動かせないなど）の理由。欠けていなければ null */
  readonly warning: string | null;
};

/** 見つけたプロセス（止める前） */
type Found = {
  readonly pid: number;
  readonly command: string;
  readonly foundBy: LeftoverProcess["foundBy"];
};

type ProcessRow = { readonly pid: number; readonly ppid: number; readonly command: string };

// ---- 待つ・送る ----

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function signalPids(pids: readonly number[], signal: "SIGTERM" | "SIGKILL"): void {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch {
      // すでに終わっている
    }
  }
}

/**
 * まだ動いているもの。POSIX では、終わったが親がまだ回収していないもの（ゾンビ）を除く。親が別の処理で
 * 止まっていると（テストの spawnSync の間など）回収されないが、もう何も持っていない
 */
function stillRunning(pids: readonly number[]): number[] {
  const alive = pids.filter(isAlive);
  if (alive.length === 0 || process.platform === "win32") return alive;
  const ps = spawnSync("ps", ["-o", "pid=", "-o", "stat=", "-p", alive.join(",")], {
    cwd: tmpdir(),
    encoding: "utf8",
    timeout: PROBE_TIMEOUT_MS,
  });
  if (typeof ps.stdout !== "string") return alive;
  const zombies = new Set(
    ps.stdout
      .split("\n")
      .map((line) => line.trim().split(/\s+/))
      .filter(([, stat]) => stat?.startsWith("Z"))
      .map(([pid]) => Number(pid)),
  );
  return alive.filter((pid) => !zombies.has(pid));
}

/** プロセスが終わるのを待つ。期限を過ぎても残っているものを返す */
export async function waitForExit(pids: readonly number[], timeoutMs: number): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  let alive = stillRunning(pids);
  while (alive.length > 0 && Date.now() < deadline) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    alive = stillRunning(alive);
  }
  return alive;
}

// ---- 見つける ----

/** パスを比べる形にする（区切りを / に、Windows は小文字に） */
function normalize(path: string): string {
  const slashed = path.replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? slashed.toLowerCase() : slashed;
}

/** worktree のパスの書き方（渡したもの・実体）を、比べる形で */
function dirForms(dir: string): string[] {
  return [...new Set((isLink(dir) ? [dir] : withRealPath(dir)).map(normalize))].filter(
    (form) => form !== "",
  );
}

/** path が dir そのものか、その下か */
export function isUnder(path: string, forms: readonly string[]): boolean {
  const target = normalize(path);
  return forms.some((form) => target === form || target.startsWith(`${form}/`));
}

/** コマンドラインが worktree のパス（そのものか、その下）を含むか。パスの途中で切れた別の名前には当てない */
export function mentionsDir(commandLine: string, forms: readonly string[]): boolean {
  const target = normalize(commandLine);
  return forms.some((form) => {
    for (let at = target.indexOf(form); at !== -1; at = target.indexOf(form, at + 1)) {
      const next = target[at + form.length];
      if (next === undefined || /[/\s"'`;:,)|&<>]/.test(next)) return true;
    }
    return false;
  });
}

/** 止める前に OS から読んだ、プロセスの場所。読めなかったものは空 */
export type ProcessWhere = { readonly exe: string; readonly cwd: string; readonly command: string };

/** 実在するディレクトリか。NUL の入ったものや長すぎるものは投げるので、違うとする */
function isDirectory(path: string): boolean {
  try {
    return path !== "" && statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * プロセスが worktree と結び付くか（Windows）。where は、読めなければ undefined。command は記録に残すコマンドで、読めずに
 * 名前になっていることがあるので、中と決めるときにだけ使う
 */
export function placeOf(
  where: ProcessWhere | undefined,
  command: string,
  forms: readonly string[],
): ProcessPlace {
  // 長いパスの書き方（`\\?\`）を外す。ドライブから始まらないもの（ネットワークなど）は、開かずに読めなかったものとする
  const local = (path = ""): string => {
    const plain = path.replace(/^\\\\\?\\/, "");
    return /^[A-Za-z]:[\\/]/.test(plain) ? plain : "";
  };
  // 短い名前とリンクは、実体のパスでも比べる
  const inside = (path: string): boolean =>
    path !== "" && withRealPath(path).some((form) => isUnder(form, forms));
  const exe = local(where?.exe);
  const read = local(where?.cwd);
  // 読んだものが本当にディレクトリのときだけ使う。OS の中の配置が違えば、別の文字列を読むことがある
  const cwd = isDirectory(read) ? read : "";
  // 元の行に加えて、二重の区切り（文字列の中の `C:\\\\…`）と、ドライブを `/c/…` と書く形を同じ形にした行でも比べる。
  // `D:/a/…` の `/a/` は、ドライブの後のディレクトリなので置き換えない
  const lines = [command, where?.command ?? ""].flatMap((line) => [
    line,
    line
      .replace(/[\\/]{2,}/g, "/")
      .replace(/(^|[\s"'`=;,(]|(?<!(?:^|[^A-Za-z])[A-Za-z]):)\/([A-Za-z])(?=\/)/g, "$1$2:"),
  ]);
  const shortPaths = lines.flatMap(
    (line) => line.match(/[A-Za-z]:[\\/][^\s"']*~\d[^\s"']*/g) ?? [],
  );
  if ([exe, cwd, ...shortPaths].some(inside) || lines.some((line) => mentionsDir(line, forms)))
    return "inside";
  return exe === "" || cwd === "" || !where?.command ? "unknown" : "outside";
}

/** 探す worktree と、その隣の依存のキャッシュの置き場所（sandbox-cache.ts）。同じく探す（docs/decisions.md「#420」） */
const searchedForms = (dir: string): string[] => [...dirForms(dir), ...dirForms(cacheRootOf(dir))];

/** POSIX の全プロセス（PID・親・コマンド）。ps を動かせなければ null */
function listPosixProcesses(): ProcessRow[] | null {
  const ps = spawnSync("ps", ["-A", "-ww", "-o", "pid=", "-o", "ppid=", "-o", "command="], {
    cwd: tmpdir(),
    encoding: "utf8",
    timeout: PROBE_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (ps.status !== 0 || typeof ps.stdout !== "string") return null;
  const rows: ProcessRow[] = [];
  for (const line of ps.stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s?(.*)$/.exec(line);
    if (match === null) continue;
    rows.push({ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] ?? "" });
  }
  return rows;
}

/** `Get-CimInstance Win32_Process` を `{p, q, c}` にした JSON の配列を読む */
function windowsRows(value: unknown): ProcessRow[] {
  const items = Array.isArray(value) ? value : value === null || value === undefined ? [] : [value];
  return items.flatMap((item) =>
    typeof item === "object" && item !== null && typeof item.p === "number"
      ? [
          {
            pid: item.p as number,
            ppid: typeof item.q === "number" ? item.q : 0,
            command: String(item.c ?? ""),
          },
        ]
      : [],
  );
}

/** Windows の全プロセス（PID・親・コマンド）。読めなければ null */
function listWindowsProcesses(): ProcessRow[] | null {
  const script =
    "[Console]::OutputEncoding=[Text.Encoding]::UTF8;" +
    "Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{p=[int]$_.ProcessId;q=[int]$_.ParentProcessId;c=[string]$_.CommandLine} } | ConvertTo-Json -Compress";
  const stdout = runPowerShell(script, {
    timeoutMs: PROBE_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (stdout === null) return null;
  try {
    return windowsRows(JSON.parse(stdout.replace(/^\uFEFF/, "")));
  } catch {
    return null;
  }
}

/** Okloom 自身とその祖先の PID */
function selfAndAncestors(rows: readonly ProcessRow[]): Set<number> {
  const parents = new Map(rows.map((row) => [row.pid, row.ppid]));
  const result = new Set<number>([process.pid]);
  for (let pid = process.ppid; pid > 0 && !result.has(pid); pid = parents.get(pid) ?? 0) {
    result.add(pid);
  }
  return result;
}

/** 作業ディレクトリ（POSIX）。PID ごと。読めないものは入らない。読み方が使えなければ null */
function posixCwds(): Map<number, string> | null {
  if (existsSync("/proc/self/cwd")) {
    const cwds = new Map<number, string>();
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      try {
        cwds.set(Number(name), readlinkSync(`/proc/${name}/cwd`));
      } catch {
        // ほかの利用者のプロセスか、もう終わった
      }
    }
    return cwds;
  }
  // macOS など。自分の利用者のプロセスの作業ディレクトリを 1 回で読む
  const uid = process.getuid?.();
  const lsof = spawnSync(
    "lsof",
    ["-n", "-P", "-a", "-d", "cwd", ...(uid === undefined ? [] : ["-u", String(uid)]), "-Fpn"],
    { cwd: tmpdir(), encoding: "utf8", timeout: PROBE_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 },
  );
  // lsof は、読めないプロセスがあると 1 を返すことがある。出力があれば使う
  if (lsof.error !== undefined || typeof lsof.stdout !== "string" || lsof.stdout === "") {
    return null;
  }
  const cwds = new Map<number, string>();
  let pid: number | undefined;
  for (const line of lsof.stdout.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid !== undefined) cwds.set(pid, line.slice(1));
  }
  return cwds;
}

/**
 * worktree の中で動いているプロセスを見つける（止めない）。Okloom 自身とその祖先、`exclude` の PID は除く。
 * Windows は作業ディレクトリを読めないので、コマンドラインだけで探す（ジョブは `startJobKeeper` で別に見る）
 */
export function findProcessesIn(
  dir: string,
  exclude: ReadonlySet<number> = new Set(),
  /** 読んでおいた全プロセス（Windows の見張り役が返したもの）。省略時はここで読む */
  given: readonly ProcessRow[] | null = null,
): { found: Found[]; warning: string | null } {
  const forms = searchedForms(dir);
  const windows = process.platform === "win32";
  const rows = given ?? (windows ? listWindowsProcesses() : listPosixProcesses());
  if (rows === null) {
    return {
      found: [],
      warning: windows
        ? "プロセスの一覧（Get-CimInstance Win32_Process）を読めないので、コマンドラインで探せませんでした"
        : "プロセスの一覧（ps）を読めないので、残ったプロセスを探せませんでした",
    };
  }
  const skip = new Set([...selfAndAncestors(rows), ...exclude]);
  const found: Found[] = [];
  let warning: string | null = null;
  const cwds = windows ? null : posixCwds();
  if (!windows && cwds === null) {
    warning =
      "プロセスの作業ディレクトリ（/proc か lsof）を読めないので、コマンドラインに worktree のパスを含むものだけを探しました";
  }
  for (const row of rows) {
    if (skip.has(row.pid) || row.pid <= 0) continue;
    const cwd = cwds?.get(row.pid);
    if (cwd !== undefined && isUnder(cwd, forms)) {
      found.push({ pid: row.pid, command: row.command, foundBy: "cwd" });
    } else if (mentionsDir(row.command, forms)) {
      found.push({ pid: row.pid, command: row.command, foundBy: "command_line" });
    }
  }
  return { found, warning };
}

// ---- 止める ----

/**
 * 記録に残すコマンド。伏せてから切る。空白は、まとめる前と後の両方で伏せる（先にまとめると、続いた空白を含む値に当たらず、
 * まとめないと、名前と値の間に改行があるものに当たらない）
 */
export function summarizeCommand(command: string, redact: (text: string) => string): string {
  const text = redact(redact(command).replace(/\s+/g, " ").trim());
  return text.length > COMMAND_MAX_CHARS ? `${text.slice(0, COMMAND_MAX_CHARS)}…` : text;
}

/** 見つけたものを止める。POSIX は SIGTERM → 猶予 → SIGKILL → 猶予、Windows は taskkill /F。止まらなかった PID を返す */
async function stopFound(pids: readonly number[], graceMs: number): Promise<Set<number>> {
  if (pids.length === 0) return new Set();
  if (process.platform === "win32") {
    for (const pid of pids) {
      spawnSync("taskkill", ["/pid", String(pid), "/F"], {
        windowsHide: true,
        timeout: PROBE_TIMEOUT_MS,
      });
    }
    return new Set(await waitForExit(pids, graceMs));
  }
  signalPids(pids, "SIGTERM");
  const left = await waitForExit(pids, graceMs);
  signalPids(left, "SIGKILL");
  return new Set(await waitForExit(left, graceMs));
}

export type SweepOptions = {
  /** 探す worktree */
  readonly dir: string;
  /** Windows で claude を入れたジョブ。null なら（Windows 以外か、ジョブを使えなかった）コマンドラインと作業ディレクトリだけ */
  readonly job: JobKeeper | null;
  /** ジョブを使おうとして使えなかった理由（警告に残す） */
  readonly jobWarning?: string | null;
  /** 秘密を伏せるのに使う環境変数 */
  readonly env: NodeJS.ProcessEnv;
  /** 残ったものが worktree と結び付くか（place）も調べる。止める相手は変わらない */
  readonly places?: boolean;
  /** 猶予（テスト用） */
  readonly graceMs?: number;
};

/** claude が終わった後に、worktree に残ったプロセスを見つけて止める。失敗しても例外は投げない */
export async function sweepLeftoverProcesses(options: SweepOptions): Promise<LeftoverSweep> {
  const graceMs = options.graceMs ?? KILL_GRACE_MS;
  // 隣に出す E2E の出力（gate.ts）と同じ決まりで伏せる
  const redact = createOutputRedactor(options.env, withoutCloudCredentials(options.env));
  const warnings: string[] = options.jobWarning ? [options.jobWarning] : [];
  const results: LeftoverProcess[] = [];
  let rows: readonly ProcessRow[] | null = null;
  let handled: readonly number[] = [];
  if (options.job !== null) {
    const fromJob = await options.job.stopAll(graceMs, options.places);
    if (fromJob.error !== null) warnings.push(fromJob.error);
    rows = fromJob.rows;
    handled = fromJob.handled;
    const forms = searchedForms(options.dir);
    for (const { where, ...item } of fromJob.processes) {
      results.push({
        ...item,
        command: summarizeCommand(item.command, redact),
        foundBy: "job",
        ...(options.places === true ? { place: placeOf(where, item.command, forms) } : {}),
      });
    }
  }
  const already = new Set([...results.map((item) => item.pid), ...handled]);
  const { found, warning } = findProcessesIn(options.dir, already, rows);
  if (warning !== null) warnings.push(warning);
  const left = await stopFound(
    found.map((item) => item.pid),
    graceMs,
  );
  for (const item of found) {
    results.push({
      ...item,
      command: summarizeCommand(item.command, redact),
      ...(options.places === true ? { place: "inside" as const } : {}),
      stopped: !left.has(item.pid),
    });
  }
  return {
    dir: options.dir,
    processes: results,
    warning: warnings.length === 0 ? null : warnings.join("。"),
  };
}

/** プロセスの PID とコマンドを並べた文。max を渡せば最初の max 件だけを並べ、残りは数にする */
export function listProcesses(items: readonly LeftoverProcess[], max = items.length): string {
  const listed = items
    .slice(0, max)
    .map((item) => `PID ${item.pid}（${item.command === "" ? "名前を読めない" : item.command}）`)
    .join("、");
  return items.length > max ? `${listed}、ほか ${items.length - max} 件` : listed;
}

/** 後始末の結果を、経過の 1 行にする。何もなければ null */
export function formatSweep(sweep: LeftoverSweep, who: string): string | null {
  const stopped = sweep.processes.filter((item) => item.stopped);
  const left = sweep.processes.filter((item) => !item.stopped);
  const parts: string[] = [];
  if (stopped.length > 0)
    parts.push(
      `${who}が残したプロセス ${stopped.length} 件を止めました: ${listProcesses(stopped)}`,
    );
  if (left.length > 0)
    parts.push(
      `${who}が残したプロセス ${left.length} 件を止められませんでした: ${listProcesses(left)}`,
    );
  if (sweep.warning !== null) parts.push(`残ったプロセスの探し方が欠けました: ${sweep.warning}`);
  return parts.length === 0 ? null : parts.join("\n");
}

// ---- Windows のジョブオブジェクト ----

/**
 * ジョブを持つ見張り役（PowerShell）の台本。標準入力の 1 行ごとに 1 つ答える。
 * - 起動したら `ready`、ジョブを作れなければ `unavailable <理由>`
 * - `assign <pid> [<作成時刻>]` → プロセスをジョブに入れて `ok`、できなければ `error <理由>`。作成時刻を渡せば、同じ
 *   プロセスのときだけ入れる
 * - `list <ミリ秒>` → ジョブにいるもの（`job`）・そのうち残ったものに数えないもの（`skip`）・調べる間に終わったもの
 *   （`ended`）・全プロセス（PID・親・コマンドライン。読めなければ名前かパス）を `list <JSON>`。全プロセスはコマンドラインでの探索に
 *   使う（PowerShell をもう 1 つ起動しないため）。分け方は docs/decisions.md「#450」
 *   - 数えないのは、Windows がコマンドの画面のために足す conhost.exe。名前ではなく、OS が答える実行ファイルのパスが
 *     システムのディレクトリのものかで決める
 *   - 終了コードが決まっていても、まだ動いていることがある。プロセスが本当に終わるのを待ち、終われば数えず、渡された上限まで
 *     終わらなければ数える。確かめられないもの（開けない・状態を読めない）と、終了コードが 259（動作中の印と同じ値）のものも数える
 *   - 全プロセスを読んだ後に、ジョブの中身を、調べていないものがなくなるまで読み直す。調べる間に起動されたものも見つける
 *   - 上限までに調べ終わらなければ `settled` を、全プロセスを読めなければ `listed` を false にし、数えた分は必ず返す
 *   - 全プロセスの問い合わせは多くても 2 回で、件数では増やさない。遅い機械でも答えの上限（KEEPER_ANSWER_TIMEOUT_MS）に
 *     収まるよう、1 回ずつに上限を付ける
 * - `kill` → ジョブのプロセスをすべて止めて `ok`
 * - `stop <ミリ秒> <PID>…` → ジョブのプロセスをすべて止め、挙げたものが本当に終わるのを上限まで待ち、残ったものを
 *   `left <PID>…`
 * - `children <pid>` → そのプロセスと、親がその PID のプロセスを `children <PID>|<親>|<作成時刻>|<名前>/…`。
 *   コマンドの時間を延ばさないよう、WMI より速い Toolhelp で読む
 * - `where <C# の base64> <PID>…` → 渡された PLACE_READER を読み込み、ジョブの中のものの場所を `where <答え>`。
 *   読み込めなくても `error` を返すだけで、ほかの命令は変わらず働く
 * - `ping` → `ok`（見張り役が生きているかの確かめ）
 * - `reset <制限の値>` → いまのジョブの中のものを止めずに手放し、新しいジョブに替えて `ok`（見張り役を使い回すため）
 * 標準入力が閉じたら終わる。ジョブは KILL_ON_JOB_CLOSE なので、見張り役が終われば（Okloom が落ちても）、
 * ジョブに残ったものは OS が止める。ジョブは途中の親が終わっても子孫を持ち続け、子孫が抜けることも許さない
 */
export const KEEPER_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
function Say([string]$line) { [Console]::Out.WriteLine($line); [Console]::Out.Flush() }
try {
  Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
public static class OkloomJob {
  const string K = "kernel32.dll";
  [StructLayout(LayoutKind.Sequential)] public struct Basic { public long a; public long b; public uint LimitFlags; public UIntPtr c; public UIntPtr d; public uint e; public UIntPtr f; public uint g; public uint h; }
  [StructLayout(LayoutKind.Sequential)] public struct Io { public ulong a; public ulong b; public ulong c; public ulong d; public ulong e; public ulong f; }
  [StructLayout(LayoutKind.Sequential)] public struct Extended { public Basic Basic; public Io Io; public UIntPtr a; public UIntPtr b; public UIntPtr c; public UIntPtr d; }
  [DllImport(K, SetLastError = true)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport(K, SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref Extended info, int length);
  [DllImport(K, SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport(K, SetLastError = true)] public static extern bool TerminateJobObject(IntPtr job, uint exitCode);
  [DllImport(K, SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int infoClass, IntPtr info, int length, IntPtr returned);
  [DllImport(K, SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport(K, SetLastError = true)] public static extern bool CloseHandle(IntPtr handle);
  public static bool Limit(IntPtr job, uint flags) {
    Extended info = new Extended();
    info.Basic.LimitFlags = flags;
    return SetInformationJobObject(job, 9, ref info, Marshal.SizeOf(typeof(Extended)));
  }
  public static IntPtr Create(uint flags) {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) throw new Exception("CreateJobObject " + Marshal.GetLastWin32Error());
    if (!Limit(job, flags)) throw new Exception("SetInformationJobObject " + Marshal.GetLastWin32Error());
    return job;
  }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct Entry { public uint Size; public uint a; public uint Pid; public IntPtr b; public uint c; public uint d; public uint Parent; public int e; public uint f; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Name; }
  [DllImport(K, SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
  [DllImport(K, EntryPoint = "Process32FirstW", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool Process32First(IntPtr snapshot, ref Entry entry);
  [DllImport(K, EntryPoint = "Process32NextW", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool Process32Next(IntPtr snapshot, ref Entry entry);
  [DllImport(K, SetLastError = true)] static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);
  static string Created(IntPtr process) {
    long created, exited, kernel, user;
    return GetProcessTimes(process, out created, out exited, out kernel, out user) ? created.ToString() : "";
  }
  public static string Assign(IntPtr job, int pid, string born) {
    IntPtr process = OpenProcess(0x1101, false, pid);
    if (process == IntPtr.Zero) return "OpenProcess " + Marshal.GetLastWin32Error();
    try {
      if (born != "" && Created(process) != born) return "another process";
      return AssignProcessToJobObject(job, process) ? "" : "AssignProcessToJobObject " + Marshal.GetLastWin32Error();
    } finally { CloseHandle(process); }
  }
  public static string Children(uint parent) {
    IntPtr snapshot = CreateToolhelp32Snapshot(2, 0);
    if (snapshot == new IntPtr(-1)) throw new Exception("CreateToolhelp32Snapshot " + Marshal.GetLastWin32Error());
    StringBuilder rows = new StringBuilder();
    try {
      Entry entry = new Entry();
      entry.Size = (uint)Marshal.SizeOf(typeof(Entry));
      for (bool more = Process32First(snapshot, ref entry); more; more = Process32Next(snapshot, ref entry)) {
        if (entry.Pid != parent && entry.Parent != parent) continue;
        IntPtr process = OpenProcess(0x1000, false, (int)entry.Pid);
        string created = "";
        if (process != IntPtr.Zero) { created = Created(process); CloseHandle(process); }
        rows.Append(entry.Pid).Append('|').Append(entry.Parent).Append('|').Append(created).Append('|').Append(entry.Name).Append('/');
      }
    } finally { CloseHandle(snapshot); }
    return rows.ToString();
  }
  [DllImport(K, CharSet = CharSet.Unicode, SetLastError = true)] static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder path, ref int length);
  [DllImport(K, SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
  [DllImport(K, SetLastError = true)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool inside);
  [DllImport(K, SetLastError = true)] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  public static Dictionary<int, string> Paths = new Dictionary<int, string>();
  const int Gone = 0, Counted = 1, Skipped = 2;
  static bool Outside(IntPtr job, IntPtr process) {
    bool inside;
    return IsProcessInJob(process, job, out inside) && !inside;
  }
  static uint Rest(Stopwatch clock, int limit) { return (uint)Math.Max(0, limit - clock.ElapsedMilliseconds); }
  static int Kind(IntPtr job, int pid, Stopwatch clock, int limit) {
    Paths[pid] = "";
    IntPtr process = OpenProcess(0x101000, false, pid);
    if (process == IntPtr.Zero) return Marshal.GetLastWin32Error() == 87 ? Gone : Counted;
    try {
      if (Outside(job, process)) return Gone;
      int length = 32768;
      StringBuilder path = new StringBuilder(length);
      bool named = QueryFullProcessImageName(process, 0, path, ref length);
      if (named) Paths[pid] = path.ToString();
      if (named && String.Equals(path.ToString(), Environment.SystemDirectory + "\\conhost.exe", StringComparison.OrdinalIgnoreCase)) return Skipped;
      uint code;
      if (!GetExitCodeProcess(process, out code) || code == 259) return Counted;
      return WaitForSingleObject(process, Rest(clock, limit)) == 0 ? Gone : Counted;
    } finally { CloseHandle(process); }
  }
  public static bool Ended(int pid) {
    IntPtr process = OpenProcess(0x100000, false, pid);
    if (process == IntPtr.Zero) return Marshal.GetLastWin32Error() == 87;
    try { return WaitForSingleObject(process, 0) == 0; } finally { CloseHandle(process); }
  }
  static bool Remains(IntPtr job, int pid, uint wait) {
    IntPtr process = OpenProcess(0x101000, false, pid);
    if (process == IntPtr.Zero) return Marshal.GetLastWin32Error() != 87;
    try { return !Outside(job, process) && WaitForSingleObject(process, wait) != 0; } finally { CloseHandle(process); }
  }
  public static int[] Stop(IntPtr job, int limit, int[] pids) {
    Stopwatch clock = Stopwatch.StartNew();
    TerminateJobObject(job, 1);
    while (true) {
      pids = Array.FindAll(pids, delegate(int pid) { return Remains(job, pid, Rest(clock, limit)); });
      if (pids.Length == 0 || clock.ElapsedMilliseconds >= limit) return pids;
      Thread.Sleep(1);
    }
  }
  public static int[][] Scan(IntPtr job, int limit) {
    Stopwatch clock = Stopwatch.StartNew();
    Paths.Clear();
    List<int> counted = new List<int>();
    List<int> skipped = new List<int>();
    for (bool late = false; ; ) {
      bool settled = true;
      foreach (long id in Pids(job)) {
        int pid = (int)id;
        if (counted.Contains(pid) || skipped.Contains(pid)) continue;
        settled = false;
        if (late) break;
        int kind = Kind(job, pid, clock, limit);
        if (kind == Counted) counted.Add(pid);
        if (kind == Skipped) skipped.Add(pid);
      }
      if (settled || late) return new int[][] { counted.ToArray(), skipped.ToArray(), new int[] { settled ? 1 : 0 } };
      late = clock.ElapsedMilliseconds >= limit;
      Thread.Sleep(1);
    }
  }
  public static long[] Pids(IntPtr job) {
    int size = 8 + IntPtr.Size * 4096;
    IntPtr buffer = Marshal.AllocHGlobal(size);
    try {
      if (!QueryInformationJobObject(job, 3, buffer, size, IntPtr.Zero)) throw new Exception("QueryInformationJobObject " + Marshal.GetLastWin32Error());
      int count = Marshal.ReadInt32(buffer, 4);
      long[] pids = new long[count];
      for (int i = 0; i < count; i++) pids[i] = Marshal.ReadIntPtr(buffer, 8 + i * IntPtr.Size).ToInt64();
      return pids;
    } finally { Marshal.FreeHGlobal(buffer); }
  }
}
"@
  $job = [OkloomJob]::Create(0x2000)
} catch {
  Say ("unavailable " + ($_.Exception.Message -replace '\s+', ' '))
  exit 0
}
Say 'ready'
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  try {
    if ($line -like 'assign *') {
      $words = $line.Split(' ')
      $error1 = [OkloomJob]::Assign($job, [int]$words[1], [string]$words[2])
      if ($error1 -eq '') { Say 'ok' } else { Say ('error ' + $error1) }
    } elseif ($line -like 'children *') {
      Say ('children ' + [OkloomJob]::Children([uint32]$line.Substring(9)))
    } elseif ($line -like 'list *') {
      $before = @([OkloomJob]::Pids($job) | ForEach-Object { [int]$_ })
      $row = { [pscustomobject]@{ p = [int]$_.ProcessId; q = [int]$_.ParentProcessId; c = [string]$(if ($_.CommandLine) { $_.CommandLine } else { $_.Name }) } }
      $listed = $true
      $all = @(try { Get-CimInstance Win32_Process -OperationTimeoutSec 20 | ForEach-Object $row } catch { $listed = $false })
      $scan = [OkloomJob]::Scan($job, [int]$line.Substring(5))
      $skip = @($scan[1])
      $inside = @($scan[0]) + $skip
      $ended = @($before | Where-Object { $inside -notcontains $_ -and [OkloomJob]::Ended($_) })
      $known = @($all | ForEach-Object { $_.p })
      $missing = @($scan[0] | Where-Object { $known -notcontains $_ })
      $again = @(if ($listed -and $missing.Count -gt 0) { try { Get-CimInstance Win32_Process -OperationTimeoutSec 10 | ForEach-Object $row } catch { } })
      foreach ($id in $missing) {
        $late = @($again | Where-Object { $_.p -eq $id })
        $all += $(if ($late.Count -gt 0) { $late[0] } else { [pscustomobject]@{ p = $id; q = 0; c = [string][OkloomJob]::Paths[$id] } })
      }
      Say ('list ' + (ConvertTo-Json -Compress -Depth 3 -InputObject ([pscustomobject]@{ job = $inside; skip = $skip; ended = $ended; settled = ($scan[2][0] -eq 1); listed = $listed; all = $all })))
    } elseif ($line -like 'where *') {
      $words = $line.Split(' ')
      Add-Type -TypeDefinition ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($words[1])))
      Say ('where ' + [OkloomPlace]::Read($job, [int[]]@($words | Select-Object -Skip 2)))
    } elseif ($line -eq 'ping') {
      Say 'ok'
    } elseif ($line -eq 'kill') {
      [void][OkloomJob]::TerminateJobObject($job, 1)
      Say 'ok'
    } elseif ($line -like 'stop *') {
      $words = @($line.Split(' ') | Select-Object -Skip 1 | ForEach-Object { [int]$_ })
      Say (@('left') + [OkloomJob]::Stop($job, $words[0], [int[]]@($words | Select-Object -Skip 1)) -join ' ')
    } elseif ($line -like 'reset *') {
      $next = [OkloomJob]::Create([uint32]$line.Substring(6))
      [void][OkloomJob]::Limit($job, 0)
      [void][OkloomJob]::CloseHandle($job)
      $job = $next
      Say 'ok'
    } else {
      Say ('error unknown ' + $line)
    }
  } catch {
    Say ('error ' + ($_.Exception.Message -replace '\s+', ' '))
  }
}
`;

/**
 * ジョブの中のプロセスの、実行ファイル・作業ディレクトリ・コマンドラインを読む C#（docs/decisions.md「#454」）。見張り役の
 * 台本とは分け、要るときだけ `where` で渡す。この PC で使えなくても、止める働きは変わらない。
 *
 * ほかのプロセスの作業ディレクトリを答える API はないので、プロセスの中の構造（PEB）から読む。構造は Windows の版で変わりうる。
 * 配置を確かめた x64 の機械の 64 ビットのプロセスだけを読み、ほかと、読めないものは空にする。
 * 権限は、名前と状態を聞くもの（0x1000）と、メモリを読むもの（0x10）だけ。
 * 答えは `<PID>|<実行ファイル>|<作業ディレクトリ>|<コマンドライン>/…`（文字列は UTF-8 の 16 進）。PID がもうない
 * （ERROR_INVALID_PARAMETER の 87）か、終了コードが決まっていれば `<PID>|ended/`
 */
export const PLACE_READER = `
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class OkloomPlace {
  const string K = "kernel32.dll";
  [DllImport(K, SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport(K)] static extern bool CloseHandle(IntPtr handle);
  [DllImport(K)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool inside);
  [DllImport(K)] static extern bool IsWow64Process2(IntPtr process, out ushort machine, out ushort native);
  [DllImport(K)] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
  [DllImport(K)] static extern bool ReadProcessMemory(IntPtr process, IntPtr from, byte[] into, IntPtr length, out IntPtr read);
  [DllImport(K, CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder path, ref int length);
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process, int kind, IntPtr[] info, int length, IntPtr returned);
  static byte[] Bytes(IntPtr process, long from, int length) {
    byte[] into = new byte[length];
    IntPtr read;
    if (!ReadProcessMemory(process, new IntPtr(from), into, new IntPtr(length), out read) || read.ToInt64() != length) throw new Exception("read");
    return into;
  }
  static string Text(IntPtr process, long at) {
    int length = BitConverter.ToUInt16(Bytes(process, at, 2), 0);
    return Encoding.Unicode.GetString(Bytes(process, BitConverter.ToInt64(Bytes(process, at + 8, 8), 0), length));
  }
  static string[] Inner(int pid) {
    string[] none = new string[] { "", "" };
    IntPtr process = OpenProcess(0x1010, false, pid);
    if (process == IntPtr.Zero) return none;
    try {
      ushort machine, native;
      if (IntPtr.Size != 8 || !IsWow64Process2(process, out machine, out native) || machine != 0 || native != 0x8664) return none;
      IntPtr[] info = new IntPtr[6];
      if (NtQueryInformationProcess(process, 0, info, 48, IntPtr.Zero) != 0) return none;
      long parameters = BitConverter.ToInt64(Bytes(process, info[1].ToInt64() + 0x20, 8), 0);
      return new string[] { Text(process, parameters + 0x38), Text(process, parameters + 0x70) };
    } catch (Exception) { return none; } finally { CloseHandle(process); }
  }
  static string Hex(string text) { return BitConverter.ToString(Encoding.UTF8.GetBytes(text)).Replace("-", ""); }
  public static string Read(IntPtr job, int[] pids) {
    StringBuilder rows = new StringBuilder();
    foreach (int pid in pids) {
      IntPtr process = OpenProcess(0x1000, false, pid);
      if (process == IntPtr.Zero) {
        if (Marshal.GetLastWin32Error() == 87) rows.Append(pid).Append("|ended/");
        continue;
      }
      try {
        bool inside;
        if (!IsProcessInJob(process, job, out inside)) inside = false;
        string exe = "";
        string[] inner = new string[] { "", "" };
        if (inside) {
          int length = 32768;
          StringBuilder path = new StringBuilder(length);
          if (QueryFullProcessImageName(process, 0, path, ref length)) exe = path.ToString();
          inner = Inner(pid);
        }
        uint code;
        if (GetExitCodeProcess(process, out code) && code != 259) rows.Append(pid).Append("|ended/");
        else if (inside) rows.Append(pid).Append('|').Append(Hex(exe)).Append('|').Append(Hex(inner[0])).Append('|').Append(Hex(inner[1])).Append('/');
      } finally { CloseHandle(process); }
    }
    return rows.ToString();
  }
}
`;

/** 見張り役の `where` の答えを読む。読めなければ空（どれも「決められない」になる）。ended は、自分で終わっていたもの */
export function readPlaces(answer: string | null): ReadonlyMap<number, ProcessWhere | "ended"> {
  const rows = answer?.startsWith("where ") === true ? answer.slice(6).split("/") : [];
  return new Map(
    rows.flatMap((row): [number, ProcessWhere | "ended"][] => {
      const [pid, ...parts] = row.split("|");
      if (parts.length === 1 && parts[0] === "ended") return [[Number(pid), "ended"]];
      if (parts.length !== 3) return [];
      const [exe = "", cwd = "", command = ""] = parts.map((part) =>
        Buffer.from(part, "hex").toString("utf8"),
      );
      return [[Number(pid), { exe, cwd, command }]];
    }),
  );
}

/** Windows で claude と子孫を入れるジョブ（見張り役の PowerShell） */
export type JobKeeper = {
  /** 見張り役のプロセス */
  readonly pid: number | undefined;
  /** 見張り役が生きているか。落ちると、OS がジョブの中のものを終了コード 0 で止める */
  alive(): Promise<boolean>;
  /** プロセスをジョブに入れる。できなければ理由、できれば null */
  assign(pid: number): Promise<string | null>;
  /** プロセスの子（できるのを待つ）をジョブに入れる。できなければ理由、できれば null */
  assignChild(pid: number): Promise<string | null>;
  /** ジョブに残ったものを読み、すべて止め、終わるのを待ってから見張り役を終える。places なら、止める前に場所も読む */
  stopAll(
    graceMs: number,
    places?: boolean,
  ): Promise<{
    processes: {
      pid: number;
      command: string;
      stopped: boolean;
      where?: ProcessWhere | undefined;
    }[];
    /** コマンドラインでの探索から外すもの。数えずに一緒に止めたものと、調べる間に自分で終わったもの */
    handled: readonly number[];
    /** 止める前に読んだ全プロセス（コマンドラインでの探索に使う）。読めなければ null */
    rows: ProcessRow[] | null;
    error: string | null;
  }>;
  /** ジョブに残ったものをすべて止める。止める命令が通れば true。ジョブはそのまま使える */
  kill(): Promise<boolean>;
  /** ジョブに残ったものを止めて、見張り役を返す */
  close(): void;
  /** ジョブに何も残っていないと確かめられたか */
  empty(): Promise<boolean>;
  /** ジョブに残ったものを止めずに手放して、見張り役を返す */
  release(): void;
};

/** 見張り役の `list` の答えを読んだもの */
export type JobList = {
  /** ジョブに残っていて、全プロセスの一覧にもあるもの（止めて数える） */
  readonly processes: { pid: number; command: string }[];
  /** ジョブにいるが、残ったものに数えないもの（画面のための conhost.exe）。これも止める */
  readonly uncounted: number[];
  /** 調べる間に自分で終わったもの。全プロセスの一覧には、終わる前の行が残っていることがある */
  readonly ended: number[];
  /** 上限までに、ジョブの中身を調べ終わったか */
  readonly settled: boolean;
  /** 全プロセス（コマンドラインでの探索に使う）。見張り役が読めなければ null */
  readonly rows: ProcessRow[] | null;
};

/**
 * 見張り役の `list` の答え（`list <JSON>`）を読み、ジョブに残っていて止める相手を選ぶ。読めなければ理由を返す。
 * 全プロセスの一覧にないものは、止めたものに数えない（#319）。見張り役が `skip` に入れたもの（#450）と、自分（`selfPid`）も除く
 */
export function readJobList(answer: string, selfPid: number): JobList | string {
  if (!answer.startsWith("list ")) return `ジョブを読めません（${answer}）`;
  let value: {
    job?: unknown;
    skip?: unknown;
    ended?: unknown;
    settled?: unknown;
    listed?: unknown;
    all?: unknown;
  };
  try {
    value = JSON.parse(answer.slice(5)) as typeof value;
  } catch {
    return `ジョブの答えを読めません（${answer.slice(0, 200)}）`;
  }
  if (typeof value !== "object" || value === null)
    return `ジョブの答えを読めません（${answer.slice(0, 200)}）`;
  const pidsOf = (pids: unknown): number[] =>
    (Array.isArray(pids) ? pids : [pids]).filter(
      (pid): pid is number => typeof pid === "number" && pid !== selfPid,
    );
  const job = pidsOf(value.job);
  const skip = new Set(pidsOf(value.skip));
  const rows = windowsRows(value.all);
  const commands = new Map(rows.map((row) => [row.pid, row.command]));
  const processes = job.flatMap((pid) => {
    const command = commands.get(pid);
    return command === undefined || skip.has(pid) ? [] : [{ pid, command }];
  });
  const uncounted = job.filter((pid) => skip.has(pid));
  return {
    processes,
    uncounted,
    ended: pidsOf(value.ended),
    settled: value.settled !== false,
    rows: value.listed === false ? null : rows,
  };
}

/** ジョブの調べ方と止め方の、警告に残すこと。kept は、数えなかったもののうち止められなかったもの。なければ null */
export function jobWarning(settled: boolean, kept: readonly number[]): string | null {
  const warnings = [
    ...(settled
      ? []
      : [
          "プロセスの起動が続き、ジョブの中身を上限までに調べ切れませんでした（見つけたものは止めました）",
        ]),
    ...(kept.length === 0
      ? []
      : [`数えなかったプロセスを止められませんでした（PID ${kept.join("・")}）`]),
  ];
  return warnings.length === 0 ? null : warnings.join("。");
}

/** 子のプロセスができるのを待つ上限と、見る間隔 */
const CHILD_WAIT_MS = 20_000;
const CHILD_POLL_MS = 10;

/**
 * 見張り役の `children` の答えから、parent が起動した子を 1 つに決める。まだいなければ null、決められなければ理由。
 *
 * Windows は、親が終わった後も子に親の PID を残し、PID を使い回す。親がその PID でも、親より先に作られたものは、前に同じ
 * PID だった別のプロセスの子なので選ばない。時刻を読めないときと、候補が 2 つ以上あるときも、どれも選ばない
 */
export function chooseChild(
  answer: string,
  parent: number,
): { readonly pid: number; readonly born: string } | string | null {
  if (!answer.startsWith("children ")) return `子のプロセスを読めません（${answer.slice(0, 200)}）`;
  const read = answer
    .slice(9)
    .split("/")
    .filter((row) => row !== "")
    .map((row) => {
      const [pid, ppid, time, ...name] = row.split("|");
      return {
        p: Number(pid),
        q: Number(ppid),
        time: /^\d+$/.test(time ?? "") ? BigInt(time as string) : null,
        n: name.join("|").toLowerCase(),
      };
    });
  const self = read.find((row) => row.p === parent);
  if (self === undefined) return "親のプロセスが終わっています";
  const { time: born } = self;
  // conhost.exe は、画面のために Windows が足すもの
  const children = read.filter(
    (row) => row.q === parent && row.p !== parent && row.n !== "conhost.exe",
  );
  if (born === null || children.some((row) => row.time === null))
    return "プロセスの作成時刻を読めません";
  const mine = children.filter((row) => row.time !== null && row.time >= born);
  if (mine.length > 1) return `子のプロセスを 1 つに決められません（${mine.length} 件）`;
  const [child] = mine;
  return child === undefined ? null : { pid: child.p, born: String(child.time) };
}

/** 見張り役の答えを待つ上限。超えたら見張り役が固まったとみなして止める（ジョブに残ったものは OS が止める） */
const KEEPER_ANSWER_TIMEOUT_MS = 60_000;

/** 見張り役の 1 行の答えを待つ。上限を超えるか見張り役が終われば null */
function lineReader(child: ChildProcess): () => Promise<string | null> {
  const lines: string[] = [];
  const waiters: ((line: string | null) => void)[] = [];
  let pending = "";
  let ended = false;
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
    pending += chunk;
    const parts = pending.split(/\r?\n/);
    pending = parts.pop() ?? "";
    for (const line of parts) {
      const waiter = waiters.shift();
      if (waiter === undefined) lines.push(line);
      else waiter(line);
    }
  });
  const end = (): void => {
    ended = true;
    for (const waiter of waiters.splice(0)) waiter(null);
  };
  child.on("close", end);
  child.on("error", end);
  return () =>
    new Promise((resolveLine) => {
      const line = lines.shift();
      if (line !== undefined) {
        resolveLine(line);
        return;
      }
      if (ended) {
        resolveLine(null);
        return;
      }
      const timer = setTimeout(() => {
        // 固まった見張り役の答えを後から取り違えないよう、止めて以後は答えないものとする
        child.kill();
        end();
      }, KEEPER_ANSWER_TIMEOUT_MS);
      waiters.push((answer) => {
        clearTimeout(timer);
        resolveLine(answer);
      });
    });
}

/** 見張り役のプロセス 1 つ。1 度に 1 つのジョブを持つ */
type Keeper = {
  readonly pid: number | undefined;
  ask(command: string): Promise<string | null>;
  end(): void;
};

/** JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE。見張り役が終われば、ジョブに残ったものを OS が止める */
const KILL_ON_JOB_CLOSE = 0x2000;
/**
 * JOB_OBJECT_LIMIT_BREAKAWAY_OK。自分からジョブを抜けて常駐する道具の起動を、失敗させない
 * （https://learn.microsoft.com/windows/win32/api/winnt/ns-winnt-jobobject_basic_limit_information 、取得日 2026-12-25）
 */
const BREAKAWAY_OK = 0x0800;

/** 使い終わって、次を待っている見張り役。PowerShell の起動に 1〜2 秒かかるので、同じプロセスの中で使い回す */
const idleKeepers: Keeper[] = [];
const IDLE_KEEPERS_MAX = 4;
/** この機械ではジョブを使えないと分かったときの理由。コマンドごとに見張り役を起動し直さない */
let unavailableReason: string | null = null;

const noJob = (reason: string): string =>
  `ジョブオブジェクトを使えないので（${reason}）、コマンドラインに worktree のパスを含むものだけを探しました`;

/**
 * 見張り役の PowerShell に渡す引数。Windows のコマンドラインには長さの上限（32,767 文字）があるので、台本の字下げを削る
 * （https://learn.microsoft.com/windows/win32/api/processthreadsapi/nf-processthreadsapi-createprocessw 、取得日 2026-12-25）
 */
export function keeperArgs(): string[] {
  const script = KEEPER_SCRIPT.replace(/^ +/gm, "");
  return ["-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];
}

/** 見張り役を起動する。args はテストで差し替える */
export async function spawnKeeper(
  args: readonly string[] = keeperArgs(),
): Promise<Keeper | { readonly unavailable: string }> {
  if (unavailableReason !== null) return { unavailable: unavailableReason };
  let child: ChildProcess;
  try {
    child = spawnPowerShell(args);
  } catch (error) {
    // 引数が長すぎるときなど、起動の前に投げるもの
    return {
      unavailable: noJob(`PowerShell の見張り役を起動できません: ${(error as Error).message}`),
    };
  }
  child.stdin?.on("error", () => {});
  // 待っている見張り役のせいで Okloom が終わらなくならないようにする。答えを待つ間は、待つ側の時計が残る
  child.unref();
  for (const stream of [child.stdin, child.stdout]) (stream as Partial<Socket> | null)?.unref?.();
  const next = lineReader(child);
  const end = (): void => {
    child.stdin?.end();
  };
  const first = await next();
  if (first !== "ready") {
    end();
    const reason =
      first === null
        ? "PowerShell の見張り役を起動できません"
        : first.replace(/^unavailable\s*/, "");
    const unavailable = noJob(reason);
    if (first !== null) unavailableReason = unavailable;
    return { unavailable };
  }
  return {
    pid: child.pid,
    ask: async (command) => {
      if (child.stdin === null || child.stdin.destroyed || child.exitCode !== null) return null;
      child.stdin.write(`${command}\n`);
      return next();
    },
    end,
  };
}

/** 新しいジョブを持つ見張り役。待っているものがあれば使う */
async function takeKeeper(flags: number): Promise<Keeper | { readonly unavailable: string }> {
  for (let idle = idleKeepers.pop(); idle !== undefined; idle = idleKeepers.pop()) {
    if ((await idle.ask(`reset ${flags}`)) === "ok") return idle;
    idle.end();
  }
  const keeper = await spawnKeeper();
  if ("unavailable" in keeper || flags === KILL_ON_JOB_CLOSE) return keeper;
  const answer = await keeper.ask(`reset ${flags}`);
  if (answer === "ok") return keeper;
  keeper.end();
  return { unavailable: `ジョブを作れません（${answer ?? "見張り役が終わりました"}）` };
}

/**
 * Windows で、ジョブを持つ見張り役を用意する。ジョブを使えなければ理由を返す（言語制限モード・PowerShell が
 * ないなど）。Windows 以外では呼ばない。command（プロジェクトのコマンド）なら、自分からジョブを抜ける道具を許し、見張り役が
 * 終わっても中のものを止めない。ほかは、抜けることを許さず、Okloom が落ちて見張り役が終われば中のものも終わる
 */
export async function startJobKeeper(
  options: { readonly command?: boolean } = {},
): Promise<JobKeeper | { readonly unavailable: string }> {
  const keeper = await takeKeeper(options.command === true ? BREAKAWAY_OK : KILL_ON_JOB_CLOSE);
  if ("unavailable" in keeper) return keeper;
  let returned = false;
  const giveBack = async (kill: boolean): Promise<void> => {
    if (returned) return;
    returned = true;
    const ready =
      (!kill || (await keeper.ask("kill")) === "ok") &&
      (await keeper.ask(`reset ${KILL_ON_JOB_CLOSE}`)) === "ok";
    if (ready && idleKeepers.length < IDLE_KEEPERS_MAX) idleKeepers.push(keeper);
    else keeper.end();
  };
  const close = (): void => void giveBack(true);
  return {
    pid: keeper.pid,
    async alive() {
      return (await keeper.ask("ping")) === "ok";
    },
    async assign(pid) {
      const answer = await keeper.ask(`assign ${pid}`);
      return answer === "ok" ? null : (answer ?? "見張り役が終わりました");
    },
    async assignChild(pid) {
      const giveUpAt = Date.now() + CHILD_WAIT_MS;
      for (;;) {
        const listed = await keeper.ask(`children ${pid}`);
        if (listed === null) return "見張り役が終わりました";
        const child = chooseChild(listed, pid);
        if (typeof child === "string") return child;
        if (child !== null) {
          const answer = await keeper.ask(`assign ${child.pid} ${child.born}`);
          return answer === "ok" ? null : (answer ?? "見張り役が終わりました");
        }
        if (Date.now() >= giveUpAt) return "子のプロセスができません";
        await sleep(CHILD_POLL_MS);
      }
    },
    async kill() {
      return (await keeper.ask("kill")) === "ok";
    },
    async empty() {
      const answer = await keeper.ask(`list ${KILL_GRACE_MS}`);
      const listed = answer === null ? "" : readJobList(answer, process.pid);
      if (typeof listed === "string" || !listed.settled || listed.rows === null) return false;
      return listed.processes.length === 0;
    },
    async stopAll(graceMs, places = false) {
      const stopped = await stopJob(keeper.ask, graceMs, places);
      close();
      return stopped;
    },
    close,
    release: () => void giveBack(false),
  };
}

/** ジョブに残ったものを読み、すべて止める（JobKeeper の stopAll）。ask は見張り役への問い合わせ */
export async function stopJob(
  ask: Keeper["ask"],
  graceMs: number,
  places: boolean,
): ReturnType<JobKeeper["stopAll"]> {
  const list = async (): Promise<JobList | string> => {
    const listed = await ask(`list ${graceMs}`);
    return listed === null
      ? "ジョブを読めません（見張り役が終わりました）"
      : readJobList(listed, process.pid);
  };
  const found = await list();
  if (typeof found === "string") return { processes: [], handled: [], rows: null, error: found };
  const pids = found.processes.map((item) => item.pid);
  const where =
    places && pids.length > 0
      ? readPlaces(
          await ask(`where ${Buffer.from(PLACE_READER).toString("base64")} ${pids.join(" ")}`),
        )
      : null;
  // 場所を読むまでに自分で終わったものは、終わる前に子を起動していることがある。ジョブをもう一度だけ読み、新しいものを加える
  const again = pids.some((pid) => where?.get(pid) === "ended") ? await list() : null;
  const later = again === null || typeof again === "string" ? null : again;
  const known = new Set([...pids, ...found.uncounted]);
  const processes = [
    ...found.processes,
    ...(later?.processes ?? []).filter((item) => !known.has(item.pid)),
  ];
  const uncounted = [
    ...found.uncounted,
    ...(later?.uncounted ?? []).filter((pid) => !known.has(pid)),
  ];
  const all = [...processes.map((item) => item.pid), ...uncounted];
  const answer = await ask(["stop", graceMs, ...all].join(" "));
  // 見張り役が答えなければ、OS がジョブごと止める。残ったかは PID で見る
  const left = new Set(
    answer?.startsWith("left") === true
      ? answer.split(" ").slice(1).map(Number)
      : await waitForExit(all, graceMs),
  );
  // 自分で終わったものは数えない。もう一度読めなかったときと、まだジョブにいるか止めた後も残っているものは数える
  const gone = (pid: number): boolean =>
    where?.get(pid) === "ended" &&
    later !== null &&
    !later.processes.some((item) => item.pid === pid) &&
    !left.has(pid);
  const whereOf = (pid: number): ProcessWhere | undefined => {
    const read = where?.get(pid);
    return read === "ended" ? undefined : read;
  };
  return {
    processes: processes
      .filter((item) => !gone(item.pid))
      .map((item) => ({
        ...item,
        stopped: !left.has(item.pid),
        ...(where === null ? {} : { where: whereOf(item.pid) }),
      })),
    handled: [...uncounted, ...found.ended, ...(later?.ended ?? []), ...pids.filter(gone)],
    rows: found.rows,
    error: jobWarning(
      found.settled && (later?.settled ?? true),
      uncounted.filter((pid) => left.has(pid)),
    ),
  };
}

// ---- コマンド 1 つの見張り ----

/** `ps` の etime（`[[日-]時:]分:秒`）を秒にする。読めなければ null */
export function etimeSeconds(text: string): number | null {
  const match = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(text.trim());
  if (match === null) return null;
  const [, days, hours, minutes, seconds] = match.map((part) => Number(part ?? 0));
  return ((days ?? 0) * 24 + (hours ?? 0)) * 3600 + (minutes ?? 0) * 60 + (seconds ?? 0);
}

/** 動いている子を、親子でたどれる子孫ごと止める（Windows） */
function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
    windowsHide: true,
    timeout: PROBE_TIMEOUT_MS,
  });
}

/** pids のうち、startedAt（ミリ秒）より前から動いているものと、開始時刻を読めないものを除く */
export function startedSince(pids: readonly number[], startedAt: number): number[] {
  if (pids.length === 0) return [];
  if (process.platform === "win32") {
    const times = windowsStartTimes(pids, PROBE_TIMEOUT_MS);
    return pids.filter((pid) => (times.get(pid) ?? 0) >= startedAt);
  }
  const ps = spawnSync("ps", ["-o", "pid=", "-o", "etime=", "-p", pids.join(",")], {
    cwd: tmpdir(),
    encoding: "utf8",
    timeout: PROBE_TIMEOUT_MS,
  });
  if (typeof ps.stdout !== "string") return [];
  // etime は秒の単位なので、1 秒の余りを見る
  const limit = (Date.now() - startedAt) / 1000 + 1;
  return ps.stdout.split("\n").flatMap((line) => {
    const [pid, etime] = line.trim().split(/\s+/);
    const seconds = etimeSeconds(etime ?? "");
    return seconds !== null && seconds <= limit ? [Number(pid)] : [];
  });
}

/** コマンドをシェルで起動する。標準入力は空 */
export function spawnShell(command: string, options: ShellOptions, gate = false): ChildProcess {
  return spawn(command, {
    ...options,
    shell: true,
    stdio: [gate ? "pipe" : "ignore", "pipe", "pipe"],
    // プロセスグループごと止めるため。Windows はジョブか taskkill /T で子孫を止める
    detached: process.platform !== "win32",
    windowsHide: true,
  });
}

/** cmd.exe の 1 行の上限（8191 文字）に、門の分の余りを見たもの */
export const GATED_COMMAND_MAX = 7_500;

/**
 * 標準入力に 1 行届くまで待ってから、環境変数のコマンドを動かすシェルの行（Windows）。
 *
 * Node.js は起動した子を、Node.js が終わると中のものを止めるジョブに入れる（その子の子孫は入らない）。子をそのまま見張りの
 * ジョブに入れると、2 つのジョブが入れ子になり、子孫も Node.js と一緒に止まる。そこで、子のシェルにもう 1 つシェルを起動
 * させ、見張りのジョブにはそちらだけを、コマンドを動かす前に入れる。
 * コマンドは、読み解いた後に置き換わる `!名前!` で渡すので、記号は 1 度しか読まれない
 */
function gatedShellLine(shell: string): string {
  return `"${shell}" /d /v:on /s /c "set /p OKLOOM_SHELL_GATE=&<nul "${shell}" /d /v:off /s /c "!${GATED_COMMAND_ENV}!""`;
}

/** 見張りのジョブに入れるのを待つ上限。超えたら、入れられなかったものとしてコマンドを動かす */
const ASSIGN_LIMIT_MS = 30_000;

async function withLimit(work: Promise<string | null>): Promise<string | null> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<string>((done) => {
    timer = setTimeout(() => done("時間内にジョブに入れられません"), ASSIGN_LIMIT_MS);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

type ShellOptions = { readonly cwd: string; readonly env: NodeJS.ProcessEnv };

/** コマンド 1 つを子孫ごと止めるための用意（bounded-child.ts に渡す） */
export type CommandGuard = {
  /** コマンドをシェルで起動する。started は呼ばなくてよい */
  readonly spawnShell: (command: string, options: ShellOptions) => ChildProcess;
  /** シェルを通さずに起動した直後に、起動したプロセスを渡す */
  readonly started: (child: ChildProcess) => void;
  readonly bounds: Pick<Bounds, "killAll" | "stopRest" | "confirmEnd" | "gate">;
  /** 見張り役のプロセス（Windows でジョブを使うときだけ） */
  readonly keeperPid: number | undefined;
  /** 結果が出た後に呼ぶ。出力の口を持たずに残ったものは止めない */
  readonly release: () => void;
};

/**
 * Okloom が落ちたら一緒に終わらせるコマンドの組（Windows のステージングの段。decisions.md「#468」）。後から片付ける側が、
 * 段のコマンドがもう動いていないと言えるよう、見張り役の様子を record に渡して残す。段が終わるまで見張り役を手放さないので、
 * 前のコマンドが残したものも、Okloom が落ちれば一緒に終わる
 */
export type CommandTie = {
  /** コマンドを起動する前に呼ぶ。見張りに入れるまでは、確かめられないものとする */
  readonly starting: () => void;
  /** 見張り役の下に入れたコマンドを、動かす直前に呼ぶ */
  readonly tied: (keeperPid: number | undefined) => void;
  /** コマンドの結果が出た後に、見張り役を預ける */
  readonly hold: (job: JobKeeper) => void;
  /** 段の終わりに呼ぶ。何も残っていないかを確かめて、見張り役を手放す */
  readonly end: () => Promise<void>;
};

export function tieCommands(record: (mark: CommandsMark) => void): CommandTie {
  const keepers: TiedKeeper[] = [];
  const held: JobKeeper[] = [];
  /** 起動したコマンドを、まだ見張りに入れていない */
  let untied = false;
  /** 見張りに入れられなかったコマンドが、この段の中にあった。後のコマンドを入れられても、残っていないとは言えない */
  let missed = false;
  return {
    starting: () => {
      missed ||= untied;
      untied = true;
      record({ state: "unconfirmed" });
    },
    tied: (pid) => {
      if (pid === undefined) return;
      untied = false;
      keepers.push({ pid, at: Date.now() });
      if (!missed) record({ state: "tied", keepers: [...keepers] });
    },
    hold: (job) => void held.push(job),
    end: async () => {
      if (held.length === 0) return;
      const empty = await Promise.all(held.map((job) => job.empty()));
      // 残せなければ手放さない（残ったものは、Okloom と一緒に終わる）
      const ended = !missed && !untied && empty.every(Boolean);
      record({ state: ended ? "ended" : "unconfirmed" });
      for (const job of held.splice(0)) job.release();
    },
  };
}

/**
 * プロジェクトのコマンドを子孫ごと止める用意をする。起動の前に呼ぶ（decisions.md「#441」）。
 * - Windows：ジョブに入れる。途中の親が先に終わった子孫も止められる
 * - どの OS でも：Okloom が作った worktree の中で動かすなら、それでも口が閉じないときに、worktree の中のものを探して止める。
 *   利用者のチェックアウトでは、利用者のプロセスと見分けられないので探さない
 *
 * tie を渡すと、Windows では、Okloom が落ちたときにコマンドも一緒に終わる（tieCommands）
 */
export async function guardCommand(cwd: string, tie?: CommandTie): Promise<CommandGuard> {
  const root = guardedWorktreeOf(cwd)?.root ?? null;
  const keeper =
    process.platform === "win32" ? await startJobKeeper({ command: tie === undefined }) : null;
  const job = keeper === null || "unavailable" in keeper ? null : keeper;
  let assigned: Promise<string | null> = Promise.resolve("起動していません");
  let open: () => void = () => {};
  let gated = false;
  /** 動き始めた後にジョブに入れたもの。入れる前に起動された子孫は、ジョブの外にいる */
  let late: ChildProcess | null = null;
  const assignLate = (child: ChildProcess): void => {
    if (job === null || child.pid === undefined) return;
    late = child;
    assigned = job.assign(child.pid);
  };
  const startedAt = Date.now();
  const shell = process.env.comspec ?? "";
  return {
    spawnShell: (command, options) => {
      tie?.starting();
      if (
        job === null ||
        !/^[^"%!&<>|^]+\\cmd\.exe$/i.test(shell) ||
        command.length > GATED_COMMAND_MAX
      ) {
        const child = spawnShell(command, options);
        assignLate(child);
        return child;
      }
      const env = { ...options.env, [GATED_COMMAND_ENV]: command };
      const child = spawnShell(gatedShellLine(shell), { ...options, env }, true);
      child.stdin?.on("error", () => {});
      if (child.pid !== undefined) assigned = withLimit(job.assignChild(child.pid));
      gated = true;
      open = () => void child.stdin?.end("\r\n");
      return child;
    },
    started: assignLate,
    bounds: {
      ...(job === null
        ? {}
        : {
            killAll: async () => {
              if ((await assigned) !== null) return false;
              // ジョブを先に止めると親がいなくなり、ジョブの外の子孫を親子でたどれなくなる
              if (late !== null) killTree(late);
              return job.kill();
            },
            // ジョブに入っていないコマンドは、見張り役が落ちても止められない
            confirmEnd: async () => (await assigned) !== null || (await job.alive()),
            // 入れられなくても、コマンドは動かす（止めるときは taskkill /T を使う）
            gate: {
              prepare: async () => {
                if (gated && (await assigned) === null) tie?.tied(job.pid);
              },
              open: () => open(),
            },
          }),
      ...(root === null
        ? {}
        : {
            stopRest: async () => {
              const { found } = findProcessesIn(root, new Set());
              await stopFound(
                startedSince(
                  found.map((item) => item.pid),
                  startedAt,
                ),
                KILL_GRACE_MS,
              );
            },
          }),
    },
    keeperPid: job?.pid,
    release: () => {
      if (job === null) return;
      if (tie === undefined) job.release();
      else tie.hold(job);
    },
  };
}
