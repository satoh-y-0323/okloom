import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_INCIDENT_LABEL,
  INCIDENT_FIELDS,
  incidentLabelsOf,
  incidentSections,
  missingIncidentComment,
  parseIncidentBody,
  renderIncidentTemplate,
} from "./incident.ts";

/** Issue フォームで出した本文と同じ形（`### 見出し` と空行） */
function formBody(values: Readonly<Record<string, string>>): string {
  return INCIDENT_FIELDS.map((field) => {
    const value = values[field.label] ?? "_No response_";
    const content =
      field.render !== undefined && value !== "_No response_"
        ? `\`\`\`${field.render}\n${value}\n\`\`\``
        : value;
    return `### ${field.label}\n\n${content}`;
  }).join("\n\n");
}

const FILLED: Readonly<Record<string, string>> = {
  起きたこと: "保存すると 500 が出る",
  期待した動き: "保存される",
  再現手順: "1. 開く\n2. 保存する",
  発生日時: "不明",
  影響範囲: "全員",
  環境: "本番 v1.0.0",
};

test("必須項目がすべて埋まっていれば、足りない項目はない。「不明」は埋まったとみなす", () => {
  const parsed = parseIncidentBody(formBody(FILLED));
  assert.deepEqual(parsed.missing, []);
  assert.equal(parsed.fields.occurredAt, "不明");
  assert.equal(parsed.fields.steps, "1. 開く\n2. 保存する");
  assert.equal(parsed.fields.logs, "");
});

test("見出しがない・空・_No response_・HTML コメントだけ・記入例のままを、理由ごとに挙げる", () => {
  const steps = INCIDENT_FIELDS.find((f) => f.id === "steps")?.placeholder ?? "";
  const body = [
    "## 起きたこと",
    "保存すると 500 が出る",
    "## 期待した動き",
    "",
    "## 再現手順",
    // 記入例のまま（字下げと改行の違いは問わない）
    steps.replaceAll("\n", "\n  "),
    "## 発生日時",
    "_No response_",
    "## 影響範囲",
    "<!-- 誰が困っているか -->",
  ].join("\n");
  const parsed = parseIncidentBody(body);
  assert.deepEqual(
    parsed.missing.map((m) => [m.id, m.reason]),
    [
      ["expected", "empty"],
      ["steps", "placeholder"],
      ["occurredAt", "empty"],
      ["impact", "empty"],
      ["environment", "no_heading"],
    ],
  );
  assert.equal(parsed.fields.what, "保存すると 500 が出る");
  assert.equal(parsed.fields.steps, "");
});

test("任意の項目は足りなくても挙げない。コードブロックの中の見出しは見出しにしない", () => {
  const parsed = parseIncidentBody(
    formBody({ ...FILLED, ログやエラーの出力: "### 環境\nError: boom" }),
  );
  assert.deepEqual(parsed.missing, []);
  assert.equal(parsed.fields.environment, "本番 v1.0.0");
  assert.match(parsed.fields.logs, /Error: boom/);
});

test("障害のラベルは設定の incident.labels に当たったもの。設定がなければ障害として扱わない", () => {
  const settings = { labels: ["incident", "bug"] };
  assert.deepEqual(incidentLabelsOf(["okloom", "bug"], settings), ["bug"]);
  assert.deepEqual(incidentLabelsOf(["okloom"], settings), []);
  assert.deepEqual(incidentLabelsOf(["incident"], null), []);
});

test("作業役と評価役に渡す欄：ゴールと完了条件は決まった文で、報告の中身を入れる", () => {
  const { fields } = parseIncidentBody(formBody({ ...FILLED, 補足: "昨日デプロイした" }));
  const sections = incidentSections(fields);
  assert.match(sections.goal, /期待した動き[\s\S]*保存される/);
  assert.match(sections.reason, /保存すると 500 が出る[\s\S]*全員/);
  assert.match(sections.done, /^- 報告の再現手順/);
  assert.equal(sections.done.split("\n").length, 2);
  assert.match(sections.references, /### 再現手順\n1. 開く/);
  assert.match(sections.references, /### 補足\n昨日デプロイした/);
  assert.doesNotMatch(sections.references, /ログやエラーの出力/);
});

test("足りない項目のコメントは、項目と理由と外すラベルを書く", () => {
  const comment = missingIncidentComment(
    [{ id: "steps", label: "再現手順", reason: "placeholder" }],
    "okloom:needs-human",
  );
  assert.match(comment, /- 再現手順（テンプレートの記入例のまま）/);
  assert.match(comment, /`okloom:needs-human` ラベルを外して/);
});

test("リポジトリの障害用の Issue テンプレートは、INCIDENT_FIELDS から作ったものと同じ", () => {
  const path = fileURLToPath(
    new URL("../../../.github/ISSUE_TEMPLATE/incident.yml", import.meta.url),
  );
  assert.equal(
    readFileSync(path, "utf8"),
    renderIncidentTemplate([DEFAULT_INCIDENT_LABEL]),
    "incident.ts の INCIDENT_FIELDS を変えたら、renderIncidentTemplate の出力で .github/ISSUE_TEMPLATE/incident.yml を書き直してください",
  );
});

test("テンプレートの必須の欄は、INCIDENT_FIELDS の required と同じ", () => {
  const text = renderIncidentTemplate(["incident"]);
  for (const field of INCIDENT_FIELDS) {
    const at = text.indexOf(`label: ${field.label}\n`);
    assert.ok(at >= 0, field.label);
    const required = /required: (true|false)/.exec(text.slice(at));
    assert.equal(required?.[1], String(field.required), field.label);
  }
  assert.match(text, /^labels: \["incident"\]$/m);
});
