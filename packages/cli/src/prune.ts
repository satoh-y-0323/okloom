/**
 * `okloom prune`：効かなくなった指示（ルール・スキル・エージェントの定義の節や項目）を見つけて、削る案を PR にする
 * （docs/decisions.md「#350」、docs/architecture.md 10 章）。
 *
 * - `okloom prune`（`--run` なし）：origin のベースのブランチのコミットから削る候補（prune-candidates.ts）を並べて
 *   ID を付け、選んだ候補・採点の回数・費用の上限と、過去の採点の記録からの見積もりを出す。claude は起動しない
 * - `--run`：何も外さない基準の版と、選んだ候補を 1 つずつ外した版を、同じ評価セットで `okloom eval` で採点する。
 *   基準の版は全候補で共有し、回ごとに順番を回す。候補ごとに `okloom compare` と同じ比べ方（compareResults）で
 *   比べ、「採用しない方がよい」でなく（どの事例にも回帰がなく、全体の点数が下がらない）、途中で止まった回がなく、
 *   1 つの事例を 3 回以上動かした候補だけを「削ってよい」にする。2 件以上残れば、全部外した版も基準と比べる。
 *   費用の上限（設定の prune.maxCostUsd）を超えそうなら残りの採点を動かさず、終わらなかった候補は「未判定」にする
 * - 削ってよい候補があれば、origin のベースのコミットから候補を外したコミットを作って push し、PR
 *   （okloom:needs-review）を作る。自動マージしない
 * - プロジェクトの指示は、事例のベースのコミットの上で外す（`okloom eval --remove`）。ハーネスの指示（Okloom 自身の
 *   リポジトリのときだけ）は、外したハーネスのコミットを作って取り出し（harness.ts）、そのハーネスで採点する
 * - 記録は `<git の共通ディレクトリ>/okloom/prunes/<ID>/`（prune.json と prune.md、外す候補のファイル、回ごとの採点の結果）
 */

import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { baseBranchHint, resolveBaseBranch } from "./base-branch.ts";
import type { Output } from "./cli.ts";
import {
  type CompareResult,
  compareResults,
  type Decision,
  fisherOneSided,
  harnessMismatches,
  MIN_REPEAT,
  orderOf,
  readComparableEvalResult,
  runEval,
  SIGNIFICANCE_LEVEL,
} from "./compare.ts";
import { ConfigError, type PruneSettings, readResolvedConfigAtRef } from "./config.ts";
import { EVAL_RESULT_FILE, type EvalResult, type EvalRunResult } from "./eval.ts";
import { evalSetProblems, readEvalSet } from "./eval-set.ts";
import { ForgeError, LABEL_NEEDS_REVIEW } from "./forge.ts";
import { HARNESS_REQUIRED_FILE, type PreparedHarness, prepareHarness } from "./harness.ts";
import { openForge } from "./open-forge.ts";
import { mkdirPrivate } from "./private-dir.ts";
import {
  applyRemovals,
  describeCandidate,
  enumerateCandidates,
  type FileChanges,
  type InstructionCandidate,
  instructionRoots,
} from "./prune-candidates.ts";
import { inspectRepository } from "./readiness.ts";
import { evalsDirOf, runsDirOf } from "./records.ts";
import { stamp } from "./rules.ts";
import { newRunId } from "./run.ts";
import { runGit } from "./worktree-guard.ts";

const REMOTE = "origin";
export const PRUNE_RESULT_VERSION = 1;
export const PRUNE_RESULT_FILE = "prune.json";
export const PRUNE_TABLE_FILE = "prune.md";
/** 何も外さない基準の版と、全部外した版の名前（候補の ID と重ならない） */
export const BASELINE_SIDE = "base";
export const COMBINED_SIDE = "all";
/** ハーネスの外した版のコミットを、採点の間だけ指しておく参照の頭 */
const VARIANT_REF_PREFIX = "refs/okloom/prune";

export const PRUNE_HELP = `使い方: okloom prune [オプション]

効かなくなった指示を見つけて、削る案を PR にする。Markdown の指示（プロジェクトの CLAUDE.md と
.claude/skills/<名前>/、Okloom 自身のリポジトリなら plugin/agents と plugin/skills/<名前>/）を、ファイル（スキルは
ディレクトリ）・## の見出しの節・一番上の階層の箇条書きの項目を単位に、1 つずつ外した版を評価セットで採点し、
何も外さない基準の版と比べる。表の行・段落・深い階層の項目は単位にしない。コードの中のプロンプトと組織パックの
スキルは対象にしない。

okloom prune          ${REMOTE} のベースのブランチのコミットから候補を並べ（ID 付き）、選んだ候補・採点の回数・費用の
                     上限・過去の採点の記録からの見積もりを出す。claude は起動せず、何も書かない
okloom prune --run   選んだ候補を 1 つずつ外した版と基準の版を、回ごとに順番を回して okloom eval で採点する。
                     okloom compare と同じ比べ方で、どの事例にも回帰がなく、全体の点数が下がらず、途中で止まった回が
                     なく、1 つの事例を ${MIN_REPEAT} 回以上動かした候補だけを「削ってよい」にする。2 件以上残れば、
                     全部外した版も基準と比べる。削ってよい候補を外したコミットを ${REMOTE} に push し、PR を作る
                     （${LABEL_NEEDS_REVIEW} を付け、自動マージしない）。手元の作業ツリーとブランチは変えない

比べる候補は --candidate <ID> か設定の prune.candidates で選ぶ（ID は okloom prune が出す）。採点の回数・費用の
上限・候補の数の上限は設定の prune（repeat 既定 3・maxCostUsd 既定 $50・maxCandidates 既定 5）で決める。
費用の上限を超えそうなら残りの採点を動かさず、終わらなかった候補は「未判定」にして PR に入れない。

結果は git の共通ディレクトリの下の okloom/prunes/<ID>/ に prune.json と prune.md を書く。

終了コード: 0 = 計画を出した・比べた（削る候補がなくても 0）、1 = 比べられなかった（オプションの誤り・
            候補を選んでいない・採点が失敗した・push や PR の作成が失敗した）

オプション:
  --candidate <ID>   比べる候補（何度でも指定できる。既定: 設定の prune.candidates）
  --case <id>        採点する事例（何度でも指定できる。既定: すべて）
  --project <dir>    リポジトリのルートからのプロジェクトのディレクトリ（既定: いまのディレクトリ）
  --base <branch>    ベースのブランチ（既定: ${REMOTE} の既定のブランチ）
  --repo <owner/name>  PR を作るリポジトリ（既定: ${REMOTE} から決める）
  --run              採点して、削ってよい候補があれば PR を作る
  -h, --help         この説明を表示する

環境変数:
  OKLOOM_HOME       worktree の置き場所（既定: ~/.okloom）
  OKLOOM_CLAUDE     起動する claude のパス（既定: claude）
`;

class PruneError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PruneError";
  }
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

// ---- 純粋な関数 ----

/** 回ごとの順番。基準と候補の並びを、回ごとに 1 つずつ回す（マシンの負荷の変化が 1 つの版にだけ偏らないように） */
export function roundOrder(sides: readonly string[], round: number): string[] {
  if (sides.length === 0) return [];
  const shift = (round - 1) % sides.length;
  return [...sides.slice(shift), ...sides.slice(0, shift)];
}

/** 採点の結果 1 回の費用（実行と criterion の判定） */
export function evalCostUsd(result: EvalResult): number {
  return result.runs.reduce((n, run) => n + run.costUsd + (run.gradingCostUsd ?? 0), 0);
}

/**
 * 基準の版で runs 回のうち matched 回が合ったとき、外した版が何回分下がれば、片側の Fisher の正確検定で
 * 偶然とは言いにくい（p < SIGNIFICANCE_LEVEL）と言えるか。0 回まで下がっても言えなければ null
 */
export function detectableDrop(matched: number, runs: number): number | null {
  for (let drop = 1; drop <= matched; drop++) {
    if (fisherOneSided(matched, runs, matched - drop, runs, "down") < SIGNIFICANCE_LEVEL) {
      return drop;
    }
  }
  return null;
}

export type PruneStatus = "removable" | "keep" | "undecided";
export const STATUS_LABELS: Readonly<Record<PruneStatus, string>> = {
  removable: "削ってよい",
  keep: "残す",
  undecided: "未判定",
};

/** 片方の点数と費用 */
export type VariantSide = {
  readonly matched: number;
  readonly runs: number;
  readonly aborted: number;
  readonly costUsd: number;
  readonly evalIds: readonly string[];
};

/** 基準と、外した版 1 つの比べた結果 */
export type VariantJudgement = {
  readonly status: PruneStatus;
  readonly reasons: readonly string[];
  /** 外した版の点数と費用（採点を始めなければ null） */
  readonly variant: VariantSide | null;
  /** 回帰のあった事例 */
  readonly regressions: readonly string[];
  /** okloom compare と同じ判定（比べられなければ null） */
  readonly decision: Decision | null;
  /** 新（外した版）の点数が基準より低いことの片側の p 値（比べられなければ null） */
  readonly pValueDown: number | null;
  /**
   * プロジェクトの候補を、事例のベースで見つけて外せた実行の数（候補の ID ごと。ハーネスの候補は数えない）。
   * 0 の候補は、評価セットで確かめられない
   */
  readonly applied: Readonly<Record<string, number>>;
};

const sideOf = (results: readonly EvalResult[]): VariantSide => {
  const runs = results.flatMap((r) => r.runs);
  return {
    matched: runs.filter((r) => r.matched).length,
    runs: runs.length,
    aborted: runs.filter((r) => r.outcome === "aborted").length,
    costUsd: results.reduce((n, r) => n + evalCostUsd(r), 0),
    evalIds: results.map((r) => r.evalId),
  };
};

/**
 * 基準の版と外した版の採点の結果を比べて、削ってよいかを決める（純粋な関数）。
 * 削ってよい：okloom compare の判定が「採用しない方がよい」でない（どの事例にも回帰がなく、全体の点数が下がらない）、
 * 途中で止まった回がない、1 つの事例を MIN_REPEAT 回以上動かした、プロジェクトの候補はどこかの事例で外せた。
 * 残す：判定が「採用しない方がよい」。未判定：それ以外（回が足りない・止まった回がある・外せた事例がない）
 */
export function judgeVariant(input: {
  readonly id: string;
  readonly repeat: number;
  readonly baseline: readonly EvalResult[];
  readonly variant: readonly EvalResult[];
  /** 外した候補のうち、プロジェクトのもの（事例のベースで外す）の ID */
  readonly projectIds: readonly string[];
  readonly repoRoot: string;
  readonly projectDir: string;
}): VariantJudgement {
  const applied: Record<string, number> = {};
  for (const id of input.projectIds) {
    applied[id] = input.variant
      .flatMap((r) => r.runs)
      .filter((run: EvalRunResult) => run.removedInstructions?.includes(id) === true).length;
  }
  const empty = {
    variant: input.variant.length === 0 ? null : sideOf(input.variant),
    regressions: [],
    decision: null,
    pValueDown: null,
    applied,
  };
  if (input.baseline.length < input.repeat || input.variant.length < input.repeat) {
    return {
      status: "undecided",
      reasons: [
        `費用の上限に届きそうなので、採点を最後まで動かしていません（基準 ${input.baseline.length}/${input.repeat} 回・外した版 ${input.variant.length}/${input.repeat} 回）`,
      ],
      ...empty,
    };
  }
  const harnessOf = (r: EvalResult) => ({
    ref: r.harness.commit,
    commit: r.harness.commit,
    okloomVersion: r.harness.okloomVersion,
  });
  const comparison: CompareResult = compareResults({
    compareId: input.id,
    repoRoot: input.repoRoot,
    projectDir: input.projectDir,
    harnessRepo: input.repoRoot,
    startedAt: (input.baseline[0] as EvalResult).startedAt,
    finishedAt: (input.variant[input.variant.length - 1] as EvalResult).finishedAt,
    repeat: input.repeat,
    order: orderOf(input.repeat),
    harness: {
      old: harnessOf(input.baseline[0] as EvalResult),
      new: harnessOf(input.variant[0] as EvalResult),
    },
    results: { old: input.baseline, new: input.variant },
  });
  const base = {
    variant: sideOf(input.variant),
    regressions: comparison.regressions,
    decision: comparison.verdict.decision,
    pValueDown: comparison.significance.pValueDown,
    applied,
  };
  const score = `基準 ${comparison.old.matched}/${comparison.old.runs}・外した版 ${comparison.new.matched}/${comparison.new.runs}`;
  if (comparison.old.aborted > 0 || comparison.new.aborted > 0) {
    return {
      status: "undecided",
      reasons: [
        `途中で止まった回があります（基準 ${comparison.old.aborted} 回・外した版 ${comparison.new.aborted} 回）。環境のせいなら直してから比べ直す`,
      ],
      ...base,
    };
  }
  if (comparison.verdict.decision === "reject") {
    return {
      status: "keep",
      reasons: [`効いています（${score}）`, ...comparison.verdict.reasons],
      ...base,
    };
  }
  const missing = input.projectIds.filter((id) => applied[id] === 0);
  if (missing.length > 0) {
    return {
      status: "undecided",
      reasons: [
        `どの事例のベースのコミットにもない指示です（${missing.join("、")}）。評価セットで確かめられません`,
      ],
      ...base,
    };
  }
  if (input.repeat < MIN_REPEAT) {
    return {
      status: "undecided",
      reasons: [`1 つの事例を ${MIN_REPEAT} 回以上動かしていないので、判断できません（${score}）`],
      ...base,
    };
  }
  return {
    status: "removable",
    reasons: [`回帰がなく、点数が下がりません（${score}）`],
    ...base,
  };
}

/** 過去の採点の記録からの、事例 1 件を 1 回解かせる費用と時間 */
export type EvalHistory = {
  readonly runs: number;
  readonly meanCostUsd: number;
  readonly meanDurationMs: number;
};

/** 見積もり（純粋な関数）。過去の記録がなければ null */
export function estimatePrune(input: {
  readonly candidates: number;
  readonly cases: number;
  readonly repeat: number;
  readonly history: EvalHistory | null;
}): {
  readonly runs: number;
  readonly combinedRuns: number;
  readonly costUsd: number | null;
  readonly durationMs: number | null;
} {
  const runs = (input.candidates + 1) * input.cases * input.repeat;
  const combinedRuns = input.candidates >= 2 ? input.cases * input.repeat : 0;
  const all = runs + combinedRuns;
  return {
    runs,
    combinedRuns,
    costUsd: input.history === null ? null : all * input.history.meanCostUsd,
    durationMs: input.history === null ? null : all * input.history.meanDurationMs,
  };
}

/** 候補 1 つの結末 */
export type CandidateOutcome = VariantJudgement & {
  readonly candidate: InstructionCandidate;
};

/** prune.json の形 */
export type PruneResult = {
  readonly version: typeof PRUNE_RESULT_VERSION;
  readonly pruneId: string;
  readonly repoRoot: string;
  readonly projectDir: string;
  readonly base: { readonly branch: string; readonly commit: string };
  /** 採点したハーネス：snapshot はベースのコミットから取り出した（Okloom 自身のリポジトリ）、running は動いている CLI */
  readonly harness: { readonly source: "snapshot" | "running"; readonly commit: string | null };
  readonly repeat: number;
  readonly cases: readonly string[];
  readonly maxCostUsd: number;
  readonly costUsd: number;
  /** 費用の上限に届きそうで、採点を途中でやめた */
  readonly stoppedByBudget: boolean;
  readonly startedAt: string;
  readonly finishedAt: string;
  /** 基準の版（採点を始めなければ null） */
  readonly baseline: VariantSide | null;
  /** 基準の点数から、何回分の悪化なら見分けられるか（見分けられなければ null） */
  readonly detectableDrop: number | null;
  readonly candidates: readonly CandidateOutcome[];
  /** 全部外した版（削ってよい候補が 2 件以上のときだけ。ほかは null） */
  readonly combined: (VariantJudgement & { readonly ids: readonly string[] }) | null;
  /** PR で外した候補の ID */
  readonly removed: readonly string[];
  readonly pullRequest: string | null;
};

/** 削る PR に入れる候補（純粋な関数）。全部外した版を比べたなら、それが削ってよいときだけ */
export function removedIds(
  candidates: readonly CandidateOutcome[],
  combined: PruneResult["combined"],
): string[] {
  const removable = candidates.filter((c) => c.status === "removable").map((c) => c.candidate.id);
  if (removable.length >= 2 && combined?.status !== "removable") return [];
  return removable;
}

/**
 * 選んだ候補のうち、削ると決まったもの（`removedIds` の ID）だけをファイルから外す（純粋な関数）。PR のコミットの中身。
 * 選んだが残すと決まった候補は、ファイルに元のまま残る
 */
export function pullRequestChanges(
  files: ReadonlyMap<string, string>,
  selected: readonly InstructionCandidate[],
  ids: readonly string[],
): { readonly removed: readonly InstructionCandidate[]; readonly changes: FileChanges } {
  const removed = selected.filter((c) => ids.includes(c.id));
  return { removed, changes: applyRemovals(files, removed).changes };
}

const usd = (value: number): string => `$${value.toFixed(2)}`;
const cell = (text: string): string => text.replaceAll("|", "\\|").replaceAll("\n", " ");
const score = (side: VariantSide | null): string =>
  side === null ? "-" : `${side.matched}/${side.runs}`;
function minutes(ms: number): string {
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)} 分 ${total % 60} 秒`;
}

/** 結果の表（prune.md と PR の本文の中身。純粋な関数） */
export function formatPruneTable(result: PruneResult): string {
  const lines: string[] = [
    `# 効かない指示を削る（okloom prune ${result.pruneId}）`,
    "",
    `- ベース: ${REMOTE}/${result.base.branch}（${result.base.commit.slice(0, 12)}）`,
    `- プロジェクト: ${result.projectDir}`,
    `- 採点したハーネス: ${result.harness.source === "snapshot" ? `ベースのコミットから取り出したもの（${(result.harness.commit ?? "").slice(0, 12)}）` : "動いている okloom"}`,
    `- 事例: ${result.cases.length === 0 ? "すべて" : result.cases.join("、")}。1 つの事例を各版 ${result.repeat} 回`,
    `- 費用: ${usd(result.costUsd)}（上限 ${usd(result.maxCostUsd)}）${result.stoppedByBudget ? "。上限に届きそうなので、残りの採点を動かしていません" : ""}`,
    `- 基準（何も外さない版）: ${score(result.baseline)}${result.baseline === null ? "" : `（途中で止まった回 ${result.baseline.aborted}）`}`,
  ];
  if (result.baseline !== null) {
    lines.push(
      result.detectableDrop === null
        ? `- この回数で見分けられる悪化: 基準の ${score(result.baseline)} から 0 回まで下がっても、偶然と見分けられません（片側の Fisher の正確検定、p < ${SIGNIFICANCE_LEVEL}）。回数を増やすか、事例を足してください`
        : `- この回数で見分けられる悪化: 基準の ${score(result.baseline)} から ${result.detectableDrop} 回分以上下がれば見分けられます（片側の Fisher の正確検定、p < ${SIGNIFICANCE_LEVEL}）。それより小さい悪化は見分けられないので、「削ってよい」は「この評価セットとこの回数では悪くならなかった」という意味です`,
    );
  }
  lines.push(
    "",
    "## 候補ごと",
    "",
    "| ID | 指示 | 判定 | 外した版 | 回帰のあった事例 | 費用 | 理由 |",
    "|---|---|---|---:|---|---:|---|",
    ...result.candidates.map(
      (c) =>
        `| ${c.candidate.id} | ${cell(describeCandidate(c.candidate).slice(c.candidate.id.length).trim())} | ${STATUS_LABELS[c.status]} | ${score(c.variant)} | ${c.regressions.length === 0 ? "-" : cell(c.regressions.join("、"))} | ${c.variant === null ? "-" : usd(c.variant.costUsd)} | ${cell(c.reasons.join(" "))} |`,
    ),
  );
  if (result.candidates.some((c) => Object.keys(c.applied).length > 0)) {
    lines.push(
      "",
      "プロジェクトの指示は、事例ごとのベースのコミットで同じパスの同じ見出しの節・同じ文の項目を探して外します。外せた実行の数：",
      "",
      ...result.candidates.flatMap((c) =>
        Object.entries(c.applied).map(
          ([id, n]) => `- ${id}: ${n}/${c.variant === null ? 0 : c.variant.runs} 回`,
        ),
      ),
    );
  }
  if (result.combined !== null) {
    lines.push(
      "",
      "## 全部外した版",
      "",
      `削ってよい候補（${result.combined.ids.join("、")}）を全部外した版を、基準と比べました：${STATUS_LABELS[result.combined.status]}（${score(result.combined.variant)}）。${result.combined.reasons.join(" ")}`,
    );
    if (result.combined.status !== "removable") {
      lines.push(
        "",
        "1 つずつなら点数が下がらなくても、まとめて外すと効き方が変わるので、PR は作りません。候補を絞って比べ直してください",
      );
    }
  }
  lines.push(
    "",
    "表の行（1 行が長い指示の表など）・段落・深い階層の項目は、候補の単位にしていません。",
    "",
  );
  return `${lines.join("\n")}\n`;
}

/** PR の本文（純粋な関数） */
export function formatPrunePullRequestBody(result: PruneResult): string {
  return [
    "効かなくなった指示を削る案です（`okloom prune --run`）。外しても評価セットの点数が下がらず、回帰もなかった指示だけを外しています。自動マージしません。",
    "",
    formatPruneTable(result).trimEnd(),
    "",
    "## 確かめること",
    "",
    "- [ ] 外す指示が、評価セットの事例で使われる場面を含んでいるか（評価セットに出てこない場面だけで効く指示なら、外さない）",
    "- [ ] 見分けられる悪化の大きさを読み、この回数で足りるか",
    "- [ ] 外す指示が、人のためのドキュメント（作業役のためではない説明）を兼ねていないか",
    "",
  ].join("\n");
}

/** 計画の表示の見積もりの行（純粋な関数） */
export function formatEstimate(input: {
  readonly candidates: number;
  readonly cases: number;
  readonly settings: PruneSettings;
  readonly history: EvalHistory | null;
  readonly noHistoryReason: string;
}): string[] {
  const estimate = estimatePrune({
    candidates: input.candidates,
    cases: input.cases,
    repeat: input.settings.repeat,
    history: input.history,
  });
  const runs = `事例 ${input.cases} 件 × 各版 ${input.settings.repeat} 回 × （基準 1 ＋ 候補 ${input.candidates}）= ${estimate.runs} 回${estimate.combinedRuns > 0 ? `（2 件以上が残れば、全部外した版の ${estimate.combinedRuns} 回を足す）` : ""}`;
  if (estimate.costUsd === null || estimate.durationMs === null || input.history === null) {
    return [
      `採点の回数: ${runs}`,
      `見積もり: 見積もれません（${input.noHistoryReason}）。費用の上限 ${usd(input.settings.maxCostUsd)} だけで止めます`,
    ];
  }
  return [
    `採点の回数: ${runs}`,
    `見積もり: 最大 ${usd(estimate.costUsd)}・${minutes(estimate.durationMs)}（過去の採点 ${input.history.runs} 回の平均 ${usd(input.history.meanCostUsd)}・${minutes(input.history.meanDurationMs)} から）。費用の上限 ${usd(input.settings.maxCostUsd)}${estimate.costUsd > input.settings.maxCostUsd ? "を超える見込みなので、上限に届きそうになったら残りの採点を動かさず、終わらなかった候補は未判定にします" : ""}`,
  ];
}

// ---- git ----

type GitResult = { ok: boolean; out: string; err: string };

function git(
  args: readonly string[],
  cwd: string,
  options: { input?: string; env?: NodeJS.ProcessEnv; indexFile?: string } = {},
): GitResult {
  const result = runGit(args, {
    cwd,
    input: options.input,
    env: options.env,
    ...(options.indexFile === undefined ? {} : { indexFile: options.indexFile }),
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.error !== undefined) {
    return { ok: false, out: "", err: `git を起動できません: ${result.error.message}` };
  }
  return { ok: result.status === 0, out: result.stdout, err: result.stderr.trim() };
}

function mustGit(
  args: readonly string[],
  cwd: string,
  options: { input?: string; env?: NodeJS.ProcessEnv; indexFile?: string } = {},
): string {
  const result = git(args, cwd, options);
  if (!result.ok) throw new PruneError(`git ${args.join(" ")} が失敗しました: ${result.err}`);
  return result.out;
}

/** コミットの中の、指示の置き場所のファイル（パスと中身） */
export function readInstructionFiles(
  top: string,
  commit: string,
  projectDir: string,
  harness: boolean,
): Map<string, string> {
  const specs = instructionRoots({ projectDir, harness }).flatMap((r) => [
    ...r.files,
    ...r.fileDirs,
    ...r.skillDirs,
  ]);
  const listed = mustGit(
    ["ls-tree", "-r", "-z", "--full-tree", "--name-only", commit, "--", ...new Set(specs)],
    top,
  )
    .split("\0")
    .filter(Boolean);
  const files = new Map<string, string>();
  for (const path of listed) {
    files.set(path, mustGit(["cat-file", "blob", `${commit}:${path}`], top));
  }
  return files;
}

/** Okloom 自身のリポジトリ（ハーネスを取り出せる）か */
function isHarnessRepo(top: string, commit: string): boolean {
  return git(["cat-file", "-e", `${commit}:${HARNESS_REQUIRED_FILE}`], top).ok;
}

/**
 * ベースのコミットの上に、ファイルの変更を置いたコミットを作る（作業ツリーと index は使わない）。identity が
 * true なら、作り手を Okloom にする（採点のためだけのコミット）
 */
export function commitWithChanges(input: {
  readonly top: string;
  readonly base: string;
  readonly changes: FileChanges;
  readonly message: string;
  readonly identity: boolean;
}): string {
  const indexFile = join(tmpdir(), `okloom-prune-index-${randomBytes(6).toString("hex")}`);
  try {
    mustGit(["read-tree", input.base], input.top, { indexFile });
    for (const [path, content] of input.changes) {
      if (content === null) {
        mustGit(["update-index", "--force-remove", "--", path], input.top, { indexFile });
        continue;
      }
      const blob = mustGit(["hash-object", "-w", "--no-filters", "--stdin"], input.top, {
        input: content,
      }).trim();
      const entry = mustGit(["ls-tree", input.base, "--", path], input.top).trim();
      const mode = entry === "" ? "100644" : (entry.split(" ")[0] as string);
      mustGit(["update-index", "--add", "--cacheinfo", `${mode},${blob},${path}`], input.top, {
        indexFile,
      });
    }
    const tree = mustGit(["write-tree"], input.top, { indexFile }).trim();
    const who = input.identity
      ? [
          "-c",
          "user.name=Okloom",
          "-c",
          "user.email=okloom@example.invalid",
          "-c",
          "commit.gpgsign=false",
        ]
      : [];
    return mustGit(
      [...who, "commit-tree", tree, "-p", input.base, "-m", input.message],
      input.top,
    ).trim();
  } finally {
    rmSync(indexFile, { force: true });
  }
}

/** 過去の採点の記録（このプロジェクトの okloom eval の結果）から、事例 1 件を 1 回の費用と時間の平均 */
export function readEvalHistory(
  top: string,
  projectDir: string,
): { readonly history: EvalHistory | null; readonly reason: string } {
  const dir = evalsDirOf(top);
  if (!existsSync(dir)) {
    return { history: null, reason: "このリポジトリに採点の記録（okloom eval）がありません" };
  }
  const runs: EvalRunResult[] = [];
  for (const id of readdirSync(dir)) {
    const file = join(dir, id, EVAL_RESULT_FILE);
    if (!existsSync(file)) continue;
    try {
      const result = readComparableEvalResult(join(dir, id));
      if (result.projectDir !== projectDir) continue;
      runs.push(...result.runs.filter((r) => r.outcome !== "aborted"));
    } catch {
      // 読めない結果は数えない
    }
  }
  if (runs.length === 0) {
    return {
      history: null,
      reason: `プロジェクト ${projectDir} の、途中で止まらなかった採点の記録（okloom eval）がありません`,
    };
  }
  const sum = (f: (r: EvalRunResult) => number): number => runs.reduce((n, r) => n + f(r), 0);
  return {
    history: {
      runs: runs.length,
      meanCostUsd: sum((r) => r.costUsd + (r.gradingCostUsd ?? 0)) / runs.length,
      meanDurationMs: sum((r) => r.durationMs) / runs.length,
    },
    reason: "",
  };
}

/** 採点の置き場所（`<git の共通ディレクトリ>/okloom/prunes`） */
export function prunesDirOf(cwd: string): string {
  return join(runsDirOf(cwd), "..", "prunes");
}

// ---- 動かす ----

export type PruneOptions = {
  readonly cwd: string;
  readonly project: string | undefined;
  readonly candidates: readonly string[];
  readonly cases: readonly string[];
  readonly base: string | undefined;
  readonly repo: string | undefined;
  readonly run: boolean;
  readonly now: () => Date;
  readonly env?: NodeJS.ProcessEnv;
};

/** 採点する版（基準・候補を外した版・全部外した版） */
type Side = {
  readonly key: string;
  readonly harness: { readonly entry: string; readonly pluginDir: string | null };
  readonly prepared: PreparedHarness | null;
  /** 事例のベースで外す、プロジェクトの候補 */
  readonly projectRemovals: readonly InstructionCandidate[];
};

export async function pruneCommand(options: PruneOptions, output: Output): Promise<number> {
  const env = options.env ?? process.env;
  const info = inspectRepository(options.cwd);
  if (!info.ok) {
    output.stderr(`okloom prune: ${info.reason}\n`);
    return 1;
  }
  const top = info.top;
  const projectDir =
    (options.project ?? info.rootInRepo)
      .replaceAll("\\", "/")
      .replace(/^\.\/?/, "")
      .replace(/\/+$/, "") || ".";
  const resolved = resolveBaseBranch(top, { base: options.base, repo: options.repo, env });
  if (!resolved.ok) {
    output.stderr(`okloom prune: ${baseBranchHint(resolved.reason)}\n`);
    return 1;
  }
  const branch = resolved.branch;
  // 計画だけのときは取得せず、手元にある origin のブランチを使う（何も書き換えない）
  if (options.run) {
    const fetched = git(["fetch", "--quiet", REMOTE, branch], top);
    if (!fetched.ok) {
      output.stderr(`okloom prune: ${REMOTE} から ${branch} を取得できません: ${fetched.err}\n`);
      return 1;
    }
  }
  const baseRef = git(["rev-parse", "--verify", `refs/remotes/${REMOTE}/${branch}^{commit}`], top);
  if (!baseRef.ok) {
    output.stderr(
      `okloom prune: 手元に ${REMOTE}/${branch} がありません。git fetch ${REMOTE} ${branch} で取得してください\n`,
    );
    return 1;
  }
  const baseCommit = baseRef.out.trim();
  output.stdout(
    `ベースのブランチ: ${REMOTE}/${branch}（${resolved.source}）、コミット ${baseCommit.slice(0, 12)}\n`,
  );

  let settings: PruneSettings;
  try {
    settings = readResolvedConfigAtRef({ repoDir: top, ref: baseCommit, projectDir }).config.prune;
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    output.stderr(`okloom prune: ベースのコミットの設定を読めません: ${error.message}\n`);
    return 1;
  }
  const harnessRepo = isHarnessRepo(top, baseCommit);
  const files = readInstructionFiles(top, baseCommit, projectDir, harnessRepo);
  const all = enumerateCandidates({ files, projectDir, harness: harnessRepo });
  output.stdout(
    [
      `削る候補 ${all.length} 件（Markdown の指示。ファイル・## の節・一番上の階層の箇条書きの項目。表の行は単位にしない）${harnessRepo ? "。Okloom 自身のリポジトリなので、ハーネスの指示も並べます" : ""}:`,
      ...all.map((c) => `  ${describeCandidate(c)}`),
      "",
    ].join("\n"),
  );

  const wanted = options.candidates.length > 0 ? options.candidates : settings.candidates;
  const unknown = wanted.filter((id) => !all.some((c) => c.id === id));
  if (unknown.length > 0) {
    output.stderr(
      `okloom prune: ベースのコミットにない候補です: ${unknown.join("、")}（指示が変わると ID も変わります。上の一覧から選び直してください）\n`,
    );
    return 1;
  }
  const selected = all.filter((c) => wanted.includes(c.id));
  if (selected.length > settings.maxCandidates) {
    output.stderr(
      `okloom prune: 1 回で比べる候補は ${settings.maxCandidates} 件まで（設定の prune.maxCandidates）です。選んだのは ${selected.length} 件です\n`,
    );
    return 1;
  }

  const projectAbs = projectDir === "." ? top : join(top, ...projectDir.split("/"));
  const set = readEvalSet(projectAbs);
  const setProblems = evalSetProblems(set);
  if (setProblems.length > 0) {
    output.stderr(
      `okloom prune: プロジェクト ${projectDir} の評価セットを使えません:\n${setProblems.map((p) => `  - ${p}\n`).join("")}`,
    );
    return 1;
  }
  const caseIds = set.cases.flatMap((c) => (c.case === null ? [] : [c.case.id]));
  const unknownCases = options.cases.filter((id) => !caseIds.includes(id));
  if (unknownCases.length > 0) {
    output.stderr(`okloom prune: 評価セットにない事例です: ${unknownCases.join("、")}\n`);
    return 1;
  }
  const cases = options.cases.length > 0 ? options.cases : caseIds;
  const { history, reason: noHistoryReason } = readEvalHistory(top, projectDir);
  if (selected.length === 0) {
    output.stdout(
      "比べる候補を選んでいません。--candidate <ID>（何度でも）か、設定の prune.candidates で選んでください。\n",
    );
    return options.run ? 1 : 0;
  }
  output.stdout(
    [
      `比べる候補 ${selected.length} 件（上限 ${settings.maxCandidates} 件）:`,
      ...selected.map((c) => `  ${describeCandidate(c)}`),
      ...formatEstimate({
        candidates: selected.length,
        cases: cases.length,
        settings,
        history,
        noHistoryReason,
      }),
      "",
    ].join("\n"),
  );
  if (!options.run) {
    output.stdout(
      [
        "--run を付けると:",
        `  1. 何も外さない基準の版と、候補を 1 つずつ外した版を、回ごとに順番を回して okloom eval で採点する（各版 ${settings.repeat} 回）`,
        "  2. okloom compare と同じ比べ方で、回帰がなく点数が下がらず、途中で止まった回のない候補だけを「削ってよい」にする。2 件以上残れば、全部外した版も基準と比べる",
        `  3. 削ってよい候補を外したコミットを ${REMOTE} に push し、PR を作る（${LABEL_NEEDS_REVIEW}。自動マージしない）。手元の作業ツリーとブランチは変えない`,
        "",
        "計画だけを示しました（何も書いていません）。",
        "",
      ].join("\n"),
    );
    return 0;
  }

  try {
    return await execute({
      top,
      projectDir,
      branch,
      baseCommit,
      harnessRepo,
      files,
      selected,
      cases: options.cases,
      caseCount: cases.length,
      settings,
      history,
      options,
      env,
      output,
    });
  } catch (error) {
    output.stderr(`okloom prune: ${messageOf(error)}\n`);
    return 1;
  }
}

async function execute(input: {
  readonly top: string;
  readonly projectDir: string;
  readonly branch: string;
  readonly baseCommit: string;
  readonly harnessRepo: boolean;
  readonly files: ReadonlyMap<string, string>;
  readonly selected: readonly InstructionCandidate[];
  readonly cases: readonly string[];
  readonly caseCount: number;
  readonly settings: PruneSettings;
  readonly history: EvalHistory | null;
  readonly options: PruneOptions;
  readonly env: NodeJS.ProcessEnv;
  readonly output: Output;
}): Promise<number> {
  const { top, projectDir, baseCommit, settings, output, env } = input;
  const pruneId = newRunId(input.options.now());
  const pruneDir = join(prunesDirOf(top), pruneId);
  mkdirPrivate(pruneDir);
  const startedAt = input.options.now().toISOString();
  output.stdout(`採点 ${pruneId} を始めます（記録: ${pruneDir}）\n`);
  const refs: string[] = [];

  // 版を用意する。Okloom 自身のリポジトリなら、ベースのコミットのハーネスを取り出して全部の版で使う
  const baselineHarness = input.harnessRepo ? prepareHarness(top, baseCommit) : null;
  const running = { entry: process.argv[1] as string, pluginDir: null };
  const sideFor = (key: string, removed: readonly InstructionCandidate[]): Side => {
    const harnessRemovals = removed.filter((c) => c.origin === "harness");
    let prepared = baselineHarness;
    if (harnessRemovals.length > 0) {
      const { changes } = applyRemovals(input.files, harnessRemovals);
      const commit = commitWithChanges({
        top,
        base: baseCommit,
        changes,
        message: `okloom prune ${pruneId}: ハーネスから ${harnessRemovals.map((c) => c.id).join("、")} を外した版（採点だけに使う）`,
        identity: true,
      });
      const ref = `${VARIANT_REF_PREFIX}/${pruneId}/${key}`;
      mustGit(["update-ref", ref, commit], top);
      refs.push(ref);
      prepared = prepareHarness(top, commit);
    }
    return {
      key,
      harness: prepared === null ? running : prepared,
      prepared,
      projectRemovals: removed.filter((c) => c.origin === "project"),
    };
  };

  const results = new Map<string, EvalResult[]>();
  const budget = { spent: 0, stopped: false };
  // 次の採点 1 回（事例すべてを 1 回ずつ）の費用の見込み。動かした採点の平均、なければ過去の記録、どちらもなければ 0
  const perEvalCost = (): number => {
    const done = [...results.values()].flat();
    if (done.length > 0) return done.reduce((n, r) => n + evalCostUsd(r), 0) / done.length;
    return input.history === null ? 0 : input.history.meanCostUsd * input.caseCount;
  };
  const runSide = async (side: Side, round: number): Promise<boolean> => {
    const predicted = perEvalCost();
    if (budget.spent + predicted > settings.maxCostUsd) {
      budget.stopped = true;
      output.stdout(
        `費用の上限 $${settings.maxCostUsd.toFixed(2)} に届きそうなので（使った額 $${budget.spent.toFixed(2)}、次の採点の見込み $${predicted.toFixed(2)}）、残りの採点を動かしません\n`,
      );
      return false;
    }
    const outDir = join(pruneDir, "rounds", side.key, `round-${round}`);
    const args = [
      "--project",
      projectDir,
      ...input.cases.flatMap((id) => ["--case", id]),
      "--repeat",
      "1",
      "--out",
      outDir,
    ];
    if (side.projectRemovals.length > 0) {
      const file = join(pruneDir, "removals", `${side.key}.json`);
      mkdirPrivate(join(pruneDir, "removals"));
      writeFileSync(file, `${JSON.stringify({ candidates: side.projectRemovals }, null, 2)}\n`);
      args.push("--remove", file);
    }
    output.stdout(`${round} 回目の ${side.key} を採点します\n`);
    const code = await runEval(side.harness, args, top, env, output, `[${side.key} ${round}]`);
    if (code !== 0) {
      throw new PruneError(
        `${round} 回目の ${side.key} の採点が失敗しました（終了コード ${code}）`,
      );
    }
    const result = readComparableEvalResult(outDir);
    if (side.prepared !== null) {
      const problems = harnessMismatches(result, side.prepared);
      if (problems.length > 0) {
        throw new PruneError(
          `${round} 回目の ${side.key} の採点（${result.evalId}）が、用意したハーネスで動いていません: ${problems.join("、")}`,
        );
      }
    }
    budget.spent += evalCostUsd(result);
    results.set(side.key, [...(results.get(side.key) ?? []), result]);
    return true;
  };
  const runRounds = async (sides: readonly Side[]): Promise<void> => {
    for (let round = 1; round <= settings.repeat && !budget.stopped; round++) {
      for (const key of roundOrder(
        sides.map((s) => s.key),
        round,
      )) {
        const side = sides.find((s) => s.key === key) as Side;
        if (!(await runSide(side, round))) return;
      }
    }
  };

  try {
    const sides = [sideFor(BASELINE_SIDE, []), ...input.selected.map((c) => sideFor(c.id, [c]))];
    await runRounds(sides);
    const baseline = results.get(BASELINE_SIDE) ?? [];
    const judge = (key: string, removed: readonly InstructionCandidate[]): VariantJudgement =>
      judgeVariant({
        id: `${pruneId}-${key}`,
        repeat: settings.repeat,
        baseline,
        variant: results.get(key) ?? [],
        projectIds: removed.filter((c) => c.origin === "project").map((c) => c.id),
        repoRoot: top,
        projectDir,
      });
    const candidates: CandidateOutcome[] = input.selected.map((c) => ({
      candidate: c,
      ...judge(c.id, [c]),
    }));
    const removable = candidates.filter((c) => c.status === "removable").map((c) => c.candidate);
    let combined: PruneResult["combined"] = null;
    if (removable.length >= 2) {
      output.stdout(
        `削ってよい候補が ${removable.length} 件あるので、全部外した版も基準と比べます\n`,
      );
      if (!budget.stopped) await runRounds([sideFor(COMBINED_SIDE, removable)]);
      combined = { ids: removable.map((c) => c.id), ...judge(COMBINED_SIDE, removable) };
    }
    const removed = removedIds(candidates, combined);
    const baselineSide = baseline.length === 0 ? null : sideOf(baseline);
    let result: PruneResult = {
      version: PRUNE_RESULT_VERSION,
      pruneId,
      repoRoot: top,
      projectDir,
      base: { branch: input.branch, commit: baseCommit },
      harness: {
        source: baselineHarness === null ? "running" : "snapshot",
        commit: baselineHarness?.commit ?? null,
      },
      repeat: settings.repeat,
      cases: input.cases,
      maxCostUsd: settings.maxCostUsd,
      costUsd: budget.spent,
      stoppedByBudget: budget.stopped,
      startedAt,
      finishedAt: input.options.now().toISOString(),
      baseline: baselineSide,
      detectableDrop:
        baselineSide === null ? null : detectableDrop(baselineSide.matched, baselineSide.runs),
      candidates,
      combined,
      removed,
      pullRequest: null,
    };
    if (removed.length > 0) {
      const url = createPullRequest(input, result);
      result = { ...result, pullRequest: url };
    }
    const table = formatPruneTable(result);
    writeFileSync(join(pruneDir, PRUNE_RESULT_FILE), `${JSON.stringify(result, null, 2)}\n`);
    writeFileSync(join(pruneDir, PRUNE_TABLE_FILE), table);
    output.stdout(`\n${table}\n結果: ${join(pruneDir, PRUNE_RESULT_FILE)}\n`);
    output.stdout(
      result.pullRequest === null
        ? "削る PR は作りませんでした（削ってよい候補がない）。\n"
        : `候補 ${removed.length} 件を外した PR を作りました（${LABEL_NEEDS_REVIEW}。自動マージしません）: ${result.pullRequest}\n`,
    );
    return 0;
  } finally {
    for (const ref of refs) git(["update-ref", "-d", ref], top);
  }
}

/** 削ってよい候補を、ベースのコミットから外したコミットを push して PR を作る。PR の URL を返す */
function createPullRequest(input: Parameters<typeof execute>[0], result: PruneResult): string {
  const { top, baseCommit, output } = input;
  const { removed, changes } = pullRequestChanges(input.files, input.selected, result.removed);
  const commit = commitWithChanges({
    top,
    base: baseCommit,
    changes,
    message: `効かない指示を削る（okloom prune ${result.pruneId}。${removed.map((c) => c.id).join("、")}）`,
    identity: false,
  });
  const head = `okloom/prune-${stamp(input.options.now())}-${randomBytes(3).toString("hex")}`;
  const pushed = git(["push", "--quiet", REMOTE, `${commit}:refs/heads/${head}`], top);
  if (!pushed.ok) throw new PruneError(`${REMOTE} に push できません: ${pushed.err}`);
  const forge = openForge({ cwd: top, repo: input.options.repo, env: input.env });
  try {
    forge.ensureLabels();
    return forge.createPullRequest({
      base: input.branch,
      head,
      title: `効かない指示を削る（${removed.length} 件。okloom prune）`,
      body: formatPrunePullRequestBody(result),
      labels: [LABEL_NEEDS_REVIEW],
    });
  } catch (error) {
    output.stderr(`okloom prune: ブランチ ${head} は push しましたが、PR を作れませんでした\n`);
    throw error instanceof ForgeError ? new PruneError(error.message) : error;
  }
}

/** `okloom prune ...` の入口 */
export function pruneEntry(
  args: readonly string[],
  output: Output,
  cwd: string = process.cwd(),
): Promise<number> | number {
  let values: {
    candidate?: string[];
    case?: string[];
    project?: string;
    base?: string;
    repo?: string;
    run?: boolean;
    help?: boolean;
  };
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        candidate: { type: "string", multiple: true },
        case: { type: "string", multiple: true },
        project: { type: "string" },
        base: { type: "string" },
        repo: { type: "string" },
        run: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    output.stderr(`okloom prune: ${messageOf(error)}\n\n${PRUNE_HELP}`);
    return 1;
  }
  if (values.help === true) {
    output.stdout(PRUNE_HELP);
    return 0;
  }
  return pruneCommand(
    {
      cwd: resolve(cwd),
      project: values.project,
      candidates: [...new Set(values.candidate ?? [])],
      cases: [...new Set(values.case ?? [])],
      base: values.base,
      repo: values.repo,
      run: values.run === true,
      now: () => new Date(),
    },
    output,
  );
}
