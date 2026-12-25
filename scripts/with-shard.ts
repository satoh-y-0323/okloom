/**
 * `npm test` の node の起動に、環境変数 `TEST_SHARD`（`1/2` の形）があれば `--test-shard` を足す（docs/decisions.md「#457」）。
 * CI の Windows の check は、時間がかかるので 2 つのジョブに分けて同時に動かす。`npm run check` の中の `npm test` には
 * 引数を渡せないので（ファイルの並びの後ろに付き、node のオプションにならない）、環境変数で渡す。
 *
 * - `TEST_SHARD` がないか空なら、渡された引数のまま、すべてのテストを動かす
 * - 分け方は Node に任せる（並べ替えたファイルを順に配る）。どのファイルもどれか 1 つに必ず入ることは `with-shard.test.ts` が確かめる
 * - 形が違えば、すべてを動かしたことにも、1 つも動かさないことにもせず、止める
 * - テストが起動するものに分け方が伝わらないよう、`TEST_SHARD` は渡さない
 *
 * 使い方：`node scripts/with-shard.ts <node の引数>...`
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const TEST_SHARD_ENV = "TEST_SHARD";

/** 足す引数。分けないなら空。形か範囲が違えば例外 */
export function shardArgs(value: string | undefined): string[] {
  if (value === undefined || value === "") return [];
  const [, index, total] = /^([1-9]\d?)\/([1-9]\d?)$/.exec(value) ?? [];
  if (index === undefined || Number(index) > Number(total)) {
    throw new Error(`${TEST_SHARD_ENV} は 1/2 の形で書く: ${value}`);
  }
  return [`--test-shard=${value}`];
}

function main(): void {
  const { [TEST_SHARD_ENV]: shard, ...env } = process.env;
  const args = shardArgs(shard);
  if (args.length > 0) console.log(`テストを分けて動かします：${shard}`);
  // 全体の上限は付けない。止まったかはテスト 1 件の上限（--test-timeout）で見分ける
  const result = spawnSync(process.execPath, [...args, ...process.argv.slice(2)], {
    env,
    stdio: "inherit",
  });
  if (result.error !== undefined) throw result.error;
  if (result.signal !== null) console.error(`テストがシグナル ${result.signal} で終わりました`);
  process.exitCode = result.status ?? 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
