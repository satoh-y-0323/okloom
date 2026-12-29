import assert from "node:assert/strict";
import { test } from "node:test";
import {
  disputesEvaluation,
  formatReportsSection,
  parseReports,
  parseWorkerOutput,
  REPORT_DETAIL_MAX_CHARS,
  REPORT_TARGETS,
  REPORTS_MAX,
  WORKER_OUTPUT_SCHEMA,
} from "./problem-report.ts";

test("報告を読む。対象と内容のそろった要素だけを、役を付けて返す", () => {
  const value = {
    summary: "x",
    okloomReports: [
      {
        target: "pre_tool_use_hook",
        detail: "  npm run format が保護されたパスの書き換えとして止められた  ",
      },
      { target: "unknown", detail: "知らない対象" },
      { target: "gate", detail: "   " },
      { target: "gate" },
      "文字列",
      null,
      { target: "evaluator", detail: "前の回の判定が E2E の証拠を読んでいない" },
    ],
  };
  assert.deepEqual(parseReports(value, "worker"), [
    {
      role: "worker",
      target: "pre_tool_use_hook",
      detail: "npm run format が保護されたパスの書き換えとして止められた",
    },
    { role: "worker", target: "evaluator", detail: "前の回の判定が E2E の証拠を読んでいない" },
  ]);
});

test("報告の項目がない・配列でない・応答がオブジェクトでないときは、報告なし", () => {
  for (const value of [undefined, null, "text", [], {}, { okloomReports: "x" }]) {
    assert.deepEqual(parseReports(value, "evaluator"), [], JSON.stringify(value));
  }
});

test("報告の件数と長さは上限で切る", () => {
  const many = Array.from({ length: REPORTS_MAX + 5 }, (_, i) => ({
    target: "other",
    detail: `報告 ${i}`,
  }));
  assert.equal(parseReports({ okloomReports: many }, "worker").length, REPORTS_MAX);
  const long = parseReports(
    { okloomReports: [{ target: "other", detail: "あ".repeat(REPORT_DETAIL_MAX_CHARS + 10) }] },
    "worker",
  );
  assert.match(long[0]?.detail ?? "", /…（以下省略）$/);
  assert.equal(long[0]?.detail.startsWith("あ".repeat(REPORT_DETAIL_MAX_CHARS)), true);
});

test("作業役の応答：決まった形なら summary と報告を、そうでなければ応答の文章を使う", () => {
  assert.deepEqual(
    parseWorkerOutput(
      { summary: "value を ok にした", okloomReports: [{ target: "stop_hook", detail: "誤検知" }] },
      "応答",
    ),
    {
      summary: "value を ok にした",
      reports: [{ role: "worker", target: "stop_hook", detail: "誤検知" }],
    },
  );
  assert.deepEqual(parseWorkerOutput(undefined, "応答の文章"), {
    summary: "応答の文章",
    reports: [],
  });
  assert.deepEqual(parseWorkerOutput({ summary: " " }, "応答の文章"), {
    summary: "応答の文章",
    reports: [],
  });
});

test("作業役の形は、summary と okloomReports を求め、対象を列挙で縛る", () => {
  assert.deepEqual(WORKER_OUTPUT_SCHEMA.required, ["summary", "okloomReports"]);
  assert.deepEqual(
    WORKER_OUTPUT_SCHEMA.properties.okloomReports.items.properties.target.enum,
    REPORT_TARGETS,
  );
});

test("報告の節：なければ空、あれば回と役と対象を書き、内容はフェンスで囲む", () => {
  assert.equal(formatReportsSection([]), "");
  const text = formatReportsSection([
    { attempt: 1, role: "worker", target: "pre_tool_use_hook", detail: "```\n## 見出し" },
    { attempt: 2, role: "evaluator", target: "gate", detail: "証拠が古い" },
  ]);
  assert.match(text, /^### Okloom への報告/);
  assert.match(text, /- 1 回目の作業役：`pre_tool_use_hook`/);
  assert.match(text, /- 2 回目の評価役：`gate`/);
  // 内容の ``` より長いフェンスで囲み、見出しとして効かせない
  assert.match(text, / {2}````text\n {2}```\n {2}## 見出し\n {2}````/);
});

test("評価役の判定への異議は、直前の不合格が評価役で、コミットを増やさず、作業役が target evaluator を報告したときだけ（#479）", () => {
  const report = { role: "worker", target: "evaluator", detail: "前提と食い違う" } as const;
  const input = { lastFailure: "evaluator", committed: false, reports: [report] };
  assert.equal(disputesEvaluation(input), true);
  assert.equal(disputesEvaluation({ ...input, committed: true }), false);
  assert.equal(disputesEvaluation({ ...input, lastFailure: "gate" }), false);
  assert.equal(disputesEvaluation({ ...input, lastFailure: null }), false);
  assert.equal(disputesEvaluation({ ...input, reports: [] }), false);
  assert.equal(disputesEvaluation({ ...input, reports: [{ ...report, target: "gate" }] }), false);
  assert.equal(
    disputesEvaluation({ ...input, reports: [{ ...report, role: "evaluator" }] }),
    false,
  );
});
