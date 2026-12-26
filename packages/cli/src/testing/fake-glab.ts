#!/usr/bin/env node
/**
 * テスト用の偽の glab。本物の GitLab に触れずに、Okloom の GitLab の置き場所（gitlab.ts）が呼ぶ `glab api` を、JSON ファイルに
 * 置いたプロジェクト・Issue・マージリクエスト（MR）の状態に対して実行する。考え方は偽の gh（fake-gh.ts）と同じ。
 *
 * 使い方：
 *   OKLOOM_GLAB=<このファイルのパス>          ランナーが本物の代わりにこれを起動する
 *   OKLOOM_FAKE_GLAB_STATE=<状態の JSON>      プロジェクトの状態（形は下の FakeGlabState）。コマンドが書き換える
 *
 * 呼び出しは状態の隣の <状態>.calls.jsonl に 1 行ずつ残す。対応するのは `glab api [--hostname <h>] --method <M> <パス>
 * [--header <h>] [--input -]` だけで、それ以外は終了コード 2 で止まる（テストが、想定していない操作に気づける）。
 * --hostname が状態の host と違う・パスのプロジェクトが状態の project と違うときも 2 で止まる。失敗は本物の glab と同じく、
 * `glab: <理由> (HTTP <番号>)` をエラー出力に書いて 1 で終わる。対応するパス（projects/<p> は URL エンコードしたパス）：
 *
 *   GET  projects/<p>                                    プロジェクト（default_branch・only_allow_merge_if_pipeline_succeeds・ci_config_path）
 *   GET  projects/<p>/labels?search=<語>                  名前か説明に語を含むラベル（ページごと。親のグループのラベル
 *                                                         （状態の groupLabels）は is_project_label を false にして混ぜる）
 *   POST projects/<p>/labels・PUT projects/<p>/labels/<名前>
 *                                                         もうあれば（グループのものも）POST は HTTP 409。グループの
 *                                                         ラベルへの PUT は HTTP 404（GitLab のソースで確かめた。#399）
 *   GET  projects/<p>/issues?state=opened&labels=<a,b>   開いている Issue（scope=assigned_to_me・assignee_username で
 *                                                         状態の assignees の担当者に絞る）
 *   GET  projects/<p>/issues/<iid>・PUT projects/<p>/issues/<iid>（add_labels・remove_labels・state_event）
 *   POST projects/<p>/issues/<iid>/notes・POST projects/<p>/issues
 *   GET  projects/<p>/issues/<iid>/resource_label_events
 *   GET  user                                            状態の viewer（glab でログインしている人）
 *   GET  users?username=<名前>                            状態の members にない名前も、ユーザーとしては返す（null は いない）
 *   GET  projects/<p>/members/all/<id>                    状態の members の access_level。なければ HTTP 404
 *   GET  projects/<p>/merge_requests?state=opened・POST projects/<p>/merge_requests（origin に source_branch が要る）
 *   GET  projects/<p>/merge_requests/<iid>                sha は origin のブランチの先端。head_pipeline は状態の pipeline
 *   PUT  projects/<p>/merge_requests/<iid>（add_labels）・POST projects/<p>/merge_requests/<iid>/notes
 *   PUT  projects/<p>/merge_requests/<iid>/merge          origin の bare リポジトリで squash のコミットを作り、ベースを進める。
 *                                                         既定のブランチへのマージなら本文の `Closes #<iid>` の Issue を閉じる
 *                                                         （状態の issueCloseAfterViews があれば、閉じるのを後にする）
 *   GET  projects/<p>/merge_requests/<iid>/approvals・resource_state_events・resource_label_events
 *   GET  projects/<p>/pipelines?sha=<sha>                 その sha を head にした MR のパイプライン
 *   POST graphql                                         Issue のノート（システムノートとコメント）・MR のノート
 *
 * 状態の issueEdits で、ほかの人が Issue の題名や本文、コメントを書き換えたり消したりしたことにできる（取り込んだ後の
 * 書き換えの試験）。on は `<メソッド> <パス>`（プロジェクトの部分を除き、番号を :n にしたもの。例：`POST merge_requests`）で、
 * それが最初に呼ばれた後に当て、使ったら消す。addLabels でラベルを付けたことに、close で Issue を閉じたことにもできる。
 *
 * 状態の failOnce で、`<メソッド> <パス>`（プロジェクトの部分と問い合わせを除く）が合う次の呼び出しを、決まった HTTP の
 * 失敗で 1 回だけ終わらせる。loseMergeReply で、MR のマージがマージした後に失敗で返る。labelsAfterList は、次のラベルの一覧の後に、ほかの okloom が作ったことにするラベル。
 *
 * origin は手元の bare リポジトリ（insteadOf で GitLab の URL から書き換えたものでもよい）であること。状態の読み書きは、
 * 状態の隣の <状態>.lock で 1 つずつにする。npm の依存を持たず、ビルドもしない。公開する tarball には入れない。
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { withStateLock } from "./state-lock.ts";

/** 書き手。文字列ならその名前の人 */
export type FakeGlabUser = string | { readonly username: string; readonly bot?: boolean };

export type FakeGlabNote = {
  /** GraphQL の ID。無ければ gid://gitlab/Note/<並びの番号> */
  readonly id?: string;
  body: string;
  /** 既定は "maintainer" */
  readonly author?: FakeGlabUser | null;
  /** 最後に書き換えた人 */
  lastEditedBy?: FakeGlabUser | null;
  readonly createdAt: string;
};

export type FakeGlabLabelEvent = {
  readonly label: string;
  readonly action: "add" | "remove";
  readonly user: FakeGlabUser | null;
  readonly createdAt: string;
};

export type FakeGlabIssue = {
  readonly iid: number;
  title: string;
  description: string;
  /** 既定は "maintainer" */
  readonly author?: FakeGlabUser | null;
  /** 本文を書き換えた人（システムノートの description） */
  descriptionEditors?: FakeGlabUser[];
  /** 題名を変えた人（システムノートの title） */
  titleEditors?: FakeGlabUser[];
  /** 既定は "opened" */
  state?: "opened" | "closed";
  labels: string[];
  /** 担当者のユーザー名 */
  assignees?: string[];
  /** コメント（Okloom が書いたものと、ほかの人のもの。書いた順） */
  notes?: FakeGlabNote[];
  labelEvents?: FakeGlabLabelEvent[];
  /**
   * MR の `Closes` で後で閉じるまでに、開いたまま返す GET の残りの回数（null なら閉じない）。マージのときに状態の
   * issueCloseAfterViews から付ける
   */
  closeAfterViews?: number | null;
};

export type FakeGlabMergeRequest = {
  readonly iid: number;
  readonly source_branch: string;
  /** フォークから出した MR なら、フォークのプロジェクトの番号（既定はこのプロジェクト） */
  readonly source_project_id?: number;
  readonly target_branch: string;
  readonly title: string;
  readonly description: string;
  labels: string[];
  /** locked は、マージを処理している途中 */
  state: "opened" | "closed" | "merged" | "locked";
  readonly web_url: string;
  readonly created_at: string;
  merged_at?: string;
  squash_commit_sha?: string;
  /** マージしたときの head */
  merged_sha?: string;
  /** GET で読まれた回数（偽のパイプラインのため） */
  views?: number;
  notes?: string[];
  approvedBy?: string[];
  labelEvents?: FakeGlabLabelEvent[];
  stateEvents?: Array<{ state: string; user: FakeGlabUser; createdAt: string }>;
};

/** すべての MR の head に付ける偽のパイプライン */
export type FakeGlabPipeline = {
  readonly status: "success" | "failed";
  /** この回数の MR の GET までは running を返す（既定 0） */
  readonly pendingViews?: number;
  /** 既定は push */
  readonly source?: string;
};

export type FakeGlabIssueEdit = {
  readonly on: string;
  readonly issue: number;
  readonly title?: string;
  readonly description?: string;
  /** notes のコメントを書き換える（body が null なら消す） */
  readonly note?: { readonly id: string; readonly body: string | null };
  readonly addLabels?: readonly string[];
  /** Issue を閉じる */
  readonly close?: boolean;
  readonly editor: FakeGlabUser;
};

export type FakeGlabState = {
  /** 一覧からは引けないコミット（早送りで入った途中のもの）の MR の番号（GET repository/commits/<sha>/merge_requests） */
  commitMergeRequests?: Record<string, number>;
  /** glab api の --hostname に来るはずのホスト。既定は gitlab.example.test */
  host?: string;
  /** プロジェクトのパス。既定は group/app */
  project?: string;
  /** glab を使う人（Okloom のコメントの書き手）。既定は "maintainer" */
  viewer?: string;
  /**
   * ユーザー名ごとのプロジェクトの役割（access_level。30 は Developer）。無い名前はメンバーでない（HTTP 404）。null なら
   * そういうユーザーはいない。maintainer は既定で 40
   */
  members?: Record<string, number | null>;
  /** bot のユーザー名 */
  bots?: string[];
  defaultBranch?: string;
  /** プロジェクトの「パイプラインが成功しないとマージできない」 */
  onlyAllowMergeIfPipelineSucceeds?: boolean;
  ciConfigPath?: string;
  pipeline?: FakeGlabPipeline;
  labels: FakeGlabLabel[];
  /** 親のグループのラベル */
  groupLabels?: FakeGlabLabel[];
  /** 次のラベルの一覧が答えた後に、ほかの okloom が作ったことにするラベル（#399）。使ったら消す */
  labelsAfterList?: FakeGlabLabel[];
  /** 次に on（例：`GET labels`）が呼ばれたときに、1 回だけこの HTTP の失敗で終わる。使ったら消す */
  failOnce?: Array<{ on: string; status: number; message: string }>;
  /** 次の MR のマージが、マージした後に、この HTTP の失敗で返る（マージの返事だけが届かない。#467）。使ったら消す */
  loseMergeReply?: { status: number; message: string };
  issues: FakeGlabIssue[];
  mergeRequests?: FakeGlabMergeRequest[];
  issueEdits?: FakeGlabIssueEdit[];
  /**
   * 既定のブランチへのマージの後、`Closes` の Issue を、その Issue の GET でこの回数だけ開いたまま返し、次の GET で
   * 閉じる（本物の GitLab は Issue を閉じる処理を後でする）。null なら閉じない。既定は 0（マージで閉じる）
   */
  issueCloseAfterViews?: number | null;
};

/** ラベル。color は本物と同じく # 付き */
export type FakeGlabLabel = { name: string; color?: string; description?: string | null };

type Json = Record<string, unknown>;

function fail(message: string): never {
  process.stderr.write(`fake-glab: ${message}\n`);
  process.exit(2);
}

/** 本物の glab の API の失敗と同じ形 */
function httpError(status: number, message: string): never {
  process.stdout.write(`${JSON.stringify({ message })}\n`);
  process.stderr.write(`glab: ${message} (HTTP ${status})\n`);
  process.exit(1);
}

function userName(user: FakeGlabUser): string {
  return typeof user === "string" ? user : user.username;
}

function userJson(state: FakeGlabState, user: FakeGlabUser | null | undefined): Json | null {
  if (user === null || user === undefined) return null;
  const username = userName(user);
  const bot = typeof user === "string" ? (state.bots ?? []).includes(username) : user.bot === true;
  return { username, bot };
}

/** origin（手元の bare リポジトリ）に対する git */
function remoteGit(args: readonly string[]): { status: number | null; stdout: string } {
  const url = spawnSync("git", ["remote", "get-url", "origin"], { encoding: "utf8" });
  if (url.status !== 0) fail("origin の URL がわかりません");
  const result = spawnSync("git", [`--git-dir=${url.stdout.trim()}`, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "fake-glab",
      GIT_AUTHOR_EMAIL: "fake-glab@example.invalid",
      GIT_COMMITTER_NAME: "fake-glab",
      GIT_COMMITTER_EMAIL: "fake-glab@example.invalid",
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

/** 名前ごとのユーザー ID（メンバーの一覧の順。ほかは名前から決める） */
function userId(state: FakeGlabState, name: string): number {
  const names = ["maintainer", ...Object.keys(state.members ?? {})];
  const index = names.indexOf(name);
  if (index >= 0) return 1000 + index;
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) % 100_000;
  return 200_000 + hash;
}

function accessLevel(state: FakeGlabState, name: string): number | null | undefined {
  const members: Record<string, number | null> = { maintainer: 40, ...(state.members ?? {}) };
  return Object.hasOwn(members, name) ? members[name] : undefined;
}

function noteId(issue: FakeGlabIssue, index: number): string {
  return issue.notes?.[index]?.id ?? `gid://gitlab/Note/${issue.iid * 1000 + index}`;
}

/** パイプラインの状態（MR の GET の回数で、running から終わった状態に変わる） */
function pipelineStatus(state: FakeGlabState, mr: FakeGlabMergeRequest): string | null {
  const pipeline = state.pipeline;
  if (pipeline === undefined) return null;
  return (mr.views ?? 0) <= (pipeline.pendingViews ?? 0) ? "running" : pipeline.status;
}

function issueJson(state: FakeGlabState, issue: FakeGlabIssue): Json {
  return {
    iid: issue.iid,
    title: issue.title,
    description: issue.description,
    state: issue.state ?? "opened",
    labels: issue.labels,
    web_url: `https://${state.host ?? "gitlab.example.test"}/${state.project ?? "group/app"}/-/issues/${issue.iid}`,
    author: userJson(state, issue.author === undefined ? "maintainer" : issue.author),
  };
}

function mrJson(state: FakeGlabState, mr: FakeGlabMergeRequest): Json {
  const sha = mr.state === "merged" ? (mr.merged_sha ?? "") : remoteRef(mr.source_branch);
  let detailed = "not_open";
  if (mr.state === "opened") {
    const status = pipelineStatus(state, mr);
    const base = remoteRef(mr.target_branch);
    if (mergedTree(base, sha) === null) detailed = "conflict";
    else if (state.onlyAllowMergeIfPipelineSucceeds === true && status !== "success") {
      detailed = status === "failed" ? "ci_must_pass" : "ci_still_running";
    } else detailed = "mergeable";
  }
  const status = pipelineStatus(state, mr);
  return {
    iid: mr.iid,
    title: mr.title,
    description: mr.description,
    state: mr.state,
    draft: false,
    labels: mr.labels,
    source_branch: mr.source_branch,
    target_branch: mr.target_branch,
    source_project_id: mr.source_project_id ?? 1,
    target_project_id: 1,
    sha,
    detailed_merge_status: detailed,
    head_pipeline: status === null ? null : { id: mr.iid, sha, status },
    web_url: mr.web_url,
    created_at: mr.created_at,
    merged_at: mr.merged_at ?? null,
    closed_at: null,
    merge_commit_sha: null,
    squash_commit_sha: mr.squash_commit_sha ?? null,
  };
}

function findIssue(state: FakeGlabState, iid: string | undefined): FakeGlabIssue {
  const issue = state.issues.find((i) => String(i.iid) === iid);
  if (issue === undefined) httpError(404, "404 Issue Not Found");
  return issue;
}

function findMr(state: FakeGlabState, iid: string | undefined): FakeGlabMergeRequest {
  const mr = (state.mergeRequests ?? []).find((m) => String(m.iid) === iid);
  if (mr === undefined) httpError(404, "404 Not found");
  return mr;
}

function labelEventsJson(state: FakeGlabState, events: readonly FakeGlabLabelEvent[]): Json[] {
  return events.map((event, index) => ({
    id: index + 1,
    user: userJson(state, event.user),
    created_at: event.createdAt,
    label: { name: event.label },
    action: event.action,
  }));
}

function splitLabels(value: unknown): string[] {
  return typeof value === "string" ? value.split(",").filter(Boolean) : [];
}

function now(): string {
  return new Date().toISOString();
}

function out(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

/** GraphQL：Issue か MR のノート */
function handleGraphql(state: FakeGlabState, body: Json): void {
  const query = typeof body.query === "string" ? body.query : "";
  const variables = (body.variables ?? {}) as Json;
  if (variables.path !== (state.project ?? "group/app")) {
    fail(`GraphQL の path が違います: ${String(variables.path)}`);
  }
  const iid = String(variables.iid);
  const pageInfo = { hasNextPage: false, endCursor: null };
  if (query.includes("mergeRequest(iid")) {
    const mr = findMr(state, iid);
    const nodes = (mr.approvedBy ?? []).map((name, index) => ({
      id: `gid://gitlab/Note/mr-${mr.iid}-${index}`,
      createdAt: mr.created_at,
      system: true,
      author: userJson(state, name),
      systemNoteMetadata: { action: "approved" },
    }));
    out({ data: { project: { mergeRequest: { notes: { pageInfo, nodes } } } } });
    return;
  }
  if (!query.includes("issue(iid"))
    fail("GraphQL は Issue と MR のノートの問い合わせだけに対応しています");
  const issue = state.issues.find((i) => String(i.iid) === iid);
  if (issue === undefined) {
    out({ data: { project: { issue: null } } });
    return;
  }
  const system = (users: readonly FakeGlabUser[] | undefined, action: string) =>
    (users ?? []).map((user, index) => ({
      id: `gid://gitlab/Note/${action}-${issue.iid}-${index}`,
      body: action === "title" ? "changed title" : "changed the description",
      createdAt: "2026-01-01T00:00:00Z",
      system: true,
      author: userJson(state, user),
      lastEditedBy: null,
      systemNoteMetadata: { action },
    }));
  const comments = (issue.notes ?? []).map((note, index) => ({
    id: noteId(issue, index),
    body: note.body,
    createdAt: note.createdAt,
    system: false,
    author: userJson(state, note.author === undefined ? "maintainer" : note.author),
    lastEditedBy: userJson(state, note.lastEditedBy),
    systemNoteMetadata: null,
  }));
  const json = issueJson(state, issue);
  out({
    data: {
      project: {
        issue: {
          iid: String(issue.iid),
          title: issue.title,
          description: issue.description,
          webUrl: json.web_url,
          state: issue.state ?? "opened",
          labels: {
            pageInfo: { hasNextPage: issue.labels.length > 100 },
            nodes: issue.labels.slice(0, 100).map((title) => ({ title })),
          },
          author: json.author,
          notes: {
            pageInfo,
            nodes: [
              ...system(issue.descriptionEditors, "description"),
              ...system(issue.titleEditors, "title"),
              ...comments,
            ],
          },
        },
      },
    },
  });
}

function handle(statePath: string): void {
  const args = process.argv.slice(2);
  appendFileSync(`${statePath}.calls.jsonl`, `${JSON.stringify({ args, cwd: process.cwd() })}\n`);
  const state = JSON.parse(readFileSync(statePath, "utf8")) as FakeGlabState;
  if (args[0] !== "api") fail(`glab api だけに対応しています: ${args.join(" ")}`);
  let method = "GET";
  let host: string | undefined;
  let input = false;
  let path: string | undefined;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i] ?? "";
    const value = (): string => args[++i] ?? fail(`${arg} に値がありません`);
    if (arg === "--hostname") host = value();
    else if (arg === "--method" || arg === "-X") method = value();
    else if (arg === "--header" || arg === "-H") value();
    else if (arg === "--input") {
      if (value() !== "-") fail("--input - で本文を標準入力から渡してください");
      input = true;
    } else if (arg.startsWith("-")) fail(`対応していない引数です: ${arg}`);
    else if (path === undefined) path = arg;
    else fail(`パスが 2 つあります: ${arg}`);
  }
  if (host !== (state.host ?? "gitlab.example.test")) {
    fail(`--hostname が違います: ${host ?? "（なし）"}`);
  }
  if (path === undefined) fail("パスがありません");
  const body = (input ? JSON.parse(readFileSync(0, "utf8") || "{}") : {}) as Json;
  const [route = "", query = ""] = path.split("?");
  const params = new URLSearchParams(query);
  const labelList = method === "GET" && route.endsWith("/labels");
  if (params.has("page") && params.get("page") !== "1" && !labelList) {
    out([]);
    return;
  }

  if (method === "POST" && route === "graphql") {
    handleGraphql(state, body);
    return;
  }
  if (method === "GET" && route === "user") {
    out({ username: state.viewer ?? "maintainer" });
    return;
  }
  if (method === "GET" && route === "users") {
    const name = params.get("username") ?? "";
    const level = accessLevel(state, name);
    out(
      level === null
        ? []
        : [
            {
              id: userId(state, name),
              username: name,
              state: "active",
              bot: (state.bots ?? []).includes(name),
            },
          ],
    );
    return;
  }
  const project = /^projects\/([^/]+)(?:\/(.*))?$/.exec(route);
  if (project === null) fail(`対応していないパスです: ${method} ${path}`);
  if (decodeURIComponent(project[1] ?? "") !== (state.project ?? "group/app")) {
    fail(`プロジェクトが違います: ${project[1]}`);
  }
  if ((project[1] ?? "").includes("/")) fail("プロジェクトのパスを URL エンコードしてください");
  const rest = project[2] ?? "";
  const parts = rest.split("/");
  const key = `${method} ${parts.map((p) => (/^\d+$/.test(p) ? ":n" : p)).join("/")}`;
  const viewer = state.viewer ?? "maintainer";
  const webBase = `https://${state.host ?? "gitlab.example.test"}/${state.project ?? "group/app"}`;

  const failing = (state.failOnce ?? []).findIndex((f) => f.on === `${method} ${rest}`);
  if (failing >= 0) {
    const [injected] = (state.failOnce ?? []).splice(failing, 1);
    writeFileSync(statePath, JSON.stringify(state, null, 2));
    httpError(injected?.status ?? 500, injected?.message ?? "");
  }

  if (key === "GET ") {
    out({
      id: 1,
      path_with_namespace: state.project ?? "group/app",
      default_branch: state.defaultBranch ?? "main",
      web_url: webBase,
      only_allow_merge_if_pipeline_succeeds: state.onlyAllowMergeIfPipelineSucceeds === true,
      ci_config_path: state.ciConfigPath ?? "",
    });
  } else if (key === "GET labels") {
    const search = (params.get("search") ?? "").toLowerCase();
    const perPage = Number(params.get("per_page") ?? "20");
    const start = (Number(params.get("page") ?? "1") - 1) * perPage;
    out(
      [
        ...state.labels.map((label) => ({ ...label, is_project_label: true })),
        ...(state.groupLabels ?? []).map((label) => ({ ...label, is_project_label: false })),
      ]
        .map((label, index) => ({ id: index + 1, ...label }))
        .filter((l) => `${l.name}\n${l.description ?? ""}`.toLowerCase().includes(search))
        .slice(start, start + perPage),
    );
    state.labels.push(...(state.labelsAfterList ?? []));
    delete state.labelsAfterList;
  } else if (key === "POST labels") {
    if ([...state.labels, ...(state.groupLabels ?? [])].some((l) => l.name === body.name)) {
      httpError(409, "Label already exists");
    }
    state.labels.push({
      name: String(body.name),
      color: String(body.color ?? ""),
      description: String(body.description ?? ""),
    });
  } else if (method === "PUT" && parts[0] === "labels" && parts.length === 2) {
    const label = state.labels.find((l) => l.name === decodeURIComponent(parts[1] ?? ""));
    if (label === undefined) httpError(404, "404 Label Not Found");
    label.color = String(body.color ?? label.color ?? "");
    label.description = String(body.description ?? label.description ?? "");
  } else if (key === "GET issues") {
    const wanted = splitLabels(params.get("labels") ?? "");
    out(
      state.issues
        .filter((i) => (i.state ?? "opened") === (params.get("state") ?? "opened"))
        .filter((i) => wanted.every((label) => i.labels.includes(label)))
        .filter((i) => {
          // 担当者で絞る：scope=assigned_to_me は viewer、assignee_username はその名前
          const who =
            params.get("scope") === "assigned_to_me" ? viewer : params.get("assignee_username");
          return who === null || (i.assignees ?? []).includes(who);
        })
        .map((i) => issueJson(state, i)),
    );
  } else if (key === "POST issues") {
    const iid = Math.max(0, ...state.issues.map((i) => i.iid)) + 1;
    const labels = splitLabels(body.labels);
    state.issues.push({
      iid,
      title: String(body.title ?? ""),
      description: String(body.description ?? ""),
      labels,
      labelEvents: labels.map((label) => ({
        label,
        action: "add",
        user: viewer,
        createdAt: now(),
      })),
    });
    out({ iid, web_url: `${webBase}/-/issues/${iid}` });
  } else if (key === "GET issues/:n") {
    const issue = findIssue(state, parts[1]);
    // MR の Closes で後で閉じる Issue
    if (issue.closeAfterViews !== undefined && issue.closeAfterViews !== null) {
      if (issue.closeAfterViews <= 0) {
        issue.state = "closed";
        delete issue.closeAfterViews;
      } else issue.closeAfterViews -= 1;
    }
    out(issueJson(state, issue));
  } else if (key === "PUT issues/:n") {
    const issue = findIssue(state, parts[1]);
    for (const label of splitLabels(body.add_labels)) {
      if (!issue.labels.includes(label)) issue.labels.push(label);
      issue.labelEvents = [
        ...(issue.labelEvents ?? []),
        { label, action: "add", user: viewer, createdAt: now() },
      ];
    }
    const remove = splitLabels(body.remove_labels);
    issue.labels = issue.labels.filter((label) => !remove.includes(label));
    if (body.state_event === "close") issue.state = "closed";
    out(issueJson(state, issue));
  } else if (key === "POST issues/:n/notes") {
    const issue = findIssue(state, parts[1]);
    issue.notes = [
      ...(issue.notes ?? []),
      { body: String(body.body ?? ""), author: viewer, createdAt: now() },
    ];
    out({ id: issue.notes.length });
  } else if (key === "GET issues/:n/resource_label_events") {
    out(labelEventsJson(state, findIssue(state, parts[1]).labelEvents ?? []));
  } else if (key === "GET members/all/:n") {
    const id = Number(parts[2]);
    const names = ["maintainer", ...Object.keys(state.members ?? {})];
    const name = names.find((n) => userId(state, n) === id);
    const level = name === undefined ? undefined : accessLevel(state, name);
    if (name === undefined || level === undefined || level === null)
      httpError(404, "404 Not found");
    out({ id, username: name, access_level: level });
  } else if (key === "GET merge_requests") {
    out(
      (state.mergeRequests ?? [])
        .filter((mr) => mr.state === (params.get("state") ?? "opened"))
        .map((mr) => ({
          iid: mr.iid,
          source_branch: mr.source_branch,
          source_project_id: mr.source_project_id ?? 1,
          target_project_id: 1,
          web_url: mr.web_url,
          merge_commit_sha: null,
          squash_commit_sha: mr.squash_commit_sha ?? null,
          sha: mr.merged_sha ?? null,
        })),
    );
  } else if (/^GET repository\/commits\/[^/]+\/merge_requests$/.test(key)) {
    const iid = state.commitMergeRequests?.[parts[2] ?? ""];
    out(iid === undefined ? [] : [{ iid, state: "merged", target_branch: "main" }]);
  } else if (key === "POST merge_requests") {
    const source = String(body.source_branch ?? "");
    if (remoteRef(source) === "") httpError(422, `422 Source branch ${source} does not exist`);
    const mrs = state.mergeRequests ?? [];
    const iid = Math.max(0, ...mrs.map((mr) => mr.iid)) + 1;
    const labels = splitLabels(body.labels);
    const mr: FakeGlabMergeRequest = {
      iid,
      source_branch: source,
      target_branch: String(body.target_branch ?? ""),
      title: String(body.title ?? ""),
      description: String(body.description ?? ""),
      labels,
      state: "opened",
      web_url: `${webBase}/-/merge_requests/${iid}`,
      created_at: now(),
      labelEvents: labels.map((label) => ({
        label,
        action: "add",
        user: viewer,
        createdAt: now(),
      })),
    };
    state.mergeRequests = [...mrs, mr];
    out({ iid, web_url: mr.web_url });
  } else if (key === "GET merge_requests/:n") {
    const mr = findMr(state, parts[1]);
    mr.views = (mr.views ?? 0) + 1;
    out(mrJson(state, mr));
  } else if (key === "PUT merge_requests/:n") {
    const mr = findMr(state, parts[1]);
    for (const label of splitLabels(body.add_labels)) {
      if (!mr.labels.includes(label)) mr.labels.push(label);
      mr.labelEvents = [
        ...(mr.labelEvents ?? []),
        { label, action: "add", user: viewer, createdAt: now() },
      ];
    }
    out({ iid: mr.iid });
  } else if (key === "POST merge_requests/:n/notes") {
    const mr = findMr(state, parts[1]);
    mr.notes = [...(mr.notes ?? []), String(body.body ?? "")];
    out({ id: mr.notes.length });
  } else if (key === "PUT merge_requests/:n/merge") {
    const mr = findMr(state, parts[1]);
    if (mr.state !== "opened") httpError(405, "405 Method Not Allowed");
    if (body.squash !== true) fail("squash: true でマージしてください");
    const head = remoteRef(mr.source_branch);
    if (body.sha !== head) httpError(409, "409 SHA does not match HEAD of source branch");
    const base = remoteRef(mr.target_branch);
    const tree = mergedTree(base, head);
    if (tree === null) httpError(406, "406 Branch cannot be merged");
    const commit = remoteGit([
      "commit-tree",
      tree,
      "-p",
      base,
      "-m",
      String(body.squash_commit_message ?? ""),
    ]);
    if (commit.status !== 0) fail("squash のコミットを作れません");
    if (
      remoteGit(["update-ref", `refs/heads/${mr.target_branch}`, commit.stdout, base]).status !== 0
    ) {
      httpError(409, "409 Base branch was modified");
    }
    mr.state = "merged";
    mr.merged_at = now();
    mr.merged_sha = head;
    mr.squash_commit_sha = commit.stdout;
    mr.stateEvents = [
      ...(mr.stateEvents ?? []),
      { state: "merged", user: viewer, createdAt: mr.merged_at },
    ];
    // GitLab は、既定のブランチへのマージでだけ本文の Closes で Issue を閉じる
    if (mr.target_branch === (state.defaultBranch ?? "main")) {
      for (const match of mr.description.matchAll(/Closes #(\d+)/g)) {
        const issue = state.issues.find((i) => String(i.iid) === match[1]);
        if (issue === undefined || (issue.state ?? "opened") !== "opened") continue;
        const after = state.issueCloseAfterViews === undefined ? 0 : state.issueCloseAfterViews;
        if (after === 0) issue.state = "closed";
        else issue.closeAfterViews = after;
      }
    }
    const lost = state.loseMergeReply;
    if (lost !== undefined) {
      delete state.loseMergeReply;
      writeFileSync(statePath, JSON.stringify(state, null, 2));
      httpError(lost.status, lost.message);
    }
    out(mrJson(state, mr));
  } else if (key === "GET merge_requests/:n/approvals") {
    const mr = findMr(state, parts[1]);
    out({ approved_by: (mr.approvedBy ?? []).map((name) => ({ user: { username: name } })) });
  } else if (key === "GET merge_requests/:n/resource_state_events") {
    const mr = findMr(state, parts[1]);
    out(
      (mr.stateEvents ?? []).map((event, index) => ({
        id: index + 1,
        user: userJson(state, event.user),
        created_at: event.createdAt,
        state: event.state,
      })),
    );
  } else if (key === "GET merge_requests/:n/resource_label_events") {
    out(labelEventsJson(state, findMr(state, parts[1]).labelEvents ?? []));
  } else if (key === "GET pipelines") {
    const sha = params.get("sha") ?? "";
    out(
      (state.mergeRequests ?? []).flatMap((mr) => {
        const status = pipelineStatus(state, mr);
        if (status === null || mr.state !== "opened" || remoteRef(mr.source_branch) !== sha)
          return [];
        return [{ id: mr.iid, sha, status, source: state.pipeline?.source ?? "push" }];
      }),
    );
  } else {
    fail(`対応していない操作です: ${key}（${path}）`);
  }

  // ほかの人の書き換え（on の操作が最初に呼ばれた後）
  const edits = state.issueEdits ?? [];
  const index = edits.findIndex((edit) => edit.on === key.trim());
  const edit = edits[index];
  if (edit !== undefined) {
    edits.splice(index, 1);
    const issue = findIssue(state, String(edit.issue));
    if (edit.title !== undefined) {
      issue.title = edit.title;
      issue.titleEditors = [...(issue.titleEditors ?? []), edit.editor];
    }
    if (edit.description !== undefined) {
      issue.description = edit.description;
      issue.descriptionEditors = [...(issue.descriptionEditors ?? []), edit.editor];
    }
    if (edit.note !== undefined) {
      const at = (issue.notes ?? []).findIndex((_, i) => noteId(issue, i) === edit.note?.id);
      const note = issue.notes?.[at];
      if (note === undefined) fail(`書き換えるコメントがありません: ${edit.note.id}`);
      if (edit.note.body === null) issue.notes?.splice(at, 1);
      else {
        note.body = edit.note.body;
        note.lastEditedBy = edit.editor;
      }
    }
    if (edit.close === true) issue.state = "closed";
    for (const label of edit.addLabels ?? []) {
      if (!issue.labels.includes(label)) issue.labels.push(label);
      issue.labelEvents = [
        ...(issue.labelEvents ?? []),
        { label, action: "add", user: edit.editor, createdAt: now() },
      ];
    }
  }
  writeFileSync(statePath, JSON.stringify(state, null, 2));
}

function main(): void {
  const statePath = process.env.OKLOOM_FAKE_GLAB_STATE;
  if (!statePath) fail("OKLOOM_FAKE_GLAB_STATE に状態のパスを指定してください");
  withStateLock(`${statePath}.lock`, () => handle(statePath), fail);
}

main();
