/**
 * 環境変数 `TEST_SHARD` の読み方。動かすのは `with-shard.ts`（docs/decisions.md「#457」）。あちらは起動したら必ずテストを
 * 動かすので、テストから読み込むものはここに置く
 */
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
