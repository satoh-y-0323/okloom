import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { runLimited } from "./limited-command.ts";

const run = (command: string, timeoutMs = 120_000) =>
  runLimited(command, { cwd: tmpdir(), env: process.env, timeoutMs });

test("終了コードと、標準出力・標準エラーを返す", async () => {
  const result = await run(
    `node -e "console.log('out'); console.error('err'); process.exitCode = 3"`,
  );
  assert.equal(result.exitCode, 3);
  assert.equal(result.timedOut, false);
  assert.equal(result.spawnError, null);
  assert.equal(result.stdout.toString().trim(), "out");
  assert.equal(result.stderr.toString().trim(), "err");
});

test("長い出力でも詰まらず、末尾を残す", async () => {
  const result = await run(
    `node -e "for (let i = 0; i < 80; i++) console.log('x'.repeat(65536)); console.log('END')"`,
  );
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout.toString(), /END\s*$/);
  assert.ok(result.stdout.length < 80 * 65536);
});

test("動かす場所がなければ、待ち続けずに起動できなかったと返す", async () => {
  const result = await runLimited("node --version", {
    cwd: `${tmpdir()}/okloom-no-such-directory`,
    env: process.env,
    timeoutMs: 120_000,
  });
  assert.notEqual(result.spawnError, null);
  assert.equal(result.exitCode, null);
});
