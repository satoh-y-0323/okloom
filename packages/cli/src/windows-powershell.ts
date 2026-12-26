/**
 * Windows に入っている PowerShell を起動する（docs/decisions.md「#468」）。Okloom が OS の様子を読む・見張り役を動かすときは、
 * すべてここを通す。プログラムは `%SystemRoot%` から決めた絶対パスで起動し、環境は動かすのに要るものだけを渡す
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** 起動の決まった引数。この後に -Command か -EncodedCommand を足す */
const FIXED_ARGS = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass"];

/** PowerShell と、その中の Add-Type（C# のコンパイル）が使う環境変数。PATH と PSModulePath は OS の場所だけにして足す */
const PASSED_ENV = [
  "SystemRoot",
  "windir",
  "SystemDrive",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "LOCALAPPDATA",
  "APPDATA",
  "ProgramData",
  "PROCESSOR_ARCHITECTURE",
];

export type PowerShellCall = { readonly file: string; readonly env: NodeJS.ProcessEnv };

/** 起動するプログラムと環境。`%SystemRoot%` がドライブから始まる絶対パスでなければ null */
export function powerShellCall(env: NodeJS.ProcessEnv = process.env): PowerShellCall | null {
  // Windows の環境変数の名前は大文字小文字を区別しない（写しでは区別されるので、そろえて引く）
  const values = new Map(Object.entries(env).map(([name, value]) => [name.toLowerCase(), value]));
  const root = values.get("systemroot");
  if (root === undefined || !/^[A-Za-z]:\\/.test(root)) return null;
  const system = join(root, "System32");
  const home = join(system, "WindowsPowerShell", "v1.0");
  const passed: NodeJS.ProcessEnv = {};
  for (const name of PASSED_ENV) {
    const value = values.get(name.toLowerCase());
    if (value !== undefined) passed[name] = value;
  }
  return {
    file: join(home, "powershell.exe"),
    env: {
      ...passed,
      PATH: [system, root, join(system, "Wbem"), home].join(";"),
      PSModulePath: join(home, "Modules"),
    },
  };
}

/** 台本を最後まで動かし、標準出力を返す。起動できないか、落ちたか、上限を超えたら null */
export function runPowerShell(
  script: string,
  options: { readonly timeoutMs: number; readonly maxBuffer?: number },
): string | null {
  const call = powerShellCall();
  if (call === null) return null;
  const result = spawnSync(call.file, [...FIXED_ARGS, "-Command", script], {
    cwd: tmpdir(),
    env: call.env,
    encoding: "utf8",
    timeout: options.timeoutMs,
    windowsHide: true,
    ...(options.maxBuffer === undefined ? {} : { maxBuffer: options.maxBuffer }),
  });
  return result.error === undefined && result.status === 0 ? result.stdout : null;
}

/** 標準入出力で話し続ける PowerShell（ジョブの見張り役）を起動する。決めた場所がなければ投げる */
export function spawnPowerShell(args: readonly string[]): ChildProcess {
  const call = powerShellCall();
  if (call === null) throw new Error("環境変数 SystemRoot から PowerShell の場所を決められません");
  return spawn(call.file, [...FIXED_ARGS, ...args], {
    cwd: tmpdir(),
    env: call.env,
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
}

/**
 * Windows のプロセスの開始時刻（UTC のミリ秒）。読めないものは入らない。CIM はその土地の時刻で返すので、夏時間の終わりの
 * 重なった 1 時間（UTC に 1 つに決まらない）のものも、読めなかったことにする
 */
export function windowsStartTimes(pids: readonly number[], timeoutMs: number): Map<number, number> {
  if (pids.length === 0) return new Map();
  const filter = pids.map((pid) => `ProcessId=${pid}`).join(" or ");
  const out = runPowerShell(
    `Get-CimInstance Win32_Process -Filter '${filter}' | ForEach-Object { $at = $_.CreationDate; if ($at -and -not [TimeZoneInfo]::Local.IsAmbiguousTime($at)) { "$([int]$_.ProcessId) $(([DateTimeOffset]$at.ToUniversalTime()).ToUnixTimeMilliseconds())" } }`,
    { timeoutMs },
  );
  return new Map(
    [...(out ?? "").matchAll(/^(\d+) (\d+)\s*$/gm)].map((m) => [Number(m[1]), Number(m[2])]),
  );
}
