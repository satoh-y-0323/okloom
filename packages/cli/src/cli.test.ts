import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { run } from "./cli.ts";

const supported = "v26.15.0";
const ownVersion: string = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;

function capture(args: readonly string[], nodeVersion = supported) {
  let stdout = "";
  let stderr = "";
  const code = run(args, nodeVersion, {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });
  return { code, stdout, stderr };
}

test("--version と -v で版を表示する", () => {
  for (const flag of ["--version", "-v"]) {
    assert.deepEqual(capture([flag]), { code: 0, stdout: `${ownVersion}\n`, stderr: "" });
  }
});

test("引数なしと --help で使い方を表示する", () => {
  for (const args of [[], ["--help"], ["-h"]]) {
    const result = capture(args);
    assert.equal(result.code, 0);
    assert.match(result.stdout, /使い方: okloom/);
  }
});

test("retry と clean の使い方を表示する", async () => {
  assert.match(capture(["--help"]).stdout, /retry <実行ID>[\s\S]*clean/);
  const retry = capture(["retry", "--help"]);
  assert.equal(await retry.code, 0);
  assert.match(retry.stdout, /使い方: okloom retry <実行 ID>/);
  const clean = capture(["clean", "--help"]);
  assert.equal(clean.code, 0);
  assert.match(clean.stdout, /使い方: okloom clean/);
});

test("metrics の使い方を表示し、読めない期間は失敗する", () => {
  assert.match(capture(["--help"]).stdout, /metrics/);
  const help = capture(["metrics", "--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /使い方: okloom metrics/);
  const bad = capture(["metrics", "--until", "not-a-time"]);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /--until が時刻として読めません/);
});

test("init の使い方を表示し、知らないオプションは失敗する", () => {
  assert.match(capture(["--help"]).stdout, /init /);
  const help = capture(["init", "--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /使い方: okloom init/);
  const bad = capture(["init", "--frobnicate"]);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /使い方: okloom init/);
});

test("retry は実行 ID を 1 つ求める", async () => {
  for (const args of [["retry"], ["retry", "a", "b"]]) {
    const result = capture(args);
    assert.equal(await result.code, 1);
  }
});

test("不明なコマンドは使い方を添えて失敗する", () => {
  const result = capture(["frobnicate"]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /不明なコマンドです: frobnicate/);
  assert.match(result.stderr, /使い方: okloom/);
});

test("対象外の Node.js では、ほかの処理より先に止まる", () => {
  const result = capture(["--version"], "v24.22.1");
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /v24\.22\.1 には修正されていない脆弱性があります/);
});
