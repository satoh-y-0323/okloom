import assert from "node:assert/strict";
import { test } from "node:test";
import { APPROVAL_RULES } from "./approval.ts";
import {
  buildTeamDashboard,
  type DashboardInput,
  formatTeamData,
  stuckCandidates,
  type WaitingInput,
} from "./dashboard.ts";
import { escapeHtml, formatTeamPage } from "./dashboard-html.ts";
import { LABEL_NEEDS_HUMAN } from "./forge.ts";
import type { AttemptRecord, LoadedRun, RunRecord } from "./records.ts";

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

function build(runs: LoadedRun[], change: Partial<DashboardInput> = {}) {
  return buildTeamDashboard({
    runs,
    skippedRuns: 0,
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
  assert.match(page, /参考値：実行 4 件（環境のせいで止まった 1 件を含む）/);
  assert.match(page, /検証ゲート ②：E2E が落ちた 2 件（実行 4 件のうち）/);
  assert.match(page, /人の評価には使わないでください/);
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
  const section = page.slice(page.indexOf("起動した人ごとの手がかり"));
  assert.doesNotMatch(section, /[%％$]|順位/);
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
  assert.match(page, /3 件以上/);
  assert.match(page, /読めなかったものがあり/);
  assert.match(page, /この期間に始めた実行はありません/);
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
    stuckCandidates(runs).map((run) => run.issue.number),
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

test("記録がなくてもページができる", () => {
  const page = formatTeamPage(build([]));
  assert.match(page, /この期間に始めた実行はありません/);
  assert.match(page, /<\/html>\n$/);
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
