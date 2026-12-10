/**
 * GitHub の Issue とラベルの操作。利用者の `gh`（GitHub CLI）を呼ぶ。
 *
 * - 認証は gh に任せる（`gh auth login` 済みであること）。Okloom はトークンを持たない
 * - 起動するコマンドは、環境変数 OKLOOM_GH、なければ `gh`。`.js`・`.ts` などで終わるパスは、
 *   いま動いている Node.js で起動する（テスト用の偽の gh）
 * - 本文は標準入力で渡す（コマンドラインの長さの上限とクォートの違いを避ける）
 */
import { spawnSync } from "node:child_process";

/** 取り込み中の印 */
export const LABEL_IN_PROGRESS = "okloom:in-progress";
/** 人に回した印。Okloom はこのラベルの付いた Issue を拾わない。人が外すと、また拾う */
export const LABEL_NEEDS_HUMAN = "okloom:needs-human";
/**
 * 人に回した PR の印。承認判定（approval.ts）か自動マージ（merge.ts）が付ける。付いた PR は自動マージしない。
 * 合格した後に人が付けると、自動マージを止められる。人に回した PR は人がマージする
 */
export const LABEL_NEEDS_REVIEW = "okloom:needs-review";

/** Okloom が使うラベル。無ければ作る */
export const OKLOOM_LABELS: ReadonlyArray<{
  readonly name: string;
  readonly color: string;
  readonly description: string;
}> = [
  { name: LABEL_IN_PROGRESS, color: "1d76db", description: "Okloom が取り込んで作業中" },
  { name: LABEL_NEEDS_HUMAN, color: "d93f0b", description: "Okloom が人に回した" },
  {
    name: LABEL_NEEDS_REVIEW,
    color: "fbca04",
    description: "Okloom が人に回した PR（自動マージしない。付けると止まる）",
  },
];

export type Issue = {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly url: string;
  readonly labels: readonly string[];
};

export class GitHubError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitHubError";
  }
}

export type GitHubOptions = {
  /** gh を動かすディレクトリ（リポジトリの中）。gh はここの remote から対象のリポジトリを決める */
  readonly cwd: string;
  /** 対象のリポジトリ（`OWNER/REPO`）。省略時は gh が cwd から決める */
  readonly repo?: string | undefined;
  readonly env?: NodeJS.ProcessEnv;
};

const SCRIPT_EXTENSIONS = /\.(?:[cm]?js|[cm]?ts)$/i;
const GH_TIMEOUT_MS = 120_000;
const LIST_LIMIT = 200;
/** 開いている PR を読む上限。これを超えると、PR のある Issue を取り込み直すことがある */
const PR_LIST_LIMIT = 1000;

export class GitHub {
  readonly #options: GitHubOptions;

  constructor(options: GitHubOptions) {
    this.#options = options;
  }

  #gh(args: readonly string[], input?: string): string {
    const env: NodeJS.ProcessEnv = {
      ...(this.#options.env ?? process.env),
      GH_PROMPT_DISABLED: "1",
    };
    const command = env.OKLOOM_GH || "gh";
    const [file, prefix] = SCRIPT_EXTENSIONS.test(command)
      ? [process.execPath, [command]]
      : [command, []];
    const repoArgs = this.#options.repo === undefined ? [] : ["--repo", this.#options.repo];
    const fullArgs = [...prefix, ...args, ...repoArgs];
    const result = spawnSync(file, fullArgs, {
      cwd: this.#options.cwd,
      env,
      encoding: "utf8",
      input: input ?? "",
      timeout: GH_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
    });
    const shown = `gh ${args.join(" ")}`;
    if (result.error !== undefined) {
      const hint =
        "code" in result.error && result.error.code === "ENOENT"
          ? "。GitHub CLI（https://cli.github.com/）を入れて gh auth login でログインするか、環境変数 OKLOOM_GH に gh のパスを指定してください"
          : "";
      throw new GitHubError(
        `${shown} を起動できません（${command}）: ${result.error.message}${hint}`,
      );
    }
    if (result.status !== 0) {
      throw new GitHubError(
        `${shown} が失敗しました（終了コード ${result.status}）: ${result.stderr.trim() || result.stdout.trim()}`,
      );
    }
    return result.stdout;
  }

  /** ラベルがすべて付いた、開いている Issue。番号の小さい順 */
  listOpenIssues(labels: readonly string[]): Issue[] {
    const args = ["issue", "list", "--state", "open", "--limit", String(LIST_LIMIT)];
    for (const label of labels) {
      args.push("--label", label);
    }
    args.push("--json", "number,title,body,url,labels");
    const stdout = this.#gh(args);
    let raw: unknown;
    try {
      raw = JSON.parse(stdout);
    } catch {
      throw new GitHubError(
        `gh issue list の出力を JSON として読めません: ${stdout.slice(0, 200)}`,
      );
    }
    if (!Array.isArray(raw)) {
      throw new GitHubError("gh issue list の出力が配列ではありません");
    }
    return raw.map(toIssue).sort((a, b) => a.number - b.number);
  }

  /** 開いている PR の head のブランチ名 */
  listOpenPullRequestHeads(): string[] {
    const stdout = this.#gh([
      "pr",
      "list",
      "--state",
      "open",
      "--limit",
      String(PR_LIST_LIMIT),
      "--json",
      "headRefName",
    ]);
    let raw: unknown;
    try {
      raw = JSON.parse(stdout);
    } catch {
      throw new GitHubError(`gh pr list の出力を JSON として読めません: ${stdout.slice(0, 200)}`);
    }
    if (!Array.isArray(raw)) {
      throw new GitHubError("gh pr list の出力が配列ではありません");
    }
    return raw.flatMap((pr: unknown) =>
      typeof pr === "object" &&
      pr !== null &&
      "headRefName" in pr &&
      typeof pr.headRefName === "string"
        ? [pr.headRefName]
        : [],
    );
  }

  /** Okloom が使うラベルを作る。あれば色と説明を合わせる */
  ensureLabels(): void {
    for (const label of OKLOOM_LABELS) {
      this.#gh([
        "label",
        "create",
        label.name,
        "--color",
        label.color,
        "--description",
        label.description,
        "--force",
      ]);
    }
  }

  editLabels(
    issue: number,
    change: { readonly add?: readonly string[]; readonly remove?: readonly string[] },
  ): void {
    const args = ["issue", "edit", String(issue)];
    if (change.add !== undefined && change.add.length > 0) {
      args.push("--add-label", change.add.join(","));
    }
    if (change.remove !== undefined && change.remove.length > 0) {
      args.push("--remove-label", change.remove.join(","));
    }
    this.#gh(args);
  }

  comment(issue: number, body: string): void {
    this.#gh(["issue", "comment", String(issue), "--body-file", "-"], body);
  }

  /** Issue のいまのラベル */
  issueLabels(issue: number): string[] {
    const raw = this.#json(["issue", "view", String(issue), "--json", "labels"], "gh issue view");
    return labelNames((raw as Record<string, unknown>).labels);
  }

  /** PR のいまの状態（自動マージの前に読み直す） */
  viewPullRequest(pr: string): PullRequestView {
    const raw = this.#json(
      ["pr", "view", pr, "--json", PULL_REQUEST_VIEW_FIELDS.join(",")],
      "gh pr view",
    ) as Record<string, unknown>;
    const { state, isDraft, headRefOid, mergeStateStatus, reviewDecision } = raw;
    if (
      typeof state !== "string" ||
      typeof headRefOid !== "string" ||
      typeof mergeStateStatus !== "string"
    ) {
      throw new GitHubError(
        "gh pr view の出力に、state・headRefOid・mergeStateStatus の足りないものがあります",
      );
    }
    const mergeCommit = raw.mergeCommit as { oid?: unknown } | null | undefined;
    return {
      state,
      isDraft: isDraft === true,
      labels: labelNames(raw.labels),
      headRefOid,
      mergeStateStatus,
      reviewDecision: typeof reviewDecision === "string" ? reviewDecision : "",
      checks: Array.isArray(raw.statusCheckRollup) ? raw.statusCheckRollup.map(toCheck) : [],
      mergeCommit: typeof mergeCommit?.oid === "string" ? mergeCommit.oid : null,
    };
  }

  addPullRequestLabels(pr: string, labels: readonly string[]): void {
    this.#gh(["pr", "edit", pr, "--add-label", labels.join(",")]);
  }

  commentPullRequest(pr: string, body: string): void {
    this.#gh(["pr", "comment", pr, "--body-file", "-"], body);
  }

  /**
   * PR を squash でマージする。PR の head が headCommit でなければ GitHub が断る（判定していない
   * コミットをマージしない）。`--delete-branch` は手元のブランチまで切り替えるので使わない
   */
  mergePullRequest(
    pr: string,
    merge: { readonly headCommit: string; readonly body: string },
  ): void {
    this.#gh(
      ["pr", "merge", pr, "--squash", "--match-head-commit", merge.headCommit, "--body-file", "-"],
      merge.body,
    );
  }

  /** Issue を作り、URL を返す。ラベルは先に作っておく */
  createIssue(issue: {
    readonly title: string;
    readonly body: string;
    readonly labels?: readonly string[];
  }): string {
    const labelArgs = (issue.labels ?? []).flatMap((label) => ["--label", label]);
    const stdout = this.#gh(
      ["issue", "create", "--title", issue.title, ...labelArgs, "--body-file", "-"],
      issue.body,
    );
    return lastUrl(stdout, "gh issue create");
  }

  #json(args: readonly string[], shown: string): unknown {
    const stdout = this.#gh(args);
    let raw: unknown;
    try {
      raw = JSON.parse(stdout);
    } catch {
      throw new GitHubError(`${shown} の出力を JSON として読めません: ${stdout.slice(0, 200)}`);
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new GitHubError(`${shown} の出力がオブジェクトではありません`);
    }
    return raw;
  }

  /** PR を作り、URL を返す。ブランチ（head）は先に push しておく。ラベルは先に作っておく */
  createPullRequest(pr: {
    readonly base: string;
    readonly head: string;
    readonly title: string;
    readonly body: string;
    readonly labels?: readonly string[];
  }): string {
    const labelArgs = (pr.labels ?? []).flatMap((label) => ["--label", label]);
    const stdout = this.#gh(
      [
        "pr",
        "create",
        "--base",
        pr.base,
        "--head",
        pr.head,
        "--title",
        pr.title,
        ...labelArgs,
        "--body-file",
        "-",
      ],
      pr.body,
    );
    return lastUrl(stdout, "gh pr create");
  }
}

/** gh は作った PR・Issue の URL を最後の行に書く */
function lastUrl(stdout: string, shown: string): string {
  const url = stdout.trim().split("\n").at(-1)?.trim() ?? "";
  if (!/^https?:\/\//.test(url)) {
    throw new GitHubError(`${shown} の出力から URL を読めません: ${stdout.slice(0, 200)}`);
  }
  return url;
}

/** `gh pr view --json` で読む項目 */
const PULL_REQUEST_VIEW_FIELDS = [
  "state",
  "isDraft",
  "labels",
  "headRefOid",
  "mergeStateStatus",
  "reviewDecision",
  "statusCheckRollup",
  "mergeCommit",
] as const;

/** CI のチェック 1 つ。結果は 3 つに分ける */
export type PullRequestCheck = {
  readonly name: string;
  readonly bucket: "pass" | "fail" | "pending";
};

export type PullRequestView = {
  /** OPEN・CLOSED・MERGED */
  readonly state: string;
  readonly isDraft: boolean;
  readonly labels: readonly string[];
  /** GitHub が見ている head のコミット */
  readonly headRefOid: string;
  /** GitHub の mergeStateStatus（CLEAN・BLOCKED・BEHIND・DIRTY・UNSTABLE・HAS_HOOKS・UNKNOWN など） */
  readonly mergeStateStatus: string;
  /** レビューの状態（APPROVED・REVIEW_REQUIRED・CHANGES_REQUESTED、なければ空） */
  readonly reviewDecision: string;
  /** head のコミットに付いたチェック（GitHub Actions の CheckRun と、外部の StatusContext） */
  readonly checks: readonly PullRequestCheck[];
  /** マージ済みなら、ベースブランチにできたコミット */
  readonly mergeCommit: string | null;
};

const PASSED_CONCLUSIONS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

/**
 * statusCheckRollup の 1 件を、合格・不合格・待ちに分ける。CheckRun は status と conclusion、
 * StatusContext は state を見る。終わっていて SUCCESS・NEUTRAL・SKIPPED 以外は不合格にする
 */
function toCheck(value: unknown): PullRequestCheck {
  const v = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  const name = String(v.name ?? v.context ?? "(名前なし)");
  if (v.__typename === "StatusContext") {
    const state = String(v.state ?? "");
    if (state === "SUCCESS") return { name, bucket: "pass" };
    if (state === "PENDING" || state === "EXPECTED") return { name, bucket: "pending" };
    return { name, bucket: "fail" };
  }
  if (v.status !== "COMPLETED") return { name, bucket: "pending" };
  return { name, bucket: PASSED_CONCLUSIONS.has(String(v.conclusion)) ? "pass" : "fail" };
}

function labelNames(labels: unknown): string[] {
  return Array.isArray(labels)
    ? labels.flatMap((label: unknown) =>
        typeof label === "object" &&
        label !== null &&
        "name" in label &&
        typeof label.name === "string"
          ? [label.name]
          : [],
      )
    : [];
}

function toIssue(value: unknown): Issue {
  if (typeof value !== "object" || value === null) {
    throw new GitHubError("gh issue list の出力に、オブジェクトでない要素があります");
  }
  const { number, title, body, url, labels } = value as Record<string, unknown>;
  if (typeof number !== "number" || typeof title !== "string" || typeof url !== "string") {
    throw new GitHubError("gh issue list の出力に、number・title・url の足りない要素があります");
  }
  return {
    number,
    title,
    body: typeof body === "string" ? body : "",
    url,
    labels: labelNames(labels),
  };
}
