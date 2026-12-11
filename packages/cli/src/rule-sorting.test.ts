import assert from "node:assert/strict";
import { test } from "node:test";
import { checkSkillFile } from "./project-layer.ts";
import { DEFAULT_APPROVAL } from "./readiness.ts";
import { RULES_CHECK_COMMAND } from "./rule-checks.ts";
import {
  buildProposal,
  buildRulesPrompt,
  formatRulesPullRequestBody,
  parseRules,
  parseRulesDraft,
  type Rule,
  renderRuleChecksFile,
  renderRulesSkill,
  scoreSorting,
  updateConfigText,
  verifyRule,
} from "./rule-sorting.ts";
import { RULE_CASES } from "./testing/rule-cases.ts";

function rulesOf(text: string): Rule[] {
  const parsed = parseRules(text);
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.problem);
  return parsed.rules;
}

test("ルールの読み方：行頭の項目 1 つが 1 つ。続きの行・入れ子は同じルール。見出しは分類。段落・コード・コメントは飛ばす", () => {
  const rules = rulesOf(
    [
      "# 規約",
      "",
      "説明の段落。- ではじまらない。",
      "",
      "## コード",
      "",
      "- 1 つめ",
      "  続きの行",
      "  - 入れ子",
      "",
      "  空行の後の字下げも続き",
      "* 2 つめ",
      "1. 3 つめ",
      "段落でルールが閉じる",
      "  閉じた後の字下げは読まない",
      "```",
      "- コードの中は読まない",
      "```",
      "<!--",
      "- コメントの中は読まない",
      "-->",
      "## 別の分類 ##",
      "+ 4 つめ",
    ].join("\r\n"),
  );
  assert.deepEqual(
    rules.map((r) => [r.id, r.section, r.text, r.line]),
    [
      ["R1", "コード", "1 つめ\n続きの行\n- 入れ子\n\n空行の後の字下げも続き", 7],
      ["R2", "コード", "2 つめ", 12],
      ["R3", "コード", "3 つめ", 13],
      ["R4", "別の分類", "4 つめ", 23],
    ],
  );
  const empty = parseRules("# 見出しだけ\n\n説明\n");
  assert.ok(!empty.ok);
  assert.match(empty.problem, /ルールがありません/);
  const many = parseRules(Array.from({ length: 101 }, (_, i) => `- ${i}`).join("\n"));
  assert.ok(!many.ok);
  assert.match(many.problem, /100 件以内/);
});

for (const ruleCase of RULE_CASES) {
  test(`事例 ${ruleCase.name}：ルールの ID が正しい振り分けとそろい、正解は形と例の確かめをすべて通り、全部当たる`, () => {
    const rules = rulesOf(ruleCase.rulesMd);
    assert.deepEqual(
      rules.map((r) => r.id),
      ruleCase.expected.map((e) => e.id),
    );
    const draft = parseRulesDraft(
      ruleCase.answer,
      rules.map((r) => r.id),
    );
    assert.ok(draft.ok, draft.ok ? "" : draft.problems.join("\n"));
    const proposal = buildProposal(rules, draft.value);
    assert.deepEqual(proposal.rejected, []);
    for (const p of proposal.rules) {
      const expected = ["script", "hook"].includes(p.sorted.kind) ? "verified" : "not_run";
      assert.equal(
        p.verification.status,
        expected,
        `${p.rule.id}: ${JSON.stringify(p.verification.results)}`,
      );
    }
    const score = scoreSorting(draft.value, ruleCase.expected);
    assert.deepEqual(score, {
      total: ruleCase.expected.length,
      sideMatched: ruleCase.expected.length,
      kindMatched: ruleCase.expected.length,
      misses: [],
    });
  });
}

test("採点：機械と判断の取り違えと、同じ側の中の種類の違いを分けて数える", () => {
  const [ruleCase] = RULE_CASES;
  assert.ok(ruleCase !== undefined);
  const ids = ruleCase.expected.map((e) => e.id);
  const answer = ruleCase.answer.rules.map((r) => {
    if (r.id === "R1")
      return { id: "R1", kind: "skill", reason: "誤り", skill: { instruction: "残さない" } };
    if (r.id === "R4")
      return {
        ...r,
        kind: "script",
        linter: undefined,
        script: { files: ["**/*.ts"], exclude: [], forbid: ": any\\b", message: "any" },
      };
    return r;
  });
  const draft = parseRulesDraft({ rules: answer }, ids);
  assert.ok(draft.ok, draft.ok ? "" : draft.problems.join("\n"));
  const score = scoreSorting(draft.value, ruleCase.expected);
  assert.equal(score.total, 11);
  assert.equal(score.sideMatched, 10, "R1 だけが機械と判断を取り違えた");
  assert.equal(score.kindMatched, 9);
  assert.deepEqual(score.misses, [
    { id: "R1", expected: "script", actual: "skill" },
    { id: "R4", expected: "linter", actual: "script" },
  ]);
});

const rule: Rule = { id: "R1", section: null, text: "console.log を残さない", line: 1 };

test("応答の形：ルールの抜けと重なり・知らない ID・種類ごとの項目・glob・正規表現・長さの誤りを並べる", () => {
  const result = parseRulesDraft(
    {
      extra: 1,
      rules: [
        {
          id: "R1",
          kind: "script",
          reason: "理由",
          script: { files: ["/abs"], exclude: [], forbid: "(", require: "x", message: "m" },
          skill: { instruction: "書かない" },
          examples: { pass: [], fail: [{ path: "src/*.ts", content: "" }] },
        },
        { id: "R1", kind: "skill", reason: "重なり", skill: { instruction: "x" } },
        { id: "R9", kind: "skill", reason: "x", skill: { instruction: "x" } },
        { id: "R2", kind: "unknown", reason: "x" },
        { id: "R3", kind: "hook", reason: "改行\nあり", hook: { protectedPaths: ["src/*", "."] } },
        {
          id: "R4",
          kind: "linter",
          reason: "x",
          linter: { tool: "biome", file: "biome.json", setting: "a", value: "{" },
          examples: {
            pass: [{ path: "a.ts", content: "" }],
            fail: [{ path: "a.ts", content: "" }],
          },
        },
        { id: "R5", kind: "checklist", reason: "x", checklist: { triggers: [], check: "" } },
      ],
    },
    ["R1", "R2", "R3", "R4", "R5", "R6"],
  );
  assert.ok(!result.ok);
  const problems = result.problems.join("\n");
  for (const text of [
    "応答: 知らない項目 extra",
    "script には skill を書かないでください",
    "絶対パス",
    "正規表現として読めません",
    "どちらか一方",
    "pass: 1〜5 件",
    "glob ではなくファイルの場所",
    "ルール R1 が 2 回",
    '"R9" は入力のルールにありません',
    "ルール R2 の kind",
    "ルール R3 の reason",
    "glob は使えません: src/*",
    "プロジェクト全体を指しています",
    "JSON の値として読めません",
    "triggers: 1 つ以上",
    "checklist.check",
    "ルール R6 の振り分けがありません",
  ]) {
    assert.ok(problems.includes(text), `${text} がない:\n${problems}`);
  }
  assert.ok(!parseRulesDraft(null, ["R1"]).ok);
});

test("例の確かめ：例のとおりにならない・対象に当たらない例は外れ。外れたルールは採用しない", () => {
  const sorted = (examples: object, script: object = {}) => {
    const draft = parseRulesDraft(
      {
        rules: [
          {
            id: "R1",
            kind: "script",
            reason: "正規表現で決まる",
            script: {
              files: ["src/**"],
              exclude: [],
              forbid: "console\\.log",
              message: "残さない",
              ...script,
            },
            examples,
          },
        ],
      },
      ["R1"],
    );
    assert.ok(draft.ok, draft.ok ? "" : draft.problems.join("\n"));
    return draft.value;
  };
  const good = sorted({
    pass: [{ path: "src/a.ts", content: "x" }],
    fail: [{ path: "src/a.ts", content: "console.log(1)" }],
  });
  assert.equal(verifyRule(rule, good[0] as never).status, "verified");

  const reversed = sorted({
    pass: [{ path: "src/a.ts", content: "console.log(1)" }],
    fail: [{ path: "src/a.ts", content: "x" }],
  });
  const verification = verifyRule(rule, reversed[0] as never);
  assert.equal(verification.status, "failed");
  assert.deepEqual(
    verification.results.map((r) => [r.expected, r.ok, r.detail]),
    [
      ["pass", false, "違反 1 件（1 行目）"],
      ["fail", false, "違反なし"],
    ],
  );
  const outside = sorted({
    pass: [{ path: "lib/a.ts", content: "x" }],
    fail: [{ path: "src/a.ts", content: "console.log(1)" }],
  });
  const outsideResult = verifyRule(rule, outside[0] as never);
  assert.equal(outsideResult.status, "failed", "対象に当たる通る例がない");
  assert.equal(outsideResult.results[0]?.ok, true, "対象から外れる通る例そのものは通る");
  assert.match(outsideResult.problems.join(), /対象に当たる通る例がない/);
  const outsideFail = sorted({
    pass: [{ path: "src/a.ts", content: "x" }],
    fail: [{ path: "lib/a.ts", content: "console.log(1)" }],
  });
  const outsideFailResult = verifyRule(rule, outsideFail[0] as never);
  assert.equal(outsideFailResult.status, "failed");
  assert.deepEqual(
    outsideFailResult.results.map((r) => [r.expected, r.ok, r.detail]),
    [
      ["pass", true, "違反なし"],
      ["fail", false, "チェックの対象（files・exclude）から外れる"],
    ],
  );

  const proposal = buildProposal([rule], reversed);
  assert.equal(proposal.checks.length, 0);
  assert.deepEqual(
    proposal.rejected.map((p) => p.rule.id),
    ["R1"],
  );
});

test("hook の例は PreToolUse hook と同じ照らし合わせ（大文字小文字を問わない）で確かめる", () => {
  const draft = parseRulesDraft(
    {
      rules: [
        {
          id: "R1",
          kind: "hook",
          reason: "場所で決まる",
          hook: { protectedPaths: ["db/migrations/"] },
          examples: {
            pass: [{ path: "db/seed.sql", content: "" }],
            fail: [{ path: "DB/Migrations/001.sql", content: "" }],
          },
        },
      ],
    },
    ["R1"],
  );
  assert.ok(draft.ok);
  assert.equal(verifyRule(rule, draft.value[0] as never).status, "verified");
  assert.deepEqual(buildProposal([rule], draft.value).protectedPaths, ["db/migrations/"]);
});

test("hook：評価役が判定する E2E のテストの置き場所（e2e.tests）の中は hook が止めないので、落ちる例が当たれば採用しない", () => {
  const draft = parseRulesDraft(
    {
      rules: [
        {
          id: "R1",
          kind: "hook",
          reason: "E2E のテストは書き換えさせない",
          hook: { protectedPaths: ["e2e/"] },
          examples: {
            pass: [{ path: "src/a.ts", content: "" }],
            fail: [{ path: "e2e/app.spec.ts", content: "" }],
          },
        },
      ],
    },
    ["R1"],
  );
  assert.ok(draft.ok);
  assert.equal(verifyRule(rule, draft.value[0] as never).status, "verified");
  const judged = verifyRule(rule, draft.value[0] as never, ["e2e/"]);
  assert.equal(judged.status, "failed");
  assert.match(judged.results[1]?.detail ?? "", /e2e\.tests/);
  const proposal = buildProposal([rule], draft.value, ["e2e/"]);
  assert.deepEqual(proposal.protectedPaths, []);
  assert.deepEqual(
    proposal.rejected.map((p) => p.rule.id),
    ["R1"],
  );
  assert.match(buildRulesPrompt([rule], ".", ["e2e/"]), /`e2e\/`）の中は.*hook では止まらない/);
  assert.doesNotMatch(buildRulesPrompt([rule], "."), /hook では止まらない/);
});

const config = {
  version: 1,
  setup: ["npm ci"],
  check: { commands: ["npm run check"] },
  e2e: { commands: ["npm run e2e"], evidence: ["test-results/"] },
  protectedPaths: ["db/migrations/", "secrets.json"],
  issueLabels: ["okloom"],
  approval: DEFAULT_APPROVAL,
};

test("設定：check にコマンドを、protectedPaths にないパスを足すだけ。足すものがなければ変えない", () => {
  const text = `${JSON.stringify(config, null, 2)}\n`;
  const updated = updateConfigText(text, true, [
    "db/migrations/",
    "DB/Migrations/",
    ".env",
    "secrets.json",
  ]);
  assert.ok(updated.ok);
  assert.deepEqual(updated.change, {
    addedCheck: RULES_CHECK_COMMAND,
    addedProtectedPaths: [".env"],
  });
  const next = JSON.parse(updated.text ?? "");
  assert.deepEqual(next.check.commands, ["npm run check", RULES_CHECK_COMMAND]);
  assert.deepEqual(next.protectedPaths, ["db/migrations/", "secrets.json", ".env"]);
  assert.deepEqual(next.approval, config.approval, "ほかの値は変えない");

  const again = updateConfigText(updated.text ?? "", true, [".env"]);
  assert.ok(again.ok);
  assert.equal(again.text, null);
  const noCheck = updateConfigText(text, false, []);
  assert.ok(noCheck.ok);
  assert.equal(noCheck.text, null);

  const broken = updateConfigText("{", true, []);
  assert.ok(!broken.ok);
  const invalid = updateConfigText(JSON.stringify({ version: 9 }), true, []);
  assert.ok(!invalid.ok);
  assert.match(invalid.reason, /検証に通りません/);
});

test("スキル・チェックのファイル・プロンプト・PR の本文を組み立てる", () => {
  const [ruleCase] = RULE_CASES;
  assert.ok(ruleCase !== undefined);
  const rules = rulesOf(ruleCase.rulesMd);
  const draft = parseRulesDraft(
    ruleCase.answer,
    rules.map((r) => r.id),
  );
  assert.ok(draft.ok);
  const proposal = buildProposal(rules, draft.value);

  const checks = renderRuleChecksFile(proposal);
  assert.deepEqual(
    checks.checks.map((c) => c.id),
    ["R1", "R2", "R3"],
  );
  assert.equal(checks.checks[0]?.rule, rules[0]?.text);
  assert.deepEqual(proposal.protectedPaths, ["db/migrations/", ".env"]);

  const skill = renderRulesSkill(proposal, "2026-12-11");
  assert.ok(skill !== null);
  assert.deepEqual(checkSkillFile(skill, "okloom-rules"), []);
  assert.match(skill, /\*\*R8\*\*：エラーメッセージは/);
  assert.match(skill, /\| `src\/billing\/\*\*` \| 返金と二重請求/);
  assert.doesNotMatch(skill, /\bR[1-7]\b/, "機械で判定できるものは書かない");
  assert.equal(
    renderRulesSkill(
      buildProposal(
        rules,
        draft.value.filter((s) => s.kind === "script"),
      ),
      "x",
    ),
    null,
  );

  const prompt = buildRulesPrompt(rules, ".");
  assert.match(prompt, /### R6（変えてはいけない場所）\n\n適用済みのマイグレーション/);
  assert.match(prompt, /迷ったら判断が要る側にする/);

  const body = formatRulesPullRequestBody({
    projectPath: "app",
    proposal,
    files: [
      { path: ".okloom/rules.md", placement: "create" },
      { path: ".okloom/config.json", placement: "updated" },
    ],
    configChange: { addedCheck: RULES_CHECK_COMMAND, addedProtectedPaths: [".env"] },
    existingViolations: [{ id: "R1", path: "src/a.ts", line: 3, message: "残さない" }],
    base: { branch: "main", commit: "0123456789abcdef" },
    claudeCostUsd: 0.5,
    formatNote: null,
  });
  for (const text of [
    "**自動ではマージしません**",
    "マージするまで、チェック・hook・スキルは効きません",
    "違反が 1 件あります",
    "| R4：`any` 型を使わない | 機械：リンターの設定 |",
    "| R10：決済（`src/billing/`）を変えたら",
    "例のとおりに効いた（採用）",
    "`app/.okloom/config.json`",
    "check に `okloom rules check`",
    "protectedPaths に `.env`",
    "**入れていない。人が確かめて入れる**",
    "落ちる例 `src/a.ts` ✅ 違反 1 件（2 行目）",
    "src/a.ts:3: [R1] 残さない",
    "機械で判定できる 7 件、判断が要る 4 件",
  ]) {
    assert.ok(body.includes(text), `${text} がない`);
  }
});
