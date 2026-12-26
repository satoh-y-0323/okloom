/**
 * Issue と PR の置き場所の口（forge.ts の Forge）の GitHub の実装。利用者の `gh`（GitHub CLI）を呼ぶ。
 * Okloom で `gh` を起動するのはここだけ。
 *
 * - 口の外の GitHub だけの機能（セキュリティアドバイザリー・一時的な非公開フォーク・読むだけの gh に絞る守り）も
 *   ここに置き、`okloom security` の処理（security.ts・security-fix.ts・evidence.ts）だけが直接使う
 *
 * - 認証は gh に任せる（`gh auth login` 済みであること）。Okloom はトークンを持たない
 * - 起動するコマンドは、環境変数 OKLOOM_GH、なければ `gh`。`.js`・`.ts` などで終わるパスは、
 *   いま動いている Node.js で起動する（テスト用の偽の gh）
 * - 本文は標準入力で渡す（コマンドラインの長さの上限とクォートの違いを避ける）
 */

import { spawnSync } from "node:child_process";
import { type CiDefinitions, GITHUB_ACTIONS, type WorkflowRun } from "./ci-expectation.ts";
import {
  type ForgeCi,
  ForgeError,
  type ForgeVulnerabilityAlerts,
  type Issue,
  type IssueFilter,
  type LabelChange,
  type LabelEvent,
  type LabelTarget,
  labelFixCommand,
  labelsUnreadNotice,
  type MergeRequest,
  type NewIssue,
  type NewPullRequest,
  OKLOOM_LABELS,
  type OutgoingText,
  PULL_REQUEST_ACTIVITY_KINDS,
  type PullRequestActivity,
  type PullRequestCheck,
  type PullRequestReviewed,
  type PullRequestTimeline,
  type PullRequestView,
  type RawForge,
  sameLabelLook,
} from "./forge.ts";
import { redactBeforeCut } from "./redact.ts";
import type { IssueComment, IssueComments, IssueContent, Permission, Writer } from "./trust.ts";

/** gh の失敗。口の失敗（ForgeError）を継ぐので、呼ぶ側は ForgeError で受ける */
export class GitHubError extends ForgeError {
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
  /**
   * true なら、読むだけの gh（isReadOnlyGhCall）しか起動しない。ほかを呼ぼうとすると起動せずに GitHubError を投げる。
   * セキュリティ事案の手順の下書き（security.ts）が、公開の場所に何も書かないことを決定論で守る（decisions.md「M6 #205」）
   */
  readonly readOnly?: boolean;
  /**
   * readOnly のときに、読むだけの gh に加えて `gh pr create` だけを許す。repo（`--repo`）が必ず要る。セキュリティ事案の
   * 修正（security-fix.ts）が、アドバイザリーの一時的な非公開フォークの中にだけ PR を作るのに使う（decisions.md「M6 #218」）
   */
  readonly allowPullRequestCreate?: boolean;
  /** gh 1 回の時間の上限（ミリ秒）。省略時は GH_TIMEOUT_MS */
  readonly timeoutMs?: number;
};

/** gh pr create か（readOnly で allowPullRequestCreate のときに許す、ただ 1 つの書き込み） */
export function isPullRequestCreateCall(args: readonly string[]): boolean {
  return args[0] === "pr" && args[1] === "create";
}

/** gh api repos/<o>/<r> で読むリポジトリのうち、使う欄 */
export type RepositoryInfo = {
  readonly fullName: string;
  readonly cloneUrl: string;
  readonly defaultBranch: string;
  readonly private: boolean;
};

/** gh api で書き込みを示す引数（メソッドの指定と、本文の欄） */
const GH_API_WRITE_FLAGS = new Set([
  "-X",
  "--method",
  "-f",
  "-F",
  "--field",
  "--raw-field",
  "--input",
]);

/**
 * gh api の書き込みを示す引数か。`--method=POST` のような長いフラグの `=` の形と、`-XPOST`・`-fkey=val`・`-Fkey=@file` の
 * ような短いフラグに値をくっつけた形も見分ける
 */
function isWriteFlag(arg: string): boolean {
  if (GH_API_WRITE_FLAGS.has(arg.split("=")[0] ?? arg)) return true;
  return !arg.startsWith("--") && /^-[XfF]/.test(arg);
}

/**
 * 読むだけの gh の呼び出しか。許すのは `gh repo view` と、メソッドも本文の欄も渡さない（GET の）`gh api <パス>` だけ。
 * GraphQL は mutation を送れるので、問い合わせでも許さない。`--flag=値` の形の書き込みの引数も見分ける
 */
export function isReadOnlyGhCall(args: readonly string[]): boolean {
  const [group, command, ...rest] = args;
  if (group === "repo" && command === "view") return true;
  if (group !== "api" || command === undefined || command.startsWith("-")) return false;
  if (command === "graphql" || command.startsWith("/graphql")) return false;
  return rest.every((arg) => !isWriteFlag(arg));
}

const SCRIPT_EXTENSIONS = /\.(?:[cm]?js|[cm]?ts)$/i;
const GH_TIMEOUT_MS = 120_000;
/** 1 回の問い合わせで PR を確かめるコミットの数 */
const COMMITS_PER_QUERY = 50;
const LIST_LIMIT = 200;
/** 開いている PR を読む上限。これを超えると、PR のある Issue を取り込み直すことがある */
const PR_LIST_LIMIT = 1000;
/**
 * ラベルの一覧を読む上限。gh label list は既定で 30 件しか返さず、「すべて」の指定がないので、リポジトリのラベルの数が
 * 届かない大きな数を渡す。gh は 100 件ずつ、最後のページまで読んで止まる（この数だけ問い合わせるのではない）
 */
const LABEL_LIST_LIMIT = 1_000_000;

/**
 * コマンドが見つからない・起動できない失敗か。PATH に入れないディレクトリがあると、Linux では見つからない
 * コマンドが ENOENT ではなく EACCES になる。ENOTDIR は PATH の途中がファイルのとき、EPERM は実行できないとき
 */
export function isNotLaunchable(error: Error): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "EACCES" || code === "EPERM" || code === "ENOTDIR";
}

export class GitHub implements RawForge, ForgeCi, ForgeVulnerabilityAlerts {
  readonly kind = "github";
  readonly #options: GitHubOptions;
  /** CI を待つ材料（必須チェックと GitHub Actions のワークフローの実行）は、いつも持つ */
  readonly ci: ForgeCi = this;
  /** 依存の脆弱性の知らせ（Dependabot alerts。decisions.md「#298」）は、いつも持つ */
  readonly vulnerabilityAlerts: ForgeVulnerabilityAlerts = this;
  /** CI の定義は GitHub Actions の .github/workflows を読む */
  readonly definitions: CiDefinitions = GITHUB_ACTIONS;

  constructor(options: GitHubOptions) {
    this.#options = options;
  }

  #nameWithOwner: string | undefined;

  #gh(args: readonly string[], input?: string, withRepo = true): string {
    const result = this.#spawnGh(args, input, withRepo);
    if (result.status !== 0) {
      throw new GitHubError(
        `gh ${args.join(" ")} が失敗しました（終了コード ${result.status}）: ${result.stderr.trim() || result.stdout.trim()}`,
      );
    }
    return result.stdout;
  }

  /** gh を起動する。起動できなければ GitHubError。終了コードは呼ぶ側が見る */
  #spawnGh(
    args: readonly string[],
    input: string | undefined,
    withRepo: boolean,
  ): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
    if (this.#options.readOnly === true && !isReadOnlyGhCall(args)) {
      const forkPullRequest =
        this.#options.allowPullRequestCreate === true &&
        this.#options.repo !== undefined &&
        withRepo &&
        isPullRequestCreateCall(args);
      if (!forkPullRequest) {
        throw new GitHubError(
          `読むだけの gh しか使わない処理で、書き換えうる gh ${args.slice(0, 2).join(" ")} を止めました`,
        );
      }
    }
    const env: NodeJS.ProcessEnv = {
      ...(this.#options.env ?? process.env),
      GH_PROMPT_DISABLED: "1",
    };
    const command = env.OKLOOM_GH || "gh";
    const [file, prefix] = SCRIPT_EXTENSIONS.test(command)
      ? [process.execPath, [command]]
      : [command, []];
    const repoArgs =
      this.#options.repo === undefined || !withRepo ? [] : ["--repo", this.#options.repo];
    const fullArgs = [...prefix, ...args, ...repoArgs];
    const result = spawnSync(file, fullArgs, {
      cwd: this.#options.cwd,
      env,
      encoding: "utf8",
      input: input ?? "",
      timeout: this.#options.timeoutMs ?? GH_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
    });
    const shown = `gh ${args.join(" ")}`;
    if (result.error !== undefined) {
      const hint = isNotLaunchable(result.error)
        ? "。GitHub CLI（https://cli.github.com/）を入れて gh auth login でログインするか、環境変数 OKLOOM_GH に gh のパスを指定してください"
        : "";
      throw new GitHubError(
        `${shown} を起動できません（${command}）: ${result.error.message}${hint}`,
      );
    }
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  }

  /** ラベルがすべて付いた、開いている Issue。番号の小さい順 */
  listOpenIssues(labels: readonly string[], filter: IssueFilter = {}): Issue[] {
    const args = ["issue", "list", "--state", "open", "--limit", String(LIST_LIMIT)];
    for (const label of labels) {
      args.push("--label", label);
    }
    // gh は @me をログインしている人に読み替える
    if (filter.assignee !== undefined) args.push("--assignee", filter.assignee);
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

  /** 対象のリポジトリ（`OWNER/REPO`）。`gh api` は --repo を受け付けないので、パスに書く */
  #repository(): { readonly owner: string; readonly name: string } {
    if (this.#nameWithOwner === undefined) {
      const args = [
        "repo",
        "view",
        ...(this.#options.repo === undefined ? [] : [this.#options.repo]),
      ];
      const raw = this.#jsonOf(
        this.#gh([...args, "--json", "nameWithOwner"], undefined, false),
        "gh repo view",
      );
      const value = (raw as Record<string, unknown>).nameWithOwner;
      if (typeof value !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(value)) {
        throw new GitHubError("gh repo view の出力に nameWithOwner がありません");
      }
      this.#nameWithOwner = value;
    }
    const [owner = "", name = ""] = this.#nameWithOwner.split("/");
    return { owner, name };
  }

  /**
   * リポジトリのセキュリティアドバイザリー 1 件（`gh api repos/<o>/<r>/security-advisories/<GHSA ID>`）。読めるのは
   * リポジトリの管理者とセキュリティ管理者、アドバイザリーの協力者だけ。形は security.ts の parseAdvisory が確かめる
   */
  securityAdvisory(ghsaId: string): unknown {
    const { owner, name } = this.#repository();
    const stdout = this.#gh(
      ["api", `repos/${owner}/${name}/security-advisories/${ghsaId}`],
      undefined,
      false,
    );
    return this.#jsonOf(stdout, "gh api security-advisories");
  }

  /**
   * 開いている Dependabot alerts（`gh api --paginate repos/<o>/<r>/dependabot/alerts?state=open`。1 件 1 行の JSON で
   * 受け取る）。読むには、gh のトークンに公開リポジトリなら public_repo、非公開なら security_events のスコープが要る
   */
  openAlerts(): unknown[] {
    const { owner, name } = this.#repository();
    const stdout = this.#dependabot([
      "api",
      "--paginate",
      `repos/${owner}/${name}/dependabot/alerts?state=open&per_page=100`,
      "--jq",
      ".[]",
    ]);
    return stdout
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => this.#jsonOf(line, "gh api dependabot/alerts"));
  }

  /** Dependabot alert 1 件（`gh api repos/<o>/<r>/dependabot/alerts/<番号>`） */
  alert(number: number): unknown {
    const { owner, name } = this.#repository();
    return this.#jsonOf(
      this.#dependabot(["api", `repos/${owner}/${name}/dependabot/alerts/${number}`]),
      "gh api dependabot/alerts",
    );
  }

  /** Dependabot alerts を読む。読めなければ、要る権限を添えた GitHubError */
  #dependabot(args: readonly string[]): string {
    const result = this.#spawnGh(args, undefined, false);
    if (result.status !== 0) {
      throw new GitHubError(
        `gh ${args.join(" ")} が失敗しました（終了コード ${result.status}）: ${result.stderr.trim() || result.stdout.trim()}。Dependabot alerts を有効にし、gh のトークンに読む権限（非公開のリポジトリなら gh auth refresh -s security_events）があるかを確かめてください`,
      );
    }
    return result.stdout;
  }

  /** ラベルの付いた Issue（開いているものと閉じたもの）。本文で Dependabot alert を見分ける */
  labeledIssues(label: string): { number: number; state: string; body: string }[] {
    const raw = this.#jsonArrayOf(
      this.#gh([
        "issue",
        "list",
        "--state",
        "all",
        "--limit",
        String(PR_LIST_LIMIT),
        "--label",
        label,
        "--json",
        "number,state,body",
      ]),
      "gh issue list",
    );
    return raw.map((item) => {
      const o = item as Record<string, unknown>;
      if (typeof o.number !== "number" || typeof o.state !== "string") {
        throw new GitHubError("gh issue list の出力に number か state がありません");
      }
      return { number: o.number, state: o.state, body: typeof o.body === "string" ? o.body : "" };
    });
  }

  /** 対象のリポジトリの `OWNER/REPO`（`gh repo view --json nameWithOwner`） */
  nameWithOwner(): string {
    const { owner, name } = this.#repository();
    return `${owner}/${name}`;
  }

  /**
   * リポジトリ 1 件（`gh api repos/<OWNER/REPO>`。読むだけ）。セキュリティ事案の修正が、一時的な非公開フォークの
   * clone の URL・既定のブランチ・非公開かを読むのに使う
   */
  repositoryInfo(fullName: string): RepositoryInfo {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(fullName)) {
      throw new GitHubError(`リポジトリの名前が OWNER/REPO の形ではありません: ${fullName}`);
    }
    const raw = this.#jsonOf(
      this.#gh(["api", `repos/${fullName}`], undefined, false),
      "gh api repos",
    ) as Record<string, unknown>;
    const { full_name, clone_url, default_branch } = raw;
    if (
      typeof full_name !== "string" ||
      typeof clone_url !== "string" ||
      typeof default_branch !== "string" ||
      full_name === "" ||
      clone_url === "" ||
      default_branch === ""
    ) {
      throw new GitHubError(
        "gh api repos の出力に full_name・clone_url・default_branch がありません",
      );
    }
    return {
      fullName: full_name,
      cloneUrl: clone_url,
      defaultBranch: default_branch,
      private: raw.private === true,
    };
  }

  /**
   * リポジトリの公開の範囲（`gh api repos/<OWNER/REPO> --hostname <ホスト>`。読むだけ）。組織のダッシュボードの行を
   * 送ってよい先かを確かめる（decisions.md「#349」）。応答に visibility がなければ、private が false のときだけ
   * public とし、ほかは null（internal と見分けられない）
   */
  repositoryVisibility(host: string, fullName: string): "public" | "internal" | "private" | null {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(fullName)) {
      throw new GitHubError(`リポジトリの名前が OWNER/REPO の形ではありません: ${fullName}`);
    }
    const raw = this.#jsonOf(
      this.#gh(["api", `repos/${fullName}`, "--hostname", host], undefined, false),
      "gh api repos",
    ) as Record<string, unknown>;
    const { visibility } = raw;
    if (visibility === "public" || visibility === "internal" || visibility === "private") {
      return visibility;
    }
    return raw.private === false ? "public" : null;
  }

  /** gh でログインしている人のログイン名（`gh api user --jq .login`） */
  viewer(): string {
    const login = this.#gh(["api", "user", "--jq", ".login"], undefined, false).trim();
    if (login === "") throw new GitHubError("gh api user の出力に login がありません");
    return login;
  }

  /** `gh repo view --json <項目>` の値 */
  #repoField(field: string): unknown {
    const args = [
      "repo",
      "view",
      ...(this.#options.repo === undefined ? [] : [this.#options.repo]),
    ];
    const raw = this.#jsonOf(
      this.#gh([...args, "--json", field], undefined, false),
      "gh repo view",
    );
    return (raw as Record<string, unknown>)[field];
  }

  /** リポジトリの画面の URL */
  repositoryUrl(): string {
    const url = this.#repoField("url");
    if (typeof url !== "string" || url === "") {
      throw new GitHubError("gh repo view の出力に url がありません");
    }
    return url;
  }

  /** コミットごとの、branch にマージされた PR の番号（GraphQL の associatedPullRequests。COMMITS_PER_QUERY 件ずつ） */
  pullRequestsOfCommits(branch: string, commits: readonly string[]): Map<string, number | null> {
    const { owner, name } = this.#repository();
    const found = new Map<string, number | null>();
    for (let i = 0; i < commits.length; i += COMMITS_PER_QUERY) {
      const part = commits.slice(i, i + COMMITS_PER_QUERY);
      if (part.some((commit) => !/^[0-9a-f]{40,64}$/.test(commit))) {
        throw new GitHubError("コミットの ID の形が違います");
      }
      const objects = part.map(
        (commit, n) =>
          `c${n}: object(oid: "${commit}") { ... on Commit { associatedPullRequests(first: 20) { nodes { number state baseRefName } } } }`,
      );
      const query = `query CommitPullRequests($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${objects.join(" ")} } }`;
      const stdout = this.#gh(
        ["api", "graphql", "-f", `query=${query}`, "-F", `owner=${owner}`, "-F", `name=${name}`],
        undefined,
        false,
      );
      const raw = this.#jsonOf(stdout, "gh api graphql") as {
        data?: { repository?: Record<string, unknown> | null };
      };
      part.forEach((commit, n) => {
        const object = raw.data?.repository?.[`c${n}`] as
          | { associatedPullRequests?: { nodes?: unknown } }
          | null
          | undefined;
        const nodes = object?.associatedPullRequests?.nodes;
        if (!Array.isArray(nodes)) {
          throw new GitHubError(
            `コミット ${commit.slice(0, 12)} の PR を GitHub で確かめられません`,
          );
        }
        const merged = nodes.find(
          (pr) =>
            pr?.state === "MERGED" && pr.baseRefName === branch && Number.isInteger(pr.number),
        );
        found.set(commit, merged === undefined ? null : merged.number);
      });
    }
    return found;
  }

  /** リポジトリの既定のブランチ（`gh repo view --json defaultBranchRef`） */
  defaultBranch(): string {
    const ref = this.#repoField("defaultBranchRef");
    const name =
      typeof ref === "object" && ref !== null ? (ref as Record<string, unknown>).name : undefined;
    if (typeof name !== "string" || name === "") {
      throw new GitHubError("gh repo view の出力に defaultBranchRef.name がありません");
    }
    return name;
  }

  /**
   * Issue の題名・本文と、その書き手（作った人・本文を書き換えた人・題名を変えた人）を 1 回の
   * GraphQL で読む。入力の安全対策（trust.ts）が、書き手の権限で受け付けるかを決める
   */
  issueContent(issue: number): IssueContent {
    const { owner, name } = this.#repository();
    const stdout = this.#gh(
      [
        "api",
        "graphql",
        "-f",
        `query=${ISSUE_CONTENT_QUERY}`,
        "-F",
        `owner=${owner}`,
        "-F",
        `name=${name}`,
        "-F",
        `number=${issue}`,
      ],
      undefined,
      false,
    );
    return toIssueContent(this.#jsonOf(stdout, "gh api graphql"), issue);
  }

  /**
   * Issue のコメントと、その書き手（書いた人・書き換えた人）を 1 回の GraphQL で読む。障害の Issue の返事待ち
   * （decisions.md「M6 #201」）でだけ使い、受け付けるかは trust.ts の judgeComment が書き手の権限で決める
   */
  issueComments(issue: number): IssueComments {
    const { owner, name } = this.#repository();
    const stdout = this.#gh(
      [
        "api",
        "graphql",
        "-f",
        `query=${ISSUE_COMMENTS_QUERY}`,
        "-F",
        `owner=${owner}`,
        "-F",
        `name=${name}`,
        "-F",
        `number=${issue}`,
      ],
      undefined,
      false,
    );
    return toIssueComments(this.#jsonOf(stdout, "gh api graphql"), issue);
  }

  /**
   * Issue にラベルを付けた出来事（新しいほうから最大 100 件のうち、name のラベルのもの。古い順）。緊急停止の
   * 合図を付けた人と時刻を決める（stop.ts）
   */
  labelEvents(issue: number, label: string): LabelEvent[] {
    const { owner, name } = this.#repository();
    const stdout = this.#gh(
      [
        "api",
        "graphql",
        "-f",
        `query=${LABEL_EVENTS_QUERY}`,
        "-F",
        `owner=${owner}`,
        "-F",
        `name=${name}`,
        "-F",
        `number=${issue}`,
      ],
      undefined,
      false,
    );
    return toLabelEvents(this.#jsonOf(stdout, "gh api graphql"), issue, label);
  }

  /**
   * PR に人や Okloom がした操作（マージ・閉じる・開き直す・ラベルの付け外し・レビュー。PR ごとに新しいほうから最大
   * 100 件を古い順に）。監査ログ（audit.ts。decisions.md「M7 #228」）が人の承認を拾う。レビューの本文は読まない。
   * 監査ログは同期のたびに読み終わっていない PR をすべて読むので、PR の数だけ gh を起動しないよう、
   * `PULL_REQUEST_ACTIVITY_BATCH` 件ずつ別名を付けて 1 つの問い合わせにまとめる。読めない PR（消えた・見えない）が
   * 混ざると、GitHub はほかの PR の答えと一緒にエラーを返し、gh は答えを出して 1 で終わるので、答えのある PR は
   * 読み、読めない PR だけを GitHubError にする
   */
  pullRequestActivities(
    prUrls: readonly string[],
  ): Map<string, PullRequestActivity[] | GitHubError> {
    const out = new Map<string, PullRequestActivity[] | GitHubError>();
    const refs: PullRequestRef[] = [];
    for (const url of new Set(prUrls)) {
      const ref = pullRequestRefOf(url);
      if (ref === null) out.set(url, new GitHubError(`PR の URL として読めません: ${url}`));
      else refs.push(ref);
    }
    for (let i = 0; i < refs.length; i += PULL_REQUEST_ACTIVITY_BATCH) {
      const chunk = refs.slice(i, i + PULL_REQUEST_ACTIVITY_BATCH);
      for (const [url, activity] of this.#readActivities(chunk)) out.set(url, activity);
    }
    return out;
  }

  #readActivities(
    refs: readonly PullRequestRef[],
  ): Map<string, PullRequestActivity[] | GitHubError> {
    const out = new Map<string, PullRequestActivity[] | GitHubError>();
    const result = this.#spawnGh(
      ["api", "graphql", "-f", `query=${pullRequestActivityQuery(refs)}`],
      undefined,
      false,
    );
    let raw: unknown;
    try {
      raw = JSON.parse(result.stdout);
    } catch {
      raw = undefined;
    }
    const body = (typeof raw === "object" && raw !== null ? raw : {}) as {
      data?: unknown;
      errors?: unknown;
    };
    const data =
      typeof body.data === "object" && body.data !== null
        ? (body.data as Record<string, unknown>)
        : null;
    // 答えがなければ（認証・通信・問い合わせの誤り）、組の PR をすべて読めなかったことにする
    if (data === null) {
      const reason = redactBeforeCut(result.stderr.trim() || result.stdout.trim()).slice(0, 500);
      const error = new GitHubError(
        `PR の操作の問い合わせ（gh api graphql、${refs.length} 件）が失敗しました（終了コード ${result.status}）: ${reason}`,
      );
      for (const ref of refs) out.set(ref.url, error);
      return out;
    }
    const errors = Array.isArray(body.errors) ? body.errors : [];
    refs.forEach((ref, index) => {
      const alias = `p${index}`;
      const repository = data[alias];
      const pr =
        typeof repository === "object" && repository !== null
          ? (repository as Record<string, unknown>).pullRequest
          : undefined;
      if (pr === null || pr === undefined) {
        const message = errors
          .map((e) => (typeof e === "object" && e !== null ? (e as Record<string, unknown>) : {}))
          .find((e) => Array.isArray(e.path) && e.path[0] === alias)?.message;
        out.set(
          ref.url,
          new GitHubError(
            `${ref.url} の操作の履歴を GraphQL で読めません${typeof message === "string" ? `: ${message}` : ""}`,
          ),
        );
        return;
      }
      try {
        out.set(ref.url, toPullRequestActivity(pr, ref.url));
      } catch (error) {
        if (!(error instanceof GitHubError)) throw error;
        out.set(ref.url, error);
      }
    });
    return out;
  }

  /**
   * ユーザーのリポジトリへの権限。GitHub は maintain を write、triage を read として返す。
   * 公開リポジトリの collaborator でない人は read、ユーザーがいなければ（404）none
   */
  permissionOf(login: string): Permission {
    const { owner, name } = this.#repository();
    let stdout: string;
    try {
      stdout = this.#gh(
        ["api", `repos/${owner}/${name}/collaborators/${login}/permission`],
        undefined,
        false,
      );
    } catch (error) {
      if (error instanceof GitHubError && /HTTP 404/.test(error.message)) return "none";
      throw error;
    }
    const permission = (this.#jsonOf(stdout, "gh api collaborators") as Record<string, unknown>)
      .permission;
    return permission === "admin" || permission === "write" || permission === "read"
      ? permission
      : "none";
  }

  #jsonOf(stdout: string, shown: string): unknown {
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

  /** 開いている PR の head のブランチ名。同じ名前のブランチを持つフォークから出した PR は数えない（#441） */
  listOpenPullRequestHeads(): string[] {
    const stdout = this.#gh([
      "pr",
      "list",
      "--state",
      "open",
      "--limit",
      String(PR_LIST_LIMIT),
      "--json",
      "headRefName,isCrossRepository",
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
      typeof pr.headRefName === "string" &&
      "isCrossRepository" in pr &&
      pr.isCrossRepository === false
        ? [pr.headRefName]
        : [],
    );
  }

  /**
   * いまあるラベル。鍵は小文字にした名前（GitHub は大文字と小文字だけ違う名前を同じラベルとみなす）。読めなければ
   * 標準エラーに知らせて null
   */
  #existingLabels(): Map<string, Record<string, unknown>> | null {
    try {
      const args = ["label", "list", "--limit", String(LABEL_LIST_LIMIT)];
      args.push("--json", "name,color,description");
      const raw = this.#jsonArrayOf(this.#gh(args), "gh label list");
      return new Map(
        raw.flatMap((label: unknown) =>
          typeof label === "object" &&
          label !== null &&
          "name" in label &&
          typeof label.name === "string"
            ? [[label.name.toLowerCase(), label as Record<string, unknown>] as const]
            : [],
        ),
      );
    } catch (error) {
      if (!(error instanceof GitHubError)) throw error;
      process.stderr.write(labelsUnreadNotice(error));
      return null;
    }
  }

  /**
   * Okloom が使うラベルをそろえる（decisions.md「#399」）。書き込みの --force は、もうあれば色と説明だけを直すので、
   * 一覧の後にほかの okloom が同じラベルを作っていても失敗しない
   */
  ensureLabels(): void {
    const existing = this.#existingLabels();
    for (const label of OKLOOM_LABELS) {
      const found = existing?.get(label.name.toLowerCase());
      if (found !== undefined && sameLabelLook(found, label)) continue;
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

  comment(issue: number, body: OutgoingText): void {
    this.#gh(["issue", "comment", String(issue), "--body-file", "-"], body);
  }

  /** Issue が開いているか（OPEN・CLOSED） */
  issueState(issue: number): string {
    const raw = this.#json(["issue", "view", String(issue), "--json", "state"], "gh issue view");
    const state = (raw as Record<string, unknown>).state;
    if (typeof state !== "string") throw new GitHubError("gh issue view の state が読めません");
    return state;
  }

  /** Issue を「完了」として閉じる */
  closeIssue(issue: number): void {
    this.#gh(["issue", "close", String(issue), "--reason", "completed"]);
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
    const { state, isDraft, headRefOid, baseRefName, mergeStateStatus, reviewDecision } = raw;
    if (
      typeof state !== "string" ||
      typeof headRefOid !== "string" ||
      typeof baseRefName !== "string" ||
      typeof mergeStateStatus !== "string"
    ) {
      throw new GitHubError(
        "gh pr view の出力に、state・headRefOid・baseRefName・mergeStateStatus の足りないものがあります",
      );
    }
    const mergeCommit = raw.mergeCommit as { oid?: unknown } | null | undefined;
    return {
      state,
      isDraft: isDraft === true,
      labels: labelNames(raw.labels),
      headRefOid,
      baseRefName,
      mergeStateStatus,
      reviewDecision: typeof reviewDecision === "string" ? reviewDecision : "",
      checks: Array.isArray(raw.statusCheckRollup) ? raw.statusCheckRollup.map(toCheck) : [],
      mergeCommit: typeof mergeCommit?.oid === "string" ? mergeCommit.oid : null,
    };
  }

  /**
   * ベースブランチの必須チェックの名前（自動マージが CI を待つ材料。ci-expectation.ts）。ブランチ保護
   * （`gh api repos/<o>/<r>/branches/<b>` の protection.required_status_checks）とルールセット
   * （`gh api repos/<o>/<r>/rules/branches/<b>` の required_status_checks）を合わせる。どちらも読み取り権限で読める。
   * 読めなければ GitHubError
   */
  requiredStatusChecks(branch: string): string[] {
    const { owner, name } = this.#repository();
    const path = `repos/${owner}/${name}`;
    const ref = branch.split("/").map(encodeURIComponent).join("/");
    const names: string[] = [];
    const protection = (
      this.#jsonOf(
        this.#gh(["api", `${path}/branches/${ref}`], undefined, false),
        "gh api branches",
      ) as {
        protection?: { required_status_checks?: { contexts?: unknown; checks?: unknown } };
      }
    ).protection?.required_status_checks;
    if (Array.isArray(protection?.contexts)) {
      names.push(...protection.contexts.filter((c): c is string => typeof c === "string"));
    }
    if (Array.isArray(protection?.checks)) {
      for (const check of protection.checks as Array<{ context?: unknown }>) {
        if (typeof check?.context === "string") names.push(check.context);
      }
    }
    const rules = this.#jsonArrayOf(
      this.#gh(["api", `${path}/rules/branches/${ref}?per_page=100`], undefined, false),
      "gh api rules/branches",
    );
    for (const rule of rules as Array<Record<string, unknown>>) {
      if (rule?.type !== "required_status_checks") continue;
      const checks = (rule.parameters as { required_status_checks?: unknown } | undefined)
        ?.required_status_checks;
      if (!Array.isArray(checks)) continue;
      for (const check of checks as Array<{ context?: unknown }>) {
        if (typeof check?.context === "string") names.push(check.context);
      }
    }
    return [...new Set(names)];
  }

  /** コミットに付いた GitHub Actions のワークフローの実行（`gh run list --commit`。自動マージが CI を待つ） */
  workflowRuns(commit: string): WorkflowRun[] {
    const raw = this.#jsonArrayOf(
      this.#gh([
        "run",
        "list",
        "--commit",
        commit,
        "--limit",
        String(LIST_LIMIT),
        "--json",
        "workflowName,event,status,conclusion",
      ]),
      "gh run list",
    );
    return raw.map((value: unknown) => {
      const v = (typeof value === "object" && value !== null ? value : {}) as Record<
        string,
        unknown
      >;
      return {
        workflowName: String(v.workflowName ?? ""),
        event: String(v.event ?? ""),
        status: String(v.status ?? ""),
        conclusion: String(v.conclusion ?? ""),
      };
    });
  }

  /** PR を作った時刻とマージ・閉じた時刻（指標。metrics.ts） */
  pullRequestTimeline(pr: string): PullRequestTimeline {
    const raw = this.#json(
      ["pr", "view", pr, "--json", "number,url,state,createdAt,mergedAt,closedAt,mergeCommit"],
      "gh pr view",
    ) as Record<string, unknown>;
    const { number, url, state, createdAt, mergedAt, closedAt } = raw;
    const time = (value: unknown): string | null =>
      typeof value === "string" && value !== "" && !Number.isNaN(Date.parse(value)) ? value : null;
    const created = time(createdAt);
    if (
      typeof number !== "number" ||
      typeof url !== "string" ||
      (state !== "OPEN" && state !== "CLOSED" && state !== "MERGED") ||
      created === null
    ) {
      throw new GitHubError(
        `gh pr view の出力に、number・url・state・createdAt の足りないものがあります（${pr}）`,
      );
    }
    const mergeCommit = raw.mergeCommit as { oid?: unknown } | null | undefined;
    return {
      number,
      url,
      state,
      createdAt: created,
      mergedAt: time(mergedAt),
      closedAt: time(closedAt),
      mergeCommit: typeof mergeCommit?.oid === "string" ? mergeCommit.oid : null,
    };
  }

  /**
   * PR の最後の head とマージのコミットとレビュー（見落としの候補。misses.ts）。レビューの書き手は
   * ログイン名のまま返す（信頼してよいかは呼ぶ側が権限で決める）
   */
  pullRequestReviewed(pr: string): PullRequestReviewed {
    const raw = this.#json(
      ["pr", "view", pr, "--json", "number,url,state,headRefOid,mergeCommit,reviews"],
      "gh pr view",
    ) as Record<string, unknown>;
    const { number, url, state, headRefOid } = raw;
    if (
      typeof number !== "number" ||
      typeof url !== "string" ||
      (state !== "OPEN" && state !== "CLOSED" && state !== "MERGED") ||
      typeof headRefOid !== "string"
    ) {
      throw new GitHubError(
        `gh pr view の出力に、number・url・state・headRefOid の足りないものがあります（${pr}）`,
      );
    }
    const mergeCommit = raw.mergeCommit as { oid?: unknown } | null | undefined;
    const reviews = (Array.isArray(raw.reviews) ? raw.reviews : []).map((value) => {
      const v = (typeof value === "object" && value !== null ? value : {}) as Record<
        string,
        unknown
      >;
      const author = v.author as { login?: unknown } | null | undefined;
      return {
        author: typeof author?.login === "string" ? author.login : null,
        state: typeof v.state === "string" ? v.state : "",
        body: typeof v.body === "string" ? v.body : "",
      };
    });
    return {
      number,
      url,
      state,
      headRefOid,
      mergeCommit: typeof mergeCommit?.oid === "string" ? mergeCommit.oid : null,
      reviews,
    };
  }

  labelFix(target: LabelTarget, change: LabelChange): string | null {
    const { repo } = this.#options;
    return labelFixCommand(
      [
        "gh",
        ...("issue" in target
          ? ["issue", "edit", String(target.issue)]
          : ["pr", "edit", target.pullRequest]),
        ...(repo === undefined ? [] : ["--repo", repo]),
      ],
      change,
      { add: "--add-label", remove: "--remove-label" },
    );
  }

  addPullRequestLabels(pr: string, labels: readonly string[]): void {
    this.#gh(["pr", "edit", pr, "--add-label", labels.join(",")]);
  }

  commentPullRequest(pr: string, body: OutgoingText): void {
    this.#gh(["pr", "comment", pr, "--body-file", "-"], body);
  }

  /**
   * PR を squash でマージする。PR の head が headCommit でなければ GitHub が断る（判定していない
   * コミットをマージしない）。`--delete-branch` は手元のブランチまで切り替えるので使わない
   */
  mergePullRequest(pr: string, merge: MergeRequest<OutgoingText>): void {
    this.#gh(
      ["pr", "merge", pr, "--squash", "--match-head-commit", merge.headCommit, "--body-file", "-"],
      merge.body,
    );
  }

  /** Issue を作り、URL を返す。ラベルは先に作っておく */
  createIssue(issue: NewIssue<OutgoingText>): string {
    const labelArgs = (issue.labels ?? []).flatMap((label) => ["--label", label]);
    const stdout = this.#gh(
      ["issue", "create", "--title", issue.title, ...labelArgs, "--body-file", "-"],
      issue.body,
    );
    return lastUrl(stdout, "gh issue create");
  }

  #json(args: readonly string[], shown: string): unknown {
    return this.#jsonOf(this.#gh(args), shown);
  }

  /** JSON の配列の出力（gh run list・gh api rules/branches）を読む */
  #jsonArrayOf(stdout: string, shown: string): unknown[] {
    let raw: unknown;
    try {
      raw = JSON.parse(stdout);
    } catch {
      throw new GitHubError(`${shown} の出力を JSON として読めません: ${stdout.slice(0, 200)}`);
    }
    if (!Array.isArray(raw)) throw new GitHubError(`${shown} の出力が配列ではありません`);
    return raw;
  }

  /** PR を作り、URL を返す。ブランチ（head）は先に push しておく。ラベルは先に作っておく */
  createPullRequest(pr: NewPullRequest<OutgoingText>): string {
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
  "baseRefName",
  "mergeStateStatus",
  "reviewDecision",
  "statusCheckRollup",
  "mergeCommit",
] as const;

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

/** 書き換えの履歴を読む上限。超えたら読み切れないとして、Issue を受け付けない */
const HISTORY_LIMIT = 100;

/** Issue と一緒に読むラベルの上限（GitHub の Issue に付けられる数の上限） */
const ISSUE_LABEL_LIMIT = 100;

const ISSUE_CONTENT_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      number title body url state
      labels(first: ${ISSUE_LABEL_LIMIT}) { totalCount nodes { name } }
      author { __typename login }
      userContentEdits(first: ${HISTORY_LIMIT}) { totalCount nodes { editor { __typename login } } }
      timelineItems(itemTypes: [RENAMED_TITLE_EVENT], first: ${HISTORY_LIMIT}) {
        totalCount nodes { ... on RenamedTitleEvent { actor { __typename login } } }
      }
    }
  }
}`;

/** ラベルを付けた出来事を読む上限（新しいほうから） */
const LABEL_EVENT_LIMIT = 100;

const LABEL_EVENTS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      timelineItems(itemTypes: [LABELED_EVENT], last: ${LABEL_EVENT_LIMIT}) {
        nodes { ... on LabeledEvent { createdAt label { name } actor { __typename login } } }
      }
    }
  }
}`;

function toLabelEvents(raw: unknown, number: number, label: string): LabelEvent[] {
  const data = (raw as { data?: { repository?: { issue?: unknown } } }).data;
  const issue = data?.repository?.issue;
  if (typeof issue !== "object" || issue === null) {
    throw new GitHubError(`Issue #${number} のラベルの履歴を GraphQL で読めません`);
  }
  const timeline = (issue as Record<string, unknown>).timelineItems;
  const nodes =
    typeof timeline === "object" && timeline !== null
      ? (timeline as Record<string, unknown>).nodes
      : undefined;
  if (!Array.isArray(nodes)) {
    throw new GitHubError(`Issue #${number} のラベルの履歴の GraphQL の出力に nodes がありません`);
  }
  return nodes.flatMap((node: unknown) => {
    const v = (typeof node === "object" && node !== null ? node : {}) as Record<string, unknown>;
    const labelName = (v.label as Record<string, unknown> | null | undefined)?.name;
    if (labelName !== label || typeof v.createdAt !== "string") return [];
    return [
      {
        actor: v.actor === null || v.actor === undefined ? null : toWriter(v.actor, "author"),
        createdAt: v.createdAt,
      },
    ];
  });
}

/** PR の操作を読む上限（新しいほうから） */
const PULL_REQUEST_ACTIVITY_LIMIT = 100;

/** 1 つの問い合わせにまとめる PR の数 */
const PULL_REQUEST_ACTIVITY_BATCH = 20;

/** PR の URL を分けたもの */
type PullRequestRef = {
  readonly url: string;
  readonly owner: string;
  readonly name: string;
  readonly number: number;
};

function pullRequestRefOf(url: string): PullRequestRef | null {
  // 問い合わせの文に埋め込むので、GitHub の名前に使える文字だけを受け付ける
  const ref = /^https:\/\/[^/]+\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)\/?$/.exec(url);
  if (ref === null) return null;
  const [, owner = "", name = "", number = ""] = ref;
  return { url, owner, name, number: Number(number) };
}

/** PR ごとに別名（p0・p1…）を付けて、1 つの問い合わせにまとめる */
function pullRequestActivityQuery(refs: readonly PullRequestRef[]): string {
  const parts = refs.map(
    (ref, index) =>
      `  p${index}: repository(owner: ${JSON.stringify(ref.owner)}, name: ${JSON.stringify(ref.name)}) { pullRequest(number: ${ref.number}) { ...PullRequestActivityItems } }`,
  );
  return `query PullRequestActivity {
${parts.join("\n")}
}
fragment PullRequestActivityItems on PullRequest {
  timelineItems(last: ${PULL_REQUEST_ACTIVITY_LIMIT}, itemTypes: [MERGED_EVENT, CLOSED_EVENT, REOPENED_EVENT, LABELED_EVENT, UNLABELED_EVENT, PULL_REQUEST_REVIEW]) {
    nodes {
      __typename
      ... on MergedEvent { id createdAt actor { __typename login } commit { oid } }
      ... on ClosedEvent { id createdAt actor { __typename login } }
      ... on ReopenedEvent { id createdAt actor { __typename login } }
      ... on LabeledEvent { id createdAt actor { __typename login } label { name } }
      ... on UnlabeledEvent { id createdAt actor { __typename login } label { name } }
      ... on PullRequestReview { id submittedAt state author { __typename login } }
    }
  }
}`;
}

function toPullRequestActivity(pr: unknown, prUrl: string): PullRequestActivity[] {
  if (typeof pr !== "object" || pr === null) {
    throw new GitHubError(`${prUrl} の操作の履歴を GraphQL で読めません`);
  }
  const timeline = (pr as Record<string, unknown>).timelineItems;
  const nodes =
    typeof timeline === "object" && timeline !== null
      ? (timeline as Record<string, unknown>).nodes
      : undefined;
  if (!Array.isArray(nodes)) {
    throw new GitHubError(`${prUrl} の操作の履歴の GraphQL の出力に nodes がありません`);
  }
  return nodes.flatMap((node: unknown): PullRequestActivity[] => {
    const v = (typeof node === "object" && node !== null ? node : {}) as Record<string, unknown>;
    const kind = PULL_REQUEST_ACTIVITY_KINDS.find((k) => k === v.__typename);
    const at = kind === "PullRequestReview" ? v.submittedAt : v.createdAt;
    if (kind === undefined || typeof v.id !== "string" || typeof at !== "string") return [];
    const who = kind === "PullRequestReview" ? v.author : v.actor;
    const labelName = (v.label as Record<string, unknown> | null | undefined)?.name;
    const oid = (v.commit as Record<string, unknown> | null | undefined)?.oid;
    return [
      {
        id: v.id,
        kind,
        at,
        actor: who === null || who === undefined ? null : toWriter(who, "editor"),
        label: typeof labelName === "string" ? labelName : null,
        state: typeof v.state === "string" ? v.state : null,
        commit: typeof oid === "string" ? oid : null,
      },
    ];
  });
}

/** コメントを読む上限。超えたら読み切れないとして、返事待ちの Issue を人に回す */
const COMMENT_LIMIT = 100;

const ISSUE_COMMENTS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      comments(first: ${COMMENT_LIMIT}) {
        totalCount
        nodes {
          id body createdAt
          author { __typename login }
          userContentEdits(first: ${HISTORY_LIMIT}) { totalCount nodes { editor { __typename login } } }
        }
      }
    }
  }
}`;

function toWriter(actor: unknown, role: Writer["role"]): Writer {
  if (typeof actor !== "object" || actor === null) return { login: null, type: "Unknown", role };
  const { __typename, login } = actor as Record<string, unknown>;
  return {
    login: typeof login === "string" ? login : null,
    type: typeof __typename === "string" ? __typename : "Unknown",
    role,
  };
}

function connection(value: unknown, field: string): { nodes: unknown[]; complete: boolean } {
  const v = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  const nodes = Array.isArray(v.nodes) ? v.nodes : [];
  const total = typeof v.totalCount === "number" ? v.totalCount : Number.POSITIVE_INFINITY;
  return {
    nodes: nodes.map((node) =>
      typeof node === "object" && node !== null ? (node as Record<string, unknown>)[field] : null,
    ),
    complete: nodes.length >= total,
  };
}

function toIssueContent(raw: unknown, number: number): IssueContent {
  const data = (raw as { data?: { repository?: { issue?: unknown } } }).data;
  const issue = data?.repository?.issue;
  if (typeof issue !== "object" || issue === null) {
    throw new GitHubError(`Issue #${number} を GraphQL で読めません`);
  }
  const v = issue as Record<string, unknown>;
  if (typeof v.title !== "string" || typeof v.url !== "string" || typeof v.state !== "string") {
    throw new GitHubError(`Issue #${number} の GraphQL の出力に、title・url・state がありません`);
  }
  const edits = connection(v.userContentEdits, "editor");
  const renames = connection(v.timelineItems, "actor");
  return {
    number,
    title: v.title,
    body: typeof v.body === "string" ? v.body : "",
    url: v.url,
    state: v.state,
    author: v.author === null || v.author === undefined ? null : toWriter(v.author, "author"),
    bodyEditors: edits.nodes.map((editor) => toWriter(editor, "editor")),
    titleEditors: renames.nodes.map((actor) => toWriter(actor, "editor")),
    complete: edits.complete && renames.complete,
    labels: allLabelNames(v.labels),
  };
}

/** Issue の GraphQL のラベル。すべては読めていなければ null */
function allLabelNames(value: unknown): string[] | null {
  if (typeof value !== "object" || value === null) return null;
  const { totalCount, nodes } = value as Record<string, unknown>;
  const names = labelNames(nodes);
  return names.length === totalCount ? names : null;
}

function toIssueComments(raw: unknown, number: number): IssueComments {
  const data = (raw as { data?: { repository?: { issue?: unknown } } }).data;
  const issue = data?.repository?.issue;
  if (typeof issue !== "object" || issue === null) {
    throw new GitHubError(`Issue #${number} のコメントを GraphQL で読めません`);
  }
  const connectionValue = (issue as Record<string, unknown>).comments;
  const list = (
    typeof connectionValue === "object" && connectionValue !== null ? connectionValue : {}
  ) as Record<string, unknown>;
  const nodes: unknown[] = Array.isArray(list.nodes) ? list.nodes : [];
  const total = typeof list.totalCount === "number" ? list.totalCount : Number.POSITIVE_INFINITY;
  const comments: IssueComment[] = nodes.map((node) => {
    const v = (typeof node === "object" && node !== null ? node : {}) as Record<string, unknown>;
    if (typeof v.id !== "string" || typeof v.body !== "string" || typeof v.createdAt !== "string") {
      throw new GitHubError(
        `Issue #${number} のコメントの GraphQL の出力に、id・body・createdAt がありません`,
      );
    }
    const edits = connection(v.userContentEdits, "editor");
    return {
      id: v.id,
      body: v.body,
      createdAt: v.createdAt,
      author: v.author === null || v.author === undefined ? null : toWriter(v.author, "author"),
      editors: edits.nodes.map((editor) => toWriter(editor, "editor")),
      complete: edits.complete,
    };
  });
  return { comments, complete: nodes.length >= total };
}
