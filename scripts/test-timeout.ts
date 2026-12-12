/**
 * テストが同期で起動するコマンド（ビルドした CLI・git・hook など）に上限を付ける（Issue #173）。
 * `scripts/test-env.ts` から読み込む。
 *
 * `spawnSync`・`execFileSync`・`execSync` は終わるまでイベントループを止めるので、`node --test --test-timeout` では
 * 止められない。上限のないまま子が止まると、テストのファイルごと止まり、CI のジョブの時間切れまでどのテストかが分からない。
 * そこで、上限（`timeout`）を渡さずに呼んだときだけ `SPAWN_TIMEOUT_MS` を付け、超えたら起動したコマンドを書いた
 * エラーを投げる。テストはそこで落ち、テストの名前とコマンドが結果に出る。上限を自分で渡した呼び出しは変えない。
 *
 * 書き換えるのは、このプロセス（テストのファイル）の `node:child_process` だけで、テストが起動した CLI には効かない。
 */
import childProcess, {
  type ExecFileSyncOptions,
  type ExecSyncOptions,
  type SpawnSyncOptions,
  type SpawnSyncReturns,
} from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

/**
 * コマンド 1 回の上限。いまいちばん長い 1 回（2026-12-12 に測った。手元の Windows で全テストを並列で動かして
 * `okloom compare` の 50 秒）の 2 倍より長くし、テスト 1 件の上限（package.json の `--test-timeout` の 180 秒）より短くする。
 */
export const SPAWN_TIMEOUT_MS = 120_000;

let limitMs = SPAWN_TIMEOUT_MS;

/** この仕組みそのものを試すテスト（`scripts/test-timeout.test.ts`）だけが、上限を短くするのに使う */
export function setSpawnTimeoutForTest(ms: number): void {
  limitMs = ms;
}

const MAX_DESCRIPTION = 500;

function describe(command: string, args: readonly string[] | undefined, cwd: unknown): string {
  const line = [command, ...(args ?? [])]
    .map((part) => (/\s/.test(part) ? JSON.stringify(part) : part))
    .join(" ");
  const shown = line.length > MAX_DESCRIPTION ? `${line.slice(0, MAX_DESCRIPTION)}…` : line;
  return typeof cwd === "string" || cwd instanceof URL ? `${shown}（cwd: ${String(cwd)}）` : shown;
}

export function timeoutError(
  command: string,
  args: readonly string[] | undefined,
  cwd: unknown,
): Error {
  return new Error(
    `テストが起動したコマンドが ${limitMs / 1000} 秒で終わらなかった（scripts/test-timeout.ts）: ${describe(command, args, cwd)}`,
  );
}

function isTimeout(error: unknown): boolean {
  return (error as { code?: unknown } | undefined)?.code === "ETIMEDOUT";
}

/** `(command, args?, options?)` と `(command, options?)` の両方の呼び方から、引数と options を取り出す */
function splitArgs<O extends { timeout?: number | undefined; cwd?: unknown }>(
  rest: unknown[],
): { args: readonly string[] | undefined; options: O | undefined } {
  if (Array.isArray(rest[0]) || (rest[0] == null && rest.length > 1))
    return {
      args: (rest[0] ?? undefined) as string[] | undefined,
      options: rest[1] as O | undefined,
    };
  return { args: undefined, options: rest[0] as O | undefined };
}

const original = {
  spawnSync: childProcess.spawnSync,
  execFileSync: childProcess.execFileSync,
  execSync: childProcess.execSync,
};

function spawnSync(command: string, ...rest: unknown[]): SpawnSyncReturns<string | Buffer> {
  const { args, options } = splitArgs<SpawnSyncOptions>(rest);
  if (options?.timeout !== undefined)
    return Reflect.apply(original.spawnSync, childProcess, [command, ...rest]);
  const limited = { ...options, timeout: limitMs };
  const result = original.spawnSync(command, args ?? [], limited);
  if (isTimeout(result.error)) throw timeoutError(command, args, options?.cwd);
  return result;
}

function execFileSync(command: string, ...rest: unknown[]): string | Buffer {
  const { args, options } = splitArgs<ExecFileSyncOptions>(rest);
  if (options?.timeout !== undefined)
    return Reflect.apply(original.execFileSync, childProcess, [command, ...rest]);
  try {
    return original.execFileSync(command, args ?? [], { ...options, timeout: limitMs });
  } catch (error) {
    if (isTimeout(error) || isTimeout((error as { error?: unknown }).error)) {
      throw timeoutError(command, args, options?.cwd);
    }
    throw error;
  }
}

function execSync(command: string, options?: ExecSyncOptions): string | Buffer {
  if (options?.timeout !== undefined) return original.execSync(command, options);
  try {
    return original.execSync(command, { ...options, timeout: limitMs });
  } catch (error) {
    if (isTimeout(error) || isTimeout((error as { error?: unknown }).error)) {
      throw timeoutError(command, undefined, options?.cwd);
    }
    throw error;
  }
}

Object.assign(childProcess, { spawnSync, execFileSync, execSync });
// `import { spawnSync } from "node:child_process"` の名前付きの読み込みにも、書き換えた関数を見せる
syncBuiltinESMExports();
