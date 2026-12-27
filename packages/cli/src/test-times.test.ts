import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { CommandRun, E2eRetry } from "./gate.ts";
import { parseRunRecord, type TestQualityAttemptSummary } from "./records.ts";
import {
  formatTestTimesSection,
  formatTestTimesTable,
  groupTimes,
  readTestTimes,
  reportTimes,
  stageTimesOf,
  type TimeComparison,
  WINDOW,
} from "./test-times.ts";
import { type PastRun, pastRun, writePastRun } from "./testing/past-runs.ts";

const S = 1000;
/** E2E の秒の並び（最後がこの実行）を比べる */
function compareE2e(seconds: readonly number[]): TimeComparison {
  const runs = seconds.map((s, i) => pastRun({ n: i + 1, checkMs: S, e2eMs: s * S }));
  const current = runs.pop();
  assert.ok(current);
  const result = reportTimes({ ...current, status: "running" }, runs).stages[1]?.result;
  assert.ok(typeof result === "object");
  return result;
}
const longer = (seconds: readonly number[]): boolean | null => {
  const c = compareE2e(seconds);
  return c.status === "compared" ? c.longer : null;
};

test("比べ方：6 回そろえば古い 3 回と新しい 3 回の中央値を比べ、1 回だけの遅れでは延びたとしない", () => {
  assert.equal(longer([60, 60, 60, 60, 60]), null, "5 回では比べない");
  assert.equal(longer([60, 60, 60, 60, 60, 600]), false, "この実行だけが遅い");
  assert.equal(longer([60, 60, 60, 60, 90, 90]), true, "2 回続けて 1.5 倍");
  assert.equal(longer([60, 60, 60, 89, 89, 89]), false, "1.5 倍に届かない");
  assert.equal(longer([19, 19, 19, 28.9, 28.9, 28.9]), false, "差が 10 秒に届かない");
  assert.equal(longer([20, 20, 20, 30, 30, 30]), true, "1.5 倍で 10 秒ちょうど");
  const c = compareE2e([50, 60, 70, 100, 110, 120]);
  assert.ok(c.status === "compared");
  assert.deepEqual([c.oldest.medianMs, c.newest.medianMs, c.changePercent], [60 * S, 110 * S, 83]);
  assert.equal(c.oldest.from.slice(0, 10), "2026-01-01");
  assert.equal(c.oldest.to.slice(0, 10), "2026-01-03");
});

test("比べ方：少しずつの延びも見つけ、50 回より前の実行は見ない", () => {
  const creep = Array.from({ length: 30 }, (_, i) => 60 * 1.02 ** i);
  assert.equal(longer(creep), true, "1 回 2% ずつ、30 回");
  const steady = Array.from({ length: WINDOW }, () => 90);
  assert.equal(longer([60, 60, 60, ...steady]), false, "延びる前の実行が窓から外れた");
  assert.equal(compareE2e([60, 60, 60, ...steady]).runs, WINDOW);
});

test("条件の違う実行・PR まで進まなかった実行・採点は、比べる値に入れない", () => {
  const same = [1, 2, 3, 4, 5].map((n) => pastRun({ n, checkMs: S, e2eMs: S }));
  const base = pastRun({ n: 9, checkMs: S, e2eMs: S });
  const conditions = base.conditions;
  const launchedBy = base.launchedBy;
  assert.ok(conditions && launchedBy);
  const past = (p: Partial<PastRun>) => pastRun({ n: 6, checkMs: 99 * S, e2eMs: 99 * S, ...p });
  const others: Record<string, ReturnType<typeof pastRun>> = {
    プロジェクト: past({ projectDir: "app2" }),
    コマンド: past({ check: ["node other.mjs"], e2e: ["node other.mjs"] }),
    ホスト: past({ change: { launchedBy: { ...launchedBy, host: `${hostname()}-2` } } }),
    OS: past({ change: { conditions: { ...conditions, platform: "other" } } }),
    コア数: past({ change: { conditions: { ...conditions, cpus: conditions.cpus + 1 } } }),
    CPU: past({ change: { conditions: { ...conditions, cpuModel: "other" } } }),
    並列の件数: past({ change: { conditions: { ...conditions, concurrentIssues: 2 } } }),
    サンドボックス: past({
      change: { sandbox: { mode: "enforce", status: "active" } as never },
    }),
    人に回った: past({ change: { status: "needs_human" } }),
    採点: past({ change: { eval: { id: "e", caseId: "c", round: 1 } } }),
    試行の不合格: past({ attempt: { outcome: "evaluator_failed" } }),
  };
  for (const [name, other] of Object.entries(others)) {
    for (const stage of reportTimes(base, [...same, other]).stages) {
      assert.ok(typeof stage.result === "object", name);
      assert.equal(stage.result.runs, 6, `${name}（${stage.stage}）`);
    }
  }
  // 段ごとに分けるので、E2E のコマンドだけが違えば check は比べる
  const [check, e2e] = reportTimes(base, [...same, past({ e2e: ["node other.mjs"] })]).stages;
  assert.ok(typeof check?.result === "object" && typeof e2e?.result === "object");
  assert.deepEqual([check.result.runs, e2e.result.runs], [7, 6]);
});

const quality = (added: number, removed: number, unverified = 0): TestQualityAttemptSummary =>
  ({
    testsAdded: added,
    testsRemoved: removed,
    testsUnverified: unverified,
  }) as TestQualityAttemptSummary;

test("テストの数：増減を足し、数えられない実行は 0 とせず未確認とする", () => {
  const runs = [quality(2, 0), quality(1, 1), quality(5, 0, 1), null, quality(0, 0)].map((q, i) =>
    pastRun({ n: i + 1, checkMs: S, e2eMs: S, attempt: { testQuality: q } }),
  );
  const current = pastRun({ n: 6, checkMs: S, e2eMs: S, attempt: { testQuality: quality(3, 0) } });
  const report = reportTimes(current, runs);
  const [check] = report.stages;
  assert.ok(typeof check?.result === "object");
  assert.deepEqual(check.result.tests, { added: 6, removed: 1, unverifiedRuns: 2 });
  const text = formatTestTimesSection(report);
  assert.match(text, /この変更で増えた・減ったテスト：\+3 \/ -0\n/);
  assert.match(text, /\+6 \/ -1（未確認 2 回）/);

  const unknown = pastRun({
    n: 7,
    checkMs: S,
    e2eMs: S,
    attempt: { testQuality: quality(0, 0, 2) },
  });
  const unknownText = formatTestTimesSection(reportTimes(unknown, []));
  assert.match(unknownText, /テスト：未確認（数え方のないテストのファイルが 2 個/);
  assert.match(
    unknownText,
    /\| 未確認 \| 比べられない（条件の同じ実行が 1 回。6 回から比べる） \|/,
  );
});

test("段の時間：コマンドの時間を足し、落ちた段・時間切れ・やり直した E2E を見分ける", () => {
  const command = (stage: CommandRun["stage"], change: Partial<CommandRun> = {}): CommandRun =>
    ({
      stage,
      command: `run ${stage}`,
      exitCode: 0,
      timedOut: false,
      durationMs: 10,
      ...change,
    }) as CommandRun;
  const outcomes = (commands: CommandRun[], e2eRetry: E2eRetry | null = null) =>
    stageTimesOf({ commands, e2eRetry }).map((s) => [s.stage, s.outcome, s.durationMs]);
  assert.deepEqual(
    outcomes([command("setup"), command("check"), command("check"), command("e2e")]),
    [
      ["check", "passed", 20],
      ["e2e", "passed", 10],
    ],
  );
  assert.deepEqual(outcomes([command("check", { exitCode: 1 })]), [["check", "failed", 10]]);
  assert.deepEqual(outcomes([command("check", { exitCode: null, timedOut: true })]), [
    ["check", "failed", 10],
  ]);
  assert.deepEqual(outcomes([command("e2e")], {} as E2eRetry), [["e2e", "retried", 10]]);
  assert.deepEqual(outcomes([command("setup")]), []);
});

test("やり直した E2E と、時間の記録のない前の実行は、理由を出して比べない", () => {
  const stages = pastRun({ n: 1, checkMs: S, e2eMs: S }).attempts[0]?.gate?.stages ?? [];
  const retried = stages.map((s) =>
    s.stage === "e2e" ? { ...s, outcome: "retried" as const } : s,
  );
  const slow = pastRun({ n: 1, checkMs: S, e2eMs: S, gate: { stages: retried } });
  const { stages: _, ...oldGate } = pastRun({ n: 2, checkMs: S, e2eMs: S }).attempts[0]?.gate ?? {};
  const template = pastRun({ n: 2, checkMs: S, e2eMs: S });
  const { conditions: __, ...rest } = template;
  const old = { ...rest, attempts: template.attempts.map((a) => ({ ...a, gate: oldGate })) };
  // 前の形の run.json も読める
  const parsed = parseRunRecord(JSON.parse(JSON.stringify(old)));
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.reason);
  assert.equal(parsed.value.conditions, undefined);

  assert.match(
    formatTestTimesSection(reportTimes(slow, [])),
    /\| E2E \| 1\.0 秒 \|.*比べられない（この実行：E2E をやり直した）/,
  );
  const times = groupTimes([slow, parsed.value]);
  assert.deepEqual(times.excluded, [
    { stage: "check", reason: "no_record", runs: 1 },
    { stage: "e2e", reason: "no_record", runs: 1 },
    { stage: "e2e", reason: "retried", runs: 1 },
  ]);
  assert.match(
    formatTestTimesTable(groupTimes([parsed.value])).join("\n"),
    /比べられない（時間の記録のある実行がありません）/,
  );
});

test("表と JSON：条件ごとに分け、延びを示し、ホスト名を出さない", () => {
  const host = "secret-host-466";
  const runs = [1, 2, 3, 4, 5, 6].map((n) =>
    pastRun({
      n,
      checkMs: S,
      e2eMs: (n > 3 ? 90 : 60) * S,
      change: { launchedBy: { login: null, host } },
    }),
  );
  const times = groupTimes(runs);
  assert.deepEqual(
    times.groups.map((g) => [g.stage, g.comparison.status === "compared" && g.comparison.longer]),
    [
      ["check", false],
      ["e2e", true],
    ],
  );
  const table = formatTestTimesTable(times).join("\n");
  assert.match(
    table,
    /1 分 0 秒（2026-01-01〜2026-01-03） \| 1 分 30 秒（2026-01-04〜2026-01-06） \| \+50% \|.*前より延びています/,
  );
  const last = runs.at(-1);
  assert.ok(last);
  const body = formatTestTimesSection(reportTimes(last, runs));
  assert.match(body, /前より延びています/);
  for (const text of [table, JSON.stringify(times), body]) assert.ok(!text.includes(host));
});

test("過去の記録：読めない 1 件だけを飛ばして数を示し、置き場所を読めなくても例外にしない", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "okloom-times-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runs = [1, 2, 3, 4, 5, 6].map((n) => pastRun({ n, checkMs: S, e2eMs: S }));
  for (const run of runs.slice(0, 5)) writePastRun(dir, run);
  mkdirSync(join(dir, "broken"));
  writeFileSync(join(dir, "broken", "run.json"), "{");
  const current = runs[5];
  assert.ok(current);
  const report = readTestTimes(current, dir);
  assert.ok(typeof report.stages[0]?.result === "object");
  assert.equal(report.stages[0].result.runs, 6);
  assert.match(formatTestTimesSection(report), /読めない過去の実行記録を 1 件飛ばしました/);

  const file = join(dir, "file");
  writeFileSync(file, "");
  const failed = readTestTimes(current, file);
  assert.equal(failed.problem, "ENOTDIR");
  assert.match(formatTestTimesSection(failed), /過去の実行記録を読めなかったので、比べていません/);
});
