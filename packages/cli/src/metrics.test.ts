import assert from "node:assert/strict";
import { test } from "node:test";
import type { PullRequestTimeline } from "./forge.ts";
import {
  type BaseCommit,
  computeMetrics,
  findRevert,
  formatDuration,
  formatMetricsTable,
  inPeriod,
  type MetricsInput,
  statsOf,
} from "./metrics.ts";
import { judgePerf, machineOf, type PerfRecord } from "./perf.ts";
import type { AttemptRecord, MergeRecord, RunRecord } from "./records.ts";
import { unavailable } from "./review-findings.ts";
import type { StagingRecord } from "./staging.ts";

const REPO = "https://github.com/example/repo";
const prUrl = (n: number): string => `${REPO}/pull/${n}`;

function attempt(costUsd: number, evaluatorCostUsd: number | null = null): AttemptRecord {
  return {
    worker: { costUsd },
    evaluator: evaluatorCostUsd === null ? null : { costUsd: evaluatorCostUsd },
    inspections: [],
  } as unknown as AttemptRecord;
}

const okloomMerge = (commit: string): MergeRecord => ({ mergeCommit: commit }) as MergeRecord;

/** 数えるのに要る項目だけを持つ実行の記録 */
function run(
  runId: string,
  issue: number,
  startedAt: string,
  change: Partial<RunRecord> = {},
): RunRecord {
  return {
    runId,
    startedAt,
    issue: { number: issue, title: `Issue ${issue}`, url: `${REPO}/issues/${issue}` },
    base: { branch: "main", commit: "0".repeat(40) },
    status: "needs_human",
    durationMs: 60_000,
    attempts: [attempt(1)],
    pullRequest: null,
    merge: null,
    retryOf: null,
    quarantined: false,
    readiness: null,
    eval: null,
    strategy: null,
    ...change,
  } as RunRecord;
}

function pr(
  number: number,
  state: PullRequestTimeline["state"],
  createdAt: string,
  decidedAt: string | null = null,
  mergeCommit: string | null = null,
): PullRequestTimeline {
  return {
    number,
    url: prUrl(number),
    state,
    createdAt,
    mergedAt: state === "MERGED" ? decidedAt : null,
    closedAt: decidedAt,
    mergeCommit,
  };
}

const sha = (c: string): string => c.repeat(40);

function input(change: Partial<MetricsInput>): MetricsInput {
  return {
    runs: [],
    pullRequests: new Map(),
    commits: [],
    period: { since: null, until: null },
    now: new Date("2026-12-11T12:00:00Z"),
    ...change,
  };
}

test("数の要約：件数・合計・平均・中央値（偶数なら真ん中の 2 つの平均）・最大。空なら null", () => {
  assert.deepEqual(statsOf([]), { count: 0, total: null, mean: null, median: null, max: null });
  assert.deepEqual(statsOf([3, 1, 2]), { count: 3, total: 6, mean: 2, median: 2, max: 3 });
  assert.deepEqual(statsOf([4, 1, 2, 9]), { count: 4, total: 16, mean: 4, median: 3, max: 9 });
});

test("期間：since は含み、until は含まない。どちらも省ける", () => {
  const period = {
    since: new Date("2026-12-01T00:00:00Z"),
    until: new Date("2026-12-02T00:00:00Z"),
  };
  assert.equal(inPeriod("2026-12-01T00:00:00Z", period), true);
  assert.equal(inPeriod("2026-11-30T23:59:59Z", period), false);
  assert.equal(inPeriod("2026-12-02T00:00:00Z", period), false);
  assert.equal(inPeriod("1999-01-01T00:00:00Z", { since: null, until: null }), true);
});

test("Issue の結末は、期間の中の最後の実行と PR の状態で決める", () => {
  const runs = [
    // 1：自動マージ（Okloom がマージのコミットを残した）
    run("a", 1, "2026-12-10T00:00:00Z", {
      status: "pr_created",
      pullRequest: prUrl(101),
      merge: okloomMerge(sha("a")),
    }),
    // 2：人に回した PR を人がマージ
    run("b", 2, "2026-12-10T00:01:00Z", { status: "pr_created", pullRequest: prUrl(102) }),
    // 3：PR が開いたまま（判断待ち）
    run("c", 3, "2026-12-10T00:02:00Z", { status: "pr_created", pullRequest: prUrl(103) }),
    // 4：人が閉じた
    run("d", 4, "2026-12-10T00:03:00Z", { status: "pr_created", pullRequest: prUrl(104) }),
    // 5：一度戻して（returned）、やり直しで人に回した
    run("e1", 5, "2026-12-10T00:04:00Z", { status: "returned" }),
    run("e2", 5, "2026-12-10T00:05:00Z", { status: "needs_human", retryOf: "e1" }),
    // 6：ランナーが失敗
    run("f", 6, "2026-12-10T00:06:00Z", { status: "failed" }),
    // 7：実行中
    run("g", 7, "2026-12-10T00:07:00Z", { status: "running", durationMs: null }),
    // 8：人に回した後のやり直しが戻った（最後の実行が戻した）
    run("h1", 8, "2026-12-10T00:08:00Z", { status: "needs_human" }),
    run("h2", 8, "2026-12-10T00:09:00Z", { status: "returned", quarantined: true }),
    // 9：緊急停止で止め、まだ取り込み直していない（M7 #227）
    run("i", 9, "2026-12-10T00:10:00Z", { status: "stopped" }),
  ];
  const pullRequests = new Map([
    [prUrl(101), pr(101, "MERGED", "2026-12-10T00:10:00Z", "2026-12-10T00:15:00Z", sha("a"))],
    [prUrl(102), pr(102, "MERGED", "2026-12-10T00:10:00Z", "2026-12-10T02:10:00Z", sha("b"))],
    [prUrl(103), pr(103, "OPEN", "2026-12-11T09:00:00Z")],
    [prUrl(104), pr(104, "CLOSED", "2026-12-10T00:10:00Z", "2026-12-10T01:10:00Z")],
  ]);
  const m = computeMetrics(input({ runs, pullRequests }));
  assert.deepEqual(
    m.perIssue.map((i) => [i.issue, i.outcome]),
    [
      [1, "auto_merged"],
      [2, "human_merged"],
      [3, "escalated"],
      [4, "rejected"],
      [5, "escalated"],
      [6, "failed"],
      [7, "in_progress"],
      [8, "failed"],
      [9, "stopped"],
    ],
  );
  assert.deepEqual(m.issues.outcomes, {
    auto_merged: 1,
    human_merged: 1,
    escalated: 2,
    rejected: 1,
    failed: 2,
    in_progress: 1,
    stopped: 1,
    unknown: 0,
  });
  assert.equal(m.issues.total, 9);
  assert.equal(m.runs.total, 11);
  assert.deepEqual(m.runs.byStatus, {
    running: 1,
    pr_created: 4,
    needs_human: 2,
    returned: 2,
    failed: 1,
    stopped: 1,
  });
  assert.equal(m.runs.retries, 1);
  assert.equal(m.runs.quarantined, 1);

  // 判断までの時間：Okloom は 5 分、人はマージ 2 時間と閉じる 1 時間、判断待ちはいま（12:00）まで 3 時間
  assert.deepEqual(m.pullRequests.decisionSeconds.okloom, {
    count: 1,
    total: 300,
    mean: 300,
    median: 300,
    max: 300,
  });
  assert.deepEqual(m.pullRequests.decisionSeconds.human, {
    count: 2,
    total: 10_800,
    mean: 5_400,
    median: 5_400,
    max: 7_200,
  });
  assert.equal(m.pullRequests.decisionSeconds.pending.total, 3 * 3600);
  assert.deepEqual(
    m.perPullRequest.map((p) => [p.number, p.decidedBy]),
    [
      [101, "okloom"],
      [102, "human"],
      [103, null],
      [104, "human"],
    ],
  );
});

test("1 件あたりの費用・時間・試行は、その Issue の期間の中の実行すべてを足す", () => {
  const runs = [
    run("a1", 1, "2026-12-10T00:00:00Z", {
      attempts: [attempt(1, 0.5), attempt(2)],
      durationMs: 90_000,
    }),
    run("a2", 1, "2026-12-10T01:00:00Z", { attempts: [attempt(0.5)], durationMs: 30_000 }),
    run("b", 2, "2026-12-10T02:00:00Z", { attempts: [attempt(1)], durationMs: 60_000 }),
    // 実行中は時間を数えない
    run("c", 3, "2026-12-10T03:00:00Z", { status: "running", durationMs: null, attempts: [] }),
  ];
  const m = computeMetrics(input({ runs }));
  const one = m.perIssue.find((i) => i.issue === 1);
  assert.equal(one?.runs, 2);
  assert.equal(one?.attempts, 3);
  assert.equal(one?.costUsd, 4);
  assert.equal(one?.durationSeconds, 120);
  assert.deepEqual(m.issues.attempts, { count: 3, total: 4, mean: 4 / 3, median: 1, max: 3 });
  assert.deepEqual(m.issues.costUsd.median, 1);
  assert.deepEqual(m.issues.durationSeconds, {
    count: 3,
    total: 180,
    mean: 60,
    median: 60,
    max: 120,
  });
});

test("期間の外の実行は数えない（PR の経過も要らない）", () => {
  const runs = [
    run("old", 1, "2026-11-01T00:00:00Z", { status: "pr_created", pullRequest: prUrl(9) }),
    run("new", 2, "2026-12-05T00:00:00Z"),
  ];
  const m = computeMetrics(
    input({ runs, period: { since: new Date("2026-12-01T00:00:00Z"), until: null } }),
  );
  assert.deepEqual(
    m.perIssue.map((i) => i.issue),
    [2],
  );
  assert.equal(m.pullRequests.total, 0);
  assert.equal(m.period.since, "2026-12-01T00:00:00.000Z");
  assert.equal(m.period.until, null);
});

test("リバートの見分け方 1：git revert の本文 This reverts commit <sha>（短い sha も）", () => {
  const merged: BaseCommit = { sha: sha("a"), message: "機能を足す (#7)\n\nOkloom-Run: r1" };
  const commits: BaseCommit[] = [
    { sha: sha("0"), message: "init" },
    merged,
    { sha: sha("1"), message: "関係ない変更" },
    { sha: sha("2"), message: `Revert "なにか"\n\nThis reverts commit ${sha("a").slice(0, 10)}.` },
  ];
  assert.deepEqual(findRevert({ url: prUrl(7), mergeCommit: sha("a") }, commits), {
    commit: sha("2"),
    rule: "reverts_commit",
  });
  // ほかのコミットをリバートしたものは当たらない
  assert.equal(findRevert({ url: prUrl(7), mergeCommit: sha("b") }, commits), null);
  // マージしていない PR は探さない
  assert.equal(findRevert({ url: prUrl(7), mergeCommit: null }, commits), null);
});

test("リバートの見分け方 2：GitHub の Revert ボタンの PR の本文 Reverts <owner>/<repo>#<番号>", () => {
  const commits: BaseCommit[] = [
    { sha: sha("a"), message: "機能を足す (#7)" },
    { sha: sha("3"), message: 'Revert "機能を足す (#70)" (#80)\n\nReverts example/repo#70' },
    { sha: sha("4"), message: "別のリポジトリ\n\nReverts other/repo#7" },
    { sha: sha("5"), message: 'Revert "機能を足す" (#81)\n\nReverts Example/Repo#7' },
  ];
  // #70 は #7 と取り違えない。別のリポジトリの #7 も当たらない。大文字小文字は区別しない
  assert.deepEqual(findRevert({ url: prUrl(7), mergeCommit: sha("a") }, commits), {
    commit: sha("5"),
    rule: "reverts_pull_request",
  });
  // リポジトリを省いた Reverts #7 も当たる
  assert.deepEqual(
    findRevert({ url: prUrl(7), mergeCommit: sha("a") }, [
      { sha: sha("6"), message: "戻す\n\nReverts #7" },
    ]),
    { commit: sha("6"), rule: "reverts_pull_request" },
  );
});

test('リバートの見分け方 3：件名が Revert "<マージのコミットの件名>" で始まる（本文を消したもの）', () => {
  const commits: BaseCommit[] = [
    { sha: sha("a"), message: "機能を足す (#7)\n\n本文" },
    { sha: sha("7"), message: 'Revert "機能を足す (#7)" (#9)' },
  ];
  assert.deepEqual(findRevert({ url: prUrl(7), mergeCommit: sha("a") }, commits), {
    commit: sha("7"),
    rule: "revert_subject",
  });
  // マージのコミットが履歴に無ければ（件名がわからない）、件名では見分けない
  assert.equal(findRevert({ url: prUrl(7), mergeCommit: sha("a") }, commits.slice(1)), null);
});

test("リバート率は、マージした PR を分母に、自動マージと人のマージに分けても出す", () => {
  const runs = [
    run("a", 1, "2026-12-10T00:00:00Z", {
      status: "pr_created",
      pullRequest: prUrl(11),
      merge: okloomMerge(sha("a")),
    }),
    run("b", 2, "2026-12-10T00:01:00Z", {
      status: "pr_created",
      pullRequest: prUrl(12),
      merge: okloomMerge(sha("b")),
    }),
    run("c", 3, "2026-12-10T00:02:00Z", { status: "pr_created", pullRequest: prUrl(13) }),
    run("d", 4, "2026-12-10T00:03:00Z", { status: "pr_created", pullRequest: prUrl(14) }),
  ];
  const pullRequests = new Map([
    [prUrl(11), pr(11, "MERGED", "2026-12-10T01:00:00Z", "2026-12-10T01:05:00Z", sha("a"))],
    [prUrl(12), pr(12, "MERGED", "2026-12-10T01:00:00Z", "2026-12-10T01:05:00Z", sha("b"))],
    [prUrl(13), pr(13, "MERGED", "2026-12-10T01:00:00Z", "2026-12-10T03:00:00Z", sha("c"))],
    // 閉じた PR は分母に入れない
    [prUrl(14), pr(14, "CLOSED", "2026-12-10T01:00:00Z", "2026-12-10T03:00:00Z")],
  ]);
  const commits: BaseCommit[] = [
    { sha: sha("a"), message: "a (#11)" },
    { sha: sha("b"), message: "b (#12)" },
    { sha: sha("c"), message: "c (#13)" },
    { sha: sha("d"), message: `Revert "a (#11)"\n\nThis reverts commit ${sha("a")}.` },
  ];
  const m = computeMetrics(input({ runs, pullRequests, commits }));
  assert.deepEqual(m.pullRequests.reverts, {
    all: { merged: 3, reverted: 1, rate: 1 / 3 },
    okloom: { merged: 2, reverted: 1, rate: 0.5 },
    human: { merged: 1, reverted: 0, rate: 0 },
  });
  assert.deepEqual(m.perPullRequest.find((p) => p.number === 11)?.revert, {
    commit: sha("d"),
    rule: "reverts_commit",
  });
  // マージした PR がなければ率は null
  assert.equal(computeMetrics(input({})).pullRequests.reverts.all.rate, null);
});

test("経過を読めない PR は、結末 unknown に数え、PR ごとの指標には入れない（M7 #265）", () => {
  const runs = [
    run("a", 1, "2026-12-10T00:00:00Z", { status: "pr_created", pullRequest: prUrl(1) }),
    run("b", 2, "2026-12-10T00:01:00Z", { status: "pr_created", pullRequest: prUrl(2) }),
  ];
  const pullRequests = new Map([[prUrl(2), pr(2, "OPEN", "2026-12-10T00:02:00Z")]]);
  const m = computeMetrics(input({ runs, pullRequests }));
  assert.deepEqual(
    m.perIssue.map((i) => [i.issue, i.outcome]),
    [
      [1, "unknown"],
      [2, "escalated"],
    ],
  );
  assert.equal(m.issues.outcomes.unknown, 1);
  assert.equal(m.pullRequests.total, 1);
  assert.deepEqual(m.pullRequests.unreadable, [prUrl(1)]);
  assert.deepEqual(
    m.perPullRequest.map((p) => p.number),
    [2],
  );
  const text = formatMetricsTable(m);
  assert.match(text, /\| PR の経過か、マージした側が分からない \| 1 \|/);
  assert.match(text, /経過を読めなかった PR（1 件。/);
  assert.match(text, new RegExp(`- ${prUrl(1)}`));
});

test("自動マージされたか分からない実行の、マージ済みの PR は、Okloom にも人にも数えない。開いていれば判断待ち（#467）", () => {
  const unknown = { ...okloomMerge(sha("a")), status: "unknown", mergeCommit: null };
  const runs = [1, 2].map((n) =>
    run(`r${n}`, n, "2026-12-10T00:00:00Z", {
      status: "pr_created",
      pullRequest: prUrl(n),
      merge: unknown as RunRecord["merge"],
    }),
  );
  const pullRequests = new Map([
    [prUrl(1), pr(1, "MERGED", "2026-12-10T00:10:00Z", "2026-12-10T00:15:00Z", sha("a"))],
    [prUrl(2), pr(2, "OPEN", "2026-12-10T00:10:00Z")],
  ]);
  const m = computeMetrics(input({ runs, pullRequests }));
  assert.deepEqual(
    m.perIssue.map((i) => i.outcome),
    ["unknown", "escalated"],
  );
  assert.deepEqual(
    m.perPullRequest.map((p) => p.decidedBy),
    ["unknown", null],
  );
  assert.equal(m.pullRequests.decisionSeconds.okloom.count, 0);
  assert.equal(m.pullRequests.decisionSeconds.human.count, 0);
});

test("お試しモードの手元の PR：判断待ち・取り込んだ・捨てたを人の判断として数え、表には手元の連番を書く", () => {
  const local = (n: number): string => `file:///C:/trial/app/.okloom/outbox/${n}.md#pr-${n}`;
  const localPr = (
    n: number,
    state: PullRequestTimeline["state"],
    decidedAt: string | null = null,
    mergeCommit: string | null = null,
  ): PullRequestTimeline => ({
    ...pr(n, state, "2026-12-10T01:00:00Z", decidedAt, mergeCommit),
    url: local(n),
  });
  const runs = [1, 2, 3].map((n) =>
    run(String(n), n, `2026-12-10T00:0${n}:00Z`, { status: "pr_created", pullRequest: local(n) }),
  );
  const pullRequests = new Map([
    [local(1), localPr(1, "MERGED", "2026-12-10T01:10:00Z", sha("a"))],
    [local(2), localPr(2, "CLOSED", "2026-12-10T01:20:00Z")],
    [local(3), localPr(3, "OPEN")],
  ]);
  const commits: BaseCommit[] = [
    { sha: sha("a"), message: "value を ok にする" },
    { sha: sha("b"), message: `Revert "value を ok にする"\n\nThis reverts commit ${sha("a")}.` },
  ];
  const m = computeMetrics(input({ runs, pullRequests, commits }));
  assert.deepEqual(
    m.perIssue.map((i) => [i.issue, i.outcome]),
    [
      [1, "human_merged"],
      [2, "rejected"],
      [3, "escalated"],
    ],
  );
  assert.deepEqual(m.pullRequests.reverts.human, { merged: 1, reverted: 1, rate: 1 });
  assert.equal(m.pullRequests.decisionSeconds.human.count, 2);
  assert.equal(m.pullRequests.decisionSeconds.pending.count, 1);
  const text = formatMetricsTable(m);
  assert.match(text, /- 手元 #1（Issue #1）: bbbbbbbbbbbb（This reverts commit）/);
  assert.match(
    text,
    /\| #2 \| 人が閉じた（マージしない） \| 1 \| 1 \| \$1\.00 \| 1 分 0 秒 \| 手元 #2 \|/,
  );
});

test("時間の書き方", () => {
  assert.equal(formatDuration(null), "-");
  assert.equal(formatDuration(42), "42 秒");
  assert.equal(formatDuration(125), "2 分 5 秒");
  assert.equal(formatDuration(3 * 3600 + 5 * 60), "3 時間 5 分");
  assert.equal(formatDuration(26 * 3600), "1 日 2 時間");
});

test("表：結末・1 件あたり・リバート率・判断までの時間・Issue ごとを Markdown の表で書く", () => {
  const runs = [
    run("a", 1, "2026-12-10T00:00:00Z", {
      status: "pr_created",
      pullRequest: prUrl(11),
      merge: okloomMerge(sha("a")),
      attempts: [attempt(0.5, 0.25)],
    }),
    run("b", 2, "2026-12-10T00:01:00Z", { status: "needs_human" }),
  ];
  const pullRequests = new Map([
    [prUrl(11), pr(11, "MERGED", "2026-12-10T01:00:00Z", "2026-12-10T01:05:00Z", sha("a"))],
  ]);
  const commits: BaseCommit[] = [
    { sha: sha("a"), message: "a (#11)" },
    { sha: sha("d"), message: "戻す\n\nReverts example/repo#11" },
  ];
  const text = formatMetricsTable(computeMetrics(input({ runs, pullRequests, commits })));
  assert.match(text, /^# Okloom の指標（実行の開始: はじめ 〜 いま）/);
  assert.match(text, /\| 自動マージ \| 1 \|/);
  assert.match(text, /\| 人に回した（判断待ちを含む） \| 1 \|/);
  assert.match(text, /\| 費用 \| 2 \| \$0\.88 \| \$0\.88 \| \$1\.00 \| \$1\.75 \|/);
  assert.match(text, /\| Okloom（自動マージ） \| 100\.0%（1\/1） \|/);
  assert.match(text, /\| 人 \| -（マージした PR なし） \|/);
  assert.match(text, /- #11（Issue #1）: dddddddddddd（Reverts #番号）/);
  assert.match(text, /\| Okloom が自動マージ \| 1 \| 5 分 0 秒 \|/);
  assert.match(text, /\| #1 \| 自動マージ \| 1 \| 1 \| \$0\.75 \| 1 分 0 秒 \| #11 \|/);
  assert.match(
    text,
    /\| #2 \| 人に回した（判断待ちを含む） \| 1 \| 1 \| \$1\.00 \| 1 分 0 秒 \| - \|/,
  );
});

test("トレースの検査の結果と、合格の後の指摘（#487）を、期間の中の実行で数え、表にも出す（採点の実行は数えない）", () => {
  const withInspections = (
    ...results: [AttemptRecord["inspections"][number]["role"], string, "pass" | "fail"][]
  ): AttemptRecord =>
    ({
      ...attempt(1),
      inspections: results.map(([role, id, status]) => ({
        role,
        id,
        status,
        detail: "",
        evidence: [],
      })),
    }) as AttemptRecord;
  const runs = [
    run("a", 1, "2026-12-10T00:00:00Z", {
      attempts: [
        withInspections(
          ["worker", "check_before_finish", "fail"],
          ["evaluator", "hook_blocked", "pass"],
        ),
        withInspections(["worker", "check_before_finish", "pass"]),
      ],
      reviewFindings: {
        status: "asked",
        kind: null,
        reason: null,
        attempt: 2,
        dir: "findings-2",
        durationMs: 1,
        costUsd: 1,
        findings: (["guard", "other", "other"] as const).map((impact) => ({
          what: "中身は出さない",
          steps: ["a"],
          code: ["a:1"],
          impact,
          origin: null,
          chosen: null,
        })),
        dropped: 1,
      },
    }),
    run("c", 3, "2026-12-10T02:00:00Z", {
      reviewFindings: unavailable(1, "timeout", "時間切れ"),
    }),
    run("b", 2, "2026-12-10T01:00:00Z", {
      attempts: [withInspections(["worker", "check_before_finish", "fail"])],
      eval: { id: "E", caseId: "c", round: 1 },
    }),
  ];
  const m = computeMetrics(input({ runs }));
  assert.equal(m.version, 9);
  assert.deepEqual(m.reviewFindings, {
    asked: 1,
    unavailable: 1,
    byImpact: { guard: 1, data_loss: 0, irreversible: 0, other: 2 },
    dropped: 1,
  });
  assert.deepEqual(m.inspections, [
    { role: "worker", id: "check_before_finish", pass: 1, fail: 1, notApplicable: 0 },
    { role: "evaluator", id: "hook_blocked", pass: 1, fail: 0, notApplicable: 0 },
  ]);
  const text = formatMetricsTable(m);
  assert.match(text, /## トレースの検査（試行ごと）/);
  assert.match(text, /\| worker \| check_before_finish \| 1 \| 1 \| 0 \|/);
  assert.match(text, /## 合格の後の指摘（聞けた実行 1・聞けなかった実行 1。合否には使わない）/);
  assert.match(text, /\| そのほか \| 2 \|\n\| （形が合わず読めなかった） \| 1 \|/);
  assert.doesNotMatch(text, /中身は出さない/);
});

test("依存の脆弱性の対応の Issue を数え、何を何から何に上げたかを表にも出す（#298）", () => {
  const vulnerability = {
    alert: 4,
    ghsaId: "GHSA-2222-3333-4444",
    cveId: null,
    ecosystem: "npm",
    package: "left-pad",
    manifest: "package-lock.json",
    severity: "high" as const,
    relationship: "direct" as const,
    scope: "runtime" as const,
    vulnerableRange: "< 1.3.1",
    patched: "1.3.1",
    update: { from: ["1.3.0"], to: ["1.3.1"], bump: "patch" as const, fixed: true, problems: [] },
  };
  const m = computeMetrics(
    input({
      runs: [
        run("r1", 1, "2026-12-10T00:00:00Z", {
          status: "pr_created",
          pullRequest: prUrl(10),
          merge: okloomMerge(sha("a")),
          vulnerability,
        }),
        run("r2", 2, "2026-12-10T01:00:00Z", {
          vulnerability: { ...vulnerability, alert: 5, update: null },
        }),
        run("r3", 3, "2026-12-10T02:00:00Z"),
      ],
      pullRequests: new Map([
        [prUrl(10), pr(10, "MERGED", "2026-12-10T00:10:00Z", "2026-12-10T00:20:00Z", sha("a"))],
      ]),
    }),
  );
  assert.equal(m.vulnerabilities.total, 2);
  assert.equal(m.vulnerabilities.outcomes.auto_merged, 1);
  assert.equal(m.vulnerabilities.outcomes.escalated, 1);
  assert.deepEqual(m.perIssue[0]?.vulnerability, {
    alert: 4,
    ghsaId: "GHSA-2222-3333-4444",
    package: "left-pad",
    severity: "high",
    from: ["1.3.0"],
    to: ["1.3.1"],
    bump: "patch",
  });
  assert.equal(m.perIssue[2]?.vulnerability, null);
  const table = formatMetricsTable(m);
  assert.match(table, /## 依存の脆弱性の対応（2 件）/);
  assert.match(
    table,
    /\| #1 \| #4（GHSA-2222-3333-4444） \| left-pad \| high \| 1\.3\.0 → 1\.3\.1 \| patch \| 自動マージ \|/,
  );
  assert.match(table, /\| #2 \| #5（GHSA-2222-3333-4444） \| left-pad \| high \| - \| - \|/);
});

test("性能の改善の Issue の最後の新旧の比較を数え、採否・中央値と範囲・p 値・回数・理由を表にも出す（#306）", () => {
  const settings = {
    commands: ["node perf.mjs"],
    runs: 4,
    metrics: { wallMs: "lower" as const, scanned: "lower" as const },
    target: { metric: "scanned", minImprovementPercent: 50 },
    guards: [],
    profile: null,
  };
  const record = (oldScanned: number, newScanned: number): PerfRecord => {
    const sample = (side: "old" | "new", round: number, scanned: number) => ({
      side,
      round,
      values: { wallMs: 10, scanned },
    });
    const runs = [1, 2, 3, 4].flatMap((round) => [
      sample("old", round, oldScanned),
      sample("new", round, newScanned),
    ]);
    return {
      ...judgePerf(settings, runs),
      dir: "perf-1",
      runs: 4,
      warmup: 1,
      order: [],
      baseCommit: sha("a"),
      headCommit: sha("b"),
      machine: machineOf(),
    };
  };
  const m = computeMetrics(
    input({
      runs: [
        run("r1", 1, "2026-12-10T00:00:00Z", { perf: record(1000, 100) }),
        run("r2", 2, "2026-12-10T01:00:00Z", { perf: record(1000, 900) }),
        run("r3", 3, "2026-12-10T02:00:00Z"),
      ],
    }),
  );
  assert.deepEqual(m.performance, { total: 2, adopted: 1, rejected: 1 });
  assert.deepEqual(m.perIssue[0]?.perf, {
    outcome: "adopted",
    reasons: [],
    metric: "scanned",
    runs: 4,
    old: { median: 1000, min: 1000, max: 1000 },
    new: { median: 100, min: 100, max: 100 },
    improvementPercent: 90,
    pValue: 1 / 70,
  });
  assert.equal(m.perIssue[2]?.perf, null);
  const table = formatMetricsTable(m);
  assert.match(table, /## 性能の改善（2 件。採用 1・却下 1）/);
  assert.match(
    table,
    /\| #1 \| 採用 \| scanned \| 1000（1000〜1000） \| 100（100〜100） \| \+90% \| 0\.014 \| 4 \| - \|/,
  );
  assert.match(table, /\| #2 \| 却下 \| scanned \| .*求める 50% 以上の改善に届きません/);
});

test("ステージングの段の最後の結末・身元・片付けのやり直し・段で落ちた試行を数え、表にも出す（#311）", () => {
  const staging = (
    outcome: StagingRecord["outcome"],
    cleanup: StagingRecord["cleanup"],
  ): StagingRecord => ({
    dir: "staging-1",
    name: "okloom-r",
    headCommit: sha("b"),
    outcome,
    reason: null,
    identity: "matched",
    steps: [],
    cleanup,
    evidence: [],
    startedAt: "2026-12-10T00:00:00Z",
    durationMs: 1000,
  });
  const failedAttempt = { ...attempt(1), outcome: "staging_failed" } as AttemptRecord;
  const runs = [
    run("r1", 1, "2026-12-10T00:00:00Z", {
      attempts: [failedAttempt, attempt(1)],
      staging: staging("passed", { status: "done", failedCommands: [] }),
    }),
    run("r2", 2, "2026-12-10T01:00:00Z", {
      attempts: [failedAttempt],
      staging: staging("deploy_failed", { status: "failed", failedCommands: ["down"] }),
    }),
    run("r3", 3, "2026-12-10T02:00:00Z", {
      staging: staging("verify_failed", {
        status: "done",
        failedCommands: ["down"],
        retries: [
          {
            at: "2026-12-11T00:00:00Z",
            status: "skipped",
            failedCommands: [],
            reason: "x",
            dir: "cleanup-retry-1",
          },
          {
            at: "2026-12-11T01:00:00Z",
            status: "done",
            failedCommands: [],
            reason: null,
            dir: "cleanup-retry-2",
          },
        ],
      }),
    }),
    run("r4", 4, "2026-12-10T03:00:00Z"),
    // 動いている実行のデプロイの途中の記録は、結果に数えない（#468）
    run("r5", 5, "2026-12-10T04:00:00Z", {
      status: "running",
      finishedAt: null,
      durationMs: null,
      staging: staging("interrupted", { status: "pending", failedCommands: [] }),
    }),
  ];
  const m = computeMetrics(input({ runs }));
  assert.equal(m.perIssue[4]?.staging, null);
  // 止まったと確かめられた実行は、片付けの残りに数える（#468）
  const stopped = computeMetrics(input({ runs, stoppedStaging: new Set(["r5"]) }));
  assert.equal(stopped.staging.cleanupPending, m.staging.cleanupPending + 1);
  // 片付けをやり直した後は、止まったかを調べなくても、やり直して片付けたほうに数える
  const cleaned = computeMetrics(
    input({
      runs: runs.map((r) =>
        r.runId === "r5"
          ? {
              ...r,
              staging: staging("interrupted", {
                status: "done",
                failedCommands: [],
                retries: runs[2]?.staging?.cleanup.retries ?? [],
              }),
            }
          : r,
      ),
    }),
  );
  assert.equal(cleaned.staging.cleanupPending, m.staging.cleanupPending);
  assert.equal(cleaned.staging.cleanedByRetry, m.staging.cleanedByRetry + 1);
  assert.deepEqual(m.staging, {
    total: 3,
    passed: 1,
    failed: 2,
    cleanupPending: 1,
    cleanedByRetry: 1,
  });
  assert.deepEqual(m.perIssue[0]?.staging, {
    outcome: "passed",
    identity: "matched",
    cleanup: "done",
    cleanupRetries: 0,
    cleanedByRetry: false,
    failedAttempts: 1,
  });
  assert.equal(m.perIssue[2]?.staging?.cleanupRetries, 2);
  assert.equal(m.perIssue[3]?.staging, null);
  const table = formatMetricsTable(m);
  assert.match(
    table,
    /## ステージングへのデプロイ（3 件。合格 1・不合格 2・片付けが残っている 1・やり直して片付けた 1）/,
  );
  assert.match(table, /\| #2 \| デプロイが落ちた \| 合った \| 残っている \| 0 \| 1 \|/);
  assert.match(table, /\| #3 \| 確かめが落ちた \| 合った \| 済み（やり直しで） \| 2 \| 0 \|/);
});
