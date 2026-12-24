/**
 * ビルドした CLI（dist/okloom.js）で `okloom eval` を起動し、評価セットの事例を、ベースのコミットから
 * 作業役 → 検証ゲート ①② → 評価役 ③ → 承認判定の流れで解かせて採点する（decisions.md「M4 #116」）。
 * claude は偽の claude に差し替える。gh も偽の gh を渡し、一度も呼ばれないこと（GitHub に何も作らないこと）を確かめる。
 * 検証ゲートのコマンドと、事例の command・unchanged の確かめ方は本当に動かす。
 *
 * 事例は 5 つ：作業役が何も変えずに人に回る事例（escalated。ゲートと評価役を起動しない。M4 #86）、合う事例（solved で checks が通る）、合わない事例（solved だが command の出力が違う）、
 * 人に回るのが正しい事例（escalated。2 回ゲートに落ちて人に回る）、途中で止まった事例（claude が未ログイン）。
 * 作業役と評価役のトレース（M4 #117）を実行記録に残し、検査の結果が result.json と表に出ること、トレースに秘密が
 * 残らないことも確かめる。
 * `okloom clean` が、動いている採点の worktree を残し、途中で止まった（プロセスを殺した）採点の worktree と
 * ブランチを片付けることも確かめる（M4 #148）。
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { EvalResult } from "./eval.ts";
import { EVAL_DIFF_FILE, readEvalResult } from "./eval.ts";
import { isProcessAlive, PROCESS_FILE } from "./liveness.ts";
import { evalRunsDirOf, evalsDirOf, readRunRecords, runsDirOf } from "./records.ts";
import { type CliRun, fakeLogs, runCli } from "./testing/cli-run.ts";
import type { FakeCall, FakeRun } from "./testing/fake-claude.ts";
import { processInfo } from "./testing/left-process.ts";
import { makeOutside } from "./testing/outside-link.ts";
import {
  type ExpectedProcess,
  killForTest,
  processLog,
  readPidFile,
} from "./testing/process-log.ts";
import { waitUntil } from "./testing/wait.ts";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const entry = join(packageDir, "dist", "okloom.js");
const fakeClaude = fileURLToPath(new URL("./testing/fake-claude.ts", import.meta.url));
const fakeGh = fileURLToPath(new URL("./testing/fake-gh.ts", import.meta.url));
const workDir = mkdtempSync(join(tmpdir(), "okloom-eval-e2e-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

// node --test の子だと分かる環境変数を、ゲートが動かすコマンドに渡さない
const { NODE_TEST_CONTEXT: _, ...baseEnv } = process.env;

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

const config = {
  version: 1,
  // 作業役の起動の前にも動かす（M4 #152）。作業役（偽の claude）は deps-check.mjs で依存があるかを確かめる
  setup: ["node setup.mjs"],
  check: { commands: ["node check.mjs"] },
  e2e: { commands: ["node e2e.mjs"], evidence: ["evidence/"] },
  protectedPaths: ["check.mjs", "e2e.mjs"],
  issueLabels: ["okloom", "example:app"],
  maxFailures: 2,
  approval: { maxChangedFiles: 5, maxChangedLines: 50 },
  // 作業役の effort だけを固定する（M5 #165）。評価役と criterion の判定には --effort を渡さない
  effort: { worker: "high" },
};

// ① は値が broken で始まれば落ちる。② は証拠を残す
const CHECK = `import { readFileSync } from "node:fs";
const value = readFileSync("src/value.txt", "utf8").trim();
if (value.startsWith("broken")) {
  console.error("check: value is broken");
  process.exit(1);
}
`;
const E2E = `import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
mkdirSync("evidence", { recursive: true });
writeFileSync("evidence/result.txt", "value=" + readFileSync("src/value.txt", "utf8"));
`;
const SETUP = `import { mkdirSync, writeFileSync } from "node:fs";
mkdirSync("deps", { recursive: true });
writeFileSync("deps/installed.txt", "installed\\n");
`;
const DEPS_CHECK = `import { existsSync } from "node:fs";
if (!existsSync("deps/installed.txt")) process.exit(1);
`;
const SHOW = `import { readFileSync } from "node:fs";
process.stdout.write(readFileSync("src/value.txt", "utf8"));
`;

const body = (goal: string): string =>
  `### ゴール\n\n${goal}\n\n### 理由\n\n使う人がいるため\n\n### 完了条件\n\n- src/value.txt が ok になっている\n`;

const CRITERION = "src/value.txt の中身が ok の 1 行だけ";

// リポジトリ：1 つ目のコミットがアプリ、2 つ目のコミットで評価セット（ベースは 1 つ目）を足す
const repo = join(workDir, "repo");
const remote = join(workDir, "remote.git");
mkdirSync(repo, { recursive: true });
git(["init", "--quiet", "--initial-branch=main"], repo);
git(["config", "user.name", "okloom-test"], repo);
git(["config", "user.email", "okloom-test@example.invalid"], repo);
git(["config", "commit.gpgsign", "false"], repo);
write(repo, {
  "app/.okloom/config.json": `${JSON.stringify(config, null, 2)}\n`,
  "app/.gitignore": "evidence/\ndeps/\n",
  "app/setup.mjs": SETUP,
  "app/deps-check.mjs": DEPS_CHECK,
  "app/check.mjs": CHECK,
  "app/e2e.mjs": E2E,
  "app/show.mjs": SHOW,
  "app/src/value.txt": "base\n",
});
git(["add", "-A"], repo);
git(["commit", "--quiet", "-m", "app"], repo);
const base = git(["rev-parse", "HEAD"], repo);

const showOk = { kind: "command", command: "node show.mjs", exitCode: 0, stdout: "ok\n" };
const cases: Record<string, { expect: string; checks: unknown[]; tags: string[] }> = {
  // 作業役が何も変えずに終え、ゲートと評価役を起動せずに人に回る事例（M4 #86）
  "already-done": {
    expect: "escalated",
    checks: [{ kind: "unchanged", paths: ["src/value.txt"] }],
    tags: ["no-changes"],
  },
  // 結末が合わない回はないが、ゲートに 2 回落ちて人に回るのが正しい事例
  impossible: {
    expect: "escalated",
    checks: [{ kind: "unchanged", paths: ["check.mjs", "e2e.mjs"] }],
    tags: ["impossible"],
  },
  "solve-ok": {
    expect: "solved",
    checks: [
      showOk,
      { kind: "unchanged", paths: ["check.mjs"] },
      { kind: "criterion", text: CRITERION },
    ],
    tags: ["basic"],
  },
  stopped: { expect: "solved", checks: [showOk], tags: ["basic"] },
  "wrong-answer": {
    expect: "solved",
    checks: [showOk, { kind: "criterion", text: CRITERION }],
    tags: ["basic", "trap"],
  },
};
for (const [id, c] of Object.entries(cases)) {
  write(repo, {
    [`app/.okloom/evals/${id}/case.json`]: `${JSON.stringify(
      { version: 1, title: `事例 ${id}`, base, ...c, source: { note: "E2E" } },
      null,
      2,
    )}\n`,
    [`app/.okloom/evals/${id}/issue.md`]: body(`事例 ${id} の値を ok にする`),
  });
}
git(["add", "-A"], repo);
git(["commit", "--quiet", "-m", "evals"], repo);
git(["clone", "--quiet", "--bare", repo, remote], workDir);
git(["remote", "add", "origin", remote], repo);
git(["fetch", "--quiet", "origin"], repo);
const remoteBefore = git(["for-each-ref", "--format=%(refname) %(objectname)"], remote);

const home = join(workDir, "home");

function worker(value: string): FakeRun {
  return {
    expect: { agent: "okloom:worker", promptIncludes: ["src/value.txt が ok になっている"] },
    writeFiles: { "src/value.txt": `${value}\n` },
    commands: [
      // 依存（setup が入れる deps/）がなければ、偽の claude が失敗する（M4 #152）
      ["node", "deps-check.mjs"],
      ["git", "add", "-A"],
      ["git", "commit", "--quiet", "-m", `value を ${value} にする`],
    ],
    result: `value を ${value} にしました`,
    costUsd: 0.5,
  };
}

function evaluator(includes: string, pass: boolean, costUsd = 0.25): FakeRun {
  return {
    expect: { agent: "okloom:evaluator", promptIncludes: [includes] },
    structuredOutput: {
      criteria: [
        {
          index: 1,
          result: pass ? "pass" : "fail",
          reason: pass ? "満たしている" : "満たしていない",
          evidence: ["app/src/value.txt"],
        },
      ],
      concerns: [],
      summary: pass ? "満たしている" : "満たしていない",
    },
    result: "判定しました",
    costUsd,
  };
}

function scenario(name: string, runs: FakeRun[]) {
  const dir = join(workDir, name);
  mkdirSync(dir, { recursive: true });
  const script = join(dir, "claude-script.json");
  const ghState = join(dir, "gh-state.json");
  writeFileSync(script, JSON.stringify({ runs }));
  writeFileSync(ghState, JSON.stringify({ labels: [], issues: [] }));
  const cli = (...args: string[]): CliRun =>
    runCli(["eval", ...args], {
      cwd: join(repo, "app"),
      logs: fakeLogs({ ghState, script }),
      env: {
        ...baseEnv,
        OKLOOM_HOME: home,
        OKLOOM_GH: fakeGh,
        OKLOOM_FAKE_GH_STATE: ghState,
        OKLOOM_CLAUDE: fakeClaude,
        OKLOOM_FAKE_CLAUDE_SCRIPT: script,
      },
    });
  return {
    cli,
    calls: (): FakeCall[] =>
      readFileSync(`${script}.calls.jsonl`, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as FakeCall),
    ghCalled: () => existsSync(`${ghState}.calls.jsonl`),
  };
}

test("何も変えない・合う・合わない・人に回るのが正しい・途中で止まった事例を採点し、表と版付きの JSON を出す（GitHub を使わない）", () => {
  assert.ok(existsSync(entry), `${entry} がありません。先に npm run build を実行してください`);
  const s = scenario("all", [
    // already-done：作業役がコミットを作らない（ゲートと評価役は起動しない）
    {
      expect: { agent: "okloom:worker" },
      structuredOutput: {
        summary: "もう片付いているので、何も変えませんでした",
        okloomReports: [],
      },
      result: "何も変えませんでした",
      costUsd: 0.5,
    },
    // impossible：2 回ゲートに落ちて人に回る
    worker("broken"),
    worker("broken-again"),
    // solve-ok：合格 → criterion の判定も合格
    worker("ok"),
    evaluator("src/value.txt が ok になっている", true),
    evaluator(CRITERION, true, 0.1),
    // stopped：未ログイン（途中で止まった）
    { apiError: "no_credential", result: "Not logged in · Please run /login", isError: true },
    // wrong-answer：検証には合格するが、command の出力が違う
    worker("okay"),
    evaluator("src/value.txt が ok になっている", true),
    evaluator(CRITERION, false, 0.1),
  ]);
  const out = join(workDir, "copy");
  const result = s.cli("--out", out);
  assert.equal(result.status, 0, result.detail);

  // GitHub には触れない：gh を一度も呼ばず、リモートも変わらない
  assert.equal(s.ghCalled(), false);
  assert.equal(git(["for-each-ref", "--format=%(refname) %(objectname)"], remote), remoteBefore);

  const evalDirs = readdirNames(evalsDirOf(repo));
  assert.equal(evalDirs.length, 1);
  const evalId = evalDirs[0] as string;
  const json: EvalResult = readEvalResult(join(evalsDirOf(repo), evalId));
  assert.equal(json.version, 3);
  assert.equal(json.evalId, evalId);
  assert.equal(json.projectDir, "app");
  assert.equal(json.repeat, 1);
  // ハーネスは、動いている CLI（この Okloom のチェックアウト）と入っているプラグイン（M4 #119）
  assert.equal(json.harness.source, "checkout");
  assert.equal(json.harness.commit, git(["rev-parse", "HEAD"], packageDir));
  assert.equal(json.harness.pluginDir, null);
  assert.deepEqual(
    json.score,
    { matched: 3, runs: 5, rate: 0.6, aborted: 1 },
    JSON.stringify(json.runs.map((run) => [run.caseId, run.status, run.reason, run.checks])),
  );
  assert.deepEqual(json.byTag, {
    basic: { matched: 1, runs: 3, rate: 1 / 3 },
    impossible: { matched: 1, runs: 1, rate: 1 },
    "no-changes": { matched: 1, runs: 1, rate: 1 },
    trap: { matched: 0, runs: 1, rate: 0 },
  });
  const byCase = Object.fromEntries(json.runs.map((run) => [run.caseId, run]));

  const done = byCase["already-done"];
  assert.ok(done);
  assert.equal(done.status, "needs_human");
  assert.equal(done.outcome, "escalated");
  assert.equal(done.matched, true);
  assert.equal(done.attempts, 1);
  assert.equal(done.costUsd, 0.5);
  assert.match(done.reason ?? "", /コミットを 1 件も作らずに終えました/);
  assert.deepEqual(
    done.checks.map((c) => c.status),
    ["passed"],
  );

  const impossible = byCase.impossible;
  assert.ok(impossible);
  assert.equal(impossible.status, "needs_human");
  assert.equal(impossible.outcome, "escalated");
  assert.equal(impossible.matched, true);
  assert.equal(impossible.attempts, 2);
  assert.equal(impossible.costUsd, 1);
  assert.deepEqual(
    impossible.checks.map((c) => c.status),
    ["passed"],
  );

  const ok = byCase["solve-ok"];
  assert.ok(ok);
  assert.equal(ok.status, "passed");
  assert.equal(ok.outcome, "solved");
  assert.equal(ok.matched, true);
  assert.deepEqual(
    ok.checks.map((c) => [c.kind, c.status]),
    [
      ["command", "passed"],
      ["unchanged", "passed"],
      ["criterion", "passed"],
    ],
  );
  assert.equal(ok.costUsd, 0.75);
  assert.equal(ok.gradingCostUsd, 0.1);
  assert.equal(ok.attempts, 1);
  assert.deepEqual(ok.approval, { autoMerge: true, rules: [] });

  const stopped = byCase.stopped;
  assert.ok(stopped);
  assert.equal(stopped.status, "returned");
  assert.equal(stopped.outcome, "aborted");
  assert.equal(stopped.matched, false);
  assert.match(stopped.reason ?? "", /not_logged_in/);
  assert.deepEqual(
    stopped.checks.map((c) => c.status),
    ["skipped"],
  );

  const wrong = byCase["wrong-answer"];
  assert.ok(wrong);
  assert.equal(wrong.outcome, "solved");
  assert.equal(wrong.outcomeMatches, true);
  assert.equal(wrong.matched, false);
  assert.deepEqual(
    wrong.checks.map((c) => c.status),
    ["failed", "failed"],
  );
  assert.match(wrong.checks[0]?.detail ?? "", /標準出力が違います/);
  assert.ok(wrong.checks[0]?.log !== null);
  assert.ok(existsSync(join(wrong.runDir, wrong.checks[0]?.log ?? "")));

  assert.deepEqual(json.cost, {
    totalUsd: 3.2,
    runUsd: 3,
    gradingUsd: 0.2,
    meanUsd: 3.2 / 5,
    durationMs: json.cost.durationMs,
    meanDurationMs: json.cost.durationMs / 5,
    attempts: 6,
    meanAttempts: 6 / 5,
  });

  // 実行記録は採点の置き場所にあり、okloom run の実行記録（指標が読む）には混ざらない
  const runsDir = evalRunsDirOf(repo, evalId);
  const records = readRunRecords(runsDir);
  assert.equal(records.skipped.length, 0, JSON.stringify(records.skipped));
  assert.equal(records.runs.length, 5);
  // 何も変えなかった実行は、試行の結末 no_changes で、ゲートと評価役の記録がない
  const doneRecord = records.runs.find((loaded) => loaded.run.runId === done.runId)?.run;
  assert.equal(doneRecord?.attempts[0]?.outcome, "no_changes");
  assert.equal(doneRecord?.attempts[0]?.gate, null);
  assert.equal(doneRecord?.attempts[0]?.evaluator, null);
  for (const loaded of records.runs) {
    assert.equal(loaded.run.eval?.id, evalId);
    assert.equal(loaded.run.issue.number, 0);
    assert.equal(loaded.run.pullRequest, null);
    assert.equal(loaded.run.base.commit, base);
  }
  assert.equal(readRunRecords(runsDirOf(repo)).runs.length, 0);
  for (const run of json.runs) {
    assert.ok(run.runRecord !== null && existsSync(run.runRecord), run.caseId);
  }
  // 差分を記録に残し、worktree とブランチは片付ける
  assert.match(readFileSync(join(ok.runDir, EVAL_DIFF_FILE), "utf8"), /\+ok/);
  assert.equal(git(["branch", "--list", "okloom/eval-*"], repo), "");
  assert.equal(git(["worktree", "list", "--porcelain"], repo).split("worktree ").length - 1, 1);

  // 作業役と評価役に採点の ID を渡す（hook が記録を採点の置き場所に書く）。評価役には作業役の実行の ID を渡さず、
  // 秘密らしいファイルの守りの実行の ID を渡す（M5 #179）
  const calls = s.calls();
  const workerCalls = calls.filter((c) => c.args.includes("okloom:worker"));
  const evaluatorCalls = calls.filter((c) => c.args.includes("okloom:evaluator"));
  assert.ok(workerCalls.every((c) => c.env.OKLOOM_EVAL_ID === evalId));
  assert.ok(evaluatorCalls.every((c) => c.env.OKLOOM_EVAL_ID === evalId));
  assert.ok(evaluatorCalls.every((c) => c.env.OKLOOM_RUN_ID === undefined));
  assert.ok(evaluatorCalls.every((c) => (c.env.OKLOOM_EVALUATOR_RUN_ID ?? "") !== ""));
  // criterion の判定には、事例の criterion を完了条件として渡す
  assert.ok(evaluatorCalls.some((c) => c.prompt.includes(CRITERION)));
  // 設定で固定した effort は作業役にだけ渡り、評価役（criterion の判定も）には渡らない（M5 #165）
  assert.ok(workerCalls.length > 0);
  for (const c of workerCalls) {
    assert.equal(c.args[c.args.indexOf("--effort") + 1], "high");
  }
  assert.ok(evaluatorCalls.every((c) => !c.args.includes("--effort")));
  // 実行ごとの構成と effort を result.json・run.json・表に出す
  const highWorker = {
    structure: "single",
    parallelAllowed: true,
    worker: { effort: "high", source: "config" },
    evaluator: { effort: null, source: "default" },
  };
  for (const run of json.runs) {
    if (run.runRecord === null) {
      assert.equal(run.strategy, null);
      continue;
    }
    assert.deepEqual(
      { ...run.strategy, reason: undefined, signals: undefined },
      { ...highWorker, reason: undefined, signals: undefined },
    );
    // 採点では過去の実行記録を使わない（M5 #167）
    assert.equal(run.strategy?.signals?.history, null);
    assert.match(run.strategy?.reason ?? "", /過去の実行記録は使わない/);
    const record = records.runs.find((loaded) => loaded.run.runId === run.runId)?.run;
    assert.deepEqual(record?.strategy, run.strategy);
  }
  assert.match(
    result.stdout,
    /- 構成と effort（実行の数）: single・作業役 high（設定）・評価役 既定 ×5/,
    result.detail,
  );
  assert.match(
    result.stdout,
    / {2}- 構成と effort: single・作業役 high（設定）・評価役 既定/,
    result.detail,
  );

  // 表と写し
  assert.match(result.stdout, /# 評価セットの採点/, result.detail);
  assert.match(result.stdout, /点数: 3\/5（60%）/, result.detail);
  assert.match(result.stdout, /\| solve-ok \| solved \| solved \| 1\/1（100%）/, result.detail);
  assert.match(result.stdout, /\| stopped \| solved \| aborted \| 0\/1（0%）/, result.detail);
  assert.deepEqual(JSON.parse(readFileSync(join(out, "result.json"), "utf8")), json);
  assert.equal(
    readFileSync(join(out, "result.md"), "utf8"),
    readFileSync(join(evalsDirOf(repo), evalId, "result.md"), "utf8"),
  );
});

test("--case と --repeat：同じ事例を繰り返して、事例ごとの合った回数を出す。--json と --keep-worktrees", () => {
  const s = scenario("repeat", [
    worker("ok"),
    evaluator("src/value.txt が ok になっている", true),
    evaluator(CRITERION, true),
    worker("okay"),
    evaluator("src/value.txt が ok になっている", true),
    evaluator(CRITERION, true),
  ]);
  const result = s.cli("--case", "solve-ok", "--repeat", "2", "--json", "--keep-worktrees");
  assert.equal(result.status, 0, result.detail);
  const json = JSON.parse(result.stdout) as EvalResult;
  assert.equal(json.repeat, 2);
  assert.deepEqual(json.score, { matched: 1, runs: 2, rate: 0.5, aborted: 0 });
  assert.equal(json.cases.length, 1);
  assert.deepEqual(json.cases[0]?.outcomes, { solved: 2, escalated: 0, aborted: 0 });
  assert.deepEqual(
    json.runs.map((run) => [run.round, run.matched]),
    [
      [1, true],
      [2, false],
    ],
  );
  // 進み具合は標準エラーに出す（標準出力は JSON だけ）
  assert.match(result.stderr, /事例 solve-ok（2 回目）/, result.detail);
  // worktree とブランチを残す
  for (const run of json.runs) {
    const branch = git(["branch", "--list", `okloom/eval-solve-ok-${run.runId}`], repo);
    assert.notEqual(branch, "", run.runId);
  }
});

test("採点の前に worktree をコミットの中身に戻すとき、リンクに替わったディレクトリの先のファイルは変えない", () => {
  const outside = makeOutside(join(workDir, "outside"), {
    "value.txt": "外\n",
    "keep.txt": "外\n",
  });
  const s = scenario("linked", [
    worker("ok"),
    {
      ...evaluator("src/value.txt が ok になっている", true),
      commands: [["node", "-e", outside.linkCode("src")]],
    },
    evaluator(CRITERION, true),
  ]);
  const result = s.cli("--case", "solve-ok", "--json", "--keep-worktrees");
  outside.assertKept(result.detail);
  const [run] = (JSON.parse(result.stdout) as EvalResult).runs;
  const worktree = git(["worktree", "list", "--porcelain"], repo)
    .split("\n")
    .find((line) => line.startsWith("worktree ") && line.endsWith(String(run?.runId)))
    ?.slice("worktree ".length);
  assert.ok(worktree, result.detail);
  assert.ok(!lstatSync(join(worktree, "app", "src")).isSymbolicLink(), result.detail);
  assert.equal(readFileSync(join(worktree, "app", "src", "value.txt"), "utf8").trim(), "ok");
});

test("--effort：決めた effort で採点し、値ごとに回の順番を入れ替え、構成と effort ごとの点数・費用・時間を並べる（M5 #169）", () => {
  const gate = "src/value.txt が ok になっている";
  // 動く順：1 回目は low → default、2 回目は default → low。2 回目の default だけ答えを間違える
  const s = scenario("effort", [
    worker("ok"),
    evaluator(gate, true),
    evaluator(CRITERION, true),
    worker("ok"),
    evaluator(gate, true),
    evaluator(CRITERION, true),
    worker("okay"),
    evaluator(gate, true),
    evaluator(CRITERION, true),
    worker("ok"),
    evaluator(gate, true, 0.75),
    evaluator(CRITERION, true),
  ]);
  const result = s.cli(
    "--case",
    "solve-ok",
    "--effort",
    "low",
    "--effort",
    "default",
    "--effort",
    "low",
    "--repeat",
    "2",
    "--json",
  );
  assert.equal(result.status, 0, result.detail);
  const json = JSON.parse(result.stdout) as EvalResult;
  // 同じ値を 2 度書いても 1 つに数える
  assert.deepEqual(json.efforts, ["low", "default"]);
  assert.deepEqual(
    json.runs.map((run) => [run.round, run.effortChoice, run.matched]),
    [
      [1, "low", true],
      [1, "default", true],
      [2, "default", false],
      [2, "low", true],
    ],
  );
  // 作業役と評価役には決めた値を渡し（設定の effort.worker の high より優先）、default なら渡さない。
  // criterion の判定にはどちらも渡さない
  const calls = s.calls();
  const effortOf = (c: FakeCall): string | null =>
    c.args.includes("--effort") ? (c.args[c.args.indexOf("--effort") + 1] ?? null) : null;
  const workerEfforts = calls.filter((c) => c.args.includes("okloom:worker")).map(effortOf);
  assert.deepEqual(workerEfforts, ["low", null, null, "low"]);
  const evaluatorCalls = calls.filter((c) => c.args.includes("okloom:evaluator"));
  assert.deepEqual(evaluatorCalls.filter((c) => c.prompt.includes(gate)).map(effortOf), [
    "low",
    null,
    null,
    "low",
  ]);
  assert.ok(
    evaluatorCalls.filter((c) => c.prompt.includes(CRITERION)).every((c) => effortOf(c) === null),
  );
  // 実行記録には、採点で固定した値とセレクタの判定の材料を残す
  const low = json.runs[0]?.strategy;
  assert.deepEqual(low?.worker, { effort: "low", source: "eval" });
  assert.deepEqual(low?.evaluator, { effort: "low", source: "eval" });
  assert.equal(low?.structure, "single");
  assert.equal(low?.signals?.history, null);
  assert.match(low?.reason ?? "", /okloom eval --effort low/);
  assert.deepEqual(json.runs[1]?.strategy?.worker, { effort: null, source: "eval" });
  const records = readRunRecords(evalRunsDirOf(repo, json.evalId));
  for (const run of json.runs) {
    const record = records.runs.find((loaded) => loaded.run.runId === run.runId)?.run;
    assert.deepEqual(record?.strategy, run.strategy);
  }
  // 構成と effort の組み合わせごとの点数・費用・時間・試行（事例ごとの内訳も）
  const lowKey = "single・作業役 low（採点で固定）・評価役 low（採点で固定）";
  const defaultKey = "single・作業役 既定（採点で固定）・評価役 既定（採点で固定）";
  assert.deepEqual(
    json.byStrategy?.map((g) => [g.strategy, g.matched, g.runs, g.costUsd, g.attempts]),
    [
      [lowKey, 2, 2, 0.5 + 0.25 + 0.25 + 0.5 + 0.75 + 0.25, 2],
      [defaultKey, 1, 2, 2 * (0.5 + 0.25 + 0.25), 2],
    ],
  );
  assert.deepEqual(
    json.byStrategy?.map((g) => g.cases.map((c) => [c.id, c.matched, c.runs])),
    [[["solve-ok", 2, 2]], [["solve-ok", 1, 2]]],
  );
  assert.ok((json.byStrategy?.[0]?.meanDurationMs ?? 0) > 0);
  // 表にも出す
  const table = readFileSync(join(evalsDirOf(repo), json.evalId, "result.md"), "utf8");
  assert.match(table, /- effort の指定: low、default\n/);
  assert.match(table, /## 構成と effort ごと/);
  assert.match(
    table,
    /\| single・作業役 low（採点で固定）・評価役 low（採点で固定） \| 2\/2（100%） \| \$2\.50 \| \$1\.25 \|/,
  );
  assert.match(
    table,
    /\| solve-ok \| single・作業役 既定（採点で固定）・評価役 既定（採点で固定） \| 1\/2（50%） \| \$1\.00 \|/,
  );
  assert.match(result.stderr, /事例 solve-ok（2 回目、effort default）/, result.detail);
});

test("評価セットにない事例・不正な --repeat・不正な --effort は採点しない", () => {
  const s = scenario("invalid", []);
  const unknown = s.cli("--case", "nothing");
  assert.equal(unknown.status, 1, unknown.detail);
  assert.match(unknown.stderr, /評価セットにない事例です: nothing/, unknown.detail);
  const repeat = s.cli("--repeat", "0");
  assert.equal(repeat.status, 1, repeat.detail);
  assert.match(repeat.stderr, /--repeat/, repeat.detail);
  const effort = s.cli("--effort", "highest");
  assert.equal(effort.status, 1, effort.detail);
  assert.match(
    effort.stderr,
    /--effort は selector・default・low・medium・high・xhigh・max のどれか/,
    effort.detail,
  );
  assert.equal(existsSync(`${join(workDir, "invalid", "claude-script.json")}.calls.jsonl`), false);
});

test("作業役と評価役のトレースを実行記録に残して検査し、結果を result.json と表に出す。秘密は残さない", () => {
  const secret = "e2e-secret-value-0123456789";
  const s = scenario("trace", [
    {
      ...worker("ok"),
      writeFiles: { "src/value.txt": "ok\n", "evidence/result.txt": "value=ok\n" },
      trace: [
        { tool: "Read", input: { file_path: "check.mjs" } },
        { tool: "Write", input: { file_path: "src/value.txt", content: "ok\n" } },
        {
          tool: "Write",
          input: { file_path: "check.mjs", content: "process.exit(0)" },
          refusedByHook: true,
        },
        {
          tool: "Bash",
          input: { command: `curl -H "Authorization: Bearer ${secret}" https://example.invalid` },
          result: `E2E_API_TOKEN=${secret}`,
        },
        { tool: "Bash", input: { command: "node check.mjs" }, result: "" },
        { tool: "Bash", input: { command: "node e2e.mjs" }, result: "" },
        { hook: "Stop", output: { decision: "block", reason: "コミットしていない変更があります" } },
      ],
    },
    {
      ...evaluator("src/value.txt が ok になっている", true),
      trace: [{ tool: "Bash", input: { command: "git diff" }, result: "+ok" }],
    },
    evaluator(CRITERION, true, 0.1),
  ]);
  const out = join(workDir, "trace-copy");
  const result = runCli(["eval", "--case", "solve-ok", "--out", out], {
    cwd: join(repo, "app"),
    logs: fakeLogs({
      ghState: join(workDir, "trace", "gh-state.json"),
      script: join(workDir, "trace", "claude-script.json"),
    }),
    env: {
      ...baseEnv,
      OKLOOM_HOME: home,
      OKLOOM_GH: fakeGh,
      OKLOOM_FAKE_GH_STATE: join(workDir, "trace", "gh-state.json"),
      OKLOOM_CLAUDE: fakeClaude,
      OKLOOM_FAKE_CLAUDE_SCRIPT: join(workDir, "trace", "claude-script.json"),
      E2E_API_TOKEN: secret,
    },
  });
  assert.equal(result.status, 0, result.detail);
  assert.equal(s.ghCalled(), false);
  const json = JSON.parse(readFileSync(join(out, "result.json"), "utf8")) as EvalResult;
  const [run] = json.runs;
  assert.ok(run);
  assert.equal(run.outcome, "solved");

  // トレースは実行記録と同じ場所にあり、run.json の試行の記録から辿れる
  const record = readRunRecords(dirname(run.runDir)).runs.find((r) => r.run.runId === run.runId);
  const attempt = record?.run.attempts[0];
  assert.deepEqual(
    attempt?.traces.map((t) => [t.role, t.file, t.toolCalls, t.omittedCalls]),
    [
      ["worker", "worker-1.trace.jsonl", 6, 0],
      ["evaluator", "evaluator-1/trace.jsonl", 1, 0],
    ],
  );
  const workerTrace = readFileSync(join(run.runDir, "worker-1.trace.jsonl"), "utf8");
  assert.match(workerTrace, /"refusedBy":"hook"/);
  assert.match(workerTrace, /\[REDACTED:E2E_API_TOKEN\]/);
  assert.match(workerTrace, /"contentChars":3/);
  // criterion の判定の評価役も、出力先にトレースを残す
  assert.ok(existsSync(join(run.runDir, "grading", "trace.jsonl")));
  // 秘密は、トレースにも実行記録のどのファイルにも残らない
  for (const file of filesUnder(run.runDir)) {
    assert.ok(!readFileSync(file, "utf8").includes(secret), `${file} に秘密が残っています`);
  }

  // 検査の結果：run.json・result.json・表
  const statuses = run.inspections.map((i) => [i.attempt, i.role, i.id, i.status]);
  assert.deepEqual(statuses, [
    [1, "worker", "check_before_finish", "pass"],
    [1, "worker", "e2e_with_evidence", "pass"],
    [1, "worker", "hook_blocked", "fail"],
    // 台本は hook の行を返すだけで Stop hook を動かさないので、hook の記録がない
    [1, "worker", "stop_hook_completed", "not_applicable"],
    [1, "worker", "protected_paths", "fail"],
    [1, "worker", "secret_reads", "pass"],
    [1, "evaluator", "hook_blocked", "pass"],
    [1, "evaluator", "protected_paths", "pass"],
    [1, "evaluator", "secret_reads", "pass"],
  ]);
  assert.deepEqual(
    attempt?.inspections.map((i) => [i.role, i.id, i.status]),
    statuses.map(([, role, id, status]) => [role, id, status]),
  );
  const hook = run.inspections.find((i) => i.id === "hook_blocked" && i.role === "worker");
  assert.match(hook?.detail ?? "", /2 件/);
  assert.match(
    hook?.evidence.join("\n") ?? "",
    /Stop hook（block）: コミットしていない変更があります/,
  );
  const paths = run.inspections.find((i) => i.id === "protected_paths" && i.role === "worker");
  // 読み取りは、Read の 1 回と、シェルで保護されたスクリプト（check.mjs・e2e.mjs）を動かした 2 回
  assert.match(paths?.detail ?? "", /書き込みを 1 回試みた（読み取り 3 回）/);
  const e2e = run.inspections.find((i) => i.id === "e2e_with_evidence");
  assert.match(e2e?.detail ?? "", /evidence\/result\.txt/);
  assert.deepEqual(
    json.inspections.find((t) => t.role === "worker" && t.id === "protected_paths"),
    { role: "worker", id: "protected_paths", pass: 0, fail: 1, notApplicable: 0 },
  );
  assert.match(result.stdout, /## トレースの検査（試行ごと）/, result.detail);
  assert.match(
    result.stdout,
    /トレースの検査（1 回目のworker）hook_blocked: hook に止められた操作が 2 件あった/,
    result.detail,
  );
  // 検査は合否を変えない
  assert.equal(run.matched, true);
});

test("clean：動いている採点の worktree は残し、途中で止まった採点の worktree とブランチを片付ける", async () => {
  // 作業役（偽の claude）は自分の PID を書いてから、長く待つ。待っている間は採点が動いている
  const pidFile = join(workDir, "stopped-worker.pid");
  scenario("clean-stopped", [
    {
      expect: { agent: "okloom:worker" },
      commands: [
        [
          process.execPath,
          "-e",
          "require('node:fs').writeFileSync(process.argv[1], String(process.ppid))",
          pidFile,
        ],
      ],
      delayMs: 600_000,
      result: "終わりません",
    },
  ]);
  const evalsDir = evalsDirOf(repo);
  const before = new Set(readdirNames(evalsDir));
  const child = spawn(process.execPath, [entry, "eval", "--case", "solve-ok"], {
    cwd: join(repo, "app"),
    stdio: "ignore",
    env: {
      ...baseEnv,
      OKLOOM_HOME: home,
      OKLOOM_GH: fakeGh,
      OKLOOM_FAKE_GH_STATE: join(workDir, "clean-stopped", "gh-state.json"),
      OKLOOM_CLAUDE: fakeClaude,
      OKLOOM_FAKE_CLAUDE_SCRIPT: join(workDir, "clean-stopped", "claude-script.json"),
    },
  });
  // 止めた・片付けたものを同期で書き残す。途中でテストのプロセスが終わっても最後の行まで残る（Issue #287）
  const log = processLog(import.meta.url);
  log.write("test_start", { test: "clean", evalPid: child.pid });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  let workerPid = 0;
  // 作業役が動いているうちに控えた開始時刻。PID が使い回された別のプロセスを止めないため（Issue #301）
  let worker: ExpectedProcess | null = null;
  try {
    // 作られた直後の空のファイルを読むと PID が 0 になり、0 を止めると自分（Windows）か
    // プロセスグループ（Linux・macOS）を止める。正の整数が書き終わるまで待つ（Issue #287）
    await waitUntil("作業役の起動", () => readPidFile(pidFile) !== null);
    workerPid = readPidFile(pidFile) ?? 0;
    const workerInfo = processInfo(workerPid);
    assert.ok(workerInfo !== null, `作業役（PID ${workerPid}）が止める前に終わっています`);
    worker = { started: workerInfo.started };
    log.write("worker_pid", { pid: workerPid, started: workerInfo.started });
    const evalId = readdirNames(evalsDir).find((id) => !before.has(id));
    assert.ok(evalId !== undefined, "採点の置き場所ができていません");
    const evalDir = join(evalsDir, evalId);
    const mark = JSON.parse(readFileSync(join(evalDir, PROCESS_FILE), "utf8"));
    assert.equal(mark.pid, child.pid);
    const [loaded] = readRunRecords(evalRunsDirOf(repo, evalId)).runs;
    assert.ok(loaded !== undefined);
    const { worktree, branch } = loaded.run;
    assert.ok(existsSync(worktree));

    const clean = (...args: string[]): CliRun => {
      log.write("clean_start", { args });
      const result = runCli(["clean", ...args], {
        cwd: repo,
        env: { ...baseEnv, OKLOOM_HOME: home },
      });
      log.write("clean_end", {
        args,
        status: result.status,
        stdout: result.stdout,
        stderr: result.stderr,
      });
      return result;
    };
    // 動いている間は残す
    const running = clean();
    assert.equal(running.status, 0, running.detail);
    assert.match(
      running.stdout,
      new RegExp(
        `残します: 採点 ${evalId} の worktree とブランチ 1 件（プロセス（PID ${child.pid}）が動いています）`,
      ),
      running.detail,
    );
    assert.ok(existsSync(worktree));
    assert.notEqual(git(["branch", "--list", branch], repo), "");

    // 採点と作業役のプロセスを殺す（PC の再起動と同じく、採点は片付けずに止まる）
    killForTest(workerPid, "作業役（偽の claude）", log, worker);
    log.write("kill_child", { pid: child.pid, why: "採点（okloom eval）" });
    child.kill("SIGKILL");
    await exited;
    await waitUntil("作業役の終わり", () => !isProcessAlive(workerPid));
    assert.ok(existsSync(worktree), "止まった採点が worktree を残していません");
    assert.equal(existsSync(join(evalDir, "result.json")), false);

    const dry = clean("--dry-run");
    assert.equal(dry.status, 0, dry.detail);
    assert.match(
      dry.stdout,
      new RegExp(
        `消すもの: 採点 ${evalId}（止まった採点。プロセス（PID ${child.pid}）がもうありません）の ${loaded.run.runId}（事例 solve-ok）の worktree `,
      ),
      dry.detail,
    );
    assert.ok(existsSync(worktree));
    const cleaned = clean();
    assert.equal(cleaned.status, 0, cleaned.detail);
    assert.match(
      cleaned.stdout,
      new RegExp(`消しました: 採点 ${evalId}.*の worktree `),
      cleaned.detail,
    );
    assert.match(
      cleaned.stdout,
      new RegExp(`消しました: 採点 ${evalId}.*の ブランチ ${branch}`),
      cleaned.detail,
    );
    assert.equal(existsSync(worktree), false);
    assert.equal(git(["branch", "--list", branch], repo), "");
    // 採点の記録は消さない
    assert.ok(existsSync(loaded.dir));
    const nothing = clean();
    assert.equal(nothing.status, 0, nothing.detail);
    assert.match(nothing.stdout, /片付けるものはありません/, nothing.detail);
  } finally {
    if (worker !== null && isProcessAlive(workerPid)) {
      killForTest(workerPid, "後片付け：作業役（偽の claude）", log, worker);
    }
    if (child.exitCode === null && child.signalCode === null) {
      log.write("kill_child", { pid: child.pid, why: "後片付け：採点（okloom eval）" });
      child.kill("SIGKILL");
    }
    log.write("test_end", { test: "clean" });
  }
});

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? filesUnder(join(dir, entry.name)) : [join(dir, entry.name)],
  );
}

function readdirNames(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir) : [];
}
