/**
 * 自動マージ（docs/decisions.md「M2 #57」）。承認判定（approval.ts）で自動マージしてよいとされた PR を、
 * 1 件ずつ、最新のベースブランチと合わせてもう一度確かめてからマージする。
 *
 * 1. マージの順番を取る。同じリポジトリ（git の共通ディレクトリ）の `okloom/merge.lock` を作れた実行だけが
 *    先に進み、ほかの実行は消えるまで待つ。GitHub のマージキューやブランチ保護には頼らない
 * 2. 最新のベースブランチを fetch し、PR のコミットに merge で取り込む（rebase と force push はしない）。
 *    衝突したら人に回す。取り込んだら検証ゲート ①② をもう一度回し、落ちたら人に回す
 * 3. 承認判定を、そのときの Issue のラベル・Issue の題名と本文が取り込んだ後に変わったか（M2 #58）・
 *    取り込んだ後の差分でやり直す。PR に `okloom:needs-review` が付いていたら（人が止めた）マージしない
 * 4. 取り込んだコミットを PR のブランチに push し、GitHub の CI（PR の head に付くチェックと、ブランチ保護が
 *    求めるもの）を待つ。落ちたら人に回す
 * 5. マージの直前にベースが進んでいたら 2 に戻る（3 巡まで）。Issue を読み直し（ラベル・閉じられたか・題名と本文）、
 *    承認判定をやり直して、規則に当たれば人に回す。どちらでもなければ squash でマージする。マージの操作を
 *    送ったら、返事によらず PR を読み直して事実を確かめる（decisions.md「#467」）
 * 6. マージの後、ベースブランチの先端で ①② をもう一度回す。落ちたら Issue を作って人に知らせる。
 *    自動ではリバートしない
 *
 * 人に回すときは、PR に `okloom:needs-review` を付けて理由をコメントする。人に回した PR は人がマージする。
 */
import { randomBytes } from "node:crypto";
import { readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  type ApprovalDecision,
  type ApprovalRule,
  judgeApproval,
  parseNumstat,
} from "./approval.ts";
import { formatDuration } from "./budget.ts";
import {
  type CiExpectation,
  type CiProgress,
  ciProgress,
  formatCiExpectation,
  judgeCiExpectation,
  type RequiredChecksRead,
} from "./ci-expectation.ts";
import type { Output } from "./cli.ts";
import { type Clock, systemClock } from "./clock.ts";
import { withheldKeysNote } from "./cloud-env.ts";
import {
  assertReadyToPush,
  judgedNumstat,
  ownMerge,
  returnToJudged,
  verifyCommits,
} from "./commit-view.ts";
import { ConfigError, type Mode, readConfigAtRef, type SandboxSettings } from "./config.ts";
import {
  type Forge,
  ForgeError,
  LABEL_NEEDS_HUMAN,
  LABEL_NEEDS_REVIEW,
  MERGE_IN_PROGRESS,
  type PullRequestPeek,
  type PullRequestView,
} from "./forge.ts";
import { settlePullRequest } from "./forge-writes.ts";
import {
  type E2eTurn,
  formatGateFeedback,
  type GateResult,
  isJudged,
  type JudgedE2eTest,
  type RecordedBaseline,
  runGate,
} from "./gate.ts";
import { GitObjectError } from "./git.ts";
import { hiddenChangesAt, hiddenItems } from "./hidden-changes.ts";
import { incidentApprovalInput } from "./incident.ts";
import { currentProbe, currentProcess, judgeProcess } from "./liveness.ts";
import type {
  GateSummary,
  MergeRecord,
  MergeRoundOutcome,
  MergeRoundRecord,
  MergeStatus,
} from "./records.ts";
import { redactBeforeCut } from "./redact.ts";
import {
  formatOwner,
  LockError,
  type LockStore,
  MERGE_LOCK_NAME,
  releaseFile,
  type WaitedLock,
  waitForLock,
} from "./remote-lock.ts";
import { fetchBranch } from "./repo-remote.ts";
import {
  formatBaseFailedIssue,
  formatMergedElsewhereComment,
  formatMergeHandOffComment,
  formatMergeUnknownComment,
} from "./report.ts";
import {
  announceRewrites,
  type BaseRewrites,
  pathsOf,
  rewritesToReview,
  type StageRewrites,
  unexplainedRewrites,
} from "./rewrites.ts";
import { createLockFile, logWriteErrorOf } from "./safe-write.ts";
import { type SandboxSession, sandboxOutsideItems, sandboxUnverifiedItems } from "./sandbox.ts";
import { CacheUnusableError } from "./sandbox-cache.ts";
import { stageTimesOf } from "./test-times.ts";
import { type AnswerRef, type IssueNow, readIssueNow } from "./trust.ts";
import { checkVulnerabilityUpdateAt, type VulnerabilityRecord } from "./vulnerability.ts";
import { checkedCwd, runGit, WorktreeChangedError } from "./worktree-guard.ts";
import { assertNoLinkedDirs, WorktreeLinksError } from "./worktree-links.ts";

const REMOTE = "origin";
/** マージの順番の印。git の共通ディレクトリの下の okloom/ に置く */
export const MERGE_LOCK_FILE = "merge.lock";
/** ベースが進み続けたときに、取り込み直す回数の上限 */
export const MAX_MERGE_ROUNDS = 3;
/** マージの操作を送った後に、結果が決まるまで PR を読む回数の上限 */
export const MERGE_RESULT_READS = 3;

export type MergeTiming = {
  /** GitHub と順番待ちを読み直す間隔 */
  readonly pollMs: number;
  /** 順番待ちと、取り込みからマージまで（CI を待つ時間を含む）の、それぞれの上限 */
  readonly timeoutMs: number;
  /**
   * 既定のブランチに自動マージした後、置き場所が PR の `Closes` で Issue を閉じるのを待つ上限（安全のための上限。
   * GitLab は閉じる処理を後でする。decisions.md「M7 #266」）
   */
  readonly issueCloseTimeoutMs: number;
};

export const DEFAULT_MERGE_TIMING: MergeTiming = {
  pollMs: 15_000,
  timeoutMs: 60 * 60 * 1000,
  issueCloseTimeoutMs: 5 * 60 * 1000,
};

/**
 * 環境変数 OKLOOM_MERGE_POLL_MS・OKLOOM_MERGE_TIMEOUT_MS・OKLOOM_ISSUE_CLOSE_TIMEOUT_MS で変える。不正なら例外。CI を待つかは時間ではなく
 * 状態で決める（ci-expectation.ts。decisions.md「M7 #244」）ので、チェックが現れるのを待つ時間はない。
 * extraMs は、コマンドの時間の上限を延ばした設定のとき、timeoutMs の既定値に足す分（budget.ts の mergeExtraMs。環境変数を
 * 書いていればそちらが優先する。decisions.md「#410」）
 */
export function mergeTimingFromEnv(env: NodeJS.ProcessEnv, extraMs = 0): MergeTiming {
  const read = (name: string, fallback: number): number => {
    const raw = env[name];
    if (raw === undefined || raw === "") return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 0) {
      throw new Error(`環境変数 ${name} は 0 以上の整数（ミリ秒）にしてください: ${raw}`);
    }
    return value;
  };
  return {
    pollMs: read("OKLOOM_MERGE_POLL_MS", DEFAULT_MERGE_TIMING.pollMs),
    timeoutMs: read("OKLOOM_MERGE_TIMEOUT_MS", DEFAULT_MERGE_TIMING.timeoutMs + extraMs),
    issueCloseTimeoutMs: read(
      "OKLOOM_ISSUE_CLOSE_TIMEOUT_MS",
      DEFAULT_MERGE_TIMING.issueCloseTimeoutMs,
    ),
  };
}

// ---- マージの順番 ----

/** 止まった実行の印を消す間だけ置く、もう 1 つの印の名前の後ろ。これを作れた実行だけが消す */
export const TAKEOVER_SUFFIX = ".takeover";

type LockOwner = { readonly pid: number; readonly host: string; readonly runId: string };

/** このプロセスが放したのに消せなかった印の中身。同じプロセスの次の実行が、自分を待ち続けないようにする */
const released = new Set<string>();

function readLock(lockPath: string): string | null {
  try {
    return readFileSync(lockPath, "utf8");
  } catch {
    return null;
  }
}

/** 新しい印の中身。持ち主をプロセスそのもので見分けられるよう、開始時刻も書く（liveness.ts） */
const lockContent = (runId: string): string =>
  `${JSON.stringify({
    ...currentProcess(),
    runId,
    acquiredAt: new Date().toISOString(),
    nonce: randomBytes(8).toString("hex"),
  })}\n`;

/**
 * 印を作ったプロセスがもういないと確かめられたか。確かめられないもの（別の機械・別の OS・別の PID の名前空間・
 * 開始時刻を読めない・書きかけ）は、いるとみなす。full でなければ、開始時刻は聞かずに PID だけを見る
 */
function isStale(content: string, full: boolean): boolean {
  if (released.has(content)) return true;
  let owner: Partial<LockOwner> & { readonly platform?: unknown };
  try {
    owner = JSON.parse(content) as typeof owner;
  } catch {
    // 書きかけ（作った直後）。次に読み直す
    return false;
  }
  const probe = currentProbe();
  if (owner?.platform !== undefined) {
    return (
      judgeProcess(owner, full ? probe : { ...probe, startOf: () => null }).state === "stopped"
    );
  }
  // 開始時刻のない印。PID のプロセスがないときだけ、止まったとわかる
  return owner?.host === probe.host && typeof owner.pid === "number" && probe.gone(owner.pid);
}

/**
 * 止まった実行の印を消す。読んでから消すまでの間にほかの実行が印を作り直しても消さないよう、消すのは
 * `<印>.takeover` を排他で作れた 1 つだけにし、作った後に読み直して、中身が同じときだけ消す。消せたら true
 */
function removeStale(lockPath: string, stale: string): boolean {
  const takeover = `${lockPath}${TAKEOVER_SUFFIX}`;
  try {
    createLockFile(takeover, lockContent("takeover"));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EEXIST" && code !== "EPERM") throw error;
    return false;
  }
  try {
    if (readLock(lockPath) !== stale) return false;
    unlinkSync(lockPath);
    released.delete(stale);
    return true;
  } catch {
    return false;
  } finally {
    try {
      unlinkSync(takeover);
    } catch {
      // 残れば、以後は引き継がない。時間切れの案内で場所を示す
    }
  }
}

/** 自動マージの時間切れの見出し。上限は分に丸めず、「3 分 12 秒」の形で出す（#362） */
export function formatMergeTimeoutHeadline(timeoutMs: number): string {
  return `マージできる状態になるのを時間の上限（${formatDuration(timeoutMs)}）まで待ちました`;
}

export type MergeLock = { readonly waitedMs: number; release(): Promise<void> };

/**
 * マージの順番を取る。印のファイルを排他で作れたら返し、作れなければ消えるまで待つ。
 * 作ったプロセスがもういない印（止まった実行が残したもの）は消して取り直す。timeoutMs を過ぎたら null。
 *
 * 持ち主は、PID だけでなく開始時刻でも見分ける（PID は使い回される。decisions.md「#468」）。開始時刻を OS に聞くのは、
 * 初めて見た印と、諦める直前だけにする
 */
export async function acquireMergeLock(
  lockPath: string,
  runId: string,
  timing: Pick<MergeTiming, "pollMs" | "timeoutMs">,
  onWait: (holder: string) => void = () => {},
  clock: Clock = systemClock,
  warn: (text: string) => void = (text) => void process.stderr.write(`okloom: ${text}\n`),
): Promise<MergeLock | null> {
  const started = clock.now();
  let told = false;
  let judged: string | null = null;
  for (;;) {
    const content = lockContent(runId);
    try {
      createLockFile(lockPath, content);
      return {
        waitedMs: clock.now() - started,
        release: async () => {
          if (await releaseFile(lockPath, content, clock)) return;
          // 決まった結末は変えない。残った印は、この実行が終われば、次に順番を取る実行が消す
          released.add(content);
          warn(
            `自動マージの順番の印 ${lockPath} を外せませんでした。この okloom が終われば、次の実行が引き継ぎます。引き継がれなければ、このファイルを消してください`,
          );
        },
      };
    } catch (error) {
      // Windows では、消している途中のファイルを作ろうとすると EPERM になる
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST" && code !== "EPERM") throw error;
    }
    const held = readLock(lockPath);
    const giveUp = clock.now() - started >= timing.timeoutMs;
    if (held !== null && isStale(held, held !== judged || giveUp) && removeStale(lockPath, held)) {
      continue;
    }
    judged = held;
    // 持ち主は、時間の上限を確かめる前に知らせる（上限を過ぎて諦めるときも、誰を待っていたかを残す）
    if (!told) {
      let holder = "";
      try {
        holder = (JSON.parse(held ?? "") as Partial<LockOwner>).runId ?? "";
      } catch {
        // 読めなくても待つ
      }
      onWait(holder);
      told = true;
    }
    if (giveUp) return null;
    await clock.sleep(timing.pollMs);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---- 置き場所（GitHub・GitLab）の状態からの判断 ----

export type MergeStep =
  | { readonly kind: "merge" }
  /** protection は、来るはずの CI を待っていないのにブランチ保護で止められているとき。次の巡も同じなら人に回す */
  | { readonly kind: "wait"; readonly reason: string; readonly protection?: true }
  /** ベースが進んで、PR がベースの先端を含まなくなった */
  | { readonly kind: "base_moved" }
  /** 人が止めた（ラベル・閉じた・下書き・人がマージした） */
  | { readonly kind: "stop"; readonly reason: string }
  | {
      readonly kind: "hand_off";
      readonly outcome: MergeRoundOutcome;
      readonly reason: string;
    };

/**
 * PR の状態から、次にすることを決める。headCommit は push した（判定した）コミット、baseBranch は実行の対象のブランチ、ci は来るはずの CI が
 * そろって終わったか（ci-expectation.ts の ciProgress）、protectedBefore は、前の巡も同じ head でブランチ保護に止められていたか
 * （置き場所がマージできるかを決め直すのは、チェックが終わるより遅れることがある）
 */
export function nextMergeStep(
  view: PullRequestView,
  expected: {
    readonly headCommit: string;
    readonly baseBranch: string;
    readonly ci: CiProgress;
    readonly protectedBefore?: boolean;
  },
): MergeStep {
  if (view.state === "MERGED") return { kind: "stop", reason: "PR はすでにマージされていました" };
  if (view.state !== "OPEN") return { kind: "stop", reason: "PR が閉じられていました" };
  if (view.labels.includes(LABEL_NEEDS_REVIEW)) {
    return { kind: "stop", reason: `PR に \`${LABEL_NEEDS_REVIEW}\` が付いていました` };
  }
  if (view.isDraft) return { kind: "stop", reason: "PR が下書きに戻されていました" };
  if (view.baseRefName !== expected.baseBranch) {
    return { kind: "stop", reason: `PR のベースが ${view.baseRefName} に変えられていました` };
  }
  if (view.mergeStateStatus === MERGE_IN_PROGRESS) {
    return { kind: "wait", reason: "置き場所がマージを処理しているのを待っています" };
  }
  if (expected.ci.kind === "hand_off") {
    return { kind: "hand_off", outcome: "escalated", reason: expected.ci.reason };
  }
  if (view.headRefOid !== expected.headCommit) {
    return { kind: "wait", reason: "置き場所が PR の head の更新を反映するのを待っています" };
  }
  const failed = view.checks.filter((check) => check.bucket === "fail");
  if (failed.length > 0) {
    return {
      kind: "hand_off",
      outcome: "checks_failed",
      reason: `CI のチェックが落ちました: ${failed.map((check) => check.name).join("、")}`,
    };
  }
  if (expected.ci.kind === "fail") {
    return { kind: "hand_off", outcome: "checks_failed", reason: expected.ci.reason };
  }
  const pending = view.checks.filter((check) => check.bucket === "pending");
  if (pending.length > 0) {
    return {
      kind: "wait",
      reason: `CI のチェックを待っています: ${pending.map((check) => check.name).join("、")}`,
    };
  }
  switch (view.mergeStateStatus) {
    case "BEHIND":
    case "DIRTY":
      return { kind: "base_moved" };
    case "BLOCKED":
      if (view.reviewDecision === "CHANGES_REQUESTED") {
        return {
          kind: "hand_off",
          outcome: "escalated",
          reason: "レビューで変更が求められ、ブランチ保護でマージが止められています",
        };
      }
      // 来るはずの CI は待つ。来るかが分からないだけなら、レビュー待ちなどで止められているとみて数える
      if (expected.ci.kind === "wait" && expected.ci.uncertain !== true) {
        return { kind: "wait", reason: expected.ci.reason };
      }
      if (view.reviewDecision === "REVIEW_REQUIRED") {
        const ci =
          expected.ci.kind === "wait" ? "CI が来るかは分からず" : "待つチェックはありませんが";
        const reason = `${ci}、ブランチ保護でマージが止められています（必要なレビュー・会話の解決など）`;
        return expected.protectedBefore === true
          ? { kind: "hand_off", outcome: "escalated", reason }
          : { kind: "wait", reason, protection: true };
      }
      return { kind: "wait", reason: "ブランチ保護が求める条件（チェックなど）を待っています" };
    case "UNKNOWN":
      return { kind: "wait", reason: "置き場所がマージできるかを確かめるのを待っています" };
    case "DRAFT":
      return { kind: "stop", reason: "PR が下書きに戻されていました" };
  }
  if (expected.ci.kind === "wait") return { kind: "wait", reason: expected.ci.reason };
  return { kind: "merge" };
}

/** マージの操作を送ってよい mergeStateStatus */
const READY_STATES = new Set(["CLEAN", "UNSTABLE", "HAS_HOOKS"]);

/**
 * マージの操作を送る直前に読み直した PR が、まだ送ってよい状態か。違えば理由（送らずに、次の巡で判断し直す）
 */
export function notReadyReason(
  peek: PullRequestPeek,
  expected: {
    readonly headCommit: string;
    readonly baseBranch: string;
    /** この巡で先に読んだ状態 */
    readonly mergeStateStatus: string;
  },
): string | null {
  const ready =
    peek.state === "OPEN" &&
    !peek.isDraft &&
    !peek.labels.includes(LABEL_NEEDS_REVIEW) &&
    peek.baseRefName === expected.baseBranch &&
    peek.headRefOid === expected.headCommit &&
    peek.mergeStateStatus === expected.mergeStateStatus &&
    READY_STATES.has(peek.mergeStateStatus);
  return ready
    ? null
    : `マージの直前に読み直すと、PR の状態が変わっていました（${peek.state}・${peek.mergeStateStatus}）`;
}

/** マージの操作を送った後に、PR を読み直して分かったこと */
export type MergeResult =
  | { readonly kind: "merged"; readonly mergeCommit: string | null }
  /** 判定したコミットか対象のブランチと違う形でマージされていた */
  | { readonly kind: "elsewhere"; readonly reason: string }
  | { readonly kind: "closed"; readonly reason: string }
  /** 開いたまま。stopped は、読み直す間に見つけた緊急停止の理由 */
  | { readonly kind: "open"; readonly stopped: string | null }
  | { readonly kind: "unknown"; readonly error: string };

/**
 * マージの操作を送った後に、PR を読み直して事実を確かめる（decisions.md「#467」）。置き場所の中でマージがまだ
 * 進んでいることがあるので、マージされたか閉じられたと分かるまで、MERGE_RESULT_READS 回まで読む。緊急停止の合図
 * （stop。読めなかっただけのものは含めない）があれば、待たずにあと 1 回だけ読んで終える。操作は送った後なので、
 * 読み直しのどの例外も投げずに unknown にする
 */
export async function readMergeResult(options: {
  readonly view: () => PullRequestPeek;
  readonly headCommit: string;
  readonly baseBranch: string;
  readonly pollMs: number;
  readonly stop: () => string | null;
  readonly clock: Clock;
}): Promise<MergeResult> {
  const { headCommit, baseBranch, clock } = options;
  const read = (): MergeResult => {
    let view: PullRequestPeek;
    try {
      view = options.view();
    } catch (error) {
      return { kind: "unknown", error: `PR を読めません: ${afterMergeProblem(error)}` };
    }
    if (view.state === "MERGED") {
      if (view.headRefOid === headCommit && view.baseRefName === baseBranch) {
        return { kind: "merged", mergeCommit: view.mergeCommit };
      }
      return {
        kind: "elsewhere",
        reason: `PR は、Okloom が判定したものと違う形でマージされていました（head：${view.headRefOid.slice(0, 7)}、ベース：${view.baseRefName}）`,
      };
    }
    if (view.state !== "OPEN") return { kind: "closed", reason: "PR が閉じられていました" };
    if (view.mergeStateStatus === MERGE_IN_PROGRESS) {
      return { kind: "unknown", error: "置き場所がまだマージを処理しています" };
    }
    return { kind: "open", stopped: null };
  };
  let stopped: string | null = null;
  for (let reads = 1; ; reads++) {
    const result = read();
    if (result.kind !== "open" && result.kind !== "unknown") return result;
    if (stopped !== null || reads >= MERGE_RESULT_READS) {
      return result.kind === "open" ? { kind: "open", stopped } : result;
    }
    stopped = options.stop();
    if (stopped === null) await clock.sleep(options.pollMs);
  }
}

// ---- 自動マージ ----

class MergeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MergeError";
  }
}

function git(args: readonly string[], cwd: string): string {
  const result = runGit(args, {
    cwd,
  });
  if (result.error !== undefined) {
    throw new MergeError(`git を起動できません: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new MergeError(
      `git ${args.join(" ")} が失敗しました（終了コード ${result.status}）: ${result.stderr.trim() || result.stdout.trim()}`,
    );
  }
  return result.stdout.trim();
}

/** 実行記録に残すエラーの文の上限（文字）。長いエラー出力は前後を残して切り詰める */
export const MERGE_ERROR_MAX_CHARS = 4000;

/** エラーの文を上限まで切り詰める。先頭（操作と終了コード）と末尾（エラー出力の結び）を残す */
export function clipError(message: string): string {
  // 切ると秘密の途中で切れて見分けられなくなるので、先に伏せる
  const text = redactBeforeCut(message.trim());
  if (text.length <= MERGE_ERROR_MAX_CHARS) return text;
  const half = MERGE_ERROR_MAX_CHARS / 2;
  return `${text.slice(0, half)}\n…（${text.length - MERGE_ERROR_MAX_CHARS} 文字を省略）…\n${text.slice(-half)}`;
}

function isAncestor(ancestor: string, commit: string, cwd: string): boolean {
  const result = runGit(["merge-base", "--is-ancestor", ancestor, commit], {
    cwd,
  });
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new MergeError(`git merge-base --is-ancestor ${ancestor} ${commit} が失敗しました`);
}

/** リモートのブランチの先端。無ければ null */
function remoteHead(branch: string, cwd: string): string | null {
  const out = git(["ls-remote", REMOTE, `refs/heads/${branch}`], cwd);
  return out === "" ? null : (out.split(/\s/)[0] ?? null);
}

/** CI を待つ材料を持たない置き場所での判定 */
const NO_FORGE_CI: CiExpectation = {
  verdict: "none",
  requiredChecks: [],
  workflows: [],
  pushWorkflows: [],
  countsPush: false,
  unnamed: { pullRequest: 0, push: 0, knownNames: [] },
  removed: [],
  reasons: ["Issue と PR の置き場所が CI を待つ機能を持ちません"],
};

/**
 * push したコミットに CI が来るはずかを決める材料を読む（ci-expectation.ts）。必須チェックは置き場所の口の ci で、ワークフローと
 * 外部の CI の定義とコミットのメッセージは git で、そのコミットから読む。base は、取り込んだベースのコミット（PR で
 * なくなった CI の定義を見分ける）
 */
export function readCiExpectation(
  options: Pick<AutoMergeOptions, "forge" | "worktree" | "baseBranch" | "branch">,
  base: string,
  commit: string,
): CiExpectation {
  const ci = options.forge.ci;
  // CI を待つ材料を持たない置き場所（口の任意の機能。forge.ts）では、CI は来ないものとして待たない
  if (ci === undefined) return NO_FORGE_CI;
  let required: RequiredChecksRead;
  try {
    required = { ok: true, names: ci.requiredStatusChecks(options.baseBranch) };
  } catch (error) {
    if (!(error instanceof ForgeError)) throw error;
    required = { ok: false, error: error.message };
  }
  // CI の定義の読み方は置き場所ごと（GitHub Actions・GitLab CI。ci-expectation.ts の CiDefinitions）
  const definitions = ci.definitions;
  const filesAt = (ref: string): string[] =>
    git(["ls-tree", "-r", "-z", "--name-only", ref, "--", ...definitions.paths()], options.worktree)
      .split("\0")
      .filter((file) => file !== "");
  const files = filesAt(commit);
  const workflows = definitions.triggers(
    files,
    // git show はパスがファイルとしてもあるかを調べ、Windows の長い worktree のパスで失敗する
    (file) => git(["cat-file", "blob", `${commit}:${file}`], options.worktree),
    options.baseBranch,
    options.branch,
  );
  return judgeCiExpectation({
    required,
    workflows,
    externalCi: definitions.externalCi(files),
    removed: definitions.definitionFiles(filesAt(base)).filter((file) => !files.includes(file)),
    skipCi: definitions.skipCi(git(["log", "-1", "--format=%B", commit, "--"], options.worktree)),
    definitions,
  });
}

/** run.json に残す ①② の要約 */
export function summarizeGate(dir: string, gate: GateResult): GateSummary {
  return {
    dir,
    ok: gate.ok,
    stage: gate.failure?.stage ?? null,
    kind: gate.failure?.kind ?? null,
    reason: gate.failure?.reason ?? null,
    durationMs: gate.durationMs,
    stages: stageTimesOf(gate),
    ...(gate.rewrites.length === 0 ? {} : { rewrites: gate.rewrites }),
    e2eRetry:
      gate.e2eRetry === null
        ? null
        : {
            passed: gate.e2eRetry.passed,
            kind: gate.e2eRetry.firstFailure.kind,
            reason: gate.e2eRetry.firstFailure.reason,
            logFile: gate.e2eRetry.firstFailure.logFile,
          },
    reproduction:
      gate.reproduction === null
        ? null
        : {
            confirmed: gate.reproduction.confirmed,
            tests: gate.reproduction.tests.map((test) => test.path),
            baseLogFile: gate.reproduction.baseFailure?.logFile ?? null,
            afterFixLogFile: gate.reproduction.afterFix?.logFile ?? null,
          },
  };
}

/** 検証ゲートのコマンドを動かして落ちたとき、渡さなかった LLM の鍵があれば端末にだけ知らせる（docs/decisions.md「#460」） */
function noteWithheldKeys(
  gate: GateResult,
  { env, output }: Pick<AutoMergeOptions, "env" | "output">,
): void {
  const note = gate.commands.length > 0 ? withheldKeysNote(env) : null;
  if (note !== null) output.stderr(`okloom: ${note}\n`);
}

export type AutoMergeOptions = {
  readonly runId: string;
  /**
   * 緊急停止の合図を読む（stop.ts。decisions.md「M7 #227」）。止まっていれば理由、そうでなければ null。各巡の前・
   * CI を待つたび・マージの直前に呼ぶ。止まっていれば、マージせずに PR に okloom:needs-review を付けて人に回す
   * （結末は stopped）。省略時は読まない
   */
  readonly stop?: () => string | null;
  readonly repoRoot: string;
  /** Okloom の worktree。取り込みと検証はここで行う */
  readonly worktree: string;
  readonly projectDir: string;
  readonly baseBranch: string;
  /** PR の head のブランチ */
  readonly branch: string;
  /** 合格して push したコミット */
  readonly headCommit: string;
  readonly issueNumber: number;
  /** 取り込んだときの Issue の題名と本文の指紋（trust.ts の issueDigest） */
  readonly issueDigest: string;
  /** 障害の Issue の質問への答えに使ったコメント（decisions.md「M6 #201」）。なければ空 */
  readonly issueAnswers: readonly AnswerRef[];
  /** PR の URL */
  readonly pullRequest: string;
  readonly runDir: string;
  /** 最初の判定の ② の結果。ベースが動いておらず ①② を回し直さないときに、承認判定に使う */
  readonly e2e: { readonly passedCommands: number; readonly evidenceFiles: number };
  /**
   * ランナーが記録し直した現在の動作の記録（decisions.md「M3 #103」）。①② を回し直すとき、中身が同じなら
   * 保護されたパスの変更に数えない。記録し直していなければ null
   */
  readonly recordedBaseline: RecordedBaseline | null;
  /** 実行を始めたときのベースのコミットで、検証の段が書き換えたファイル（rewrites.ts） */
  readonly baseRewrites: BaseRewrites | null;
  /**
   * 評価役が Issue の求める変化と判定した E2E のテストの変更（decisions.md「M4 #88」）。①② を回し直すとき、
   * 中身が同じなら保護されたパスの変更に数えない。最新のベースと混ざって中身が変われば、保護されたパスで落ちて人に回る
   */
  readonly judgedE2eTests: readonly JudgedE2eTest[];
  /**
   * 依存の脆弱性の対応（#298）なら、アラートの印（run.json の vulnerability）。マージの直前の承認判定で、最新のベースと
   * マージするコミットの lock ファイルを確かめ直す。ほかの実行は null か省略
   */
  readonly vulnerability?: VulnerabilityRecord | null;
  /**
   * 検証の記録のトレーラー（verification.ts の formatVerificationTrailers。`Okloom-Run` を含む）。
   * squash でできるコミットの本文に書く
   */
  readonly trailers: string;
  readonly env: NodeJS.ProcessEnv;
  readonly forge: Forge;
  readonly output: Output;
  readonly timing: MergeTiming;
  /** 結末を実行記録に残す。マージの順番の印を放す前に呼ぶ（次の実行が進む前に事実を残す。decisions.md「#467」） */
  readonly keep?: ((merge: MergeRecord) => void) | undefined;
  /**
   * 読めた緊急停止の合図だけの理由（置き場所の合図を読めなかっただけなら null）。マージの操作を送った後は止めるものが
   * ないので、結果の読み直しを待つかどうかだけに使う（#467）
   */
  readonly confirmedStop?: (() => string | null) | undefined;
  /**
   * 緊急停止を理由に自動マージを止めると決めたときに呼ぶ。合図を見つけても、人が閉じた・別の形でマージしたなど、ほかの
   * 理由で終わるときは呼ばない（#467）
   */
  readonly halted?: (() => void) | undefined;
  /** PR に人へ回す知らせを書くとき呼ぶ */
  readonly told?: (() => void) | undefined;
  /** マージの結果を読み直すときに待つ時計。省略時は本物 */
  readonly clock?: Clock;
  /**
   * 検証ゲートの E2E の順番（gate.ts の E2eTurn。decisions.md「M5 #168」）。同じ okloom run の中で同時に動く
   * ほかの Issue の検証ゲートと E2E が重ならないようにする。省略時は順番を取らない
   */
  readonly e2eTurn?: E2eTurn | undefined;
  /**
   * 別の clone・別のマシンの実行と共有する順番の印（remote-lock.ts。decisions.md「#334」）。省略時は clone の中の
   * 順番（merge.lock）だけを守る
   */
  readonly locks?: LockStore | undefined;
  /** 起動した人（印の持ち主に書く） */
  readonly by?: string | null | undefined;
  /**
   * 回し直す ①② を包むサンドボックス（この実行のセッション。docs/decisions.md「#372」）と、セッションを開いたときの設定。
   * 最新のベースの設定が違えば、古い設定で動かさずに人に回す。null なら包まない
   */
  readonly sandbox: {
    readonly session: SandboxSession;
    readonly mode: Mode;
    readonly settings: SandboxSettings;
  } | null;
};

/** 最新のベースのサンドボックスの設定が、セッションを開いたときと違うか。どちらも off なら許可の違いは効かない */
function sandboxSettingsChanged(options: AutoMergeOptions, base: string): boolean {
  if (options.sandbox === null) return false;
  const { mode, settings } = options.sandbox;
  try {
    const latest = readConfigAtRef({
      repoDir: checkedCwd(options.worktree),
      ref: base,
      projectDir: options.projectDir,
    });
    if (mode === "off" && latest.modes.sandbox === "off") return false;
    return latest.modes.sandbox !== mode || !isDeepStrictEqual(latest.sandbox, settings);
  } catch (error) {
    // 設定が読めないことは、次の検証ゲートが config の段で落として理由を出す
    if (error instanceof ConfigError) return false;
    throw error;
  }
}

/** 順番の印を取れない失敗。待っている間に clone の git の設定が変わったときも、PR を人に回す（docs/decisions.md「#446」） */
const isLockFailure = (error: unknown): error is Error =>
  error instanceof LockError ||
  error instanceof WorktreeChangedError ||
  error instanceof GitObjectError ||
  logWriteErrorOf(error) !== null;

/** PR や Issue に書けなかったときの文。置き場所かディスクの側の理由でなければ、そのまま投げる */
function unwrittenReason(error: unknown): string {
  const unwritable = logWriteErrorOf(error);
  if (unwritable !== null) return unwritable.message;
  if (!(error instanceof ForgeError)) throw error;
  return error.message;
}

/** マージした後に起きた例外の文。マージは済んでいるので、どの例外でも投げずに、確かめられなかったことにする */
const afterMergeProblem = (error: unknown): string =>
  (logWriteErrorOf(error) ?? (error instanceof Error ? error : new Error(String(error)))).message;

/** 持ち主の表示。読めなければ、読めないことを示す */
function shownHolder(locks: LockStore): string {
  try {
    return formatOwner(locks.holder(MERGE_LOCK_NAME) ?? null);
  } catch (error) {
    if (!isLockFailure(error)) throw error;
    return formatOwner(null);
  }
}

/** 自動マージを行い、結末を返す。人に回す・Issue を作るところまでここで行う */
export async function autoMerge(options: AutoMergeOptions): Promise<MergeRecord> {
  const { forge, output, pullRequest, timing } = options;
  const startedAt = new Date();
  const rounds: MergeRoundRecord[] = [];
  const done = (
    status: MergeStatus,
    reason: string | null,
    rest: Partial<Pick<MergeRecord, "mergeCommit" | "afterMerge" | "lockWaitMs">> = {},
  ): MergeRecord => ({
    status,
    reason,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    lockWaitMs: rest.lockWaitMs ?? 0,
    rounds,
    mergeCommit: rest.mergeCommit ?? null,
    afterMerge: rest.afterMerge ?? null,
  });
  /** PR に印を付けて理由をコメントし、人に回す */
  const handOff = (reason: string, details: string, lockWaitMs: number): MergeRecord => {
    output.stdout(`自動マージをやめ、PR を人に回します: ${reason}\n`);
    options.told?.();
    settlePullRequest(
      forge,
      pullRequest,
      formatMergeHandOffComment({ runId: options.runId, reason, details, rounds }),
      output.stderr,
    );
    return done("needs_review", reason, { lockWaitMs });
  };

  const lockPath = join(dirname(options.runDir), "..", MERGE_LOCK_FILE);
  let lock: MergeLock | null;
  try {
    lock = await acquireMergeLock(lockPath, options.runId, timing, (holder) =>
      output.stdout(
        `ほかの実行（${holder || "不明"}）のマージが終わるのを待っています（${lockPath}）\n`,
      ),
    );
  } catch (error) {
    const unwritable = logWriteErrorOf(error);
    if (unwritable === null) throw error;
    output.stderr(`okloom: ${unwritable.message}\n`);
    return handOff(
      "自動マージの順番の印を取れませんでした",
      unwritable.message,
      Date.now() - startedAt.getTime(),
    );
  }
  if (lock === null) {
    return handOff(
      "ほかの実行のマージが時間の上限までに終わりませんでした",
      `順番の印：\`${lockPath}\`。残っている実行が止まっていれば、この印と、あれば \`${lockPath}${TAKEOVER_SUFFIX}\`（止まった実行の印を消す間だけ置く印）を消してください。`,
      Date.now() - startedAt.getTime(),
    );
  }
  try {
    // 別の clone・別のマシンの実行とも順番を守る（decisions.md「#334」）。clone の中の順番を取った後に、origin の印を取る
    let shared: WaitedLock | null = null;
    if (options.locks !== undefined) {
      const { locks } = options;
      try {
        shared = await waitForLock(
          locks,
          MERGE_LOCK_NAME,
          { runId: options.runId, takenAt: new Date().toISOString(), by: options.by ?? null },
          timing,
          (owner) =>
            output.stdout(
              `ほかの実行（${formatOwner(owner)}）のマージが終わるのを待っています（${locks.where(MERGE_LOCK_NAME)}）\n`,
            ),
        );
      } catch (error) {
        if (!isLockFailure(error)) throw error;
        return handOff(
          "自動マージの順番の印を取れませんでした",
          clipError((logWriteErrorOf(error) ?? error).message),
          Date.now() - startedAt.getTime(),
        );
      }
      if (shared === null) {
        return handOff(
          "ほかの実行のマージが時間の上限までに終わりませんでした",
          `順番の印：\`${locks.where(MERGE_LOCK_NAME)}\`（${shownHolder(locks)}）。残っている実行が止まっていれば、\`okloom clean --merge-lock\` で印を消してください。`,
          Date.now() - startedAt.getTime(),
        );
      }
    }
    // 順番待ちは、マージを始めた時刻（startedAt）から順番を取った時刻までにする。startedAt + lockWaitMs が
    // 順番を取った時刻になり、先の実行の finishedAt（放す前に記録する）より前にならない
    const lockWaitMs = Date.now() - startedAt.getTime();
    try {
      const merge = await mergeRounds(options, rounds, lockWaitMs, done, handOff);
      options.keep?.(merge);
      return merge;
    } finally {
      try {
        await shared?.release();
      } catch (error) {
        // 決まった結末は変えない
        output.stderr(
          `okloom: 自動マージの順番の印を消せませんでした。残っていれば okloom clean --merge-lock で消してください: ${clipError((logWriteErrorOf(error) ?? (error instanceof Error ? error : new Error(String(error)))).message)}\n`,
        );
      }
    }
  } finally {
    await lock.release();
  }
}

const rulesOf = (approval: ApprovalDecision): string =>
  approval.hits.map((hit) => hit.rule).join("、");

/** PR のコメントに、当たったものも並べる規則 */
const ITEMIZED: readonly ApprovalRule[] = ["files_rewritten", "hidden_characters", "issue_edited"];

/** 当たった規則と根拠を、PR のコメントの箇条書きにする */
const formatHits = (approval: ApprovalDecision): string =>
  approval.hits
    .flatMap((hit) => [
      `- \`${hit.rule}\`：${hit.detail}`,
      ...(ITEMIZED.includes(hit.rule) ? hit.items : []).map((item) =>
        // ファイルの名前を含むので、PR の本文と同じくコードで囲む
        hit.rule === "hidden_characters" ? `  - \`${item}\`` : `  - ${item}`,
      ),
    ])
    .join("\n");

type Done = (
  status: MergeStatus,
  reason: string | null,
  rest?: Partial<Pick<MergeRecord, "mergeCommit" | "afterMerge" | "lockWaitMs">>,
) => MergeRecord;
type HandOff = (reason: string, details: string, lockWaitMs: number) => MergeRecord;

async function mergeRounds(
  options: AutoMergeOptions,
  rounds: MergeRoundRecord[],
  lockWaitMs: number,
  done: Done,
  handOff: HandOff,
): Promise<MergeRecord> {
  const { forge, output, worktree, pullRequest, timing, projectDir } = options;
  const deadline = Date.now() + timing.timeoutMs;
  let prCommit = options.headCommit;
  /** この巡で決めた、CI が来るはずか。push の前は null */
  let ci: CiExpectation | null = null;
  const record = (
    round: Omit<MergeRoundRecord, "round" | "ci" | "error"> & { readonly error?: string },
  ): void => {
    rounds.push({ round: rounds.length + 1, ...round, ci, error: round.error ?? null });
  };
  const fail = (outcome: MergeRoundOutcome, base: string, commit: string | null) =>
    record({ base, commit, gate: null, approval: null, outcome });
  /** 緊急停止の合図があったので、マージせずに PR を人に回す */
  const halt = (
    reason: string,
    round: Omit<MergeRoundRecord, "round" | "ci" | "error" | "outcome"> & {
      readonly error?: string;
    },
  ): MergeRecord => {
    options.halted?.();
    record({ ...round, outcome: "stopped" });
    output.stdout(`緊急停止の合図があったので、自動マージを止めて PR を人に回します\n`);
    options.told?.();
    settlePullRequest(
      forge,
      pullRequest,
      [
        `Okloom は緊急停止の合図を見つけたので、この PR の自動マージを止めました（実行 ID \`${options.runId}\`）。`,
        "",
        "再開しても、Okloom はこの PR を自動ではマージしません。中身を確かめて、人がマージするか閉じてください。",
      ].join("\n"),
      output.stderr,
    );
    return done("stopped", reason, { lockWaitMs });
  };
  /** 緊急停止の合図があれば halt する。なければ null */
  const stopIfSignaled = (
    base: string,
    commit: string | null,
    gate: GateSummary | null,
    approval: ApprovalDecision | null,
  ): MergeRecord | null => {
    const reason = options.stop?.() ?? null;
    return reason === null ? null : halt(reason, { base, commit, gate, approval });
  };
  /**
   * マージの操作を送った後に、印とコメントを 1 つずつ書く。書けないものがあっても残りを書く。Issue だけが開いたまま
   * 残ることがあるので、次の実行が取り込み直さないよう、Issue の印を最初に付ける
   */
  const notifyAfterMerge = (comment: string, markPullRequest: boolean): void => {
    const { issueNumber } = options;
    const writes: [string, () => void][] = [
      [
        `Issue #${issueNumber} に ${LABEL_NEEDS_HUMAN} を付けられませんでした。次の okloom run が取り込み直すことがあるので、PR の状態と中身を確かめ、片付いていれば Issue を閉じ、そうでなければこのラベルを付けてください`,
        () => forge.editLabels(issueNumber, { add: [LABEL_NEEDS_HUMAN] }),
      ],
    ];
    if (markPullRequest) {
      writes.push([
        `PR に ${LABEL_NEEDS_REVIEW} を付けられませんでした`,
        () => forge.addPullRequestLabels(pullRequest, [LABEL_NEEDS_REVIEW]),
      ]);
    }
    writes.push([
      "PR にコメントを書けませんでした",
      () => forge.commentPullRequest(pullRequest, comment),
    ]);
    for (const [problem, write] of writes) {
      try {
        write();
      } catch (error) {
        output.stderr(`okloom: ${problem}: ${unwrittenReason(error)}\n`);
      }
    }
  };
  /** マージされたかが分からないまま、人に回す */
  const leaveUnknown = (reason: string, details: string): MergeRecord => {
    output.stderr(`okloom: ${reason}: ${details}\n`);
    notifyAfterMerge(
      formatMergeUnknownComment({
        runId: options.runId,
        issueNumber: options.issueNumber,
        reason,
        details,
      }),
      true,
    );
    return done("unknown", reason, { lockWaitMs });
  };
  /** 判定と違う形でマージされていたので、マージ後の検証も Issue を閉じる処理もせずに、人に知らせる */
  const leaveMergedElsewhere = (reason: string): MergeRecord => {
    output.stderr(`okloom: ${reason}\n`);
    notifyAfterMerge(
      formatMergedElsewhereComment({
        runId: options.runId,
        issueNumber: options.issueNumber,
        reason,
      }),
      false,
    );
    return done("stopped", reason, { lockWaitMs });
  };

  for (let round = 1; round <= MAX_MERGE_ROUNDS; round++) {
    let base = "";
    let commit: string | null = null;
    let gateSummary: GateSummary | null = null;
    let approval: ApprovalDecision | null = null;
    let mergeCommit: string | null = null;
    ci = null;
    const beforeRound = stopIfSignaled("", null, null, null);
    if (beforeRound !== null) return beforeRound;
    try {
      // 2. 最新のベースを取り込み、①② をもう一度回す
      base = fetchBranch(git, options.baseBranch, options.repoRoot);
      let e2e = options.e2e;
      // スマホの E2E で動かせなかった OS（M7 #235）。run の承認判定で人に回るので、ここに来るのは ①② をやり直したときだけ
      let rewrites: readonly StageRewrites[] = [];
      let latestBase: BaseRewrites | null = null;
      let unverifiedPlatforms: readonly { platform: string; reason: string }[] = [];
      if (isAncestor(base, prCommit, worktree)) {
        // PR はベースの先端を含んでいる。このコミットはもう ①② に合格している
        commit = prCommit;
        output.stdout(`自動マージ ${round} 巡目：ベースは PR に取り込み済みです\n`);
      } else {
        assertNoLinkedDirs(worktree, [prCommit, base]);
        git(["checkout", "--quiet", "--detach", prCommit], worktree);
        const merged = runGit(
          [
            "merge",
            "--no-ff",
            "--no-edit",
            "-m",
            `Merge ${options.baseBranch} into ${options.branch}`,
            base,
          ],
          { cwd: worktree },
        );
        if (merged.status !== 0) {
          const conflicted = runGit(["diff", "--name-only", "--diff-filter=U"], {
            cwd: worktree,
          }).stdout.trim();
          runGit(["merge", "--abort"], {
            cwd: worktree,
          });
          fail("conflict", base, null);
          const files = conflicted === "" ? [] : conflicted.split("\n");
          return handOff(
            `最新のベースブランチ（\`${base.slice(0, 7)}\`）を取り込むと衝突しました`,
            files.length > 0
              ? `衝突したファイル:\n\n${files.map((file) => `- \`${file}\``).join("\n")}`
              : `git merge の出力:\n\n${merged.stdout}${merged.stderr}`,
            lockWaitMs,
          );
        }
        commit = ownMerge(worktree, [prCommit, base]);
        output.stdout(
          `自動マージ ${round} 巡目：ベース（${base.slice(0, 7)}）を取り込みました。検証ゲートをもう一度回します\n`,
        );
        if (sandboxSettingsChanged(options, base)) {
          record({ base, commit, gate: null, approval: null, outcome: "escalated" });
          return handOff(
            "最新のベースブランチで、サンドボックスの設定（modes.sandbox か sandbox）が実行の開始時から変わっていました",
            "この実行のサンドボックスは古い設定で開いているので、検証ゲートを回し直さずに人に回します。",
            lockWaitMs,
          );
        }
        const gateDir = `merge-${round}`;
        const gate = await runGate({
          worktreeDir: worktree,
          baseRef: base,
          headCommit: commit,
          baseMoved: true,
          projectDir,
          outDir: join(options.runDir, gateDir),
          env: options.env,
          recordedBaseline: options.recordedBaseline,
          judgedE2eTests: options.judgedE2eTests,
          e2eTurn: options.e2eTurn,
          sandbox: options.sandbox?.session ?? null,
          baseRewrites: {
            known: options.baseRewrites,
            remainingMs: () => deadline - Date.now(),
          },
        });
        gateSummary = summarizeGate(gateDir, gate);
        for (const line of announceRewrites(gate.rewrites)) {
          output.stdout(`自動マージ ${round} 巡目：${line}\n`);
        }
        if (!gate.ok) {
          noteWithheldKeys(gate, options);
          record({ base, commit, gate: gateSummary, approval: null, outcome: "gate_failed" });
          return handOff(
            gate.failure.kind === "base_setup_failed"
              ? "最新のベースブランチの setup が通らないので、取り込んだ後の検証ゲートを動かせませんでした（環境かベースブランチの失敗）"
              : `最新のベースブランチを取り込んだ後の検証ゲート${isJudged(gateSummary) ? "で落ちました" : "を動かせませんでした"}`,
            formatGateFeedback(gate),
            lockWaitMs,
          );
        }
        // この後の判定・push・次の取り込みは、setup の書き換えのないコミットの中身で進める
        rewrites = gate.rewrites;
        latestBase = gate.baseRewrites ?? null;
        const fromSetup = rewrites.filter(({ stage }) => stage === "setup").flatMap(pathsOf);
        await returnToJudged(worktree, commit, fromSetup);
        e2e = {
          passedCommands: gate.commands.filter((run) => run.stage === "e2e" && run.exitCode === 0)
            .length,
          evidenceFiles: gate.evidence.length,
        };
        unverifiedPlatforms = gate.mobilePlatforms?.unverified ?? [];
      }

      // 3. 承認判定をやり直す（いまの Issue のラベル、取り込んだ後の差分、最新のベースの設定）
      // 前の検証の後に、同じ clone で動くほかの作業役がオブジェクトを変えていないことも確かめる（#438）
      verifyCommits(worktree, base, commit);
      const config = readConfigAtRef({ repoDir: checkedCwd(worktree), ref: base, projectDir });
      const readIssue = (): IssueNow =>
        readIssueNow(forge, options.issueNumber, options.issueDigest, options.issueAnswers);
      /** Issue のほかの、この巡では変わらない材料 */
      const material = {
        rules: config.approval,
        projectDir,
        changes: parseNumstat(judgedNumstat(worktree, base, commit)),
        e2e,
        unverifiedPlatforms,
        // 回し直した ①② でサンドボックスの外で動かしたコマンドがあれば人に回す（#372）
        sandboxOutside: sandboxOutsideItems(options.sandbox?.session.record()),
        sandboxUnverified: sandboxUnverifiedItems(options.sandbox?.session.record()),
        // 回し直した ①② の書き換え。実行を始めたときのベースで説明できないものは、最新のベースと比べる（#446）
        filesRewritten: rewritesToReview(
          unexplainedRewrites(rewrites, options.baseRewrites),
          latestBase,
        ),
        // 取り込んだ後の、最新のベースとの差分で確かめ直す（#481）
        hiddenCharacters: hiddenItems(hiddenChangesAt(worktree, base, commit)),
        modes: config.modes,
        profile: config.profile,
        // 依存の脆弱性の対応（#298）は、最新のベースとマージするコミットの lock ファイルで確かめ直す
        vulnerability:
          options.vulnerability === undefined || options.vulnerability === null
            ? null
            : {
                record: options.vulnerability,
                update: checkVulnerabilityUpdateAt({
                  cwd: worktree,
                  vulnerability: options.vulnerability,
                  baseCommit: base,
                  headCommit: commit,
                }),
              },
      };
      const judge = (issue: IssueNow): ApprovalDecision =>
        judgeApproval({
          ...material,
          issueLabels: issue.labels,
          issueEdit: issue.edit,
          issueClosed: issue.closed,
          // 障害の重大度とセキュリティの事案は、いまのラベルで決め直す（M6 #199）
          ...incidentApprovalInput(issue.labels, config.incident),
        });
      approval = judge(readIssue());
      if (!approval.autoMerge) {
        record({ base, commit, gate: gateSummary, approval, outcome: "escalated" });
        return handOff(
          `マージの直前の承認判定で、人に回す規則に当たりました（${rulesOf(approval)}）`,
          formatHits(approval),
          lockWaitMs,
        );
      }

      // 4. push して GitHub の CI を待つ
      if (commit !== prCommit) {
        assertReadyToPush(worktree, base, commit);
        git(["push", "--quiet", REMOTE, `${commit}:refs/heads/${options.branch}`], worktree);
        prCommit = commit;
      }
      // CI が来るはずかを、時間ではなく状態（必須チェックと、pull_request か作業ブランチへの push で動くワークフロー）で決める（M7 #244）
      const expectation = readCiExpectation(options, base, commit);
      ci = expectation;
      output.stdout(`自動マージ ${round} 巡目：${formatCiExpectation(expectation)}\n`);
      let lastWait = "";
      let protectedBefore = false;
      /** 理由を示して次の巡まで待つ。時間の上限を過ぎていれば、人に回した結末を返す */
      const pause = async (reason: string): Promise<MergeRecord | null> => {
        if (Date.now() >= deadline) {
          record({ base, commit, gate: gateSummary, approval, outcome: "timeout" });
          return handOff(
            formatMergeTimeoutHeadline(timing.timeoutMs),
            `最後の状態：${reason}`,
            lockWaitMs,
          );
        }
        if (reason !== lastWait) {
          output.stdout(`自動マージ ${round} 巡目：${reason}\n`);
          lastWait = reason;
        }
        await sleep(timing.pollMs);
        return null;
      };
      for (;;) {
        const waiting = stopIfSignaled(base, commit, gateSummary, approval);
        if (waiting !== null) return waiting;
        const view = forge.viewPullRequest(pullRequest);
        const runs =
          expectation.verdict === "none" || forge.ci === undefined
            ? []
            : forge.ci.workflowRuns(commit);
        const step = nextMergeStep(view, {
          headCommit: commit,
          baseBranch: options.baseBranch,
          ci: ciProgress(expectation, view.checks, runs),
          protectedBefore,
        });
        protectedBefore = step.kind === "wait" && step.protection === true;
        if (step.kind === "wait") {
          if (view.headRefOid !== commit && remoteHead(options.branch, worktree) !== commit) {
            const pushed = `PR の head：\`${view.headRefOid}\`、Okloom が判定したコミット：\`${commit}\``;
            record({ base, commit, gate: null, approval: null, outcome: "error", error: pushed });
            return handOff(
              "PR のブランチに、Okloom が判定していないコミットが push されました",
              pushed,
              lockWaitMs,
            );
          }
          const timedOut = await pause(step.reason);
          if (timedOut !== null) return timedOut;
          continue;
        }
        if (step.kind === "stop") {
          record({ base, commit, gate: gateSummary, approval, outcome: "stopped" });
          output.stdout(`自動マージをやめました: ${step.reason}\n`);
          return done("stopped", step.reason, { lockWaitMs });
        }
        if (step.kind === "hand_off") {
          record({ base, commit, gate: gateSummary, approval, outcome: step.outcome });
          return handOff(step.reason, "", lockWaitMs);
        }
        if (step.kind === "merge" && remoteHead(options.baseBranch, worktree) === base) {
          // CI を待つ間に人が Issue を変えていないか、読み直して承認判定をやり直す（M2 #58・#467）
          approval = judge(readIssue());
          if (!approval.autoMerge) {
            record({ base, commit, gate: gateSummary, approval, outcome: "escalated" });
            return handOff(
              `CI を待った後に Issue を読み直すと、人に回す規則に当たりました（${rulesOf(approval)}）`,
              formatHits(approval),
              lockWaitMs,
            );
          }
          const beforeMerge = stopIfSignaled(base, commit, gateSummary, approval);
          if (beforeMerge !== null) return beforeMerge;
          const notReady = notReadyReason(forge.peekPullRequest(pullRequest), {
            headCommit: commit,
            baseBranch: options.baseBranch,
            mergeStateStatus: view.mergeStateStatus,
          });
          if (notReady !== null) {
            const timedOut = await pause(notReady);
            if (timedOut !== null) return timedOut;
            continue;
          }
          // 5. マージする（PR の head が判定したコミットでなければ GitHub が断る）
          let failure: string | null = null;
          try {
            forge.mergePullRequest(pullRequest, {
              headCommit: commit,
              body: `Okloom が自動マージしました（Issue #${options.issueNumber}）。\n\n${options.trailers}\n`,
            });
          } catch (error) {
            if (!(error instanceof ForgeError)) throw error;
            failure = clipError(error.message);
          }
          if (failure !== null) {
            output.stderr(
              `okloom: マージの操作が失敗で返ったので、PR を読み直して確かめます: ${failure}\n`,
            );
          }
          // 操作の返事ではなく、読み直した事実で決める（#467）。失敗で返ってもマージされていることがあり、成功で返っても
          // マージキューに入っただけのことがある
          const result = await readMergeResult({
            view: () => forge.peekPullRequest(pullRequest),
            headCommit: commit,
            baseBranch: options.baseBranch,
            pollMs: timing.pollMs,
            stop: () => options.confirmedStop?.() ?? null,
            clock: options.clock ?? systemClock,
          });
          const at = {
            base,
            commit,
            gate: gateSummary,
            approval,
            ...(failure === null ? {} : { error: failure }),
          };
          if (result.kind === "closed") {
            record({ ...at, outcome: "stopped" });
            output.stdout(`自動マージをやめました: ${result.reason}\n`);
            return done("stopped", result.reason, { lockWaitMs });
          }
          if (result.kind === "elsewhere") {
            record({ ...at, outcome: "stopped" });
            return leaveMergedElsewhere(result.reason);
          }
          if (result.kind === "open" && failure !== null) {
            if (result.stopped !== null) return halt(result.stopped, at);
            throw new MergeError(
              `${failure}\n読み直した時点では、PR は開いたままで、マージされていませんでした`,
            );
          }
          if (result.kind !== "merged") {
            const reason =
              failure !== null
                ? "マージの操作が失敗で返り、読み直しても、PR がマージされたかを確かめられませんでした"
                : result.kind === "open"
                  ? "マージの操作は受け付けられましたが、PR はまだマージされていません"
                  : "マージの操作は受け付けられましたが、PR がマージされたかを確かめられませんでした";
            const last =
              result.kind === "open"
                ? "読み直した時点では、PR は開いたままでした（マージキューに入ったなど）"
                : result.error;
            const error = clipError([failure, last].filter((line) => line !== null).join("\n"));
            record({ ...at, outcome: "error", error });
            return leaveUnknown(reason, error);
          }
          record({ ...at, outcome: "merged" });
          mergeCommit = result.mergeCommit;
          if (failure !== null) output.stdout("読み直すと、判定したコミットでマージ済みでした\n");
          output.stdout(`PR をマージしました（${mergeCommit?.slice(0, 7) ?? "コミットは不明"}）\n`);
          return await checkAfterMerge(options, mergeCommit, lockWaitMs, done);
        }
        // ベースが進んだ。取り込み直す
        record({ base, commit, gate: gateSummary, approval, outcome: "base_moved" });
        output.stdout(`自動マージ ${round} 巡目：ベースが進んだので、取り込み直します\n`);
        break;
      }
    } catch (error) {
      // マージした後の失敗は、マージしなかったことにしない（checkAfterMerge が受けられなかったもの）
      if (rounds.at(-1)?.outcome === "merged") {
        const reason = `マージ後のベースブランチを確かめられませんでした: ${afterMergeProblem(error)}`;
        return done("base_failed", reason, {
          lockWaitMs,
          mergeCommit: mergeCommit ?? "",
          afterMerge: { commit: mergeCommit ?? "", gate: null, issue: null },
        });
      }
      if (
        !(
          error instanceof MergeError ||
          error instanceof WorktreeLinksError ||
          error instanceof WorktreeChangedError ||
          error instanceof GitObjectError ||
          error instanceof ForgeError ||
          error instanceof ConfigError ||
          error instanceof CacheUnusableError ||
          logWriteErrorOf(error) !== null
        )
      ) {
        throw error;
      }
      // 失敗した操作と元のエラーの文を、PR のコメントだけでなく実行記録と標準エラーにも残す（M7 #286）
      const detail = clipError((logWriteErrorOf(error) ?? (error as Error)).message);
      record({ base, commit, gate: gateSummary, approval, outcome: "error", error: detail });
      output.stderr(`okloom: 自動マージの途中で失敗しました: ${detail}\n`);
      return handOff("自動マージの途中で失敗しました", detail, lockWaitMs);
    }
  }
  return handOff(
    `ベースブランチが進み続け、${MAX_MERGE_ROUNDS} 回取り込み直してもマージできませんでした`,
    "",
    lockWaitMs,
  );
}

/** 6. マージの後、ベースブランチの先端でもう一度 ①② を回す。落ちたか、確かめられなければ Issue を作る */
export async function checkAfterMerge(
  options: AutoMergeOptions,
  mergedAs: string | null,
  lockWaitMs: number,
  done: Done,
): Promise<MergeRecord> {
  const { forge, output, worktree } = options;
  // マージでできたコミットを GitHub から読めなければ、マージ直後のベースの先端で代える
  let mergeCommit = mergedAs ?? "";
  let commit = mergeCommit;
  let gate: GateResult | null = null;
  let failure: string;
  /** 検証ゲートの判定が出たか。環境の失敗や git の設定の変化で動かせなかったものを、「落ちた」と書かないため（#446） */
  let judged = false;
  try {
    commit = fetchBranch(git, options.baseBranch, options.repoRoot);
    if (mergeCommit === "") mergeCommit = commit;
    assertNoLinkedDirs(worktree, [commit]);
    git(["checkout", "--quiet", "--detach", commit], worktree);
    output.stdout(
      `マージ後のベースブランチ（${commit.slice(0, 7)}）で、検証ゲートをもう一度回します\n`,
    );
    gate = await runGate({
      worktreeDir: worktree,
      baseRef: commit,
      headCommit: commit,
      baseMoved: true,
      projectDir: options.projectDir,
      outDir: join(options.runDir, AFTER_MERGE_GATE_DIR),
      env: options.env,
      e2eTurn: options.e2eTurn,
      sandbox: options.sandbox?.session ?? null,
    });
    for (const line of announceRewrites(gate.rewrites)) output.stdout(`マージ後：${line}\n`);
    if (gate.ok) {
      output.stdout("マージ後のベースブランチは検証ゲートに合格しました\n");
      return done("merged", null, {
        lockWaitMs,
        mergeCommit,
        afterMerge: { commit, gate: summarizeGate(AFTER_MERGE_GATE_DIR, gate), issue: null },
      });
    }
    noteWithheldKeys(gate, options);
    judged = isJudged(gate.failure);
    failure = formatGateFeedback(gate);
  } catch (error) {
    failure = `検証ゲートを動かせませんでした: ${afterMergeProblem(error)}`;
  }
  const place = `マージ後のベースブランチ（${options.baseBranch}、${commit.slice(0, 7)}）`;
  const reason = judged
    ? `${place}の検証ゲートで落ちました`
    : `${place}の検証ゲートを動かせず、確かめられませんでした`;
  let issue: string | null = null;
  try {
    issue = forge.createIssue({
      ...formatBaseFailedIssue({
        runId: options.runId,
        baseBranch: options.baseBranch,
        commit,
        mergeCommit,
        pullRequest: options.pullRequest,
        issueNumber: options.issueNumber,
        failure,
        judged,
      }),
      labels: [LABEL_NEEDS_HUMAN],
    });
    output.stderr(`${reason}。Issue を作りました: ${issue}\n`);
  } catch (error) {
    output.stderr(`${reason}。Issue を作れませんでした: ${afterMergeProblem(error)}\n`);
  }
  return done("base_failed", reason, {
    lockWaitMs,
    mergeCommit,
    afterMerge: {
      commit,
      gate: gate === null ? null : summarizeGate(AFTER_MERGE_GATE_DIR, gate),
      issue,
    },
  });
}

/** マージ後のベースブランチの検証の出力先（実行記録のディレクトリの下） */
export const AFTER_MERGE_GATE_DIR = "after-merge";
