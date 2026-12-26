#!/usr/bin/env node
/**
 * テスト用の偽の gh。本物の GitHub に触れずに、Okloom が使う gh のコマンドを、JSON ファイルに置いた
 * Issue とラベルの状態に対して実行する。ランナーのテストと E2E で使う。
 *
 * 使い方：
 *   OKLOOM_GH=<このファイルのパス>         ランナーが本物の代わりにこれを起動する
 *   OKLOOM_FAKE_GH_STATE=<状態の JSON>     Issue とラベル（形は下の FakeGhState）。コマンドが書き換える
 *
 * 呼び出しは状態の隣の <状態>.calls.jsonl に 1 行ずつ残す。対応するのは次のコマンドだけで、
 * それ以外は終了コード 2 で止まる（テストが、想定していない操作に気づける）。
 *   gh issue list --state open --limit <n> [--label <l>]... [--assignee <名前|@me>] --json <fields>
 *     （--assignee は状態の assignees で絞る。@me は状態の viewer）
 *   gh issue edit <番号> [--add-label <a,b>] [--remove-label <c>]
 *   gh repo view [<o/r>] --json nameWithOwner|url（example/repo か、指定したもの）
 *   gh api graphql -f query=<Issue の題名・本文・書き手の問い合わせ> -F owner=<o> -F name=<n> -F number=<番号>
 *     （Issue の author・bodyEditors・titleEditors から、本物と同じ形で返す。問い合わせの中身は読まない）
 *   gh api graphql -f query=<Issue のコメントの問い合わせ（comments を含む）> -F owner=<o> -F name=<n> -F number=<番号>
 *     （Okloom が gh issue comment で書いたコメント（書いた人は状態の viewer、既定は maintainer）と、状態の
 *       replies（ほかの人のコメント）を、書いた時刻の順に本物と同じ形で返す）
 *   gh api user --jq .login（gh を使う人：環境変数 OKLOOM_FAKE_GH_VIEWER、なければ状態の viewer、既定は maintainer）
 *   gh api graphql -f query=<ラベルを付けた出来事の問い合わせ（LabeledEvent を含む）> -F owner=<o> -F name=<n> -F number=<番号>
 *     （Issue の labelEvents を本物と同じ形で返す。gh issue create の --label と gh issue edit の --add-label は、
 *       付けた人を状態の viewer として labelEvents に足す）
 *   gh api graphql -f query=<PR の操作の問い合わせ（PullRequestActivity。PR ごとに別名 p0・p1… を付けてまとめたもの）>
 *     （PR の activity を本物と同じ形で、別名ごとに返す。無い PR は本物と同じく、答えを null にして errors に書き、
 *       答えを出したうえで 1 で終わる）
 *   gh api repos/<o>/<r>/collaborators/<ログイン名>/permission
 *     （状態の permissions に従う。無ければ maintainer は admin、ほかは read（公開リポジトリの
 *       collaborator でない人）。値が null なら本物と同じく HTTP 404）
 *   gh api repos/<o>/<r>/security-advisories/<GHSA ID>
 *     （状態の advisories から ghsa_id の合うものを、本物の REST API と同じ形のまま返す。一時的な非公開フォークは
 *       本物と同じくアドバイザリーの private_fork に書く。無ければ本物と同じく HTTP 404）
 *   gh api --paginate repos/<o>/<r>/dependabot/alerts?state=open&per_page=100 --jq .[]
 *     （状態の dependabotAlerts のうち state が open のものを、本物の --jq .[] と同じく 1 件 1 行で返す）
 *   gh api repos/<o>/<r>/dependabot/alerts/<番号>
 *     （状態の dependabotAlerts から番号の合うものを返す。無ければ HTTP 404。dependabotUnreadable なら どちらも HTTP 403）
 *   gh issue list --state all --limit <n> --label <l>... --json number,state,body
 *   gh api repos/<o>/<r>
 *     （状態の repositories から full_name の合うものを返す（一時的な非公開フォークの clone_url・default_branch・
 *       private）。無ければ本物と同じく HTTP 404）
 *   gh issue comment <番号> --body-file -
 *   gh label list --limit <n> --json name,color,description
 *   gh label create <名前> [--color <c>] [--description <d>] [--force]
 *     （本物と同じく、大文字と小文字だけ違う名前は同じラベルとみなす。--force は名前を変えずに色と説明を直す）
 *   gh pr list --state open --limit <n> --json headRefName,isCrossRepository
 *   gh pr create --base <b> --head <h> --title <t> [--label <l>]... --body-file -
 *     （ラベルが状態に無ければ、本物と同じく失敗する）
 *     （作業ディレクトリの git の origin に head のブランチが無ければ、本物と同じく失敗する）
 *   gh pr create --base <b> --head <h> --title <t> --body-file - --repo <o/r>
 *     （状態の repositories にあるリポジトリ（非公開フォーク）の PR。head のブランチは、そのリポジトリの clone_url
 *       （手元の bare リポジトリ）に無ければ失敗する。PR には repo を書く）
 *   gh issue view <番号> --json labels|state
 *   gh issue close <番号> --reason completed
 *   gh issue create --title <t> [--label <l>]... --body-file -
 *   gh pr view <URL> --json <fields>
 *     （head は origin のブランチの先端を読む。マージした PR の head はマージしたときの先端。reviews は状態の reviews。mergeStateStatus は、ベースの先端を含めば CLEAN、
 *       含まず衝突しなければ CLEAN、衝突すれば DIRTY。チェックは状態の ci に従う）
 *   gh run list --commit <sha> --limit <n> --json <fields>
 *     （head がそのコミットの開いている PR の、状態の ci のうち workflow のあるものを、ワークフローごとの
 *       pull_request の実行として返す）
 *   gh api repos/<o>/<r>/branches/<b>・gh api repos/<o>/<r>/rules/branches/<b>
 *     （状態の requiredChecks・rulesetChecks を必須チェックとして返す。branchUnreadable なら前者は HTTP 403）
 *   gh pr edit <URL> --add-label <a,b>
 *   gh pr comment <URL> --body-file -
 *     （number・url・createdAt・mergedAt・closedAt も返す。head とマージできるかを聞かれたときだけ origin を読む）
 *   gh pr merge <URL> --squash --match-head-commit <sha> --body-file -
 *     （origin の bare リポジトリで squash のコミットを作り、ベースのブランチを進める。本文の
 *       `Closes #<番号>` の Issue を、本物と同じくベースが既定のブランチ（状態の defaultBranch、無ければ main）の
 *       ときだけ閉じる。状態の raceBeforeMerge があれば、先にベースをそこへ進める）
 *
 * 状態の issueEdits で、ほかの人が Issue の題名や本文、replies のコメントを書き換えたり消したりしたことにできる
 * （取り込んだ後の書き換えの試験）。addLabels で、ほかの人が Issue にラベルを付けたことにも、close で閉じたことにもできる。
 * 状態の failOnce で、引数が決まった並びで始まる次の呼び出しを、決まったエラー出力と終了コードで 1 回だけ失敗させる
 * （自動マージの途中の失敗の試験）。状態の loseMergeReply で、pr merge がマージした後に失敗で返り、queueMerge で、
 * マージせずに成功で返る。
 *
 * origin は手元の bare リポジトリ（パス）であること。状態の読み書きは、同時に動く複数のランナーから
 * 呼ばれても壊れないよう、状態の隣の <状態>.lock で 1 つずつにする（state-lock.ts）。
 *
 * npm の依存を持たず、ビルドもしない。公開する tarball には入れない。
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { withStateLock } from "./state-lock.ts";

/** Issue の書き手。文字列ならその名前の人（User） */
export type FakeGhActor = string | { readonly login: string | null; readonly type: string };

export type FakeGhIssue = {
  readonly number: number;
  title: string;
  body: string;
  /** 作った人。既定は "maintainer" */
  author?: FakeGhActor | null;
  /** 本文を書き換えた人（古い順） */
  bodyEditors?: FakeGhActor[];
  /** 題名を変えた人（古い順） */
  titleEditors?: FakeGhActor[];
  /** 既定は "OPEN" */
  state?: "OPEN" | "CLOSED";
  labels: string[];
  /** 担当者のログイン名 */
  assignees?: string[];
  /** Okloom が gh issue comment で書いたコメント（書いた順） */
  comments?: string[];
  /** comments を書いた時刻（ISO 8601。gh issue comment が足す。無い分は 2026-01-01） */
  commentedAt?: string[];
  /** ほかの人のコメント（返事の試験） */
  replies?: FakeGhComment[];
  /** ラベルを付けた出来事（古い順。gh issue create・gh issue edit と issueEdits の addLabels が足す） */
  labelEvents?: FakeGhLabelEvent[];
};

/** Issue にラベルを付けた出来事 */
export type FakeGhLabelEvent = {
  readonly label: string;
  readonly actor: FakeGhActor | null;
  readonly createdAt: string;
};

/** ほかの人が書いた Issue のコメント */
export type FakeGhComment = {
  /** ノード ID。無ければ IC_reply_<並びの番号> */
  readonly id?: string;
  body: string;
  /** 既定は "maintainer" */
  readonly author?: FakeGhActor | null;
  /** 書き換えた人（古い順） */
  editors?: FakeGhActor[];
  readonly createdAt: string;
};

/** PR の head に付ける偽の CI のチェック */
export type FakeGhCheck = {
  readonly name: string;
  readonly conclusion: "SUCCESS" | "FAILURE";
  /** この回数の pr view までは IN_PROGRESS を返す（既定 0） */
  readonly pendingViews?: number;
  /**
   * この回数の pr view までは、チェックも実行も返さない（GitHub がチェックを遅れて登録する。既定 0）。
   * pendingViews は、現れた後も含めた pr view の回数で数える
   */
  readonly hiddenViews?: number;
  /**
   * このチェックを動かすワークフローの名前。gh run list --commit が、同じ名前のチェックをまとめて
   * event の実行 1 つとして返す（チェックがすべて終われば completed、1 つでも FAILURE なら failure）
   */
  readonly workflow?: string;
  /** ワークフローを動かした出来事（既定 "pull_request"） */
  readonly event?: "pull_request" | "push";
};

export type FakeGhPullRequest = {
  /** --repo で作った PR のリポジトリ（非公開フォーク）。origin の PR なら無い */
  readonly repo?: string;
  readonly number: number;
  readonly base: string;
  readonly head: string;
  /** フォークから出した PR か */
  readonly fromFork?: boolean;
  readonly title: string;
  readonly body: string;
  /** PR を作ったときの、リモートの head のコミット */
  readonly headCommit: string;
  readonly labels?: string[];
  readonly url: string;
  /** 既定は "OPEN" */
  state?: "OPEN" | "CLOSED" | "MERGED";
  comments?: string[];
  /** pr view で読まれた回数（偽の CI のため） */
  views?: number;
  mergeCommit?: string;
  /** 作った時刻（pr create が書く。指標のテストでは状態に直接書く） */
  createdAt?: string;
  /** マージした時刻（pr merge が書く） */
  mergedAt?: string;
  /** 閉じた時刻（マージしたときも入る） */
  closedAt?: string;
  /** マージしたときの head のコミット（pr merge が書く。人が head に足したコミットを含む） */
  mergedHeadCommit?: string;
  /** レビュー（pr view の reviews で返す） */
  reviews?: FakeGhReview[];
  /**
   * PR にした操作（古い順。監査ログの試験）。pr create の --label・pr edit の --add-label・pr merge が、した人を
   * 状態の viewer として足す。人の操作は試験が状態に直接書く
   */
  activity?: FakeGhPrActivity[];
};

/** PR にした操作 1 件（gh api graphql の PullRequestActivity で返す） */
export type FakeGhPrActivity = {
  /** ノード ID。無ければ PRA_<PR の番号>_<並びの番号> */
  readonly id?: string;
  readonly kind:
    | "MergedEvent"
    | "ClosedEvent"
    | "ReopenedEvent"
    | "LabeledEvent"
    | "UnlabeledEvent"
    | "PullRequestReview";
  readonly actor: FakeGhActor | null;
  readonly at: string;
  readonly label?: string;
  readonly state?: string;
  readonly commit?: string;
};

/** PR のレビュー 1 件。author はログイン名 */
export type FakeGhReview = {
  readonly author: string;
  readonly state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED";
  readonly body: string;
};

/**
 * ほかの人が Issue を書き換える（取り込んだ後の書き換えの試験）。on のコマンド（`pr create`・`pr view`・
 * `issue edit` など、gh の最初の 2 語）が最初に呼ばれた後に当て、使ったら消す
 */
export type FakeGhIssueEdit = {
  readonly on: string;
  readonly issue: number;
  readonly title?: string;
  readonly body?: string;
  /** replies のコメントを書き換える（body が null なら消す） */
  readonly reply?: { readonly id: string; readonly body: string | null };
  /** Issue にラベルを付ける（付けた人は editor。ラベルは状態の labels になくても足す） */
  readonly addLabels?: readonly string[];
  /** Issue を閉じる */
  readonly close?: boolean;
  readonly editor: FakeGhActor;
};

export type FakeGhState = {
  /** コミットごとの、main にマージされた PR の番号（gh api graphql の CommitPullRequests で返す）。無いコミットは PR なし */
  commitPullRequests?: Record<string, number>;
  issueEdits?: FakeGhIssueEdit[];
  /** gh を使う人（Okloom のコメントの書き手）。既定は "maintainer" */
  viewer?: string;
  /** ログイン名ごとのリポジトリへの権限。null なら、そういうユーザーはいない（HTTP 404） */
  permissions?: Record<string, "admin" | "write" | "read" | null>;
  /** 本物と同じく、ここにないラベルを Issue に付けようとすると失敗する */
  labels: Array<{ name: string; color?: string; description?: string }>;
  /** 次の gh label list が答えた後に、ほかの okloom が作ったことにするラベル（#399）。使ったら消す */
  labelsAfterList?: Array<{ name: string; color?: string; description?: string }>;
  issues: FakeGhIssue[];
  pullRequests?: FakeGhPullRequest[];
  /** すべての PR の head に付ける偽の CI。無ければチェックなし */
  ci?: FakeGhCheck[];
  /**
   * ベースブランチの保護の必須チェック（gh api repos/<o>/<r>/branches/<b> の protection.required_status_checks.contexts）。
   * 無ければ保護なし
   */
  requiredChecks?: string[];
  /** ルールセットの必須チェック（gh api repos/<o>/<r>/rules/branches/<b> の required_status_checks） */
  rulesetChecks?: string[];
  /** true なら、gh api repos/<o>/<r>/branches/<b> が権限のエラー（HTTP 403）で失敗する */
  branchUnreadable?: boolean;
  /**
   * 次の pr merge の直前に、ベースのブランチをこのコミットに進める（ほかの clone のマージが、
   * Okloom の確認とマージの間に入った競合を作る）。使ったら消す
   */
  raceBeforeMerge?: string;
  /**
   * 引数がこの並び（args）で始まる次の gh の呼び出しを、決まったエラー出力（stderr）と終了コード（exitCode）で
   * 1 回だけ失敗させる（自動マージの途中の失敗の再現。M7 #286）。使ったら消す
   */
  failOnce?: Array<{ args: string[]; stderr: string; exitCode: number }>;
  /**
   * 次の pr merge が、マージした後に、このエラー出力と終了コード 1 で返る（マージの返事だけが届かない。#467）。
   * 続く pr view も failNextViews 回だけ同じエラー出力で失敗する（既定 0）。使ったら消す
   */
  loseMergeReply?: {
    stderr: string;
    failNextViews?: number;
    /** マージしたときの head をこのコミットにする（ほかの人が先に別の head をマージしていた） */
    mergedHead?: string;
  };
  /** 次の pr merge が、マージせずに成功で返る（マージキューに入っただけ。#467）。使ったら消す */
  queueMerge?: boolean;
  /**
   * リポジトリの既定のブランチ。無ければ main。PR の `Closes #<番号>` は、ここへのマージでだけ効く。
   * `gh repo view --json defaultBranchRef` もこれを返す
   */
  defaultBranch?: string;
  /**
   * リポジトリのセキュリティアドバイザリー（本物の REST API の形。ghsa_id・state・summary・description・
   * vulnerabilities・private_fork など）。gh api で読むだけで、偽の gh は書き換えない
   */
  advisories?: Array<Record<string, unknown>>;
  /**
   * gh api repos/<o>/<r> で読めるリポジトリ（本物の REST API の形の一部。full_name・clone_url・default_branch・private）。
   * アドバイザリーの一時的な非公開フォークを置き、clone_url は手元の bare リポジトリのパスにする
   */
  repositories?: Array<{
    full_name: string;
    clone_url: string;
    default_branch: string;
    private: boolean;
    /** 公開の範囲（組織のダッシュボードの送り先の確かめ。#349） */
    visibility?: "public" | "internal" | "private";
  }>;
  /**
   * Dependabot alerts（本物の REST API の形。number・state・dependency・security_advisory・security_vulnerability・
   * html_url）。gh api で読むだけで、偽の gh は書き換えない。dependabotUnreadable なら本物と同じく HTTP 403
   */
  dependabotAlerts?: Array<Record<string, unknown>>;
  dependabotUnreadable?: boolean;
};

/** 本物と同じく、Dependabot alerts を読む権限がなければ HTTP 403 で終わる */
function dependabotReadable(state: FakeGhState): void {
  if (state.dependabotUnreadable !== true) return;
  process.stdout.write(`{"message":"Resource not accessible by integration","status":"403"}`);
  process.stderr.write("gh: Resource not accessible by integration (HTTP 403)\n");
  process.exit(1);
}

function fail(message: string): never {
  process.stderr.write(`fake-gh: ${message}\n`);
  process.exit(2);
}

function options(args: readonly string[]): { positional: string[]; named: Map<string, string[]> } {
  const positional: string[] = [];
  const named = new Map<string, string[]>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--force" || arg === "--squash") {
      named.set(arg, [""]);
    } else if (arg.startsWith("--")) {
      const value = args[i + 1];
      if (value === undefined) {
        fail(`${arg} に値がありません`);
      }
      named.set(arg, [...(named.get(arg) ?? []), value]);
      i++;
    } else {
      positional.push(arg);
    }
  }
  return { positional, named };
}

function findIssue(state: FakeGhState, number: string | undefined): FakeGhIssue {
  const issue = state.issues.find((i) => String(i.number) === number);
  if (issue === undefined) {
    process.stderr.write(`GraphQL: Could not resolve to an issue with the number of ${number}.\n`);
    process.exit(1);
  }
  return issue;
}

/** pr view の回数で、もう現れたチェック（hiddenViews を過ぎたもの） */
function visibleChecks(state: FakeGhState, pr: FakeGhPullRequest): FakeGhCheck[] {
  return (state.ci ?? []).filter((check) => (pr.views ?? 0) > (check.hiddenViews ?? 0));
}

function findPullRequest(state: FakeGhState, ref: string | undefined): FakeGhPullRequest {
  const pr = (state.pullRequests ?? []).find(
    (p) => p.url === ref || String(p.number) === ref || p.head === ref,
  );
  if (pr === undefined) {
    process.stderr.write(`no pull requests found for ${ref}\n`);
    process.exit(1);
  }
  return pr;
}

/** origin（手元の bare リポジトリ）に対する git */
function remoteGit(args: readonly string[]): { status: number | null; stdout: string } {
  const url = spawnSync("git", ["remote", "get-url", "origin"], { encoding: "utf8" });
  if (url.status !== 0) fail("origin の URL がわかりません");
  const result = spawnSync("git", [`--git-dir=${url.stdout.trim()}`, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "fake-gh",
      GIT_AUTHOR_EMAIL: "fake-gh@example.invalid",
      GIT_COMMITTER_NAME: "fake-gh",
      GIT_COMMITTER_EMAIL: "fake-gh@example.invalid",
    },
  });
  return { status: result.status, stdout: result.stdout.trim() };
}

function remoteRef(branch: string): string {
  const result = remoteGit(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  return result.status === 0 ? result.stdout : "";
}

/** base と head を合わせた木。衝突すれば null */
function mergedTree(base: string, head: string): string | null {
  if (remoteGit(["merge-base", "--is-ancestor", base, head]).status === 0) {
    return remoteGit(["rev-parse", `${head}^{tree}`]).stdout;
  }
  const result = remoteGit(["merge-tree", "--write-tree", base, head]);
  return result.status === 0 ? (result.stdout.split("\n")[0] ?? null) : null;
}

function main(): void {
  const statePath = process.env.OKLOOM_FAKE_GH_STATE;
  if (!statePath) {
    fail("OKLOOM_FAKE_GH_STATE に状態のパスを指定してください");
  }
  withStateLock(`${statePath}.lock`, () => handle(statePath), fail);
}

function actorJson(actor: FakeGhActor | null): unknown {
  if (actor === null) return null;
  return typeof actor === "string"
    ? { __typename: "User", login: actor }
    : { __typename: actor.type, login: actor.login };
}

/** Issue のコメントを、書いた時刻の順に本物の GraphQL と同じ形で返す */
function handleComments(state: FakeGhState, issue: FakeGhIssue): void {
  const viewer = viewerOf(state);
  const own = (issue.comments ?? []).map((body, i) => ({
    id: `IC_okloom_${issue.number}_${i}`,
    body,
    createdAt: issue.commentedAt?.[i] ?? "2026-01-01T00:00:00Z",
    author: actorJson(viewer),
    edits: [] as unknown[],
  }));
  const replies = (issue.replies ?? []).map((reply, i) => ({
    id: reply.id ?? `IC_reply_${i}`,
    body: reply.body,
    createdAt: reply.createdAt,
    author: actorJson(reply.author === undefined ? "maintainer" : reply.author),
    edits: (reply.editors ?? []).map((editor) => ({ editor: actorJson(editor) })),
  }));
  const nodes = [...own, ...replies]
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    .map(({ edits, ...node }) => ({
      ...node,
      userContentEdits: { totalCount: edits.length, nodes: edits },
    }));
  process.stdout.write(
    `${JSON.stringify({
      data: {
        repository: { issue: { comments: { totalCount: nodes.length, nodes } } },
      },
    })}\n`,
  );
}

/** gh api（graphql と collaborators の権限だけ） */
/**
 * gh を使う人。環境変数 OKLOOM_FAKE_GH_VIEWER があればそれ（チームの試験で、同じ状態を共有する clone ごとに
 * 別の人にする）、なければ状態の viewer、既定は maintainer
 */
function viewerOf(state: FakeGhState): string {
  return process.env.OKLOOM_FAKE_GH_VIEWER ?? state.viewer ?? "maintainer";
}

function handleApi(state: FakeGhState, args: readonly string[]): void {
  if (args[0] === "--paginate") {
    const [, endpoint, ...rest] = args;
    const list = /^repos\/[^/]+\/[^/]+\/dependabot\/alerts\?state=open&per_page=100$/.exec(
      endpoint ?? "",
    );
    if (list === null || rest.join(" ") !== "--jq .[]") {
      fail(`対応していない gh api です: ${args.join(" ")}`);
    }
    dependabotReadable(state);
    for (const alert of state.dependabotAlerts ?? []) {
      if (alert.state === "open") process.stdout.write(`${JSON.stringify(alert)}\n`);
    }
    return;
  }
  const [endpoint, ...rest] = args;
  // gh でログインしている人（状態の viewer）
  if (endpoint === "user") {
    if (rest.join(" ") !== "--jq .login") fail(`対応していない gh api です: ${args.join(" ")}`);
    process.stdout.write(`${viewerOf(state)}\n`);
    return;
  }
  const dependabot = /^repos\/[^/]+\/[^/]+\/dependabot\/alerts\/(\d+)$/.exec(endpoint ?? "");
  if (dependabot !== null) {
    if (rest.length > 0) fail(`対応していない gh api です: ${args.join(" ")}`);
    dependabotReadable(state);
    const found = (state.dependabotAlerts ?? []).find((a) => String(a.number) === dependabot[1]);
    if (found === undefined) {
      process.stdout.write(`{"message":"Not Found","status":"404"}`);
      process.stderr.write("gh: Not Found (HTTP 404)\n");
      process.exit(1);
    }
    process.stdout.write(`${JSON.stringify(found)}\n`);
    return;
  }
  if (endpoint === "graphql") {
    const fields = new Map<string, string>();
    for (let i = 0; i < rest.length; i += 2) {
      if (rest[i] !== "-f" && rest[i] !== "-F") fail(`gh api graphql の引数が違います: ${rest[i]}`);
      const [key = "", ...value] = (rest[i + 1] ?? "").split("=");
      fields.set(key, value.join("="));
    }
    const query = fields.get("query") ?? "";
    if (query.includes("CommitPullRequests")) {
      const objects = [...query.matchAll(/(c\d+): object\(oid: "([0-9a-f]+)"\)/g)].map(
        ([, alias = "", oid = ""]) => {
          const merged = (state.pullRequests ?? []).find((pr) => pr.mergeCommit === oid);
          const number = state.commitPullRequests?.[oid] ?? merged?.number;
          const nodes =
            number === undefined ? [] : [{ number, state: "MERGED", baseRefName: "main" }];
          return [alias, { associatedPullRequests: { nodes } }] as const;
        },
      );
      process.stdout.write(
        `${JSON.stringify({ data: { repository: Object.fromEntries(objects) } })}\n`,
      );
      return;
    }
    if (query.includes("PullRequestActivity")) {
      // 本物と同じく、PR ごとの別名（p0: repository(owner: "o", name: "n") { pullRequest(number: N) …）で返す
      const data: Record<string, unknown> = {};
      const aliases =
        /(p\d+): repository\(owner: "[^"]*", name: "[^"]*"\) \{ pullRequest\(number: (\d+)\)/g;
      const errors: { type: string; path: string[]; message: string }[] = [];
      for (const [, alias = "", number] of query.matchAll(aliases)) {
        const pr = (state.pullRequests ?? []).find((p) => String(p.number) === number);
        if (pr === undefined) {
          data[alias] = { pullRequest: null };
          errors.push({
            type: "NOT_FOUND",
            path: [alias, "pullRequest"],
            message: `Could not resolve to a PullRequest with the number of ${number}.`,
          });
          continue;
        }
        const nodes = (pr.activity ?? []).slice(-100).map((a, index) => {
          const base = { __typename: a.kind, id: a.id ?? `PRA_${pr.number}_${index + 1}` };
          if (a.kind === "PullRequestReview") {
            return { ...base, submittedAt: a.at, state: a.state ?? "", author: actorJson(a.actor) };
          }
          return {
            ...base,
            createdAt: a.at,
            actor: actorJson(a.actor),
            ...(a.label === undefined ? {} : { label: { name: a.label } }),
            ...(a.commit === undefined ? {} : { commit: { oid: a.commit } }),
          };
        });
        data[alias] = { pullRequest: { timelineItems: { nodes } } };
      }
      // 本物の gh と同じく、エラーがあっても答えを出し、エラーを stderr に書いて 1 で終わる
      process.stdout.write(
        `${JSON.stringify(errors.length === 0 ? { data } : { data, errors })}\n`,
      );
      if (errors.length > 0) {
        process.stderr.write(`gh: ${errors.map((e) => e.message).join("\n")}\n`);
        process.exit(1);
      }
      return;
    }
    if (query.includes("LabeledEvent")) {
      const issue = findIssue(state, fields.get("number"));
      const nodes = (issue.labelEvents ?? []).slice(-100).map((event) => ({
        createdAt: event.createdAt,
        label: { name: event.label },
        actor: actorJson(event.actor),
      }));
      process.stdout.write(
        `${JSON.stringify({ data: { repository: { issue: { timelineItems: { nodes } } } } })}\n`,
      );
      return;
    }
    if (query.includes("comments(")) {
      handleComments(state, findIssue(state, fields.get("number")));
      return;
    }
    if (!query.includes("userContentEdits")) {
      fail("gh api graphql は Issue の書き手とコメントの問い合わせだけに対応しています");
    }
    const issue = findIssue(state, fields.get("number"));
    const edits = (issue.bodyEditors ?? []).map((editor) => ({ editor: actorJson(editor) }));
    const renames = (issue.titleEditors ?? []).map((actor) => ({ actor: actorJson(actor) }));
    process.stdout.write(
      `${JSON.stringify({
        data: {
          repository: {
            issue: {
              number: issue.number,
              title: issue.title,
              body: issue.body,
              url: `https://github.com/example/repo/issues/${issue.number}`,
              state: issue.state ?? "OPEN",
              labels: {
                totalCount: issue.labels.length,
                nodes: issue.labels.slice(0, 100).map((name) => ({ name })),
              },
              author: actorJson(issue.author === undefined ? "maintainer" : issue.author),
              userContentEdits: { totalCount: edits.length, nodes: edits },
              timelineItems: { totalCount: renames.length, nodes: renames },
            },
          },
        },
      })}\n`,
    );
    return;
  }
  const branch = /^repos\/[^/]+\/[^/]+\/(rules\/)?branches\/([^?]+)(?:\?.*)?$/.exec(endpoint ?? "");
  if (branch !== null) {
    if (rest.length > 0) fail(`対応していない gh api です: ${args.join(" ")}`);
    const name = decodeURIComponent(branch[2] ?? "");
    if (branch[1] !== undefined) {
      const checks = state.rulesetChecks ?? [];
      const rules =
        checks.length === 0
          ? []
          : [
              {
                type: "required_status_checks",
                ruleset_id: 1,
                parameters: {
                  required_status_checks: checks.map((context) => ({ context })),
                  strict_required_status_checks_policy: false,
                },
              },
            ];
      process.stdout.write(`${JSON.stringify(rules)}\n`);
      return;
    }
    if (state.branchUnreadable === true) {
      process.stdout.write(`{"message":"Resource not accessible by integration","status":"403"}`);
      process.stderr.write("gh: Resource not accessible by integration (HTTP 403)\n");
      process.exit(1);
    }
    const contexts = state.requiredChecks ?? [];
    process.stdout.write(
      `${JSON.stringify({
        name,
        protected: contexts.length > 0,
        protection: {
          enabled: contexts.length > 0,
          required_status_checks: {
            enforcement_level: contexts.length > 0 ? "non_admins" : "off",
            contexts,
            checks: contexts.map((context) => ({ context, app_id: null })),
          },
        },
      })}\n`,
    );
    return;
  }
  const advisory = /^repos\/[^/]+\/[^/]+\/security-advisories\/([^/]+)$/.exec(endpoint ?? "");
  if (advisory !== null) {
    if (rest.length > 0) fail(`対応していない gh api です: ${args.join(" ")}`);
    const found = (state.advisories ?? []).find((a) => a.ghsa_id === advisory[1]);
    if (found === undefined) {
      process.stdout.write(`{"message":"Not Found","status":"404"}`);
      process.stderr.write("gh: Not Found (HTTP 404)\n");
      process.exit(1);
    }
    process.stdout.write(`${JSON.stringify(found)}\n`);
    return;
  }
  const repository = /^repos\/([^/]+\/[^/]+)$/.exec(endpoint ?? "");
  if (repository !== null) {
    const forHost = rest.length === 2 && rest[0] === "--hostname";
    if (rest.length > 0 && !forHost) fail(`対応していない gh api です: ${args.join(" ")}`);
    const found = (state.repositories ?? []).find((r) => r.full_name === repository[1]);
    if (found === undefined) {
      process.stdout.write(`{"message":"Not Found","status":"404"}`);
      process.stderr.write("gh: Not Found (HTTP 404)\n");
      process.exit(1);
    }
    process.stdout.write(`${JSON.stringify(found)}\n`);
    return;
  }
  const match = /^repos\/[^/]+\/[^/]+\/collaborators\/([^/]+)\/permission$/.exec(endpoint ?? "");
  if (match === null || rest.length > 0) fail(`対応していない gh api です: ${args.join(" ")}`);
  const login = match[1] ?? "";
  const permissions = state.permissions ?? {};
  const permission =
    login in permissions ? permissions[login] : login === "maintainer" ? "admin" : "read";
  if (permission === null || permission === undefined) {
    process.stdout.write(`{"message":"${login} is not a user","status":"404"}`);
    process.stderr.write(`gh: ${login} is not a user (HTTP 404)\n`);
    process.exit(1);
  }
  process.stdout.write(
    `${JSON.stringify({ permission, role_name: permission, user: { login } })}\n`,
  );
}

function handle(statePath: string): void {
  const args = process.argv.slice(2);
  appendFileSync(`${statePath}.calls.jsonl`, `${JSON.stringify({ args, cwd: process.cwd() })}\n`);
  const state = JSON.parse(readFileSync(statePath, "utf8")) as FakeGhState;
  const failing = (state.failOnce ?? []).findIndex((f) =>
    f.args.every((arg, i) => args[i] === arg),
  );
  if (failing >= 0) {
    const [injected] = (state.failOnce ?? []).splice(failing, 1);
    writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
    process.stderr.write(`${injected?.stderr ?? ""}\n`);
    process.exitCode = injected?.exitCode ?? 1;
    return;
  }
  const [group, command, ...rest] = args;
  if (group === "api") {
    handleApi(state, args.slice(1));
    return;
  }
  if (group === "repo" && command === "view") {
    const json = rest.indexOf("--json");
    const field = rest[json + 1];
    const repo = rest.find((arg, i) => i !== json && i !== json + 1) ?? "example/repo";
    if (field === "nameWithOwner") {
      process.stdout.write(`${JSON.stringify({ nameWithOwner: repo })}\n`);
      return;
    }
    if (field === "defaultBranchRef") {
      const name = state.defaultBranch ?? "main";
      process.stdout.write(`${JSON.stringify({ defaultBranchRef: { name } })}\n`);
      return;
    }
    if (field === "url") {
      process.stdout.write(`${JSON.stringify({ url: `https://github.com/${repo}` })}\n`);
      return;
    }
    fail("gh repo view は --json nameWithOwner・defaultBranchRef・url だけに対応しています");
  }
  const { positional, named } = options(rest);
  const one = (name: string): string | undefined => named.get(name)?.at(-1);

  if (group === "issue" && command === "list") {
    const wanted = named.get("--label") ?? [];
    // 担当者で絞る。@me は状態の viewer（gh を使う人）
    const assigneeArg = one("--assignee");
    const assignee = assigneeArg === "@me" ? viewerOf(state) : (assigneeArg ?? null);
    const fields = (one("--json") ?? fail("--json がありません")).split(",");
    const limit = Number(one("--limit") ?? "30");
    const listState = one("--state") ?? "open";
    if (listState !== "open" && listState !== "all")
      fail(`--state ${listState} には対応していません`);
    const found = state.issues
      .filter((issue) => listState === "all" || (issue.state ?? "OPEN") === "OPEN")
      .filter((issue) => wanted.every((label) => issue.labels.includes(label)))
      .filter((issue) => assignee === null || (issue.assignees ?? []).includes(assignee))
      .sort((a, b) => b.number - a.number)
      .slice(0, limit)
      .map((issue) => {
        const full: Record<string, unknown> = {
          number: issue.number,
          title: issue.title,
          body: issue.body,
          state: issue.state ?? "OPEN",
          url: `https://github.com/example/repo/issues/${issue.number}`,
          labels: issue.labels.map((name) => ({
            id: `L_${name}`,
            name,
            description: "",
            color: "",
          })),
        };
        return Object.fromEntries(fields.map((field) => [field, full[field]]));
      });
    process.stdout.write(`${JSON.stringify(found)}\n`);
    return;
  }
  if (group === "issue" && command === "view") {
    const field = one("--json");
    const issue = findIssue(state, positional[0]);
    if (field === "state") {
      process.stdout.write(`${JSON.stringify({ state: issue.state ?? "OPEN" })}\n`);
      return;
    }
    if (field !== "labels") fail("gh issue view は --json labels か state だけに対応しています");
    process.stdout.write(
      `${JSON.stringify({ labels: issue.labels.map((name) => ({ id: `L_${name}`, name })) })}\n`,
    );
    return;
  }
  if (group === "run" && command === "list") {
    const commit = one("--commit") ?? fail("gh run list は --commit だけに対応しています");
    const fields = (one("--json") ?? fail("--json がありません")).split(",");
    // head がこのコミットの、開いている PR の CI を返す
    const pr = (state.pullRequests ?? []).find(
      (p) => (p.state ?? "OPEN") === "OPEN" && remoteRef(p.head) === commit,
    );
    const groups = new Map<string, FakeGhCheck[]>();
    for (const check of pr === undefined ? [] : visibleChecks(state, pr)) {
      if (check.workflow === undefined) continue;
      const key = JSON.stringify([check.workflow, check.event ?? "pull_request"]);
      groups.set(key, [...(groups.get(key) ?? []), check]);
    }
    const runs = [...groups].map(([key, checks]) => {
      const [workflowName, event] = JSON.parse(key) as [string, string];
      const pending = checks.some((check) => (pr?.views ?? 0) <= (check.pendingViews ?? 0));
      const full: Record<string, unknown> = {
        workflowName,
        event,
        headSha: commit,
        status: pending ? "in_progress" : "completed",
        conclusion: pending
          ? ""
          : checks.some((check) => check.conclusion === "FAILURE")
            ? "failure"
            : "success",
      };
      return Object.fromEntries(fields.map((field) => [field, full[field]]));
    });
    process.stdout.write(`${JSON.stringify(runs)}\n`);
    return;
  }
  if (group === "pr" && command === "view") {
    const pr = findPullRequest(state, positional[0]);
    pr.views = (pr.views ?? 0) + 1;
    const prState = pr.state ?? "OPEN";
    const fields = (one("--json") ?? fail("--json がありません")).split(",");
    // origin の git を読むのは、head とマージできるかを聞かれたときだけ（指標のテストは origin を持たない）
    const needsGit = fields.includes("headRefOid") || fields.includes("mergeStateStatus");
    const head = needsGit ? remoteRef(pr.head) : "";
    const mergeable =
      !needsGit || prState !== "OPEN" || mergedTree(remoteRef(pr.base), head) !== null;
    const full: Record<string, unknown> = {
      number: pr.number,
      url: pr.url,
      state: prState,
      createdAt: pr.createdAt ?? "2026-01-01T00:00:00Z",
      mergedAt: pr.mergedAt ?? null,
      closedAt: pr.closedAt ?? null,
      isDraft: false,
      labels: (pr.labels ?? []).map((name) => ({ id: `L_${name}`, name })),
      baseRefName: pr.base,
      headRefOid: prState === "OPEN" ? head : (pr.mergedHeadCommit ?? pr.headCommit),
      mergeStateStatus: mergeable ? "CLEAN" : "DIRTY",
      reviewDecision: "",
      statusCheckRollup: visibleChecks(state, pr).map((check) => {
        const pending = (pr.views ?? 0) <= (check.pendingViews ?? 0);
        return {
          __typename: "CheckRun",
          name: check.name,
          status: pending ? "IN_PROGRESS" : "COMPLETED",
          conclusion: pending ? "" : check.conclusion,
        };
      }),
      mergeCommit: pr.mergeCommit === undefined ? null : { oid: pr.mergeCommit },
      reviews: (pr.reviews ?? []).map((review) => ({
        author: { login: review.author },
        authorAssociation: "NONE",
        body: review.body,
        state: review.state,
        submittedAt: "2026-01-01T00:00:00Z",
      })),
    };
    process.stdout.write(
      `${JSON.stringify(Object.fromEntries(fields.map((field) => [field, full[field]])))}\n`,
    );
  } else if (group === "pr" && command === "edit") {
    const pr = findPullRequest(state, positional[0]);
    const added = (named.get("--add-label") ?? []).flatMap((value) => value.split(","));
    if (added.length === 0) fail("gh pr edit は --add-label だけに対応しています");
    for (const label of added) {
      if (!state.labels.some((l) => l.name === label)) {
        process.stderr.write(`'${label}' not found\n`);
        process.exit(1);
      }
    }
    const labels = pr.labels ?? [];
    const at = new Date().toISOString();
    const actor = viewerOf(state);
    state.pullRequests = (state.pullRequests ?? []).map((p) =>
      p === pr
        ? {
            ...p,
            labels: [...labels, ...added.filter((l) => !labels.includes(l))],
            activity: [
              ...(p.activity ?? []),
              ...added
                .filter((l) => !labels.includes(l))
                .map((label) => ({ kind: "LabeledEvent" as const, actor, at, label })),
            ],
          }
        : p,
    );
  } else if (group === "pr" && command === "comment") {
    const pr = findPullRequest(state, positional[0]);
    if (one("--body-file") !== "-") {
      fail("--body-file - で本文を標準入力から渡してください");
    }
    pr.comments = [...(pr.comments ?? []), readFileSync(0, "utf8")];
  } else if (group === "pr" && command === "merge") {
    const pr = findPullRequest(state, positional[0]);
    if (!named.has("--squash")) fail("gh pr merge は --squash だけに対応しています");
    if (one("--body-file") !== "-") {
      fail("--body-file - で本文を標準入力から渡してください");
    }
    if ((pr.state ?? "OPEN") !== "OPEN") {
      process.stderr.write(`Pull request #${pr.number} is not open\n`);
      process.exit(1);
    }
    const head = remoteRef(pr.head);
    const match = one("--match-head-commit");
    if (match !== undefined && match !== head) {
      process.stderr.write("GraphQL: Head branch was modified. Review and try the merge again.\n");
      process.exit(1);
    }
    if (state.raceBeforeMerge !== undefined) {
      const moved = remoteGit(["update-ref", `refs/heads/${pr.base}`, state.raceBeforeMerge]);
      if (moved.status !== 0) fail("raceBeforeMerge のコミットにベースを進められません");
      delete state.raceBeforeMerge;
    }
    if (state.queueMerge === true) {
      delete state.queueMerge;
      writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
      return;
    }
    const base = remoteRef(pr.base);
    const tree = mergedTree(base, head);
    if (tree === null) {
      process.stderr.write("GraphQL: Pull Request is not mergeable\n");
      process.exit(1);
    }
    const message = `${pr.title} (#${pr.number})\n\n${readFileSync(0, "utf8")}`;
    const commit = remoteGit(["commit-tree", tree, "-p", base, "-m", message]);
    if (commit.status !== 0) fail("squash のコミットを作れません");
    if (remoteGit(["update-ref", `refs/heads/${pr.base}`, commit.stdout, base]).status !== 0) {
      process.stderr.write("GraphQL: Base branch was modified. Review and try the merge again.\n");
      process.exit(1);
    }
    pr.state = "MERGED";
    pr.mergeCommit = commit.stdout;
    pr.mergedHeadCommit = head;
    pr.mergedAt = new Date().toISOString();
    pr.closedAt = pr.mergedAt;
    pr.activity = [
      ...(pr.activity ?? []),
      {
        kind: "MergedEvent",
        actor: viewerOf(state),
        at: pr.mergedAt,
        commit: commit.stdout,
      },
    ];
    // GitHub は、既定のブランチへのマージでだけ本文の Closes で Issue を閉じる
    if (pr.base === (state.defaultBranch ?? "main")) {
      for (const match of pr.body.matchAll(/Closes #(\d+)/g)) {
        const issue = state.issues.find((i) => String(i.number) === match[1]);
        if (issue !== undefined) issue.state = "CLOSED";
      }
    }
    const lost = state.loseMergeReply;
    if (lost !== undefined) {
      delete state.loseMergeReply;
      const { stderr, failNextViews = 0, mergedHead } = lost;
      if (mergedHead !== undefined) pr.mergedHeadCommit = mergedHead;
      state.failOnce = [
        ...(state.failOnce ?? []),
        ...Array.from({ length: failNextViews }, () => ({
          args: ["pr", "view"],
          stderr,
          exitCode: 1,
        })),
      ];
      process.stderr.write(`${stderr}\n`);
      process.exitCode = 1;
    }
  } else if (group === "issue" && command === "close") {
    if (one("--reason") !== "completed")
      fail("gh issue close は --reason completed で呼んでください");
    findIssue(state, positional[0]).state = "CLOSED";
  } else if (group === "issue" && command === "create") {
    const title = one("--title") ?? fail("--title がありません");
    if (one("--body-file") !== "-") {
      fail("--body-file - で本文を標準入力から渡してください");
    }
    const labels = named.get("--label") ?? [];
    for (const label of labels) {
      if (!state.labels.some((l) => l.name === label)) {
        process.stderr.write(`could not add label: '${label}' not found\n`);
        process.exit(1);
      }
    }
    const number =
      Math.max(
        0,
        ...state.issues.map((i) => i.number),
        ...(state.pullRequests ?? []).map((p) => p.number),
      ) + 1;
    const createdAt = new Date().toISOString();
    state.issues.push({
      number,
      title,
      body: readFileSync(0, "utf8"),
      labels,
      labelEvents: labels.map((label) => ({
        label,
        actor: viewerOf(state),
        createdAt,
      })),
    });
    process.stdout.write(`https://github.com/example/repo/issues/${number}\n`);
  } else if (group === "issue" && command === "edit") {
    const issue = findIssue(state, positional[0]);
    const split = (name: string): string[] =>
      (named.get(name) ?? []).flatMap((value) => value.split(",")).filter(Boolean);
    for (const label of split("--add-label")) {
      if (!state.labels.some((l) => l.name === label)) {
        process.stderr.write(`'${label}' not found\n`);
        process.exit(1);
      }
      if (!issue.labels.includes(label)) {
        issue.labels.push(label);
        issue.labelEvents = [
          ...(issue.labelEvents ?? []),
          { label, actor: viewerOf(state), createdAt: new Date().toISOString() },
        ];
      }
    }
    const removed = split("--remove-label");
    issue.labels = issue.labels.filter((label) => !removed.includes(label));
  } else if (group === "issue" && command === "comment") {
    const issue = findIssue(state, positional[0]);
    if (one("--body-file") !== "-") {
      fail("--body-file - で本文を標準入力から渡してください");
    }
    const at = (issue.comments ?? []).map(
      (_, i) => issue.commentedAt?.[i] ?? "2026-01-01T00:00:00Z",
    );
    issue.comments = [...(issue.comments ?? []), readFileSync(0, "utf8")];
    issue.commentedAt = [...at, new Date().toISOString()];
  } else if (group === "pr" && command === "list") {
    if (one("--state") !== "open" || one("--json") !== "headRefName,isCrossRepository") {
      fail("gh pr list は --state open --json headRefName,isCrossRepository だけに対応しています");
    }
    const found = (state.pullRequests ?? [])
      .filter((pr) => (pr.state ?? "OPEN") === "OPEN")
      .slice(0, Number(one("--limit") ?? "30"))
      .map((pr) => ({ headRefName: pr.head, isCrossRepository: pr.fromFork === true }));
    process.stdout.write(`${JSON.stringify(found)}\n`);
    return;
  } else if (group === "pr" && command === "create") {
    const base = one("--base") ?? fail("--base がありません");
    const head = one("--head") ?? fail("--head がありません");
    const title = one("--title") ?? fail("--title がありません");
    if (one("--body-file") !== "-") {
      fail("--body-file - で本文を標準入力から渡してください");
    }
    const labels = named.get("--label") ?? [];
    for (const label of labels) {
      if (!state.labels.some((l) => l.name === label)) {
        process.stderr.write(`could not add label: '${label}' not found\n`);
        process.exit(1);
      }
    }
    // 本物と同じく、head のブランチがリモートに無ければ PR を作れない。--repo なら、状態の repositories のリポジトリ
    const repo = one("--repo");
    const target =
      repo === undefined
        ? "origin"
        : ((state.repositories ?? []).find((r) => r.full_name === repo)?.clone_url ??
          fail(`--repo のリポジトリが状態の repositories にありません: ${repo}`));
    const remote = spawnSync("git", ["ls-remote", "--exit-code", target, `refs/heads/${head}`], {
      encoding: "utf8",
    });
    if (remote.status !== 0) {
      process.stderr.write(`pull request create failed: Head ref must be a branch (${head})\n`);
      process.exit(1);
    }
    const pulls = state.pullRequests ?? [];
    const number =
      Math.max(0, ...state.issues.map((i) => i.number), ...pulls.map((p) => p.number)) + 1;
    const url = `https://github.com/${repo ?? "example/repo"}/pull/${number}`;
    state.pullRequests = [
      ...pulls,
      {
        ...(repo === undefined ? {} : { repo }),
        number,
        base,
        head,
        title,
        body: readFileSync(0, "utf8"),
        headCommit: remote.stdout.split("\t")[0] ?? "",
        labels,
        url,
        createdAt: new Date().toISOString(),
        activity: labels.map((label) => ({
          kind: "LabeledEvent" as const,
          actor: viewerOf(state),
          at: new Date().toISOString(),
          label,
        })),
      },
    ];
    process.stdout.write(`${url}\n`);
  } else if (group === "label" && command === "list") {
    const fields = (one("--json") ?? fail("--json がありません")).split(",");
    const found = state.labels.slice(0, Number(one("--limit") ?? "30")).map((label) => {
      const full: Record<string, unknown> = { color: "", description: "", ...label };
      return Object.fromEntries(fields.map((field) => [field, full[field]]));
    });
    process.stdout.write(`${JSON.stringify(found)}\n`);
    if (state.labelsAfterList === undefined) return;
    state.labels.push(...state.labelsAfterList);
    delete state.labelsAfterList;
  } else if (group === "label" && command === "create") {
    const name = positional[0] ?? fail("ラベルの名前がありません");
    const existing = state.labels.find((l) => l.name.toLowerCase() === name.toLowerCase());
    if (existing !== undefined && !named.has("--force")) {
      process.stderr.write(`label with name "${name}" already exists; use \`--force\` to update\n`);
      process.exit(1);
    }
    const look = { color: one("--color") ?? "", description: one("--description") ?? "" };
    if (existing === undefined) state.labels.push({ name, ...look });
    else Object.assign(existing, look);
  } else {
    fail(`対応していないコマンドです: ${args.join(" ")}`);
  }
  const edit = (state.issueEdits ?? []).find((e) => e.on === `${group} ${command}`);
  if (edit !== undefined) {
    state.issueEdits = (state.issueEdits ?? []).filter((e) => e !== edit);
    const issue = findIssue(state, String(edit.issue));
    if (edit.title !== undefined) {
      issue.title = edit.title;
      issue.titleEditors = [...(issue.titleEditors ?? []), edit.editor];
    }
    if (edit.body !== undefined) {
      issue.body = edit.body;
      issue.bodyEditors = [...(issue.bodyEditors ?? []), edit.editor];
    }
    if (edit.close === true) issue.state = "CLOSED";
    for (const label of edit.addLabels ?? []) {
      if (!issue.labels.includes(label)) issue.labels.push(label);
      issue.labelEvents = [
        ...(issue.labelEvents ?? []),
        { label, actor: edit.editor, createdAt: new Date().toISOString() },
      ];
    }
    if (edit.reply !== undefined) {
      const { id, body } = edit.reply;
      const replies = issue.replies ?? [];
      const index = replies.findIndex((reply, i) => (reply.id ?? `IC_reply_${i}`) === id);
      const target = replies[index];
      if (target === undefined) fail(`書き換えるコメントがありません: ${id}`);
      if (body === null) {
        // 消しても、ほかのコメントの既定の ID が変わらないように、ID を書いて残す
        issue.replies = replies.flatMap((reply, i) =>
          i === index ? [] : [{ ...reply, id: reply.id ?? `IC_reply_${i}` }],
        );
      } else {
        target.body = body;
        target.editors = [...(target.editors ?? []), edit.editor];
      }
    }
  }
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
}

main();
