import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { EVAL_RESULT_FILE_COPY, evalLiveness } from "./clean.ts";
import { EVAL_RESULT_FILE } from "./eval.ts";
import {
  BOOT_MARGIN_MS,
  type HostState,
  isProcessAlive,
  judgeLiveness,
  PROCESS_FILE,
  type ProcessMark,
  readProcessMark,
  writeProcessMark,
} from "./liveness.ts";

const dir = mkdtempSync(join(tmpdir(), "okloom-liveness-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const booted = Date.parse("2026-12-12T09:00:00.000Z");
const host = (alive: boolean): HostState => ({
  hostname: "pc",
  bootedAtMs: booted,
  isAlive: () => alive,
});
const mark = (startedAt: string, name = "pc"): ProcessMark => ({
  version: 1,
  pid: 1234,
  hostname: name,
  startedAt,
});

test("judgeLiveness：起動の後に始めて PID が生きていれば動いている、なければ止まった", () => {
  assert.equal(judgeLiveness(mark("2026-12-12T10:00:00.000Z"), host(true)).state, "alive");
  const stopped = judgeLiveness(mark("2026-12-12T10:00:00.000Z"), host(false));
  assert.equal(stopped.state, "stopped");
  assert.match(stopped.reason, /PID 1234/);
});

test("judgeLiveness：OS の起動より前に始めたなら、PID が使い回されていても止まった", () => {
  const before = new Date(booted - BOOT_MARGIN_MS - 1).toISOString();
  const result = judgeLiveness(mark(before), host(true));
  assert.equal(result.state, "stopped");
  assert.match(result.reason, /OS の起動より前/);
  // 起動の直前（時計のずれの幅の中）は PID で決める
  const near = new Date(booted - BOOT_MARGIN_MS + 1).toISOString();
  assert.equal(judgeLiveness(mark(near), host(true)).state, "alive");
});

test("judgeLiveness：別の機械の印・印がないときは分からない", () => {
  const other = judgeLiveness(mark("2026-12-12T10:00:00.000Z", "mac"), host(false));
  assert.equal(other.state, "unknown");
  assert.match(other.reason, /別の機械（mac）/);
  assert.equal(judgeLiveness(null, host(false)).state, "unknown");
});

test("writeProcessMark と readProcessMark：いまのプロセスの印を書いて読める。崩れた印は null", () => {
  const started = new Date("2026-12-12T10:00:00.000Z");
  writeProcessMark(dir, started);
  assert.deepEqual(readProcessMark(dir), {
    version: 1,
    pid: process.pid,
    hostname: hostname(),
    startedAt: started.toISOString(),
  });
  for (const broken of ["{", "null", '{"version":1,"pid":"1","hostname":"pc","startedAt":"x"}']) {
    writeFileSync(join(dir, PROCESS_FILE), broken);
    assert.equal(readProcessMark(dir), null, broken);
  }
  rmSync(join(dir, PROCESS_FILE));
  assert.equal(readProcessMark(dir), null);
});

test("isProcessAlive：いまのプロセスは生きている、終わったプロセスは生きていない", () => {
  assert.equal(isProcessAlive(process.pid), true);
  const child = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], {
    encoding: "utf8",
  });
  assert.equal(isProcessAlive(Number(child.stdout)), false);
});

test("evalLiveness：result.json があれば終わった採点。なければ印で決める", () => {
  assert.equal(EVAL_RESULT_FILE_COPY, EVAL_RESULT_FILE);
  const evalDir = mkdtempSync(join(dir, "eval-"));
  assert.equal(evalLiveness(evalDir).state, "unknown");
  writeProcessMark(evalDir);
  assert.equal(evalLiveness(evalDir).state, "alive");
  writeFileSync(join(evalDir, EVAL_RESULT_FILE), "{}");
  assert.equal(evalLiveness(evalDir).state, "finished");
});
