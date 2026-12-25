import assert from "node:assert/strict";
import { test } from "node:test";
import type { ComparisonData, LinkOf, PocIssue } from "./poc.ts";
import {
  adrDocument,
  adrPullRequestBody,
  allFailedComment,
  answeredInvalidIds,
  COMPARISON_MARKER,
  comparisonComment,
  invalidChoiceComment,
  isPastDiscardDate,
  optionOfBranch,
  parseChoice,
  parseComparisonData,
  parsePocIssue,
  parseSmokeFile,
  pocBranchOf,
  pocSections,
  pocWorkerSection,
  readMetrics,
  smokeSourceOf,
} from "./poc.ts";

const BODY = `## ゴール
一覧の表示を速くする

## 理由
遅いと言われている

## 案
### A：素の HTML
サーバーで描く

### B：クライアントで描く

## 比べる観点と指標
- 表示が崩れない
- \`firstPaintMs\`：小さいほうがよい
- \`items\`：大きいほうがよい

## 捨てる日
2099-12-31
`;

function parsed(body = BODY): PocIssue {
  const result = parsePocIssue(body);
  assert.ok(result.ok, JSON.stringify(result));
  return result.poc;
}

test("PoC の Issue から、案・指標・捨てる日を読む", () => {
  const poc = parsed();
  assert.deepEqual(
    poc.options.map((o) => [o.id, o.name, o.description]),
    [
      ["A", "素の HTML", "サーバーで描く"],
      ["B", "クライアントで描く", ""],
    ],
  );
  assert.deepEqual(poc.metrics, [
    { name: "firstPaintMs", better: "lower" },
    { name: "items", better: "higher" },
  ]);
  assert.equal(poc.discardDate, "2099-12-31");
  assert.deepEqual(poc.smoke, []);
});

test("スモークテストの欄は、コードブロックの中の 1 行を 1 コマンドとして読む", () => {
  const poc = parsed(`${BODY}\n## スモークテスト\n\`\`\`\nnpm ci\n\nnode smoke.mjs\n\`\`\`\n`);
  assert.deepEqual(poc.smoke, ["npm ci", "node smoke.mjs"]);
  const bad = parsePocIssue(`${BODY}\n## スモークテスト\nnode smoke.mjs\n`);
  assert.equal(bad.ok, false);
});

test("足りない見出し・案の数・指標の向き・日付の誤りを、すべて返す", () => {
  const result = parsePocIssue(`## ゴール
x

## 案
### A：一つだけ

## 比べる観点と指標
- \`speed\`
- 見た目

## 捨てる日
2099-02-30
`);
  assert.equal(result.ok, false);
  if (result.ok) return;
  const text = result.problems.join("\n");
  assert.match(text, /「理由」/);
  assert.match(text, /2〜4 個/);
  assert.match(text, /`speed` に、「大きいほうがよい」か「小さいほうがよい」/);
  assert.match(text, /YYYY-MM-DD/);
});

test("コードブロックの中の見出しは案に数えない", () => {
  const body = BODY.replace("サーバーで描く", "```\n### C：コードの中\n```");
  assert.deepEqual(
    parsed(body).options.map((o) => o.id),
    ["A", "B"],
  );
});

test("捨てる日の当日はまだ過ぎていない", () => {
  assert.equal(isPastDiscardDate("2026-12-20", new Date("2026-12-20T23:59:00Z")), false);
  assert.equal(isPastDiscardDate("2026-12-20", new Date("2026-12-21T00:00:00Z")), true);
});

test("試作のブランチの名前から案の文字を読み、別の Issue のブランチは読まない", () => {
  const branch = pocBranchOf(7, "A", "20261220T000000Z-abcdef");
  assert.equal(branch, "okloom/poc-7-a-20261220T000000Z-abcdef");
  assert.equal(optionOfBranch(7, branch), "A");
  assert.equal(optionOfBranch(70, branch), null);
  assert.equal(optionOfBranch(7, "okloom/poc-70-a-x"), null);
});

test("スモークテストは Issue → 設定の E2E → 作業役の順で決める", () => {
  const poc = parsed();
  assert.equal(smokeSourceOf({ ...poc, smoke: ["x"] }, ["npm run e2e"]), "issue");
  assert.equal(smokeSourceOf(poc, ["npm run e2e"]), "config");
  assert.equal(smokeSourceOf(poc, []), "worker");
  assert.equal(smokeSourceOf(poc, null), "worker");
});

test("作業役が書くスモークテストのときだけ、その中身を完了条件に入れる", () => {
  const poc = parsed();
  const option = poc.options[0];
  assert.ok(option !== undefined);
  const worker = pocSections({ number: 7 }, poc, option, "worker");
  const issue = pocSections({ number: 7 }, poc, option, "issue");
  assert.equal(worker.done.split("\n").length, 6);
  assert.equal(issue.done.split("\n").length, 5);
  assert.match(worker.done, /poc\/smoke\.json/);
  assert.doesNotMatch(issue.done, /poc\/smoke\.json/);
  assert.match(worker.goal, /案 A「素の HTML」/);
  assert.match(worker.goal, /サーバーで描く/);
  assert.match(
    pocWorkerSection({ poc, source: "issue", smokeCommands: ["node smoke.mjs"] }),
    /変えられません（Issue に書いたもの）[\s\S]*`node smoke\.mjs`/,
  );
});

test("poc/smoke.json は setup・smoke・measure の文字列の配列だけを受け付ける", () => {
  assert.deepEqual(parseSmokeFile('{"smoke": ["node s.mjs"]}'), {
    ok: true,
    value: { setup: [], smoke: ["node s.mjs"], measure: [] },
  });
  assert.equal(parseSmokeFile('{"smoke": [""]}').ok, false);
  assert.equal(parseSmokeFile('{"run": ["x"]}').ok, false);
  assert.equal(parseSmokeFile("[]").ok, false);
  assert.equal(parseSmokeFile("{").ok, false);
});

test("metrics.json の数でない値と、読めないファイルは null にする", () => {
  const metrics = parsed().metrics;
  assert.deepEqual(readMetrics('{"firstPaintMs": 12.5, "items": "3"}', metrics), {
    firstPaintMs: 12.5,
    items: null,
  });
  assert.deepEqual(readMetrics(null, metrics), { firstPaintMs: null, items: null });
  assert.deepEqual(readMetrics("{", metrics), { firstPaintMs: null, items: null });
});

const links: LinkOf = {
  branch: (branch) => `https://example.test/tree/${branch}`,
  file: (branch, path) => `https://example.test/blob/${branch}/${path}?raw=true`,
};

function data(): ComparisonData {
  return {
    version: 1,
    discardDate: "2099-12-31",
    smokeSource: "worker",
    metrics: parsed().metrics,
    results: [
      {
        option: "A",
        name: "素の HTML",
        status: "passed",
        reason: null,
        branch: "okloom/poc-7-a-x",
        commit: "abc",
        metrics: { firstPaintMs: 120, items: 3 },
        screenshots: ["poc/evidence/a.png"],
        costUsd: 0.5,
        durationMs: 90_000,
        summary: "作った <script>",
      },
      {
        option: "B",
        name: "クライアントで描く",
        status: "passed",
        reason: null,
        branch: "okloom/poc-7-b-x",
        commit: "def",
        metrics: { firstPaintMs: 300, items: 5 },
        screenshots: [],
        costUsd: null,
        durationMs: null,
        summary: "",
      },
      {
        option: "C",
        name: "作れなかった案",
        status: "failed",
        reason: "スモークテストが落ちた",
        branch: null,
        commit: null,
        metrics: { firstPaintMs: 1, items: null },
        screenshots: [],
        costUsd: null,
        durationMs: null,
        summary: "",
      },
    ],
  };
}

test("証拠が多くても、選び方と埋めた JSON を残し、案ごとに 20 件までと残りの数を書く（#447）", () => {
  const names = (count: number, long = 0) =>
    Array.from({ length: count }, (_, i) => `poc/evidence/${"x".repeat(long)}${i}.json`);
  const many = (count: number, long: number, summary: string): ComparisonData => {
    const base = data();
    return {
      ...base,
      results: base.results.map((r) => ({
        ...r,
        summary,
        screenshots: names(count, long),
        withheld: names(count, long).map((path) => ({ path, reasons: ["手元の絶対パス"] })),
      })),
    };
  };
  const comment = comparisonComment(many(1200, 0, ""), links);
  assert.match(comment, /ブランチに載せなかった証拠は、ほか 1180 件/);
  assert.match(comment, /スクリーンショットは、ほか 1180 件/);
  assert.equal(comment.match(/- ブランチに載せなかった証拠: /g)?.length, 60);
  for (const text of [comment, comparisonComment(many(1200, 3000, "あ".repeat(50_000)), links)]) {
    assert.ok(text.length <= 60_000, String(text.length));
    assert.match(text, /## 選び方/);
    assert.equal(parseComparisonData(text)?.results.length, 3);
  }
});

test("コメントに並べる証拠の名前は、囲みを抜ける文字を置き換える（#447）", () => {
  const base = data();
  const path = "poc/evidence/a`\n\n# x\n![y](https://example.test/z.png)";
  const comment = comparisonComment(
    {
      ...base,
      results: base.results.map((r) => ({
        ...r,
        screenshots: [path],
        withheld: [{ path, reasons: ["秘密の値"] }],
      })),
    },
    { branch: () => null, file: () => null },
  );
  // 埋めた JSON より前には、名前の中の見出しや画像を行として出さない
  const shown = comment.slice(0, comment.indexOf("## 選び方"));
  assert.ok(!/^# x|^!\[y\]/m.test(shown), shown);
  assert.match(shown, /載せなかった証拠: `poc\/evidence\/a\?\?\?# x/);
});

test("すべての案が作れなかったときも、載せなかった証拠を案ごとに書く（#447）", () => {
  const base = data();
  const comment = allFailedComment(
    {
      ...base,
      results: base.results.map((r) => ({
        ...r,
        status: "failed" as const,
        branch: null,
        reason: "push しませんでした",
        withheld: [{ path: "poc/evidence/note.log", reasons: ["秘密の値"] }],
      })),
    },
    links,
  );
  assert.equal(comment.match(/ブランチに載せなかった証拠: `poc\/evidence\/note\.log`/g)?.length, 3);
  assert.doesNotMatch(comment, /合格しなかったので/);
});

test("比べた表は、合格した試作の中でいちばんよい値を太字にする", () => {
  const comment = comparisonComment(data(), links);
  assert.ok(comment.startsWith(COMPARISON_MARKER));
  assert.match(comment, /\| A：素の HTML \| 動いた \| \*\*120\*\* \| 3 \| \$0\.50 \| 2 分 \|/);
  assert.match(comment, /\| B：クライアントで描く \| 動いた \| 300 \| \*\*5\*\* \|/);
  // 作れなかった試作の値は、いちばんよい値に数えない
  assert.match(comment, /\| C：作れなかった案 \| 作れなかった \| 1 \| — \|/);
  assert.match(comment, /作れませんでした：スモークテストが落ちた/);
  assert.match(
    comment,
    /!\[poc\/evidence\/a\.png\]\(https:\/\/example\.test\/blob\/okloom\/poc-7-a-x\/poc\/evidence\/a\.png\?raw=true\)/,
  );
  assert.match(comment, /> 作った <script>/);

  // 合格した試作が 1 つだけなら、比べるものがないので太字にしない
  const all = data();
  const single = comparisonComment(
    { ...all, results: all.results.filter((r) => r.option !== "B") },
    links,
  );
  assert.match(single, /\| A：素の HTML \| 動いた \| 120 \| 3 \|/);
});

test("比べた結果のコメントに埋めた JSON を読み戻せ、HTML のコメントから抜け出さない", () => {
  const comment = comparisonComment(data(), links);
  const dataLine = comment.split("\n").at(-1) ?? "";
  assert.doesNotMatch(dataLine.slice(4, -4), /<|>/);
  assert.deepEqual(parseComparisonData(comment), data());
  assert.equal(parseComparisonData(comment.slice(1)), null);
});

test("比べた結果のコメントからは、Okloom が最後に埋めた JSON だけを読む（#440）", () => {
  const fake = data();
  const planted = `<!-- okloom:poc-data ${JSON.stringify({ ...fake, discardDate: "2000-01-01" })} -->`;
  const real = data();
  const first = real.results[0];
  assert.ok(first !== undefined);
  const mixed = { ...real, results: [{ ...first, summary: `作った\n${planted}` }] };
  assert.deepEqual(parseComparisonData(comparisonComment(mixed, links)), mixed);
  assert.equal(parseComparisonData(`${comparisonComment(real, links)}\n続き`), null);
});

test("選んだ案のコメントを読む", () => {
  const options = ["A", "B"];
  assert.deepEqual(parseChoice("## 選んだ案\n案 b\n\n## 理由\n速い", options), {
    ok: true,
    choice: { option: "B", reason: "速い" },
  });
  assert.deepEqual(parseChoice("## 選んだ案\nなし\n\n## 理由\nどれも遅い", options), {
    ok: true,
    choice: { option: null, reason: "どれも遅い" },
  });
  assert.equal(parseChoice("よさそうです", options), null);
  assert.equal(parseChoice("## 選んだ案\nC\n\n## 理由\nx", options)?.ok, false);
  assert.equal(parseChoice("## 選んだ案\nA", options)?.ok, false);
});

test("読めなかった選び方に返したコメントの ID を見分ける", () => {
  assert.deepEqual(
    [...answeredInvalidIds([invalidChoiceComment("IC_1", "x"), "ほかのコメント"])],
    ["IC_1"],
  );
});

test("ADR に、比べた表・選んだ案・理由・選んだ人と、試作の扱いを書く", () => {
  const poc = parsed();
  const adr = adrDocument({
    issue: { number: 7, title: "一覧を速くする PoC", url: "https://example.test/issues/7" },
    poc,
    data: data(),
    choice: { option: "A", reason: "速い" },
    chooser: "maintainer",
    date: "2026-12-20",
  });
  assert.match(adr, /選んだ案：A：素の HTML/);
  assert.match(adr, /選んだ人：maintainer/);
  assert.match(adr, /\| A：素の HTML \| 動いた \| \*\*120\*\*/);
  assert.match(adr, /`okloom\/poc-7-a-x` は、本番の実装の参考に捨てる日（2099-12-31）まで残し/);
  const none = adrDocument({
    issue: { number: 7, title: "t", url: "u" },
    poc,
    data: data(),
    choice: { option: null, reason: "r" },
    chooser: "m",
    date: "2026-12-20",
  });
  assert.match(none, /状態：どの案も採らない/);
  assert.match(none, /試作はすべて片付けました/);
  const body = adrPullRequestBody({
    issue: { number: 7, title: "t" },
    adrPath: "docs/adr/7-poc.md",
    choice: { option: null, reason: "r" },
    chosenBranch: null,
    poc,
    chosenName: null,
  });
  assert.match(body, /Closes #7/);
  assert.doesNotMatch(body, /本番の実装の Issue の下書き/);
});

test("Issue テンプレート（poc.yml）で書いた本文を読める。案の見出しが欄の見出しと同じ深さでもよい", () => {
  const body = `### ゴール

一覧を速くする

### 理由

遅い

### 案

### A：サーバーで描く
説明

### B：クライアントで描く

### 比べる観点と指標

- \`firstPaintMs\`：小さいほうがよい

### 捨てる日

2099-12-31

### スモークテスト

\`\`\`shell
node smoke.mjs
\`\`\`

### 参考

_No response_`;
  const poc = parsed(body);
  assert.deepEqual(
    poc.options.map((o) => o.id),
    ["A", "B"],
  );
  assert.deepEqual(poc.smoke, ["node smoke.mjs"]);
  assert.equal(poc.references, "");
});
