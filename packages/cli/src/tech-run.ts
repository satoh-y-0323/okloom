/**
 * `okloom tech`：技術選定（新規アプリ）の流れ（docs/architecture.md 3 章。docs/decisions.md「#345」）。
 *
 * 何度動かしても、Issue のラベルから次にすることを決める（cron などで定期に動かせる）。
 *
 * 1. 新しい依頼（ラベル okloom:tech）：書いた人の権限を確かめ、前提の項目（tech.ts の TECH_FIELDS）を読む。足りなければ
 *    claude を起動せず、足りない項目だけを決まったテンプレートで質問して返事を待つ（field-questions.ts。障害の Issue と
 *    同じ仕組み。okloom:waiting-info）
 * 2. 前提がそろった：組織パックの推奨スタック（stacks.json）と同梱のスタックパックの一覧を添えて、Web の読み取り
 *    （WebSearch・WebFetch）だけを持たせた claude に候補を 2〜3 案出させる。各案の言語・フレームワーク・主な依存の
 *    最新の安定版・サポートの期限・既知の脆弱性を公式のページで調べさせ、出典を付けさせる。形と出典の有無を
 *    決定論で確かめ（出典のない値は「不明」に直す）、組織の推奨に合う案と同梱のパックを使える案を先に並べる
 * 3. PoC の Issue（okloom:poc。#344 と同じ見出し）を作り、候補をコメントして okloom:tech-proposed を付ける
 * 4. PoC で人が案を選んだ（okloom:poc-decided）：選んだ候補を `.okloom/stack.json` にした PR を作り、必ず人に回す
 *    （okloom:needs-review）。依頼に okloom:tech-decided を付ける。「なし」を選んだ・PoC が捨てられたら人に回す
 *
 * 状態は Issue・コメント・ラベルに置き、claude の記録だけを `<git の共通ディレクトリ>/okloom/tech/<番号>/<実行 ID>/`
 * に置く。
 */

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { type ClaudeRun, runClaude } from "./claude.ts";
import type { Output } from "./cli.ts";
import { ConfigError, DEFAULT_POC_ADR_DIR, type OkloomConfig } from "./config.ts";
import {
  decideAnswers,
  fieldGiveUpComment,
  fieldQuestionComment,
  formatMissingField,
  hiddenInAnswers,
  type MissingField,
} from "./field-questions.ts";
import {
  type Forge,
  ForgeError,
  type Issue,
  LABEL_IN_PROGRESS,
  LABEL_NEEDS_HUMAN,
  LABEL_NEEDS_REVIEW,
  LABEL_POC,
  LABEL_POC_DECIDED,
  LABEL_POC_DISCARDED,
  LABEL_TECH,
  LABEL_TECH_DECIDED,
  LABEL_TECH_PROPOSED,
  LABEL_WAITING_INFO,
} from "./forge.ts";
import { hiddenInIncoming, hiddenIssueComment } from "./hidden-characters.ts";
import { withoutCredentials } from "./investigation.ts";
import { openForge } from "./open-forge.ts";
import { readPackStacksAtRef } from "./pack.ts";
import {
  adrPathOf,
  COMPARISON_MARKER,
  type ComparisonData,
  type PocChoice,
  parseChoice,
  parseComparisonData,
  parsePocIssue,
} from "./poc.ts";
import { readPocConfig } from "./poc-run.ts";
import { mkdirPrivate } from "./private-dir.ts";
import { runsDirOf } from "./records.ts";
import { LockError } from "./remote-lock.ts";
import { originRemote } from "./repo-remote.ts";
import { newRunId, RunError, repoStateDir } from "./run.ts";
import { writeJsonInside } from "./safe-write.ts";
import { STACK_FILE, writeStackFile } from "./stack.ts";
import { loadPacks, type StackPack } from "./stack-pack.ts";
import { withoutStagingAliases } from "./staging.ts";
import { createStopGuard, STOP_EXIT_CODE, type StopGuard, stopFileOf } from "./stop.ts";
import {
  buildTechPrompt,
  type OrgStack,
  optionName,
  PROPOSAL_MARKER,
  type ProposalData,
  packSummary,
  parseProposalData,
  parseTechBody,
  parseTechDraft,
  pocIssueBody,
  pocTitle,
  proposalComment,
  TECH_ANSWER_WAIT_DAYS,
  TECH_FIELDS,
  TECH_MAX_QUESTIONS,
  TECH_QUESTION_MARKER,
  TECH_SCHEMA,
  type TechCandidate,
  type TechFieldId,
  type TechFields,
  techPullRequestBody,
  techStackFile,
} from "./tech.ts";
import {
  commentWriters,
  issueWriters,
  judgeComment,
  judgeIssue,
  type Permission,
  readPermissions,
  untrustedIssueComment,
} from "./trust.ts";
import { runGit } from "./worktree-guard.ts";
import { removeWorktree } from "./worktree-removal.ts";

/** 候補を出す claude に持たせるツール（Web の読み取りだけ。書き込み・コマンドは持たせない） */
export const TECH_TOOLS = ["WebSearch", "WebFetch"] as const;
/** 候補を出す claude の時間と費用の上限 */
export const TECH_TIMEOUT_MS = 30 * 60_000;
export const TECH_BUDGET_USD = 5;

export const TECH_HELP = `使い方: okloom tech [オプション]

技術選定の依頼の Issue（ラベル ${LABEL_TECH}）を進める。何度動かしても、Issue のラベルから次にすることを決める。

  新しい依頼          前提（ゴール・理由・要件・非機能要件・予算・チームのスキル）を読み、足りなければ足りない
                      項目だけを質問して返事を待つ（${LABEL_WAITING_INFO}）
  前提がそろった依頼  Web の読み取りだけを持たせた claude に技術の候補を 2〜3 案出させ（最新の安定版・サポートの
                      期限・既知の脆弱性を公式のページで調べ、出典を付ける）、候補をコメントして、案ごとに試作して
                      比べる PoC の Issue（${LABEL_POC}）を作る（${LABEL_TECH_PROPOSED}）
  PoC で選ばれた依頼  PoC で人が選んだ案を .okloom/stack.json にした PR を作り、人に回す（${LABEL_TECH_DECIDED}）

試作と比べるのは okloom poc（okloom poc --help）。組織パックの stacks.json の推奨スタックに合う案と、同梱の
スタックパックを使える案を先に並べる。

終了コード: 0 = 進めた（または進める Issue がない・待っている）、1 = 人に回した Issue か失敗がある、3 = 緊急停止中

オプション:
  --issue <番号>   この Issue だけを進める
  --project <dir>  リポジトリのルートから見たプロジェクトのディレクトリ（既定: いまのディレクトリ）
  --base <branch>  PR のベースのブランチ（既定: origin の既定のブランチ）
  --repo <o/r>     Issue を読むリポジトリ（既定: 環境変数 GH_REPO か origin から決める）
  -h, --help       この説明を表示する

環境変数は okloom run と同じ（okloom run --help）。お試しモード（--local）では使えない。
`;

/** okloom tech の入口 */
export async function techEntry(
  args: readonly string[],
  output: Output,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): Promise<number> {
  let values: {
    issue?: string;
    project?: string;
    base?: string;
    repo?: string;
    local?: boolean;
    help?: boolean;
  };
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        issue: { type: "string" },
        project: { type: "string" },
        base: { type: "string" },
        repo: { type: "string" },
        local: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    output.stderr(`okloom tech: ${messageOf(error)}\n\n${TECH_HELP}`);
    return 1;
  }
  if (values.help === true) {
    output.stdout(TECH_HELP);
    return 0;
  }
  if (values.local === true) {
    output.stderr(
      "okloom tech: お試しモード（--local）では使えません（PoC の流れが手元の置き場所で動かないため）\n",
    );
    return 1;
  }
  let only: number | undefined;
  if (values.issue !== undefined) {
    only = Number(values.issue);
    if (!Number.isInteger(only) || only < 1) {
      output.stderr(`okloom tech: --issue には Issue の番号を指定してください: ${values.issue}\n`);
      return 1;
    }
  }
  try {
    return await executeTech(
      { issue: only, project: values.project, base: values.base, repo: values.repo },
      output,
      env,
      cwd,
    );
  } catch (error) {
    if (
      error instanceof RunError ||
      error instanceof ForgeError ||
      error instanceof ConfigError ||
      error instanceof LockError
    ) {
      output.stderr(`okloom tech: ${error.message}\n`);
      return 1;
    }
    throw error;
  }
}

type TechOptions = {
  readonly issue: number | undefined;
  readonly project: string | undefined;
  readonly base: string | undefined;
  readonly repo: string | undefined;
};

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function git(args: readonly string[], cwd: string): string {
  const result = runGit(args, { cwd });
  if (result.error !== undefined)
    throw new RunError(`git を起動できません: ${result.error.message}`);
  if (result.status !== 0) {
    throw new RunError(`git ${args.join(" ")} が失敗しました: ${result.stderr.trim()}`);
  }
  return result.stdout.trim();
}

/** 候補を出す claude の記録の置き場所（`<git の共通ディレクトリ>/okloom/tech/<Issue 番号>`） */
export function techRunsDirOf(cwd: string, issueNumber: number): string {
  return join(runsDirOf(cwd), "..", "tech", String(issueNumber));
}

/** PR のブランチ */
export function techBranchOf(issueNumber: number, runId: string): string {
  return `okloom/tech-${issueNumber}-${runId}`;
}

type Shared = {
  readonly env: NodeJS.ProcessEnv;
  readonly repoRoot: string;
  readonly projectDir: string;
  readonly baseBranch: string;
  readonly baseCommit: string;
  readonly config: OkloomConfig | null;
  readonly forge: Forge;
  readonly output: Output;
  readonly stopGuard: StopGuard;
  readonly now: Date;
};

async function executeTech(
  options: TechOptions,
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
  const remote = originRemote(repoRoot, { repo: options.repo, env, git });
  const resolved = remote.resolveBase(options.base);
  if (!resolved.ok) throw new RunError(remote.baseHint(resolved.reason));
  const baseBranch = resolved.branch;
  const baseCommit = remote.baseCommit(baseBranch);
  const config = readPocConfig(repoRoot, baseCommit, projectDir);
  const forge = openForge({ cwd: repoRoot, repo: options.repo, env });
  const stopGuard = createStopGuard(stopFileOf(repoRoot), forge, output);
  if (stopGuard("pick") !== null) {
    output.stderr("okloom tech: 緊急停止中なので、技術選定を進めません。再開は okloom resume\n");
    return STOP_EXIT_CODE;
  }
  const issues = forge
    .listOpenIssues([LABEL_TECH])
    .filter((issue) => options.issue === undefined || issue.number === options.issue);
  if (issues.length === 0) {
    output.stdout(`進める技術選定の Issue はありません（ラベル: ${LABEL_TECH}）\n`);
    return 0;
  }
  forge.ensureLabels();
  const shared: Shared = {
    env,
    repoRoot,
    projectDir,
    baseBranch,
    baseCommit,
    config,
    forge,
    output,
    stopGuard,
    now: new Date(),
  };
  let exitCode = 0;
  for (const issue of issues) {
    if (stopGuard("pick") !== null) {
      output.stderr("okloom tech: 緊急停止の合図があったので、ここで止めます\n");
      return STOP_EXIT_CODE;
    }
    const code = await processIssue(shared, issue);
    if (code === STOP_EXIT_CODE) return STOP_EXIT_CODE;
    if (code !== 0) exitCode = 1;
  }
  return exitCode;
}

/** Issue を人に回す */
function handOffIssue(shared: Shared, issue: Issue, body: string): number {
  shared.forge.comment(issue.number, body);
  shared.forge.editLabels(issue.number, {
    add: [LABEL_NEEDS_HUMAN],
    remove: [LABEL_IN_PROGRESS, LABEL_WAITING_INFO],
  });
  shared.output.stderr(`Issue #${issue.number} を人に回しました\n`);
  return 1;
}

async function processIssue(shared: Shared, listed: Issue): Promise<number> {
  const { forge, output } = shared;
  const labels = forge.issueLabels(listed.number);
  const skip = [LABEL_IN_PROGRESS, LABEL_NEEDS_HUMAN, LABEL_TECH_DECIDED].find((label) =>
    labels.includes(label),
  );
  if (skip !== undefined) {
    output.stdout(`Issue #${listed.number} は ${skip} が付いているので飛ばします\n`);
    return 0;
  }
  // 書いた人と書き換えた人の全員に書き込み権限があるときだけ受け付ける（decisions.md「M2 #58」）
  const content = forge.issueContent(listed.number);
  const permissions = readPermissions(forge, issueWriters(content));
  const trust = judgeIssue(content, permissions);
  if (!trust.accepted) {
    return handOffIssue(shared, listed, untrustedIssueComment(trust.rejected, LABEL_NEEDS_HUMAN));
  }
  // 見えない文字に指示を隠した文を、claude に渡さない（decisions.md「#481」）
  const hidden = hiddenInIncoming([
    { where: "題名", text: content.title },
    { where: "本文", text: content.body },
  ]);
  if (hidden.length > 0) {
    return handOffIssue(shared, listed, hiddenIssueComment(hidden, LABEL_NEEDS_HUMAN));
  }
  const issue: Issue = { ...listed, title: content.title, body: content.body, labels };
  if (labels.includes(LABEL_TECH_PROPOSED)) return land(shared, issue, permissions);
  const fields = gatherPremises(shared, issue, permissions);
  if (fields === "waiting") return 0;
  if (fields === "handed_off") return 1;
  return propose(shared, issue, fields);
}

/** 1. 前提を集める。そろえば項目を、質問して待つなら "waiting"、人に回したら "handed_off" */
function gatherPremises(
  shared: Shared,
  issue: Issue,
  permissions: Map<string, Permission>,
): TechFields | "waiting" | "handed_off" {
  const { forge, output } = shared;
  const parsed = parseTechBody(issue.body);
  const waiting = issue.labels.includes(LABEL_WAITING_INFO);
  if (parsed.missing.length === 0) {
    if (waiting) forge.editLabels(issue.number, { remove: [LABEL_WAITING_INFO] });
    return parsed.fields;
  }
  const { comments, complete } = forge.issueComments(issue.number);
  const decision = decideAnswers({
    fields: TECH_FIELDS,
    marker: TECH_QUESTION_MARKER,
    parsed,
    comments,
    commentsComplete: complete,
    permissions: readPermissions(forge, comments.flatMap(commentWriters), permissions),
    now: shared.now,
    answerWaitDays: TECH_ANSWER_WAIT_DAYS,
    maxQuestions: TECH_MAX_QUESTIONS,
  });
  const missing = (list: readonly MissingField<TechFieldId>[]): string =>
    list.map(formatMissingField).join("、");
  switch (decision.kind) {
    case "ready": {
      const hidden = hiddenInAnswers(comments, decision.answers);
      if (hidden.length > 0) {
        handOffIssue(shared, issue, hiddenIssueComment(hidden, LABEL_NEEDS_HUMAN));
        return "handed_off";
      }
      if (waiting) forge.editLabels(issue.number, { remove: [LABEL_WAITING_INFO] });
      output.stdout(
        `Issue #${issue.number} は質問への答えで前提がそろいました（答えに使ったコメント ${decision.answers.length} 件）\n`,
      );
      return decision.fields;
    }
    case "ask":
      forge.comment(
        issue.number,
        fieldQuestionComment({
          marker: TECH_QUESTION_MARKER,
          missing: decision.missing,
          number: decision.number,
          maxQuestions: TECH_MAX_QUESTIONS,
          answerWaitDays: TECH_ANSWER_WAIT_DAYS,
          waitingLabel: LABEL_WAITING_INFO,
          firstHeading:
            "Okloom は、この技術選定の依頼の候補をまだ出していません。前提の項目のうち、次が足りません:",
          command: "okloom tech",
        }),
      );
      if (!waiting) forge.editLabels(issue.number, { add: [LABEL_WAITING_INFO] });
      output.stdout(
        `Issue #${issue.number} は前提が足りないので、足りない項目だけを質問して返事を待ちます（質問 ${decision.number} 回目: ${missing(decision.missing)}）\n`,
      );
      return "waiting";
    case "wait":
      if (!waiting) forge.editLabels(issue.number, { add: [LABEL_WAITING_INFO] });
      output.stdout(
        `Issue #${issue.number} は質問への返事を待っています（新しい答えはありません。${decision.deadline} まで待ちます: ${missing(decision.missing)}）\n`,
      );
      return "waiting";
    case "give_up":
      handOffIssue(
        shared,
        issue,
        fieldGiveUpComment(decision, {
          answerWaitDays: TECH_ANSWER_WAIT_DAYS,
          needsHumanLabel: LABEL_NEEDS_HUMAN,
          subject: "この技術選定の依頼",
          command: "okloom tech",
        }),
      );
      return "handed_off";
  }
}

/** 2・3. 候補を出し、PoC の Issue を作る */
async function propose(shared: Shared, issue: Issue, fields: TechFields): Promise<number> {
  const { forge, output, config } = shared;
  if (shared.stopGuard("worker") !== null) {
    output.stderr("okloom tech: 緊急停止の合図があったので、claude を起動しません\n");
    return STOP_EXIT_CODE;
  }
  let orgStacks: OrgStack[] = [];
  if (config !== null && config.packs.length > 0) {
    const read = readPackStacksAtRef({
      repoDir: shared.repoRoot,
      ref: shared.baseCommit,
      packs: config.packs,
    });
    orgStacks = read.stacks;
    for (const problem of read.problems) {
      output.stderr(`okloom tech: 警告: 組織パックの推奨スタックを読めません: ${problem}\n`);
    }
  }
  const packs = loadPacks();
  const runId = newRunId(shared.now);
  const dir = join(techRunsDirOf(shared.repoRoot, issue.number), runId);
  mkdirPrivate(dir);
  output.stdout(
    `Issue #${issue.number} の技術の候補を claude に出させています（Web の読み取りだけ。組織の推奨スタック ${orgStacks.length} 件・同梱のスタックパック ${packs.length} 件）…\n`,
  );
  const run: ClaudeRun = await runClaude({
    cwd: dir,
    prompt: buildTechPrompt({ title: issue.title, fields, orgStacks, packs, now: shared.now }),
    timeoutMs: TECH_TIMEOUT_MS,
    tools: [...TECH_TOOLS],
    allowedTools: [...TECH_TOOLS],
    permissionMode: "dontAsk",
    jsonSchema: TECH_SCHEMA,
    settingSources: ["user"],
    strictMcpConfig: true,
    maxBudgetUsd: TECH_BUDGET_USD,
    env: withoutStagingAliases(withoutCredentials(shared.env, config?.investigation ?? null)),
    recordFile: join(dir, "claude.json"),
    traceFile: join(dir, "trace.jsonl"),
    cleanupDir: dir,
  });
  if (!run.ok) {
    return handOffIssue(
      shared,
      issue,
      `Okloom は技術の候補を出せませんでした（claude が候補を返しませんでした: ${run.reason}）。環境を直してから、ラベル \`${LABEL_NEEDS_HUMAN}\` を外してください。`,
    );
  }
  const draft = parseTechDraft(run.output.structuredOutput, {
    now: shared.now,
    orgStacks,
    packs,
  });
  if (!draft.ok) {
    return handOffIssue(
      shared,
      issue,
      `Okloom は技術の候補を出せませんでした。claude の候補の形が決まりと違います:\n\n${draft.problems.map((p) => `- ${p}`).join("\n")}\n\n前提を見直すか、もう一度動かすには、ラベル \`${LABEL_NEEDS_HUMAN}\` を外してください。`,
    );
  }
  const proposal = draft.value;
  writeJsonInside(dir, "proposal.json", proposal);
  const body = pocIssueBody({ techIssue: issue.number, fields, proposal, now: shared.now });
  const check = parsePocIssue(body);
  if (!check.ok) {
    return handOffIssue(
      shared,
      issue,
      `Okloom は PoC の Issue を作れませんでした。組み立てた本文が PoC の決まりに合いません:\n\n${check.problems.map((p) => `- ${p}`).join("\n")}`,
    );
  }
  const pocUrl = forge.createIssue({ title: pocTitle(issue.title), body, labels: [LABEL_POC] });
  const pocNumber = Number(/(\d+)\/?$/.exec(pocUrl)?.[1]);
  if (!Number.isInteger(pocNumber) || pocNumber < 1) {
    throw new RunError(`作った PoC の Issue の番号を URL から読めません: ${pocUrl}`);
  }
  forge.comment(
    issue.number,
    proposalComment({ version: 1, pocIssue: pocNumber, proposal }, pocUrl),
  );
  forge.editLabels(issue.number, { add: [LABEL_TECH_PROPOSED], remove: [LABEL_WAITING_INFO] });
  output.stdout(
    `Issue #${issue.number} の技術の候補を ${proposal.candidates.length} 案出し、PoC の Issue を作りました: ${pocUrl}\n`,
  );
  for (const c of proposal.candidates) {
    output.stdout(
      `  ${c.id}：${c.name}${c.recommended === null ? "" : `（組織の推奨 ${c.recommended.name}）`}${c.packs.length === 0 ? "" : `（スタックパック ${c.packs.join("・")}）`}${c.ecosystem === "other" ? "（言語ごとの知識のパックなし。骨組みの一部は未確認で人へ）" : ""}\n`,
    );
  }
  return 0;
}

/** 依頼の Issue の、書き込み権限のある人（Okloom）が書いた候補のコメント（最後のもの） */
function readProposal(
  shared: Shared,
  issue: Issue,
  permissions: Map<string, Permission>,
): ProposalData | null {
  const { comments } = shared.forge.issueComments(issue.number);
  readPermissions(shared.forge, comments.flatMap(commentWriters), permissions);
  let found: ProposalData | null = null;
  for (const comment of comments) {
    if (!comment.body.startsWith(PROPOSAL_MARKER)) continue;
    if (!judgeComment(comment, permissions).accepted) continue;
    found = parseProposalData(comment.body) ?? found;
  }
  return found;
}

/**
 * PoC の Issue で人が選んだ案。比べた結果のコメントの後の、書き込み権限のある人の最初の読める選び方
 * （okloom poc の選び方と同じ読み方）。見つからなければ null
 */
export function readPocChoice(
  forge: Forge,
  pocIssue: number,
): {
  readonly choice: PocChoice;
  readonly comparison: ComparisonData;
  /** 選んだコメントの本文 */
  readonly text: string;
} | null {
  const { comments } = forge.issueComments(pocIssue);
  const permissions = readPermissions(forge, comments.flatMap(commentWriters));
  const trusted = (index: number): boolean =>
    judgeComment(comments[index] as (typeof comments)[number], permissions).accepted;
  let comparisonIndex = -1;
  let comparison: ComparisonData | null = null;
  comments.forEach((comment, index) => {
    if (!comment.body.startsWith(COMPARISON_MARKER) || !trusted(index)) return;
    const parsed = parseComparisonData(comment.body);
    if (parsed === null) return;
    comparisonIndex = index;
    comparison = parsed;
  });
  if (comparison === null) return null;
  const data: ComparisonData = comparison;
  for (let index = comparisonIndex + 1; index < comments.length; index++) {
    const comment = comments[index];
    if (comment === undefined || comment.body.startsWith("<!-- okloom:")) continue;
    const parsed = parseChoice(
      comment.body,
      data.results.map((r) => r.option),
    );
    if (parsed === null || !parsed.ok || !trusted(index)) continue;
    return { choice: parsed.choice, comparison: data, text: comment.body };
  }
  return null;
}

/** 4. PoC で選ばれた構成をスタックに落とす */
function land(shared: Shared, issue: Issue, permissions: Map<string, Permission>): number {
  const { forge, output } = shared;
  const data = readProposal(shared, issue, permissions);
  if (data === null) {
    return handOffIssue(
      shared,
      issue,
      `Okloom は、この依頼の候補のコメントを見つけられませんでした。ラベル \`${LABEL_TECH_PROPOSED}\` を外すと、次の \`okloom tech\` が候補を出し直します。`,
    );
  }
  const pocLabels = forge.issueLabels(data.pocIssue);
  if (!pocLabels.includes(LABEL_POC_DECIDED)) {
    if (pocLabels.includes(LABEL_POC_DISCARDED)) {
      return handOffIssue(
        shared,
        issue,
        `PoC の Issue #${data.pocIssue} は、案が選ばれないまま捨てる日を過ぎて片付けられました。PoC をやり直すか、前提を見直してください。`,
      );
    }
    output.stdout(
      `Issue #${issue.number} は、PoC の Issue #${data.pocIssue} で人が案を選ぶのを待っています\n`,
    );
    return 0;
  }
  const picked = readPocChoice(forge, data.pocIssue);
  if (picked === null) {
    return handOffIssue(
      shared,
      issue,
      `PoC の Issue #${data.pocIssue} は選ばれた印（\`${LABEL_POC_DECIDED}\`）がありますが、Okloom は比べた結果と選んだコメントを読めませんでした。人が構成を決めてください。`,
    );
  }
  const { choice, comparison } = picked;
  const hidden = hiddenInIncoming([
    { where: `PoC の Issue #${data.pocIssue} の案を選ぶコメント`, text: picked.text },
  ]);
  if (hidden.length > 0) {
    return handOffIssue(shared, issue, hiddenIssueComment(hidden, LABEL_NEEDS_HUMAN));
  }
  if (choice.option === null) {
    return handOffIssue(
      shared,
      issue,
      `PoC の Issue #${data.pocIssue} で、どの案も選ばれませんでした（「なし」）。前提を見直して依頼を書き直すか、人が構成を決めてください。`,
    );
  }
  const candidate = data.proposal.candidates.find((c) => c.id === choice.option);
  const result = comparison.results.find((r) => r.option === choice.option);
  if (
    candidate === undefined ||
    result === undefined ||
    result.name !== optionName(candidate.name)
  ) {
    return handOffIssue(
      shared,
      issue,
      `PoC の Issue #${data.pocIssue} で選ばれた案 ${choice.option}（${result?.name ?? "不明"}）が、Okloom の出した候補（${candidate === undefined ? "該当なし" : candidate.name}）と合いません。PoC の案を書き換えた場合は、人が構成を決めてください。`,
    );
  }
  if (shared.stopGuard("pull_request") !== null) {
    output.stderr("okloom tech: 緊急停止の合図があったので、PR を作りません\n");
    return STOP_EXIT_CODE;
  }
  let url: string;
  try {
    url = createStackPullRequest(shared, issue, data.pocIssue, candidate, choice.reason);
  } catch (error) {
    if (error instanceof RunError) return handOffIssue(shared, issue, error.message);
    throw error;
  }
  forge.comment(
    issue.number,
    `Okloom は、PoC（#${data.pocIssue}）で選ばれた案 ${candidate.id}「${candidate.name}」を \`${STACK_FILE}\` にした PR を作りました: ${url}

この PR は自動マージしません。中身を確かめてからマージしてください。マージするとこの Issue は閉じます。PR の本文に、新規アプリの骨組みの Issue の下書きがあります。`,
  );
  forge.editLabels(issue.number, { add: [LABEL_TECH_DECIDED], remove: [LABEL_TECH_PROPOSED] });
  output.stdout(`Issue #${issue.number} の構成を ${STACK_FILE} にした PR を作りました: ${url}\n`);
  return 0;
}

/** 選んだ候補を `.okloom/stack.json` に書いた PR を作る（ベースの一時的な worktree で。手元の作業ツリーは変えない） */
function createStackPullRequest(
  shared: Shared,
  issue: Issue,
  pocIssue: number,
  candidate: TechCandidate,
  reason: string,
): string {
  const { env, repoRoot, projectDir, baseCommit, forge } = shared;
  const runId = newRunId();
  const branch = techBranchOf(issue.number, runId);
  const worktree = join(repoStateDir(env, repoRoot), "worktrees", runId);
  mkdirPrivate(dirname(worktree));
  git(["worktree", "add", "--quiet", "-b", branch, worktree, baseCommit], repoRoot);
  try {
    const stackPath = projectDir === "." ? STACK_FILE : `${projectDir}/${STACK_FILE}`;
    if (existsSync(join(worktree, stackPath))) {
      throw new RunError(
        `${stackPath} がもうあります。新規アプリではないか、前に確定した構成があります。中身を確かめて、人が直してください。`,
      );
    }
    writeStackFile(join(worktree, projectDir), techStackFile(candidate, shared.now));
    git(["add", "--", stackPath], worktree);
    git(
      [
        "-c",
        "user.name=okloom",
        "-c",
        "user.email=okloom@users.noreply.github.com",
        "commit",
        "--quiet",
        "--no-verify",
        "-m",
        `技術選定 #${issue.number} で選んだ構成を ${STACK_FILE} に落とす`,
      ],
      worktree,
    );
    git(["push", "--quiet", "origin", `HEAD:refs/heads/${branch}`], worktree);
    const adrPath = adrPathOf(shared.config?.poc.adrDir ?? DEFAULT_POC_ADR_DIR, pocIssue);
    const packs: StackPack[] = loadPacks();
    return forge.createPullRequest({
      base: shared.baseBranch,
      head: branch,
      title: `技術選定: ${issue.title}`,
      closes: issue.number,
      body: techPullRequestBody({
        techIssue: issue,
        pocIssue,
        candidate,
        reason,
        stackPath,
        adrPath: projectDir === "." ? adrPath : `${projectDir}/${adrPath}`,
        packSummary: packSummary(candidate, packs, shared.now),
      }),
      labels: [LABEL_NEEDS_REVIEW],
    });
  } finally {
    try {
      removeWorktree(repoRoot, worktree, { force: true });
      git(["branch", "-D", branch], repoRoot);
    } catch {
      // 片付けられなくても、PR は作れている
    }
  }
}
