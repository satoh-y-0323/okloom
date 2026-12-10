/**
 * `okloom run`：ラベルの付いた Issue を 1 件取り込み、worktree を作って作業役を起動する。
 *
 * 1. リモートのベースブランチを fetch し、ベースのコミットを確定する。設定はそのコミットから読む
 * 2. 設定のラベルがすべて付いた、開いている Issue を番号の小さい順に見る。取り込み中・人に回した
 *    印の付いたものは飛ばす。見出しの足りない Issue は、理由をコメントして人に回す
 * 3. 取り込み中の印を付け、ベースのコミットから新しいブランチと worktree を作る
 * 4. 作業役を `claude -p` で起動し、終わるまで待つ。作業役はコミットまで行う
 *
 * 検証ゲートと PR の作成は、この後の段（#23・#25）が行う。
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
import { GitHub, GitHubError, type Issue, LABEL_IN_PROGRESS, LABEL_NEEDS_HUMAN } from "./github.ts";
import { buildWorkerPrompt, type IssueSections, parseIssueBody } from "./issue.ts";

/** 作業役のエージェント定義（プラグイン okloom の agents/worker.md） */
export const WORKER_AGENT = "okloom:worker";
/**
 * 確認なしで使わせるツール。ファイルの編集は権限モード acceptEdits で作業ディレクトリの中だけを
 * 通し、外への編集は確認が要る（`-p` では断られる）ので、ここには入れない
 */
export const WORKER_ALLOWED_TOOLS: readonly string[] = ["Bash", "WebFetch", "WebSearch"];
export const WORKER_TIMEOUT_MS = 60 * 60 * 1000;
const REMOTE = "origin";

export const RUN_HELP = `使い方: okloom run [オプション]

設定（.okloom/config.json）のラベルがすべて付いた Issue を 1 件取り込み、worktree を作って
作業役を起動する。作業役はコミットまで行う。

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

/** 取り込める Issue か。取り込み中・人に回した印があれば飛ばす */
export function isPickable(issue: Issue): boolean {
  return !issue.labels.includes(LABEL_IN_PROGRESS) && !issue.labels.includes(LABEL_NEEDS_HUMAN);
}

export function missingHeadingsComment(missing: readonly string[]): string {
  return `Okloom はこの Issue を取り込みませんでした。本文に次の見出しがないか、中身が空です: ${missing.join("、")}

ゴール・理由・完了条件をそれぞれ見出し（例: \`## ゴール\`）の下に書いてから、\`${LABEL_NEEDS_HUMAN}\` ラベルを外してください。次の \`okloom run\` で取り込みます。`;
}

export function workerFailedComment(runId: string, reason: string): string {
  return `Okloom の作業役が終わりませんでした（実行 ID \`${runId}\`）。

${reason}

確かめてから \`${LABEL_NEEDS_HUMAN}\` ラベルを外すと、次の \`okloom run\` でもう一度取り込みます。`;
}

type RunOptions = {
  readonly project: string | undefined;
  readonly base: string | undefined;
  readonly repo: string | undefined;
};

/** 実行全体の記録（runs/<実行 ID>/run.json） */
type RunSummary = {
  readonly version: 1;
  readonly runId: string;
  readonly startedAt: string;
  finishedAt: string | null;
  readonly repoRoot: string;
  readonly projectDir: string;
  readonly base: { readonly branch: string; readonly commit: string };
  readonly issue: { readonly number: number; readonly title: string; readonly url: string };
  readonly branch: string;
  readonly worktree: string;
  status: "running" | "committed" | "no_commit" | "worker_failed";
  worker: {
    readonly record: string;
    readonly outcome: string;
    readonly reason: string | null;
    readonly costUsd: number | null;
    readonly sessionId: string | null;
  } | null;
  commits: string[];
  clean: boolean | null;
};

function writeSummary(dir: string, summary: RunSummary): void {
  writeFileSync(join(dir, "run.json"), `${JSON.stringify(summary, null, 2)}\n`);
}

type Picked = { readonly issue: Issue; readonly sections: IssueSections };

/** Issue を選んで取り込み中の印を付ける。見出しの足りない Issue は人に回す */
function pickIssue(github: GitHub, config: OkloomConfig, output: Output): Picked | undefined {
  const candidates = github.listOpenIssues(config.issueLabels).filter(isPickable);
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
  const branch = `okloom/issue-${issue.number}-${runId}`;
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
    version: 1,
    runId,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    repoRoot,
    projectDir,
    base: { branch: baseBranch, commit: baseCommit },
    issue: { number: issue.number, title: issue.title, url: issue.url },
    branch,
    worktree,
    status: "running",
    worker: null,
    commits: [],
    clean: null,
  };
  writeSummary(runDir, summary);

  const workDir = projectDir === "." ? worktree : join(worktree, projectDir);
  const recordName = "worker-1.json";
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

  const log = git(["rev-list", "--reverse", `${baseCommit}..HEAD`], worktree);
  summary.commits = log === "" ? [] : log.split("\n");
  summary.clean = git(["status", "--porcelain"], worktree) === "";
  summary.worker = {
    record: recordName,
    outcome: result.ok ? "ok" : result.kind,
    reason: result.ok ? null : result.reason,
    costUsd: result.ok ? result.output.costUsd : (result.output?.costUsd ?? null),
    sessionId: result.ok ? result.output.sessionId : (result.output?.sessionId ?? null),
  };
  summary.finishedAt = new Date().toISOString();

  if (!result.ok) {
    summary.status = "worker_failed";
    writeSummary(runDir, summary);
    output.stderr(`okloom: 作業役が失敗しました: ${result.reason}\n`);
    if (isEnvironmentFailure(result)) {
      // 作業は始まっていない。worktree とブランチを片付け、Issue を取り込む前に戻す
      git(["worktree", "remove", "--force", worktree], repoRoot);
      git(["branch", "-D", branch], repoRoot);
      github.editLabels(issue.number, { remove: [LABEL_IN_PROGRESS] });
      output.stderr(`Issue #${issue.number} を取り込む前に戻しました\n`);
    } else {
      github.comment(issue.number, workerFailedComment(runId, result.reason));
      github.editLabels(issue.number, { add: [LABEL_NEEDS_HUMAN], remove: [LABEL_IN_PROGRESS] });
      output.stderr(`Issue #${issue.number} を人に回しました。実行記録: ${runDir}\n`);
    }
    return 1;
  }

  summary.status = summary.commits.length > 0 ? "committed" : "no_commit";
  writeSummary(runDir, summary);
  output.stdout(
    `作業役が終わりました。コミット ${summary.commits.length} 件${summary.clean ? "" : "（コミットしていない変更あり）"}\n実行記録: ${runDir}\n`,
  );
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
