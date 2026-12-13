/**
 * 障害の Issue（docs/decisions.md「M6 #199」、docs/architecture.md 11 章）。
 *
 * - 見分け方：設定の `incident.labels` のどれかが付いた Issue を障害として扱う（ラベルだけで見分ける）。
 *   障害用の Issue テンプレートは、このラベルを Issue フォームの `labels` で自動で付ける
 * - 必須項目：`INCIDENT_FIELDS` が正本。テンプレート（`renderIncidentTemplate`）も、足りない項目の判定
 *   （`parseIncidentBody`）も、この一覧から作る
 * - 「足りない」：見出しがない・中身が空（空白と HTML コメントだけ、GitHub が空の欄に入れる `_No response_`）・
 *   テンプレートの例文（placeholder）のまま。「不明」と書いてあれば埋まったとみなす（中身が足りるかは
 *   作業役と評価役が見る。M6-3 で同じ項目を何度も聞き返さないため）
 *
 * どれも入力だけから決める純粋な関数で、GitHub を読むのは呼ぶ側（run.ts）。M6-3（足りない分だけ質問して
 * 再開する。incident-questions.ts）も、足りない項目の一覧と理由（`MissingIncidentField`）をそのまま使う。
 */
import {
  DEFAULT_INCIDENT_SEVERITY,
  INCIDENT_SEVERITIES,
  type IncidentSettings,
  type IncidentSeverity,
} from "./config.ts";
import { type IssueSections, NO_RESPONSE, splitSections } from "./issue.ts";
import type { DraftConfig } from "./readiness.ts";

/** 障害用の Issue テンプレートの置き場所（リポジトリのルートから） */
export const INCIDENT_TEMPLATE_FILE = ".github/ISSUE_TEMPLATE/incident.yml";

/** `okloom init --project-layer` が設定の案とテンプレートに書く、障害のラベルの既定値 */
export const DEFAULT_INCIDENT_LABEL = "incident";

/** `okloom init --project-layer` が書く設定の案の `incident`（decisions.md「M6 #199」） */
export const DEFAULT_INCIDENT_DRAFT: NonNullable<DraftConfig["incident"]> = {
  labels: [DEFAULT_INCIDENT_LABEL],
  severityLabels: {
    high: ["severity:high"],
    medium: ["severity:medium"],
    low: ["severity:low"],
  },
  defaultSeverity: DEFAULT_INCIDENT_SEVERITY,
  securityLabels: ["security"],
};

export const INCIDENT_FIELD_IDS = [
  "what",
  "expected",
  "steps",
  "occurredAt",
  "impact",
  "environment",
  "logs",
  "notes",
] as const;
export type IncidentFieldId = (typeof INCIDENT_FIELD_IDS)[number];

export type IncidentField = {
  readonly id: IncidentFieldId;
  /** 見出し（Issue フォームの label）。本文はこの見出しで読む */
  readonly label: string;
  readonly description: string;
  readonly placeholder: string;
  readonly required: boolean;
  /** Issue フォームの render（指定するとコードブロックになる） */
  readonly render?: string;
};

/** 障害用の Issue テンプレートの項目。並びはテンプレートの順 */
export const INCIDENT_FIELDS: readonly IncidentField[] = [
  {
    id: "what",
    label: "起きたこと",
    description: "何が起きたか。表示されたエラーの文言や画面の様子を、そのまま書く。",
    placeholder: "保存ボタンを押すと「500 Internal Server Error」と表示され、保存されない",
    required: true,
  },
  {
    id: "expected",
    label: "期待した動き",
    description: "本来どう動くはずだったか。",
    placeholder: "保存され、一覧の画面に戻る",
    required: true,
  },
  {
    id: "steps",
    label: "再現手順",
    description: "同じことを起こすための操作を、順に書く。わからなければ「不明」と書く。",
    placeholder: "1. ログインする\n2. タスクを開く\n3. 題名を変えて保存ボタンを押す",
    required: true,
  },
  {
    id: "occurredAt",
    label: "発生日時",
    description:
      "いつ起きたか（タイムゾーンも）。続いているなら、いつからか。わからなければ「不明」と書く。",
    placeholder: "2026-12-14 10:30 ごろ（JST）から続いている",
    required: true,
  },
  {
    id: "impact",
    label: "影響範囲",
    description: "誰が・どの機能が・どのくらい困っているか。",
    placeholder: "すべての利用者が、タスクを保存できない",
    required: true,
  },
  {
    id: "environment",
    label: "環境",
    description: "本番・ステージングなどの場所、アプリの版、ブラウザや OS など。",
    placeholder: "本番、v1.4.2、Chrome 131、Windows 11",
    required: true,
  },
  {
    id: "logs",
    label: "ログやエラーの出力",
    description:
      "手元にあれば貼る。パスワード・トークン・個人情報は消してから貼る。なければ空のまま。",
    placeholder: "",
    required: false,
    render: "text",
  },
  {
    id: "notes",
    label: "補足",
    description: "ほかに分かっていること（直前に変えたこと・回避策など）。なければ空のまま。",
    placeholder: "",
    required: false,
  },
];

export type IncidentFields = { readonly [K in IncidentFieldId]: string };

/** 足りない理由。no_heading：見出しがない。empty：中身が空。placeholder：テンプレートの例文のまま */
export const MISSING_REASONS = ["no_heading", "empty", "placeholder"] as const;
export type MissingReason = (typeof MISSING_REASONS)[number];

export type MissingIncidentField = {
  readonly id: IncidentFieldId;
  readonly label: string;
  readonly reason: MissingReason;
};

export type ParsedIncident = {
  /** 項目ごとの中身。足りない項目は空文字 */
  readonly fields: IncidentFields;
  /** 足りない必須項目。並びは INCIDENT_FIELDS の順 */
  readonly missing: readonly MissingIncidentField[];
};

/** Issue のラベルのうち、障害として扱うもの。空なら障害の Issue ではない（設定がなければ常に空） */
export function incidentLabelsOf(
  labels: readonly string[],
  settings: IncidentSettings | null,
): string[] {
  if (settings === null) return [];
  return labels.filter((label) => settings.labels.includes(label));
}

/** Issue のラベルのうち、セキュリティの事案を示すもの。空ならセキュリティの事案ではない */
export function securityLabelsOf(
  labels: readonly string[],
  settings: IncidentSettings | null,
): string[] {
  if (settings === null) return [];
  return labels.filter((label) => settings.securityLabels.includes(label));
}

export type IncidentSeverityJudgment = {
  readonly severity: IncidentSeverity;
  /** 重大度を決めたラベル（severityLabels に当たったもの）。空なら既定値（defaultSeverity）を使った */
  readonly labels: readonly string[];
};

/**
 * 障害の重大度を、Issue のラベルと設定の severityLabels から決める。複数の重大度に当たれば高い方、どれにも
 * 当たらなければ設定の defaultSeverity。報告した人がフォームで選ぶ欄は使わない（ラベルは書き込み権限のある
 * 人が付ける）
 */
export function incidentSeverityOf(
  labels: readonly string[],
  settings: IncidentSettings,
): IncidentSeverityJudgment {
  for (const severity of [...INCIDENT_SEVERITIES].reverse()) {
    const hit = labels.filter((label) => settings.severityLabels[severity].includes(label));
    if (hit.length > 0) return { severity, labels: hit };
  }
  return { severity: settings.defaultSeverity, labels: [] };
}

/**
 * 承認判定（approval.ts）に渡す障害の重大度とセキュリティの事案のラベル。取り込んだときと、自動マージの直前の
 * 判定のやり直し（いまのラベル）で同じ決め方をする
 */
export function incidentApprovalInput(
  labels: readonly string[],
  settings: IncidentSettings | null,
): { incident: IncidentSeverityJudgment | null; securityLabels: string[] } {
  return {
    incident:
      settings !== null && incidentLabelsOf(labels, settings).length > 0
        ? incidentSeverityOf(labels, settings)
        : null,
    securityLabels: securityLabelsOf(labels, settings),
  };
}

/** 重大度の説明（PR の本文・コメント・出力） */
export function formatSeverity(judgment: IncidentSeverityJudgment): string {
  return judgment.labels.length === 0
    ? `${judgment.severity}（重大度のラベルがないので、設定の既定値 incident.defaultSeverity）`
    : `${judgment.severity}（ラベル ${judgment.labels.join("・")}）`;
}

/**
 * セキュリティの事案のラベルが付いた Issue に書くコメント。公開の Issue に中身を書くこと自体が漏えいになるので、
 * Issue の中身は引用も要約もせず、決まった文だけを書く（decisions.md「M6 #199」）
 */
export function securityIssueComment(needsHumanLabel: string): string {
  return `Okloom は、セキュリティの事案のラベルが付いた Issue を自動では扱いません。作業役も調査も動かさずに人に回しました（\`${needsHumanLabel}\`）。

脆弱性や情報漏えいの疑いは、公開の Issue ではなく、リポジトリの非公開の報告（GitHub の Private vulnerability reporting。窓口はリポジトリの SECURITY.md）で知らせてください。公開の Issue に詳しい内容が書かれている場合は、内容を消すか Issue を閉じることを検討してください。`;
}

/** 空白を 1 つにそろえる（例文との比べ方。改行と字下げの違いは問わない） */
function squash(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** 中身から HTML コメントを除く（手で書いた本文に、記入例をコメントで残すことがある） */
function withoutComments(text: string): string {
  return text.replace(/<!--[\s\S]*?(-->|$)/g, "").trim();
}

/** コードブロック（render を付けた欄）の囲みを除いた中身 */
function unfenced(text: string): string {
  const match = /^(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n?\1\s*$/.exec(text);
  return match === null ? text : (match[2] ?? "");
}

/** 1 つの欄が足りないか。足りていれば null */
function missingReason(field: IncidentField, value: string | undefined): MissingReason | null {
  if (value === undefined) return "no_heading";
  const content = withoutComments(value);
  if (content === "" || content === NO_RESPONSE || unfenced(content).trim() === "") {
    return "empty";
  }
  if (field.placeholder !== "" && squash(unfenced(content)) === squash(field.placeholder)) {
    return "placeholder";
  }
  return null;
}

/** 障害の Issue の本文を項目ごとに読み、足りない必須項目を挙げる */
export function parseIncidentBody(body: string): ParsedIncident {
  const found = splitSections(
    body,
    INCIDENT_FIELDS.map((field) => field.label),
  );
  const fields = {} as Record<IncidentFieldId, string>;
  const missing: MissingIncidentField[] = [];
  for (const field of INCIDENT_FIELDS) {
    const value = found.get(field.label);
    const reason = missingReason(field, value);
    fields[field.id] = reason === null && value !== undefined ? withoutComments(value) : "";
    if (reason !== null && field.required) {
      missing.push({ id: field.id, label: field.label, reason });
    }
  }
  return { fields, missing };
}

const REASON_TEXT: { readonly [K in MissingReason]: string } = {
  no_heading: "見出しがない",
  empty: "中身が空",
  placeholder: "テンプレートの記入例のまま",
};

export function formatMissingField(field: MissingIncidentField): string {
  return `${field.label}（${REASON_TEXT[field.reason]}）`;
}

/**
 * 返事のコメント（decisions.md「M6 #201」）から、項目の見出しの下に書かれた中身を読む。足りないとみなす中身
 * （空・記入例のまま）は読まない。見出しのない文は答えにしない
 */
export function readIncidentAnswer(text: string): Map<IncidentFieldId, string> {
  const found = splitSections(
    text,
    INCIDENT_FIELDS.map((field) => field.label),
  );
  const answers = new Map<IncidentFieldId, string>();
  for (const field of INCIDENT_FIELDS) {
    const value = found.get(field.label);
    if (value !== undefined && missingReason(field, value) === null) {
      answers.set(field.id, withoutComments(value));
    }
  }
  return answers;
}

/**
 * 作業役と評価役に渡す欄。障害の Issue にはゴール・理由・完了条件の見出しがないので、ゴールと完了条件は
 * Okloom が決まった文で書き、報告の中身はそれぞれの欄にデータとして入れる。完了条件には、再現テストを先に作る
 * こと（decisions.md「M6 #200」）を入れ、評価役が再現テストが報告の現象を再現しているかを判定する
 */
export function incidentSections(fields: IncidentFields): IssueSections {
  const inGoalOrReason: readonly IncidentFieldId[] = ["what", "expected", "impact"];
  const references = INCIDENT_FIELDS.filter(
    (field) => !inGoalOrReason.includes(field.id) && fields[field.id] !== "",
  ).map((field) => `### ${field.label}\n${fields[field.id]}`);
  return {
    goal: `報告された障害を直し、次の「期待した動き」のとおりに動くようにする。\n\n### 期待した動き\n${fields.expected}`,
    reason: `障害の報告があった。\n\n### 起きたこと\n${fields.what}\n\n### 影響範囲\n${fields.impact}`,
    done: [
      "- 報告の再現手順のとおりに操作すると、起きたことが起きず、期待した動きになる",
      "- 報告の障害を再現する自動テスト（できれば E2E）を足し、修正の前のコード（ベースのコミット）で落ち、修正の後に通る（落ちることと通ることは Okloom の検証ゲートが確かめる）",
      "- 再現テストは、報告の「起きたこと」と同じ現象のために落ちる（テストの書き誤りや、修正で足した関数・ファイルがないことなど、関係のない理由だけで落ちていない）",
    ].join("\n"),
    decide: "",
    prerequisites: "",
    references: references.join("\n\n"),
  };
}

/** YAML のブロックスカラー（`|`）の中身を、字下げして書く */
function block(text: string, indent: string): string {
  return text
    .split("\n")
    .map((line) => (line === "" ? "" : `${indent}${line}`))
    .join("\n");
}

/** YAML の 1 行の文字列。JSON の文字列は YAML のダブルクォートの文字列として読める */
function scalar(text: string): string {
  return JSON.stringify(text);
}

/**
 * 障害用の Issue テンプレート（GitHub の Issue フォーム）。labels は Issue に自動で付けるラベル
 * （設定の incident.labels）。取り込みのラベル（issueLabels）は付けない（書き込み権限のある人が付ける）
 */
export function renderIncidentTemplate(labels: readonly string[]): string {
  const lines = [
    "name: 障害",
    "description: 運用中のアプリで起きた障害を報告する",
    `labels: [${labels.map(scalar).join(", ")}]`,
    "body:",
    "  - type: markdown",
    "    attributes:",
    "      value: |",
    "        運用中のアプリで起きた障害を報告します。必須の欄が足りないと、Okloom は修正を始めず、足りない欄をコメントで知らせます。",
    "        各欄の見出しは、Okloom のランナーが Issue を読み取るときの目印になるので、変えないでください。わからない欄は「不明」と書いてください。",
    "        セキュリティの問題（脆弱性・情報漏えいの疑い）は、ここには書かず、リポジトリの SECURITY.md にある非公開の報告（GitHub の Private vulnerability reporting）で知らせてください。公開の Issue に書くと、それ自体が漏えいになります。",
  ];
  for (const field of INCIDENT_FIELDS) {
    lines.push(
      "  - type: textarea",
      `    id: ${field.id}`,
      "    attributes:",
      `      label: ${field.label}`,
      `      description: ${scalar(field.description)}`,
    );
    if (field.placeholder !== "") {
      lines.push("      placeholder: |", block(field.placeholder, "        "));
    }
    if (field.render !== undefined) lines.push(`      render: ${field.render}`);
    lines.push("    validations:", `      required: ${field.required}`);
  }
  return `${lines.join("\n")}\n`;
}
