/**
 * 技術選定の流れ（`okloom tech`。docs/decisions.md「#345」）の E2E。新規アプリのリポジトリ（組織パックの推奨スタックの
 * stacks.json を写した設定だけがある）で、偽の gh の依頼の Issue から、足りない前提を質問し、書き込み権限のある人の
 * 答えで前提がそろうと、偽の claude（Web の読み取りだけを渡されたことを確かめる）の候補を確かめて並べ、PoC の
 * Issue（okloom poc の決まりで読める）を作って候補をコメントすることを確かめる。続けて、PoC で人が選ぶまでは待ち、
 * 選ばれたら（書き込み権限のない人の選びは使わない）選んだ構成を .okloom/stack.json にした PR を作って人に回す
 * こと、書き込み権限のない人の依頼は claude を起動せずに人に回すこと、「なし」を選んだら人に回すことを確かめる。
 * 本物の claude・Web・GitHub は呼ばない
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  LABEL_NEEDS_HUMAN,
  LABEL_NEEDS_REVIEW,
  LABEL_POC,
  LABEL_POC_DECIDED,
  LABEL_TECH,
  LABEL_TECH_DECIDED,
  LABEL_TECH_PROPOSED,
  LABEL_WAITING_INFO,
} from "./forge.ts";
import { type ComparisonData, comparisonComment, parsePocIssue } from "./poc.ts";
import { parseStackFile } from "./stack.ts";
import { PROPOSAL_MARKER, parseProposalData } from "./tech.ts";
import { type CliRun, fakeLogs, runCli } from "./testing/cli-run.ts";
import type { FakeCall, FakeRun } from "./testing/fake-claude.ts";
import type { FakeGhState } from "./testing/fake-gh.ts";

const baseEnv = (() => {
  const { NODE_TEST_CONTEXT: _, ...rest } = process.env;
  return rest;
})();
const fakeClaude = fileURLToPath(new URL("./testing/fake-claude.ts", import.meta.url));
const fakeGh = fileURLToPath(new URL("./testing/fake-gh.ts", import.meta.url));
const workDir = realpathSync.native(mkdtempSync(join(tmpdir(), "okloom-tech-e2e-")));
after(() => rmSync(workDir, { recursive: true, force: true }));

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function identity(repo: string): void {
  git(["config", "user.name", "okloom-test"], repo);
  git(["config", "user.email", "okloom-test@example.invalid"], repo);
  git(["config", "commit.gpgsign", "false"], repo);
}

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

// 新規アプリ：README と、組織パック（推奨スタックの stacks.json）を重ねる設定だけ
const seed = join(workDir, "seed");
const remote = join(workDir, "remote.git");
const user = join(workDir, "user");
mkdirSync(seed, { recursive: true });
git(["init", "--quiet", "--initial-branch=main"], seed);
identity(seed);
write(seed, {
  "README.md": "# new app\n",
  ".okloom/config.json": `${JSON.stringify({
    version: 1,
    packs: ["acme@1.0.0"],
    check: { commands: ["true"] },
    e2e: { commands: ["true"], evidence: ["e2e-results/"] },
    issueLabels: ["okloom"],
  })}\n`,
  ".okloom/packs/acme/1.0.0/okloom-pack.json": `${JSON.stringify({ version: 1, name: "acme", release: "1.0.0", settings: {} })}\n`,
  ".okloom/packs/acme/1.0.0/stacks.json": `${JSON.stringify({
    version: 1,
    stacks: [
      {
        name: "会社の標準 Web",
        description: "会社の標準の Web の構成",
        reason: "保守の担当がいる",
        language: "TypeScript",
        packageManager: "npm",
        frameworks: ["Fastify"],
      },
    ],
  })}\n`,
});
git(["add", "-A"], seed);
git(["commit", "--quiet", "-m", "init"], seed);
const mainCommit = git(["rev-parse", "HEAD"], seed);
git(["clone", "--quiet", "--bare", seed, remote], workDir);
git(["clone", "--quiet", remote, user], workDir);
identity(user);
const home = join(workDir, "home");

const TECH_BODY = `## ゴール
社内の備品を貸し出す Web アプリを作る

## 理由
いまは紙の台帳で、誰が借りているか探すのに時間がかかる

## 要件
- 備品の一覧と検索
- 貸し出しと返却の記録

## 非機能要件
利用者は 300 人ほど

## チームのスキル
TypeScript は全員が書ける
`;

const source = (url: string) => ({ url, title: "公式のページ", retrievedAt: "2026-12-01" });
const component = (
  name: string,
  version: string,
  sources = [source(`https://example.com/${name}`)],
) => ({
  name,
  version,
  supportUntil: "2028-04-30",
  vulnerabilities: "既知のものなし",
  sources,
});

/** 候補を出す claude：Go の案・Python の案・会社の標準に合う TypeScript の案の順に返す（並べ直されることを確かめる） */
const proposer: FakeRun = {
  expect: {
    promptIncludes: ["Okloom の技術選定の役", "会社の標準 Web", "node-typescript", "月 1 万円"],
  },
  structuredOutput: {
    candidates: [
      {
        name: "Go と標準ライブラリ",
        summary: "Go の標準ライブラリで API と画面を作る",
        language: component("Go", "1.26.0"),
        runtime: null,
        packageManager: null,
        frameworks: [],
        dependencies: [],
        databases: [component("PostgreSQL", "18.1")],
        tools: [],
        rationale: "動かす費用を抑えられる",
        fits: ["軽い"],
        misfits: ["チームが慣れていない"],
        risks: ["学ぶ時間"],
        recommendedStack: null,
      },
      {
        name: "Python と Django",
        summary: "Django の管理画面を使う",
        language: component("Python", "3.14.2"),
        runtime: null,
        packageManager: component("uv", "0.9.0"),
        frameworks: [component("Django", "6.0", [])],
        dependencies: [],
        databases: [component("PostgreSQL", "18.1")],
        tools: [],
        rationale: "管理画面がすぐできる",
        fits: ["一覧と検索"],
        misfits: ["Python は 1 人"],
        risks: ["保守"],
        recommendedStack: null,
      },
      {
        name: "TypeScript と Fastify",
        summary: "会社の標準の構成で作る",
        language: component("TypeScript", "5.9.3"),
        runtime: component("Node.js", "24.12.0"),
        packageManager: component("npm", "11.6.2"),
        frameworks: [component("Fastify", "5.6.2")],
        dependencies: [component("zod", "4.1.13")],
        databases: [component("PostgreSQL", "18.1")],
        tools: [component("Biome", "2.6.10")],
        rationale: "チームのスキルと会社の標準に合う",
        fits: ["全員が書ける"],
        misfits: ["重い計算"],
        risks: ["一覧の速さ"],
        recommendedStack: "会社の標準 Web",
      },
    ],
    perspectives: ["一覧と検索が動く", "貸し出しと返却を記録できる"],
    metrics: [{ name: "listMs", better: "lower", description: "一覧が出るまでの時間" }],
  },
  result: "候補を出しました",
  costUsd: 0.4,
};

const dir = join(workDir, "scenario");
mkdirSync(dir, { recursive: true });
const ghState = join(dir, "gh-state.json");
const script = join(dir, "claude-script.json");
writeFileSync(
  ghState,
  JSON.stringify({
    labels: [{ name: LABEL_TECH }],
    permissions: { maintainer: "admin", stranger: "read" },
    issues: [
      { number: 1, title: "備品の貸し出し", body: TECH_BODY, labels: [LABEL_TECH] },
      {
        number: 3,
        title: "外の人の依頼",
        body: TECH_BODY,
        labels: [LABEL_TECH],
        author: "stranger",
      },
      { number: 4, title: "見えない\u202e題名", body: TECH_BODY, labels: [LABEL_TECH] },
    ],
  } satisfies FakeGhState),
);
writeFileSync(script, JSON.stringify({ runs: [proposer] }));
const state = (): FakeGhState => JSON.parse(readFileSync(ghState, "utf8"));
const setState = (change: (value: FakeGhState) => void): void => {
  const value = state();
  change(value);
  writeFileSync(ghState, JSON.stringify(value));
};
const tech = (...args: string[]): CliRun =>
  runCli(["tech", ...args], {
    cwd: user,
    logs: fakeLogs({ ghState, script }),
    env: {
      ...baseEnv,
      OKLOOM_HOME: home,
      OKLOOM_GH: fakeGh,
      OKLOOM_FAKE_GH_STATE: ghState,
      OKLOOM_CLAUDE: fakeClaude,
      OKLOOM_FAKE_CLAUDE_SCRIPT: script,
    },
  });
const issueOf = (number: number) => {
  const issue = state().issues.find((i) => i.number === number);
  assert.ok(issue, `Issue #${number}`);
  return issue;
};
const claudeCalls = (): FakeCall[] =>
  existsSync(`${script}.calls.jsonl`)
    ? readFileSync(`${script}.calls.jsonl`, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as FakeCall)
    : [];

test("前提が足りなければ claude を起動せず、足りない項目だけを質問して待つ", () => {
  const result = tech("--issue", "1");
  assert.equal(result.status, 0, result.detail);
  const issue = issueOf(1);
  const question = (issue.comments ?? []).at(-1) ?? "";
  assert.match(question, /<!-- okloom:tech-question fields=budget -->/);
  assert.match(question, /### 予算/);
  assert.ok(!question.includes("備品"), "Issue の中身を引用しない");
  assert.ok(issue.labels.includes(LABEL_WAITING_INFO), issue.labels.join(", "));
  assert.equal(claudeCalls().length, 0);

  // 新しい答えがなければ、何も書かずに待つ
  const again = tech("--issue", "1");
  assert.equal(again.status, 0, again.detail);
  assert.equal(issueOf(1).comments?.length, 1);
  assert.equal(claudeCalls().length, 0);
});

test("答えに見えない文字があれば、使わずに人に回す（#481）", () => {
  setState((value) => {
    const issue = value.issues.find((i) => i.number === 1);
    assert.ok(issue);
    issue.replies = [{ body: "### 予算\n月 1 万円\u202e", createdAt: "2099-01-01T00:00:00Z" }];
  });
  const result = tech("--issue", "1");
  assert.equal(result.status, 1, result.detail);
  const issue = issueOf(1);
  assert.match(
    (issue.comments ?? []).at(-1) ?? "",
    /答えのコメント（[^）]+）の 2 行目：文字の向きを変える文字（U\+202E）/,
    result.detail,
  );
  assert.ok(issue.labels.includes(LABEL_NEEDS_HUMAN), result.detail);
  assert.equal(claudeCalls().length, 0, result.detail);
  // 人が確かめて、質問を待つ所に戻した後
  setState((value) => {
    const target = value.issues.find((i) => i.number === 1);
    assert.ok(target);
    target.labels = [LABEL_TECH, LABEL_WAITING_INFO];
    target.replies = [];
  });
});

test("書き込み権限のある人の答えで前提がそろうと、候補を確かめて並べ、PoC の Issue を作って候補をコメントする", () => {
  setState((value) => {
    const issue = value.issues.find((i) => i.number === 1);
    assert.ok(issue);
    issue.replies = [
      // 書き込み権限のない人の答えは使わない
      { body: "### 予算\nいくらでも", author: "stranger", createdAt: "2099-01-01T00:00:00Z" },
      { body: "### 予算\n月 1 万円", createdAt: "2099-01-02T00:00:00Z" },
    ];
  });
  const result = tech("--issue", "1");
  assert.equal(result.status, 0, result.detail);

  // claude には Web の読み取りだけを渡した（書き込み・コマンドのツールはない）
  const calls = claudeCalls();
  assert.equal(calls.length, 1, result.detail);
  const args = calls[0]?.args ?? [];
  assert.equal(args[args.indexOf("--tools") + 1], "WebSearch,WebFetch");
  assert.equal(args[args.indexOf("--allowedTools") + 1], "WebSearch,WebFetch");
  assert.ok(!calls[0]?.prompt.includes("いくらでも"), "権限のない人の答えを前提にしない");

  // PoC の Issue：okloom poc の決まりで読め、会社の標準に合う案 → スタックパックを使える案 → 残りの順
  const poc = state().issues.find((i) => i.labels.includes(LABEL_POC));
  assert.ok(poc, result.detail);
  assert.equal(poc.title, "PoC: 備品の貸し出し");
  const parsed = parsePocIssue(poc.body);
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.problems.join("\n"));
  assert.deepEqual(
    parsed.poc.options.map((o) => `${o.id}：${o.name}`),
    ["A：TypeScript と Fastify", "B：Python と Django", "C：Go と標準ライブラリ"],
  );
  assert.deepEqual(parsed.poc.metrics, [{ name: "listMs", better: "lower" }]);

  // 依頼の Issue：候補のコメントと印
  const issue = issueOf(1);
  const comment = (issue.comments ?? []).find((c) => c.startsWith(PROPOSAL_MARKER));
  assert.ok(comment, result.detail);
  assert.match(
    comment,
    /\| A：TypeScript と Fastify \| .* \| 会社の標準 Web（acme） \| node-typescript \| 対応 \|/,
  );
  assert.match(comment, /\| C：Go と標準ライブラリ \| .* \| — \| — \| パックなし/);
  assert.match(comment, /Django の最新の安定版「6.0」に出典がないので「不明」にしました/);
  assert.equal(parseProposalData(comment)?.pocIssue, poc.number);
  assert.ok(issue.labels.includes(LABEL_TECH_PROPOSED), issue.labels.join(", "));
  assert.ok(!issue.labels.includes(LABEL_WAITING_INFO), issue.labels.join(", "));
});

test("PoC で人が選ぶまでは待ち、選ばれたら選んだ構成を .okloom/stack.json にした PR を作って人に回す", () => {
  const waiting = tech("--issue", "1");
  assert.equal(waiting.status, 0, waiting.detail);
  assert.match(waiting.stdout, /で人が案を選ぶのを待っています/);
  assert.equal((state().pullRequests ?? []).length, 0);

  const poc = state().issues.find((i) => i.labels.includes(LABEL_POC));
  assert.ok(poc);
  const data: ComparisonData = {
    version: 1,
    discardDate: "2099-12-31",
    smokeSource: "worker",
    metrics: [{ name: "listMs", better: "lower" }],
    results: [
      { option: "A", name: "TypeScript と Fastify", metrics: { listMs: 80 } },
      { option: "B", name: "Python と Django", metrics: { listMs: 120 } },
      { option: "C", name: "Go と標準ライブラリ", metrics: { listMs: 60 } },
    ].map((r) => ({
      ...r,
      status: "passed" as const,
      reason: null,
      branch: `okloom/poc-${poc.number}-${r.option.toLowerCase()}-x`,
      commit: null,
      screenshots: [],
      costUsd: 1,
      durationMs: 1000,
      summary: "動いた",
    })),
  };
  setState((value) => {
    const p = value.issues.find((i) => i.number === poc.number);
    assert.ok(p);
    p.labels = [LABEL_POC, LABEL_POC_DECIDED];
    p.comments = [comparisonComment(data, { branch: () => null, file: () => null })];
    p.commentedAt = ["2099-02-01T00:00:00Z"];
    p.replies = [
      {
        body: "## 選んだ案\nC\n\n## 理由\n速い",
        author: "stranger",
        createdAt: "2099-02-02T00:00:00Z",
      },
      {
        body: "## 選んだ案\nA\n\n## 理由\nチームが書けて、会社の標準に合う",
        createdAt: "2099-02-03T00:00:00Z",
      },
    ];
  });

  const result = tech("--issue", "1");
  assert.equal(result.status, 0, result.detail);
  const pr = (state().pullRequests ?? []).find((p) => p.head.startsWith("okloom/tech-1-"));
  assert.ok(pr, result.detail);
  assert.equal(pr.base, "main");
  assert.ok(pr.labels?.includes(LABEL_NEEDS_REVIEW), pr.labels?.join(", "));
  assert.match(pr.body, /Closes #1/);
  assert.match(pr.body, /案 A「TypeScript と Fastify」/);
  assert.match(pr.body, /チームが書けて、会社の標準に合う/);
  assert.match(pr.body, /## 新規アプリの骨組みの Issue の下書き/);
  assert.match(pr.body, /`node-typescript`/);
  assert.match(pr.body, new RegExp(`docs/adr/${poc.number}-poc\\.md`));

  const stack = parseStackFile(JSON.parse(git(["show", `${pr.head}:.okloom/stack.json`], remote)));
  assert.ok(stack.ok, stack.ok ? "" : stack.reason);
  const s = stack.value.projects[0]?.stacks[0];
  assert.equal(s?.ecosystem, "node");
  assert.equal(s?.language.name, "typescript");
  assert.deepEqual(
    s?.frameworks.map((f) => f.name),
    ["fastify"],
  );
  assert.notEqual(stack.value.confirmedAt, null);
  assert.equal(git(["rev-parse", "main"], remote), mainCommit, "main は進めない");

  const issue = issueOf(1);
  assert.ok(issue.labels.includes(LABEL_TECH_DECIDED), issue.labels.join(", "));
  assert.ok(!issue.labels.includes(LABEL_TECH_PROPOSED), issue.labels.join(", "));

  // もう一度動かしても、PR を作り直さない
  const again = tech("--issue", "1");
  assert.equal(again.status, 0, again.detail);
  assert.equal((state().pullRequests ?? []).length, 1);
  assert.equal(claudeCalls().length, 1);
});

test("「なし」を選んだときと、案を選ぶコメントに見えない文字があるとき（#481）は、人に回し、PR を作らない", () => {
  setState((value) => {
    const issue = value.issues.find((i) => i.number === 1);
    assert.ok(issue);
    issue.labels = [LABEL_TECH, LABEL_TECH_PROPOSED];
    const poc = value.issues.find((i) => i.labels.includes(LABEL_POC));
    assert.ok(poc);
    poc.replies = [
      { body: "## 選んだ案\nなし\n\n## 理由\nどれも合わない", createdAt: "2099-02-04T00:00:00Z" },
    ];
  });
  const result = tech("--issue", "1");
  assert.equal(result.status, 1, result.detail);
  const issue = issueOf(1);
  assert.ok(issue.labels.includes(LABEL_NEEDS_HUMAN), issue.labels.join(", "));
  assert.match((issue.comments ?? []).at(-1) ?? "", /どの案も選ばれませんでした/);
  // 選ぶコメントに見えない文字があれば、中身を使わずに人に回す（#481）
  setState((value) => {
    const target = value.issues.find((i) => i.number === 1);
    const poc = value.issues.find((i) => i.labels.includes(LABEL_POC));
    assert.ok(target && poc?.replies?.[0]);
    target.labels = [LABEL_TECH, LABEL_TECH_PROPOSED];
    poc.replies = [{ ...poc.replies[0], body: `${poc.replies[0].body}\u202e` }];
  });
  const hidden = tech("--issue", "1");
  assert.equal(hidden.status, 1, hidden.detail);
  assert.match(
    (issueOf(1).comments ?? []).at(-1) ?? "",
    /案を選ぶコメントの 5 行目：文字の向きを変える文字（U\+202E）/,
    hidden.detail,
  );
  assert.equal((state().pullRequests ?? []).length, 1);
});

test("書き込み権限のない人の依頼と、見えない文字のある依頼（#481）は、claude を起動せずに人に回す", () => {
  const before = claudeCalls().length;
  for (const [number, reason] of [
    [3, /書き込み権限/],
    [4, /題名の 1 行目：文字の向きを変える文字（U\+202E）/],
  ] as const) {
    const result = tech("--issue", String(number));
    assert.equal(result.status, 1, result.detail);
    const issue = issueOf(number);
    assert.ok(issue.labels.includes(LABEL_NEEDS_HUMAN), issue.labels.join(", "));
    assert.match((issue.comments ?? []).at(-1) ?? "", reason, result.detail);
    assert.equal(claudeCalls().length, before, result.detail);
  }
});
