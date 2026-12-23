/**
 * 組織のダッシュボードの集計（summary.ts）を、1 つ上の層の非公開のリポジトリに送る・読む処理（docs/decisions.md「#349」の
 * 3/3）。`okloom dashboard send --to department`・`--to company` の本体で、部署と会社のページ（dashboard-upper.ts）が使う。
 *
 * - 送るのは、集計する人か定時の処理がコマンドで動かしたときだけ。`okloom run` の終わりには送らない（送るには上の層の
 *   リポジトリの書き込みの権限が要り、書ける人は読めるので、自動にすると全員に渡すことになる）
 * - チーム → 部署：チームのリポジトリに集まった行・置き場所の PR・ベースの履歴から数える。この clone だけにある記録は使わない
 *   ので、誰が動かしても同じ実行を数える
 * - 部署 → 会社：部署のリポジトリに届いた集計だけから足す
 * - 参照は、部署では集めたリポジトリ、会社では部署のリポジトリごとに 1 つ（refs/okloom/summaries/<鍵>）。何人が送っても
 *   同じ参照を置き換えるので、二重に数えない
 * - 公開の範囲は、行を送るときと同じく push の直前に確かめる
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Output } from "./cli.ts";
import { type DashboardDestination, dashboardRepositoryProblem } from "./config.ts";
import {
  fetchNamespaces,
  insideAgent,
  messageOf,
  REMOTE,
  readProjectSettings,
  readSentRows,
  refsIn,
  replaceFile,
  SendError,
  type SendInput,
  type SentRows,
  sha256,
  visibilityOf,
  withStore,
} from "./dashboard-send.ts";
import { type Forge, ForgeError, type PullRequestTimeline } from "./forge.ts";
import { readBaseCommits } from "./metrics.ts";
import { openForge, parseRemoteUrl } from "./open-forge.ts";
import { runsDirOf } from "./records.ts";
import {
  type BaseChange,
  departmentNameProblem,
  keepOlder,
  RECOUNT_WEEKS,
  type RepositorySummary,
  recountSince,
  type Summary,
  summarizeDepartment,
  summarizeRepository,
  summaryProblem,
} from "./summary.ts";
import { type UnattendedGit, withoutUserinfo } from "./unattended-git.ts";

export const SUMMARIES_NAMESPACE = "refs/okloom/summaries/";
export const SUMMARY_FILE = "summary.json";
/** 記録専用のリポジトリの既定のブランチに、人が書く計画（名前・月の予算・来るはずのもの） */
export const PLAN_FILE = "okloom-dashboard.json";
const DAY = 86_400_000;
/** 計算し直す範囲より前に始めた実行の PR も、この日数までさかのぼって読む（後からマージされることがある） */
const EARLIER_RUN_DAYS = 28;

export type Warn = (what: string, reason: string) => void;

/** 参照の名前にする鍵 */
export const summaryKey = (source: string): string => sha256(source.toLowerCase()).slice(0, 16);

/** リポジトリの URL の、書き方（https・ssh・.git の有無）に依らない名前。同じリポジトリを 2 つの鍵で送らない */
export function sourceOf(url: string): string {
  const location = parseRemoteUrl(url);
  return location === null ? url : `${location.host}/${location.path}`;
}

// ---- チーム → 部署：数える ----

/** ベースの本流に入ったコミットと、その PR。数えられなければ理由を知らせて null */
function readBaseChanges(
  top: string,
  branch: string,
  since: Date,
  forge: Forge,
  warn: Warn,
): BaseChange[] | null {
  const what = "ベースに入った変更（検証の記録のある割合は「数えられない」になります）";
  const git = (...args: string[]) =>
    spawnSync("git", args, {
      cwd: top,
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 256 * 1024 * 1024,
    });
  if (git("rev-parse", "--is-shallow-repository").stdout.trim() !== "false") {
    warn(what, "履歴が途中までしかない clone です。git fetch --unshallow で取ってください");
    return null;
  }
  const log = git(
    "log",
    "--first-parent",
    "--format=%H %cI",
    `refs/remotes/origin/${branch}`,
    "--",
  );
  if (log.status !== 0) {
    warn(what, log.stderr.trim());
    return null;
  }
  const commits = log.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha = "", at = ""] = line.split(" ");
      return { sha, at: new Date(at).toISOString() };
    })
    .filter(({ at }) => Date.parse(at) >= since.getTime());
  if (forge.pullRequestsOfCommits === undefined) {
    warn(what, "この置き場所では、コミットから PR を引けません");
    return null;
  }
  try {
    const found = forge.pullRequestsOfCommits(
      branch,
      commits.map(({ sha }) => sha),
    );
    const unread = commits.filter(({ sha }) => !found.has(sha)).length;
    if (unread > 0) {
      warn(
        `古い順に ${unread} 件のコミットの PR（その週と月の、検証の記録のある割合は「数えられない」になります）`,
        "1 件ずつ読む回数の上限に達しました",
      );
    }
    return commits.map((commit) => ({ ...commit, pullRequest: found.get(commit.sha) }));
  } catch (error) {
    if (!(error instanceof ForgeError)) throw error;
    warn(what, error.message);
    return null;
  }
}

/** チームのリポジトリに集まった行から、この clone のリポジトリの集計を作る */
export async function collectRepositorySummary(
  input: Pick<SendInput, "repoRoot" | "settings" | "env"> & {
    readonly forge: Forge;
    /** ベースのブランチ。省略すれば置き場所の既定のブランチ */
    readonly base: string | undefined;
    readonly now: Date;
  },
  warn: Warn,
): Promise<RepositorySummary> {
  const { repoRoot, forge, now } = input;
  const sent: SentRows | null = await readSentRows(input);
  if (sent === null) {
    throw new SendError(
      "チームの行を集めるリポジトリ（設定の dashboard.repository）がありません。部署の集計は、チームのリポジトリに集まった行から作ります",
    );
  }
  if (sent.unreadableRows + sent.unreadableRefs > 0) {
    warn(
      "チームのリポジトリの一部",
      `読めない行 ${sent.unreadableRows} 行・読めない参照 ${sent.unreadableRefs} 個を除いて数えます`,
    );
  }
  const url = forge.repositoryUrl?.() ?? "";
  const location = parseRemoteUrl(url);
  if (location === null) throw new SendError("リポジトリの URL を置き場所から読めません");
  const repository = `${location.host}/${location.path}`;
  const since = recountSince(now);

  const pullRequests = new Map<number, PullRequestTimeline>();
  const failed: string[] = [];
  const readFrom = since.getTime() - EARLIER_RUN_DAYS * DAY;
  const wanted = new Map<number, string>();
  for (const row of sent.clones.flatMap(({ rows }) => rows)) {
    if (row.pullRequest === null || Date.parse(row.startedAt) < readFrom) continue;
    if (row.repository.toLowerCase() !== repository.toLowerCase()) continue;
    const path = row.forge === "gitlab" ? "-/merge_requests" : "pull";
    wanted.set(row.pullRequest, `${url.replace(/\/+$/, "")}/${path}/${row.pullRequest}`);
  }
  for (const [number, pr] of wanted) {
    try {
      pullRequests.set(number, forge.pullRequestTimeline(pr));
    } catch (error) {
      if (!(error instanceof ForgeError)) throw error;
      failed.push(error.message);
    }
  }
  if (failed.length > 0) {
    warn(
      `PR ${failed.length} 件の経過（結末は「読めない」に数え、マージの数には入りません）`,
      failed[0] ?? "",
    );
  }

  const branch = input.base ?? forge.defaultBranch();
  const history = readBaseCommits(repoRoot, branch, true);
  if (history.warning !== null) warn("ベースの履歴", history.warning);
  return summarizeRepository({
    repository,
    clones: sent.clones.map(({ rows }) => rows),
    evals: sent.evals,
    pullRequests,
    commits: history.commits,
    // fetch できなければ、手元の古い履歴を最新のものとして数えない
    baseChanges:
      history.warning === null ? readBaseChanges(repoRoot, branch, since, forge, warn) : null,
    now,
  });
}

// ---- 送る ----

export type UpperSendInput = {
  readonly destination: DashboardDestination;
  /** 参照の鍵のもと。部署ではリポジトリの名前、会社では部署のリポジトリの URL */
  readonly source: string;
  readonly summary: Summary;
  /** 使い捨ての git のリポジトリを作る場所 */
  readonly workDir: string;
  readonly env: NodeJS.ProcessEnv;
  /** git の url.* で push 先が変わっていても、人が見て承認した */
  readonly approve?: boolean;
  /** 公開の範囲を確かめられない送り先を、人が非公開だと確かめた */
  readonly confirmPrivate?: boolean;
  readonly dryRun?: boolean;
  readonly gitTimeoutMs?: number;
  readonly httpTimeoutMs?: number;
};

export type UpperSendResult = {
  readonly repository: string;
  readonly visibility: string;
  readonly ref: string;
};

/** 集計の文字列。形の検証を通らなければ例外（送る文字列はここだけで作る） */
export function encodeSummary(summary: Summary): string {
  const problem = summaryProblem(summary, summary.kind);
  if (problem !== null) throw new SendError(`送れない集計です: ${problem}`);
  return `${JSON.stringify(summary, null, 1)}\n`;
}

function parseSummary(
  text: string,
  kind: Summary["kind"],
): { readonly summary: Summary; readonly problem: null } | { readonly problem: string } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { problem: "JSON として読めません" };
  }
  const problem = summaryProblem(value, kind);
  return problem === null ? { summary: value as Summary, problem } : { problem };
}

/** 送り先の参照の集計を置き換える。計算し直した範囲より前の数は、送り先にあるものを残す */
export async function sendSummary(input: UpperSendInput): Promise<UpperSendResult> {
  const { destination, summary, env } = input;
  const { repository } = destination;
  const problem = dashboardRepositoryProblem(repository);
  if (problem !== undefined) throw new SendError(`送り先を使えません: ${problem}`);
  encodeSummary(summary);
  return await withStore(input.workDir, repository, input, async ({ dir, git, pushUrl }) => {
    const shownUrl = withoutUserinfo(pushUrl);
    if (pushUrl !== repository && input.approve !== true) {
      throw new SendError(
        `実際の push 先が git の設定（url.*）で ${shownUrl} に変わっています（送り先: ${repository}）。この push 先でよければ、人が --approve を付けて動かしてください`,
      );
    }
    const visibility = await visibilityOf(pushUrl, {
      forge: destination.forge,
      cwd: dir,
      env,
      ...(input.httpTimeoutMs === undefined ? {} : { httpTimeoutMs: input.httpTimeoutMs }),
    });
    if (visibility.kind === "open") {
      throw new SendError(
        `送り先 ${shownUrl} は非公開ではありません（${visibility.how}）。非公開のリポジトリにしてください`,
      );
    }
    const confirmed = input.confirmPrivate === true || destination.confirmedPrivate === repository;
    if (visibility.kind === "unknown" && !confirmed) {
      throw new SendError(
        `送り先 ${shownUrl} が非公開かを確かめられません（${visibility.how}）。人が非公開だと確かめたら、--confirm-private を付けて動かしてください`,
      );
    }
    const ref = `${SUMMARIES_NAMESPACE}${summaryKey(input.source)}`;
    const done = { repository: shownUrl, visibility: visibility.how, ref };
    if (input.dryRun === true) return done;
    await replaceFile(git, ref, SUMMARY_FILE, (old) => {
      if (old === "") return encodeSummary(summary);
      const before = parseSummary(old, summary.kind);
      if (before.problem !== null) {
        throw new SendError(
          `送り先の ${ref} を読めないので、消さないように送りません（新しい版の Okloom が書いたか、壊れています。${before.problem}）`,
        );
      }
      return encodeSummary(
        summary.kind === "repository" && before.summary.kind === "repository"
          ? keepOlder(before.summary, summary)
          : summary,
      );
    });
    return done;
  });
}

// ---- 読む ----

/** 記録専用のリポジトリに人が書いた計画 */
export type Plan = {
  /** 部署か会社の名前 */
  readonly name: string | null;
  /** 月の予算（USD）。超えても示すだけで、何も止めない */
  readonly monthlyBudgetUsd: number | null;
  /** 集計が来るはずのもの（部署ではリポジトリの `<ホスト>/<パス>`、会社では部署の名前） */
  readonly expected: readonly string[];
};
const NO_PLAN: Plan = { name: null, monthlyBudgetUsd: null, expected: [] };

export function parsePlan(value: unknown): { readonly plan: Plan; readonly problems: string[] } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { plan: NO_PLAN, problems: ["オブジェクトではありません"] };
  }
  const { name, monthlyBudgetUsd, expected, ...rest } = value as Record<string, unknown>;
  const problems = Object.keys(rest).map((key) => `${key}: 知らない項目です`);
  const okName = name === undefined || departmentNameProblem(name) === null;
  if (!okName) problems.push(`name: ${departmentNameProblem(name)}`);
  const okBudget =
    monthlyBudgetUsd === undefined ||
    (typeof monthlyBudgetUsd === "number" &&
      Number.isFinite(monthlyBudgetUsd) &&
      monthlyBudgetUsd > 0);
  if (!okBudget) problems.push("monthlyBudgetUsd: 0 より大きい数にしてください");
  const okExpected =
    expected === undefined ||
    (Array.isArray(expected) &&
      expected.length <= 1000 &&
      expected.every((e) => typeof e === "string" && e !== "" && e.length <= 500));
  if (!okExpected) problems.push("expected: 文字列の一覧にしてください");
  return {
    plan: {
      name: okName ? ((name as string | undefined) ?? null) : null,
      monthlyBudgetUsd: okBudget ? ((monthlyBudgetUsd as number | undefined) ?? null) : null,
      expected: okExpected ? [...new Set((expected as string[] | undefined) ?? [])] : [],
    },
    problems,
  };
}

export type Arrived<T extends Summary> = {
  readonly summaries: readonly T[];
  /** 読めずに除いた集計の数（新しい版の Okloom が書いた・壊れている） */
  readonly unreadable: number;
  readonly plan: Plan;
};

async function readPlan(git: UnattendedGit, warn: Warn): Promise<Plan> {
  // 既定のブランチがまだないリポジトリもある
  if ((await git.must(["ls-remote", REMOTE, "HEAD"])) === "") return NO_PLAN;
  await git.must([
    "fetch",
    "--quiet",
    "--no-tags",
    "--depth=1",
    "--no-write-fetch-head",
    REMOTE,
    "+HEAD:refs/okloom/plan",
  ]);
  const blob = await git.run(["cat-file", "blob", `refs/okloom/plan:${PLAN_FILE}`]);
  if (blob.status !== 0) return NO_PLAN;
  let value: unknown;
  try {
    value = JSON.parse(blob.stdout);
  } catch {
    warn(PLAN_FILE, "JSON として読めません");
    return NO_PLAN;
  }
  const { plan, problems } = parsePlan(value);
  for (const problem of problems) warn(PLAN_FILE, problem);
  return plan;
}

/** 部署か会社のリポジトリに届いた集計と計画を読む。1 つを読めなくても、読めた分を返す */
export async function readSummaries<K extends Summary["kind"]>(
  input: {
    readonly repository: string;
    readonly kind: K;
    readonly workDir: string;
    readonly env: NodeJS.ProcessEnv;
    /**
     * git の url.* で読む先が変わっているとき。ページは人が見るだけなので知らせ、上の層に送る数のもとにするときは、作り物の
     * 集計を足さないように、人が確かめるまで断る
     */
    readonly redirected: "warn" | "refuse" | "allow";
    readonly gitTimeoutMs?: number;
  },
  warn: Warn,
): Promise<Arrived<Extract<Summary, { kind: K }>>> {
  type Wanted = Extract<Summary, { kind: K }>;
  const problem = dashboardRepositoryProblem(input.repository);
  if (problem !== undefined) throw new SendError(`読むリポジトリを使えません: ${problem}`);
  return await withStore(input.workDir, input.repository, input, async ({ git, fetchUrl }) => {
    if (fetchUrl !== input.repository && input.redirected !== "allow") {
      const actual = `実際に読む先が git の設定（url.*）で ${withoutUserinfo(fetchUrl)} に変わっています`;
      if (input.redirected === "refuse") {
        throw new SendError(
          `${actual}（指定: ${input.repository}）。ここから読んでよければ、人が --approve を付けて動かしてください`,
        );
      }
      warn(`${input.repository} そのもの`, actual);
    }
    const plan = await readPlan(git, warn);
    const summaries: Wanted[] = [];
    let unreadable = 0;
    if (await fetchNamespaces(git, [SUMMARIES_NAMESPACE])) {
      for (const ref of await refsIn(git, SUMMARIES_NAMESPACE)) {
        const blob = await git.run(["cat-file", "blob", `${ref}:${SUMMARY_FILE}`]);
        const read =
          blob.status === 0
            ? parseSummary(blob.stdout, input.kind)
            : { problem: `${SUMMARY_FILE} がありません` };
        // 参照の鍵と中身が合わない集計は、別の参照の分を二重に数えさせるので除く
        const mismatch =
          read.problem === null &&
          read.summary.kind === "repository" &&
          ref !== `${SUMMARIES_NAMESPACE}${summaryKey(read.summary.repository)}`;
        if (read.problem !== null || mismatch) {
          unreadable += 1;
          warn(ref, read.problem ?? "参照の名前と、集計のリポジトリが合いません");
          continue;
        }
        summaries.push(read.summary as Wanted);
      }
    }
    return { summaries, unreadable, plan };
  });
}

/** 使い捨ての git のリポジトリを作る場所。clone の中なら git の共通ディレクトリの下、外なら一時ディレクトリ */
export async function withWorkDir<T>(cwd: string, use: (dir: string) => Promise<T>): Promise<T> {
  let runsDir: string | null = null;
  try {
    runsDir = runsDirOf(cwd);
  } catch {
    // clone の外でも、部署と会社の集計は読んで送れる
  }
  if (runsDir !== null) return await use(join(runsDir, "..", "dashboard"));
  const dir = mkdtempSync(join(tmpdir(), "okloom-dashboard-"));
  try {
    return await use(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

// ---- コマンド ----

/** 人数に関係なく送る（2026-12-23、satoh-y-0323 が決めた）ので、送る前と見るときに知らせる */
export const SMALL_TEAM_NOTE =
  "動かす人が少ないリポジトリでは、名前がなくても、数から誰の実行かがわかることがあります。";

export const UPPER_SEND_HELP = `使い方: okloom dashboard send --to department [オプション]
       okloom dashboard send --to company --from <部署の URL> --repository <会社の URL> [オプション]

集計（数だけ）を、組織のダッシュボードの 1 つ上の層の非公開のリポジトリに送る（docs/decisions.md「#349」）。集計する人か
定時の処理が動かす。okloom run の終わりには送らない。何人が何回動かしても、同じ集計を置き換えるだけで二重に数えない。

--to department  プロジェクトの clone で動かす。チームのリポジトリに集まった行・PR の経過・ベースの履歴から、この
                 リポジトリの週と月の数を作り、設定（.okloom/config.json）の dashboard.department.repository に送る。
                 直近 ${RECOUNT_WEEKS} 週とそれにかかる月を計算し直し、それより前は送り先の数を残す
--to company     部署のリポジトリに届いた集計を月ごとに足して送る。リポジトリの名前・失敗の原因・採点は入れない。
                 部署の名前は、部署のリポジトリの既定のブランチの ${PLAN_FILE} の name から読む

ログイン名・起動した人の数・Issue と PR の番号・題名・URL・理由の文は、どちらにも送らない。
公開（public）と internal のリポジトリには送らない。
${SMALL_TEAM_NOTE}

終了コード: 0 = 送った、1 = 送れなかった

オプション:
  --dry-run           送らずに、送り先と送る JSON をすべて表示する
  --from <URL>        読む部署のリポジトリ（--to company）
  --repository <URL>  送る会社のリポジトリ（--to company）
  --approve           git の url.* で変わった読む先と push 先でよいと、人が確かめた（この 1 回だけ）
  --confirm-private   非公開かを Okloom が確かめられない送り先を、人が非公開だと確かめた（この 1 回だけ）
  --root <dir>        プロジェクトの場所（--to department。既定: いまのディレクトリ）
  --base <branch>     設定と変更の数を読むベースのブランチ（--to department。既定: origin の既定のブランチ）
  -h, --help          この説明を表示する
`;

/** `okloom dashboard send --to <層>` の入口。終了コードを返す */
export async function upperSendCommand(
  args: readonly string[],
  output: Output,
  cwd: string = process.cwd(),
  now: Date = new Date(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const fail = (message: string): number => {
    output.stderr(`okloom dashboard send: ${message}\n`);
    return 1;
  };
  const warn: Warn = (what, reason) =>
    output.stderr(`okloom dashboard send: ${what}を読めません: ${reason}\n`);
  try {
    const { values } = parseArgs({
      args: [...args],
      options: {
        to: { type: "string" },
        from: { type: "string" },
        repository: { type: "string" },
        "dry-run": { type: "boolean" },
        approve: { type: "boolean" },
        "confirm-private": { type: "boolean" },
        root: { type: "string" },
        base: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: false,
    });
    if (values.help === true) {
      output.stdout(UPPER_SEND_HELP);
      return 0;
    }
    const { to, from, repository } = values;
    if (to !== "department" && to !== "company") {
      return fail("--to は department か company にしてください");
    }
    if (insideAgent(env)) return fail("作業役と評価役の中では動かせません");
    const options = {
      env,
      approve: values.approve === true,
      confirmPrivate: values["confirm-private"] === true,
      dryRun: values["dry-run"] === true,
    };
    const root = resolve(cwd, values.root ?? ".");
    return await withWorkDir(root, async (workDir) => {
      let summary: Summary;
      let source: string;
      let destination: Parameters<typeof sendSummary>[0]["destination"];
      if (to === "department") {
        if (from !== undefined || repository !== undefined) {
          return fail(
            "--from と --repository は --to company で使います。部署の送り先は設定に書いてください",
          );
        }
        const project = readProjectSettings(root, values.base, env);
        if (project.settings?.department == null) {
          return fail("部署の送り先（設定の dashboard.department.repository）がありません");
        }
        destination = project.settings.department;
        summary = await collectRepositorySummary(
          {
            ...project,
            env,
            forge: openForge({ cwd: root, repo: undefined, env }),
            base: values.base,
            now,
          },
          warn,
        );
        source = summary.repository;
      } else {
        if (from === undefined || repository === undefined) {
          return fail(
            "--to company には、--from <部署の URL> と --repository <会社の URL> が要ります",
          );
        }
        source = sourceOf(from);
        if (source.toLowerCase() === sourceOf(repository).toLowerCase()) {
          return fail("--from と --repository が同じリポジトリです");
        }
        destination = { repository, forge: null, confirmedPrivate: null };
        const { summaries, plan, unreadable } = await readSummaries(
          {
            repository: from,
            kind: "repository",
            workDir,
            env,
            redirected: options.approve ? "allow" : "refuse",
          },
          warn,
        );
        if (plan.name === null) {
          return fail(
            `部署の名前がありません。部署のリポジトリの既定のブランチの ${PLAN_FILE} に { "name": "部署の名前" } を書いてください`,
          );
        }
        if (summaries.length === 0) {
          return fail(
            `部署のリポジトリに、読める集計がありません（読めない集計 ${unreadable} 件）`,
          );
        }
        // 一部を除いた合計で、会社にある正しい数を置き換えない
        if (unreadable > 0) {
          return fail(
            `読めない集計が ${unreadable} 件あるので、足りない合計を送らないように止めました。Okloom を新しくするか、壊れた集計を直してください`,
          );
        }
        summary = summarizeDepartment(plan.name, summaries as RepositorySummary[], now);
      }
      const sent = await sendSummary({ destination, source, summary, workDir, ...options });
      const where = `${sent.repository}（${sent.visibility}）の ${sent.ref}`;
      if (options.dryRun) {
        output.stdout(encodeSummary(summary));
        output.stderr(
          `送り先: ${where}\n上の JSON が、送る集計のすべてです。まだ送っていません\n${SMALL_TEAM_NOTE}\n`,
        );
      } else {
        output.stdout(`送りました: ${where}\n`);
      }
      return 0;
    });
  } catch (error) {
    return fail(messageOf(error));
  }
}
