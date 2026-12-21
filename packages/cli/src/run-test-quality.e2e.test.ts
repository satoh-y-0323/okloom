/**
 * `okloom run` のテストの品質の硬いルールの段（#347）。①② の後・③ の前に、作業役の差分の複雑さとテストの数を
 * 決定論で測る。複雑さの道具は偽の lizard（testing/fake-lizard.ts）を設定の `testQuality.complexityCommand` で渡す。
 * ミューテーションの道具は偽の道具（testing/fake-mutation.ts）を、scripts/test-env.ts が環境変数
 * OKLOOM_MUTATION_COMMAND で渡す。偽の道具の振る舞いは、作業役がコミットする台本 okloom-fake-mutation.json で決める。
 * 共通の準備は testing/run-e2e-fixture.ts にある。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readRunRecords, runsDirOf } from "./records.ts";
import { TEST_QUALITY_RESULT_FILE, type TestQualityResult } from "./test-quality.ts";
import type { FakeRun } from "./testing/fake-claude.ts";
import { evaluator, issueOf, runDirOf, scenario, user } from "./testing/run-e2e-fixture.ts";
import { parseVerificationTrailers } from "./verification.ts";

/** 分岐が branches 個ある関数 1 つのコード。偽の lizard の CCN は 1 ＋ 分岐の数 */
function code(branches: number): string {
  const lines = ["export function classify(n) {"];
  for (let i = 0; i < branches; i += 1) lines.push(`  if (n === ${i}) return ${i};`);
  lines.push("  return -1;", "}", "");
  return lines.join("\n");
}

/** 作業役の 1 回分：value を ok にし、分岐が branches 個の関数を src/classify.js に書いてコミットする */
function qualityWorker(branches: number, promptIncludes: readonly string[] = []): FakeRun {
  return {
    expect: { agent: "okloom:worker", allowedTools: "Bash,WebFetch,WebSearch", promptIncludes },
    writeFiles: { "src/value.txt": "ok\n", "src/classify.js": code(branches) },
    commands: [
      ["git", "add", "-A"],
      ["git", "commit", "--quiet", "-m", `分岐 ${branches} 個の classify を足す`],
    ],
    result: "classify を足してコミットしました",
    costUsd: 0.5,
  };
}

function loadRun(stdout: string) {
  const runDir = runDirOf(stdout);
  const runId = runDir.split(/[\\/]/).at(-1) ?? "";
  const loaded = readRunRecords(runsDirOf(user), [runId]);
  assert.deepEqual(loaded.skipped, []);
  const [record] = loaded.runs;
  assert.ok(record);
  return { runDir, run: record.run };
}

test("enforce：関数の複雑さが上限を超えたら評価役の前に作業役にやり直させ、直した回の結果を PR と実行記録に残す", () => {
  const s = scenario(
    "test-quality-enforce",
    [issueOf(90, "value を ok にする（テストの品質）", ["okloom", "example:test-quality"])],
    [
      // CCN 17：上限 15 を超える
      qualityWorker(16),
      // やり直し：理由（超えた関数）を受け取り、CCN 3 にする
      qualityWorker(2, ["テストの品質の硬いルール", "classify"]),
      {
        ...evaluator(true),
        expect: {
          agent: "okloom:evaluator",
          promptIncludes: ["## テストの品質", "src/value.txt が ok になっている"],
        },
      },
    ],
    {},
    "test-quality",
  );
  const result = s.run("--no-merge");
  assert.equal(result.status, 0, result.detail);
  // 作業役 2 回と評価役 1 回。1 回目は評価役を起動しない
  assert.deepEqual(
    s.calls().map((c) => c.args[c.args.indexOf("--agent") + 1]),
    ["okloom:worker", "okloom:worker", "okloom:evaluator"],
    result.detail,
  );
  assert.match(
    result.stdout,
    /1 回目：テストの品質（enforce）：テスト \+0 \/ -0、複雑さ 0 → 17（\+17）・閾値を超えた関数 1 個/,
    result.detail,
  );
  assert.match(
    result.stdout,
    /2 回目：テストの品質（enforce）：テスト \+0 \/ -0、複雑さ 0 → 3（\+3）・閾値を超えた関数 0 個/,
    result.detail,
  );

  const { runDir, run } = loadRun(result.stdout);
  assert.equal(run.status, "pr_created");
  assert.equal(run.modes?.testQuality, "enforce");
  const [first, second] = run.attempts;
  assert.ok(first && second);
  assert.equal(first.outcome, "test_quality_failed");
  assert.equal(first.evaluator, null);
  assert.match(first.feedback ?? "", /src\/classify\.js:1 classify/);
  assert.equal(first.testQuality?.status, "failed");
  assert.equal(first.testQuality?.complexityStatus, "measured");
  assert.equal(first.testQuality?.violations, 1);
  assert.equal(second.outcome, "passed");
  assert.equal(second.testQuality?.status, "passed");
  assert.equal(second.testQuality?.complexityDelta, 3);
  // 回ごとの結果のファイル
  const saved = JSON.parse(
    readFileSync(join(runDir, "test-quality-2", TEST_QUALITY_RESULT_FILE), "utf8"),
  ) as TestQualityResult;
  assert.equal(saved.status, "passed");
  assert.equal(saved.complexity.tools[0]?.id, "config");
  assert.ok(existsSync(join(runDir, "test-quality-1", TEST_QUALITY_RESULT_FILE)));

  const [pr] = s.state().pullRequests ?? [];
  assert.ok(pr, result.detail);
  assert.match(pr.body, /### テストの品質（硬いルール）/);
  assert.match(pr.body, /モード：enforce。結果：閾値の中/);
  assert.equal(parseVerificationTrailers(pr.body)?.modes.testQuality, "enforce");
});

test("observe：上限を超えても止めずに評価役に進み、超えたことを記録する。observe は検証を緩めたことに数えない", () => {
  const s = scenario(
    "test-quality-observe",
    [
      issueOf(91, "value を ok にする（テストの品質 observe）", [
        "okloom",
        "example:test-quality-observe",
      ]),
    ],
    [qualityWorker(16), evaluator(true)],
    {},
    "test-quality-observe",
  );
  const result = s.run("--no-merge");
  assert.equal(result.status, 0, result.detail);
  assert.equal(s.calls().length, 2, result.detail);
  assert.match(
    result.stdout,
    /1 回目：テストの品質（observe）：.*閾値を超えた関数 1 個/,
    result.detail,
  );
  assert.doesNotMatch(result.stdout, /verification_relaxed/, result.detail);

  const { run } = loadRun(result.stdout);
  const [attempt] = run.attempts;
  assert.ok(attempt);
  assert.equal(attempt.outcome, "passed");
  assert.equal(attempt.testQuality?.status, "failed");
  assert.ok(
    attempt.observed.some((o) => o.target === "testQuality" && o.kind === "complexity_exceeded"),
    JSON.stringify(attempt.observed),
  );
  const [pr] = s.state().pullRequests ?? [];
  assert.ok(pr, result.detail);
  assert.match(pr.body, /モード：observe。結果：閾値を超えた/);
});

test("enforce で道具がなく確かめられなければ、評価役に合格しても自動マージせず test_quality_unverified で人に回す", () => {
  const s = scenario(
    "test-quality-unavailable",
    [
      issueOf(92, "value を ok にする（テストの品質の道具なし）", [
        "okloom",
        "example:test-quality-unavailable",
      ]),
    ],
    [qualityWorker(2), evaluator(true)],
    {},
    "test-quality-unavailable",
  );
  const result = s.run("--no-merge");
  assert.equal(result.status, 0, result.detail);
  assert.match(
    result.stdout,
    /1 回目：テストの品質（enforce）：.*確かめられませんでした/,
    result.detail,
  );
  assert.match(result.stdout, /承認判定：人に回す（test_quality_unverified）/, result.detail);

  const { run } = loadRun(result.stdout);
  const [attempt] = run.attempts;
  assert.ok(attempt);
  assert.equal(attempt.outcome, "passed");
  assert.equal(attempt.testQuality?.status, "unverified");
  assert.equal(attempt.testQuality?.complexityStatus, "unavailable");
  const [pr] = s.state().pullRequests ?? [];
  assert.ok(pr, result.detail);
  assert.ok(pr.labels?.includes("okloom:needs-review"), JSON.stringify(pr.labels));
  assert.match(pr.body, /結果：確かめられなかった/);
});

/** 作業役の 1 回分：classify と、そのテストのファイル tests/classify.test.js と、偽のミューテーションの道具の台本をコミットする */
function mutationWorker(scenarioText: Record<string, unknown>): FakeRun {
  return {
    expect: { agent: "okloom:worker", allowedTools: "Bash,WebFetch,WebSearch" },
    writeFiles: {
      "src/value.txt": "ok\n",
      "src/classify.js": code(2),
      "tests/classify.test.js": 'test("classify", () => {});\n',
      "okloom-fake-mutation.json": `${JSON.stringify(scenarioText)}\n`,
    },
    commands: [
      ["git", "add", "-A"],
      ["git", "commit", "--quiet", "-m", "classify とテストを足す"],
    ],
    result: "classify とテストを足してコミットしました",
    costUsd: 0.5,
  };
}

test("ミューテーション：作業役の変異を通るのに何も見つけないテストのファイルを、実行記録・PR・評価役に示す", () => {
  const s = scenario(
    "test-quality-mutation",
    [
      issueOf(93, "value を ok にする（ミューテーション）", [
        "okloom",
        "example:test-quality-mutation",
      ]),
    ],
    [
      mutationWorker({
        mutants: [
          {
            file: "src/classify.js",
            line: 2,
            status: "Survived",
            coveredBy: ["tests/classify.test.js"],
          },
          // 作業役が触っていない行（ベースにない行番号）は数えない
          { file: "src/classify.js", line: 40, status: "Survived" },
        ],
        tests: ["tests/classify.test.js"],
      }),
      {
        ...evaluator(true, { "test-quality-mutation/tests/classify.test.js:1": true }),
        expect: {
          agent: "okloom:evaluator",
          promptIncludes: ["何も見つけないテストのファイル", "tests/classify.test.js"],
        },
      },
    ],
    {},
    "test-quality-mutation",
  );
  const result = s.run("--no-merge");
  assert.equal(result.status, 0, result.detail);
  assert.match(
    result.stdout,
    /1 回目：テストの品質（observe）：.*ミューテーション 変異 1 個（見つけた 0・生き残り 1）・何も見つけないテスト 1 個/,
    result.detail,
  );
  const { runDir, run } = loadRun(result.stdout);
  const [attempt] = run.attempts;
  assert.ok(attempt);
  assert.equal(attempt.outcome, "passed");
  assert.equal(attempt.testQuality?.mutationStatus, "measured");
  assert.equal(attempt.testQuality?.mutantsSurvived, 1);
  assert.equal(attempt.testQuality?.uselessTests, 1);
  const saved = JSON.parse(
    readFileSync(join(runDir, "test-quality-1", TEST_QUALITY_RESULT_FILE), "utf8"),
  ) as TestQualityResult;
  assert.deepEqual(
    saved.mutation.tests.candidates.map((t) => t.file),
    // リポジトリのルートからのパス（プロジェクトはリポジトリの下のディレクトリ）
    ["test-quality-mutation/tests/classify.test.js"],
  );
  const [pr] = s.state().pullRequests ?? [];
  assert.ok(pr, result.detail);
  assert.match(pr.body, /何も見つけないテストのファイル（削除か統合の候補/);
  assert.match(pr.body, /test-quality-mutation\/tests\/classify\.test\.js（通った変異 1 個）/);
  assert.match(pr.body, /test-quality-mutation\/src\/classify\.js:2 ConditionalExpression/);
});

test("パラメータ化：作業役が足した同じ形のテストを、近似の候補として実行記録・PR・評価役に示す", () => {
  const sameShape = [1, 50, 500]
    .map(
      (n) =>
        `test("classify ${n}", () => {\n  const result = classify(${n});\n  assert.equal(result, ${n});\n});\n`,
    )
    .join("\n");
  const s = scenario(
    "test-quality-parameterize",
    [
      issueOf(94, "value を ok にする（パラメータ化）", [
        "okloom",
        "example:test-quality-mutation",
      ]),
    ],
    [
      {
        ...mutationWorker({ mutants: [], tests: ["tests/classify.test.js"] }),
        writeFiles: {
          "src/value.txt": "ok\n",
          "src/classify.js": code(2),
          "tests/classify.test.js": sameShape,
          "okloom-fake-mutation.json": `${JSON.stringify({ mutants: [], tests: [] })}\n`,
        },
      },
      {
        ...evaluator(true, {
          "test-quality-mutation/tests/classify.test.js:1": true,
          "test-quality-mutation/tests/classify.test.js:6": true,
          "test-quality-mutation/tests/classify.test.js:11": true,
        }),
        expect: {
          agent: "okloom:evaluator",
          promptIncludes: ["同じ形のテスト 3 個", "近似の候補"],
        },
      },
    ],
    {},
    "test-quality-mutation",
  );
  const result = s.run("--no-merge");
  assert.equal(result.status, 0, result.detail);
  assert.match(
    result.stdout,
    /1 回目：テストの品質（observe）：.*パラメータ化の候補 1 組・重複したテスト 0 組/,
    result.detail,
  );
  const { runDir, run } = loadRun(result.stdout);
  const [attempt] = run.attempts;
  assert.ok(attempt);
  assert.equal(attempt.outcome, "passed");
  assert.equal(attempt.testQuality?.sameShapeGroups, 1);
  assert.equal(attempt.testQuality?.duplicateTests, 0);
  const saved = JSON.parse(
    readFileSync(join(runDir, "test-quality-1", TEST_QUALITY_RESULT_FILE), "utf8"),
  ) as TestQualityResult;
  assert.equal(saved.parameterize?.status, "measured");
  assert.deepEqual(
    saved.parameterize?.groups.map((g) => [g.file, g.tests.map((t) => t.line)]),
    [["test-quality-mutation/tests/classify.test.js", [1, 6, 11]]],
  );
  const [pr] = s.state().pullRequests ?? [];
  assert.ok(pr, result.detail);
  assert.match(pr.body, /近似の候補です/);
  assert.match(pr.body, /同じ形のテスト 3 個（test-quality-mutation\/tests\/classify\.test\.js/);
  assert.match(pr.body, /classify\.test\.js:6 test\("classify 50", \(\) => \{ — 定数：50, 50/);
});

test("ミューテーション：enforce で道具が落ちたら確かめられなかったとし、評価役に合格しても test_quality_unverified で人に回す", () => {
  const s = scenario(
    "test-quality-mutation-fails",
    [
      issueOf(94, "value を ok にする（ミューテーションの道具が落ちる）", [
        "okloom",
        "example:test-quality-mutation-fails",
      ]),
    ],
    [
      mutationWorker({ exit: 1, stderr: "initial test run failed" }),
      evaluator(true, { "test-quality-mutation-fails/tests/classify.test.js:1": true }),
    ],
    {},
    "test-quality-mutation-fails",
  );
  const result = s.run("--no-merge");
  assert.equal(result.status, 0, result.detail);
  assert.match(result.stdout, /承認判定：人に回す（test_quality_unverified）/, result.detail);
  const { run } = loadRun(result.stdout);
  const [attempt] = run.attempts;
  assert.ok(attempt);
  assert.equal(attempt.outcome, "passed");
  assert.equal(attempt.testQuality?.status, "unverified");
  assert.equal(attempt.testQuality?.mutationStatus, "failed");
  assert.equal(attempt.testQuality?.mutantsSurvived, null);
  const [pr] = s.state().pullRequests ?? [];
  assert.ok(pr, result.detail);
  assert.ok(pr.labels?.includes("okloom:needs-review"), JSON.stringify(pr.labels));
  assert.match(pr.body, /ミューテーション：確かめられませんでした（.*initial test run failed/);
});

test("ミューテーション：道具が worktree を書き換えたまま止まっても、HEAD に戻してから次へ進む", () => {
  const s = scenario(
    "test-quality-mutation-dirty",
    [
      issueOf(95, "value を ok にする（ミューテーションの道具が止まる）", [
        "okloom",
        "example:test-quality-mutation-dirty",
      ]),
    ],
    [
      mutationWorker({
        dirty: { write: ["src/classify.js"], create: ["stray/left.txt"] },
        hang: true,
      }),
      evaluator(true, { "test-quality-mutation-dirty/tests/classify.test.js:1": true }),
    ],
    {},
    "test-quality-mutation-dirty",
  );
  const result = s.run("--no-merge");
  assert.equal(result.status, 0, result.detail);
  const { runDir, run } = loadRun(result.stdout);
  const [attempt] = run.attempts;
  assert.ok(attempt);
  assert.equal(attempt.outcome, "passed");
  assert.equal(attempt.testQuality?.mutationStatus, "timeout");
  const saved = JSON.parse(
    readFileSync(join(runDir, "test-quality-1", TEST_QUALITY_RESULT_FILE), "utf8"),
  ) as TestQualityResult;
  assert.equal(saved.mutation.restore?.restored, true, JSON.stringify(saved.mutation));
  assert.deepEqual([...(saved.mutation.restore?.changed ?? [])].sort(), [
    "test-quality-mutation-dirty/src/classify.js",
    "test-quality-mutation-dirty/stray/left.txt",
  ]);
  // worktree は HEAD のまま（書き換えも残したファイルもない）
  const status = spawnSync("git", ["status", "--porcelain", "--untracked-files=all"], {
    cwd: run.worktree,
    encoding: "utf8",
  });
  assert.equal(status.status, 0, status.stderr);
  assert.equal(status.stdout.trim(), "", result.detail);
  assert.equal(
    readFileSync(
      join(run.worktree, "test-quality-mutation-dirty", "src", "classify.js"),
      "utf8",
    ).replaceAll("\r\n", "\n"),
    code(2),
  );
  const [pr] = s.state().pullRequests ?? [];
  assert.ok(pr, result.detail);
  assert.match(pr.body, /道具が worktree を書き換えたので HEAD に戻しました/);
});

test("テストの紐づけ：enforce で評価役が何にも紐づかないと判定したテストがあれば、ID と評価役の理由を添えて作業役にやり直させる（#347 の 4 つ目）", () => {
  const linksWorker = (tests: string, promptIncludes: readonly string[] = []): FakeRun => ({
    expect: { agent: "okloom:worker", allowedTools: "Bash,WebFetch,WebSearch", promptIncludes },
    writeFiles: { "src/value.txt": "ok\n", "tests/value.test.js": tests },
    commands: [
      ["git", "add", "-A"],
      ["git", "commit", "--quiet", "-m", "value とテストを足す"],
    ],
    result: "value とテストを足してコミットしました",
    costUsd: 0.5,
  });
  const id = (line: number): string => `test-quality-links/tests/value.test.js:${line}`;
  const first = 'test("value", () => {\n  read("src/value.txt");\n});\n\ntest("空", () => {});\n';
  const second = 'test("value", () => {\n  assert.equal(read("src/value.txt"), "ok");\n});\n';
  const s = scenario(
    "test-quality-links",
    [issueOf(96, "value を ok にする（テストの紐づけ）", ["okloom", "example:test-quality-links"])],
    [
      linksWorker(first),
      {
        ...evaluator(true, { [id(1)]: true, [id(5)]: false }),
        expect: {
          agent: "okloom:evaluator",
          // 評価役には ID と宣言の行だけを渡し、本文は渡さない
          promptIncludes: [
            "## 作業役のテスト（紐づけを判定する単位",
            `"test": "${id(5)}"`,
            '"declaration": "test(\\"空\\", () => {});"',
            "紐づかないテストが 1 つでもあれば不合格になり",
          ],
        },
      },
      // やり直し：紐づかないテストの ID と評価役の理由を受け取る
      linksWorker(second, [id(5), "何も確かめていない空のテスト"]),
      evaluator(true, { [id(1)]: true }),
    ],
    {},
    "test-quality-links",
  );
  const result = s.run("--no-merge");
  assert.equal(result.status, 0, result.detail);
  assert.deepEqual(
    s.calls().map((c) => c.args[c.args.indexOf("--agent") + 1]),
    ["okloom:worker", "okloom:evaluator", "okloom:worker", "okloom:evaluator"],
    result.detail,
  );
  assert.match(
    result.stdout,
    /1 回目：テストの品質（enforce）：.*テストの紐づけ：評価役が判定する作業役のテスト 2 個/,
    result.detail,
  );
  const { runDir, run } = loadRun(result.stdout);
  assert.equal(run.status, "pr_created");
  const [firstAttempt, secondAttempt] = run.attempts;
  assert.ok(firstAttempt && secondAttempt);
  assert.equal(firstAttempt.outcome, "evaluator_failed");
  assert.equal(firstAttempt.testQuality?.linkedTests, 1);
  assert.equal(firstAttempt.testQuality?.unlinkedTests, 1);
  assert.match(
    firstAttempt.evaluator?.reason ?? "",
    new RegExp(`何にも紐づかないテスト: ${id(5)}`),
  );
  assert.match(
    firstAttempt.feedback ?? "",
    new RegExp(`テスト \`${id(5)}\` は、[^\n]*（評価役の理由：何も確かめていない空のテスト）`),
  );
  assert.equal(secondAttempt.outcome, "passed");
  assert.equal(secondAttempt.testQuality?.linkedTests, 1);
  assert.equal(secondAttempt.testQuality?.unlinkedTests, 0);
  const saved = JSON.parse(
    readFileSync(join(runDir, "test-quality-1", TEST_QUALITY_RESULT_FILE), "utf8"),
  ) as TestQualityResult;
  assert.deepEqual(
    saved.links?.tests.map((t) => t.id),
    [id(1), id(5)],
  );
  const evaluation = JSON.parse(
    readFileSync(join(runDir, "evaluator-1", "evaluation.json"), "utf8"),
  ) as { verdict: { testLinks: { test: string; links: unknown[] }[] }; testLinksEnforced: boolean };
  assert.equal(evaluation.testLinksEnforced, true);
  assert.deepEqual(
    evaluation.verdict.testLinks.map((j) => [j.test, j.links.length]),
    [
      [id(1), 1],
      [id(5), 0],
    ],
  );
  const [pr] = s.state().pullRequests ?? [];
  assert.ok(pr, result.detail);
  assert.match(pr.body, /\*\*テストの紐づけ\*\*（enforce。紐づかないテストは不合格）/);
  assert.match(pr.body, new RegExp(`\\| \`${id(1)}\` \\| 完了条件 1 \\|`));
});
