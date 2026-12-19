import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  formatSweep,
  isAlive,
  isUnder,
  mentionsDir,
  readJobList,
  startJobKeeper,
  sweepLeftoverProcesses,
  waitForExit,
} from "./leftover-processes.ts";
import { killForTest, processLog } from "./testing/process-log.ts";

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
  const inside = await waitStarted(startLoop(root, [join(worktree, "server.js")]));
  const other = await waitStarted(startLoop(root, [join(sibling, "server.js")]));
  const outside = await waitStarted(startLoop(root));
  const sweep = await sweepLeftoverProcesses({ dir: worktree, job: null, env: {}, graceMs: 5_000 });
  const found = sweep.processes.find((item) => item.pid === inside);
  assert.ok(found, JSON.stringify(sweep));
  assert.equal(found.stopped, true);
  assert.match(found.command, /setInterval/);
  assert.deepEqual(await waitForExit([inside], 5_000), []);
  assert.equal(isAlive(other), true);
  assert.equal(isAlive(outside), true);
  assert.ok(!sweep.processes.some((item) => item.pid === other || item.pid === outside));
  assert.ok(!sweep.processes.some((item) => item.pid === process.pid));
});

test("作業ディレクトリが worktree の中のプロセスを、コマンドラインにパスがなくても止める（Linux・macOS）", {
  skip:
    process.platform === "win32" ? "Windows はほかのプロセスの作業ディレクトリを読めない" : false,
}, async () => {
  const inside = await waitStarted(startLoop(join(worktree)));
  const outside = await waitStarted(startLoop(sibling));
  const sweep = await sweepLeftoverProcesses({ dir: worktree, job: null, env: {}, graceMs: 5_000 });
  const found = sweep.processes.find((item) => item.pid === inside);
  assert.ok(found, JSON.stringify(sweep));
  assert.equal(found.foundBy, "cwd");
  assert.equal(found.stopped, true);
  assert.equal(sweep.warning, null);
  assert.deepEqual(await waitForExit([inside], 5_000), []);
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
    assert.deepEqual(await waitForExit([orphan], 5_000), []);
  } finally {
    keeper.close();
    parent.kill();
  }
});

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
      "作業役が残したプロセス 1 件を止められませんでした: PID 2\n" +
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
    read.rows.map((row) => row.pid),
    [100, 300, 400, 500],
  );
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
