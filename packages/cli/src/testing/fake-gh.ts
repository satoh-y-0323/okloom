#!/usr/bin/env node
/**
 * テスト用の偽の gh。本物の GitHub に触れずに、Okloom が使う gh のコマンドを、JSON ファイルに置いた
 * Issue とラベルの状態に対して実行する。ランナーのテストと E2E で使う。
 *
 * 使い方：
 *   OKLOOM_GH=<このファイルのパス>         ランナーが本物の代わりにこれを起動する
 *   OKLOOM_FAKE_GH_STATE=<状態の JSON>     Issue とラベル（形は下の FakeGhState）。コマンドが書き換える
 *
 * 答えるのは `gh api` の REST だけ（decisions.md「#493」）。GraphQL と、中で GraphQL を使う `gh issue`・`gh pr`・`gh repo`・
 * `gh label` は、Claude の Cloud 環境のプロキシと同じ文の 403 で断る。例外は Issue とコメントを書き換えた人の履歴の
 * 問い合わせで、状態の denyHistory があればそれも断る。ほかの対応していない呼び出しは終了コード 2 で止まる（テストが、
 * 想定していない操作に気づける）。
 *
 * 呼び出しは状態の隣の <状態>.calls.jsonl に 1 行ずつ残す（FakeGhCall。op は下の操作の名前、target は番号など）。
 * 一覧は per_page・page で分け、--include なら本物と同じ Link の見出しを付ける。
 *
 *   repo view       GET repos/<o>/<r>（{owner}/{repo} と example/repo はこの状態のリポジトリ。ほかは状態の repositories。なければ 404）
 *   issue list      GET issues?state=open|all[&labels=][&assignee=]（本物と同じく、PR も pull_request を付けて混ぜる）
 *   issue view      GET issues/<番号>
 *   issue create    POST issues（ラベルが状態になければ失敗する。本物は勝手に作るが、作り忘れに気づけるようにする）
 *   issue close     PATCH issues/<番号>（state=closed・state_reason=completed）
 *   issue comment   POST issues/<番号>/comments（PR の番号なら pr comment）
 *   issue edit      POST issues/<番号>/labels（PR の番号なら pr edit）
 *   issue unlabel   DELETE issues/<番号>/labels/<名前>（付いていなければ 404）
 *   timeline        GET issues/<番号>/timeline（Issue の labelEvents か、PR の activity）
 *   label list・label create・label edit   GET・POST labels、PATCH labels/<名前>（もうあるラベルの POST は 422 の already_exists）
 *   pr list         GET pulls?state=open。pr merged は GET pulls?state=closed&base=
 *   pr create       POST pulls（head のブランチが origin（非公開フォークなら repositories の clone_url）になければ 422）
 *   pr view         GET pulls/<番号>（head は origin のブランチの先端。マージした PR はマージしたときの先端。mergeable_state は、衝突すれば dirty、必須チェックが通っていなければ blocked）
 *   pr reviews      GET pulls/<番号>/reviews
 *   pr checks・pr status   GET commits/<sha>/check-runs・GET commits/<sha>/status（状態の ci に従う）
 *   pr merge        PUT pulls/<番号>/merge（origin の bare リポジトリで squash のコミットを作り、ベースを進める。sha が head と違えば
 *                   409。本文の `Closes #<番号>` の Issue を、ベースが既定のブランチのときだけ閉じる。状態の raceBeforeMerge
 *                   があれば、先にベースをそこへ進める）
 *   commit pulls    GET commits/<sha>/pulls
 *   run list・workflow view   GET actions/runs?head_sha=・GET actions/workflows/<id>（状態の ci のうち workflow のあるものを、
 *                   ワークフローごとの実行として返す）
 *   branch          GET branches/<b>・rules/branches/<b>（状態の requiredChecks・rulesetChecks。branchUnreadable なら前者は 403）
 *   permission      GET collaborators/<名前>/permission（状態の permissions。なければ maintainer は admin、ほかは read。null なら 404）
 *   user            GET user --jq .login（環境変数 OKLOOM_FAKE_GH_VIEWER、なければ状態の viewer、既定は maintainer）
 *   advisory        GET security-advisories/<GHSA ID>（状態の advisories。なければ 404）
 *   alerts・alert   GET dependabot/alerts・dependabot/alerts/<番号>（状態の dependabotAlerts。dependabotUnreadable なら 403）
 *   issue history・comment history   GraphQL の、Issue・コメントを書き換えた人の履歴の問い合わせ（中身は読まず、本物と同じ形で返す）
 *
 * 状態の issueEdits で、ほかの人が Issue の題名や本文、replies のコメントを書き換えたり消したりしたことにできる
 * （取り込んだ後の書き換えの試験）。addLabels で、ほかの人が Issue にラベルを付けたことにも、close で閉じたことにもできる。
 * 状態の failOnce で、決まった操作の次の呼び出しを、決まったエラー出力と終了コードで 1 回だけ失敗させる
 * （自動マージの途中の失敗の試験）。状態の loseMergeReply で、pr merge がマージした後に失敗で返る。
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
  /** Okloom が書いたコメント（書いた順） */
  comments?: string[];
  /** comments を書いた時刻（ISO 8601。書いたときに足す。無い分は 2026-01-01） */
  commentedAt?: string[];
  /** ほかの人のコメント（返事の試験） */
  replies?: FakeGhComment[];
  /** ラベルを付けた出来事（古い順。issue create・issue edit と issueEdits の addLabels が足す） */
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
   * このチェックを動かすワークフローの名前。run list が、同じ名前のチェックをまとめて
   * event の実行 1 つとして返す（チェックがすべて終われば completed、1 つでも FAILURE なら failure）
   */
  readonly workflow?: string;
  /** ワークフローを動かした出来事（既定 "pull_request"） */
  readonly event?: "pull_request" | "push";
};

export type FakeGhPullRequest = {
  /** 非公開フォークに作った PR のリポジトリ。origin の PR なら無い */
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
   * PR にした操作（古い順。監査ログの試験）。pr edit・pr merge が、した人を
   * 状態の viewer として足す。人の操作は試験が状態に直接書く
   */
  activity?: FakeGhPrActivity[];
};

/** PR にした操作 1 件（timeline で返す） */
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
 * ほかの人が Issue を書き換える（取り込んだ後の書き換えの試験）。on の操作（`pr create`・`pr view`・
 * `issue edit` など。このファイルの先頭の名前）が最初に呼ばれた後に当て、使ったら消す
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

/** 呼び出しの記録 1 行 */
export type FakeGhCall = {
  readonly args: readonly string[];
  readonly cwd: string;
  /** 操作の名前（このファイルの先頭） */
  readonly op: string;
  /** Issue・PR の番号など */
  readonly target: string;
};

export type FakeGhState = {
  /** コミットごとの、main にマージされた PR の番号（commit pulls で返す）。無いコミットは PR なし */
  commitPullRequests?: Record<string, number>;
  issueEdits?: FakeGhIssueEdit[];
  /** gh を使う人（Okloom のコメントの書き手）。既定は "maintainer" */
  viewer?: string;
  /** ログイン名ごとのリポジトリへの権限。null なら、そういうユーザーはいない（HTTP 404） */
  permissions?: Record<string, "admin" | "write" | "read" | null>;
  /** 本物と同じく、ここにないラベルを Issue に付けようとすると失敗する */
  labels: Array<{ name: string; color?: string; description?: string }>;
  /** 次の label list が答えた後に、ほかの okloom が作ったことにするラベル（#399）。使ったら消す */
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
   * この操作（on。target があれば、その番号のものだけ）の次の呼び出しを、決まったエラー出力（stderr）と終了コード（exitCode）で
   * 1 回だけ失敗させる（自動マージの途中の失敗の再現。M7 #286）。使ったら消す
   */
  failOnce?: Array<{ on: string; target?: string; stderr: string; exitCode: number }>;
  /** true なら、書き換えた人の履歴の問い合わせも断る（GraphQL をすべて断る環境） */
  denyHistory?: boolean;
  /**
   * 次の pr merge が、マージした後に、このエラー出力と終了コード 1 で返る（マージの返事だけが届かない。#467）。
   * 続く pr view も failNextViews 回だけ同じエラー出力で失敗する（既定 0）。使ったら消す
   */
  loseMergeReply?: {
    stderr: string;
    failNextViews?: number;
  };
  /**
   * リポジトリの既定のブランチ。無ければ main。PR の `Closes #<番号>` は、ここへのマージでだけ効く。
   * repo view の default_branch もこれを返す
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

function fail(message: string): never {
  process.stderr.write(`fake-gh: ${message}\n`);
  process.exit(2);
}

/** 本物の gh api と同じく、応答の本体を標準出力に、`gh: <文> (HTTP <番号>)` をエラー出力に書いて 1 で終わる */
function reject(status: number, message: string, errors?: readonly unknown[]): never {
  const body = { message, ...(errors === undefined ? {} : { errors }), status: String(status) };
  process.stdout.write(JSON.stringify(body));
  process.stderr.write(`gh: ${message} (HTTP ${status})\n`);
  process.exit(1);
}

/** Claude の Cloud 環境のプロキシが GraphQL を断る文 */
const GRAPHQL_DENIED =
  "GitHub GraphQL is not available from Claude Code sessions; use the REST API (gh api repos/{owner}/{repo}/...).";

function findIssue(state: FakeGhState, number: string | undefined): FakeGhIssue {
  return state.issues.find((i) => String(i.number) === number) ?? reject(404, "Not Found");
}

/** pr view の回数で、もう現れたチェック（hiddenViews を過ぎたもの） */
function visibleChecks(state: FakeGhState, pr: FakeGhPullRequest): FakeGhCheck[] {
  return (state.ci ?? []).filter((check) => (pr.views ?? 0) > (check.hiddenViews ?? 0));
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

/** REST の人。本物と同じく、bot の名前に `[bot]` を付け、消えた人を ghost にする */
function userJson(actor: FakeGhActor | null): unknown {
  if (actor === null) return { login: "ghost", type: "User" };
  if (typeof actor === "string") return { login: actor, type: "User" };
  return {
    login: actor.type === "Bot" ? `${actor.login}[bot]` : (actor.login ?? "ghost"),
    type: actor.type,
  };
}

/**
 * gh を使う人。環境変数 OKLOOM_FAKE_GH_VIEWER があればそれ（チームの試験で、同じ状態を共有する clone ごとに
 * 別の人にする）、なければ状態の viewer、既定は maintainer
 */
function viewerOf(state: FakeGhState): string {
  return process.env.OKLOOM_FAKE_GH_VIEWER ?? state.viewer ?? "maintainer";
}

/** Issue の中身と書き換えた人を、本物の GraphQL と同じ形で返す */
function issueHistory(issue: FakeGhIssue): unknown {
  const edits = (issue.bodyEditors ?? []).map((editor) => ({ editor: actorJson(editor) }));
  const renames = (issue.titleEditors ?? []).map((actor) => ({ actor: actorJson(actor) }));
  return {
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
  };
}

/** Issue のコメントを、書いた時刻の順に本物の GraphQL と同じ形で返す */
function commentHistory(state: FakeGhState, issue: FakeGhIssue): unknown {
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
  return { comments: { totalCount: nodes.length, nodes } };
}

// ---- 呼び出しの読み取り ----

type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

type Request = {
  readonly op: string;
  readonly target: string;
  readonly method: Method;
  /** `<o>/<r>`。{owner}/{repo} なら example/repo */
  readonly repo: string;
  /** パスから取った値（ブランチ・ログイン名など） */
  readonly value: string;
  readonly query: URLSearchParams;
  readonly include: boolean;
  /** -f・-F の欄（GraphQL） */
  readonly fields: ReadonlyMap<string, string>;
};

/** `repos/<o>/<r>` の後のパスと、操作の名前。1 つ目の括弧が target */
const ROUTES: readonly (readonly [Method, RegExp, string])[] = [
  ["GET", /^$/, "repo view"],
  ["GET", /^\/issues$/, "issue list"],
  ["POST", /^\/issues$/, "issue create"],
  ["GET", /^\/issues\/(\d+)$/, "issue view"],
  ["PATCH", /^\/issues\/(\d+)$/, "issue close"],
  ["POST", /^\/issues\/(\d+)\/comments$/, "issue comment"],
  ["POST", /^\/issues\/(\d+)\/labels$/, "issue edit"],
  ["DELETE", /^\/issues\/(\d+)\/labels\/([^/]+)$/, "issue unlabel"],
  ["GET", /^\/issues\/(\d+)\/timeline$/, "timeline"],
  ["GET", /^\/labels$/, "label list"],
  ["POST", /^\/labels$/, "label create"],
  ["PATCH", /^\/labels\/([^/]+)$/, "label edit"],
  ["GET", /^\/pulls$/, "pr list"],
  ["POST", /^\/pulls$/, "pr create"],
  ["GET", /^\/pulls\/(\d+)$/, "pr view"],
  ["GET", /^\/pulls\/(\d+)\/reviews$/, "pr reviews"],
  ["PUT", /^\/pulls\/(\d+)\/merge$/, "pr merge"],
  ["GET", /^\/commits\/([0-9a-f]+)\/check-runs$/, "pr checks"],
  ["GET", /^\/commits\/([0-9a-f]+)\/status$/, "pr status"],
  ["GET", /^\/commits\/([0-9a-f]+)\/pulls$/, "commit pulls"],
  ["GET", /^\/actions\/runs$/, "run list"],
  ["GET", /^\/actions\/workflows\/(\d+)$/, "workflow view"],
  ["GET", /^\/branches\/(.+)$/, "branch"],
  ["GET", /^\/rules\/branches\/(.+)$/, "branch rules"],
  ["GET", /^\/collaborators\/([^/]+)\/permission$/, "permission"],
  ["GET", /^\/security-advisories\/([^/]+)$/, "advisory"],
  ["GET", /^\/dependabot\/alerts$/, "alerts"],
  ["GET", /^\/dependabot\/alerts\/(\d+)$/, "alert"],
];

/** PR の番号への操作は、Issue と同じパスでも pr の名前にする */
const PULL_REQUEST_OPS: Readonly<Record<string, string>> = {
  "issue comment": "pr comment",
  "issue edit": "pr edit",
};

/** 引数を読む。対応していなければ null（呼び出しを記録してから止まる） */
function parseRequest(state: FakeGhState, args: readonly string[]): Request | null {
  if (args[0] !== "api") return null;
  let endpoint: string | undefined;
  let method: string | undefined;
  let include = false;
  const fields = new Map<string, string>();
  for (let i = 1; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--include") include = true;
    else if (arg === "--paginate") continue;
    else if (arg === "--method") method = args[++i];
    else if (arg === "--input") {
      if (args[++i] !== "-") return null;
    } else if (arg === "--jq" || arg === "--hostname") i++;
    else if (arg === "-f" || arg === "-F") {
      const [key = "", ...value] = (args[++i] ?? "").split("=");
      fields.set(key, value.join("="));
    } else if (arg.startsWith("-") || endpoint !== undefined) return null;
    else endpoint = arg;
  }
  const [path = "", search = ""] = (endpoint ?? "").split("?");
  const common = {
    method: (method ?? "GET") as Method,
    repo: "example/repo",
    value: "",
    query: new URLSearchParams(search),
    include,
    fields,
  };
  if (path === "graphql") {
    const query = fields.get("query") ?? "";
    const history = query.includes("userContentEdits") && !/\bmutation\b/.test(query);
    const op = !history
      ? "graphql"
      : query.includes("comments(")
        ? "comment history"
        : "issue history";
    return { ...common, op, target: fields.get("number") ?? "" };
  }
  if (path === "user" && common.method === "GET") return { ...common, op: "user", target: "" };
  const own = /^repos\/([^/]+\/[^/]+)(.*)$/.exec(path);
  if (own === null) return null;
  const repo = own[1] === "{owner}/{repo}" ? "example/repo" : (own[1] ?? "");
  for (const [routeMethod, pattern, op] of ROUTES) {
    const match = routeMethod === common.method ? pattern.exec(own[2] ?? "") : null;
    if (match === null) continue;
    const target = decodeURIComponent(match[1] ?? "");
    const isPull = (state.pullRequests ?? []).some((p) =>
      p.url.endsWith(`/${repo}/pull/${target}`),
    );
    return {
      ...common,
      op: isPull ? (PULL_REQUEST_OPS[op] ?? op) : op,
      target,
      repo,
      value: decodeURIComponent(match[2] ?? ""),
    };
  }
  return null;
}

// ---- 応答 ----

function print(value: unknown): undefined {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

/** 一覧の 1 ページを返す。wrap があれば、total_count のあるオブジェクトに包む */
function printPage(
  request: Request,
  all: readonly unknown[],
  wrap?: (items: readonly unknown[]) => unknown,
): undefined {
  const perPage = Number(request.query.get("per_page") ?? "30");
  const page = Number(request.query.get("page") ?? "1");
  const items = all.slice((page - 1) * perPage, page * perPage);
  if (request.include) {
    const next = `<https://api.github.com/repositories/1/x?per_page=${perPage}&page=${page + 1}>; rel="next"`;
    const more = page * perPage < all.length;
    process.stdout.write(
      `HTTP/2.0 200 OK\r\nContent-Type: application/json\r\n${more ? `Link: ${next}\r\n` : ""}\r\n`,
    );
  }
  print(wrap === undefined ? items : wrap(items));
}

function findPullRequest(state: FakeGhState, request: Request): FakeGhPullRequest {
  return (
    (state.pullRequests ?? []).find((p) =>
      p.url.endsWith(`/${request.repo}/pull/${request.target}`),
    ) ?? reject(404, "Not Found")
  );
}

/** head がこのコミットの PR（偽の CI を返す相手） */
function pullRequestAt(state: FakeGhState, commit: string): FakeGhPullRequest | undefined {
  return (state.pullRequests ?? []).find(
    (p) => (p.state ?? "OPEN") === "OPEN" && remoteRef(p.head) === commit,
  );
}

function requireLabels(state: FakeGhState, labels: readonly string[]): void {
  for (const label of labels) {
    if (!state.labels.some((l) => l.name === label)) {
      reject(422, `could not add label: '${label}' not found`);
    }
  }
}

const labelsJson = (labels: readonly string[]): unknown[] =>
  labels.map((name) => ({ id: 1, node_id: `LA_${name}`, name, color: "", description: "" }));

function issueJson(issue: FakeGhIssue): unknown {
  return {
    number: issue.number,
    title: issue.title,
    body: issue.body,
    state: (issue.state ?? "OPEN").toLowerCase(),
    html_url: `https://github.com/example/repo/issues/${issue.number}`,
    user: userJson(issue.author === undefined ? "maintainer" : issue.author),
    labels: labelsJson(issue.labels),
  };
}

/** PR 1 件。detail なら、本物と同じく 1 件の読み取りにだけあるもの（マージできるか）を足し、head を origin から読む */
function pullRequestJson(state: FakeGhState, pr: FakeGhPullRequest, detail: boolean): unknown {
  const prState = pr.state ?? "OPEN";
  const open = prState === "OPEN";
  // origin の git を読むのは、開いている PR の 1 件の読み取りだけ（指標のテストは origin を持たない）
  const head = detail && open ? remoteRef(pr.head) : (pr.mergedHeadCommit ?? pr.headCommit);
  const conflict = detail && open && mergedTree(remoteRef(pr.base), head) === null;
  // 必須チェックに、まだ現れないか通っていないものがあれば、本物と同じく blocked になる
  const required = [...(state.requiredChecks ?? []), ...(state.rulesetChecks ?? [])];
  const passed = visibleChecks(state, pr)
    .filter((check) => (pr.views ?? 0) > (check.pendingViews ?? 0))
    .filter((check) => ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(check.conclusion))
    .map((check) => check.name);
  const blocked = required.some((name) => !passed.includes(name));
  const mergeable_state = !open ? "unknown" : conflict ? "dirty" : blocked ? "blocked" : "clean";
  return {
    number: pr.number,
    html_url: pr.url,
    title: pr.title,
    body: pr.body,
    state: open ? "open" : "closed",
    draft: false,
    created_at: pr.createdAt ?? "2026-01-01T00:00:00Z",
    merged_at: pr.mergedAt ?? (prState === "MERGED" ? "2026-01-01T00:00:00Z" : null),
    closed_at: pr.closedAt ?? null,
    // 本物と同じく、マージする前は試しのマージのコミットが入る
    merge_commit_sha: pr.mergeCommit ?? (open ? "e".repeat(40) : null),
    labels: labelsJson(pr.labels ?? []),
    head: {
      ref: pr.head,
      sha: head,
      repo: pr.fromFork === true ? { id: 2, fork: true } : { id: 1, fork: false },
    },
    base: { ref: pr.base, repo: { id: 1, fork: false } },
    ...(detail ? { mergeable_state } : {}),
  };
}

const ACTIVITY_EVENTS = {
  MergedEvent: "merged",
  ClosedEvent: "closed",
  ReopenedEvent: "reopened",
  LabeledEvent: "labeled",
  UnlabeledEvent: "unlabeled",
  PullRequestReview: "reviewed",
} as const;

/** PR の操作を、本物の timeline と同じ形にする */
function timelineOf(pr: FakeGhPullRequest): unknown[] {
  // 本物の timeline には、ほかの種類の出来事も混ざる
  const committed = { event: "committed", node_id: `C_${pr.number}`, sha: pr.headCommit };
  const events = (pr.activity ?? []).map((a, index) => {
    const event = ACTIVITY_EVENTS[a.kind];
    const base = { event, node_id: a.id ?? `PRA_${pr.number}_${index + 1}` };
    if (a.kind === "PullRequestReview") {
      const state = (a.state ?? "").toLowerCase();
      return { ...base, submitted_at: a.at, state, user: userJson(a.actor), body: "" };
    }
    return {
      ...base,
      created_at: a.at,
      actor: userJson(a.actor),
      commit_id: a.commit ?? null,
      ...(a.label === undefined ? {} : { label: { name: a.label } }),
    };
  });
  return [committed, ...events];
}

/** ワークフローの名前ごとの ID（状態の ci に出てくる順） */
function workflowNames(state: FakeGhState): string[] {
  return [
    ...new Set((state.ci ?? []).flatMap((c) => (c.workflow === undefined ? [] : [c.workflow]))),
  ];
}

function nextNumber(state: FakeGhState): number {
  const numbers = [...state.issues, ...(state.pullRequests ?? [])].map((i) => i.number);
  return Math.max(0, ...numbers) + 1;
}

function respond(state: FakeGhState, request: Request): unknown {
  const { op, target, repo, query } = request;
  // 書き込みの中身は標準入力の JSON か、本物と同じ -f の欄（`labels[]=名前` は一覧）で渡される
  const input = (): Record<string, unknown> =>
    request.fields.size === 0
      ? JSON.parse(readFileSync(0, "utf8"))
      : Object.fromEntries(
          [...request.fields].map(([key, value]) =>
            key.endsWith("[]") ? [key.slice(0, -2), [value]] : [key, value],
          ),
        );
  const now = new Date().toISOString();
  switch (op) {
    case "graphql":
      return reject(403, GRAPHQL_DENIED);
    case "issue history":
    case "comment history": {
      if (state.denyHistory === true) reject(403, GRAPHQL_DENIED);
      const issue = findIssue(state, target);
      const found = op === "issue history" ? issueHistory(issue) : commentHistory(state, issue);
      return print({ data: { repository: { issue: found } } });
    }
    case "user":
      process.stdout.write(`${viewerOf(state)}\n`);
      return;
    case "repo view": {
      const listed = (state.repositories ?? []).find((r) => r.full_name === repo);
      if (listed !== undefined) {
        return print({ html_url: `https://github.com/${repo}`, ...listed });
      }
      if (repo !== "example/repo") reject(404, "Not Found");
      return print({
        full_name: repo,
        html_url: `https://github.com/${repo}`,
        default_branch: state.defaultBranch ?? "main",
        private: false,
      });
    }
    case "issue list": {
      const wanted = (query.get("labels") ?? "").split(",").filter(Boolean);
      const assignee = query.get("assignee");
      const all = query.get("state") === "all";
      const issues = state.issues
        .filter((issue) => all || (issue.state ?? "OPEN") === "OPEN")
        .filter((issue) => wanted.every((label) => issue.labels.includes(label)))
        .filter((issue) => assignee === null || (issue.assignees ?? []).includes(assignee))
        .map((issue) => ({ number: issue.number, json: issueJson(issue) }));
      const pulls = (state.pullRequests ?? [])
        .filter((pr) => pr.repo === undefined && assignee === null)
        .filter((pr) => all || (pr.state ?? "OPEN") === "OPEN")
        .filter((pr) => wanted.every((label) => (pr.labels ?? []).includes(label)))
        .map((pr) => ({
          number: pr.number,
          json: {
            number: pr.number,
            title: pr.title,
            body: pr.body,
            state: (pr.state ?? "OPEN") === "OPEN" ? "open" : "closed",
            html_url: pr.url,
            labels: labelsJson(pr.labels ?? []),
            pull_request: { html_url: pr.url },
          },
        }));
      return printPage(
        request,
        [...issues, ...pulls].sort((a, b) => b.number - a.number).map(({ json }) => json),
      );
    }
    case "issue view":
      return print(issueJson(findIssue(state, target)));
    case "issue create": {
      const {
        title,
        body,
        labels = [],
      } = input() as { [key: string]: unknown } & {
        labels?: string[];
      };
      requireLabels(state, labels);
      const actor = viewerOf(state);
      const issue: FakeGhIssue = {
        number: nextNumber(state),
        title: String(title),
        body: String(body),
        labels,
        labelEvents: labels.map((label) => ({ label, actor, createdAt: now })),
      };
      state.issues.push(issue);
      return print(issueJson(issue));
    }
    case "issue close": {
      const { state: next, state_reason } = input();
      if (next !== "closed" || state_reason !== "completed") {
        fail("issue close は state=closed・state_reason=completed で呼んでください");
      }
      const issue = findIssue(state, target);
      issue.state = "CLOSED";
      return print(issueJson(issue));
    }
    case "issue comment": {
      const issue = findIssue(state, target);
      const at = (issue.comments ?? []).map(
        (_, i) => issue.commentedAt?.[i] ?? "2026-01-01T00:00:00Z",
      );
      issue.comments = [...(issue.comments ?? []), String(input().body)];
      issue.commentedAt = [...at, now];
      return print({ id: 1 });
    }
    case "pr comment": {
      const pr = findPullRequest(state, request);
      pr.comments = [...(pr.comments ?? []), String(input().body)];
      return print({ id: 1 });
    }
    case "issue edit": {
      const issue = findIssue(state, target);
      const added = input().labels as string[];
      requireLabels(state, added);
      const actor = viewerOf(state);
      for (const label of added.filter((l) => !issue.labels.includes(l))) {
        issue.labels.push(label);
        issue.labelEvents = [...(issue.labelEvents ?? []), { label, actor, createdAt: now }];
      }
      return print(labelsJson(issue.labels));
    }
    case "pr edit": {
      const pr = findPullRequest(state, request);
      const added = input().labels as string[];
      requireLabels(state, added);
      const actor = viewerOf(state);
      const fresh = added.filter((l) => !(pr.labels ?? []).includes(l));
      const labels = [...(pr.labels ?? []), ...fresh];
      const activity = [
        ...(pr.activity ?? []),
        ...fresh.map((label) => ({ kind: "LabeledEvent" as const, actor, at: now, label })),
      ];
      state.pullRequests = (state.pullRequests ?? []).map((p) =>
        p === pr ? { ...p, labels, activity } : p,
      );
      return print(labelsJson(labels));
    }
    case "issue unlabel": {
      const issue = findIssue(state, target);
      if (!issue.labels.includes(request.value)) reject(404, "Label does not exist");
      issue.labels = issue.labels.filter((label) => label !== request.value);
      return print(labelsJson(issue.labels));
    }
    case "timeline": {
      const issue = state.issues.find((i) => String(i.number) === target);
      if (issue === undefined) {
        return printPage(request, timelineOf(findPullRequest(state, request)));
      }
      const events = (issue.labelEvents ?? []).map((event) => ({
        event: "labeled",
        created_at: event.createdAt,
        label: { name: event.label },
        actor: userJson(event.actor),
      }));
      return printPage(request, [{ event: "subscribed", created_at: now }, ...events]);
    }
    case "label list": {
      printPage(
        request,
        state.labels.map((label) => ({ color: "", description: "", ...label })),
      );
      state.labels.push(...(state.labelsAfterList ?? []));
      delete state.labelsAfterList;
      return;
    }
    case "label create": {
      const { name, color, description } = input() as FakeGhState["labels"][number];
      // 本物と同じく、大文字と小文字だけ違う名前は同じラベルとみなす
      if (state.labels.some((l) => l.name.toLowerCase() === name.toLowerCase())) {
        reject(422, "Validation Failed", [
          { resource: "Label", code: "already_exists", field: "name" },
        ]);
      }
      const label = { name, color: color ?? "", description: description ?? "" };
      state.labels.push(label);
      return print(label);
    }
    case "label edit": {
      const label =
        state.labels.find((l) => l.name.toLowerCase() === target.toLowerCase()) ??
        reject(404, "Not Found");
      const { color, description } = input() as FakeGhState["labels"][number];
      Object.assign(label, { color, description });
      return print(label);
    }
    case "pr list": {
      const closed = query.get("state") === "closed";
      const base = query.get("base");
      const found = (state.pullRequests ?? [])
        .filter((pr) => ((pr.state ?? "OPEN") === "OPEN") !== closed)
        .filter((pr) => base === null || pr.base === base)
        .sort((a, b) => b.number - a.number);
      return printPage(
        request,
        found.map((pr) => pullRequestJson(state, pr, false)),
      );
    }
    case "pr create": {
      const { title, body, head, base } = input() as Record<string, string>;
      const fork = (state.repositories ?? []).find((r) => r.full_name === repo);
      if (fork === undefined && repo !== "example/repo") {
        fail(`PR を作るリポジトリが状態の repositories にありません: ${repo}`);
      }
      // 本物と同じく、head のブランチがリモートになければ PR を作れない
      const remote = spawnSync(
        "git",
        ["ls-remote", "--exit-code", fork?.clone_url ?? "origin", `refs/heads/${head}`],
        { encoding: "utf8" },
      );
      if (remote.status !== 0) {
        reject(422, "Validation Failed", [
          { resource: "PullRequest", field: "head", code: "invalid" },
        ]);
      }
      const number = nextNumber(state);
      const pr: FakeGhPullRequest = {
        ...(fork === undefined ? {} : { repo }),
        number,
        base: base ?? "",
        head: head ?? "",
        title: title ?? "",
        body: body ?? "",
        headCommit: remote.stdout.split("\t")[0] ?? "",
        labels: [],
        url: `https://github.com/${repo}/pull/${number}`,
        createdAt: now,
        activity: [],
      };
      state.pullRequests = [...(state.pullRequests ?? []), pr];
      return print(pullRequestJson(state, pr, false));
    }
    case "pr view": {
      const pr = findPullRequest(state, request);
      pr.views = (pr.views ?? 0) + 1;
      return print(pullRequestJson(state, pr, true));
    }
    case "pr reviews":
      return printPage(
        request,
        (findPullRequest(state, request).reviews ?? []).map((review, index) => ({
          node_id: `PRR_${index + 1}`,
          user: userJson(review.author),
          body: review.body,
          state: review.state,
          submitted_at: "2026-01-01T00:00:00Z",
        })),
      );
    case "pr checks": {
      const pr = pullRequestAt(state, target);
      const checks = (pr === undefined ? [] : visibleChecks(state, pr)).map((check) => {
        const pending = (pr?.views ?? 0) <= (check.pendingViews ?? 0);
        return {
          name: check.name,
          status: pending ? "in_progress" : "completed",
          conclusion: pending ? null : check.conclusion.toLowerCase(),
        };
      });
      return printPage(request, checks, (items) => ({
        total_count: checks.length,
        check_runs: items,
      }));
    }
    case "pr status":
      return printPage(request, [], (items) => ({
        state: "pending",
        total_count: 0,
        statuses: items,
      }));
    case "commit pulls": {
      const merged = (state.pullRequests ?? []).find((pr) => pr.mergeCommit === target);
      const number = state.commitPullRequests?.[target] ?? merged?.number;
      const found =
        number === undefined
          ? []
          : [{ number, state: "closed", merged_at: now, base: { ref: merged?.base ?? "main" } }];
      return printPage(request, found);
    }
    case "run list": {
      // head がこのコミットの、開いている PR の CI を返す
      const commit = query.get("head_sha") ?? "";
      const pr = pullRequestAt(state, commit);
      const groups = new Map<string, FakeGhCheck[]>();
      for (const check of pr === undefined ? [] : visibleChecks(state, pr)) {
        if (check.workflow === undefined) continue;
        const key = JSON.stringify([check.workflow, check.event ?? "pull_request"]);
        groups.set(key, [...(groups.get(key) ?? []), check]);
      }
      const runs = [...groups].map(([key, checks]) => {
        const [workflow, event] = JSON.parse(key) as [string, string];
        const pending = checks.some((check) => (pr?.views ?? 0) <= (check.pendingViews ?? 0));
        const failed = checks.some((check) => check.conclusion === "FAILURE");
        return {
          // 本物では、実行の name がワークフローの名前と違うことがある
          name: `${workflow} の実行`,
          workflow_id: workflowNames(state).indexOf(workflow) + 1,
          event,
          head_sha: commit,
          status: pending ? "in_progress" : "completed",
          conclusion: pending ? null : failed ? "failure" : "success",
        };
      });
      return printPage(request, runs, (items) => ({
        total_count: runs.length,
        workflow_runs: items,
      }));
    }
    case "workflow view":
      return print({
        id: Number(target),
        name: workflowNames(state)[Number(target) - 1] ?? reject(404, "Not Found"),
      });
    case "branch": {
      if (state.branchUnreadable === true) reject(403, "Resource not accessible by integration");
      const contexts = state.requiredChecks ?? [];
      return print({
        name: target,
        protected: contexts.length > 0,
        protection: {
          enabled: contexts.length > 0,
          required_status_checks: {
            enforcement_level: contexts.length > 0 ? "non_admins" : "off",
            contexts,
            checks: contexts.map((context) => ({ context, app_id: null })),
          },
        },
      });
    }
    case "branch rules": {
      const required = (state.rulesetChecks ?? []).map((context) => ({ context }));
      const parameters = {
        required_status_checks: required,
        strict_required_status_checks_policy: false,
      };
      return printPage(
        request,
        required.length === 0
          ? []
          : [{ type: "required_status_checks", ruleset_id: 1, parameters }],
      );
    }
    case "permission": {
      const permissions = state.permissions ?? {};
      const permission =
        target in permissions ? permissions[target] : target === "maintainer" ? "admin" : "read";
      if (permission === null || permission === undefined) {
        return reject(404, `${target} is not a user`);
      }
      return print({ permission, role_name: permission, user: { login: target } });
    }
    case "advisory":
      return print(
        (state.advisories ?? []).find((a) => a.ghsa_id === target) ?? reject(404, "Not Found"),
      );
    case "alerts":
    case "alert": {
      if (state.dependabotUnreadable === true) {
        reject(403, "Resource not accessible by integration");
      }
      const alerts = state.dependabotAlerts ?? [];
      if (op === "alert") {
        return print(alerts.find((a) => String(a.number) === target) ?? reject(404, "Not Found"));
      }
      // --paginate と --jq .[] で、1 件 1 行で返す
      for (const alert of alerts) if (alert.state === "open") print(alert);
      return;
    }
    case "pr merge":
      return mergePullRequest(state, findPullRequest(state, request), input());
    default:
      fail(`対応していない操作です: ${op}`);
  }
}

function mergePullRequest(
  state: FakeGhState,
  pr: FakeGhPullRequest,
  input: Record<string, unknown>,
): unknown {
  if (input.merge_method !== "squash") fail("pr merge は merge_method=squash だけに対応しています");
  if (typeof input.sha !== "string") fail("pr merge に、判定したコミットの sha がありません");
  if ((pr.state ?? "OPEN") !== "OPEN") reject(405, "Pull Request is not mergeable");
  const head = remoteRef(pr.head);
  if (input.sha !== head) {
    reject(409, "Head branch was modified. Review and try the merge again.");
  }
  if (state.raceBeforeMerge !== undefined) {
    const moved = remoteGit(["update-ref", `refs/heads/${pr.base}`, state.raceBeforeMerge]);
    if (moved.status !== 0) fail("raceBeforeMerge のコミットにベースを進められません");
    delete state.raceBeforeMerge;
  }
  const base = remoteRef(pr.base);
  const tree = mergedTree(base, head);
  if (tree === null) return reject(405, "Pull Request is not mergeable");
  const message = `${pr.title} (#${pr.number})\n\n${String(input.commit_message)}`;
  const commit = remoteGit(["commit-tree", tree, "-p", base, "-m", message]);
  if (commit.status !== 0) fail("squash のコミットを作れません");
  if (remoteGit(["update-ref", `refs/heads/${pr.base}`, commit.stdout, base]).status !== 0) {
    reject(405, "Base branch was modified. Review and try the merge again.");
  }
  pr.state = "MERGED";
  pr.mergeCommit = commit.stdout;
  pr.mergedHeadCommit = head;
  pr.mergedAt = new Date().toISOString();
  pr.closedAt = pr.mergedAt;
  pr.activity = [
    ...(pr.activity ?? []),
    { kind: "MergedEvent", actor: viewerOf(state), at: pr.mergedAt, commit: commit.stdout },
  ];
  // GitHub は、既定のブランチへのマージでだけ本文の Closes で Issue を閉じる
  if (pr.base === (state.defaultBranch ?? "main")) {
    for (const match of pr.body.matchAll(/Closes #(\d+)/g)) {
      const issue = state.issues.find((i) => String(i.number) === match[1]);
      if (issue !== undefined) issue.state = "CLOSED";
    }
  }
  const lost = state.loseMergeReply;
  if (lost === undefined) {
    return print({ sha: commit.stdout, merged: true, message: "Pull Request successfully merged" });
  }
  delete state.loseMergeReply;
  const { stderr, failNextViews = 0 } = lost;
  state.failOnce = [
    ...(state.failOnce ?? []),
    ...Array.from({ length: failNextViews }, () => ({ on: "pr view", stderr, exitCode: 1 })),
  ];
  process.stderr.write(`${stderr}\n`);
  process.exitCode = 1;
}

/** 状態の issueEdits のうち、この操作の後に当てる最初の 1 つを当てる */
function applyIssueEdit(state: FakeGhState, op: string): void {
  const edit = (state.issueEdits ?? []).find((e) => e.on === op);
  if (edit === undefined) return;
  state.issueEdits = (state.issueEdits ?? []).filter((e) => e !== edit);
  const issue =
    state.issues.find((i) => i.number === edit.issue) ??
    fail(`書き換える Issue がありません: ${edit.issue}`);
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

function handle(statePath: string): void {
  const args = process.argv.slice(2);
  const state: FakeGhState = {
    labels: [],
    issues: [],
    ...(JSON.parse(readFileSync(statePath, "utf8")) as Partial<FakeGhState>),
  };
  const pulls = (state.pullRequests ?? []).filter((pr) => pr.repo === undefined);
  const shared = state.issues.find((issue) => pulls.some((pr) => pr.number === issue.number));
  // 本物では、Issue と PR は 1 つの番号の並びを分け合う
  if (shared !== undefined) fail(`Issue と PR の番号が重なっています: ${shared.number}`);
  const request = parseRequest(state, args);
  const call: FakeGhCall = {
    args,
    cwd: process.cwd(),
    op: request?.op ?? "",
    target: request?.target ?? "",
  };
  appendFileSync(`${statePath}.calls.jsonl`, `${JSON.stringify(call)}\n`);
  if (["issue", "pr", "repo", "label"].includes(args[0] ?? "")) reject(403, GRAPHQL_DENIED);
  if (request === null) fail(`対応していないコマンドです: ${args.join(" ")}`);
  const save = (): void => writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
  const failing = (state.failOnce ?? []).findIndex(
    (f) => f.on === request.op && (f.target ?? request.target) === request.target,
  );
  if (failing >= 0) {
    const [injected] = (state.failOnce ?? []).splice(failing, 1);
    save();
    process.stderr.write(`${injected?.stderr ?? ""}\n`);
    process.exitCode = injected?.exitCode ?? 1;
    return;
  }
  respond(state, request);
  applyIssueEdit(state, request.op);
  save();
}

main();
