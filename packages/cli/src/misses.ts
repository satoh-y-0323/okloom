/**
 * `okloom misses`：Okloom の PR の見落とし（マージ後のリバートと、人に回した PR で人が足したコミット）を集め、
 * 同じ種類が 2 件以上の PR で起きていて差分から見分けられるものだけをルールの案にし、反証に耐えた案を PR に
 * して人に回す（docs/decisions.md「M4 #121」。入力だけから決まる部分は miss-rules.ts）。
 *
 * - `okloom misses` だけなら、集めた候補と、`--run` で何をするかの計画を示す（GitHub と git は読むだけ）
 * - `--run` を付けたときだけ、origin のベースのブランチから一時的な worktree に作業ブランチを作り、claude
 *   （読み取りだけ）に案を作らせる。案を決定論でふるい（元になった PR の数・元の差分に当たるか・過去の正しい
 *   変更といまのコードに当たらないか）、残った案ごとに観点の違う 3 体の claude（読み取りだけ、別々に起動）に
 *   反証を試みさせる。耐えた案を `.okloom/rules.md` に足してコミットし、push して PR を作る（`okloom:needs-review`
 *   を付け、自動マージしない）。手元の作業ツリーとブランチは変えない。承認（マージ）するまで案は効かない
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { baseBranchHint, resolveBaseBranch } from "./base-branch.ts";
import { runClaude } from "./claude.ts";
import type { Output } from "./cli.ts";
import { commitIdOf } from "./commit-view.ts";
import { type Forge, ForgeError, LABEL_NEEDS_REVIEW } from "./forge.ts";
import { withHiddenSection } from "./hidden-changes.ts";
import { isLocalPullRequestUrl } from "./local-forge.ts";
import { type BaseCommit, findRevert, readBaseCommits } from "./metrics.ts";
import {
  appendMissRules,
  buildProposalPrompt,
  buildRefutationPrompt,
  CORPUS_LIMIT,
  type CodeFile,
  type CorpusCommit,
  existingRuleTexts,
  formatMissesPullRequestBody,
  judgeRefutations,
  MIN_SOURCE_PULL_REQUESTS,
  MISS_KIND_LABELS,
  type MissCandidate,
  type MissRuleOutcome,
  PROPOSAL_SCHEMA,
  parseDiff,
  parseProposalDraft,
  parseRefutation,
  projectFiles,
  REFUTATION_SCHEMA,
  REFUTATION_VIEWPOINTS,
  type Refutation,
  screenDraft,
  type TrustedReview,
} from "./miss-rules.ts";
import { openForge } from "./open-forge.ts";
import { inspectRepository } from "./readiness.ts";
import { type RunRecord, readRunRecords, runsDirOf } from "./records.ts";
import { listFiles, readTextFile } from "./rule-checks.ts";
import { RULES_FILE } from "./rule-sorting.ts";
import { stamp } from "./rules.ts";
import { writeInside } from "./safe-write.ts";
import { type Permission, TRUSTED_PERMISSIONS, userNameCheck } from "./trust.ts";
import { runGit } from "./worktree-guard.ts";
import { discardScratchWorktree } from "./worktree-removal.ts";

const REMOTE = "origin";
const TOOLS = ["Read", "Grep", "Glob"];
/** 案を作る claude の時間と費用の上限 */
export const DEFAULT_PROPOSAL_TIMEOUT_MS = 20 * 60_000;
export const DEFAULT_PROPOSAL_BUDGET_USD = 5;
/** 反証の claude 1 体の時間と費用の上限 */
export const DEFAULT_REFUTATION_TIMEOUT_MS = 10 * 60_000;
export const DEFAULT_REFUTATION_BUDGET_USD = 2;

export const MISSES_HELP = `使い方: okloom misses [オプション]

Okloom の PR の見落としを集め、同じ種類が ${MIN_SOURCE_PULL_REQUESTS} 件以上の PR で起きていて差分から見分けられる
ものだけをルールの案にし、反証に耐えた案を PR にして人に回す。承認（マージ）されるまで、案は効かない。

見落としの候補（okloom run の実行記録にある、マージした Okloom の PR から集める）:
  マージ後のリバート  ベースブランチに、PR を戻したコミットがある（okloom metrics と同じ見分け方）
  人の修正            Okloom が push した後に、人が PR にコミットを足してからマージした
  書き込み権限のある人のレビューの本文を、理由の手がかりとして添える（ほかの人のレビューは読まない）

okloom misses        集めた候補と、--run で何をするかの計画を示す（GitHub と git は読むだけ）
okloom misses --run  origin のベースのブランチから一時的な worktree に作業ブランチを作り、claude（読み取り
                     だけ）に案を作らせる。案を決定論でふるい、残った案ごとに観点の違う 3 体の claude に
                     別々に反証を試みさせる。耐えた案を ${RULES_FILE} に足して push し、PR を作る
                     （${LABEL_NEEDS_REVIEW} を付け、自動マージしない）。手元の作業ツリーとブランチは変えない。
                     マージした後に okloom rules --run で、チェック・hook・スキルに振り分ける

終了コード: 0 = 計画を示した・PR を作った・案がなかった、1 = 失敗した

オプション:
  --root <dir>    プロジェクトのディレクトリ（既定は今のディレクトリ）
  --base <branch> PR のベースと、リバートを探すブランチ（既定は origin の既定のブランチ。refs/remotes/origin/HEAD がなければ git ls-remote・gh で調べる）
  --repo <o/r>    PR を読み書きするリポジトリ（既定は環境変数 GH_REPO か origin から決める）
  --run           案を作り、反証して PR を作る
  -h, --help      この説明を表示する

環境変数:
  OKLOOM_GH       gh の代わりに起動するコマンド
  OKLOOM_CLAUDE   claude の代わりに起動するコマンド
`;

type GitResult = { ok: boolean; out: string; err: string };

function git(args: readonly string[], cwd: string): GitResult {
  const result = runGit(["-c", "core.quotepath=off", ...args], {
    cwd,
    maxBuffer: 256 * 1024 * 1024,
  });
  return {
    ok: result.error === undefined && result.status === 0,
    out: result.stdout ?? "",
    err: (result.stderr ?? "").trim() || (result.error?.message ?? ""),
  };
}

function mustGit(args: readonly string[], cwd: string): string {
  const result = git(args, cwd);
  if (!result.ok) throw new Error(`git ${args.join(" ")} が失敗しました: ${result.err}`);
  return result.out.trim();
}

const hasCommit = (sha: string, cwd: string): boolean =>
  git(["cat-file", "-e", `${sha}^{commit}`], cwd).ok;

const DIFF_ARGS = ["--no-color", "--no-ext-diff", "--no-renames"];

/** 2 つのコミットの差分（unified の形） */
function diffOf(from: string, to: string, cwd: string): string {
  return mustGit(["diff", ...DIFF_ARGS, from, to], cwd);
}

/** コミット 1 つの差分（親との差。件名を先頭に付ける） */
function showCommit(sha: string, cwd: string): string {
  return mustGit(
    ["show", ...DIFF_ARGS, "--first-parent", "-m", "--format=commit %H%n%n    %s%n", sha],
    cwd,
  );
}

/** 実行記録の PR の番号（URL の末尾） */
function pullRequestNumber(url: string): number | null {
  const match = /\/pull\/(\d+)\/?$/.exec(url);
  return match === null ? null : Number(match[1]);
}

/** PR の head のコミットが手元になければ、origin から取ってくる（GitHub の pull/<番号>/head か、ブランチ） */
function ensureCommits(shas: readonly string[], run: RunRecord, top: string): boolean {
  if (shas.every((sha) => hasCommit(sha, top))) return true;
  const number = run.pullRequest === null ? null : pullRequestNumber(run.pullRequest);
  if (number !== null) git(["fetch", "--quiet", REMOTE, `refs/pull/${number}/head`], top);
  if (shas.every((sha) => hasCommit(sha, top))) return true;
  git(["fetch", "--quiet", REMOTE, `refs/heads/${run.branch}`], top);
  return shas.every((sha) => hasCommit(sha, top));
}

export type CollectResult = {
  readonly candidates: MissCandidate[];
  /** 読んだ Okloom のマージした PR の数 */
  readonly mergedPullRequests: number;
  readonly warnings: string[];
};

/** 見落としの候補を集める。GitHub と git は読むだけ（足りないコミットの fetch だけ行う） */
export function collectCandidates(input: {
  readonly top: string;
  readonly projectDir: string;
  readonly base: string;
  readonly runs: readonly RunRecord[];
  readonly baseCommits: readonly BaseCommit[];
  readonly forge: Forge;
}): CollectResult {
  const warnings: string[] = [];
  const latest = new Map<string, RunRecord>();
  for (const run of [...input.runs].sort(
    (a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt),
  )) {
    if (
      run.eval !== null ||
      run.pullRequest === null ||
      // お試しモードの手元の PR（decisions.md「M7 #230」）は置き場所にない
      isLocalPullRequestUrl(run.pullRequest) ||
      run.projectDir !== input.projectDir ||
      run.base.branch !== input.base ||
      run.commits.length === 0
    ) {
      continue;
    }
    latest.set(run.pullRequest, run);
  }
  const permissions = new Map<string, Permission>();
  const isName = userNameCheck(input.forge);
  const trusted = (login: string): boolean => {
    if (!isName(login)) return false;
    if (!permissions.has(login)) permissions.set(login, input.forge.permissionOf(login));
    return TRUSTED_PERMISSIONS.has(permissions.get(login) ?? "none");
  };
  const candidates: MissCandidate[] = [];
  let mergedPullRequests = 0;
  for (const [url, run] of latest) {
    const pr = input.forge.pullRequestReviewed(url);
    if (pr.state !== "MERGED") continue;
    mergedPullRequests += 1;
    const okloomHead = run.commits.at(-1) as string;
    const okloomCommits = new Set([
      ...run.commits,
      ...(run.merge?.rounds ?? []).flatMap((r) => (r.commit === null ? [] : [r.commit])),
    ]);
    const okloomTip =
      [...(run.merge?.rounds ?? [])].reverse().find((r) => r.commit !== null)?.commit ?? okloomHead;
    if (!ensureCommits([run.base.commit, okloomHead, okloomTip, pr.headRefOid], run, input.top)) {
      warnings.push(
        `PR #${pr.number} のコミットが手元にも ${REMOTE} にもないので、読み飛ばしました（${run.runId}）`,
      );
      continue;
    }
    const missDiff = diffOf(run.base.commit, okloomHead, input.top);
    const reviews: TrustedReview[] = [];
    let ignoredReviews = 0;
    for (const review of pr.reviews) {
      if (review.body.trim() === "") continue;
      if (review.author !== null && trusted(review.author)) {
        reviews.push({ author: review.author, state: review.state, body: review.body.trim() });
      } else {
        ignoredReviews += 1;
      }
    }
    const common = {
      pullRequest: { number: pr.number, url: pr.url },
      issue: { number: run.issue.number, title: run.issue.title },
      runId: run.runId,
      missDiff,
      mergeCommit: pr.mergeCommit,
      reviews,
      ignoredReviews,
    };
    const revert = findRevert({ url, mergeCommit: pr.mergeCommit }, input.baseCommits);
    if (revert !== null) {
      candidates.push({
        ...common,
        id: "",
        kind: "revert",
        fixDiff: showCommit(revert.commit, input.top),
        fixCommits: [revert.commit],
      });
    }
    const human = mustGit(
      ["rev-list", "--no-merges", "--reverse", `${okloomTip}..${pr.headRefOid}`],
      input.top,
    )
      .split("\n")
      .map((s) => s.trim())
      .filter((s) => s !== "" && !okloomCommits.has(s));
    if (human.length > 0) {
      candidates.push({
        ...common,
        id: "",
        kind: "human_fix",
        fixDiff: human.map((sha) => showCommit(sha, input.top)).join("\n"),
        fixCommits: human,
      });
    }
  }
  candidates.sort(
    (a, b) => a.pullRequest.number - b.pullRequest.number || (a.kind < b.kind ? -1 : 1),
  );
  return {
    candidates: candidates.map((c, i) => ({ ...c, id: `C${i + 1}` })),
    mergedPullRequests,
    warnings,
  };
}

/**
 * 過去の正しい変更：ベースブランチの直近のコミット（first-parent）。見落としの候補の PR のマージ・
 * リバートのコミット・リバートされたコミットは除く
 */
export function readCorpus(input: {
  readonly top: string;
  readonly ref: string;
  readonly projectDir: string;
  readonly baseCommits: readonly BaseCommit[];
  readonly candidates: readonly MissCandidate[];
}): CorpusCommit[] {
  const excluded = new Set<string>();
  for (const c of input.candidates) {
    if (c.mergeCommit !== null) excluded.add(c.mergeCommit);
    if (c.kind === "revert") for (const s of c.fixCommits) excluded.add(s);
  }
  const reverted: string[] = [];
  for (const commit of input.baseCommits) {
    const reverts = [...commit.message.matchAll(/This reverts commit ([0-9a-f]{7,40})\b/gi)];
    if (reverts.length > 0 || /^Revert "/.test(commit.message)) excluded.add(commit.sha);
    for (const m of reverts) reverted.push((m[1] ?? "").toLowerCase());
  }
  const log = mustGit(
    [
      "log",
      ...DIFF_ARGS,
      "-p",
      "-U0",
      "--first-parent",
      "-m",
      `--max-count=${CORPUS_LIMIT}`,
      "--format=%x1e%H%x1f%s",
      input.ref,
    ],
    input.top,
  );
  return log
    .split("\x1e")
    .filter((entry) => entry.includes("\x1f"))
    .flatMap((entry) => {
      const newline = entry.indexOf("\n");
      const header = newline === -1 ? entry : entry.slice(0, newline);
      const [sha = "", subject = ""] = header.split("\x1f");
      const commit = sha.trim();
      if (excluded.has(commit) || reverted.some((r) => commit.startsWith(r))) return [];
      const files = projectFiles(
        parseDiff(newline === -1 ? "" : entry.slice(newline + 1)),
        input.projectDir,
      );
      return [{ commit, subject, files }];
    });
}

/** いまのコード（worktree のプロジェクトのディレクトリの、テキストのファイル） */
function readCode(dir: string): CodeFile[] {
  const listed = listFiles(dir);
  if (!listed.ok) return [];
  return listed.files.flatMap((path) => {
    const content = readTextFile(join(dir, path));
    return content === null ? [] : [{ path, content }];
  });
}

export type MissesOptions = {
  readonly root: string;
  readonly run: boolean;
  readonly base?: string | undefined;
  readonly repo?: string | undefined;
  readonly now: () => Date;
  readonly env?: NodeJS.ProcessEnv;
};

function describeCandidate(c: MissCandidate): string {
  return `  ${c.id}: PR #${c.pullRequest.number}（Issue #${c.issue.number} ${c.issue.title}）${MISS_KIND_LABELS[c.kind]}、直したコミット ${c.fixCommits.length} 件、読んだレビュー ${c.reviews.length} 件${c.ignoredReviews > 0 ? `（権限のない ${c.ignoredReviews} 件は読まない）` : ""}`;
}

export async function missesCommand(options: MissesOptions, output: Output): Promise<number> {
  const env = options.env ?? process.env;
  const info = inspectRepository(options.root);
  if (!info.ok) {
    output.stderr(`okloom misses: ${info.reason}\n`);
    return 1;
  }
  const resolved = resolveBaseBranch(info.top, { base: options.base, repo: options.repo, env });
  if (!resolved.ok) {
    output.stderr(`okloom misses: ${baseBranchHint(resolved.reason)}\n`);
    return 1;
  }
  const base = resolved.branch;
  output.stdout(`ベースのブランチ: ${REMOTE}/${base}（${resolved.source}）\n`);
  let runsDir: string;
  try {
    runsDir = runsDirOf(info.top);
  } catch (error) {
    output.stderr(`okloom misses: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  const { runs, skipped } = readRunRecords(runsDir);
  for (const s of skipped) {
    output.stderr(
      `読み飛ばしました: ${s.runId}/${s.file}${s.line === null ? "" : `:${s.line}`}: ${s.reason}\n`,
    );
  }
  const read = readBaseCommits(info.top, base, true);
  if (read.warning !== null) output.stderr(`okloom misses: ${read.warning}\n`);
  const forge = openForge({ cwd: info.top, repo: options.repo, env });
  let collected: CollectResult;
  try {
    collected = collectCandidates({
      top: info.top,
      projectDir: info.rootInRepo,
      base,
      runs: runs.map((l) => l.run),
      baseCommits: read.commits,
      forge,
    });
  } catch (error) {
    output.stderr(
      `okloom misses: 見落としの候補を集められません: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
  for (const w of collected.warnings) output.stderr(`okloom misses: ${w}\n`);
  const { candidates } = collected;
  const pullRequests = new Set(candidates.map((c) => c.pullRequest.number));
  output.stdout(
    [
      `Okloom のマージした PR ${collected.mergedPullRequests} 件から、見落としの候補 ${candidates.length} 件（PR ${pullRequests.size} 件）を集めました${candidates.length === 0 ? "" : ":"}`,
      ...candidates.map(describeCandidate),
      "",
    ].join("\n"),
  );
  if (pullRequests.size < MIN_SOURCE_PULL_REQUESTS) {
    output.stdout(
      `見落としのある PR が ${MIN_SOURCE_PULL_REQUESTS} 件に足りないので、ルールの案は作りません（claude は起動しません）。\n`,
    );
    return 0;
  }

  if (!options.run) {
    output.stdout(
      [
        "--run を付けると:",
        `  1. ${REMOTE}/${base} から、一時的な git worktree（OS の一時ディレクトリの下）に作業ブランチ okloom/misses-<時刻>-<乱数> を作る。手元の作業ツリーとブランチは変えない`,
        `  2. claude を読み取りだけのツール（${TOOLS.join("・")}）で 1 回起動し、同じ種類が ${MIN_SOURCE_PULL_REQUESTS} 件以上の PR で起きている見落としのルールの案と、差分から読み取れるきっかけを JSON で受け取る（費用の上限 $${DEFAULT_PROPOSAL_BUDGET_USD}）`,
        `  3. 案を決定論でふるう：元になった PR が ${MIN_SOURCE_PULL_REQUESTS} 件以上か、きっかけが元の差分すべてに当たるか、${REMOTE}/${base} の直近 ${CORPUS_LIMIT} 件のコミット（正しい変更）といまのコードに当たらないか`,
        `  4. 残った案ごとに、観点（${REFUTATION_VIEWPOINTS.map((v) => v.label).join("・")}）の違う 3 体の claude を別々に起動して反証を試みさせる（1 体の費用の上限 $${DEFAULT_REFUTATION_BUDGET_USD}）。1 体でも反証したか、答えを確かめられなければ落とす`,
        `  5. 耐えた案を ${RULES_FILE} に足してコミットし、${REMOTE} に push して PR を作る。PR には ${LABEL_NEEDS_REVIEW} を付け、自動マージしない。耐えた案がなければ何も push しない`,
        "",
        "計画だけを示しました（何も書いていません）。案を作るなら --run を付けてください。",
        "",
      ].join("\n"),
    );
    return 0;
  }

  const fetched = git(["fetch", "--quiet", REMOTE, base], info.top);
  if (!fetched.ok) {
    output.stderr(`okloom misses: ${REMOTE} から ${base} を取得できません: ${fetched.err}\n`);
    return 1;
  }
  const baseRef = `refs/remotes/${REMOTE}/${base}`;
  const baseCommit = mustGit(["rev-parse", "--verify", `${baseRef}^{commit}`], info.top);
  const now = options.now();
  const branch = `okloom/misses-${stamp(now)}-${randomBytes(3).toString("hex")}`;
  const scratch = mkdtempSync(join(tmpdir(), "okloom-misses-"));
  const worktree = join(scratch, "worktree");
  const added = git(["worktree", "add", "--quiet", "-b", branch, worktree, baseCommit], info.top);
  if (!added.ok) {
    rmSync(scratch, { recursive: true, force: true });
    output.stderr(`okloom misses: 一時的な worktree を作れません: ${added.err}\n`);
    return 1;
  }
  let pushed = false;
  try {
    const dir = info.rootInRepo === "." ? worktree : join(worktree, info.rootInRepo);
    output.stdout(
      `作業ブランチ ${branch} を ${REMOTE}/${base}（${baseCommit.slice(0, 12)}）から作りました\n`,
    );
    const rulesPath = join(dir, RULES_FILE);
    const rulesText = existsSync(rulesPath) ? readFileSync(rulesPath, "utf8") : null;
    const existingRules = existingRuleTexts(rulesText);

    output.stdout(
      `claude に見落としの候補 ${candidates.length} 件からルールの案を作らせています（読み取りだけ）…\n`,
    );
    const proposal = await runClaude({
      cwd: dir,
      prompt: buildProposalPrompt(candidates, info.rootInRepo, existingRules),
      timeoutMs: DEFAULT_PROPOSAL_TIMEOUT_MS,
      tools: TOOLS,
      allowedTools: TOOLS,
      permissionMode: "dontAsk",
      jsonSchema: PROPOSAL_SCHEMA,
      settingSources: ["user"],
      strictMcpConfig: true,
      maxBudgetUsd: DEFAULT_PROPOSAL_BUDGET_USD,
      env,
    });
    if (!proposal.ok) {
      output.stderr(
        `okloom misses: claude が案を返しませんでした: ${proposal.reason}\n何も push していません。\n`,
      );
      return 1;
    }
    let costUsd = proposal.output.costUsd;
    const drafts = parseProposalDraft(
      proposal.output.structuredOutput,
      candidates.map((c) => c.id),
    );
    if (!drafts.ok) {
      output.stderr(
        `okloom misses: claude の案の形が違うので使いません。何も push していません:\n${drafts.problems.map((p) => `  - ${p}\n`).join("")}`,
      );
      return 1;
    }
    if (drafts.value.length === 0) {
      output.stdout("claude はルールの案を出しませんでした。何も push していません。\n");
      return 0;
    }

    const byId = new Map(
      candidates.map((c) => [
        c.id,
        { candidate: c, files: projectFiles(parseDiff(c.missDiff), info.rootInRepo) },
      ]),
    );
    const corpus = readCorpus({
      top: info.top,
      ref: baseRef,
      projectDir: info.rootInRepo,
      baseCommits: read.commits,
      candidates,
    });
    const code = readCode(dir);
    const outcomes: MissRuleOutcome[] = [];
    for (const draft of drafts.value) {
      const screen = screenDraft(draft, byId, corpus, code, existingRules);
      if (!screen.passed) {
        outcomes.push({
          draft,
          screen,
          refutations: [],
          survived: false,
          problems: screen.problems,
        });
        output.stdout(`  ${draft.id}: ふるいで落としました（${screen.problems.join("。")}）\n`);
        continue;
      }
      const sources = draft.sources.flatMap((id) => {
        const found = byId.get(id);
        return found === undefined ? [] : [found.candidate];
      });
      const refutations: Refutation[] = [];
      for (const viewpoint of REFUTATION_VIEWPOINTS) {
        output.stdout(`  ${draft.id}: 反証（${viewpoint.label}）の claude を起動しています…\n`);
        const run = await runClaude({
          cwd: dir,
          prompt: buildRefutationPrompt(viewpoint.id, draft, sources, screen, info.rootInRepo),
          timeoutMs: DEFAULT_REFUTATION_TIMEOUT_MS,
          tools: TOOLS,
          allowedTools: TOOLS,
          permissionMode: "dontAsk",
          jsonSchema: REFUTATION_SCHEMA,
          settingSources: ["user"],
          strictMcpConfig: true,
          maxBudgetUsd: DEFAULT_REFUTATION_BUDGET_USD,
          env,
        });
        costUsd += run.output?.costUsd ?? 0;
        const parsed = run.ok
          ? parseRefutation(run.output.structuredOutput)
          : { ok: false as const };
        refutations.push(
          parsed.ok
            ? {
                viewpoint: viewpoint.id,
                answered: true,
                refuted: parsed.refuted,
                reason: parsed.reason,
                counterexample: parsed.counterexample,
                costUsd: run.output?.costUsd ?? 0,
              }
            : {
                viewpoint: viewpoint.id,
                answered: false,
                refuted: false,
                reason: run.ok ? "答えの形が違う" : run.reason,
                counterexample: null,
                costUsd: run.output?.costUsd ?? 0,
              },
        );
      }
      const judged = judgeRefutations(refutations);
      outcomes.push({
        draft,
        screen,
        refutations,
        survived: judged.survived,
        problems: judged.problems,
      });
      output.stdout(
        `  ${draft.id}: ${judged.survived ? "3 体とも反証できませんでした（耐えた）" : `落としました（${judged.problems.join("。")}）`}\n`,
      );
    }

    const survivors = outcomes.filter((o) => o.survived);
    if (survivors.length === 0) {
      output.stdout(
        `反証に耐えた案はありませんでした。何も push していません（claude の費用 $${costUsd.toFixed(2)}）。\n`,
      );
      return 0;
    }
    writeInside(
      worktree,
      rulesPath,
      appendMissRules(rulesText, survivors, candidates, now.toISOString().slice(0, 10)),
    );
    const rulesInRepo = info.rootInRepo === "." ? RULES_FILE : `${info.rootInRepo}/${RULES_FILE}`;
    mustGit(["add", "--", rulesInRepo], worktree);
    mustGit(
      ["commit", "--quiet", "-m", "Okloom の見落としからのルールの案（okloom misses --run）"],
      worktree,
    );
    // push した後に組み立てで落ちて、PR のないブランチが残らないようにする
    const body = withHiddenSection(
      formatMissesPullRequestBody({
        projectPath: info.rootInRepo,
        base: { branch: base, commit: baseCommit },
        candidates,
        outcomes,
        costUsd,
      }),
      worktree,
      baseCommit,
      commitIdOf(worktree, "HEAD"),
    );
    const pushResult = git(["push", "--quiet", REMOTE, `HEAD:refs/heads/${branch}`], worktree);
    if (!pushResult.ok) {
      output.stderr(
        `okloom misses: ${REMOTE} に push できません: ${pushResult.err}\n作業ブランチ ${branch} は手元に残しました。\n`,
      );
      return 1;
    }
    pushed = true;
    let url: string;
    try {
      forge.ensureLabels();
      url = forge.createPullRequest({
        base,
        head: branch,
        title: `Okloom の見落としからのルールの案（${survivors.length} 件）`,
        body,
        labels: [LABEL_NEEDS_REVIEW],
      });
    } catch (error) {
      output.stderr(
        `okloom misses: ブランチ ${branch} は push しましたが、PR を作れませんでした: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      return 1;
    }
    output.stdout(
      `反証に耐えた案 ${survivors.length} 件を ${rulesInRepo} に足した PR を作りました（${LABEL_NEEDS_REVIEW}。自動マージしません。人が確かめてマージするまで効きません）: ${url}\n`,
    );
    return 0;
  } catch (error) {
    output.stderr(
      `okloom misses: ${error instanceof ForgeError || error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  } finally {
    discardScratchWorktree(info.top, worktree, scratch);
    const unpushedCommit =
      !pushed && git(["rev-list", "-1", `${baseCommit}..${branch}`], info.top).out.trim() !== "";
    if (!unpushedCommit) git(["branch", "-D", branch], info.top);
  }
}

/** `okloom misses ...` の入口 */
export function missesEntry(args: readonly string[], output: Output): Promise<number> | number {
  let values: {
    root?: string | undefined;
    base?: string | undefined;
    repo?: string | undefined;
    run?: boolean | undefined;
    help?: boolean | undefined;
  };
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        root: { type: "string" },
        base: { type: "string" },
        repo: { type: "string" },
        run: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    output.stderr(
      `okloom misses: ${error instanceof Error ? error.message : String(error)}\n\n${MISSES_HELP}`,
    );
    return 1;
  }
  if (values.help === true) {
    output.stdout(MISSES_HELP);
    return 0;
  }
  return missesCommand(
    {
      root: resolve(values.root ?? process.cwd()),
      run: values.run === true,
      base: values.base,
      repo: values.repo,
      now: () => new Date(),
    },
    output,
  );
}
