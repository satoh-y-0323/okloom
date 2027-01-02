/**
 * `okloom security <GHSA ID> --fix --task <ファイル>`：セキュリティアドバイザリーの事案を、作業役に一時的な非公開フォークの
 * 中で直させ、検証ゲートと評価役を通した変更を、フォークの中の PR として人に渡す（docs/decisions.md「M6 #218」、
 * docs/architecture.md の 13 章）。
 *
 * - 人がこのコマンドで明示して起動したときだけ動く。`okloom run` の無人の取り込みと、作業役・評価役の中からは動かない
 * - 作業役と評価役に渡すのは、人が手元のファイル（`--task`）に書いた欄（ゴール・理由・完了条件と、
 *   書いてあれば前提・参考）だけ。報告者の文（アドバイザリーの
 *   題名と本文）は渡さない。外の人（攻撃者を含む）の指示が混ざっているおそれがあり、作業役は書き換えもコマンドもできるから
 * - push 先は、アドバイザリーの一時的な非公開フォークだけ。フォークがなければ止めて、作り方を示す（Okloom はフォークを
 *   作らない）。公開のリポジトリ（origin）には push・PR・コメントをしない。GitHub に書く操作は、フォークへの push と
 *   フォークの中に PR を作る gh api の 2 つだけ（github.ts の allowPullRequestCreate）
 * - 作業役のコミットは push の前に 1 つにまとめ、決まった文（FIX_COMMIT_MESSAGE）に置き換える。ブランチ名・PR の題名と
 *   本文も決まった形で、事案の中身（GHSA ID を含む）を入れない。push の前に findLeaks で確かめ、混ざっていれば止める
 * - 作業役・検証ゲート・評価役は封じた環境（sealedEnv）で動かす。gh のログインを外し、git の認証情報と SSH を効かなくし、
 *   すべての remote の push 先を使えない URL にする。作業役には Web の道具（WebFetch・WebSearch）を使わせない
 * - 作業役に再現テストを先に作らせ（M6 #200 の形）、検証ゲートと評価役を通す。自動ではマージしない（フォークの PR の
 *   マージは、人がアドバイザリーの画面からする）
 * - 実行記録・トレース・hook の記録・ゲートの結果は、下書きと同じ手元の置き場所
 *   （`<git の共通ディレクトリ>/okloom/security/<GHSA ID>/<実行 ID>/`）に書く。okloom/runs には混ぜない
 * - 終わったら worktree と手元のブランチを片付ける。人に回したとき・失敗したときは、調べられるように残す
 */

import { readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { Budget } from "./budget.ts";
import type { Output } from "./cli.ts";
import { assertReadyToPush } from "./commit-view.ts";
import { ConfigError, type OkloomConfig, readConfigAtRef } from "./config.ts";
import { GitHub, GitHubError, type RepositoryInfo } from "./github.ts";
import type { HiddenChanges } from "./hidden-changes.ts";
import { hiddenInIncoming } from "./hidden-characters.ts";
import { withoutCredentials } from "./investigation.ts";
import { type IssueSections, parseIssueBody } from "./issue.ts";
import { passOutgoing } from "./outgoing.ts";
import { mkdirPrivate } from "./private-dir.ts";
import { inspectRepository } from "./readiness.ts";
import { withRealPath } from "./real-path.ts";
import { RUN_RECORD_VERSION } from "./records.ts";
import { findingsCountLine, type ReviewFindingsRecord } from "./review-findings.ts";
import {
  attemptLoop,
  environmentFailureReason,
  finishOf,
  judgePassed,
  newRunId,
  type PassedResult,
  RunLog,
  repoStateDir,
} from "./run.ts";
import { writeInside } from "./safe-write.ts";
import {
  ACCEPTED_STATES,
  type Advisory,
  findLeaks,
  GHSA_ID_PATTERN,
  leakFragments,
  parseAdvisory,
  SECURITY_ID_ENV,
  securityDirOf,
  startedInsideRunner,
} from "./security.ts";
import { securityForgeRefusal } from "./security-forge.ts";
import { stackNotesAtRef } from "./stack-pack.ts";
import { chooseStrategy } from "./strategy.ts";
import { guardWorktree, runGit } from "./worktree-guard.ts";
import { removeWorktree } from "./worktree-removal.ts";

/** 作業役と評価役に渡す Issue の題名。人のファイルからも報告からも取らない、決まった文 */
export const FIX_TASK_TITLE = "セキュリティの修正";
/** フォークの PR の題名 */
export const FIX_PR_TITLE = "セキュリティの修正";
/** push する 1 つのコミットのメッセージ。マージすると公開のリポジトリに入るので、事案の中身を書かない */
export const FIX_COMMIT_MESSAGE = "セキュリティの修正";
/** 手元に写す、人が書いたゴールと完了条件のファイル */
export const FIX_TASK_FILE = "task.md";
/** gh のログインを外すための、空の設定のディレクトリ（実行の置き場所の中） */
export const EMPTY_GH_CONFIG_DIR = "gh-config-empty";
/** 封じた環境で、すべての remote の push 先にする URL。git に対応する送り方がないので、push は必ず失敗する */
export const NO_PUSH_URL = "okloom-no-push://blocked";
/** 封じた環境で SSH の代わりに起動させるコマンド。存在しないので、SSH での push・fetch は失敗する */
export const NO_SSH_COMMAND = "okloom-security-no-ssh";
/** 封じた環境から取り除く、GitHub のトークンの環境変数（名前の大文字小文字は区別しない） */
export const GITHUB_TOKEN_ENVS: readonly string[] = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
];

/** 作業役のブランチの名前。手元とフォークで同じ。GHSA ID も入れない */
export function fixBranchName(runId: string): string {
  return `okloom/security-fix-${runId}`;
}

/**
 * フォークの PR の本文。決まった文と、検証の段の合否だけで、事案の中身・再現テストのファイル名・評価役の理由は書かない
 * （詳しい結果は手元の置き場所にある）
 */
export function renderFixPullRequestBody(input: {
  readonly runId: string;
  readonly methods: readonly string[];
  readonly reproductionConfirmed: boolean;
  readonly evaluator: "pass" | "off";
  /**
   * 見えない文字の確かめの結果（#481）。場所とファイルの名前は書かない。作業役のコミットのメッセージは push しないので、
   * そこにあるだけなら知らせない
   */
  readonly hidden: Pick<HiddenChanges, "findings" | "skipped"> | undefined;
  /** 合格の後の指摘（#487）。件数だけを書き、中身と聞けなかった理由は書かない */
  readonly reviewFindings?: ReviewFindingsRecord | undefined;
}): string {
  return [
    "Okloom の作業役が、この一時的な非公開フォークの中で直した変更です。",
    "",
    "## 検証",
    "",
    `- 検証の段：${input.methods.length === 0 ? "（なし）" : input.methods.join("、")}`,
    `- 再現テスト：${input.reproductionConfirmed ? "直す前のコードで落ち、直した後で通ることを確かめた" : "確かめていない"}`,
    `- 評価役：${input.evaluator === "pass" ? "合格" : "off（起動していない）"}`,
    ...(input.reviewFindings === undefined ? [] : [`- ${findingsCountLine(input.reviewFindings)}`]),
    `- 実行 ID：${input.runId}`,
    ...((input.hidden?.findings.length ?? 0) > 0
      ? [
          "- 見えない文字：**あり**。差分に、画面に表示されない文字の並びか、文字の向きを変える文字が足されています。場所は手元の `run.json` の `hiddenCharacters` にあります。マージの前に確かめてください",
        ]
      : []),
    ...((input.hidden?.skipped.length ?? 0) > 0
      ? [
          `- 見えない文字があるかを、すべては確かめられなかったファイル：${input.hidden?.skipped.length} 件。名前は手元の \`run.json\` の \`hiddenCharacters\` にあります`,
        ]
      : []),
    "",
    "詳しい記録（ゲートの出力・評価役の判定・トレース）は、`okloom security` を動かした手元の置き場所にあります。",
    "",
    "## マージの前に",
    "",
    "- Okloom はこの PR をマージしません。差分を読み、アドバイザリーの画面からマージしてください",
    "- 非公開フォークでは GitHub Actions が動きません。手元のチェックと E2E の結果で判断してください",
    "",
  ].join("\n");
}

/**
 * 作業役・検証ゲート・評価役に渡す、封じた環境（decisions.md「M6 #218」）。公開のリポジトリへ書く道を、hook の判定の
 * 前に環境で塞ぐ：GitHub のトークンを除き gh の設定を空のディレクトリにする（gh はログインしていない）、git の認証情報の
 * 助け（credential.helper）を空にして端末で聞かせない、SSH を起動できないコマンドにする、すべての remote の push 先を
 * 使えない URL にする。git の設定は GIT_CONFIG_COUNT の形で足し、元からある分は残す
 */
export function sealedEnv(
  env: NodeJS.ProcessEnv,
  options: { readonly remotes: readonly string[]; readonly ghConfigDir: string },
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (GITHUB_TOKEN_ENVS.includes(key.toUpperCase())) continue;
    result[key] = value;
  }
  const entries: Array<readonly [string, string]> = [
    ["credential.helper", ""],
    ...options.remotes.map((name) => [`remote.${name}.pushurl`, NO_PUSH_URL] as const),
  ];
  const existing = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10);
  const start = Number.isInteger(existing) && existing > 0 ? existing : 0;
  entries.forEach(([key, value], index) => {
    result[`GIT_CONFIG_KEY_${start + index}`] = key;
    result[`GIT_CONFIG_VALUE_${start + index}`] = value;
  });
  result.GIT_CONFIG_COUNT = String(start + entries.length);
  result.GIT_TERMINAL_PROMPT = "0";
  result.GIT_SSH_COMMAND = NO_SSH_COMMAND;
  result.GH_CONFIG_DIR = options.ghConfigDir;
  result.GH_PROMPT_DISABLED = "1";
  return result;
}

/** URL を比べる形にする。scheme・認証情報・末尾の `/` と `.git` を除き、`git@host:o/r` を `host/o/r` にそろえる */
export function normalizeRemoteUrl(url: string): string {
  let text = url.trim().replace(/\\/g, "/");
  const scp = /^[^@/:]+@([^:/]+):(.+)$/.exec(text);
  if (scp !== null) text = `${scp[1]}/${scp[2]}`;
  text = text.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/^[^@/]+@/, "");
  return text
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .toLowerCase();
}

/**
 * push してよい先か。フォークの clone の URL と同じで、手元のどの remote（origin を含む）の URL とも違うときだけ null。
 * 違えば理由
 */
export function pushTargetProblem(input: {
  readonly target: string;
  readonly forkCloneUrl: string;
  readonly remoteUrls: readonly string[];
}): string | null {
  const target = normalizeRemoteUrl(input.target);
  if (target === "" || target !== normalizeRemoteUrl(input.forkCloneUrl)) {
    return "push の先が、アドバイザリーの一時的な非公開フォークではありません";
  }
  if (input.remoteUrls.some((url) => normalizeRemoteUrl(url) === target)) {
    return "push の先が、手元のリポジトリの remote（公開のリポジトリかもしれない）と同じです";
  }
  return null;
}

/** 読んだフォークが、アドバイザリーの非公開フォークで、公開のリポジトリと別で、非公開か。よければ null */
export function forkProblem(input: {
  readonly fork: RepositoryInfo;
  readonly advisoryFork: string;
  readonly origin: string;
}): string | null {
  const name = input.fork.fullName.toLowerCase();
  if (name !== input.advisoryFork.toLowerCase()) {
    return "読んだリポジトリが、アドバイザリーの一時的な非公開フォークと違います";
  }
  if (name === input.origin.toLowerCase()) {
    return "アドバイザリーのフォークが、公開のリポジトリと同じ名前です";
  }
  if (!input.fork.private) return "アドバイザリーのフォークが非公開ではありません";
  return null;
}

/**
 * 人が書いたゴールと完了条件のファイルの置き場所が、作業役のコミットに混ざらないか。リポジトリの作業ツリーの外か、
 * git の共通ディレクトリ（git の管理外）の中ならよい（null）。作業ツリーの中なら理由
 */
export function taskFileProblem(input: {
  readonly taskFile: string;
  readonly repoTop: string;
  readonly commonDir: string;
}): string | null {
  // 渡したパスと実体のパス（macOS の /var → /private/var・リンク・Windows の短い名前）のどの組でも比べる。git は
  // 作業ツリーを実体のパスで返す
  const files = withRealPath(resolve(input.taskFile));
  const inside = (dir: string): boolean =>
    withRealPath(resolve(dir)).some((base) =>
      files.some((file) => {
        const rel = relative(base, file);
        return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
      }),
    );
  if (inside(input.commonDir) || !inside(input.repoTop)) return null;
  return "ゴールと完了条件のファイルが、リポジトリの作業ツリーの中にあります。コミットや push に混ざらないよう、作業ツリーの外か、置き場所（git の共通ディレクトリの下の okloom/security/<GHSA ID>/）に置いてください";
}

/** 公開の場所に出うる決まった文（ブランチ名・コミットのメッセージ・PR の題名と本文）に、事案の中身の断片が混ざったか */
export function deliveryLeaks(
  texts: {
    readonly branch: string;
    readonly commitMessage: string;
    readonly title: string;
    readonly body: string;
  },
  fragments: readonly string[],
): string[] {
  return findLeaks(
    [texts.branch, texts.commitMessage, texts.title, texts.body].join("\n"),
    fragments,
  );
}

function git(args: readonly string[], cwd: string, env?: NodeJS.ProcessEnv): string {
  const result = runGit(args, {
    cwd,
    ...(env === undefined ? {} : { env }),
  });
  if (result.error !== undefined) throw new Error(`git を起動できません: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`git ${args[0] ?? ""} が失敗しました: ${result.stderr.trim()}`);
  }
  return result.stdout.trim();
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export type SecurityFixOptions = {
  readonly ghsaId: string;
  readonly root: string;
  readonly run: boolean;
  readonly taskFile: string;
  readonly repo?: string | undefined;
  readonly env?: NodeJS.ProcessEnv;
};

export async function securityFixCommand(
  options: SecurityFixOptions,
  output: Output,
): Promise<number> {
  const env = options.env ?? process.env;
  const say = (text: string): void => output.stderr(`okloom security --fix: ${text}\n`);
  if (startedInsideRunner(env)) {
    say("作業役・評価役の中からは動かしません。人が手元で起動してください");
    return 1;
  }
  if (!GHSA_ID_PATTERN.test(options.ghsaId)) {
    say(`アドバイザリーの ID は GHSA-xxxx-xxxx-xxxx の形で渡してください: ${options.ghsaId}`);
    return 1;
  }
  const info = inspectRepository(options.root);
  if (!info.ok) {
    say(info.reason);
    return 1;
  }
  // GitLab のプロジェクトでは、設定も読まずに理由を示して止まる（security-forge.ts）
  const refusal = securityForgeRefusal(info.top, env);
  if (refusal !== null) {
    say(refusal);
    return 1;
  }
  let baseDir: string;
  try {
    baseDir = securityDirOf(info.top, options.ghsaId);
  } catch (error) {
    say(messageOf(error));
    return 1;
  }
  const commonDir = git(["rev-parse", "--path-format=absolute", "--git-common-dir"], info.top);
  const taskProblem = taskFileProblem({ taskFile: options.taskFile, repoTop: info.top, commonDir });
  if (taskProblem !== null) {
    say(taskProblem);
    return 1;
  }
  let taskBody: string;
  try {
    taskBody = readFileSync(options.taskFile, "utf8");
  } catch (error) {
    say(`ゴールと完了条件のファイルを読めません: ${messageOf(error)}`);
    return 1;
  }
  const hidden = hiddenInIncoming([{ where: "ゴールと完了条件のファイル", text: taskBody }]);
  if (hidden.length > 0) {
    say(
      `ゴールと完了条件のファイルに、画面に表示されない文字の並びか、文字の向きを変える文字があります。その文字を消してから動かしてください:\n${hidden.map((line) => `- ${line}`).join("\n")}`,
    );
    return 1;
  }
  const parsedTask = parseIssueBody(taskBody);
  if (!parsedTask.ok) {
    say(
      `ゴールと完了条件のファイルに、次の見出しがないか中身が空です: ${parsedTask.missing.join("、")}`,
    );
    return 1;
  }
  const sections: IssueSections = parsedTask.sections;
  if (sections.decide !== "") {
    say("ファイルに「この Issue の中で決めること」が残っています。人が決めてから動かしてください");
    return 1;
  }

  const github = new GitHub({ cwd: info.top, repo: options.repo, env, readOnly: true });
  let advisory: Advisory;
  let fork: RepositoryInfo;
  let origin: string;
  try {
    const parsed = parseAdvisory(github.securityAdvisory(options.ghsaId));
    if (!parsed.ok) {
      say(parsed.reason);
      return 1;
    }
    advisory = parsed.value;
    if (!ACCEPTED_STATES.includes(advisory.state)) {
      say(
        `アドバイザリーの状態が ${advisory.state} なので、直しません（直すのは ${ACCEPTED_STATES.join("・")} のときだけ）`,
      );
      return 1;
    }
    if (advisory.privateFork === null) {
      say(
        [
          "アドバイザリーに一時的な非公開フォークがないので、止めました。Okloom はフォークを作りません。",
          `アドバイザリーの画面${advisory.htmlUrl === null ? "" : `（${advisory.htmlUrl}）`}の「Start a temporary private fork」でフォークを作ってから、もう一度動かしてください。`,
        ].join("\n"),
      );
      return 1;
    }
    fork = github.repositoryInfo(advisory.privateFork.fullName);
    origin = github.nameWithOwner();
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    say(
      `アドバイザリーか非公開フォークを読めません（読めるのはリポジトリの管理者・セキュリティ管理者・協力者だけ）: ${error.message}`,
    );
    return 1;
  }
  const problem = forkProblem({ fork, advisoryFork: advisory.privateFork.fullName, origin });
  if (problem !== null) {
    say(problem);
    return 1;
  }

  // 端末にも事案の中身（題名・本文）は出さない
  output.stdout(
    [
      `アドバイザリー: ${advisory.ghsaId}（状態 ${advisory.state}・重大度 ${advisory.severity ?? "未記入"}）`,
      `非公開フォーク: ${fork.fullName}（既定のブランチ ${fork.defaultBranch}）`,
      `置き場所: ${baseDir}（git の管理外。手元だけ）`,
      "",
    ].join("\n"),
  );
  if (!options.run) {
    output.stdout(
      [
        "--run を付けると:",
        `  1. 非公開フォークの ${fork.defaultBranch} を取ってきて、そこから手元に worktree とブランチ（${fixBranchName("<実行 ID>")}）を作る`,
        "  2. 作業役と評価役に、ファイルに書いた欄（ゴール・理由・完了条件と、書いてあれば前提・参考）だけを渡す（報告者の文は渡さない）。作業役には、再現テストを先に作って直させる。Web の道具は使わせず、gh のログイン・git の認証情報・push 先を効かなくした環境で動かす",
        "  3. 検証ゲート（再現テストの確かめを含む）と評価役を通す。落ちたら作業役にやり直させ、上限で人に回す",
        `  4. 合格したら、コミットを 1 つにまとめて決まった文（${FIX_COMMIT_MESSAGE}）にし、非公開フォークにだけ push して、フォークの中に PR を作る`,
        "  公開のリポジトリには push・PR・コメントをしない。PR はマージしない（人がアドバイザリーの画面からする）",
        "",
        "計画だけを示しました（何も書いていません）。",
        "",
      ].join("\n"),
    );
    return 0;
  }

  const runId = newRunId();
  const runDir = join(baseDir, runId);
  mkdirPrivate(runDir);
  writeInside(runDir, FIX_TASK_FILE, taskBody);
  const branch = fixBranchName(runId);
  const fragments = leakFragments(advisory, taskBody.split(/\r?\n/));
  const remotes = git(["remote"], info.top)
    .split("\n")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  const remoteUrls = remotes.flatMap((name) => {
    try {
      return git(["remote", "get-url", "--all", name], info.top).split("\n");
    } catch {
      return [];
    }
  });
  const pushProblem = pushTargetProblem({
    target: fork.cloneUrl,
    forkCloneUrl: fork.cloneUrl,
    remoteUrls,
  });
  if (pushProblem !== null) {
    say(pushProblem);
    return 1;
  }

  // フォークの既定のブランチから直す。フォークの PR はそこへ向ける
  let base: string;
  try {
    git(
      ["fetch", "--quiet", "--no-tags", fork.cloneUrl, `refs/heads/${fork.defaultBranch}`],
      info.top,
      env,
    );
    base = git(["rev-parse", "FETCH_HEAD"], info.top);
  } catch (error) {
    say(`非公開フォークの ${fork.defaultBranch} を取ってこられません: ${messageOf(error)}`);
    return 1;
  }
  let config: OkloomConfig;
  try {
    config = readConfigAtRef({ repoDir: info.top, ref: base, projectDir: info.rootInRepo });
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    say(`フォークのベースのコミットの設定を読めません: ${error.message}`);
    return 1;
  }
  const stateDir = repoStateDir(env, info.top);
  const worktree = join(stateDir, "worktrees", runId);
  try {
    mkdirPrivate(join(stateDir, "worktrees"));
    git(["worktree", "add", "--quiet", "-b", branch, worktree, base], info.top);
    guardWorktree(worktree);
  } catch (error) {
    say(`worktree を作れません: ${messageOf(error)}`);
    return 1;
  }
  const ghConfigDir = join(runDir, EMPTY_GH_CONFIG_DIR);
  mkdirPrivate(ghConfigDir);
  const loopEnv = {
    ...sealedEnv(withoutCredentials(env, config.investigation), { remotes, ghConfigDir }),
    [SECURITY_ID_ENV]: advisory.ghsaId,
  };
  const projectDir = info.rootInRepo;
  const strategy = chooseStrategy({
    config,
    issue: { body: taskBody, done: sections.done, labels: [], incident: null },
    history: null,
  });
  const issue = { number: 0, title: FIX_TASK_TITLE, url: "" };
  const log = new RunLog(runDir, {
    version: RUN_RECORD_VERSION,
    runId,
    repoRoot: info.top,
    projectDir,
    base: { branch: fork.defaultBranch, commit: base },
    issue,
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
    retryOf: null,
    environmentFailure: null,
    quarantined: false,
    readiness: null,
    eval: null,
    strategy,
    incident: null,
    investigation: null,
    stop: null,
    security: { ghsaId: advisory.ghsaId, fork: fork.fullName },
  });
  const finish = finishOf(log, base, worktree);
  output.stdout(`実行 ID ${runId} で直します（worktree ${worktree}）\n`);

  /** 合格した変更を、1 つのコミットにまとめて非公開フォークにだけ push し、フォークの中に PR を作る */
  const deliver = (result: PassedResult): number => {
    const judged = judgePassed({
      ...result,
      config,
      projectDir,
      log,
      runDir,
      issueLabels: [],
      issueEdit: null,
    });
    const body = renderFixPullRequestBody({
      runId,
      methods: judged.verification.methods,
      reproductionConfirmed: result.gate.reproduction?.confirmed === true,
      evaluator: result.evaluation === null ? "off" : "pass",
      hidden: log.record.hiddenCharacters,
      reviewFindings: log.record.reviewFindings,
    });
    const leaks = deliveryLeaks(
      { branch, commitMessage: FIX_COMMIT_MESSAGE, title: FIX_PR_TITLE, body },
      fragments,
    );
    if (leaks.length > 0) {
      const reason =
        "ブランチ名・コミットのメッセージ・PR の題名か本文に事案の中身の断片が混ざったので、push しませんでした";
      finish("needs_human", reason);
      say(reason);
      return 1;
    }
    // 作業役のコミット（メッセージは作業役が書いた）は push しない。判定したコミットと同じ中身の 1 つのコミットにする
    const squashed = git(
      ["commit-tree", `${result.headCommit}^{tree}`, "-p", base, "-m", FIX_COMMIT_MESSAGE],
      worktree,
    );
    git(["update-ref", `refs/heads/${branch}`, squashed], worktree);
    assertReadyToPush(worktree, base, squashed);
    git(["push", "--quiet", fork.cloneUrl, `${squashed}:refs/heads/${branch}`], worktree, env);
    const forkGitHub = passOutgoing(
      new GitHub({
        cwd: info.top,
        repo: github.onSameHost(fork.fullName),
        env,
        readOnly: true,
        allowPullRequestCreate: true,
      }),
      { cwd: info.top, env },
    );
    writeInside(runDir, "pr-body.md", body);
    const url = forkGitHub.createPullRequest({
      base: fork.defaultBranch,
      head: branch,
      title: FIX_PR_TITLE,
      body,
    });
    finish("pr_created", null, { pullRequest: url });
    output.stdout(
      [
        `非公開フォークの中に PR を作りました: ${url}`,
        "  Okloom はマージしません。差分を読み、アドバイザリーの画面からマージしてください",
        "",
      ].join("\n"),
    );
    return 0;
  };

  let exit: number;
  try {
    exit = await attemptLoop({
      issue,
      sections,
      config,
      projectDir,
      baseCommit: base,
      branch,
      worktree,
      runDir,
      env: loopEnv,
      output,
      log,
      budget: new Budget(config.budget, Date.parse(log.record.startedAt)),
      stackNotes: stackNotesAtRef({
        repoDir: info.top,
        ref: base,
        projectDir,
        now: new Date(),
      }).section,
      strategy,
      incident: null,
      security: true,
      reviewFindings: "local",
      outlet: {
        handOff: (headline) => {
          finish("needs_human", headline);
          output.stdout(`人に回します: ${headline}\n`);
          return 1;
        },
        returnIssue: (failure) => {
          finish("returned", environmentFailureReason(failure), { environmentFailure: failure });
          output.stdout(`途中で止まりました: ${environmentFailureReason(failure)}\n`);
          return 1;
        },
        passed: async (result) => deliver(result),
      },
    });
  } catch (error) {
    if (log.record.status === "running") finish("failed", messageOf(error));
    say(`実行が失敗しました: ${messageOf(error)}`);
    exit = 1;
  }
  if (log.record.status === "running") finish("failed", "結末を書かずに止まりました");
  if (log.record.status === "pr_created") {
    try {
      removeWorktree(info.top, worktree, { force: true });
      git(["branch", "-D", branch], info.top);
    } catch (error) {
      say(`worktree を片付けられませんでした（${worktree}）: ${messageOf(error)}`);
    }
  } else {
    output.stdout(
      [
        `調べられるよう、worktree（${worktree}）と手元のブランチ（${branch}）を残しました。記録は ${runDir} にあります`,
        `  片付けるとき: okloom clean --worktree "${worktree}" --branches --force`,
        "",
      ].join("\n"),
    );
  }
  return exit;
}
