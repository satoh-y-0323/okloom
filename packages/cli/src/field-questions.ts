/**
 * Issue の本文の決まった見出し（項目）を読み、足りない項目だけを質問して、答えがそろったら再開する共通の部品
 * （docs/decisions.md「M6 #199」「M6 #201」「#345」）。障害の Issue（incident.ts・incident-questions.ts）と
 * 技術選定の依頼（tech.ts）が、項目の一覧と質問の印の名前を渡して使う。
 *
 * - 「足りない」：見出しがない・中身が空（空白と HTML コメントだけ、GitHub が空の欄に入れる `_No response_`）・
 *   テンプレートの例文（placeholder）のまま。「不明」と書いてあれば埋まったとみなす（同じ項目を何度も聞き返さない）
 * - 質問：足りない項目だけを、決まったテンプレートで聞く。LLM は使わない。質問のコメントには隠し印
 *   （`<!-- okloom:<印の名前> fields=... -->`）を入れ、聞いた項目を残す
 * - 質問の見分け方：隠し印があり、書いた人と書き換えた人の全員に書き込み権限があるコメント（外の人が印を真似て、
 *   回数や期限をずらせないように）
 * - 答え：最初の質問の後に、書き込み権限のある人が書いたコメント（bot・権限のない人・権限のない人が書き換えた
 *   コメントは丸ごと使わない。trust.ts の judgeComment）を古い順に読み、項目の見出しの下に書かれた中身だけを
 *   取り込む。同じ項目は後のコメントが勝つ。本文で埋まっている項目は本文のまま
 * - 上限：最後の質問から answerWaitDays を過ぎるか、質問が maxQuestions 回に達してなおそろわなければ人に回す。
 *   新しい答えも本文の書き換えもない間は、何も書かずに待つ
 *
 * どれも入力だけから決める純粋な関数で、置き場所を読み書きするのは呼ぶ側。
 */
import { hiddenInIncoming } from "./hidden-characters.ts";
import { hiddenMark } from "./hidden-marks.ts";
import { NO_RESPONSE, splitSections } from "./issue.ts";
import {
  type AnswerRef,
  commentDigest,
  type IssueComment,
  judgeComment,
  type Permission,
} from "./trust.ts";

/** Issue の 1 つの項目 */
export type QuestionField<Id extends string = string> = {
  readonly id: Id;
  /** 見出し（Issue フォームの label）。本文はこの見出しで読む */
  readonly label: string;
  readonly description: string;
  readonly placeholder: string;
  readonly required: boolean;
  /** Issue フォームの render（指定するとコードブロックになる） */
  readonly render?: string;
};

/** 足りない理由。no_heading：見出しがない。empty：中身が空。placeholder：テンプレートの例文のまま */
export const MISSING_REASONS = ["no_heading", "empty", "placeholder"] as const;
export type MissingReason = (typeof MISSING_REASONS)[number];

export type MissingField<Id extends string = string> = {
  readonly id: Id;
  readonly label: string;
  readonly reason: MissingReason;
};

export type ParsedFields<Id extends string = string> = {
  /** 項目ごとの中身。足りない項目は空文字 */
  readonly fields: { readonly [K in Id]: string };
  /** 足りない必須項目。並びは項目の一覧の順 */
  readonly missing: readonly MissingField<Id>[];
};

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
function missingReason(field: QuestionField, value: string | undefined): MissingReason | null {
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

/** 本文を項目ごとに読み、足りない必須項目を挙げる */
export function parseFields<Id extends string>(
  body: string,
  fields: readonly QuestionField<Id>[],
): ParsedFields<Id> {
  const found = splitSections(
    body,
    fields.map((field) => field.label),
  );
  const values = {} as Record<Id, string>;
  const missing: MissingField<Id>[] = [];
  for (const field of fields) {
    const value = found.get(field.label);
    const reason = missingReason(field, value);
    values[field.id] = reason === null && value !== undefined ? withoutComments(value) : "";
    if (reason !== null && field.required) {
      missing.push({ id: field.id, label: field.label, reason });
    }
  }
  return { fields: values, missing };
}

const REASON_TEXT: { readonly [K in MissingReason]: string } = {
  no_heading: "見出しがない",
  empty: "中身が空",
  placeholder: "テンプレートの記入例のまま",
};

export function formatMissingField(field: MissingField): string {
  return `${field.label}（${REASON_TEXT[field.reason]}）`;
}

/**
 * 返事のコメントから、項目の見出しの下に書かれた中身を読む。足りないとみなす中身（空・記入例のまま）は読まない。
 * 見出しのない文は答えにしない
 */
export function readFieldAnswer<Id extends string>(
  text: string,
  fields: readonly QuestionField<Id>[],
): Map<Id, string> {
  const found = splitSections(
    text,
    fields.map((field) => field.label),
  );
  const answers = new Map<Id, string>();
  for (const field of fields) {
    const value = found.get(field.label);
    if (value !== undefined && missingReason(field, value) === null) {
      answers.set(field.id, withoutComments(value));
    }
  }
  return answers;
}

/** 質問の隠し印の名前（`<!-- okloom:<名前> fields=... -->`）。英小文字と `-` */
export type QuestionMarkerName = string;

/** 質問の隠し印。聞いた項目の ID を残す */
export function questionMarker(name: QuestionMarkerName, missing: readonly MissingField[]): string {
  return hiddenMark(`okloom:${name} fields=${missing.map((field) => field.id).join(",")}`);
}

/** コメントの本文から、質問の隠し印で聞いた項目を読む。印がなければ null */
export function parseQuestionMarker<Id extends string>(
  name: QuestionMarkerName,
  body: string,
  ids: readonly Id[],
): Id[] | null {
  const match = new RegExp(`<!-- okloom:${name} fields=([A-Za-z,]*) -->`).exec(body);
  if (match === null) return null;
  return (match[1] ?? "")
    .split(",")
    .filter((id): id is Id => (ids as readonly string[]).includes(id));
}

/** 返事待ちの判定の材料 */
export type AnswerInput<Id extends string> = {
  /** 項目の一覧 */
  readonly fields: readonly QuestionField<Id>[];
  /** 質問の隠し印の名前 */
  readonly marker: QuestionMarkerName;
  /** 本文を読んだ結果（parseFields） */
  readonly parsed: ParsedFields<Id>;
  /** Issue のコメント（古い順でなくてよい） */
  readonly comments: readonly IssueComment[];
  /** コメントを全部読めたか。読めなければ判定できないので人に回す */
  readonly commentsComplete: boolean;
  /** コメントの書き手の権限（trust.ts の readPermissions） */
  readonly permissions: ReadonlyMap<string, Permission>;
  readonly now: Date;
  readonly answerWaitDays: number;
  readonly maxQuestions: number;
};

export type AnswerDecision<Id extends string> =
  /** 必須項目がそろった。fields は本文と答えを合わせたもの、answers は答えに使ったコメント */
  | {
      readonly kind: "ready";
      readonly fields: { readonly [K in Id]: string };
      readonly answers: readonly AnswerRef[];
      /** 答えで埋めた項目 */
      readonly answered: readonly Id[];
    }
  /** 足りない項目だけを聞く（最初の質問か聞き直し）。number は何回目の質問か */
  | {
      readonly kind: "ask";
      readonly missing: readonly MissingField<Id>[];
      readonly number: number;
    }
  /** 新しい答えも本文の書き換えもないので、何も書かずに待つ。deadline を過ぎたら人に回す */
  | {
      readonly kind: "wait";
      readonly missing: readonly MissingField<Id>[];
      readonly deadline: string;
    }
  /** 上限を超えたか、コメントを読み切れないので人に回す */
  | {
      readonly kind: "give_up";
      readonly missing: readonly MissingField<Id>[];
      readonly reason: "expired" | "max_questions" | "comments_incomplete";
      readonly questions: number;
    };

const DAY_MS = 24 * 60 * 60 * 1000;

function timeOf(comment: IssueComment): number {
  const time = Date.parse(comment.createdAt);
  return Number.isNaN(time) ? 0 : time;
}

/** 返事待ちの Issue を、本文とコメントから判定する */
export function decideAnswers<Id extends string>(input: AnswerInput<Id>): AnswerDecision<Id> {
  const { parsed } = input;
  if (parsed.missing.length === 0) {
    return { kind: "ready", fields: parsed.fields, answers: [], answered: [] };
  }
  if (!input.commentsComplete) {
    return {
      kind: "give_up",
      missing: parsed.missing,
      reason: "comments_incomplete",
      questions: 0,
    };
  }
  const ids = input.fields.map((field) => field.id);
  const markerOf = (body: string): Id[] | null => parseQuestionMarker(input.marker, body, ids);
  const trusted = input.comments
    .filter((comment) => judgeComment(comment, input.permissions).accepted)
    .sort((a, b) => timeOf(a) - timeOf(b));
  const questions = trusted.filter((comment) => markerOf(comment.body) !== null);
  const first = questions[0];
  const last = questions.at(-1);
  if (first === undefined || last === undefined) {
    return { kind: "ask", missing: parsed.missing, number: 1 };
  }
  const replies = trusted.filter(
    (comment) => markerOf(comment.body) === null && timeOf(comment) > timeOf(first),
  );

  // 本文で足りない項目を、答えのコメントで古い順に埋める（同じ項目は後のコメントが勝つ）
  const fields = { ...parsed.fields } as Record<Id, string>;
  const usedBy = new Map<Id, IssueComment>();
  const missingIds = new Set(parsed.missing.map((field) => field.id));
  for (const reply of replies) {
    for (const [id, value] of readFieldAnswer(reply.body, input.fields)) {
      if (!missingIds.has(id)) continue;
      fields[id] = value;
      usedBy.set(id, reply);
    }
  }
  const remaining = parsed.missing.filter((field) => !usedBy.has(field.id));
  if (remaining.length === 0) {
    const used = [...new Set(usedBy.values())].sort((a, b) => timeOf(a) - timeOf(b));
    return {
      kind: "ready",
      fields,
      answers: used.map((comment) => ({ id: comment.id, digest: commentDigest(comment.body) })),
      answered: ids.filter((id) => usedBy.has(id)),
    };
  }

  // 最後の質問の後に新しい答えか本文の書き換え（聞いた項目と足りない項目が違う）があれば、残りだけを聞き直す
  const asked = markerOf(last.body) ?? [];
  const sameAsAsked =
    asked.length === remaining.length && remaining.every((field) => asked.includes(field.id));
  const newReply = replies.some((reply) => timeOf(reply) > timeOf(last));
  if (!sameAsAsked || newReply) {
    if (questions.length >= input.maxQuestions) {
      return {
        kind: "give_up",
        missing: remaining,
        reason: "max_questions",
        questions: questions.length,
      };
    }
    return { kind: "ask", missing: remaining, number: questions.length + 1 };
  }
  const deadline = timeOf(last) + input.answerWaitDays * DAY_MS;
  if (input.now.getTime() > deadline) {
    return { kind: "give_up", missing: remaining, reason: "expired", questions: questions.length };
  }
  return { kind: "wait", missing: remaining, deadline: new Date(deadline).toISOString() };
}

/** 答えに使ったコメント（answers）にある、見えない文字（docs/decisions.md「#481」）。なければ空 */
export const hiddenInAnswers = (
  comments: readonly IssueComment[],
  answers: readonly AnswerRef[],
): string[] =>
  hiddenInIncoming(
    comments
      .filter((comment) => answers.some((answer) => answer.id === comment.id))
      .map((comment) => ({
        where: `答えのコメント（${comment.createdAt}）`,
        text: comment.body,
      })),
  );

/**
 * 足りない項目だけを聞くコメント。答えの書き方として、項目の見出しの雛形を入れる。Issue の中身は引用しない
 * （足りない項目の名前と理由だけ）
 */
export function fieldQuestionComment(input: {
  readonly marker: QuestionMarkerName;
  readonly missing: readonly MissingField[];
  readonly number: number;
  readonly maxQuestions: number;
  readonly answerWaitDays: number;
  readonly waitingLabel: string;
  /** 最初の質問の頭の文（「Okloom は、…まだ始めていません。…次が足りません:」） */
  readonly firstHeading: string;
  /** 答えを取り込むコマンド（`okloom run` など） */
  readonly command: string;
}): string {
  const { missing } = input;
  const heading =
    input.number === 1
      ? input.firstHeading
      : `答えをありがとうございます。まだ次の項目が足りません（質問 ${input.number} 回目／上限 ${input.maxQuestions} 回）:`;
  const template = missing.map((field) => `### ${field.label}\n<!-- ここに書く -->`).join("\n\n");
  return `${questionMarker(input.marker, missing)}
${heading}

${missing.map((field) => `- ${formatMissingField(field)}`).join("\n")}

このリポジトリへの書き込み権限のある人が、このコメントへの返事として、次の見出しの下に書いてください（Issue の本文に書き足してもかまいません）。わからない項目は「不明」と書いてください。

\`\`\`markdown
${template}
\`\`\`

返事が来るまで \`${input.waitingLabel}\` を付けて待ち、次の \`${input.command}\` で答えを取り込みます。見出しのない文と、書き込み権限のない人や bot のコメントは答えにしません。${input.answerWaitDays} 日たっても答えがそろわないか、質問が ${input.maxQuestions} 回に達したら、人に回します。`;
}

/** 返事待ちをやめて人に回すときのコメント */
export function fieldGiveUpComment(
  decision: Extract<AnswerDecision<string>, { kind: "give_up" }>,
  input: {
    readonly answerWaitDays: number;
    readonly needsHumanLabel: string;
    /** 「この障害の Issue」「この技術選定の依頼」など */
    readonly subject: string;
    readonly command: string;
  },
): string {
  const reason =
    decision.reason === "expired"
      ? `最後の質問から ${input.answerWaitDays} 日たっても、答えがそろいませんでした`
      : decision.reason === "max_questions"
        ? `質問が上限の ${decision.questions} 回に達しても、答えがそろいませんでした`
        : "コメントが多すぎて、答えを全部は読めません";
  return `Okloom は、${input.subject}の返事待ちをやめ、人に回しました（\`${input.needsHumanLabel}\`）。${reason}。

まだ足りない項目:

${decision.missing.map((field) => `- ${formatMissingField(field)}`).join("\n")}

書き込み権限のある人が Issue の本文に書き足してから、\`${input.needsHumanLabel}\` ラベルを外してください。次の \`${input.command}\` で取り込みます。`;
}

/** YAML のブロックスカラー（`|`）の中身を、字下げして書く */
function block(text: string, indent: string): string {
  return text
    .split("\n")
    .map((line) => (line === "" ? "" : `${indent}${line}`))
    .join("\n");
}

/** YAML の 1 行の文字列。JSON の文字列は YAML のダブルクォートの文字列として読める */
export function yamlScalar(text: string): string {
  return JSON.stringify(text);
}

/** 項目の一覧から、GitHub の Issue フォームの body の行を作る */
export function issueFormFieldLines(fields: readonly QuestionField[]): string[] {
  const lines: string[] = [];
  for (const field of fields) {
    lines.push(
      "  - type: textarea",
      `    id: ${field.id}`,
      "    attributes:",
      `      label: ${field.label}`,
      `      description: ${yamlScalar(field.description)}`,
    );
    if (field.placeholder !== "") {
      lines.push("      placeholder: |", block(field.placeholder, "        "));
    }
    if (field.render !== undefined) lines.push(`      render: ${field.render}`);
    lines.push("    validations:", `      required: ${field.required}`);
  }
  return lines;
}
