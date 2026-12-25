/**
 * `npm test` の node の起動に、環境変数 `TEST_SHARD`（`1/2` の形）があれば `--test-shard` を足す（docs/decisions.md「#457」）。
 * CI の Windows の check は、時間がかかるので 2 つのジョブに分けて同時に動かす。`npm run check` の中の `npm test` には
 * 引数を渡せないので（ファイルの並びの後ろに付き、node のオプションにならない）、環境変数で渡す。
 *
 * - `TEST_SHARD` がないか空なら、渡された引数のまま、すべてのテストを動かす
 * - 分け方は Node に任せる（並べ替えたファイルを順に配る）。どのファイルもどれか 1 つに必ず入ることは `with-shard.test.ts` が確かめる
 * - 形が違えば、すべてを動かしたことにも、1 つも動かさないことにもせず、止める
 * - テストが起動するものに分け方が伝わらないよう、`TEST_SHARD` は渡さない
 * - 起動の入り口としてだけ使う。読み込まれたのかを `process.argv[1]` で見分けると、リンク越しのディレクトリでは一致せず、
 *   何も動かさないまま成功で終わる。そこで見分けずに必ず動かし、ほかから使うものは `shard-args.ts` に置く
 *
 * 使い方：`node scripts/with-shard.ts <node の引数>...`
 */
import { spawnSync } from "node:child_process";
import { shardArgs, TEST_SHARD_ENV } from "./shard-args.ts";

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
