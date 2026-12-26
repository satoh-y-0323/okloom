/**
 * Issue と PR に印（ラベル）とコメントを書く後始末（docs/decisions.md「#468」）。
 *
 * 書くものを 1 つずつ試み、どれかが失敗しても残りを書く。書けなかったものは、投げずに理由を返し、人が直すコマンドを示す。
 * ラベルは何度書いても同じなので、すぐに合計 3 回まで試みる。コメントは、返事だけが失われて書けていることがあるので、
 * 実行 ID と知らせの種類を入れた隠し印で Issue のコメントを読み直し、ないと確かめられたときだけ、あと 1 回書く。
 * PR のコメントを読む操作は口にないので、PR には 1 回だけ書く
 */
import {
  type Forge,
  ForgeError,
  LABEL_IN_PROGRESS,
  LABEL_NEEDS_HUMAN,
  LABEL_NEEDS_REVIEW,
} from "./forge.ts";
import { hiddenMark } from "./hidden-marks.ts";
import { type LogWriteError, logWriteErrorOf, UnsafePathError } from "./safe-write.ts";

/** ラベルを書くのを試す回数の上限 */
export const LABEL_TRIES = 3;
/** 合格した後や失敗の後始末で、置き場所を読むのを試す回数の上限 */
const READ_TRIES = 3;

export type LabelChange = { readonly add?: readonly string[]; readonly remove?: readonly string[] };
/** 書けなかった理由。書けていれば null */
export type Unwritten = ForgeError | LogWriteError | UnsafePathError | null;
/** 知らせの見分け。同じ実行が同じ Issue に書く知らせは、種類ごとに 1 つ */
export type Notice = {
  readonly runId: string;
  readonly kind: "refused" | "hand-off" | "quarantined" | "stopped" | "failed";
};

/** 書く操作を tries 回まで試す。置き場所かディスクの側の理由でなければ、そのまま投げる */
export function tryWrite(write: () => void, tries = 1): Unwritten {
  for (let attempt = 1; ; attempt++) {
    try {
      write();
      return null;
    } catch (error) {
      const unwritable = logWriteErrorOf(error);
      if (unwritable !== null) return unwritable;
      if (error instanceof UnsafePathError) return error;
      if (!(error instanceof ForgeError)) throw error;
      if (attempt >= tries) return error;
    }
  }
}

/** 置き場所を読む操作を、合計 3 回まで試す。だめなら最後の ForgeError を投げる */
export function readAgain<T>(read: () => T): T {
  for (let attempt = 1; ; attempt++) {
    try {
      return read();
    } catch (error) {
      if (!(error instanceof ForgeError) || attempt >= READ_TRIES) throw error;
    }
  }
}

type IssueForge = Pick<Forge, "kind" | "editLabels" | "comment" | "issueComments">;
type PullRequestForge = Pick<Forge, "kind" | "addPullRequestLabels" | "commentPullRequest">;

export const changeLabels = (
  forge: Pick<Forge, "editLabels">,
  issue: number,
  change: LabelChange,
): Unwritten => tryWrite(() => forge.editLabels(issue, change), LABEL_TRIES);

/** Issue に知らせを 1 つだけ書く */
export function commentOnce(
  forge: Pick<Forge, "comment" | "issueComments">,
  issue: number,
  body: string,
  notice: Notice,
): Unwritten {
  const mark = hiddenMark(`okloom:notice ${notice.runId} ${notice.kind}`);
  const write = (): void => forge.comment(issue, `${body.trimEnd()}\n\n${mark}`);
  const failed = tryWrite(write);
  if (!(failed instanceof ForgeError)) return failed;
  let written: boolean;
  try {
    const { comments, complete } = forge.issueComments(issue);
    written = comments.some((comment) => comment.body.includes(mark));
    if (!written && !complete) return failed;
  } catch (error) {
    // 書けたかが分からないので、二重に書かない
    if (error instanceof ForgeError) return failed;
    throw error;
  }
  return written ? null : tryWrite(write);
}

/** 人が Issue のラベルを直すコマンド。お試しモードはやり直しのコマンド */
export function labelCommand(
  kind: Forge["kind"],
  issue: number,
  change: LabelChange,
  runId: string,
): string {
  if (kind === "local") return `okloom retry ${runId} --force --local`;
  const [command, add, remove] =
    kind === "gitlab"
      ? [`glab issue update ${issue}`, "--label", "--unlabel"]
      : [`gh issue edit ${issue}`, "--add-label", "--remove-label"];
  const part = (option: string, labels: readonly string[] = []): string =>
    labels.length === 0 ? "" : ` ${option} ${labels.join(",")}`;
  return `${command}${part(add, change.add)}${part(remove, change.remove)}`;
}

const changeText = ({ add = [], remove = [] }: LabelChange): string =>
  [
    ...(add.length > 0 ? [`${add.join("・")} を付けられず`] : []),
    ...(remove.length > 0 ? [`${remove.join("・")} を外せず`] : []),
  ].join("、");

/** Issue のラベルを変え、変えられなければ直すコマンドを warn に示す。変えられたら true */
export function settleLabels(
  forge: Pick<Forge, "kind" | "editLabels">,
  issue: number,
  change: LabelChange,
  runId: string,
  warn: (text: string) => void,
): boolean {
  const failed = changeLabels(forge, issue, change);
  if (failed === null) return true;
  warn(
    `okloom: Issue #${issue} のラベルを直せませんでした（${changeText(change)}）: ${failed.message}\n  次のコマンドで直してください: ${labelCommand(forge.kind, issue, change, runId)}\n`,
  );
  return false;
}

/** Issue の後始末：コメントとラベルを別々に書く。ラベルを変えられたら true */
export function settleIssue(
  forge: IssueForge,
  issue: number,
  write: { readonly body: string; readonly labels: LabelChange; readonly notice: Notice },
  warn: (text: string) => void,
): boolean {
  const failed = commentOnce(forge, issue, write.body, write.notice);
  if (failed !== null) {
    const what = write.notice.kind === "stopped" ? "止めたこと" : "コメント";
    warn(`okloom: Issue #${issue} に${what}を書けませんでした: ${failed.message}\n`);
  }
  return settleLabels(forge, issue, write.labels, write.notice.runId, warn);
}

/**
 * 取り込みを断った Issue を人に回す。先にラベルを付け、付いたときだけコメントする（付かなければ投げるので、Issue は
 * 取り込む前のまま残る）
 */
export function refuseIssue(
  forge: IssueForge,
  issue: number,
  write: { readonly body: string; readonly remove?: readonly string[]; readonly runId: string },
  warn: (text: string) => void,
): void {
  const unlabeled = changeLabels(forge, issue, {
    add: [LABEL_NEEDS_HUMAN],
    ...(write.remove === undefined ? {} : { remove: write.remove }),
  });
  if (unlabeled !== null) throw unlabeled;
  const failed = commentOnce(forge, issue, write.body, { runId: write.runId, kind: "refused" });
  if (failed !== null) {
    warn(
      `okloom: Issue #${issue} に ${LABEL_NEEDS_HUMAN} を付けましたが、理由のコメントを書けませんでした: ${failed.message}\n`,
    );
  }
}

/** PR の後始末：人に回す印とコメントを別々に書く */
export function settlePullRequest(
  forge: PullRequestForge,
  pullRequest: string,
  body: string,
  warn: (text: string) => void,
): void {
  const unlabeled = tryWrite(
    () => forge.addPullRequestLabels(pullRequest, [LABEL_NEEDS_REVIEW]),
    LABEL_TRIES,
  );
  if (unlabeled !== null) {
    warn(
      `okloom: PR に人に回す印を付けられませんでした: ${unlabeled.message}\n${pullRequestHint(forge.kind, pullRequest)}`,
    );
  }
  const failed = tryWrite(() => forge.commentPullRequest(pullRequest, body));
  if (failed !== null) {
    warn(`okloom: PR にコメントを書けませんでした: ${failed.message}\n`);
  }
}

function pullRequestHint(kind: Forge["kind"], pullRequest: string): string {
  // お試しモードの手元の PR は自動マージしないので、印がなくても動きは変わらない
  if (kind === "local") return "";
  const command =
    kind === "gitlab"
      ? `glab mr update ${pullRequest.split("/").at(-1)} --label ${LABEL_NEEDS_REVIEW}`
      : `gh pr edit ${pullRequest} --add-label ${LABEL_NEEDS_REVIEW}`;
  return `  次のコマンドで付けてください: ${command}\n`;
}

/** 取り込み中の印だけを外す変更 */
export const RELEASE_IN_PROGRESS: LabelChange = { remove: [LABEL_IN_PROGRESS] };
