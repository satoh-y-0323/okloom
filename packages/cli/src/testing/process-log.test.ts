import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { waitForExit } from "../leftover-processes.ts";
import {
  killForTest,
  PROCESS_LOG_ENV,
  processLog,
  readPidFile,
  unsafePidReason,
} from "./process-log.ts";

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

test("killForTest：PID の 0 は止めずに例外にして記録し、起動したプロセスはコマンドラインを記録してから止める", async () => {
  const { log, lines } = logIn("kill");
  assert.throws(() => killForTest(0, "空の PID のファイル", log), /止めません/);
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000) // okloom-kill-test"], {
    stdio: "ignore",
  });
  try {
    assert.ok(child.pid !== undefined);
    killForTest(child.pid, "テストのプロセス", log);
    assert.deepEqual(await waitForExit([child.pid], 10_000), []);
    // もう終わったものは、止められなかったと記録して例外にしない
    killForTest(child.pid, "もう一度", log);
  } finally {
    child.kill("SIGKILL");
  }
  const written = lines();
  assert.deepEqual(
    written.map((line) => line.event),
    ["kill_refused", "kill", "kill", "kill_failed"],
  );
  assert.equal(written[0]?.pid, 0);
  assert.match(String(written[1]?.process), /okloom-kill-test/);
  assert.equal(written[3]?.code, "ESRCH");
});
