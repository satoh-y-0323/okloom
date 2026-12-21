/**
 * 偽の gh・偽の glab の状態のロックの試験（#286）。CI の Windows で、放した後に exit でもう一度消しにいき、
 * そのあいだにほかの偽の gh が取ったロックを消そうとして EPERM で終了コード 1 になった
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { REMOVE_ATTEMPTS, removeLock, type StateLockFs, withStateLock } from "./state-lock.ts";

const dir = mkdtempSync(join(tmpdir(), "okloom-state-lock-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const stateLockUrl = pathToFileURL(join(import.meta.dirname, "state-lock.ts")).href;

function eperm(path: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`EPERM, Permission denied: '${path}'`), {
    code: "EPERM",
    syscall: "rm",
  });
}

/** 消すのを、はじめの n 回だけ EPERM で拒む */
function refusingFs(times: number): StateLockFs & { refused: number } {
  const fs = {
    refused: 0,
    mkdir: (path: string) => mkdirSync(path),
    rmdir: (path: string) => {
      if (fs.refused < times) {
        fs.refused++;
        throw eperm(path);
      }
      rmdirSync(path);
    },
  };
  return fs;
}

const noTimeout = (message: string): never => {
  throw new Error(message);
};

/** state-lock.ts を読み込む子のプロセスを動かす */
function runChild(name: string, script: string) {
  const file = join(dir, `${name}.mjs`);
  writeFileSync(file, `import { withStateLock } from ${JSON.stringify(stateLockUrl)};\n${script}`);
  return spawnSync(process.execPath, [file], { encoding: "utf8", timeout: 60_000 });
}

test("放した後にほかのプロセスが取ったロックを、終わるときに消さない", () => {
  const lock = join(dir, "other.lock");
  // 本体が終わって放した後に、ほかの偽の gh が同じ名前でロックを取り、それから自分が終わる
  const result = runChild(
    "other",
    `import { mkdirSync } from "node:fs";
const lock = ${JSON.stringify(lock)};
withStateLock(lock, () => {}, (m) => { throw new Error(m); });
mkdirSync(lock);
`,
  );
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(lock), "ほかのプロセスのロックが消された");
});

test("本体の中の process.exit で終わっても、ロックを放して本体の終了コードで終わる", () => {
  const lock = join(dir, "exit.lock");
  const result = runChild(
    "exit",
    `withStateLock(${JSON.stringify(lock)}, () => process.exit(4), (m) => { throw new Error(m); });\n`,
  );
  assert.equal(result.status, 4, result.stderr);
  assert.ok(!existsSync(lock));
});

test("放すと exit の聞き手を外す", () => {
  const before = process.listenerCount("exit");
  withStateLock(join(dir, "listener.lock"), () => {}, noTimeout);
  assert.equal(process.listenerCount("exit"), before);
});

test("消すのが一度 EPERM で拒まれても、消し直してロックを放す", () => {
  const lock = join(dir, "eperm-once.lock");
  const fs = refusingFs(1);
  let ran = false;
  withStateLock(
    lock,
    () => {
      ran = true;
    },
    noTimeout,
    fs,
  );
  assert.ok(ran);
  assert.equal(fs.refused, 1);
  assert.ok(!existsSync(lock));
  // 放した後は、ほかのプロセスが取れる
  withStateLock(lock, () => {}, noTimeout);
});

test("消すのが拒まれ続けても例外にせず、上限の回数で諦めてエラーを返す", () => {
  const lock = join(dir, "eperm-always.lock");
  mkdirSync(lock);
  const fs = refusingFs(Number.POSITIVE_INFINITY);
  const error = removeLock(lock, fs);
  assert.equal((error as NodeJS.ErrnoException | null)?.code, "EPERM");
  assert.equal(fs.refused, REMOVE_ATTEMPTS);
  assert.ok(existsSync(lock));
  rmdirSync(lock);
});

test("消すのが拒まれ続けても、偽の gh は本体の終了コードで終わり、エラー出力に名前を残す", () => {
  const lock = join(dir, "eperm-child.lock");
  const result = runChild(
    "eperm-child",
    `import { mkdirSync } from "node:fs";
const fs = {
  mkdir: (p) => mkdirSync(p),
  rmdir: (p) => { throw Object.assign(new Error("EPERM, Permission denied: " + p), { code: "EPERM" }); },
};
withStateLock(${JSON.stringify(lock)}, () => process.exit(0), (m) => { throw new Error(m); }, fs);
`,
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /状態の印を消せませんでした: .*eperm-child\.lock: EPERM/);
});

test("無いロックを消すのは成功とみなす", () => {
  assert.equal(removeLock(join(dir, "missing.lock")), null);
});
