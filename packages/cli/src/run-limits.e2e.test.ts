/**
 * `okloom run` の上限と環境（effort と戦略セレクタ、コミットがないとき、残ったプロセス、Stop hook、setup、
 * 費用と時間の上限（budget.ts））を確かめる。費用と時間は上限を小さくした別のプロジェクト（tight-cost・tight-time）で見る。
 * 共通の準備は testing/run-e2e-fixture.ts にある。
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { readRunRecords, runsDirOf } from "./records.ts";
import { describeRecords } from "./testing/cli-run.ts";
import type { FakeRun } from "./testing/fake-claude.ts";
import { leftProcessState, stopLeftProcess } from "./testing/left-process.ts";
import {
  argOf,
  baseCommit,
  evaluator,
  git,
  issueOf,
  pidAlive,
  remoteBranches,
  runDirOf,
  scenario,
  user,
  workDir,
  worker,
} from "./testing/run-e2e-fixture.ts";

/** 起動の出力に書かれた実行記録の置き場所。書かれていなければ undefined */
const runDirIn = (run: { stdout: string; stderr: string }): string | undefined =>
  /実行記録: (.+)/.exec(`${run.stdout}\n${run.stderr}`)?.[1]?.trim();

// M5 #165 構成と effort
test("effort：設定で固定した effort を作業役と評価役の --effort に渡し、構成と理由と一緒に run.json に残す", () => {
  const s = scenario(
    "effort",
    [issueOf(60, "value を ok にする", ["okloom", "example:effort"])],
    [worker("ok"), evaluator(true)],
    {},
    "effort",
  );
  const result = s.run("--no-merge");
  assert.equal(result.status, 0, result.detail);
  assert.match(
    result.stdout,
    /構成と effort: single・作業役 high（設定）・評価役 low（設定）/,
    result.detail,
  );
  const [workerCall, evaluatorCall] = s.calls();
  assert.equal(argOf(workerCall, "--agent"), "okloom:worker");
  assert.equal(argOf(workerCall, "--effort"), "high");
  assert.equal(argOf(evaluatorCall, "--agent"), "okloom:evaluator");
  assert.equal(argOf(evaluatorCall, "--effort"), "low");

  const runId = workerCall?.env.OKLOOM_RUN_ID;
  assert.ok(runId);
  const read = readRunRecords(runsDirOf(user), [runId]);
  assert.deepEqual(read.skipped, []);
  const strategy = read.runs[0]?.run.strategy;
  assert.ok(strategy);
  assert.equal(strategy.structure, "single");
  assert.deepEqual(strategy.worker, { effort: "high", source: "config" });
  assert.deepEqual(strategy.evaluator, { effort: "low", source: "config" });
  assert.match(strategy.reason, /作業役は設定（effort\.worker）で high に固定/);
});

// M5 #167 戦略セレクタ
test("selector：大きい Issue は作業役と評価役を high にして並列しないと記録し、次の実行は過去の実行記録を数える", () => {
  const criteria = [
    "- src/value.txt が ok になっている",
    ...Array.from({ length: 8 }, (_, i) => `- 条件 ${i + 2}`),
  ].join("\n");
  const pass = evaluator(true);
  const evaluateAll: FakeRun = {
    ...pass,
    structuredOutput: {
      criteria: Array.from({ length: 9 }, (_, i) => ({
        index: i + 1,
        result: "pass",
        reason: "満たしている",
        evidence: ["app/src/value.txt"],
      })),
      concerns: [],
      summary: "完了条件を満たしている",
    },
  };
  const s = scenario(
    "selector",
    [
      {
        ...issueOf(70, "大きい Issue", ["okloom", "example:selector"]),
        body: `### ゴール\n\n大きい\n\n### 理由\n\n使う\n\n### 完了条件\n\n${criteria}\n`,
      },
    ],
    [worker("ok"), evaluateAll, worker("ok"), evaluator(true)],
    {},
    "selector",
  );
  const result = s.run("--no-merge");
  assert.equal(result.status, 0, result.detail);
  assert.match(
    result.stdout,
    /構成と effort: single・作業役 high（セレクタ）・評価役 high（セレクタ）（.*ほかの Issue と同時に進めない（大きい）。大きい（完了条件 9 個/,
    result.detail,
  );
  const [workerCall, evaluatorCall] = s.calls();
  assert.equal(argOf(workerCall, "--effort"), "high");
  assert.equal(argOf(evaluatorCall, "--effort"), "high");
  const runId = workerCall?.env.OKLOOM_RUN_ID;
  assert.ok(runId);
  const first = readRunRecords(runsDirOf(user), [runId]).runs[0]?.run.strategy;
  assert.equal(first?.parallelAllowed, false);
  assert.deepEqual(first?.worker, { effort: "high", source: "selector" });
  assert.equal(first?.signals?.criteria, 9);
  assert.equal(first?.signals?.large, true);
  assert.equal(first?.signals?.history?.runs, 0);

  // 小さい Issue は既定のまま。前の実行（1 回目で合格）を過去の実行記録として数える
  const state = s.state();
  writeFileSync(
    join(workDir, "selector", "gh-state.json"),
    JSON.stringify({
      ...state,
      issues: [...state.issues, issueOf(71, "小さい Issue", ["okloom", "example:selector"])],
    }),
  );
  const second = s.run("--no-merge");
  assert.equal(second.status, 0, second.detail);
  const secondCall = s.calls()[2];
  assert.equal(secondCall?.args.includes("--effort"), false);
  const secondId = secondCall?.env.OKLOOM_RUN_ID;
  assert.ok(secondId);
  const strategy = readRunRecords(runsDirOf(user), [secondId]).runs[0]?.run.strategy;
  assert.equal(strategy?.parallelAllowed, true);
  assert.deepEqual(strategy?.worker, { effort: null, source: "default" });
  assert.equal(strategy?.signals?.history?.runs, 1);
  assert.equal(strategy?.signals?.history?.retriedRuns, 0);
  assert.match(strategy?.reason ?? "", /過去の実行記録は 30 日以内の 1 件/);
});

// M4 #86 作業役が何も変えなかった実行
test("作業役がコミットを作らなければ、検証ゲートと評価役を起動せずに人に回し、記録とコメントに残す", () => {
  const s = scenario(
    "no-changes",
    [issueOf(50, "もう片付いた Issue")],
    [
      {
        expect: { agent: "okloom:worker" },
        structuredOutput: {
          summary: "Issue の変更はもうベースに入っているので、何も変えませんでした",
          okloomReports: [],
        },
        result: "何も変えませんでした",
        costUsd: 0.3,
      },
      // 起動されないはずの評価役。呼ばれたら呼び出しの数で気づく
      evaluator(true),
    ],
  );
  const result = s.run("--no-merge");
  assert.equal(result.status, 1, result.detail);
  assert.match(
    result.stdout,
    /作業役がコミットを作らなかったので、検証ゲートと評価役を起動しません/,
    result.detail,
  );
  assert.match(result.stderr, /Issue #50 を人に回しました/, result.detail);
  // 作業役だけが起動され、評価役は起動されない
  assert.deepEqual(
    s.calls().map((call) => argOf(call, "--agent")),
    ["okloom:worker"],
  );
  // 検証ゲートも動いていない（出力先がない）
  const runDir = /実行記録: (.+)/.exec(result.stderr)?.[1]?.trim();
  assert.ok(runDir, result.detail);
  assert.equal(existsSync(join(runDir, "gate-1")), false);
  assert.equal(existsSync(join(runDir, "evaluator-1")), false);

  // run.json：人に回した結末と、試行の結末 no_changes
  const run = readRunRecords(runsDirOf(user)).runs.find((r) => r.run.issue.number === 50)?.run;
  assert.ok(run);
  assert.equal(run.status, "needs_human");
  assert.match(run.reason ?? "", /コミットを 1 件も作らずに終えました/);
  assert.deepEqual(run.commits, []);
  assert.equal(run.pullRequest, null);
  assert.equal(run.attempts.length, 1);
  const attempt = run.attempts[0];
  assert.equal(attempt?.outcome, "no_changes");
  assert.equal(attempt?.gate, null);
  assert.equal(attempt?.evaluator, null);
  assert.equal(attempt?.headCommit, baseCommit);
  assert.match(attempt?.feedback ?? "", /もうベースに入っているので/);

  // Issue：人に回す印とコメント。PR は作らず、ブランチも push しない
  assert.deepEqual(s.issue(50)?.labels, ["okloom", "example:app", "okloom:needs-human"]);
  const comment = s.issue(50)?.comments?.[0] ?? "";
  assert.match(comment, /コミットを 1 件も作らずに終えました/);
  assert.match(comment, /中断（作業役がコミットを作らなかった）/);
  assert.match(comment, /もうベースに入っているので/);
  assert.match(comment, /すでに片付いているなら、閉じてください/);
  assert.equal(s.state().pullRequests, undefined);
  assert.doesNotMatch(remoteBranches(), /okloom\/issue-50-/);
});

// M5 #185 作業役と評価役が残したプロセス（親が先に終わった孤児を含む）を、claude が終わったら止める
/** このファイルのテストが残したかもしれないプロセス。テストが落ちても必ず止める */
const leftPidFiles: string[] = [];
after(() => {
  // PID は使い回されるので、印の付いた残したプロセスのときだけ止める（Issue #257）
  for (const file of leftPidFiles) stopLeftProcess(file);
});

test("作業役と評価役が worktree に残したプロセスを、claude が終わったら止めて実行記録に残す（M5 #185）", () => {
  const dir = join(workDir, "leftover-pids");
  mkdirSync(dir, { recursive: true });
  const pidFile = (name: string): string => {
    const file = join(dir, `${name}.pid`);
    leftPidFiles.push(file);
    return file;
  };
  const workerDirect = pidFile("worker-direct");
  const workerOrphan = pidFile("worker-orphan");
  const evaluatorOrphan = pidFile("evaluator-orphan");
  // worktree の外で動くプロセス。止めてはいけない
  const outside = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    cwd: dir,
    stdio: "ignore",
  });
  try {
    const s = scenario(
      "leftover-processes",
      [issueOf(85, "value を ok にする")],
      [
        {
          ...worker("ok"),
          leaveProcesses: [{ pidFile: workerDirect }, { pidFile: workerOrphan, orphan: true }],
        },
        { ...evaluator(true), leaveProcesses: [{ pidFile: evaluatorOrphan, orphan: true }] },
      ],
    );
    const result = s.run("--no-merge");
    assert.equal(result.status, 0, `${`${result.stdout}\n${result.stderr}`}\n${result.detail}`);
    assert.match(result.stdout, /1 回目：作業役が残したプロセス 2 件を止めました/, result.detail);
    assert.match(result.stdout, /1 回目：評価役が残したプロセス 1 件を止めました/, result.detail);
    const pids = [workerDirect, workerOrphan, evaluatorOrphan].map((file) =>
      Number(readFileSync(file, "utf8")),
    );
    // PID が生きていても、コマンドラインに印がなければ使い回された別のプロセス（Issue #257）
    for (const file of [workerDirect, workerOrphan, evaluatorOrphan]) {
      const left = leftProcessState(file);
      assert.equal(left.alive, false, `残っています: ${left.detail}\n${result.detail}`);
    }
    assert.ok(
      outside.pid !== undefined && pidAlive(outside.pid),
      "worktree の外のプロセスを止めました",
    );

    // 実行記録：作業役の記録と評価役の結果に、止めたプロセスの PID と見つけ方を残す
    const runDir = runDirOf(result.stdout + result.stderr);
    const expected = process.platform === "win32" ? "job" : "cwd";
    const workerRecord = JSON.parse(readFileSync(join(runDir, "worker-1.json"), "utf8"));
    const workerLeft = workerRecord.leftoverProcesses;
    assert.equal(workerLeft.warning, null);
    assert.deepEqual(
      workerLeft.processes.map((p: { pid: number }) => p.pid).sort(),
      pids.slice(0, 2).sort(),
    );
    for (const p of workerLeft.processes) {
      assert.equal(p.stopped, true);
      assert.equal(p.foundBy, expected);
      assert.match(p.command, /setInterval/);
    }
    const evaluation = JSON.parse(
      readFileSync(join(runDir, "evaluator-1", "evaluation.json"), "utf8"),
    );
    assert.deepEqual(
      evaluation.leftoverProcesses.processes.map((p: { pid: number }) => p.pid),
      [pids[2]],
    );
  } finally {
    outside.kill("SIGKILL");
  }
});

// M4 #135 何も変えなかった作業役を、依存のない worktree の check で Stop hook が止めない
test("作業役が何も変えなければ、check が落ちる（依存がない）worktree でも Stop hook は止めない", () => {
  const s = scenario(
    "no-changes-no-deps",
    [
      {
        // ベースで check が落ちるプロジェクトなので、ベースの確かめを飛ばす明示を付ける（#321）
        ...issueOf(51, "調べるだけの Issue", [
          "okloom",
          "example:no-deps",
          "okloom:base-failing-ok",
        ]),
        labelEvents: [
          {
            label: "okloom:base-failing-ok",
            actor: "maintainer",
            createdAt: "2026-12-19T00:00:00Z",
          },
        ],
      },
    ],
    [
      {
        expect: { agent: "okloom:worker" },
        // 本物の claude と同じく、--plugin-dir のプラグインの Stop hook を動かす
        stopHook: true,
        structuredOutput: { summary: "調べただけで、何も変えませんでした", okloomReports: [] },
        result: "何も変えませんでした",
        costUsd: 0.3,
      },
    ],
    {},
    "no-deps",
    { OKLOOM_PLUGIN_DIR: fileURLToPath(new URL("../../../plugin", import.meta.url)) },
  );
  const result = s.run("--no-merge");
  assert.equal(result.status, 1, result.detail);
  assert.match(result.stderr, /Issue #51 を人に回しました/, result.detail);
  const runDir = /実行記録: (.+)/.exec(result.stderr)?.[1]?.trim();
  assert.ok(runDir, result.detail);

  // Stop hook は動いたが、check を動かさずに通した
  const stopRecords = readFileSync(join(runDir, "hooks", "stop-hook.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { decision: string; problems: string[] });
  assert.deepEqual(
    stopRecords.map((r) => [r.decision, r.problems]),
    [["pass", []]],
  );
  // 作業役のトレースに、hook に止められた記録がない（トレースの検査の hook_blocked に数えない）
  const trace = readFileSync(join(runDir, "worker-1.trace.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { kind?: string });
  assert.deepEqual(
    trace.filter((entry) => entry.kind === "hook"),
    [],
  );
  const run = readRunRecords(runsDirOf(user)).runs.find((r) => r.run.issue.number === 51)?.run;
  assert.equal(run?.attempts[0]?.outcome, "no_changes");
  assert.equal(run?.baseCheck?.status, "skipped");
  assert.equal(run?.baseCheck?.skippedBy, "maintainer");
});

// M4 #152 作業役の起動の前に setup を動かし、作業役と Stop hook の check が依存の入った worktree で動く
test("setup：作業役を起動する前に worktree で setup を動かし、Stop hook の check が依存の入った状態で通る", () => {
  const s = scenario(
    "with-setup",
    [issueOf(52, "依存が要る Issue", ["okloom", "example:with-setup"])],
    [
      {
        ...worker("ok", ["`node setup.mjs`", "`npx` などを前に付けないでください"]),
        // 本物の claude と同じく、--plugin-dir のプラグインの Stop hook を動かす
        stopHook: true,
      },
      evaluator(true),
    ],
    {},
    "with-setup",
    { OKLOOM_PLUGIN_DIR: fileURLToPath(new URL("../../../plugin", import.meta.url)) },
  );
  const result = s.run("--no-merge");
  assert.equal(result.status, 0, `${`${result.stdout}\n${result.stderr}`}\n${result.detail}`);
  assert.match(
    result.stdout,
    /作業役の起動の前に setup を動かします: node setup\.mjs\n[\s\S]*1 回目：作業役を起動します/,
    result.detail,
  );
  const run = readRunRecords(runsDirOf(user)).runs.find((r) => r.run.issue.number === 52)?.run;
  assert.ok(run);
  assert.equal(run.status, "pr_created");
  const runDir = join(runsDirOf(user), run.runId);
  assert.match(readFileSync(join(runDir, "setup", "setup-1.log"), "utf8"), /setup: installed/);
  // Stop hook は check（deps-check を含む）を動かし、依存があるので通した
  const stopRecords = readFileSync(join(runDir, "hooks", "stop-hook.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { decision: string; problems: string[] });
  assert.deepEqual(
    stopRecords.map((r) => [r.decision, r.problems]),
    [["pass", []]],
  );
  assert.equal(run.attempts.length, 1);
  assert.equal(run.attempts[0]?.outcome, "passed");
  assert.equal(run.environmentFailure, null);
  // ベースのコミットの check は、setup の後に通ってから作業役を起動した（#321）
  assert.equal(run.baseCheck?.status, "passed");
  assert.deepEqual(
    run.baseCheck?.commands.map((c) => [c.command, c.exitCode]),
    [
      ["node deps-check.mjs", 0],
      ["node check.mjs", 0],
    ],
  );
  assert.match(
    result.stdout,
    /作業役の起動の前に setup を動かします: node setup\.mjs\n[\s\S]*ベースのコミットで check を動かします: node deps-check\.mjs[\s\S]*1 回目：作業役を起動します/,
    result.detail,
  );
});

test("setup が落ちたら、作業役を起動せず試行も使わずに Issue を戻し、続けば隔離する", () => {
  const s = scenario(
    "setup-fails",
    [issueOf(53, "setup が落ちる", ["okloom", "example:setup-fails"])],
    // 起動されないはずの作業役。呼ばれたら呼び出しの数で気づく
    [worker("ok"), worker("ok")],
    {},
    "setup-fails",
  );
  const first = s.run();
  assert.equal(first.status, 1, first.detail);
  assert.match(
    first.stderr,
    /setup の node setup-fail\.mjs が終了コード 3 で終わりました/,
    first.detail,
  );
  assert.match(first.stderr, /レジストリに届きません/, first.detail);
  assert.match(first.stderr, /Issue #53 を取り込む前に戻しました/, first.detail);
  assert.equal(s.calls().length, 0);
  assert.deepEqual(s.issue(53)?.labels, ["okloom", "example:setup-fails"]);
  assert.equal(s.issue(53)?.comments, undefined);
  const firstWorktree = /worktree: (.+)/.exec(first.stdout)?.[1]?.trim() ?? "";
  assert.ok(firstWorktree);
  assert.equal(existsSync(firstWorktree), false);
  assert.doesNotMatch(git(["branch", "--list", "okloom/issue-53-*"], user), /okloom/);

  const second = s.run();
  assert.equal(second.status, 1, second.detail);
  assert.match(second.stderr, /Issue #53 を隔離しました（okloom:quarantined）/, second.detail);
  assert.equal(s.calls().length, 0);
  assert.deepEqual(s.issue(53)?.labels, ["okloom", "example:setup-fails", "okloom:quarantined"]);
  const comment = s.issue(53)?.comments?.[0] ?? "";
  assert.match(comment, /claude か setup のコマンドが環境のせいで 2 回続けて/);
  assert.match(
    comment,
    /\| setup \| `setup_failed` \| node setup-fail\.mjs が終了コード 3 で終わりました/,
  );

  const runs = readRunRecords(runsDirOf(user)).runs.filter((r) => r.run.issue.number === 53);
  assert.deepEqual(
    runs.map((r) => [
      r.run.status,
      r.run.environmentFailure?.role,
      r.run.environmentFailure?.kind,
      r.run.attempts.length,
      r.run.quarantined,
    ]),
    [
      ["returned", "setup", "setup_failed", 0, false],
      ["returned", "setup", "setup_failed", 0, true],
    ],
  );
  assert.match(
    runs[0]?.run.reason ?? "",
    /作業役の起動の前の setup が落ちたので、作業役を起動しませんでした/,
  );
  assert.match(runs[0]?.run.environmentFailure?.reason ?? "", /ログ: setup\/setup-1\.log/);
  const runDir = join(runsDirOf(user), runs[0]?.run.runId ?? "");
  assert.match(
    readFileSync(join(runDir, "setup", "setup-1.log"), "utf8"),
    /レジストリに届きません/,
  );
});

// #321 作業役の起動の前に、ベースのコミットで check を動かし、落ちたら作業役を起動せずに人に回す
test("ベースで check が落ちたら、作業役を起動せずに needs_human で人に回し、落ちたコマンドとログを残す", () => {
  const s = scenario(
    "base-broken",
    [issueOf(54, "ベースで check が落ちる", ["okloom", "example:base-broken"])],
    // 起動されないはずの作業役。呼ばれたら呼び出しの数で気づく
    [worker("ok"), evaluator(true)],
    {},
    "base-broken",
  );
  const result = s.run("--no-merge");
  assert.equal(result.status, 1, result.detail);
  assert.match(
    result.stdout,
    /作業役の起動の前に、ベースのコミットで check を動かします: node check\.mjs/,
    result.detail,
  );
  assert.match(
    result.stderr,
    /ベースのコミットで check の node check\.mjs が終了コード 1 で終わりました（ログ: base-check\/check-1\.log）/,
    result.detail,
  );
  assert.doesNotMatch(result.stdout, /作業役を起動します/, result.detail);
  assert.equal(s.calls().length, 0);
  assert.deepEqual(s.issue(54)?.labels, ["okloom", "example:base-broken", "okloom:needs-human"]);
  const comment = s.issue(54)?.comments?.[0] ?? "";
  assert.match(
    comment,
    /ベースのコミットで check が通らなかったので、作業役を起動せずに人に回しました/,
  );
  assert.match(comment, /\| `node check\.mjs` \| 1 \| `base-check\/check-1\.log` \|/);
  assert.match(comment, /okloom:base-failing-ok/);

  const run = readRunRecords(runsDirOf(user)).runs.find((r) => r.run.issue.number === 54)?.run;
  assert.ok(run, describeRecords(runsDirOf(user)));
  assert.equal(run.status, "needs_human");
  assert.equal(run.environmentFailure, null);
  assert.equal(run.quarantined, false);
  assert.deepEqual(run.attempts, []);
  assert.equal(run.baseCheck?.status, "failed");
  assert.equal(run.baseCheck?.skippedBy, null);
  assert.deepEqual(
    run.baseCheck?.commands.map((c) => [c.command, c.exitCode, c.log]),
    [["node check.mjs", 1, "base-check/check-1.log"]],
  );
  const runDir = join(runsDirOf(user), run.runId);
  assert.match(
    readFileSync(join(runDir, "base-check", "check-1.log"), "utf8"),
    /check: value is broken/,
  );
});

test("ベースで check が落ちていても、書き込み権限のある人が okloom:base-failing-ok を付けたら作業役を起動する", () => {
  const label = "okloom:base-failing-ok";
  const s = scenario(
    "base-broken-ok",
    [
      {
        ...issueOf(55, "ベースで落ちている check を直す", ["okloom", "example:base-broken", label]),
        labelEvents: [{ label, actor: "maintainer", createdAt: "2026-12-19T00:00:00Z" }],
      },
      {
        // 書き込み権限のない人が付けたラベルは効かない
        ...issueOf(56, "権限のない人がラベルを付けた", ["okloom", "example:base-broken", label]),
        labelEvents: [{ label, actor: "outsider", createdAt: "2026-12-19T00:00:00Z" }],
      },
    ],
    // #56 は作業役を起動しないので、台本は #55 の作業役と評価役だけ
    [worker("ok"), evaluator(true)],
    {},
    "base-broken",
  );
  const result = s.run("--no-merge");
  assert.equal(result.status, 1, result.detail);
  assert.match(
    result.stdout,
    /ベースのコミットの check を飛ばしました: maintainer が、ベースで check が落ちていてよいと明示したので飛ばしました/,
    result.detail,
  );
  assert.match(
    result.stdout,
    /ベースの check を飛ばす明示を効かせません: okloom:base-failing-ok を付けた outsider に書き込み権限がありません（read）/,
    result.detail,
  );
  const runs = readRunRecords(runsDirOf(user)).runs.map((r) => r.run);
  const skipped = runs.find((r) => r.issue.number === 55);
  const ignored = runs.find((r) => r.issue.number === 56);
  assert.ok(skipped && ignored, describeRecords(runsDirOf(user)));
  assert.equal(skipped.status, "pr_created");
  assert.equal(skipped.baseCheck?.status, "skipped");
  assert.equal(skipped.baseCheck?.skippedBy, "maintainer");
  assert.equal(skipped.attempts.length, 1);
  const pr = s.state().pullRequests?.[0];
  assert.ok(pr);
  assert.match(
    pr.body,
    /maintainer が `okloom:base-failing-ok` で、ベースで check が落ちていてよいと明示したので/,
  );
  assert.equal(ignored.status, "needs_human");
  assert.equal(ignored.baseCheck?.status, "failed");
  assert.deepEqual(ignored.attempts, []);
  // 作業役を起動したのは #55 だけ
  assert.equal(s.calls().filter((c) => argOf(c, "--agent") === "okloom:worker").length, 1);
});

// M2 #55 費用と時間の上限
test("費用：残りを --max-budget-usd とプロンプトで渡し、合計が上限に達したら次の起動をせずに人に回す", () => {
  const tightIssue = (number: number, title: string) =>
    issueOf(number, title, ["okloom", "example:tight-cost"]);
  // 1 件目：1 回目の作業役が上限を超えて使ったので、検証ゲートも 2 回目の作業役も動かさない
  const overshoot = scenario(
    "budget-overshoot",
    [tightIssue(30, "value を ok にする（使いすぎる）")],
    [
      {
        ...worker("broken", ["## 予算", "上限 $1.00、これまでに使った額 $0.00", "残り $1.00"]),
        costUsd: 1.2,
      },
    ],
    {},
    "tight-cost",
  );
  const first = overshoot.run("--no-merge");
  assert.equal(first.status, 1, first.detail);
  assert.equal(
    overshoot.calls().length,
    1,
    `${first.detail}\n${describeRecords(runDirIn(first) ?? runsDirOf(user))}`,
  );
  assert.equal(argOf(overshoot.calls()[0], "--max-budget-usd"), "1");
  assert.deepEqual(overshoot.issue(30)?.labels, [
    "okloom",
    "example:tight-cost",
    "okloom:needs-human",
  ]);
  const firstComment = overshoot.issue(30)?.comments?.[0] ?? "";
  assert.match(
    firstComment,
    /費用の上限（\$1\.00）に達したので、次の起動をせずに止めました。使った額は \$1\.20/,
  );
  assert.match(firstComment, /claude の費用（claude が返した値の合計）: \$1\.20/);
  const firstRun = JSON.parse(readFileSync(join(runDirOf(first.stderr), "run.json"), "utf8"));
  assert.equal(firstRun.status, "needs_human");
  assert.match(firstRun.reason, /費用の上限/);
  assert.deepEqual(firstRun.budget, { maxCostUsd: 1, maxDurationMs: 3_600_000, exceeded: "cost" });
  assert.equal(firstRun.attempts.length, 1);
  assert.equal(firstRun.attempts[0].outcome, "blocked");
  assert.equal(firstRun.attempts[0].gate, null);
  assert.match(firstRun.attempts[0].feedback, /検証ゲートを動かしませんでした/);

  // 2 件目：2 回目の作業役が、渡した残り（--max-budget-usd）で止まる
  const stopped = scenario(
    "budget-stopped",
    [tightIssue(31, "value を ok にする（途中で止まる）")],
    [
      { ...worker("broken"), costUsd: 0.4 },
      {
        expect: { promptIncludes: ["## やり直し（2 回目）", "使った額 $0.40", "残り $0.60"] },
        subtype: "error_max_budget_usd",
        errors: ["Reached maximum budget ($0.6)"],
        costUsd: 0.61,
      },
    ],
    {},
    "tight-cost",
  );
  const second = stopped.run("--no-merge");
  assert.equal(second.status, 1, second.detail);
  assert.equal(stopped.calls().length, 2);
  assert.equal(argOf(stopped.calls()[1], "--max-budget-usd"), "0.6");
  const secondComment = stopped.issue(31)?.comments?.[0] ?? "";
  assert.match(secondComment, /費用の上限（\$1\.00）に達した[\s\S]*使った額は \$1\.01/);
  assert.match(secondComment, /error_max_budget_usd/);
  const secondRun = JSON.parse(readFileSync(join(runDirOf(second.stderr), "run.json"), "utf8"));
  assert.equal(secondRun.budget.exceeded, "cost");
  assert.deepEqual(
    secondRun.attempts.map((a: { outcome: string; worker: { costUsd: number } }) => [
      a.outcome,
      a.worker.costUsd,
    ]),
    [
      ["gate_failed", 0.4],
      ["worker_failed", 0.61],
    ],
  );
  assert.equal(stopped.state().pullRequests, undefined);
});

test("時間：残りの時間で作業役を止め、Issue を人に回す", () => {
  const s = scenario(
    "budget-time",
    [issueOf(32, "value を ok にする（時間がかかる）", ["okloom", "example:tight-time"])],
    [{ ...worker("ok", ["## 予算", "時間：上限 12 秒"]), delayMs: 60_000 }],
    {},
    "tight-time",
  );
  const started = Date.now();
  const result = s.run("--no-merge");
  // 作業役の時間の上限（60 分）ではなく、Issue の残り（12 秒から準備の時間を引いたもの）で止まる
  assert.ok(Date.now() - started < 50_000, String(Date.now() - started));
  assert.equal(result.status, 1, result.detail);
  assert.equal(s.calls().length, 1);
  assert.equal(argOf(s.calls()[0], "--max-budget-usd"), "5");
  const comment = s.issue(32)?.comments?.[0] ?? "";
  assert.match(comment, /時間の上限（12 秒）に達したので、次の起動をせずに止めました/);
  assert.match(comment, /費用を返さずに終わった起動が 1 回/);
  const summary = JSON.parse(readFileSync(join(runDirOf(result.stderr), "run.json"), "utf8"));
  assert.deepEqual(summary.budget, { maxCostUsd: 5, maxDurationMs: 12_000, exceeded: "time" });
  assert.equal(summary.attempts[0].worker.outcome, "timeout");
  assert.equal(summary.attempts[0].worker.costUsd, null);
});
