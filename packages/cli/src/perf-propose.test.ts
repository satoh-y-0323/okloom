import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { systemFallbackEncoding } from "./output-encoding.ts";
import { executeProfileCommand } from "./perf-propose.ts";

/** UTF-8 の行と、cp932（Windows の日本語の ANSI コードページ）で書いた行を、標準出力とエラー出力に出すスクリプト */
const ENCODING_SCRIPT = `process.stdout.write("ユーティーエフ\\n");
process.stderr.write(Buffer.from([0x83, 0x58, 0x83, 0x5e, 0x83, 0x62, 0x83, 0x4e, 0x0a]));`;
/** cp932 で書いた「スタック」の行 */
const CP932_LINE = Buffer.from([0x83, 0x58, 0x83, 0x5e, 0x83, 0x62, 0x83, 0x4e]);

/** setup・プロファイラーのコマンドを本物のコマンドで動かし、ログを返す */
async function profileLog(outputEncoding?: string | null): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "okloom-perf-propose-enc-"));
  try {
    writeFileSync(join(dir, "enc.mjs"), ENCODING_SCRIPT);
    const logPath = join(dir, "profile-1.log");
    const exit = await executeProfileCommand({
      command: "node enc.mjs",
      cwd: dir,
      env: process.env,
      logPath,
      timeoutMs: 60_000,
      ...(outputEncoding === undefined ? {} : { outputEncoding }),
    });
    assert.equal(exit.exitCode, 0, JSON.stringify(exit, null, 2));
    return readFileSync(logPath, "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("perf propose の setup・プロファイラーのコマンドの出力は、UTF-8 として読めない行だけを指定の文字コードで読み直し、UTF-8 の行はそのまま残す（#318）", async () => {
  // Windows の Python は、パイプへの出力を cp932 で書く。どの OS でも、文字コードを決めて渡せば同じに読める
  const log = await profileLog("shift_jis");
  assert.match(log, /ユーティーエフ\r?\n/);
  assert.match(log, /スタック\r?\n/);
  assert.equal(log.includes("\uFFFD"), false, log);
});

test("perf propose：読み直す文字コードを渡さなければ、この OS の文字コードを使う（UTF-8 のロケールの Linux・macOS は読み直さない）（#318）", async () => {
  const fallback = systemFallbackEncoding();
  const log = await profileLog();
  // UTF-8 として読める行は、どの OS でもそのまま。読めない行は、この OS の文字コードで読む（null なら
  // UTF-8 として読み、読めないところは置き換え文字になる。これまでと同じ）
  const expected = new TextDecoder(fallback ?? "utf-8").decode(CP932_LINE);
  assert.match(log, /ユーティーエフ\r?\n/);
  assert.equal(log.includes(`${expected}\n`), true, `${fallback}: ${log}`);
});

test("perf propose：読み直さない（null）なら、UTF-8 の行はそのまま、読めない行は置き換え文字になる（#318）", async () => {
  const log = await profileLog(null);
  assert.match(log, /ユーティーエフ\r?\n/);
  assert.equal(log.includes("スタック"), false, log);
  assert.equal(log.includes("\uFFFD"), true, log);
});
