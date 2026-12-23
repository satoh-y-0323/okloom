/** 部署と会社のページの数え方と、届いていない・数えられないものの出し方（dashboard-upper.ts・summary-send.ts） */
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildUpperDashboard, type Layer } from "./dashboard-upper.ts";
import { formatUpperPage } from "./dashboard-upper-html.ts";
import {
  type DepartmentSummary,
  type RepositorySummary,
  type Summary,
  summarizeDepartment,
  type Totals,
  zeroTotals,
} from "./summary.ts";
import { type Plan, parsePlan, sourceOf, summaryKey } from "./summary-send.ts";

const NOW = new Date("2026-12-23T05:00:00Z");
const PLAN: Plan = { name: null, monthlyBudgetUsd: null, expected: [] };
const totals = (over: Partial<Totals>): Totals => ({ ...zeroTotals(), ...over });

const repository = (name: string, over: Partial<RepositorySummary> = {}): RepositorySummary => ({
  v: 1,
  kind: "repository",
  repository: name,
  generatedAt: "2026-12-23T00:00:00.000Z",
  weeks: [{ start: "2026-12-21", totals: totals({ runs: 1, costUsd: 5 }), causes: [] }],
  months: [
    {
      start: "2026-12-01",
      totals: totals({
        runs: 4,
        clones: 2,
        costUsd: 12,
        issues: { ...zeroTotals().issues, auto_merged: 3, escalated: 1 },
        handedOffIssues: 1,
        base: { changes: 4, okloom: 3, verified: 2, unknown: 0 },
      }),
      causes: [{ id: "gate.e2e", runs: 2 }],
    },
  ],
  evals: [],
  ...over,
});
const build = (layer: Layer, summaries: readonly Summary[], plan: Partial<Plan> = {}) =>
  buildUpperDashboard({
    layer,
    arrived: { summaries, unreadable: 0, plan: { ...PLAN, ...plan } },
    month: "2026-12-01",
    now: NOW,
  });

test("届いていないリポジトリは 0 にせず、合計にも入れない", () => {
  const old = repository("github.com/acme/old", {
    generatedAt: "2026-11-20T00:00:00.000Z",
    weeks: [],
    months: [{ start: "2026-11-01", totals: totals({ costUsd: 99 }), causes: [] }],
  });
  const d = build("department", [repository("github.com/Acme/api"), old], {
    expected: ["github.com/acme/API", "github.com/acme/none"],
    monthlyBudgetUsd: 10,
  });
  assert.deepEqual(
    d.sources.map((s) => [s.name, s.totals?.costUsd ?? null]),
    [
      ["github.com/Acme/api", 12],
      ["github.com/acme/none", null],
      ["github.com/acme/old", null],
    ],
  );
  assert.equal(d.totals.costUsd, 12);
  assert.equal(d.trend.points.length, 13);
  assert.deepEqual(
    d.trend.points.slice(-2).map((p) => [p.start, p.counted]),
    [
      ["2026-12-14", 0],
      ["2026-12-21", 1],
    ],
  );
  const page = formatUpperPage(d);
  assert.match(page, /リポジトリ 3 件中 1 件の分/);
  assert.match(page, /まだ一度も届いていません/);
  assert.match(page, /数から誰の実行かがわかることがあります.*人の評価には使わないで/);
  assert.match(page, /この月の分はまだ届いていません/);
  assert.match(page, /月の予算を超えています/);
  assert.match(page, /75%<small>4 件中 3 件/);
});

test("変更を数えられなければ、検証の記録を 0% にしない", () => {
  const missing = repository("github.com/acme/api", {
    months: [{ start: "2026-12-01", totals: totals({ runs: 1, baseMissing: 1 }), causes: [] }],
  });
  assert.match(formatUpperPage(build("department", [missing])), /数えられません/);
});

test("採点は事例の組ごとに分け、原因は全リポジトリで足す", () => {
  const result = {
    okloomVersion: "0.3.0",
    harnessCommit: "c".repeat(40),
    dirty: false,
    cases: 2,
    runs: 4,
    matched: 3,
    costUsd: 1,
  };
  const evals = [
    { ...result, caseSet: "a".repeat(64), finishedAt: "2026-12-01T00:00:00Z" },
    { ...result, caseSet: "b".repeat(64), finishedAt: "2026-12-02T00:00:00Z" },
  ];
  const d = build("department", [
    repository("github.com/acme/api", { evals }),
    repository("github.com/acme/web", { evals: evals.slice(0, 1) }),
  ]);
  assert.deepEqual(
    d.evals.map((g) => [g.caseSet[0], g.results.length]),
    [
      ["b", 1],
      ["a", 2],
    ],
  );
  assert.deepEqual(
    d.causes.map(({ id, runs }) => [id, runs]),
    [["gate.e2e", 4]],
  );
});

test("失敗の原因は日本語の名前で出し、新しい版の知らない原因は id を添える", () => {
  const month = repository("github.com/acme/api").months[0];
  assert.ok(month);
  const causes = ["evaluator.fail", "evaluator.future"].map((id) => ({ id, runs: 1 }));
  const page = formatUpperPage(
    build("department", [repository("github.com/acme/api", { months: [{ ...month, causes }] })]),
  );
  assert.match(page, /<span>完了条件を満たさないと判定した<\/span>/);
  assert.doesNotMatch(page, /evaluator\.fail/);
  assert.match(
    page,
    /<span>この版では名前のわからない原因<\/span><small>evaluator\.future<\/small>/,
  );
});

test("会社のページにリポジトリの名前・原因・採点は出ず、名前はエスケープする", () => {
  const name = '<img src=x onerror="1">';
  const department = summarizeDepartment(
    name,
    [repository("github.com/acme/secret-api"), repository("github.com/acme/web")],
    NOW,
  );
  const d = build("company", [department]);
  assert.equal(d.sources[0]?.repositories, 2);
  assert.equal(d.totals.costUsd, 24);
  assert.equal(d.trend.points.length, 12);
  const page = formatUpperPage(d);
  assert.doesNotMatch(page + JSON.stringify(d), /secret-api|gate\.e2e/);
  assert.doesNotMatch(page, /<img/);
  assert.match(page, /&lt;img/);
});

test("推移は、最初に実行のあった期間から並べる。その後の実行のない期間は残し、一度もなければ届いた 0 を出す", () => {
  const monthsOf = (runs: readonly number[]) =>
    ["2026-09-01", "2026-10-01", "2026-11-01", "2026-12-01"].map((start, i) => ({
      start,
      totals: totals({ runs: runs[i] ?? 0 }),
      causes: [],
    }));
  const pageOf = (runs: readonly number[]) => {
    const one = repository("h.test/a", { months: monthsOf(runs) });
    return formatUpperPage(build("company", [summarizeDepartment("開発", [one], NOW)]));
  };
  const page = pageOf([0, 2, 0, 1]);
  assert.doesNotMatch(page, /2026年9月/);
  assert.match(page, /2026年10月.*リポジトリ 1・環境 0・実行 2/);
  assert.match(page, /2026年11月.*リポジトリ 0・環境 0・実行 0/);
  const unused = pageOf([0, 0, 0, 0]);
  assert.match(unused, /リポジトリ 0・環境 0・実行 0/);
  assert.doesNotMatch(unused, /まだ何も届いていません/);
});

test("同じ名前の部署が 2 つ届いたら、二重に数えていることがあると知らせる", () => {
  const one: DepartmentSummary = summarizeDepartment("開発", [repository("h.test/a")], NOW);
  const d = build("company", [one, one]);
  assert.deepEqual(d.duplicates, ["開発"]);
  assert.match(formatUpperPage(d), /二重に数えていることがあります：開発/);
});

test("計画の読めない項目だけを外し、理由を返す", () => {
  assert.deepEqual(parsePlan({ name: "開発", monthlyBudgetUsd: 5, expected: ["a", "a"] }), {
    plan: { name: "開発", monthlyBudgetUsd: 5, expected: ["a"] },
    problems: [],
  });
  const bad = parsePlan({ name: " x", monthlyBudgetUsd: -1, expected: [1], extra: 1 });
  assert.deepEqual(bad.plan, PLAN);
  assert.equal(bad.problems.length, 4);
  assert.equal(parsePlan([]).problems.length, 1);
});

test("同じリポジトリは、URL の書き方が違っても同じ鍵になる", () => {
  const keys = [
    "https://github.com/acme/dept.git",
    "git@github.com:acme/dept.git",
    "ssh://git@github.com/Acme/dept",
  ].map((url) => summaryKey(sourceOf(url)));
  assert.equal(new Set(keys).size, 1);
  assert.match(keys[0] ?? "", /^[0-9a-f]{16}$/);
});
