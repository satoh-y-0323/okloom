/**
 * 障害の Issue で足りない情報だけを質問し、答えがそろったら再開する（docs/decisions.md「M6 #201」、
 * docs/architecture.md 11 章③）。
 *
 * - 質問：#199 の足りない項目（`parseIncidentBody` の `missing`）だけを、決まったテンプレートで聞く。LLM は使わない。
 *   質問のコメントには隠し印（`<!-- okloom:incident-question fields=... -->`）を入れ、聞いた項目を残す
 * - 質問の見分け方：隠し印があり、書いた人と書き換えた人の全員に書き込み権限があるコメント（外の人が印を真似て、
 *   回数や期限をずらせないように）
 * - 答え：最初の質問の後に、書き込み権限のある人が書いたコメント（bot・権限のない人・権限のない人が書き換えた
 *   コメントは丸ごと使わない。trust.ts の judgeComment）を古い順に読み、項目の見出しの下に書かれた中身だけを
 *   取り込む。同じ項目は後のコメントが勝つ。本文で埋まっている項目は本文のまま。本文を書き換えて答えてもよい
 *   （本文は取り込みの規則（書き手の権限）で読んだもの）
 * - 上限：最後の質問から設定の incident.answerWaitDays を過ぎるか、質問が incident.maxQuestions 回に達して
 *   なおそろわなければ人に回す。新しい答えも本文の書き換えもない間は、何も書かずに待つ
 *
 * どれも入力だけから決める純粋な関数で、GitHub を読み書きするのは呼ぶ側（run.ts）。
 */
import {
  formatMissingField,
  INCIDENT_FIELD_IDS,
  INCIDENT_FIELDS,
  type IncidentFieldId,
  type IncidentFields,
  type MissingIncidentField,
  type ParsedIncident,
  readIncidentAnswer,
} from "./incident.ts";
import {
  type AnswerRef,
  commentDigest,
  type IssueComment,
  judgeComment,
  type Permission,
} from "./trust.ts";

/** 質問のコメントの隠し印の頭。後ろに聞いた項目の ID を `fields=a,b` の形で書く */
export const QUESTION_MARKER = "<!-- okloom:incident-question";

/** 返事待ちの判定の材料 */
export type IncidentAnswerInput = {
  /** 本文を読んだ結果（incident.ts の parseIncidentBody） */
  readonly parsed: ParsedIncident;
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

export type IncidentAnswerDecision =
  /** 必須項目がそろった。fields は本文と答えを合わせたもの、answers は答えに使ったコメント */
  | {
      readonly kind: "ready";
      readonly fields: IncidentFields;
      readonly answers: readonly AnswerRef[];
      /** 答えで埋めた項目 */
      readonly answered: readonly IncidentFieldId[];
    }
  /** 足りない項目だけを聞く（最初の質問か聞き直し）。number は何回目の質問か */
  | {
      readonly kind: "ask";
      readonly missing: readonly MissingIncidentField[];
      readonly number: number;
    }
  /** 新しい答えも本文の書き換えもないので、何も書かずに待つ。deadline を過ぎたら人に回す */
  | {
      readonly kind: "wait";
      readonly missing: readonly MissingIncidentField[];
      readonly deadline: string;
    }
  /** 上限を超えたか、コメントを読み切れないので人に回す */
  | {
      readonly kind: "give_up";
      readonly missing: readonly MissingIncidentField[];
      readonly reason: "expired" | "max_questions" | "comments_incomplete";
      readonly questions: number;
    };

/** 質問の隠し印。聞いた項目の ID を残す */
export function questionMarker(missing: readonly MissingIncidentField[]): string {
  return `${QUESTION_MARKER} fields=${missing.map((field) => field.id).join(",")} -->`;
}

/** コメントの本文から、質問の隠し印で聞いた項目を読む。印がなければ null */
export function parseQuestionMarker(body: string): IncidentFieldId[] | null {
  const match = /<!-- okloom:incident-question fields=([A-Za-z,]*) -->/.exec(body);
  if (match === null) return null;
  return (match[1] ?? "")
    .split(",")
    .filter((id): id is IncidentFieldId => (INCIDENT_FIELD_IDS as readonly string[]).includes(id));
}

const DAY_MS = 24 * 60 * 60 * 1000;

function timeOf(comment: IssueComment): number {
  const time = Date.parse(comment.createdAt);
  return Number.isNaN(time) ? 0 : time;
}

/** 返事待ちの障害の Issue を、本文とコメントから判定する */
export function decideIncidentAnswers(input: IncidentAnswerInput): IncidentAnswerDecision {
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
  const trusted = input.comments
    .filter((comment) => judgeComment(comment, input.permissions).accepted)
    .sort((a, b) => timeOf(a) - timeOf(b));
  const questions = trusted.filter((comment) => parseQuestionMarker(comment.body) !== null);
  const first = questions[0];
  const last = questions.at(-1);
  if (first === undefined || last === undefined) {
    return { kind: "ask", missing: parsed.missing, number: 1 };
  }
  const replies = trusted.filter(
    (comment) => parseQuestionMarker(comment.body) === null && timeOf(comment) > timeOf(first),
  );

  // 本文で足りない項目を、答えのコメントで古い順に埋める（同じ項目は後のコメントが勝つ）
  const fields: Record<IncidentFieldId, string> = { ...parsed.fields };
  const usedBy = new Map<IncidentFieldId, IssueComment>();
  const missingIds = new Set(parsed.missing.map((field) => field.id));
  for (const reply of replies) {
    for (const [id, value] of readIncidentAnswer(reply.body)) {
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
      answered: INCIDENT_FIELDS.map((field) => field.id).filter((id) => usedBy.has(id)),
    };
  }

  // 最後の質問の後に新しい答えか本文の書き換え（聞いた項目と足りない項目が違う）があれば、残りだけを聞き直す
  const asked = parseQuestionMarker(last.body) ?? [];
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

/**
 * 足りない項目だけを聞くコメント。答えの書き方として、項目の見出しの雛形を入れる。Issue の中身は引用しない
 * （足りない項目の名前と理由だけ）
 */
export function questionComment(input: {
  readonly missing: readonly MissingIncidentField[];
  readonly number: number;
  readonly maxQuestions: number;
  readonly answerWaitDays: number;
  readonly waitingLabel: string;
}): string {
  const { missing } = input;
  const heading =
    input.number === 1
      ? "Okloom は、この障害の Issue の修正をまだ始めていません。障害用の Issue テンプレートの必須項目のうち、次が足りません:"
      : `答えをありがとうございます。まだ次の項目が足りません（質問 ${input.number} 回目／上限 ${input.maxQuestions} 回）:`;
  const template = missing.map((field) => `### ${field.label}\n<!-- ここに書く -->`).join("\n\n");
  return `${questionMarker(missing)}
${heading}

${missing.map((field) => `- ${formatMissingField(field)}`).join("\n")}

このリポジトリへの書き込み権限のある人が、このコメントへの返事として、次の見出しの下に書いてください（Issue の本文に書き足してもかまいません）。わからない項目は「不明」と書いてください。

\`\`\`markdown
${template}
\`\`\`

返事が来るまで \`${input.waitingLabel}\` を付けて待ち、次の \`okloom run\` で答えを取り込みます。見出しのない文と、書き込み権限のない人や bot のコメントは答えにしません。${input.answerWaitDays} 日たっても答えがそろわないか、質問が ${input.maxQuestions} 回に達したら、人に回します。`;
}

/** 返事待ちをやめて人に回すときのコメント */
export function giveUpComment(
  decision: Extract<IncidentAnswerDecision, { kind: "give_up" }>,
  input: { readonly answerWaitDays: number; readonly needsHumanLabel: string },
): string {
  const reason =
    decision.reason === "expired"
      ? `最後の質問から ${input.answerWaitDays} 日たっても、答えがそろいませんでした`
      : decision.reason === "max_questions"
        ? `質問が上限の ${decision.questions} 回に達しても、答えがそろいませんでした`
        : "コメントが多すぎて、答えを全部は読めません";
  return `Okloom は、この障害の Issue の返事待ちをやめ、人に回しました（\`${input.needsHumanLabel}\`）。${reason}。

まだ足りない項目:

${decision.missing.map((field) => `- ${formatMissingField(field)}`).join("\n")}

書き込み権限のある人が Issue の本文に書き足してから、\`${input.needsHumanLabel}\` ラベルを外してください。次の \`okloom run\` で取り込みます。`;
}
