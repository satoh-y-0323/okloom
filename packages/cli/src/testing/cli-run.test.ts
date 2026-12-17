import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { describeRecords, describeRun, fakeGhLog, fakeLogs, runCli, startCli } from "./cli-run.ts";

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
  // PATH の探し方に左右されないよう（WSL では読めないディレクトリで EACCES になる）、空の一時ディレクトリの中の
  // ない絶対パスを起動する
  const dir = mkdtempSync(join(tmpdir(), "okloom-cli-run-test-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const command = join(dir, "no-such-command");
  const missing = spawnSync(command, [], { encoding: "utf8", timeout: 60_000 });
  const text = describeRun({ command: "no-such-command", result: missing });
  assert.match(text, /終了コード: なし/);
  assert.ok(text.includes(`起動のエラー: Error: spawnSync ${command} ENOENT`), text);
  assert.match(text, /--- 標準出力 ---\n（空）/);
  assert.doesNotMatch(text, /かかった時間/);

  const long = `head-${"x".repeat(20_000)}-tail`;
  const clipped = describeRun({
    command: "long",
    result: { pid: 0, output: [], signal: null, status: 0, stdout: long, stderr: "" },
  });
  assert.match(clipped, /--- 標準出力 ---\nhead-x+\n…（12010 文字を省略）…\nx+-tail/);
});

test("runCli と startCli は、起動の結果と、この起動の間に増えた呼び出しの記録だけを detail に載せる（Issue #248）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "okloom-cli-run-log-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "gh-state.json.calls.jsonl");
  writeFileSync(log, '{"args":["before"]}\n');
  // CLI の前に読み込ませたモジュールで、起動の間の呼び出しの記録を 1 行足す
  const append = join(dir, "append.mjs");
  writeFileSync(
    append,
    `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(log)}, '{"args":["during"]}\\n');\n`,
  );
  const nodeArgs = ["--import", pathToFileURL(append).href];
  const logs = [fakeGhLog(join(dir, "gh-state.json"))];

  const sync = runCli(["--version"], { nodeArgs, logs, timeout: 60_000 });
  assert.equal(sync.status, 0, sync.detail);
  assert.match(sync.detail, /起動: okloom --version/);
  assert.match(sync.detail, /終了コード: 0/);
  assert.match(sync.detail, /かかった時間: \d+ ms/);
  assert.match(
    sync.detail,
    /--- 偽の gh の呼び出し（この起動の分。.+） ---\n\{"args":\["during"\]\}$/,
  );
  assert.doesNotMatch(sync.detail, /before/);

  const started = startCli(["--version"], { nodeArgs, logs });
  const done = await started.done;
  assert.equal(done.status, 0, done.detail);
  assert.equal(started.stdout(), done.stdout);
  assert.ok(done.stdout.length > 0, done.detail);
  assert.match(
    done.detail,
    /--- 偽の gh の呼び出し（この起動の分。.+） ---\n\{"args":\["during"\]\}$/,
  );
  assert.equal(readFileSync(log, "utf8").split("\n").filter(Boolean).length, 3);
});

test("fakeLogs は渡した偽の gh・偽の claude の記録だけを返す", () => {
  assert.deepEqual(
    fakeLogs({ script: "s.json" }).map((log) => log.file),
    ["s.json.calls.jsonl", "s.json.launches.jsonl"],
  );
  assert.deepEqual(
    fakeLogs({ ghState: "g.json", script: "s.json" }).map((log) => log.file),
    ["g.json.calls.jsonl", "s.json.calls.jsonl", "s.json.launches.jsonl"],
  );
});

test("describeRecords は実行記録の置き場所のファイルの名前と中身を載せ、長いものは切り、ないときはないと書く（Issue #257）", () => {
  const dir = mkdtempSync(join(tmpdir(), "okloom-records-"));
  try {
    mkdirSync(join(dir, "setup"));
    writeFileSync(join(dir, "run.json"), '{"status":"returned","reason":"setup が落ちました"}');
    writeFileSync(join(dir, "setup", "setup-1.log"), "レジストリに届きません\n");
    writeFileSync(
      join(dir, "worker-1.json"),
      `{"prompt":"${"あ".repeat(10_000)}","reason":"末尾の理由"}`,
    );
    writeFileSync(join(dir, "trace.bin"), Buffer.from([0, 1, 2]));
    const text = describeRecords(dir);
    assert.match(
      text,
      /\[run\.json\]（\d+ バイト）\n\{"status":"returned","reason":"setup が落ちました"\}/,
    );
    assert.match(text, /\[setup\/setup-1\.log\]（\d+ バイト）\nレジストリに届きません/);
    // 長いものは先頭と末尾を残す
    assert.match(text, /\[worker-1\.json\][\s\S]*文字を省略[\s\S]*末尾の理由/);
    // 中身を載せないファイルは名前と大きさだけ
    assert.match(text, /\[trace\.bin\]（3 バイト）/);
    assert.match(describeRecords(join(dir, "none")), /（ありません）/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
