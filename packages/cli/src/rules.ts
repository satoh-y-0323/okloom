/**
 * `okloom rules`：利用者が自然言語で書いたルール（`<プロジェクト>/.okloom/rules.md`）を、機械で判定できるもの
 * （自作のチェック・hook・リンターの設定）と判断が要るもの（スキル・信頼性チェックリスト）に振り分けた案を作り、
 * PR にして人に回す（docs/decisions.md「M4 #122」）。
 *
 * - `okloom rules` だけなら、読んだルールと、`--run` で何をするかの計画を示すだけで、何も動かさず何も書かない
 * - `--run` を付けたときだけ、origin のベースのブランチから一時的な worktree に作業ブランチを作り、手元の
 *   ルールのファイルを写し、claude（読み取りだけ）に振り分けを決まった形の JSON で返させる。形を確かめ、
 *   機械で判定できるものの例を実際にチェックにかけ、例のとおりに効いたものだけを、承認された後に効くファイル
 *   （`.okloom/rule-checks.json`・設定の check と protectedPaths・スキル）にしてコミットし、push して PR を作る
 *   （`okloom:needs-review` を付け、自動マージしない）。手元の作業ツリーとブランチは変えない
 * - `okloom rules check`：承認された自作のチェックを動かす（rule-checks.ts）
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, resolve } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { baseBranchHint, resolveBaseBranch } from "./base-branch.ts";
import { formatterCommands } from "./baseline-format.ts";
import { type ClaudeRun, runClaude } from "./claude.ts";
import type { Output } from "./cli.ts";
import { commitIdOf } from "./commit-view.ts";
import { CONFIG_FILE, ConfigError, e2eTestsJudged, parseConfig } from "./config.ts";
import { LABEL_NEEDS_REVIEW } from "./forge.ts";
import { withHiddenSection } from "./hidden-changes.ts";
import { openForge } from "./open-forge.ts";
import { type Executor, inspectRepository, outcomeOf, shellExecutor } from "./readiness.ts";
import { isPlainFileInside } from "./real-path.ts";
import {
  formatViolations,
  listFiles,
  RULE_CHECKS_FILE,
  RULES_CHECK_COMMAND,
  renderRuleChecks,
  rulesCheckCommand,
  runChecks,
} from "./rule-checks.ts";
import {
  buildProposal,
  buildRulesPrompt,
  formatRulesPullRequestBody,
  KIND_LABELS,
  parseRules,
  parseRulesDraft,
  RULES_FILE,
  RULES_SCHEMA,
  RULES_SKILL_FILE,
  type RulesFile,
  renderRuleChecksFile,
  renderRulesSkill,
  updateConfigText,
} from "./rule-sorting.ts";
import { removeInside, writeInside } from "./safe-write.ts";
import { runGit } from "./worktree-guard.ts";
import { dropLinks, removeCreatedPath } from "./worktree-links.ts";
import { discardScratchWorktree } from "./worktree-removal.ts";

const REMOTE = "origin";
/** claude の時間の上限の既定値（ミリ秒） */
export const DEFAULT_RULES_TIMEOUT_MS = 20 * 60_000;
/** claude の費用の上限の既定値（USD） */
export const DEFAULT_RULES_BUDGET_USD = 5;
const RULES_TOOLS = ["Read", "Grep", "Glob"];

export const RULES_HELP = `使い方: okloom rules [オプション]
       okloom rules check [オプション]

利用者が自然言語で書いたルール（プロジェクトの ${RULES_FILE}）を、機械で判定できるものと
判断が要るものに振り分けた案を作り、PR にして人に回す。承認（マージ）されるまで、どれも効かない。

ルールの書き方:
  ${RULES_FILE} に、行頭の箇条書き（- ルール）で 1 つずつ書く。字下げした続きの行は同じルールに入る。
  見出しはルールの分類として残る。それ以外の段落・コードブロック・HTML のコメントは読み飛ばす。

振り分け（claude が決め、Okloom が確かめる）:
  機械で判定できる
    自作のチェック  対象のファイル（glob）の中身を正規表現で調べる。${RULE_CHECKS_FILE} に書き、
                    設定の check の ${RULES_CHECK_COMMAND} で効く
    hook            作業役が書き込んではいけない場所。設定の protectedPaths に足し、PreToolUse hook で効く
    リンターの設定  案と例を PR の本文に示すだけ（設定ファイルは書き換えない。人が入れる）
  判断が要る
    スキルの項目・信頼性チェックリストの項目  ${RULES_SKILL_FILE} に書く
  機械で判定できるものには、通る例と落ちる例を付けさせる。自作のチェックと hook は Okloom が例を
  実際にチェックにかけ、例のとおりに効いたものだけを採用する。

okloom rules        読んだルールと、--run で何をするかの計画を示す（何も動かさず、何も書かない）
okloom rules --run  origin のベースのブランチから一時的な worktree に作業ブランチを作り、手元の
                    ${RULES_FILE} を写して、claude（読み取りだけ）に振り分けさせる。確かめたものを
                    コミットして push し、PR を作る（${LABEL_NEEDS_REVIEW} を付け、自動マージしない）。
                    手元の作業ツリーとブランチは変えない。ベースのブランチに ${CONFIG_FILE} が要る
okloom rules check  承認された自作のチェックを動かす（okloom rules check --help）

終了コード: 0 = 計画を示した・PR を作った・変わらなかった、1 = 失敗した

オプション:
  --root <dir>    プロジェクトのディレクトリ（既定は今のディレクトリ）
  --base <branch> PR のベース（既定は origin の既定のブランチ。refs/remotes/origin/HEAD がなければ git ls-remote・gh で調べる）
  --repo <o/r>    PR を作るリポジトリ（既定は環境変数 GH_REPO か origin から決める）
  --run           計画どおりに振り分けて PR を作る
  -h, --help      この説明を表示する
`;

function git(args: readonly string[], cwd: string): { ok: boolean; out: string; err: string } {
  const result = runGit(["-c", "core.quotepath=off", ...args], {
    cwd,
  });
  return {
    ok: result.error === undefined && result.status === 0,
    out: (result.stdout ?? "").trim(),
    err: (result.stderr ?? "").trim() || (result.error?.message ?? ""),
  };
}

function mustGit(args: readonly string[], cwd: string): string {
  const result = git(args, cwd);
  if (!result.ok) throw new Error(`git ${args.join(" ")} が失敗しました: ${result.err}`);
  return result.out;
}

export function stamp(date: Date): string {
  return date
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
}

export type RulesOptions = {
  readonly root: string;
  readonly run: boolean;
  readonly base?: string | undefined;
  readonly repo?: string | undefined;
  readonly now: () => Date;
  readonly env?: NodeJS.ProcessEnv;
  /** 整形のコマンドを動かす関数。テストで差し替える。既定は shell で動かす */
  readonly executor?: (logDir: string) => Executor;
};

function readText(path: string): string | null {
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

/** Okloom のファイルを書く（消す）。前の中身と比べて置き方を返す */
function put(worktree: string, dir: string, path: string, text: string | null): RulesFile | null {
  const target = join(dir, path);
  const before = readText(target);
  if (text === null) {
    if (before === null) return null;
    removeInside(worktree, target);
    return { path, placement: "removed" };
  }
  if (before !== null && before.replaceAll("\r\n", "\n") === text)
    return { path, placement: "unchanged" };
  writeInside(worktree, target, text);
  return { path, placement: before === null ? "create" : "updated" };
}

/**
 * Okloom が書いた JSON を、プロジェクトの整形のコマンド（`.okloom/readiness.json` で「ファイルを書き換える」と
 * したもの。M3 #104・#111 と同じ）で整える。Okloom のファイル以外への変更は戻し、整形で値が変わった JSON は
 * Okloom が書いた中身に戻す。worktree と ours は worktree のルートからのパス
 */
async function formatOurs(
  worktree: string,
  projectDir: string,
  ours: readonly string[],
  execute: Executor,
): Promise<string> {
  const formatters = formatterCommands(worktree, projectDir);
  if (formatters.commands.length === 0) {
    return `整形のコマンドがないので、Okloom の書き方のまま置いた（${formatters.reason ?? "理由なし"}）。`;
  }
  const existing = ours.filter((f) => existsSync(join(worktree, f)));
  const written = new Map(existing.map((f) => [f, readFileSync(join(worktree, f), "utf8")]));
  mustGit(["add", "--", ...existing], worktree);
  const untracked = () =>
    mustGit(["ls-files", "--others", "--exclude-standard", "-z"], worktree)
      .split("\0")
      .filter((f) => f !== "");
  const before = new Set(untracked());
  const results: string[] = [];
  for (const command of formatters.commands) {
    const attempt = await execute(command, join(worktree, projectDir), formatters.timeoutMs);
    results.push(`${command}（${outcomeOf(attempt)}）`);
  }
  dropLinks(worktree);
  const others = mustGit(["diff", "--name-only", "-z"], worktree)
    .split("\0")
    .filter((f) => f !== "" && !ours.includes(f));
  if (others.length > 0) mustGit(["checkout", "--", ...others], worktree);
  for (const created of untracked().filter((f) => !before.has(f))) {
    removeCreatedPath(worktree, created, before);
  }
  const restored: string[] = [];
  for (const [file, text] of written) {
    if (!file.endsWith(".json")) continue;
    // 整形のコマンドがリンクなどに替えたものは読まない
    const made = join(worktree, file);
    const now = isPlainFileInside(worktree, made) ? readFileSync(made, "utf8") : "";
    let same = false;
    try {
      same = isDeepStrictEqual(JSON.parse(now), JSON.parse(text));
    } catch {
      same = false;
    }
    if (!same) {
      writeInside(worktree, file, text);
      restored.push(file);
    }
  }
  return `プロジェクトの整形のコマンドで、Okloom が書いた JSON を整えた: ${results.join("、")}${restored.length === 0 ? "" : `。値が変わった・読めなくなったので整形を捨てたもの: ${restored.join("、")}`}。`;
}

function inRepo(rootInRepo: string, file: string): string {
  return rootInRepo === "." ? file : posix.join(rootInRepo, file);
}

export async function rulesCommand(options: RulesOptions, output: Output): Promise<number> {
  const env = options.env ?? process.env;
  const rulesText = readText(join(options.root, RULES_FILE));
  if (rulesText === null) {
    output.stderr(
      `okloom rules: ${RULES_FILE} がありません。ルールを行頭の箇条書き（- ルール）で書いてください\n`,
    );
    return 1;
  }
  const parsed = parseRules(rulesText);
  if (!parsed.ok) {
    output.stderr(`okloom rules: ${parsed.problem}\n`);
    return 1;
  }
  const rules = parsed.rules;
  const info = inspectRepository(options.root);
  if (!info.ok) {
    output.stderr(`okloom rules: ${info.reason}\n`);
    return 1;
  }
  const resolved = resolveBaseBranch(info.top, { base: options.base, repo: options.repo, env });
  const baseLabel = resolved.ok
    ? `${REMOTE}/${resolved.branch}（${resolved.source}）`
    : `${REMOTE} の既定のブランチ（わからないので --base で指定する）`;

  if (!options.run) {
    const lines = [`${RULES_FILE} のルール（${rules.length} 件）:`];
    for (const r of rules) {
      lines.push(
        `  ${r.id}（${r.line} 行目${r.section === null ? "" : `、${r.section}`}）: ${r.text.split("\n")[0]}`,
      );
    }
    lines.push(
      "",
      "--run を付けると:",
      `  1. ${baseLabel} から、一時的な git worktree（OS の一時ディレクトリの下）に作業ブランチ okloom/rules-<時刻>-<乱数> を作る。手元の作業ツリーとブランチは変えない`,
      `  2. 手元の ${RULES_FILE} を worktree に写す`,
      `  3. claude を読み取りだけのツール（${RULES_TOOLS.join("・")}）で 1 回起動し、ルールごとの振り分け（${Object.values(KIND_LABELS).join("・")}）と理由・案・例を JSON で受け取る（費用の上限 $${DEFAULT_RULES_BUDGET_USD}）。形を確かめ、通らなければ何も push しない`,
      "  4. 自作のチェックと hook の例（通る例・落ちる例）を実際にチェックにかけ、例のとおりに効いたものだけを採用する。リンターの設定は案を示すだけ",
      `  5. ${RULE_CHECKS_FILE}・${RULES_SKILL_FILE} を作り直し、${CONFIG_FILE} の check に ${RULES_CHECK_COMMAND} を、protectedPaths に hook のパスを足す（すでにある値は変えない）`,
      `  6. いまのコードを採用したチェックにかけ、違反があれば PR の本文に書く`,
      `  7. コミットして ${REMOTE} に push し、PR を作る。PR には ${LABEL_NEEDS_REVIEW} を付け、自動マージしない`,
      "",
      "計画だけを示しました（何も書いていません）。振り分けるなら --run を付けてください。",
      "",
    );
    output.stdout(lines.join("\n"));
    return 0;
  }

  if (!resolved.ok) {
    output.stderr(`okloom rules: ${baseBranchHint(resolved.reason)}\n`);
    return 1;
  }
  const base = resolved.branch;
  output.stdout(`ベースのブランチ: ${baseLabel}\n`);
  const fetched = git(["fetch", "--quiet", REMOTE, base], info.top);
  if (!fetched.ok) {
    output.stderr(`okloom rules: ${REMOTE} から ${base} を取得できません: ${fetched.err}\n`);
    return 1;
  }
  const baseCommit = mustGit(
    ["rev-parse", "--verify", `refs/remotes/${REMOTE}/${base}^{commit}`],
    info.top,
  );
  const now = options.now();
  const branch = `okloom/rules-${stamp(now)}-${randomBytes(3).toString("hex")}`;
  const scratch = mkdtempSync(join(tmpdir(), "okloom-rules-"));
  const worktree = join(scratch, "worktree");
  const added = git(["worktree", "add", "--quiet", "-b", branch, worktree, baseCommit], info.top);
  if (!added.ok) {
    rmSync(scratch, { recursive: true, force: true });
    output.stderr(`okloom rules: 一時的な worktree を作れません: ${added.err}\n`);
    return 1;
  }
  let pushed = false;
  try {
    const dir = info.rootInRepo === "." ? worktree : join(worktree, info.rootInRepo);
    const configText = readText(join(dir, CONFIG_FILE));
    if (configText === null) {
      output.stderr(
        `okloom rules: ${REMOTE}/${base} に ${inRepo(info.rootInRepo, CONFIG_FILE)} がないので、チェックを効かせられません。先に okloom init --project-layer --run の PR をマージしてください\n`,
      );
      return 1;
    }
    let e2eTests: readonly string[];
    try {
      const config = parseConfig(configText, CONFIG_FILE);
      // 評価役が判定する E2E のテストの置き場所は、hook が止めない（docs/decisions.md「M4 #88」）
      e2eTests = e2eTestsJudged(config) ? config.e2e.tests : [];
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      output.stderr(
        `okloom rules: ${REMOTE}/${base} の ${inRepo(info.rootInRepo, CONFIG_FILE)} が検証に通りません。claude は起動していません:\n${error.problems.map((p) => `  - ${p}\n`).join("")}`,
      );
      return 1;
    }
    output.stdout(
      `作業ブランチ ${branch} を ${REMOTE}/${base}（${baseCommit.slice(0, 12)}）から作りました\n`,
    );
    const files: RulesFile[] = [];
    const rulesFile = put(worktree, dir, RULES_FILE, rulesText.replaceAll("\r\n", "\n"));
    if (rulesFile !== null) files.push(rulesFile);

    output.stdout(`claude に ${rules.length} 件のルールを振り分けさせています（読み取りだけ）…\n`);
    const run: ClaudeRun = await runClaude({
      cwd: dir,
      prompt: buildRulesPrompt(rules, info.rootInRepo, e2eTests),
      timeoutMs: DEFAULT_RULES_TIMEOUT_MS,
      tools: RULES_TOOLS,
      allowedTools: RULES_TOOLS,
      permissionMode: "dontAsk",
      jsonSchema: RULES_SCHEMA,
      settingSources: ["user"],
      strictMcpConfig: true,
      maxBudgetUsd: DEFAULT_RULES_BUDGET_USD,
      env,
    });
    if (!run.ok) {
      output.stderr(
        `okloom rules: claude が振り分けを返しませんでした: ${run.reason}\n何も push していません。\n`,
      );
      return 1;
    }
    const draft = parseRulesDraft(
      run.output.structuredOutput,
      rules.map((r) => r.id),
    );
    if (!draft.ok) {
      output.stderr(
        `okloom rules: claude の振り分けの形が違うので使いません。何も push していません:\n${draft.problems.map((p) => `  - ${p}\n`).join("")}`,
      );
      return 1;
    }
    const proposal = buildProposal(rules, draft.value, e2eTests);
    for (const p of proposal.rules) {
      output.stdout(
        `  ${p.rule.id}: ${KIND_LABELS[p.sorted.kind]}${p.verification.status === "failed" ? "（例のとおりにならないので採用しない）" : p.verification.status === "verified" ? "（例のとおりに効いた）" : ""}\n`,
      );
    }

    // いまのコード（ベースのブランチ）を、採用したチェックにかける
    const listed = listFiles(dir);
    const existingViolations = listed.ok
      ? runChecks(dir, listed.files, proposal.checks).violations
      : [];

    const hadChecksFile = existsSync(join(dir, RULE_CHECKS_FILE));
    const checksText =
      proposal.checks.length > 0 || hadChecksFile
        ? renderRuleChecks(renderRuleChecksFile(proposal))
        : null;
    const checksFile = put(worktree, dir, RULE_CHECKS_FILE, checksText);
    if (checksFile !== null) files.push(checksFile);
    const skillFile = put(
      worktree,
      dir,
      RULES_SKILL_FILE,
      renderRulesSkill(proposal, now.toISOString().slice(0, 10)),
    );
    if (skillFile !== null) files.push(skillFile);
    const config = updateConfigText(configText, checksText !== null, proposal.protectedPaths);
    if (!config.ok) {
      output.stderr(`okloom rules: ${config.reason}。何も push していません\n`);
      return 1;
    }
    if (config.text !== null) {
      writeInside(worktree, join(dir, CONFIG_FILE), config.text);
      files.push({ path: CONFIG_FILE, placement: "updated" });
    }
    const ours = files.map((f) => inRepo(info.rootInRepo, f.path));
    const execute = (options.executor ?? shellExecutor)(join(scratch, "logs"));
    const formatNote = await formatOurs(
      worktree,
      info.rootInRepo,
      ours.filter((f) => f.endsWith(".json")),
      execute,
    );

    mustGit(["add", "-A", "--", ...ours], worktree);
    if (git(["diff", "--cached", "--quiet"], worktree).ok) {
      output.stdout(`${REMOTE}/${base} と同じ内容なので、コミットも PR も作りません。\n`);
      return 0;
    }
    mustGit(["commit", "--quiet", "-m", "Okloom のルール変換（okloom rules --run）"], worktree);
    // push した後に組み立てで落ちて、PR のないブランチが残らないようにする
    const body = withHiddenSection(
      formatRulesPullRequestBody({
        projectPath: info.rootInRepo,
        proposal,
        files,
        configChange: config.change,
        existingViolations,
        base: { branch: base, commit: baseCommit },
        claudeCostUsd: run.output.costUsd,
        formatNote,
      }),
      worktree,
      baseCommit,
      commitIdOf(worktree, "HEAD"),
    );
    const pushResult = git(["push", "--quiet", REMOTE, `HEAD:refs/heads/${branch}`], worktree);
    if (!pushResult.ok) {
      output.stderr(
        `okloom rules: ${REMOTE} に push できません: ${pushResult.err}\n作業ブランチ ${branch} は手元に残しました。\n`,
      );
      return 1;
    }
    pushed = true;
    const forge = openForge({ cwd: info.top, repo: options.repo, env });
    let url: string;
    try {
      forge.ensureLabels();
      url = forge.createPullRequest({
        base,
        head: branch,
        title: "Okloom のルール変換：チェック・hook とスキルへの振り分け",
        body,
        labels: [LABEL_NEEDS_REVIEW],
      });
    } catch (error) {
      output.stderr(
        `okloom rules: ブランチ ${branch} は push しましたが、PR を作れませんでした: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      return 1;
    }
    if (proposal.rejected.length > 0) {
      output.stdout(
        `例のとおりにならないので採用しなかったルール: ${proposal.rejected.map((p) => p.rule.id).join("・")}（PR の本文に書きました）\n`,
      );
    }
    if (existingViolations.length > 0) {
      output.stdout(
        `いまのコードに、採用したチェックの違反が ${existingViolations.length} 件あります（PR の本文に書きました）:\n${formatViolations(existingViolations).join("\n")}\n`,
      );
    }
    output.stdout(
      `PR を作りました（${LABEL_NEEDS_REVIEW}。自動マージしません。人が確かめてマージしてください）: ${url}\n`,
    );
    return 0;
  } catch (error) {
    output.stderr(`okloom rules: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  } finally {
    discardScratchWorktree(info.top, worktree, scratch);
    const unpushedCommit =
      !pushed && git(["rev-list", "-1", `${baseCommit}..${branch}`], info.top).out !== "";
    if (!unpushedCommit) git(["branch", "-D", branch], info.top);
  }
}

/** `okloom rules ...` の入口 */
export function rulesEntry(args: readonly string[], output: Output): number | Promise<number> {
  if (args[0] === "check") return rulesCheckCommand(args.slice(1), output);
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
      `okloom rules: ${error instanceof Error ? error.message : String(error)}\n\n${RULES_HELP}`,
    );
    return 1;
  }
  if (values.help === true) {
    output.stdout(RULES_HELP);
    return 0;
  }
  return rulesCommand(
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
