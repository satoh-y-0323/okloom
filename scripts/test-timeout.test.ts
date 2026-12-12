import assert from "node:assert/strict";
import { execFileSync, execSync, spawnSync } from "node:child_process";
import { after, test } from "node:test";
import { SPAWN_TIMEOUT_MS, setSpawnTimeoutForTest } from "./test-timeout.ts";

// `npm test` は scripts/test-env.ts を読み込み、そこから test-timeout.ts が node:child_process を書き換える。
// 上限を短くして、名前付きで読み込んだ関数にも上限が効くことを確かめる
setSpawnTimeoutForTest(1000);
after(() => setSpawnTimeoutForTest(SPAWN_TIMEOUT_MS));

// 上限で止められなかった孫（execSync のシェルの子）が残らないよう、子は 10 秒で自分から終わる
const hang = ["-e", "setTimeout(() => {}, 10000)"];

test("上限を渡さない spawnSync は、上限を超えると起動したコマンドを書いたエラーで落ちる", () => {
  assert.throws(
    () => spawnSync(process.execPath, hang, { encoding: "utf8" }),
    (error: Error) =>
      error.message.includes("1 秒で終わらなかった") &&
      error.message.includes('-e "setTimeout(() => {}, 10000)"'),
  );
});

test("上限を渡さない execFileSync と execSync も、上限を超えると起動したコマンドを書いたエラーで落ちる", () => {
  assert.throws(
    () => execFileSync(process.execPath, hang, { cwd: process.cwd() }),
    (error: Error) =>
      error.message.includes("1 秒で終わらなかった") && error.message.includes("cwd:"),
  );
  assert.throws(
    () => execSync(`"${process.execPath}" -e "setTimeout(() => {}, 10000)"`),
    /1 秒で終わらなかった/,
  );
});

test("上限を自分で渡した呼び出しは変えない", () => {
  const result = spawnSync(process.execPath, hang, { timeout: 500 });
  assert.equal((result.error as NodeJS.ErrnoException | undefined)?.code, "ETIMEDOUT");
});

test("上限の中で終わるコマンドは、いつもどおり結果を返す", () => {
  const result = spawnSync(process.execPath, ["-e", "process.stdout.write('ok')"], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "ok");
  assert.equal(
    execFileSync(process.execPath, ["-e", "process.stdout.write('ok')"], { encoding: "utf8" }),
    "ok",
  );
});
