/**
 * Issue と PR の置き場所の口（forge.ts の Forge）の GitHub の実装。利用者の `gh`（GitHub CLI）を呼ぶ。
 * Okloom で `gh` を起動するのはここだけ。
 *
 * - 口の外の GitHub だけの機能（セキュリティアドバイザリー・一時的な非公開フォーク・読むだけの gh に絞る守り）も
 *   ここに置き、`okloom security` の処理（security.ts・security-fix.ts・evidence.ts）だけが直接使う
 *
 * - 呼ぶのは `gh api` の REST だけ（decisions.md「#493」）。Claude の Cloud 環境のように GraphQL を断る場所では、中で GraphQL を
 *   使う `gh issue`・`gh pr`・`gh repo view` が動かないため。例外は、Issue とコメントを書き換えた人の履歴の読み取り
 *   （issueContent・issueComments）だけで、REST には履歴がない。断られても、ほかの窓口で試し直さない
 * - REST の値は、口の共通の言葉（forge.ts）に直して返す。REST にない reviewDecision の組み立ては #reviewDecision
 * - 認証は gh に任せる（`gh auth login` 済みであること）。Okloom はトークンを持たない
 * - 起動するコマンドは、環境変数 OKLOOM_GH、なければ `gh`。`.js`・`.ts` などで終わるパスは、
 *   いま動いている Node.js で起動する（テスト用の偽の gh）
 * - 書き込みの中身は JSON にして標準入力で渡す（コマンドラインの長さの上限とクォートの違いを避ける）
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
  MAX_COMMIT_READS,
  type MergeRequest,
  type NewIssue,
  type NewPullRequest,
  OKLOOM_LABELS,
  type OutgoingText,
  type PullRequestActivity,
  type PullRequestActivityKind,
  type PullRequestCheck,
  type PullRequestPeek,
  type PullRequestReviewed,
  type PullRequestTimeline,
  type PullRequestView,
  type RawForge,
  sameLabelLook,
} from "./forge.ts";
import {
  type GitHubTarget,
  type GitHubTargetOptions,
  gitHubTarget,
  normalizeHost,
  requireNamedEnterpriseHost,
} from "./github-host.ts";
import { redactBeforeCut } from "./redact.ts";
import type { IssueComment, IssueComments, IssueContent, Permission, Writer } from "./trust.ts";

/** gh の失敗。口の失敗（ForgeError）を継ぐので、呼ぶ側は ForgeError で受ける */
export class GitHubError extends ForgeError {
  /** GitHub が返した HTTP の状態コード。gh を起動できない・応答が読めないなどなら null */
  readonly status: number | null;
  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = "GitHubError";
    this.status = status;
  }
}

export type GitHubOptions = {
  /** gh を動かすディレクトリ（リポジトリの中）。repo も GH_REPO もなければ、ここの origin から対象のリポジトリを決める */
  readonly cwd: string;
  /** 対象のリポジトリ（`OWNER/REPO` か `HOST/OWNER/REPO`、`https://HOST/OWNER/REPO`）。省略時は GH_REPO か origin から決める（github-host.ts） */
  readonly repo?: string | undefined;
  readonly env?: NodeJS.ProcessEnv;
  /**
   * true なら、読むだけの gh（isReadOnlyGhCall）しか起動しない。ほかを呼ぼうとすると起動せずに GitHubError を投げる。
   * セキュリティ事案の手順の下書き（security.ts）が、公開の場所に何も書かないことを決定論で守る（decisions.md「M6 #205」）
   */
  readonly readOnly?: boolean;
  /**
   * readOnly のときに、読むだけの gh に加えて、repo のリポジトリに PR を作る呼び出しだけを許す。repo が必ず要る。セキュリティ事案の
   * 修正（security-fix.ts）が、アドバイザリーの一時的な非公開フォークの中にだけ PR を作るのに使う（decisions.md「M6 #218」）
   */
  readonly allowPullRequestCreate?: boolean;
  /** gh 1 回の時間の上限（ミリ秒）。省略時は GH_TIMEOUT_MS */
  readonly timeoutMs?: number;
  /** ssh の別名を本当のホスト名にする（github-host.ts）。省略時は `ssh -G` */
  readonly resolveSsh?: GitHubTargetOptions["resolveSsh"];
};

/** PR を作る gh の呼び出しの引数 */
function createPullRequestArgs(repo: string, host: string): string[] {
  const path = `repos/${repo}/pulls`;
  return ["api", "--method", "POST", path, ...hostArgs(host), "--input", "-"];
}

/** repo に PR を作る呼び出しか（readOnly で allowPullRequestCreate のときに許す、ただ 1 つの書き込み）。引数の並びごと比べる */
export function isPullRequestCreateCall(
  args: readonly string[],
  repo: string,
  host = "github.com",
): boolean {
  const allowed = createPullRequestArgs(repo, host);
  return args.length === allowed.length && allowed.every((arg, i) => args[i] === arg);
}

/** gh api repos/<o>/<r> で読むリポジトリのうち、使う欄 */
export type RepositoryInfo = {
  readonly fullName: string;
  readonly cloneUrl: string;
  readonly defaultBranch: string;
  readonly private: boolean;
};

/** 読むだけの gh に許す REST のパス（利用者と、リポジトリ 1 つの中） */
const READ_PATH = /^(?:user|repos\/[\w.-]+\/[\w.-]+(?:[/?].*)?)$/;
/** 読むだけの gh に許す、値のない引数と、値を取る引数（値は決まったものだけ） */
const READ_FLAGS = new Set(["--include", "--paginate"]);
const READ_FILTERS = new Set([".login", ".[]"]);

/**
 * 読むだけの gh の呼び出しか。許すのは、`gh api <パス>` に、ここに並べた引数だけを付けたもの。知らない引数があれば断る。
 * host は、この処理で決めたホスト（`--hostname` にほかの値を渡せない）
 */
export function isReadOnlyGhCall(args: readonly string[], host = "github.com"): boolean {
  const [group, path = "", ...rest] = args;
  if (group !== "api" || !READ_PATH.test(path)) return false;
  if (path.split(/[/?]/).some((part) => part === "." || part === "..")) return false;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] ?? "";
    if (READ_FLAGS.has(arg)) continue;
    const value = rest[++i] ?? "";
    if (arg === "--hostname" && value === host) continue;
    if (arg === "--jq" && READ_FILTERS.has(value)) continue;
    return false;
  }
  return true;
}

const SCRIPT_EXTENSIONS = /\.(?:[cm]?js|[cm]?ts)$/i;
const GH_TIMEOUT_MS = 120_000;
/** REST の一覧の 1 ページの件数（GitHub の上限） */
const PER_PAGE = 100;
/** 上限の件数を決めない一覧で読むページの数。超えたら、読み残しを見落とさないよう失敗にする */
const MAX_PAGES = 100;
const LIST_LIMIT = 200;
/** 開いている PR を読む上限。これを超えると、PR のある Issue を取り込み直すことがある */
const PR_LIST_LIMIT = 1000;
/** コミットの PR を引くときに、先にまとめて読む PR の一覧の上限 */
const MERGED_LIST_LIMIT = 1000;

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

  #repositoryRaw: Record<string, unknown> | undefined;
  #targetValue: GitHubTarget | undefined;
  /** ワークフローの ID ごとの名前。名前が変わることはまれなので、GitHub を開いている間は覚える */
  readonly #workflowNames = new Map<number, string>();

  /** やりとりするホストとリポジトリ（github-host.ts）。1 回だけ決める */
  #target(): GitHubTarget {
    const { cwd, repo, resolveSsh, env = process.env } = this.#options;
    this.#targetValue ??= asGitHubError(() =>
      gitHubTarget({ cwd, env, repo, ...(resolveSsh === undefined ? {} : { resolveSsh }) }),
    );
    return this.#targetValue;
  }

  #host(): string {
    return this.#target().host;
  }

  /** 同じホストの別のリポジトリを、ホストまで名指しする形（`HOST/OWNER/REPO`）にする */
  onSameHost(fullName: string): string {
    return `${this.#host()}/${fullName}`;
  }

  /** gh を動かし、標準出力を返す。失敗したら、何をしようとしたか（what）を添えた GitHubError */
  #gh(what: string, args: readonly string[], input?: string, hint = ""): string {
    const result = this.#spawnGh(args, input);
    if (result.status !== 0) {
      const shown = shownCall(args);
      const { detail, status } = failureOf(result.stdout, result.stderr);
      throw new GitHubError(
        `${what}（${shown}）が失敗しました（終了コード ${result.status}）: ${detail}${hint}`,
        status,
      );
    }
    return result.stdout;
  }

  /** gh を起動する。起動できなければ GitHubError。終了コードは呼ぶ側が見る */
  #spawnGh(
    args: readonly string[],
    input: string | undefined,
  ): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
    if (this.#options.readOnly === true && !isReadOnlyGhCall(args, this.#host())) {
      const forkPullRequest =
        this.#options.allowPullRequestCreate === true &&
        this.#options.repo !== undefined &&
        isPullRequestCreateCall(args, this.#target().repo, this.#host());
      if (!forkPullRequest) {
        throw new GitHubError(
          `読むだけの gh しか使わない処理で、書き換えうる ${shownCall(args.slice(0, 4))} を止めました`,
        );
      }
    }
    const env: NodeJS.ProcessEnv = {
      ...(this.#options.env ?? process.env),
      GH_PROMPT_DISABLED: "1",
    };
    const target = args[args.indexOf("--hostname") + 1];
    if (args.includes("--hostname") && target !== undefined) {
      asGitHubError(() => requireNamedEnterpriseHost(target, env));
    }
    const command = env.OKLOOM_GH || "gh";
    const [file, prefix] = SCRIPT_EXTENSIONS.test(command)
      ? [process.execPath, [command]]
      : [command, []];
    const result = spawnSync(file, [...prefix, ...args], {
      cwd: this.#options.cwd,
      env,
      encoding: "utf8",
      input: input ?? "",
      timeout: this.#options.timeoutMs ?? GH_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
    });
    const shown = shownCall(args);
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

  /** REST で読む（GET）。答えの JSON を返す */
  #get(what: string, path: string, host = this.#host()): unknown {
    return parseJson(this.#gh(what, ["api", path, ...hostArgs(host)]), what);
  }

  /** REST で書く。中身は JSON にして標準入力で渡す。答えの JSON（なければ null）を返す */
  #send(
    what: string,
    method: "POST" | "PATCH" | "PUT" | "DELETE",
    path: string,
    body?: Readonly<Record<string, unknown>>,
    host = this.#host(),
  ): unknown {
    const args = ["api", "--method", method, path, ...hostArgs(host)];
    const stdout =
      body === undefined
        ? this.#gh(what, args)
        : this.#gh(what, [...args, "--input", "-"], JSON.stringify(body));
    return stdout.trim() === "" ? null : parseJson(stdout, what);
  }

  /** 一覧の 1 ページ。次のページがあるかは Link の見出しで決め、見出しがなくても 1 ページが埋まっていれば続きを読む */
  #page(
    what: string,
    path: string,
    page: number,
    host = this.#host(),
    itemsOf: (body: unknown) => unknown = (body) => body,
  ): { readonly items: unknown[]; readonly body: unknown; readonly more: boolean } {
    const url = `${path}${path.includes("?") ? "&" : "?"}per_page=${PER_PAGE}&page=${page}`;
    const { head, body } = splitHead(this.#gh(what, ["api", url, "--include", ...hostArgs(host)]));
    const parsed = parseJson(body, what);
    const items = itemsOf(parsed);
    if (!Array.isArray(items)) throw new GitHubError(`${what}の応答に一覧がありません`);
    return {
      items,
      body: parsed,
      more: /^link:.*\brel="next"/im.test(head) || items.length >= PER_PAGE,
    };
  }

  /**
   * 一覧を、最後のページか limit 件（keep に合うものの数）まで読む。limit がなければ MAX_PAGES ページまで読み、まだ
   * 続きがあれば失敗にする。itemsOf で一覧を取り出す応答は、応答の total_count より少なければ、読み残しとして失敗にする
   */
  #pages(
    what: string,
    path: string,
    options: {
      readonly limit?: number;
      readonly keep?: (item: unknown) => boolean;
      readonly itemsOf?: (body: unknown) => unknown;
      readonly host?: string | undefined;
    } = {},
  ): unknown[] {
    const { limit, keep = () => true, itemsOf, host } = options;
    const found: unknown[] = [];
    let read = 0;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const { items, body, more } = this.#page(what, path, page, host, itemsOf);
      read += items.length;
      found.push(...items.filter(keep));
      if (limit !== undefined && found.length >= limit) return found.slice(0, limit);
      if (more) continue;
      if (itemsOf !== undefined) {
        const total = record(body).total_count;
        if (typeof total !== "number" || read < total) {
          throw new GitHubError(
            `${what}を読み切れません（${String(total)} 件のうち ${read} 件しか読めませんでした）`,
          );
        }
      }
      return found;
    }
    throw new GitHubError(`${what}を読み切れません（${MAX_PAGES} ページを超えます）`);
  }

  /** ラベルがすべて付いた、開いている Issue。番号の小さい順 */
  listOpenIssues(labels: readonly string[], filter: IssueFilter = {}): Issue[] {
    const { assignee } = filter;
    return this.#issues("Issue の一覧", {
      state: "open",
      labels,
      // REST は @me を知らないので、ログインしている人に直す
      assignee: assignee === "@me" ? this.viewer() : assignee,
      limit: LIST_LIMIT,
    })
      .map(toIssue)
      .sort((a, b) => a.number - b.number);
  }

  /** Issue の一覧（新しい順に limit 件）。REST は PR も Issue として返すので除く */
  #issues(
    what: string,
    query: {
      readonly state: "open" | "all";
      readonly labels: readonly string[];
      readonly assignee?: string | undefined;
      readonly limit: number;
    },
  ): Record<string, unknown>[] {
    const parts = [`state=${query.state}`];
    if (query.labels.length > 0) {
      parts.push(`labels=${query.labels.map(encodeURIComponent).join(",")}`);
    }
    if (query.assignee !== undefined) parts.push(`assignee=${encodeURIComponent(query.assignee)}`);
    const found = this.#pages(what, `${this.#path()}/issues?${parts.join("&")}`, {
      limit: query.limit,
      keep: (item) => record(item).pull_request === undefined,
    }).map(record);
    // ページの間に Issue が増えると、同じものが次のページにもう一度出る
    return [...new Map(found.map((issue) => [issue.number, issue])).values()];
  }

  /**
   * 対象のリポジトリ（REST の答え）。聞いたホストと、応答のリポジトリのホストが同じかを照らし、違えば何も読み書きしない
   */
  #repositoryInfo(): Record<string, unknown> {
    if (this.#repositoryRaw === undefined) {
      const { host, repo } = this.#target();
      const what = "対象のリポジトリの読み取り";
      const hint =
        this.#options.repo === undefined
          ? `（${repo}）。ほかのリポジトリを使うときは、環境変数 GH_REPO に OWNER/REPO の形（GitHub Enterprise なら HOST/OWNER/REPO）で指定してください`
          : "";
      const args = ["api", `repos/${repo}`, ...hostArgs(host)];
      const raw = record(parseJson(this.#gh(what, args, undefined, hint), what));
      const answered = hostOfUrl(raw.html_url);
      if (answered !== host) {
        throw new GitHubError(
          `GitHub のホスト ${host} に聞いたのに、応答のリポジトリのホストは ${answered ?? "不明"} でした。環境変数 GH_HOST で指定してください`,
        );
      }
      this.#repositoryRaw = raw;
    }
    return this.#repositoryRaw;
  }

  #repository(): { readonly owner: string; readonly name: string } {
    const value = this.#repositoryInfo().full_name;
    if (typeof value !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value)) {
      throw new GitHubError("対象のリポジトリの応答に full_name がありません");
    }
    const [owner = "", name = ""] = value.split("/");
    return { owner, name };
  }

  /** 対象のリポジトリの REST のパス */
  #path(): string {
    const { owner, name } = this.#repository();
    return `repos/${owner}/${name}`;
  }

  /**
   * リポジトリのセキュリティアドバイザリー 1 件（`gh api repos/<o>/<r>/security-advisories/<GHSA ID>`）。読めるのは
   * リポジトリの管理者とセキュリティ管理者、アドバイザリーの協力者だけ。形は security.ts の parseAdvisory が確かめる
   */
  securityAdvisory(ghsaId: string): unknown {
    const what = "セキュリティアドバイザリーの読み取り";
    return asObject(this.#get(what, `${this.#path()}/security-advisories/${ghsaId}`), what);
  }

  /**
   * 開いている Dependabot alerts（`gh api --paginate repos/<o>/<r>/dependabot/alerts?state=open`。1 件 1 行の JSON で
   * 受け取る）。読むには、gh のトークンに公開リポジトリなら public_repo、非公開なら security_events のスコープが要る
   */
  openAlerts(): unknown[] {
    const what = "Dependabot alerts の読み取り";
    return this.#dependabot(what, [
      "api",
      "--paginate",
      `${this.#path()}/dependabot/alerts?state=open&per_page=100`,
      "--jq",
      ".[]",
      ...hostArgs(this.#host()),
    ])
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => asObject(parseJson(line, what), what));
  }

  /** Dependabot alert 1 件（`gh api repos/<o>/<r>/dependabot/alerts/<番号>`） */
  alert(number: number): unknown {
    const what = `Dependabot alert ${number} の読み取り`;
    const stdout = this.#dependabot(what, [
      "api",
      `${this.#path()}/dependabot/alerts/${number}`,
      ...hostArgs(this.#host()),
    ]);
    return asObject(parseJson(stdout, what), what);
  }

  /** Dependabot alerts を読む。読めなければ、要る権限を添えた GitHubError */
  #dependabot(what: string, args: readonly string[]): string {
    return this.#gh(
      what,
      args,
      undefined,
      "。Dependabot alerts を有効にし、gh のトークンに読む権限（非公開のリポジトリなら gh auth refresh -s security_events）があるかを確かめてください",
    );
  }

  /** ラベルの付いた Issue（開いているものと閉じたもの）。本文で Dependabot alert を見分ける */
  labeledIssues(label: string): { number: number; state: string; body: string }[] {
    return this.#issues(`ラベル ${label} の Issue の一覧`, {
      state: "all",
      labels: [label],
      limit: PR_LIST_LIMIT,
    }).map((o) => {
      if (typeof o.number !== "number" || typeof o.state !== "string") {
        throw new GitHubError("Issue の一覧の応答に number か state がありません");
      }
      return {
        number: o.number,
        state: o.state.toUpperCase(),
        body: typeof o.body === "string" ? o.body : "",
      };
    });
  }

  /** 対象のリポジトリの `OWNER/REPO` */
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
    const what = `リポジトリ ${fullName} の読み取り`;
    const raw = asObject(this.#get(what, `repos/${fullName}`), what);
    const { full_name, clone_url, default_branch } = raw;
    if (raw.html_url !== undefined && hostOfUrl(raw.html_url) !== this.#host()) {
      throw new GitHubError(`リポジトリ ${fullName} の応答が、ほかのホストのものです`);
    }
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
    const what = `リポジトリ ${fullName} の公開の範囲の読み取り`;
    const raw = asObject(this.#get(what, `repos/${fullName}`, host), what);
    const { visibility } = raw;
    if (visibility === "public" || visibility === "internal" || visibility === "private") {
      return visibility;
    }
    return raw.private === false ? "public" : null;
  }

  /** gh でログインしている人のログイン名（`gh api user --jq .login`） */
  viewer(): string {
    const login = this.#gh("ログインしている人の読み取り", [
      "api",
      "user",
      "--jq",
      ".login",
      ...hostArgs(this.#host()),
    ]).trim();
    if (login === "") throw new GitHubError("gh api user の出力に login がありません");
    return login;
  }

  /** リポジトリの画面の URL */
  repositoryUrl(): string {
    const url = this.#repositoryInfo().html_url;
    if (typeof url !== "string" || url === "") {
      throw new GitHubError("対象のリポジトリの応答に html_url がありません");
    }
    return url;
  }

  /**
   * コミットごとの、branch にマージされた PR の番号。squash とマージのコミットは、閉じた PR の一覧（新しく動いた順）の
   * merge_commit_sha でまとめて引き、残り（マージで入った途中のコミットや直接の push）だけをコミットごとに読む。コミットごとに
   * 読むのは MAX_COMMIT_READS 件までで、それより古い残りは結果に入れない
   */
  pullRequestsOfCommits(branch: string, commits: readonly string[]): Map<string, number | null> {
    if (commits.some((commit) => !/^[0-9a-f]{40,64}$/.test(commit))) {
      throw new GitHubError("コミットの ID の形が違います");
    }
    const found = new Map<string, number | null>();
    if (commits.length === 0) return found;
    const path = this.#path();
    const merged = (items: readonly unknown[]): Record<string, unknown>[] =>
      items
        .map(record)
        .filter(
          (pr) =>
            typeof pr.merged_at === "string" &&
            record(pr.base).ref === branch &&
            Number.isInteger(pr.number),
        );
    const listed = new Map<unknown, number>();
    const closed = this.#pages(
      `${branch} にマージした PR の一覧`,
      `${path}/pulls?state=closed&base=${encodeURIComponent(branch)}&sort=updated&direction=desc`,
      { limit: Math.min(MERGED_LIST_LIMIT, (Math.ceil(commits.length / PER_PAGE) + 1) * PER_PAGE) },
    );
    for (const pr of merged(closed)) listed.set(pr.merge_commit_sha, pr.number as number);
    let reads = 0;
    for (const commit of commits) {
      const known = listed.get(commit);
      if (known === undefined && ++reads > MAX_COMMIT_READS) continue;
      const number =
        known ??
        merged(
          this.#pages(
            `コミット ${commit.slice(0, 12)} の PR の読み取り`,
            `${path}/commits/${commit}/pulls`,
          ),
        )[0]?.number;
      found.set(commit, typeof number === "number" ? number : null);
    }
    return found;
  }

  /** リポジトリの既定のブランチ */
  defaultBranch(): string {
    const name = this.#repositoryInfo().default_branch;
    if (typeof name !== "string" || name === "") {
      throw new GitHubError("対象のリポジトリの応答に default_branch がありません");
    }
    return name;
  }

  /**
   * Issue の題名・本文と、その書き手（作った人・本文を書き換えた人・題名を変えた人）を 1 回の
   * GraphQL で読む。入力の安全対策（trust.ts）が、書き手の権限で受け付けるかを決める
   */
  issueContent(issue: number): IssueContent {
    const what = `Issue #${issue} の本文と書き手の読み取り`;
    return toIssueContent(this.#issueHistory(what, ISSUE_CONTENT_QUERY, issue), issue);
  }

  /**
   * Issue の中身を、書き換えた人の履歴（userContentEdits）と一緒に GraphQL で読む。REST には履歴がない。中身だけを
   * REST で読むと、中身と書き手が別々の時点のものになるので、1 回の問い合わせで読む（decisions.md「#493」）
   */
  #issueHistory(what: string, query: string, issue: number): unknown {
    const { owner, name } = this.#repository();
    const args = ["api", "graphql", "-f", `query=${query}`];
    args.push(
      "-F",
      `owner=${owner}`,
      "-F",
      `name=${name}`,
      "-F",
      `number=${issue}`,
      ...hostArgs(this.#host()),
    );
    return asObject(parseJson(this.#gh(what, args), what), what);
  }

  /**
   * Issue のコメントと、その書き手（書いた人・書き換えた人）を 1 回の GraphQL で読む。障害の Issue の返事待ち
   * （decisions.md「M6 #201」）でだけ使い、受け付けるかは trust.ts の judgeComment が書き手の権限で決める
   */
  issueComments(issue: number): IssueComments {
    const what = `Issue #${issue} のコメントと書き手の読み取り`;
    return toIssueComments(this.#issueHistory(what, ISSUE_COMMENTS_QUERY, issue), issue);
  }

  /** Issue にラベルを付けた出来事（name のラベルのもの。古い順）。緊急停止の合図を付けた人と時刻を決める（stop.ts） */
  labelEvents(issue: number, label: string): LabelEvent[] {
    return this.#pages(
      `Issue #${issue} のラベルの履歴の読み取り`,
      `${this.#path()}/issues/${issue}/timeline`,
    ).flatMap((item) => {
      const v = record(item);
      if (v.event !== "labeled" || record(v.label).name !== label) return [];
      if (typeof v.created_at !== "string") return [];
      return [{ actor: restWriter(v.actor, "author"), createdAt: v.created_at }];
    });
  }

  /**
   * PR に人や Okloom がした操作（マージ・閉じる・開き直す・ラベルの付け外し・レビュー。PR ごとに新しいほうから最大
   * 100 件を古い順に）。監査ログ（audit.ts。decisions.md「M7 #228」）が人の承認を拾う。レビューの本文は返さない。
   * 操作とレビューは timeline の 1 つの一覧にそろっているので、PR 1 件に 1 回（100 件を超えたら次のページ）で読む。
   * 監査ログが渡すのは、まだ終わっていない PR だけ。読めない PR（消えた・見えない）は、その PR だけを GitHubError にする
   */
  pullRequestActivities(
    prUrls: readonly string[],
  ): Map<string, PullRequestActivity[] | GitHubError> {
    const out = new Map<string, PullRequestActivity[] | GitHubError>();
    for (const url of new Set(prUrls)) {
      try {
        const ref = pullRequestRefOf(url);
        const path = `${ref.repo}/issues/${ref.number}/timeline`;
        const items = this.#pages(`PR ${url} の操作の履歴の読み取り`, path, { host: ref.host });
        out.set(url, items.flatMap(toPullRequestActivity).slice(-PULL_REQUEST_ACTIVITY_LIMIT));
      } catch (error) {
        if (!(error instanceof GitHubError)) throw error;
        out.set(url, error);
      }
    }
    return out;
  }

  /**
   * ユーザーのリポジトリへの権限。GitHub は maintain を write、triage を read として返す。
   * 公開リポジトリの collaborator でない人は read、ユーザーがいなければ（404）none
   */
  permissionOf(login: string): Permission {
    return this.#permissionIn(this.#path(), login);
  }

  #permissionIn(repo: string, login: string, host = this.#host()): Permission {
    const what = `${login} の権限の読み取り`;
    let raw: unknown;
    try {
      raw = this.#get(what, `${repo}/collaborators/${login}/permission`, host);
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) return "none";
      throw error;
    }
    const { permission } = asObject(raw, what);
    return permission === "admin" || permission === "write" || permission === "read"
      ? permission
      : "none";
  }

  /**
   * 開いている PR の head のブランチ名（新しい順に PR_LIST_LIMIT 件）。同じ名前のブランチを持つフォークから出した PR は
   * 数えない（#441）。REST のページは番号で進むので、読む間にほかの PR が閉じると、次のページの先頭が前のページに
   * ずれて抜ける。2 ページ以上あれば、後ろのページから読み直したものと合わせる（ずれる先のページを後で読むので抜けない）
   */
  listOpenPullRequestHeads(): string[] {
    const what = "開いている PR の一覧";
    const path = `${this.#path()}/pulls?state=open`;
    const pulls = this.#pages(what, path, { limit: PR_LIST_LIMIT });
    for (let page = Math.ceil(pulls.length / PER_PAGE); page >= 1 && pulls.length > PER_PAGE; ) {
      pulls.push(...this.#page(what, path, page).items);
      page -= 1;
    }
    const heads = pulls.flatMap((item) => {
      const { head, base } = record(item);
      const from = record(record(head).repo).id;
      // フォークが消えていると head の repo は null になる
      if (from === undefined || from !== record(record(base).repo).id) return [];
      const { ref } = record(head);
      return typeof ref === "string" ? [ref] : [];
    });
    return [...new Set(heads)];
  }

  /**
   * いまあるラベル。鍵は小文字にした名前（GitHub は大文字と小文字だけ違う名前を同じラベルとみなす）。読めなければ
   * 標準エラーに知らせて null
   */
  #existingLabels(): Map<string, Record<string, unknown>> | null {
    try {
      const labels = this.#pages("ラベルの一覧", `${this.#path()}/labels`).map(record);
      return new Map(
        labels.flatMap((label) =>
          typeof label.name === "string" ? [[label.name.toLowerCase(), label] as const] : [],
        ),
      );
    } catch (error) {
      if (!(error instanceof GitHubError)) throw error;
      process.stderr.write(labelsUnreadNotice(error));
      return null;
    }
  }

  /**
   * Okloom が使うラベルをそろえる（decisions.md「#399」）。一覧になかったのに、もうあると断られたら（一覧の後にほかの
   * okloom が作った・一覧を読めなかった）、色と説明だけを直す
   */
  ensureLabels(): void {
    const existing = this.#existingLabels();
    const path = `${this.#path()}/labels`;
    for (const { name, color, description } of OKLOOM_LABELS) {
      const found = existing?.get(name.toLowerCase());
      if (found !== undefined && sameLabelLook(found, { name, color, description })) continue;
      const update = (): unknown =>
        this.#send(`ラベル ${name} の書き直し`, "PATCH", `${path}/${encodeURIComponent(name)}`, {
          color,
          description,
        });
      if (found !== undefined) {
        update();
        continue;
      }
      try {
        this.#send(`ラベル ${name} の作成`, "POST", path, { name, color, description });
      } catch (error) {
        if (!(error instanceof GitHubError) || error.status !== 422) throw error;
        if (!/\balready_exists\b/.test(error.message)) throw error;
        update();
      }
    }
  }

  /**
   * ラベルを付けてから外す。外すのは、いま付いているものだけを 1 つずつ。全部を置き換える呼び出しは、その間に人が付けた
   * ラベルを消すので使わない
   */
  editLabels(
    issue: number,
    change: { readonly add?: readonly string[]; readonly remove?: readonly string[] },
  ): void {
    const { add = [], remove = [] } = change;
    const path = `${this.#path()}/issues/${issue}/labels`;
    if (add.length > 0) this.#addLabels(`Issue #${issue}`, path, add);
    if (remove.length === 0) return;
    const attached = new Set(this.issueLabels(issue).map((label) => label.toLowerCase()));
    for (const label of remove) {
      if (!attached.has(label.toLowerCase())) continue;
      const what = `Issue #${issue} のラベル ${label} の取り外し`;
      try {
        this.#send(what, "DELETE", `${path}/${encodeURIComponent(label)}`);
      } catch (error) {
        // 読んだ後にほかの人が外していれば 404 になる。読み直して、もう付いていなければ済んだことにする
        if (!(error instanceof GitHubError) || error.status !== 404) throw error;
        const now = this.issueLabels(issue).map((name) => name.toLowerCase());
        if (now.includes(label.toLowerCase())) throw error;
      }
    }
  }

  #addLabels(target: string, path: string, labels: readonly string[], host = this.#host()): void {
    this.#send(
      `${target} へのラベル ${labels.join("・")} の付け足し`,
      "POST",
      path,
      { labels },
      host,
    );
  }

  comment(issue: number, body: OutgoingText): void {
    const path = `${this.#path()}/issues/${issue}/comments`;
    this.#send(`Issue #${issue} へのコメント`, "POST", path, { body });
  }

  #issue(issue: number): Record<string, unknown> {
    const what = `Issue #${issue} の読み取り`;
    return asObject(this.#get(what, `${this.#path()}/issues/${issue}`), what);
  }

  /** Issue が開いているか（OPEN・CLOSED） */
  issueState(issue: number): string {
    const { state } = this.#issue(issue);
    if (typeof state !== "string") throw new GitHubError(`Issue #${issue} の state が読めません`);
    return state.toUpperCase();
  }

  /** Issue を「完了」として閉じる */
  closeIssue(issue: number): void {
    this.#send(`Issue #${issue} を閉じる操作`, "PATCH", `${this.#path()}/issues/${issue}`, {
      state: "closed",
      state_reason: "completed",
    });
  }

  /** Issue のいまのラベル */
  issueLabels(issue: number): string[] {
    const { labels } = this.#issue(issue);
    if (!Array.isArray(labels)) throw new GitHubError(`Issue #${issue} の labels が読めません`);
    return labelNames(labels);
  }

  /** PR 1 件（REST の答え） */
  #pullRequest(ref: PullRequestRef): Record<string, unknown> {
    const what = `PR ${ref.url} の読み取り`;
    return asObject(this.#get(what, `${ref.repo}/pulls/${ref.number}`, ref.host), what);
  }

  /** PR のいまの状態だけ。チェックもレビューも読まないので、それらを読めない失敗に引きずられない */
  peekPullRequest(pr: string): PullRequestPeek {
    const raw = this.#pullRequest(pullRequestRefOf(pr));
    const { state, headRefOid, mergeCommit } = pullRequestCommon(raw, pr);
    const baseRefName = record(raw.base).ref;
    if (typeof baseRefName !== "string") {
      throw new GitHubError(`PR の応答に base.ref がありません（${pr}）`);
    }
    return {
      state,
      isDraft: raw.draft === true,
      labels: labelNames(raw.labels),
      headRefOid,
      baseRefName,
      mergeStateStatus: mergeStateOf(raw),
      mergeCommit,
    };
  }

  /**
   * PR のいまの状態と、チェックとレビュー（自動マージの前に読み直す）。チェックは、いま読んだ head のコミットに付いたものだけを
   * 読む。開いていない PR では使わないので読まない
   */
  viewPullRequest(pr: string): PullRequestView {
    const ref = pullRequestRefOf(pr);
    const peek = this.peekPullRequest(pr);
    const open = peek.state === "OPEN";
    const checks = open ? this.#checks(ref, peek.headRefOid) : [];
    const blocked = open && peek.mergeStateStatus === "BLOCKED";
    return {
      ...peek,
      reviewDecision: blocked ? this.#reviewDecision(ref, peek.baseRefName, checks) : "",
      checks,
    };
  }

  /** コミットに付いたチェック（GitHub Actions などの check run と、外部の commit status）。読み切れなければ GitHubError */
  #checks(ref: PullRequestRef, commit: string): PullRequestCheck[] {
    const path = `${ref.repo}/commits/${commit}`;
    const { host } = ref;
    const runs = this.#pages(
      `コミット ${commit.slice(0, 12)} のチェックの読み取り`,
      `${path}/check-runs`,
      {
        itemsOf: (body) => record(body).check_runs,
        host,
      },
    );
    const statuses = this.#pages(
      `コミット ${commit.slice(0, 12)} の status の読み取り`,
      `${path}/status`,
      {
        itemsOf: (body) => record(body).statuses,
        host,
      },
    );
    return [...runs.map(runCheck), ...statuses.map(statusCheck)];
  }

  /**
   * マージが止められている（BLOCKED の）PR のレビューの状態。REST に reviewDecision はなく、レビューの保護の設定は管理者しか
   * 読めないので、読める値から組み立てる（decisions.md「#493」）。
   *
   * 1. 書き込み権限のある人の最後の判断に変更の要求があれば CHANGES_REQUESTED
   * 2. 必須チェックに、まだないか通っていないものがあれば、それを待っているとみて空
   * 3. どちらでもなければ（必須チェックを読めないときも）REVIEW_REQUIRED。mergeable_state は遅れて変わることがあるので、
   *    呼ぶ側（merge.ts）が、同じ head で続けてこうなったときだけ人に回す
   */
  #reviewDecision(ref: PullRequestRef, base: string, checks: readonly PullRequestCheck[]): string {
    for (const [login, state] of lastOpinions(this.#reviews(ref))) {
      if (state !== "CHANGES_REQUESTED") continue;
      const permission = this.#permissionIn(ref.repo, login, ref.host);
      if (permission === "admin" || permission === "write") return "CHANGES_REQUESTED";
    }
    let required: readonly string[];
    try {
      required = this.#requiredChecksIn(ref.repo, base, ref.host);
    } catch (error) {
      if (!(error instanceof GitHubError)) throw error;
      required = [];
    }
    const waiting = required.some((name) => {
      const own = checks.filter((check) => check.name === name);
      return own.length === 0 || own.some((check) => check.bucket !== "pass");
    });
    return waiting ? "" : "REVIEW_REQUIRED";
  }

  /** PR のレビュー（古い順） */
  #reviews(ref: PullRequestRef): Record<string, unknown>[] {
    return this.#pages(
      `PR ${ref.url} のレビューの読み取り`,
      `${ref.repo}/pulls/${ref.number}/reviews`,
      {
        host: ref.host,
      },
    ).map(record);
  }

  /**
   * ベースブランチの必須チェックの名前（自動マージが CI を待つ材料。ci-expectation.ts）。ブランチ保護
   * （`gh api repos/<o>/<r>/branches/<b>` の protection.required_status_checks）とルールセット
   * （`gh api repos/<o>/<r>/rules/branches/<b>` の required_status_checks）を合わせる。どちらも読み取り権限で読める。
   * 読めなければ GitHubError
   */
  requiredStatusChecks(branch: string): string[] {
    return this.#requiredChecksIn(this.#path(), branch);
  }

  #requiredChecksIn(repo: string, branch: string, host = this.#host()): string[] {
    const ref = branch.split("/").map(encodeURIComponent).join("/");
    const names: unknown[] = [];
    const contexts = (checks: unknown): unknown[] =>
      Array.isArray(checks) ? checks.map((check) => record(check).context) : [];
    const what = `ブランチ ${branch} の保護の読み取り`;
    const info = asObject(this.#get(what, `${repo}/branches/${ref}`, host), what);
    const protection = record(record(info.protection).required_status_checks);
    if (Array.isArray(protection.contexts)) names.push(...protection.contexts);
    names.push(...contexts(protection.checks));
    const rules = this.#pages(
      `ブランチ ${branch} のルールセットの読み取り`,
      `${repo}/rules/branches/${ref}`,
      { host },
    );
    for (const rule of rules.map(record)) {
      if (rule.type !== "required_status_checks") continue;
      names.push(...contexts(record(rule.parameters).required_status_checks));
    }
    return [...new Set(names.filter((name): name is string => typeof name === "string"))];
  }

  /**
   * コミットに付いた GitHub Actions のワークフローの実行（自動マージが CI を待つ）。実行の name はワークフローの名前と
   * 違うことがある（Dependabot の実行など）ので、workflow_id から名前を読む
   */
  workflowRuns(commit: string): WorkflowRun[] {
    const path = this.#path();
    /** この 1 回で、リポジトリになかったワークフロー。後で現れることがあるので、次に読むときは確かめ直す */
    const missing = new Set<number>();
    return this.#pages(
      `コミット ${commit.slice(0, 12)} のワークフローの実行の読み取り`,
      `${path}/actions/runs?head_sha=${commit}`,
      { limit: LIST_LIMIT, itemsOf: (body) => record(body).workflow_runs },
    ).map((value) => {
      const v = record(value);
      return {
        workflowName:
          typeof v.workflow_id === "number" ? this.#workflowName(path, v.workflow_id, missing) : "",
        event: String(v.event ?? ""),
        status: String(v.status ?? ""),
        conclusion: String(v.conclusion ?? ""),
      };
    });
  }

  /** 名前を読めない（リポジトリにない）ワークフローなら空文字 */
  #workflowName(path: string, id: number, missing: Set<number>): string {
    const known = missing.has(id) ? "" : this.#workflowNames.get(id);
    if (known !== undefined) return known;
    const what = `ワークフロー ${id} の名前の読み取り`;
    let raw: unknown;
    try {
      raw = this.#get(what, `${path}/actions/workflows/${id}`);
    } catch (error) {
      if (!(error instanceof GitHubError) || error.status !== 404) throw error;
      // 組織のルールセットのワークフローはこのリポジトリにない。実行は、終わったかと合否にだけ使う（ci-expectation.ts）
      missing.add(id);
      return "";
    }
    const { name } = asObject(raw, what);
    if (typeof name !== "string") throw new GitHubError(`${what}の応答に name がありません`);
    this.#workflowNames.set(id, name);
    return name;
  }

  /** PR を作った時刻とマージ・閉じた時刻（指標。metrics.ts） */
  pullRequestTimeline(pr: string): PullRequestTimeline {
    const raw = this.#pullRequest(pullRequestRefOf(pr));
    const { number, url, state, mergeCommit } = pullRequestCommon(raw, pr);
    const time = (value: unknown): string | null =>
      typeof value === "string" && value !== "" && !Number.isNaN(Date.parse(value)) ? value : null;
    const createdAt = time(raw.created_at);
    if (createdAt === null) throw new GitHubError(`PR の応答に created_at がありません（${pr}）`);
    return {
      number,
      url,
      state,
      createdAt,
      mergedAt: time(raw.merged_at),
      closedAt: time(raw.closed_at),
      mergeCommit,
    };
  }

  /**
   * PR の最後の head とマージのコミットとレビュー（見落としの候補。misses.ts）。レビューの書き手は
   * ログイン名のまま返す（信頼してよいかは呼ぶ側が権限で決める）。人のアカウントでなければ null
   */
  pullRequestReviewed(pr: string): PullRequestReviewed {
    const ref = pullRequestRefOf(pr);
    const common = pullRequestCommon(this.#pullRequest(ref), pr);
    const reviews = this.#reviews(ref).map((v) => ({
      author: personOf(v.user),
      state: typeof v.state === "string" ? v.state.toUpperCase() : "",
      body: typeof v.body === "string" ? v.body : "",
    }));
    return { ...common, reviews };
  }

  /** 人が手元で直すときのコマンド。人の端末では gh issue・gh pr が使える */
  labelFix(target: LabelTarget, change: LabelChange): string | null {
    let repository: GitHubTarget;
    try {
      repository = this.#target();
    } catch {
      return null;
    }
    const { host, repo } = repository;
    return labelFixCommand(
      [
        "gh",
        ...("issue" in target
          ? ["issue", "edit", String(target.issue)]
          : ["pr", "edit", target.pullRequest]),
        "--repo",
        host === "github.com" ? repo : `${host}/${repo}`,
      ],
      change,
      { add: "--add-label", remove: "--remove-label" },
    );
  }

  addPullRequestLabels(pr: string, labels: readonly string[]): void {
    const ref = pullRequestRefOf(pr);
    this.#addLabels(`PR ${pr}`, `${ref.repo}/issues/${ref.number}/labels`, labels, ref.host);
  }

  commentPullRequest(pr: string, body: OutgoingText): void {
    const ref = pullRequestRefOf(pr);
    const path = `${ref.repo}/issues/${ref.number}/comments`;
    this.#send(`PR ${pr} へのコメント`, "POST", path, { body }, ref.host);
  }

  /**
   * PR を squash でマージする。PR の head が headCommit（sha）でなければ GitHub が断る（HTTP 409。判定していない
   * コミットをマージしない）。題名は渡さず、GitHub の既定（PR の題名と番号など、リポジトリの設定）に任せる
   */
  mergePullRequest(pr: string, merge: MergeRequest<OutgoingText>): void {
    const ref = pullRequestRefOf(pr);
    const body = { sha: merge.headCommit, merge_method: "squash", commit_message: merge.body };
    this.#send(`PR ${pr} のマージ`, "PUT", `${ref.repo}/pulls/${ref.number}/merge`, body, ref.host);
  }

  /** Issue を作り、URL を返す。ラベルは先に作っておく */
  createIssue(issue: NewIssue<OutgoingText>): string {
    const what = "Issue の作成";
    const labels = issue.labels ?? [];
    const made = this.#send(what, "POST", `${this.#path()}/issues`, {
      title: issue.title,
      body: issue.body,
      labels,
    });
    const url = urlOf(made, what);
    // 書き込み権限がないと、GitHub はラベルを黙って落とす
    const attached = labelNames(record(made).labels).map((name) => name.toLowerCase());
    const missing = labels.filter((label) => !attached.includes(label.toLowerCase()));
    if (missing.length > 0) {
      throw new GitHubError(
        `Issue（${url}）は作りましたが、ラベル ${missing.join("・")} が付いていません`,
      );
    }
    return url;
  }

  /** PR を作り、URL を返す。ブランチ（head）は先に push しておく。ラベルは先に作っておく */
  createPullRequest(pr: NewPullRequest<OutgoingText>): string {
    const what = `PR の作成（${pr.head} → ${pr.base}）`;
    const body = { title: pr.title, head: pr.head, base: pr.base, body: pr.body };
    // repo を名指ししていても、先にリポジトリを読んでホストを照らす
    const fullName = this.nameWithOwner();
    const args = createPullRequestArgs(
      this.#options.repo === undefined ? fullName : this.#target().repo,
      this.#host(),
    );
    const url = urlOf(parseJson(this.#gh(what, args, JSON.stringify(body)), what), what);
    const labels = pr.labels ?? [];
    if (labels.length > 0) this.addPullRequestLabels(url, labels);
    return url;
  }
}

/** github-host.ts の失敗を、gh の失敗と同じ型にする */
function asGitHubError<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    throw error instanceof ForgeError ? new GitHubError(error.message) : error;
  }
}

/** オブジェクトならそのまま、ほかは空のオブジェクト */
function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asObject(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new GitHubError(`${what}の応答がオブジェクトではありません`);
  }
  return value as Record<string, unknown>;
}

function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new GitHubError(`${what}の応答を JSON として読めません: ${shownText(text, 200)}`);
  }
}

/** `gh api --include` の出力を、応答の見出しと本体に分ける。見出しがなければ、全体が本体 */
function splitHead(stdout: string): { readonly head: string; readonly body: string } {
  const end = stdout.startsWith("HTTP/") ? /\r?\n\r?\n/.exec(stdout) : null;
  if (end === null) return { head: "", body: stdout };
  return { head: stdout.slice(0, end.index), body: stdout.slice(end.index + end[0].length) };
}

/** 失敗の文に出す GitHub の応答。秘密を伏せてから切る */
function shownText(text: string, limit: number): string {
  const safe = redactBeforeCut(text);
  return safe.length <= limit ? safe : `${safe.slice(0, limit)}…`;
}

/** 失敗の文に出す応答の長さの上限（文字） */
const DETAIL_LIMIT = 1000;

/** 失敗の文に出す呼び出し。GraphQL の長い問い合わせは省く */
function shownCall(args: readonly string[]): string {
  return `gh ${args.map((arg) => (arg.startsWith("query=") ? "query=…" : arg)).join(" ")}`;
}

/** 送る先をいつも名指しする */
function hostArgs(host: string): string[] {
  return ["--hostname", host];
}

/** URL のホスト（ポートなし）。読めなければ null */
function hostOfUrl(url: unknown): string | null {
  const host = typeof url === "string" ? /^https?:\/\/([^/]+)/i.exec(url)?.[1] : undefined;
  return host === undefined ? null : normalizeHost(host);
}

/**
 * gh の失敗の中身と HTTP の状態コード。gh は応答の errors のうち message のないものを表示しないので、足す。回数の上限は
 * 権限がないときと同じ 403 で返ることがあるので、見分けられるように書く
 */
function failureOf(
  stdout: string,
  stderr: string,
): { readonly detail: string; readonly status: number | null } {
  const { body } = splitHead(stdout);
  let errors: unknown;
  try {
    errors = record(JSON.parse(body)).errors;
  } catch {
    errors = undefined;
  }
  const silent = (Array.isArray(errors) ? errors : []).filter(
    (error) => typeof error !== "string" && typeof record(error).message !== "string",
  );
  const text = stderr.trim() || body.trim();
  const status = /\(HTTP (\d{3})\)/.exec(stderr)?.[1];
  const limited = /rate limit/i.test(text) || status === "429";
  return {
    detail: [
      shownText(
        [text, ...(silent.length > 0 ? [JSON.stringify(silent)] : [])].join(" "),
        DETAIL_LIMIT,
      ),
      ...(limited
        ? [
            "。GitHub の API を呼べる回数の上限に当たりました（権限の問題ではありません）。時間をおいてやり直してください",
          ]
        : []),
    ].join(""),
    status: status === undefined ? null : Number(status),
  };
}

/** 作った PR・Issue の画面の URL */
function urlOf(made: unknown, what: string): string {
  const url = record(made).html_url;
  if (typeof url !== "string" || !/^https?:\/\//.test(url)) {
    throw new GitHubError(`${what}の応答から URL を読めません`);
  }
  return url;
}

/**
 * REST の人（user・actor）を、GraphQL の Actor と同じ言葉に直す。REST は bot の名前に `[bot]` を付け、消えた人を
 * `ghost` にする。GraphQL では、bot の名前に何も付かず、消えた人は null になる
 */
function restWriter(user: unknown, role: Writer["role"]): Writer | null {
  const { login, type } = record(user);
  if (typeof login !== "string" || login === "ghost") return null;
  const kind = typeof type === "string" ? type : "Unknown";
  return { login: kind === "Bot" ? login.replace(/\[bot\]$/, "") : login, type: kind, role };
}

/** 人のアカウントのログイン名。bot や消えた人は null */
function personOf(user: unknown): string | null {
  const writer = restWriter(user, "editor");
  return writer?.type === "User" ? writer.login : null;
}

/** PR の、どの読み方でも要る項目。REST の state は open・closed だけなので、merged_at でマージしたかを決める */
function pullRequestCommon(
  raw: Record<string, unknown>,
  pr: string,
): Omit<PullRequestReviewed, "reviews"> {
  const { number, html_url, state, merge_commit_sha } = raw;
  const headRefOid = record(raw.head).sha;
  if (
    typeof number !== "number" ||
    typeof html_url !== "string" ||
    (state !== "open" && state !== "closed") ||
    typeof headRefOid !== "string"
  ) {
    throw new GitHubError(
      `PR の応答に、number・html_url・state・head.sha の足りないものがあります（${pr}）`,
    );
  }
  const merged = typeof raw.merged_at === "string";
  return {
    number,
    url: html_url,
    state: merged ? "MERGED" : state === "open" ? "OPEN" : "CLOSED",
    headRefOid,
    // マージする前の merge_commit_sha は、GitHub が試しにマージしたコミット
    mergeCommit: merged && typeof merge_commit_sha === "string" ? merge_commit_sha : null,
  };
}

/** GraphQL の MergeStateStatus の言葉。REST の mergeable_state は、同じ言葉の小文字 */
const MERGE_STATES = new Set([
  "BEHIND",
  "BLOCKED",
  "CLEAN",
  "DIRTY",
  "DRAFT",
  "HAS_HOOKS",
  "UNKNOWN",
  "UNSTABLE",
]);

/** マージできるか。知らない言葉は、まだ決められない UNKNOWN にする（自動マージは待ち、上限で人に回す） */
function mergeStateOf(raw: Record<string, unknown>): string {
  const state = String(raw.mergeable_state ?? "").toUpperCase();
  return MERGE_STATES.has(state) ? state : "UNKNOWN";
}

/** レビューした人ごとの最後の判断。コメントだけのレビューは前の判断を消さず、取り下げられた判断は数えない */
function lastOpinions(reviews: readonly Record<string, unknown>[]): Map<string, string> {
  const last = new Map<string, string>();
  for (const review of reviews) {
    const login = personOf(review.user);
    const state = String(review.state ?? "").toUpperCase();
    // bot の権限は読めないので数えない。bot の要求で止まっていれば、必須チェックがそろった後に人に回る
    if (login === null) continue;
    if (state === "APPROVED" || state === "CHANGES_REQUESTED") last.set(login, state);
    if (state === "DISMISSED") last.delete(login);
  }
  return last;
}

const PASSED_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);

/** check run を、合格・不合格・待ちに分ける。終わっていて success・neutral・skipped 以外は不合格にする */
function runCheck(value: unknown): PullRequestCheck {
  const v = record(value);
  const name = String(v.name ?? "(名前なし)");
  if (v.status !== "completed") return { name, bucket: "pending" };
  return { name, bucket: PASSED_CONCLUSIONS.has(String(v.conclusion)) ? "pass" : "fail" };
}

/** commit status を分ける。success と pending 以外は不合格にする */
function statusCheck(value: unknown): PullRequestCheck {
  const v = record(value);
  const name = String(v.context ?? "(名前なし)");
  if (v.state === "success") return { name, bucket: "pass" };
  return { name, bucket: v.state === "pending" ? "pending" : "fail" };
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

function toIssue(value: Record<string, unknown>): Issue {
  const { number, title, body, html_url, labels } = value;
  if (typeof number !== "number" || typeof title !== "string" || typeof html_url !== "string") {
    throw new GitHubError("Issue の一覧の応答に、number・title・html_url の足りない要素があります");
  }
  return {
    number,
    title,
    body: typeof body === "string" ? body : "",
    url: html_url,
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

/** PR の操作を返す上限（新しいほうから） */
const PULL_REQUEST_ACTIVITY_LIMIT = 100;

/** PR の URL を分けたもの。repo は REST のパス（`repos/<o>/<r>`） */
type PullRequestRef = {
  readonly url: string;
  readonly host: string;
  readonly repo: string;
  readonly number: number;
};

function pullRequestRefOf(url: string): PullRequestRef {
  // REST のパスに埋め込むので、GitHub の名前に使える文字だけを受け付ける
  const ref =
    /^https:\/\/([A-Za-z0-9.-]+(?::\d+)?)\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)\/?$/.exec(
      url,
    );
  if (ref === null) throw new GitHubError(`PR の URL として読めません: ${url}`);
  const [, host = "", owner = "", name = "", number = ""] = ref;
  return { url, host: normalizeHost(host), repo: `repos/${owner}/${name}`, number: Number(number) };
}

/** timeline の event と、口の共通の言葉（GraphQL の __typename） */
const ACTIVITY_KINDS: Readonly<Record<string, PullRequestActivityKind>> = {
  merged: "MergedEvent",
  closed: "ClosedEvent",
  reopened: "ReopenedEvent",
  labeled: "LabeledEvent",
  unlabeled: "UnlabeledEvent",
  reviewed: "PullRequestReview",
};

/** timeline の 1 件。ほかの種類の出来事（コメント・コミットなど）は捨てる。node_id は GraphQL の ID と同じ */
function toPullRequestActivity(item: unknown): PullRequestActivity[] {
  const v = record(item);
  const kind = ACTIVITY_KINDS[String(v.event)];
  const review = kind === "PullRequestReview";
  const at = review ? v.submitted_at : v.created_at;
  if (kind === undefined || typeof v.node_id !== "string" || typeof at !== "string") return [];
  const label = record(v.label).name;
  return [
    {
      id: v.node_id,
      kind,
      at,
      actor: restWriter(review ? v.user : v.actor, "editor"),
      label: typeof label === "string" ? label : null,
      state: review && typeof v.state === "string" ? v.state.toUpperCase() : null,
      commit: kind === "MergedEvent" && typeof v.commit_id === "string" ? v.commit_id : null,
    },
  ];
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
