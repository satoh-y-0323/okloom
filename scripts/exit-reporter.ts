/**
 * テストのファイルのプロセスが結果を出さずに終わったときに、終わり方と、そのファイルが止めた・片付けたものの記録を
 * テストの出力に載せるレポーター（Issue #287）。`npm test`・`npm run e2e` で spec と並べて付ける。
 *
 * node:test は、ファイルのプロセスが 0 以外で終わると、ファイルを「test failed」で落とす。終了コードとシグナルは
 * 出来事のエラーに入っているが、spec は出さない。ここでは、そのファイルの中のテストの失敗で説明できないもの
 * （`failureType` が `testCodeFailure`）だけを拾い、終了コード・シグナルと、記録
 * （`TEST_PROCESS_LOG` の下の `<テストのファイル名>-<PID>.jsonl`。`packages/cli/src/testing/process-log.ts`）
 * の末尾を出す。ほかの出来事は何も出さない。
 *
 * レポーターはテストを動かす親のプロセスで動き、`--import` の `scripts/test-env.ts` は親では動かない（Issue #300）。
 * `TEST_PROCESS_LOG` が渡されていなければ、`test-env.ts` と同じ既定の場所（`scripts/process-log-dir.ts`）を読む。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { defaultProcessLogDir } from "./process-log-dir.ts";

/** 記録を載せる行数の上限（ファイルごと、末尾から） */
const LOG_TAIL_LINES = 50;

type FailEvent = {
  readonly type: string;
  readonly data?: {
    readonly name?: string;
    readonly file?: string;
    readonly nesting?: number;
    readonly details?: { readonly error?: unknown };
  };
};

type FileFailure = {
  readonly failureType?: unknown;
  readonly exitCode?: unknown;
  readonly signal?: unknown;
};

/** ファイルのプロセスが結果を出さずに終わった失敗なら、終了コードとシグナル。ほかは null */
export function silentExit(event: FailEvent): { exitCode: unknown; signal: unknown } | null {
  if (event.type !== "test:fail" || event.data?.nesting !== 0) return null;
  const error = event.data.details?.error;
  if (typeof error !== "object" || error === null || !("exitCode" in error)) return null;
  const failure = error as FileFailure;
  if (failure.failureType !== "testCodeFailure") return null;
  return { exitCode: failure.exitCode ?? null, signal: failure.signal ?? null };
}

/** テストのファイルの記録の末尾。置き場所がない・記録がなければ空 */
export function processLogTail(file: string, dir: string | undefined): string[] {
  if (dir === undefined || dir === "" || !existsSync(dir)) return [];
  const prefix = `${basename(file)}-`;
  return readdirSync(dir)
    .filter((name) => name.startsWith(prefix) && name.endsWith(".jsonl"))
    .sort()
    .flatMap((name) => {
      const lines = readFileSync(join(dir, name), "utf8").split("\n").filter(Boolean);
      const shown = lines.slice(-LOG_TAIL_LINES);
      const skipped = lines.length - shown.length;
      return [
        `  記録 ${join(dir, name)}${skipped > 0 ? `（先頭の ${skipped} 行を省きました）` : ""}:`,
        ...shown.map((line) => `    ${line}`),
      ];
    });
}

/** 出力する文。出すものがなければ null */
export function describeSilentExit(event: FailEvent, dir: string | undefined): string | null {
  const exit = silentExit(event);
  if (exit === null) return null;
  const file = event.data?.file ?? event.data?.name ?? "?";
  const tail = processLogTail(file, dir);
  return [
    `テストのファイルのプロセスが結果を出さずに終わりました: ${file}`,
    `  終了コード ${String(exit.exitCode)}、シグナル ${String(exit.signal)}`,
    ...(tail.length > 0 ? tail : ["  止めた・片付けたものの記録はありません"]),
    "",
  ].join("\n");
}

export default async function* exitReporter(
  source: AsyncIterable<FailEvent>,
): AsyncGenerator<string> {
  const fromEnv = process.env.TEST_PROCESS_LOG;
  const logDir = fromEnv === undefined || fromEnv === "" ? defaultProcessLogDir() : fromEnv;
  for await (const event of source) {
    const text = describeSilentExit(event, logDir);
    if (text !== null) yield `\n${text}`;
  }
}
