/** プロジェクトのコマンドを、決めた上限の中で必ず終える（docs/decisions.md「#441」） */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { after, test } from "node:test";
import { runCliCase } from "./baseline.ts";
import { boundChild, boundNote } from "./bounded-child.ts";
import { executeCommand } from "./gate.ts";
import {
  chooseChild,
  etimeSeconds,
  GATED_COMMAND_MAX,
  guardCommand,
  spawnShell,
  startedSince,
  waitForExit,
} from "./leftover-processes.ts";
import { runQualityTool } from "./quality-tool-run.ts";
import { LogWriteError } from "./safe-write.ts";
import { failLogWrites } from "./testing/fail-log-writes.ts";
import { leftMarker, leftProcessCode, processInfo } from "./testing/left-process.ts";
import {
  killForTest,
  processLog,
  readPidFile,
  type StopTarget,
  waitStopped,
} from "./testing/process-log.ts";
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

/** 残したプロセスが止まったこと */
const leftStopped = (file: string): Promise<void> =>
  waitStopped("残したプロセス", [{ pid: pidOf(file), expected: { marker: leftMarker(file) } }]);

/** 動いている見張りを止め、終わるまで待つ */
async function killKeeper(pid: number): Promise<void> {
  const info = processInfo(pid);
  assert.ok(info !== null, "見張りが動いていません");
  process.kill(pid);
  await waitStopped("見張り", [{ pid, expected: { started: info.started } }]);
}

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
    await leftStopped(pidFile);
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

test("出力の口を持たずに残ったものは、コマンドを起動した側が終わった後も止めない", async () => {
  const cwd = worktree("daemon");
  const { command, pidFile } = leavingCommand("daemon", "ignore", true);
  // Okloom の代わりに、コマンドを 1 つ動かしてすぐ終わるプロセス
  const script = join(root, "runner.mts");
  const gate = new URL("./gate.ts", import.meta.url).href;
  writeFileSync(
    script,
    `import { executeCommand } from ${JSON.stringify(gate)};
const exit = await executeCommand(${JSON.stringify(command)}, ${JSON.stringify(cwd)}, process.env, 600_000, ${JSON.stringify(join(root, "daemon.log"))}, null);
process.exit(exit.exitCode === 0 ? 0 : 1);
`,
  );
  const status = await returns(
    new Promise<number | null>((done) => {
      spawn(process.execPath, [script], { stdio: "inherit", windowsHide: true }).once(
        "close",
        done,
      );
    }),
  );
  assert.equal(status, 0);
  // Windows が、終わった側のジョブの中のものを止め終わるまで見張る。止まれば、その時点で落ちる
  assert.deepEqual(await waitForExit([pidOf(pidFile)], 2_000), [pidOf(pidFile)]);
});

test("コマンドの記号・引用・環境変数の読まれ方・標準入力・終了コードは、シェルで直接起動したときと同じ", async () => {
  const cwd = worktree("shell");
  const echo = join(root, "echo.mjs");
  writeFileSync(
    echo,
    `console.log(JSON.stringify(process.argv.slice(3)));
let text = "";
process.stdin.on("data", (d) => { text += d; }).on("end", () => {
  console.log(JSON.stringify(text));
  process.exit(Number(process.argv[2]));
});
`,
  );
  const node = `node "${echo}"`;
  const env = { ...process.env, SHELL_TEST: "a b" };
  const spaced = join(root, "空白 と日本語");
  mkdirSync(spaced, { recursive: true });
  const there = join(spaced, "echo.mjs");
  writeFileSync(there, readFileSync(echo));
  const windows = [
    `${node} 0 %SHELL_TEST% %NO_SUCH_VARIABLE% %% %%SHELL_TEST%% ^& ^^ "^" "%SHELL_TEST%"`,
    `${node} 0 a^|b a^>b "a|b" "a>b" "a&b" !a! ^!b^! "!SHELL_TEST!"`,
    `${node} 0 "a "b c" d" """ C:\\x\\ "C:\\x y\\\\"`,
    `exit /b 3`,
    `cmd /c exit 5 && echo no`,
    `cmd /c exit 5 || cmd /c exit 6`,
    `cmd /c exit 5 & ${node} 0 after`,
    `(echo a & echo b) > out.txt && type out.txt | sort /r`,
    `if exist out.txt (echo yes) else (echo no)`,
    `for %i in (1 2) do @echo %i`,
    `set "V=1"&& call echo %V%`,
    `echo a>nul&echo b\\`,
    `"${process.execPath}" "${there}" 2 "x"`,
    `nosuchcommand 2>nul`,
  ];
  for (const command of [
    `${node} 3 "a b" "x&y" "100%" !SHELL_TEST! 日本語`,
    `node "${there}" 0 "空白 と日本語" x`,
    `${node} 0 a && ${node} 5 "q"`,
    `(exit 4) || (echo no&& exit 9)`,
    `echo "quoted"`,
    "exit 7",
    `${node} 6 ${"a".repeat(GATED_COMMAND_MAX)}`,
    ...(process.platform === "win32" ? windows : [`${node} 0 $SHELL_TEST '\\' \\&`]),
  ]) {
    const plain = await returns(
      new Promise<{ code: number | null; text: string }>((done) => {
        const child = spawn(command, {
          cwd,
          env,
          shell: true,
          stdio: ["ignore", "pipe", "inherit"],
          windowsHide: true,
        });
        let text = "";
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
          text += chunk;
        });
        child.once("close", (code) => done({ code, text }));
      }),
    );
    const guard = await guardCommand(cwd);
    const child = guard.spawnShell(command, { cwd, env });
    const out: Buffer[] = [];
    const end = await returns(
      boundChild(child, { timeoutMs: 80_000, ...guard.bounds, onStdout: (c) => out.push(c) }),
    );
    guard.release();
    assert.deepEqual(
      { code: end.exitCode, text: Buffer.concat(out).toString("utf8") },
      plain,
      command,
    );
  }
});

test("setup が裏で起動したままにしたものは、同じ実行の後のコマンドが使える", async () => {
  const cwd = worktree("service");
  const pidFile = join(root, "service.pid");
  const portFile = join(root, "service.port");
  pidFiles.push(pidFile);
  const code = `require("node:http").createServer((q, r) => r.end("up")).listen(0, "127.0.0.1", function () { require("node:fs").writeFileSync(${JSON.stringify(portFile)}, String(this.address().port)); }); ${leftProcessCode(pidFile)}`;
  const setup = join(root, "service-setup.mjs");
  writeFileSync(
    setup,
    `import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const child = spawn(process.execPath, ["-e", ${JSON.stringify(code)}], { stdio: "ignore", detached: true, windowsHide: true });
child.unref();
writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
const timer = setInterval(() => {
  if (existsSync(${JSON.stringify(portFile)}) && readFileSync(${JSON.stringify(portFile)}, "utf8") !== "") clearInterval(timer);
}, 20);
`,
  );
  const check = join(root, "service-check.mjs");
  writeFileSync(
    check,
    `import { readFileSync } from "node:fs";
const answer = await fetch("http://127.0.0.1:" + readFileSync(${JSON.stringify(portFile)}, "utf8"));
console.log(await answer.text());
`,
  );
  const at = (script: string, name: string) =>
    returns(executeCommand(`node "${script}"`, cwd, process.env, 80_000, join(root, name), null));
  assert.equal((await at(setup, "service-setup.log")).exitCode, 0);
  for (const name of ["check", "e2e"]) {
    const exit = await at(check, `service-${name}.log`);
    assert.equal(exit.exitCode, 0, exit.outputTail);
    assert.match(exit.outputTail, /^up/);
  }
});

/** 自分が起動したシェルと、その中のシェル（Windows） */
function shellsFrom(root: number): StopTarget[] {
  const text = execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Get-CimInstance Win32_Process -Filter \"Name='cmd.exe'\" | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId) $($_.CreationDate.ToString('o'))\" }",
    ],
    { encoding: "utf8", windowsHide: true },
  );
  const rows = [...text.matchAll(/^(\d+) (\d+) (\S+)\s*$/gm)].map((m) => ({
    pid: Number(m[1]),
    ppid: Number(m[2]),
    expected: { started: String(m[3]) },
  }));
  const found: typeof rows = [];
  for (let next = rows.filter((row) => row.pid === root); next.length > 0; ) {
    found.push(...next);
    const parents = next.map((row) => row.pid);
    next = rows.filter((row) => parents.includes(row.ppid));
  }
  return found;
}

test("Windows：時間切れ・量の上限・止める合図のどれでも、外側と内側のシェルが残らない。長いコマンドと、動き始めた後にジョブに入れたものも同じ", {
  skip: process.platform !== "win32" ? "シェルを重ねるのは Windows だけ" : false,
}, async () => {
  const cwd = worktree("shells");
  const release = join(root, "shells-go");
  const script = join(root, "shells.mjs");
  writeFileSync(
    script,
    `import { existsSync } from "node:fs";
console.log("up");
setInterval(() => { if (existsSync(${JSON.stringify(release)})) process.stdout.write("x".repeat(5000)); }, 50);
`,
  );
  for (const kind of ["timeout", "overflow", "abort", "long", "late"] as const) {
    rmSync(release, { force: true });
    const padding = kind === "long" ? ` ${"a".repeat(GATED_COMMAND_MAX)}` : "";
    const guard = await guardCommand(cwd);
    const spawnIn = kind === "late" ? spawnShell : guard.spawnShell;
    const child = spawnIn(`node "${script}"${padding}`, { cwd, env: process.env });
    assert.ok(child.pid !== undefined);
    const stopper = new AbortController();
    let up: () => void = () => {};
    const ready = new Promise<void>((done) => {
      up = done;
    });
    const ending = boundChild(child, {
      timeoutMs: kind === "timeout" ? 5_000 : 80_000,
      maxOutputBytes: 1_000,
      ...guard.bounds,
      signal: stopper.signal,
      onStdout: () => up(),
    });
    await returns(ready);
    // 中の node が動いてからジョブに入れるので、node はジョブの外にいる
    if (kind === "late") guard.started(child);
    const shells = shellsFrom(child.pid);
    assert.equal(shells.length, kind === "long" || kind === "late" ? 1 : 3, kind);
    if (kind === "overflow") writeFileSync(release, "");
    if (kind === "abort" || kind === "long" || kind === "late") stopper.abort();
    const end = await returns(ending);
    guard.release();
    assert.notEqual(end.exitCode, 0, kind);
    assert.deepEqual(
      [end.timedOut, end.overflowed],
      [kind === "timeout", kind === "overflow"],
      kind,
    );
    assert.equal(end.unstopped, false, kind);
    await waitStopped(`シェル（${kind}）`, shells);
  }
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
  await leftStopped(pidFile);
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

/** 起動したものを、止める処理を差し替えて見張る */
const launch = (command: string, cwd: string) =>
  spawn(command, {
    cwd,
    shell: true,
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
    windowsHide: true,
  });

for (const [label, stopRest] of [
  ["見つけられない", async () => {}],
  ["失敗する", async () => Promise.reject(new Error("プロセスの一覧を読めません"))],
  ["返らない", () => new Promise<void>(() => {})],
] as const) {
  test(`残ったプロセスを止める処理が${label}ときも、結果を返し、止めきれなかったことを伝える`, async () => {
    const { command, pidFile } = leavingCommand(`unstopped-${label}`, "inherit", true);
    const end = await returns(
      boundChild(launch(command, root), {
        timeoutMs: 600_000,
        drainMs: 500,
        graceMs: 500,
        stopTimeoutMs: 500,
        // Windows で、止めたと答えて止めない
        killAll: async () => true,
        stopRest,
      }),
    );
    assert.deepEqual([end.exitCode, end.held, end.unstopped], [0, true, true]);
    assert.match(String(boundNote(end)), /ファイルに向けて起動[\s\S]*止めきれなかったプロセス/);
    assert.deepEqual(await waitForExit([pidOf(pidFile)], 0), [pidOf(pidFile)]);
  });
}

test("ログへの書き込みが追いつかない間は読むのを待ち、出力をメモリーにためない", async () => {
  const script = join(root, "much.mjs");
  const total = 8 * 1024 * 1024;
  writeFileSync(
    script,
    `import { once } from "node:events";
const chunk = "x".repeat(1023) + "\\n";
for (let i = 0; i < ${total / 1024}; i++) if (!process.stdout.write(chunk)) await once(process.stdout, "drain");
`,
  );
  let written = 0;
  let most = 0;
  const slow = new Writable({
    write(chunk: Buffer, _encoding, done) {
      written += chunk.length;
      most = Math.max(most, slow.writableLength);
      setTimeout(done, 1);
    },
  });
  const end = await returns(
    boundChild(launch(`node "${script}"`, root), {
      timeoutMs: 600_000,
      log: slow,
      onStdout: (chunk) => slow.write(chunk),
    }),
  );
  await new Promise<void>((done) => slow.end(() => done()));
  assert.equal(end.exitCode, 0);
  assert.equal(written, total);
  assert.ok(most <= 1024 * 1024, `${most} バイトたまった`);
});

test("途中で切れているかもしれない出力は、結果として読まない（現在の動作の記録・テストの品質の道具）", async () => {
  const recorded = leavingCommand("held-case", "inherit", false);
  const output = await returns(
    runCliCase(
      { kind: "cli", command: recorded.command, evidence: [] },
      { kind: "cli", args: [] },
      worktree("held-case"),
      600_000,
      [],
      undefined,
      { drainMs: 1_000 },
    ),
  );
  assert.deepEqual([output.timedOut, output.exitCode], [true, null]);

  leavingCommand("held-tool", "inherit", false);
  const run = await returns(
    runQualityTool(["node", join(root, "held-tool.mjs")], {
      cwd: root,
      env: process.env,
      timeoutMs: 600_000,
      logPath: join(root, "held-tool.log"),
      sandbox: null,
      limits: { drainMs: 1_000 },
    }),
  );
  assert.equal(run.kind, "failed");
  assert.match(run.kind === "failed" ? run.reason : "", /出力の口を持ったままのプロセス/);
});

test("利用者のチェックアウトでは、worktree の中のものを探して止めない", async () => {
  const guard = await guardCommand(repo);
  guard.release();
  assert.equal(guard.bounds.stopRest, undefined);
});

test("子のプロセスは、親より後に作られたものが 1 つだけのときに選ぶ", () => {
  const row = (p: number, q: number, t: string, n = "cmd.exe") => ({ p, q, n, t });
  const self = row(10, 1, "638000000000000100");
  const child = row(11, 10, "638000000000000200");
  const old = row(12, 10, "638000000000000099", "explorer.exe");
  type Row = ReturnType<typeof row>;
  const choose = (...rows: Row[]) =>
    chooseChild(`children ${rows.map((r) => `${r.p}|${r.q}|${r.t}|${r.n}/`).join("")}`, 10);
  const chosen = { pid: 11, born: child.t };
  assert.deepEqual(choose(self, child), chosen);
  assert.deepEqual(choose(self, row(11, 10, self.t)), { pid: 11, born: self.t });
  const screen = row(13, 10, "638000000000000150", "conhost.exe");
  assert.deepEqual(choose(self, old, child, screen), chosen);
  // まだいないので待つ
  assert.equal(choose(self), null);
  assert.equal(choose(self, old), null);
  // どれも選ばない
  assert.match(
    String(choose(self, child, row(13, 10, "638000000000000300"))),
    /1 つに決められません/,
  );
  assert.match(String(choose(old)), /親のプロセスが終わっています/);
  assert.match(String(choose({ ...self, t: "" }, child)), /作成時刻を読めません/);
  assert.match(String(choose(self, { ...child, t: "" })), /作成時刻を読めません/);
  assert.match(String(chooseChild("error x", 10)), /子のプロセスを読めません/);
});

test("Windows：見張りのジョブに入れられなかったコマンドは、見張りが落ちても失敗にしない", {
  skip: process.platform !== "win32" ? "ジョブオブジェクトは Windows だけ" : false,
}, async () => {
  const cwd = worktree("unassigned");
  const guard = await guardCommand(cwd);
  assert.ok(guard.keeperPid !== undefined);
  await killKeeper(guard.keeperPid);
  const child = guard.spawnShell("exit 0", { cwd, env: process.env });
  const end = await returns(boundChild(child, { timeoutMs: 80_000, ...guard.bounds }));
  guard.release();
  assert.deepEqual([end.exitCode, end.lost], [0, false]);
});

test("Windows：案内した起動のしかたなら、裏で動かし続けるものは出力の口を持たない", {
  skip: process.platform !== "win32" ? "start と Start-Process は Windows だけ" : false,
}, async () => {
  const cwd = worktree("start-process");
  const file = join(root, "start-process.pid");
  pidFiles.push(file);
  const server = join(root, "start-process-server.mjs");
  writeFileSync(
    server,
    `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(file)}, String(process.pid));
setInterval(() => {}, 1000);
`,
  );
  const wait = join(root, "start-process-wait.mjs");
  writeFileSync(
    wait,
    `import { existsSync } from "node:fs";
const timer = setInterval(() => { if (existsSync(${JSON.stringify(file)})) clearInterval(timer); }, 50);
`,
  );
  const out = join(root, "start-process.log");
  const start = `powershell -NoProfile -Command "Start-Process -WindowStyle Hidden cmd '/c node ${server} ${leftMarker(file)} > ${out} 2>&1'"`;
  const guard = await guardCommand(cwd);
  const child = guard.spawnShell(`${start} && node "${wait}"`, { cwd, env: process.env });
  const end = await returns(boundChild(child, { timeoutMs: 80_000, ...guard.bounds }));
  guard.release();
  assert.deepEqual([end.exitCode, end.held], [0, false]);
  const pid = readPidFile(file);
  assert.ok(pid !== null);
  process.kill(pid, 0);
});

test("用意ができてから、開始の時刻を取り、時間の上限を数え始めて、コマンドを始める", async () => {
  const events: string[] = [];
  let clock = 1_000;
  const child = spawn(
    process.execPath,
    ["-e", 'console.log("ready"); process.stdin.on("data", () => process.exit(3))'],
    { detached: process.platform !== "win32", stdio: ["pipe", "pipe", "pipe"] },
  );
  let ready: () => void = () => {};
  const up = new Promise<void>((done) => {
    ready = done;
  });
  const end = await returns(
    boundChild(child, {
      timeoutMs: 80_000,
      now: () => {
        events.push("時刻");
        clock += 7;
        return clock;
      },
      gate: {
        prepare: async () => {
          await up;
          events.push("用意");
        },
        open: () => {
          events.push("開始");
          child.stdin?.end("go");
        },
      },
      onStdout: () => ready(),
    }),
  );
  assert.equal(end.exitCode, 3);
  assert.deepEqual(events.slice(0, 3), ["用意", "時刻", "開始"]);
  // 開始の後に時計を読むのは、終わりと、口が閉じたとき
  assert.deepEqual(events.slice(3), ["時刻", "時刻"]);
  assert.equal(end.elapsedMs, 14);
});

test("用意の間は、時間の上限を数えない", async () => {
  const events: string[] = [];
  const child = spawn(
    process.execPath,
    ["-e", 'console.log("ready"); setInterval(() => {}, 1000)'],
    { detached: process.platform !== "win32", stdio: ["pipe", "pipe", "pipe"] },
  );
  let ready: () => void = () => {};
  const up = new Promise<void>((done) => {
    ready = done;
  });
  const end = await returns(
    boundChild(child, {
      // 子が起動して出力するより短い。用意の間に数えれば、開始の前に止まる
      timeoutMs: 1,
      gate: { prepare: () => up, open: () => void events.push("開始") },
      onStdout: () => ready(),
      killAll: async () => {
        events.push("止める");
        return false;
      },
    }),
  );
  assert.equal(end.timedOut, true);
  assert.equal(events[0], "開始");
});

test("Windows：見張りが途中で落ちたら、コマンドを成功と読まない", {
  skip: process.platform !== "win32" ? "ジョブオブジェクトは Windows だけ" : false,
}, async () => {
  const cwd = worktree("keeper");
  const guard = await guardCommand(cwd);
  const { keeperPid } = guard;
  assert.ok(keeperPid !== undefined);
  // 見張りが落ちた印のファイルができるまで動き、終了コード 0 で終わる
  const lost = join(root, "keeper-lost");
  const script = join(root, "keeper.mjs");
  writeFileSync(
    script,
    `import { existsSync } from "node:fs";
console.log("up");
setInterval(() => { if (existsSync(${JSON.stringify(lost)})) process.exit(0); }, 100);
`,
  );
  const child = guard.spawnShell(`node "${script}"`, { cwd, env: process.env });
  let up: () => void = () => {};
  const ready = new Promise<void>((done) => {
    up = done;
  });
  const ending = boundChild(child, { timeoutMs: 80_000, ...guard.bounds, onStdout: () => up() });
  await returns(ready);
  // ジョブに入れ終わってから落とす（見張りは頼んだ順に答える）
  assert.equal(await guard.bounds.confirmEnd?.(), true);
  await killKeeper(keeperPid);
  writeFileSync(lost, "");
  const end = await returns(ending);
  guard.release();
  assert.deepEqual([end.exitCode, end.lost, end.timedOut], [null, true, false]);
  assert.match(boundNote(end) ?? "", /見張りが途中で終わり/);
});

test("自分で終わったと確かめられなければ、終了コードを見せない。確かめられればそのまま返す", async () => {
  for (const [confirmEnd, exitCode, lost] of [
    [async () => true, 0, false],
    [async () => false, null, true],
    [async () => Promise.reject(new Error("x")), null, true],
    [() => new Promise<boolean>(() => {}), null, true],
  ] as const) {
    const child = spawn(process.execPath, ["-e", ""], {
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const end = await returns(
      boundChild(child, { timeoutMs: null, confirmEnd, stopTimeoutMs: 100 }),
    );
    assert.deepEqual([end.exitCode, end.lost], [exitCode, lost]);
  }
});

test("前から動いているものは、コマンドの残りものに数えず、止めない", async () => {
  const cwd = worktree("bystander");
  const file = join(root, "bystander.pid");
  pidFiles.push(file);
  // コマンドラインに worktree のパスを含む、利用者のプロセス
  const child = spawn(process.execPath, ["-e", leftProcessCode(file), cwd], {
    stdio: "ignore",
    detached: true,
    windowsHide: true,
  });
  child.unref();
  assert.ok(child.pid !== undefined);
  writeFileSync(file, String(child.pid));
  assert.deepEqual(startedSince([child.pid], Date.now() - 3_600_000), [child.pid]);
  assert.deepEqual(startedSince([child.pid], Date.now() + 60_000), []);
  // ps の経過時間は秒の単位なので、直後に始めたコマンドで確かめられるのは Windows だけ
  if (process.platform === "win32") {
    const guard = await guardCommand(cwd);
    await guard.bounds.stopRest?.();
    guard.release();
    assert.deepEqual(await waitForExit([child.pid], 0), [child.pid]);
  }
});

test("プロセスの一覧を読めなくても、グループに残ったものを止める", {
  skip: process.platform === "win32" ? "Windows はジョブで止める" : false,
}, async () => {
  const name = "no-ps";
  const { command, pidFile } = leavingCommand(name, "inherit", false);
  const child = spawn(command, {
    shell: true,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const path = process.env.PATH;
  // 見張りが起動する ps だけを見つからなくする
  process.env.PATH = join(root, "nowhere");
  try {
    const end = await returns(boundChild(child, { timeoutMs: 80_000, drainMs: 500 }));
    assert.deepEqual([end.exitCode, end.held, end.unstopped], [0, true, false]);
  } finally {
    process.env.PATH = path;
  }
  await leftStopped(pidFile);
});

test("etime の読み取り", () => {
  assert.equal(etimeSeconds("00:05"), 5);
  assert.equal(etimeSeconds("  01:02:03"), 3723);
  assert.equal(etimeSeconds("2-00:00:01"), 172_801);
  assert.equal(etimeSeconds("?"), null);
});

test("ログに書けなくなったら、読むのを待ち続けずに、子孫ごと止めて返す（#461）", async () => {
  for (const kind of ["待っている間", "終わらないコマンド", "始める前"] as const) {
    let fail: () => void = () => {};
    const log = new Writable({
      // 小さくして、最初の出力で drain 待ちにする
      highWaterMark: kind === "待っている間" ? 1 : 1024 * 1024,
      write(_chunk, _encoding, done) {
        fail = () => done(new Error("ENOSPC"));
        if (kind === "終わらないコマンド") fail();
      },
    });
    log.on("error", () => {});
    if (kind === "始める前") {
      log.destroy(new Error("ENOSPC"));
    }
    const child = spawn(
      process.execPath,
      ["-e", 'process.stdout.write("x".repeat(4 * 1024 * 1024)); setInterval(() => {}, 1000)'],
      { detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] },
    );
    const exited = new Promise((done) => child.once("exit", done));
    const end = await returns(
      boundChild(child, {
        timeoutMs: null,
        log,
        onStdout: (chunk) => {
          log.write(chunk);
          // 読むのを止めた後に失敗させる。drain は来ない
          if (kind === "待っている間") {
            setImmediate(() => {
              assert.equal(child.stdout?.isPaused(), true);
              fail();
            });
          }
        },
      }),
    );
    assert.deepEqual(
      [end.logFailed, end.exitCode, end.timedOut, end.unstopped],
      [true, null, false, false],
      kind,
    );
    await returns(exited);
  }
});

test("ログに書けなければ、残ったものごと止め、合否を返さずに LogWriteError を投げる。開けないときも同じ（#461）", async () => {
  const cwd = worktree("log-failed");
  // 出力の口を持つものを残してすぐ終わる。書けないと分かれば、残ったものを待たずに止める
  const { command, pidFile } = leavingCommand("log-failed", "inherit", true);
  const logPath = join(root, "log-failed.log");
  const run = (path: string, logOptional?: true) =>
    returns(
      executeCommand(command, cwd, process.env, 600_000, path, null, {
        limits: { drainMs: 1_000 },
        ...(logOptional === undefined ? {} : { logOptional }),
      }),
    );
  const restore = failLogWrites("done");
  try {
    await assert.rejects(run(logPath), (error) => {
      assert.ok(error instanceof LogWriteError);
      assert.match(error.message, /log-failed\.log.*ENOSPC/);
      // 公開されることがあるので、手元のパスを書かない
      assert.ok(!error.message.includes(root));
      return true;
    });
    await leftStopped(pidFile);
    // 途中で止めないと決めたコマンドは、最後まで動かして終了コードを返す
    const optional = await run(logPath, true);
    assert.equal(optional.exitCode, 0);
    assert.match(optional.outputTail, /done/);
  } finally {
    restore();
  }
  // 名前が長すぎて開けない
  await assert.rejects(run(join(root, `${"a".repeat(300)}.log`)), LogWriteError);
});
