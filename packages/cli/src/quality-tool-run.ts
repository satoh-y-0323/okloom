/**
 * テストの品質の段（docs/decisions.md「#347」）の道具を、シェルを通さずに動かす。
 *
 * ゲートのコマンドと同じく、クラウドの認証情報（cloud-env.ts）とランナーの内部の環境変数（projectCommandEnv）を除いた
 * 環境で起動し、時間の上限を超えたら子孫ごと止める。cleanupDirs を渡せば、道具が終わった後に、その中で起動されたまま
 * 残ったプロセスを止める（runClaude と同じ leftover-processes.ts。Windows はジョブオブジェクトにも入れる）。
 * ミューテーションの道具はプロジェクトのテストを動かすので、テストが起動したサーバーなどが残らないようにする。
 *
 * sandbox を渡せば、サンドボックスで包んでシェルで起動する（docs/decisions.md「#372」）。道具を取ってきて置く場所は、
 * 包む側（sandbox.ts の toolCacheEnv）が起動ごとの空の場所に移し、成功・失敗・時間切れのどれでも、終わったら消す。
 * 中で落ちた出力に、中では動かないと分かっているもの（スタックパックの knownFailures）の印があれば、その原因と直し方を
 * 理由に添える（docs/decisions.md「#426」）
 */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { type Bounds, boundChild, boundNote } from "./bounded-child.ts";
import { withoutCloudCredentials } from "./cloud-env.ts";
import { projectCommandEnv, readTokenRedactor } from "./config.ts";
import {
  type JobKeeper,
  type LeftoverProcess,
  startJobKeeper,
  sweepLeftoverProcesses,
} from "./leftover-processes.ts";
import { createOutputRedactor } from "./redact.ts";
import { writeInside } from "./safe-write.ts";
import { type CommandWrapper, quoteArgv, type SandboxSession } from "./sandbox.ts";

export type ToolRun =
  | { readonly kind: "ok"; readonly stdout: string }
  | {
      readonly kind: "unavailable" | "failed" | "timeout";
      readonly reason: string;
      /** サンドボックスの中では動かないと分かっているもので落ちた（理由に原因と直し方を添えてある） */
      readonly sandboxUnsupported?: true;
      /** サンドボックスが止めた操作の記録か、その手がかりがある */
      readonly sandboxDenied?: true;
    };

export type ToolRunOptions = {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  /** 標準出力とエラー出力を残すファイル */
  readonly logPath: string;
  /** 道具が終わった後に、残ったプロセスを探して止めるディレクトリ。渡さなければ探さない */
  readonly cleanupDirs?: readonly string[];
  /** 道具を包むサンドボックス。null なら包まない */
  readonly sandbox: CommandWrapper | null;
  /** 中で落ちた出力（logPath）から、原因と直し方を探す（sandbox.ts の failureNote）。渡さなければ探さない */
  readonly explain?: SandboxSession["failureNote"] | undefined;
  /** 道具の終わらせ方の上限。渡さなければ bounded-child.ts の既定の値（テストが短い値を渡す） */
  readonly limits?: Pick<Bounds, "drainMs">;
};

export type ToolRunResult = ToolRun & {
  /** 止めた・止められなかった残りのプロセス（cleanupDirs を渡したときだけ） */
  readonly leftoverProcesses: readonly LeftoverProcess[];
  /** 残りのプロセスの探し方が欠けた理由 */
  readonly leftoverWarning: string | null;
};

/** シェルが、コマンドが見つからないときに返す終了コード（POSIX） */
const COMMAND_NOT_FOUND = 127;

/**
 * 道具を動かす。時間の上限が 0 以下なら動かさずに timeout を返す。ログを書けなければ（ディスクの空きがないなど）、残った
 * プロセスを片付けてから例外にする
 */
export async function runQualityTool(
  argv: readonly string[],
  options: ToolRunOptions,
): Promise<ToolRunResult> {
  const sandbox = options.sandbox ?? null;
  if (sandbox === null || argv.length === 0 || options.timeoutMs <= 0) {
    return await runTool(argv, options, null);
  }
  const wrapped = await sandbox.wrap(quoteArgv(argv));
  let run: ToolRunResult;
  try {
    // 外で動かす段（設定の sandbox.outside）は、記録と置き場所のほかは、包まないときと同じ形で起動する
    run = await runTool(
      argv,
      { ...options, env: { ...options.env, ...wrapped.env } },
      sandbox.inside ? wrapped.command : null,
    );
  } finally {
    wrapped.finish();
  }
  if (run.kind !== "failed" || !sandbox.inside) return run;
  const note = (await options.explain?.(options.logPath)) ?? null;
  if (note?.unsupported === true) {
    return { ...run, reason: `${run.reason}。${note.text}`, sandboxUnsupported: true };
  }
  return note?.known === true ? { ...run, sandboxDenied: true } : run;
}

/** launched は、包んだときにシェルで起動する 1 行。包まなければ null */
async function runTool(
  argv: readonly string[],
  options: ToolRunOptions,
  launched: string | null,
): Promise<ToolRunResult> {
  const cleanupDirs = options.cleanupDirs ?? [];
  let job: JobKeeper | null = null;
  let jobWarning: string | null = null;
  if (cleanupDirs.length > 0 && process.platform === "win32") {
    const started = await startJobKeeper();
    if ("unavailable" in started) jobWarning = started.unavailable;
    else job = started;
  }
  const { logError, ...run } = await spawnTool(argv, options, job, launched);
  if (cleanupDirs.length === 0) {
    job?.close();
    if (logError !== undefined) throw logError;
    return { ...run, leftoverProcesses: [], leftoverWarning: null };
  }
  const processes: LeftoverProcess[] = [];
  const warnings: string[] = [];
  // Windows でジョブに入れられたなら、道具の子孫はどこにいてもジョブで止まるので、最初のディレクトリだけを探す
  for (const [index, dir] of (job === null ? cleanupDirs : cleanupDirs.slice(0, 1)).entries()) {
    const sweep = await sweepLeftoverProcesses({
      dir,
      // ジョブは最初のディレクトリの片付けで止める（ジョブの中のものは、どのディレクトリにいても道具の子孫）
      job: index === 0 ? job : null,
      jobWarning: index === 0 ? jobWarning : null,
      env: options.env,
    });
    processes.push(...sweep.processes);
    if (sweep.warning !== null) warnings.push(sweep.warning);
  }
  job?.close();
  if (logError !== undefined) throw logError;
  return {
    ...run,
    leftoverProcesses: processes,
    leftoverWarning: warnings.length === 0 ? null : warnings.join("。"),
  };
}

function spawnTool(
  argv: readonly string[],
  options: ToolRunOptions,
  job: JobKeeper | null,
  launched: string | null,
): Promise<ToolRun & { readonly logError?: unknown }> {
  return new Promise((resolvePromise) => {
    const [program, ...args] = argv;
    const { timeoutMs } = options;
    if (program === undefined || timeoutMs <= 0) {
      resolvePromise({ kind: "timeout", reason: "時間の上限に達したので動かしませんでした" });
      return;
    }
    const env = projectCommandEnv(withoutCloudCredentials(options.env), argv.join(" "));
    // 結果として読む標準出力は、渡したトークンの値だけを伏せる（形が崩れないように）。ログと理由の文は、秘密の形も伏せる
    const redact = readTokenRedactor(env) ?? ((text: string) => text);
    const redactLog = createOutputRedactor(options.env, env);
    let stdout = "";
    let stderr = "";
    let child: ChildProcess;
    // Windows の npx・npm などは .cmd で、シェルを通さないと起動できない。そのときだけ引数を引用してシェルで起動する
    const viaShell = process.platform === "win32" && isBatchOnPath(program, options.env);
    try {
      // シェルに渡すときは引数ごとに引用した 1 つのコマンドの文字列にする（引数の配列とシェルは一緒に渡さない）
      child = spawn(
        launched ?? (viaShell ? [program, ...args].map(quoteForCmd).join(" ") : program),
        launched !== null || viaShell ? [] : args,
        {
          shell: launched !== null || viaShell,
          cwd: options.cwd,
          // クラウドの認証情報とランナーの内部の変数を渡さない（gate.ts の executeCommand と同じ）
          env,
          stdio: ["ignore", "pipe", "pipe"],
          detached: process.platform !== "win32",
          windowsHide: true,
        },
      );
    } catch (error) {
      resolvePromise({
        kind: "unavailable",
        reason: `${program} を起動できません: ${String(error)}`,
      });
      return;
    }
    const assigned =
      job === null || child.pid === undefined
        ? Promise.resolve("ジョブに入れていません")
        : job.assign(child.pid);
    const stdoutText = new StringDecoder("utf8");
    const stderrText = new StringDecoder("utf8");
    void boundChild(child, {
      timeoutMs,
      ...options.limits,
      ...(job === null
        ? {}
        : {
            killAll: async () => (await assigned) === null && (await job.kill()),
            confirmEnd: () => job.alive(),
          }),
      // 道具が終わった後に残ったものは、呼ぶ側が探して止め、記録に残す
      leaveHolders: (options.cleanupDirs ?? []).length > 0,
      onStdout: (chunk) => {
        stdout += stdoutText.write(chunk);
      },
      onStderr: (chunk) => {
        stderr += stderrText.write(chunk);
      },
    }).then((end) => {
      const { exitCode, timedOut, spawnError } = end;
      stdout += stdoutText.end();
      stderr += stderrText.end();
      const note = boundNote(end);
      if (note !== null) stderr += `\n(${note})\n`;
      stdout = redact(stdout);
      stderr = redactLog(stderr);
      const shown = redactLog(stdout);
      try {
        writeInside(
          dirname(options.logPath),
          options.logPath,
          `$ ${argv.join(" ")}\n${shown}\n--- stderr ---\n${stderr}`,
        );
      } catch (error) {
        resolvePromise({ kind: "failed", reason: "ログを書けませんでした", logError: error });
        return;
      }
      const tailOf = (text: string): string => text.trim().slice(-1000);
      if (spawnError !== null) {
        resolvePromise({
          kind: "unavailable",
          reason: `${program} を起動できません（入っていないかもしれません）: ${spawnError}`,
        });
      } else if (timedOut) {
        resolvePromise({
          kind: "timeout",
          reason: `時間の上限（${timeoutMs} ミリ秒）を超えました`,
        });
      } else if (end.overflowed || end.held || end.lost) {
        // 途中で切れているかもしれない出力を、結果として読まない
        resolvePromise({ kind: "failed", reason: `${argv.join(" ")}: ${note}` });
      } else if (launched !== null && exitCode === COMMAND_NOT_FOUND) {
        resolvePromise({
          kind: "unavailable",
          reason: `${program} を起動できません（入っていないかもしれません）: ${tailOf(stderr)}`,
        });
      } else if (exitCode !== 0) {
        resolvePromise({
          kind: "failed",
          reason: `${argv.join(" ")} が終了コード ${exitCode} で終わりました: ${tailOf(stderr || shown)}`,
        });
      } else resolvePromise({ kind: "ok", stdout });
    });
  });
}

/**
 * Windows で、program が PATH の上で .cmd・.bat として見つかるか（PATHEXT の順に探し、最初に見つかったもので決める）。
 * パスや拡張子の付いた名前は、拡張子で決める
 */
export function isBatchOnPath(program: string, env: NodeJS.ProcessEnv): boolean {
  const batch = (extension: string): boolean => /^\.(cmd|bat)$/i.test(extension);
  if (/[\\/]/.test(program) || extname(program) !== "") return batch(extname(program));
  const path = env.PATH ?? env.Path ?? "";
  const extensions = (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  for (const dir of path.split(";").filter(Boolean)) {
    for (const extension of extensions) {
      if (existsSync(join(dir, `${program}${extension}`))) return batch(extension);
    }
  }
  return false;
}

/** cmd.exe に渡す 1 つの引数。空白や記号を含めば二重引用符で囲む */
export function quoteForCmd(arg: string): string {
  return /^[\w@.:\\/=+-]+$/.test(arg) ? arg : `"${arg.replaceAll('"', '""')}"`;
}
