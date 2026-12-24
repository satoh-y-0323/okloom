/**
 * 前の版の Okloom が書いた隠し印を、いまの版が読めることを確かめる（docs/decisions.md「#440」）。印の文は、0.4.1 が書いたとおりに
 * ここに書き写したもの。印の形を変えたときも、この文は変えない
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseQuestionMarker } from "./field-questions.ts";
import { proposalKeyOf } from "./perf-profile.ts";
import { answeredInvalidIds, parseComparisonData } from "./poc.ts";
import { parseProposalData } from "./tech.ts";
import { alertNumberOf } from "./vulnerability.ts";

/** 0.4.1 の埋め方：`<` と `>` だけを符号化し、`@`・`#`・`&` はそのまま */
const embed = (data: unknown): string =>
  JSON.stringify(data).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");

test("0.4.1 が書いた PoC の比べた結果と技術の候補を読める", () => {
  const comparison = {
    version: 1,
    metrics: [],
    results: [{ option: "A", name: "@scope/pkg & <b> --> #1" }],
  };
  assert.deepEqual(
    parseComparisonData(
      `<!-- okloom:poc-comparison -->\n## 比べた結果\n\n本文\n<!-- okloom:poc-data ${embed(comparison)} -->`,
    ),
    comparison,
  );
  const proposal = {
    version: 1,
    pocIssue: 7,
    proposal: { version: 1, candidates: [{ name: "@scope/pkg <x> #1" }] },
  };
  assert.deepEqual(
    parseProposalData(
      `<!-- okloom:tech-proposal -->\n<!-- okloom:tech-data ${embed(proposal)} -->\n## 技術の候補\n\n本文`,
    ),
    proposal,
  );
});

test("0.4.1 が書いた質問・性能の改善案・脆弱性・読めなかった選び方の印を読める", () => {
  assert.deepEqual(
    parseQuestionMarker(
      "incident-question",
      "<!-- okloom:incident-question fields=what,expected -->\n質問",
      ["what", "expected", "other"],
    ),
    ["what", "expected"],
  );
  assert.equal(
    proposalKeyOf("<!-- okloom:perf-proposal 0123456789ab -->\n## ゴール"),
    "0123456789ab",
  );
  assert.equal(alertNumberOf("<!-- okloom:vulnerability-alert 12 -->\n## ゴール"), 12);
  assert.deepEqual(
    [...answeredInvalidIds(["<!-- okloom:poc-invalid IC_kw1 -->\nOkloom は"])],
    ["IC_kw1"],
  );
});
