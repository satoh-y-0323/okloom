/**
 * テストの品質の段（docs/decisions.md「#347」）の道具を、シェルを通さずに動かす。
 *
 * ゲートのコマンドと同じく、クラウドの認証情報（cloud-env.ts）とランナーの内部の環境変数（projectCommandEnv）を除いた
 * 環境で起動し、時間の上限を超えたら子孫ごと止める。cleanupDirs を渡せば、道具が終わった後に、その中で起動されたまま
 * 残ったプロセスを止める（runClaude と同じ leftover-processes.ts。Windows はジョブオブジェクトにも入れる）。
 * ミューテーションの道具はプロジェクトのテストを動かすので、テストが起動したサーバーなどが残らないようにする
 */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { killTree } from "./claude.ts";
import { withoutCloudCredentials } from "./cloud-env.ts";
import { projectCommandEnv } from "./config.ts";
import {
  type JobKeeper,
  type LeftoverProcess,
  startJobKeeper,
  sweepLeftoverProcesses,
} from "./leftover-processes.ts";

export type ToolRun =
  | { readonly kind: "ok"; readonly stdout: string }
  | { readonly kind: "unavailable" | "failed" | "timeout"; readonly reason: string };

export type ToolRunOptions = {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  /** 標準出力とエラー出力を残すファイル */
  readonly logPath: string;
  /** 道具が終わった後に、残ったプロセスを探して止めるディレクトリ。渡さなければ探さない */
  readonly cleanupDirs?: readonly string[];
};

export type ToolRunResult = ToolRun & {
  /** 止めた・止められなかった残りのプロセス（cleanupDirs を渡したときだけ） */
  readonly leftoverProcesses: readonly LeftoverProcess[];
  /** 残りのプロセスの探し方が欠けた理由 */
  readonly leftoverWarning: string | null;
};

/** 道具を動かす。時間の上限が 0 以下なら動かさずに timeout を返す */
export async function runQualityTool(
  argv: readonly string[],
  options: ToolRunOptions,
): Promise<ToolRunResult> {
  const cleanupDirs = options.cleanupDirs ?? [];
  let job: JobKeeper | null = null;
  let jobWarning: string | null = null;
  if (cleanupDirs.length > 0 && process.platform === "win32") {
    const started = await startJobKeeper();
    if ("unavailable" in started) jobWarning = started.unavailable;
    else job = started;
  }
  const run = await spawnTool(argv, options, job);
  if (cleanupDirs.length === 0) {
    job?.close();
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
): Promise<ToolRun> {
  return new Promise((resolvePromise) => {
    const [program, ...args] = argv;
    const { timeoutMs } = options;
    if (program === undefined || timeoutMs <= 0) {
      resolvePromise({ kind: "timeout", reason: "時間の上限に達したので動かしませんでした" });
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let spawnError: string | null = null;
    let child: ChildProcess;
    // Windows の npx・npm などは .cmd で、シェルを通さないと起動できない。そのときだけ引数を引用してシェルで起動する
    const viaShell = process.platform === "win32" && isBatchOnPath(program, options.env);
    try {
      // シェルに渡すときは引数ごとに引用した 1 つのコマンドの文字列にする（引数の配列とシェルは一緒に渡さない）
      child = spawn(
        viaShell ? [program, ...args].map(quoteForCmd).join(" ") : program,
        viaShell ? [] : args,
        {
          shell: viaShell,
          cwd: options.cwd,
          // クラウドの認証情報とランナーの内部の変数を渡さない（gate.ts の executeCommand と同じ）
          env: projectCommandEnv(withoutCloudCredentials(options.env), argv.join(" ")),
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
    if (job !== null && child.pid !== undefined) void job.assign(child.pid);
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child, "SIGKILL");
    }, timeoutMs);
    child.on("error", (error) => {
      spawnError = error.message;
    });
    child.on("close", (exitCode) => {
      clearTimeout(timer);
      writeFileSync(options.logPath, `$ ${argv.join(" ")}\n${stdout}\n--- stderr ---\n${stderr}`);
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
      } else if (exitCode !== 0) {
        resolvePromise({
          kind: "failed",
          reason: `${argv.join(" ")} が終了コード ${exitCode} で終わりました: ${tailOf(stderr || stdout)}`,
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
