import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { type IncidentSettings, validateConfig } from "./config.ts";
import {
  DEFAULT_INCIDENT_DRAFT,
  DEFAULT_INCIDENT_LABEL,
  formatSeverity,
  INCIDENT_FIELDS,
  incidentApprovalInput,
  incidentLabelsOf,
  incidentSections,
  incidentSeverityOf,
  missingIncidentComment,
  parseIncidentBody,
  renderIncidentTemplate,
  securityIssueComment,
  securityLabelsOf,
} from "./incident.ts";

const SETTINGS: IncidentSettings = {
  labels: ["incident", "bug"],
  severityLabels: { high: ["sev1", "severity:high"], medium: ["sev2"], low: ["sev3"] },
  defaultSeverity: "medium",
  securityLabels: ["security"],
};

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
  assert.deepEqual(incidentLabelsOf(["okloom", "bug"], SETTINGS), ["bug"]);
  assert.deepEqual(incidentLabelsOf(["okloom"], SETTINGS), []);
  assert.deepEqual(incidentLabelsOf(["incident"], null), []);
});

test("重大度：当たったラベルのうち高い方。どれにも当たらなければ設定の既定値", () => {
  assert.deepEqual(incidentSeverityOf(["incident", "sev3", "sev1"], SETTINGS), {
    severity: "high",
    labels: ["sev1"],
  });
  assert.deepEqual(incidentSeverityOf(["incident", "sev3"], SETTINGS), {
    severity: "low",
    labels: ["sev3"],
  });
  assert.deepEqual(incidentSeverityOf(["incident"], { ...SETTINGS, defaultSeverity: "high" }), {
    severity: "high",
    labels: [],
  });
  assert.equal(formatSeverity({ severity: "low", labels: ["sev3"] }), "low（ラベル sev3）");
  assert.match(formatSeverity({ severity: "medium", labels: [] }), /既定値/);
});

test("承認判定に渡す値：障害でなければ重大度は null。セキュリティのラベルは障害でなくても挙げる", () => {
  assert.deepEqual(incidentApprovalInput(["okloom", "sev1"], SETTINGS), {
    incident: null,
    securityLabels: [],
  });
  assert.deepEqual(incidentApprovalInput(["bug", "sev1", "security"], SETTINGS), {
    incident: { severity: "high", labels: ["sev1"] },
    securityLabels: ["security"],
  });
  assert.deepEqual(securityLabelsOf(["security"], null), []);
  assert.deepEqual(incidentApprovalInput(["incident", "security"], null), {
    incident: null,
    securityLabels: [],
  });
});

test("セキュリティの事案のコメントは決まった文で、非公開の報告と SECURITY.md へ案内する", () => {
  const comment = securityIssueComment("okloom:needs-human");
  assert.match(comment, /Private vulnerability reporting/);
  assert.match(comment, /SECURITY\.md/);
  assert.match(comment, /`okloom:needs-human`/);
});

test("init が書く設定の案の incident は、設定の検証を通る", () => {
  const result = validateConfig({
    version: 1,
    check: { commands: ["x"] },
    e2e: { commands: ["y"], evidence: ["e/"] },
    issueLabels: ["okloom"],
    incident: DEFAULT_INCIDENT_DRAFT,
  });
  assert.ok(result.ok);
  assert.deepEqual(result.config.incident, {
    labels: ["incident"],
    severityLabels: { low: ["severity:low"], medium: ["severity:medium"], high: ["severity:high"] },
    defaultSeverity: "medium",
    securityLabels: ["security"],
  });
});

test("作業役と評価役に渡す欄：ゴールと完了条件は決まった文で、報告の中身を入れる", () => {
  const { fields } = parseIncidentBody(formBody({ ...FILLED, 補足: "昨日デプロイした" }));
  const sections = incidentSections(fields);
  assert.match(sections.goal, /期待した動き[\s\S]*保存される/);
  assert.match(sections.reason, /保存すると 500 が出る[\s\S]*全員/);
  assert.match(sections.done, /^- 報告の再現手順/);
  // 再現テストを先に作り、それが報告の現象を再現していること（M6 #200）
  assert.match(
    sections.done,
    /\n- 報告の障害を再現する自動テスト[^\n]*ベースのコミット）で落ち、修正の後に通る/,
  );
  assert.match(sections.done, /\n- 再現テストは、報告の「起きたこと」と同じ現象のために落ちる/);
  assert.equal(sections.done.split("\n").length, 3);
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
  // 外の人も使うフォームなので、セキュリティの問題は公開の Issue に書かないよう最初に止める
  assert.match(
    text,
    /セキュリティの問題（脆弱性・情報漏えいの疑い）は、ここには書かず、リポジトリの SECURITY\.md/,
  );
});
