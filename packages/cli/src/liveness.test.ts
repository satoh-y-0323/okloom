import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { EVAL_RESULT_FILE_COPY, evalLiveness } from "./clean.ts";
import { EVAL_RESULT_FILE } from "./eval.ts";
import {
  BOOT_MARGIN_MS,
  currentProbe,
  currentProcess,
  type HostState,
  isProcessAlive,
  judgeLiveness,
  judgeProcess,
  leftCommandsOf,
  PROCESS_FILE,
  type ProcessIdentity,
  type ProcessMark,
  type ProcessProbe,
  parseLstart,
  parseStatStart,
  processStateOf,
  readProcessMark,
  START_MARGIN_MS,
  writeProcessIdentity,
  writeProcessMark,
} from "./liveness.ts";
import { powerShellCall } from "./windows-powershell.ts";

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

const probe = (change: Partial<ProcessProbe> = {}): ProcessProbe => ({
  host: "pc",
  platform: "linux",
  bootId: "boot-1",
  machineId: "machine-1",
  pidNamespace: "pid:[1]",
  gone: () => false,
  startOf: () => 500,
  ...change,
});
const identity: ProcessIdentity = {
  pid: 2 ** 30,
  host: "pc",
  platform: "linux",
  start: 500,
  bootId: "boot-1",
  machineId: "machine-1",
  pidNamespace: "pid:[1]",
};

test("judgeProcess：止まったと言うのは、同じ機械・OS・名前空間で、いないか別のプロセスだと確かめられたときだけ（#468）", () => {
  const gone = { gone: () => true };
  const cases: [string, unknown, Partial<ProcessProbe>, string][] = [
    ["同じプロセス", identity, {}, "alive"],
    ["PID がない", identity, gone, "stopped"],
    ["PID を別のプロセスが使っている", identity, { startOf: () => 501 }, "stopped"],
    ["調べている間に終わった", identity, { startOf: () => "gone" }, "stopped"],
    ["OS が起動し直した", identity, { bootId: "boot-2" }, "stopped"],
    ["名前が同じ別の機械", identity, { bootId: "boot-2", machineId: "machine-2" }, "unknown"],
    ["機械の ID を読めない", identity, { bootId: "boot-2", machineId: null }, "unknown"],
    ["機械の ID のない印", { ...identity, machineId: undefined }, { bootId: "boot-2" }, "unknown"],
    ["開始時刻を読めない", identity, { startOf: () => null }, "unknown"],
    ["別の機械", identity, { ...gone, host: "mac" }, "unknown"],
    ["別の OS", identity, { ...gone, platform: "win32" }, "unknown"],
    ["別の名前空間", identity, { ...gone, pidNamespace: "pid:[2]" }, "unknown"],
    ["名前空間を読めない", { ...identity, pidNamespace: null }, gone, "unknown"],
    ["起動の ID を読めない", identity, { ...gone, bootId: null }, "unknown"],
    ["印がない", undefined, gone, "unknown"],
    ["開始のない印で PID がない", { ...identity, start: null }, gone, "stopped"],
    ["開始のない印で PID がある", { ...identity, start: null }, {}, "unknown"],
    [
      "開始のない印で別の名前空間",
      { ...identity, start: null },
      { ...gone, pidNamespace: "pid:[2]" },
      "unknown",
    ],
  ];
  for (const [name, mark, change, expected] of cases) {
    assert.equal(judgeProcess(mark, probe(change)).state, expected, name);
  }
  // Windows と macOS は、起動の間と丸めの分だけ新しくても同じプロセスとみなす
  const mac = { ...identity, platform: "darwin", bootId: null, pidNamespace: null };
  const at = (start: number) =>
    judgeProcess(
      mac,
      probe({ platform: "darwin", bootId: null, pidNamespace: null, startOf: () => start }),
    ).state;
  assert.equal(at(500 + START_MARGIN_MS), "alive");
  assert.equal(at(501 + START_MARGIN_MS), "stopped");
  assert.equal(at(-1000), "alive");
});

test("OS の答えから開始を読む：名前に空白と括弧があっても数え違えない。読めなければ null（#468）", () => {
  const fields = Array.from({ length: 30 }, (_, i) => String(i + 3));
  assert.equal(parseStatStart(`12 (a) b (c)) ${fields.join(" ")}`), 22);
  assert.equal(parseStatStart("12 (a) S 1"), null);
  assert.equal(
    parseLstart("Sun Dec  6 01:02:03 2026    \n"),
    Date.parse("2026-12-06T01:02:03.000Z"),
  );
  assert.equal(parseLstart(""), null);
});

test("本物のプロセスで見分ける：動いている子は alive、開始の違う印と終わった子は stopped。書いた印も読める（#468）", async () => {
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
    stdio: ["pipe", "ignore", "ignore"],
  });
  const exited = new Promise((resolve) => child.on("exit", resolve));
  const own = currentProcess();
  assert.ok(own.start !== null && child.pid !== undefined);
  try {
    const start = currentProbe().startOf(child.pid);
    assert.ok(typeof start === "number", String(start));
    const mark = { ...own, pid: child.pid, start };
    assert.equal(judgeProcess(mark).state, "alive");
    assert.equal(judgeProcess({ ...mark, start: start - 60_000 }).state, "stopped");
    child.stdin.end();
    await exited;
    assert.equal(judgeProcess(mark).state, "stopped");
  } finally {
    child.stdin.end();
  }
  const place = mkdtempSync(join(dir, "identity-"));
  assert.equal(processStateOf(place).state, "unknown");
  writeProcessIdentity(place);
  assert.equal(processStateOf(place).state, "alive");
  assert.equal(readProcessMark(place)?.pid, process.pid);
});

test("段のコマンドの印：見張り役が終わっているか、終わらせたと記録があるときだけ、残っていないとする（#468）", () => {
  const place = mkdtempSync(join(dir, "commands-"));
  const left = (commands: Parameters<typeof writeProcessIdentity>[1], alive: boolean) => {
    writeProcessIdentity(place, commands);
    return leftCommandsOf(
      place,
      probe({ ...currentProcess(), gone: () => !alive, startOf: () => (alive ? 500 : "gone") }),
    );
  };
  const tied = { state: "tied", keepers: [{ pid: 2 ** 30, at: 500 }] } as const;
  assert.equal(left(tied, false), null);
  assert.match(left(tied, true) ?? "", /見張り役 PID 1073741824/);
  // 見張り役を起動した後に始まった、同じ PID の別のプロセス
  assert.equal(
    left({ ...tied, keepers: [{ pid: 2 ** 30, at: 499 - START_MARGIN_MS }] }, true),
    null,
  );
  assert.match(left({ state: "unconfirmed" }, false) ?? "", /./);
  assert.match(left(undefined, false) ?? "", /./);
  assert.equal(left({ state: "ended" }, true), null);
});

test("Windows の PowerShell：SystemRoot から決めた場所のものを、要る環境変数だけで起動する（#468）", () => {
  const call = powerShellCall({
    systemroot: "C:\\Windows",
    PATH: "C:\\elsewhere",
    PSModulePath: "C:\\elsewhere",
    SOME_TOKEN: "x",
    Temp: "C:\\t",
  });
  assert.ok(call !== null);
  assert.match(
    call.file,
    /^C:\\Windows[\\/]System32[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/,
  );
  assert.deepEqual(Object.keys(call.env).sort(), ["PATH", "PSModulePath", "SystemRoot", "TEMP"]);
  assert.doesNotMatch(JSON.stringify(call.env), /elsewhere/);
  for (const SystemRoot of [undefined, "", "Windows", "\\\\server\\share"]) {
    assert.equal(powerShellCall({ SystemRoot }), null, String(SystemRoot));
  }
});
