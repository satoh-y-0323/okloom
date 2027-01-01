/**
 * `okloom run`：ラベルの付いた Issue を取り込み、作業役に実装させ、検証に合格したら PR を作る。
 * ほかの Issue と同時に進めてよい Issue（戦略セレクタの parallelAllowed）は、設定の maxParallelIssues 件まで
 * 1 回の実行の中で並べて進める（decisions.md「M5 #168」）。Issue ごとに worktree・ブランチ・実行記録・
 * 費用と時間の上限を分け、作業役と ① は同時に、② E2E は順番を取って 1 つずつ、統合は自動マージの順番で 1 件ずつ行う
 *
 * 1. リモートのベースブランチを fetch し、ベースのコミットを確定する。設定はそのコミットから読む
 * 2. 設定のラベルがすべて付いた、開いている Issue を番号の小さい順に見る。取り込み中・人に回した
 *    印の付いたものと、Okloom の PR が開いているものは飛ばす。題名か本文を書き込み権限のない人が
 *    書いた Issue（trust.ts）と、見出しの足りない Issue は、理由をコメントして人に回す。作業役と
 *    評価役には、権限を確かめたときに読んだ題名と本文を渡す
 * 3. 取り込み中の印を付け、ベースのコミットから新しいブランチと worktree を作る
 * 4. 作業役を `claude -p` で起動し、終わるまで待つ。作業役はコミットまで行う。ベースからのコミットが
 *    1 件もなければ、ゲートと評価役を起動せずに人に回す（片付いているなら閉じるよう促す）
 * 5. 検証ゲート ①②（gate.ts）、合格なら ③ 評価役（evaluator.ts）で判定する。段ごとのモード（設定の modes。
 *    off・observe・enforce）に従い、observe の段で落ちたものは止めずに試行の記録（observed）に残す
 * 6. 不合格なら、落ちた理由を渡して同じ worktree で作業役を新しく起動し直す（4 に戻る）。
 *    不合格が設定の maxFailures 回に達したか、作業役には直せない理由で止まったら、各回の理由を
 *    Issue にコメントして人に回す。作業役か評価役の claude が環境のせいで動かなかったら、人に回さずに
 *    Issue を取り込む前に戻し、続けて戻した Issue は隔離する（quarantine.ts）
 *    作業役・評価役の起動には、Issue 1 件あたりの費用と時間の残り（budget.ts）を上限として渡し、
 *    プロンプトにも書く。作業役・ゲート・評価役の前に残りを確かめ、足りなければ人に回す
 * 7. 合格したら、Issue を読み直して取り込んだ後に変わっていないかを確かめ、承認判定（approval.ts）で
 *    自動マージしてよいか人に回すかを決め、判定したコミットを
 *    push して、判定と根拠と検証の記録（verification.ts のトレーラー）を本文に載せた PR を作る。人に回すなら PR にラベルを付ける。取り込み中の印を外す
 * 8. 自動マージしてよい PR は、1 件ずつ、最新のベースと合わせて ①② をもう一度回してからマージし、
 *    マージ後のベースブランチでも ①② を回す（merge.ts）。`--no-merge` なら PR を作るところで止める
 */

import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, dirname, join, posix, resolve } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { type ApprovalDecision, type FileChange, judgeApproval, parseNumstat } from "./approval.ts";
import { syncAuditAfterRun } from "./audit.ts";
import {
  baseCheckHeadline,
  formatBaseCheckComment,
  judgeBaseCheckLabel,
  runBaseCheck,
} from "./base-check.ts";
import { BASELINE_FILE, readBaselineFile, rerecordCases, writeBaselineFile } from "./baseline.ts";
import { formatRecordedBaseline, formatterCommands } from "./baseline-format.ts";
import { sandboxedRounds } from "./baseline-rounds.ts";
import {
  Budget,
  baseCompareMs,
  bashTimeoutEnv,
  commandTimeoutBudgetNotice,
  evaluatorTimeoutMs,
  exceededBy,
  formatBudgetSection,
  formatExceededHeadline,
  launchLimits,
  mergeExtraMs,
  workerTimeoutMs,
} from "./budget.ts";
import { pluginDirsWith, runClaude } from "./claude.ts";
import { cleanRun } from "./clean.ts";
import type { Output } from "./cli.ts";
import { type Clock, systemClock } from "./clock.ts";
import { aliasNotice, readTokensOf, withheldKeysNote, withheldTokensNote } from "./cloud-env.ts";
import { CommitFilesError, commitFilesOn } from "./commit-files.ts";
import {
  assertReadyToPush,
  captureSetupState,
  changedPaths,
  cleanState,
  commitMessages,
  judgedNumstat,
  returnToJudged,
  returnToSetup,
  type SetupState,
  setupChangesOf,
} from "./commit-view.ts";
import {
  type BaselineChange,
  CONFIG_FILE,
  ConfigError,
  commandTimeoutText,
  configPathInRepo,
  type DashboardSettings,
  e2eTestsJudged,
  FIRST_E2E_ENV,
  type IncidentSettings,
  isBaselineCommand,
  isEvidencePath,
  isProtectedPath,
  type ModeTarget,
  type OkloomConfig,
  type PerfSettings,
  POC_ENV,
  readResolvedConfigAtRef,
  SCAFFOLD_ENV,
  WORKER_DEADLINE_ENV,
} from "./config.ts";
import { sendRowsAfterRun } from "./dashboard-send.ts";
import {
  type ContinuedEvaluation,
  EVALUATOR_TRACE_FILE,
  type EvaluateOptions,
  type EvaluationResult,
  evaluate,
  evaluatorEnv,
  formatEvaluationFeedback,
  mergeRestored,
  type RestoredFiles,
  restoredToReview,
  unlinkedTests,
} from "./evaluator.ts";
import { hiddenInAnswers } from "./field-questions.ts";
import {
  type Forge,
  ForgeError,
  type Issue,
  LABEL_DEPS,
  LABEL_IN_PROGRESS,
  LABEL_NEEDS_HUMAN,
  LABEL_NEEDS_REVIEW,
  LABEL_PERF,
  LABEL_POC,
  LABEL_QUARANTINED,
  LABEL_TECH,
  LABEL_WAITING_INFO,
} from "./forge.ts";
import {
  changeLabels,
  labelHint,
  RELEASE_IN_PROGRESS,
  readAgain,
  refuseIssue,
  settleIssue,
  settleLabels,
  settlePullRequest,
} from "./forge-writes.ts";
import {
  type BaselineUpdate,
  createE2eTurn,
  type E2eTestChange,
  type E2eTurn,
  executeCommand,
  formatGateFeedback,
  GATE_UNFIXABLE,
  type GateOptions,
  type GateResult,
  isJudged,
  isWorktreeCommitted,
  type JudgedE2eTest,
  type RecordedBaseline,
  runGate,
  type SandboxProbe,
  STAGE_LABELS,
} from "./gate.ts";
import { GitObjectError } from "./git.ts";
import { describeRunningHarness } from "./harness.ts";
import { hiddenChangesAt, hiddenItems } from "./hidden-changes.ts";
import { hiddenInIncoming, hiddenIssueComment } from "./hidden-characters.ts";
import {
  formatMissingField,
  INCIDENT_FIELDS,
  type IncidentFields,
  incidentApprovalInput,
  incidentLabelsOf,
  incidentSections,
  incidentSeverityOf,
  type MissingIncidentField,
  parseIncidentBody,
  securityIssueComment,
  securityLabelsOf,
} from "./incident.ts";
import { decideIncidentAnswers, giveUpComment, questionComment } from "./incident-questions.ts";
import {
  type CollectedInvestigation,
  collectInvestigation,
  formatInvestigationSection,
  INVESTIGATION_DIR,
  withoutCredentials,
  writeInvestigationFiles,
} from "./investigation.ts";
import {
  buildWorkerPrompt,
  type IssueSections,
  type PreviousFailure,
  parseIssueBody,
} from "./issue.ts";
import { formatSweep, type LeftoverSweep, tieCommands } from "./leftover-processes.ts";
import { writeProcessIdentity } from "./liveness.ts";
import { testKeysOf } from "./llm-keys.ts";
import { LOCAL_INBOX_DIR, LOCAL_OUTBOX_DIR, type LocalForge } from "./local-forge.ts";
import { type LockReader, lockNotes } from "./lock-hosts.ts";
import {
  LOGIN_REFRESH_TIMEOUT_MS,
  type LoginRefresh,
  type LoginRefreshRole,
  refreshLogin,
} from "./login-refresh.ts";
import { autoMerge, type MergeTiming, mergeTimingFromEnv, summarizeGate } from "./merge.ts";
import { describedE2eCommands } from "./mobile-platforms.ts";
import { openForge, parseRemoteUrl } from "./open-forge.ts";
import {
  createTextCleaner,
  type UnsafeCommitMessage,
  unsafeCommitMessages,
  unsafeReasons,
} from "./outgoing.ts";
import { systemFallbackEncoding } from "./output-encoding.ts";
import { buildPackSkillsPlugin, PACK_SKILLS_PLUGIN } from "./pack.ts";
import {
  formatPerfFailureFeedback,
  formatPerfFeedback,
  judgePerf,
  machineOf,
  measurePerf,
  PERF_RESULT_FILE,
  type PerfBase,
  type PerfRecord,
  perfBaseWrapper,
  perfWorkerSection,
  perfWrappers,
} from "./perf.ts";
import { mkdirPrivate } from "./private-dir.ts";
import {
  disputesEvaluation,
  type ProblemReport,
  parseWorkerOutput,
  WORKER_OUTPUT_SCHEMA,
} from "./problem-report.ts";
import { projectHooksNotice } from "./project-hooks.ts";
import {
  CACHE_FAILURE_KIND,
  consecutiveEnvironmentFailures,
  formatQuarantineComment,
  isEnvironmentFailureKind,
  LOG_FAILURE_KIND,
  SANDBOX_LOST_KIND,
  SETUP_FAILURE_KIND,
  shouldQuarantine,
} from "./quarantine.ts";
import { shellExecutor } from "./readiness.ts";
import { judgeRunReadiness, runEnforceNotice } from "./ready.ts";
import { isPlainFileInside } from "./real-path.ts";
import {
  type AttemptRecord,
  type EnvironmentFailureRecord,
  type HarnessRecord,
  type IncidentRecord,
  type IssueWriters,
  type LaunchedBy,
  type MergeRecord,
  type PerfAttemptSummary,
  packRecordsOf,
  RUN_RECORD_FILE,
  RUN_RECORD_VERSION,
  type RunRecord,
  type RunStatus,
  readRunRecords,
  readSecretCheckLines,
  readStopHookLines,
  runsDirOf,
  type SkippedRecord,
  type TestQualityAttemptSummary,
  type TraceRecord,
  writeRunRecord,
} from "./records.ts";
import {
  claimLockName,
  cleanLockCommand,
  formatOwner,
  LockError,
  LockRefusedError,
  type LockStore,
  localLocks,
  originLocks,
} from "./remote-lock.ts";
import { localRemote, originRemote, type RepoRemote } from "./repo-remote.ts";
import {
  clip,
  formatDisputeFeedback,
  formatHandOffComment,
  formatMergedIssueCloseReason,
  formatMergedIssueComment,
  formatNoChangesFeedback,
  formatPullRequestBody,
  formatPullRequestFailedComment,
  formatRunFailedComment,
  type MergedIssueCloseReason,
  pullRequestTitle,
} from "./report.ts";
import {
  askFindings,
  enoughLeft,
  FINDINGS_TIMEOUT_MS,
  findingsOutput,
  type ReviewFindingsRecord,
  unavailable,
} from "./review-findings.ts";
import {
  announceRewrites,
  type BaseRewrites,
  combineRewrites,
  type RewriteStage,
  rewritesToReview,
  type StageRewrites,
  stageRewrites,
} from "./rewrites.ts";
import {
  LogWriteError,
  logWriteErrorOf,
  makeDirInside,
  UnsafePathError,
  writeJsonRecord,
  writeRecord,
} from "./safe-write.ts";
import {
  ClaudePlaceError,
  type CommandWrapper,
  type OpenSandboxOptions,
  openSandbox,
  SANDBOX_UNVERIFIED,
  SANDBOX_UNVERIFIED_LINUX,
  SANDBOX_UNVERIFIED_MACOS,
  type SandboxFailureNote,
  SandboxLostError,
  type SandboxRecord,
  type SandboxSession,
  sandboxOutsideItems,
  sandboxUnverifiedItems,
} from "./sandbox.ts";
import { CacheUnusableError } from "./sandbox-cache.ts";
import { loadPacks, stackNotesAtRef } from "./stack-pack.ts";
import {
  formatStagingFeedback,
  runStaging,
  type StagingAttemptSummary,
  stagingName,
  withoutStagingAliases,
} from "./staging.ts";
import {
  CHECKPOINT_LABELS,
  confirmedStopOf,
  createStopGuard,
  formatStoppedIssueComment,
  formatStopReason,
  formatStopSignal,
  readStop,
  STOP_EXIT_CODE,
  type StopCheckpoint,
  type StopGuard,
  type StopRecord,
  type StopSignal,
  stopFileOf,
} from "./stop.ts";
import {
  chooseStrategy,
  effortOption,
  formatStrategy,
  type StrategyRecord,
  summarizeHistory,
  withStructure,
} from "./strategy.ts";
import { insideSubmodules } from "./submodules.ts";

import {
  formatTestQualityFeedback,
  formatTestQualitySection,
  runTestQuality,
  summarizeTestQuality,
  type TestQualityResult,
  testQualityAttemptSummary,
} from "./test-quality.ts";
import { conditionsOf, readTestTimes } from "./test-times.ts";
import type { Trace } from "./trace.ts";
import {
  evidenceChangedSince,
  type InspectionResult,
  inspectTrace,
  mergeInspections,
  snapshotEvidence,
  stopHookSummaryOf,
} from "./trace-inspection.ts";
import {
  type AnswerRef,
  commentWriters,
  formatRejected,
  type IssueContent,
  type IssueNow,
  issueDigest,
  issueWriters,
  judgeIssue,
  type Permission,
  readIssueNow,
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
import {
  admitAlert,
  alertNumberOf,
  checkVulnerabilityUpdateAt,
  closedAlertComment,
  syncVulnerabilityAlerts,
  type VulnerabilityRecord,
  type VulnerabilityUpdate,
  vulnerabilityRecordOf,
  vulnerabilitySections,
} from "./vulnerability.ts";
import {
  assertCloneSettled,
  assertRefsExpected,
  beginSetup,
  checkedCwd,
  endWatch,
  guardWorktree,
  readCommitFile,
  runGit,
  WorktreeChangedError,
  watchWorker,
  withSetupTurn,
} from "./worktree-guard.ts";
import { removeWorktree } from "./worktree-removal.ts";

/** 作業役のエージェント定義（プラグイン okloom の agents/worker.md） */
export const WORKER_AGENT = "okloom:worker";
/**
 * 確認なしで使わせるツール。ファイルの編集は権限モード acceptEdits で作業ディレクトリの中だけを
 * 通し、外への編集は確認が要る（`-p` では断られる）ので、ここには入れない
 */
export const WORKER_ALLOWED_TOOLS: readonly string[] = ["Bash", "WebFetch", "WebSearch"];
/**
 * セキュリティ事案の修正（security-fix.ts）で作業役に使わせない道具。検索の言葉や読みに行く URL から、事案の中身が
 * 外に出るため（decisions.md「M6 #218」）
 */
export const SECURITY_DISALLOWED_TOOLS: readonly string[] = ["WebFetch", "WebSearch"];
/** 読むだけの claude に渡すツール（最初の E2E の確かめで、アプリの壊し方の案を作る。decisions.md「#432」） */
const READ_ONLY_TOOLS: readonly string[] = ["Read", "Grep", "Glob"];
const REMOTE = "origin";
/** 実行記録に残す PR の本文 */
export const PR_BODY_FILE = "pr-body.md";
export const RUN_HELP = `使い方: okloom run [オプション]

設定（.okloom/config.json）のラベルがすべて付いた Issue を取り込み、worktree で作業役に
実装させる。ほかの Issue と同時に進めてよい Issue（大きくもリスクもない。プロファイルが waterfall
なら並べない）は、設定の maxParallelIssues 件（既定 3）まで、Issue ごとの worktree で同時に進める。
同時に動く検証ゲートの E2E は 1 つずつ動かし、最後に各 Issue の結末をまとめて出す。
検証（①型・lint・テスト ②E2E ③評価役）に合格したら push して PR を作る。
題名か本文を書き込み権限のない人が書いた Issue は、ラベルが付いていても取り込まず、理由を
コメントして ${LABEL_NEEDS_HUMAN} を付ける。
障害の Issue（設定の incident）で必須項目が足りなければ、足りない項目だけを質問して
${LABEL_WAITING_INFO} を付けて待ち、次の実行で書き込み権限のある人の答えを取り込んで再開する。
PR には承認判定（設定の approval の規則で、自動マージしてよいか人に回すか）を載せ、人に回す
ものには ${LABEL_NEEDS_REVIEW} ラベルを付ける。自動マージしてよい PR は、ほかの実行と重ならない
よう 1 件ずつ、最新のベースブランチを取り込んで ①② をもう一度回し、CI のチェックを待ってから
マージする。衝突・不合格・チェックの失敗なら、PR に ${LABEL_NEEDS_REVIEW} を付けて人に回す。
マージ後のベースブランチでも ①② を回し、落ちたら Issue を作って知らせる。
合格した後に人が自動マージを止めるには、PR に ${LABEL_NEEDS_REVIEW} を付ける。
不合格なら理由を渡して直させ、設定の maxFailures 回（既定 3）不合格なら Issue を人に回す。
作業役か評価役の claude が環境のせいで動かなければ（無い・未ログイン・異常終了・壊れた出力）、Issue を
人に回さずに取り込む前に戻す。異常終了か壊れた出力で続けて 2 回戻した Issue には ${LABEL_QUARANTINED}
を付けて取り込まなくする（外すと戻る）。作業役と評価役は、Okloom 自身の問題を報告でき、報告は
実行記録・PR の本文・人に回すコメントに載る。
Issue 1 件あたりの費用と時間の上限（設定の budget。既定 $5・60 分）を試行をまたいで数え、
残りを作業役・評価役の起動の上限にする。上限に達したら、次の起動をせずに Issue を人に回す。
設定の modes で、①②③ と hook ごとに off・observe・enforce を選べる（既定は enforce）。observe の
段は落ちても止めずに実行記録に残す。enforce でない段があれば、PR は自動マージせずに人に回す。
PR の本文（と自動マージのコミット）には、検証の記録（Okloom-Verified-By などの行）を残す。
設定の vulnerabilityAlerts.enabled が true なら、取り込みの前に GitHub の Dependabot alerts を読み、
アラートごとに ${LABEL_DEPS} の Issue を作ってから取り込む（npm だけ。直した版がなければ人に回す）。
直した版に上げる PR は、設定の approval.vulnerabilityUpdates の条件に合えば自動マージする。
${LABEL_PERF} の付いた性能の改善の Issue は、評価役の合格の後に、ベースと候補のコミットで設定の
perf のコマンドを交互に測り、目標の指標が決めた割合以上良くなり（揺れの範囲を出て）、ほかの指標が
許す幅を超えて悪くならないときだけ PR にする。届かなければ測った値を渡して直させる。設定に perf が
なければ取り込まずに人に回す。
--local を付けるとお試しモードになる（GitHub と gh を使わない）。プロジェクトの ${LOCAL_INBOX_DIR}/ の
<番号>-<名前>.md を Issue として取り込み（ラベルは見ない）、ベースは手元のいまのブランチ、合格したコミットは
手元のブランチに残して push せず、PR の本文と人に回すコメントを ${LOCAL_OUTBOX_DIR}/<番号>.md に書く。
自動マージはしない。人に回した Issue は、inbox のファイルを書き換えると取り込み直す。
チームのメンバーそれぞれが自分のマシンで動かしてよい。同じ Issue を二重に取り込まないよう、取り込む前に
${REMOTE} に取り込みの印（参照 refs/okloom/claims/issue-<番号>）を作り、ほかの実行が持っていれば取り込まずに
次の Issue に進む。自動マージも ${REMOTE} の印（refs/okloom/merge-lock）で、別のマシンの実行と 1 件ずつ進める。
緊急停止（okloom stop。手順は docs/emergency-stop.md）の合図があれば、Issue を取り込まずに終わる。
動いている実行は次の区切り（setup・作業役・検証ゲート・評価役・性能の比較・PR の作成・自動マージの前）で止まり、
worktree・ブランチ・PR を残して、Issue を取り込む前に戻す（自動マージを止めた PR は人に回す）。

終了コード: 0 = PR を作った（マージした・人に回した PR を含む）、または取り込む Issue がない。
            1 = Issue を人に回した・戻した・隔離した、取り込めない Issue があった、マージ後のベースブランチの検証で
                落ちた、自動マージされたかを確かめられなかった、または失敗した。同時に進めたときは、1 件でも 1 なら 1
            3 = 緊急停止の合図があったので、取り込まなかったか途中で止めた（1 に当たるものがなければ）

オプション:
  --project <dir>  リポジトリのルートからのプロジェクトのディレクトリ（既定: いまのディレクトリ）
  --base <branch>  ベースブランチ（既定: ${REMOTE} の既定のブランチ。refs/remotes/${REMOTE}/HEAD がなければ git ls-remote・gh で調べる）
  --repo <o/r>     Issue を読むリポジトリ（既定: gh がいまのリポジトリから決める）
  --assignee <who> 担当者で絞って取り込む。<who> はログイン名か @me（gh・glab でログインしている人）。
                   担当者のいない Issue と、ほかの人だけの担当の Issue は取り込まない（--local では使えない）
  --no-merge       PR を作るところで止め、自動マージしない
  --local          お試しモード（手元のファイルの Issue。GitHub を使わない。--base の既定はいまのブランチ）
  -h, --help       この説明を表示する

環境変数:
  OKLOOM_HOME      worktree の置き場所（既定: ~/.okloom）。実行記録は git の共通ディレクトリの
                   下の okloom/runs/<実行 ID>/ に書く
  OKLOOM_CLAUDE    起動する claude のパス（既定: claude）
  OKLOOM_GH        起動する gh のパス（既定: gh）
  OKLOOM_MERGE_POLL_MS     自動マージで GitHub と順番待ちを読み直す間隔（既定: 15000）
  OKLOOM_MERGE_TIMEOUT_MS  順番待ちと、取り込みからマージまでの上限（既定: 3600000）
`;

export class RunError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunError";
  }
}

/** 作業役・評価役が残したプロセスを止めたことを、経過に出す（decisions.md「M5 #185」） */
function reportSweep(
  output: Output,
  attempt: number,
  who: string,
  sweep: LeftoverSweep | null,
): void {
  const text = sweep === null ? null : formatSweep(sweep, who);
  if (text === null) return;
  for (const line of text.split("\n")) output.stdout(`${attempt} 回目：${line}\n`);
}

function git(args: readonly string[], cwd: string): string {
  const result = runGit(args, {
    cwd,
  });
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

/** 付いていれば Issue を取り込まない印 */
const SKIP_LABELS: readonly string[] = [LABEL_IN_PROGRESS, LABEL_NEEDS_HUMAN, LABEL_QUARANTINED];

/** Okloom が作った PR が開いているか */
function hasOpenPullRequest(issueNumber: number, openPullRequestHeads: readonly string[]): boolean {
  const prefix = branchNameOf(issueNumber, "");
  return openPullRequestHeads.some((head) => head.startsWith(prefix));
}

/**
 * 取り込める Issue か。取り込み中・人に回した・隔離した印があれば飛ばす。Okloom が作った PR が開いていれば
 * （合格して人の確認を待っている）飛ばす。PR を閉じれば、次の実行で取り込み直す。PoC の Issue（`okloom:poc`）は
 * `okloom poc` が扱うので取り込まない（decisions.md「#344」）。技術選定の依頼（`okloom:tech`）も `okloom tech` が扱う
 * （decisions.md「#345」）
 */
export function isPickable(issue: Issue, openPullRequestHeads: readonly string[]): boolean {
  if (issue.labels.some((label) => SKIP_LABELS.includes(label))) return false;
  if (issue.labels.includes(LABEL_POC) || issue.labels.includes(LABEL_TECH)) return false;
  return !hasOpenPullRequest(issue.number, openPullRequestHeads);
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
  /** 担当者で絞って取り込む（`--assignee`。decisions.md「#334」）。絞らなければ undefined */
  readonly assignee?: string | undefined;
  /**
   * お試しモード（decisions.md「M7 #230」）。Issue を手元のファイル（local-forge.ts）から読み、ベースは手元の
   * ブランチ、合格したコミットは手元のブランチに残して報告のファイルに書く。自動マージはしない
   */
  readonly local: boolean;
  /** `okloom retry` なら、やり直す Issue ともとの実行 */
  readonly retry?: RetryTarget;
};

type RetryTarget = {
  readonly runId: string;
  readonly issueNumber: number;
  /** 取り込み中の印が付いていても取り込む（止まった実行の印が残っているとき） */
  readonly force: boolean;
};

/**
 * 書きかけの run.json。変えるたびに書き直す。書けなければ、update は LogWriteError を投げて実行を止め、keep は投げずに
 * 進む。どちらも変えた中身は覚えていて、次に書けたときに残る（docs/decisions.md「#461」）
 */
export class RunLog {
  #record: RunRecord;
  readonly #dir: string;
  readonly #warn: (text: string) => void;
  #problem: LogWriteError | null = null;

  constructor(
    dir: string,
    record: RunRecord,
    warn: (text: string) => void = (text) => void process.stderr.write(text),
  ) {
    this.#dir = dir;
    this.#record = record;
    this.#warn = warn;
    this.update({});
  }

  /** 最後に書けなかった理由。書けていれば null */
  get problem(): LogWriteError | null {
    return this.#problem;
  }

  get record(): RunRecord {
    return this.#record;
  }

  update(change: Partial<RunRecord>): void {
    this.#record = { ...this.#record, ...change };
    // 前に書けなかったことを、いまの失敗の理由と取り違えない
    this.#problem = null;
    try {
      writeRunRecord(this.#dir, this.#record);
    } catch (error) {
      // 形の崩れはランナーの不具合なので、そのまま投げる
      const { code } = error as NodeJS.ErrnoException;
      if (code === undefined && !(error instanceof UnsafePathError)) throw error;
      this.#problem = new LogWriteError(RUN_RECORD_FILE, error, null, "実行記録");
      throw error instanceof UnsafePathError ? error : this.#problem;
    }
  }

  /**
   * 結末を決めた後の記録。書けなくても、ラベルを戻すなどの続きを止めない。書けなかったことは標準エラーに出す。書けたら true
   */
  keep(change: Partial<RunRecord>): boolean {
    try {
      this.update(change);
      return true;
    } catch (error) {
      if (this.#problem === null) throw error;
      this.#warn(`okloom: ${this.#problem.message}\n`);
      return false;
    }
  }

  /** observed・reports・traces・inspections を省けば空（observe で止めなかったもの・報告・トレースがない） */
  addAttempt(
    attempt: Omit<AttemptRecord, "observed" | "reports" | "traces" | "inspections"> &
      Partial<Pick<AttemptRecord, "observed" | "reports" | "traces" | "inspections">>,
  ): void {
    this.update({
      attempts: [
        ...this.#record.attempts,
        { observed: [], reports: [], traces: [], inspections: [], ...attempt },
      ],
    });
  }
}

type Picked = {
  readonly issue: Issue;
  readonly sections: IssueSections;
  /** 権限を確かめたときの題名と本文の指紋（trust.ts の issueDigest） */
  readonly digest: string;
  /** `okloom retry` で外した Okloom の印（人に回した印など）。戦略セレクタのリスクの材料にする */
  readonly removedLabels?: readonly string[];
  /** 障害の Issue なら、その印（incident.ts）。障害でなければ null */
  readonly incident: IncidentRecord | null;
  /**
   * 障害の Issue なら、報告の項目（本文と、質問への答えのコメントから埋めたもの）。評価役にデータとして渡す
   * （decisions.md「M6 評価役への報告の項目」）。障害でなければ null
   */
  readonly incidentFields: IncidentFields | null;
  /** 権限を確かめた書き手（監査ログ。decisions.md「M7 #228」） */
  readonly writers: IssueWriters;
  /** 依存の脆弱性の対応の Issue（ラベル okloom:deps）なら、取り込むときに読み直したアラート（#298）。ほかは null */
  readonly vulnerability: VulnerabilityRecord | null;
  /** 性能の改善の Issue（ラベル okloom:perf。decisions.md「#306」）なら true */
  readonly perf: boolean;
};

/**
 * 取り込む Issue を選び、取り込み中の印を付ける（decisions.md「M5 #168」）。番号の小さい順に見て、最初に受け付けた
 * Issue がほかの Issue と同時に進めてよくなければ（戦略セレクタの parallelAllowed。waterfall なら常に）それだけを
 * 返す。同時に進めてよければ、ほかの同時に進めてよい Issue を、合わせて設定の maxParallelIssues 件まで足す。
 * 同時に進めない Issue はそのあいだ飛ばし、取り込み中の印を付けない（次の実行で取り込む）。書き込み権限のない人が
 * 書いた Issue と、見出しの足りない Issue は人に回す。返す Issue の題名と本文は、権限を確かめたときに読んだもの。
 * 1 件の取り込みに失敗したら、その Issue のラベルと印を戻し、理由を出して次に進む（failed が true。decisions.md「#468」）
 */
async function pickIssues(
  forge: Forge,
  config: OkloomConfig,
  projectDir: string,
  output: Output,
  choose: (picked: Picked) => StrategyRecord,
  team: TeamPick,
): Promise<{ readonly chosen: Chosen[]; readonly failed: boolean }> {
  const issues = forge.listOpenIssues(
    config.issueLabels,
    team.assignee === undefined ? {} : { assignee: team.assignee },
  );
  const heads = issues.length === 0 ? [] : forge.listOpenPullRequestHeads();
  const candidates = issues.filter((issue) => isPickable(issue, heads));
  if (candidates.length === 0) return { chosen: [], failed: false };
  forge.ensureLabels();
  const permissions = new Map<string, Permission>();
  const chosen: Chosen[] = [];
  let failed = false;
  for (const candidate of candidates) {
    // 別の clone・別のマシンの実行と取り合わないよう、受け付けるかを決める前に取り込みの印を取る（decisions.md「#334」）
    const runId = newRunId();
    let claim: (() => Promise<void>) | undefined;
    let marked = false;
    let keep = false;
    /** 印を取った後に読み直した Issue。取り込みの途中で失敗したら、ラベルをこのときに戻す */
    let before: Issue | null = null;
    try {
      claim = takeClaim(team, candidate.number, runId, output);
      if (claim === undefined) continue;
      // 印を取る前に読んだ一覧は古いかもしれない（ほかの実行が終えて印を放した直後など）。読み直して確かめる
      const labels = forge.issueLabels(candidate.number);
      const listed: Issue = { ...candidate, labels };
      before = listed;
      if (!isPickable(listed, forge.listOpenPullRequestHeads())) {
        output.stdout(`Issue #${listed.number} はほかの実行が先に進めていたので、取り込みません\n`);
        continue;
      }
      const picked = admitIssue(
        forge,
        config.incident,
        config.perf,
        projectDir,
        listed,
        permissions,
        output,
        runId,
      );
      if (picked === undefined) continue;
      const strategy = choose(picked);
      if (chosen.length > 0 && strategy.parallelAllowed !== true) {
        output.stdout(
          `Issue #${picked.issue.number} はほかの Issue と同時に進めないので、今回は取り込みません（${strategy.reason}）\n`,
        );
        continue;
      }
      marked = true;
      forge.editLabels(picked.issue.number, { add: [LABEL_IN_PROGRESS] });
      chosen.push({ picked, strategy, runId, releaseClaim: claim });
      keep = true;
      if (strategy.parallelAllowed !== true || chosen.length >= config.maxParallelIssues) break;
    } catch (error) {
      // 答えがそろって外した返事待ちの印も戻す
      if (before !== null) restoreLabels(forge, before, marked, [LABEL_WAITING_INFO], output);
      if (!isRunnerError(error)) {
        for (const taken of chosen) {
          settleLabels(forge, taken.picked.issue.number, RELEASE_IN_PROGRESS, output.stderr);
        }
        await releaseClaims(chosen, output, team.locks.kind);
        throw error;
      }
      failed = true;
      if (error instanceof LockRefusedError) {
        output.stderr(
          `okloom run: 取り込みの印を作れないので、ほかの Issue も取り込みません（Issue #${candidate.number}）: ${error.message}\n`,
        );
        break;
      }
      output.stderr(
        `okloom run: Issue #${candidate.number} を取り込めませんでした。取り込む前に戻して、ほかの Issue に進みます: ${messageOf(logWriteErrorOf(error) ?? error)}\n`,
      );
    } finally {
      if (!keep && claim !== undefined)
        await releaseClaim(candidate.number, claim, output, team.locks.kind);
    }
  }
  return { chosen, failed };
}

/**
 * 取り込みの途中で失敗した Issue のラベルを、取り込む前（before.labels）に戻す。marked は取り込み中の印を付けようとしたか、
 * restored は、取り込みの間に外すことのあるラベル
 */
function restoreLabels(
  forge: Forge,
  before: { readonly number: number; readonly labels: readonly string[] },
  marked: boolean,
  restored: readonly string[],
  output: Output,
): void {
  const add = restored.filter((label) => before.labels.includes(label));
  const remove = marked && !add.includes(LABEL_IN_PROGRESS) ? [LABEL_IN_PROGRESS] : [];
  if (add.length === 0 && remove.length === 0) return;
  settleLabels(
    forge,
    before.number,
    { ...(add.length > 0 ? { add } : {}), ...(remove.length > 0 ? { remove } : {}) },
    output.stderr,
  );
}

/** 動かした Okloom の版（#349）。プラグインの場所はマシンのパスなので残さない */
function harnessRecord(env: NodeJS.ProcessEnv): HarnessRecord {
  const { okloomVersion, commit, dirty, source } = describeRunningHarness(env);
  return { okloomVersion, commit, dirty, source };
}

/**
 * 起動した人（decisions.md「#334」）。ログイン名は置き場所から読み、読めなければ null にして止めない（取り込みと
 * 記録の役に立つだけで、なくても安全は変わらない）
 */
function readLaunchedBy(forge: Forge, output: Output): LaunchedBy {
  let login: string | null = null;
  if (forge.viewer !== undefined) {
    try {
      login = forge.viewer();
    } catch (error) {
      if (!(error instanceof ForgeError)) throw error;
      output.stderr(
        `okloom run: 警告: ログインしている人を読めませんでした（記録の起動した人は不明にします）: ${error.message}\n`,
      );
    }
  }
  return { login, host: hostname() };
}

/** 取り込みに使う、チームで使うための材料（decisions.md「#334」） */
type TeamPick = {
  /** 担当者で絞る（`--assignee`）。絞らなければ undefined */
  readonly assignee?: string | undefined;
  /** 取り込みの印の置き場所（remote-lock.ts） */
  readonly locks: LockStore;
  /** 起動した人（印の持ち主に書く）。わからなければ null */
  readonly by: string | null;
};

/**
 * Issue の取り込みの印を取る。取れたら放す関数を返す。ほかの実行が持っていれば、理由を出して undefined を返す
 */
function takeClaim(
  team: TeamPick,
  issueNumber: number,
  runId: string,
  output: Output,
): (() => Promise<void>) | undefined {
  const name = claimLockName(issueNumber);
  const taken = team.locks.tryTake(name, {
    runId,
    takenAt: new Date().toISOString(),
    by: team.by,
  });
  if (taken.kind === "taken") return () => taken.release();
  output.stdout(
    `Issue #${issueNumber} はほかの実行が取り込んでいるので、取り込みません（${formatOwner(taken.owner)}。印: ${team.locks.where(name)}）\n`,
  );
  return undefined;
}

/**
 * 1 件の Issue を受け付けるかを決める。閉じている Issue は飛ばし、セキュリティの事案のラベルが付いた Issue・
 * 書き込み権限のない人が書いた Issue・必須項目の足りない障害の Issue・見出しの足りない Issue は人に回す。
 * 取り込み中の印は、取り込むと決めた呼ぶ側が付ける
 */
function admitIssue(
  forge: Forge,
  incident: IncidentSettings | null,
  perfSettings: PerfSettings | null,
  projectDir: string,
  listed: Issue,
  permissions: Map<string, Permission>,
  output: Output,
  runId: string,
): Picked | undefined {
  /** 取り込まずに人に回す。印を付けられなければ投げる（呼ぶ側が取り込む前に戻す） */
  const refuse = (body: string): void =>
    refuseIssue(forge, listed.number, { body, runId }, output.stderr);
  const content = forge.issueContent(listed.number);
  if (content.state !== "OPEN") return undefined;
  // セキュリティの事案（decisions.md「M6 #199」）：中身を使わず、引用もしない決まったコメントで人に回す。
  // 公開の Issue に中身を書くこと自体が漏えいになり、無人の作業役に再現や調査をさせると危ない
  const security = securityLabelsOf(listed.labels, incident);
  if (security.length > 0) {
    refuse(securityIssueComment(LABEL_NEEDS_HUMAN));
    output.stdout(
      `Issue #${listed.number} はセキュリティの事案のラベル（${security.join("・")}）が付いているので取り込まず、人に回しました\n`,
    );
    return undefined;
  }
  // 入力の安全対策（decisions.md M2 #58）：書き手を読み、全員の権限を確かめる
  const trust = judgeIssue(content, readPermissions(forge, issueWriters(content), permissions));
  if (!trust.accepted) {
    refuse(untrustedIssueComment(trust.rejected, LABEL_NEEDS_HUMAN));
    output.stdout(
      `Issue #${listed.number} は書き込み権限のない人が書いているので取り込まず、人に回しました（${formatRejected(trust.rejected).join("、")}）\n`,
    );
    return undefined;
  }
  // 見えない文字に指示を隠した文を、作業役に渡さない（decisions.md「#481」）
  const hidden = hiddenInIncoming([
    { where: "題名", text: content.title },
    { where: "本文", text: content.body },
  ]);
  if (hidden.length > 0) {
    refuse(hiddenIssueComment(hidden, LABEL_NEEDS_HUMAN));
    output.stdout(
      `Issue #${listed.number} は見えない文字があるので取り込まず、人に回しました（${hidden.join("、")}）\n`,
    );
    return undefined;
  }
  const issue: Issue = { ...listed, title: content.title, body: content.body, url: content.url };
  // 性能の改善の Issue（decisions.md「#306」）。目標の指標と悪化させてはいけない指標は人が先に設定に書く。
  // 書いていなければ改善のループを動かさず、人に回す
  const perf = issue.labels.includes(LABEL_PERF);
  if (perf && perfSettings === null) {
    refuse(perfNotConfiguredComment());
    output.stdout(
      `Issue #${issue.number} は性能の改善の Issue ですが、設定に perf（目標の指標）がないので取り込まず、人に回しました\n`,
    );
    return undefined;
  }
  // 依存の脆弱性の対応の Issue（#298）。本文ではなく、いまのアラートを読み直してゴール・理由・完了条件を決定論で組む
  if (issue.labels.includes(LABEL_DEPS)) {
    const admitted = admitAlert({ forge, body: issue.body, projectDir });
    if (admitted.kind === "closed") {
      const alertNumber = alertNumberOf(issue.body) ?? 0;
      forge.comment(issue.number, closedAlertComment(alertNumber, admitted.state));
      forge.closeIssue(issue.number);
      output.stdout(
        `Issue #${issue.number} の Dependabot alert #${alertNumber} が ${admitted.state} になったので、取り込まずに閉じました\n`,
      );
      return undefined;
    }
    if (admitted.kind === "human") {
      refuse(
        `Okloom はこの Issue を取り込まず、人に回します（\`${LABEL_NEEDS_HUMAN}\`）。\n\n理由: ${admitted.reason}\n`,
      );
      output.stdout(`Issue #${issue.number} を取り込まず、人に回しました（${admitted.reason}）\n`);
      return undefined;
    }
    return {
      issue,
      sections: vulnerabilitySections(admitted.alert),
      digest: issueDigest(content),
      incident: null,
      incidentFields: null,
      writers: writersOf(content),
      vulnerability: vulnerabilityRecordOf(admitted.alert),
      perf: false,
    };
  }
  // 障害の Issue（decisions.md「M6 #199」）。必須項目が足りなければ、作業役を起動せずに人に回す
  const incidentLabels = incidentLabelsOf(issue.labels, incident);
  if (incident !== null && incidentLabels.length > 0) {
    const severity = incidentSeverityOf(issue.labels, incident);
    const answered = readIncidentAnswers(forge, incident, issue, permissions, output, runId);
    if (answered === undefined) return undefined;
    return {
      issue,
      sections: incidentSections(answered.fields),
      digest: issueDigest(content),
      incident: {
        labels: incidentLabels,
        severity: severity.severity,
        severityLabels: severity.labels,
        answers: answered.answers,
        fields: answered.fields,
      },
      incidentFields: answered.fields,
      writers: writersOf(content),
      vulnerability: null,
      perf,
    };
  }
  const parsed = parseIssueBody(issue.body);
  if (!parsed.ok) {
    refuse(missingHeadingsComment(parsed.missing));
    output.stdout(
      `Issue #${issue.number} は見出しが足りないので取り込まず、人に回しました（${parsed.missing.join("、")}）\n`,
    );
    return undefined;
  }
  return {
    issue,
    sections: parsed.sections,
    digest: issueDigest(content),
    incident: null,
    incidentFields: null,
    writers: writersOf(content),
    vulnerability: null,
    perf,
  };
}

/** 性能の改善の Issue を、設定に perf がないので取り込まないときのコメント */
export function perfNotConfiguredComment(): string {
  return `Okloom はこの Issue を取り込まず、人に回します（\`${LABEL_NEEDS_HUMAN}\`）。

理由: ラベル \`${LABEL_PERF}\` の性能の改善の Issue ですが、\`.okloom/config.json\` に \`perf\`（性能のテストのコマンド・目標の指標・悪化させてはいけない指標）がありません。目標と許す幅は人が先に決めます。設定に書いてから \`${LABEL_NEEDS_HUMAN}\` を外してください。
`;
}

/** 取り込んだ Issue の書き手（作った人と、題名か本文を書き換えた人） */
function writersOf(content: IssueContent): IssueWriters {
  return {
    author: content.author?.login ?? null,
    editors: [...new Set([...content.bodyEditors, ...content.titleEditors].map((w) => w.login))],
  };
}

/**
 * 障害の Issue の必須項目がそろっているかを、本文と、返事待ちなら質問への答えのコメントから決める
 * （decisions.md「M6 #201」）。そろえば本文と答えを合わせた中身を返す。足りなければ足りない項目だけを質問して
 * 返事待ちの印を付け、新しい答えがなければ何も書かずに待ち、上限を超えたら人に回す（どれも undefined）
 */
function readIncidentAnswers(
  forge: Forge,
  incident: IncidentSettings,
  issue: Issue,
  permissions: Map<string, Permission>,
  output: Output,
  runId: string,
): { fields: IncidentFields; answers: readonly AnswerRef[] } | undefined {
  const parsed = parseIncidentBody(issue.body);
  const waiting = issue.labels.includes(LABEL_WAITING_INFO);
  if (parsed.missing.length === 0) {
    if (waiting) forge.editLabels(issue.number, { remove: [LABEL_WAITING_INFO] });
    return { fields: parsed.fields, answers: [] };
  }
  const { comments, complete } = forge.issueComments(issue.number);
  const decision = decideIncidentAnswers({
    parsed,
    comments,
    commentsComplete: complete,
    permissions: readPermissions(forge, comments.flatMap(commentWriters), permissions),
    now: new Date(),
    answerWaitDays: incident.answerWaitDays,
    maxQuestions: incident.maxQuestions,
  });
  const missing = (list: readonly MissingIncidentField[]): string =>
    list.map(formatMissingField).join("、");
  switch (decision.kind) {
    case "ready": {
      const hidden = hiddenInAnswers(comments, decision.answers);
      if (hidden.length > 0) {
        refuseIssue(
          forge,
          issue.number,
          {
            body: hiddenIssueComment(hidden, LABEL_NEEDS_HUMAN),
            runId,
            ...(waiting ? { remove: [LABEL_WAITING_INFO] } : {}),
          },
          output.stderr,
        );
        output.stdout(
          `Issue #${issue.number} は答えのコメントに見えない文字があるので取り込まず、人に回しました（${hidden.join("、")}）\n`,
        );
        return undefined;
      }
      if (waiting) forge.editLabels(issue.number, { remove: [LABEL_WAITING_INFO] });
      const labels = INCIDENT_FIELDS.filter((field) => decision.answered.includes(field.id)).map(
        (field) => field.label,
      );
      output.stdout(
        `Issue #${issue.number} は質問への答えで必須項目がそろったので、取り込みます（答えで埋めた項目: ${labels.join("、")}、答えに使ったコメント ${decision.answers.length} 件）\n`,
      );
      return { fields: decision.fields, answers: decision.answers };
    }
    case "ask":
      forge.comment(
        issue.number,
        questionComment({
          missing: decision.missing,
          number: decision.number,
          maxQuestions: incident.maxQuestions,
          answerWaitDays: incident.answerWaitDays,
          waitingLabel: LABEL_WAITING_INFO,
        }),
      );
      if (!waiting) forge.editLabels(issue.number, { add: [LABEL_WAITING_INFO] });
      output.stdout(
        `Issue #${issue.number} は障害の Issue で、必須項目が足りないので取り込まず、足りない項目だけを質問して返事を待ちます（質問 ${decision.number} 回目: ${missing(decision.missing)}）\n`,
      );
      return undefined;
    case "wait":
      if (!waiting) forge.editLabels(issue.number, { add: [LABEL_WAITING_INFO] });
      output.stdout(
        `Issue #${issue.number} は質問への返事を待っています（新しい答えはありません。${decision.deadline} まで待ちます: ${missing(decision.missing)}）\n`,
      );
      return undefined;
    case "give_up":
      refuseIssue(
        forge,
        issue.number,
        {
          body: giveUpComment(decision, {
            answerWaitDays: incident.answerWaitDays,
            needsHumanLabel: LABEL_NEEDS_HUMAN,
          }),
          runId,
          ...(waiting ? { remove: [LABEL_WAITING_INFO] } : {}),
        },
        output.stderr,
      );
      output.stdout(
        `Issue #${issue.number} は障害の Issue で、答えがそろわないので人に回しました（${decision.reason}: ${missing(decision.missing)}）\n`,
      );
      return undefined;
  }
}

/**
 * `okloom retry` の Issue を取り込む。設定のラベルがすべて付いていて、Okloom の PR が開いていないこと。
 * 取り込み中の印は、--force のときだけ外して進む。人に回した印と隔離の印は外す（人がやり直すと決めたので）。
 * そのうえで、`okloom run` と同じく書き手の権限と見出しを確かめる
 */
async function pickRetryIssue(
  forge: Forge,
  config: OkloomConfig,
  projectDir: string,
  target: RetryTarget,
  output: Output,
  team: TeamPick,
  runId: string,
  choose: (picked: Picked) => StrategyRecord,
): Promise<Chosen | undefined> {
  const number = target.issueNumber;
  const labels = forge.issueLabels(number);
  const missing = config.issueLabels.filter((label) => !labels.includes(label));
  if (missing.length > 0) {
    throw new RunError(
      `Issue #${number} に設定のラベルが付いていないので、やり直しません（足りないラベル: ${missing.join(", ")}）`,
    );
  }
  if (labels.includes(LABEL_IN_PROGRESS) && !target.force) {
    throw new RunError(
      `Issue #${number} に ${LABEL_IN_PROGRESS} が付いています。ほかの okloom run が取り込んでいないことを確かめてから、--force を付けてやり直してください`,
    );
  }
  if (hasOpenPullRequest(number, forge.listOpenPullRequestHeads())) {
    throw new RunError(
      `Issue #${number} には Okloom の PR が開いています。PR を閉じてからやり直してください`,
    );
  }
  // 取り込みの印（decisions.md「#334」）。--force なら、止まった実行が残した印を消してから取る
  const name = claimLockName(number);
  if (target.force) {
    const owner = team.locks.holder(name);
    if (owner !== undefined && team.locks.remove(name, owner)) {
      output.stdout(
        `Issue #${number} の取り込みの印を消しました（${formatOwner(owner)}。印: ${team.locks.where(name)}）\n`,
      );
    }
  }
  const taken = team.locks.tryTake(name, { runId, takenAt: new Date().toISOString(), by: team.by });
  if (taken.kind === "held") {
    throw new RunError(
      `Issue #${number} はほかの実行が取り込んでいます（${formatOwner(taken.owner)}。印: ${team.locks.where(name)}）。その実行が止まっていることを確かめてから、--force を付けてやり直してください`,
    );
  }
  const releaseOwn = () => taken.release();
  let keep = false;
  try {
    const picked = admitRetryIssue(forge, config, projectDir, number, labels, output, runId);
    if (picked === undefined) return undefined;
    const chosen = { picked, strategy: choose(picked), runId, releaseClaim: releaseOwn };
    keep = true;
    return chosen;
  } catch (error) {
    restoreLabels(forge, { number, labels }, true, [...SKIP_LABELS, LABEL_WAITING_INFO], output);
    throw error;
  } finally {
    if (!keep) await releaseClaim(number, releaseOwn, output, team.locks.kind);
  }
}

function admitRetryIssue(
  forge: Forge,
  config: OkloomConfig,
  projectDir: string,
  number: number,
  labels: readonly string[],
  output: Output,
  runId: string,
): Picked | undefined {
  forge.ensureLabels();
  const stale = labels.filter((label) => SKIP_LABELS.includes(label));
  if (stale.length > 0) {
    forge.editLabels(number, { remove: stale });
    output.stdout(`Issue #${number} から ${stale.join(", ")} を外しました\n`);
  }
  const admitted = admitIssue(
    forge,
    config.incident,
    config.perf,
    projectDir,
    { number, title: "", body: "", url: "", labels: labels.filter((l) => !stale.includes(l)) },
    new Map(),
    output,
    runId,
  );
  if (admitted === undefined) return undefined;
  forge.editLabels(number, { add: [LABEL_IN_PROGRESS] });
  return { ...admitted, removedLabels: stale };
}

/**
 * okloom run・okloom retry の本体を動かし、終わったら（失敗しても）監査ログを実行記録と PR の操作に追いつかせる
 * （audit.ts。decisions.md「M7 #228」）
 */
async function execute(
  options: RunOptions,
  output: Output,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<number> {
  const ended: { rows?: RowSource } = {};
  let repoRoot: string | null = null;
  try {
    repoRoot = git(["rev-parse", "--show-toplevel"], cwd);
  } catch {
    // git のリポジトリでなければ、書く先がない。本体が理由を示して止まる
  }
  try {
    return await executeRun(options, output, env, cwd, ended);
  } finally {
    if (repoRoot !== null) {
      syncAuditAfterRun({ repoRoot, env, repo: options.repo, output, local: options.local });
      // 組織のダッシュボードの行を送る（decisions.md「#349」）。始めに読んだベースのコミットの設定を使う
      if (ended.rows !== undefined) {
        await sendRowsAfterRun({ repoRoot, env, output, ...ended.rows });
      }
    }
  }
}

/** 組織のダッシュボードに送る行の、プロジェクトと送り先の設定と、緊急停止の合図の読み方 */
type RowSource = {
  readonly projectDir: string;
  readonly settings: DashboardSettings | null;
  readonly stopSignals: () => readonly StopSignal[];
};

async function executeRun(
  options: RunOptions,
  output: Output,
  env: NodeJS.ProcessEnv,
  cwd: string,
  ended: { rows?: RowSource },
): Promise<number> {
  try {
    // 環境変数の形だけを先に確かめる
    mergeTimingFromEnv(env);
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

  // ベースのブランチとコミットを決め、合格したコミットを置く先（repo-remote.ts）。お試しモードは手元のブランチ
  const remote = options.local
    ? localRemote(repoRoot, { git })
    : originRemote(repoRoot, { repo: options.repo, env, git });
  const resolved = remote.resolveBase(options.base);
  if (!resolved.ok) throw new RunError(remote.baseHint(resolved.reason));
  const baseBranch = resolved.branch;
  if (options.base === undefined) {
    output.stdout(`ベースのブランチ: ${remote.baseLabel(baseBranch)}（${resolved.source}）\n`);
  }
  const baseCommit = remote.baseCommit(baseBranch);
  const resolvedConfig = readResolvedConfigAtRef({
    repoDir: repoRoot,
    ref: baseCommit,
    projectDir,
  });
  const config = resolvedConfig.config;
  // 版を固定していない組織パックは、止めずに警告する（docs/decisions.md「M7 #237」）
  for (const warning of resolvedConfig.warnings) output.stderr(`okloom run: 警告: ${warning}\n`);
  const packs = packRecordsOf(resolvedConfig.packs);
  const timeoutNotice = commandTimeoutBudgetNotice(config);
  if (timeoutNotice !== null) output.stderr(`okloom run: 注意: ${timeoutNotice}\n`);
  // 準備完了かをファイルだけで判定する。準備完了でなくても止めず、警告して run.json に残す（M3 #95）
  const readiness = judgeRunReadiness(repoRoot, projectDir);
  if (!readiness.ready) {
    output.stderr(
      `okloom run: 警告: プロジェクト ${projectDir} は準備完了ではありません（止めずに進みます。okloom ready で詳しく確かめられます）\n${readiness.reasons.map((r) => `  - ${r}\n`).join("")}`,
    );
  }
  const enforceNotice = runEnforceNotice(repoRoot, projectDir, config);
  if (enforceNotice !== null) output.stderr(`okloom run: 警告: ${enforceNotice}\n`);
  const hooksNotice = projectHooksNotice(repoRoot);
  if (hooksNotice !== null) output.stderr(`okloom run: 注意: ${hooksNotice}\n`);
  // スタックの版ごとの注意点（確定した .okloom/stack.json に合うスタックパック。decisions.md M3 #93）
  const stackNotes = stackNotesAtRef({
    repoDir: repoRoot,
    ref: baseCommit,
    projectDir,
    now: new Date(),
  });

  // 前の実行の作業役が動いている間に変わった clone の設定が残っていれば、Issue を取り込まずに終わる（decisions.md「#438」）
  try {
    assertCloneSettled(repoRoot);
  } catch (error) {
    throw new RunError(error instanceof Error ? error.message : String(error));
  }

  const forge = options.local
    ? openForge({
        kind: "local",
        repoRoot,
        projectDir,
        issueLabels: config.issueLabels,
        warn: (message) => output.stderr(`okloom run: ${message}\n`),
      })
    : openForge({ cwd: repoRoot, repo: options.repo, env });
  if (options.local) {
    const local = forge as unknown as LocalForge;
    output.stdout(
      `お試しモード: Issue は ${local.inboxDir} から読み、報告は ${local.outboxDir} に書きます。合格したコミットは手元のブランチに残し、自動マージはしません\n`,
    );
  }
  // 緊急停止の合図があれば、Issue を取り込まずに終わる（decisions.md「M7 #227」）
  const stopFile = stopFileOf(repoRoot);
  const stopGuard = createStopGuard(stopFile, forge, output);
  if (!options.local) {
    ended.rows = {
      projectDir,
      settings: config.dashboard,
      stopSignals: () => readStop(stopFile, forge).signals,
    };
  }
  const stopped = stopGuard("pick");
  if (stopped !== null) {
    output.stderr(
      `okloom run: 緊急停止中なので、Issue を取り込みません。再開は okloom resume（docs/emergency-stop.md）\n${stopped.signals.map((signal) => `  - ${formatStopSignal(signal)}\n`).join("")}`,
    );
    return STOP_EXIT_CODE;
  }
  const runsDir = runsDirOf(repoRoot);
  // 構成と effort（戦略セレクタ。docs/decisions.md「M5 #165」「M5 #167」）。過去の実行記録は、同じリポジトリの
  // okloom run の記録から集計する（この実行の run.json はまだない）
  const choose = (picked: Picked): StrategyRecord => {
    // セレクタのリスクの材料には、やり直しで外した人に回した印も入れる
    const labels = [...new Set([...picked.issue.labels, ...(picked.removedLabels ?? [])])];
    return chooseStrategy({
      config,
      // 障害の Issue は、報告の起きたことと期待した動きだけで大きさを数える（M6 #213）
      issue: {
        body: picked.issue.body,
        done: picked.sections.done,
        labels,
        incident: picked.incidentFields,
      },
      history: summarizeHistory(
        readRunRecords(runsDir).runs.map((loaded) => loaded.run),
        { projectDir, issueNumber: picked.issue.number, now: new Date() },
      ),
    });
  };
  const { retry } = options;
  const notice = aliasNotice(env);
  if (notice !== "") output.stdout(notice);
  // チームで使う（decisions.md「#334」）：取り込みの印は origin の参照（お試しモードは手元のファイル）に置く
  const launchedBy = readLaunchedBy(forge, output);
  const team: TeamPick = {
    assignee: options.assignee,
    locks: remote.kind === "local" ? localLocks(repoRoot) : originLocks(repoRoot, env),
    by: launchedBy.login,
  };
  // Issue を取り込んでから落ちないよう、環境変数の誤りなどは先に確かめる
  // コマンドの上限を延ばした設定では、取り込み後とマージ後の検証ゲートの分も待つ（decisions.md「#410」）
  const timing = mergeTimingFromEnv(env, mergeExtraMs(config));
  const harness = harnessRecord(env);
  let chosen: Chosen[];
  let pickFailed = false;
  if (retry === undefined) {
    // 依存の脆弱性の知らせ（#298）：取り込みの前に、Dependabot alert ごとの Issue を作る
    syncVulnerabilityAlerts({ forge, config, projectDir, output });
    ({ chosen, failed: pickFailed } = await pickIssues(
      forge,
      config,
      projectDir,
      output,
      choose,
      team,
    ));
  } else {
    const runId = newRunId();
    const taken = await pickRetryIssue(
      forge,
      config,
      projectDir,
      retry,
      output,
      team,
      runId,
      choose,
    );
    chosen = taken === undefined ? [] : [taken];
  }
  // 取り込めなかった Issue があれば、ほかの Issue がどう終わっても 1
  if (pickFailed && chosen.length === 0) return 1;
  try {
    const exitCode = await runChosen(
      chosen,
      {
        options,
        env,
        repoRoot,
        projectDir,
        baseBranch,
        baseCommit,
        config,
        readiness,
        packs,
        stackNotes,
        forge,
        remote,
        timing,
        stopGuard,
        locks: team.locks,
        by: team.by,
        launchedBy,
        harness,
      },
      output,
    );
    return pickFailed ? 1 : exitCode;
  } finally {
    // 取り込みの印は、Issue ごとの実行が終わったら（人に回した・失敗したときも）放す
    await releaseClaims(chosen, output, team.locks.kind);
  }
}

/** 取り込みの印をすべて放す。1 件を放せなくても、残りの印と、決まった終了コードを失わない */
export async function releaseClaims(
  chosen: readonly {
    readonly picked: { readonly issue: { readonly number: number } };
    readonly releaseClaim: () => Promise<void>;
  }[],
  output: Output,
  kind: LockStore["kind"] = "origin",
): Promise<void> {
  for (const { picked, releaseClaim: release } of chosen) {
    await releaseClaim(picked.issue.number, release, output, kind);
  }
}

/** 取り込みの印を 1 つ放す。放せなくても投げず、直すコマンドを示す */
async function releaseClaim(
  number: number,
  release: () => Promise<void>,
  output: Output,
  kind: LockStore["kind"],
): Promise<void> {
  try {
    await release();
  } catch (error) {
    output.stderr(
      `okloom: Issue #${number} の取り込みの印を消せませんでした。残っていれば ${cleanLockCommand(claimLockName(number), kind)} で消してください: ${messageOf(error)}\n`,
    );
  }
}

/** 取り込んだ Issue を進める（1 件なら単独で、複数なら並べて） */
async function runChosen(chosen: Chosen[], shared: SharedRun, output: Output): Promise<number> {
  const { options, config } = shared;
  const { retry } = options;
  if (chosen.length === 0) {
    if (retry !== undefined) {
      output.stderr(`Issue #${retry.issueNumber} を取り込めませんでした\n`);
      return 1;
    }
    output.stdout(`取り込む Issue はありません（ラベル: ${config.issueLabels.join(", ")}）\n`);
    return 0;
  }
  const [only] = chosen;
  if (chosen.length === 1 && only !== undefined) {
    return (await runIssue(shared, only, output)).exitCode;
  }

  // Issue 単位の並列（docs/decisions.md「M5 #168」）。Issue ごとに worktree・ブランチ・実行記録・費用の上限を分け、
  // 作業役と ① は同時に動かす。② E2E は順番を取って 1 つずつ動かし、統合は自動マージの順番（merge.lock）で 1 件ずつ
  const numbers = chosen.map((c) => c.picked.issue.number);
  output.stdout(
    `${chosen.length} 件の Issue（${numbers.map((n) => `#${n}`).join("・")}）を同時に進めます（上限 ${config.maxParallelIssues} 件）\n`,
  );
  const parallel: SharedRun = {
    ...shared,
    e2eTurn: createE2eTurn(),
    concurrentIssues: chosen.length,
  };
  const settled = await Promise.allSettled(
    chosen.map((c) =>
      runIssue(
        parallel,
        { ...c, strategy: withStructure(c.strategy, "parallel", numbers) },
        prefixedOutput(output, `[#${c.picked.issue.number}] `),
      ),
    ),
  );
  let exitCode = 0;
  let unexpected: unknown;
  const lines: string[] = [];
  for (const [index, result] of settled.entries()) {
    const number = numbers[index] ?? 0;
    if (result.status === "fulfilled") {
      lines.push(formatIssueOutcome(number, result.value.record, result.value.exitCode));
      // 緊急停止（3）は、人に回した・失敗した（1）がなければ 3
      if (result.value.exitCode === STOP_EXIT_CODE) {
        if (exitCode === 0) exitCode = STOP_EXIT_CODE;
      } else if (result.value.exitCode !== 0) {
        exitCode = 1;
      }
      continue;
    }
    // 1 件のランナーの失敗で、ほかの Issue は止めない。終わってからまとめて出す
    exitCode = 1;
    const error = result.reason;
    const message = error instanceof Error ? error.message : String(error);
    output.stderr(`okloom run: [#${number}] ${message}\n`);
    lines.push(`Issue #${number}: 失敗しました（${message.split("\n")[0]}）`);
    if (!isRunnerError(error) && unexpected === undefined) unexpected = error;
  }
  output.stdout(`各 Issue の結末:\n${lines.map((line) => `  ${line}\n`).join("")}`);
  if (unexpected !== undefined) throw unexpected;
  return exitCode;
}

/** 取り込んだ Issue と、その構成と effort・実行 ID・取り込みの印を放す関数 */
type Chosen = {
  readonly picked: Picked;
  readonly strategy: StrategyRecord;
  readonly runId: string;
  readonly releaseClaim: () => Promise<void>;
};

/** 1 回の okloom run の中で、Issue ごとの実行が共有するもの */
type SharedRun = {
  readonly options: RunOptions;
  readonly env: NodeJS.ProcessEnv;
  readonly repoRoot: string;
  readonly projectDir: string;
  readonly baseBranch: string;
  readonly baseCommit: string;
  readonly config: OkloomConfig;
  readonly readiness: RunRecord["readiness"];
  /** 重ねた組織パックと版（run.json の packs） */
  readonly packs: NonNullable<RunRecord["packs"]>;
  readonly stackNotes: ReturnType<typeof stackNotesAtRef>;
  readonly forge: Forge;
  /** ベースと、合格したコミットを置く先（repo-remote.ts） */
  readonly remote: RepoRemote;
  readonly timing: MergeTiming;
  /** 同時に動く検証ゲートの E2E の順番。並べないときは undefined */
  readonly e2eTurn?: E2eTurn | undefined;
  /** 別の clone・別のマシンと共有する印（取り込みと自動マージの順番。decisions.md「#334」） */
  readonly locks: LockStore;
  /** 起動した人のログイン名（印の持ち主に書く）。わからなければ null */
  readonly by: string | null;
  /** 起動した人（実行記録の launchedBy。ホスト名は公開される文に書かない） */
  readonly launchedBy: LaunchedBy;
  /** 同時に進める Issue の件数（実行記録の conditions）。並べないときは省略 */
  readonly concurrentIssues?: number;
  /** 動かした Okloom の版（実行記録の harness。#349） */
  readonly harness: HarnessRecord;
  /** 緊急停止の合図を区切りごとに読む（stop.ts。decisions.md「M7 #227」） */
  readonly stopGuard: StopGuard;
};

/** Issue 1 件の実行の結果。record は実行記録を作る前に失敗したら null */
type IssueRunResult = { readonly exitCode: number; readonly record: RunRecord | null };

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** worktree・git・claude の場所の安全に関わる例外か。先に進まず、人に回す */
function isWorktreeSafetyError(error: unknown): error is Error {
  return (
    error instanceof WorktreeChangedError ||
    error instanceof GitObjectError ||
    error instanceof ClaudePlaceError
  );
}

/** ランナーが利用者に理由を示して止まる失敗（git・gh・設定）か */
function isRunnerError(error: unknown): error is Error {
  return (
    error instanceof RunError ||
    error instanceof ForgeError ||
    error instanceof ConfigError ||
    error instanceof LockError ||
    error instanceof WorktreeChangedError ||
    error instanceof GitObjectError ||
    logWriteErrorOf(error) !== null
  );
}

/** 行の頭に prefix を付けて出す Output（並べた Issue の出力を見分ける） */
export function prefixedOutput(output: Output, prefix: string): Output {
  const wrap = (write: (text: string) => void): ((text: string) => void) => {
    let atLineStart = true;
    return (text) => {
      if (text === "") return;
      const body = text.replace(/\n(?!$)/g, `\n${prefix}`);
      write(`${atLineStart ? prefix : ""}${body}`);
      atLineStart = text.endsWith("\n");
    };
  };
  return { stdout: wrap(output.stdout), stderr: wrap(output.stderr) };
}

/** 並べた Issue 1 件の結末の 1 行（実行記録から） */
export function formatIssueOutcome(
  number: number,
  record: RunRecord | null,
  exitCode: number,
): string {
  const tail = ` → 終了コード ${exitCode}`;
  if (record === null) return `Issue #${number}: 実行記録を作る前に止まりました${tail}`;
  const where = `（実行 ID ${record.runId}）`;
  switch (record.status) {
    case "pr_created": {
      const merge = record.merge;
      const what =
        merge === null
          ? "PR を作りました"
          : merge.status === "merged"
            ? "PR をマージしました"
            : merge.status === "base_failed"
              ? merge.afterMerge == null || !isJudged(merge.afterMerge.gate)
                ? "PR をマージしましたが、マージ後のベースブランチを検証できませんでした"
                : "PR をマージしましたが、マージ後のベースブランチの検証で落ちました"
              : merge.status === "needs_review"
                ? "PR を作り、自動マージせずに人に回しました"
                : merge.status === "unknown"
                  ? "PR を作りましたが、自動マージされたかを確かめられず、人に回しました"
                  : record.stop !== null
                    ? "PR を作りました（緊急停止で自動マージを止めました）"
                    : `PR を作りました（自動マージをやめました${merge.reason === null ? "" : `：${merge.reason}`}）`;
      return `Issue #${number}: ${what}: ${record.pullRequest ?? ""}${where}${tail}`;
    }
    case "needs_human":
      return `Issue #${number}: 人に回しました${where}${tail}`;
    case "returned":
      return `Issue #${number}: ${record.quarantined ? "隔離しました" : "取り込む前に戻しました"}${where}${tail}`;
    case "stopped":
      return `Issue #${number}: 緊急停止で止めました${where}${tail}`;
    default:
      return `Issue #${number}: 失敗しました（${record.reason ?? record.status}）${where}${tail}`;
  }
}

/**
 * ランナー自身の失敗を人に知らせる（decisions.md「#468」）。PR があれば PR を、なければ Issue を人に回す。自動マージの
 * 結末（merge）が決まっていれば、そちらで知らせてあるので何も書かない（「#467」）
 */
export function reportRunFailure(input: {
  readonly forge: Pick<
    Forge,
    | "editLabels"
    | "labelFix"
    | "comment"
    | "issueComments"
    | "viewPullRequest"
    | "addPullRequestLabels"
    | "commentPullRequest"
  >;
  readonly record: Pick<RunRecord, "runId" | "issue" | "branch" | "pullRequest" | "merge">;
  readonly reason: string;
  /** この実行が、もう PR に人へ回す知らせを書いた */
  readonly told: boolean;
  readonly output: Output;
}): void {
  const { forge, record, reason, told, output } = input;
  const { runId, branch, pullRequest } = record;
  const { number } = record.issue;
  if (record.merge !== null || told) return;
  if (pullRequest === null) {
    const labeled = settleIssue(
      forge,
      number,
      {
        body: formatRunFailedComment({ runId, branch, reason }),
        labels: { add: [LABEL_NEEDS_HUMAN], remove: [LABEL_IN_PROGRESS] },
        notice: { runId, kind: "failed" },
      },
      output.stderr,
    );
    if (labeled) output.stderr(`Issue #${number} を人に回しました\n`);
    return;
  }
  // 閉じた・マージ済みの PR と、もう人に回してある PR には書かない。読めなければ、書いておく
  try {
    const view = readAgain(() => forge.viewPullRequest(pullRequest));
    if (view.state !== "OPEN" || view.labels.includes(LABEL_NEEDS_REVIEW)) return;
  } catch (error) {
    output.stderr(`okloom: PR の状態を読めませんでした: ${messageOf(error)}\n`);
  }
  settlePullRequest(
    forge,
    pullRequest,
    formatPullRequestFailedComment({ runId, reason }),
    output.stderr,
  );
}

/**
 * 取り込んだ Issue 1 件を、worktree を作って作業役 → 検証 → PR → 自動マージまで進める。並べるときは Issue ごとに
 * 呼び、worktree・ブランチ・実行記録・費用と時間の上限はそれぞれで持つ
 */
async function runIssue(
  shared: SharedRun,
  chosen: Chosen,
  output: Output,
): Promise<IssueRunResult> {
  const { options, env, repoRoot, projectDir, baseCommit, config, forge } = shared;
  const { picked, strategy } = chosen;
  const { issue, sections, digest } = picked;
  const { retry } = options;
  const { stackNotes } = shared;

  const { runId } = chosen;
  const stateDir = repoStateDir(env, repoRoot);
  const runDir = join(runsDirOf(repoRoot), runId);
  const worktree = join(stateDir, "worktrees", runId);
  const branch = branchNameOf(issue.number, runId);
  try {
    mkdirPrivate(runDir);
    mkdirPrivate(join(stateDir, "worktrees"));
    git(["worktree", "add", "--quiet", "-b", branch, worktree, baseCommit], repoRoot);
    guardWorktree(worktree);
  } catch (error) {
    settleLabels(forge, issue.number, RELEASE_IN_PROGRESS, output.stderr);
    throw error;
  }
  output.stdout(
    `Issue #${issue.number}「${issue.title}」を取り込みました（実行 ID ${runId}${retry === undefined ? "" : `。${retry.runId} のやり直し`}）\n`,
  );
  output.stdout(
    `worktree: ${worktree}\nブランチ: ${branch}\nスタックの注意点: ${stackNotes.reason}\n`,
  );
  output.stdout(`構成と effort: ${formatStrategy(strategy)}（${strategy.reason}）\n`);
  /** PR に人へ回す知らせを書いた */
  let told = false;
  /** 片付けられなくても、Issue を戻すなどの続きを止めない */
  const removeOwnWorktree = (): void => {
    try {
      removeWorktree(repoRoot, worktree, { force: true });
      git(["branch", "-D", branch], repoRoot);
    } catch (error) {
      output.stderr(
        `okloom: worktree とブランチ ${branch} を片付けられませんでした。okloom clean で片付けてください: ${messageOf(error)}\n`,
      );
    }
  };
  const first: RunRecord = {
    version: RUN_RECORD_VERSION,
    runId,
    repoRoot,
    projectDir,
    base: { branch: shared.baseBranch, commit: baseCommit },
    issue: { number: issue.number, title: issue.title, url: issue.url, writers: picked.writers },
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
    retryOf: retry?.runId ?? null,
    launchedBy: shared.launchedBy,
    conditions: conditionsOf(shared.concurrentIssues ?? 1),
    harness: shared.harness,
    environmentFailure: null,
    quarantined: false,
    readiness: shared.readiness,
    packs: shared.packs,
    eval: null,
    strategy,
    incident: picked.incident,
    investigation: null,
    stop: null,
    vulnerability: picked.vulnerability,
    perf: null,
    staging: null,
  };
  let log: RunLog;
  try {
    log = new RunLog(runDir, first, output.stderr);
  } catch (error) {
    // 何も始めていないので、取り込む前に戻す
    settleLabels(forge, issue.number, RELEASE_IN_PROGRESS, output.stderr);
    removeOwnWorktree();
    throw error;
  }
  // 時間は実行を始めたとき（run.json の startedAt）から数える（decisions.md M2 #55）
  const budget = new Budget(config.budget, Date.parse(log.record.startedAt));
  // 調査キットの認証情報は、ランナーの側（情報源のコマンド）にだけ渡す。作業役・検証ゲート・評価役・hook・
  // 自動マージのコマンドに渡す環境からは取り除く（decisions.md「M6 #202」）
  const childEnv = withoutStagingAliases(withoutCredentials(env, config.investigation));

  const finish = finishOf(log, baseCommit, worktree);
  const handOff = (
    headline: string,
    pushed = false,
    extra: Partial<RunRecord> | undefined = undefined,
    noCommits = false,
  ): number => {
    finish("needs_human", headline, extra);
    // ベースで check が落ちて作業役を起動しなかったときは、落ちたコマンドとログの場所を書く（decisions.md「#321」）
    const baseCheck = log.record.baseCheck ?? null;
    // ラベルを変えられなければ取り込み中の印が残るので、次の実行も取り込まない
    const labeled = settleIssue(
      forge,
      issue.number,
      {
        body:
          baseCheck !== null && baseCheck.status === "failed" && log.record.attempts.length === 0
            ? formatBaseCheckComment({ runId, headline, record: baseCheck })
            : formatHandOffComment({
                runId,
                branch,
                attempts: log.record.attempts,
                ...otherLaunchesOf(log.record),
                headline,
                pushed,
                noCommits,
                issueKind:
                  log.record.incident !== null
                    ? "incident"
                    : (log.record.vulnerability ?? null) !== null
                      ? "deps"
                      : "task",
              }),
        labels: { add: [LABEL_NEEDS_HUMAN], remove: [LABEL_IN_PROGRESS] },
        notice: { runId, kind: "hand-off" },
      },
      output.stderr,
    );
    output.stderr(
      `${headline}\n${labeled ? `Issue #${issue.number} を人に回しました。` : ""}実行記録: ${runDir}\n`,
    );
    return 1;
  };
  /**
   * claude が環境のせいで動けなかった。Issue を人に回さずに取り込む前に戻し、続けて戻した Issue は
   * 隔離する（decisions.md M2 #60）。作業役がコミットしていなければ、worktree とブランチを片付ける。
   * 続けて戻したかは実行記録で数えるので、記録を残せなければ、戻さずに人に回す（「#461」）
   */
  const returnIssue = (failure: EnvironmentFailureRecord, headCommit: string): number => {
    finish("returned", environmentFailureReason(failure), { environmentFailure: failure });
    if (headCommit === baseCommit) {
      // ディスクがいっぱいだと、git も書けずに落ちることがある
      removeOwnWorktree();
    } else {
      output.stderr(
        `作業役のコミットは手元のブランチ ${branch} に残しました（worktree は okloom clean で片付けられます）\n`,
      );
    }
    if (log.problem !== null) {
      // 片付けて空きができたら書ける
      if (!log.keep({})) {
        return handOff(
          `${environmentFailureReason(failure)}。実行記録を残せず、続けて戻した回数を数えられないので、取り込む前には戻しません`,
          false,
          { environmentFailure: null },
          headCommit === baseCommit,
        );
      }
      output.stderr("okloom: 実行記録を書き直しました\n");
    }
    const runs = readRunRecords(dirname(runDir)).runs.map((loaded) => loaded.run);
    if (shouldQuarantine(runs, issue.number)) {
      log.keep({ quarantined: true });
      const quarantined = settleIssue(
        forge,
        issue.number,
        {
          body: formatQuarantineComment(consecutiveEnvironmentFailures(runs, issue.number)),
          labels: { add: [LABEL_QUARANTINED], remove: [LABEL_IN_PROGRESS] },
          notice: { runId, kind: "quarantined" },
        },
        output.stderr,
      );
      if (quarantined) {
        output.stderr(
          `Issue #${issue.number} を隔離しました（${LABEL_QUARANTINED}）。実行記録: ${runDir}\n`,
        );
      }
      return 1;
    }
    if (settleLabels(forge, issue.number, RELEASE_IN_PROGRESS, output.stderr)) {
      output.stderr(`Issue #${issue.number} を取り込む前に戻しました\n`);
    }
    return 1;
  };

  /**
   * 緊急停止の合図で止まった（decisions.md「M7 #227」）。worktree とブランチは残し、Issue は取り込む前に戻す。
   * 置き場所に書けなくても（合図を読めなかったのが置き場所の失敗のこともある）、止めた結末と終了コードは変えない
   */
  const stopRun = (stop: StopRecord): number => {
    finish("stopped", formatStopReason(stop), { stop });
    const released = settleIssue(
      forge,
      issue.number,
      {
        body: formatStoppedIssueComment({ runId, branch, stop }),
        labels: RELEASE_IN_PROGRESS,
        notice: { runId, kind: "stopped" },
      },
      output.stderr,
    );
    if (!released) output.stderr(`再開の前に ${LABEL_IN_PROGRESS} を外してください\n`);
    output.stderr(
      `${formatStopReason(stop)}\nworktree とブランチ ${branch} は残しました。実行記録: ${runDir}\n`,
    );
    return STOP_EXIT_CODE;
  };

  try {
    const investigation =
      picked.incident !== null && config.investigation !== null
        ? await investigate(config, projectDir, worktree, runDir, env, log, output)
        : null;
    // ベースで check が落ちていてよいという明示（decisions.md「#321」）。書き込み権限のある人が付けたときだけ効く
    const baseCheckSkip = judgeBaseCheckLabel(forge, issue);
    if (baseCheckSkip.ignored !== null) {
      output.stdout(`ベースの check を飛ばす明示を効かせません: ${baseCheckSkip.ignored}\n`);
    }
    const exitCode = await attemptLoop({
      issue,
      sections,
      config,
      projectDir,
      baseCommit,
      baseIn: shared.remote.kind,
      branch,
      worktree,
      runDir,
      env: childEnv,
      baseCheckSkippedBy: baseCheckSkip.by,
      output,
      log,
      budget,
      stackNotes: stackNotes.section,
      strategy,
      e2eTurn: shared.e2eTurn,
      incident: picked.incidentFields,
      investigation,
      perf: picked.perf ? config.perf : null,
      // ステージングの段だけに、別名を残したランナーの環境を渡す（decisions.md「#311」）
      staging:
        config.staging === null
          ? null
          : { runnerEnv: withoutCredentials(env, config.investigation) },
      stop: { guard: shared.stopGuard, stopped: stopRun },
      reviewFindings: "report",
      outlet: {
        handOff,
        returnIssue,
        passed: (result) =>
          openPullRequest({
            ...result,
            config,
            projectDir,
            repoRoot,
            env: childEnv,
            merge: options.merge,
            local: options.local,
            remote: shared.remote,
            timing: shared.timing,
            e2eTurn: shared.e2eTurn,
            locks: shared.locks,
            by: shared.by,
            issueLabels: issue.labels,
            issueDigest: digest,
            issueAnswers: picked.incident?.answers ?? [],
            forge,
            told: () => {
              told = true;
            },
            output,
            log,
            runDir,
            finish,
            handOff,
            stopGuard: shared.stopGuard,
            stopRun,
          }),
      },
    });
    return { exitCode, record: log.record };
  } catch (error) {
    // 試行を始める前（調査キット・サンドボックスの用意）に記録を書けなければ、試行の途中と同じに戻す（decisions.md「#461」）
    const unwritable = logWriteErrorOf(error);
    if (unwritable !== null && log.record.pullRequest !== null) {
      // PR があるので、取り込む前には戻さない
      output.stderr(`okloom: ${unwritable.message}\n`);
      reportRunFailure({ forge, record: log.record, reason: unwritable.message, told, output });
      if (log.record.status === "running") finish("pr_created", null);
      return { exitCode: 1, record: log.record };
    }
    if (unwritable !== null && log.record.status === "running") {
      let head: string | null = null;
      try {
        head = git(["rev-parse", "HEAD"], worktree);
      } catch (unread) {
        output.stderr(`okloom: ${messageOf(unread)}\n`);
      }
      if (head !== null) {
        output.stderr(`okloom: ${unwritable.message}\n`);
        const exitCode = returnIssue(
          { role: "setup", kind: LOG_FAILURE_KIND, reason: unwritable.message },
          head,
        );
        return { exitCode, record: log.record };
      }
    }
    // ランナー自身の失敗（git・gh など）。結末を記録に残し、人に知らせてから、呼ぶ側に返す
    if (log.record.status === "running") {
      const reason = messageOf(unwritable ?? error);
      finish("failed", reason);
      reportRunFailure({ forge, record: log.record, reason, told, output });
    }
    throw error;
  }
}

/**
 * 障害の Issue で、作業役を起動する前に調査キットの情報源から集める（decisions.md「M6 #202」）。情報源のコマンドには
 * ランナーの環境（認証情報を含む）を渡し、伏せて切り詰めた結果を run.json の investigation に残す。情報源が落ちても
 * 止めない（落ちたことは記録と、作業役・評価役に渡すファイルに書く）
 */
async function investigate(
  config: OkloomConfig,
  projectDir: string,
  worktree: string,
  runDir: string,
  env: NodeJS.ProcessEnv,
  log: RunLog,
  output: Output,
): Promise<LoopInvestigation | null> {
  const settings = config.investigation;
  if (settings === null) return null;
  output.stdout(`調査キットの情報源 ${settings.sources.length} 件から記録を集めます\n`);
  const collected = await collectInvestigation({
    settings,
    cwd: projectDir === "." ? worktree : join(worktree, projectDir),
    env,
  });
  const dir = join(runDir, INVESTIGATION_DIR);
  writeInvestigationFiles(dir, collected);
  log.update({ investigation: collected.record });
  for (const source of collected.record.sources) {
    const redacted = Object.values(source.redactions).reduce((sum, n) => sum + n, 0);
    output.stdout(
      `- ${source.id}: ${source.status}${source.detail === null ? "" : `（${source.detail}）`}、${source.bytes} バイト${source.truncated ? "（切り詰めあり）" : ""}、伏せた数 ${redacted}\n`,
    );
  }
  return { collected, dir };
}

/** 試行のほかに費用のかかったもの（起動の前のログインの更新・合格の後の指摘）の記録があれば、報告に渡す */
const otherLaunchesOf = (
  record: Pick<RunRecord, "loginRefreshes" | "reviewFindings">,
): Pick<RunRecord, "loginRefreshes" | "reviewFindings"> => ({
  ...(record.loginRefreshes === undefined ? {} : { loginRefreshes: record.loginRefreshes }),
  ...(record.reviewFindings === undefined ? {} : { reviewFindings: record.reviewFindings }),
});

/** 実行の結末を記録する。extra は結末と一緒に書く項目（environmentFailure など） */
export type Finish = (
  status: Exclude<RunStatus, "running">,
  reason: string | null,
  extra?: Partial<RunRecord>,
) => void;

/** ベースから head までのコミットの ID。古い順 */
function commitsBetween(worktree: string, base: string, head: string): string[] {
  const list = git(["rev-list", "--reverse", `${base}..${head}`, "--"], worktree);
  return list === "" ? [] : list.split("\n");
}

/**
 * 結末を run.json に書く関数を作る。commits は判定した（最後の回の）コミットまでで、自動マージで worktree の
 * HEAD が動いても変わらない
 */
export function finishOf(log: RunLog, baseCommit: string, worktree: string): Finish {
  return (status, reason, extra = {}) => {
    // git を動かせずに止まったときは、判定するコミットを決めたときに控えた一覧を残す（docs/decisions.md「#446」）
    let { commits } = log.record;
    try {
      const head = log.record.attempts.at(-1)?.headCommit ?? "HEAD";
      commits = commitsBetween(worktree, baseCommit, head);
    } catch {
      // worktree が読めなくても、結末は残す
    }
    const finishedAt = new Date();
    log.keep({
      ...extra,
      status,
      reason,
      commits,
      finishedAt: finishedAt.toISOString(),
      durationMs: finishedAt.getTime() - Date.parse(log.record.startedAt),
    });
  };
}

/** claude か setup が環境のせいで動けなかったときの、結末の理由 */
export function environmentFailureReason(failure: EnvironmentFailureRecord): string {
  if ([CACHE_FAILURE_KIND, LOG_FAILURE_KIND, SANDBOX_LOST_KIND].includes(failure.kind)) {
    return failure.reason;
  }
  if (failure.role === "setup") {
    return `作業役の起動の前の setup が落ちたので、作業役を起動しませんでした（${failure.kind}）: ${failure.reason}`;
  }
  const role = failure.role === "worker" ? "作業役" : "評価役";
  return `${role}が環境のせいで動けませんでした（${failure.kind}）: ${failure.reason}`;
}

/** 作業役の起動の前の setup のログを置く、実行記録の置き場所の中のディレクトリ */
export const SETUP_LOG_DIR = "setup";

/**
 * 作業役を起動する前に、設定の setup のコマンドを worktree のプロジェクトのディレクトリで順に動かす
 * （docs/decisions.md「M4 #152」）。作業役と Stop hook の check が、依存の入った worktree で動くようにする。
 * ログは実行記録の置き場所の `setup/setup-<n>.log` に書く。すべて通れば null、落ちたら環境の失敗を返す
 */
export async function runSetupBeforeWorker(options: {
  readonly commands: readonly string[];
  /** 動かす worktree（中身はベースのコミット） */
  readonly worktree: string;
  readonly workDir: string;
  readonly runDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly output: Output;
  readonly timeoutMs: number;
  /** setup を包むサンドボックス（sandbox.ts。docs/decisions.md「#348」）。省略時は包まない */
  readonly sandbox?: CommandWrapper | null;
  /** 落ちたときに、サンドボックスが止めたものと直し方を添える（sandbox.ts の failureNote） */
  readonly explain?: (logPath: string) => Promise<SandboxFailureNote | null>;
}): Promise<EnvironmentFailureRecord | null> {
  if (options.commands.length === 0) return null;
  return withSetupTurn(options.worktree, "base", () => runSetupCommands(options));
}

async function runSetupCommands(
  options: Parameters<typeof runSetupBeforeWorker>[0],
): Promise<EnvironmentFailureRecord | null> {
  const { commands, workDir, runDir, env, output, timeoutMs } = options;
  makeDirInside(runDir, SETUP_LOG_DIR);
  const encoding = systemFallbackEncoding();
  for (const [index, command] of commands.entries()) {
    output.stdout(`作業役の起動の前に setup を動かします: ${command}\n`);
    const logFile = `${SETUP_LOG_DIR}/setup-${index + 1}.log`;
    const exit = await executeCommand(
      command,
      workDir,
      env,
      timeoutMs,
      join(runDir, logFile),
      encoding,
      { sandbox: options.sandbox ?? null },
    );
    if (exit.exitCode === 0 && !exit.timedOut && exit.spawnError === null) continue;
    const what = exit.timedOut
      ? commandTimeoutText(timeoutMs / 1000)
      : exit.spawnError !== null
        ? `起動できませんでした（${exit.spawnError}）`
        : `終了コード ${exit.exitCode ?? exit.signal} で終わりました`;
    const notes = [
      (await options.explain?.(join(runDir, logFile)))?.text ?? null,
      withheldTokensNote(env),
    ].filter((text) => text !== null);
    const note = notes.length === 0 ? null : notes.join("。");
    output.stderr(
      `okloom: setup の ${command} が${what}\n${exit.outputTail}\n${note === null ? "" : `${note}\n`}`,
    );
    return {
      role: "setup",
      kind: SETUP_FAILURE_KIND,
      reason: `${command} が${what}（ログ: ${logFile}）${note === null ? "" : `。${note}`}`,
    };
  }
  return null;
}

/** 検証に合格したときに、出口に渡すもの */
export type PassedResult = {
  /** 判定したコミット（記録し直したなら、そのコミット）。worktree はこのコミットの中身に戻してある */
  readonly headCommit: string;
  /** setup の後の状態。この後にプロジェクトのコマンドを動かすなら、writeSetupState で書き直す（#446） */
  readonly setupState: SetupState;
  readonly gate: GateResult;
  /** Okloom が記録し直した現在の動作の記録。記録し直していなければ null */
  readonly baselineUpdate: BaselineUpdate | null;
  /**
   * 評価役が Issue の求める変化と判定した E2E のテストの変更と、判定した中身（decisions.md「M4 #88」）。
   * 自動マージで ①② を回し直すとき、中身が同じなら保護されたパスの変更に数えない。なければ空
   */
  readonly judgedE2eTests: readonly JudgedE2eTest[];
  /** 評価役が off なら null */
  readonly evaluation: EvaluationResult | null;
  /** 合格した回で、observe の段が止めなかったもの */
  readonly observed: readonly Observation[];
  readonly workerSummary: string;
  /** 合格した回のテストの品質の硬いルールの結果（#347）。動かしていなければ（modes.testQuality が off）null */
  readonly testQuality: TestQualityResult | null;
  /** この実行のサンドボックス。自動マージで回し直す ①② も包む（#372） */
  readonly sandbox: SandboxSession;
};

/**
 * 障害の Issue で、作業役が再現テストを置けるテストの置き場所（設定の tests と e2e.tests）。保護されたパスの中は除く。
 * ただし E2E のテストの変更を評価役が判定するなら、e2e.tests は保護されたパスより優先する（decisions.md「M4 #88」「M6 #200」）
 */
export function reproductionTestPaths(config: OkloomConfig, e2eJudged: boolean): string[] {
  return [
    ...config.e2e.tests.filter((path) => e2eJudged || !isProtectedPath(config, path)),
    ...config.tests.filter((path) => !isProtectedPath(config, path)),
  ];
}

/**
 * 試行のループの出口。`okloom run` は GitHub に出し（コメント・ラベル・PR・自動マージ）、`okloom eval` は
 * 記録だけを残す（decisions.md「M4 #116」）。どれも終了コードを返し、run.json の結末を書く
 */
export type Outlet = {
  /** 人に回す（検証に合格しない・直せない理由・上限・作業役の失敗） */
  readonly handOff: (headline: string) => number;
  /** claude が環境のせいで動けなかった */
  readonly returnIssue: (failure: EnvironmentFailureRecord, headCommit: string) => number;
  /** 検証に合格した */
  readonly passed: (result: PassedResult) => Promise<number>;
};

export type LoopContext = {
  /** 作業役と評価役に渡す Issue。採点では number が 0 */
  readonly issue: { readonly number: number; readonly title: string; readonly url: string };
  readonly sections: IssueSections;
  readonly config: OkloomConfig;
  readonly projectDir: string;
  readonly baseCommit: string;
  /** ベースのブランチのある所。作業役がベースを取り込んで入ったコミットの見分けに使う。push しない採点などでは省く */
  readonly baseIn?: BaseLocation;
  readonly branch: string;
  readonly worktree: string;
  readonly runDir: string;
  /** 作業役・ゲート・評価役に渡す環境変数のもと */
  readonly env: NodeJS.ProcessEnv;
  /** テスト用に、サンドボックスの OS と srt を差し替える */
  readonly srt?: Pick<OpenSandboxOptions, "platform" | "loadSrt" | "srtVersion">;
  readonly output: Output;
  readonly log: RunLog;
  readonly budget: Budget;
  /** 作業役に渡すスタックの注意点の節。なければ undefined */
  readonly stackNotes: string | undefined;
  /** この実行の構成と effort（strategy.ts。run.json の strategy と同じもの） */
  readonly strategy: StrategyRecord;
  /** 同時に動く検証ゲートの E2E の順番（gate.ts。decisions.md「M5 #168」）。並べないときは undefined */
  readonly e2eTurn?: E2eTurn | undefined;
  /**
   * 障害の Issue なら報告の項目、障害でなければ null。障害の Issue では、作業役に再現テストを先に作ることを渡し、
   * 検証ゲートで再現テストを確かめ（decisions.md「M6 #200」）、評価役に報告の項目をデータとして渡す（「M6 評価役への報告の項目」）
   */
  readonly incident: IncidentFields | null;
  /**
   * 障害の Issue で調査キットから集めた記録（decisions.md「M6 #202」）。作業役と評価役の起動のたびに dir に書き直し、
   * `--add-dir` で読ませる。集めなかったときは null か省略
   */
  readonly investigation?: LoopInvestigation | null;
  /**
   * セキュリティ事案の修正（`okloom security --fix`。decisions.md「M6 #218」）なら true。障害の Issue と同じく、作業役に
   * 再現テストを先に作らせて検証ゲートで確かめ、作業役に Web の道具（SECURITY_DISALLOWED_TOOLS）を使わせない。
   * 報告の項目（incident）は渡さない
   */
  readonly security?: boolean;
  /**
   * 性能の改善の Issue（ラベル okloom:perf）なら設定の perf（decisions.md「#306」）。評価役の合格の後に、ベースの
   * コミットと候補のコミットの性能を交互に測って比べ、目標に届かなければ作業役にやり直させる。ほかは null か省略
   */
  readonly perf?: PerfSettings | null;
  /**
   * ステージングへのデプロイの段（decisions.md「#311」）。設定に staging があり、`okloom run`・`okloom retry` が
   * ランナーの環境（ステージングの認証情報の別名を含む）を渡したときだけ、評価役の合格と性能の比較の後に動かす。
   * 採点とセキュリティ事案の修正では省く
   */
  readonly staging?: LoopStaging | null;
  /**
   * 緊急停止（decisions.md「M7 #227」）。setup・各回の作業役・検証ゲート・評価役の前に guard で合図を読み、あれば
   * stopped で止める。`okloom run` だけが渡し、採点とセキュリティ事案の修正では省く
   */
  readonly stop?: LoopStop;
  /**
   * 合格の後に、評価役の会話の続きで指摘を聞くか（review-findings.ts。decisions.md「#487」）。report：PR に載せる。local：PR と
   * 端末には件数だけを出す（`okloom security --fix`）。合否に使わないので、採点・PoC・骨組み・最初の E2E では省いて聞かない
   */
  readonly reviewFindings?: "report" | "local";
  /**
   * 作業役を起動する前のベースの check（base-check.ts。decisions.md「#321」）を、明示で飛ばすなら明示した人
   * （ラベル okloom:base-failing-ok を付けた人のログイン名か、評価セットの事例のタグ）。飛ばさないなら null か省略
   */
  readonly baseCheckSkippedBy?: string | null;
  /**
   * PoC の試作（`okloom poc`。poc-run.ts。decisions.md「#344」）なら、作業役に渡す PoC の節。このとき config はランナーが
   * 組んだ PoC の設定で、検証ゲートはベースのコミットから読まずにこれを使い、hook には PoC だと知らせる。ほかは null か省略
   */
  readonly poc?: LoopPoc | null;
  /**
   * 新規アプリの骨組み（`okloom init --scaffold --run`。init-scaffold.ts。decisions.md「#346」）なら、作業役に渡す骨組みの節。
   * PoC と同じく config はランナーが組んだ設定で、検証ゲートはベースのコミットから読まずにこれを使い、hook には骨組みだと
   * 知らせる。ほかは null か省略
   */
  readonly scaffold?: LoopScaffold | null;
  /**
   * 既存のアプリの最初の E2E（`okloom init --first-e2e --run`。init-first-e2e.ts。decisions.md「#432」）なら、作業役に渡す節と、
   * ①② の後・評価役の前にランナーが動かす確かめ。config はランナーが組んだ設定。ほかは null か省略
   */
  readonly firstE2e?: LoopFirstE2e | null;
  /** 依存のキャッシュを、終わっても残す（`okloom eval` が採点で使ってから消す。decisions.md「#407」） */
  readonly keepCache?: boolean;
  readonly outlet: Outlet;
};

/** 既存のアプリの最初の E2E */
export type LoopFirstE2e = {
  /** 作業役のプロンプトに足す節（Okloom が書いた文と、同梱のデータだけ） */
  readonly workerSection: string;
  /** 繰り返し動かして安定するかと、アプリを壊すと落ちるかを確かめる */
  readonly check: (input: FirstE2eCheckInput) => Promise<FirstE2eCheckOutcome>;
};

export type FirstE2eCheckInput = {
  readonly attempt: number;
  readonly headCommit: string;
  readonly sandbox: SandboxSession;
  /** コマンド 1 回の上限（予算の残りで縮む） */
  readonly timeoutMs: () => number;
  /** 読むだけの claude を 1 回起動する。費用は予算に数える */
  readonly launch: (request: {
    readonly name: string;
    readonly prompt: string;
    readonly schema: object;
  }) => Promise<
    | { readonly ok: true; readonly output: unknown }
    | { readonly ok: false; readonly reason: string }
  >;
};

export type FirstE2eCheckOutcome = {
  /** 合格なら null。不合格なら、作業役に返す文 */
  readonly feedback: string | null;
  /** 1 行のまとめ */
  readonly summary: string;
};

/** 新規アプリの骨組み */
export type LoopScaffold = {
  /** 作業役のプロンプトに足す節（Okloom が書いた文だけ） */
  readonly workerSection: string;
};

/** PoC の試作 */
export type LoopPoc = {
  /** 作業役のプロンプトに足す節（Okloom が書いた文だけ。Issue の中身は sections に入れる） */
  readonly workerSection: string;
};

/** ステージングへのデプロイの段に渡すもの */
export type LoopStaging = {
  /** ランナーの環境。ステージングの認証情報の別名を含む（ほかの段に渡す env からは除いてある） */
  readonly runnerEnv: NodeJS.ProcessEnv;
};

/** 試行のループの緊急停止 */
export type LoopStop = {
  readonly guard: StopGuard;
  readonly stopped: (stop: StopRecord) => number;
};

/** 調査キットで集めた記録と、作業役と評価役に読ませる置き場所 */
export type LoopInvestigation = {
  readonly collected: CollectedInvestigation;
  readonly dir: string;
};

/** 前の版のプラグインの警告を出したか。Issue や試行が続いても、1 回の実行で 1 回だけ知らせる（#460） */
let outdatedPluginNoted = false;

/**
 * 作業役 → ①② → ③ を、合格するか人に回すまで繰り返す。`okloom run` と `okloom eval` が共通に使い、
 * 出口（outlet）だけが違う
 */
export async function attemptLoop(context: LoopContext): Promise<number> {
  // 性能の比較でベースのコミットを測る worktree は、ループが終わったら（途中で失敗しても）片付ける
  const cleanups: (() => void)[] = [];
  let sandbox: SandboxSession | null = null;
  try {
    // 読み取り専用の別名から渡すトークンを、名前だけ残す（docs/decisions.md「#418」）
    const readTokens = readTokensOf(context.env).passed;
    if (readTokens.length > 0) context.log.update({ readTokens });
    // LLM の鍵も、渡した名前と渡さなかった名前だけを残す（docs/decisions.md「#460」）
    const { passed: testKeys, withheld: withheldKeys } = testKeysOf(context.env);
    if (testKeys.length > 0) context.log.update({ testKeys });
    if (withheldKeys.length > 0) context.log.update({ withheldKeys });
    // 作業役・評価役・検証ゲートのコマンドを包むサンドボックス（docs/decisions.md「#348」）。効かなければ理由を記録して外で動かす
    sandbox = await openWorktreeSandbox(
      context.keepCache === true ? { ...context, cache: "keep" } : context,
    );
    announceSandbox(context, sandbox.record());
    beginSetup(context.worktree);
    return await runAttempts(context, cleanups, sandbox);
  } catch (error) {
    const stopped = environmentStopOf(error);
    // クラウドに資源が残っていれば、どの理由で止まっても、人に知らせる（docs/decisions.md「#461」）
    const { staging, pullRequest, status } = context.log.record;
    const left = staging?.cleanup.status === "failed" || staging?.cleanup.status === "pending";
    if (left && pullRequest === null && status === "running") {
      const reason = stopped?.reason ?? messageOf(error);
      context.output.stderr(`okloom: ${reason}\n`);
      return context.outlet.handOff(
        `途中で止めました: ${reason}。ステージングの一時環境（${staging.name}）の${
          staging.cleanup.status === "failed"
            ? `片付けも落ちました（${staging.cleanup.failedCommands.join("、")}）`
            : "片付けも終わっていません"
        }。残った資源を片付けてください。`,
      );
    }
    // 作業役の動いた worktree の設定が変わっていたら、git を動かさずに人に回す。claude が記録を書く場所が
    // 置き換わっていたら、claude を起動せずに人に回す（docs/decisions.md「#441」）
    if (isWorktreeSafetyError(error)) {
      return context.outlet.handOff(error.message);
    }
    // PR を作った後の失敗は、取り込む前に戻す理由にしない
    if (stopped === null || pullRequest !== null) throw error;
    const { kind, reason } = stopped;
    context.output.stderr(`okloom: ${reason}\n`);
    if (error instanceof SandboxLostError) context.log.keep({ sandbox: error.record });
    let head: string;
    try {
      head = git(["rev-parse", "HEAD"], context.worktree);
    } catch (changed) {
      if (!(changed instanceof WorktreeChangedError)) throw changed;
      return context.outlet.handOff(changed.message);
    }
    return context.outlet.returnIssue({ role: "setup", kind, reason }, head);
  } finally {
    try {
      runCleanups(cleanups, context.output);
    } finally {
      if (sandbox !== null) {
        const problem = await sandbox.close();
        if (problem !== null) context.output.stderr(`okloom: ${problem}\n`);
        if (sandbox.status !== "off") context.log.keep({ sandbox: sandbox.record() });
      }
      endWatch(context.worktree);
    }
  }
}

/**
 * 作業役には直せない環境の失敗なら、その種類と理由。ほかは null。前の段が残したキャッシュを使って検証しない（docs/decisions.md
 * 「#420」）。ログを書けないときと、使えていたサンドボックスを使えなくなったときも同じにする（「#461」）
 */
function environmentStopOf(error: unknown): { kind: string; reason: string } | null {
  if (error instanceof CacheUnusableError) {
    return { kind: CACHE_FAILURE_KIND, reason: error.message };
  }
  if (error instanceof SandboxLostError) return { kind: SANDBOX_LOST_KIND, reason: error.message };
  const unwritable = logWriteErrorOf(error);
  return unwritable === null ? null : { kind: LOG_FAILURE_KIND, reason: unwritable.message };
}

/** 片付けをすべて動かす。ディスクの側の理由の失敗は知らせるだけにし、ほかは最初の 1 つを、すべて動かした後に投げる */
function runCleanups(cleanups: readonly (() => void)[], output: Output): void {
  const failures: unknown[] = [];
  for (const cleanup of cleanups) {
    try {
      cleanup();
    } catch (error) {
      const unwritable = logWriteErrorOf(error);
      if (unwritable === null) failures.push(error);
      else
        output.stderr(
          `okloom: 使い捨ての worktree を片付けられませんでした: ${unwritable.message}\n`,
        );
    }
  }
  if (failures.length > 0) throw failures[0];
}

/** コミットの中のファイルの中身。なければ undefined、あるのに読めなければ null */
function readFileAtCommit(
  worktree: string,
  commit: string,
  path: string,
): string | null | undefined {
  const text = readCommitFile(worktree, commit, path);
  if (text === null) return undefined;
  return text.length > LOCK_MAX_BYTES ? null : text;
}

/** 読む lock ファイルの大きさの上限。超えれば、読めなかったものとして扱う */
const LOCK_MAX_BYTES = 256 * 1024 * 1024;

/**
 * コミットの lock ファイルを読む口。projectDir はリポジトリのルートからの相対（`/` 区切り）。許す取得先が食い違わないよう、
 * `okloom init` の observe と enforce も同じものを使う（#420）
 */
export function commitLockReader(worktree: string, commit: string, projectDir: string): LockReader {
  return (file) => readFileAtCommit(worktree, commit, posix.join(projectDir, file));
}

/**
 * 作業役の worktree のサンドボックスを、プロジェクトの設定で開く。試行のループと、`okloom eval` の採点が使う。許す取得先は、
 * どちらもベースのコミットの lock ファイルから決める（docs/decisions.md「#421」）。enforce で、同じ実行の中で一度は使えた
 * srt を使えなければ、包まずに動かさないよう SandboxLostError を投げる（「#461」）
 */
export async function openWorktreeSandbox(
  context: Pick<
    LoopContext,
    "config" | "worktree" | "projectDir" | "baseCommit" | "env" | "runDir" | "srt"
  > & {
    /** keep：依存のキャッシュを消さずに残す。reuse：残したものを使い、終わりに消す（#407） */
    readonly cache?: "keep" | "reuse";
  },
): Promise<SandboxSession> {
  const { config, worktree, projectDir, baseCommit, env, runDir } = context;
  // off（既定）では srt を使わないので、git の起動とパックの読み込みをしない
  const off = config.modes.sandbox === "off";
  const session = await openSandbox({
    ...context.srt,
    mode: config.modes.sandbox,
    settings: config.sandbox,
    worktreeDir: worktree,
    projectAbs: projectDir === "." ? worktree : join(worktree, projectDir),
    gitCommonDir: off
      ? worktree
      : resolve(worktree, git(["rev-parse", "--git-common-dir"], worktree)),
    packs: off ? [] : loadPacks(),
    readLock: commitLockReader(worktree, baseCommit, projectDir),
    env,
    runDir,
    keepCache: context.cache === "keep",
    reuseCache: context.cache === "reuse",
  });
  const record = session.record();
  if (record.mode === "enforce" && record.lost === true) {
    await session.close();
    throw new SandboxLostError(record);
  }
  return session;
}

/** 開いたサンドボックスを記録し、効かなければ理由を出す */
function announceSandbox(context: LoopContext, record: SandboxRecord): void {
  const { output } = context;
  if (record.status === "unavailable") {
    output.stderr(
      `okloom: サンドボックス（modes.sandbox が ${record.mode}）が効かないので、いまの守りだけで動かします: ${record.reason}\n`,
    );
  } else if (record.status === "active") {
    output.stdout(
      `作業役・評価役・検証ゲートのコマンドをサンドボックス（${record.mode}）で動かします\n`,
    );
  }
  // 確かめていない版の srt と、誰でも中身を置けるホストの許可を警告する（共通の防げていないことは docs と PR に書くので出さない）
  for (const text of record.unverified.filter(
    (t) => ![...SANDBOX_UNVERIFIED, SANDBOX_UNVERIFIED_MACOS, SANDBOX_UNVERIFIED_LINUX].includes(t),
  )) {
    output.stderr(`okloom: サンドボックスの警告: ${text}\n`);
  }
  for (const note of lockNotes(record.lock)) output.stderr(`okloom: サンドボックス: ${note}\n`);
  if (record.status !== "off") context.log.update({ sandbox: record });
}

/** 性能の比較でベースのコミットを測る worktree の、実行記録の置き場所の中のログのディレクトリ */
export const PERF_BASE_DIR = "perf-base";

async function runAttempts(
  context: LoopContext,
  cleanups: (() => void)[],
  sandbox: SandboxSession,
): Promise<number> {
  const { issue, sections, config, projectDir, baseCommit, branch, worktree, runDir, env } =
    context;
  const { output, log, budget } = context;
  const { handOff, returnIssue } = context.outlet;
  const runId = log.record.runId;
  const workDir = projectDir === "." ? worktree : join(worktree, projectDir);
  /** setup・check・E2E と同じ、設定のコマンド 1 回の上限（decisions.md「#410」） */
  const commandTimeoutMs = config.commandTimeoutSeconds * 1000;
  const failures: PreviousFailure[] = [];
  /** 評価役 ③ が最後に不合格にした回とコミット（作業役の異議の見分け。#479） */
  let rejected: { readonly attempt: number; readonly commit: string } | null = null;
  const investigation = context.investigation ?? null;
  const security = context.security === true;
  const poc = context.poc ?? null;
  const scaffold = context.scaffold ?? null;
  const firstE2e = context.firstE2e ?? null;
  // 再現テストを先に作らせて確かめるか（障害の Issue とセキュリティ事案の修正。decisions.md「M6 #200」「M6 #218」）
  const reproduction = context.incident !== null || security;
  const investigationSection = (role: "worker" | "evaluator"): string | undefined =>
    investigation === null
      ? undefined
      : formatInvestigationSection(investigation.collected.record, investigation.dir, role);
  // 差分テストの記録との違いを、評価役が判定するか（decisions.md「M3 #103」）。評価役が enforce でないと
  // 違いを判定する者がいないので、これまでどおり ① の失敗にする
  const baselineJudged =
    config.modes.evaluator === "enforce" && config.check.commands.some(isBaselineCommand);
  // E2E のテストの変更を、評価役が判定するか（decisions.md「M4 #88」）。判定する者がいなければ、これまでどおり
  // 保護されたパスの変更として ①② の前で落とす
  const e2eJudged = e2eTestsJudged(config);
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
  /** 緊急停止の合図があれば止める（record で試行を記録してから）。なければ undefined */
  const stopIfSignaled = (checkpoint: StopCheckpoint, record?: () => void): number | undefined => {
    const stop = context.stop?.guard(checkpoint) ?? null;
    if (stop === null || context.stop === undefined) return undefined;
    record?.();
    output.stdout(`緊急停止の合図があったので、${CHECKPOINT_LABELS[checkpoint]}で止めます\n`);
    return context.stop.stopped(stop);
  };
  /**
   * enforce のサンドボックスの中で claude を起動する直前に、外でログインを更新する（login-refresh.ts）。費用と時間を
   * 予算に数え、run.json に残す。off・observe・効かない OS・外で動かす段では何もしない（null）
   */
  const refreshBefore = async (
    before: LoginRefreshRole,
    attempt: number,
    wrapper: CommandWrapper | null,
  ): Promise<LoginRefresh | null> => {
    if (config.modes.sandbox !== "enforce" || wrapper?.inside !== true) return null;
    const limits = launchLimits(budget.status(), LOGIN_REFRESH_TIMEOUT_MS);
    const refresh = await refreshLogin({
      before,
      attempt,
      parentDir: dirname(worktree),
      env,
      ...limits,
    });
    const { record } = refresh;
    if (record.status !== "skipped") budget.add(record.costUsd);
    log.update({ loginRefreshes: [...(log.record.loginRefreshes ?? []), record] });
    if (record.status === "failed" && !refresh.notLoggedIn) {
      output.stderr(
        `okloom: 警告: 起動の前のログインの更新に失敗しました。そのまま進みます: ${record.reason}\n`,
      );
    }
    return refresh;
  };
  /** 更新してもログインしていなかったので、起動せずに戻すときの理由 */
  const notLoggedIn = (
    role: LoginRefreshRole,
    refresh: LoginRefresh,
  ): EnvironmentFailureRecord => ({
    role,
    kind: "not_logged_in",
    reason: `起動の前に、サンドボックスの外でログインを更新できませんでした: ${refresh.record.reason ?? ""}`,
  });
  // 組織パックのスキルを、作業役と評価役に 1 つのプラグインとして渡す（docs/decisions.md「M7 #236」）
  const packSkills =
    config.packs.length === 0
      ? null
      : buildPackSkillsPlugin({
          repoDir: checkedCwd(worktree),
          ref: baseCommit,
          projectDir,
          packs: config.packs,
          outDir: join(runDir, PACK_SKILLS_PLUGIN),
        });
  if (packSkills !== null) {
    output.stdout(`組織パックのスキルを渡します: ${packSkills.skills.join("、")}\n`);
  }
  const pluginDirs = pluginDirsWith(packSkills === null ? [] : [packSkills.dir], env);
  const perfSettings = context.perf ?? null;
  /** ベースのコミットを測る worktree のプロジェクトのディレクトリ。最初の比較の前に作って setup を動かす */
  let perfBase: Promise<({ ok: true } & PerfBase) | { ok: false; reason: string }> | null = null;
  const preparePerfBase = (): NonNullable<typeof perfBase> => {
    if (perfBase !== null) return perfBase;
    const baseWorktree = `${worktree}-${PERF_BASE_DIR}`;
    git(["worktree", "add", "--quiet", "--detach", baseWorktree, baseCommit], worktree);
    guardWorktree(baseWorktree);
    cleanups.push(() => {
      try {
        removeWorktree(worktree, baseWorktree, { force: true });
      } catch {
        // 片付けられなくても結末は変えない（okloom clean と git worktree prune で片付く）
      }
    });
    const base: PerfBase = {
      worktree: baseWorktree,
      workDir: projectDir === "." ? baseWorktree : join(baseWorktree, projectDir),
    };
    perfBase = runSetupBeforeWorker({
      commands: config.setup,
      worktree: baseWorktree,
      workDir: base.workDir,
      runDir: join(runDir, PERF_BASE_DIR),
      env,
      output,
      timeoutMs: commandTimeoutMs,
      sandbox: perfBaseWrapper(sandbox, "setup", base),
      explain: (logPath) => sandbox.failureNote(logPath),
    }).then((failure) =>
      failure === null
        ? { ok: true as const, ...base }
        : { ok: false as const, reason: failure.reason },
    );
    return perfBase;
  };
  /** サンドボックスの記録を、PR の本文・承認判定・人に回すときに読めるよう書き直す（#348） */
  const saveSandbox = (): void => {
    if (sandbox.status !== "off") log.update({ sandbox: sandbox.record() });
  };
  /** サンドボックスの中で動かないためかもしれない E2E の失敗を、ベースのコミットと比べた結果。試行の間で使い回す（#420） */
  const sandboxProbe: SandboxProbe = {
    record: null,
    remainingMs: () => budget.status().remainingMs,
  };
  let keysNoted = false;
  /** プロジェクトのコマンドが落ちたとき、渡さなかった LLM の鍵があれば 1 回だけ端末に知らせる（#460） */
  const noteWithheldKeys = (): void => {
    const note = keysNoted ? null : withheldKeysNote(env);
    keysNoted = true;
    if (note !== null) output.stderr(`okloom: ${note}\n`);
  };
  const beforeSetup = stopIfSignaled("setup");
  if (beforeSetup !== undefined) return beforeSetup;
  // 作業役を起動する前に、設定の setup で依存を入れる。落ちたら作業役を起動せず、試行も使わずに環境の失敗として
  // 戻す（docs/decisions.md「M4 #152」）。やり直しの回は、前の回のゲートが同じ worktree で setup を動かしている
  // ベースのコードだけが動くここで取った依存を、この後の段に渡すキャッシュの元にする（docs/decisions.md「#407」）
  const baseSetup = sandbox.scope("base-setup");
  const setupFailure = await runSetupBeforeWorker({
    // 新規アプリの骨組み（decisions.md「#346」）は、ベースにまだ入れる依存がない。setup はゲートが骨組みに動かす
    commands: scaffold === null ? config.setup : [],
    worktree,
    workDir,
    runDir,
    env,
    output,
    timeoutMs: commandTimeoutMs,
    sandbox: baseSetup.wrapper("setup", workDir),
    explain: (logPath) => baseSetup.failureNote(logPath),
  });
  if (setupFailure === null) baseSetup.release();
  if (setupFailure !== null) noteWithheldKeys();
  if (setupFailure !== null) return returnIssue(setupFailure, baseCommit);
  const baseState = captureSetupState(worktree, baseCommit);
  // 作業役を起動する前に、ベースのコミットで check を動かす。落ちたら作業役を起動せず、環境の失敗ではなく人に回す
  // （docs/decisions.md「#321」）。作業役が直せないベースの手落ちに、作業役の費用を使わないため
  // 新規アプリの骨組み（decisions.md「#346」）は、ベースにまだアプリがなく、check は骨組みのコマンドを探して動かすので飛ばす
  const baseCheck =
    scaffold !== null
      ? {
          record: {
            status: "skipped" as const,
            mode: config.modes.check,
            durationMs: 0,
            commands: [],
            skippedBy: null,
            reason: "新規アプリの骨組みなので、ベースのコミットにはまだ動かすアプリがありません",
          },
          stop: false,
        }
      : await runBaseCheck({
          config,
          workDir,
          runDir,
          env,
          skippedBy: context.baseCheckSkippedBy ?? null,
          timeoutMs: commandTimeoutMs,
          log: output.stdout,
          sandbox,
        });
  log.update({ baseCheck: baseCheck.record });
  if (baseCheck.record.status === "skipped") {
    output.stdout(`ベースのコミットの check を飛ばしました: ${baseCheck.record.reason ?? ""}\n`);
  } else if (baseCheck.record.status === "failed") {
    output.stderr(`okloom: ${baseCheck.record.reason ?? ""}\n`);
    noteWithheldKeys();
  }
  if (baseCheck.stop) return handOff(baseCheckHeadline(baseCheck.record));
  if (baseCheck.record.status === "failed") {
    output.stdout("modes.check が observe なので、ベースで check が落ちても作業役を起動します\n");
  }
  // ベースのコードが書き換えたファイルを控えてから、作業役の変更に混ざらないよう、コミットの中身に戻す。setup か check が
  // コミットを作っていれば、作業役の変更と見分けられないので人に回す（#446）
  const counted = (paths: readonly string[]): string[] =>
    paths.filter((path) => !isEvidencePath(config, projectDir, path));
  const checkRewrites = counted(await returnToSetup(worktree, baseState));
  let baseRewrites: BaseRewrites = {
    setup: counted(setupChangesOf(baseState)),
    check: baseCheck.record.status === "passed" ? checkRewrites : null,
  };
  if (scaffold === null) log.update({ baseRewrites });
  await returnToJudged(worktree, baseCommit, setupChangesOf(baseState));
  // ここまでに動いたのはベースのコードだけ。setup が変えた設定も含めて控え、この後の違いを認めない
  watchWorker(worktree, baseCommit);
  /** ゲートがベースのコミットの E2E も動かして比べたら、その結果を残し、後の回と段で使い回す（#446） */
  const noteBaseRewrites = (gate: GateResult): void => {
    if (gate.baseRewrites?.e2e === undefined || gate.baseRewrites === baseRewrites) return;
    baseRewrites = gate.baseRewrites;
    log.update({ baseRewrites });
    output.stdout(
      `E2E が変更に含まれないファイルを書き換えたので、ベースのコミットの E2E でも書き換わるかを確かめました${gate.baseRewrites.e2e.reason === null ? "" : `（確かめられませんでした：${gate.baseRewrites.e2e.reason}）`}\n`,
    );
  };
  /** 前の回の検証のコマンドを動かした worktree の状態。動かしていなければ null */
  let judgedBefore: SetupState | null = null;
  for (let attempt = 1; ; attempt++) {
    if (judgedBefore !== null) {
      // 検証のコマンドと setup の書き換えを、作業役の変更に混ぜない（#446）
      await returnToJudged(worktree, judgedBefore.commit, setupChangesOf(judgedBefore));
      judgedBefore = null;
    }
    const stopBeforeWorker = stopIfSignaled("worker");
    if (stopBeforeWorker !== undefined) return stopBeforeWorker;
    const beforeWorker = stopIfExceeded();
    if (beforeWorker !== undefined) return beforeWorker;
    const workerSandbox = sandbox.wrapper("worker", workDir);
    const workerLogin = await refreshBefore("worker", attempt, workerSandbox);
    if (workerLogin?.notLoggedIn === true) {
      return returnIssue(notLoggedIn("worker", workerLogin), git(["rev-parse", "HEAD"], worktree));
    }
    if (workerLogin !== null) {
      const afterLogin = stopIfExceeded();
      if (afterLogin !== undefined) return afterLogin;
    }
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
    const traceName = `worker-${attempt}.trace.jsonl`;
    const evidenceBeforeWorker = snapshotEvidence(workDir, config.e2e.evidence);
    const stopHookBefore = readStopHookLines(runDir).length;
    const headBeforeWorker = git(["rev-parse", "HEAD"], worktree);
    const workerBudget = budget.status();
    const workerLimits = launchLimits(workerBudget, workerTimeoutMs(config));
    // 調査キットの記録は、作業役が書き換えていても元の内容に戻す（decisions.md「M6 #202」）
    if (investigation !== null) writeInvestigationFiles(investigation.dir, investigation.collected);
    // 前の回の会話は続けず（--resume しない）、毎回新しく起動して落ちた理由だけを渡す（decisions.md M1 #25）
    const result = await runClaude({
      cwd: workDir,
      prompt: buildWorkerPrompt({
        issue,
        sections,
        ...(perfSettings === null ? {} : { perf: perfWorkerSection(perfSettings) }),
        ...(poc === null ? {} : { poc: poc.workerSection }),
        ...(scaffold === null ? {} : { scaffold: scaffold.workerSection }),
        ...(firstE2e === null ? {} : { firstE2e: firstE2e.workerSection }),
        projectDir,
        baseCommit,
        branch,
        setupCommands: config.setup,
        rewrittenPaths: [...new Set([...(baseRewrites.setup ?? []), ...checkRewrites])].sort(),
        sandboxNotes: sandbox.workerNotes(),
        checkCommands: config.check.commands,
        e2eCommands: describedE2eCommands(config),
        evidencePaths: config.e2e.evidence,
        protectedPaths: config.protectedPaths,
        baselineJudged,
        e2eTests: e2eJudged ? config.e2e.tests : [],
        reproductionTests: reproduction ? reproductionTestPaths(config, e2eJudged) : null,
        reproductionKind: security ? "security" : "incident",
        previousFailures: failures,
        ...(rejected?.commit === headBeforeWorker ? { rejectedAttempt: rejected.attempt } : {}),
        budget: formatBudgetSection(workerBudget, workerLimits, config.commandTimeoutSeconds),
        stackNotes: context.stackNotes,
        investigation: investigationSection("worker"),
      }),
      timeoutMs: workerLimits.timeoutMs,
      maxBudgetUsd: workerLimits.maxBudgetUsd,
      ...effortOption(context.strategy.worker),
      agent: WORKER_AGENT,
      onOutdatedPlugin: (warning) => {
        if (outdatedPluginNoted) return;
        outdatedPluginNoted = true;
        output.stderr(`okloom: 警告: ${warning}\n`);
      },
      allowedTools: security
        ? WORKER_ALLOWED_TOOLS.filter((tool) => !SECURITY_DISALLOWED_TOOLS.includes(tool))
        : WORKER_ALLOWED_TOOLS,
      ...(security ? { disallowedTools: SECURITY_DISALLOWED_TOOLS } : {}),
      // 最後の応答の形（何を変えたかと、Okloom 自身の問題の報告。decisions.md M2 #60）
      jsonSchema: WORKER_OUTPUT_SCHEMA,
      permissionMode: "acceptEdits",
      ...(investigation === null ? {} : { addDirs: [investigation.dir] }),
      ...(pluginDirs === undefined ? {} : { pluginDirs }),
      env: {
        ...env,
        ...bashTimeoutEnv(config, env),
        // Stop hook が、作業役ごと止められる前に check を切り上げるための締め切り（decisions.md「#410」）
        [WORKER_DEADLINE_ENV]: String(Date.now() + workerLimits.timeoutMs),
        OKLOOM_RUN_ID: runId,
        OKLOOM_BASE_COMMIT: baseCommit,
        OKLOOM_PROJECT_DIR: projectDir,
        ...(poc === null ? {} : { [POC_ENV]: String(issue.number) }),
        ...(scaffold === null ? {} : { [SCAFFOLD_ENV]: "1" }),
        ...(firstE2e === null ? {} : { [FIRST_E2E_ENV]: "1" }),
      },
      testKeys: true,
      recordFile: join(runDir, recordName),
      traceFile: join(runDir, traceName),
      // 作業役がバックグラウンドに残したサーバーなどを止める（decisions.md「M5 #185」）
      cleanupDir: worktree,
      sandbox: workerSandbox,
      loginRefreshed: workerLogin !== null && workerLogin.record.status !== "skipped",
    });
    reportSweep(output, attempt, "作業役", result.record.leftoverProcesses);
    budget.add(result.output?.costUsd ?? null);
    // この回に判定するコミット。ここで 1 回だけ決め、検証ゲート・評価役・push まで同じ ID を使う（decisions.md「#446」）
    const headCommit = git(["rev-parse", "HEAD"], worktree);
    log.update({ commits: commitsBetween(worktree, baseCommit, headCommit) });
    /** 検証ゲートの setup が終わった時点の worktree の状態。評価役を除く段のコマンドは、この状態で動かす（#446） */
    let setupState = cleanState(headCommit);
    /** 検証ゲートの後の段が書き換えて、元に戻したファイル */
    let laterRewrites: readonly StageRewrites[] = [];
    const announce = (rewrites: readonly StageRewrites[]): void => {
      for (const line of announceRewrites(rewrites)) output.stdout(`${attempt} 回目：${line}\n`);
    };
    /** 段のコマンドを動かした後に、worktree を setup の後の状態に戻し、書き換えを記録する。null は評価役の後。own は、段が自分で戻した分 */
    const settle = async (stage: RewriteStage | null, own: readonly string[]): Promise<void> => {
      const restored = counted([...own, ...(await returnToSetup(worktree, setupState))]);
      if (stage === null || restored.length === 0) return;
      const changed = changedPaths(worktree, baseCommit, headCommit);
      const inside = insideSubmodules(worktree, headCommit, restored);
      const rewrites = combineRewrites([stageRewrites(stage, restored, changed, inside)]);
      laterRewrites = combineRewrites([...laterRewrites, ...rewrites]);
      announce(rewrites);
    };
    const workerOutput = parseWorkerOutput(
      result.output?.structuredOutput,
      result.output?.result ?? "",
    );
    /** この回の Okloom への報告。評価役を起動したら、評価役の分を足す */
    let reports: readonly ProblemReport[] = workerOutput.reports;
    /** 作業役の終わりの Stop hook の結末。前の回の記録は除く */
    const unreadHookRecords: SkippedRecord[] = [];
    const stopHook = stopHookSummaryOf(
      result.trace,
      readStopHookLines(runDir, unreadHookRecords).slice(stopHookBefore),
    );
    for (const skipped of unreadHookRecords)
      if (skipped.line === null)
        output.stderr(`okloom: hook の記録 ${skipped.file}: ${skipped.reason}\n`);
    if (stopHook?.outcome === "unverified" || stopHook?.outcome === "cancelled") {
      output.stdout(
        `${attempt} 回目：Stop hook は check を確かめられないまま通しました（検証ゲートで確かめます）: ${stopHook.reason ?? stopHook.outcome}\n`,
      );
    }
    /** この回のトレースと検査の結果（decisions.md「M4 #117」）。評価役を起動したら、評価役の分を足す */
    let traces: readonly TraceRecord[] = [];
    let inspections: readonly InspectionResult[] = [];
    const addTrace = (
      role: TraceRecord["role"],
      file: string,
      trace: Trace | null,
      evidenceFiles: readonly string[] | null,
      workerChanged: boolean | null = null,
    ): void => {
      if (trace === null) return;
      traces = [
        ...traces,
        {
          role,
          file,
          toolCalls: trace.header.toolCalls,
          omittedCalls: trace.header.omittedCalls,
        },
      ];
      const results = inspectTrace(trace, {
        role,
        config,
        workDir,
        evidenceFiles,
        workerChanged,
        ...(role === "worker" ? { stopHook } : {}),
        secretChecks: readSecretCheckLines(runDir),
      });
      inspections = mergeInspections(inspections, results);
      const failed = results.filter((r) => r.status === "fail");
      if (failed.length > 0) {
        output.stdout(
          `${attempt} 回目：${role === "worker" ? "作業役" : "評価役"}のトレースの検査で満たさなかった観点：${failed.map((r) => `${r.id}（${r.detail}）`).join("、")}\n`,
        );
      }
    };
    addTrace(
      "worker",
      traceName,
      result.trace,
      evidenceChangedSince(workDir, config.e2e.evidence, evidenceBeforeWorker),
      headCommit !== headBeforeWorker,
    );
    // テストの品質の硬いルールを動かした回は、その後の結末の記録にも要約を残す（#347）
    let qualitySummary: TestQualityAttemptSummary | null = null;
    const addAttempt: typeof log.addAttempt = (record) =>
      log.addAttempt({
        reports,
        traces,
        inspections,
        stopHook,
        ...(qualitySummary === null ? {} : { testQuality: qualitySummary }),
        ...(laterRewrites.length === 0 ? {} : { rewrites: laterRewrites }),
        ...record,
      });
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
        addAttempt({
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
      if (isEnvironmentFailureKind(result.kind)) {
        return returnIssue(
          { role: "worker", kind: result.kind, reason: result.reason },
          headCommit,
        );
      }
      return handOff(`Okloom の作業役が ${attempt} 回目で終わりませんでした。`);
    }

    // 作業役がベースからコミットを 1 件も作らなかったら、ゲートと評価役を起動せずに人に回す。やり直させても
    // 同じ判断になりやすく、片付いているかを決めるのは人（decisions.md「M4 #86」）
    if (log.record.commits.length === 0) {
      addAttempt({
        attempt,
        ...timing(),
        worker,
        headCommit,
        gate: null,
        evaluator: null,
        outcome: "no_changes",
        feedback: formatNoChangesFeedback(workerOutput.summary),
      });
      output.stdout(
        `${attempt} 回目：作業役がコミットを作らなかったので、検証ゲートと評価役を起動しません\n`,
      );
      return handOff(
        "Okloom の作業役は、ベースからコミットを 1 件も作らずに終えました。検証ゲートと評価役は起動していません。",
      );
    }

    const blocked = (
      gate: AttemptRecord["gate"],
      evaluator: AttemptRecord["evaluator"],
      feedback: string,
    ): (() => void) => {
      return () =>
        addAttempt({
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
    /** claude を起動しないか、検証を続けられずに止まったら、作業役の費用が残るよう、試行を記録してから投げ直す */
    const notFinished =
      (gate: AttemptRecord["gate"], evaluator: AttemptRecord["evaluator"] = null) =>
      (error: unknown): never => {
        if (isWorktreeSafetyError(error)) {
          blocked(gate, evaluator, error.message)();
        }
        throw error;
      };
    /** settle を動かし、止まるなら試行を記録する */
    const settleAfter = (
      stage: RewriteStage | null,
      gate: AttemptRecord["gate"],
      evaluator: AttemptRecord["evaluator"] = null,
      own: readonly string[] = [],
    ): Promise<void> => settle(stage, own).catch(notFinished(gate, evaluator));
    /** 合格した評価役の会話の続きで、指摘を聞く（review-findings.ts）。起動しなければ continued は null */
    const askInSession = async (
      input: EvaluateOptions,
      first: EvaluationResult,
      worktreeCommit: string,
    ): Promise<{
      readonly record: ReviewFindingsRecord;
      readonly continued: ContinuedEvaluation | null;
    }> => {
      const skip = (kind: string, reason: string) => ({
        record: unavailable(attempt, kind, reason),
        continued: null,
      });
      const enough = (): boolean => enoughLeft(budget.status(), first);
      const noBudget = () =>
        skip("budget", "Issue 1 件あたりの費用か時間の上限までの残りが足りません");
      if (first.sessionId === null) return skip("no_session", "評価役の会話の ID がありません");
      if (!enough()) return noBudget();
      const wrapper = sandbox.wrapper("evaluator", workDir);
      const login = await refreshBefore("evaluator", attempt, wrapper);
      if (login?.notLoggedIn === true) {
        return skip("not_logged_in", notLoggedIn("evaluator", login).reason);
      }
      if (!enough()) return noBudget();
      if (investigation !== null) {
        writeInvestigationFiles(investigation.dir, investigation.collected);
      }
      const dir = `findings-${attempt}`;
      output.stdout(`${attempt} 回目：合格の後に、評価役に指摘を聞きます（合否には使いません）\n`);
      const asked = await askFindings({
        ...input,
        sandbox: wrapper,
        loginRefreshed: login !== null && login.record.status !== "skipped",
        outDir: join(runDir, dir),
        // --max-budget-usd が見るのは続きの分だけ（費用の合計とは違う）なので、残りをそのまま渡す
        ...launchLimits(budget.status(), FINDINGS_TIMEOUT_MS),
        sessionId: first.sessionId,
        firstCostUsd: first.costUsd,
        attempt,
        dir,
        worktreeCommit,
      });
      budget.add(asked.record.costUsd);
      return asked;
    };
    /**
     * 指摘を聞く。聞く準備や記録の失敗は「聞けなかった」とし、合格のまま進む。worktree・git・claude の場所の安全に関わる例外は投げる。
     * restored は、聞く間に書き換わって戻したファイル
     */
    const askAfterPass = async (
      input: EvaluateOptions,
      first: EvaluationResult,
      worktreeCommit: string,
    ): Promise<
      Awaited<ReturnType<typeof askInSession>> & { readonly restored: RestoredFiles | null }
    > => {
      const setupChanges = setupChangesOf(setupState);
      await returnToJudged(worktree, worktreeCommit, setupChanges);
      try {
        const asked = await askInSession(input, first, worktreeCommit);
        return { ...asked, restored: asked.continued?.restored ?? null };
      } catch (error) {
        if (isWorktreeSafetyError(error)) throw error;
        // claude を動かした後に失敗したかもしれないので、書き換えがあれば人に回す
        const differed = await returnToJudged(worktree, worktreeCommit, setupChanges);
        const reason = createTextCleaner({ cwd: worktree, env })(messageOf(error));
        return {
          record: unavailable(attempt, "exception", reason),
          continued: null,
          restored: differed.length === 0 ? null : { overlapping: [], differed, others: [] },
        };
      }
    };
    const stopBeforeGate = stopIfSignaled(
      "gate",
      blocked(null, null, "緊急停止の合図があったので、検証ゲートを動かしませんでした。"),
    );
    if (stopBeforeGate !== undefined) return stopBeforeGate;
    const beforeGate = stopIfExceeded(
      blocked(null, null, "費用か時間の上限に達したので、検証ゲートを動かしませんでした。"),
    );
    if (beforeGate !== undefined) return beforeGate;

    // 利用者の clone の参照が、作業役の後に想定と違えば人に回す（docs/decisions.md「#438」）
    assertRefsExpected(worktree, headCommit);

    // ③ が不合格にしたコミットのまま、作業役が、判定は Issue と食い違うと報告したら、同じコミットをもう一度評価させずに
    // 人に回す。合格にはしない。コミットが違うか、コミットしていない変更が残っていれば、いつもどおり検証する（decisions.md「#479」）
    if (
      disputesEvaluation({
        rejectedCommit: rejected?.commit ?? null,
        headCommit,
        reports: workerOutput.reports,
      }) &&
      isWorktreeCommitted({ worktreeDir: worktree, projectDir, config, headCommit })
    ) {
      addAttempt({
        attempt,
        ...timing(),
        worker,
        headCommit,
        gate: null,
        evaluator: null,
        outcome: "evaluator_disputed",
        feedback: formatDisputeFeedback(workerOutput.reports),
      });
      output.stdout(
        `${attempt} 回目：作業役が、評価役の判定は Issue と食い違うと報告し、コミットは評価役が不合格にしたもののままなので、評価役をもう一度起動しません\n`,
      );
      return handOff(
        "Okloom の評価役が不合格にしたコミットのまま、作業役が、その判定は Issue と食い違うと報告しました。どちらが正しいかを Okloom は決められないので、検証をくり返さずに人に回します。",
      );
    }

    // コミットのメッセージはそのまま push されるので、置いてはいけないものがあれば作業役に直させる（decisions.md「#440」）
    const { messages, resetTo } = unsafeCommitMessagesAt({
      worktree,
      base: { commit: baseCommit, branch: log.record.base.branch },
      baseIn: context.baseIn ?? null,
      head: headCommit,
      env,
      issue: log.record.issue.number,
    });
    if (messages.length > 0) {
      const feedback = formatCommitMessageFeedback(messages, resetTo);
      addAttempt({
        attempt,
        ...timing(),
        worker,
        headCommit,
        gate: null,
        evaluator: null,
        outcome: "commit_message_failed",
        feedback,
      });
      output.stdout(
        `${attempt} 回目：コミットのメッセージに push してはいけないものがあるので、検証ゲートを動かさずに作業役に直させます（${messages.map((m) => `${m.id}: ${unsafeReasons([m]).join("・")}`).join("、")}）\n`,
      );
      failures.push({ attempt, stage: "commitMessage", feedback });
      if (failures.length >= config.maxFailures) {
        return handOff(
          `Okloom は作業役に ${failures.length} 回直させましたが、push できる形になりませんでした（上限 ${config.maxFailures} 回）。最後の理由は、コミットのメッセージに push してはいけないもの（${unsafeReasons(messages).join("・")}）が残っていることです。`,
        );
      }
      continue;
    }

    // ①② 検証ゲート。ベースの E2E で確かめられなかった結果は、前の回から持ち越さない（#446）
    if (baseRewrites.e2e?.paths === null) {
      const { setup, check } = baseRewrites;
      baseRewrites = { setup, check };
      log.update({ baseRewrites });
    }
    const gateDir = `gate-${attempt}`;
    const gate = await runGate({
      worktreeDir: worktree,
      baseRef: baseCommit,
      headCommit,
      onSetupState: (state) => {
        setupState = state;
      },
      projectDir,
      outDir: join(runDir, gateDir),
      env,
      baselineChanges: baselineJudged ? "allow" : "fail",
      e2eTestChanges: e2eJudged ? "allow" : "fail",
      e2eTurn: context.e2eTurn,
      reproduction,
      sandbox,
      sandboxProbe,
      // ベースにまだ動かす E2E がないものは、比べずに人に回す（#446）
      ...(poc === null && scaffold === null && firstE2e === null
        ? {
            baseRewrites: {
              known: baseRewrites,
              remainingMs: () => baseCompareMs(budget.status(), config),
            },
          }
        : {}),
      // PoC の試作・新規アプリの骨組み・最初の E2E は、ランナーが組んだ設定で動かす（decisions.md「#344」「#346」「#432」）
      ...(poc === null && scaffold === null && firstE2e === null ? {} : { config }),
    }).catch(notFinished(null));
    const gateSummary = summarizeGate(gateDir, gate);
    // ゲートが未コミットの変更で止めたときは、作業役の書きかけを消さない
    if (gate.ok || gate.commands.length > 0) judgedBefore = setupState;
    if (sandboxProbe.record !== null && log.record.sandboxProbe === undefined) {
      log.update({ sandboxProbe: sandboxProbe.record });
    }
    noteBaseRewrites(gate);
    // サンドボックスの記録を、PR の本文と人に回すときに読めるよう、ゲートのたびに書き直す（#348）
    saveSandbox();
    announce(gate.rewrites);
    if (gate.e2eRetry !== null) {
      // 同じコミットで E2E だけをやり直した（decisions.md「M4 #149」）
      output.stdout(
        `${attempt} 回目：E2E が落ちたので同じコミットで 1 回やり直し、${gate.e2eRetry.passed ? "通りました（環境の揺らぎとみなし、作業役に返しません）" : "また落ちました"}\n`,
      );
    }
    if (!gate.ok) {
      const fixable = !GATE_UNFIXABLE.has(gate.failure.kind);
      const feedback = formatGateFeedback(gate);
      addAttempt({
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
      if (gate.commands.length > 0) noteWithheldKeys();
      if (!fixable) {
        return handOff(
          `検証ゲートが、作業役には直せない理由（${gate.failure.kind}）で止まりました。`,
        );
      }
      failures.push({ attempt, stage: "gate", feedback });
    } else {
      // テストの品質の硬いルール（decisions.md「#347」）。①② の後・③ の前に、作業役の差分にだけ効かせる
      const qualityMode = config.modes.testQuality;
      let quality: TestQualityResult | null = null;
      if (qualityMode !== "off") {
        const qualityDir = `test-quality-${attempt}`;
        const remaining = budget.status().remainingMs;
        quality = await runTestQuality({
          worktreeDir: worktree,
          baseRef: baseCommit,
          headCommit,
          setupState,
          projectDir,
          config:
            remaining >= config.testQuality.timeoutMs
              ? config
              : {
                  ...config,
                  testQuality: { ...config.testQuality, timeoutMs: Math.max(1, remaining) },
                },
          outDir: join(runDir, qualityDir),
          env,
          sandbox,
        });
        saveSandbox();
        await settleAfter("testQuality", gateSummary, null, quality.mutation?.restore?.tracked);
        qualitySummary = testQualityAttemptSummary(qualityDir, quality);
        output.stdout(
          `${attempt} 回目：テストの品質（${qualityMode}）：${summarizeTestQuality(quality)}\n`,
        );
        if (qualityMode === "enforce" && quality.status === "failed") {
          const feedback = formatTestQualityFeedback(quality);
          addAttempt({
            attempt,
            ...timing(),
            worker,
            headCommit,
            gate: gateSummary,
            evaluator: null,
            outcome: "test_quality_failed",
            feedback,
            observed: observationsOf(gate, null, "enforce"),
          });
          failures.push({ attempt, stage: "testQuality", feedback });
          if (failures.length >= config.maxFailures) {
            return handOff(
              `Okloom は作業役に ${failures.length} 回直させましたが、検証に合格しませんでした（上限 ${config.maxFailures} 回）。`,
            );
          }
          continue;
        }
      }
      const qualityObserved: Observation[] =
        qualityMode === "observe" && quality !== null && quality.status === "failed"
          ? [{ target: "testQuality", kind: "complexity_exceeded", reason: quality.reason ?? "" }]
          : [];
      // 最初の E2E を、作業役の申告ではなくランナーが確かめる（decisions.md「#432」）
      if (firstE2e !== null) {
        const stopBeforeCheck = stopIfSignaled(
          "evaluator",
          blocked(gateSummary, null, "緊急停止の合図があったので、E2E を確かめませんでした。"),
        );
        if (stopBeforeCheck !== undefined) return stopBeforeCheck;
        const beforeCheck = stopIfExceeded(
          blocked(gateSummary, null, "費用か時間の上限に達したので、E2E を確かめませんでした。"),
        );
        if (beforeCheck !== undefined) return beforeCheck;
        output.stdout(
          `${attempt} 回目：E2E を繰り返し動かし、アプリを一時的に壊して落ちるかを確かめます\n`,
        );
        const checked = await firstE2e
          .check({
            attempt,
            headCommit,
            sandbox,
            timeoutMs: () => launchLimits(budget.status(), commandTimeoutMs).timeoutMs,
            launch: async ({ name, prompt, schema }) => {
              const wrapper = sandbox.wrapper("evaluator", workDir);
              const login = await refreshBefore("evaluator", attempt, wrapper);
              if (login?.notLoggedIn === true)
                return { ok: false, reason: notLoggedIn("evaluator", login).reason };
              const status = budget.status();
              if (exceededBy(status) !== null)
                return { ok: false, reason: "費用か時間の上限に達しました" };
              const limits = launchLimits(status, evaluatorTimeoutMs(config));
              const run = await runClaude({
                cwd: workDir,
                prompt,
                ...limits,
                ...effortOption(context.strategy.evaluator),
                tools: READ_ONLY_TOOLS,
                allowedTools: READ_ONLY_TOOLS,
                permissionMode: "dontAsk",
                jsonSchema: schema,
                settingSources: ["user"],
                strictMcpConfig: true,
                env: evaluatorEnv(env, { runId, baseRef: baseCommit, projectDir }),
                recordFile: join(runDir, `${name}.json`),
                traceFile: join(runDir, `${name}.trace.jsonl`),
                cleanupDir: worktree,
                sandbox: wrapper,
                loginRefreshed: login !== null && login.record.status !== "skipped",
              });
              budget.add(run.output?.costUsd ?? null);
              return run.ok
                ? { ok: true, output: run.output.structuredOutput }
                : { ok: false, reason: run.reason };
            },
          })
          .catch(notFinished(gateSummary));
        saveSandbox();
        await settleAfter("firstE2e", gateSummary);
        output.stdout(`${attempt} 回目：${checked.summary}\n`);
        const { feedback } = checked;
        if (feedback !== null) {
          const failed = (): void =>
            addAttempt({
              attempt,
              ...timing(),
              worker,
              headCommit,
              gate: gateSummary,
              evaluator: null,
              outcome: "first_e2e_failed",
              feedback,
              observed: observationsOf(gate, null, "enforce"),
            });
          const exceeded = stopIfExceeded(failed);
          if (exceeded !== undefined) return exceeded;
          failed();
          failures.push({ attempt, stage: "firstE2e", feedback });
          if (failures.length >= config.maxFailures) {
            return handOff(
              `Okloom は作業役に ${failures.length} 回直させましたが、E2E の確かめに合格しませんでした（上限 ${config.maxFailures} 回）。`,
            );
          }
          continue;
        }
      }
      // ③ 評価役。off なら起動しない（decisions.md M2 #59）
      const evaluatorMode = config.modes.evaluator;
      let evaluation: EvaluationResult | null = null;
      let evaluatorSummary: AttemptRecord["evaluator"] = null;
      /** 評価役に渡したもの。合格の後の指摘も同じものを渡す */
      let evaluatorInput: EvaluateOptions | null = null;
      if (evaluatorMode !== "off") {
        const stopBeforeEvaluator = stopIfSignaled(
          "evaluator",
          blocked(gateSummary, null, "緊急停止の合図があったので、評価役を起動しませんでした。"),
        );
        if (stopBeforeEvaluator !== undefined) return stopBeforeEvaluator;
        const beforeEvaluator = stopIfExceeded(
          blocked(gateSummary, null, "費用か時間の上限に達したので、評価役を起動しませんでした。"),
        );
        if (beforeEvaluator !== undefined) return beforeEvaluator;
        const evaluatorSandbox = sandbox.wrapper("evaluator", workDir);
        const evaluatorLogin = await refreshBefore("evaluator", attempt, evaluatorSandbox);
        if (evaluatorLogin?.notLoggedIn === true) {
          const failure = notLoggedIn("evaluator", evaluatorLogin);
          blocked(gateSummary, null, failure.reason)();
          return returnIssue(failure, headCommit);
        }
        if (evaluatorLogin !== null) {
          const afterLogin = stopIfExceeded(
            blocked(
              gateSummary,
              null,
              "費用か時間の上限に達したので、評価役を起動しませんでした。",
            ),
          );
          if (afterLogin !== undefined) return afterLogin;
        }
        const evaluatorDir = `evaluator-${attempt}`;
        const evaluatorBudget = budget.status();
        const evaluatorLimits = launchLimits(evaluatorBudget, evaluatorTimeoutMs(config));
        if (investigation !== null) {
          writeInvestigationFiles(investigation.dir, investigation.collected);
        }
        evaluatorInput = {
          sandbox: evaluatorSandbox,
          loginRefreshed: evaluatorLogin !== null && evaluatorLogin.record.status !== "skipped",
          issue,
          sections,
          incident: context.incident,
          ...(investigation === null
            ? {}
            : {
                investigation: {
                  dir: investigation.dir,
                  section: investigationSection("evaluator") ?? "",
                },
              }),
          worktreeDir: worktree,
          baseRef: baseCommit,
          headCommit,
          projectDir,
          gate: {
            ...gate,
            rewrites: combineRewrites([...gate.rewrites, ...laterRewrites]),
            baseRewrites: scaffold === null ? baseRewrites : null,
          },
          ...(quality === null ? {} : { testQuality: formatTestQualitySection(quality) }),
          // 作業役のテストの紐づけ（#347 の 4 つ目）。enforce なら紐づかないテストを不合格に数える
          ...(quality?.links?.status === "listed" && quality.links.tests.length > 0
            ? { testLinks: { tests: quality.links.tests, enforce: qualityMode === "enforce" } }
            : {}),
          outDir: join(runDir, evaluatorDir),
          env: { ...env, ...bashTimeoutEnv(config, env) },
          runId,
          timeoutMs: evaluatorLimits.timeoutMs,
          maxBudgetUsd: evaluatorLimits.maxBudgetUsd,
          ...effortOption(context.strategy.evaluator),
          budget: formatBudgetSection(
            evaluatorBudget,
            evaluatorLimits,
            config.commandTimeoutSeconds,
          ),
          ...(pluginDirs === undefined ? {} : { pluginDirs }),
        };
        evaluation = await evaluate(evaluatorInput).catch(notFinished(gateSummary));
        saveSandbox();
        reportSweep(output, attempt, "評価役", evaluation.leftoverProcesses);
        budget.add(evaluation.costUsd);
        reports = [...reports, ...evaluation.reports];
        addTrace("evaluator", `${evaluatorDir}/${EVALUATOR_TRACE_FILE}`, evaluation.trace, null);
        evaluatorSummary = {
          dir: evaluatorDir,
          status: evaluation.status,
          reason: evaluation.reason,
          durationMs: evaluation.durationMs,
          costUsd: evaluation.costUsd,
        };
        if (qualitySummary !== null && evaluation.verdict !== null) {
          const judged = evaluation.verdict.testLinks;
          if (judged.length > 0) {
            const unlinked = unlinkedTests(evaluation.verdict).length;
            qualitySummary = {
              ...qualitySummary,
              linkedTests: judged.length - unlinked,
              unlinkedTests: unlinked,
            };
          }
        }
      } else if (
        qualityMode === "enforce" &&
        quality !== null &&
        quality.status === "passed" &&
        quality.links?.status === "listed" &&
        quality.links.tests.length > 0
      ) {
        // 評価役を起動しないと紐づけを確かめられないので、enforce なら人に回す（承認判定の test_quality_unverified）
        quality = {
          ...quality,
          status: "unverified",
          reason: "評価役が off なので、作業役のテストの紐づけを判定していません",
        };
        qualitySummary = {
          ...(qualitySummary as TestQualityAttemptSummary),
          status: quality.status,
          reason: quality.reason,
        };
      }
      const observed = [...observationsOf(gate, evaluation, evaluatorMode), ...qualityObserved];
      if (evaluation === null || evaluation.passed || evaluatorMode === "observe") {
        // 評価役が見たのはコミットの中身。この後にコマンドを動かすなら、setup の後の状態に戻す
        if (perfSettings !== null || config.staging !== null || gate.baselineChanges.length > 0) {
          await settleAfter(null, gateSummary, evaluatorSummary);
        }
        // ④ 性能の改善の Issue なら、新旧の性能を比べる（decisions.md「#306」）
        let perfSummary: PerfAttemptSummary | null = null;
        if (perfSettings !== null) {
          const perfBlocked = (feedback: string, perf: PerfAttemptSummary | null): void =>
            addAttempt({
              attempt,
              ...timing(),
              worker,
              headCommit,
              gate: gateSummary,
              evaluator: evaluatorSummary,
              outcome: "blocked",
              feedback,
              observed,
              perf,
            });
          const stopBeforePerf = stopIfSignaled("perf", () =>
            perfBlocked("緊急停止の合図があったので、性能の比較をしませんでした。", null),
          );
          if (stopBeforePerf !== undefined) return stopBeforePerf;
          const beforePerf = stopIfExceeded(() =>
            perfBlocked("費用か時間の上限に達したので、性能の比較をしませんでした。", null),
          );
          if (beforePerf !== undefined) return beforePerf;
          const perfDir = `perf-${attempt}`;
          const base = await preparePerfBase();
          if (!base.ok) {
            const reason = `性能の比較で、ベースのコミットを測る worktree の setup が落ちました: ${base.reason}`;
            noteWithheldKeys();
            perfBlocked(reason, { dir: perfDir, outcome: "failed", reasons: [reason] });
            return handOff(reason);
          }
          output.stdout(
            `${attempt} 回目：新旧の性能を測ります（新旧それぞれ暖機 1 回と ${perfSettings.runs} 回を交互に）\n`,
          );
          // 候補の範囲を先に始めて、依存を入れた検証ゲートと同じパスのキャッシュで動かす（docs/decisions.md「#420」）
          const scopes = { new: sandbox.scope("group"), old: sandbox.scope("group") };
          const wrappers = perfWrappers(scopes, base, workDir, join(runDir, perfDir));
          const measured = await measurePerf({
            settings: perfSettings,
            dirs: { old: base.workDir, new: workDir },
            outDir: join(runDir, perfDir),
            env,
            timeoutMs: () => launchLimits(budget.status(), commandTimeoutMs).timeoutMs,
            sandbox: wrappers,
          }).finally(() => {
            scopes.old.release();
            scopes.new.release();
          });
          saveSandbox();
          await settleAfter("perf", gateSummary, evaluatorSummary);
          if (!measured.ok) {
            const { failure } = measured;
            noteWithheldKeys();
            const reason = `${failure.side === "old" ? "ベース" : "候補"}のコミットの性能のテスト（${failure.command}）が止まりました: ${failure.reason}`;
            const summary: PerfAttemptSummary = {
              dir: perfDir,
              outcome: "failed",
              reasons: [reason],
            };
            // 上限で止まったなら、上限に達したとして人に回す
            const exceeded = stopIfExceeded(() => perfBlocked(reason, summary));
            if (exceeded !== undefined) return exceeded;
            if (failure.side === "old") {
              // ベースが測れないのは作業役には直せない
              perfBlocked(reason, summary);
              return handOff(`性能の比較で、${reason}`);
            }
            const feedback = formatPerfFailureFeedback(failure);
            addAttempt({
              attempt,
              ...timing(),
              worker,
              headCommit,
              gate: gateSummary,
              evaluator: evaluatorSummary,
              outcome: "perf_failed",
              feedback,
              observed,
              perf: summary,
            });
            output.stdout(`${attempt} 回目：性能の比較で、${reason}\n`);
            failures.push({ attempt, stage: "perf", feedback });
            if (failures.length >= config.maxFailures) {
              return handOff(
                `Okloom は作業役に ${failures.length} 回直させましたが、性能の比較で採用できませんでした（上限 ${config.maxFailures} 回）。`,
              );
            }
            continue;
          }
          const judgment = judgePerf(perfSettings, measured.runs);
          const record: PerfRecord = {
            ...judgment,
            dir: perfDir,
            runs: perfSettings.runs,
            warmup: 1,
            order: measured.order,
            baseCommit,
            headCommit,
            machine: machineOf(),
            sandbox: wrappers.new === null ? "off" : wrappers.new.inside ? "inside" : "outside",
          };
          writeJsonRecord(runDir, `${perfDir}/${PERF_RESULT_FILE}`, {
            record,
            runs: measured.runs,
          });
          log.update({ perf: record });
          perfSummary = { dir: perfDir, outcome: judgment.outcome, reasons: judgment.reasons };
          output.stdout(
            `${attempt} 回目：性能の比較で${judgment.outcome === "adopted" ? "採用" : `却下（${judgment.reasons.join(" / ")}）`}\n`,
          );
          if (judgment.outcome === "rejected") {
            const feedback = formatPerfFeedback(judgment);
            addAttempt({
              attempt,
              ...timing(),
              worker,
              headCommit,
              gate: gateSummary,
              evaluator: evaluatorSummary,
              outcome: "perf_failed",
              feedback,
              observed,
              perf: perfSummary,
            });
            failures.push({ attempt, stage: "perf", feedback });
            if (failures.length >= config.maxFailures) {
              return handOff(
                `Okloom は作業役に ${failures.length} 回直させましたが、性能の比較で採用できなかったので却下しました（上限 ${config.maxFailures} 回）。最後の比較: ${judgment.reasons.join(" / ")}`,
              );
            }
            continue;
          }
        }
        // ⑤ ステージングへのデプロイ（decisions.md「#311」）。合格した変更を一時環境にデプロイして起動を確かめ、片付ける
        let stagingSummary: StagingAttemptSummary | null = null;
        const stagingSettings =
          context.staging === undefined || context.staging === null ? null : config.staging;
        if (stagingSettings !== null && context.staging !== undefined && context.staging !== null) {
          const stagingBlocked = (feedback: string, staging: StagingAttemptSummary | null): void =>
            addAttempt({
              attempt,
              ...timing(),
              worker,
              headCommit,
              gate: gateSummary,
              evaluator: evaluatorSummary,
              outcome: "blocked",
              feedback,
              observed,
              ...(perfSummary === null ? {} : { perf: perfSummary }),
              staging,
            });
          const stopBeforeStaging = stopIfSignaled("staging", () =>
            stagingBlocked(
              "緊急停止の合図があったので、ステージングにデプロイしませんでした。",
              null,
            ),
          );
          if (stopBeforeStaging !== undefined) return stopBeforeStaging;
          const beforeStaging = stopIfExceeded(() =>
            stagingBlocked(
              "費用か時間の上限に達したので、ステージングにデプロイしませんでした。",
              null,
            ),
          );
          if (beforeStaging !== undefined) return beforeStaging;
          const stagingDir = `staging-${attempt}`;
          output.stdout(`${attempt} 回目：ステージングにデプロイして起動を確かめます\n`);
          // Windows では、残ったコマンドを作業ディレクトリから見つけられないので、Okloom が落ちたら一緒に終わらせる
          const tie =
            process.platform === "win32"
              ? tieCommands((mark) => writeProcessIdentity(runDir, mark))
              : undefined;
          const staged = await runStaging({
            settings: stagingSettings,
            deny: config.production.deny,
            workDir,
            outDir: join(runDir, stagingDir),
            dir: stagingDir,
            runnerEnv: context.staging.runnerEnv,
            name: stagingName(`${runId}-${attempt}`),
            headCommit,
            remainingMs: () => budget.status().remainingMs,
            tie,
            onDeploy: (staging) => {
              // 途中で止まっても、okloom clean が見つけて片付けられるようにする（decisions.md「#468」）
              writeProcessIdentity(
                runDir,
                tie === undefined ? undefined : { state: "unconfirmed" },
              );
              log.update({ staging });
            },
          });
          const { record: stagingRecord } = staged;
          log.keep({ staging: stagingRecord });
          const problem = staged.error ?? log.problem;
          if (problem !== null) {
            // 片付けの結果を残してから止める。片付けも落ちていれば、attemptLoop が人に回す（decisions.md「#461」）
            try {
              stagingBlocked(problem.message, {
                dir: stagingDir,
                outcome: stagingRecord.outcome,
                cleanup: stagingRecord.cleanup.status,
              });
            } catch (error) {
              if (logWriteErrorOf(error) === null) throw error;
            }
            throw problem;
          }
          await settleAfter("staging", gateSummary, evaluatorSummary);
          stagingSummary = {
            dir: stagingDir,
            outcome: stagingRecord.outcome,
            cleanup: stagingRecord.cleanup.status,
          };
          output.stdout(
            `${attempt} 回目：ステージングで${stagingRecord.outcome === "passed" ? "起動を確かめました" : `落ちました（${stagingRecord.reason ?? stagingRecord.outcome}）`}。片付け: ${stagingRecord.cleanup.status}\n`,
          );
          const cleanupNote =
            stagingRecord.cleanup.status === "failed"
              ? `ステージングの一時環境（${stagingRecord.name}）の片付けも落ちました（${stagingRecord.cleanup.failedCommands.join("、")}）。残った資源を片付けてください。`
              : "";
          if (stagingRecord.outcome === "budget_exceeded") {
            const exceeded = stopIfExceeded(() =>
              stagingBlocked(`${stagingRecord.reason ?? ""}${cleanupNote}`, stagingSummary),
            );
            if (exceeded !== undefined) return exceeded;
            stagingBlocked(`${stagingRecord.reason ?? ""}${cleanupNote}`, stagingSummary);
            return handOff(`${stagingRecord.reason ?? "時間の上限に達しました"}${cleanupNote}`);
          }
          if (stagingRecord.outcome === "denied" || stagingRecord.outcome === "identity_failed") {
            // 設定と環境の問題で、作業役には直せない
            const reason = `${stagingRecord.reason ?? stagingRecord.outcome}${cleanupNote}`;
            stagingBlocked(reason, stagingSummary);
            return handOff(`ステージングへのデプロイの段で止めました: ${reason}`);
          }
          if (stagingRecord.outcome !== "passed") {
            noteWithheldKeys();
            const feedback = `${formatStagingFeedback(stagingRecord, staged.failureOutput)}${cleanupNote === "" ? "" : `\n\n${cleanupNote}`}`;
            addAttempt({
              attempt,
              ...timing(),
              worker,
              headCommit,
              gate: gateSummary,
              evaluator: evaluatorSummary,
              outcome: "staging_failed",
              feedback,
              observed,
              ...(perfSummary === null ? {} : { perf: perfSummary }),
              staging: stagingSummary,
            });
            failures.push({ attempt, stage: "staging", feedback });
            if (stagingRecord.cleanup.status === "failed") {
              // 残った資源があるまま、作業役にやり直させない
              return handOff(
                `ステージングで落ち、一時環境の片付けも落ちたので、人に回しました。${cleanupNote}`,
              );
            }
            if (failures.length >= config.maxFailures) {
              return handOff(
                `Okloom は作業役に ${failures.length} 回直させましたが、ステージングでの確かめに合格しませんでした（上限 ${config.maxFailures} 回）。最後の理由: ${stagingRecord.reason ?? stagingRecord.outcome}`,
              );
            }
            continue;
          }
        }
        addAttempt({
          attempt,
          ...timing(),
          worker,
          headCommit,
          gate: gateSummary,
          evaluator: evaluatorSummary,
          outcome: "passed",
          feedback: null,
          observed,
          ...(perfSummary === null ? {} : { perf: perfSummary }),
          ...(stagingSummary === null ? {} : { staging: stagingSummary }),
        });
        output.stdout(
          `${attempt} 回目：${evaluation === null ? "検証ゲートに合格しました（評価役は off）" : "検証ゲートと評価役に合格しました"}${observed.length === 0 ? "" : `。observe で止めなかったもの：${observed.map((o) => `${o.target}（${o.kind}）`).join("、")}`}\n`,
        );
        const rewrites = combineRewrites([...gate.rewrites, ...laterRewrites]);
        let finalGate: GateResult = { ...gate, rewrites };
        let baselineUpdate: BaselineUpdate | null = null;
        // 評価役が、E2E のテストの変更をすべて Issue の求める変化と判定した。判定した中身を覚えておき、
        // 後の ①②（記録し直した後・自動マージ）で同じ中身なら保護されたパスの変更に数えない
        const judgedE2eTests = judgedE2eTestsAt(worktree, headCommit, gate.e2eTestChanges);
        if (gate.baselineChanges.length > 0) {
          // 評価役が、記録との違いをすべて Issue の求める変化と判定した。違った入力だけを記録し直す
          const updated = await recordIntendedChanges({
            worktree,
            branch: context.branch,
            projectDir,
            baseCommit,
            headCommit,
            changes: gate.baselineChanges,
            setupChanges: setupChangesOf(setupState),
            judgedE2eTests,
            issueNumber: issue.number,
            outDir: join(runDir, `${gateDir}-baseline`),
            env,
            output,
            e2eTurn: context.e2eTurn,
            sandbox,
            baseRewrites: { known: baseRewrites, remainingMs: sandboxProbe.remainingMs },
          });
          if (!updated.ok) return handOff(updated.reason);
          noteBaseRewrites(updated.gate);
          // 記録し直した後の ①② は再現テストを動かさないので、確かめた結果を PR の本文に残すため引き継ぐ
          finalGate = {
            ...updated.gate,
            reproduction: gate.reproduction,
            rewrites: combineRewrites([...rewrites, ...updated.gate.rewrites]),
          };
          announce(updated.gate.rewrites);
          baselineUpdate = updated.update;
        }
        const passedCommit = baselineUpdate?.commit ?? headCommit;
        // 合格の後の指摘（decisions.md「#487」）。合格はもう記録したので、ここから先の結果で合否は変わらない。使った時間が記録し直しの
        // 確かめに響かないよう、記録し直した後に聞く
        if (
          context.reviewFindings !== undefined &&
          config.reviewFindings.enabled &&
          evaluatorInput !== null &&
          evaluation?.passed === true
        ) {
          const stopBeforeFindings = stopIfSignaled("review_findings");
          if (stopBeforeFindings !== undefined) return stopBeforeFindings;
          const {
            record: asked,
            continued,
            restored,
          } = await askAfterPass(evaluatorInput, evaluation, passedCommit);
          log.update({ reviewFindings: asked });
          output.stdout(findingsOutput(asked, context.reviewFindings === "local"));
          if (continued !== null) {
            saveSandbox();
            reportSweep(output, attempt, "評価役（合格の後の指摘）", continued.leftoverProcesses);
            addTrace("evaluator", `${asked.dir}/${EVALUATOR_TRACE_FILE}`, continued.trace, null);
            const { attempts } = log.record;
            const last = attempts.at(-1);
            if (last !== undefined) {
              // 続きの間の hook の記録も、この試行のものとして監査ログに載せる
              log.update({
                attempts: [...attempts.slice(0, -1), { ...last, ...timing(), traces, inspections }],
              });
            }
            if (continued.changes.length > 0) {
              return handOff(
                `合格の後の指摘を聞く間に、worktree か検証ゲートの記録が変わり、元に戻せなかったので、PR を作りませんでした（${continued.changes.length} 件。手元の run.json の reviewFindings にあります）。`,
              );
            }
          }
          if (restored !== null) {
            // 動かし直したテストの書き換えは、最初の判定の間のものと同じに扱う（files_rewritten）
            evaluation = {
              ...evaluation,
              restored: mergeRestored(
                evaluation.restored ?? { overlapping: [], differed: [], others: [] },
                restored,
              ),
            };
          }
        }
        // PR の本文に載せる前に、遅れて届く記録を待つ
        await sandbox.settle();
        // 承認判定は、ここで書いた記録で決める。最後に書き直す run.json も同じ値にする（docs/decisions.md「#461」）
        sandbox.decideLost();
        saveSandbox();
        await returnToJudged(worktree, passedCommit, setupChangesOf(setupState));
        return await context.outlet.passed({
          headCommit: passedCommit,
          setupState: { ...setupState, commit: passedCommit },
          gate: finalGate,
          baselineUpdate,
          judgedE2eTests,
          evaluation,
          observed,
          workerSummary: workerOutput.summary,
          testQuality: quality,
          sandbox,
        });
      }
      const feedback = formatEvaluationFeedback(evaluation);
      if (evaluation.status === "needs_human") {
        // 評価役が Issue のままでは決められないと判定した。作業役に直させると、期待値や決まりを書き換えて
        // 次の評価役に通されやすいので、やり直しに回さずにすぐ人に回す（decisions.md「M5 #188」）
        addAttempt({
          attempt,
          ...timing(),
          worker,
          headCommit,
          gate: gateSummary,
          evaluator: evaluatorSummary,
          outcome: "evaluator_needs_human",
          feedback,
          observed,
        });
        output.stdout(
          `${attempt} 回目：評価役が、Issue のままでは決められないと判定しました（needs_human）\n`,
        );
        return handOff(
          "Okloom の評価役が、この Issue のままでは決められないこと（完了条件どうしの食い違い・リポジトリの決まりに反する求め・Issue が決めていないことなど）があると判定したので、作業役にやり直させずに人に回します。",
        );
      }
      const fixable = evaluation.status === "fail";
      const evaluatorFailed = (): void =>
        addAttempt({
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
      if (evaluation.claudeFailure !== null && isEnvironmentFailureKind(evaluation.claudeFailure)) {
        return returnIssue(
          { role: "evaluator", kind: evaluation.claudeFailure, reason: evaluation.reason },
          headCommit,
        );
      }
      if (!fixable) {
        return handOff(
          `評価役が、作業役には直せない理由（${evaluation.status}）で判定できませんでした。`,
        );
      }
      failures.push({ attempt, stage: "evaluator", feedback });
      rejected = { attempt, commit: headCommit };
    }

    if (failures.length >= config.maxFailures) {
      return handOff(
        `Okloom は作業役に ${failures.length} 回直させましたが、検証に合格しませんでした（上限 ${config.maxFailures} 回）。`,
      );
    }
  }
}

/**
 * ベースから head までのコミットのうち、メッセージをそのまま push してはいけないもの（outgoing.ts）。ベースのブランチを
 * 取り込んで入ったコミットは、もう置き場所にあって作業役には直せないので除く。resetTo は、書き直すときに戻る所
 */
export function unsafeCommitMessagesAt(input: {
  readonly worktree: string;
  readonly base: { readonly commit: string; readonly branch: string };
  /** ベースのブランチのある所。null なら、実行のベースのコミットだけを除く */
  readonly baseIn: BaseLocation | null;
  readonly head: string;
  readonly env: NodeJS.ProcessEnv;
  readonly issue: number;
}): { readonly messages: UnsafeCommitMessage[]; readonly resetTo: string } {
  const { worktree, base, head, env, issue } = input;
  const origin = git(["config", "--default", "", "--get", "remote.origin.url"], worktree);
  const repository = parseRemoteUrl(origin)?.path ?? null;
  const unsafeWithout = (known: readonly string[]): UnsafeCommitMessage[] => {
    const commits = commitMessages(worktree, head, known).map(({ id, message }) => ({
      id: id.slice(0, 12),
      message,
    }));
    return unsafeCommitMessages(commits, { cwd: worktree, env, issue, repository });
  };
  const messages = unsafeWithout([base.commit]);
  // 見つかったときだけ、置き場所のベースを確かめる
  const latest = messages.length === 0 ? null : latestBase(worktree, base.branch, input.baseIn);
  if (latest === null) return { messages, resetTo: base.commit };
  const shared = git(["merge-base", head, latest], worktree);
  // 実行のベースのコミットより前には戻さない
  const covers = git(["rev-list", "--count", base.commit, "--not", shared, "--"], worktree) === "0";
  return {
    messages: unsafeWithout([base.commit, latest]),
    resetTo: covers ? shared : base.commit,
  };
}

/** ベースのブランチのある所：置き場所（origin）か、お試しモードの手元のブランチ */
export type BaseLocation = RepoRemote["kind"];

/**
 * ベースのブランチの、いまの先頭。origin では、作業役が動かせる手元の追跡ブランチではなく、置き場所に聞く。届かないとき・
 * 手元に取ってこられないときは null
 */
function latestBase(worktree: string, branch: string, where: BaseLocation | null): string | null {
  if (where === null) return null;
  const ref = `refs/heads/${branch}`;
  try {
    if (where === "local") return git(["rev-parse", "--verify", `${ref}^{commit}`], worktree);
    const id = git(["ls-remote", "origin", ref], worktree).split(/\s/)[0] ?? "";
    if (id === "") return null;
    try {
      git(["cat-file", "-e", `${id}^{commit}`], worktree);
    } catch (error) {
      if (!(error instanceof RunError)) throw error;
      // 作業役が取り込んだ後に、ベースがさらに進んだ
      git(["fetch", "--quiet", "--refmap=", "origin", ref], worktree);
      git(["cat-file", "-e", `${id}^{commit}`], worktree);
    }
    return id;
  } catch (error) {
    if (error instanceof RunError) return null;
    throw error;
  }
}

function formatCommitMessageFeedback(
  messages: readonly UnsafeCommitMessage[],
  resetTo: string,
): string {
  return [
    "コミットのメッセージに、push してはいけないものが入っています。push すると残るので、次に挙げた所を書き直してください。秘密の値と手元の絶対パスは消すか相対パスにし、ほかの Issue は閉じる語（fix・close など）を使わずに書きます。",
    `最後のコミットなら \`git commit --amend\`、前のコミットなら \`git reset --soft ${resetTo}\` の後にコミットし直します（それより前のコミットは変えない）。打ち消すコミットを足しても、前のメッセージは残ります。`,
    ...messages.flatMap((m) => [
      `- コミット ${m.id}`,
      ...m.problems.map(
        (p) => `  - ${p.line} 行目：${p.reason}${p.detail === null ? "" : `（${p.detail}）`}`,
      ),
      `  - いまのメッセージ（秘密の値は \`[REDACTED]\`、手元のパスは相対パス・\`~\`・\`<手元のパス>\` に伏せてあります）: ${clip(m.shown.trim(), 1_000).replace(/\r?\n/g, "\n    ")}`,
    ]),
  ].join("\n");
}

/** 評価役が判定した E2E のテストの変更を、判定したコミットの中身（blob。消したものは null）と組にする */
function judgedE2eTestsAt(
  worktree: string,
  commit: string,
  changes: readonly E2eTestChange[],
): JudgedE2eTest[] {
  return changes.map((change) => {
    if (change.status === "deleted") return { path: change.path, blob: null };
    return { path: change.path, blob: git(["rev-parse", `${commit}:${change.path}`], worktree) };
  });
}

/** text が JSON で、JSON にした value と同じ値か */
function isSameJson(text: string, value: unknown): boolean {
  try {
    return isDeepStrictEqual(JSON.parse(text), JSON.parse(JSON.stringify(value)));
  } catch {
    return false;
  }
}

type RecordIntendedOptions = {
  readonly worktree: string;
  readonly branch: string;
  readonly projectDir: string;
  readonly baseCommit: string;
  /** 評価役が判定したコミット */
  readonly headCommit: string;
  readonly changes: readonly BaselineChange[];
  /** setup が書き換えたファイル */
  readonly setupChanges: readonly string[];
  /** 評価役が判定した E2E のテストの変更。回し直す ①② に渡す */
  readonly judgedE2eTests: readonly JudgedE2eTest[];
  readonly issueNumber: number;
  /** 記録し直した後の検証ゲートの出力先 */
  readonly outDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly output: Output;
  readonly e2eTurn: E2eTurn | undefined;
  readonly sandbox: SandboxSession;
  readonly baseRewrites: GateOptions["baseRewrites"];
};

/**
 * 評価役が Issue の求める変化と判定した、記録と違った入力だけを記録し直してコミットし、①② を回し直す。
 * 記録し直せない（回によって結果が違うなど）・回し直した ①② に落ちたときは、理由を返す（人に回す）
 */
async function recordIntendedChanges(
  options: RecordIntendedOptions,
): Promise<
  | { readonly ok: true; readonly gate: GateResult; readonly update: BaselineUpdate }
  | { readonly ok: false; readonly reason: string }
> {
  const { worktree, projectDir, output } = options;
  const projectAbs = projectDir === "." ? worktree : join(worktree, projectDir);
  const ids = options.changes.map((change) => change.id);
  output.stdout(`現在の動作の記録を、違った ${ids.length} 件の入力について記録し直します\n`);
  const file = readBaselineFile(projectAbs);
  if (!file.ok) {
    return {
      ok: false,
      reason: `現在の動作の記録を読めず、記録し直せませんでした: ${file.reason}`,
    };
  }
  const rerecorded = await rerecordCases(file.value, ids, projectAbs, {
    commit: options.headCommit,
    // 検証ゲートの差分テストと同じ環境（調査キットの認証情報を除き、GitHub の設定を外したもの。#383）
    env: options.env,
    rounds: sandboxedRounds({ sandbox: options.sandbox, outDir: `${options.outDir}-rerecord` }),
  });
  if (!rerecorded.ok) {
    return {
      ok: false,
      reason: `評価役は記録との違いを Issue の求める変化と判定しましたが、記録し直せませんでした: ${rerecorded.reason}`,
    };
  }
  writeBaselineFile(projectAbs, rerecorded.value);
  // 記録のパス（リポジトリのルートから）。設定ファイルと同じ .okloom/ の下にある
  const path = `${configPathInRepo(projectDir).slice(0, -CONFIG_FILE.length)}${BASELINE_FILE}`;
  // プロジェクトの整形のコマンドで、記録のファイルだけを整える（M3 #111）
  const formatters = formatterCommands(worktree, projectDir);
  if (formatters.commands.length > 0) {
    output.stdout(`記録し直したファイルを整形します: ${formatters.commands.join("、")}\n`);
  }
  const execute = shellExecutor(`${options.outDir}-format`, options.env);
  const formatting = await formatRecordedBaseline({
    worktree,
    projectAbs,
    path,
    formatters,
    execute: (command, cwd, timeoutMs) =>
      execute(command, cwd, timeoutMs, options.sandbox.wrapper("check", cwd) ?? undefined),
  });
  output.stdout(`${formatting.note}\n`);
  // 判定したコミットの上に、記録し直した値のファイルだけを載せる（#439）
  const recordFile = join(worktree, path);
  const content = isPlainFileInside(worktree, recordFile) ? readFileSync(recordFile) : null;
  if (content === null || !isSameJson(content.toString("utf8"), rerecorded.value)) {
    return {
      ok: false,
      reason: `記録し直した現在の動作の記録（${path}）が、書いた後に変わったので、コミットしませんでした`,
    };
  }
  let commit: string;
  try {
    commit = commitFilesOn({
      worktree,
      branch: options.branch,
      parent: options.headCommit,
      files: [{ path, content }],
      message: `現在の動作の記録を更新${options.issueNumber > 0 ? `（Issue #${options.issueNumber}）` : ""}\n\n評価役が Issue の求める変化と判定した入力を、Okloom が記録し直しました: ${ids.join(", ")}\n`,
    });
  } catch (error) {
    if (!(error instanceof CommitFilesError)) throw error;
    return {
      ok: false,
      reason: `現在の動作の記録をコミットできませんでした: ${error.message}`,
    };
  }
  const recorded: RecordedBaseline = {
    path,
    blob: git(["rev-parse", `${commit}:${path}`], worktree),
  };
  output.stdout("記録し直したコミットで、検証ゲートをもう一度回します\n");
  const rewritten = (await returnToJudged(worktree, commit, options.setupChanges)).filter(
    (at) => !options.setupChanges.includes(at),
  );
  const own = changedPaths(worktree, options.baseCommit, commit);
  const gate = await runGate({
    worktreeDir: worktree,
    baseRef: options.baseCommit,
    headCommit: commit,
    projectDir,
    outDir: options.outDir,
    env: options.env,
    recordedBaseline: recorded,
    judgedE2eTests: options.judgedE2eTests,
    e2eTurn: options.e2eTurn,
    sandbox: options.sandbox,
    baseRewrites: options.baseRewrites,
  });
  if (!gate.ok) {
    return {
      ok: false,
      reason: `現在の動作の記録を記録し直した後の検証ゲートで落ちました（${STAGE_LABELS[gate.failure.stage]}、${gate.failure.kind}）: ${gate.failure.reason}`,
    };
  }
  const inside = insideSubmodules(worktree, commit, rewritten);
  const rewrites = combineRewrites([
    ...gate.rewrites,
    stageRewrites("baseline", rewritten, own, inside),
  ]);
  return {
    ok: true,
    gate: { ...gate, rewrites },
    update: { commit, recorded, changes: options.changes, formatting },
  };
}

export type PassedJudgment = {
  readonly approval: ApprovalDecision;
  readonly verification: VerificationRecord;
  /** ベースから判定したコミットまでの変更 */
  readonly changes: readonly FileChange[];
  /** ベースから判定したコミットまでのコミット（`<ID> <件名>`、古い順） */
  readonly commits: readonly string[];
  readonly e2e: { readonly passedCommands: number; readonly evidenceFiles: number };
};

/**
 * 検証に合格したコミットの承認判定（decisions.md M2 #56）と検証の記録（M2 #59）を作り、run.json に書く。
 * `okloom run` と `okloom eval` が共通に使う。issueEdit は取り込んだ後の Issue の書き換え（採点では null）
 */
export function judgePassed(input: {
  readonly config: OkloomConfig;
  readonly projectDir: string;
  readonly log: RunLog;
  readonly runDir: string;
  readonly headCommit: string;
  readonly gate: GateResult;
  readonly evaluation: EvaluationResult | null;
  readonly observed: readonly Observation[];
  readonly issueLabels: readonly string[];
  readonly issueEdit: { readonly untrusted: readonly string[] } | null;
  /** 実行中に Issue が閉じられたか。省略時は閉じられていない */
  readonly issueClosed?: boolean;
  /** テストの品質の硬いルールの結果（#347）。動かしていなければ null か省略 */
  readonly testQuality?: TestQualityResult | null;
}): PassedJudgment {
  const summary = input.log.record;
  const { worktree } = summary;
  const range = `${summary.base.commit}..${input.headCommit}`;
  const commits = git(["log", "--reverse", "--format=%H %s", range, "--"], worktree);
  // 検証の後に、同じ clone で動くほかの作業役がオブジェクトを変えていないことも、judgedNumstat が確かめる（#438）
  const changes = parseNumstat(judgedNumstat(worktree, summary.base.commit, input.headCommit));
  const { gate } = input;
  const e2e = {
    passedCommands: gate.commands.filter((run) => run.stage === "e2e" && run.exitCode === 0).length,
    evidenceFiles: gate.evidence.length,
  };
  // 依存の脆弱性の対応（#298）：脆弱な版がなくなったかと上げ幅を、ベースと判定したコミットの lock ファイルで確かめる
  const vulnerability = summary.vulnerability ?? null;
  let vulnerabilityUpdate: VulnerabilityUpdate | null = null;
  if (vulnerability !== null) {
    vulnerabilityUpdate = checkVulnerabilityUpdateAt({
      cwd: worktree,
      vulnerability,
      baseCommit: summary.base.commit,
      headCommit: input.headCommit,
    });
    input.log.update({ vulnerability: { ...vulnerability, update: vulnerabilityUpdate } });
  }
  // 差分に隠された見えない文字（#481）
  const hiddenCharacters = hiddenChangesAt(worktree, summary.base.commit, input.headCommit);
  const approval = judgeApproval({
    rules: input.config.approval,
    projectDir: input.projectDir,
    changes,
    issueLabels: input.issueLabels,
    issueClosed: input.issueClosed ?? false,
    issueEdit: input.issueEdit,
    e2e,
    unverifiedPlatforms: gate.mobilePlatforms?.unverified ?? [],
    stagingCleanupFailed:
      summary.staging?.cleanup.status === "failed"
        ? { name: summary.staging.name, commands: summary.staging.cleanup.failedCommands }
        : null,
    // enforce のテストの品質を確かめられなかったら人に回す（#347）
    testQualityUnverified:
      input.config.modes.testQuality === "enforce" && input.testQuality?.status === "unverified"
        ? (input.testQuality.reason ?? "確かめられませんでした")
        : null,
    // enforce のサンドボックスの外で動かしたコマンドがあれば人に回す（#348）
    sandboxOutside: sandboxOutsideItems(summary.sandbox),
    // enforce で使おうとした srt の版を確かめていなければ人に回す（#382）
    sandboxUnverified: sandboxUnverifiedItems(summary.sandbox),
    // 検証の段が、判定したファイルか、ベースでは変わらないファイルを書き換えたら人に回す（#446）。評価役が動かし直した
    // テストが、検証ゲートのときと違う中身に書き換えたときも（#469）
    filesRewritten: [
      ...rewritesToReview(gate.rewrites, summary.baseRewrites ?? null),
      ...restoredToReview(input.evaluation),
    ],
    hiddenCharacters: hiddenItems(hiddenCharacters),
    modes: input.config.modes,
    profile: input.config.profile,
    // 障害の重大度とセキュリティの事案（M6 #199）。取り込んだときのラベルで決める
    ...incidentApprovalInput(input.issueLabels, input.config.incident),
    vulnerability:
      vulnerability === null || vulnerabilityUpdate === null
        ? null
        : { record: vulnerability, update: vulnerabilityUpdate },
  });
  // hook が observe で止めなかったものは、この実行の hook の記録から読む
  const hooks = readRunRecords(dirname(input.runDir), [summary.runId]).runs[0];
  const hookObserved: { target: ModeTarget }[] = [];
  if (hooks?.stopHook.some((line) => line.decision === "observe")) {
    hookObserved.push({ target: "stopHook" });
  }
  if (hooks?.preToolUseHook.some((line) => line.decision === "observe")) {
    hookObserved.push({ target: "preToolUseHook" });
  }
  const verification: VerificationRecord = {
    runId: summary.runId,
    methods: verificationMethodsOf(gate, input.evaluation),
    modes: input.config.modes,
    observed: observedTargets([...input.observed, ...hookObserved]),
  };
  input.log.update({
    approval,
    hiddenCharacters,
    verification: { methods: verification.methods, observed: verification.observed },
  });
  return {
    approval,
    verification,
    changes,
    commits: commits === "" ? [] : commits.split("\n"),
    e2e,
  };
}

type PullRequestContext = PassedResult & {
  readonly config: OkloomConfig;
  readonly projectDir: string;
  readonly repoRoot: string;
  readonly env: NodeJS.ProcessEnv;
  /** 自動マージしてよい PR をマージするか（`--no-merge` なら false） */
  readonly merge: boolean;
  /** お試しモード。自動マージしない（decisions.md「M7 #230」） */
  readonly local: boolean;
  /** 合格したコミットを置く先（repo-remote.ts） */
  readonly remote: RepoRemote;
  readonly timing: MergeTiming;
  /** 同時に動く検証ゲートの E2E の順番。並べないときは undefined */
  readonly e2eTurn: E2eTurn | undefined;
  /** 別の clone・別のマシンと共有する印（自動マージの順番。decisions.md「#334」） */
  readonly locks: LockStore;
  /** 起動した人 */
  readonly by: string | null;
  readonly issueLabels: readonly string[];
  /** 取り込んだときの Issue の題名と本文の指紋 */
  readonly issueDigest: string;
  /** 障害の Issue の質問への答えに使ったコメント（decisions.md「M6 #201」）。なければ空 */
  readonly issueAnswers: readonly AnswerRef[];
  readonly forge: Forge;
  /** PR に人へ回す知らせを書くとき呼ぶ */
  readonly told: () => void;
  readonly output: Output;
  readonly log: RunLog;
  readonly runDir: string;
  readonly finish: Finish;
  readonly handOff: (headline: string, pushed?: boolean) => number;
  /** 緊急停止の合図を読む（decisions.md「M7 #227」） */
  readonly stopGuard: StopGuard;
  /** PR を作る前に止まったとき */
  readonly stopRun: (stop: StopRecord) => number;
};

/** 合格したコミットの承認判定をし、push して PR を作り、取り込み中の印を外す。自動マージしてよければマージする */
async function openPullRequest(context: PullRequestContext): Promise<number> {
  const { forge, output, log, runDir, headCommit } = context;
  const summary = log.record;
  const { worktree, branch } = summary;
  // 合格した後の一時的な失敗で、作業を無駄にしない。読めないままなら、書き換えられたかを確かめられないので人に回す
  let issueNow: IssueNow;
  try {
    issueNow = readAgain(() =>
      readIssueNow(forge, summary.issue.number, context.issueDigest, context.issueAnswers),
    );
  } catch (error) {
    if (!(error instanceof ForgeError)) throw error;
    return context.handOff(
      `検証には合格しましたが、Issue を読み直せなかったので、PR を作りませんでした: ${error.message}`,
    );
  }
  const { approval, verification, changes, commits, e2e } = judgePassed({
    ...context,
    // 取り込んだ後に Issue が書き換えられたか、閉じられていれば人に回す（decisions.md「M2 #58」「#467」）
    issueEdit: issueNow.edit,
    issueClosed: issueNow.closed,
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
    ...otherLaunchesOf(summary),
    gate: context.gate,
    evaluation: context.evaluation,
    workerSummary: context.workerSummary,
    commits,
    changedFiles: changes.map((change) => change.path),
    approval,
    verification,
    baselineUpdate: context.baselineUpdate,
    incident: summary.incident,
    // 承認判定で確かめた上げ幅を載せる（judgePassed が run.json に書いた後の記録）
    vulnerability: log.record.vulnerability ?? null,
    perf: log.record.perf ?? null,
    staging: log.record.staging ?? null,
    baseCheck: log.record.baseCheck ?? null,
    hiddenCharacters: log.record.hiddenCharacters,
    testQuality: context.testQuality,
    testTimes: readTestTimes(log.record, dirname(runDir)),
    sandbox: log.record.sandbox ?? null,
  });
  writeRecord(runDir, PR_BODY_FILE, body);

  // 緊急停止：push して PR を作る前（decisions.md「M7 #227」）
  const beforePullRequest = context.stopGuard("pull_request");
  if (beforePullRequest !== null) {
    output.stdout("緊急停止の合図があったので、PR を作らずに止めます\n");
    return context.stopRun(beforePullRequest);
  }

  assertReadyToPush(worktree, summary.base.commit, headCommit);
  let pushed = false;
  let pullRequest: string;
  try {
    // 判定したコミットそのものを置く（origin なら push。worktree の HEAD がその後に動いていても載せない）
    context.remote.publish({ worktree, commit: headCommit, branch });
    pushed = true;
    pullRequest = forge.createPullRequest({
      base: summary.base.branch,
      head: branch,
      title: pullRequestTitle(summary.issue),
      body,
      closes: summary.issue.number,
      labels: approval.autoMerge ? [] : [LABEL_NEEDS_REVIEW],
    });
  } catch (error) {
    const unwritable = logWriteErrorOf(error);
    if (!(error instanceof RunError || error instanceof ForgeError || unwritable !== null)) {
      throw error;
    }
    return context.handOff(
      `検証には合格しましたが、${pushed ? "PR を作れませんでした" : "ブランチを push できませんでした"}: ${(unwritable ?? (error as Error)).message}`,
      pushed,
    );
  }
  // ここからは PR があるので、記録を書けなくても、Issue を取り込む前には戻さない
  log.keep({ pullRequest });
  let unwritable = log.problem;
  // PR が開いている間は Issue を取り込み直さないので、外せなくても進む
  const labelsLeft = changeLabels(forge, summary.issue.number, RELEASE_IN_PROGRESS);
  if (labelsLeft instanceof LogWriteError) {
    unwritable ??= labelsLeft;
  } else if (labelsLeft !== null) {
    output.stderr(
      `okloom: Issue #${summary.issue.number} の ${LABEL_IN_PROGRESS} を外せませんでした: ${labelsLeft.message}\n${labelHint(forge, { issue: summary.issue.number }, RELEASE_IN_PROGRESS)}`,
    );
  }
  output.stdout(
    context.local
      ? `手元の PR を作りました（ブランチ ${branch}）。報告: ${pullRequest}\n`
      : `PR を作りました: ${pullRequest}\n`,
  );

  // 自動マージ（decisions.md M2 #57）。PR が開いている間は Issue を取り込み直さないので、印は先に外してよい
  let exitCode = 0;
  /** 自動マージを止めた緊急停止 */
  const found: { stop: StopRecord | null } = { stop: null };
  /** 最後に見つけた合図。止めた理由になったとき（halted）だけ found に移す */
  let seen: StopRecord | null = null;
  /** 記録を書けないまま、無人でマージしない */
  const leaveToHuman = (problem: LogWriteError): void => {
    exitCode = 1;
    output.stderr(`okloom: ${problem.message}。自動マージせずに、PR を人に回します\n`);
    context.told();
    settlePullRequest(
      forge,
      pullRequest,
      `Okloom は実行記録を書けなくなったので、この PR を自動マージしません（実行 ID \`${summary.runId}\`）。中身を確かめて、人がマージするか閉じてください。`,
      output.stderr,
    );
  };
  const merging = approval.autoMerge && context.merge && !context.local;
  let merge: MergeRecord | null = null;
  if (merging && unwritable === null) {
    try {
      merge = await autoMerge({
        runId: summary.runId,
        repoRoot: context.repoRoot,
        worktree,
        projectDir: context.projectDir,
        baseBranch: summary.base.branch,
        branch,
        headCommit,
        issueNumber: summary.issue.number,
        issueDigest: context.issueDigest,
        issueAnswers: context.issueAnswers,
        pullRequest,
        runDir,
        e2e,
        recordedBaseline: context.baselineUpdate?.recorded ?? null,
        baseRewrites: log.record.baseRewrites ?? null,
        judgedE2eTests: context.judgedE2eTests,
        vulnerability: summary.vulnerability ?? null,
        trailers: formatVerificationTrailers(verification),
        env: context.env,
        forge,
        told: context.told,
        output,
        timing: context.timing,
        keep: (merge) => {
          // 監査ログが途中で読んでも、止めた理由が欠けないようにする
          log.keep(found.stop === null ? { merge } : { merge, stop: found.stop });
        },
        e2eTurn: context.e2eTurn,
        locks: context.locks,
        by: context.by,
        sandbox: {
          session: context.sandbox,
          mode: context.config.modes.sandbox,
          settings: context.config.sandbox,
        },
        stop: () => {
          seen = context.stopGuard("merge");
          return seen === null ? null : formatStopReason(seen);
        },
        confirmedStop: () => {
          seen = confirmedStopOf(context.stopGuard("merge"));
          return seen === null ? null : formatStopReason(seen);
        },
        halted: () => {
          found.stop = seen;
        },
      });
    } catch (error) {
      unwritable = logWriteErrorOf(error);
      if (unwritable === null) throw error;
    }
  }
  if (unwritable !== null) {
    leaveToHuman(unwritable);
  } else if (merge !== null) {
    log.keep({ merge });
    if (merge.status === "base_failed" || merge.status === "unknown") exitCode = 1;
    // PR は人に回した（merge.ts）。実行は PR を作ったまま、止めたことを結末と一緒に残す
    if (found.stop !== null) exitCode = STOP_EXIT_CODE;
    if (merge.mergeCommit !== null) {
      await closeMergedIssue(
        forge,
        output,
        {
          issue: summary.issue.number,
          runId: summary.runId,
          pullRequest,
          baseBranch: summary.base.branch,
          mergeCommit: merge.mergeCommit,
        },
        context.timing,
      );
    }
  } else if (approval.autoMerge) {
    output.stdout(
      context.local
        ? `お試しモードなので、自動マージしません。中身を確かめてから git merge ${branch} で取り込んでください\n`
        : "--no-merge なので、自動マージしません\n",
    );
  }
  context.finish("pr_created", null, found.stop === null ? {} : { stop: found.stop });
  if (log.problem !== null && exitCode === 0) exitCode = 1;
  output.stdout(`実行記録: ${runDir}\n`);
  return exitCode;
}

/**
 * 自動マージした Issue が開いたままなら、コメントして閉じる。既定のブランチ以外へのマージでは GitHub と GitLab が
 * PR の `Closes` で閉じないので、閉じないと次の実行が取り込み直す（マージ済みの PR は開いていないので
 * 飛ばされない。decisions.md「M2 #62」）。既定のブランチへのマージでは、置き場所が `Closes` で閉じるのを
 * Issue の状態で待つ（GitLab は後で閉じる）。閉じたら何もしない。待つ上限を過ぎても開いていれば、事実に合わせた
 * 理由で閉じる（decisions.md「M7 #266」）。失敗してもマージは済んでいるので、理由を出して進む
 */
export async function closeMergedIssue(
  forge: Forge,
  output: Output,
  merged: {
    readonly issue: number;
    readonly runId: string;
    readonly pullRequest: string;
    readonly baseBranch: string;
    readonly mergeCommit: string;
  },
  timing: Pick<MergeTiming, "pollMs" | "issueCloseTimeoutMs">,
  clock: Clock = systemClock,
): Promise<void> {
  try {
    let defaultBranch: string | null;
    try {
      defaultBranch = forge.defaultBranch();
    } catch (error) {
      if (!(error instanceof ForgeError)) throw error;
      defaultBranch = null;
    }
    let reason: MergedIssueCloseReason;
    if (defaultBranch === merged.baseBranch) {
      const started = clock.now();
      let waiting = false;
      for (;;) {
        if (forge.issueState(merged.issue) !== "OPEN") return;
        const waitedMs = clock.now() - started;
        if (waitedMs >= timing.issueCloseTimeoutMs) {
          reason = { kind: "not_closed", waitedMs };
          break;
        }
        if (!waiting) {
          output.stdout(
            `Issue #${merged.issue} が PR の Closes で閉じられるのを待ちます（上限 ${Math.ceil(timing.issueCloseTimeoutMs / 1000)} 秒）\n`,
          );
          waiting = true;
        }
        await clock.sleep(timing.pollMs);
      }
    } else {
      if (forge.issueState(merged.issue) !== "OPEN") return;
      reason = defaultBranch === null ? { kind: "unknown_default" } : { kind: "not_default" };
    }
    forge.comment(merged.issue, formatMergedIssueComment({ ...merged, reason }));
    forge.closeIssue(merged.issue);
    output.stdout(
      `Issue #${merged.issue} を閉じました（${formatMergedIssueCloseReason(reason)}）\n`,
    );
  } catch (error) {
    output.stderr(
      `okloom: マージした Issue #${merged.issue} を閉じられませんでした。人が閉じてください: ${messageOf(logWriteErrorOf(error) ?? error)}\n`,
    );
  }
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
    local?: boolean;
    assignee?: string;
    help?: boolean;
  };
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        project: { type: "string" },
        base: { type: "string" },
        repo: { type: "string" },
        assignee: { type: "string" },
        "no-merge": { type: "boolean" },
        local: { type: "boolean" },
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
  if (values.assignee !== undefined && values.local === true) {
    output.stderr(
      "okloom run: --assignee はお試しモード（--local）では使えません（手元のファイルの Issue には担当者がありません）\n",
    );
    return 1;
  }
  if (values.assignee !== undefined && values.assignee.trim() === "") {
    output.stderr("okloom run: --assignee に担当者（ログイン名か @me）を指定してください\n");
    return 1;
  }
  try {
    return await execute(
      {
        project: values.project,
        base: values.base,
        repo: values.repo,
        merge: values["no-merge"] !== true,
        local: values.local === true,
        assignee: values.assignee?.trim(),
      },
      output,
      env,
      cwd,
    );
  } catch (error) {
    if (isRunnerError(error)) {
      output.stderr(`okloom run: ${error.message}\n`);
      return 1;
    }
    throw error;
  }
}

export const RETRY_HELP = `使い方: okloom retry <実行 ID> [オプション]

実行記録（git の共通ディレクトリの下の okloom/runs/<実行 ID>/run.json）の Issue を、ベースブランチの
最新からやり直す。新しい実行 ID・worktree・ブランチで、okloom run と同じ流れ（検証・PR・自動マージ）を通る。
Issue に設定のラベルがすべて付いていて、Okloom の PR が開いていないこと。${LABEL_NEEDS_HUMAN} と
${LABEL_QUARANTINED} は外してから取り込む。書き手の権限と見出しは okloom run と同じく確かめる。

終了コード: okloom run と同じ

オプション:
  --clean          前の実行の worktree と手元のブランチを消してからやり直す（既定: 残す。
                   コミットされていない変更があれば消さずに止まる）
  --force          前の実行が実行中（running）のまま、または Issue に ${LABEL_IN_PROGRESS} が付いていても
                   やり直す。ほかの okloom run が動いていないことを確かめてから使う。--clean と一緒なら、
                   コミットされていない変更があっても worktree を消す
  --base <branch>  ベースブランチ（既定: 前の実行のベースブランチ）
  --repo <o/r>     Issue を読むリポジトリ（既定: gh がいまのリポジトリから決める）
  --no-merge       PR を作るところで止め、自動マージしない
  --local          お試しモードの実行をやり直す（okloom run --local）
  -h, --help       この説明を表示する

環境変数は okloom run と同じ（okloom run --help）。
`;

/** `okloom retry` の入口。終了コードを返す */
export async function retryCommand(
  args: readonly string[],
  output: Output,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): Promise<number> {
  let values: {
    clean?: boolean;
    force?: boolean;
    base?: string;
    repo?: string;
    "no-merge"?: boolean;
    local?: boolean;
    help?: boolean;
  };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: [...args],
      options: {
        clean: { type: "boolean" },
        force: { type: "boolean" },
        base: { type: "string" },
        repo: { type: "string" },
        "no-merge": { type: "boolean" },
        local: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: true,
    }));
  } catch (error) {
    output.stderr(
      `okloom retry: ${error instanceof Error ? error.message : String(error)}\n\n${RETRY_HELP}`,
    );
    return 1;
  }
  if (values.help === true) {
    output.stdout(RETRY_HELP);
    return 0;
  }
  const [runId, ...extra] = positionals;
  if (runId === undefined || extra.length > 0) {
    output.stderr(`okloom retry: 実行 ID を 1 つ指定してください\n\n${RETRY_HELP}`);
    return 1;
  }
  const force = values.force === true;
  try {
    const repoRoot = git(["rev-parse", "--show-toplevel"], cwd);
    const { runs, skipped } = readRunRecords(runsDirOf(repoRoot), [runId]);
    const previous = runs[0]?.run;
    if (previous === undefined) {
      throw new RunError(
        `実行記録 ${runId} を読めません: ${skipped[0]?.reason ?? "見つかりません"}`,
      );
    }
    if (previous.status === "running" && !force) {
      throw new RunError(
        `実行 ${runId} は実行中（running）と記録されています。その okloom run が止まっていることを確かめてから、--force を付けてやり直してください`,
      );
    }
    if (values.clean === true) {
      const cleaned = await cleanRun(repoRoot, previous, { branches: true, force, dryRun: false });
      for (const item of cleaned.processes) output.stdout(`前の実行の ${item}\n`);
      for (const item of cleaned.removed) output.stdout(`前の実行の ${item} を消しました\n`);
      if (cleaned.failed.length > 0) {
        throw new RunError(`前の実行を片付けられません: ${cleaned.failed.join(" / ")}`);
      }
    }
    return await execute(
      {
        project: previous.projectDir,
        base: values.base ?? previous.base.branch,
        repo: values.repo,
        merge: values["no-merge"] !== true,
        local: values.local === true,
        retry: { runId, issueNumber: previous.issue.number, force },
      },
      output,
      env,
      repoRoot,
    );
  } catch (error) {
    if (isRunnerError(error)) {
      output.stderr(`okloom retry: ${error.message}\n`);
      return 1;
    }
    throw error;
  }
}
