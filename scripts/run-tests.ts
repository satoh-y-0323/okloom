/**
 * `npm test` の本体。受け取った引数のまま `node` を起動してテストを動かす。
 *
 * 環境変数 `TEST_SHARD`（例：`1/2`）があれば、`--test` の直後に `--test-shard=<値>` を足し、
 * テストのファイルを分けたうちの 1 つだけを動かす。CI の Windows の本体の check を 2 つのジョブに
 * 分けるのに使う（docs/decisions.md「#317」）。`npm test -- --test-shard=1/2` と書くと、引数は
 * テストのファイルの後ろに付き、`node --test` はそれを読まない。`NODE_OPTIONS` で渡すと、
 * テストが起動する `node --test`（scripts/exit-reporter.test.ts）にも効いてしまう。そのためここで足す。
 */
import { spawnSync } from "node:child_process";

/** `--test` の直後に分け方を足した引数を返す。`shard` がなければそのまま返す */
export function withShard(args: readonly string[], shard: string | undefined): string[] {
  if (shard === undefined || shard === "") return [...args];
  if (!/^[1-9]\d*\/[1-9]\d*$/.test(shard)) {
    throw new Error(`TEST_SHARD は <番号>/<数> の形で書く（例：1/2）: ${shard}`);
  }
  const at = args.indexOf("--test");
  if (at < 0) throw new Error("引数に --test がないので、TEST_SHARD で分けられない");
  return [...args.slice(0, at + 1), `--test-shard=${shard}`, ...args.slice(at + 1)];
}

if (import.meta.main) {
  const args = withShard(process.argv.slice(2), process.env.TEST_SHARD);
  const result = spawnSync(process.execPath, args, { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.signal) process.kill(process.pid, result.signal);
  process.exit(result.status ?? 1);
}
