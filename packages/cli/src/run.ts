/**
 * `okloom run`：ラベルの付いた Issue を 1 件取り込み、作業役に実装させ、検証に合格したら PR を作る。
 *
 * 1. リモートのベースブランチを fetch し、ベースのコミットを確定する。設定はそのコミットから読む
 * 2. 設定のラベルがすべて付いた、開いている Issue を番号の小さい順に見る。取り込み中・人に回した
 *    印の付いたものと、Okloom の PR が開いているものは飛ばす。題名か本文を書き込み権限のない人が
 *    書いた Issue（trust.ts）と、見出しの足りない Issue は、理由をコメントして人に回す。作業役と
 *    評価役には、権限を確かめたときに読んだ題名と本文を渡す
 * 3. 取り込み中の印を付け、ベースのコミットから新しいブランチと worktree を作る
 * 4. 作業役を `claude -p` で起動し、終わるまで待つ。作業役はコミットまで行う
 * 5. 検証ゲート ①②（gate.ts）、合格なら ③ 評価役（evaluator.ts）で判定する。段ごとのモード（設定の modes。
 *    off・observe・enforce）に従い、observe の段で落ちたものは止めずに試行の記録（observed）に残す
 * 6. 不合格なら、落ちた理由を渡して同じ worktree で作業役を新しく起動し直す（4 に戻る）。
 *    不合格が設定の maxFailures 回に達したか、作業役には直せない理由で止まったら、各回の理由を
 *    Issue にコメントして人に回す
 *    作業役・評価役の起動には、Issue 1 件あたりの費用と時間の残り（budget.ts）を上限として渡し、
 *    プロンプトにも書く。作業役・ゲート・評価役の前に残りを確かめ、足りなければ人に回す
 * 7. 合格したら、Issue を読み直して取り込んだ後に変わっていないかを確かめ、承認判定（approval.ts）で
 *    自動マージしてよいか人に回すかを決め、判定したコミットを
 *    push して、判定と根拠と検証の記録（verification.ts のトレーラー）を本文に載せた PR を作る。人に回すなら PR にラベルを付ける。取り込み中の印を外す
 * 8. 自動マージしてよい PR は、1 件ずつ、最新のベースと合わせて ①② をもう一度回してからマージし、
 *    マージ後のベースブランチでも ①② を回す（merge.ts）。`--no-merge` なら PR を作るところで止める
 */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { judgeApproval, parseNumstat } from "./approval.ts";
import {
  Budget,
  exceededBy,
  formatBudgetSection,
  formatExceededHeadline,
  launchLimits,
} from "./budget.ts";
import { type ClaudeRun, runClaude } from "./claude.ts";
import type { Output } from "./cli.ts";
import { ConfigError, type ModeTarget, type OkloomConfig, readConfigAtRef } from "./config.ts";
import {
  DEFAULT_EVALUATOR_TIMEOUT_MS,
  type EvaluationResult,
  evaluate,
  formatEvaluationFeedback,
} from "./evaluator.ts";
import {
  formatGateFeedback,
  type GateFailureKind,
  type GateResult,
  runGate,
  STAGE_LABELS,
} from "./gate.ts";
import {
  GitHub,
  GitHubError,
  type Issue,
  LABEL_IN_PROGRESS,
  LABEL_NEEDS_HUMAN,
  LABEL_NEEDS_REVIEW,
} from "./github.ts";
import {
  buildWorkerPrompt,
  type IssueSections,
  type PreviousFailure,
  parseIssueBody,
} from "./issue.ts";
import { autoMerge, type MergeTiming, mergeTimingFromEnv, summarizeGate } from "./merge.ts";
import {
  type AttemptRecord,
  RUN_RECORD_VERSION,
  type RunRecord,
  type RunStatus,
  readRunRecords,
  runsDirOf,
  writeRunRecord,
} from "./records.ts";
import { formatHandOffComment, formatPullRequestBody, pullRequestTitle } from "./report.ts";
import {
  formatRejected,
  issueDigest,
  issueWriters,
  judgeIssue,
  type Permission,
  readIssueEdit,
  readPermissions,
  untrustedIssueComment,
} from "./trust.ts";
import {
  formatVerificationTrailers,
  type Observation,
  observationsOf,
  observedTargets,
  type VerificationRecord,
  verificationMethodsOf,
} from "./verification.ts";

/** 作業役のエージェント定義（プラグイン okloom の agents/worker.md） */
export const WORKER_AGENT = "okloom:worker";
/**
 * 確認なしで使わせるツール。ファイルの編集は権限モード acceptEdits で作業ディレクトリの中だけを
 * 通し、外への編集は確認が要る（`-p` では断られる）ので、ここには入れない
 */
export const WORKER_ALLOWED_TOOLS: readonly string[] = ["Bash", "WebFetch", "WebSearch"];
export const WORKER_TIMEOUT_MS = 60 * 60 * 1000;
const REMOTE = "origin";
/** 実行記録に残す PR の本文 */
export const PR_BODY_FILE = "pr-body.md";
/**
 * 作業役には直せない検証ゲートの不合格。設定はベースのコミットから読むので作業役には直せず、
 * git の失敗は環境のせい。どちらも直させずに人に回す
 */
const GATE_UNFIXABLE: ReadonlySet<GateFailureKind> = new Set(["config_invalid", "git_error"]);

export const RUN_HELP = `使い方: okloom run [オプション]

設定（.okloom/config.json）のラベルがすべて付いた Issue を 1 件取り込み、worktree で作業役に
実装させる。検証（①型・lint・テスト ②E2E ③評価役）に合格したら push して PR を作る。
題名か本文を書き込み権限のない人が書いた Issue は、ラベルが付いていても取り込まず、理由を
コメントして ${LABEL_NEEDS_HUMAN} を付ける。
PR には承認判定（設定の approval の規則で、自動マージしてよいか人に回すか）を載せ、人に回す
ものには ${LABEL_NEEDS_REVIEW} ラベルを付ける。自動マージしてよい PR は、ほかの実行と重ならない
よう 1 件ずつ、最新のベースブランチを取り込んで ①② をもう一度回し、GitHub のチェックを待ってから
マージする。衝突・不合格・チェックの失敗なら、PR に ${LABEL_NEEDS_REVIEW} を付けて人に回す。
マージ後のベースブランチでも ①② を回し、落ちたら Issue を作って知らせる。
合格した後に人が自動マージを止めるには、PR に ${LABEL_NEEDS_REVIEW} を付ける。
不合格なら理由を渡して直させ、設定の maxFailures 回（既定 3）不合格なら Issue を人に回す。
Issue 1 件あたりの費用と時間の上限（設定の budget。既定 $5・60 分）を試行をまたいで数え、
残りを作業役・評価役の起動の上限にする。上限に達したら、次の起動をせずに Issue を人に回す。
設定の modes で、①②③ と hook ごとに off・observe・enforce を選べる（既定は enforce）。observe の
段は落ちても止めずに実行記録に残す。enforce でない段があれば、PR は自動マージせずに人に回す。
PR の本文（と自動マージのコミット）には、検証の記録（Okloom-Verified-By などの行）を残す。

終了コード: 0 = PR を作った（マージした・人に回した PR を含む）、または取り込む Issue がない。
            1 = Issue を人に回した、マージ後のベースブランチの検証で落ちた、または失敗した

オプション:
  --project <dir>  リポジトリのルートからのプロジェクトのディレクトリ（既定: いまのディレクトリ）
  --base <branch>  ベースブランチ（既定: ${REMOTE} の既定のブランチ）
  --repo <o/r>     Issue を読むリポジトリ（既定: gh がいまのリポジトリから決める）
  --no-merge       PR を作るところで止め、自動マージしない
  -h, --help       この説明を表示する

環境変数:
  OKLOOM_HOME      worktree の置き場所（既定: ~/.okloom）。実行記録は git の共通ディレクトリの
                   下の okloom/runs/<実行 ID>/ に書く
  OKLOOM_CLAUDE    起動する claude のパス（既定: claude）
  OKLOOM_GH        起動する gh のパス（既定: gh）
  OKLOOM_MERGE_POLL_MS     自動マージで GitHub と順番待ちを読み直す間隔（既定: 15000）
  OKLOOM_MERGE_SETTLE_MS   push の後、チェックが現れるのを待つ時間（既定: 60000）
  OKLOOM_MERGE_TIMEOUT_MS  順番待ちと、取り込みからマージまでの上限（既定: 3600000）
`;

class RunError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunError";
  }
}

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  if (result.error !== undefined) {
    throw new RunError(`git を起動できません: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new RunError(`git ${args.join(" ")} が失敗しました: ${result.stderr.trim()}`);
  }
  return result.stdout.trim();
}

/** 実行 ID。時刻の順に並び、同じ秒に 2 つ起動しても重ならない */
export function newRunId(now: Date = new Date()): string {
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  return `${stamp}-${randomBytes(3).toString("hex")}`;
}

/**
 * 作業役の worktree の置き場所（その下の worktrees/<実行 ID>/）。リポジトリのルートの絶対パスごとに分ける。
 * 実行記録はここではなく、git の共通ディレクトリの下に置く（records.ts の runsDirOf）
 */
export function repoStateDir(env: NodeJS.ProcessEnv, repoRoot: string): string {
  const home = env.OKLOOM_HOME || join(homedir(), ".okloom");
  const hash = createHash("sha256").update(repoRoot).digest("hex").slice(0, 8);
  return join(home, "repos", `${basename(repoRoot)}-${hash}`);
}

/** Okloom が Issue のために作るブランチの名前 */
export function branchNameOf(issueNumber: number, runId: string): string {
  return `okloom/issue-${issueNumber}-${runId}`;
}

/**
 * 取り込める Issue か。取り込み中・人に回した印があれば飛ばす。Okloom が作った PR が開いていれば
 * （合格して人の確認を待っている）飛ばす。PR を閉じれば、次の実行で取り込み直す
 */
export function isPickable(issue: Issue, openPullRequestHeads: readonly string[]): boolean {
  if (issue.labels.includes(LABEL_IN_PROGRESS) || issue.labels.includes(LABEL_NEEDS_HUMAN)) {
    return false;
  }
  const prefix = branchNameOf(issue.number, "");
  return !openPullRequestHeads.some((head) => head.startsWith(prefix));
}

export function missingHeadingsComment(missing: readonly string[]): string {
  return `Okloom はこの Issue を取り込みませんでした。本文に次の見出しがないか、中身が空です: ${missing.join("、")}

ゴール・理由・完了条件をそれぞれ見出し（例: \`## ゴール\`）の下に書いてから、\`${LABEL_NEEDS_HUMAN}\` ラベルを外してください。次の \`okloom run\` で取り込みます。`;
}

type RunOptions = {
  readonly project: string | undefined;
  readonly base: string | undefined;
  readonly repo: string | undefined;
  readonly merge: boolean;
};

/** 書きかけの run.json。変えるたびに書き直す */
class RunLog {
  #record: RunRecord;
  readonly #dir: string;

  constructor(dir: string, record: RunRecord) {
    this.#dir = dir;
    this.#record = record;
    writeRunRecord(dir, record);
  }

  get record(): RunRecord {
    return this.#record;
  }

  update(change: Partial<RunRecord>): void {
    this.#record = { ...this.#record, ...change };
    writeRunRecord(this.#dir, this.#record);
  }

  /** observed を省けば空（observe で止めなかったものがない） */
  addAttempt(
    attempt: Omit<AttemptRecord, "observed"> & Partial<Pick<AttemptRecord, "observed">>,
  ): void {
    this.update({ attempts: [...this.#record.attempts, { observed: [], ...attempt }] });
  }
}

type Picked = {
  readonly issue: Issue;
  readonly sections: IssueSections;
  /** 権限を確かめたときの題名と本文の指紋（trust.ts の issueDigest） */
  readonly digest: string;
};

/**
 * Issue を選んで取り込み中の印を付ける。書き込み権限のない人が書いた Issue と、見出しの足りない
 * Issue は人に回す。返す Issue の題名と本文は、権限を確かめたときに読んだもの
 */
function pickIssue(github: GitHub, config: OkloomConfig, output: Output): Picked | undefined {
  const issues = github.listOpenIssues(config.issueLabels);
  const heads = issues.length === 0 ? [] : github.listOpenPullRequestHeads();
  const candidates = issues.filter((issue) => isPickable(issue, heads));
  if (candidates.length === 0) {
    return undefined;
  }
  github.ensureLabels();
  const permissions = new Map<string, Permission>();
  for (const listed of candidates) {
    // 入力の安全対策（decisions.md M2 #58）：書き手を読み、全員の権限を確かめる
    const content = github.issueContent(listed.number);
    if (content.state !== "OPEN") continue;
    const trust = judgeIssue(content, readPermissions(github, issueWriters(content), permissions));
    if (!trust.accepted) {
      github.comment(listed.number, untrustedIssueComment(trust.rejected, LABEL_NEEDS_HUMAN));
      github.editLabels(listed.number, { add: [LABEL_NEEDS_HUMAN] });
      output.stdout(
        `Issue #${listed.number} は書き込み権限のない人が書いているので取り込まず、人に回しました（${formatRejected(trust.rejected).join("、")}）\n`,
      );
      continue;
    }
    const issue: Issue = { ...listed, title: content.title, body: content.body, url: content.url };
    const parsed = parseIssueBody(issue.body);
    if (!parsed.ok) {
      github.comment(issue.number, missingHeadingsComment(parsed.missing));
      github.editLabels(issue.number, { add: [LABEL_NEEDS_HUMAN] });
      output.stdout(
        `Issue #${issue.number} は見出しが足りないので取り込まず、人に回しました（${parsed.missing.join("、")}）\n`,
      );
      continue;
    }
    github.editLabels(issue.number, { add: [LABEL_IN_PROGRESS] });
    return { issue, sections: parsed.sections, digest: issueDigest(content) };
  }
  return undefined;
}

/** 作業役が環境のせいで動けなかったか（Issue のせいではないので、Issue は取り込む前に戻す） */
function isEnvironmentFailure(run: ClaudeRun): boolean {
  return !run.ok && (run.kind === "not_found" || run.kind === "not_logged_in");
}

async function execute(
  options: RunOptions,
  output: Output,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<number> {
  let timing: MergeTiming;
  try {
    timing = mergeTimingFromEnv(env);
  } catch (error) {
    throw new RunError(error instanceof Error ? error.message : String(error));
  }
  const repoRoot = git(["rev-parse", "--show-toplevel"], cwd);
  const prefix = git(["rev-parse", "--show-prefix"], cwd).replace(/\/$/, "");
  const projectDir =
    (options.project ?? prefix)
      .replaceAll("\\", "/")
      .replace(/^\.\/?/, "")
      .replace(/\/+$/, "") || ".";

  let baseBranch = options.base;
  if (baseBranch === undefined) {
    const head = spawnSync(
      "git",
      ["symbolic-ref", "--quiet", "--short", `refs/remotes/${REMOTE}/HEAD`],
      { cwd: repoRoot, encoding: "utf8", windowsHide: true },
    );
    if (head.status !== 0) {
      throw new RunError(
        `${REMOTE} の既定のブランチがわかりません。--base でベースブランチを指定するか、git remote set-head ${REMOTE} --auto を実行してください`,
      );
    }
    baseBranch = head.stdout.trim().slice(`${REMOTE}/`.length);
  }
  git(["fetch", "--quiet", REMOTE, baseBranch], repoRoot);
  const baseCommit = git(
    ["rev-parse", "--verify", `refs/remotes/${REMOTE}/${baseBranch}^{commit}`],
    repoRoot,
  );
  const config = readConfigAtRef({ repoDir: repoRoot, ref: baseCommit, projectDir });

  const github = new GitHub({ cwd: repoRoot, repo: options.repo, env });
  const picked = pickIssue(github, config, output);
  if (picked === undefined) {
    output.stdout(`取り込む Issue はありません（ラベル: ${config.issueLabels.join(", ")}）\n`);
    return 0;
  }
  const { issue, sections, digest } = picked;

  const runId = newRunId();
  const stateDir = repoStateDir(env, repoRoot);
  const runDir = join(runsDirOf(repoRoot), runId);
  const worktree = join(stateDir, "worktrees", runId);
  const branch = branchNameOf(issue.number, runId);
  try {
    mkdirSync(runDir, { recursive: true });
    mkdirSync(join(stateDir, "worktrees"), { recursive: true });
    git(["worktree", "add", "--quiet", "-b", branch, worktree, baseCommit], repoRoot);
  } catch (error) {
    github.editLabels(issue.number, { remove: [LABEL_IN_PROGRESS] });
    throw error;
  }
  output.stdout(`Issue #${issue.number}「${issue.title}」を取り込みました（実行 ID ${runId}）\n`);
  output.stdout(`worktree: ${worktree}\nブランチ: ${branch}\n`);

  const log = new RunLog(runDir, {
    version: RUN_RECORD_VERSION,
    runId,
    repoRoot,
    projectDir,
    base: { branch: baseBranch, commit: baseCommit },
    issue: { number: issue.number, title: issue.title, url: issue.url },
    branch,
    worktree,
    maxFailures: config.maxFailures,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    durationMs: null,
    status: "running",
    reason: null,
    attempts: [],
    commits: [],
    pullRequest: null,
    approval: null,
    merge: null,
    budget: {
      maxCostUsd: config.budget.maxCostUsd,
      maxDurationMs: config.budget.maxMinutes * 60_000,
      exceeded: null,
    },
    modes: config.modes,
    verification: null,
  });
  // 時間は実行を始めたとき（run.json の startedAt）から数える（decisions.md M2 #55）
  const budget = new Budget(config.budget, Date.parse(log.record.startedAt));

  const finish = (status: Exclude<RunStatus, "running">, reason: string | null): void => {
    let commits: string[] = [];
    try {
      // 判定した（最後の回の）コミットまで。自動マージで worktree の HEAD が動いても変わらない
      const head = log.record.attempts.at(-1)?.headCommit ?? "HEAD";
      const list = git(["rev-list", "--reverse", `${baseCommit}..${head}`], worktree);
      commits = list === "" ? [] : list.split("\n");
    } catch {
      // worktree が読めなくても、結末は残す
    }
    const finishedAt = new Date();
    log.update({
      status,
      reason,
      commits,
      finishedAt: finishedAt.toISOString(),
      durationMs: finishedAt.getTime() - Date.parse(log.record.startedAt),
    });
  };
  const handOff = (headline: string, pushed = false): number => {
    finish("needs_human", headline);
    github.comment(
      issue.number,
      formatHandOffComment({ runId, branch, attempts: log.record.attempts, headline, pushed }),
    );
    github.editLabels(issue.number, { add: [LABEL_NEEDS_HUMAN], remove: [LABEL_IN_PROGRESS] });
    output.stderr(`${headline}\nIssue #${issue.number} を人に回しました。実行記録: ${runDir}\n`);
    return 1;
  };

  try {
    return await attemptLoop({
      issue,
      sections,
      digest,
      config,
      projectDir,
      baseCommit,
      branch,
      worktree,
      repoRoot,
      runDir,
      env,
      github,
      output,
      log,
      finish,
      handOff,
      merge: options.merge,
      timing,
      budget,
    });
  } catch (error) {
    // ランナー自身の失敗（git・gh など）。結末を記録に残してから、呼ぶ側に返す
    if (log.record.status === "running") {
      finish("failed", error instanceof Error ? error.message : String(error));
    }
    throw error;
  }
}

type LoopContext = {
  readonly issue: Issue;
  readonly sections: IssueSections;
  readonly digest: string;
  readonly config: OkloomConfig;
  readonly projectDir: string;
  readonly baseCommit: string;
  readonly branch: string;
  readonly worktree: string;
  readonly repoRoot: string;
  readonly runDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly github: GitHub;
  readonly output: Output;
  readonly log: RunLog;
  readonly finish: (status: Exclude<RunStatus, "running">, reason: string | null) => void;
  readonly handOff: (headline: string, pushed?: boolean) => number;
  readonly merge: boolean;
  readonly timing: MergeTiming;
  readonly budget: Budget;
};

/** 作業役 → ①② → ③ を、合格するか人に回すまで繰り返す */
async function attemptLoop(context: LoopContext): Promise<number> {
  const { issue, sections, config, projectDir, baseCommit, branch, worktree, runDir, env } =
    context;
  const { github, output, log, finish, handOff, budget } = context;
  const runId = log.record.runId;
  const workDir = projectDir === "." ? worktree : join(worktree, projectDir);
  const failures: PreviousFailure[] = [];
  /** 費用か時間の上限に達していれば、記録に残して人に回す。達していなければ undefined */
  const stopIfExceeded = (record?: () => void): number | undefined => {
    const status = budget.status();
    const exceeded = exceededBy(status);
    if (exceeded === null) return undefined;
    record?.();
    const { budget: limits } = log.record;
    if (limits !== null) log.update({ budget: { ...limits, exceeded } });
    return handOff(formatExceededHeadline(exceeded, status));
  };
  for (let attempt = 1; ; attempt++) {
    const beforeWorker = stopIfExceeded();
    if (beforeWorker !== undefined) return beforeWorker;
    const attemptStartedAt = new Date();
    const timing = (): Pick<AttemptRecord, "startedAt" | "finishedAt" | "durationMs"> => {
      const now = new Date();
      return {
        startedAt: attemptStartedAt.toISOString(),
        finishedAt: now.toISOString(),
        durationMs: now.getTime() - attemptStartedAt.getTime(),
      };
    };
    output.stdout(`${attempt} 回目：作業役を起動します\n`);
    const recordName = `worker-${attempt}.json`;
    const workerBudget = budget.status();
    const workerLimits = launchLimits(workerBudget, WORKER_TIMEOUT_MS);
    // 前の回の会話は続けず（--resume しない）、毎回新しく起動して落ちた理由だけを渡す（decisions.md M1 #25）
    const result = await runClaude({
      cwd: workDir,
      prompt: buildWorkerPrompt({
        issue,
        sections,
        projectDir,
        baseCommit,
        branch,
        checkCommands: config.check.commands,
        e2eCommands: config.e2e.commands,
        protectedPaths: config.protectedPaths,
        previousFailures: failures,
        budget: formatBudgetSection(workerBudget, workerLimits),
      }),
      timeoutMs: workerLimits.timeoutMs,
      maxBudgetUsd: workerLimits.maxBudgetUsd,
      agent: WORKER_AGENT,
      allowedTools: WORKER_ALLOWED_TOOLS,
      permissionMode: "acceptEdits",
      env: {
        ...env,
        OKLOOM_RUN_ID: runId,
        OKLOOM_BASE_COMMIT: baseCommit,
        OKLOOM_PROJECT_DIR: projectDir,
      },
      recordFile: join(runDir, recordName),
    });
    budget.add(result.output?.costUsd ?? null);
    const headCommit = git(["rev-parse", "HEAD"], worktree);
    const worker: AttemptRecord["worker"] = {
      record: recordName,
      outcome: result.ok ? "ok" : result.kind,
      reason: result.ok ? null : result.reason,
      durationMs: result.record.durationMs,
      numTurns: result.output?.numTurns ?? null,
      costUsd: result.output?.costUsd ?? null,
      sessionId: result.output?.sessionId ?? null,
    };

    if (!result.ok) {
      const workerFailed = (): void =>
        log.addAttempt({
          attempt,
          ...timing(),
          worker,
          headCommit,
          gate: null,
          evaluator: null,
          outcome: "worker_failed",
          feedback: `作業役が終わりませんでした（${result.kind}）: ${result.reason}`,
        });
      output.stderr(`okloom: 作業役が失敗しました: ${result.reason}\n`);
      // 渡した上限（--max-budget-usd・残りの時間）で止まったなら、上限に達したとして人に回す
      const exceeded = stopIfExceeded(workerFailed);
      if (exceeded !== undefined) return exceeded;
      workerFailed();
      if (attempt === 1 && isEnvironmentFailure(result)) {
        // 作業は始まっていない。worktree とブランチを片付け、Issue を取り込む前に戻す
        finish(
          "returned",
          `作業役が環境のせいで動けませんでした（${result.kind}）: ${result.reason}`,
        );
        git(["worktree", "remove", "--force", worktree], context.repoRoot);
        git(["branch", "-D", branch], context.repoRoot);
        github.editLabels(issue.number, { remove: [LABEL_IN_PROGRESS] });
        output.stderr(`Issue #${issue.number} を取り込む前に戻しました\n`);
        return 1;
      }
      return handOff(`Okloom の作業役が ${attempt} 回目で終わりませんでした。`);
    }

    const blocked = (
      gate: AttemptRecord["gate"],
      evaluator: AttemptRecord["evaluator"],
      feedback: string,
    ): (() => void) => {
      return () =>
        log.addAttempt({
          attempt,
          ...timing(),
          worker,
          headCommit,
          gate,
          evaluator,
          outcome: "blocked",
          feedback,
        });
    };
    const beforeGate = stopIfExceeded(
      blocked(null, null, "費用か時間の上限に達したので、検証ゲートを動かしませんでした。"),
    );
    if (beforeGate !== undefined) return beforeGate;

    // ①② 検証ゲート
    const gateDir = `gate-${attempt}`;
    const gate = await runGate({
      worktreeDir: worktree,
      baseRef: baseCommit,
      projectDir,
      outDir: join(runDir, gateDir),
      env,
    });
    const gateSummary = summarizeGate(gateDir, gate);
    if (!gate.ok) {
      const fixable = !GATE_UNFIXABLE.has(gate.failure.kind);
      const feedback = formatGateFeedback(gate);
      log.addAttempt({
        attempt,
        ...timing(),
        worker,
        headCommit,
        gate: gateSummary,
        evaluator: null,
        outcome: fixable ? "gate_failed" : "blocked",
        feedback,
        observed: observationsOf(gate, null, "enforce"),
      });
      output.stdout(
        `${attempt} 回目：検証ゲートの「${STAGE_LABELS[gate.failure.stage]}」で不合格（${gate.failure.kind}）\n`,
      );
      if (!fixable) {
        return handOff(
          `検証ゲートが、作業役には直せない理由（${gate.failure.kind}）で止まりました。`,
        );
      }
      failures.push({ attempt, stage: "gate", feedback });
    } else {
      // ③ 評価役。off なら起動しない（decisions.md M2 #59）
      const evaluatorMode = config.modes.evaluator;
      let evaluation: EvaluationResult | null = null;
      let evaluatorSummary: AttemptRecord["evaluator"] = null;
      if (evaluatorMode !== "off") {
        const beforeEvaluator = stopIfExceeded(
          blocked(gateSummary, null, "費用か時間の上限に達したので、評価役を起動しませんでした。"),
        );
        if (beforeEvaluator !== undefined) return beforeEvaluator;
        const evaluatorDir = `evaluator-${attempt}`;
        const evaluatorBudget = budget.status();
        const evaluatorLimits = launchLimits(evaluatorBudget, DEFAULT_EVALUATOR_TIMEOUT_MS);
        evaluation = await evaluate({
          issue,
          sections,
          worktreeDir: worktree,
          baseRef: baseCommit,
          projectDir,
          gate,
          outDir: join(runDir, evaluatorDir),
          env,
          timeoutMs: evaluatorLimits.timeoutMs,
          maxBudgetUsd: evaluatorLimits.maxBudgetUsd,
          budget: formatBudgetSection(evaluatorBudget, evaluatorLimits),
        });
        budget.add(evaluation.costUsd);
        evaluatorSummary = {
          dir: evaluatorDir,
          status: evaluation.status,
          reason: evaluation.reason,
          durationMs: evaluation.durationMs,
          costUsd: evaluation.costUsd,
        };
      }
      const observed = observationsOf(gate, evaluation, evaluatorMode);
      if (evaluation === null || evaluation.passed || evaluatorMode === "observe") {
        log.addAttempt({
          attempt,
          ...timing(),
          worker,
          headCommit,
          gate: gateSummary,
          evaluator: evaluatorSummary,
          outcome: "passed",
          feedback: null,
          observed,
        });
        output.stdout(
          `${attempt} 回目：${evaluation === null ? "検証ゲートに合格しました（評価役は off）" : "検証ゲートと評価役に合格しました"}${observed.length === 0 ? "" : `。observe で止めなかったもの：${observed.map((o) => `${o.target}（${o.kind}）`).join("、")}`}\n`,
        );
        return await openPullRequest({
          config,
          projectDir,
          repoRoot: context.repoRoot,
          env,
          merge: context.merge,
          timing: context.timing,
          issueLabels: issue.labels,
          issueDigest: context.digest,
          github,
          output,
          log,
          runDir,
          headCommit,
          gate,
          evaluation,
          observed,
          workerSummary: result.output.result,
          finish,
          handOff,
        });
      }
      const fixable = evaluation.status === "fail";
      const feedback = formatEvaluationFeedback(evaluation);
      const evaluatorFailed = (): void =>
        log.addAttempt({
          attempt,
          ...timing(),
          worker,
          headCommit,
          gate: gateSummary,
          evaluator: evaluatorSummary,
          outcome: fixable ? "evaluator_failed" : "blocked",
          feedback,
          observed,
        });
      if (!fixable) {
        // 渡した上限で評価役が止まったなら、上限に達したとして人に回す
        const exceeded = stopIfExceeded(evaluatorFailed);
        if (exceeded !== undefined) return exceeded;
      }
      evaluatorFailed();
      output.stdout(`${attempt} 回目：評価役の判定で不合格（${evaluation.status}）\n`);
      if (!fixable) {
        return handOff(
          `評価役が、作業役には直せない理由（${evaluation.status}）で判定できませんでした。`,
        );
      }
      failures.push({ attempt, stage: "evaluator", feedback });
    }

    if (failures.length >= config.maxFailures) {
      return handOff(
        `Okloom は作業役に ${failures.length} 回直させましたが、検証に合格しませんでした（上限 ${config.maxFailures} 回）。`,
      );
    }
  }
}

type PullRequestContext = {
  readonly config: OkloomConfig;
  readonly projectDir: string;
  readonly repoRoot: string;
  readonly env: NodeJS.ProcessEnv;
  /** 自動マージしてよい PR をマージするか（`--no-merge` なら false） */
  readonly merge: boolean;
  readonly timing: MergeTiming;
  readonly issueLabels: readonly string[];
  /** 取り込んだときの Issue の題名と本文の指紋 */
  readonly issueDigest: string;
  readonly github: GitHub;
  readonly output: Output;
  readonly log: RunLog;
  readonly runDir: string;
  readonly headCommit: string;
  readonly gate: GateResult;
  /** 評価役が off なら null */
  readonly evaluation: EvaluationResult | null;
  /** 合格した回で、observe の段が止めなかったもの */
  readonly observed: readonly Observation[];
  readonly workerSummary: string;
  readonly finish: (status: Exclude<RunStatus, "running">, reason: string | null) => void;
  readonly handOff: (headline: string, pushed?: boolean) => number;
};

/** 合格したコミットの承認判定をし、push して PR を作り、取り込み中の印を外す。自動マージしてよければマージする */
async function openPullRequest(context: PullRequestContext): Promise<number> {
  const { github, output, log, runDir, headCommit, gate } = context;
  const summary = log.record;
  const { worktree, branch } = summary;
  const range = `${summary.base.commit}..${headCommit}`;
  const commits = git(["log", "--reverse", "--format=%H %s", range], worktree);
  const changes = parseNumstat(
    git(["diff", "--numstat", "-z", "--no-renames", summary.base.commit, headCommit], worktree),
  );
  // 承認判定（decisions.md M2 #56）
  const e2e = {
    passedCommands: gate.commands.filter((run) => run.stage === "e2e" && run.exitCode === 0).length,
    evidenceFiles: gate.evidence.length,
  };
  const approval = judgeApproval({
    rules: context.config.approval,
    projectDir: context.projectDir,
    changes,
    issueLabels: context.issueLabels,
    // 取り込んだ後に Issue が書き換えられていれば人に回す（decisions.md M2 #58）
    issueEdit: readIssueEdit(github, summary.issue.number, context.issueDigest),
    e2e,
    modes: context.config.modes,
  });
  // 検証の記録（decisions.md M2 #59）。hook が observe で止めなかったものは、この実行の hook の記録から読む
  const hooks = readRunRecords(dirname(runDir), [summary.runId]).runs[0];
  const hookObserved: { target: ModeTarget }[] = [];
  if (hooks?.stopHook.some((line) => line.decision === "observe")) {
    hookObserved.push({ target: "stopHook" });
  }
  if (hooks?.preToolUseHook.some((line) => line.decision === "observe")) {
    hookObserved.push({ target: "preToolUseHook" });
  }
  const verification: VerificationRecord = {
    runId: summary.runId,
    methods: verificationMethodsOf(gate, context.evaluation),
    modes: context.config.modes,
    observed: observedTargets([...context.observed, ...hookObserved]),
  };
  log.update({
    approval,
    verification: { methods: verification.methods, observed: verification.observed },
  });
  output.stdout(
    approval.autoMerge
      ? "承認判定：自動マージしてよい\n"
      : `承認判定：人に回す（${approval.hits.map((hit) => hit.rule).join("、")}）\n`,
  );
  const body = formatPullRequestBody({
    runId: summary.runId,
    issue: summary.issue,
    attempts: summary.attempts,
    gate: context.gate,
    evaluation: context.evaluation,
    workerSummary: context.workerSummary,
    commits: commits === "" ? [] : commits.split("\n"),
    changedFiles: changes.map((change) => change.path),
    approval,
    verification,
  });
  writeFileSync(join(runDir, PR_BODY_FILE), body);

  let pushed = false;
  let pullRequest: string;
  try {
    // 判定したコミットそのものを push する（worktree の HEAD がその後に動いていても載せない）
    git(["push", "--quiet", REMOTE, `${headCommit}:refs/heads/${branch}`], worktree);
    pushed = true;
    pullRequest = github.createPullRequest({
      base: summary.base.branch,
      head: branch,
      title: pullRequestTitle(summary.issue),
      body,
      labels: approval.autoMerge ? [] : [LABEL_NEEDS_REVIEW],
    });
  } catch (error) {
    if (!(error instanceof RunError || error instanceof GitHubError)) throw error;
    return context.handOff(
      `検証には合格しましたが、${pushed ? "PR を作れませんでした" : "ブランチを push できませんでした"}: ${error.message}`,
      pushed,
    );
  }
  log.update({ pullRequest });
  github.editLabels(summary.issue.number, { remove: [LABEL_IN_PROGRESS] });
  output.stdout(`PR を作りました: ${pullRequest}\n`);

  // 自動マージ（decisions.md M2 #57）。PR が開いている間は Issue を取り込み直さないので、印は先に外してよい
  let exitCode = 0;
  if (approval.autoMerge && context.merge) {
    const merge = await autoMerge({
      runId: summary.runId,
      repoRoot: context.repoRoot,
      worktree,
      projectDir: context.projectDir,
      baseBranch: summary.base.branch,
      branch,
      headCommit,
      issueNumber: summary.issue.number,
      issueDigest: context.issueDigest,
      pullRequest,
      runDir,
      e2e,
      trailers: formatVerificationTrailers(verification),
      env: context.env,
      github,
      output,
      timing: context.timing,
    });
    log.update({ merge });
    if (merge.status === "base_failed") exitCode = 1;
  } else if (approval.autoMerge) {
    output.stdout("--no-merge なので、自動マージしません\n");
  }
  context.finish("pr_created", null);
  output.stdout(`実行記録: ${runDir}\n`);
  return exitCode;
}

/** `okloom run` の入口。終了コードを返す */
export async function runCommand(
  args: readonly string[],
  output: Output,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): Promise<number> {
  let values: {
    project?: string;
    base?: string;
    repo?: string;
    "no-merge"?: boolean;
    help?: boolean;
  };
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        project: { type: "string" },
        base: { type: "string" },
        repo: { type: "string" },
        "no-merge": { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    output.stderr(
      `okloom run: ${error instanceof Error ? error.message : String(error)}\n\n${RUN_HELP}`,
    );
    return 1;
  }
  if (values.help === true) {
    output.stdout(RUN_HELP);
    return 0;
  }
  try {
    return await execute(
      {
        project: values.project,
        base: values.base,
        repo: values.repo,
        merge: values["no-merge"] !== true,
      },
      output,
      env,
      cwd,
    );
  } catch (error) {
    if (error instanceof RunError || error instanceof GitHubError || error instanceof ConfigError) {
      output.stderr(`okloom run: ${error.message}\n`);
      return 1;
    }
    throw error;
  }
}
