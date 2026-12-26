// 起動したコマンドを、決めた上限の中で必ず終える（docs/decisions.md「#441」）。プロジェクトのコマンドを起動する所は、
// ランナー（packages/cli/src）も hook も、ここを通して結果を待つ。
//
// コマンドの出力の口が閉じるのは、口を受け継いだ子孫がすべて終わったとき。シェルが先に終わって子孫が残ると、`close` は
// 来ない。そこで次のどれかになったら子孫ごと止め、止まらなくても口を閉じて結果を返す。
// - 時間の上限を過ぎた
// - 出力が量の上限を超えた
// - 出力を書いているログ（log）に書けなくなった
// - コマンドは終わったのに、出力の口を持ったプロセスが DRAIN_MS の後も残っている（コマンドの合否は、終了コードのまま）
//
// 止め方は、止める合図 → KILL_GRACE_MS の猶予 → 強制 → KILL_GRACE_MS の猶予。Windows は猶予なしで止める。
// 出力の口を持たずに残ったもの（ビルドの道具の常駐のプロセスなど）には触れない。
//
// プラグインは npm の依存もビルドも持てないので、Node.js だけで書く。正本は plugin/lib/ で、packages/cli/src/ は写し。

import { type ChildProcess, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import type { Readable, Writable } from "node:stream";

/** 止める合図の後、強制的に止めるまでの猶予。強制的に止めた後、口が閉じるのを待つ時間も同じ */
export const KILL_GRACE_MS = 5_000;
/**
 * コマンドが終わった後、出力の口が閉じるのを待つ時間。GitHub Actions の @actions/exec の待ち（10 秒）に合わせた
 * （https://github.com/actions/toolkit/blob/main/packages/exec/src/toolrunner.ts 、取得日 2026-12-25）
 */
export const DRAIN_MS = 10_000;
/**
 * 標準出力と標準エラー出力を合わせた量の上限。GitLab のジョブのログの上限の既定（100 MB。超えたジョブは失敗）に合わせた
 * （https://docs.gitlab.com/administration/instance_limits/ 、取得日 2026-12-25）
 */
export const OUTPUT_LIMIT_BYTES = 100 * 1024 * 1024;
const PROBE_TIMEOUT_MS = 10_000;
/** 呼ぶ側が渡した処理（killAll・stopRest・confirmEnd）を待つ上限 */
const STOP_TIMEOUT_MS = 60_000;

export type Bounds = {
  /** 時間の上限。null なら、コマンドが終わるまで待つ */
  readonly timeoutMs: number | null;
  /** 量の上限。null なら量では止めない（呼ぶ側が末尾だけを持つとき）。省略時は OUTPUT_LIMIT_BYTES */
  readonly maxOutputBytes?: number | null;
  readonly graceMs?: number;
  readonly drainMs?: number;
  /**
   * コマンドが終わった後も口を持って残るものを止めずに、口だけを閉じる。呼ぶ側が続けて自分で探して止め、記録するときに使う
   */
  readonly leaveHolders?: boolean;
  /** 子孫ごと止める方法（Windows のジョブ）。止められたら true。渡さなければ taskkill /T */
  readonly killAll?: () => Promise<boolean>;
  /**
   * コマンドが自分で終わったと言えるかを、結果を返す前に確かめる。見張りが先に落ちると、止められたコマンドの終了コードが
   * 0 に見えることがある。true でなければ、終了コードを見せない
   */
  readonly confirmEnd?: () => Promise<boolean>;
  /** プロセスグループと親子をたどっても口が閉じないときに、残ったものを探して止める */
  readonly stopRest?: () => Promise<void>;
  /**
   * 起動した子が、開けるまでコマンドを始めないとき（Windows の見張り。leftover-processes.ts）。用意ができたら、開始の時刻を
   * 取って時間の上限を数え始めてから、開ける。用意の時間は、コマンドの時間にも上限にも入れない
   */
  readonly gate?: { readonly prepare: () => Promise<void>; readonly open: () => void };
  /** 時計（ミリ秒）。テストで差し替える */
  readonly now?: () => number;
  /** killAll・stopRest・confirmEnd のそれぞれを待つ上限。省略時は STOP_TIMEOUT_MS */
  readonly stopTimeoutMs?: number;
  /** 呼ぶ側から止める（起動したままにするサーバーを止めるとき） */
  readonly signal?: AbortSignal;
  /**
   * 受け取った出力を書いているファイル。書き込みが追いつかない間は読むのを待ち、出力をメモリーにためない。書けなくなったら
   * コマンドを止める（docs/decisions.md「#461」）
   */
  readonly log?: Writable;
  readonly onStdout?: (chunk: Buffer) => void;
  readonly onStderr?: (chunk: Buffer) => void;
};

export type BoundedEnd = {
  /**
   * 終了コード。時間か量の上限で止めたものと、ログに書けずに止めたものと、自分で終わったか分からないもの（lost）は、止め方で変わる値を見せず、必ず
   * null にする
   */
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  /** 出力が量の上限を超えたので止めた */
  readonly overflowed: boolean;
  /** ログに書けなくなったので止めた */
  readonly logFailed: boolean;
  /** コマンドが終わった後も、出力の口を持ったプロセスが残っていた */
  readonly held: boolean;
  /** 止めきれなかったプロセスが残っている。口を閉じて、待たずに返した */
  readonly unstopped: boolean;
  /** 見張りが途中で落ち、コマンドが最後まで動いたか分からない */
  readonly lost: boolean;
  /** コマンドが動き始めてから、終わって口が閉じる（held なら、終わる）までの時間（ミリ秒） */
  readonly elapsedMs: number;
  /** 起動できなかったときのエラー */
  readonly spawnError: string | null;
};

/** start・start /b と、-RedirectStandardOutput を付けた Start-Process は、出力を向けても、起動したものが元の口を受け継ぐ */
const WINDOWS_START =
  "（Windows の start では、向けても口が残ります。`powershell -Command \"Start-Process -WindowStyle Hidden cmd '/c <コマンド> > <ファイル> 2>&1'\"` の形で起動してください）";

/** 上限で止めたことと直し方の説明。ログに書き、失敗の理由として見せる。書くことがなければ null */
export function boundNote(
  end: Pick<BoundedEnd, "overflowed" | "held" | "unstopped" | "lost">,
  bounds: Pick<Bounds, "maxOutputBytes" | "drainMs"> = {},
): string | null {
  const notes: string[] = [];
  if (end.overflowed) {
    const limit = bounds.maxOutputBytes ?? OUTPUT_LIMIT_BYTES;
    const shown =
      limit >= 1024 * 1024 ? `${Math.round(limit / 1024 / 1024)} MiB` : `${limit} バイト`;
    notes.push(
      `出力が上限（${shown}）を超えたので止めました。コマンドの出力を減らすか、出力をファイルに向けてください`,
    );
  } else if (end.held) {
    const seconds = Math.round((bounds.drainMs ?? DRAIN_MS) / 1000);
    notes.push(
      `コマンドは終わりましたが、出力の口を持ったままのプロセスが残っていたので、${seconds} 秒待って打ち切りました。コマンドの後も動かし続けるものは、その出力をファイルに向けて起動してください${process.platform === "win32" ? WINDOWS_START : ""}`,
    );
  }
  if (end.lost) {
    notes.push(
      "コマンドの見張りが途中で終わり、最後まで動いたか分からないので、失敗として扱います。もう一度動かしてください",
    );
  }
  if (end.unstopped) {
    notes.push("止めきれなかったプロセスが残っています");
  }
  return notes.length === 0 ? null : notes.join("。");
}

type Row = {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  readonly stat: string;
};

/** プロセスの一覧（POSIX だけ）。ps がないなどで読めなければ空 */
function processRows(): Row[] {
  const ps = spawnSync("ps", ["-A", "-o", "pid=", "-o", "ppid=", "-o", "pgid=", "-o", "stat="], {
    cwd: tmpdir(),
    encoding: "utf8",
    timeout: PROBE_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (typeof ps.stdout !== "string") return [];
  return ps.stdout.split("\n").flatMap((line) => {
    const [pid, ppid, pgid, stat] = line.trim().split(/\s+/);
    const row = { pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), stat: stat ?? "" };
    return Number.isInteger(row.pid) && row.pid > 0 && Number.isInteger(row.ppid) ? [row] : [];
  });
}

/**
 * root から起動されたもの。親子をたどれるものと、root のプロセスグループに残ったもの（root が先に終わると、親子では
 * たどれない）。別のグループやセッションに移った子孫（Playwright が detached で起動する webServer など）も、親が
 * 残っていれば親子で見つかる
 */
function descendantsOf(root: number, rows: readonly Row[]): number[] {
  const found = new Set<number>();
  const queue = [root];
  for (const row of rows) {
    if (row.pgid === root && row.pid !== root) queue.push(row.pid);
  }
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    if (found.has(next)) continue;
    found.add(next);
    for (const row of rows) if (row.ppid === next) queue.push(row.pid);
  }
  found.delete(root);
  found.delete(process.pid);
  return [...found];
}

/** まだ動いているもの（POSIX だけ）。終わったが親に回収されていないもの（ゾンビ）は、もう何も持たないので除く */
function stillRunning(pids: readonly number[]): number[] {
  const alive = pids.filter((pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  });
  if (alive.length === 0) return alive;
  const zombies = new Set(
    processRows()
      .filter((row) => row.stat.startsWith("Z"))
      .map((row) => row.pid),
  );
  return alive.filter((pid) => !zombies.has(pid));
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

/** 止める処理が返らないときも、待ち続けない。返らなければ undefined */
async function withinLimit<T>(
  work: Promise<T> | undefined,
  limitMs = STOP_TIMEOUT_MS,
): Promise<T | undefined> {
  if (work === undefined) return undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<undefined>((done) => {
        timer = setTimeout(() => done(undefined), limitMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 起動した子を見張り、終わるか、上限で止めるまで待つ。必ず返す。POSIX では、子を detached（別のプロセスグループ）で
 * 起動しておく。標準出力と標準エラー出力は、ここで読んで onStdout・onStderr に渡す
 */
export function boundChild(child: ChildProcess, bounds: Bounds): Promise<BoundedEnd> {
  const graceMs = bounds.graceMs ?? KILL_GRACE_MS;
  const maxOutputBytes =
    bounds.maxOutputBytes === undefined ? OUTPUT_LIMIT_BYTES : bounds.maxOutputBytes;
  const posix = process.platform !== "win32";
  return new Promise((resolve) => {
    let timedOut = false;
    let overflowed = false;
    let logFailed = false;
    let held = false;
    let survived = false;
    let spawnError: string | null = null;
    let exited = false;
    let closed = false;
    let stopping = false;
    let settled = false;
    let finishing = false;
    let lost = false;
    let bytes = 0;
    let onClosed: () => void = () => {};
    const closing = new Promise<void>((done) => {
      onClosed = done;
    });
    let drain: NodeJS.Timeout | undefined;
    let timer: NodeJS.Timeout | undefined;
    const now = bounds.now ?? (() => performance.now());
    let startedAt: number | null = null;
    let endedAt: number | null = null;

    const settle = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(drain);
      if (!closed) {
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
      }
      const cut = timedOut || overflowed || logFailed;
      resolve({
        exitCode: child.pid === undefined || cut || lost ? null : child.exitCode,
        signal: child.signalCode ?? (cut ? "SIGKILL" : null),
        timedOut,
        overflowed,
        logFailed,
        held,
        unstopped: stopping && (survived || !closed),
        lost,
        elapsedMs: startedAt === null ? 0 : (endedAt ?? now()) - startedAt,
        spawnError,
      });
    };

    /** 自分で終わったと言えるかを確かめてから、結果を返す */
    const finish = async (): Promise<void> => {
      if (finishing || settled) return;
      finishing = true;
      clearTimeout(timer);
      clearTimeout(drain);
      if (!timedOut && !overflowed && !logFailed && bounds.confirmEnd !== undefined) {
        try {
          lost = (await withinLimit(bounds.confirmEnd(), bounds.stopTimeoutMs)) !== true;
        } catch {
          lost = true;
        }
      }
      settle();
    };

    /** 口が閉じるのを、上限まで待つ */
    const waitClosed = async (ms: number): Promise<void> => {
      if (closed) return;
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        closing,
        new Promise<void>((done) => {
          timer = setTimeout(done, ms);
        }),
      ]);
      clearTimeout(timer);
    };

    /** 止めたものがすべて終わり、口が閉じるのを、上限まで待つ */
    const waitGone = async (pids: readonly number[]): Promise<number[]> => {
      const deadline = Date.now() + graceMs;
      await waitClosed(graceMs);
      let left = stillRunning(pids);
      while (left.length > 0 && Date.now() < deadline) {
        await new Promise((done) => setTimeout(done, 100));
        left = stillRunning(left);
      }
      return left;
    };

    const stopPosix = async (): Promise<void> => {
      if (child.pid === undefined) return;
      const rows = processRows();
      const pids = descendantsOf(child.pid, rows);
      if (!exited) pids.push(child.pid);
      // 一覧を読めなければ、残ったものを数えられないので、口が閉じたかだけで決めて、グループに送る
      const blind = rows.length === 0;
      if (pids.length === 0 && !blind) return;
      // プロセスグループにも送る（一覧を読んだ後に増えたもの）。グループに誰かいる間、その番号は使い回されない
      signalAll([-child.pid, ...pids], "SIGTERM");
      const left = await waitGone(pids);
      if (left.length === 0 && (closed || !blind)) return;
      signalAll([-child.pid, ...left], "SIGKILL");
      survived = (await waitGone(left)).length > 0;
    };

    const stopWindows = async (): Promise<void> => {
      const done = (await withinLimit(bounds.killAll?.(), bounds.stopTimeoutMs)) ?? false;
      if (!done && child.pid !== undefined && !exited) {
        spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
          windowsHide: true,
          timeout: PROBE_TIMEOUT_MS,
        });
      }
      await waitClosed(graceMs);
    };

    const stop = async (): Promise<void> => {
      if (stopping || finishing || settled) return;
      stopping = true;
      clearTimeout(timer);
      clearTimeout(drain);
      try {
        if (posix) await stopPosix();
        else await stopWindows();
        if (!closed && bounds.stopRest !== undefined) {
          await withinLimit(bounds.stopRest(), bounds.stopTimeoutMs);
          await waitClosed(graceMs);
        }
      } catch {
        // 止められなくても、口を閉じて結果を返す（unstopped で伝える）
      }
      await finish();
    };

    /** コマンドを始める。用意の間に終わったか止めたものは、始めない */
    const begin = (): void => {
      if (exited || closed || stopping || settled) return;
      startedAt = now();
      if (bounds.timeoutMs !== null) {
        timer = setTimeout(() => {
          timedOut = true;
          void stop();
        }, bounds.timeoutMs);
      }
      bounds.gate?.open();
    };

    const { log } = bounds;
    let waitingLog = false;
    const waitLog = (): void => {
      if (waitingLog || log === undefined || !log.writableNeedDrain) return;
      waitingLog = true;
      child.stdout?.pause();
      child.stderr?.pause();
    };
    const resumeReading = (): void => {
      if (!waitingLog) return;
      waitingLog = false;
      child.stdout?.resume();
      child.stderr?.resume();
    };
    /** 書けなくなったログの drain は来ない。読むのを再開して（書く側が止まって終わらないのを避ける）、止める */
    const failLog = (): void => {
      if (logFailed || settled) return;
      logFailed = true;
      resumeReading();
      void stop();
    };
    log?.on("drain", resumeReading);
    log?.once("error", failLog);
    log?.once("close", failLog);
    const read = (stream: Readable | null, give: ((chunk: Buffer) => void) | undefined): void => {
      stream?.on("data", (chunk: Buffer) => {
        // 止めると決めた後も読み続ける（読むのをやめると、書く側が止まって終わらない）が、渡さない
        if (overflowed || logFailed || settled) return;
        bytes += chunk.length;
        if (maxOutputBytes === null || bytes <= maxOutputBytes) {
          give?.(chunk);
          waitLog();
          return;
        }
        give?.(chunk.subarray(0, Math.max(0, chunk.length - (bytes - maxOutputBytes))));
        overflowed = true;
        void stop();
      });
      stream?.on("error", () => {});
    };
    bounds.signal?.addEventListener("abort", () => void stop(), { once: true });
    read(child.stdout, bounds.onStdout);
    read(child.stderr, bounds.onStderr);

    // コマンドを始める前に書けなくなっていれば、始めない
    if (log?.destroyed === true) failLog();
    else if (bounds.gate === undefined) begin();
    else void bounds.gate.prepare().then(begin, begin);

    child.on("error", (error) => {
      spawnError = error.message;
      if (child.pid === undefined) settle();
    });
    child.on("exit", () => {
      exited = true;
      endedAt = now();
      if (stopping || closed) return;
      clearTimeout(timer);
      drain = setTimeout(() => {
        held = true;
        if (bounds.leaveHolders === true) void finish();
        else void stop();
      }, bounds.drainMs ?? DRAIN_MS);
    });
    child.on("close", () => {
      closed = true;
      if (!held) endedAt = now();
      onClosed();
      if (!stopping) void finish();
    });
  });
}
