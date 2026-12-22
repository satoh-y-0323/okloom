/**
 * テストが起動したコマンド（ビルドした CLI など）の結果を、確かめが合わなかったときの失敗の文に載せる形にする（Issue #246）。
 *
 * 落ちたテストは、やり直して通さず、落ちた実行の記録で原因を調べる（docs/decisions.md「M7 #242」）。そのために、
 * 終了コードやエラー出力の一部だけでなく、終了コード・シグナル・起動のエラー・かかった時間・標準出力・エラー出力と、
 * 呼ぶ側が足す記録（偽の gh の呼び出しなど）をまとめて失敗の文に入れる。
 */
import {
  type ChildProcess,
  type SpawnOptions,
  type SpawnSyncOptionsWithStringEncoding,
  type SpawnSyncReturns,
  spawn,
  spawnSync,
} from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

/** 長い出力は先頭と末尾を残す。CI の記録が読めなくなるほど長くしない */
const MAX_SECTION = 8000;

function clip(text: string): string {
  if (text.length <= MAX_SECTION) return text;
  const half = MAX_SECTION / 2;
  return `${text.slice(0, half)}\n…（${text.length - MAX_SECTION} 文字を省略）…\n${text.slice(-half)}`;
}

function section(title: string, text: string | null | undefined): string {
  const body = text === null || text === undefined || text === "" ? "（空）" : clip(text);
  return `--- ${title} ---\n${body}`;
}

export type RunDescription = {
  /** 起動したもの（例：`okloom security GHSA-… --preserve --run`） */
  readonly command: string;
  readonly result: SpawnSyncReturns<string>;
  /** 起動から終わるまでの時間。合否には使わず、原因を調べる材料にだけする */
  readonly elapsedMs?: number;
  /** ほかに載せる記録（見出し → 中身） */
  readonly extra?: Readonly<Record<string, string>>;
};

/** 起動した結果を、失敗の文に載せる複数行の文にする */
export function describeRun(run: RunDescription): string {
  const { result } = run;
  const head = [
    `起動: ${run.command}`,
    `終了コード: ${result.status ?? "なし"}`,
    `シグナル: ${result.signal ?? "なし"}`,
    `起動のエラー: ${result.error === undefined ? "なし" : String(result.error)}`,
    ...(run.elapsedMs === undefined ? [] : [`かかった時間: ${Math.round(run.elapsedMs)} ms`]),
  ];
  return [
    "",
    ...head,
    section("標準出力", result.stdout),
    section("エラー出力", result.stderr),
    ...Object.entries(run.extra ?? {}).map(([title, text]) => section(title, text)),
  ].join("\n");
}

/** 呼び出しの記録（偽の gh・偽の claude が 1 行に 1 回の呼び出しを追記する JSON Lines のファイル） */
export type CallLog = { readonly title: string; readonly file: string };

/** 偽の gh の呼び出しの記録（`<gh-state.json>.calls.jsonl`。testing/fake-gh.ts） */
export const fakeGhLog = (ghState: string): CallLog => ({
  title: `偽の gh の呼び出し（この起動の分。${ghState}.calls.jsonl）`,
  file: `${ghState}.calls.jsonl`,
});

/** 偽の claude の呼び出しの記録（`<台本>.calls.jsonl`。testing/fake-claude.ts） */
export const fakeClaudeLog = (script: string): CallLog => ({
  title: `偽の claude の呼び出し（この起動の分。${script}.calls.jsonl）`,
  file: `${script}.calls.jsonl`,
});

/** 偽の claude の起動の記録（`--version` を含む。`<台本>.launches.jsonl`。Issue #257） */
export const fakeClaudeLaunchLog = (script: string): CallLog => ({
  title: `偽の claude の起動（--version を含む。この起動の分。${script}.launches.jsonl）`,
  file: `${script}.launches.jsonl`,
});

/** 偽の gh と偽の claude の両方の記録（どちらかを使わないテストは undefined を渡す） */
export function fakeLogs(files: {
  ghState?: string | undefined;
  script?: string | undefined;
}): CallLog[] {
  return [
    ...(files.ghState === undefined ? [] : [fakeGhLog(files.ghState)]),
    ...(files.script === undefined
      ? []
      : [fakeClaudeLog(files.script), fakeClaudeLaunchLog(files.script)]),
  ];
}

/** 1 回の呼び出しの行が長い（偽の claude はプロンプトを丸ごと残す）ときは、行ごとに先頭だけを残す */
const MAX_CALL_LINE = 1500;

function logLines(file: string): string[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean);
}

function callsSince(log: CallLog, before: number): string {
  return logLines(log.file)
    .slice(before)
    .map((line) =>
      line.length > MAX_CALL_LINE
        ? `${line.slice(0, MAX_CALL_LINE)}…（${line.length - MAX_CALL_LINE} 文字を省略）`
        : line,
    )
    .join("\n");
}

/** ビルドした CLI（packages/cli/dist/okloom.js） */
export const cliEntry = fileURLToPath(new URL("../../dist/okloom.js", import.meta.url));

/** 起動した結果と、確かめが合わなかったときに失敗の文に載せる記録（`detail`） */
export type CliRun = SpawnSyncReturns<string> & { readonly detail: string };

export type CliOptions = Omit<SpawnSyncOptionsWithStringEncoding, "encoding"> & {
  /** この起動の間に増えた分を `detail` に載せる呼び出しの記録 */
  readonly logs?: readonly CallLog[];
  /** CLI の前に node に渡す引数（`--import` など） */
  readonly nodeArgs?: readonly string[];
  /** 起動する CLI（写しを動かすとき）。省略時はビルドした CLI */
  readonly entry?: string;
};

function commandOf(args: readonly string[]): string {
  return `okloom ${args.map((arg) => (/\s/.test(arg) || arg === "" ? JSON.stringify(arg) : arg)).join(" ")}`;
}

/**
 * ビルドした CLI を同期で起動し、終了コード・シグナル・起動のエラー・かかった時間・標準出力・エラー出力と、この起動の
 * 間に増えた呼び出しの記録を `detail` にまとめて返す（Issue #248）。確かめの行は `assert.equal(run.status, 0, run.detail)`
 * のように `detail` を失敗の文に渡す
 */
export function runCli(args: readonly string[], options: CliOptions = {}): CliRun {
  const { logs = [], nodeArgs = [], entry = cliEntry, ...spawnOptions } = options;
  const before = logs.map((log) => logLines(log.file).length);
  const started = performance.now();
  let result: SpawnSyncReturns<string>;
  try {
    result = spawnSync(process.execPath, [...nodeArgs, entry, ...args], {
      ...spawnOptions,
      encoding: "utf8",
    });
  } catch (error) {
    // 上限（scripts/test-timeout.ts）で止めたときも、それまでの呼び出しの記録を残す
    const calls = logs.map((log, i) => `--- ${log.title} ---\n${callsSince(log, before[i] ?? 0)}`);
    throw new Error([`${commandOf(args)}: ${String(error)}`, ...calls].join("\n"), {
      cause: error,
    });
  }
  return withDetail(args, result, performance.now() - started, logs, before);
}

function withDetail(
  args: readonly string[],
  result: SpawnSyncReturns<string>,
  elapsedMs: number,
  logs: readonly CallLog[],
  before: readonly number[],
): CliRun {
  const detail = describeRun({
    command: commandOf(args),
    result,
    elapsedMs,
    extra: Object.fromEntries(logs.map((log, i) => [log.title, callsSince(log, before[i] ?? 0)])),
  });
  return { ...result, detail };
}

/** 非同期で起動した CLI。終わるのを `done` で待つ。途中の標準出力は `stdout()` で読む */
export type StartedCli = {
  readonly child: ChildProcess;
  readonly done: Promise<CliRun>;
  readonly stdout: () => string;
};

/**
 * ビルドした CLI を非同期で起動する（同じプロセスの偽のサーバーが応答するときや、途中で止めるとき）。終われば
 * `runCli` と同じ形の結果を返す
 */
export function startCli(
  args: readonly string[],
  options: Omit<SpawnOptions, "stdio"> & {
    readonly logs?: readonly CallLog[];
    readonly nodeArgs?: readonly string[];
  } = {},
): StartedCli {
  const { logs = [], nodeArgs = [], ...spawnOptions } = options;
  const before = logs.map((log) => logLines(log.file).length);
  const started = performance.now();
  const child = spawn(process.execPath, [...nodeArgs, cliEntry, ...args], {
    ...spawnOptions,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  const done = new Promise<CliRun>((resolve) => {
    let spawnError: Error | undefined;
    child.on("error", (error) => {
      spawnError = error;
    });
    child.on("close", (status, signal) => {
      const result: SpawnSyncReturns<string> = {
        pid: child.pid ?? 0,
        output: [null, stdout, stderr],
        stdout,
        stderr,
        status,
        signal,
        ...(spawnError === undefined ? {} : { error: spawnError }),
      };
      resolve(withDetail(args, result, performance.now() - started, logs, before));
    });
  });
  return { child, done, stdout: () => stdout };
}

/** 中身も載せる記録のファイル（実行記録・ログ）。ほかは名前と大きさだけ */
const RECORD_TEXT = /\.(json|jsonl|log|txt|md)$/;
/** ファイルごと・全体の上限。CI の記録が読めなくなるほど長くしない */
const MAX_RECORD_FILE = 3000;
const MAX_RECORDS = 40_000;

function filesUnder(dir: string): string[] {
  const result: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else result.push(path);
    }
  };
  walk(dir);
  return result.sort();
}

/**
 * 実行記録の置き場所（`okloom run`・`okloom eval` の実行 1 つの run.json・試行の記録・setup のログなど）の中身を、
 * 確かめが合わなかったときの失敗の文に載せる形にする（Issue #257）。テストの一時ディレクトリは CI に残らないので、
 * 結末を決めた理由とログをここで文にしておく
 */
export function describeRecords(dir: string): string {
  if (!existsSync(dir)) return `--- 実行記録（${dir}） ---\n（ありません）`;
  const parts: string[] = [`--- 実行記録（${dir}） ---`];
  let total = 0;
  for (const file of filesUnder(dir)) {
    const name = relative(dir, file).replace(/\\/g, "/");
    const size = statSync(file).size;
    if (!RECORD_TEXT.test(name) || total >= MAX_RECORDS) {
      parts.push(`[${name}]（${size} バイト）`);
      continue;
    }
    const text = readFileSync(file, "utf8");
    const body =
      text.length > MAX_RECORD_FILE
        ? `${text.slice(0, MAX_RECORD_FILE / 2)}\n…（${text.length - MAX_RECORD_FILE} 文字を省略）…\n${text.slice(-MAX_RECORD_FILE / 2)}`
        : text;
    total += body.length;
    parts.push(`[${name}]（${size} バイト）\n${body}`);
  }
  return parts.join("\n");
}
