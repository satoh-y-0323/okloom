/**
 * `okloom compare`：観察モード。ハーネスを変える前と後（新旧）を、同じ評価セットで採点して並べて比べる
 * （docs/decisions.md「M4 #119」、docs/architecture.md 10 章）。
 *
 * - 新旧は、ハーネスのリポジトリ（Okloom）のコミット（ブランチ・タグでもよい）で指定する。それぞれを
 *   harness.ts が固定の場所（`<git の共通ディレクトリ>/okloom/harnesses/<コミット>/`）に取り出し、採点はその場所の
 *   CLI（`okloom eval`）で、プラグインもその場所のものを `--plugin-dir` で読ませて動かす。手元のチェックアウトや
 *   入っているプラグインを採点の途中で変えても、物差しは変わらない
 * - 新旧は同時には動かさない。1 回目は旧 → 新、2 回目は新 → 旧、のように回ごとに順番を入れ替えて順に動かし、
 *   マシンの負荷の変化が片方にだけ偏らないようにする
 * - 採点の結果（`result.json`）が記録したハーネスのコミットとプラグインが、用意したものと違えば比べない
 * - 事例ごと・全体の点数とコストを並べ、回帰（旧より新の合った割合が低い事例）を一覧にする。差が偶然でないかの
 *   目安は、合った回と合わなかった回の 2×2 の表の片側の Fisher の正確検定（p < 0.05）と、1 つの事例を 3 回以上
 *   動かしたかで出す
 * - 判定は「採用してよい」（回帰がなく、点数が上がり、差が偶然とは言いにくい）・「採用しない方がよい」（回帰があるか、
 *   点数が下がった）・「決められない」（それ以外）。最後に決めるのは人
 * - 途中で止まった比較（PC の再起動など）は `--resume <比較 ID>` で続けられる。始めるときに計画（`plan.json`：
 *   新旧のコミット・事例・回数・順番）を書き、続けるときは計画どおりの回のうち、採点の結果（`result.json`）が
 *   読める回をそのまま使い、残りの回だけを動かす。回数と順番の入れ替えは止まらなかったときと同じになる
 * - 評価役の理由の文が E2E のテストの変更に触れていない判定の数（reason-check.ts。M4 #151）を、新旧・事例ごとに並べる。
 *   採点の結果の値ではなく実行記録から数え直すので、この数え方を持たない旧のハーネスの採点も数える。判定には使わない
 * - 実行ごとの構成（単一か並列か）と effort（strategy.ts。M5 #165）を、新旧・事例ごとに組み合わせの数で並べる。
 *   理由の文と同じく実行記録（run.json）から読み直す。記録を持たない旧のハーネスの実行は「記録なし」と数える
 * - 新旧それぞれの構成と effort の組み合わせごとの点数・費用・時間と、選んだ effort が新旧で違った事例を並べ、
 *   選び方の規則（strategy.ts）を変えたときの違いを見られるようにする（M5 #169）。判定には使わない
 * - 本番の `okloom run` の判定・PR・マージには触れない。採点は GitHub を使わず（eval.ts）、記録は `okloom run` と
 *   別の場所（`okloom/evals/`・`okloom/compares/`）に書き、プラグインの差し替えはその起動の間だけ
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { PLUGIN_DIR_ENV } from "./claude.ts";
import type { Output } from "./cli.ts";
import {
  EVAL_OUTCOMES,
  EVAL_RESULT_FILE,
  type EvalOutcome,
  type EvalResult,
  type EvalRunResult,
  formatStrategySummaryLines,
  type StrategySummary,
  summarizeByStrategy,
} from "./eval.ts";
import { HarnessError, type PreparedHarness, prepareHarness } from "./harness.ts";
import {
  REASON_CHECK_NOTE,
  type ReasonTally,
  readReasonChecks,
  tallyReasonChecks,
} from "./reason-check.ts";
import { parseRunRecord, runsDirOf } from "./records.ts";
import { newRunId } from "./run.ts";
import { countStrategies, type StrategyCount, type StrategyRecord } from "./strategy.ts";

/**
 * compare.json の版。形を変えたら上げ、decisions.md に書く（2：評価役の理由の文と E2E のテストの変更の照らし合わせ
 * `reasonChecks` を足した。M4 #151。3：実行ごとの構成と effort の数 `strategies` を足した。M5 #165。4：構成と effort
 * の組み合わせごとの点数とコスト `byStrategy` と、選んだ effort が新旧で違った事例 `strategyChanges` を足した。M5 #169）
 */
export const COMPARE_RESULT_VERSION = 4;
export const COMPARE_RESULT_FILE = "compare.json";
export const COMPARE_TABLE_FILE = "compare.md";
/** 比較を始めるときに書く計画。続けるときに読む */
export const COMPARE_PLAN_FILE = "plan.json";
/** plan.json の版。形を変えたら上げ、decisions.md に書く */
export const COMPARE_PLAN_VERSION = 1;
/** 差が偶然とは言いにくいとみなす p 値の上限 */
export const SIGNIFICANCE_LEVEL = 0.05;
/** 差が偶然でないかを判断するのに要る、1 つの事例を動かす回数 */
export const MIN_REPEAT = 3;
/** 既定の、1 つの事例を動かす回数（新旧それぞれ） */
export const DEFAULT_COMPARE_REPEAT = MIN_REPEAT;
/** 比べられる採点の結果（result.json）の最低の版（ハーネスを動いている場所から記録するようになった版） */
export const MIN_COMPARABLE_EVAL_VERSION = 3;

export type Side = "old" | "new";
export const SIDES: readonly Side[] = ["old", "new"];
const SIDE_LABELS: Readonly<Record<Side, string>> = { old: "旧", new: "新" };

/** 片方の採点の、全体の点数とコスト */
export type SideSummary = {
  readonly ref: string;
  readonly commit: string;
  readonly okloomVersion: string;
  /** 回ごとの採点 ID（回の順） */
  readonly evalIds: readonly string[];
  readonly matched: number;
  readonly runs: number;
  /** matched / runs。実行がなければ 0 */
  readonly rate: number;
  /** 途中で止まった回（合わなかった回に数える） */
  readonly aborted: number;
  /** 実行（作業役と評価役）と criterion の判定の合計 */
  readonly costUsd: number;
  readonly meanCostUsd: number;
  readonly durationMs: number;
  readonly meanDurationMs: number;
  readonly attempts: number;
  readonly meanAttempts: number;
  /**
   * 評価役の理由の文が E2E のテストの変更に触れていない判定の数（reason-check.ts。実行記録から数え直すので、
   * この数え方を持たない旧のハーネスの採点も数える）。合否と判定には使わない
   */
  readonly reasonChecks: ReasonTally;
  /** 実行ごとの構成と effort の、組み合わせごとの実行の数（strategy.ts。実行記録から読み直す） */
  readonly strategies: readonly StrategyCount[];
  /** 構成と effort の組み合わせごとの点数・費用・時間・試行（eval.ts の summarizeByStrategy。M5 #169） */
  readonly byStrategy: readonly StrategySummary[];
};

/** 片方の、事例 1 つの点数とコスト */
export type CaseSide = {
  readonly matched: number;
  readonly runs: number;
  readonly rate: number;
  readonly outcomes: Readonly<Record<EvalOutcome, number>>;
  readonly costUsd: number;
  readonly meanCostUsd: number;
  readonly meanDurationMs: number;
  /** 評価役の理由の文が E2E のテストの変更に触れていない判定の数（SideSummary と同じ） */
  readonly reasonChecks: ReasonTally;
  /** 構成と effort の組み合わせごとの実行の数（SideSummary と同じ） */
  readonly strategies: readonly StrategyCount[];
};

/** 事例ごとの変化。regression：新の合った割合が旧より低い。improvement：高い。same：同じ */
export type CaseChange = "regression" | "improvement" | "same";

export type CaseComparison = {
  readonly id: string;
  readonly title: string;
  readonly expect: EvalResult["cases"][number]["expect"];
  readonly old: CaseSide;
  readonly new: CaseSide;
  readonly change: CaseChange;
  /** 変化の向きの片側の p 値（Fisher の正確検定）。same なら 1 */
  readonly pValue: number;
};

export type Decision = "adopt" | "reject" | "inconclusive";

/** compare.json の中身 */
export type CompareResult = {
  readonly version: typeof COMPARE_RESULT_VERSION;
  readonly compareId: string;
  readonly repoRoot: string;
  readonly projectDir: string;
  /** ハーネスのリポジトリ（新旧のコミットを取り出したところ） */
  readonly harnessRepo: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  /** 1 つの事例を、新旧それぞれで動かした回数 */
  readonly repeat: number;
  /** 動かした順（回ごと）。例：[["old","new"],["new","old"]] */
  readonly order: readonly (readonly Side[])[];
  readonly old: SideSummary;
  readonly new: SideSummary;
  /** 事例ごと（ID の順） */
  readonly cases: readonly CaseComparison[];
  /** 回帰（旧より新の合った割合が低い）の事例の ID */
  readonly regressions: readonly string[];
  /** 新の合った割合が旧より高い事例の ID */
  readonly improvements: readonly string[];
  /**
   * 選んだ構成と effort（組み合わせごとの実行の数）が新旧で違った事例の ID（M5 #169）。選び方の規則を変えた
   * ときに、点数と費用の違いをこの事例で見る。判定には使わない
   */
  readonly strategyChanges: readonly string[];
  /** 差が偶然でないかの目安 */
  readonly significance: {
    /** 新の点数が旧より高いことの片側の p 値 */
    readonly pValueUp: number;
    /** 新の点数が旧より低いことの片側の p 値 */
    readonly pValueDown: number;
    readonly level: number;
    readonly minRepeat: number;
    /** 1 つの事例を minRepeat 回以上動かした */
    readonly enoughRepeat: boolean;
  };
  readonly verdict: {
    readonly decision: Decision;
    /** 人が読む理由（判定の根拠と、気をつけること） */
    readonly reasons: readonly string[];
  };
};

export const COMPARE_HELP = `使い方: okloom compare --old <コミット> --new <コミット> [オプション]
       okloom compare --resume <比較 ID> [--out <dir>] [--json]

観察モード。ハーネス（CLI と、作業役・評価役の定義と hook を含むプラグイン）を変える前と後を、同じ評価セットで
採点して並べて比べる。本番の okloom run の判定・PR・マージには触れない（GitHub を使わない）。

新旧は、ハーネスのリポジトリ（Okloom）のコミット・ブランチ・タグで指定する。それぞれを git の共通ディレクトリの
下の okloom/harnesses/<コミット>/ に取り出し、そこから okloom eval を動かす。プラグインもそこにあるものを
claude --plugin-dir で読ませる。手元のチェックアウトや入っているプラグインを途中で変えても、物差しは変わらない。
観察モードに対応する前のコミットは比べられない。

新旧は同時には動かさず、回ごとに順番を入れ替えて（旧→新、新→旧、…）1 回ずつ採点する。事例ごと・全体の
点数とコスト、回帰（旧より新の合った割合が低い事例）、差が偶然でないかの目安（片側の Fisher の正確検定で
p < ${SIGNIFICANCE_LEVEL}、1 つの事例を ${MIN_REPEAT} 回以上）、採用してよいかの判定を出す。最後に決めるのは人。
評価役の理由の文が E2E のテストの変更に触れていない判定の数も、新旧・事例ごとに並べる（実行記録から数え直すので、
この数え方を持たない旧のハーネスでも数える。判定には使わない）。
構成と effort（戦略セレクタが選んだもの）の組み合わせごとの点数・費用・時間と、選んだ構成と effort が新旧で
違った事例も並べる（実行記録から読み直す。判定には使わない）。

結果は、プロジェクトのリポジトリの git の共通ディレクトリの下の okloom/compares/<比較 ID>/ に、
compare.json（版 ${COMPARE_RESULT_VERSION}）と compare.md（表）を書く。採点ごとの結果は okloom/evals/<採点 ID>/ にある。

途中で止まった比較（PC の再起動など）は --resume <比較 ID> で続けられる。始めたときの計画（plan.json：新旧の
コミット・事例・回数・順番）どおりに、採点を終えた回はそのまま使い、残りの回（途中で止まった回を含む）だけを
動かす。回数と順番の入れ替えは、止まらなかったときと同じになる。新旧はブランチやタグが進んでいても、
始めたときのコミットで動かす。

終了コード: 0 = 比べた（判定によらない）、1 = 比べられなかった（コミットがない・対応する前のコミット・
            採点が失敗した・オプションの誤り）

オプション:
  --old <ref>           旧のハーネス（必須）
  --new <ref>           新のハーネス（必須。旧と同じでもよい：ばらつきだけを見る）
  --harness-repo <dir>  新旧のコミットを取り出すリポジトリ（既定: いまのディレクトリのリポジトリ）
  --project <dir>       リポジトリのルートからのプロジェクトのディレクトリ（既定: いまのディレクトリ）
  --case <id>           採点する事例（何度でも指定できる。既定: すべて）
  --repeat <n>          1 つの事例を新旧それぞれで動かす回数（既定: ${DEFAULT_COMPARE_REPEAT}）
  --resume <比較 ID>    途中で止まった比較を続ける（--old・--new・--case・--repeat などは計画から読む）
  --out <dir>           compare.json と compare.md の写しを置くディレクトリ
  --json                表の代わりに compare.json の中身を標準出力に出す
  -h, --help            この説明を表示する

環境変数:
  OKLOOM_HOME       worktree の置き場所（既定: ~/.okloom）
  OKLOOM_CLAUDE     起動する claude のパス（既定: claude）
`;

class CompareCommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CompareCommandError";
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---- 統計 ----

function logFactorial(n: number): number {
  let sum = 0;
  for (let i = 2; i <= n; i++) sum += Math.log(i);
  return sum;
}

function logChoose(n: number, k: number): number {
  return logFactorial(n) - logFactorial(k) - logFactorial(n - k);
}

/**
 * 2×2 の表（旧：oldRuns 回のうち oldMatched 回、新：newRuns 回のうち newMatched 回が合った）の、片側の Fisher の
 * 正確検定の p 値。direction が "up" なら「新の方が合う」、"down" なら「新の方が合わない」を調べる
 */
export function fisherOneSided(
  oldMatched: number,
  oldRuns: number,
  newMatched: number,
  newRuns: number,
  direction: "up" | "down",
): number {
  const total = oldRuns + newRuns;
  const matched = oldMatched + newMatched;
  if (total === 0) return 1;
  const low = Math.max(0, matched - oldRuns);
  const high = Math.min(matched, newRuns);
  const denominator = logChoose(total, newRuns);
  let p = 0;
  for (let x = low; x <= high; x++) {
    if (direction === "up" ? x < newMatched : x > newMatched) continue;
    p += Math.exp(logChoose(matched, x) + logChoose(total - matched, newRuns - x) - denominator);
  }
  return Math.min(1, p);
}

// ---- まとめ ----

const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);
const runCost = (run: EvalRunResult): number => run.costUsd + (run.gradingCostUsd ?? 0);
const rateOf = (matched: number, runs: number): number => (runs === 0 ? 0 : matched / runs);
const reasonTallyOf = (runs: readonly EvalRunResult[]): ReasonTally =>
  tallyReasonChecks(runs.flatMap((run) => run.reasonChecks ?? []));

function caseSide(runs: readonly EvalRunResult[]): CaseSide {
  const matched = runs.filter((run) => run.matched).length;
  const costUsd = sum(runs.map(runCost));
  return {
    matched,
    runs: runs.length,
    rate: rateOf(matched, runs.length),
    outcomes: Object.fromEntries(
      EVAL_OUTCOMES.map((o) => [o, runs.filter((run) => run.outcome === o).length]),
    ) as Record<EvalOutcome, number>,
    costUsd,
    meanCostUsd: runs.length === 0 ? 0 : costUsd / runs.length,
    meanDurationMs: runs.length === 0 ? 0 : sum(runs.map((run) => run.durationMs)) / runs.length,
    reasonChecks: reasonTallyOf(runs),
    strategies: countStrategies(runs.map((run) => run.strategy)),
  };
}

function sideSummary(
  harness: SideHarness,
  results: readonly EvalResult[],
  caseIds: readonly string[],
): SideSummary {
  const runs = results.flatMap((r) => r.runs);
  const matched = runs.filter((run) => run.matched).length;
  const costUsd = sum(runs.map(runCost));
  const durationMs = sum(runs.map((run) => run.durationMs));
  const attempts = sum(runs.map((run) => run.attempts));
  const mean = (value: number): number => (runs.length === 0 ? 0 : value / runs.length);
  return {
    ref: harness.ref,
    commit: harness.commit,
    okloomVersion: harness.okloomVersion,
    evalIds: results.map((r) => r.evalId),
    matched,
    runs: runs.length,
    rate: rateOf(matched, runs.length),
    aborted: runs.filter((run) => run.outcome === "aborted").length,
    costUsd,
    meanCostUsd: mean(costUsd),
    durationMs,
    meanDurationMs: mean(durationMs),
    attempts,
    meanAttempts: mean(attempts),
    reasonChecks: reasonTallyOf(runs),
    strategies: countStrategies(runs.map((run) => run.strategy)),
    byStrategy: summarizeByStrategy(runs, caseIds),
  };
}

/** 組み合わせごとの実行の数が同じか（順番は問わない） */
function sameStrategies(a: readonly StrategyCount[], b: readonly StrategyCount[]): boolean {
  const key = (counts: readonly StrategyCount[]): string =>
    counts
      .map((c) => `${c.strategy}\u0000${c.runs}`)
      .sort()
      .join("\n");
  return key(a) === key(b);
}

/** 新旧それぞれの、比べるハーネス */
export type SideHarness = Pick<PreparedHarness, "ref" | "commit" | "okloomVersion">;

/** 判定（純粋な関数）。回帰・点数の上下・差が偶然でないかの目安から決める */
export function decide(input: {
  readonly old: Pick<SideSummary, "matched" | "runs" | "rate" | "aborted" | "meanCostUsd">;
  readonly new: Pick<SideSummary, "matched" | "runs" | "rate" | "aborted" | "meanCostUsd">;
  readonly regressions: readonly string[];
  readonly pValueUp: number;
  readonly pValueDown: number;
  readonly enoughRepeat: boolean;
}): CompareResult["verdict"] {
  const reasons: string[] = [];
  const p = (value: number): string => value.toFixed(3);
  let decision: Decision;
  if (input.regressions.length > 0) {
    decision = "reject";
    reasons.push(
      `回帰があります（旧では合い、新では合わない回が増えた事例: ${input.regressions.join("、")}）`,
    );
  } else if (input.new.rate < input.old.rate) {
    decision = "reject";
    reasons.push(`新の点数が旧より低い（p = ${p(input.pValueDown)}）`);
  } else if (input.new.rate > input.old.rate) {
    if (input.pValueUp < SIGNIFICANCE_LEVEL && input.enoughRepeat) {
      decision = "adopt";
      reasons.push(
        `回帰がなく、新の点数が旧より高い。差は偶然とは言いにくい（p = ${p(input.pValueUp)} < ${SIGNIFICANCE_LEVEL}）`,
      );
    } else {
      decision = "inconclusive";
      reasons.push(
        input.enoughRepeat
          ? `新の点数が旧より高いが、偶然の範囲かもしれない（p = ${p(input.pValueUp)}）。回数を増やして比べ直す`
          : `新の点数が旧より高いが、1 つの事例を ${MIN_REPEAT} 回以上動かしていないので、偶然かどうか判断できない`,
      );
    }
  } else {
    decision = "inconclusive";
    reasons.push(
      "回帰はなく、点数は同じ。点数からは決められない（指示やルールを削る変更なら、費用と時間の差を見て人が決める）",
    );
  }
  if (input.old.meanCostUsd > 0 || input.new.meanCostUsd > 0) {
    const diff = input.new.meanCostUsd - input.old.meanCostUsd;
    reasons.push(
      `1 回あたりの費用は 旧 $${input.old.meanCostUsd.toFixed(2)}、新 $${input.new.meanCostUsd.toFixed(2)}（${diff >= 0 ? "+" : "-"}$${Math.abs(diff).toFixed(2)}）`,
    );
  }
  if (input.old.aborted > 0 || input.new.aborted > 0) {
    reasons.push(
      `途中で止まった回があります（旧 ${input.old.aborted} 回・新 ${input.new.aborted} 回）。環境のせいなら直してから比べ直す`,
    );
  }
  if (!input.enoughRepeat && decision !== "inconclusive") {
    reasons.push(
      `1 つの事例を ${MIN_REPEAT} 回未満しか動かしていないので、ばらつきの見積もりが粗い`,
    );
  }
  return { decision, reasons };
}

/**
 * 新旧の採点の結果を並べて比べる（純粋な関数）。results は回ごとの採点の結果（同じ評価セット・同じ事例）。
 * 事例の一覧は新旧の最初の結果から取り、すべての結果で同じでなければ例外
 */
export function compareResults(input: {
  readonly compareId: string;
  readonly repoRoot: string;
  readonly projectDir: string;
  readonly harnessRepo: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly repeat: number;
  readonly order: readonly (readonly Side[])[];
  readonly harness: Readonly<Record<Side, SideHarness>>;
  readonly results: Readonly<Record<Side, readonly EvalResult[]>>;
}): CompareResult {
  const all = [...input.results.old, ...input.results.new];
  const first = all[0];
  if (first === undefined) throw new Error("採点の結果がありません");
  const ids = first.cases.map((c) => c.id).join("\n");
  for (const result of all) {
    if (result.cases.map((c) => c.id).join("\n") !== ids) {
      throw new Error(
        `採点 ${result.evalId} の事例が、ほかの採点と違います。比べている間に評価セットが変わりました`,
      );
    }
  }
  const runsOf = (side: Side, caseId: string): EvalRunResult[] =>
    input.results[side].flatMap((r) => r.runs.filter((run) => run.caseId === caseId));
  const cases = first.cases.map((c): CaseComparison => {
    const oldSide = caseSide(runsOf("old", c.id));
    const newSide = caseSide(runsOf("new", c.id));
    const change: CaseChange =
      newSide.rate < oldSide.rate
        ? "regression"
        : newSide.rate > oldSide.rate
          ? "improvement"
          : "same";
    return {
      id: c.id,
      title: c.title,
      expect: c.expect,
      old: oldSide,
      new: newSide,
      change,
      pValue:
        change === "same"
          ? 1
          : fisherOneSided(
              oldSide.matched,
              oldSide.runs,
              newSide.matched,
              newSide.runs,
              change === "improvement" ? "up" : "down",
            ),
    };
  });
  const caseIds = first.cases.map((c) => c.id);
  const old = sideSummary(input.harness.old, input.results.old, caseIds);
  const next = sideSummary(input.harness.new, input.results.new, caseIds);
  const regressions = cases.filter((c) => c.change === "regression").map((c) => c.id);
  const improvements = cases.filter((c) => c.change === "improvement").map((c) => c.id);
  const strategyChanges = cases
    .filter((c) => !sameStrategies(c.old.strategies, c.new.strategies))
    .map((c) => c.id);
  const pValueUp = fisherOneSided(old.matched, old.runs, next.matched, next.runs, "up");
  const pValueDown = fisherOneSided(old.matched, old.runs, next.matched, next.runs, "down");
  const enoughRepeat = input.repeat >= MIN_REPEAT;
  return {
    version: COMPARE_RESULT_VERSION,
    compareId: input.compareId,
    repoRoot: input.repoRoot,
    projectDir: input.projectDir,
    harnessRepo: input.harnessRepo,
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
    durationMs: Date.parse(input.finishedAt) - Date.parse(input.startedAt),
    repeat: input.repeat,
    order: input.order,
    old,
    new: next,
    cases,
    regressions,
    improvements,
    strategyChanges,
    significance: {
      pValueUp,
      pValueDown,
      level: SIGNIFICANCE_LEVEL,
      minRepeat: MIN_REPEAT,
      enoughRepeat,
    },
    verdict: decide({ old, new: next, regressions, pValueUp, pValueDown, enoughRepeat }),
  };
}

// ---- 表 ----

const usd = (value: number): string => `$${value.toFixed(2)}`;
const ratio = (matched: number, runs: number): string =>
  `${matched}/${runs}（${runs === 0 ? "-" : `${Math.round((matched / runs) * 100)}%`}）`;
const cell = (text: string): string => text.replaceAll("|", "\\|").replaceAll("\n", " ");

function minutes(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  const m = Math.floor(seconds / 60);
  return seconds % 60 === 0 ? `${m} 分` : `${m} 分 ${seconds % 60} 秒`;
}

const DECISION_LABELS: Readonly<Record<Decision, string>> = {
  adopt: "採用してよい",
  reject: "採用しない方がよい",
  inconclusive: "決められない",
};

const CHANGE_LABELS: Readonly<Record<CaseChange, string>> = {
  regression: "回帰",
  improvement: "改善",
  same: "同じ",
};

function outcomesText(side: CaseSide): string {
  return (
    EVAL_OUTCOMES.filter((o) => side.outcomes[o] > 0)
      .map((o) => `${o}×${side.outcomes[o]}`)
      .join("、") || "-"
  );
}

/** 人が読む表（Markdown） */
export function formatCompareTable(result: CompareResult): string {
  const side = (s: Side): SideSummary => result[s];
  const lines = [
    `# 新旧のハーネスの比較 ${result.compareId}`,
    "",
    `- 判定: **${DECISION_LABELS[result.verdict.decision]}**（最後に決めるのは人）`,
    ...result.verdict.reasons.map((reason) => `  - ${reason}`),
    `- プロジェクト: ${result.projectDir}（${result.repoRoot}）`,
    `- ハーネスのリポジトリ: ${result.harnessRepo}`,
    `- 旧: ${result.old.ref}（${result.old.commit.slice(0, 12)}、okloom ${result.old.okloomVersion}）`,
    `- 新: ${result.new.ref}（${result.new.commit.slice(0, 12)}、okloom ${result.new.okloomVersion}）`,
    `- 1 つの事例を新旧それぞれ ${result.repeat} 回、回ごとに順番を入れ替えて順に動かした（${result.order.map((o) => o.map((s) => SIDE_LABELS[s]).join("→")).join("、")}）`,
    `- 差が偶然でないかの目安: 片側の Fisher の正確検定で p < ${result.significance.level}、1 つの事例を ${result.significance.minRepeat} 回以上（新が高い p = ${result.significance.pValueUp.toFixed(3)}、新が低い p = ${result.significance.pValueDown.toFixed(3)}）`,
    "",
    "## 全体",
    "",
    "| | 合った | 途中で止まった | 費用 | 1 回あたりの費用 | 1 回あたりの時間 | 1 回あたりの試行 | 採点 ID |",
    "|---|---|---:|---:|---:|---:|---:|---|",
    ...SIDES.map((s) => {
      const x = side(s);
      return `| ${SIDE_LABELS[s]} | ${ratio(x.matched, x.runs)} | ${x.aborted} | ${usd(x.costUsd)} | ${usd(x.meanCostUsd)} | ${minutes(x.meanDurationMs)} | ${x.meanAttempts.toFixed(1)} | ${x.evalIds.join("、")} |`;
    }),
    "",
    "## 事例ごと",
    "",
    "| 事例 | 期待 | 旧 | 新 | 変化 | p | 旧の結末 | 新の結末 | 旧の 1 回あたりの費用 | 新の 1 回あたりの費用 |",
    "|---|---|---|---|---|---:|---|---|---:|---:|",
    ...result.cases.map(
      (c) =>
        `| ${cell(c.id)} | ${c.expect} | ${ratio(c.old.matched, c.old.runs)} | ${ratio(c.new.matched, c.new.runs)} | ${CHANGE_LABELS[c.change]} | ${c.change === "same" ? "-" : c.pValue.toFixed(3)} | ${outcomesText(c.old)} | ${outcomesText(c.new)} | ${usd(c.old.meanCostUsd)} | ${usd(c.new.meanCostUsd)} |`,
    ),
    "",
    "## 回帰（旧では合い、新では合わない回が増えた事例）",
    "",
  ];
  const regressions = result.cases.filter((c) => c.change === "regression");
  if (regressions.length === 0) lines.push("なし");
  for (const c of regressions) {
    lines.push(
      `- ${c.id}（${cell(c.title)}）: 旧 ${ratio(c.old.matched, c.old.runs)} → 新 ${ratio(c.new.matched, c.new.runs)}（p = ${c.pValue.toFixed(3)}${c.pValue < result.significance.level ? "" : "。偶然の範囲かもしれない"}）`,
    );
  }
  const strategiesText = (counts: readonly StrategyCount[]): string =>
    counts.length === 0 ? "-" : counts.map((c) => `${cell(c.strategy)} ×${c.runs}`).join("、");
  lines.push(
    "",
    "## 構成と effort（実行の数。判定には使わない）",
    "",
    "| 事例 | 旧 | 新 |",
    "|---|---|---|",
    ...result.cases.map(
      (c) =>
        `| ${cell(c.id)} | ${strategiesText(c.old.strategies)} | ${strategiesText(c.new.strategies)} |`,
    ),
    `| 全体 | ${strategiesText(result.old.strategies)} | ${strategiesText(result.new.strategies)} |`,
  );
  // M5 #169 で足した項目。版 3 までの compare.json にはない（--resume で終わった比較の表を出し直すとき）
  const changed = result.cases.filter((c) => (result.strategyChanges ?? []).includes(c.id));
  lines.push("", "## 選んだ構成と effort が新旧で違った事例（判定には使わない）", "");
  if (changed.length === 0) {
    lines.push("なし");
  } else {
    lines.push(
      "| 事例 | 旧の構成と effort | 新の構成と effort | 旧 | 新 | 旧の 1 回あたりの費用 | 新の 1 回あたりの費用 | 旧の 1 回あたりの時間 | 新の 1 回あたりの時間 |",
      "|---|---|---|---|---|---:|---:|---:|---:|",
      ...changed.map(
        (c) =>
          `| ${cell(c.id)} | ${strategiesText(c.old.strategies)} | ${strategiesText(c.new.strategies)} | ${ratio(c.old.matched, c.old.runs)} | ${ratio(c.new.matched, c.new.runs)} | ${usd(c.old.meanCostUsd)} | ${usd(c.new.meanCostUsd)} | ${minutes(c.old.meanDurationMs)} | ${minutes(c.new.meanDurationMs)} |`,
      ),
    );
  }
  for (const s of SIDES) {
    lines.push(
      "",
      `## 構成と effort ごと（${SIDE_LABELS[s]}。判定には使わない）`,
      "",
      ...formatStrategySummaryLines(result[s].byStrategy ?? []),
    );
  }
  lines.push(
    "",
    "## 評価役の理由の文と E2E のテストの変更（試行ごと。合否と判定には使わない）",
    "",
    `数え方: ${REASON_CHECK_NOTE}`,
    "",
  );
  const reasonCases = result.cases.filter(
    (c) => c.old.reasonChecks.checked > 0 || c.new.reasonChecks.checked > 0,
  );
  if (reasonCases.length === 0) {
    lines.push("E2E のテストを変えて評価役が判定した試行はありません");
  } else {
    const tally = (t: ReasonTally): string => `${t.omitted}/${t.checked}`;
    lines.push(
      "| 事例 | 旧：触れていない | 新：触れていない |",
      "|---|---:|---:|",
      ...reasonCases.map(
        (c) => `| ${cell(c.id)} | ${tally(c.old.reasonChecks)} | ${tally(c.new.reasonChecks)} |`,
      ),
      `| 全体 | ${tally(result.old.reasonChecks)} | ${tally(result.new.reasonChecks)} |`,
    );
  }
  return `${lines.join("\n")}\n`;
}

// ---- 動かす ----

/** 比べられる採点の結果（result.json）を読む。版が古い・形が違えば例外 */
export function readComparableEvalResult(dir: string): EvalResult {
  const file = join(dir, EVAL_RESULT_FILE);
  if (!existsSync(file)) throw new CompareCommandError(`${file} がありません`);
  const value: unknown = JSON.parse(readFileSync(file, "utf8"));
  const version = (value as { version?: unknown } | null)?.version;
  if (
    typeof version !== "number" ||
    version < MIN_COMPARABLE_EVAL_VERSION ||
    !Array.isArray((value as { runs?: unknown }).runs) ||
    !Array.isArray((value as { cases?: unknown }).cases) ||
    typeof (value as { harness?: unknown }).harness !== "object"
  ) {
    throw new CompareCommandError(
      `${file} は比べられる採点の結果（版 ${MIN_COMPARABLE_EVAL_VERSION} 以上）ではありません`,
    );
  }
  return value as EvalResult;
}

/** 実行記録（run.json）の構成と effort。記録がない・読めない・項目を足す前の記録なら null */
export function readRunStrategy(runRecord: string | null): StrategyRecord | null {
  if (runRecord === null || !existsSync(runRecord)) return null;
  try {
    const parsed = parseRunRecord(JSON.parse(readFileSync(runRecord, "utf8")));
    return parsed.ok ? parsed.value.strategy : null;
  } catch {
    return null;
  }
}

/** 採点の結果の実行ごとに、構成と effort を実行記録から読み直して入れる */
export function withStrategies(result: EvalResult): EvalResult {
  return {
    ...result,
    runs: result.runs.map((run) => ({ ...run, strategy: readRunStrategy(run.runRecord) })),
  };
}

/** 採点の結果の実行ごとに、評価役の理由の文の照らし合わせを実行記録から数え直して入れる */
export function withReasonChecks(result: EvalResult): EvalResult {
  return {
    ...result,
    runs: result.runs.map((run) => ({ ...run, reasonChecks: readReasonChecks(run.runDir) })),
  };
}

/** 採点の結果が記録したハーネスが、用意したものと同じかを確かめる。違うところを返す（同じなら空） */
export function harnessMismatches(result: EvalResult, harness: PreparedHarness): string[] {
  const problems: string[] = [];
  const recorded = result.harness;
  if (recorded.source !== "snapshot") problems.push(`ハーネスの場所が ${recorded.source}`);
  if (recorded.commit !== harness.commit) problems.push(`ハーネスのコミットが ${recorded.commit}`);
  if (recorded.okloomVersion !== harness.okloomVersion) {
    problems.push(`okloom の版が ${recorded.okloomVersion}`);
  }
  if (recorded.pluginDir === null || resolve(recorded.pluginDir) !== resolve(harness.pluginDir)) {
    problems.push(`プラグインが ${recorded.pluginDir ?? "入っているもの"}`);
  }
  return problems;
}

/** 回ごとの順番。奇数回は旧→新、偶数回は新→旧 */
export function orderOf(repeat: number): Side[][] {
  return Array.from({ length: repeat }, (_, i) => (i % 2 === 0 ? ["old", "new"] : ["new", "old"]));
}

/** 取り出したハーネスの CLI で、`okloom eval` を 1 回（1 つの事例を 1 回ずつ）動かす */
function runEval(
  harness: PreparedHarness,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  output: Output,
  prefix: string,
): Promise<number | null> {
  return new Promise((resolvePromise, reject) => {
    const { OKLOOM_RUN_ID: _r, OKLOOM_EVAL_ID: _e, ...rest } = env;
    const child = spawn(process.execPath, [harness.entry, "eval", ...args], {
      cwd,
      env: { ...rest, [PLUGIN_DIR_ENV]: harness.pluginDir },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const forward = (write: (text: string) => void) => {
      let pending = "";
      return {
        data: (chunk: Buffer) => {
          pending += chunk.toString("utf8");
          const lines = pending.split("\n");
          pending = lines.pop() ?? "";
          for (const line of lines) write(`${prefix} ${line}\n`);
        },
        end: () => {
          if (pending !== "") write(`${prefix} ${pending}\n`);
        },
      };
    };
    const out = forward(output.stdout);
    const err = forward(output.stderr);
    child.stdout.on("data", out.data);
    child.stderr.on("data", err.data);
    child.on("error", reject);
    child.on("close", (code) => {
      out.end();
      err.end();
      resolvePromise(code);
    });
  });
}

function git(args: readonly string[], cwd: string): string {
  const result = spawnGit(args, cwd);
  if (result.status !== 0) {
    throw new CompareCommandError(
      `git ${args.join(" ")} が失敗しました（${cwd}）: ${result.stderr.trim()}`,
    );
  }
  return result.stdout.trim();
}

function spawnGit(args: readonly string[], cwd: string) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  if (result.error !== undefined) {
    throw new CompareCommandError(`git を起動できません: ${result.error.message}`);
  }
  return result;
}

/** 比較の置き場所（`<git の共通ディレクトリ>/okloom/compares`） */
export function comparesDirOf(cwd: string): string {
  return join(runsDirOf(cwd), "..", "compares");
}

// ---- 計画（続けるときに読む） ----

/** 比較を始めるときに書く計画（plan.json）。続けるときは、ここにある回を、ここにある順に動かす */
export type ComparePlan = {
  readonly version: typeof COMPARE_PLAN_VERSION;
  readonly compareId: string;
  /** 採点を動かすリポジトリのルート（eval の cwd） */
  readonly repoRoot: string;
  readonly projectDir: string;
  readonly harnessRepo: string;
  /** 新旧の指定（ref）と、始めたときに解決したコミット。続けるときはコミットで取り出す */
  readonly old: { readonly ref: string; readonly commit: string };
  readonly new: { readonly ref: string; readonly commit: string };
  /** --case で指定した事例（空ならすべて） */
  readonly cases: readonly string[];
  readonly repeat: number;
  readonly order: readonly (readonly Side[])[];
  readonly startedAt: string;
};

const isString = (value: unknown): value is string => typeof value === "string";

/** plan.json の中身を確かめる。形が違えば、違うところを書いた例外 */
export function parseComparePlan(value: unknown): ComparePlan {
  const v = value as Record<string, unknown> | null;
  const problems: string[] = [];
  if (typeof v !== "object" || v === null)
    throw new Error("計画が JSON のオブジェクトではありません");
  if (v.version !== COMPARE_PLAN_VERSION) problems.push(`版が ${String(v.version)}`);
  for (const key of ["compareId", "repoRoot", "projectDir", "harnessRepo", "startedAt"] as const) {
    if (!isString(v[key])) problems.push(`${key} がない`);
  }
  for (const side of SIDES) {
    const h = v[side] as Record<string, unknown> | undefined;
    if (typeof h !== "object" || h === null || !isString(h.ref) || !isString(h.commit)) {
      problems.push(`${side} がない`);
    }
  }
  if (!Array.isArray(v.cases) || !v.cases.every(isString)) problems.push("cases がない");
  const repeat = v.repeat;
  if (typeof repeat !== "number" || !Number.isInteger(repeat) || repeat < 1) {
    problems.push("repeat がない");
  } else if (JSON.stringify(v.order) !== JSON.stringify(orderOf(repeat))) {
    // 順番は回数から決まる。違えば、回数と順番の入れ替えの釣り合いを保てない
    problems.push("order が回数から決まる順番と違う");
  }
  if (problems.length > 0) throw new Error(`計画の形が違います: ${problems.join("、")}`);
  return v as unknown as ComparePlan;
}

/** 比較の計画を読む。なければ・形が違えば例外 */
export function readComparePlan(compareDir: string): ComparePlan {
  const file = join(compareDir, COMPARE_PLAN_FILE);
  if (!existsSync(file)) {
    throw new CompareCommandError(
      `${file} がありません。続けられるのは、計画を書くようになった後に始めた比較だけです`,
    );
  }
  try {
    return parseComparePlan(JSON.parse(readFileSync(file, "utf8")));
  } catch (error) {
    throw new CompareCommandError(`${file} を読めません: ${messageOf(error)}`);
  }
}

/** 回ごとの採点の結果の置き場所（`<比較>/<old か new>/round-<n>/`） */
export function roundDirOf(compareDir: string, side: Side, round: number): string {
  return join(compareDir, side, `round-${round}`);
}

/**
 * 終わった回の採点の結果を読む。`okloom eval` は result.json を最後に書くので、読めなければ（ない・書きかけで
 * JSON として読めない・形が違う）その回は終わっていない（途中で止まった回）とみなして undefined を返す
 */
export function finishedRound(outDir: string): EvalResult | undefined {
  try {
    return readComparableEvalResult(outDir);
  } catch {
    return undefined;
  }
}

type CompareOptions =
  | {
      readonly kind: "start";
      readonly old: string;
      readonly new: string;
      readonly harnessRepo: string | undefined;
      readonly project: string | undefined;
      readonly cases: readonly string[];
      readonly repeat: number;
      readonly out: string | undefined;
      readonly json: boolean;
    }
  | {
      readonly kind: "resume";
      readonly compareId: string;
      readonly out: string | undefined;
      readonly json: boolean;
    };

/** 比較を始める。ハーネスを取り出し、計画を書く */
function startCompare(
  options: Extract<CompareOptions, { kind: "start" }>,
  progress: Output,
  cwd: string,
): { plan: ComparePlan; harness: Record<Side, PreparedHarness>; compareDir: string } {
  const repoRoot = git(["rev-parse", "--show-toplevel"], cwd);
  const prefix = git(["rev-parse", "--show-prefix"], cwd).replace(/\/$/, "");
  const projectDir =
    (options.project ?? prefix)
      .replaceAll("\\", "/")
      .replace(/^\.\/?/, "")
      .replace(/\/+$/, "") || ".";
  const harnessRepo = git(
    ["rev-parse", "--show-toplevel"],
    options.harnessRepo === undefined ? cwd : resolve(cwd, options.harnessRepo),
  );
  const harness: Record<Side, PreparedHarness> = {
    old: prepareHarness(harnessRepo, options.old),
    new: prepareHarness(harnessRepo, options.new),
  };
  reportHarness(harness, progress);
  const compareId = newRunId();
  const compareDir = join(comparesDirOf(repoRoot), compareId);
  mkdirSync(compareDir, { recursive: true });
  const plan: ComparePlan = {
    version: COMPARE_PLAN_VERSION,
    compareId,
    repoRoot,
    projectDir,
    harnessRepo,
    old: { ref: harness.old.ref, commit: harness.old.commit },
    new: { ref: harness.new.ref, commit: harness.new.commit },
    cases: options.cases,
    repeat: options.repeat,
    order: orderOf(options.repeat),
    startedAt: new Date().toISOString(),
  };
  writeFileSync(join(compareDir, COMPARE_PLAN_FILE), `${JSON.stringify(plan, null, 2)}\n`);
  progress.stdout(
    `比較 ${compareId} を始めます。止まったら okloom compare --resume ${compareId} で続けられます\n`,
  );
  return { plan, harness, compareDir };
}

/** 止まった比較を続ける。計画を読み、始めたときのコミットのハーネスを取り出す（取り出してあれば使い回す） */
function resumeCompare(
  compareId: string,
  progress: Output,
  cwd: string,
): { plan: ComparePlan; harness: Record<Side, PreparedHarness>; compareDir: string } {
  if (!/^[0-9A-Za-z-]+$/.test(compareId)) {
    throw new CompareCommandError(`比較 ID の形が違います（${compareId}）`);
  }
  const compareDir = join(comparesDirOf(git(["rev-parse", "--show-toplevel"], cwd)), compareId);
  if (!existsSync(compareDir)) {
    throw new CompareCommandError(`比較 ${compareId} がありません（${compareDir}）`);
  }
  const plan = readComparePlan(compareDir);
  if (plan.compareId !== compareId) {
    throw new CompareCommandError(
      `${compareDir} の計画は、別の比較（${plan.compareId}）のものです`,
    );
  }
  if (!existsSync(plan.repoRoot)) {
    throw new CompareCommandError(
      `比較を始めたリポジトリ（${plan.repoRoot}）がありません。同じ場所に戻してから続けてください`,
    );
  }
  const harness = {} as Record<Side, PreparedHarness>;
  for (const side of SIDES) {
    const prepared = prepareHarness(plan.harnessRepo, plan[side].commit);
    // 表と compare.json には、始めたときの指定（ブランチ・タグ）を出す
    harness[side] = { ...prepared, ref: plan[side].ref };
  }
  reportHarness(harness, progress);
  progress.stdout(`比較 ${compareId} を続けます（始めたのは ${plan.startedAt}）\n`);
  return { plan, harness, compareDir };
}

function reportHarness(harness: Readonly<Record<Side, PreparedHarness>>, progress: Output): void {
  for (const side of SIDES) {
    const h = harness[side];
    progress.stdout(
      `${SIDE_LABELS[side]}のハーネス: ${h.ref}（${h.commit.slice(0, 12)}）を ${h.dir} に${h.reused ? "用意してあります" : "取り出しました"}\n`,
    );
  }
}

function writeOutputs(
  json: string,
  table: string,
  compareDir: string,
  options: CompareOptions,
  output: Output,
  cwd: string,
  write: boolean,
): void {
  if (write) {
    writeFileSync(join(compareDir, COMPARE_RESULT_FILE), json);
    writeFileSync(join(compareDir, COMPARE_TABLE_FILE), table);
  }
  if (options.out !== undefined) {
    const out = resolve(cwd, options.out);
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, COMPARE_RESULT_FILE), json);
    writeFileSync(join(out, COMPARE_TABLE_FILE), table);
  }
  if (options.json) {
    output.stdout(json);
  } else {
    output.stdout(`\n${table}\n結果: ${join(compareDir, COMPARE_RESULT_FILE)}\n`);
  }
}

async function execute(
  options: CompareOptions,
  output: Output,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<number> {
  const progress: Output = options.json ? { stdout: output.stderr, stderr: output.stderr } : output;
  const { plan, harness, compareDir } =
    options.kind === "start"
      ? startCompare(options, progress, cwd)
      : resumeCompare(options.compareId, progress, cwd);
  const { compareId, repoRoot, projectDir } = plan;

  const finishedFile = join(compareDir, COMPARE_RESULT_FILE);
  if (existsSync(finishedFile)) {
    // 最後まで終わっている比較：結果を出し直すだけ
    progress.stdout(`比較 ${compareId} は最後まで終わっています\n`);
    const json = readFileSync(finishedFile, "utf8");
    const table = formatCompareTable(JSON.parse(json) as CompareResult);
    writeOutputs(json, table, compareDir, options, output, cwd, false);
    return 0;
  }

  const results: Record<Side, EvalResult[]> = { old: [], new: [] };
  const caseArgs = plan.cases.flatMap((id) => ["--case", id]);
  for (const [i, sides] of plan.order.entries()) {
    const round = i + 1;
    for (const side of sides) {
      const h = harness[side];
      const outDir = roundDirOf(compareDir, side, round);
      let result = finishedRound(outDir);
      if (result !== undefined) {
        progress.stdout(
          `比較 ${compareId}: ${round} 回目の${SIDE_LABELS[side]}は採点を終えています（${result.evalId}）。そのまま使います\n`,
        );
      } else {
        // 途中で止まった回の書きかけは使わない。消してから動かし直す
        rmSync(outDir, { recursive: true, force: true });
        progress.stdout(
          `比較 ${compareId}: ${round} 回目の${SIDE_LABELS[side]}（${h.commit.slice(0, 12)}）を採点します\n`,
        );
        const code = await runEval(
          h,
          ["--project", projectDir, ...caseArgs, "--repeat", "1", "--out", outDir],
          repoRoot,
          env,
          progress,
          `[${SIDE_LABELS[side]} ${round}]`,
        );
        if (code !== 0) {
          throw new CompareCommandError(
            `${round} 回目の${SIDE_LABELS[side]}の採点が失敗しました（終了コード ${code}）。直したら okloom compare --resume ${compareId} で続けられます`,
          );
        }
        result = readComparableEvalResult(outDir);
      }
      const problems = harnessMismatches(result, h);
      if (problems.length > 0) {
        throw new CompareCommandError(
          `${round} 回目の${SIDE_LABELS[side]}の採点（${result.evalId}）が、用意したハーネスで動いていません: ${problems.join("、")}`,
        );
      }
      // 理由の文の照らし合わせは、採点したハーネスの版によらず、実行記録から数え直す（旧のハーネスは数えない）
      // 構成と effort も、採点したハーネスの版によらず実行記録から読み直す
      results[side].push(withStrategies(withReasonChecks(result)));
    }
  }

  let result: CompareResult;
  try {
    result = compareResults({
      compareId,
      repoRoot,
      projectDir,
      harnessRepo: plan.harnessRepo,
      startedAt: plan.startedAt,
      finishedAt: new Date().toISOString(),
      repeat: plan.repeat,
      order: plan.order,
      harness,
      results,
    });
  } catch (error) {
    throw new CompareCommandError(messageOf(error));
  }
  writeOutputs(
    `${JSON.stringify(result, null, 2)}\n`,
    formatCompareTable(result),
    compareDir,
    options,
    output,
    cwd,
    true,
  );
  return 0;
}

/** `okloom compare` の入口。終了コードを返す */
export async function compareCommand(
  args: readonly string[],
  output: Output,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): Promise<number> {
  let values: {
    old?: string;
    new?: string;
    "harness-repo"?: string;
    project?: string;
    case?: string[];
    repeat?: string;
    out?: string;
    resume?: string;
    json?: boolean;
    help?: boolean;
  };
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        old: { type: "string" },
        new: { type: "string" },
        "harness-repo": { type: "string" },
        project: { type: "string" },
        case: { type: "string", multiple: true },
        repeat: { type: "string" },
        out: { type: "string" },
        resume: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    output.stderr(`okloom compare: ${messageOf(error)}\n\n${COMPARE_HELP}`);
    return 1;
  }
  if (values.help === true) {
    output.stdout(COMPARE_HELP);
    return 0;
  }
  let options: CompareOptions;
  if (values.resume !== undefined) {
    const extra = (["old", "new", "harness-repo", "project", "case", "repeat"] as const).filter(
      (key) => values[key] !== undefined,
    );
    if (extra.length > 0) {
      output.stderr(
        `okloom compare: --resume には ${extra.map((key) => `--${key}`).join("・")} を付けられません（始めたときの計画を使います）\n`,
      );
      return 1;
    }
    options = {
      kind: "resume",
      compareId: values.resume,
      out: values.out,
      json: values.json === true,
    };
  } else {
    if (values.old === undefined || values.new === undefined) {
      output.stderr(`okloom compare: --old と --new を指定してください\n\n${COMPARE_HELP}`);
      return 1;
    }
    const repeat = values.repeat === undefined ? DEFAULT_COMPARE_REPEAT : Number(values.repeat);
    if (!Number.isInteger(repeat) || repeat < 1 || repeat > 100) {
      output.stderr(
        `okloom compare: --repeat は 1 から 100 の整数にしてください（${values.repeat}）\n`,
      );
      return 1;
    }
    options = {
      kind: "start",
      old: values.old,
      new: values.new,
      harnessRepo: values["harness-repo"],
      project: values.project,
      cases: values.case ?? [],
      repeat,
      out: values.out,
      json: values.json === true,
    };
  }
  try {
    return await execute(options, output, env, cwd);
  } catch (error) {
    if (error instanceof CompareCommandError || error instanceof HarnessError) {
      output.stderr(`okloom compare: ${error.message}\n`);
      return 1;
    }
    throw error;
  }
}
