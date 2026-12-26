import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { type ProcessInfo, parsePsRow, processInfo } from "./left-process.ts";
import {
  killForTest,
  PROCESS_LOG_ENV,
  processLog,
  readPidFile,
  remaining,
  unsafePidReason,
  waitStopped,
} from "./process-log.ts";
import { waitUntil } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "okloom-process-log-"));
after(() => rmSync(root, { recursive: true, force: true }));

function logIn(name: string) {
  const dir = join(root, name);
  const log = processLog(import.meta.url, { [PROCESS_LOG_ENV]: dir });
  const lines = (): Record<string, unknown>[] =>
    log.file === null
      ? []
      : readFileSync(log.file, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line));
  return { log, lines };
}

test("readPidFile：正の整数が書き終わっているときだけ PID を返す（作られた直後の空のファイルは null）", () => {
  const file = join(root, "worker.pid");
  assert.equal(readPidFile(file), null);
  writeFileSync(file, "");
  assert.equal(readPidFile(file), null);
  writeFileSync(file, "0");
  assert.equal(readPidFile(file), null);
  writeFileSync(file, "12a");
  assert.equal(readPidFile(file), null);
  writeFileSync(file, "1234\n");
  assert.equal(readPidFile(file), 1234);
});

test("unsafePidReason：0・負・整数でないもの・自分・親は止めない", () => {
  for (const pid of [0, -1, Number.NaN, 1.5, process.pid, process.ppid]) {
    assert.notEqual(unsafePidReason(pid), null, String(pid));
  }
  assert.equal(unsafePidReason(process.pid + 100_000), null);
});

test("processLog：置き場所がなければ書かず、あればテストのファイル名と PID の名前で 1 行ずつ足す", () => {
  const none = processLog(import.meta.url, {});
  assert.equal(none.file, null);
  none.write("ignored");
  const { log, lines } = logIn("write");
  assert.ok(log.file?.endsWith(`process-log.test.ts-${process.pid}.jsonl`), log.file ?? "");
  log.write("one", { a: 1 });
  log.write("two");
  assert.deepEqual(
    lines().map((line) => [line.event, line.testPid, line.a]),
    [
      ["one", process.pid, 1],
      ["two", process.pid, undefined],
    ],
  );
});

test("processLog：書く先のディレクトリが途中で消えても、作り直して記録を続ける（Issue #300）", () => {
  const { log, lines } = logIn("removed");
  log.write("before");
  assert.ok(log.file !== null);
  rmSync(join(root, "removed"), { recursive: true, force: true });
  log.write("after");
  assert.deepEqual(
    lines().map((line) => line.event),
    ["after"],
  );
});

test("processLog：書けなくても例外にせず、標準エラーに 1 回だけ警告してテストを続ける（Issue #300）", (t) => {
  // 置き場所のディレクトリの場所にファイルがあると、作ることも書くこともできない
  const blocked = join(root, "blocked");
  mkdirSync(root, { recursive: true });
  writeFileSync(blocked, "ディレクトリではない");
  const log = processLog(import.meta.url, { [PROCESS_LOG_ENV]: blocked });
  const warnings: string[] = [];
  t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => {
    warnings.push(String(chunk));
    return true;
  });
  log.write("one");
  log.write("two");
  t.mock.restoreAll();
  assert.equal(warnings.length, 1, warnings.join(""));
  assert.match(warnings[0] ?? "", /テストのプロセスの記録を書けませんでした.*テストは続けます/);
});

test("killForTest：PID の 0 は止めずに例外にして記録し、起動したプロセスはコマンドラインを記録してから止める", async () => {
  const { log, lines } = logIn("kill");
  assert.throws(() => killForTest(0, "空の PID のファイル", log, { marker: "x" }), /止めません/);
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000) // okloom-kill-test"], {
    stdio: "ignore",
  });
  try {
    assert.ok(child.pid !== undefined);
    await new Promise((resolveSpawn) => child.once("spawn", resolveSpawn));
    const info = processInfo(child.pid);
    assert.ok(info !== null);
    // Linux・macOS は回収されるまで PID が残る（ゾンビには kill が届く）ので、exit を待つ
    const exited = new Promise((resolveExit) => child.once("exit", resolveExit));
    killForTest(child.pid, "テストのプロセス", log, { started: info.started });
    await exited;
  } finally {
    child.kill("SIGKILL");
  }
  const written = lines();
  assert.deepEqual(
    written.map((line) => line.event),
    ["kill_refused", "kill"],
  );
  assert.equal(written[0]?.pid, 0);
  assert.match(String(written[1]?.process), /okloom-kill-test/);
});

test("killForTest：控えた開始時刻か印が合わないプロセス（PID の使い回し）と、もう終わったプロセスは止めずに記録する", async () => {
  const { log, lines } = logIn("kill-skip");
  const child = spawn(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000) // okloom-kill-other"],
    {
      stdio: "ignore",
    },
  );
  try {
    assert.ok(child.pid !== undefined);
    await new Promise((resolveSpawn) => child.once("spawn", resolveSpawn));
    const pid = child.pid;
    // 別のテストが起動した、同じ PID を使い回したプロセスに当たった場面
    killForTest(pid, "印の違うプロセス", log, { marker: "okloom-kill-test" });
    killForTest(pid, "開始時刻の違うプロセス", log, { started: "1970-01-01T00:00:00" });
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
    const exited = new Promise((resolveExit) => child.once("exit", resolveExit));
    child.kill("SIGKILL");
    await exited;
    await waitUntil("終わったプロセスが一覧から消えるの", () => processInfo(pid) === null);
    killForTest(pid, "終わったプロセス", log, { marker: "okloom-kill-other" });
  } finally {
    child.kill("SIGKILL");
  }
  const written = lines();
  assert.deepEqual(
    written.map((line) => line.event),
    ["kill_skipped", "kill_skipped", "kill_gone"],
  );
  assert.match(String(written[0]?.process), /okloom-kill-other/);
  assert.deepEqual(written[1]?.expected, { started: "1970-01-01T00:00:00" });
});

test("waitStopped：PID が別のプロセスに使われていれば通り、本人が残っていれば説明を付けて落ちる。本人か確かめられなければ残っていると数える（Issue #459）", async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000) // okloom-stop-test"], {
    stdio: "ignore",
    windowsHide: true,
  });
  const exited = new Promise((resolveExit) => child.once("exit", resolveExit));
  try {
    await new Promise((resolveSpawn) => child.once("spawn", resolveSpawn));
    const pid = child.pid as number;
    const own = { pid, label: "孫", expected: { marker: "okloom-stop-test" } };
    const info = processInfo(pid);
    assert.ok(info !== null);

    // 使い回しを模す：控えた PID を、印や開始時刻の合わない別のプロセスが使っている
    await waitStopped("別のプロセス", [
      { pid, expected: { marker: "okloom-stop-other" } },
      { pid, expected: { started: "1970-01-01T00:00:00" } },
    ]);

    // 本人が残っている
    await assert.rejects(waitStopped("残った孫", [own], 0), (error: Error) => {
      assert.match(error.message, /残った孫が止まるのを待ちきれませんでした/);
      assert.match(
        error.message,
        new RegExp(`孫 PID ${pid}: 親 ${process.pid}、開始 .+、コマンドライン .*okloom-stop-test`),
      );
      return true;
    });
    const byStart = { pid, expected: { started: info.started } };
    assert.match(String(remaining(byStart, () => info)), /okloom-stop-test/);

    // 本人か確かめられない：一覧を読めない・コマンドラインが空
    const unreadable = (): ProcessInfo => {
      throw new Error("権限がない");
    };
    assert.match(String(remaining(own, unreadable)), /本人か確かめられない（権限がない）/);
    assert.match(
      String(remaining(own, () => ({ ...info, command: "" }))),
      /（読めない）（本人か確かめられない）/,
    );

    // コマンドラインを取れないとき、ps は空ではなくこの形を書く
    for (const shown of ["-", "[node]", "(node)", ""]) {
      const row = parsePsRow(`${pid} ${process.ppid} S Sat Dec 26 10:00:00 2026 ${shown}`.trim());
      assert.match(String(remaining(own, () => row ?? null)), /本人か確かめられない/, shown);
    }

    // 上限を過ぎた後は、1 件だけを読む
    let reads = 0;
    const counted = (): ProcessInfo => {
      reads += 1;
      return info;
    };
    await assert.rejects(
      waitStopped("孫たち", [own, { ...own, label: "次の孫" }], 0, counted),
      /孫 PID \d+: 親 [\s\S]*次の孫 PID \d+: PID が残っている（上限を過ぎたので読んでいない）/,
    );
    assert.equal(reads, 1);

    child.kill("SIGKILL");
    await exited;
    await waitStopped("止まった孫", [own]);
  } finally {
    child.kill("SIGKILL");
  }
  // 確かめられない PID を「止まった」にしない。2 件目でも、上限を過ぎていても同じ
  const gone = { pid: Number(child.pid), expected: { marker: "okloom-stop-test" } };
  const broken = { pid: Number.NaN, label: "次の孫", expected: { marker: "x" } };
  await assert.rejects(waitStopped("孫", [gone, broken], 0), /次の孫 .*NaN は正の整数/);
  await assert.rejects(waitStopped("孫", [{ pid: 0, expected: { marker: "x" } }]), /正の整数/);
});
