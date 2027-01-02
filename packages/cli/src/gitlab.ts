/**
 * Issue と PR の置き場所の口（forge.ts の Forge）の GitLab の実装（gitlab.com と自前の GitLab。docs/decisions.md「M7 #231」）。
 * 利用者の `glab`（GitLab CLI）の `glab api` で、GitLab の REST API と GraphQL を呼ぶ。Okloom で `glab` を起動するのはここだけ。
 *
 * - 認証は glab に任せる（`glab auth login`。自前の GitLab は `glab auth login --hostname <ホスト>`）。Okloom はトークンを持たない
 * - 起動するコマンドは、環境変数 OKLOOM_GLAB、なければ `glab`。`.js`・`.ts` などで終わるパスは、いま動いている Node.js で
 *   起動する（テスト用の偽の glab。testing/fake-glab.ts）
 * - glab の表示（版で変わる）には頼らず、`glab api` の出力（GitLab の API の JSON）だけを読む。書き込みの本文は JSON に
 *   して標準入力で渡す（コマンドラインの長さの上限とクォートの違いを避ける）
 * - ホストとプロジェクトのパス（`group/sub/project`）は origin の URL から決める（open-forge.ts）。`--repo` で上書きできる
 *
 * GitLab の言葉を、口の共通の言葉（GitHub の言葉。forge.ts）に写す：
 * - マージリクエスト（MR）を PR として扱う。Issue と MR の番号は、プロジェクトの中の番号（iid）
 * - 状態：opened → OPEN、closed → CLOSED、merged → MERGED（locked は OPEN）
 * - マージできるか（detailed_merge_status → mergeStateStatus と reviewDecision）：mergeable → CLEAN、need_rebase → BEHIND、
 *   conflict・broken_status → DIRTY、not_approved・discussions_not_resolved → BLOCKED と REVIEW_REQUIRED（人に回す）、
 *   requested_changes → BLOCKED と CHANGES_REQUESTED（人に回す）、checking・unchecked・preparing・approvals_syncing → UNKNOWN、
 *   draft → DRAFT、ほか（ci_must_pass・ci_still_running・blocked_status など）→ BLOCKED（待つ）
 * - 権限（プロジェクトの役割。継いだメンバーと招待されたグループを含む）：Maintainer・Owner → admin、Developer → write、
 *   Reporter・Planner・Guest → read、メンバーでない・bot・止められたユーザー → none
 * - Issue の書き換えた人：本文と題名を変えると GitLab が残すシステムノート（systemNoteMetadata の action が description・
 *   title）の書き手。コメントの書き換えた人：最後に書き換えた人（lastEditedBy）。GitLab ではコメントを書き換えられるのは
 *   書いた人と Maintainer 以上だけなので、最後の 1 人で足りる
 * - CI：head のコミットのパイプラインを 1 つのチェック「GitLab のパイプライン」にする。プロジェクトの「パイプラインが
 *   成功しないとマージできない」を必須チェックに、`.gitlab-ci.yml`（プロジェクトの ci_config_path）を CI の定義にする
 * - PR の操作（監査ログ）：状態の出来事（merged・closed・reopened）・ラベルの出来事・承認のシステムノート（approved）
 *
 * GitHub だけの機能（セキュリティアドバイザリー・一時的な非公開フォーク）は GitLab にないので持たない（security-forge.ts）
 */

import { spawnSync } from "node:child_process";
import {
  type CiDefinitions,
  EXTERNAL_CI_FILES,
  externalCiFiles,
  isExternalCiFile,
  type WorkflowRun,
  type WorkflowTrigger,
} from "./ci-expectation.ts";
import {
  type ForgeCi,
  ForgeError,
  type Issue,
  type IssueFilter,
  LABEL_PREFIX,
  type LabelChange,
  type LabelDefinition,
  type LabelEvent,
  type LabelTarget,
  labelFixCommand,
  labelsUnreadNotice,
  MAX_COMMIT_READS,
  MERGE_IN_PROGRESS,
  type MergeRequest,
  type NewIssue,
  type NewPullRequest,
  OKLOOM_LABELS,
  type OutgoingText,
  type PullRequestActivity,
  type PullRequestCheck,
  type PullRequestPeek,
  type PullRequestReviewed,
  type PullRequestTimeline,
  type PullRequestView,
  type RawForge,
  sameLabelLook,
} from "./forge.ts";
import { redactBeforeCut } from "./redact.ts";
import type { IssueComment, IssueComments, IssueContent, Permission, Writer } from "./trust.ts";

/** glab の失敗。口の失敗（ForgeError）を継ぐので、呼ぶ側は ForgeError で受ける */
export class GitLabError extends ForgeError {
  constructor(message: string) {
    super(message);
    this.name = "GitLabError";
  }
}

/** GitLab の API が、この番号の HTTP の失敗を返したか（glab は理由の終わりに「(HTTP 番号)」を書く） */
function isHttpError(error: unknown, status: number): boolean {
  return error instanceof GitLabError && error.message.includes(`(HTTP ${status})`);
}

export type GitLabOptions = {
  /** glab を動かすディレクトリ（リポジトリの中） */
  readonly cwd: string;
  /** GitLab のホスト（gitlab.com や自前のホスト）。なければ glab の既定のホスト */
  readonly host?: string | undefined;
  /** プロジェクトのパス（`group/sub/project`）。なければ GitLabError */
  readonly project?: string | undefined;
  readonly env?: NodeJS.ProcessEnv;
  /** glab 1 回の時間の上限（ミリ秒）。省略時は GLAB_TIMEOUT_MS */
  readonly timeoutMs?: number;
};

/** head のコミットのパイプラインを表すチェックの名前（必須チェックとワークフローの実行も同じ名前で数える） */
export const GITLAB_PIPELINE = "GitLab のパイプライン";

/** CI の定義の既定の置き場所 */
export const GITLAB_CI_FILE = ".gitlab-ci.yml";

/**
 * GitLab のユーザー名として正しい形か（英数字・`_`・`.`・`-`、255 文字まで、記号で終わらず `.git`・`.atom` で終わらない）。
 * API のパスと問い合わせに入れる前に確かめる
 */
export function isGitLabUsername(name: string): boolean {
  if (name.length === 0 || name.length > 255) return false;
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name)) return false;
  if (/[.-]$/.test(name) || /\.(?:git|atom)$/i.test(name)) return false;
  return !/[._-]{2,}/.test(name);
}

const SCRIPT_EXTENSIONS = /\.(?:[cm]?js|[cm]?ts)$/i;
const GLAB_TIMEOUT_MS = 120_000;
const PER_PAGE = 100;
/** 開いている Issue を読む上限（GitHub と同じ 200 件） */
const ISSUE_PAGES = 2;
/** 開いている MR を読む上限（GitHub と同じ 1000 件） */
const MR_PAGES = 10;
/** ノート（システムノートとコメント）を読む上限。超えたら読み切れないとして、Issue やコメントを受け付けない */
const NOTE_PAGES = 5;
/** 出来事（ラベル・状態）を読む上限 */
const EVENT_PAGES = 10;
/** okloom: で絞ったラベルを読む上限（1 万件）。ページの指定が効かないときに抜け出すための安全の上限 */
const LABEL_PAGES = 100;

/** 役割の数値（access_level） */
const ACCESS_DEVELOPER = 30;
const ACCESS_MAINTAINER = 40;

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isNotLaunchable(error: Error): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "EACCES" || code === "EPERM" || code === "ENOTDIR";
}

/** MR の URL（`https://<ホスト>/<group/project>/-/merge_requests/<iid>`）を分ける */
export function mergeRequestRefOf(url: string): { project: string; iid: number } | null {
  const match = /^https?:\/\/[^/]+\/(.+?)\/-\/merge_requests\/(\d+)\/?$/.exec(url);
  if (match === null) return null;
  return { project: match[1] ?? "", iid: Number(match[2]) };
}

const STATES: Readonly<Record<string, "OPEN" | "CLOSED" | "MERGED">> = {
  opened: "OPEN",
  locked: "OPEN",
  closed: "CLOSED",
  merged: "MERGED",
};

/** MR のマージできるか（detailed_merge_status）を、GitHub の mergeStateStatus と reviewDecision に写す */
export function mergeStatusOf(detailed: string): {
  readonly mergeStateStatus: string;
  readonly reviewDecision: string;
} {
  switch (detailed) {
    case "mergeable":
      return { mergeStateStatus: "CLEAN", reviewDecision: "" };
    case "need_rebase":
      return { mergeStateStatus: "BEHIND", reviewDecision: "" };
    case "conflict":
    case "broken_status":
      return { mergeStateStatus: "DIRTY", reviewDecision: "" };
    case "not_approved":
    case "discussions_not_resolved":
      return { mergeStateStatus: "BLOCKED", reviewDecision: "REVIEW_REQUIRED" };
    case "requested_changes":
      return { mergeStateStatus: "BLOCKED", reviewDecision: "CHANGES_REQUESTED" };
    case "checking":
    case "unchecked":
    case "preparing":
    case "approvals_syncing":
    case "":
      return { mergeStateStatus: "UNKNOWN", reviewDecision: "" };
    case "draft":
      return { mergeStateStatus: "DRAFT", reviewDecision: "" };
    default:
      return { mergeStateStatus: "BLOCKED", reviewDecision: "" };
  }
}

/** パイプラインの状態を、チェックの合格・不合格・待ちに分ける。manual（手で動かす待ち）は待ち */
export function pipelineBucket(status: string): PullRequestCheck["bucket"] {
  if (status === "success" || status === "skipped") return "pass";
  if (status === "failed" || status === "canceled") return "fail";
  return "pending";
}

const PIPELINE_CONCLUSIONS: Readonly<Record<string, string>> = {
  success: "success",
  failed: "failure",
  canceled: "cancelled",
  skipped: "skipped",
};

/**
 * この MR の CI として数えるパイプラインの起こり（source）。Okloom のブランチに push したときのパイプライン（push）と、
 * MR のパイプライン（merge_request_event）と、外部の CI の状態（external）を、GitHub の pull_request の実行として扱う
 */
const MR_PIPELINE_SOURCES = new Set([
  "push",
  "merge_request_event",
  "external",
  "external_pull_request_event",
]);

/** パイプライン 1 つを、ワークフローの実行の形（ci-expectation.ts）に写す */
export function pipelineRun(pipeline: Json): WorkflowRun {
  const status = String(pipeline.status ?? "");
  const source = String(pipeline.source ?? "");
  const conclusion = PIPELINE_CONCLUSIONS[status];
  return {
    workflowName: GITLAB_PIPELINE,
    event: MR_PIPELINE_SOURCES.has(source) ? "pull_request" : source,
    status: conclusion === undefined ? status : "completed",
    conclusion: conclusion ?? "",
  };
}

/** CI の定義の中で、パイプラインが動くかを条件で変えるキー */
const CONDITION_KEYS = new Set([
  "rules",
  "only",
  "except",
  "workflow",
  "include",
  "trigger",
  "when",
]);

/**
 * GitLab CI の定義（.gitlab-ci.yml）を読み、Okloom のブランチへの push でパイプラインが動くかを決める。条件を変える
 * キー（rules・only・except・workflow・include・trigger・when）がなければ、push のたびに動く（always）。あれば
 * conditional。YAML の読み取り器は持たず、キーの名前だけを見る（読み違えても conditional になるだけ）
 */
export function readGitLabCiTrigger(file: string, source: string): WorkflowTrigger {
  const keys = new Set<string>();
  for (const raw of source.split(/\r?\n/)) {
    const text = raw.replace(/(^|\s)#.*$/, "").trim();
    const match = /^(?:-\s+)?["']?([A-Za-z_][A-Za-z0-9_-]*)["']?\s*:/.exec(text);
    if (match !== null && CONDITION_KEYS.has(match[1] ?? "")) keys.add(match[1] ?? "");
  }
  if (keys.size > 0) {
    return {
      file,
      name: GITLAB_PIPELINE,
      pullRequest: "conditional",
      detail: `${[...keys].join("・")} があり、パイプラインが動くかが条件で決まります`,
    };
  }
  return {
    file,
    name: GITLAB_PIPELINE,
    pullRequest: "always",
    detail: "条件がなく、push のたびにパイプラインが動きます",
  };
}

/** GitLab のパイプラインを動かさない印（コミットのメッセージの `[skip ci]`・`[ci skip]`） */
export function gitLabSkipCiMarker(message: string): string | null {
  return /\[(?:skip ci|ci skip)\]/i.exec(message)?.[0] ?? null;
}

/** プロジェクトの ci_config_path から、GitLab CI の定義の読み方を作る */
export function gitLabCiDefinitions(ciConfigPath: () => string): CiDefinitions {
  // 別のプロジェクトのファイル（`path@group/project`）や URL の定義は、head のコミットからは読めない
  const remote = (path: string): boolean => path.includes("@") || /^https?:\/\//.test(path);
  return {
    name: "GitLab CI",
    paths: () => {
      const path = ciConfigPath();
      return [
        ...(remote(path) ? [] : [path]),
        ...EXTERNAL_CI_FILES.map((entry) => entry.replace(/\/$/, "")),
      ];
    },
    triggers: (files, read) => {
      const path = ciConfigPath();
      if (remote(path)) {
        return [
          {
            file: path,
            name: GITLAB_PIPELINE,
            pullRequest: "conditional",
            detail: "CI の定義がプロジェクトの外にあり、head のコミットから読めません",
          },
        ];
      }
      return files.includes(path) ? [readGitLabCiTrigger(path, read(path))] : [];
    },
    definitionFiles: (files) => {
      const path = ciConfigPath();
      return files.filter((file) => file === path || isExternalCiFile(file));
    },
    externalCi: externalCiFiles,
    skipCi: gitLabSkipCiMarker,
    noDefinitions: "GitLab CI の定義（.gitlab-ci.yml）はありません",
  };
}

/** GraphQL のノートの書き手 */
function writerOf(user: unknown, role: Writer["role"]): Writer | null {
  if (!isObject(user)) return null;
  const username = typeof user.username === "string" ? user.username : null;
  return { login: username, type: user.bot === true ? "Bot" : "User", role };
}

/** REST の書き手（bot の印を持たないことがある。bot は権限を読むときに none にする） */
function restWriterOf(user: unknown, role: Writer["role"]): Writer | null {
  if (!isObject(user)) return null;
  return {
    login: typeof user.username === "string" ? user.username : null,
    type: user.bot === true ? "Bot" : "User",
    role,
  };
}

function labelNames(labels: unknown): string[] {
  if (!Array.isArray(labels)) return [];
  return labels.flatMap((label) =>
    typeof label === "string"
      ? [label]
      : isObject(label) && typeof label.name === "string"
        ? [label.name]
        : [],
  );
}

/** Issue の GraphQL のラベル。すべては読めていなければ null */
function allLabelTitles(value: unknown): string[] | null {
  if (!isObject(value) || !Array.isArray(value.nodes)) return null;
  if (!isObject(value.pageInfo) || value.pageInfo.hasNextPage !== false) return null;
  const titles = value.nodes.map((node) => (isObject(node) ? node.title : null));
  return titles.every((title) => typeof title === "string") ? titles : null;
}

const NOTES_QUERY = `query($path: ID!, $iid: String!, $after: String) {
  project(fullPath: $path) {
    issue(iid: $iid) {
      iid title description webUrl state
      labels(first: ${PER_PAGE}) { pageInfo { hasNextPage } nodes { title } }
      author { username bot }
      notes(first: ${PER_PAGE}, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id body createdAt system
          author { username bot }
          lastEditedBy { username bot }
          systemNoteMetadata { action }
        }
      }
    }
  }
}`;

const MR_NOTES_QUERY = `query($path: ID!, $iid: String!, $after: String) {
  project(fullPath: $path) {
    mergeRequest(iid: $iid) {
      notes(first: ${PER_PAGE}, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { id createdAt system author { username bot } systemNoteMetadata { action } }
      }
    }
  }
}`;

type IssueNotes = {
  readonly issue: Json;
  readonly notes: Json[];
  readonly complete: boolean;
};

export class GitLab implements RawForge, ForgeCi {
  readonly kind = "gitlab";
  readonly #options: GitLabOptions;
  /** CI を待つ材料（パイプラインとプロジェクトの設定）は、いつも持つ */
  readonly ci: ForgeCi = this;
  readonly definitions: CiDefinitions;
  #project: Json | undefined;

  constructor(options: GitLabOptions) {
    this.#options = options;
    this.definitions = gitLabCiDefinitions(() => {
      const path = this.#projectInfo().ci_config_path;
      return typeof path === "string" && path.trim() !== "" ? path.trim() : GITLAB_CI_FILE;
    });
  }

  isUserName(name: string): boolean {
    return isGitLabUsername(name);
  }

  /** プロジェクトのパス（`group/sub/project`） */
  #path(): string {
    const project = this.#options.project;
    if (project === undefined || !/^[^\s/]+(?:\/[^\s/]+)+$/.test(project)) {
      throw new GitLabError(
        `GitLab のプロジェクトがわかりません（origin の URL か --repo に group/project の形で指定してください）: ${project ?? "（なし）"}`,
      );
    }
    return project;
  }

  /** API のパスの、プロジェクトの部分（`projects/<URL エンコードしたパス>`） */
  #projectApi(project = this.#path()): string {
    return `projects/${encodeURIComponent(project)}`;
  }

  #spawn(
    args: readonly string[],
    input: string,
  ): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
    const env: NodeJS.ProcessEnv = {
      ...(this.#options.env ?? process.env),
      NO_PROMPT: "1",
      GLAB_NO_PROMPT: "1",
      GLAB_CHECK_UPDATE: "false",
    };
    const command = env.OKLOOM_GLAB || "glab";
    const [file, prefix] = SCRIPT_EXTENSIONS.test(command)
      ? [process.execPath, [command]]
      : [command, []];
    const result = spawnSync(file, [...prefix, ...args], {
      cwd: this.#options.cwd,
      env,
      encoding: "utf8",
      input,
      timeout: this.#options.timeoutMs ?? GLAB_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (result.error !== undefined) {
      const hint = isNotLaunchable(result.error)
        ? "。GitLab CLI（https://gitlab.com/gitlab-org/cli）を入れて glab auth login でログインするか、環境変数 OKLOOM_GLAB に glab のパスを指定してください"
        : "";
      throw new GitLabError(
        `glab ${args.join(" ")} を起動できません（${command}）: ${result.error.message}${hint}`,
      );
    }
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  }

  /**
   * プロジェクトの公開の範囲（読むだけ）。組織のダッシュボードの行を送ってよい先かを確かめる（decisions.md「#349」）。
   * 応答に visibility がなければ null
   */
  repositoryVisibility(): "public" | "internal" | "private" | null {
    const { visibility } = this.#object("GET", this.#projectApi());
    return visibility === "public" || visibility === "internal" || visibility === "private"
      ? visibility
      : null;
  }

  /** `glab api` を呼んで JSON を返す。本文があれば JSON にして標準入力で渡す */
  #api(method: "GET" | "POST" | "PUT", path: string, body?: Json): unknown {
    const host = this.#options.host;
    const args = [
      "api",
      ...(host === undefined ? [] : ["--hostname", host]),
      "--method",
      method,
      path,
      ...(body === undefined ? [] : ["--header", "Content-Type: application/json", "--input", "-"]),
    ];
    const result = this.#spawn(args, body === undefined ? "" : JSON.stringify(body));
    const shown = `glab api ${method} ${path}`;
    if (result.status !== 0) {
      throw new GitLabError(
        `${shown} が失敗しました（終了コード ${result.status}）: ${redactBeforeCut(result.stderr.trim() || result.stdout.trim()).slice(0, 500)}`,
      );
    }
    try {
      return result.stdout.trim() === "" ? null : JSON.parse(result.stdout);
    } catch {
      throw new GitLabError(
        `${shown} の出力を JSON として読めません: ${result.stdout.slice(0, 200)}`,
      );
    }
  }

  #object(method: "GET" | "POST" | "PUT", path: string, body?: Json): Json {
    const raw = this.#api(method, path, body);
    if (!isObject(raw))
      throw new GitLabError(`glab api ${method} ${path} の出力がオブジェクトではありません`);
    return raw;
  }

  /** ページを順に読む（pages ページまで）。読み切れたかを complete で返す */
  #pages(path: string, pages: number): { readonly items: unknown[]; readonly complete: boolean } {
    const items: unknown[] = [];
    const join = path.includes("?") ? "&" : "?";
    for (let page = 1; page <= pages; page++) {
      const raw = this.#api("GET", `${path}${join}per_page=${PER_PAGE}&page=${page}`);
      if (!Array.isArray(raw))
        throw new GitLabError(`glab api GET ${path} の出力が配列ではありません`);
      items.push(...raw);
      if (raw.length < PER_PAGE) return { items, complete: true };
    }
    return { items, complete: false };
  }

  /** GraphQL。errors があれば GitLabError */
  #graphql(query: string, variables: Json): Json {
    const raw = this.#object("POST", "graphql", { query, variables });
    if (Array.isArray(raw.errors) && raw.errors.length > 0) {
      const message = raw.errors
        .map((e) => (isObject(e) && typeof e.message === "string" ? e.message : JSON.stringify(e)))
        .join("; ");
      throw new GitLabError(
        `GitLab の GraphQL が失敗しました: ${redactBeforeCut(message).slice(0, 500)}`,
      );
    }
    if (!isObject(raw.data)) throw new GitLabError("GitLab の GraphQL の出力に data がありません");
    return raw.data;
  }

  #projectInfo(): Json {
    if (this.#project === undefined) this.#project = this.#object("GET", this.#projectApi());
    return this.#project;
  }

  // ---- リポジトリ ----

  /** glab でログインしている人のユーザー名（`GET user`） */
  viewer(): string {
    const name = this.#object("GET", "user").username;
    if (typeof name !== "string" || name === "") {
      throw new GitLabError("GitLab の user に username がありません");
    }
    return name;
  }

  /** プロジェクトの画面の URL（web_url） */
  repositoryUrl(): string {
    const url = this.#projectInfo().web_url;
    if (typeof url !== "string" || url === "") {
      throw new GitLabError("GitLab のプロジェクトに web_url がありません");
    }
    return url;
  }

  /**
   * コミットごとの、branch にマージされた MR の番号。マージのコミット・squash のコミット・head は MR の一覧でまとめて引き、
   * 残り（早送りで入った途中のコミットなど）だけをコミットごとに読む（本物の gitlab.com で 1 件に 3 秒ほどかかる）。
   * コミットごとに読むのは MAX_COMMIT_READS 回までで、それより古い残りは結果に入れない
   */
  pullRequestsOfCommits(branch: string, commits: readonly string[]): Map<string, number | null> {
    const listed = new Map<string, number>();
    if (commits.length > 0) {
      const { items } = this.#pages(
        `${this.#projectApi()}/merge_requests?state=merged&target_branch=${encodeURIComponent(branch)}&order_by=updated_at`,
        Math.min(10, Math.ceil(commits.length / PER_PAGE) + 1),
      );
      for (const mr of items) {
        if (!isObject(mr) || !Number.isInteger(mr.iid)) continue;
        for (const sha of [mr.merge_commit_sha, mr.squash_commit_sha, mr.sha]) {
          if (typeof sha === "string") listed.set(sha, mr.iid as number);
        }
      }
    }
    let reads = 0;
    return new Map(
      commits.flatMap((commit) => {
        const known = listed.get(commit);
        if (known !== undefined) return [[commit, known] as const];
        if (!/^[0-9a-f]{40,64}$/.test(commit)) {
          throw new GitLabError("コミットの ID の形が違います");
        }
        if (reads >= MAX_COMMIT_READS) return [];
        reads += 1;
        const { items } = this.#pages(
          `${this.#projectApi()}/repository/commits/${commit}/merge_requests`,
          1,
        );
        const merged = items.find(
          (mr) =>
            isObject(mr) &&
            mr.state === "merged" &&
            mr.target_branch === branch &&
            Number.isInteger(mr.iid),
        ) as { readonly iid: number } | undefined;
        return [[commit, merged?.iid ?? null] as const];
      }),
    );
  }

  defaultBranch(): string {
    const branch = this.#projectInfo().default_branch;
    if (typeof branch !== "string" || branch === "") {
      throw new GitLabError("GitLab のプロジェクトに default_branch がありません");
    }
    return branch;
  }

  /**
   * ユーザーのプロジェクトへの権限。役割（継いだメンバーと招待されたグループを含む `members/all`）を写す。bot・止められた
   * ユーザー・メンバーでない人は none
   */
  permissionOf(login: string): Permission {
    if (!isGitLabUsername(login)) return "none";
    const users = this.#api("GET", `users?username=${encodeURIComponent(login)}`);
    const user = Array.isArray(users)
      ? users.find((u) => isObject(u) && u.username === login)
      : undefined;
    if (!isObject(user) || typeof user.id !== "number") return "none";
    if (user.bot === true || (typeof user.state === "string" && user.state !== "active")) {
      return "none";
    }
    let member: Json;
    try {
      member = this.#object("GET", `${this.#projectApi()}/members/all/${user.id}`);
    } catch (error) {
      if (error instanceof GitLabError && /\b404\b/.test(error.message)) return "none";
      throw error;
    }
    const level = typeof member.access_level === "number" ? member.access_level : 0;
    if (level >= ACCESS_MAINTAINER) return "admin";
    if (level >= ACCESS_DEVELOPER) return "write";
    return level > 0 ? "read" : "none";
  }

  /** いまあるラベル（親のグループのものも入る）。読めなければ標準エラーに知らせて null */
  #existingLabels(): Json[] | null {
    try {
      const path = `${this.#projectApi()}/labels?search=${encodeURIComponent(LABEL_PREFIX)}`;
      return this.#pages(path, LABEL_PAGES).items.filter(isObject);
    } catch (error) {
      if (!(error instanceof GitLabError)) throw error;
      process.stderr.write(labelsUnreadNotice(error));
      return null;
    }
  }

  /**
   * Okloom が使うラベルをそろえる（decisions.md「#399」）。GitLab は名前の大文字と小文字を区別する。親のグループの
   * ラベルは、ほかのプロジェクトと共有していて Issue と MR に付けられるので、「ある」とみなして触らない
   */
  ensureLabels(): void {
    const existing = this.#existingLabels();
    for (const label of OKLOOM_LABELS) {
      const same = (existing ?? []).filter((found) => found.name === label.name);
      const own = same.find((found) => found.is_project_label !== false);
      if (own !== undefined) {
        if (!sameLabelLook(own, label)) this.#updateLabel(label);
      } else if (same.length === 0) {
        this.#createLabel(label);
      }
    }
  }

  #updateLabel(label: LabelDefinition): void {
    this.#api("PUT", `${this.#projectApi()}/labels/${encodeURIComponent(label.name)}`, {
      color: `#${label.color}`,
      description: label.description,
    });
  }

  /** ラベルを作る。もうあれば（一覧を読めなかった・一覧の後にほかの okloom が作った）色と説明を合わせる */
  #createLabel(label: LabelDefinition): void {
    try {
      this.#api("POST", `${this.#projectApi()}/labels`, {
        name: label.name,
        color: `#${label.color}`,
        description: label.description,
      });
    } catch (error) {
      if (!isHttpError(error, 409)) throw error;
      try {
        this.#updateLabel(label);
      } catch (updateError) {
        // もうあるのにプロジェクトのラベルとしては見つからないのは、親のグループのラベル
        if (!isHttpError(updateError, 404)) throw updateError;
      }
    }
  }

  // ---- Issue ----

  listOpenIssues(labels: readonly string[], filter: IssueFilter = {}): Issue[] {
    const labelQuery = labels.length === 0 ? "" : `&labels=${encodeURIComponent(labels.join(","))}`;
    // 担当者で絞る（decisions.md「#334」）。@me は glab でログインしている人（scope=assigned_to_me）
    const assigneeQuery =
      filter.assignee === undefined
        ? ""
        : filter.assignee === "@me"
          ? "&scope=assigned_to_me"
          : `&assignee_username=${encodeURIComponent(filter.assignee)}`;
    const query = `${labelQuery}${assigneeQuery}`;
    const { items } = this.#pages(`${this.#projectApi()}/issues?state=opened${query}`, ISSUE_PAGES);
    return items
      .map((value) => {
        if (!isObject(value) || typeof value.iid !== "number" || typeof value.title !== "string") {
          throw new GitLabError("GitLab の Issue の一覧に、iid・title の足りない要素があります");
        }
        const issueLabels = labelNames(value.labels);
        return {
          number: value.iid,
          title: value.title,
          body: typeof value.description === "string" ? value.description : "",
          url: typeof value.web_url === "string" ? value.web_url : "",
          labels: issueLabels,
        };
      })
      .filter((issue) => labels.every((label) => issue.labels.includes(label)))
      .sort((a, b) => a.number - b.number);
  }

  /** Issue と、そのノート（システムノートとコメント）を GraphQL でまとめて読む */
  #issueNotes(issue: number): IssueNotes {
    const notes: Json[] = [];
    let after: string | null = null;
    let found: Json | null = null;
    for (let page = 0; page < NOTE_PAGES; page++) {
      const data = this.#graphql(NOTES_QUERY, { path: this.#path(), iid: String(issue), after });
      const project = data.project;
      const value = isObject(project) ? project.issue : undefined;
      if (!isObject(value)) throw new GitLabError(`Issue #${issue} を GraphQL で読めません`);
      found = value;
      const connection = isObject(value.notes) ? value.notes : {};
      for (const node of Array.isArray(connection.nodes) ? connection.nodes : []) {
        if (isObject(node)) notes.push(node);
      }
      const info = isObject(connection.pageInfo) ? connection.pageInfo : {};
      if (info.hasNextPage !== true) return { issue: value, notes, complete: true };
      after = typeof info.endCursor === "string" ? info.endCursor : null;
      if (after === null) break;
    }
    if (found === null) throw new GitLabError(`Issue #${issue} を GraphQL で読めません`);
    return { issue: found, notes, complete: false };
  }

  issueContent(issue: number): IssueContent {
    const read = this.#issueNotes(issue);
    const v = read.issue;
    if (
      typeof v.title !== "string" ||
      typeof v.webUrl !== "string" ||
      typeof v.state !== "string"
    ) {
      throw new GitLabError(
        `Issue #${issue} の GraphQL の出力に、title・webUrl・state がありません`,
      );
    }
    const editors = (...actions: string[]): Writer[] =>
      read.notes.flatMap((note) => {
        const meta = isObject(note.systemNoteMetadata) ? note.systemNoteMetadata.action : null;
        if (note.system !== true || !actions.includes(String(meta))) return [];
        return [
          writerOf(note.author, "editor") ?? { login: null, type: "Unknown", role: "editor" },
        ];
      });
    return {
      number: issue,
      title: v.title,
      body: typeof v.description === "string" ? v.description : "",
      url: v.webUrl,
      state: v.state === "opened" ? "OPEN" : "CLOSED",
      author: writerOf(v.author, "author"),
      // タスクのチェックの付け外し（task）も本文を書き換える
      bodyEditors: editors("description", "task"),
      titleEditors: editors("title"),
      complete: read.complete,
      labels: allLabelTitles(v.labels),
    };
  }

  issueComments(issue: number): IssueComments {
    const read = this.#issueNotes(issue);
    const comments: IssueComment[] = read.notes
      .filter((note) => note.system !== true)
      .map((note) => {
        if (
          typeof note.id !== "string" ||
          typeof note.body !== "string" ||
          typeof note.createdAt !== "string"
        ) {
          throw new GitLabError(
            `Issue #${issue} のコメントの GraphQL の出力に、id・body・createdAt がありません`,
          );
        }
        const editor = writerOf(note.lastEditedBy, "editor");
        return {
          id: note.id,
          body: note.body,
          createdAt: note.createdAt,
          author: writerOf(note.author, "author"),
          editors: editor === null ? [] : [editor],
          complete: true,
        };
      });
    return { comments, complete: read.complete };
  }

  labelEvents(issue: number, label: string): LabelEvent[] {
    const { items } = this.#pages(
      `${this.#projectApi()}/issues/${issue}/resource_label_events`,
      EVENT_PAGES,
    );
    return items.flatMap((event) => {
      if (!isObject(event) || event.action !== "add") return [];
      const name = isObject(event.label) ? event.label.name : null;
      if (name !== label || typeof event.created_at !== "string") return [];
      return [{ actor: restWriterOf(event.user, "author"), createdAt: event.created_at }];
    });
  }

  #issue(issue: number): Json {
    return this.#object("GET", `${this.#projectApi()}/issues/${issue}`);
  }

  issueState(issue: number): string {
    const state = this.#issue(issue).state;
    if (typeof state !== "string") throw new GitLabError(`Issue #${issue} の state が読めません`);
    return state === "opened" ? "OPEN" : "CLOSED";
  }

  issueLabels(issue: number): string[] {
    return labelNames(this.#issue(issue).labels);
  }

  editLabels(
    issue: number,
    change: { readonly add?: readonly string[]; readonly remove?: readonly string[] },
  ): void {
    const body: Json = {};
    if (change.add !== undefined && change.add.length > 0) body.add_labels = change.add.join(",");
    if (change.remove !== undefined && change.remove.length > 0) {
      body.remove_labels = change.remove.join(",");
    }
    if (Object.keys(body).length === 0) return;
    this.#api("PUT", `${this.#projectApi()}/issues/${issue}`, body);
  }

  comment(issue: number, body: OutgoingText): void {
    this.#api("POST", `${this.#projectApi()}/issues/${issue}/notes`, { body });
  }

  closeIssue(issue: number): void {
    this.#api("PUT", `${this.#projectApi()}/issues/${issue}`, { state_event: "close" });
  }

  createIssue(issue: NewIssue<OutgoingText>): string {
    const created = this.#object("POST", `${this.#projectApi()}/issues`, {
      title: issue.title,
      description: issue.body,
      ...(issue.labels === undefined || issue.labels.length === 0
        ? {}
        : { labels: issue.labels.join(",") }),
    });
    if (typeof created.web_url !== "string") {
      throw new GitLabError("作った Issue の web_url が読めません");
    }
    return created.web_url;
  }

  // ---- MR（PR） ----

  /** 開いている MR のブランチ名。マージを処理している途中（locked）のものも含める（#467）。フォークのプロジェクトから出した MR は数えない（#441） */
  listOpenPullRequestHeads(): string[] {
    // opened を先に読む。読む間に opened から locked に移ったものも、後の一覧で見つかる
    const items = ["opened", "locked"].flatMap(
      (state) => this.#pages(`${this.#projectApi()}/merge_requests?state=${state}`, MR_PAGES).items,
    );
    return items.flatMap((mr) =>
      isObject(mr) &&
      typeof mr.source_branch === "string" &&
      typeof mr.source_project_id === "number" &&
      mr.source_project_id === mr.target_project_id
        ? [mr.source_branch]
        : [],
    );
  }

  createPullRequest(pr: NewPullRequest<OutgoingText>): string {
    const created = this.#object("POST", `${this.#projectApi()}/merge_requests`, {
      source_branch: pr.head,
      target_branch: pr.base,
      title: pr.title,
      description: pr.body,
      remove_source_branch: false,
      ...(pr.labels === undefined || pr.labels.length === 0 ? {} : { labels: pr.labels.join(",") }),
    });
    if (typeof created.web_url !== "string") {
      throw new GitLabError("作ったマージリクエストの web_url が読めません");
    }
    return created.web_url;
  }

  /** MR の URL から、API のパス（`projects/<パス>/merge_requests/<iid>`） */
  #mergeRequestApi(pr: string): string {
    const ref = mergeRequestRefOf(pr);
    if (ref === null) throw new GitLabError(`マージリクエストの URL として読めません: ${pr}`);
    return `${this.#projectApi(ref.project)}/merge_requests/${ref.iid}`;
  }

  #mergeRequest(pr: string): Json {
    return this.#object("GET", this.#mergeRequestApi(pr));
  }

  viewPullRequest(pr: string): PullRequestView {
    const mr = this.#mergeRequest(pr);
    const state = STATES[String(mr.state)];
    if (state === undefined || typeof mr.sha !== "string" || typeof mr.target_branch !== "string") {
      throw new GitLabError(
        `マージリクエストの出力に、state・sha・target_branch の足りないものがあります（${pr}）`,
      );
    }
    const status = mergeStatusOf(
      typeof mr.detailed_merge_status === "string" ? mr.detailed_merge_status : "",
    );
    const pipeline = isObject(mr.head_pipeline) ? mr.head_pipeline : null;
    const checks: PullRequestCheck[] =
      pipeline !== null && pipeline.sha === mr.sha
        ? [{ name: GITLAB_PIPELINE, bucket: pipelineBucket(String(pipeline.status ?? "")) }]
        : [];
    return {
      state,
      isDraft: mr.draft === true || mr.work_in_progress === true,
      labels: labelNames(mr.labels),
      headRefOid: mr.sha,
      baseRefName: mr.target_branch,
      mergeStateStatus: mr.state === "locked" ? MERGE_IN_PROGRESS : status.mergeStateStatus,
      reviewDecision: status.reviewDecision,
      checks,
      mergeCommit: mergeCommitOf(mr),
    };
  }

  /** マージリクエスト 1 件の読み取りに、パイプラインも承認の状態も入っているので、同じ読み方でよい */
  peekPullRequest(pr: string): PullRequestPeek {
    return this.viewPullRequest(pr);
  }

  pullRequestTimeline(pr: string): PullRequestTimeline {
    const mr = this.#mergeRequest(pr);
    const state = STATES[String(mr.state)];
    const time = (value: unknown): string | null =>
      typeof value === "string" && value !== "" && !Number.isNaN(Date.parse(value)) ? value : null;
    const created = time(mr.created_at);
    if (
      typeof mr.iid !== "number" ||
      typeof mr.web_url !== "string" ||
      state === undefined ||
      created === null
    ) {
      throw new GitLabError(
        `マージリクエストの出力に、iid・web_url・state・created_at の足りないものがあります（${pr}）`,
      );
    }
    const mergedAt = time(mr.merged_at);
    return {
      number: mr.iid,
      url: mr.web_url,
      state,
      createdAt: created,
      mergedAt,
      // GitHub はマージしたときも閉じた時刻を入れる
      closedAt: time(mr.closed_at) ?? mergedAt,
      mergeCommit: mergeCommitOf(mr),
    };
  }

  /** MR の最後の head・マージのコミットと、承認（APPROVED のレビューとして写す） */
  pullRequestReviewed(pr: string): PullRequestReviewed {
    const mr = this.#mergeRequest(pr);
    const state = STATES[String(mr.state)];
    if (
      typeof mr.iid !== "number" ||
      typeof mr.web_url !== "string" ||
      state === undefined ||
      typeof mr.sha !== "string"
    ) {
      throw new GitLabError(
        `マージリクエストの出力に、iid・web_url・state・sha の足りないものがあります（${pr}）`,
      );
    }
    const approvals = this.#object("GET", `${this.#mergeRequestApi(pr)}/approvals`);
    const reviews = (Array.isArray(approvals.approved_by) ? approvals.approved_by : []).map(
      (entry) => {
        const user = isObject(entry) ? entry.user : null;
        return {
          author: isObject(user) && typeof user.username === "string" ? user.username : null,
          state: "APPROVED",
          body: "",
        };
      },
    );
    return {
      number: mr.iid,
      url: mr.web_url,
      state,
      headRefOid: mr.sha,
      mergeCommit: mergeCommitOf(mr),
      reviews,
    };
  }

  pullRequestActivities(
    prUrls: readonly string[],
  ): Map<string, PullRequestActivity[] | ForgeError> {
    const out = new Map<string, PullRequestActivity[] | ForgeError>();
    for (const url of new Set(prUrls)) {
      try {
        out.set(url, this.#activities(url));
      } catch (error) {
        if (!(error instanceof ForgeError)) throw error;
        out.set(url, new GitLabError(`${url} の操作の履歴を読めません: ${error.message}`));
      }
    }
    return out;
  }

  #activities(pr: string): PullRequestActivity[] {
    const api = this.#mergeRequestApi(pr);
    const ref = mergeRequestRefOf(pr);
    const mr = this.#object("GET", api);
    const commit = mergeCommitOf(mr);
    const activities: PullRequestActivity[] = [];
    for (const event of this.#pages(`${api}/resource_state_events`, EVENT_PAGES).items) {
      if (!isObject(event) || typeof event.created_at !== "string") continue;
      const kind =
        event.state === "merged"
          ? "MergedEvent"
          : event.state === "closed"
            ? "ClosedEvent"
            : event.state === "reopened"
              ? "ReopenedEvent"
              : null;
      if (kind === null) continue;
      activities.push({
        id: `state:${String(event.id)}`,
        kind,
        at: event.created_at,
        actor: restWriterOf(event.user, "editor"),
        label: null,
        state: null,
        commit: kind === "MergedEvent" ? commit : null,
      });
    }
    for (const event of this.#pages(`${api}/resource_label_events`, EVENT_PAGES).items) {
      if (!isObject(event) || typeof event.created_at !== "string") continue;
      const name = isObject(event.label) ? event.label.name : null;
      activities.push({
        id: `label:${String(event.id)}`,
        kind: event.action === "remove" ? "UnlabeledEvent" : "LabeledEvent",
        at: event.created_at,
        actor: restWriterOf(event.user, "editor"),
        label: typeof name === "string" ? name : null,
        state: null,
        commit: null,
      });
    }
    // 承認と取り消し（システムノートの approved・unapproved）を、レビューの APPROVED・DISMISSED として写す
    let after: string | null = null;
    for (let page = 0; page < NOTE_PAGES; page++) {
      const data = this.#graphql(MR_NOTES_QUERY, {
        path: ref?.project ?? this.#path(),
        iid: String(ref?.iid ?? 0),
        after,
      });
      const project = data.project;
      const value = isObject(project) ? project.mergeRequest : undefined;
      if (!isObject(value)) throw new GitLabError(`${pr} を GraphQL で読めません`);
      const connection = isObject(value.notes) ? value.notes : {};
      for (const node of Array.isArray(connection.nodes) ? connection.nodes : []) {
        if (!isObject(node) || node.system !== true || typeof node.createdAt !== "string") continue;
        const action = isObject(node.systemNoteMetadata) ? node.systemNoteMetadata.action : null;
        if (action !== "approved" && action !== "unapproved") continue;
        activities.push({
          id: String(node.id),
          kind: "PullRequestReview",
          at: node.createdAt,
          actor: writerOf(node.author, "editor"),
          label: null,
          state: action === "approved" ? "APPROVED" : "DISMISSED",
          commit: null,
        });
      }
      const info = isObject(connection.pageInfo) ? connection.pageInfo : {};
      if (info.hasNextPage !== true) break;
      after = typeof info.endCursor === "string" ? info.endCursor : null;
      if (after === null) break;
    }
    return activities.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  }

  labelFix(target: LabelTarget, change: LabelChange): string | null {
    const ref = "issue" in target ? null : mergeRequestRefOf(target.pullRequest);
    if (!("issue" in target) && ref === null) return null;
    const { host } = this.#options;
    const project = ref?.project ?? this.#options.project;
    return labelFixCommand(
      [
        "glab",
        ...("issue" in target
          ? ["issue", "update", String(target.issue)]
          : ["mr", "update", String(ref?.iid)]),
        ...(project === undefined
          ? []
          : ["-R", host === undefined ? project : `https://${host}/${project}`]),
      ],
      change,
      { add: "--label", remove: "--unlabel" },
    );
  }

  addPullRequestLabels(pr: string, labels: readonly string[]): void {
    this.#api("PUT", this.#mergeRequestApi(pr), { add_labels: labels.join(",") });
  }

  commentPullRequest(pr: string, body: OutgoingText): void {
    this.#api("POST", `${this.#mergeRequestApi(pr)}/notes`, { body });
  }

  /**
   * MR を squash でマージする。sha が判定したコミットでなければ GitLab が断る。squash のコミットとマージのコミットの
   * メッセージは、MR の題名と本文（検証の記録のトレーラーを含む）にする。元のブランチは消さない
   */
  mergePullRequest(pr: string, merge: MergeRequest<OutgoingText>): void {
    const api = this.#mergeRequestApi(pr);
    const mr = this.#object("GET", api);
    const title = typeof mr.title === "string" ? mr.title : "";
    const message = `${title} (!${String(mr.iid ?? "")})\n\n${merge.body}`;
    this.#api("PUT", `${api}/merge`, {
      sha: merge.headCommit,
      squash: true,
      squash_commit_message: message,
      merge_commit_message: message,
      should_remove_source_branch: false,
    });
  }

  // ---- CI ----

  /**
   * ベースブランチの必須チェックに当たるもの。プロジェクトの「パイプラインが成功しないとマージできない」
   * （only_allow_merge_if_pipeline_succeeds）が有効なら、head のコミットのパイプライン
   */
  requiredStatusChecks(_branch: string): string[] {
    const project = this.#object("GET", this.#projectApi());
    this.#project = project;
    return project.only_allow_merge_if_pipeline_succeeds === true ? [GITLAB_PIPELINE] : [];
  }

  /** コミットのパイプライン（`GET projects/:id/pipelines?sha=`） */
  workflowRuns(commit: string): WorkflowRun[] {
    const { items } = this.#pages(
      `${this.#projectApi()}/pipelines?sha=${encodeURIComponent(commit)}`,
      1,
    );
    return items.flatMap((pipeline) => (isObject(pipeline) ? [pipelineRun(pipeline)] : []));
  }
}

/** マージでベースブランチにできたコミット（マージのコミット、なければ squash のコミット） */
function mergeCommitOf(mr: Json): string | null {
  if (typeof mr.merge_commit_sha === "string" && mr.merge_commit_sha !== "") {
    return mr.merge_commit_sha;
  }
  if (typeof mr.squash_commit_sha === "string" && mr.squash_commit_sha !== "") {
    return mr.squash_commit_sha;
  }
  return null;
}
