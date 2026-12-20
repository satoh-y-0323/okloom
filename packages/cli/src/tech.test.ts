import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { decideAnswers, parseFields } from "./field-questions.ts";
import { LABEL_TECH } from "./forge.ts";
import { questionComment } from "./incident-questions.ts";
import { parsePocIssue } from "./poc.ts";
import { parseStackFile } from "./stack.ts";
import { loadPacks } from "./stack-pack.ts";
import {
  discardDateOf,
  type OrgStack,
  PROPOSAL_MARKER,
  packSummary,
  parsePackStacks,
  parseProposalData,
  parseTechBody,
  parseTechDraft,
  pocIssueBody,
  proposalComment,
  renderTechTemplate,
  TECH_FIELDS,
  TECH_QUESTION_MARKER,
  type TechFields,
  techStackFile,
  UNKNOWN,
} from "./tech.ts";
import type { IssueComment } from "./trust.ts";

const now = new Date("2026-12-21T00:00:00Z");
const packs = loadPacks();

const BODY = `## ゴール
備品の貸し出しアプリ

## 理由
表計算で管理している

## 要件
- 一覧と検索

## 非機能要件
不明

## 予算
月 1 万円

## チームのスキル
TypeScript
`;

const source = {
  url: "https://nodejs.org/en/about/previous-releases",
  title: "Node.js Releases",
  retrievedAt: "2026-12-21",
};

function component(name: string, version = "1.0.0", sources = [source]) {
  return { name, version, supportUntil: "2027-04-30", vulnerabilities: "既知のものなし", sources };
}

function candidate(name: string, language: string, extra: Record<string, unknown> = {}) {
  return {
    name,
    summary: `${name} で作る`,
    language: component(language, "5.9"),
    runtime: language === "TypeScript" ? component("Node.js", "24.12.0") : null,
    packageManager: language === "TypeScript" ? component("npm", "11.6.0") : null,
    frameworks: [],
    dependencies: [],
    databases: [component("PostgreSQL", "18.1")],
    tools: [],
    rationale: "チームのスキルに合う",
    fits: ["速く作れる"],
    misfits: ["重い計算"],
    risks: ["性能"],
    recommendedStack: null,
    ...extra,
  };
}

function draft(candidates: unknown[]) {
  return {
    candidates,
    perspectives: ["一覧が出る"],
    metrics: [{ name: "listMs", better: "lower", description: "一覧が出るまでの時間" }],
  };
}

const orgStacks: OrgStack[] = [
  {
    pack: "company",
    name: "社の標準 Web",
    description: "社の標準",
    reason: "保守の人がいる",
    language: "TypeScript",
    packageManager: "npm",
    frameworks: ["Fastify"],
    databases: [],
    tools: [],
  },
];

test("依頼のテンプレート（.github/ISSUE_TEMPLATE/tech.yml）は、項目の一覧から作ったものと同じ", () => {
  const file = fileURLToPath(new URL("../../../.github/ISSUE_TEMPLATE/tech.yml", import.meta.url));
  assert.equal(readFileSync(file, "utf8"), renderTechTemplate(LABEL_TECH));
});

test("依頼の本文から前提を読み、足りない必須項目だけを挙げる。「不明」は埋まったとみなす", () => {
  const parsed = parseTechBody(BODY);
  assert.deepEqual(parsed.missing, []);
  assert.equal(parsed.fields.nonFunctional, "不明");
  const short = parseTechBody(
    BODY.replace("## 予算\n月 1 万円\n", "").replace(
      "TypeScript",
      "TypeScript と React は全員が書ける。Python は 1 人",
    ),
  );
  assert.deepEqual(
    short.missing.map((m) => [m.id, m.reason]),
    [
      ["budget", "no_heading"],
      ["skills", "placeholder"],
    ],
  );
});

test("技術選定の質問は、障害の質問の印を数えない（印の名前で分ける）", () => {
  const parsed = parseFields(BODY.replace("## 予算\n月 1 万円\n", ""), TECH_FIELDS);
  const incidentQuestion: IssueComment = {
    id: "c1",
    body: questionComment({
      missing: [{ id: "what", label: "起きたこと", reason: "empty" }],
      number: 1,
      maxQuestions: 3,
      answerWaitDays: 14,
      waitingLabel: "okloom:waiting-info",
    }),
    author: { login: "maintainer", type: "User" },
    editors: [],
    createdAt: "2026-12-20T00:00:00Z",
  } as unknown as IssueComment;
  const decision = decideAnswers({
    fields: TECH_FIELDS,
    marker: TECH_QUESTION_MARKER,
    parsed,
    comments: [incidentQuestion],
    commentsComplete: true,
    permissions: new Map([["maintainer", "admin"]]),
    now,
    answerWaitDays: 14,
    maxQuestions: 3,
  });
  assert.equal(decision.kind, "ask");
  assert.equal(decision.kind === "ask" ? decision.number : 0, 1);
});

test("候補を確かめ、組織の推奨に合う案 → 同梱のスタックパックを使える案 → 残りの順に並べて A・B・C を振る", () => {
  const result = parseTechDraft(
    draft([
      candidate("Go で作る", "Go"),
      candidate("Python で作る", "Python", {
        packageManager: component("uv", "0.9.0"),
      }),
      candidate("社の標準で作る", "TypeScript", {
        frameworks: [component("Fastify", "5.6.0")],
        recommendedStack: "社の標準 Web",
      }),
    ]),
    { now, orgStacks, packs },
  );
  assert.ok(result.ok, result.ok ? "" : result.problems.join("\n"));
  const c = result.value.candidates;
  assert.deepEqual(
    c.map((x) => [x.id, x.name, x.recommended?.name ?? null, x.packs, x.ecosystem]),
    [
      ["A", "社の標準で作る", "社の標準 Web", ["node-typescript"], "node"],
      ["B", "Python で作る", null, ["python-uv"], "python"],
      ["C", "Go で作る", null, [], "other"],
    ],
  );
});

test("出典のない値と、https でない・未来の・読めない取得日の出典は使わず「不明」にして、直したことを残す", () => {
  const result = parseTechDraft(
    draft([
      candidate("A 案", "TypeScript", {
        frameworks: [component("Fastify", "5.6.0", [])],
        dependencies: [
          component("zod", "4.1.0", [
            { url: "http://example.com", title: "x", retrievedAt: "2026-12-21" },
            { url: "https://zod.dev", title: "Zod", retrievedAt: "2099-01-01" },
            { url: "https://zod.dev", title: "Zod", retrievedAt: "12/21" },
          ]),
        ],
      }),
      candidate("B 案", "Python"),
    ]),
    { now, orgStacks: [], packs },
  );
  assert.ok(result.ok, result.ok ? "" : result.problems.join("\n"));
  const a = result.value.candidates.find((x) => x.name === "A 案");
  assert.ok(a);
  assert.deepEqual(
    [a.frameworks[0]?.version, a.frameworks[0]?.supportUntil, a.dependencies[0]?.version],
    [UNKNOWN, UNKNOWN, UNKNOWN],
  );
  assert.equal(a.dependencies[0]?.sources.length, 0);
  assert.equal(a.language.version, "5.9");
  assert.ok(
    result.value.corrections.some((t) => t.includes("Fastify の最新の安定版「5.6.0」に出典がない")),
    result.value.corrections.join("\n"),
  );
});

test("推奨の一覧にない名前と、言語・フレームワークの合わない推奨は推奨として扱わない", () => {
  const result = parseTechDraft(
    draft([
      candidate("合わない", "TypeScript", { recommendedStack: "社の標準 Web" }),
      candidate("ない名前", "Python", { recommendedStack: "どこにもない" }),
    ]),
    { now, orgStacks, packs },
  );
  assert.ok(result.ok);
  assert.ok(result.value.candidates.every((x) => x.recommended === null));
  assert.equal(result.value.corrections.length, 2, result.value.corrections.join("\n"));
});

test("案の数・名前・指標が決まりと違えば、問題をすべて返す", () => {
  const result = parseTechDraft(
    {
      candidates: [candidate("一つだけ", "TypeScript")],
      perspectives: [],
      metrics: [{ name: "1bad", better: "lower", description: "x" }],
    },
    { now, orgStacks: [], packs },
  );
  assert.equal(result.ok, false);
  const problems = result.ok ? [] : result.problems;
  assert.ok(
    problems.some((p) => p.startsWith("candidates: 候補を 2〜3 案")),
    problems.join("\n"),
  );
  assert.ok(
    problems.some((p) => p.startsWith("metrics[0].name")),
    problems.join("\n"),
  );
  assert.ok(
    problems.some((p) => p.startsWith("metrics: 測る指標")),
    problems.join("\n"),
  );
});

test("PoC の Issue の本文は okloom poc の決まりで読め、捨てる日は 30 日後", () => {
  const result = parseTechDraft(
    draft([candidate("C#", "C#"), candidate("TS で `作る`", "TypeScript")]),
    { now, orgStacks: [], packs },
  );
  assert.ok(result.ok);
  const fields = parseTechBody(BODY).fields as TechFields;
  const body = pocIssueBody({ techIssue: 5, fields, proposal: result.value, now });
  const poc = parsePocIssue(body);
  assert.ok(poc.ok, poc.ok ? "" : poc.problems.join("\n"));
  assert.deepEqual(
    poc.poc.options.map((o) => [o.id, o.name]),
    [
      ["A", "TS で '作る'"],
      ["B", "C"],
    ],
  );
  assert.deepEqual(poc.poc.metrics, [{ name: "listMs", better: "lower" }]);
  assert.equal(poc.poc.discardDate, discardDateOf(now));
  assert.equal(discardDateOf(now), "2027-01-20");
  assert.match(poc.poc.references, /#5/);
});

test("候補のコメントに埋めた JSON を読み直せる（文の中の --> で抜け出さない）", () => {
  const result = parseTechDraft(
    draft([candidate("A --> <b>案</b>", "TypeScript"), candidate("B", "Python")]),
    { now, orgStacks: [], packs },
  );
  assert.ok(result.ok);
  const body = proposalComment(
    { version: 1, pocIssue: 9, proposal: result.value },
    "https://example.com/9",
  );
  assert.ok(body.startsWith(PROPOSAL_MARKER));
  const data = parseProposalData(body);
  assert.equal(data?.pocIssue, 9);
  assert.deepEqual(
    data?.proposal.candidates.map((c) => c.name),
    result.value.candidates.map((c) => c.name),
  );
  assert.match(body, /\| A：A --> <b>案<\/b> \|/);
  assert.match(
    body,
    /\[Node.js Releases\]\(https:\/\/nodejs.org\/en\/about\/previous-releases\)（2026-12-21 取得）/,
  );
});

test("選んだ候補を .okloom/stack.json の形にし、Okloom が検出しない言語は ecosystem other にする（#346）", () => {
  const result = parseTechDraft(
    draft([
      candidate("TS", "TypeScript", { frameworks: [component("Fastify", UNKNOWN, [])] }),
      candidate("Go", "Go"),
    ]),
    { now, orgStacks: [], packs },
  );
  assert.ok(result.ok);
  const [ts, go] = result.value.candidates;
  assert.ok(ts && go);
  const file = techStackFile(ts, now);
  const parsed = parseStackFile(JSON.parse(JSON.stringify(file)));
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.reason);
  const stack = file.projects[0]?.stacks[0];
  assert.equal(stack?.ecosystem, "node");
  assert.deepEqual(stack?.runtime?.version, { status: "manual", value: "24.12.0" });
  assert.deepEqual(stack?.frameworks[0], {
    name: "fastify",
    version: { status: "unknown" },
    evidence: [],
  });
  assert.equal(file.confirmedAt, now.toISOString());
  const goFile = techStackFile(go, now);
  assert.equal(go.ecosystem, "other");
  assert.equal(goFile.projects[0]?.stacks[0]?.ecosystem, "other");
  assert.equal(goFile.projects[0]?.stacks[0]?.language.name, "go");
  assert.deepEqual(goFile.projects[0]?.unsupported, []);
  const goParsed = parseStackFile(JSON.parse(JSON.stringify(goFile)));
  assert.ok(goParsed.ok, goParsed.ok ? "" : goParsed.reason);
  assert.match(packSummary(ts, packs, now), /node-typescript/);
  assert.match(packSummary(go, packs, now), /この言語のものはありません/);
});

test("組織パックの stacks.json の形を確かめる", () => {
  assert.deepEqual(
    parsePackStacks({
      version: 1,
      stacks: [
        { name: "標準", description: "d", reason: "r", language: "Python", frameworks: ["Django"] },
      ],
    }),
    {
      ok: true,
      value: [
        {
          name: "標準",
          description: "d",
          reason: "r",
          language: "Python",
          packageManager: null,
          frameworks: ["Django"],
          databases: [],
          tools: [],
        },
      ],
    },
  );
  const bad = parsePackStacks({
    version: 2,
    stacks: [{ name: "x", language: "", extra: 1, frameworks: "Django" }, { name: "x" }],
  });
  assert.equal(bad.ok, false);
  const problems = bad.ok ? [] : bad.problems;
  for (const expected of [
    "version: 1 にしてください",
    "stacks[0].extra: 知らないキーです",
    "stacks[0].language: 空でない文字列にしてください",
    "stacks[0].frameworks: 空でない文字列の配列にしてください",
    "stacks: 同じ name が 2 回あります（x）",
  ]) {
    assert.ok(problems.includes(expected), `${expected}\n${problems.join("\n")}`);
  }
});
