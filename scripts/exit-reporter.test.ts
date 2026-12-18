import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describeSilentExit } from "./exit-reporter.ts";

const root = mkdtempSync(join(tmpdir(), "okloom-exit-reporter-"));
after(() => rmSync(root, { recursive: true, force: true }));
const reporter = fileURLToPath(new URL("./exit-reporter.ts", import.meta.url));
const processLogModule = pathToFileURL(
  fileURLToPath(new URL("../packages/cli/src/testing/process-log.ts", import.meta.url)),
).href;

test("ファイルの中のテストの失敗で説明できる落ち方と、ファイルでない失敗には何も出さない", () => {
  const error = { failureType: "subtestsFailed", exitCode: 1, signal: null };
  assert.equal(
    describeSilentExit({ type: "test:fail", data: { nesting: 0, details: { error } } }, root),
    null,
  );
  assert.equal(
    describeSilentExit(
      {
        type: "test:fail",
        data: { nesting: 1, details: { error: { failureType: "testCodeFailure" } } },
      },
      root,
    ),
    null,
  );
  assert.equal(describeSilentExit({ type: "test:pass", data: { nesting: 0 } }, root), null);
});

test("テストのプロセスが結果を出さずに終わると、終了コード・シグナルと、止める前に書いた記録を出す（Issue #287）", () => {
  const dir = join(root, "silent");
  const logDir = join(dir, "process-log");
  const file = join(dir, "silent.test.mjs");
  mkdirSync(dir);
  writeFileSync(
    file,
    `import { test } from "node:test";
import { processLog } from ${JSON.stringify(processLogModule)};
test("通る", () => {});
test("結果を出さずに終わる", () => {
  processLog(import.meta.url).write("kill", { pid: process.pid, why: "自分を止める" });
  process.kill(process.pid, "SIGKILL");
});
`,
  );
  const result = spawnSync(
    process.execPath,
    ["--test", `--test-reporter=${pathToFileURL(reporter).href}`, file],
    {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, NODE_TEST_CONTEXT: undefined, TEST_PROCESS_LOG: logDir },
      timeout: 60_000,
    },
  );
  const output = `${result.stdout}\n${result.stderr}`;
  assert.notEqual(result.status, 0, output);
  assert.match(
    output,
    /テストのファイルのプロセスが結果を出さずに終わりました: .*silent\.test\.mjs/,
    output,
  );
  const exit =
    process.platform === "win32"
      ? "終了コード 1、シグナル null"
      : "終了コード null、シグナル SIGKILL";
  assert.ok(output.includes(exit), output);
  assert.match(output, /"event":"kill".*"why":"自分を止める"/, output);
});
