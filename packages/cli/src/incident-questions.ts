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
 * どれも入力だけから決める純粋な関数で、GitHub を読み書きするのは呼ぶ側（run.ts）。判定とコメントの組み立ては、
 * 技術選定の依頼（tech.ts）と共通の field-questions.ts にあり、ここは障害の項目と印の名前を渡す（#345）。
 */
import {
  type AnswerDecision,
  decideAnswers,
  fieldGiveUpComment,
  fieldQuestionComment,
  questionMarker as marker,
  parseQuestionMarker as parseMarker,
} from "./field-questions.ts";
import {
  INCIDENT_FIELD_IDS,
  INCIDENT_FIELDS,
  type IncidentFieldId,
  type MissingIncidentField,
  type ParsedIncident,
} from "./incident.ts";
import type { IssueComment, Permission } from "./trust.ts";

/** 質問の隠し印の名前 */
const MARKER_NAME = "incident-question";

/** 質問のコメントの隠し印の頭。後ろに聞いた項目の ID を `fields=a,b` の形で書く */
export const QUESTION_MARKER = `<!-- okloom:${MARKER_NAME}`;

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

export type IncidentAnswerDecision = AnswerDecision<IncidentFieldId>;

/** 質問の隠し印。聞いた項目の ID を残す */
export function questionMarker(missing: readonly MissingIncidentField[]): string {
  return marker(MARKER_NAME, missing);
}

/** コメントの本文から、質問の隠し印で聞いた項目を読む。印がなければ null */
export function parseQuestionMarker(body: string): IncidentFieldId[] | null {
  return parseMarker(MARKER_NAME, body, INCIDENT_FIELD_IDS);
}

/** 返事待ちの障害の Issue を、本文とコメントから判定する */
export function decideIncidentAnswers(input: IncidentAnswerInput): IncidentAnswerDecision {
  return decideAnswers({ ...input, fields: INCIDENT_FIELDS, marker: MARKER_NAME });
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
  return fieldQuestionComment({
    ...input,
    marker: MARKER_NAME,
    firstHeading:
      "Okloom は、この障害の Issue の修正をまだ始めていません。障害用の Issue テンプレートの必須項目のうち、次が足りません:",
    command: "okloom run",
  });
}

/** 返事待ちをやめて人に回すときのコメント */
export function giveUpComment(
  decision: Extract<IncidentAnswerDecision, { kind: "give_up" }>,
  input: { readonly answerWaitDays: number; readonly needsHumanLabel: string },
): string {
  return fieldGiveUpComment(decision, {
    ...input,
    subject: "この障害の Issue ",
    command: "okloom run",
  });
}
