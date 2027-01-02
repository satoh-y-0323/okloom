/**
 * お試しモードの置き場所（docs/architecture.md「お試しモード」。docs/decisions.md「M7 #230」）。GitHub のリポジトリや
 * アカウントがなくても、手元のファイルに書いた Issue を `okloom run --local` が取り込めるように、置き場所の口
 * （forge.ts の Forge）を手元のファイルで実装する。
 *
 * - Issue：`<プロジェクト>/.okloom/inbox/<番号>-<名前>.md`（`<番号>.md` でもよい）。番号はファイル名の先頭の数字で、
 *   人が付ける。題名は最初の `# ` の行、本文は残り。番号のないファイルと、番号が重なるファイルは取り込まない。
 *   ラベルは使わず、inbox のファイルにはどれも設定の issueLabels が付いているものとして扱う。人が Issue に付ける
 *   指示のラベル（okloom:no-auto-merge など）を書く方法も持たない。お試しモードはもともと自動マージしないので、
 *   okloom:no-auto-merge がなくても結果は同じ（docs/decisions.md「#288」）
 * - 書き手：手元のファイルを書けるのは手元の人だけなので、書き手は固定の名前 `local`（LOCAL_LOGIN）とし、権限を
 *   admin として返す（trust.ts の規則で受け付ける）。書き換えの履歴は持たない。取り込んだ後の書き換えは指紋で見分ける
 * - 状態（Okloom の印・Okloom のコメント・手元の PR）：git の共通ディレクトリの下の `okloom/local/<プロジェクト>/state.json`。
 *   人に回した印・返事待ちの印・隔離の印は、inbox のファイルの中身が変わると外れる（GitHub で人がラベルを外すのに当たる）
 * - 報告：`<プロジェクト>/.okloom/outbox/<番号>.md` に、PR の本文と、人に回すコメント（質問・不合格の理由など）を
 *   時刻つきで追記する。障害の Issue の質問への答えは、inbox のファイルに書き足してもらう
 * - 手元の PR：合格したコミットを指す手元のブランチ。ブランチの先頭（を記録したコミット）がベースのブランチに
 *   取り込まれていればマージ済み、ブランチが残っていれば開いている、消えていれば閉じた、として読む。
 *   自動マージはしない（mergePullRequest は断る）。CI を待つ機能（ci）は持たない
 */

import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  ForgeError,
  type Issue,
  type IssueFilter,
  LABEL_NEEDS_HUMAN,
  LABEL_QUARANTINED,
  LABEL_WAITING_INFO,
  type LabelChange,
  type LabelEvent,
  type LabelTarget,
  type MergeRequest,
  type NewIssue,
  type NewPullRequest,
  type OutgoingText,
  type PullRequestActivity,
  type PullRequestPeek,
  type PullRequestReviewed,
  type PullRequestTimeline,
  type PullRequestView,
  type RawForge,
} from "./forge.ts";
import { mkdirPrivate } from "./private-dir.ts";
import { isLink } from "./real-path.ts";
import { appendInside, realRoot, writeInside, writeJsonInside } from "./safe-write.ts";
import {
  type IssueComments,
  type IssueContent,
  issueDigest,
  type Permission,
  type Writer,
} from "./trust.ts";
import { runGit } from "./worktree-guard.ts";

/** 手元のファイルの書き手の名前。手元の人だけが書けるので、書き込み権限（admin）を持つものとして扱う */
export const LOCAL_LOGIN = "local";
/** プロジェクトのディレクトリからの、Issue を置くディレクトリ */
export const LOCAL_INBOX_DIR = ".okloom/inbox";
/** プロジェクトのディレクトリからの、報告を書くディレクトリ */
export const LOCAL_OUTBOX_DIR = ".okloom/outbox";

const LOCAL_WRITER: Writer = { login: LOCAL_LOGIN, type: "User", role: "author" };
/** inbox のファイルの中身が変わると外れる印（GitHub で人が外すラベルに当たる） */
const RELEASED_ON_EDIT: readonly string[] = [
  LABEL_NEEDS_HUMAN,
  LABEL_WAITING_INFO,
  LABEL_QUARANTINED,
];
const STATE_VERSION = 1;

export type LocalForgeOptions = {
  /** リポジトリのルート */
  readonly repoRoot: string;
  /** リポジトリのルートからのプロジェクトのディレクトリ（`.` ならルート） */
  readonly projectDir: string;
  /** inbox のファイルに付いているものとして扱うラベル（設定の issueLabels） */
  readonly issueLabels: readonly string[];
  /** 取り込めない inbox のファイルを知らせる */
  readonly warn?: ((message: string) => void) | undefined;
};

type StoredComment = { readonly id: string; readonly body: string; readonly createdAt: string };

type StoredIssue = {
  labels: string[];
  /** 印を最後に変えたときの、inbox のファイルの指紋。中身が変わっていれば RELEASED_ON_EDIT の印を外す */
  digest: string | null;
  closed: boolean;
  /** Okloom が書いたコメント（障害の Issue の質問の数え方に使う） */
  comments: StoredComment[];
};

type StoredPull = {
  readonly number: number;
  readonly url: string;
  readonly issue: number | null;
  readonly base: string;
  readonly head: string;
  readonly headCommit: string;
  readonly title: string;
  labels: string[];
  readonly createdAt: string;
  /** マージ済み・閉じたと最初に読んだ時刻 */
  mergedAt: string | null;
  closedAt: string | null;
};

type LocalState = {
  readonly version: number;
  /** どのプロジェクトの状態か（読む人のため） */
  readonly projectDir: string;
  issues: Record<string, StoredIssue>;
  pulls: StoredPull[];
};

/** お試しモードの手元の PR の URL か（報告のファイルの file: の URL） */
export function isLocalPullRequestUrl(url: string): boolean {
  return url.startsWith("file:");
}

/** inbox のファイル 1 つ */
export type InboxIssue = {
  readonly number: number;
  readonly file: string;
  readonly title: string;
  readonly body: string;
};

/** inbox のファイル名から番号と名前を読む。番号がなければ null */
export function parseInboxFileName(
  name: string,
): { readonly number: number; readonly slug: string } | null {
  const match = /^(\d+)(?:-(.*))?\.md$/i.exec(name);
  if (match?.[1] === undefined) return null;
  const number = Number(match[1]);
  if (!Number.isSafeInteger(number) || number < 1) return null;
  return { number, slug: (match[2] ?? "").trim() };
}

/** inbox のファイルの中身から、題名（最初の `# ` の行）と本文を読む。題名の行がなければ fallback を題名にする */
export function parseInboxContent(
  text: string,
  fallback: string,
): { readonly title: string; readonly body: string } {
  const lines = text
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .split("\n");
  const first = lines.findIndex((line) => line.trim() !== "");
  const heading = first === -1 ? null : /^#\s+(.+?)\s*#*\s*$/.exec(lines[first] ?? "");
  if (heading?.[1] !== undefined) {
    return {
      title: heading[1],
      body: lines
        .slice(first + 1)
        .join("\n")
        .trim(),
    };
  }
  return { title: fallback, body: lines.join("\n").trim() };
}

/** 状態の置き場所の中の、プロジェクトのディレクトリの名前 */
function projectKey(projectDir: string): string {
  return projectDir === "." ? "_root" : projectDir.replaceAll("/", "__");
}

function gitOf(
  args: readonly string[],
  cwd: string,
): { readonly ok: boolean; readonly out: string; readonly err: string } {
  const result = runGit(args, { cwd });
  return {
    ok: result.error === undefined && result.status === 0,
    out: (result.stdout ?? "").trim(),
    err: (result.stderr ?? result.error?.message ?? "").trim(),
  };
}

/** 手元のファイルの置き場所。ひとつの okloom の実行の中で使う（ほかの実行と同時に書くことは考えない） */
export class LocalForge implements RawForge {
  readonly kind = "local";
  readonly #repoRoot: string;
  readonly #projectDir: string;
  readonly #issueLabels: readonly string[];
  readonly #warn: (message: string) => void;
  /** git の共通ディレクトリの下の okloom */
  readonly #okloomDir: string;
  /** 状態のファイル（#okloomDir から） */
  readonly #statePath: string;
  readonly #stateFile: string;
  /** 同じ知らせを 2 度出さない */
  readonly #warned = new Set<string>();
  readonly ci = undefined;

  constructor(options: LocalForgeOptions) {
    this.#repoRoot = options.repoRoot;
    this.#projectDir = options.projectDir;
    this.#issueLabels = [...options.issueLabels];
    this.#warn = options.warn ?? (() => {});
    const common = gitOf(
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      options.repoRoot,
    );
    if (!common.ok) {
      throw new ForgeError(
        `git の共通ディレクトリがわかりません（${options.repoRoot}）: ${common.err}`,
      );
    }
    this.#okloomDir = join(common.out, "okloom");
    this.#statePath = join("local", projectKey(options.projectDir), "state.json");
    this.#stateFile = join(this.#okloomDir, this.#statePath);
  }

  /** Issue を置くディレクトリ */
  get inboxDir(): string {
    return join(this.#repoRoot, this.#projectDir, LOCAL_INBOX_DIR);
  }

  /** 報告を書くディレクトリ */
  get outboxDir(): string {
    return join(this.#repoRoot, this.#projectDir, LOCAL_OUTBOX_DIR);
  }

  /** Issue の報告のファイル */
  reportFileOf(issue: number): string {
    return join(this.outboxDir, `${issue}.md`);
  }

  // ---- 状態 ----

  #read(): LocalState {
    if (!existsSync(this.#stateFile)) {
      return { version: STATE_VERSION, projectDir: this.#projectDir, issues: {}, pulls: [] };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.#stateFile, "utf8"));
    } catch (error) {
      throw new ForgeError(
        `お試しモードの状態 ${this.#stateFile} を読めません: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const state = parsed as Partial<LocalState> | null;
    if (state === null || typeof state !== "object" || state.version !== STATE_VERSION) {
      throw new ForgeError(`お試しモードの状態 ${this.#stateFile} の形が違います`);
    }
    return {
      version: STATE_VERSION,
      projectDir: this.#projectDir,
      issues: state.issues ?? {},
      pulls: state.pulls ?? [],
    };
  }

  #write(state: LocalState): void {
    mkdirPrivate(join(this.#stateFile, ".."));
    // okloom を利用者が別の場所へのリンクにしていれば、それに従う
    writeJsonInside(realRoot(this.#okloomDir), this.#statePath, state);
  }

  #update<T>(change: (state: LocalState) => T): T {
    const state = this.#read();
    const result = change(state);
    this.#write(state);
    return result;
  }

  // ---- inbox ----

  /** inbox のファイル。番号のないもの・番号が重なるものは知らせて除く */
  inbox(): InboxIssue[] {
    if (!existsSync(this.inboxDir)) return [];
    const byNumber = new Map<number, string[]>();
    for (const name of readdirSync(this.inboxDir).sort()) {
      if (!name.toLowerCase().endsWith(".md")) continue;
      const parsed = parseInboxFileName(name);
      if (parsed === null) {
        this.#once(
          `お試しモード: ${LOCAL_INBOX_DIR}/${name} はファイル名が番号で始まらないので取り込みません（例: 1-${name}）`,
        );
        continue;
      }
      byNumber.set(parsed.number, [...(byNumber.get(parsed.number) ?? []), name]);
    }
    const issues: InboxIssue[] = [];
    for (const [number, names] of [...byNumber].sort((a, b) => a[0] - b[0])) {
      const [name] = names;
      if (name === undefined) continue;
      if (names.length > 1) {
        this.#once(
          `お試しモード: 番号 ${number} のファイルが複数あるので取り込みません（${names.join("、")}）`,
        );
        continue;
      }
      const file = join(this.inboxDir, name);
      const slug = parseInboxFileName(name)?.slug ?? "";
      const { title, body } = parseInboxContent(
        readFileSync(file, "utf8"),
        slug === "" ? `Issue ${number}` : slug,
      );
      issues.push({ number, file, title, body });
    }
    return issues;
  }

  #once(message: string): void {
    if (this.#warned.has(message)) return;
    this.#warned.add(message);
    this.#warn(message);
  }

  #inboxIssue(issue: number): InboxIssue {
    const found = this.inbox().find((item) => item.number === issue);
    if (found === undefined) {
      throw new ForgeError(
        `お試しモード: ${LOCAL_INBOX_DIR} に番号 ${issue} の Issue がありません`,
      );
    }
    return found;
  }

  /** 状態の中の Issue。inbox のファイルの中身が印を付けたときから変わっていれば、人が外す印を外して返す */
  #storedIssue(state: LocalState, issue: InboxIssue | null, number: number): StoredIssue {
    const key = String(number);
    const stored = state.issues[key] ?? { labels: [], digest: null, closed: false, comments: [] };
    state.issues[key] = stored;
    if (issue !== null && stored.digest !== null && stored.digest !== issueDigest(issue)) {
      stored.labels = stored.labels.filter((label) => !RELEASED_ON_EDIT.includes(label));
      stored.digest = issueDigest(issue);
    }
    return stored;
  }

  #labelsOf(stored: StoredIssue): string[] {
    return [...new Set([...this.#issueLabels, ...stored.labels])];
  }

  #urlOf(issue: InboxIssue): string {
    return pathToFileURL(issue.file).href;
  }

  // ---- 報告 ----
  // 状態を書く前（#update の中）に書く。報告を書けなければ状態も進めず、食い違わせない

  #report(issue: number, heading: string, body: string): void {
    const file = this.reportFileOf(issue);
    const entry = `\n---\n\n## ${new Date().toISOString()} ${heading}\n\n${body.trim()}\n`;
    // 利用者が開いて見ていてもよいように、書き足す
    if (appendInside(this.#repoRoot, file, entry)) return;
    let before = reportHeader(issue);
    if (isLink(file)) {
      before +=
        "\nこのファイルはリンクだったので、ふつうのファイルに替えました。前の報告は、リンクの先に残っています。\n";
    } else if (lstatSync(file, { throwIfNoEntry: false })?.isFile() === true) {
      // 別の名前でも見えるファイルは、中身を引き継いで置き換える
      before = readFileSync(file, "utf8");
    }
    writeInside(this.#repoRoot, file, `${before}${entry}`);
  }

  // ---- リポジトリ ----

  /** お試しモードの書き手（Okloom の印の書き手と同じ local） */
  viewer(): string {
    return "local";
  }

  defaultBranch(): string {
    const head = gitOf(["symbolic-ref", "--quiet", "--short", "HEAD"], this.#repoRoot);
    if (!head.ok || head.out === "") {
      throw new ForgeError(
        "お試しモード: いまのブランチがわかりません（HEAD がブランチを指していません）",
      );
    }
    return head.out;
  }

  permissionOf(login: string): Permission {
    return login === LOCAL_LOGIN ? "admin" : "none";
  }

  ensureLabels(): void {
    // 手元の印は状態のファイルに書くだけなので、作るものはない
  }

  // ---- Issue ----

  listOpenIssues(labels: readonly string[], filter: IssueFilter = {}): Issue[] {
    // 手元のファイルの Issue には担当者がない（okloom run --local は --assignee を断る）
    if (filter.assignee !== undefined) {
      throw new ForgeError("お試しモードの Issue は担当者で絞れません");
    }
    const issues = this.inbox();
    return this.#update((state) =>
      issues.flatMap((issue) => {
        const stored = this.#storedIssue(state, issue, issue.number);
        if (stored.closed) return [];
        const issueLabels = this.#labelsOf(stored);
        if (!labels.every((label) => issueLabels.includes(label))) return [];
        return [
          {
            number: issue.number,
            title: issue.title,
            body: issue.body,
            url: this.#urlOf(issue),
            labels: issueLabels,
          },
        ];
      }),
    );
  }

  issueContent(number: number): IssueContent {
    const issue = this.#inboxIssue(number);
    const { closed, labels } = this.#update((state) => {
      const stored = this.#storedIssue(state, issue, number);
      return { closed: stored.closed, labels: this.#labelsOf(stored) };
    });
    return {
      number,
      title: issue.title,
      body: issue.body,
      url: this.#urlOf(issue),
      state: closed ? "CLOSED" : "OPEN",
      author: LOCAL_WRITER,
      bodyEditors: [],
      titleEditors: [],
      complete: true,
      labels,
    };
  }

  issueComments(number: number): IssueComments {
    const stored = this.#read().issues[String(number)];
    return {
      comments: (stored?.comments ?? []).map((comment) => ({
        ...comment,
        author: LOCAL_WRITER,
        editors: [],
        complete: true,
      })),
      complete: true,
    };
  }

  labelEvents(_issue: number, _label: string): LabelEvent[] {
    // 手元の印は、付けた出来事を残さない（緊急停止の合図のラベルは手元にはない）
    return [];
  }

  issueState(number: number): string {
    const issue = this.inbox().find((item) => item.number === number) ?? null;
    return this.#update((state) =>
      this.#storedIssue(state, issue, number).closed ? "CLOSED" : "OPEN",
    );
  }

  issueLabels(number: number): string[] {
    const issue = this.#inboxIssue(number);
    return this.#update((state) => this.#labelsOf(this.#storedIssue(state, issue, number)));
  }

  editLabels(
    number: number,
    change: { readonly add?: readonly string[]; readonly remove?: readonly string[] },
  ): void {
    const issue = this.inbox().find((item) => item.number === number) ?? null;
    this.#update((state) => {
      const stored = this.#storedIssue(state, issue, number);
      const remove = change.remove ?? [];
      stored.labels = [
        ...new Set([
          ...stored.labels.filter((label) => !remove.includes(label)),
          ...(change.add ?? []),
        ]),
      ];
      stored.digest = issue === null ? stored.digest : issueDigest(issue);
    });
  }

  comment(number: number, body: OutgoingText): void {
    this.#update((state) => {
      const stored = this.#storedIssue(state, null, number);
      stored.comments.push({
        id: `local-comment-${number}-${stored.comments.length + 1}`,
        body,
        createdAt: new Date().toISOString(),
      });
      this.#report(number, "Okloom のコメント", body);
    });
  }

  closeIssue(number: number): void {
    this.#update((state) => {
      this.#storedIssue(state, null, number).closed = true;
    });
  }

  createIssue(_issue: NewIssue<OutgoingText>): string {
    throw new ForgeError("お試しモード（手元のファイルの置き場所）では Issue を作りません");
  }

  // ---- PR ----

  /** 手元の PR のいまの状態。初めてマージ済み・閉じたと読んだ時刻を残す */
  #pullState(pull: StoredPull): "OPEN" | "CLOSED" | "MERGED" {
    const merged = gitOf(
      ["merge-base", "--is-ancestor", pull.headCommit, `refs/heads/${pull.base}`],
      this.#repoRoot,
    ).ok;
    if (merged) {
      if (pull.mergedAt === null) pull.mergedAt = new Date().toISOString();
      if (pull.closedAt === null) pull.closedAt = pull.mergedAt;
      return "MERGED";
    }
    const exists = gitOf(
      ["rev-parse", "--verify", "--quiet", `refs/heads/${pull.head}^{commit}`],
      this.#repoRoot,
    ).ok;
    if (exists) return "OPEN";
    if (pull.closedAt === null) pull.closedAt = new Date().toISOString();
    return "CLOSED";
  }

  #pull<T>(url: string, read: (pull: StoredPull, state: "OPEN" | "CLOSED" | "MERGED") => T): T {
    return this.#update((state) => {
      const pull = state.pulls.find((item) => item.url === url);
      if (pull === undefined) throw new ForgeError(`お試しモード: 手元の PR ${url} がありません`);
      return read(pull, this.#pullState(pull));
    });
  }

  listOpenPullRequestHeads(): string[] {
    return this.#update((state) =>
      state.pulls.filter((pull) => this.#pullState(pull) === "OPEN").map((pull) => pull.head),
    );
  }

  createPullRequest(pr: NewPullRequest<OutgoingText>): string {
    const head = gitOf(["rev-parse", "--verify", `refs/heads/${pr.head}^{commit}`], this.#repoRoot);
    if (!head.ok) throw new ForgeError(`お試しモード: 手元のブランチ ${pr.head} がありません`);
    const issueMatch = /^okloom\/issue-(\d+)-/.exec(pr.head);
    const issue = issueMatch?.[1] === undefined ? null : Number(issueMatch[1]);
    const pull = this.#update((state) => {
      const number = state.pulls.length + 1;
      const report =
        issue === null ? join(this.outboxDir, `pr-${number}.md`) : this.reportFileOf(issue);
      const created: StoredPull = {
        number,
        url: `${pathToFileURL(report).href}#pr-${number}`,
        issue,
        base: pr.base,
        head: pr.head,
        headCommit: head.out,
        title: pr.title,
        labels: [...(pr.labels ?? [])],
        createdAt: new Date().toISOString(),
        mergedAt: null,
        closedAt: null,
      };
      state.pulls.push(created);
      const labels = created.labels.length === 0 ? "" : `\nラベル: ${created.labels.join(", ")}\n`;
      this.#report(
        issue ?? 0,
        `手元の PR ${number}（ブランチ ${pr.head}）`,
        `題名: ${pr.title}\nベース: ${pr.base}\nブランチ: ${pr.head}（${head.out}）${labels}\n取り込むには、中身を確かめてから \`git merge ${pr.head}\` を実行してください。取り込まないなら \`git branch -D ${pr.head}\` で閉じます。\n\n${pr.body}`,
      );
      return created;
    });
    return pull.url;
  }

  peekPullRequest(url: string): PullRequestPeek {
    return this.viewPullRequest(url);
  }

  viewPullRequest(url: string): PullRequestView {
    return this.#pull(url, (pull, state) => ({
      state,
      isDraft: false,
      labels: [...pull.labels],
      headRefOid: pull.headCommit,
      baseRefName: pull.base,
      mergeStateStatus: state === "OPEN" ? "CLEAN" : "UNKNOWN",
      reviewDecision: "",
      checks: [],
      mergeCommit: null,
    }));
  }

  /**
   * 手元の PR の経過。取り込んだ・捨てた時刻は、Okloom がそれを初めて読んだ時刻。取り込んだ PR のマージのコミットは、
   * 記録した head のコミットとする（`git merge` の早送りならベースにできたコミットそのもので、`git revert` が書く
   * `This reverts commit <sha>` でリバートを見分けられる。docs/decisions.md「M7 #265」）
   */
  pullRequestTimeline(url: string): PullRequestTimeline {
    return this.#pull(url, (pull, state) => ({
      number: pull.number,
      url: pull.url,
      state,
      createdAt: pull.createdAt,
      mergedAt: state === "MERGED" ? pull.mergedAt : null,
      closedAt: state === "OPEN" ? null : pull.closedAt,
      mergeCommit: state === "MERGED" ? pull.headCommit : null,
    }));
  }

  pullRequestReviewed(url: string): PullRequestReviewed {
    return this.#pull(url, (pull, state) => ({
      number: pull.number,
      url: pull.url,
      state,
      headRefOid: pull.headCommit,
      mergeCommit: null,
      reviews: [],
    }));
  }

  pullRequestActivities(
    prUrls: readonly string[],
  ): Map<string, PullRequestActivity[] | ForgeError> {
    // 手元の PR には、人の操作の記録がない（取り込みもブランチの操作で、記録は残らない）
    return new Map(prUrls.map((url) => [url, []]));
  }

  labelFix(target: LabelTarget, { add = [], remove = [] }: LabelChange): string {
    if (!("issue" in target)) {
      return "手元の PR は自動マージしないので、このままで構いません";
    }
    const quote = (labels: readonly string[]): string =>
      labels.map((label) => `"${label}"`).join("・");
    const steps = [
      ...(add.length > 0 ? [`${quote(add)} を足す`] : []),
      ...(remove.length > 0 ? [`${quote(remove)} を消す`] : []),
    ].join("、");
    return `${this.#stateFile} の issues の "${target.issue}" の labels を直す（${steps}）`;
  }

  addPullRequestLabels(url: string, labels: readonly string[]): void {
    this.#pull(url, (found) => {
      found.labels = [...new Set([...found.labels, ...labels])];
      this.#report(
        found.issue ?? 0,
        `手元の PR ${found.number} のラベル`,
        `付けたラベル: ${labels.join(", ")}`,
      );
    });
  }

  commentPullRequest(url: string, body: OutgoingText): void {
    const pull = this.#pull(url, (found) => found);
    this.#report(pull.issue ?? 0, `手元の PR ${pull.number} へのコメント`, body);
  }

  mergePullRequest(_url: string, _merge: MergeRequest<OutgoingText>): void {
    throw new ForgeError(
      "お試しモード（手元のファイルの置き場所）では PR をマージしません。ブランチを見て、人が git merge で取り込んでください",
    );
  }
}

/** 報告のファイルの頭。GitHub のラベルとコメントの言葉を、手元での意味に読み替える案内 */
export function reportHeader(issue: number): string {
  return `# Issue #${issue} の報告（Okloom のお試しモード）

Okloom が \`${LOCAL_INBOX_DIR}/\` の Issue #${issue} について書いた報告です。新しいものほど下にあります。

- 文中の「PR」は、手元のブランチです。中身を確かめてから \`git merge <ブランチ>\` で取り込んでください。取り込まないなら \`git branch -D <ブランチ>\` で閉じます。ブランチが残っている間は、この Issue を取り込み直しません
- 文中の「ラベルを外す」は、\`${LOCAL_INBOX_DIR}/\` のこの Issue のファイルを書き換えることに当たります（${LABEL_NEEDS_HUMAN}・${LABEL_WAITING_INFO}・${LABEL_QUARANTINED} が外れ、次の \`okloom run --local\` で取り込み直します）
- 質問への答えは、コメントではなく、Issue のファイルに項目の見出しを足して書いてください
`;
}
