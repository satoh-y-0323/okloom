import assert from "node:assert/strict";
import { test } from "node:test";
import { APPROVAL_RULES } from "./approval.ts";
import {
  buildTeamDashboard,
  type DashboardInput,
  formatTeamData,
  LOCAL_ONLY,
  stuckCandidates,
  type TeamSources,
  type WaitingInput,
} from "./dashboard.ts";
import { escapeHtml, formatTeamPage } from "./dashboard-html.ts";
import { LABEL_NEEDS_HUMAN } from "./forge.ts";
import { ISSUE_OUTCOMES, type IssueOutcome } from "./metrics.ts";
import type { AttemptRecord, LoadedRun, RunRecord } from "./records.ts";
import { type RunRow, rowOf } from "./run-rows.ts";
import { issueKey, mergeTeamRuns, type TeamRun, teamRunOf, teamRunsOfRows } from "./team-runs.ts";

const REPO = "https://github.com/example/repo";
const HOST = "SECRET-HOST";
const NOW = new Date("2026-12-22T00:00:00Z");
const PERIOD = { since: new Date("2026-12-15T00:00:00Z"), until: null };
const issueUrl = (n: number): string => `${REPO}/issues/${n}`;

const base = { inspections: [], observed: [], reports: [], evaluator: null, gate: null };
const attempt = (n: number, change: Record<string, unknown>): AttemptRecord =>
  ({ ...base, attempt: n, worker: { costUsd: 1 }, ...change }) as unknown as AttemptRecord;
const passed = (n: number): AttemptRecord => attempt(n, { outcome: "passed" });
const e2eFailed = (n: number): AttemptRecord =>
  attempt(n, {
    outcome: "gate_failed",
    gate: { ok: false, stage: "e2e", kind: "command", dir: `gate-${n}` },
  });

let sequence = 0;
function loaded(
  login: string | null | undefined,
  issue: number,
  change: Partial<RunRecord> = {},
): LoadedRun {
  sequence += 1;
  const runId = `run-${String(sequence).padStart(3, "0")}`;
  return {
    dir: `/nowhere/${runId}`,
    stopHook: [],
    preToolUseHook: [],
    run: {
      runId,
      startedAt: new Date(Date.parse("2026-12-20T00:00:00Z") + sequence * 1000).toISOString(),
      issue: { number: issue, title: `題名 ${issue}`, url: issueUrl(issue) },
      projectDir: "/home/secret-user/app",
      base: { branch: "main", commit: "0".repeat(40) },
      branch: `okloom/issue-${issue}`,
      status: "pr_created",
      reason: null,
      durationMs: 60_000,
      attempts: [passed(1)],
      pullRequest: `${REPO}/pull/${100 + issue}`,
      approval: null,
      merge: null,
      budget: null,
      retryOf: null,
      environmentFailure: null,
      quarantined: false,
      eval: null,
      ...(login === undefined ? {} : { launchedBy: { login, host: HOST } }),
      ...change,
    } as RunRecord,
  };
}

const handedOff = { status: "needs_human", pullRequest: null } as const;
const returned = {
  status: "returned",
  pullRequest: null,
  attempts: [],
  environmentFailure: { role: "worker", kind: "crashed", reason: "落ちた" },
} as unknown as Partial<RunRecord>;

const teamRuns = (runs: readonly LoadedRun[]): TeamRun[] =>
  runs.flatMap((run) => teamRunOf(run) ?? []);

function build(runs: LoadedRun[], change: Partial<DashboardInput> = {}) {
  return buildTeamDashboard({
    runs: teamRuns(runs),
    skippedRuns: 0,
    sources: LOCAL_ONLY,
    titles: new Map(),
    pullRequests: new Map(),
    waiting: { complete: true, items: [] },
    open: { complete: true, issueUrls: new Set() },
    period: PERIOD,
    now: NOW,
    ...change,
  });
}

const waitingIssue = (n: number, since: string | null, title = `題名 ${n}`): WaitingInput => ({
  issueUrl: issueUrl(n),
  item: {
    kind: "issue",
    number: n,
    name: `#${n}`,
    url: issueUrl(n),
    title,
    labels: [LABEL_NEEDS_HUMAN],
    since,
  },
});

/** タグを除いた、画面に出る文字 */
const textOf = (markup: string): string => markup.replace(/<style>.*?<\/style>|<[^>]*>/gs, "");
const peopleOf = (page: string): string =>
  /<section class="people">.*?<\/section>/s.exec(page)?.[0] ?? assert.fail("人ごとの欄がない");
/** ログイン名の人の欄だけ */
const personOf = (page: string, login: string): string =>
  peopleOf(page)
    .split("<article")
    .find((article) => article.includes(`<bdi>${login}</bdi></h3>`)) ?? assert.fail(login);

test("人ごとの件数は実行で数え、環境のせいの失敗を分けて母数には入れる", () => {
  const d = build([
    // E2E で 2 回落ちてから合格した実行は、1 件
    loaded("alice", 1, { attempts: [e2eFailed(1), e2eFailed(2), passed(3)] }),
    loaded("alice", 2, { ...handedOff, attempts: [e2eFailed(1)] }),
    loaded("alice", 3, returned),
    loaded("alice", 4, {
      approval: {
        autoMerge: false,
        hits: [{ rule: "dependency_files", detail: "", items: [] }],
        changedFiles: 1,
        changedLines: 1,
      },
    }),
    // 期間の外と採点の実行は数えない
    loaded("alice", 5, { startedAt: "2026-12-01T00:00:00Z" }),
    loaded("alice", 6, { eval: {} as RunRecord["eval"] }),
  ]);
  assert.equal(d.people.length, 1);
  const [alice] = d.people;
  assert.equal(alice?.runs, 4);
  assert.equal(alice?.environmentRuns, 1);
  assert.deepEqual(
    alice?.causes.map((c) => [c.id, c.runs]),
    [["gate.e2e", 2]],
  );
  assert.deepEqual(
    alice?.environmentCauses.map((c) => [c.id, c.runs]),
    [["environment.crashed", 1]],
  );
  assert.deepEqual(
    alice?.handOffs.map((c) => [c.id, c.label, c.runs]),
    [
      ["dependency_files", "依存の定義ファイルを変えた", 1],
      ["gate.e2e", "検証ゲート ②：E2E が落ちた", 1],
    ],
  );
  assert.deepEqual(alice?.firstAttemptPasses, [4]);

  const page = formatTeamPage(d);
  const text = textOf(personOf(page, "alice"));
  assert.match(text, /実行 4 件/);
  assert.match(text, /うち 1 件は環境のせいで止まりました/);
  assert.match(text, /E2E が落ちた検証ゲート ②4 件中 2 件/);
  // どの件数も、その人の実行の件数と一緒に出る（原因・環境・人に回った理由 2 つ）
  const rows = personOf(page, "alice").match(/<p class="of">.*?<\/p>/gs) ?? [];
  assert.equal(rows.length, 4);
  for (const row of rows) assert.match(textOf(row), /^4 件中 [1-4] 件$/);
});

test("人の評価に使わないという注意書きは、閉じた説明の中ではなく、いつも見える所に出る", () => {
  for (const runs of [[], [loaded("alice", 1)]]) {
    const page = formatTeamPage(build(runs));
    assert.match(page, /<details class="card">/);
    const visible = textOf(page.replace(/<details.*?<\/details>/gs, ""));
    assert.match(visible, /人の評価には使わないでください/);
    assert.match(visible, /件数は参考値/);
  }
});

test("人ごとの欄は、中身のない項目を出さず、何もない人にはそう書く", () => {
  const heads = (markup: string) => [...markup.matchAll(/<h4>(.*?)<\/h4>/g)].map((m) => m[1]);
  const runs = [
    loaded("alice", 1),
    loaded("bob", 2, returned),
    loaded("carol", 3, { ...handedOff, attempts: [e2eFailed(1)] }),
  ];
  const page = formatTeamPage(build(runs));
  const none = /止まっているものも、失敗もありません。/;
  assert.deepEqual(heads(personOf(page, "alice")), ["1 回目の試行で合格した Issue"]);
  assert.match(personOf(page, "alice"), none);
  assert.deepEqual(heads(personOf(page, "bob")), ["環境を直すと助かるもの"]);
  assert.deepEqual(heads(personOf(page, "carol")), ["多い失敗の原因", "人に回った理由"]);
  for (const login of ["bob", "carol"]) assert.doesNotMatch(personOf(page, login), none);
  assert.doesNotMatch(personOf(page, "alice"), /読めた範囲では/);
  // 置き場所を読めなかったときは、ないと言い切らない
  const partial = formatTeamPage(
    build([loaded("alice", 1)], { open: { complete: false, issueUrls: new Set() } }),
  );
  assert.match(
    personOf(partial, "alice"),
    /読めた範囲では、止まっているものも、失敗もありません。/,
  );
});

test("結末は 8 種類とも、色だけでなく文字で出る", () => {
  assert.equal(ISSUE_OUTCOMES.length, 8);
  const d = build([loaded("alice", 1)]);
  const [issue] = d.outcomes.perIssue;
  assert.ok(issue);
  const names = ISSUE_OUTCOMES.map((outcome) => {
    const none = Object.fromEntries(ISSUE_OUTCOMES.map((o) => [o, 0]));
    const byOutcome = { ...none, [outcome]: 3 } as Record<IssueOutcome, number>;
    const page = formatTeamPage({
      ...d,
      outcomes: { ...d.outcomes, issues: 3, byOutcome, perIssue: [{ ...issue, outcome }] },
    });
    // 棒の下の一覧と、Issue ごとの行
    const marks = [...page.matchAll(/<span class="mark (\w+)">(.*?)<\/span>/g)];
    assert.equal(marks.length, 2, outcome);
    assert.equal(marks[0]?.[2], marks[1]?.[2]);
    assert.match(page, new RegExp(`${marks[0]?.[2]}</span><b>3</b>`));
    return marks[0]?.[2] ?? "";
  });
  assert.equal(new Set(names).size, 8);
  assert.ok(names.every((name) => name.length > 0));
});

test("人の並びは件数に依らずログイン名の順で、不明は最後。人ごとに割合・費用を持たない", () => {
  const failure = { ...handedOff, attempts: [e2eFailed(1)] };
  const people = (counts: Record<string, number>) =>
    build([
      loaded(null, 90),
      loaded(undefined, 91),
      ...Object.entries(counts).flatMap(([login, n]) =>
        Array.from({ length: n }, (_, i) => loaded(login, 10 + i, failure)),
      ),
    ]).people;
  const order = ["alice", "Bob", "carol", null];
  assert.deepEqual(
    people({ carol: 5, Bob: 1, alice: 2 }).map((p) => p.login),
    order,
  );
  const second = people({ alice: 1, carol: 1, Bob: 9 });
  assert.deepEqual(
    second.map((p) => p.login),
    order,
  );
  // 読めなかった実行と、記録する前の実行は「不明」にまとめる
  assert.equal(second.at(-1)?.runs, 2);
  assert.deepEqual(Object.keys(second[0] ?? {}).sort(), [
    "causes",
    "environmentCauses",
    "environmentRuns",
    "firstAttemptPasses",
    "handOffs",
    "login",
    "runs",
    "stalled",
    "stuck",
  ]);
  const page = formatTeamPage(build([loaded("alice", 1, failure), loaded("bob", 2)]));
  assert.doesNotMatch(peopleOf(page), /[%％$]|順位|割合|費用|style=/);
});

test("待っているものは長い順。止まっているものは、期間の外でも最後に起動した人の欄に出す", () => {
  const d = build(
    [
      loaded("alice", 1, { ...handedOff, startedAt: "2026-11-01T00:00:00Z" }),
      loaded("bob", 1, { ...handedOff, startedAt: "2026-11-02T00:00:00Z" }),
    ],
    {
      waiting: {
        complete: false,
        items: [
          waitingIssue(3, null),
          waitingIssue(2, "2026-12-21T00:00:00Z"),
          waitingIssue(1, "2026-12-20T00:00:00Z"),
        ],
      },
    },
  );
  assert.deepEqual(
    d.waiting.items.map((w) => [w.number, w.waitSeconds]),
    [
      [1, 172_800],
      [2, 86_400],
      [3, null],
    ],
  );
  assert.deepEqual(
    d.people.map((p) => [p.login, p.runs, p.stalled.map((w) => w.number)]),
    [["bob", 0, [1]]],
  );
  const page = formatTeamPage(d);
  const text = textOf(page);
  assert.match(text, /いま人を待っているもの3 件以上/);
  assert.match(text, /読めなかったものがあり/);
  assert.match(text, /この期間に始めた実行はありません/);
  assert.match(text, /2 日待ち/);
  assert.match(text, /不明待ち/);
  // 期間の中に実行のない人も、止まっているものがあれば出る
  assert.match(textOf(personOf(page, "bob")), /この期間の実行なし.*いま止まっているもの/);
});

test("詰まっている Issue は、最後の 2 回以上が続けてうまくいかなかった、開いているもの", () => {
  const runs = [
    loaded("alice", 1, handedOff),
    loaded("alice", 1, returned),
    // 間に PR ができたものと、最後が処理中のものは数えない
    loaded("alice", 2, handedOff),
    loaded("alice", 2),
    loaded("alice", 2, handedOff),
    loaded("alice", 3, handedOff),
    loaded("alice", 3, handedOff),
    loaded("alice", 3, { ...handedOff, status: "running" }),
    loaded("alice", 4, handedOff),
    loaded("alice", 4, handedOff),
  ];
  assert.deepEqual(
    stuckCandidates(teamRuns(runs)).map((run) => run.issue.number),
    [1, 4],
  );
  // 4 は閉じている
  const open = { complete: true, issueUrls: new Set([issueUrl(1)]) };
  const d = build(runs, { open });
  assert.deepEqual(
    d.stuck.items.map((s) => [s.number, s.consecutiveFailures, s.lastCause]),
    [[1, 2, "environment.crashed"]],
  );
  assert.deepEqual(
    d.people[0]?.stuck.map((s) => s.number),
    [1],
  );
  // 待っているものにも出ている Issue は、人の欄で二重に出さない
  const both = build(runs, { open, waiting: { complete: true, items: [waitingIssue(1, null)] } });
  assert.deepEqual(both.people[0]?.stuck, []);
  assert.equal(both.people[0]?.stalled.length, 1);
});

test("記録の文字列はエスケープし、ホスト名・手元のパス・危ない URL をページにも JSON にも出さない", () => {
  const evil = `<img src=x onerror="alert('1')">&`;
  const fileUrl = "file:///home/secret-user/app/.okloom/inbox/1-x.md";
  const d = build(
    [
      loaded(evil, 1, {
        issue: { number: 1, title: evil, url: "javascript:alert(1)" },
        reason: "SECRET-REASON",
      }),
      loaded("local", 2, {
        issue: { number: 2, title: "手元", url: fileUrl },
        pullRequest: "file:///home/secret-user/app/.okloom/outbox/2.md#pr-1",
      }),
    ],
    { waiting: { complete: true, items: [waitingIssue(7, null, `</title><script>${evil}`)] } },
  );
  const page = formatTeamPage(d);
  const data = formatTeamData(d);
  assert.doesNotMatch(page, /<img|<script/i);
  assert.ok(page.includes(escapeHtml(evil)));
  assert.match(page, /手元 #1/);
  for (const text of [page, data]) {
    assert.doesNotMatch(text, /SECRET-HOST|secret-user|SECRET-REASON|javascript:|file:/);
  }
  // 外のものを読み込まない。リンクは http(s) だけ
  assert.match(page, /default-src 'none'/);
  assert.doesNotMatch(page, /<(link|iframe|object|embed|video|audio)\b|@import|url\(/i);
  for (const [, href] of page.matchAll(/href="([^"]*)"/g)) assert.match(href ?? "", /^https?:/);
  // JSON に題名は入れない
  assert.doesNotMatch(data, /"title"|題名|手元"/);
  assert.equal(JSON.parse(data).layer, "team");
});

test("記録がなくてもページができ、読めなかった記録の数と、読めなかった置き場所の警告が出る", () => {
  const page = formatTeamPage(build([]));
  assert.match(page, /この期間に始めた実行はありません/);
  assert.doesNotMatch(page, /読めない記録|件以上|class="warn"|<table/);
  const broken = formatTeamPage(
    build([], {
      skippedRuns: 2,
      waiting: { complete: false, items: [] },
      open: { complete: false, issueUrls: new Set() },
    }),
  );
  assert.match(broken, /読めない記録 2 件を除く/);
  assert.equal(broken.match(/class="warn"/g)?.length, 2);
  assert.equal(textOf(broken).match(/0 件以上/g)?.length, 2);
  assert.equal(broken.match(/読めた範囲にはありません/g)?.length, 2);
  assert.match(page, /<\/html>\n$/);
});

test("時間は丸めて出し、ページを作った年と違う日には年も書く", () => {
  const at = (days: number) => new Date(NOW.getTime() - days * 86_400_000).toISOString();
  const minutes = (n: number) => new Date(NOW.getTime() - n * 60_000 - 5_000).toISOString();
  const old = { ...handedOff, startedAt: "2025-06-15T12:00:00Z" };
  const page = formatTeamPage(
    build([loaded("alice", 1, old), loaded("alice", 1, old)], {
      open: { complete: true, issueUrls: new Set([issueUrl(1)]) },
      waiting: {
        complete: true,
        items: [
          waitingIssue(2, at(3)),
          waitingIssue(3, minutes(26 * 60)),
          waitingIssue(4, minutes(125)),
          waitingIssue(5, minutes(60)),
          waitingIssue(6, minutes(7)),
          waitingIssue(7, minutes(0)),
        ],
      },
    }),
  );
  assert.deepEqual(
    [...page.matchAll(/<p class="value">(.*?)<small>待ち/g)].map((m) => m[1]),
    ["3 日", "1 日 2 時間", "2 時間 5 分", "1 時間", "7 分", "5 秒"],
  );
  assert.match(page, /最後は 2025年6月15日/);
});

test("承認判定の規則は、どれも人が読む名前で出る", () => {
  const d = build([
    loaded("alice", 1, {
      approval: {
        autoMerge: false,
        hits: APPROVAL_RULES.map((rule) => ({ rule, detail: "", items: [] })),
        changedFiles: 0,
        changedLines: 0,
      },
    }),
  ]);
  assert.equal(d.people[0]?.handOffs.length, APPROVAL_RULES.length);
  for (const h of d.people[0]?.handOffs ?? []) assert.notEqual(h.label, h.id);
});

// ---- ほかの clone の行を合わせる（#349 の 2b） ----

const rowOfRun = (run: LoadedRun): RunRow => {
  const { runId, issue, startedAt } = run.run;
  return {
    v: 1,
    runId,
    forge: "github",
    repository: "github.com/example/repo",
    issue: issue.number,
    pullRequest: null,
    login: "bob",
    startedAt,
    finishedAt: startedAt,
    durationMs: 60_000,
    status: "needs_human",
    attempts: 1,
    firstAttemptPassed: false,
    mergedByOkloom: false,
    costUsd: 2,
    cause: "gate.e2e",
    attemptCauses: ["gate.e2e"],
    handOffRules: [],
    okloomVersion: "0.2.0",
    verified: false,
    denied: null,
  };
};

test("集めた行と手元の記録を実行 ID で合わせ、同じ Issue は 1 件に、続けて不調な回数もまたいで数える", () => {
  const mine = loaded("alice", 1, { ...handedOff, attempts: [e2eFailed(1)] });
  const theirs = loaded("bob", 1);
  const only = loaded("bob", 2);
  const { runs, otherRepositoryRows } = teamRunsOfRows(
    [
      { ...rowOfRun(mine), login: "mallory", costUsd: 99 },
      rowOfRun(theirs),
      rowOfRun(only),
      { ...rowOfRun(only), runId: "elsewhere", repository: "github.com/example/another" },
    ],
    "https://github.com/Example/Repo",
  );
  assert.equal(otherRepositoryRows, 1);
  const d = build([], {
    runs: mergeTeamRuns(runs, teamRuns([mine])),
    open: { complete: true, issueUrls: new Set(["https://github.com/Example/Repo/issues/1"]) },
    titles: new Map([[issueKey(issueUrl(2)), "その場で読んだ題名"]]),
  });
  // 自分の実行は手元の記録を使い、ほかの人の行で置き換わらない
  assert.deepEqual(
    d.outcomes.perIssue.map((i) => [i.number, i.runs, i.costUsd, i.title]),
    [
      [1, 2, 3, "題名 1"],
      [2, 1, 2, "その場で読んだ題名"],
    ],
  );
  assert.deepEqual(
    d.stuck.items.map((i) => [i.number, i.consecutiveFailures, i.title]),
    [[1, 2, "題名 1"]],
  );
  assert.deepEqual(
    d.people.map((p) => [p.login, p.runs, p.causes.map((c) => [c.label, c.runs])]),
    [
      ["alice", 1, [["検証ゲート ②：E2E が落ちた", 1]]],
      ["bob", 2, [["検証ゲート ②：E2E が落ちた", 2]]],
    ],
  );
  assert.doesNotMatch(formatTeamData(d), /題名/);
});

test("手元の記録と、そこから作った行だけでは、ページの数が同じになる", () => {
  const runs = [
    loaded("alice", 1, { attempts: [e2eFailed(1), passed(2)] }),
    loaded("bob", 2, { ...handedOff, attempts: [e2eFailed(1)] }),
    loaded("bob", 3, returned),
    loaded("alice", 4, {
      approval: {
        autoMerge: false,
        hits: [{ rule: "dependency_files", detail: "", items: [] }],
        changedFiles: 1,
        changedLines: 1,
      },
    }),
  ].map((l) => ({ ...l, run: { ...l.run, finishedAt: l.run.startedAt } }));
  const rows = runs.map((run) => rowOf(run) ?? assert.fail("行にならない"));
  const fromRows = build([], { runs: teamRunsOfRows(rows, REPO).runs });
  assert.equal(formatTeamData(fromRows), formatTeamData(build(runs)));
});

test("GitLab の行の URL を組み立て、work_items の URL とも同じ Issue にする", () => {
  const row = { ...rowOfRun(loaded("bob", 7)), forge: "gitlab" as const, pullRequest: 8 };
  const base = "https://gitlab.example.test/group/sub/app";
  const [run] = teamRunsOfRows(
    [{ ...row, repository: "gitlab.example.test/group/sub/app" }],
    `${base}/`,
  ).runs;
  assert.equal(run?.issue.url, `${base}/-/issues/7`);
  assert.equal(run?.pullRequest, `${base}/-/merge_requests/8`);
  assert.equal(issueKey(`${base}/-/work_items/7`), issueKey(run?.issue.url ?? ""));
});

test("新しい版の知らない原因の行があっても、ページは作れる", () => {
  const row = {
    ...rowOfRun(loaded("bob", 1)),
    cause: "constructor",
    attemptCauses: ["toString", "future.reason"],
    handOffRules: ["valueOf"],
  };
  const page = formatTeamPage(build([], { runs: teamRunsOfRows([row], REPO).runs }));
  assert.match(page, /future\.reason/);
  assert.match(page, /constructor/);
});

test("合わせた記録の数・読めない行・読めなかったことを、ページに出す", () => {
  const page = (change: Partial<TeamSources>) =>
    textOf(formatTeamPage(build([loaded("alice", 1)], { sources: { ...LOCAL_ONLY, ...change } })));
  assert.match(page({}), /このマシンの記録だけ/);
  const read = page({ collected: "read", otherClones: 2, otherRepositoryRows: 4 });
  assert.match(read, /このマシンと、ほかの 2 か所の記録/);
  assert.match(read, /ほかのリポジトリの実行 4 件は入れていません/);
  assert.doesNotMatch(read, /読めない行|読めなかった/);
  const partial = page({ collected: "read", unreadableRows: 3, unreadableRefs: 1 });
  assert.match(partial, /読めない行が 3 行、記録を読めない clone が 1 個あります/);
  assert.match(page({ collected: "failed" }), /このマシンの記録だけで作りました/);
});

test("題名を読めない Issue は、番号だけを出す", () => {
  const runs = teamRunsOfRows([rowOfRun(loaded("bob", 5))], REPO).runs;
  const page = formatTeamPage(build([], { runs }));
  assert.match(page, new RegExp(`<a href="${REPO}/issues/5"[^>]*>Issue #5</a>`));
  assert.doesNotMatch(page, /null|undefined/);
});
