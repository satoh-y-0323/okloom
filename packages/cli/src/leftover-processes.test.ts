import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { createInterface } from "node:readline";
import { after, test } from "node:test";
import {
  formatSweep,
  isAlive,
  isUnder,
  type JobKeeper,
  type JobList,
  jobWarning,
  KEEPER_SCRIPT,
  keeperArgs,
  mentionsDir,
  PLACE_READER,
  type ProcessWhere,
  placeOf,
  readJobList,
  readPlaces,
  spawnKeeper,
  startJobKeeper,
  stopJob,
  summarizeCommand,
  sweepLeftoverProcesses,
  tieCommands,
  waitForExit,
} from "./leftover-processes.ts";
import { createOutputRedactor } from "./redact.ts";
import { describeProcess, processInfo } from "./testing/left-process.ts";
import {
  killForTest,
  processLog,
  readPidFile,
  remaining,
  waitStopped,
} from "./testing/process-log.ts";
import { waitUntil } from "./testing/wait.ts";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "okloom-leftover-")));
const worktree = join(root, "wt");
const sibling = join(root, "wt-other");
mkdirSync(worktree);
mkdirSync(sibling);

/** このファイルで起動したプロセスの PID。片付けで終わるのを待つ */
const started: number[] = [];
/**
 * 起動したプロセス。テストが落ちても必ず止める。多くはテストの中で止まっていて、その PID はほかのテストの
 * ファイルの git などに使い回されうるので、PID では止めない。`ChildProcess` は終わった後は送らず、親の
 * 終わった孤児は印のあるものだけを止める（Issue #301）
 */
const children: ChildProcess[] = [];
const orphans: number[] = [];
/** 孤児のコマンドラインの印 */
const ORPHAN_MARKER = "okloom-leftover-test-orphan";
const log = processLog(import.meta.url);
after(async () => {
  for (const child of children) child.kill("SIGKILL");
  for (const pid of orphans) {
    killForTest(pid, "後片付け：親の終わった孤児", log, { marker: ORPHAN_MARKER });
  }
  // Windows は止めたプロセスが終わるまで、その作業ディレクトリを消せない
  await waitForExit(started, 10_000);
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

const LOOP = "setInterval(() => {}, 1000)";

function startLoop(cwd: string, extraArgs: readonly string[] = []): ChildProcess {
  const child = spawn(process.execPath, ["-e", LOOP, ...extraArgs], { cwd, stdio: "ignore" });
  children.push(child);
  if (child.pid !== undefined) started.push(child.pid);
  return child;
}

async function waitStarted(child: ChildProcess): Promise<number> {
  await new Promise((resolveSpawn) => child.once("spawn", resolveSpawn));
  assert.ok(child.pid !== undefined);
  return child.pid;
}

/** このファイルの子が終わったこと。PID ではなく、親に届く終わった知らせで決める */
const childEnded = (child: ChildProcess): Promise<void> =>
  waitUntil(
    "子のプロセスの終わり",
    () => child.exitCode !== null || child.signalCode !== null,
    60_000,
    () => {
      const pid = child.pid ?? 0;
      try {
        return describeProcess(pid, processInfo(pid));
      } catch (error) {
        return `PID ${pid}: ${String(error)}`;
      }
    },
  );

test("isUnder と mentionsDir は、worktree そのものとその下だけに当て、名前の続く別のディレクトリには当てない", () => {
  const forms = ["/w/run-1"];
  assert.equal(isUnder("/w/run-1", forms), true);
  assert.equal(isUnder("/w/run-1/app/src", forms), true);
  assert.equal(isUnder("/w/run-10", forms), false);
  assert.equal(isUnder("/w", forms), false);
  assert.equal(mentionsDir("node /w/run-1/app/server.js", forms), true);
  assert.equal(mentionsDir('node "/w/run-1"', forms), true);
  assert.equal(mentionsDir("node /w/run-1", forms), true);
  assert.equal(mentionsDir("node /w/run-10/server.js", forms), false);
  assert.equal(mentionsDir("node src/server.js", forms), false);
  if (process.platform === "win32") {
    // Windows は区切りと大文字小文字の違いを同じに扱う
    assert.equal(mentionsDir("node C:\\W\\Run-1\\server.js", ["c:/w/run-1"]), true);
  }
});

test("worktree のパスをコマンドラインに含むプロセスを止め、外のものと名前の続く別のディレクトリのものは残す", async () => {
  const child = startLoop(root, [join(worktree, "server.js")]);
  const inside = await waitStarted(child);
  const other = await waitStarted(startLoop(root, [join(sibling, "server.js")]));
  const outside = await waitStarted(startLoop(root));
  const sweep = await sweepLeftoverProcesses({ dir: worktree, job: null, env: {}, graceMs: 5_000 });
  const found = sweep.processes.find((item) => item.pid === inside);
  assert.ok(found, JSON.stringify(sweep));
  assert.equal(found.stopped, true);
  assert.match(found.command, /setInterval/);
  await childEnded(child);
  assert.equal(isAlive(other), true);
  assert.equal(isAlive(outside), true);
  assert.ok(!sweep.processes.some((item) => item.pid === other || item.pid === outside));
  assert.ok(!sweep.processes.some((item) => item.pid === process.pid));
});

test("作業ディレクトリが worktree の中のプロセスを、コマンドラインにパスがなくても止める（Linux・macOS）", {
  skip:
    process.platform === "win32" ? "Windows はほかのプロセスの作業ディレクトリを読めない" : false,
}, async () => {
  const child = startLoop(join(worktree));
  const inside = await waitStarted(child);
  const outside = await waitStarted(startLoop(sibling));
  const sweep = await sweepLeftoverProcesses({ dir: worktree, job: null, env: {}, graceMs: 5_000 });
  const found = sweep.processes.find((item) => item.pid === inside);
  assert.ok(found, JSON.stringify(sweep));
  assert.equal(found.foundBy, "cwd");
  assert.equal(found.stopped, true);
  assert.equal(sweep.warning, null);
  await childEnded(child);
  assert.equal(isAlive(outside), true);
});

test("記録するコマンドは秘密を伏せる", async () => {
  const child = startLoop(root, [join(worktree, "x.js"), "--token=abcd1234efgh5678"]);
  const pid = await waitStarted(child);
  const sweep = await sweepLeftoverProcesses({ dir: worktree, job: null, env: {}, graceMs: 5_000 });
  const found = sweep.processes.find((item) => item.pid === pid);
  assert.ok(found, JSON.stringify(sweep));
  assert.doesNotMatch(found.command, /abcd1234efgh5678/);
  assert.match(found.command, /\[REDACTED\]/);
});

test("秘密は、空白をまとめる前と長いコマンドを切る前に伏せる（#450）", async () => {
  // 切る長さをまたぐ値。先に切ると、値の一部が残って見分けられない
  const secret = "q7Zx".repeat(120);
  const pid = await waitStarted(startLoop(root, [join(worktree, "y.js"), "short=ab  1", secret]));
  const sweep = await sweepLeftoverProcesses({
    dir: worktree,
    job: null,
    env: { DEMO_TOKEN: secret, OKLOOM_READ_NPM_TOKEN: "ab  1" },
    graceMs: 5_000,
  });
  const found = sweep.processes.find((item) => item.pid === pid);
  assert.ok(found, JSON.stringify(sweep));
  assert.doesNotMatch(found.command, /q7Zx/);
  // 読み取り専用のトークンの値は、短くても、続いた空白を含んでも伏せる
  assert.doesNotMatch(found.command, /ab +1/);
  assert.match(found.command, /\[REDACTED:DEMO_TOKEN\]/);
});

test("Windows：ジョブに入れたプロセスの子孫は、途中の親が先に終わってもジョブから見つけて止める", {
  skip: process.platform !== "win32" ? "ジョブオブジェクトは Windows だけ" : false,
}, async () => {
  const keeper = await startJobKeeper();
  if ("unavailable" in keeper) {
    assert.fail(keeper.unavailable);
  }
  const pidFile = join(root, "orphan.pid");
  // 途中の親：標準入力を待ってから孫を起動して書き、先に終わる
  const code = `process.stdin.once("data",()=>{const c=require("node:child_process").spawn(process.execPath,["-e",${JSON.stringify(`${LOOP} // ${ORPHAN_MARKER}`)}],{detached:true,stdio:"ignore"});c.unref();require("node:fs").writeFileSync(${JSON.stringify(pidFile)},String(c.pid));process.exit(0)})`;
  const parent = spawn(process.execPath, ["-e", code], {
    cwd: root,
    stdio: ["pipe", "ignore", "ignore"],
  });
  try {
    assert.ok(parent.pid !== undefined);
    assert.equal(await keeper.assign(parent.pid), null);
    parent.stdin?.write("go\n");
    await new Promise((resolveClose) => parent.once("close", resolveClose));
    const orphan = Number(readFileSync(pidFile, "utf8"));
    started.push(orphan);
    orphans.push(orphan);
    assert.equal(isAlive(orphan), true);
    const sweep = await sweepLeftoverProcesses({
      dir: worktree,
      job: keeper,
      env: {},
      graceMs: 5_000,
    });
    const found = sweep.processes.find((item) => item.pid === orphan);
    assert.ok(found, JSON.stringify(sweep));
    assert.equal(found.foundBy, "job");
    assert.equal(found.stopped, true);
    await waitStopped("孤児", [{ pid: orphan, expected: { marker: ORPHAN_MARKER } }]);
  } finally {
    keeper.close();
    parent.kill();
  }
});

const windowsOnly = {
  skip: process.platform !== "win32" ? "ジョブオブジェクトは Windows だけ" : false,
};

async function openJob(): Promise<JobKeeper> {
  const keeper = await startJobKeeper();
  if ("unavailable" in keeper) assert.fail(keeper.unavailable);
  return keeper;
}

/** 自分の画面（窓は出さない）を持つプログラム。画面ができて動き始めてから返す */
async function startWithConsole(file: string): Promise<number> {
  const child = spawn(file, ["-e", `console.log("ready");${LOOP}`], {
    cwd: root,
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
  });
  children.push(child);
  const pid = await waitStarted(child);
  started.push(pid);
  await once(child.stdout as NodeJS.ReadableStream, "data");
  return pid;
}

test(
  "Windows：OS が画面のために足した conhost.exe だけがジョブに残っていれば、数えずに止める（#450）",
  windowsOnly,
  async () => {
    const keeper = await openJob();
    try {
      // 画面を使うプログラムはジョブの外で動き続けるので、conhost.exe は自分では終わらない
      const owner = await startWithConsole(process.execPath);
      const [id, born = ""] = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          `Get-CimInstance Win32_Process -Filter "ParentProcessId=${owner} and Name='conhost.exe'" | ForEach-Object { "$($_.ProcessId) $($_.CreationDate.ToString('o'))" }`,
        ],
        { encoding: "utf8", windowsHide: true },
      )
        .trim()
        .split(" ");
      const conhost = Number(id);
      assert.ok(conhost > 0 && born !== "", "conhost.exe がありません");
      started.push(conhost);
      assert.equal(await keeper.assign(conhost), null);
      assert.equal(isAlive(conhost), true);
      const sweep = await sweepLeftoverProcesses({ dir: worktree, job: keeper, env: {} });
      assert.deepEqual(sweep.processes, []);
      assert.equal(sweep.warning, null);
      const left = remaining({ pid: conhost, expected: { started: born } });
      assert.equal(left, null, "数えなくても止める");
    } finally {
      keeper.close();
    }
  },
);

test(
  "Windows：名前を conhost.exe にしただけの別のプログラムは、見つけて止める（#450）",
  windowsOnly,
  async () => {
    const keeper = await openJob();
    try {
      const fake = join(root, "conhost.exe");
      copyFileSync(process.execPath, fake);
      const pid = await startWithConsole(fake);
      assert.equal(await keeper.assign(pid), null);
      const sweep = await sweepLeftoverProcesses({ dir: worktree, job: keeper, env: {} });
      assert.deepEqual(
        sweep.processes.map((item) => [item.pid, item.foundBy, item.stopped]),
        [[pid, "job", true]],
      );
      assert.match(sweep.processes[0]?.command ?? "", /conhost\.exe.*setInterval/);
      assert.equal(remaining({ pid, expected: { marker: fake } }), null);
    } finally {
      keeper.close();
    }
  },
);

test(
  "Windows：コマンドが本物の conhost.exe を自分で起動しても、中で動くものは数えて止める（#450）",
  windowsOnly,
  async () => {
    const keeper = await openJob();
    const marker = "okloom-inside-conhost";
    const pidFile = join(root, "inside.pid");
    // 中で動くもの：自分の PID を書いて動き続ける
    const inner = `require("node:fs").writeFileSync(process.argv[1], process.pid + "\\n"); ${LOOP}`;
    // ジョブに入った後に、合図を受けて conhost.exe（窓は出さない）を起動する
    const code = `process.stdin.once("data", () => {
  const conhost = process.env.SystemRoot + "\\\\System32\\\\conhost.exe";
  const args = ["--headless", process.execPath, "-e", ${JSON.stringify(inner)}, ${JSON.stringify(pidFile)}, ${JSON.stringify(marker)}];
  require("node:child_process").spawn(conhost, args, { stdio: "pipe", windowsHide: true });
})`;
    const parent = spawn(process.execPath, ["-e", code], {
      cwd: root,
      stdio: ["pipe", "ignore", "ignore"],
      windowsHide: true,
    });
    children.push(parent);
    try {
      assert.equal(await keeper.assign(await waitStarted(parent)), null);
      parent.stdin.write("go\n");
      await waitUntil("中で動くものの PID", () => readPidFile(pidFile) !== null);
      const inside = readPidFile(pidFile) as number;
      started.push(inside);
      const sweep = await sweepLeftoverProcesses({ dir: worktree, job: keeper, env: {} });
      const found = sweep.processes.find((item) => item.pid === inside);
      assert.ok(found, JSON.stringify(sweep));
      assert.match(found.command, new RegExp(marker));
      assert.equal(found.stopped, true);
      assert.equal(remaining({ pid: inside, expected: { marker } }), null);
    } finally {
      keeper.close();
    }
  },
);

/** デバッガーとしてつなぎ、終わる通知を受けたら、標準入力に 1 行届くまで、終わりかけのまま止めておく */
const HOLD_EXIT = `param([int]$Target)
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices;
public static class Hold {
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool DebugActiveProcess(int pid);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool WaitForDebugEvent(byte[] e, uint ms);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool ContinueDebugEvent(uint pid, uint tid, uint status);
  static void Say(string line) { Console.WriteLine(line); Console.Out.Flush(); }
  public static void Run(int pid) {
    if (!DebugActiveProcess(pid)) { Say("error " + Marshal.GetLastWin32Error()); return; }
    byte[] e = new byte[256];
    bool attached = false;
    while (WaitForDebugEvent(e, 0xffffffff)) {
      uint code = BitConverter.ToUInt32(e, 0);
      if (code == 5) { Say("exiting"); Console.In.ReadLine(); return; }
      ContinueDebugEvent(BitConverter.ToUInt32(e, 4), BitConverter.ToUInt32(e, 8), code == 1 && attached ? 0x80010001 : 0x00010002);
      if (code == 1 && !attached) { attached = true; Say("attached"); }
    }
  }
}
"@
[Hold]::Run($Target)
`;

/** ジョブの中で、終わりかけのまま止めておいたプロセス。release で、続きを進めて終わらせる */
async function heldExit(
  name: string,
): Promise<{ keeper: JobKeeper; pid: number; release: () => void }> {
  const keeper = await openJob();
  const script = join(root, `${name}.ps1`);
  writeFileSync(script, HOLD_EXIT);
  const child = startLoop(root);
  const pid = await waitStarted(child);
  assert.equal(await keeper.assign(pid), null);
  const holder = spawn(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "-Target", String(pid)],
    { stdio: ["pipe", "pipe", "ignore"], windowsHide: true },
  );
  children.push(holder);
  const lines = createInterface({ input: holder.stdout })[Symbol.asyncIterator]();
  assert.equal((await lines.next()).value, "attached");
  child.kill();
  assert.equal((await lines.next()).value, "exiting");
  return { keeper, pid, release: () => void holder.stdin.end("\n") };
}

test("Windows：終わりかけのものは、終わるのを待って数えない（#450）", windowsOnly, async () => {
  const { keeper, release } = await heldExit("ends");
  try {
    // 上限は、終わらないときに抜け出すためだけ
    const sweeping = sweepLeftoverProcesses({
      dir: worktree,
      job: keeper,
      env: {},
      graceMs: 50_000,
    });
    release();
    const sweep = await sweeping;
    assert.deepEqual(sweep.processes, []);
    assert.equal(sweep.warning, null);
  } finally {
    release();
    keeper.close();
  }
});

test("Windows：終わりかけのまま終わらないものは、数える（#450）", windowsOnly, async () => {
  const { keeper, pid, release } = await heldExit("stuck");
  try {
    const sweep = await sweepLeftoverProcesses({
      dir: worktree,
      job: keeper,
      env: {},
      graceMs: 300,
    });
    assert.deepEqual(
      // 止めた後も終わっていないので、止められなかったものとして返す
      sweep.processes.map((item) => [item.pid, item.stopped]),
      [[pid, false]],
    );
    assert.equal(sweep.warning, null);
  } finally {
    release();
    keeper.close();
  }
});

/** 終了コードを決めた後も、呼んだスレッドだけで動き続けるプログラム。動き続けていることを、ファイルに書いて示す */
const RUN_AFTER_EXIT_CODE = `param([string]$File)
Add-Type -TypeDefinition @"
using System; using System.IO; using System.Threading; using System.Runtime.InteropServices;
public static class After {
  [DllImport("ntdll.dll")] static extern int NtTerminateProcess(IntPtr process, int status);
  public static void Run(string file) {
    Console.In.ReadLine();
    File.WriteAllText(file, "before");
    NtTerminateProcess(IntPtr.Zero, 5);
    File.WriteAllText(file, "after");
    while (true) Thread.Sleep(50);
  }
}
"@
[After]::Run($File)
`;

test(
  "Windows：終了コードが決まっていても動き続けるものは、数えて止める（#450）",
  windowsOnly,
  async () => {
    const keeper = await openJob();
    const script = join(root, "after.ps1");
    const file = join(root, "after.txt");
    writeFileSync(script, RUN_AFTER_EXIT_CODE);
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "-File", file],
      { stdio: ["pipe", "ignore", "ignore"], windowsHide: true },
    );
    children.push(child);
    const ended = once(child, "exit");
    try {
      const pid = await waitStarted(child);
      assert.equal(await keeper.assign(pid), null);
      child.stdin.write("go\n");
      await waitUntil(
        "終了コードを決めた後の動き",
        () => existsSync(file) && readFileSync(file, "utf8") === "after",
      );
      const sweep = await sweepLeftoverProcesses({
        dir: worktree,
        job: keeper,
        env: {},
        graceMs: 300,
      });
      const found = sweep.processes.find((item) => item.pid === pid);
      assert.ok(found, JSON.stringify(sweep));
      await ended;
    } finally {
      keeper.close();
    }
  },
);

test("formatSweep は止めたもの・止められなかったもの・探し方の欠けを 1 行ずつにし、何もなければ null", () => {
  assert.equal(formatSweep({ dir: "/w", processes: [], warning: null }, "作業役"), null);
  const text = formatSweep(
    {
      dir: "/w",
      processes: [
        { pid: 1, command: "node server.js", foundBy: "cwd", stopped: true },
        { pid: 2, command: "", foundBy: "job", stopped: false },
      ],
      warning: "lsof がない",
    },
    "作業役",
  );
  assert.equal(
    text,
    "作業役が残したプロセス 1 件を止めました: PID 1（node server.js）\n" +
      "作業役が残したプロセス 1 件を止められませんでした: PID 2（名前を読めない）\n" +
      "残ったプロセスの探し方が欠けました: lsof がない",
  );
});

test("readJobList は、ジョブの PID のうち全プロセスの一覧にないもの（読む間に終わったもの）と自分を数えない（#319）", () => {
  const answer = `list ${JSON.stringify({
    job: [100, 200, 300, 400],
    all: [
      { p: 100, q: 1, c: "node server.js" },
      { p: 300, q: 100, c: "" },
      { p: 400, q: 1, c: "node okloom" },
      { p: 500, q: 1, c: "other" },
    ],
  })}`;
  const read = readJobList(answer, 400);
  assert.ok(typeof read !== "string", String(read));
  // 200 は一覧にない（終わった）ので数えない。300 はコマンドラインを読めなくても一覧にいるので数える
  assert.deepEqual(read.processes, [
    { pid: 100, command: "node server.js" },
    { pid: 300, command: "" },
  ]);
  assert.deepEqual(
    read.rows?.map((row) => row.pid),
    [100, 300, 400, 500],
  );
});

test("readJobList は、見張り役が数えないと決めたものを、止める相手には残して、数えない（#450）", () => {
  const answer = `list ${JSON.stringify({
    job: [100, 200, 400],
    skip: [200],
    ended: [250],
    settled: false,
    all: [
      { p: 100, q: 1, c: "conhost.exe --mine" },
      { p: 200, q: 100, c: "conhost.exe" },
      { p: 400, q: 1, c: "node okloom" },
    ],
  })}`;
  const read = readJobList(answer, 400);
  assert.ok(typeof read !== "string", String(read));
  assert.deepEqual(read.processes, [{ pid: 100, command: "conhost.exe --mine" }]);
  assert.deepEqual(read.uncounted, [200]);
  assert.deepEqual(read.ended, [250]);
  assert.equal(read.settled, false);
});

test("ジョブの中身を調べ切れなかったことと、数えなかったものを止められなかったことを、警告に残す（#450）", () => {
  assert.equal(jobWarning(true, []), null);
  assert.match(jobWarning(false, []) ?? "", /上限までに調べ切れません/);
  assert.match(jobWarning(false, [12, 34]) ?? "", /調べ切れません.*PID 12・34/);
});

test("記録するコマンドは、改行を挟んだ秘密も、続いた空白を含む秘密も伏せる（#450）", () => {
  const redact = createOutputRedactor({ DEMO_TOKEN: "ab  12  cd  34" });
  const hidden = "abcd1234efgh5678";
  for (const command of [
    `node a.js --token\n${hidden}`,
    `node a.js {"password":\n  "${hidden}"}`,
    `node a.js --token=\r\n${hidden}`,
  ]) {
    const text = summarizeCommand(command, redact);
    assert.doesNotMatch(text, new RegExp(hidden), text);
    assert.match(text, /REDACTED/);
  }
  assert.equal(
    summarizeCommand("node  ab  12  cd  34\n x", redact),
    "node [REDACTED:DEMO_TOKEN] x",
  );
});

test("見張り役の起動の引数は、Windows のコマンドラインの上限に余裕がある（#450）", () => {
  // 上限は 32,767 文字。引用と、PowerShell のパスの分を残す
  const length = keeperArgs().join(" ").length;
  assert.ok(length < 29_500, String(length));
});

test("見張り役の起動がその場で失敗しても、例外にせず、ジョブを使えない理由にする（#450）", async () => {
  // Node.js は、NUL を含む引数の起動をその場で断る
  const keeper = await spawnKeeper(["\0"]);
  assert.ok("unavailable" in keeper);
  assert.match(keeper.unavailable, /ジョブオブジェクトを使えない.*起動できません/);
});

/** 見張り役の台本を、全プロセスの問い合わせだけを cim（PowerShell の文）に替えて動かす。ask は 1 行送って 1 行の答えを返す */
async function keeperWith(cim: string): Promise<(line: string) => Promise<string>> {
  const script = join(root, "keeper.ps1");
  writeFileSync(script, `function Get-CimInstance { ${cim} }\n${KEEPER_SCRIPT}`);
  const keeper = spawn(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script],
    { stdio: ["pipe", "pipe", "ignore"], windowsHide: true },
  );
  children.push(keeper);
  const lines = createInterface({ input: keeper.stdout })[Symbol.asyncIterator]();
  assert.equal((await lines.next()).value, "ready");
  return async (line) => {
    keeper.stdin.write(`${line}\n`);
    return String((await lines.next()).value);
  };
}

function jobList(answer: string): JobList {
  const read = readJobList(answer, process.pid);
  assert.ok(typeof read !== "string", String(read));
  return read;
}

test(
  "Windows：一覧にないものがいくつあっても、全プロセスの読み直しは 1 回だけ（#450）",
  windowsOnly,
  async () => {
    const calls = join(root, "cim.calls");
    const ask = await keeperWith(`[IO.File]::AppendAllText('${calls}', 'x')`);
    const pids: number[] = [];
    for (let i = 0; i < 3; i++) {
      const pid = await waitStarted(startLoop(root));
      assert.equal(await ask(`assign ${pid}`), "ok");
      pids.push(pid);
    }
    const read = jobList(await ask("list 5000"));
    assert.deepEqual(read.processes.map((item) => item.pid).sort(), [...pids].sort());
    // コマンドラインを読めなければ、実行ファイルのパスで補う
    for (const item of read.processes) assert.match(item.command, /node/i);
    assert.equal(readFileSync(calls, "utf8"), "xx");
    assert.equal(await ask(`stop 50000 ${pids.join(" ")}`), "left");
  },
);

test(
  "Windows：全プロセスの一覧を読めなくても、ジョブに残ったものは数えて返す（#450）",
  windowsOnly,
  async () => {
    const ask = await keeperWith("throw 'timeout'");
    const pid = await waitStarted(startLoop(root));
    assert.equal(await ask(`assign ${pid}`), "ok");
    const read = jobList(await ask("list 5000"));
    assert.deepEqual(
      read.processes.map((item) => item.pid),
      [pid],
    );
    assert.match(read.processes[0]?.command ?? "", /node/i);
    assert.equal(read.rows, null, "一覧は、呼ぶ側が別に読み直す");
    assert.equal(await ask(`stop 50000 ${pid}`), "left");
  },
);

test(
  "Windows：全プロセスの一覧を読む間に起動されたものも、起動したものが先に終わっても見つける（#450）",
  windowsOnly,
  async () => {
    const reading = join(root, "cim.reading");
    const resume = join(root, "cim.resume");
    // 一覧を読む所で、印が付くまで待つ
    const ask = await keeperWith(
      `[IO.File]::WriteAllText('${reading}', ''); while (-not [IO.File]::Exists('${resume}')) { Start-Sleep -Milliseconds 20 }`,
    );
    const pidFile = join(root, "late.pid");
    const code = `process.stdin.once("data",()=>{const c=require("node:child_process").spawn(process.execPath,["-e",${JSON.stringify(`${LOOP} // ${ORPHAN_MARKER}`)}],{detached:true,stdio:"ignore"});c.unref();require("node:fs").writeFileSync(${JSON.stringify(pidFile)},String(c.pid));process.exit(0)})`;
    const launcher = spawn(process.execPath, ["-e", code], {
      cwd: root,
      stdio: ["pipe", "ignore", "ignore"],
    });
    children.push(launcher);
    const ended = once(launcher, "exit");
    assert.equal(await ask(`assign ${await waitStarted(launcher)}`), "ok");
    const answer = ask("list 5000");
    await waitUntil("一覧の読み始め", () => existsSync(reading));
    launcher.stdin.write("go\n");
    await ended;
    const late = readPidFile(pidFile) as number;
    started.push(late);
    orphans.push(late);
    writeFileSync(resume, "");
    assert.ok(jobList(await answer).processes.some((item) => item.pid === late));
    assert.equal(await ask(`stop 50000 ${late}`), "left");
  },
);

test(
  "Windows：プロセスが worktree と結び付くかを、実行ファイル・コマンドライン・作業ディレクトリから決める（#454）",
  windowsOnly,
  () => {
    const forms = [worktree.replaceAll("\\", "/").toLowerCase()];
    const tool = join(sibling, "tool.exe");
    const place = (where: ProcessWhere | undefined, command = "") => placeOf(where, command, forms);
    const all = { exe: tool, cwd: sibling, command: "tool -pipe:x" };
    // 自分の置き場所で常駐する道具。wt-other は、名前が wt で始まるだけの別のディレクトリ
    assert.equal(place(all), "outside");
    assert.equal(place({ ...all, exe: join(worktree, "target", "app.exe") }), "inside");
    assert.equal(place({ ...all, command: `node ${join(worktree, "server.js")}` }), "inside");
    assert.equal(place({ ...all, cwd: worktree }), "inside");
    assert.equal(place({ ...all, cwd: `${worktree.toUpperCase()}\\` }), "inside");
    assert.equal(place({ ...all, cwd: `\\\\?\\${worktree}` }), "inside");
    // 読めないもの・パスの形でないもの・ディレクトリでないものがあれば、外とは決めない
    for (const cwd of ["", "x", "\\\\server\\share", join(sibling, "none"), "?".repeat(9)])
      assert.equal(place({ ...all, cwd }), "unknown", cwd);
    assert.equal(place({ ...all, exe: "" }), "unknown");
    assert.equal(place({ ...all, command: "" }, "tool.exe"), "unknown");
    assert.equal(place(undefined, "tool.exe"), "unknown");
    // ほかが読めなくても、中と分かれば中
    assert.equal(place({ exe: "", cwd: worktree, command: "" }), "inside");
    assert.equal(place(undefined, `node ${worktree}`), "inside");
    // 区切りが二重のものと、`/c/…` の形。wt-other は、どの形でも別のディレクトリ
    const doubled = (path: string) => path.replaceAll("\\", "\\\\");
    const drive = (path: string) =>
      path.replaceAll("\\", "/").replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`);
    for (const form of [doubled, drive]) {
      const run = (dir: string) => place({ ...all, command: `node -e "x('${form(dir)}')"` });
      assert.equal(run(worktree), "inside", form(worktree));
      assert.equal(run(sibling), "outside", form(sibling));
    }
    // 1 文字のディレクトリ（`D:/a/`）を、ドライブと読み違えない
    for (const [form, command, expected] of [
      ["d:/a/x/wt", "node D:/a/x/wt/server.js", "inside"],
      ["d:/a/x/wt", "node D:\\a\\x\\wt\\server.js", "inside"],
      ["d:/a/x/wt", `node -e "x('D:\\\\a\\\\x\\\\wt')"`, "inside"],
      ["d:/a/x/wt", "node /d/a/x/wt/server.js", "inside"],
      ["d:/a/x/wt", "tool -v P=/usr:/d/a/x/wt:/app", "inside"],
      ["d:/a/x/wt", "app file:///D:/a/x/wt/index.html", "inside"],
      ["d:/a/x/wt", "node D:/a/x/wt-other/server.js", "outside"],
      ["d:/a/x/wt", "node D:/b/a/x/wt/server.js", "outside"],
      ["//server/share/wt", "node //server/share/wt/server.js", "inside"],
      ["//server/share/wt", "node \\\\server\\share\\wt\\server.js", "inside"],
      ["//server/share/wt", "node //server/share/wt-other/server.js", "outside"],
    ] as const)
      assert.equal(placeOf({ ...all, command }, "", [form]), expected, `${form} ${command}`);
    // 壊れた文字列を読んでも、投げずに「決められない」とする
    for (const cwd of [`${sibling}\0`, `C:\\${"x".repeat(40_000)}`]) {
      assert.equal(place({ ...all, cwd }), "unknown");
      assert.doesNotThrow(() => place({ ...all, exe: cwd }));
    }
    // リンクと、短い名前（この機械で作られていれば）
    const link = join(root, "link-to-wt");
    symlinkSync(worktree, link, "junction");
    assert.equal(place({ ...all, cwd: link }), "inside");
    const long = join(worktree, "a long directory name");
    mkdirSync(long);
    const short = execFileSync("cmd.exe", ["/d", "/c", "for %I in (.) do @echo %~sI"], {
      cwd: long,
      encoding: "utf8",
    }).trim();
    if (short.includes("~")) {
      assert.equal(place({ ...all, cwd: short }), "inside");
      const inShort = [realpathSync.native(long).replaceAll("\\", "/").toLowerCase()];
      assert.equal(placeOf({ ...all, command: `node ${short}` }, "", inShort), "inside");
    }
  },
);

test(
  "Windows：ジョブに残ったものの場所を止める前に読み、相対パスのサーバーと、外で常駐するものを分ける（#454）",
  windowsOnly,
  async () => {
    const start = async (file: string, args: string[], cwd: string): Promise<number> => {
      const child = spawn(file, args, {
        cwd,
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      });
      children.push(child);
      const pid = await waitStarted(child);
      started.push(pid);
      await once(child.stdout as NodeJS.ReadableStream, "data");
      return pid;
    };
    const loop = ["-e", `console.log("ready");${LOOP}`];
    const to = JSON.stringify(relative(sibling, worktree));
    const move = `process.chdir(${to});console.log("ready");${LOOP}`;
    const keeper = await openJob();
    try {
      const expected = new Map<number, string>([
        [await start(process.execPath, loop, worktree), "inside"],
        [await start(process.execPath, loop, sibling), "outside"],
        // 起動した後に移ったもの（コマンドラインは相対パスなので、作業ディレクトリでだけ分かる）
        [await start(process.execPath, ["-e", move], sibling), "inside"],
      ]);
      // 32 ビットのプログラムは配置が違うので、読まずに「決められない」とする
      const cmd32 = join(process.env.SystemRoot ?? "", "SysWOW64", "cmd.exe");
      if (existsSync(cmd32))
        expected.set(await start(cmd32, ["/d", "/k", "echo ready"], worktree), "unknown");
      for (const pid of expected.keys()) assert.equal(await keeper.assign(pid), null);
      const sweep = await sweepLeftoverProcesses({
        dir: worktree,
        job: keeper,
        env: {},
        places: true,
      });
      assert.deepEqual(new Map(sweep.processes.map((p) => [p.pid, p.place])), expected);
      assert.ok(sweep.processes.every((p) => p.stopped));
    } finally {
      keeper.close();
    }
  },
);

test(
  "Windows：場所を読む処理が使えなくても、見張り役は止める働きを続け、ジョブの外のものは読まない（#454）",
  windowsOnly,
  async () => {
    const ask = await keeperWith("");
    const pid = await waitStarted(startLoop(sibling));
    const outside = await waitStarted(startLoop(sibling));
    assert.equal(await ask(`assign ${pid}`), "ok");
    const code = (text: string): string => Buffer.from(text).toString("base64");
    const broken = await ask(`where ${code("public class {")} ${pid}`);
    assert.match(broken, /^error /);
    assert.equal(readPlaces(broken).size, 0);
    assert.equal(readPlaces(null).size, 0);
    const read = readPlaces(await ask(`where ${code(PLACE_READER)} ${pid} ${outside}`));
    assert.deepEqual([...read.keys()], [pid]);
    const where = read.get(pid);
    assert.ok(where !== undefined && where !== "ended");
    assert.equal(where.exe.toLowerCase(), process.execPath.toLowerCase());
    assert.match(where.command, /setInterval/);
    assert.equal(await ask(`stop 5000 ${pid}`), "left");
    assert.equal(isAlive(outside), true);
  },
);

test(
  "Windows：場所を読むまでに自分で終わったものは、残ったものに数えない。読めないだけのものは数える（#454）",
  windowsOnly,
  async () => {
    const ask = await keeperWith("");
    const first = startLoop(sibling);
    const ending = await waitStarted(first);
    const staying = await waitStarted(startLoop(sibling));
    for (const pid of [ending, staying]) assert.equal(await ask(`assign ${pid}`), "ok");
    const { processes, handled } = await stopJob(
      async (line) => {
        if (!line.startsWith("where ")) return ask(line);
        // 一覧の後、場所を読む前に終わる。もう 1 つは動いているのに、答えに載らない
        const exited = once(first, "exit");
        first.kill();
        await exited;
        return ask(line.replace(new RegExp(` ${staying}$`), "").replace(` ${staying} `, " "));
      },
      5000,
      true,
    );
    assert.deepEqual(
      processes.map((p) => [p.pid, p.stopped, p.where]),
      [[staying, true, undefined]],
    );
    assert.deepEqual(handled, [ending], "コマンドラインでの探索でも数えない");
  },
);

test(
  "Windows：一覧の後に子を起動して自分は終わったものは、子を「決められないもの」として数えて止める（#454）",
  windowsOnly,
  async () => {
    const ask = await keeperWith("");
    const code = `process.stdin.once("data", () => {
      const child = require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(`${LOOP} // ${ORPHAN_MARKER}`)}], { detached: true, stdio: "ignore", windowsHide: true });
      child.once("spawn", () => { console.log(child.pid); child.unref(); process.stdin.destroy(); });
    });`;
    const parent = spawn(process.execPath, ["-e", code], {
      cwd: sibling,
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    children.push(parent);
    const first = await waitStarted(parent);
    started.push(first);
    assert.equal(await ask(`assign ${first}`), "ok");
    let second = 0;
    const { processes, handled } = await stopJob(
      async (line) => {
        if (line.startsWith("where ")) {
          const exited = once(parent, "exit");
          const said = once(parent.stdout, "data");
          parent.stdin.write("x");
          second = Number(String((await said)[0]));
          started.push(second);
          await exited;
        }
        return ask(line);
      },
      5000,
      true,
    );
    assert.deepEqual(
      processes.map((p) => [p.pid, p.stopped, "where" in p, p.where]),
      [[second, true, true, undefined]],
    );
    assert.deepEqual(handled, [first]);
    assert.equal(remaining({ pid: second, expected: { marker: ORPHAN_MARKER } }), null);
  },
);

test("自分で終わったと答えたものがあれば、ジョブをもう一度だけ読む。読めなければ、外さずに数える（#454）", async () => {
  const item = (p: number) => ({ p, q: 1, c: `tool-${p}` });
  const list = (job: number[], skip: number[] = []) =>
    `list ${JSON.stringify({ job, skip, all: job.map(item) })}`;
  const run = async (where: string, again: string | null) => {
    const asked: string[] = [];
    const { processes, handled } = await stopJob(
      async (line) => {
        const name = line.split(" ")[0] ?? "";
        asked.push(name === "stop" ? line : name);
        if (name === "list") return asked.length === 1 ? list([7, 8]) : again;
        return name === "where" ? where : "left";
      },
      1,
      true,
    );
    return { asked, handled, processes: processes.map((p) => [p.pid, p.where]) };
  };
  // 新しい PID だけを加え、数えない決まりのもの（10）は数えずに一緒に止める
  assert.deepEqual(await run("where 7|ended/8|||/", list([8, 9, 10], [10])), {
    asked: ["list", "where", "list", "stop 1 7 8 9 10"],
    handled: [10, 7],
    processes: [
      [8, { exe: "", cwd: "", command: "" }],
      [9, undefined],
    ],
  });
  // 同じ PID がまだジョブにいれば（使い回し）、終わったことにしない
  assert.deepEqual((await run("where 7|ended/8|||/", list([7, 8]))).processes[0], [7, undefined]);
  for (const failed of [null, "error x"])
    assert.deepEqual((await run("where 7|ended/8|ended/", failed)).processes, [
      [7, undefined],
      [8, undefined],
    ]);
  assert.deepEqual((await run("where 7|||/8|||/", null)).asked, ["list", "where", "stop 1 7 8"]);
});

test("自分で終わったと答えたものも、止めた後に残っていれば数える（#454）", async () => {
  const item = (p: number) => ({ p, q: 1, c: "tool" });
  let listed = 0;
  const answers: Record<string, string> = {
    where: "where 7|ended/8|ended/",
    stop: "left 8",
  };
  const { processes, handled } = await stopJob(
    async (line) =>
      line.startsWith("list ")
        ? `list ${JSON.stringify({ job: listed++ === 0 ? [7, 8] : [], all: [item(7), item(8)] })}`
        : (answers[line.split(" ")[0] ?? ""] ?? null),
    1,
    true,
  );
  assert.deepEqual(
    processes.map((p) => [p.pid, p.stopped]),
    [[8, false]],
  );
  assert.deepEqual(handled, [7]);
});

test("readJobList は、ジョブの PID と一覧が 1 つだけで配列でない答えも読み、読めない答えは理由を返す", () => {
  const single = readJobList(
    `list ${JSON.stringify({ job: 100, all: { p: 100, q: 1, c: "node a.js" } })}`,
    1,
  );
  assert.ok(typeof single !== "string", String(single));
  assert.deepEqual(single.processes, [{ pid: 100, command: "node a.js" }]);
  const gone = readJobList(`list ${JSON.stringify({ job: 100, all: [] })}`, 1);
  assert.ok(typeof gone !== "string", String(gone));
  assert.deepEqual(gone.processes, []);
  assert.match(String(readJobList("error QueryInformationJobObject 5", 1)), /ジョブを読めません/);
  assert.match(String(readJobList("list {", 1)), /ジョブの答えを読めません/);
  assert.match(String(readJobList("list null", 1)), /ジョブの答えを読めません/);
});

test("段のコマンドの組：見張りに入れられなかったコマンドが一度でもあれば、その段の間は残っていないと言わない（#468）", async () => {
  const run = async (tied: readonly boolean[], empty = true): Promise<string[]> => {
    const states: string[] = [];
    const tie = tieCommands((mark) => void states.push(mark.state));
    for (const [index, ok] of tied.entries()) {
      tie.starting();
      if (ok) tie.tied(1000 + index);
      tie.hold({ empty: async () => empty, release: () => {} } as unknown as JobKeeper);
    }
    await tie.end();
    return states;
  };
  const no = "unconfirmed";
  assert.deepEqual(await run([true, true]), [no, "tied", no, "tied", "ended"]);
  assert.deepEqual(await run([true], false), [no, "tied", no]);
  assert.deepEqual(await run([false, true]), [no, no, no]);
  assert.deepEqual(await run([true, false]), [no, "tied", no, no]);
});
