import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { killForTest, processLog } from "../../packages/cli/src/testing/process-log.ts";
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

test("コマンドが終わった後に、出力の口を持ったプロセスが残っても、終了コードのまま返す", async () => {
  // 残るものはシェルの子の子で、60 秒で自分から終わる。口が閉じるのを待てば drain の説明は付かない
  const holder = "setTimeout(() => {}, 60_000)";
  const code = `require('node:child_process').spawn(process.execPath,['-e','${holder}'],{detached:process.platform==='win32',windowsHide:true,stdio:['ignore','inherit','inherit']}).unref();console.log('done')`;
  const result = await runLimited(`node -e "${code}"`, {
    cwd: tmpdir(),
    env: process.env,
    timeoutMs: 120_000,
    drainMs: 500,
    graceMs: 500,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.held, true);
  assert.equal(result.stdout.toString().trim(), "done");
  assert.match(result.stderr.toString(), /出力の口を持ったままのプロセス/);
});

test("出力が量の上限を超えたら止めて、失敗にする", async () => {
  const result = await runLimited(
    `node -e "for (let i = 0; i < 80; i++) console.log('x'.repeat(65536))"`,
    { cwd: tmpdir(), env: process.env, timeoutMs: 120_000, maxOutputBytes: 65536 },
  );
  assert.equal(result.overflowed, true);
  assert.notEqual(result.exitCode, 0);
  assert.match(result.stderr.toString(), /出力が上限（65536 バイト）を超えた/);
});

test("出力の口を持たずに残ったもの（ビルドの道具の常駐のプロセス）は、check が終わっても止めない", async () => {
  const marker = `okloom-daemon-${randomUUID()}`;
  const code = `const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(() => {}, 1000)','${marker}'],{detached:true,windowsHide:true,stdio:'ignore'});c.unref();console.log(c.pid)`;
  const result = await run(`node -e "${code}"`);
  const pid = Number(result.stdout.toString().trim());
  assert.ok(Number.isInteger(pid) && pid > 0, result.stderr.toString());
  try {
    assert.equal(result.exitCode, 0);
    assert.equal(result.held, false);
    // いなければ投げる
    process.kill(pid, 0);
  } finally {
    killForTest(pid, "check が残したプロセス", processLog(import.meta.url), { marker });
  }
});
