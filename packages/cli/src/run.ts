/**
 * `okloom run`：ラベルの付いた Issue を 1 件取り込み、作業役に実装させ、検証に合格したら PR を作る。
 *
 * 1. リモートのベースブランチを fetch し、ベースのコミットを確定する。設定はそのコミットから読む
 * 2. 設定のラベルがすべて付いた、開いている Issue を番号の小さい順に見る。取り込み中・人に回した
 *    印の付いたものと、Okloom の PR が開いているものは飛ばす。見出しの足りない Issue は、理由を
 *    コメントして人に回す
 * 3. 取り込み中の印を付け、ベースのコミットから新しいブランチと worktree を作る
 * 4. 作業役を `claude -p` で起動し、終わるまで待つ。作業役はコミットまで行う
 * 5. 検証ゲート ①②（gate.ts）、合格なら ③ 評価役（evaluator.ts）で判定する
 * 6. 不合格なら、落ちた理由を渡して同じ worktree で作業役を新しく起動し直す（4 に戻る）。
 *    不合格が設定の maxFailures 回に達したか、作業役には直せない理由で止まったら、各回の理由を
 *    Issue にコメントして人に回す
 * 7. 合格したら、判定したコミットを push して PR を作り、取り込み中の印を外す
 */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { type ClaudeRun, runClaude } from "./claude.ts";
import type { Output } from "./cli.ts";
import { ConfigError, type OkloomConfig, readConfigAtRef } from "./config.ts";
import { type EvaluationResult, evaluate, formatEvaluationFeedback } from "./evaluator.ts";
import {
  formatGateFeedback,
  type GateFailureKind,
  type GateResult,
  runGate,
  STAGE_LABELS,
} from "./gate.ts";
import { GitHub, GitHubError, type Issue, LABEL_IN_PROGRESS, LABEL_NEEDS_HUMAN } from "./github.ts";
import {
  buildWorkerPrompt,
  type IssueSections,
  type PreviousFailure,
  parseIssueBody,
} from "./issue.ts";
import {
  type AttemptRecord,
  formatHandOffComment,
  formatPullRequestBody,
  pullRequestTitle,
} from "./report.ts";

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
不合格なら理由を渡して直させ、設定の maxFailures 回（既定 3）不合格なら Issue を人に回す。

終了コード: 0 = PR を作った、または取り込む Issue がない。1 = 人に回した、または失敗した

オプション:
  --project <dir>  リポジトリのルートからのプロジェクトのディレクトリ（既定: いまのディレクトリ）
  --base <branch>  ベースブランチ（既定: ${REMOTE} の既定のブランチ）
  --repo <o/r>     Issue を読むリポジトリ（既定: gh がいまのリポジトリから決める）
  -h, --help       この説明を表示する

環境変数:
  OKLOOM_HOME      worktree と実行記録の置き場所（既定: ~/.okloom）
  OKLOOM_CLAUDE    起動する claude のパス（既定: claude）
  OKLOOM_GH        起動する gh のパス（既定: gh）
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
 * Okloom の状態の置き場所。リポジトリのルートの絶対パスごとに分ける。
 * Stop hook の記録（M1 #26）は別の場所（git の共通ディレクトリの下の okloom/runs/<実行 ID>/）にある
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
};

/** 実行全体の記録（runs/<実行 ID>/run.json） */
type RunSummary = {
  readonly version: 2;
  readonly runId: string;
  readonly startedAt: string;
  finishedAt: string | null;
  readonly repoRoot: string;
  readonly projectDir: string;
  readonly base: { readonly branch: string; readonly commit: string };
  readonly issue: { readonly number: number; readonly title: string; readonly url: string };
  readonly branch: string;
  readonly worktree: string;
  readonly maxFailures: number;
  /**
   * running：実行中、pr_created：合格して PR を作った、needs_human：検証に合格せず（または PR を
   * 作れず）人に回した、worker_failed：作業役が終わらなかった（人に回したか、取り込む前に戻した）
   */
  status: "running" | "pr_created" | "needs_human" | "worker_failed";
  /** 試行（作業役 → ①② → ③）ごとの記録。作業役・ゲート・評価役の記録は worker-<n>.json・gate-<n>/・evaluator-<n>/ */
  readonly attempts: AttemptRecord[];
  /** 終わったときの、ベースからのコミット（古い順） */
  commits: string[];
  pullRequest: string | null;
};

function writeSummary(dir: string, summary: RunSummary): void {
  writeFileSync(join(dir, "run.json"), `${JSON.stringify(summary, null, 2)}\n`);
}

type Picked = { readonly issue: Issue; readonly sections: IssueSections };

/** Issue を選んで取り込み中の印を付ける。見出しの足りない Issue は人に回す */
function pickIssue(github: GitHub, config: OkloomConfig, output: Output): Picked | undefined {
  const issues = github.listOpenIssues(config.issueLabels);
  const heads = issues.length === 0 ? [] : github.listOpenPullRequestHeads();
  const candidates = issues.filter((issue) => isPickable(issue, heads));
  if (candidates.length === 0) {
    return undefined;
  }
  github.ensureLabels();
  for (const issue of candidates) {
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
    return { issue, sections: parsed.sections };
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
  const { issue, sections } = picked;

  const runId = newRunId();
  const stateDir = repoStateDir(env, repoRoot);
  const runDir = join(stateDir, "runs", runId);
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

  const summary: RunSummary = {
    version: 2,
    runId,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    repoRoot,
    projectDir,
    base: { branch: baseBranch, commit: baseCommit },
    issue: { number: issue.number, title: issue.title, url: issue.url },
    branch,
    worktree,
    maxFailures: config.maxFailures,
    status: "running",
    attempts: [],
    commits: [],
    pullRequest: null,
  };
  writeSummary(runDir, summary);

  const finish = (status: RunSummary["status"]): void => {
    const log = git(["rev-list", "--reverse", `${baseCommit}..HEAD`], worktree);
    summary.commits = log === "" ? [] : log.split("\n");
    summary.status = status;
    summary.finishedAt = new Date().toISOString();
    writeSummary(runDir, summary);
  };
  const handOff = (headline: string, status: RunSummary["status"], pushed = false): number => {
    finish(status);
    github.comment(
      issue.number,
      formatHandOffComment({ runId, branch, attempts: summary.attempts, headline, pushed }),
    );
    github.editLabels(issue.number, { add: [LABEL_NEEDS_HUMAN], remove: [LABEL_IN_PROGRESS] });
    output.stderr(`${headline}\nIssue #${issue.number} を人に回しました。実行記録: ${runDir}\n`);
    return 1;
  };

  const workDir = projectDir === "." ? worktree : join(worktree, projectDir);
  const failures: PreviousFailure[] = [];
  for (let attempt = 1; ; attempt++) {
    output.stdout(`${attempt} 回目：作業役を起動します\n`);
    const recordName = `worker-${attempt}.json`;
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
      }),
      timeoutMs: WORKER_TIMEOUT_MS,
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
    const headCommit = git(["rev-parse", "HEAD"], worktree);
    const worker: AttemptRecord["worker"] = {
      record: recordName,
      outcome: result.ok ? "ok" : result.kind,
      reason: result.ok ? null : result.reason,
      costUsd: result.output?.costUsd ?? null,
      sessionId: result.output?.sessionId ?? null,
    };

    if (!result.ok) {
      summary.attempts.push({
        attempt,
        worker,
        headCommit,
        gate: null,
        evaluator: null,
        outcome: "worker_failed",
        feedback: `作業役が終わりませんでした（${result.kind}）: ${result.reason}`,
      });
      output.stderr(`okloom: 作業役が失敗しました: ${result.reason}\n`);
      if (attempt === 1 && isEnvironmentFailure(result)) {
        // 作業は始まっていない。worktree とブランチを片付け、Issue を取り込む前に戻す
        finish("worker_failed");
        git(["worktree", "remove", "--force", worktree], repoRoot);
        git(["branch", "-D", branch], repoRoot);
        github.editLabels(issue.number, { remove: [LABEL_IN_PROGRESS] });
        output.stderr(`Issue #${issue.number} を取り込む前に戻しました\n`);
        return 1;
      }
      return handOff(`Okloom の作業役が ${attempt} 回目で終わりませんでした。`, "worker_failed");
    }

    // ①② 検証ゲート
    const gateDir = `gate-${attempt}`;
    const gate = await runGate({
      worktreeDir: worktree,
      baseRef: baseCommit,
      projectDir,
      outDir: join(runDir, gateDir),
      env,
    });
    const gateSummary: AttemptRecord["gate"] = {
      dir: gateDir,
      ok: gate.ok,
      stage: gate.failure?.stage ?? null,
      kind: gate.failure?.kind ?? null,
      reason: gate.failure?.reason ?? null,
    };
    if (!gate.ok) {
      const fixable = !GATE_UNFIXABLE.has(gate.failure.kind);
      const feedback = formatGateFeedback(gate);
      summary.attempts.push({
        attempt,
        worker,
        headCommit,
        gate: gateSummary,
        evaluator: null,
        outcome: fixable ? "gate_failed" : "blocked",
        feedback,
      });
      output.stdout(
        `${attempt} 回目：検証ゲートの「${STAGE_LABELS[gate.failure.stage]}」で不合格（${gate.failure.kind}）\n`,
      );
      if (!fixable) {
        return handOff(
          `検証ゲートが、作業役には直せない理由（${gate.failure.kind}）で止まりました。`,
          "needs_human",
        );
      }
      failures.push({ attempt, stage: "gate", feedback });
    } else {
      // ③ 評価役
      const evaluatorDir = `evaluator-${attempt}`;
      const evaluation = await evaluate({
        issue,
        sections,
        worktreeDir: worktree,
        baseRef: baseCommit,
        projectDir,
        gate,
        outDir: join(runDir, evaluatorDir),
        env,
      });
      const evaluatorSummary: AttemptRecord["evaluator"] = {
        dir: evaluatorDir,
        status: evaluation.status,
        reason: evaluation.reason,
        costUsd: evaluation.costUsd,
      };
      if (evaluation.passed) {
        summary.attempts.push({
          attempt,
          worker,
          headCommit,
          gate: gateSummary,
          evaluator: evaluatorSummary,
          outcome: "passed",
          feedback: null,
        });
        output.stdout(`${attempt} 回目：検証ゲートと評価役に合格しました\n`);
        return await openPullRequest({
          github,
          output,
          summary,
          runDir,
          headCommit,
          gate,
          evaluation,
          workerSummary: result.output.result,
          finish,
          handOff,
        });
      }
      const fixable = evaluation.status === "fail";
      const feedback = formatEvaluationFeedback(evaluation);
      summary.attempts.push({
        attempt,
        worker,
        headCommit,
        gate: gateSummary,
        evaluator: evaluatorSummary,
        outcome: fixable ? "evaluator_failed" : "blocked",
        feedback,
      });
      output.stdout(`${attempt} 回目：評価役の判定で不合格（${evaluation.status}）\n`);
      if (!fixable) {
        return handOff(
          `評価役が、作業役には直せない理由（${evaluation.status}）で判定できませんでした。`,
          "needs_human",
        );
      }
      failures.push({ attempt, stage: "evaluator", feedback });
    }
    writeSummary(runDir, summary);

    if (failures.length >= config.maxFailures) {
      return handOff(
        `Okloom は作業役に ${failures.length} 回直させましたが、検証に合格しませんでした（上限 ${config.maxFailures} 回）。`,
        "needs_human",
      );
    }
  }
}

type PullRequestContext = {
  readonly github: GitHub;
  readonly output: Output;
  readonly summary: RunSummary;
  readonly runDir: string;
  readonly headCommit: string;
  readonly gate: GateResult;
  readonly evaluation: EvaluationResult;
  readonly workerSummary: string;
  readonly finish: (status: RunSummary["status"]) => void;
  readonly handOff: (headline: string, status: RunSummary["status"], pushed?: boolean) => number;
};

/** 合格したコミットを push して PR を作り、取り込み中の印を外す */
async function openPullRequest(context: PullRequestContext): Promise<number> {
  const { github, output, summary, runDir, headCommit } = context;
  const { worktree, branch } = summary;
  const range = `${summary.base.commit}..${headCommit}`;
  const commits = git(["log", "--reverse", "--format=%H %s", range], worktree);
  const changed = git(["diff", "--name-only", summary.base.commit, headCommit], worktree);
  const body = formatPullRequestBody({
    runId: summary.runId,
    issue: summary.issue,
    attempts: summary.attempts,
    gate: context.gate,
    evaluation: context.evaluation,
    workerSummary: context.workerSummary,
    commits: commits === "" ? [] : commits.split("\n"),
    changedFiles: changed === "" ? [] : changed.split("\n"),
  });
  writeFileSync(join(runDir, PR_BODY_FILE), body);

  let pushed = false;
  try {
    // 判定したコミットそのものを push する（worktree の HEAD がその後に動いていても載せない）
    git(["push", "--quiet", REMOTE, `${headCommit}:refs/heads/${branch}`], worktree);
    pushed = true;
    summary.pullRequest = github.createPullRequest({
      base: summary.base.branch,
      head: branch,
      title: pullRequestTitle(summary.issue),
      body,
    });
  } catch (error) {
    if (!(error instanceof RunError || error instanceof GitHubError)) throw error;
    return context.handOff(
      `検証には合格しましたが、${pushed ? "PR を作れませんでした" : "ブランチを push できませんでした"}: ${error.message}`,
      "needs_human",
      pushed,
    );
  }
  context.finish("pr_created");
  github.editLabels(summary.issue.number, { remove: [LABEL_IN_PROGRESS] });
  output.stdout(`PR を作りました: ${summary.pullRequest}\n実行記録: ${runDir}\n`);
  return 0;
}

/** `okloom run` の入口。終了コードを返す */
export async function runCommand(
  args: readonly string[],
  output: Output,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): Promise<number> {
  let values: { project?: string; base?: string; repo?: string; help?: boolean };
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        project: { type: "string" },
        base: { type: "string" },
        repo: { type: "string" },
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
      { project: values.project, base: values.base, repo: values.repo },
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
