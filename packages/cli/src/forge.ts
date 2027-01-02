/**
 * Issue と PR の置き場所（GitHub・GitLab と、お試しモードの手元のファイル）を読み書きする口（docs/architecture.md「Issue と
 * PR の置き場所の口」「お試しモード」「GitLab」。docs/decisions.md「M7 #229」「M7 #230」「M7 #231」）。
 *
 * - 呼ぶ側（run.ts・merge.ts・stop.ts・audit.ts・metrics.ts・misses.ts・incident-cases.ts・rules.ts・
 *   init-project-layer.ts・base-branch.ts）は、`open-forge.ts` の `openForge` で開いた `Forge` だけを使い、
 *   置き場所の実装（github.ts・gitlab.ts・local-forge.ts）を直接使わない
 * - 失敗は `ForgeError`（置き場所の実装の失敗はこれを継ぐ。GitHub は `GitHubError`、GitLab は `GitLabError`）
 * - PR は URL の文字列で、Issue は番号で指す
 * - 状態の言葉（PR の `state` の OPEN・CLOSED・MERGED、`mergeStateStatus`、`reviewDecision`、レビューの状態、
 *   PR の操作の種類）は GitHub の言葉をそのまま共通の言葉にする。ほかの置き場所の実装は、この言葉に写して返す
 *   （GitLab のマージリクエストは PR として扱い、写し方は gitlab.ts に書く）
 * - CI を待つ材料（`ci`）は任意の機能。持たない置き場所では、自動マージは CI を待たない
 * - GitHub だけの機能（セキュリティアドバイザリー・一時的な非公開フォーク・読むだけの gh に絞る守り）は口に入れない。
 *   `okloom security`（security.ts・security-fix.ts・evidence.ts）は github.ts の `GitHub` を直接使い、GitLab の
 *   プロジェクトでは理由を示して止まる（security-forge.ts）
 */
import type { CiDefinitions, WorkflowRun } from "./ci-expectation.ts";
import type { IssueComments, IssueContent, Permission, Writer } from "./trust.ts";

/** 取り込み中の印 */
export const LABEL_IN_PROGRESS = "okloom:in-progress";
/** 人に回した印。Okloom はこのラベルの付いた Issue を拾わない。人が外すと、また拾う */
export const LABEL_NEEDS_HUMAN = "okloom:needs-human";
/**
 * 人に回した PR の印。承認判定（approval.ts）か自動マージ（merge.ts）が付ける。付いた PR は自動マージしない。
 * 合格した後に人が付けると、自動マージを止められる。人に回した PR は人がマージする
 */
export const LABEL_NEEDS_REVIEW = "okloom:needs-review";
/**
 * 隔離した Issue の印（quarantine.ts）。claude が環境のせいで続けて動かなかった Issue に付ける。
 * Okloom はこのラベルの付いた Issue を拾わない。人が外すと、また拾う
 */
export const LABEL_QUARANTINED = "okloom:quarantined";
/**
 * 返事待ちの印（decisions.md「M6 #201」）。障害の Issue で足りない情報を質問したときに付ける。Okloom は付いた
 * Issue を、答えがそろったか・上限を超えたかを確かめるためだけに読む。そろえば外して再開する
 */
export const LABEL_WAITING_INFO = "okloom:waiting-info";
/**
 * 緊急停止の合図（stop.ts。decisions.md「M7 #227」）。開いている Issue にこのラベルがあり、付けた人に書き込み権限が
 * あれば、okloom run と自動マージは次の区切りで止まり、外すか Issue を閉じるまで新しい作業を始めない
 */
export const LABEL_STOP = "okloom:stop";
/**
 * 自動マージをさせない合図（decisions.md「#288」）。人が Issue に付けると、Okloom は取り込んで作業するが、合格しても
 * 自動マージせず、PR に LABEL_NEEDS_REVIEW を付けて人に回す（approval.ts の `no_auto_merge_label`。設定の approval が
 * なくても効く）。戦略セレクタはリスクがあるとみなす（strategy.ts）。LABEL_NEEDS_REVIEW は Okloom が人に知らせる印で、
 * こちらは人が Okloom に指示する印（LABEL_STOP と同じ側）
 */
export const LABEL_NO_AUTO_MERGE = "okloom:no-auto-merge";
/**
 * 依存の脆弱性の対応の Issue の印（decisions.md「#298」）。Okloom が Dependabot alert 1 件ごとに作る Issue に付け、
 * 本文の印でアラートを指す（vulnerability.ts）
 */
export const LABEL_DEPS = "okloom:deps";
/**
 * 性能の改善の Issue の印（decisions.md「#306」）。付いた Issue は、評価役の合格の後に新旧の性能を比べ（perf.ts）、
 * 設定の perf の目標に届き、ほかの指標が許す幅を超えて悪くならないときだけ PR にする
 */
export const LABEL_PERF = "okloom:perf";
/**
 * ベースで check が落ちていてよいという明示（base-check.ts。decisions.md「#321」）。人が Issue に付けると、作業役を
 * 起動する前のベースの check を飛ばす。付けた最後の出来事の人が、人のアカウントで書き込み権限を持つときだけ効く
 */
export const LABEL_BASE_FAILING_OK = "okloom:base-failing-ok";
/**
 * PoC の Issue の印（poc-run.ts。decisions.md「#344」）。人が付けると、`okloom poc` が案ごとの試作を並べて作り、比べた
 * 結果を Issue にコメントする。`okloom run` は取り込まない
 */
export const LABEL_POC = "okloom:poc";
/** PoC の試作がそろい、人が案を選ぶのを待っている */
export const LABEL_POC_READY = "okloom:poc-ready";
/** 人が案を選び、Okloom が ADR の PR を作った */
export const LABEL_POC_DECIDED = "okloom:poc-decided";
/** 捨てる日を過ぎて、Okloom が試作をすべて片付けた */
export const LABEL_POC_DISCARDED = "okloom:poc-discarded";

/** Okloom が使うラベル。無ければ作る */
/** 技術選定の依頼（docs/decisions.md「#345」）。`okloom tech` が前提を集めて候補を出す。`okloom run` は取り込まない */
export const LABEL_TECH = "okloom:tech";
/** 技術選定の候補を出し、PoC の Issue を作った。PoC で人が選ぶのを待っている */
export const LABEL_TECH_PROPOSED = "okloom:tech-proposed";
/** 技術選定で選んだ構成を、Okloom が `.okloom/stack.json` の PR にした */
export const LABEL_TECH_DECIDED = "okloom:tech-decided";

/** ラベルの名前と見た目。色は `#` なしの 16 進 6 桁 */
export type LabelDefinition = {
  readonly name: string;
  readonly color: string;
  readonly description: string;
};

/** すべてのラベルの名前の始まり。gitlab.ts は、これで一覧を絞る */
export const LABEL_PREFIX = "okloom:";

export const OKLOOM_LABELS: readonly LabelDefinition[] = [
  { name: LABEL_IN_PROGRESS, color: "1d76db", description: "Okloom が取り込んで作業中" },
  { name: LABEL_NEEDS_HUMAN, color: "d93f0b", description: "Okloom が人に回した" },
  {
    name: LABEL_NEEDS_REVIEW,
    color: "fbca04",
    description: "Okloom が人に回した PR（自動マージしない。付けると止まる）",
  },
  {
    name: LABEL_QUARANTINED,
    color: "5319e7",
    description: "環境のせいで続けて失敗したので Okloom が取り込まない（外すと戻る）",
  },
  {
    name: LABEL_WAITING_INFO,
    color: "c5def5",
    description: "Okloom が足りない情報を質問して、返事を待っている",
  },
  {
    name: LABEL_STOP,
    color: "b60205",
    description: "緊急停止。開いている Issue に付けると Okloom が止まる（外すか閉じると再開）",
  },
  {
    name: LABEL_NO_AUTO_MERGE,
    color: "0e8a16",
    description: "Issue に付けると、Okloom は作業するが自動マージせず PR を人に回す",
  },
  {
    name: LABEL_DEPS,
    color: "0366d6",
    description: "Okloom が Dependabot alert から作った、依存の脆弱性の対応",
  },
  {
    name: LABEL_PERF,
    color: "006b75",
    description: "性能の改善。Okloom が新旧を同じ条件で測り、目標に届いたときだけ PR にする",
  },
  {
    name: LABEL_BASE_FAILING_OK,
    color: "f9d0c4",
    description: "ベースで check が落ちていてよい。作業役を起動する前のベースの check を飛ばす",
  },
  {
    name: LABEL_POC,
    color: "bfd4f2",
    description: "PoC。Okloom が案ごとの試作を並べて作り、証拠を比べた表を Issue に書く",
  },
  {
    name: LABEL_POC_READY,
    color: "d4c5f9",
    description: "PoC の試作がそろった。人が案を選んでコメントするのを待っている",
  },
  {
    name: LABEL_POC_DECIDED,
    color: "c2e0c6",
    description: "PoC の案が選ばれ、Okloom が ADR の PR を作った",
  },
  {
    name: LABEL_POC_DISCARDED,
    color: "e4e669",
    description: "PoC の捨てる日を過ぎ、Okloom が試作を片付けた",
  },
  {
    name: LABEL_TECH,
    color: "0052cc",
    description:
      "技術選定（新規アプリ）。Okloom が前提を集めて技術の候補を出し、PoC の Issue を作る",
  },
  {
    name: LABEL_TECH_PROPOSED,
    color: "bfdadc",
    description: "技術の候補を出して PoC の Issue を作った。PoC で人が案を選ぶのを待っている",
  },
  {
    name: LABEL_TECH_DECIDED,
    color: "c2e0c6",
    description: "技術選定で選んだ構成を、Okloom が .okloom/stack.json の PR にした",
  },
];

/**
 * 置き場所にあるラベルの色と説明が、決めたものと同じか（docs/decisions.md「#399」）。書き方だけの違い（色の `#` と
 * 大文字・小文字、説明の空と null）は同じとみなし、毎回書き直さない。名前の比べ方は置き場所ごとに違うので、ここでは見ない
 */
export function sameLabelLook(
  existing: { readonly color?: unknown; readonly description?: unknown },
  label: LabelDefinition,
): boolean {
  const color = typeof existing.color === "string" ? existing.color : "";
  return (
    color.replace(/^#/, "").toLowerCase() === label.color.toLowerCase() &&
    (existing.description ?? "") === label.description
  );
}

/** ラベルの一覧を読めず、すべてを書く道に戻ることを知らせる 1 行（標準エラーに出す） */
export function labelsUnreadNotice(error: ForgeError): string {
  const reason = error.message.replace(/\s+/g, " ").trim().slice(0, 500);
  return `ラベルの一覧を読めないので、Okloom のラベルをすべて書き直します: ${reason}\n`;
}

/** 置き場所の読み書きの失敗。置き場所の実装の失敗（GitHubError など）はこれを継ぐ */
export class ForgeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ForgeError";
  }
}

export type Issue = {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly url: string;
  readonly labels: readonly string[];
};

/** Issue の一覧の絞り方 */
export type IssueFilter = {
  /** 担当者（ログイン名か `@me`）。省略すれば絞らない */
  readonly assignee?: string | undefined;
};

/** CI のチェック 1 つ。結果は 3 つに分ける */
export type PullRequestCheck = {
  readonly name: string;
  readonly bucket: "pass" | "fail" | "pending";
};

/** コミットごとに PR を読む回数の上限（pullRequestsOfCommits。GitLab は 1 件 3 秒ほどなので、長くて 5 分） */
export const MAX_COMMIT_READS = 100;

/** PullRequestView の mergeStateStatus：置き場所がマージを処理している途中（GitLab の locked。#467） */
export const MERGE_IN_PROGRESS = "MERGING";

export type PullRequestView = {
  /** OPEN・CLOSED・MERGED */
  readonly state: string;
  readonly isDraft: boolean;
  readonly labels: readonly string[];
  /** 置き場所が見ている head のコミット（マージ済みなら、マージしたときの head） */
  readonly headRefOid: string;
  /** マージする先のブランチ */
  readonly baseRefName: string;
  /**
   * GitHub の mergeStateStatus の言葉（CLEAN・BLOCKED・BEHIND・DIRTY・UNSTABLE・HAS_HOOKS・UNKNOWN など）。置き場所が
   * マージを処理している途中なら MERGE_IN_PROGRESS
   */
  readonly mergeStateStatus: string;
  /** レビューの状態（APPROVED・REVIEW_REQUIRED・CHANGES_REQUESTED、なければ空） */
  readonly reviewDecision: string;
  /** head のコミットに付いたチェック（GitHub では Actions の CheckRun と、外部の StatusContext） */
  readonly checks: readonly PullRequestCheck[];
  /** マージ済みなら、ベースブランチにできたコミット */
  readonly mergeCommit: string | null;
};

/** PR のいまの状態だけ（peekPullRequest） */
export type PullRequestPeek = Omit<PullRequestView, "reviewDecision" | "checks">;

/** PR の経過（指標が読む） */
export type PullRequestTimeline = {
  readonly number: number;
  readonly url: string;
  readonly state: "OPEN" | "CLOSED" | "MERGED";
  readonly createdAt: string;
  /** マージした時刻。マージしていなければ null */
  readonly mergedAt: string | null;
  /** 閉じた時刻（マージしたときも入る）。開いていれば null */
  readonly closedAt: string | null;
  /** マージでベースブランチにできたコミット。マージしていなければ null */
  readonly mergeCommit: string | null;
};

/** PR のレビュー 1 件。author は書き手のログイン名（消えたユーザーなら null） */
export type PullRequestReview = {
  readonly author: string | null;
  /** APPROVED・CHANGES_REQUESTED・COMMENTED など */
  readonly state: string;
  readonly body: string;
};

/** PR の最後の head・マージのコミット・レビュー（見落としの候補が読む） */
export type PullRequestReviewed = {
  readonly number: number;
  readonly url: string;
  readonly state: "OPEN" | "CLOSED" | "MERGED";
  /** 最後の head のコミット（マージした PR は、マージしたときの head） */
  readonly headRefOid: string;
  readonly mergeCommit: string | null;
  readonly reviews: readonly PullRequestReview[];
};

/** Issue にラベルを付けた出来事 1 件 */
export type LabelEvent = {
  /** 付けた人。消えたアカウントなどで読めなければ null */
  readonly actor: Writer | null;
  readonly createdAt: string;
};

/** PR の操作の種類（GitHub の GraphQL の __typename の言葉。REST の言葉は github.ts が直す） */
export const PULL_REQUEST_ACTIVITY_KINDS = [
  "MergedEvent",
  "ClosedEvent",
  "ReopenedEvent",
  "LabeledEvent",
  "UnlabeledEvent",
  "PullRequestReview",
] as const;
export type PullRequestActivityKind = (typeof PULL_REQUEST_ACTIVITY_KINDS)[number];

/** PR にした操作 1 件 */
export type PullRequestActivity = {
  /** 置き場所での操作の ID（同じ操作を 2 度記録しないための鍵。GitHub はノード ID） */
  readonly id: string;
  readonly kind: PullRequestActivityKind;
  readonly at: string;
  /** した人。消えたアカウントなどで読めなければ null */
  readonly actor: Writer | null;
  /** ラベルの付け外しなら、そのラベル */
  readonly label: string | null;
  /** レビューなら、その状態（APPROVED・CHANGES_REQUESTED・COMMENTED・DISMISSED） */
  readonly state: string | null;
  /** マージなら、ベースにできたコミット */
  readonly commit: string | null;
};

/**
 * 自動マージが CI を待つ材料（任意の機能。ci-expectation.ts）。持たない置き場所では、自動マージは CI を待たない
 */
export type ForgeCi = {
  /** ベースブランチの必須チェックの名前。読めなければ ForgeError */
  requiredStatusChecks(branch: string): string[];
  /** コミットに付いた CI の実行（GitHub はワークフローの実行、GitLab はパイプライン） */
  workflowRuns(commit: string): WorkflowRun[];
  /** head のコミットの CI の定義の読み方（GitHub Actions・GitLab CI） */
  readonly definitions: CiDefinitions;
};

/**
 * 依存の脆弱性の知らせ（任意の機能。decisions.md「#298」）。GitHub は Dependabot alerts を読む。GitLab とお試しモードは
 * 持たず、`okloom run` は取り込みを飛ばす。アラートは REST API の形のまま返し、形は vulnerability.ts が確かめる
 */
export type ForgeVulnerabilityAlerts = {
  /** 開いている Dependabot alerts */
  openAlerts(): unknown[];
  /** Dependabot alert 1 件 */
  alert(number: number): unknown;
  /** ラベルの付いた Issue（開いているものと閉じたもの）。本文の印でアラートを見分ける */
  labeledIssues(
    label: string,
  ): { readonly number: number; readonly state: string; readonly body: string }[];
};

declare const passed: unique symbol;
/**
 * 置き場所に書いてよい文。`outgoing.ts` で、秘密と手元のパスを伏せ、メンションなどを文字に直したもの。置き場所の実装は
 * この型の文だけを受け取るので、通していない文を書くと型の検査で落ちる（docs/decisions.md「#440」）
 */
export type OutgoingText = string & { readonly [passed]: true };

export type NewIssue<Text extends string = string> = {
  readonly title: Text;
  readonly body: Text;
  readonly labels?: readonly string[];
};

export type NewPullRequest<Text extends string = string> = {
  readonly base: string;
  readonly head: string;
  readonly title: Text;
  readonly body: Text;
  readonly labels?: readonly string[];
  /** この PR のマージで閉じる Issue。本文の `Closes #<番号>` の行は、この番号のものだけが効く */
  readonly closes?: number | undefined;
};

export type MergeRequest<Text extends string = string> = {
  readonly headCommit: string;
  readonly body: Text;
};

/**
 * 置き場所の実装（github.ts・gitlab.ts・local-forge.ts）の形。文を書く操作は OutgoingText だけを受け取る。呼ぶ側が使うのは
 * `open-forge.ts` が返す Forge で、`outgoing.ts` の `passOutgoing` がこの形から作る
 */
export type RawForge = Omit<
  Forge,
  "comment" | "createIssue" | "createPullRequest" | "commentPullRequest" | "mergePullRequest"
> & {
  readonly comment: (issue: number, body: OutgoingText) => void;
  readonly createIssue: (issue: NewIssue<OutgoingText>) => string;
  readonly createPullRequest: (pr: NewPullRequest<OutgoingText>) => string;
  readonly commentPullRequest: (pr: string, body: OutgoingText) => void;
  readonly mergePullRequest: (pr: string, merge: MergeRequest<OutgoingText>) => void;
};

export type LabelChange = { readonly add?: readonly string[]; readonly remove?: readonly string[] };
export type LabelTarget = { readonly issue: number } | { readonly pullRequest: string };

/**
 * 人がシェルに貼るラベルのコマンドを組む。値はどれも、引用符がなくてもシェルが読み替えない文字だけのときに使い、
 * 違えば null
 */
export function labelFixCommand(
  command: readonly string[],
  change: LabelChange,
  options: { readonly add: string; readonly remove: string },
): string | null {
  const words = [
    ...command,
    ...(change.add?.length ? [options.add, change.add.join(",")] : []),
    ...(change.remove?.length ? [options.remove, change.remove.join(",")] : []),
  ];
  return words.every((word) => /^[A-Za-z0-9._:/@,-]+$/.test(word)) ? words.join(" ") : null;
}

/** Issue と PR の置き場所の口。失敗はどれも ForgeError を投げる */
export type Forge = {
  /** 置き場所の種類（監査ログの書き手の種類に使う。なければ GitHub として扱う） */
  readonly kind?: "github" | "gitlab" | "local" | undefined;
  // ---- リポジトリ ----
  /** 既定のブランチ */
  defaultBranch(): string;
  /**
   * リポジトリの画面の URL（`https://<ホスト>/<パス>`）。チームのページが、集めた行からこのリポジトリのものを選ぶ。
   * 持たない置き場所では undefined
   */
  readonly repositoryUrl?: (() => string) | undefined;
  /**
   * 置き場所にログインしている人のログイン名（実行記録の「起動した人」と、チームで使う印の持ち主。decisions.md「#334」）。
   * 読めなければ ForgeError。持たない置き場所では undefined
   */
  readonly viewer?: (() => string) | undefined;
  /** ユーザーのリポジトリへの権限。ユーザーがいなければ none */
  permissionOf(login: string): Permission;
  /**
   * 置き場所のユーザー名として正しい形か（API に渡す前に確かめる。trust.ts の userNameCheck）。なければ GitHub の
   * ログイン名の形
   */
  readonly isUserName?: ((name: string) => boolean) | undefined;
  /**
   * Okloom が使うラベル（OKLOOM_LABELS）をそろえる。一覧を読み、ないものを作り、色か説明の違うものだけを直す。一覧を
   * 読めなければ標準エラーに 1 行出し、すべてを書く（decisions.md「#399」）
   */
  ensureLabels(): void;

  // ---- Issue ----
  /**
   * ラベルがすべて付いた、開いている Issue。番号の小さい順。filter.assignee を渡すと、その人（ログイン名か、
   * 置き場所にログインしている人を指す `@me`）が担当者に含まれる Issue だけを返す（decisions.md「#334」）
   */
  listOpenIssues(labels: readonly string[], filter?: IssueFilter): Issue[];
  /** Issue の題名・本文・状態・ラベルと、その書き手（作った人・本文を書き換えた人・題名を変えた人） */
  issueContent(issue: number): IssueContent;
  /** Issue のコメントと、その書き手 */
  issueComments(issue: number): IssueComments;
  /** Issue に name のラベルを付けた出来事（古い順） */
  labelEvents(issue: number, label: string): LabelEvent[];
  /** Issue が開いているか（OPEN・CLOSED） */
  issueState(issue: number): string;
  /** Issue のいまのラベル */
  issueLabels(issue: number): string[];
  editLabels(
    issue: number,
    change: { readonly add?: readonly string[]; readonly remove?: readonly string[] },
  ): void;
  /**
   * 人が Issue か PR のラベルを直すときの、コマンドか直し方の文。対象のリポジトリもここに入れる。置き場所には問い合わせない
   * （ラベルを書けなかった直後に使う）。言えなければ null
   */
  readonly labelFix?: ((target: LabelTarget, change: LabelChange) => string | null) | undefined;
  readonly comment: (issue: number, body: string) => void;
  /** Issue を「完了」として閉じる */
  closeIssue(issue: number): void;
  /** Issue を作り、URL を返す。ラベルは先に作っておく */
  readonly createIssue: (issue: NewIssue) => string;

  // ---- PR ----
  /** 開いている PR の head のブランチ名 */
  listOpenPullRequestHeads(): string[];
  /** PR を作り、URL を返す。ブランチ（head）は先に push しておく。ラベルは先に作っておく */
  readonly createPullRequest: (pr: NewPullRequest) => string;
  /** PR のいまの状態（自動マージの前に読み直す） */
  viewPullRequest(pr: string): PullRequestView;
  /** PR のいまの状態だけ。チェックとレビューが要らないときに使い、それらを読めない失敗に引きずられない */
  peekPullRequest(pr: string): PullRequestPeek;
  /** PR を作った時刻とマージ・閉じた時刻 */
  pullRequestTimeline(pr: string): PullRequestTimeline;
  /** PR の最後の head とマージのコミットとレビュー */
  pullRequestReviewed(pr: string): PullRequestReviewed;
  /**
   * PR に人や Okloom がした操作（PR ごとに古い順）。読めない PR だけを ForgeError にし、ほかの PR は読む
   */
  pullRequestActivities(prUrls: readonly string[]): Map<string, PullRequestActivity[] | ForgeError>;
  addPullRequestLabels(pr: string, labels: readonly string[]): void;
  readonly commentPullRequest: (pr: string, body: string) => void;
  /**
   * PR を squash でマージする。PR の head が headCommit でなければ置き場所が断る（判定していないコミットを
   * マージしない）
   */
  readonly mergePullRequest: (pr: string, merge: MergeRequest) => void;

  // ---- 任意の機能 ----
  /**
   * コミットごとの、branch にマージされた PR の番号（PR を通さなかったコミットは null）。リベースや早送りで 1 つの PR が
   * いくつものコミットになるリポジトリでも、変更を PR ごとに 1 件と数えるため（decisions.md「#349」の 3/3）。commits は
   * 新しい順に渡す。読む回数の上限を超えた古いコミットは、結果に入れない。読むのに失敗したら ForgeError。持たない置き場所では undefined
   */
  readonly pullRequestsOfCommits?:
    | ((branch: string, commits: readonly string[]) => Map<string, number | null>)
    | undefined;
  /** CI を待つ材料。持たない置き場所では undefined */
  readonly ci?: ForgeCi | undefined;
  /** 依存の脆弱性の知らせ。持たない置き場所では undefined */
  readonly vulnerabilityAlerts?: ForgeVulnerabilityAlerts | undefined;
};
