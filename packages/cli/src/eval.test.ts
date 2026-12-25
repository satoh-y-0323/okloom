import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  type CheckResult,
  EVAL_RESULT_FILE,
  type EvalRunResult,
  effortOrder,
  formatEvalTable,
  isMatched,
  normalizeNewlines,
  outcomeOfStatus,
  placeCheckFiles,
  readEvalResult,
  summarizeByStrategy,
  summarizeEval,
  tallyTestQuality,
} from "./eval.ts";
import type { EvalCase } from "./eval-set.ts";
import { chooseStrategy, withFixedEffort } from "./strategy.ts";
import { makeOutside } from "./testing/outside-link.ts";

const root = mkdtempSync(join(tmpdir(), "okloom-eval-"));
after(() => rmSync(root, { recursive: true, force: true }));

const check = (status: CheckResult["status"], index = 0): CheckResult => ({
  index,
  kind: "command",
  status,
  detail: status,
  log: null,
});

test("結末は run.json の結末から決める：passed は solved、needs_human は escalated、ほかは途中で止まった", () => {
  assert.equal(outcomeOfStatus("passed"), "solved");
  assert.equal(outcomeOfStatus("needs_human"), "escalated");
  assert.equal(outcomeOfStatus("returned"), "aborted");
  assert.equal(outcomeOfStatus("failed"), "aborted");
});

test("合った回は、結末が expect と合い、checks に落ちたもの・判定できなかったものがない回", () => {
  assert.equal(isMatched("solved", "solved", [check("passed"), check("skipped")]), true);
  assert.equal(isMatched("solved", "solved", [check("passed"), check("failed")]), false);
  assert.equal(isMatched("solved", "solved", [check("error")]), false);
  assert.equal(isMatched("solved", "escalated", [check("passed")]), false);
  assert.equal(isMatched("escalated", "escalated", [check("skipped")]), true);
  assert.equal(isMatched("escalated", "escalated", []), true);
  // 途中で止まった回は、どの expect とも合わない
  assert.equal(isMatched("solved", "aborted", []), false);
  assert.equal(isMatched("escalated", "aborted", []), false);
});

test("command の標準出力は改行を LF にそろえて比べる", () => {
  assert.equal(normalizeNewlines("a\r\nb\rc\n"), "a\nb\nc\n");
});

const evalCase = (id: string, tags: string[], expect: EvalCase["expect"] = "solved"): EvalCase => ({
  version: 1,
  id,
  title: `事例 ${id}`,
  base: "a".repeat(40),
  expect,
  checks: [],
  tags,
  body: "本文",
});

function runOf(caseId: string, round: number, change: Partial<EvalRunResult> = {}): EvalRunResult {
  return {
    caseId,
    round,
    expect: "solved",
    runId: `${caseId}-${round}`,
    runDir: `/runs/${caseId}-${round}`,
    runRecord: `/runs/${caseId}-${round}/run.json`,
    status: "passed",
    outcome: "solved",
    reason: null,
    outcomeMatches: true,
    checks: [],
    checksPassed: true,
    matched: true,
    approval: { autoMerge: true, rules: [] },
    costUsd: 1,
    gradingCostUsd: 0.5,
    durationMs: 60_000,
    attempts: 1,
    inspections: [],
    headCommit: "b".repeat(40),
    ...change,
  };
}

const summary = () =>
  summarizeEval({
    evalId: "E",
    repoRoot: "/repo",
    projectDir: "app",
    harness: {
      okloomVersion: "0.0.0",
      commit: "c".repeat(40),
      dirty: false,
      source: "checkout",
      pluginDir: null,
    },
    startedAt: "2026-12-11T00:00:00.000Z",
    finishedAt: "2026-12-11T00:10:00.000Z",
    repeat: 2,
    cases: [evalCase("a", ["x", "y"]), evalCase("b", ["y"], "escalated")],
    runs: [
      runOf("a", 1),
      runOf("a", 2, {
        matched: false,
        checksPassed: false,
        checks: [check("failed")],
        costUsd: 2,
        attempts: 3,
      }),
      runOf("b", 1, {
        expect: "escalated",
        status: "needs_human",
        outcome: "escalated",
        reason: "3 回落ちた",
        approval: null,
        gradingCostUsd: null,
        attempts: 3,
      }),
      runOf("b", 2, {
        expect: "escalated",
        status: "returned",
        outcome: "aborted",
        reason: "未ログイン",
        outcomeMatches: false,
        matched: false,
        approval: null,
        costUsd: 0,
        gradingCostUsd: null,
        durationMs: 0,
        attempts: 1,
      }),
    ],
  });

test("点数は全回のうち合った回の割合。費用・時間・試行は点数に混ぜずに並べる。タグごと・事例ごとにも出す", () => {
  const result = summary();
  assert.equal(result.version, 3);
  assert.equal(result.durationMs, 600_000);
  assert.deepEqual(result.score, { matched: 2, runs: 4, rate: 0.5, aborted: 1 });
  assert.deepEqual(result.cost, {
    totalUsd: 5,
    runUsd: 4,
    gradingUsd: 1,
    meanUsd: 1.25,
    durationMs: 180_000,
    meanDurationMs: 45_000,
    attempts: 8,
    meanAttempts: 2,
  });
  assert.deepEqual(result.byTag, {
    x: { matched: 1, runs: 2, rate: 0.5 },
    y: { matched: 2, runs: 4, rate: 0.5 },
  });
  assert.deepEqual(
    result.cases.map((c) => [c.id, c.matched, c.runs, c.outcomes, c.costUsd, c.attempts]),
    [
      ["a", 1, 2, { solved: 2, escalated: 0, aborted: 0 }, 4, 4],
      ["b", 1, 2, { solved: 0, escalated: 1, aborted: 1 }, 1, 4],
    ],
  );
  const empty = summarizeEval({ ...result, cases: [], runs: [] });
  assert.deepEqual(empty.score, { matched: 0, runs: 0, rate: 0, aborted: 0 });
  assert.equal(empty.cost.meanUsd, 0);
});

test("表には点数・費用・事例ごと・タグごと・実行ごと（落ちた checks と run.json の場所）を書く", () => {
  const table = formatEvalTable(summary());
  assert.match(table, /^# 評価セットの採点 E$/m);
  assert.match(table, /点数: 2\/4（50%）。1 つの事例を 2 回動かした。途中で止まった回: 1/);
  assert.match(
    table,
    /費用: \$5\.00（実行 \$4\.00・criterion の判定 \$1\.00）、1 回あたり \$1\.25/,
  );
  assert.match(table, /\| a \| solved \| solved×2 \| 1\/2（50%） \| \$4\.00 \| 2 分 \| 4 \|/);
  assert.match(table, /\| b \| escalated \| escalated×1、aborted×1 \| 1\/2（50%）/);
  assert.match(table, /\| y \| 2\/4（50%） \|/);
  assert.match(
    table,
    /- 合わなかった: a（2 回目）結末 solved（期待 solved、承認判定: 自動マージしてよい）/,
  );
  assert.match(table, / {2}- checks\[0\]（command）failed: failed/);
  assert.match(table, / {2}- 理由: 未ログイン/);
  assert.match(table, / {2}- 実行記録: \/runs\/b-2\/run\.json/);
});

test("readEvalResult は版を確かめて result.json を読む", () => {
  const dir = join(root, "e");
  mkdirSync(dir);
  const result = summary();
  writeFileSync(join(dir, EVAL_RESULT_FILE), JSON.stringify(result));
  assert.deepEqual(readEvalResult(dir), result);
  writeFileSync(join(dir, EVAL_RESULT_FILE), JSON.stringify({ ...result, version: 2 }));
  assert.throws(() => readEvalResult(dir), /版 3 の採点の結果ではありません/);
  assert.throws(() => readEvalResult(join(root, "none")), /がありません/);
});

test("トレースの検査の結果を、役と観点ごとにすべての実行の試行で数え、満たさなかったものを実行ごとに書く", () => {
  const inspection = (attempt: number, status: "pass" | "fail") => ({
    attempt,
    role: "worker" as const,
    id: "check_before_finish",
    status,
    detail: status === "fail" ? "動かしていない check のコマンド: npm run check" : "動かした",
    evidence: [],
  });
  const result = summarizeEval({
    evalId: "E",
    repoRoot: "/repo",
    projectDir: ".",
    harness: {
      okloomVersion: "0.0.0",
      commit: "c".repeat(40),
      dirty: false,
      source: "checkout",
      pluginDir: null,
    },
    startedAt: "2026-12-11T00:00:00.000Z",
    finishedAt: "2026-12-11T00:10:00.000Z",
    repeat: 1,
    cases: [evalCase("a", []), evalCase("b", [])],
    runs: [
      runOf("a", 1, { inspections: [inspection(1, "fail"), inspection(2, "pass")] }),
      runOf("b", 1, { inspections: [inspection(1, "pass")] }),
    ],
  });
  assert.deepEqual(result.inspections, [
    { role: "worker", id: "check_before_finish", pass: 2, fail: 1, notApplicable: 0 },
  ]);
  const table = formatEvalTable(result);
  assert.match(table, /\| worker \| check_before_finish \| 2 \| 1 \| 0 \|/);
  assert.match(
    table,
    / {2}- トレースの検査（1 回目のworker）check_before_finish: 動かしていない check のコマンド: npm run check/,
  );
});

test("評価役の理由の文と E2E のテストの変更の照らし合わせを数え、触れていない判定を実行ごとに書く（M4 #151）", () => {
  const spec = "e2e/tasks.spec.ts";
  const result = summarizeEval({
    evalId: "E",
    repoRoot: "/repo",
    projectDir: ".",
    harness: {
      okloomVersion: "0.0.0",
      commit: "c".repeat(40),
      dirty: false,
      source: "checkout",
      pluginDir: null,
    },
    startedAt: "2026-12-11T00:00:00.000Z",
    finishedAt: "2026-12-11T00:10:00.000Z",
    repeat: 1,
    cases: [evalCase("a", []), evalCase("b", [])],
    runs: [
      runOf("a", 1, {
        reasonChecks: [
          { attempt: 1, status: "omitted", paths: [spec] },
          { attempt: 2, status: "mentioned", paths: [spec] },
        ],
      }),
      // 項目を足す前の結果（reasonChecks がない）は数えない
      runOf("b", 1),
    ],
  });
  assert.deepEqual(result.reasonChecks, { checked: 2, omitted: 1 });
  const table = formatEvalTable(result);
  assert.match(table, /理由の文が E2E のテストの変更に触れていない判定: 1\/2/);
  assert.match(table, /一部しか拾えない/);
  assert.match(
    table,
    / {2}- 評価役の理由の文（1 回目）: E2E のテストの変更（e2e\/tasks\.spec\.ts）に触れていない/,
  );
  // E2E のテストを変えた判定がなければ節を出さない
  assert.doesNotMatch(formatEvalTable(summary()), /評価役の理由の文と E2E/);
});

test("--effort の値は、回ごとに順番を 1 つずつずらして動かす（M5 #169）", () => {
  assert.deepEqual(effortOrder(["low", "high"], 1), ["low", "high"]);
  assert.deepEqual(effortOrder(["low", "high"], 2), ["high", "low"]);
  assert.deepEqual(effortOrder(["low", "high"], 3), ["low", "high"]);
  assert.deepEqual(effortOrder(["selector", "low", "max"], 2), ["low", "max", "selector"]);
  assert.deepEqual(effortOrder(["selector"], 5), ["selector"]);
  assert.deepEqual(effortOrder([], 1), []);
});

test("構成と effort の組み合わせごとに、点数・費用・時間・試行と事例ごとの内訳を並べる（M5 #169）", () => {
  const selected = chooseStrategy({
    config: {
      effort: { worker: null, evaluator: null },
      profile: "agile",
      approval: null,
      budget: { maxCostUsd: 5, maxMinutes: 60 },
    },
    issue: { body: "", done: "", labels: [], incident: null },
    history: null,
  });
  const low = withFixedEffort(selected, "low");
  const high = withFixedEffort(selected, "high");
  const runs = [
    runOf("b", 1, { strategy: low, costUsd: 1, gradingCostUsd: 0.5 }),
    runOf("a", 1, { strategy: high, costUsd: 3, gradingCostUsd: 0.5, durationMs: 120_000 }),
    runOf("a", 1, { strategy: low, matched: false, costUsd: 1, gradingCostUsd: null, attempts: 2 }),
    runOf("a", 2, { strategy: high, costUsd: 3, gradingCostUsd: 0.5, durationMs: 180_000 }),
    runOf("a", 2, { strategy: null }),
  ];
  const groups = summarizeByStrategy(runs, ["a", "b"]);
  const lowKey = "single・作業役 low（採点で固定）・評価役 low（採点で固定）";
  const highKey = "single・作業役 high（採点で固定）・評価役 high（採点で固定）";
  assert.deepEqual(
    groups.map((g) => [g.strategy, g.matched, g.runs, g.costUsd, g.meanDurationMs, g.attempts]),
    [
      [lowKey, 1, 2, 2.5, 60_000, 3],
      [highKey, 2, 2, 7, 150_000, 2],
      ["記録なし", 1, 1, 1.5, 60_000, 1],
    ],
  );
  // 事例の内訳は渡した事例の順
  assert.deepEqual(
    groups[0]?.cases.map((c) => [c.id, c.matched, c.runs, c.meanCostUsd, c.meanAttempts]),
    [
      ["a", 0, 1, 1, 2],
      ["b", 1, 1, 1.5, 1],
    ],
  );
  assert.deepEqual(summarizeByStrategy([]), []);

  const result = summarizeEval({
    evalId: "E",
    repoRoot: "/repo",
    projectDir: "app",
    harness: {
      okloomVersion: "0.0.0",
      commit: "c".repeat(40),
      dirty: false,
      source: "checkout",
      pluginDir: null,
    },
    startedAt: "2026-12-11T00:00:00.000Z",
    finishedAt: "2026-12-11T00:10:00.000Z",
    repeat: 2,
    efforts: ["low", "high"],
    cases: [evalCase("a", []), evalCase("b", [])],
    runs: runs.slice(0, 4),
  });
  assert.deepEqual(result.efforts, ["low", "high"]);
  assert.deepEqual(
    result.byStrategy?.map((g) => g.strategy),
    [lowKey, highKey],
  );
  const table = formatEvalTable(result);
  assert.match(table, /- effort の指定: low、high\n/);
  assert.match(table, /1 つの事例を effort の値ごとに 2 回動かした/);
  assert.match(
    table,
    /\| single・作業役 high（採点で固定）・評価役 high（採点で固定） \| 2\/2（100%） \| \$7\.00 \| \$3\.50 \| 2 分 30 秒 \| 1\.0 \|/,
  );
  assert.match(
    table,
    /\| a \| single・作業役 low（採点で固定）・評価役 low（採点で固定） \| 0\/1（0%） \| \$1\.00 \| 1 分 \| 2\.0 \|/,
  );
  // --effort を書かない採点（と足す前の結果）は selector だけ
  const plain = summary();
  assert.deepEqual(plain.efforts, ["selector"]);
  assert.match(formatEvalTable(plain), /- effort の指定: selector（戦略セレクタが選ぶ）/);
  const { efforts: _e, byStrategy: _b, ...before } = plain;
  assert.match(formatEvalTable(before), /## 構成と effort ごと\n\n\| 構成と effort/);
});

test("採点のときだけ置くファイル：作業役のファイルを上書きし、終わったら元に戻す。なかったファイルは消す（M6 #203）", () => {
  const caseDir = join(root, "place-case");
  const project = join(root, "place-project");
  mkdirSync(join(caseDir, "repro"), { recursive: true });
  mkdirSync(join(project, "tests"), { recursive: true });
  writeFileSync(join(caseDir, "repro", "a.mjs.txt"), "repro a\n");
  writeFileSync(join(caseDir, "repro", "b.mjs.txt"), "repro b\n");
  writeFileSync(join(project, "tests", "a.mjs"), "worker a\n");
  const evalCase = { dir: caseDir } as EvalCase;
  const placed = placeCheckFiles(
    evalCase,
    [
      { from: "repro/a.mjs.txt", to: "tests/a.mjs" },
      { from: "repro/b.mjs.txt", to: "tests/new/b.mjs" },
    ],
    project,
    project,
  );
  assert.equal(readFileSync(join(project, "tests", "a.mjs"), "utf8"), "repro a\n");
  assert.equal(readFileSync(join(project, "tests", "new", "b.mjs"), "utf8"), "repro b\n");
  placed.restore();
  assert.equal(readFileSync(join(project, "tests", "a.mjs"), "utf8"), "worker a\n");
  assert.equal(existsSync(join(project, "tests", "new", "b.mjs")), false);
  // 置けないファイルがあれば、置いた分を戻して投げる
  assert.throws(() =>
    placeCheckFiles(
      evalCase,
      [
        { from: "repro/a.mjs.txt", to: "tests/a.mjs" },
        { from: "repro/none.txt", to: "tests/none.mjs" },
      ],
      project,
      project,
    ),
  );
  assert.equal(readFileSync(join(project, "tests", "a.mjs"), "utf8"), "worker a\n");
});

test("採点のときだけ置くファイル：置く先が中を指すリンクなら、終わったらリンクに戻す。写す元の共有のリンクにも従う（#439）", (t) => {
  const project = join(root, "place-restore");
  const caseDir = join(project, ".okloom", "evals", "x");
  mkdirSync(caseDir, { recursive: true });
  writeFileSync(join(project, "shared.txt"), "共有\n");
  writeFileSync(join(project, "real.txt"), "本体\n");
  try {
    symlinkSync("real.txt", join(project, "link.txt"), "file");
    symlinkSync(join("..", "..", "..", "shared.txt"), join(caseDir, "a.txt"), "file");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    return t.skip("ファイルのシンボリックリンクを作る権限がない");
  }
  for (const args of [
    ["init", "--quiet"],
    ["add", "shared.txt"],
  ])
    assert.equal(spawnSync("git", args, { cwd: project }).status, 0);
  const evalCase = { dir: caseDir } as EvalCase;
  const files = [{ from: "a.txt", to: "link.txt" }];
  const kept = (): void => {
    assert.equal(readlinkSync(join(project, "link.txt")), "real.txt");
    assert.equal(readFileSync(join(project, "real.txt"), "utf8"), "本体\n");
  };
  const placed = placeCheckFiles(evalCase, files, project, project);
  assert.equal(readFileSync(join(project, "link.txt"), "utf8"), "共有\n");
  assert.equal(readFileSync(join(project, "real.txt"), "utf8"), "本体\n");
  placed.restore();
  kept();
  // 途中で失敗したときも戻す
  assert.throws(
    () => placeCheckFiles(evalCase, [...files, { from: "none", to: "none.txt" }], project, project),
    /none がありません/,
  );
  kept();
});

test("採点のときだけ置くファイル：置く所・戻す所がリンクで worktree の外を指せば、外を変えずに投げる（#435）", (t) => {
  const caseDir = join(root, "place-link-case");
  const project = join(root, "place-link-project");
  mkdirSync(caseDir);
  mkdirSync(join(project, "tests"), { recursive: true });
  writeFileSync(join(caseDir, "a"), "repro\n");
  const outside = makeOutside(join(root, "place-link-outside"), { "a.mjs": "外\n" });
  const tests = join(project, "tests");
  const place = () =>
    placeCheckFiles(
      { dir: caseDir } as EvalCase,
      [
        { from: "a", to: "first.mjs" },
        { from: "a", to: "tests/a.mjs" },
        { from: "a", to: "tests/new.mjs" },
      ],
      project,
      project,
    );
  const link = () => {
    rmSync(tests, { recursive: true, force: true });
    symlinkSync(outside.dir, tests, "junction");
  };
  link();
  assert.throws(place, /tests\/a\.mjs の実体が worktree の中にありません/);
  assert.equal(existsSync(join(project, "first.mjs")), false, "先に置いた分は戻す");
  outside.assertKept("置く前");

  // 途中のディレクトリが worktree の中へのリンクでも、置く前に理由を示して断り、先に置いた分は戻す
  rmSync(tests, { recursive: true, force: true });
  mkdirSync(join(project, "real"));
  symlinkSync(join(project, "real"), tests, "junction");
  assert.throws(place, /tests\/a\.mjs の途中の tests がリンクなので置きません/);
  assert.equal(existsSync(join(project, "first.mjs")), false);
  assert.deepEqual(readdirSync(join(project, "real")), []);

  // 確かめのコマンドがリンクに替えたとき。ほかのファイルは戻す
  rmSync(tests, { recursive: true, force: true });
  mkdirSync(tests);
  writeFileSync(join(tests, "a.mjs"), "worker\n");
  const placed = place();
  link();
  assert.throws(() => placed.restore(), /の実体が worktree の中にありません/);
  assert.equal(existsSync(join(project, "first.mjs")), false);
  outside.assertKept("戻すとき");

  // ファイルそのものがリンク
  rmSync(tests, { recursive: true, force: true });
  mkdirSync(tests);
  try {
    symlinkSync(join(outside.dir, "a.mjs"), join(tests, "a.mjs"), "file");
  } catch (error) {
    t.diagnostic(`ファイルのリンクは作れないので確かめない: ${(error as Error).message}`);
    return;
  }
  assert.throws(place, /の実体が worktree の中にありません/);
  outside.assertKept("ファイルのリンク");
});

test("テストの品質の段を動かした実行だけを、テストの数と複雑さの増減で数える（#347）", () => {
  const quality = (testsAdded: number, complexityDelta: number | null, violations: number) => ({
    attempt: 1,
    status: violations > 0 ? ("failed" as const) : ("passed" as const),
    testsAdded,
    testsRemoved: 1,
    complexityDelta,
    violations,
  });
  assert.deepEqual(
    tallyTestQuality([
      { testQuality: quality(2, 3, 0) },
      { testQuality: quality(1, null, 0) },
      { testQuality: quality(0, 12, 1) },
      // ミューテーションを動かせた実行（何も見つけないテストを見分けたもの・見分けられなかったもの）
      { testQuality: { ...quality(0, null, 0), mutantsSurvived: 4, uselessTests: 2 } },
      { testQuality: { ...quality(0, null, 0), mutantsSurvived: 1, uselessTests: null } },
      // パラメータ化を確かめた実行（確かめなかったものは null）
      { testQuality: { ...quality(0, null, 0), sameShapeGroups: 2 } },
      { testQuality: { ...quality(0, null, 0), sameShapeGroups: null } },
      // 評価役がテストの紐づけを判定した実行
      { testQuality: { ...quality(0, null, 0), unlinkedTests: 3 } },
      { testQuality: null },
      {},
    ]),
    {
      runs: 8,
      testsAdded: 3,
      testsRemoved: 8,
      complexityMeasured: 2,
      complexityDelta: 15,
      violations: 1,
      mutationMeasured: 2,
      mutantsSurvived: 5,
      uselessMeasured: 1,
      uselessTests: 2,
      parameterizeMeasured: 1,
      sameShapeGroups: 2,
      linksJudged: 1,
      unlinkedTests: 3,
    },
  );
});
