import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { describeRun } from "./cli-run.ts";

test("起動した結果の終了コード・シグナル・起動のエラー・時間・標準出力・エラー出力・足した記録を載せる（Issue #246）", () => {
  const result = spawnSync(
    process.execPath,
    ["-e", "process.stdout.write('out-1'); process.stderr.write('err-1'); process.exitCode = 3"],
    { encoding: "utf8", timeout: 60_000 },
  );
  const text = describeRun({
    command: "node -e …",
    result,
    elapsedMs: 12.4,
    extra: { "偽の gh の呼び出し": '{"args":["repo","view"]}', 空の記録: "" },
  });
  assert.match(text, /起動: node -e …/);
  assert.match(text, /終了コード: 3/);
  assert.match(text, /シグナル: なし/);
  assert.match(text, /起動のエラー: なし/);
  assert.match(text, /かかった時間: 12 ms/);
  assert.match(text, /--- 標準出力 ---\nout-1/);
  assert.match(text, /--- エラー出力 ---\nerr-1/);
  assert.match(text, /--- 偽の gh の呼び出し ---\n\{"args":\["repo","view"\]\}/);
  assert.match(text, /--- 空の記録 ---\n（空）/);
});

test("空の出力は空と書き、起動できなかったときはそのエラーを、長い出力は先頭と末尾を残す", () => {
  const missing = spawnSync("okloom-no-such-command-for-cli-run-test", [], {
    encoding: "utf8",
    timeout: 60_000,
  });
  const text = describeRun({ command: "okloom-no-such-command", result: missing });
  assert.match(text, /終了コード: なし/);
  assert.match(
    text,
    /起動のエラー: Error: spawnSync okloom-no-such-command-for-cli-run-test ENOENT/,
  );
  assert.match(text, /--- 標準出力 ---\n（空）/);
  assert.doesNotMatch(text, /かかった時間/);

  const long = `head-${"x".repeat(20_000)}-tail`;
  const clipped = describeRun({
    command: "long",
    result: { pid: 0, output: [], signal: null, status: 0, stdout: long, stderr: "" },
  });
  assert.match(clipped, /--- 標準出力 ---\nhead-x+\n…（12010 文字を省略）…\nx+-tail/);
});
