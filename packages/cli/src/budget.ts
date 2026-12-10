/**
 * Issue 1 件あたりの費用と時間の上限（予算）。`okloom run` が試行をまたいで使った額と時間を数え、
 * 作業役・評価役を起動するたびに、残りを `--max-budget-usd` と時間の上限にして渡す。残りが
 * 起動に足りなければ、次の起動をせずに人に回す（decisions.md「M2 #55」）。
 *
 * - 費用は claude が返した `total_cost_usd`（USD）の合計で数える。時間切れなどで値を返さなかった
 *   起動の分は数えられないので、回数だけを残す
 * - 時間は、Issue を取り込んで実行を始めてからの実時間で数える。検証ゲートのコマンドの時間も含む。
 *   PR を作った後の自動マージ（順番待ち・CI 待ち）は含めない
 */

import type { BudgetLimits } from "./config.ts";
import type { BudgetExceeded } from "./records.ts";

/** これより残りが少なければ、claude を起動しない（1 セント・1 秒） */
export const MIN_LAUNCH_USD = 0.01;
export const MIN_LAUNCH_MS = 1_000;

export type BudgetStatus = {
  readonly maxCostUsd: number;
  readonly maxDurationMs: number;
  /** claude が返した費用の合計 */
  readonly spentUsd: number;
  /** 費用を返さなかった起動の数（その分は spentUsd に入っていない） */
  readonly unknownCostRuns: number;
  readonly elapsedMs: number;
  /** 残り。上限を超えていれば 0 */
  readonly remainingUsd: number;
  readonly remainingMs: number;
};

/** 1 回の起動に渡す上限 */
export type LaunchLimits = {
  /** `--max-budget-usd`。セント未満を切り捨てる */
  readonly maxBudgetUsd: number;
  /** 時間の上限（ミリ秒）。起動ごとの上限（capMs）と残りの短いほう */
  readonly timeoutMs: number;
};

/** 1 回の実行の予算。起動のたびに費用を足す */
export class Budget {
  readonly limits: BudgetLimits;
  readonly #startedAtMs: number;
  readonly #now: () => number;
  #spentUsd = 0;
  #unknownCostRuns = 0;

  constructor(limits: BudgetLimits, startedAtMs: number, now: () => number = Date.now) {
    this.limits = limits;
    this.#startedAtMs = startedAtMs;
    this.#now = now;
  }

  /** claude を 1 回起動した後に呼ぶ。費用を返さなかったら null */
  add(costUsd: number | null): void {
    if (costUsd === null) {
      this.#unknownCostRuns += 1;
    } else {
      this.#spentUsd += costUsd;
    }
  }

  status(): BudgetStatus {
    const maxDurationMs = this.limits.maxMinutes * 60_000;
    const elapsedMs = Math.max(0, this.#now() - this.#startedAtMs);
    return {
      maxCostUsd: this.limits.maxCostUsd,
      maxDurationMs,
      spentUsd: this.#spentUsd,
      unknownCostRuns: this.#unknownCostRuns,
      elapsedMs,
      remainingUsd: Math.max(0, this.limits.maxCostUsd - this.#spentUsd),
      remainingMs: Math.max(0, maxDurationMs - elapsedMs),
    };
  }
}

/** 残りが起動に足りなければ、足りないもの（両方なら費用）。足りれば null */
export function exceededBy(status: BudgetStatus): BudgetExceeded | null {
  if (floorCents(status.remainingUsd) < MIN_LAUNCH_USD) return "cost";
  if (status.remainingMs < MIN_LAUNCH_MS) return "time";
  return null;
}

function floorCents(usd: number): number {
  // 0.1 + 0.2 のような誤差で 1 セント落とさないよう、少しだけ足してから切り捨てる
  return Math.floor(usd * 100 + 1e-6) / 100;
}

/** 起動に渡す上限。capMs は役ごとの 1 回の上限（作業役 60 分・評価役 30 分） */
export function launchLimits(status: BudgetStatus, capMs: number): LaunchLimits {
  return {
    maxBudgetUsd: floorCents(status.remainingUsd),
    timeoutMs: Math.min(capMs, status.remainingMs),
  };
}

export function formatUsd(usd: number): string {
  return `$${usd.toFixed(2)}`;
}

/** 「3 分 12 秒」の形。1 分未満なら秒だけ、ちょうどなら分だけ */
export function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes === 0) return `${rest} 秒`;
  return rest === 0 ? `${minutes} 分` : `${minutes} 分 ${rest} 秒`;
}

function unknownNote(status: BudgetStatus): string {
  return status.unknownCostRuns === 0
    ? ""
    : `（費用を返さずに終わった起動が ${status.unknownCostRuns} 回あり、その分は含みません）`;
}

/** 作業役・評価役のプロンプトに入れる節。この起動に渡す上限も書く */
export function formatBudgetSection(status: BudgetStatus, launch: LaunchLimits): string {
  return `## 予算
この Issue には、Okloom の設定で費用と時間の上限があります。値は Okloom が数えたもので、この起動の前の時点のものです。
- 費用：上限 ${formatUsd(status.maxCostUsd)}、これまでに使った額 ${formatUsd(status.spentUsd)}${unknownNote(status)}、残り ${formatUsd(status.remainingUsd)}。この起動は ${formatUsd(launch.maxBudgetUsd)} を超えると止まります
- 時間：上限 ${formatDuration(status.maxDurationMs)}、これまでに ${formatDuration(status.elapsedMs)}（検証ゲートのコマンドの時間を含む）、残り ${formatDuration(status.remainingMs)}。この起動は ${formatDuration(launch.timeoutMs)}で止まります
上限に達すると、Okloom は次の起動をせずに Issue を人に回します。残りに合わせて進め方を選んでください（時間のかかるコマンドを何度も通しで動かさない、など）。
`;
}

/** 上限に達して人に回すときの 1 文 */
export function formatExceededHeadline(exceeded: BudgetExceeded, status: BudgetStatus): string {
  const spent = `使った額は ${formatUsd(status.spentUsd)}${unknownNote(status)}、経過時間は ${formatDuration(status.elapsedMs)}です`;
  return exceeded === "cost"
    ? `Issue 1 件あたりの費用の上限（${formatUsd(status.maxCostUsd)}）に達したので、次の起動をせずに止めました。${spent}。`
    : `Issue 1 件あたりの時間の上限（${formatDuration(status.maxDurationMs)}）に達したので、次の起動をせずに止めました。${spent}。`;
}
