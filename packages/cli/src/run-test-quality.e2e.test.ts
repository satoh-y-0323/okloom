/**
 * `okloom run` のテストの品質の硬いルールの段（#347）。①② の後・③ の前に、作業役の差分の複雑さとテストの数を
 * 決定論で測る。複雑さの道具は偽の lizard（testing/fake-lizard.ts）を設定の `testQuality.complexityCommand` で渡す。
 * 共通の準備は testing/run-e2e-fixture.ts にある。
 */
import assert from "node:assert/strict";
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
