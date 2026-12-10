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
/** 承認判定（approval.ts）で人に回した PR の印。自動マージしない */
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
    description: "Okloom の承認判定で人に回した PR（自動マージしない）",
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
    // gh は作った PR の URL を最後の行に書く
    const url = stdout.trim().split("\n").at(-1)?.trim() ?? "";
    if (!/^https?:\/\//.test(url)) {
      throw new GitHubError(
        `gh pr create の出力から PR の URL を読めません: ${stdout.slice(0, 200)}`,
      );
    }
    return url;
  }
}

function toIssue(value: unknown): Issue {
  if (typeof value !== "object" || value === null) {
    throw new GitHubError("gh issue list の出力に、オブジェクトでない要素があります");
  }
  const { number, title, body, url, labels } = value as Record<string, unknown>;
  if (typeof number !== "number" || typeof title !== "string" || typeof url !== "string") {
    throw new GitHubError("gh issue list の出力に、number・title・url の足りない要素があります");
  }
  const names = Array.isArray(labels)
    ? labels.flatMap((label: unknown) =>
        typeof label === "object" &&
        label !== null &&
        "name" in label &&
        typeof label.name === "string"
          ? [label.name]
          : [],
      )
    : [];
  return { number, title, body: typeof body === "string" ? body : "", url, labels: names };
}
