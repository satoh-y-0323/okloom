/**
 * 入力の安全対策：Okloom が読む入力を、書いた人の権限で受け付けるかを決める（docs/decisions.md「M2 #58」）。
 *
 * 公開リポジトリでは、知らない人が Issue やコメントを書ける。Okloom は無人で動くので、書き込み権限の
 * ない人が書いた文が作業役に届くと、それが攻撃の入口になる（architecture.md 12 章①）。
 *
 * 規則：入力ごとに「書いた人」（作った人と、後から書き換えた人の全員）を挙げ、全員がリポジトリへの
 * 書き込み権限（GitHub の collaborator の権限が write か admin。maintain は write、triage は read と
 * して返る）を持つときだけ受け付ける。bot・消えたアカウント・権限を読めない人は受け付けない。
 * 書き換えの履歴を読み切れないときも受け付けない。
 *
 * お試しモード（local-forge.ts。decisions.md「M7 #230」）の手元のファイルは、書けるのが手元の人だけなので、書き手を
 * 固定の名前 `local` とし、置き場所がその権限を admin として返す。規則はそのまま通す。
 *
 * GitLab（gitlab.ts。decisions.md「M7 #231」）は、プロジェクトの役割を権限に写す（Developer 以上を write、Maintainer
 * 以上を admin）。ユーザー名の形は置き場所ごとに確かめる（置き場所の isUserName。GitHub はログイン名の形 isLogin）。
 *
 * 受け付けた入力も、作業役と評価役にはデータとして渡す（JSON の文字列。issue.ts・evaluator.ts）。
 */
import { createHash } from "node:crypto";

/**
 * GitHub の collaborator の権限（`GET /repos/{owner}/{repo}/collaborators/{user}/permission` の
 * `permission`）。maintain は write、triage は read として返る。読めなかった（そういうユーザーがいない）
 * ときは none
 */
export type Permission = "admin" | "write" | "read" | "none";

/** 受け付ける権限。書き込み権限のある人だけ */
export const TRUSTED_PERMISSIONS: ReadonlySet<Permission> = new Set(["admin", "write"]);

/**
 * Okloom が読む入力と、その書き手。書き手は全員が書き込み権限を持つときだけ受け付ける。
 * コメントは、障害の Issue の返事待ち（decisions.md「M6 #201」）でだけ読む。PR のレビューは見落としの候補
 * （misses.ts）でだけ読む。どちらもこの規則で受け付ける
 */
export const INPUT_KINDS = {
  issue_title: "Issue の題名（作った人と、題名を変えた人）",
  issue_body: "Issue の本文（作った人と、本文を書き換えた人）",
  issue_comment:
    "Issue のコメント（書いた人と、書き換えた人）。障害の Issue の返事待ちのときだけ読む（M6 #201）",
  pull_request_review: "PR のレビュー（書いた人と、書き換えた人）。M2 では読まない",
} as const;
export type InputKind = keyof typeof INPUT_KINDS;

/** 入力を書いた人 1 人 */
export type Writer = {
  /** GitHub のログイン名。消えたアカウントなどで読めなければ null */
  readonly login: string | null;
  /** GraphQL の Actor の種類（User・Bot・Mannequin など） */
  readonly type: string;
  /** 作った人か、後から書き換えた人か */
  readonly role: "author" | "editor";
};

/** 受け付けなかった書き手 1 人と、その理由 */
export type RejectedWriter = {
  readonly input: InputKind;
  readonly login: string | null;
  readonly role: Writer["role"];
  /** 読んだ権限。bot や消えたアカウントなど、権限を読まなかったときは null */
  readonly permission: Permission | null;
  readonly reason: string;
};

export type TrustDecision = {
  readonly accepted: boolean;
  readonly rejected: readonly RejectedWriter[];
};

/** GitHub のログイン名として正しい形か（API のパスに入れる前に確かめる） */
export function isLogin(login: string): boolean {
  return /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/.test(login);
}

/**
 * 置き場所のユーザー名として正しい形かを確かめる関数。置き場所（forge.ts の Forge）が isUserName を持てばそれ、
 * なければ GitHub のログイン名の形（isLogin）。名前の形は置き場所ごとに違う（GitLab は gitlab.ts。decisions.md「M7 #231」）
 */
export function userNameCheck(reader: {
  readonly isUserName?: ((name: string) => boolean) | undefined;
}): (name: string) => boolean {
  const check = reader.isUserName;
  return check === undefined ? isLogin : (name) => check.call(reader, name);
}

/**
 * 権限を読む必要のある書き手のログイン名（重複なし）。bot などは読まずに受け付けない。isName は置き場所の
 * ユーザー名の形（既定は GitHub のログイン名の形）
 */
export function loginsToCheck(
  writers: readonly Writer[],
  isName: (name: string) => boolean = isLogin,
): string[] {
  const logins = writers.flatMap((writer) =>
    writer.type === "User" && writer.login !== null && isName(writer.login) ? [writer.login] : [],
  );
  return [...new Set(logins)];
}

/**
 * 1 つの入力を受け付けるか。permissions はログイン名ごとの権限（loginsToCheck の分）。
 * complete が false（書き換えの履歴を読み切れなかった）なら受け付けない。名前の形は、permissions にある名前（置き場所が
 * 自分の名前の形で確かめてから権限を読んだもの）か、GitHub のログイン名の形のものだけを正しいとみなす
 */
export function judgeInput(input: {
  readonly kind: InputKind;
  readonly writers: readonly Writer[];
  readonly complete: boolean;
  readonly permissions: ReadonlyMap<string, Permission>;
}): TrustDecision {
  const rejected: RejectedWriter[] = [];
  if (!input.writers.some((writer) => writer.role === "author")) {
    rejected.push({
      input: input.kind,
      login: null,
      role: "author",
      permission: null,
      reason: "書いた人がわかりません",
    });
  }
  if (!input.complete) {
    rejected.push({
      input: input.kind,
      login: null,
      role: "editor",
      permission: null,
      reason: "書き換えの履歴が多すぎて、書き換えた人を全員は読めません",
    });
  }
  const seen = new Set<string>();
  for (const writer of input.writers) {
    const key = `${writer.role}:${writer.type}:${writer.login ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const reject = (permission: Permission | null, reason: string): void => {
      rejected.push({
        input: input.kind,
        login: writer.login,
        role: writer.role,
        permission,
        reason,
      });
    };
    if (writer.login === null) {
      reject(null, "アカウントが消えているか、読めません");
    } else if (writer.type !== "User") {
      reject(null, `人のアカウントではありません（${writer.type}）`);
    } else if (!input.permissions.has(writer.login) && !isLogin(writer.login)) {
      reject(null, "ログイン名の形が正しくありません");
    } else {
      const permission = input.permissions.get(writer.login) ?? "none";
      if (!TRUSTED_PERMISSIONS.has(permission)) {
        reject(permission, `リポジトリへの書き込み権限がありません（${permission}）`);
      }
    }
  }
  return { accepted: rejected.length === 0, rejected };
}

/** Issue の題名と本文と、その書き手（GitHub から読んだもの） */
export type IssueContent = {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly url: string;
  /** OPEN・CLOSED */
  readonly state: string;
  readonly author: Writer | null;
  /** 本文を書き換えた人（GitHub の userContentEdits。作った人を含むことがある） */
  readonly bodyEditors: readonly Writer[];
  /** 題名を変えた人（GitHub の RenamedTitleEvent） */
  readonly titleEditors: readonly Writer[];
  /** 書き換えの履歴をすべて読めたか */
  readonly complete: boolean;
  /** いまのラベル。この読み取りですべては読めなければ null（置き場所の issueLabels で読み直す） */
  readonly labels: readonly string[] | null;
};

/** Issue の題名と本文を受け付けるか */
export function judgeIssue(
  issue: IssueContent,
  permissions: ReadonlyMap<string, Permission>,
): TrustDecision {
  const author = issue.author === null ? [] : [issue.author];
  const title = judgeInput({
    kind: "issue_title",
    writers: [...author, ...issue.titleEditors],
    complete: issue.complete,
    permissions,
  });
  const body = judgeInput({
    kind: "issue_body",
    writers: [...author, ...issue.bodyEditors],
    complete: issue.complete,
    permissions,
  });
  const rejected = [...title.rejected, ...body.rejected];
  return { accepted: rejected.length === 0, rejected };
}

/** Issue のコメント 1 件と、その書き手（GitHub から読んだもの） */
export type IssueComment = {
  /** GitHub のノード ID。取り込んだ後に書き換え・削除されたかを比べるときに使う */
  readonly id: string;
  readonly body: string;
  /** 書いた時刻（ISO 8601） */
  readonly createdAt: string;
  readonly author: Writer | null;
  /** コメントを書き換えた人（GitHub の userContentEdits。作った人を含むことがある） */
  readonly editors: readonly Writer[];
  /** 書き換えの履歴をすべて読めたか */
  readonly complete: boolean;
};

/** Issue のコメントの一覧。complete が false なら、コメントが多すぎて全部は読めていない */
export type IssueComments = {
  readonly comments: readonly IssueComment[];
  readonly complete: boolean;
};

/** コメントの書き手全員（権限を読む相手） */
export function commentWriters(comment: IssueComment): Writer[] {
  return [...(comment.author === null ? [] : [comment.author]), ...comment.editors];
}

/**
 * コメントを受け付けるか。書いた人と書き換えた人の全員に書き込み権限があるときだけ受け付ける。GitHub は最後の
 * 本文しか見せないので、権限のない人が 1 度でも書き換えたコメントは丸ごと使わない（decisions.md「M6 #201」）
 */
export function judgeComment(
  comment: IssueComment,
  permissions: ReadonlyMap<string, Permission>,
): TrustDecision {
  return judgeInput({
    kind: "issue_comment",
    writers: commentWriters(comment),
    complete: comment.complete,
    permissions,
  });
}

/** コメントの本文の指紋。取り込んだ後に答えのコメントが書き換えられたかを比べる */
export function commentDigest(body: string): string {
  return createHash("sha256").update(body).digest("hex");
}

/** 答えとして使ったコメント（障害の Issue の返事待ち。decisions.md「M6 #201」） */
export type AnswerRef = {
  /** コメントのノード ID */
  readonly id: string;
  /** 使ったときの本文の指紋（commentDigest） */
  readonly digest: string;
};

/** Issue の書き手全員（権限を読む相手） */
export function issueWriters(issue: IssueContent): Writer[] {
  return [
    ...(issue.author === null ? [] : [issue.author]),
    ...issue.bodyEditors,
    ...issue.titleEditors,
  ];
}

/** 題名と本文の指紋。取り込んだ後に書き換えられたかを比べる */
export function issueDigest(issue: { readonly title: string; readonly body: string }): string {
  return createHash("sha256")
    .update(JSON.stringify([issue.title, issue.body]))
    .digest("hex");
}

const WRITER_NAMES: Readonly<Record<InputKind, Readonly<Record<Writer["role"], string>>>> = {
  issue_title: { author: "Issue を作った人", editor: "Issue の題名を変えた人" },
  issue_body: { author: "Issue を作った人", editor: "Issue の本文を書き換えた人" },
  issue_comment: { author: "コメントを書いた人", editor: "コメントを書き換えた人" },
  pull_request_review: { author: "レビューを書いた人", editor: "レビューを書き換えた人" },
};

function writerName(writer: RejectedWriter): string {
  return `${WRITER_NAMES[writer.input][writer.role]} ${writer.login ?? "（不明）"}：${writer.reason}`;
}

/** 受け付けなかった理由を、人が読む箇条書きにする（ログイン名は @ を付けずに書き、通知しない。PR の本文ではコードの書式で囲まれる） */
export function formatRejected(rejected: readonly RejectedWriter[]): string[] {
  return [...new Set(rejected.map(writerName))];
}

/** 権限のない人が書いた Issue を取り込まなかったときに、Issue に付けるコメント */
export function untrustedIssueComment(rejected: readonly RejectedWriter[], label: string): string {
  return `Okloom はこの Issue を取り込みませんでした。題名か本文を、このリポジトリへの書き込み権限がない人が書いています（ラベルが付いていても、書き込み権限のある人が書いたものだけを受け付けます）。

${formatRejected(rejected)
  .map((line) => `- ${line}`)
  .join("\n")}

書き込み権限のある人が中身を確かめ、新しい Issue として書き直してから、取り込むラベルを付けてください。この Issue には \`${label}\` を付けたので、Okloom はもう拾いません。`;
}

/** 権限と Issue を読む相手（置き場所の口 forge.ts の Forge。テストでは差し替える） */
export type TrustReader = {
  issueContent(issue: number): IssueContent;
  issueComments(issue: number): IssueComments;
  permissionOf(login: string): Permission;
  /** 置き場所のユーザー名として正しい形か。なければ GitHub のログイン名の形（isLogin） */
  readonly isUserName?: ((name: string) => boolean) | undefined;
};

/** 書き手の権限を読む。cache に同じ実行で読んだ分を置き、同じ人を何度も読まない */
export function readPermissions(
  reader: TrustReader,
  writers: readonly Writer[],
  cache: Map<string, Permission> = new Map(),
): Map<string, Permission> {
  for (const login of loginsToCheck(writers, userNameCheck(reader))) {
    if (!cache.has(login)) cache.set(login, reader.permissionOf(login));
  }
  return cache;
}

/** 取り込んだ後に Issue の題名か本文か、答えに使ったコメントが変わったか。変わっていなければ null */
export type IssueEdit = {
  /** 書き込み権限のない書き手（いなければ空） */
  readonly untrusted: readonly string[];
  /** 答えに使ったコメントのうち、書き換えられたか消されたものの数（障害の Issue の返事待ち。M6 #201） */
  readonly answers?: number;
};

/** いまの Issue。承認判定が使う */
export type IssueNow = {
  /** 閉じられているか */
  readonly closed: boolean;
  readonly labels: readonly string[];
  readonly edit: IssueEdit | null;
};

/**
 * 承認判定の前に Issue を読み直す（decisions.md「#467」）。閉じられたか・いまのラベル・書き換えを 1 回の読み取りで
 * そろえる。ラベルをすべては読めなかったときだけ読み直し、それも失敗したら置き場所の失敗のまま投げる
 */
export function readIssueNow(
  reader: TrustReader & { issueLabels(issue: number): readonly string[] },
  issueNumber: number,
  digest: string,
  answers: readonly AnswerRef[] = [],
): IssueNow {
  const current = reader.issueContent(issueNumber);
  return {
    closed: current.state !== "OPEN",
    labels: current.labels ?? reader.issueLabels(issueNumber),
    edit: issueEditOf(reader, current, digest, answers),
  };
}

/**
 * 読み直した Issue を、取り込んだときの指紋（issueDigest）と比べる。変わっていれば、いまの書き手を
 * 権限で判定し直した結果を返す。答えに使ったコメント（answers）があれば、それも読み直し、書き換えられたか
 * 消されたかを確かめる。作業役と評価役に渡したのは取り込んだときの内容のままなので、
 * 変わった内容は使わず、承認判定で人に回す（approval.ts の issue_edited）
 */
function issueEditOf(
  reader: TrustReader,
  current: IssueContent,
  digest: string,
  answers: readonly AnswerRef[],
): IssueEdit | null {
  const untrusted: string[] = [];
  let edited = false;
  if (issueDigest(current) !== digest) {
    edited = true;
    const decision = judgeIssue(current, readPermissions(reader, issueWriters(current)));
    untrusted.push(...formatRejected(decision.rejected));
  }
  let changedAnswers = 0;
  if (answers.length > 0) {
    const comments = reader.issueComments(current.number).comments;
    for (const answer of answers) {
      const comment = comments.find((c) => c.id === answer.id);
      if (comment !== undefined && commentDigest(comment.body) === answer.digest) continue;
      changedAnswers++;
      if (comment !== undefined) {
        const decision = judgeComment(comment, readPermissions(reader, commentWriters(comment)));
        untrusted.push(...formatRejected(decision.rejected));
      }
    }
  }
  if (!edited && changedAnswers === 0) return null;
  return {
    untrusted: [...new Set(untrusted)],
    ...(changedAnswers > 0 ? { answers: changedAnswers } : {}),
  };
}
