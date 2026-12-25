/**
 * 組織のダッシュボードの行（run-rows.ts）を、チームの非公開のリポジトリに送る（docs/decisions.md「#349」の 2a）。
 * `okloom run`・`okloom retry` の終わりに自動で送り、`okloom dashboard send` で手でも送る。
 *
 * 送り先と承認：
 * - 送り先は、ベースのコミットの設定（保護された `.okloom/config.json` の `dashboard`）か、手元の git の設定
 *   （`okloom.dashboardRepository`。`off` で止める。こちらが優先）
 * - 手元の git の設定は、作業役が書き換えられる。hook は字句で見える書き換えしか止められないので、git の設定で決めた送り先と、
 *   git の `url.*` で実際の push 先が設定の URL と変わる送り先には、人が `okloom dashboard send --approve` で承認した
 *   組み合わせ（送り先の URL と実際の push 先）にだけ送る。前の実行で書き換えられても、承認と合わないので送らない
 * - 承認は git の共通ディレクトリの下の `okloom/dashboard/approved.json`（hook が書き込みを止める場所）に置く
 *
 * 公開の範囲（push の直前に毎回）：API で private なら送る。public・internal は承認があっても送らない。API で
 * 確かめられず、認証なしで読めたら送らない。どちらでもわからなければ、人が非公開だと確かめた印があるときだけ送る。
 *
 * 書き方：送り先の参照 `refs/okloom/records/<環境の印>` に、行のファイル 1 つだけを持つ親のないコミットを置く。いまの
 * 参照の行と手元の行を実行 ID で合わせ、読んだときの値のままのときだけ置き換える（`--force-with-lease`）。断られたら
 * 読み直す。手元で消えた実行の行も残る。
 */

import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Output } from "./cli.ts";
import {
  configPathInRepo,
  type DashboardSettings,
  dashboardRepositoryProblem,
  readResolvedConfigAtRef,
} from "./config.ts";
import { decodeEvalRows, type EvalRow, encodeEvalRows, readEvalRows } from "./eval-rows.ts";
import { ForgeError } from "./forge.ts";
import { GitHub } from "./github.ts";
import { GitLab } from "./gitlab.ts";
import { gitConfig, parseRemoteUrl } from "./open-forge.ts";
import { mkdirPrivate } from "./private-dir.ts";
import { inspectRepository } from "./readiness.ts";
import { evalsDirOf, readRunRecords, runsDirOf } from "./records.ts";
import { originRemote } from "./repo-remote.ts";
import { decodeRows, encodeRows, mergeRows, type RunRow, rowOf } from "./run-rows.ts";
import { realRoot, writeJsonInside } from "./safe-write.ts";
import { formatStopSignal, type StopSignal } from "./stop.ts";
import {
  GIT_TIMEOUT_MS,
  type UnattendedGit,
  UnattendedGitError,
  unattendedGit,
  withoutUserinfo,
} from "./unattended-git.ts";
import { runGit } from "./worktree-guard.ts";

/** 送り先に置く参照の名前空間 */
export const RECORDS_NAMESPACE = "refs/okloom/records/";
/** 参照のコミットが持つ、行のファイル */
export const ROWS_FILE = "runs.jsonl";
/**
 * 採点の行を置く参照の名前空間とファイル。実行の行とは別の参照にする（実行の行だけを知る版の Okloom が、行のファイルを
 * 置き換えるときに採点の行を消さない）
 */
export const EVALS_NAMESPACE = "refs/okloom/evals/";
export const EVALS_FILE = "evals.jsonl";
/** 手元の git の設定の送り先。`off` なら送らない */
export const REPOSITORY_CONFIG_KEY = "okloom.dashboardRepository";
export const REMOTE = "records";
const CURRENT_REF = "refs/okloom/current";
/** 同時に送った相手に断られたときに読み直す回数の上限 */
const MAX_TRIES = 5;
const HTTP_TIMEOUT_MS = 15_000;
const API_TIMEOUT_MS = 30_000;

/** 送れない（理由を示して、次の機会に送り直す） */
export class SendError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SendError";
  }
}

// ---- 送り先 ----

export type Destination = {
  readonly repository: string;
  /** project は保護された設定、git は手元の git の設定 */
  readonly source: "project" | "git";
  readonly forge: "github" | "gitlab" | null;
  /** 設定で、人が非公開だと確かめているか */
  readonly confirmedPrivate: boolean;
};

/** 送り先を決める。設定がなければ null、手元で止めていれば "off" */
export function resolveDestination(
  settings: DashboardSettings | null,
  repoRoot: string,
  env: NodeJS.ProcessEnv,
): Destination | "off" | null {
  const local = gitConfig(repoRoot, REPOSITORY_CONFIG_KEY, env);
  if (local?.toLowerCase() === "off") return "off";
  if (local !== null && local !== settings?.repository) {
    const problem = dashboardRepositoryProblem(local);
    if (problem !== undefined) {
      throw new SendError(`git の設定 ${REPOSITORY_CONFIG_KEY} の送り先を使えません: ${problem}`);
    }
    return { repository: local, source: "git", forge: null, confirmedPrivate: false };
  }
  if (settings === null) return null;
  return {
    repository: settings.repository,
    source: "project",
    forge: settings.forge,
    confirmedPrivate: settings.confirmedPrivate === settings.repository,
  };
}

/** 送り先を開くための、使い捨ての bare リポジトリ */
export type Store = {
  readonly dir: string;
  readonly git: UnattendedGit;
  /** git の url.* を当てた後の、実際に読む・push する URL */
  readonly fetchUrl: string;
  readonly pushUrl: string;
};

/**
 * 送り先をリモートに持つ新しい bare リポジトリで use を動かし、終わったら消す。clone の設定・hook・参照を使わず、
 * 同時の実行とも混ざらない
 */
export async function withStore<T>(
  dashboardDir: string,
  repository: string,
  options: { readonly env: NodeJS.ProcessEnv; readonly gitTimeoutMs?: number | undefined },
  use: (store: Store) => Promise<T>,
): Promise<T> {
  mkdirPrivate(dashboardDir);
  const dir = mkdtempSync(join(dashboardDir, "send-"));
  try {
    const git = unattendedGit(dir, {
      env: { ...options.env, ...AUTHOR },
      timeoutMs: options.gitTimeoutMs ?? GIT_TIMEOUT_MS,
    });
    await git.must(["init", "--quiet", "--bare", "--template=", dir]);
    await git.must(["config", "core.hooksPath", join(dir, "no-hooks")]);
    await git.must(["remote", "add", REMOTE, repository]);
    const fetchUrl = (await git.must(["remote", "get-url", REMOTE])).trim();
    const pushUrl = (await git.must(["remote", "get-url", "--push", REMOTE])).trim();
    return await use({ dir, git, fetchUrl, pushUrl });
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** 人の承認。push 先の URL には認証情報が入りうるので、指紋だけを残す */
type Approval = {
  readonly version: 1;
  readonly repository: string;
  readonly pushUrlSha256: string;
  readonly confirmedPrivate: boolean;
  readonly approvedAt: string;
};

export const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

function readApproval(file: string): Approval | null {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as Partial<Approval> | null;
    return value?.version === 1 &&
      typeof value.repository === "string" &&
      typeof value.pushUrlSha256 === "string" &&
      typeof value.confirmedPrivate === "boolean"
      ? (value as Approval)
      : null;
  } catch {
    // ない・読めないなら、承認していないのと同じ
    return null;
  }
}

const APPROVAL_FILE = "approved.json";
const isApproved = (approval: Approval, repository: string, pushUrl: string): boolean =>
  approval.repository === repository && approval.pushUrlSha256 === sha256(pushUrl);

// ---- 公開の範囲 ----

export type Visibility =
  | { readonly kind: "private"; readonly how: string }
  | { readonly kind: "open"; readonly how: string }
  | { readonly kind: "unknown"; readonly how: string };

/** 認証なしの HTTP で git のリポジトリとして読めるか。HTML のログイン画面は読めたことにしない */
export async function readableWithoutLogin(
  url: string,
  timeoutMs: number = HTTP_TIMEOUT_MS,
): Promise<boolean> {
  const response = await fetch(`${url.replace(/\/+$/, "")}/info/refs?service=git-upload-pack`, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { "user-agent": "git/okloom" },
  });
  const type = response.headers.get("content-type") ?? "";
  if (!response.ok) {
    await response.body?.cancel();
    return false;
  }
  if (type.startsWith("application/x-git-upload-pack-advertisement")) {
    await response.body?.cancel();
    return true;
  }
  // 古い形（ファイルをそのまま配る）のサーバーは、参照の一覧を文字で返す
  return /^[0-9a-f]{40,64}\trefs\//.test(await response.text());
}

/** 実際の push 先の公開の範囲を確かめる */
export async function visibilityOf(
  pushUrl: string,
  options: {
    readonly forge: "github" | "gitlab" | null;
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly httpTimeoutMs?: number;
  },
): Promise<Visibility> {
  const location = parseRemoteUrl(pushUrl);
  if (location === null) {
    return { kind: "unknown", how: "ホストのない送り先なので、公開の範囲を確かめられません" };
  }
  const { host, path } = location;
  const forge = host === "github.com" ? "github" : host === "gitlab.com" ? "gitlab" : options.forge;
  const notes: string[] = [];
  if (forge !== null) {
    const name = forge === "github" ? "gh api" : "glab api";
    const common = { cwd: options.cwd, env: options.env, timeoutMs: API_TIMEOUT_MS };
    try {
      const visibility =
        forge === "github"
          ? new GitHub(common).repositoryVisibility(host, path)
          : new GitLab({ ...common, host, project: path }).repositoryVisibility();
      if (visibility === "private") return { kind: "private", how: `${name} で private` };
      if (visibility !== null) return { kind: "open", how: `${name} で ${visibility}` };
      notes.push(`${name} の応答に公開の範囲がありません`);
    } catch (error) {
      if (!(error instanceof ForgeError)) throw error;
      notes.push(`${name} で読めません`);
    }
  }
  const web = /^https?:\/\//i.test(pushUrl)
    ? withoutUserinfo(pushUrl)
    : `https://${host}/${path}.git`;
  try {
    if (await readableWithoutLogin(web, options.httpTimeoutMs)) {
      return { kind: "open", how: "認証なしで読めます" };
    }
    notes.push("認証なしでは読めません");
  } catch {
    notes.push("HTTP では確かめられません");
  }
  return { kind: "unknown", how: notes.join("・") };
}

// ---- 送る ----

export type SendInput = {
  readonly repoRoot: string;
  /** リポジトリのルートからのプロジェクトの場所。同じ clone のほかのプロジェクトの実行は送らない */
  readonly projectDir: string;
  /** ベースのコミットの設定 */
  readonly settings: DashboardSettings | null;
  readonly env: NodeJS.ProcessEnv;
  /** 人がこの送り先を承認する */
  readonly approve?: { readonly confirmPrivate: boolean };
  readonly dryRun?: boolean;
  /** push の前に、どこに何件送るかを知らせる */
  readonly notice?: (repository: string, rows: number) => void;
  /** 緊急停止の合図を読む。合図があれば送らない。人が手で送るときは渡さない（docs/emergency-stop.md「対象外」） */
  readonly stopSignals?: () => readonly StopSignal[];
  readonly gitTimeoutMs?: number;
  readonly httpTimeoutMs?: number;
};

export type SendResult =
  | { readonly kind: "off" }
  | { readonly kind: "no_destination" }
  /** 緊急停止中なので送らなかった */
  | { readonly kind: "stopped"; readonly signals: readonly StopSignal[] }
  | {
      readonly kind: "sent" | "unchanged" | "dry_run";
      readonly repository: string;
      readonly visibility: string;
      /** 送った（送る）手元の行 */
      readonly rows: readonly RunRow[];
      /** 送った（送る）手元の採点の行 */
      readonly evals: readonly EvalRow[];
      /** 行にできなかった実行と理由 */
      readonly skipped: readonly string[];
      /** 送り先の参照 */
      readonly ref: string;
    };

const ENVIRONMENT_FILE = "environment-id";
/** この clone の印。ホスト名などから作らない乱数で、送り先の参照の名前にする */
function environmentId(dir: string): string {
  const file = join(dir, ENVIRONMENT_FILE);
  try {
    writeFileSync(file, `${randomBytes(8).toString("hex")}\n`, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const id = readFileSync(file, "utf8").trim();
  if (!/^[0-9a-f]{16}$/.test(id)) throw new SendError(`${file} の形が違います`);
  return id;
}

const AUTHOR: NodeJS.ProcessEnv = {
  GIT_AUTHOR_NAME: "okloom",
  GIT_AUTHOR_EMAIL: "okloom@users.noreply.invalid",
  GIT_COMMITTER_NAME: "okloom",
  GIT_COMMITTER_EMAIL: "okloom@users.noreply.invalid",
};

const APPROVE_HINT =
  "送る中身と送り先を okloom dashboard send --dry-run --approve で見て（送らず、承認も残しません）、よければ人が okloom dashboard send --approve を動かしてください";

export async function sendRows(input: SendInput): Promise<SendResult> {
  const { repoRoot, env } = input;
  const destination = resolveDestination(input.settings, repoRoot, env);
  if (destination === "off") return { kind: "off" };
  if (destination === null) return { kind: "no_destination" };
  const { repository } = destination;

  const runsDir = runsDirOf(repoRoot);
  const dir = join(runsDir, "..", "dashboard");
  return await withStore(dir, repository, input, async ({ dir: store, git, pushUrl }) => {
    const shownUrl = withoutUserinfo(pushUrl);

    const approvalFile = join(dir, APPROVAL_FILE);
    const approval = readApproval(approvalFile);
    const approved = approval !== null && isApproved(approval, repository, pushUrl);
    const trusted = destination.source === "project" && pushUrl === repository;
    if (!trusted && !approved && input.approve === undefined) {
      throw new SendError(
        destination.source === "git"
          ? `送り先 ${repository} は手元の git の設定（${REPOSITORY_CONFIG_KEY}）で決めたもので、まだ人が承認していません（実際の push 先: ${shownUrl}）。${APPROVE_HINT}`
          : `実際の push 先が git の設定（url.* の insteadOf・pushInsteadOf）で ${shownUrl} に変わっていて、まだ人が承認していません（設定の送り先: ${repository}）。${APPROVE_HINT}`,
      );
    }

    const visibility = await visibilityOf(pushUrl, {
      forge: destination.forge,
      cwd: store,
      env,
      ...(input.httpTimeoutMs === undefined ? {} : { httpTimeoutMs: input.httpTimeoutMs }),
    });
    if (visibility.kind === "open") {
      throw new SendError(
        `送り先 ${shownUrl} は非公開ではありません（${visibility.how}）。非公開のリポジトリにしてください`,
      );
    }
    const confirmed =
      (trusted && destination.confirmedPrivate) ||
      (approved && approval.confirmedPrivate) ||
      input.approve?.confirmPrivate === true;
    if (visibility.kind === "unknown" && !confirmed) {
      throw new SendError(
        `送り先 ${shownUrl} が非公開かを確かめられません（${visibility.how}）。人が非公開だと確かめたら、okloom dashboard send --approve --confirm-private を動かすか、設定の dashboard.confirmedPrivate に送り先と同じ URL を書いてください`,
      );
    }
    if (input.approve !== undefined && input.dryRun !== true) {
      const record: Approval = {
        version: 1,
        repository,
        pushUrlSha256: sha256(pushUrl),
        confirmedPrivate: input.approve.confirmPrivate,
        approvedAt: new Date().toISOString(),
      };
      // okloom を利用者が別の場所へのリンクにしていれば、それに従う
      writeJsonInside(realRoot(join(runsDir, "..")), join("dashboard", APPROVAL_FILE), record);
    }

    const skipped: string[] = [];
    const rows = readRunRecords(runsDir).runs.flatMap((loaded) => {
      if (loaded.run.projectDir !== input.projectDir) return [];
      try {
        const row = rowOf(loaded);
        return row === null ? [] : [row];
      } catch (error) {
        skipped.push(`${loaded.run.runId}: ${messageOf(error)}`);
        return [];
      }
    });
    const environment = environmentId(dir);
    const ref = `${RECORDS_NAMESPACE}${environment}`;
    const origin = parseRemoteUrl(gitConfig(repoRoot, "remote.origin.url", env) ?? "");
    const evals =
      origin === null
        ? []
        : readEvalRows(evalsDirOf(repoRoot), input.projectDir, `${origin.host}/${origin.path}`);
    const done = { repository: shownUrl, visibility: visibility.how, rows, evals, skipped, ref };
    if (input.dryRun === true) return { kind: "dry_run", ...done };
    if (rows.length === 0 && evals.length === 0) return { kind: "unchanged", ...done };
    // 緊急停止の間は、無人で外へ送らない。合図は push の直前に読む（途中で止められた実行も含める）
    const signals = input.stopSignals?.() ?? [];
    if (signals.length > 0) return { kind: "stopped", signals };
    input.notice?.(shownUrl, rows.length);
    const pushed = [
      rows.length === 0
        ? "unchanged"
        : await replaceFile(git, ref, ROWS_FILE, (old) => {
            const decoded = decodeRows(old);
            refuseUnreadable(ref, decoded.problems);
            return encodeRows(mergeRows(decoded.rows, rows));
          }),
      evals.length === 0
        ? "unchanged"
        : await replaceFile(git, `${EVALS_NAMESPACE}${environment}`, EVALS_FILE, (old) => {
            const decoded = decodeEvalRows(old);
            refuseUnreadable(`${EVALS_NAMESPACE}${environment}`, decoded.problems);
            return encodeEvalRows([...decoded.rows, ...evals]);
          }),
    ];
    return { kind: pushed.includes("sent") ? "sent" : "unchanged", ...done };
  });
}

function refuseUnreadable(ref: string, problems: readonly string[]): void {
  if (problems.length === 0) return;
  throw new SendError(
    `送り先の ${ref} に読めない行があるので、消さないように送りません（新しい版の Okloom が書いたか、壊れています。${problems[0]}）`,
  );
}

/**
 * 参照が持つファイル 1 つを、next が返す中身に置き換える。next にはいまの中身（なければ空の文字列）を渡す。読んだときの
 * 値のままのときだけ置き換え、同時に書いた相手に断られたら読み直す
 */
export async function replaceFile(
  git: UnattendedGit,
  ref: string,
  file: string,
  next: (old: string) => string,
): Promise<"sent" | "unchanged"> {
  let refused = "";
  let before: string | undefined;
  for (let i = 0; i < MAX_TRIES; i++) {
    const listed = await git.must(["ls-remote", REMOTE, ref]);
    const oid = /^([0-9a-f]{40,64})\t/.exec(listed)?.[1] ?? "";
    // 参照が動いていないのに断られたなら、読み直しても変わらない
    if (before === oid) break;
    before = oid;
    let old = "";
    if (oid !== "") {
      await git.must([
        "fetch",
        "--quiet",
        "--no-tags",
        "--depth=1",
        "--no-write-fetch-head",
        REMOTE,
        `+${ref}:${CURRENT_REF}`,
      ]);
      // ls-remote の後に動いていれば、読んだ中身と lease の値がずれないように取り直す
      const fetched = (await git.must(["rev-parse", "--verify", CURRENT_REF])).trim();
      if (fetched !== oid) {
        before = undefined;
        continue;
      }
      old = await git.must(["cat-file", "blob", `${oid}:${file}`]);
    }
    const text = next(old);
    if (text === old) return "unchanged";
    const blob = (await git.must(["hash-object", "-w", "--stdin"], text)).trim();
    const tree = (await git.must(["mktree"], `100644 blob ${blob}\t${file}\n`)).trim();
    const commit = (await git.must(["commit-tree", tree, "-m", "okloom records"])).trim();
    const pushed = await git.run([
      "push",
      "--quiet",
      "--no-verify",
      `--force-with-lease=${ref}:${oid}`,
      REMOTE,
      `${commit}:${ref}`,
    ]);
    if (pushed.status === 0) return "sent";
    refused = pushed.stderr;
  }
  throw new SendError(`送り先が ${ref} の更新を断りました: ${refused.slice(-600)}`);
}

// ---- 集めた行を読む（チームのページ） ----

export type SentRows = {
  /** clone（参照）ごとの行。この clone の分が最後 */
  readonly clones: readonly { readonly own: boolean; readonly rows: readonly RunRow[] }[];
  /** すべての clone の採点の行 */
  readonly evals: readonly EvalRow[];
  /** 読めずに除いた行の数（新しい版の Okloom が書いた・壊れている） */
  readonly unreadableRows: number;
  /** 行のファイルがない・読めない参照の数 */
  readonly unreadableRefs: number;
};

/**
 * 送り先に集まった、すべての clone の行を読む。送り先がなければ null。送り先は送るときと同じ決まりで信じ、承認して
 * いない送り先からは読まない（作業役が送り先を変えて、作り物の行をページに出させない）。1 つの参照や行を読めなくても、
 * 読めた分を返す
 */
export async function readSentRows(
  input: Pick<SendInput, "repoRoot" | "settings" | "env" | "gitTimeoutMs">,
): Promise<SentRows | null> {
  const destination = resolveDestination(input.settings, input.repoRoot, input.env);
  if (destination === null || destination === "off") return null;
  const { repository, source } = destination;
  const dir = join(runsDirOf(input.repoRoot), "..", "dashboard");
  return await withStore(dir, repository, input, async ({ git, fetchUrl, pushUrl }) => {
    const approval = readApproval(join(dir, APPROVAL_FILE));
    const approved =
      approval !== null &&
      isApproved(approval, repository, pushUrl) &&
      (fetchUrl === repository || fetchUrl === pushUrl);
    if (!approved && !(source === "project" && fetchUrl === repository)) {
      throw new SendError(
        `行を集めるリポジトリ ${repository}（実際に読む先: ${withoutUserinfo(fetchUrl)}）を、まだ人が承認していません。${APPROVE_HINT}`,
      );
    }
    // 参照のないリポジトリの浅い fetch は、エラーの文を出さずに失敗する。まだ誰も送っていないことと、失敗を分ける
    if (!(await fetchNamespaces(git, [RECORDS_NAMESPACE, EVALS_NAMESPACE]))) {
      return { clones: [], evals: [], unreadableRows: 0, unreadableRefs: 0 };
    }
    let ownRef = "";
    try {
      ownRef = `${RECORDS_NAMESPACE}${readFileSync(join(dir, ENVIRONMENT_FILE), "utf8").trim()}`;
    } catch {
      // まだ一度も送っていない clone
    }
    const refs = await refsIn(git, RECORDS_NAMESPACE);
    const clones: { own: boolean; rows: readonly RunRow[] }[] = [];
    let unreadableRows = 0;
    let unreadableRefs = 0;
    for (const ref of refs.sort((a, b) => Number(a === ownRef) - Number(b === ownRef))) {
      const blob = await git.run(["cat-file", "blob", `${ref}:${ROWS_FILE}`]);
      if (blob.status !== 0) {
        unreadableRefs += 1;
        continue;
      }
      const decoded = decodeRows(blob.stdout);
      clones.push({ own: ref === ownRef, rows: decoded.rows });
      unreadableRows += decoded.problems.length;
    }
    const evals: EvalRow[] = [];
    for (const ref of await refsIn(git, EVALS_NAMESPACE)) {
      const blob = await git.run(["cat-file", "blob", `${ref}:${EVALS_FILE}`]);
      if (blob.status !== 0) {
        unreadableRefs += 1;
        continue;
      }
      const decoded = decodeEvalRows(blob.stdout);
      evals.push(...decoded.rows);
      unreadableRows += decoded.problems.length;
    }
    return { clones, evals, unreadableRows, unreadableRefs };
  });
}

/** 送り先の名前空間の参照をすべて取ってくる。1 つもなければ false */
export async function fetchNamespaces(
  git: UnattendedGit,
  namespaces: readonly string[],
): Promise<boolean> {
  const patterns = namespaces.map((namespace) => `${namespace}*`);
  if ((await git.must(["ls-remote", REMOTE, ...patterns])) === "") return false;
  await git.must([
    "fetch",
    "--quiet",
    "--no-tags",
    "--depth=1",
    "--no-write-fetch-head",
    REMOTE,
    ...patterns.map((pattern) => `+${pattern}:${pattern}`),
  ]);
  return true;
}

export const refsIn = async (git: UnattendedGit, namespace: string): Promise<string[]> =>
  (await git.must(["for-each-ref", "--format=%(refname)", namespace])).split("\n").filter(Boolean);

// ---- okloom run の終わり ----

export const messageOf = (error: unknown): string =>
  withoutUserinfo(error instanceof Error ? error.message : String(error));

/** 作業役・評価役の中か。中から送ったり承認したりさせない */
export const insideAgent = (env: NodeJS.ProcessEnv): boolean =>
  Boolean(env.OKLOOM_RUN_ID) || Boolean(env.OKLOOM_EVALUATOR_RUN_ID);

function warnSkipped(result: SendResult, output: Output): void {
  if (!("skipped" in result)) return;
  for (const reason of result.skipped) {
    output.stderr(`okloom: 組織のダッシュボードに送れない実行記録です: ${reason}\n`);
  }
}

/** okloom run・okloom retry の終わりに送る。送れなくても実行の結末は変えず、理由だけを出す */
export async function sendRowsAfterRun(
  input: Pick<SendInput, "repoRoot" | "projectDir" | "settings" | "env"> & {
    readonly stopSignals: () => readonly StopSignal[];
    readonly output: Output;
  },
): Promise<void> {
  const { output, ...rest } = input;
  if (insideAgent(rest.env)) return;
  try {
    const result = await sendRows({
      ...rest,
      notice: (repository, rows) =>
        output.stdout(
          `組織のダッシュボードに、この clone の実行の要約の行 ${rows} 件を送ります: ${repository}（中身は okloom dashboard send --dry-run、止めるには git config ${REPOSITORY_CONFIG_KEY} off）\n`,
        ),
    });
    if (result.kind === "stopped") {
      output.stderr(
        `okloom: 緊急停止中なので、組織のダッシュボードに行を送りません。再開した後の実行の終わりにまとめて送ります（${result.signals.map(formatStopSignal).join(" / ")}）\n`,
      );
      return;
    }
    warnSkipped(result, output);
  } catch (error) {
    output.stderr(
      `okloom: 組織のダッシュボードの行を送れませんでした（実行の結末は変わりません。次の実行の終わりにまとめて送ります）: ${messageOf(error)}\n`,
    );
  }
}

// ---- コマンド ----

export const DASHBOARD_SEND_HELP = `使い方: okloom dashboard send [オプション]

この clone の実行の要約の行を、組織のダッシュボードの非公開のリポジトリに送る（docs/decisions.md「#349」）。
okloom run・okloom retry の終わりにも自動で送る。送るのは決まった項目（リポジトリの名前・Issue と PR の番号・起動した人の
ログイン名・時刻・結末・試行の数・費用・原因と規則の id・Okloom の版・検証の記録の有無・hook が止めた操作の数）と、
okloom eval の採点の要約（点数・回数・費用・版・事例の組の指紋）だけで、題名・本文・理由の文・ホスト名・手元のパスは
送らない。お試しモード・PoC・セキュリティ事案の実行も送らない。

送り先は、設定（.okloom/config.json）の dashboard.repository か、手元の git の設定（こちらが優先）：
  git config ${REPOSITORY_CONFIG_KEY} <URL>   この clone の送り先を決める
  git config ${REPOSITORY_CONFIG_KEY} off     この clone からは送らない
手元の git の設定で決めた送り先と、git の url.* で行き先が変わる送り先には、--approve で承認するまで送らない。
公開（public）と internal のリポジトリには、承認しても送らない。

部署と会社の層に、数だけの集計を送る（詳しくは okloom dashboard send --to department --help）:
  okloom dashboard send --to department
  okloom dashboard send --to company --from <部署の URL> --repository <会社の URL>

終了コード: 0 = 送った・送るものがない・止めている、1 = 送れなかった

オプション:
  --dry-run           送らずに、送り先と送る行を表示する
  --approve           いまの送り先を承認して送る。人が端末で動かす（作業役の中では動かない）
  --confirm-private   --approve と一緒に使う。非公開かを Okloom が確かめられない送り先を、人が非公開だと確かめた
  --root <dir>        プロジェクトの場所（既定: いまのディレクトリ）
  --base <branch>     設定を読むベースのブランチ（既定: origin の既定のブランチ）
  -h, --help          この説明を表示する
`;

/** `okloom dashboard send` の入口。終了コードを返す */
export async function dashboardSendCommand(
  args: readonly string[],
  output: Output,
  cwd: string = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const fail = (message: string): number => {
    output.stderr(`okloom dashboard send: ${message}\n`);
    return 1;
  };
  let values: {
    "dry-run"?: boolean;
    approve?: boolean;
    "confirm-private"?: boolean;
    root?: string;
    base?: string;
    help?: boolean;
  };
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        "dry-run": { type: "boolean" },
        approve: { type: "boolean" },
        "confirm-private": { type: "boolean" },
        root: { type: "string" },
        base: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    return fail(`${messageOf(error)}\n\n${DASHBOARD_SEND_HELP}`);
  }
  if (values.help === true) {
    output.stdout(DASHBOARD_SEND_HELP);
    return 0;
  }
  if (values["confirm-private"] === true && values.approve !== true) {
    return fail("--confirm-private は --approve と一緒に使ってください");
  }
  if (insideAgent(env)) return fail("作業役と評価役の中では動かせません");
  try {
    const project = readProjectSettings(resolve(cwd, values.root ?? "."), values.base, env);
    const result = await sendRows({
      ...project,
      env,
      dryRun: values["dry-run"] === true,
      ...(values.approve === true
        ? { approve: { confirmPrivate: values["confirm-private"] === true } }
        : {}),
    });
    warnSkipped(result, output);
    switch (result.kind) {
      case "off":
        output.stdout(`git の設定 ${REPOSITORY_CONFIG_KEY} が off なので送りません\n`);
        return 0;
      case "no_destination":
        output.stdout("送り先（設定の dashboard.repository）がないので送りません\n");
        return 0;
      case "stopped": // stopSignals を渡さないので起きない
        return 1;
      case "dry_run":
        output.stdout(encodeRows(result.rows) + encodeEvalRows(result.evals));
        output.stderr(
          `送り先: ${result.repository}（${result.visibility}）の ${result.ref}\n上の ${result.rows.length + result.evals.length} 行（実行 ${result.rows.length} 件・採点 ${result.evals.length} 件）が、この clone から送る行のすべてです。まだ送っていません\n`,
        );
        return 0;
      case "sent":
      case "unchanged":
        output.stdout(
          `${result.kind === "sent" ? "送りました" : "送り先と同じなので、送るものはありません"}: ${result.repository}（${result.visibility}）の ${result.ref}、この clone の実行の行 ${result.rows.length} 件・採点の行 ${result.evals.length} 件\n`,
        );
        return 0;
    }
  } catch (error) {
    return fail(messageOf(error));
  }
}

/**
 * プロジェクトの場所と、ベースのコミットの設定の dashboard を読む。optional なら、origin のない clone と、設定ファイルの
 * ない場所を、送り先がないものとして扱う（チームのページは、設定がなくても作れる）
 */
export function readProjectSettings(
  root: string,
  baseBranch: string | undefined,
  env: NodeJS.ProcessEnv,
  optional = false,
): Pick<SendInput, "repoRoot" | "projectDir" | "settings"> {
  const info = inspectRepository(root);
  if (!info.ok) throw new SendError(info.reason);
  const without = { repoRoot: info.top, projectDir: info.rootInRepo, settings: null };
  if (optional && gitConfig(info.top, "remote.origin.url", env) === null) return without;
  const remote = originRemote(info.top, { repo: undefined, env, git: clientGit });
  const base = remote.resolveBase(baseBranch);
  if (!base.ok) throw new SendError(remote.baseHint(base.reason));
  const ref = remote.baseCommit(base.branch);
  const file = configPathInRepo(info.rootInRepo);
  if (optional && clientGit(["ls-tree", "--full-tree", ref, "--", file], info.top) === "") {
    return without;
  }
  const { config } = readResolvedConfigAtRef({
    repoDir: info.top,
    ref,
    projectDir: info.rootInRepo,
  });
  return { repoRoot: info.top, projectDir: info.rootInRepo, settings: config.dashboard };
}

function clientGit(args: readonly string[], cwd: string): string {
  const result = runGit(args, { cwd });
  if (result.error !== undefined) {
    throw new UnattendedGitError(`git を起動できません: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new UnattendedGitError(`git ${args[0] ?? ""} が失敗しました: ${result.stderr.trim()}`);
  }
  return result.stdout.trim();
}
