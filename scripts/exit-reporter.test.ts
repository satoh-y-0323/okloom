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
const testEnv = fileURLToPath(new URL("./test-env.ts", import.meta.url));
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

test("--import の test-env で動かすと、後から起動したファイルが先のファイルの記録を消さず、レポーターが既定の場所の記録を出す（Issue #300）", () => {
  // `--test` と一緒の `--import` は、テストのファイルごとの子のプロセスでだけ動き、親（レポーター）では動かない。
  // TEST_PROCESS_LOG を渡さずに 2 つのファイルを同時に動かし、first が記録を書いた後に second が起動しても、
  // first の記録が残り、親のレポーターが既定の場所（test-results/process-log/）から読めることを確かめる
  const dir = join(root, "two-files");
  const started = join(dir, "second-started");
  mkdirSync(dir);
  writeFileSync(
    join(dir, "first.test.mjs"),
    `import { existsSync } from "node:fs";
import { test } from "node:test";
import { processLog } from ${JSON.stringify(processLogModule)};
test("second の起動を待ってから、結果を出さずに終わる", async () => {
  const log = processLog(import.meta.url);
  log.write("before_second");
  // second のファイルの test-env.ts は second のテストより先に動く。待つ上限は止まったときの安全のため
  const limit = Date.now() + 60_000;
  while (!existsSync(${JSON.stringify(started)})) {
    if (Date.now() > limit) throw new Error("second が起動しませんでした");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  log.write("after_second");
  process.kill(process.pid, "SIGKILL");
});
`,
  );
  writeFileSync(
    join(dir, "second.test.mjs"),
    `import { writeFileSync } from "node:fs";
import { test } from "node:test";
test("起動した印を書く", () => {
  writeFileSync(${JSON.stringify(started)}, "");
});
`,
  );
  const { TEST_PROCESS_LOG: _, ...env } = process.env;
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      pathToFileURL(testEnv).href,
      "--test",
      "--test-concurrency=2",
      `--test-reporter=${pathToFileURL(reporter).href}`,
      "first.test.mjs",
      "second.test.mjs",
    ],
    {
      cwd: dir,
      encoding: "utf8",
      env: { ...env, NODE_TEST_CONTEXT: undefined },
      timeout: 120_000,
    },
  );
  const output = `${result.stdout}\n${result.stderr}`;
  assert.notEqual(result.status, 0, output);
  assert.match(
    output,
    /テストのファイルのプロセスが結果を出さずに終わりました: .*first\.test\.mjs/,
    output,
  );
  assert.ok(output.includes(join(dir, "test-results", "process-log")), output);
  assert.match(output, /"event":"before_second"/, output);
  assert.match(output, /"event":"after_second"/, output);
});
