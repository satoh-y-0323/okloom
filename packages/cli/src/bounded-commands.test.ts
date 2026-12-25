/** プロジェクトのコマンドを、決めた上限の中で必ず終える（docs/decisions.md「#441」） */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { executeCommand } from "./gate.ts";
import { etimeSeconds, guardCommand, waitForExit } from "./leftover-processes.ts";
import { leftMarker, leftProcessCode } from "./testing/left-process.ts";
import { killForTest, processLog, readPidFile } from "./testing/process-log.ts";
import { guardWorktree } from "./worktree-guard.ts";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "okloom-bounded-")));
const log = processLog(import.meta.url);
const pidFiles: string[] = [];
after(() => {
  for (const file of pidFiles) {
    const pid = readPidFile(file);
    if (pid !== null) killForTest(pid, "残ったプロセス", log, { marker: leftMarker(file) });
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const git = (args: string[], cwd: string): void => {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], {
    cwd,
    stdio: "ignore",
  });
};
const repo = join(root, "repo");
mkdirSync(repo);
git(["init", "-q"], repo);
git(["commit", "-q", "--allow-empty", "-m", "first"], repo);

/** Okloom が作った worktree */
function worktree(name: string): string {
  const dir = join(root, name);
  git(["worktree", "add", "-q", "--detach", dir], repo);
  guardWorktree(dir);
  return dir;
}

/**
 * 止められるまで動くプロセスを残して先に終わるコマンド。output が inherit なら、残るプロセスが出力の口を持つ。
 * newSession なら別のプロセスグループに移る（Windows では、親と一緒に終わらないよう、いつも切り離す）
 */
function leavingCommand(
  name: string,
  output: "inherit" | "ignore",
  newSession: boolean,
  exitCode = 0,
): { command: string; pidFile: string } {
  const pidFile = join(root, `${name}.pid`);
  pidFiles.push(pidFile);
  const script = join(root, `${name}.mjs`);
  writeFileSync(
    script,
    `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const child = spawn(process.execPath, ["-e", ${JSON.stringify(leftProcessCode(pidFile))}], {
  stdio: ["ignore", "${output}", "${output}"],
  detached: ${newSession || process.platform === "win32"},
  windowsHide: true,
});
child.unref();
writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
console.log("done");
process.exitCode = ${exitCode};
`,
  );
  return { command: `node "${script}"`, pidFile };
}

/** 戻らないときに抜け出すための、安全の上限 */
async function returns<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const never = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("コマンドの結果が返りません")), 90_000);
  });
  try {
    return await Promise.race([work, never]);
  } finally {
    clearTimeout(timer);
  }
}

const pidOf = (file: string): number => {
  const pid = readPidFile(file);
  assert.ok(pid !== null, `${file} に PID がありません`);
  return pid;
};

for (const { newSession, exitCode } of [
  { newSession: false, exitCode: 0 },
  { newSession: true, exitCode: 3 },
]) {
  test(`出力の口を持ったプロセスが残っても、終了コードのまま結果を返し、残ったものを止める（${newSession ? "別のセッション" : "同じグループ"}）`, async () => {
    const name = `held-${newSession}`;
    const cwd = worktree(name);
    const { command, pidFile } = leavingCommand(name, "inherit", newSession, exitCode);
    const logPath = join(root, `${name}.log`);
    const exit = await returns(
      executeCommand(command, cwd, process.env, 600_000, logPath, null, {
        limits: { drainMs: 1_000 },
      }),
    );
    assert.equal(exit.exitCode, exitCode);
    assert.equal(exit.timedOut, false);
    assert.match(exit.outputTail, /done[\s\S]*出力の口を持ったままのプロセス/);
    assert.match(readFileSync(logPath, "utf8"), /出力の口を持ったままのプロセス/);
    assert.deepEqual(await waitForExit([pidOf(pidFile)], 10_000), []);
  });
}

test("出力の口を持たずに残ったものは、待たず、止めない", async () => {
  const cwd = worktree("quiet");
  const { command, pidFile } = leavingCommand("quiet", "ignore", true);
  const exit = await returns(
    executeCommand(command, cwd, process.env, 600_000, join(root, "quiet.log"), null),
  );
  assert.equal(exit.exitCode, 0);
  assert.equal(exit.outputTail.trim(), "done");
  assert.deepEqual(await waitForExit([pidOf(pidFile)], 0), [pidOf(pidFile)]);
});

test("時間の上限では、親が先に終わって口を持つものだけが残っていても、止めて返す", async () => {
  const name = "timeout";
  const cwd = worktree(name);
  const { command, pidFile } = leavingCommand(name, "inherit", true);
  // シェルは続けて止まらないものを動かすので、時間の上限で止まる
  const stuck = join(root, "stuck.mjs");
  writeFileSync(stuck, "setInterval(() => {}, 1000);\n");
  const exit = await returns(
    executeCommand(
      `${command} && node "${stuck}"`,
      cwd,
      process.env,
      5_000,
      join(root, `${name}.log`),
      null,
      { limits: { graceMs: 2_000 } },
    ),
  );
  assert.equal(exit.timedOut, true);
  assert.notEqual(exit.exitCode, 0);
  assert.deepEqual(await waitForExit([pidOf(pidFile)], 10_000), []);
});

test("出力が量の上限を超えたら、止めて失敗にする。ログは上限までで、理由を書く", async () => {
  const cwd = worktree("flood");
  const script = join(root, "flood.mjs");
  // 止められるまで書き続ける。止めなければ 32 MiB で、正常に終わる
  writeFileSync(
    script,
    `import { once } from "node:events";
const chunk = "x".repeat(1023) + "\\n";
for (let i = 0; i < 32 * 1024; i++) if (!process.stdout.write(chunk)) await once(process.stdout, "drain");
`,
  );
  const logPath = join(root, "flood.log");
  const exit = await returns(
    executeCommand(`node "${script}"`, cwd, process.env, 600_000, logPath, null, {
      limits: { maxOutputBytes: 1024 * 1024 },
    }),
  );
  assert.notEqual(exit.exitCode, 0);
  assert.equal(exit.timedOut, false);
  assert.match(exit.outputTail, /出力が上限（1 MiB）を超えた/);
  const written = readFileSync(logPath, "utf8");
  assert.match(written, /出力が上限（1 MiB）を超えた/);
  assert.ok(written.length < 2 * 1024 * 1024, `${written.length} 文字`);
});

test("利用者のチェックアウトでは、worktree の中のものを探して止めない", async () => {
  const guard = await guardCommand(repo);
  guard.release();
  assert.equal(guard.bounds.stopRest, undefined);
});

test("etime の読み取り", () => {
  assert.equal(etimeSeconds("00:05"), 5);
  assert.equal(etimeSeconds("  01:02:03"), 3723);
  assert.equal(etimeSeconds("2-00:00:01"), 172_801);
  assert.equal(etimeSeconds("?"), null);
});
