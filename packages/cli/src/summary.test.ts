/** 部署と会社に渡す集計（docs/decisions.md「#349」の 3/3）。数え方・形の検証・重ね方 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PullRequestTimeline } from "./forge.ts";
import type { RunRow } from "./run-rows.ts";
import {
  type BaseChange,
  bucketStart,
  departmentNameProblem,
  keepOlder,
  nextStart,
  type RepositoryBucket,
  type RepositoryInput,
  type RepositorySummary,
  recountFrom,
  summarizeDepartment,
  summarizeRepository,
  summaryProblem,
  sumTotals,
} from "./summary.ts";

const NOW = new Date("2026-12-23T12:00:00Z");
/** どの層にも出てはいけない文字列の目印 */
const MARK = "LEAK-MARK";

const row = (runId: string, startedAt: string, change: Partial<RunRow> = {}): RunRow => ({
  v: 1,
  runId,
  forge: "github",
  repository: "github.com/example/repo",
  issue: 1,
  pullRequest: null,
  login: MARK,
  startedAt,
  finishedAt: startedAt,
  durationMs: 1000,
  status: "needs_human",
  attempts: 1,
  firstAttemptPassed: false,
  mergedByOkloom: false,
  costUsd: 1,
  cause: null,
  attemptCauses: [],
  handOffRules: [],
  okloomVersion: null,
  verified: false,
  denied: { secrets: 0, protectedPaths: 0, commands: 0 },
  ...change,
});
const timeline = (
  number: number,
  createdAt: string,
  mergedAt: string | null,
  mergeCommit: string | null = null,
): PullRequestTimeline => ({
  number,
  url: `https://github.com/example/repo/pull/${number}`,
  state: mergedAt === null ? "OPEN" : "MERGED",
  createdAt,
  mergedAt,
  closedAt: mergedAt,
  mergeCommit,
});
const summarize = (change: Partial<RepositoryInput>): RepositorySummary =>
  summarizeRepository({
    repository: "github.com/example/repo",
    clones: [],
    evals: [],
    pullRequests: new Map(),
    commits: [],
    baseChanges: [],
    now: NOW,
    ...change,
  });
const bucket = (list: readonly RepositoryBucket[], start: string): RepositoryBucket => {
  const found = list.find((b) => b.start === start);
  assert.ok(found, `${start} がありません: ${list.map((b) => b.start).join(" ")}`);
  return found;
};
const total = (list: readonly RepositoryBucket[]) => sumTotals(list.map((b) => b.totals));

test("週は月曜、月は 1 日に始まり（UTC）、年をまたいでも切れ目がない", () => {
  assert.equal(bucketStart(Date.parse("2026-12-20T23:59:59Z"), "week"), "2026-12-14");
  assert.equal(bucketStart(Date.parse("2026-12-21T00:00:00Z"), "week"), "2026-12-21");
  assert.equal(nextStart("2026-12-28", "week"), "2027-01-04");
  assert.equal(nextStart("2026-12-01", "month"), "2027-01-01");
  assert.equal(recountFrom(NOW, "week"), "2026-09-21");
  assert.equal(recountFrom(NOW, "month"), "2026-09-01");
});

test("2 台で続け、週をまたいだ Issue も 1 件に数え、費用と実行は始めた週と月に入れる", () => {
  const s = summarize({
    clones: [
      [row("a1", "2026-11-30T01:00:00Z", { costUsd: 2 }), row("a2", "2026-12-08T01:00:00Z")],
      [
        row("b1", "2026-12-09T01:00:00Z", { costUsd: 4 }),
        row("b2", "2026-12-09T02:00:00Z", { issue: 2 }),
        // 2 つの参照に同じ実行があっても 1 回
        row("a2", "2026-12-08T01:00:00Z"),
        row("other", "2026-12-09T02:00:00Z", { repository: "github.com/example/another" }),
      ],
    ],
  });
  for (const list of [s.weeks, s.months]) {
    assert.equal(total(list).issues.escalated, 2);
    assert.equal(total(list).handedOffIssues, 2);
    assert.equal(total(list).runs, 4);
    assert.equal(total(list).costUsd, 8);
  }
  assert.equal(bucket(s.weeks, "2026-11-30").totals.issues.escalated, 1);
  assert.equal(bucket(s.weeks, "2026-12-07").totals.issues.escalated, 1);
  assert.equal(bucket(s.weeks, "2026-12-07").totals.clones, 2);
  assert.equal(bucket(s.months, "2026-11-01").totals.costUsd, 2);
  assert.equal(bucket(s.months, "2026-12-01").totals.costUsd, 6);
  // 何もなかった週も 0 として入る
  assert.equal(bucket(s.weeks, "2026-12-14").totals.runs, 0);
});

test("マージ・リバート・判断までの時間を、起きた時刻の週に入れる", () => {
  const sha = "a".repeat(40);
  const pr = (n: number, change: Partial<RunRow> = {}): RunRow =>
    row(`r${n}`, "2026-12-01T00:00:00Z", {
      issue: n,
      pullRequest: n,
      status: "pr_created",
      ...change,
    });
  const s = summarize({
    clones: [[pr(1, { mergedByOkloom: true }), pr(2), pr(3), pr(4)]],
    pullRequests: new Map([
      [1, timeline(1, "2026-12-01T00:00:00Z", "2026-12-01T00:10:00Z", sha)],
      [2, timeline(2, "2026-12-01T00:00:00Z", "2026-12-08T12:00:00Z")],
      [3, timeline(3, "2026-12-01T00:00:00Z", null)],
    ]),
    commits: [
      { sha, message: "one" },
      { sha: "b".repeat(40), message: `Revert "one"\n\nThis reverts commit ${sha}.` },
    ],
  });
  const first = bucket(s.weeks, "2026-11-30").totals;
  assert.deepEqual(first.merged, { okloom: 1, human: 0, reverted: 1 });
  assert.deepEqual(first.decisions, { hour: 0, day: 0, threeDays: 0, week: 0, longer: 0 });
  const { auto_merged, human_merged, escalated, unknown } = first.issues;
  assert.deepEqual([auto_merged, human_merged, escalated, unknown], [1, 1, 1, 1]);
  const second = bucket(s.weeks, "2026-12-07").totals;
  assert.deepEqual(second.merged, { okloom: 0, human: 1, reverted: 0 });
  assert.equal(second.decisions.longer, 1);
});

test("自動マージされたか分からない実行の PR は、Okloom と人のどちらのマージにも数えない（#467）", () => {
  const s = summarize({
    clones: [
      [
        row("r1", "2026-12-01T00:00:00Z", {
          pullRequest: 1,
          status: "pr_created",
          cause: "merge.unknown",
        }),
      ],
    ],
    pullRequests: new Map([[1, timeline(1, "2026-12-01T00:00:00Z", "2026-12-01T00:10:00Z")]]),
  });
  const { merged, issues, decisions } = total(s.weeks);
  assert.deepEqual(merged, { okloom: 0, human: 0, reverted: 0 });
  assert.equal(issues.unknown, 1);
  assert.equal(decisions.hour, 0);
});

test("ベースに入った変更は、リベースで何コミットになっても PR ごとに 1 件に数える", () => {
  const change = (n: number, pullRequest: number | null): BaseChange => ({
    sha: String(n).repeat(40),
    at: `2026-12-0${n}T00:00:00Z`,
    pullRequest,
  });
  const made = { status: "pr_created", verified: true } as const;
  const clones = [
    [
      row("r1", "2026-12-01T00:00:00Z", { ...made, pullRequest: 7 }),
      row("r2", "2026-12-01T00:00:00Z", { ...made, issue: 2, pullRequest: 8, verified: null }),
    ],
  ];
  const s = summarize({
    clones,
    baseChanges: [
      change(1, 7),
      change(2, 7),
      change(3, 7),
      change(4, 8),
      change(5, null),
      change(6, 99),
    ],
  });
  for (const list of [s.weeks, s.months]) {
    assert.deepEqual(total(list).base, { changes: 4, okloom: 2, verified: 1, unknown: 1 });
    assert.equal(total(list).baseMissing, 0);
  }
  // PR を読んでいない古いコミットのある週だけを、数えられないものにする
  const partly = summarize({
    clones,
    baseChanges: [
      { sha: "a", at: "2026-12-22T00:00:00Z", pullRequest: null },
      { sha: "b", at: "2026-12-01T00:00:00Z", pullRequest: null },
      { sha: "c", at: "2026-12-01T00:00:00Z", pullRequest: undefined },
    ],
  });
  const [older, newer] = ["2026-11-30", "2026-12-21"].map(
    (start) => bucket(partly.weeks, start).totals,
  );
  assert.deepEqual([older?.base.changes, older?.baseMissing], [0, 1]);
  assert.deepEqual([newer?.base.changes, newer?.baseMissing], [1, 0]);
  // 数えられなければ、0 件とは見分けられる
  const missing = summarize({ clones, baseChanges: null });
  assert.equal(bucket(missing.weeks, "2026-11-30").totals.baseMissing, 1);
});

test("上限で止めた実行・止めた操作・原因を数え、記録のない実行は分けて数える", () => {
  const at = "2026-12-21T00:00:00Z";
  const s = summarize({
    clones: [
      [
        row("r1", at, {
          cause: "budget.cost",
          denied: { secrets: 1, protectedPaths: 2, commands: 3 },
        }),
        row("r2", at, {
          cause: "gate.e2e",
          attemptCauses: ["gate.e2e", "gate.check"],
          denied: null,
        }),
      ],
    ],
  });
  const { totals, causes } = bucket(s.weeks, "2026-12-21");
  assert.equal(totals.limitRuns, 1);
  assert.deepEqual(totals.denied, { secrets: 1, protectedPaths: 2, commands: 3 });
  assert.equal(totals.deniedMissingRuns, 1);
  assert.deepEqual(causes, [
    { id: "budget.cost", runs: 1 },
    { id: "gate.check", runs: 1 },
    { id: "gate.e2e", runs: 1 },
  ]);
});

test("計算し直す範囲より前は送り先の値を残し、範囲の中は新しい値に置き換える", () => {
  const next = summarize({ clones: [[row("r1", "2026-12-22T00:00:00Z")]] });
  const template = next.weeks[0] as RepositoryBucket;
  const with9 = (start: string): RepositoryBucket => ({
    ...template,
    start,
    totals: { ...template.totals, runs: 9 },
  });
  const old = {
    ...next,
    weeks: [with9("2026-09-14"), with9("2026-12-21")],
    months: [with9("2026-08-01"), with9("2026-12-01")],
  };
  const kept = keepOlder(old, next);
  assert.equal(bucket(kept.weeks, "2026-09-14").totals.runs, 9);
  assert.equal(bucket(kept.weeks, "2026-12-21").totals.runs, 1);
  assert.equal(bucket(kept.months, "2026-08-01").totals.runs, 9);
  assert.equal(bucket(kept.months, "2026-12-01").totals.runs, 1);
  assert.equal(summaryProblem(kept, "repository"), null);
  // 同じ集計をもう一度重ねても増えない
  assert.deepEqual(keepOlder(kept, next), kept);
});

test("部署に渡す集計に、名前・番号・URL はなく、会社に渡す集計には、リポジトリ・原因・採点もない", () => {
  const evalRow = {
    v: 1,
    evalId: MARK,
    repository: "github.com/example/repo",
    okloomVersion: "0.2.0",
    harnessCommit: "c".repeat(40),
    dirty: false,
    caseSet: "d".repeat(64),
    finishedAt: "2026-12-20T00:00:00Z",
    cases: 2,
    runs: 6,
    matched: 5,
    costUsd: 1,
  } as const;
  const one = summarize({
    clones: [[row(MARK, "2026-12-22T00:00:00Z", { cause: "gate.e2e", issue: 987654 })]],
    evals: [evalRow, evalRow],
  });
  assert.equal(one.evals.length, 1);
  assert.equal(summaryProblem(one, "repository"), null);
  assert.doesNotMatch(JSON.stringify(one), new RegExp(`${MARK}|987654|https?:`));

  const two = summarize({ clones: [[row("x", "2026-12-22T00:00:00Z")]], baseChanges: null });
  const department = summarizeDepartment("開発 1 部", [one, two], NOW);
  assert.equal(summaryProblem(department, "department"), null);
  const december = department.months.at(-1);
  assert.equal(december?.repositories, 2);
  assert.equal(december?.totals.runs, 2);
  assert.equal(december?.totals.baseMissing, 1);
  assert.doesNotMatch(JSON.stringify(department), /example|gate\.e2e|dddd|github/);
});

test("会社に渡すリポジトリの数は、その月に実行のあったものだけ", () => {
  const used = summarize({ clones: [[row("x", "2026-12-22T00:00:00Z")]] });
  const unused = summarize({ clones: [[]] });
  const { months } = summarizeDepartment("開発", [used, unused], NOW);
  // 初めて送るときも、使っていない前の月の 0 が一緒に届く
  assert.ok(months.length > 1);
  assert.deepEqual(
    months.map((m) => m.repositories),
    [...months.slice(1).map(() => 0), 1],
  );
});

test("読む側は、知らない項目・違う形・別の版を受け付けず、理由に値を書かない", () => {
  const good = summarize({ clones: [[row("r1", "2026-12-22T00:00:00Z")]] });
  const first = good.weeks[0] as RepositoryBucket;
  for (const bad of [
    null,
    { ...good, v: 2 },
    { ...good, login: MARK },
    { ...good, repository: `<${MARK}>` },
    { ...good, weeks: [{ ...first, start: "2026-12-22" }] },
    { ...good, weeks: [first, first] },
    { ...good, weeks: [{ ...first, title: MARK }] },
    { ...good, weeks: [{ ...first, totals: { ...first.totals, runs: -1 } }] },
    { ...good, weeks: [{ ...first, totals: { ...first.totals, [MARK]: 1 } }] },
    { ...good, weeks: [{ ...first, causes: [{ id: `a ${MARK}`, runs: 1 }] }] },
  ]) {
    const problem = summaryProblem(bad, "repository");
    assert.notEqual(problem, null, JSON.stringify(bad)?.slice(0, 200));
    assert.doesNotMatch(problem ?? "", new RegExp(MARK));
  }
  assert.notEqual(summaryProblem(good, "department"), null);
  assert.equal(departmentNameProblem("開発 1 部"), null);
  for (const name of ["", " a", "a\nb", "a\u202eb", "x".repeat(81), 1]) {
    assert.notEqual(departmentNameProblem(name), null);
  }
});
