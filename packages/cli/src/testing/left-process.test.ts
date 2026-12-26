import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  describeProcess,
  isLeftProcess,
  leftMarker,
  leftProcessCode,
  leftProcessState,
  parsePsRow,
  processInfo,
  stopLeftProcess,
} from "./left-process.ts";

const dir = mkdtempSync(join(tmpdir(), "okloom-left-"));
const started: ChildProcess[] = [];
after(() => {
  for (const child of started) child.kill("SIGKILL");
  rmSync(dir, { recursive: true, force: true });
});

function start(code: string): ChildProcess {
  const child = spawn(process.execPath, ["-e", code], { stdio: "ignore", windowsHide: true });
  started.push(child);
  return child;
}

test("印はファイルごとに違い、英数字と - だけで、残すプロセスのコードに入る", () => {
  const a = leftMarker(join(dir, "a.pid"));
  assert.match(a, /^okloom-left-[0-9a-f]{16}$/);
  assert.notEqual(a, leftMarker(join(dir, "b.pid")));
  assert.ok(leftProcessCode(join(dir, "a.pid")).includes(a));
  assert.equal(isLeftProcess(null, a), false);
  assert.match(describeProcess(1, null), /PID 1: 動いていない/);
});

test("PID が使い回されても、印のない別のプロセスは「残っている」とみなさず、止めもしない（Issue #257）", () => {
  const pidFile = join(dir, "reused.pid");
  // 使い回しを模す：PID のファイルが、印のない別の生きたプロセスを指す
  const other = start("setInterval(() => {}, 1000)");
  assert.ok(other.pid !== undefined);
  writeFileSync(pidFile, String(other.pid));
  const info = processInfo(other.pid);
  assert.ok(info !== null, "動いているプロセスを読めません");
  assert.equal(info.pid, other.pid);
  assert.equal(info.ppid, process.pid);
  assert.notEqual(info.started, "");
  const state = leftProcessState(pidFile);
  assert.equal(state.alive, false, state.detail);
  assert.match(
    state.detail,
    new RegExp(`PID ${other.pid}: 親 ${process.pid}、開始 .+、コマンドライン .*setInterval`),
  );
  assert.match(state.detail, /がないので別のプロセス/);
  stopLeftProcess(pidFile);
  assert.ok(processInfo(other.pid) !== null, "印のない別のプロセスを止めました");
});

test("印の付いた残したプロセスは「残っている」とみなし、止めると「動いていない」になる", async () => {
  const pidFile = join(dir, "left.pid");
  const left = start(leftProcessCode(pidFile));
  assert.ok(left.pid !== undefined);
  writeFileSync(pidFile, String(left.pid));
  const state = leftProcessState(pidFile);
  assert.equal(state.alive, true, state.detail);
  assert.ok(state.detail.includes(leftMarker(pidFile)), state.detail);
  // コマンドラインを取れなければ、残っていると数えるが、本人とはしない（止めない。Issue #459）
  const unknown = leftProcessState(pidFile, (pid) => ({ pid, ppid: 1, started: "x", command: "" }));
  assert.deepEqual([unknown.alive, unknown.own], [true, false]);
  assert.match(unknown.detail, /本人か確かめられない/);
  const exited = new Promise((resolveExit) => left.on("exit", resolveExit));
  stopLeftProcess(pidFile);
  await exited;
  const stopped = leftProcessState(pidFile);
  assert.equal(stopped.alive, false, stopped.detail);
});

test("PID のファイルがなければ、残っていないとし、読めないと書く", () => {
  const state = leftProcessState(join(dir, "missing.pid"));
  assert.equal(state.alive, false);
  assert.equal(state.pid, null);
  assert.match(state.detail, /PID を読めない/);
});

test("ps の行：コマンドラインの形はそのまま読み、取れない形は空にする。回収待ちは「いない」、読めない形は区別する（Issue #459）", () => {
  const row = (stat: string, command: string) =>
    parsePsRow(` 12  3 ${stat} Sat Dec 26 10:00:00 2026 ${command}`);
  const started = "Sat Dec 26 10:00:00 2026";
  for (const command of ["node -e x // [mark]", "[a] b", "(a) b", "- x"]) {
    assert.deepEqual(row("Ss", command), { pid: 12, ppid: 3, started, command });
  }
  for (const command of ["-", "[node]", "(node)", "[kworker/0:1-events]"]) {
    assert.equal(row("S", command)?.command, "", command);
  }
  assert.equal(row("Z", "[node] <defunct>"), null);
  assert.equal(parsePsRow("壊れた行"), undefined);
});

test("プロセスの一覧を読めなければ、「いない」とせずに例外にする（Issue #459）", {
  skip: process.platform === "win32" ? "ps を使うのは Linux と macOS だけ" : false,
}, () => {
  const path = process.env.PATH;
  process.env.PATH = join(dir, "nowhere");
  try {
    assert.throws(() => processInfo(process.pid), /プロセスの一覧を読めません/);
  } finally {
    process.env.PATH = path;
  }
});
