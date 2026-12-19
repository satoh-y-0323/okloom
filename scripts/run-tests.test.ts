import assert from "node:assert/strict";
import test from "node:test";
import { withShard } from "./run-tests.ts";

const args = [
  "--import",
  "./scripts/test-env.ts",
  "--test",
  "--test-timeout=180000",
  "a/**/*.test.ts",
];

test("TEST_SHARD がなければ、引数をそのまま渡す", () => {
  assert.deepEqual(withShard(args, undefined), args);
  assert.deepEqual(withShard(args, ""), args);
});

test("TEST_SHARD があれば、テストのファイルより前の --test の直後に --test-shard を足す（#317）", () => {
  assert.deepEqual(withShard(args, "2/2"), [
    "--import",
    "./scripts/test-env.ts",
    "--test",
    "--test-shard=2/2",
    "--test-timeout=180000",
    "a/**/*.test.ts",
  ]);
});

test("TEST_SHARD の形が違う・--test がないときは、分けずに全部を動かすのではなく止める", () => {
  assert.throws(() => withShard(args, "1"), /TEST_SHARD/);
  assert.throws(() => withShard(args, "0/2"), /TEST_SHARD/);
  assert.throws(() => withShard(["a.test.ts"], "1/2"), /--test/);
});
