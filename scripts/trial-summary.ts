/**
 * `okloom run` の実行記録から、通し試験（docs/trials/）に載せる数字をまとめる。
 *
 * 使い方: node scripts/trial-summary.ts [--runs <runs ディレクトリ>] [実行 ID...]
 *   --runs   実行記録の置き場所。省くと、いまのディレクトリのリポジトリの
 *            `<git の共通ディレクトリ>/okloom/runs`（hook の記録も同じ場所にある）
 *   実行 ID を省くと、置き場所の中をすべて読む
 *
 * 記録は packages/cli/src/records.ts の readRunRecords で読む。標準出力に、実行ごとの JSON（TrialRun）を
 * 1 行ずつ書く。読み飛ばした記録（壊れた記録、版 2 以前の M1 の記録など）は、理由を標準エラーに書く。
 * 記録を読むだけで、何も書き換えない。
 */
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  type LoadedRun,
  readRunRecords,
  runsDirOf,
  totalCostUsd,
} from "../packages/cli/src/records.ts";

export type TrialAttempt = {
  readonly attempt: number;
  readonly outcome: string;
  readonly worker: {
    readonly outcome: string;
    readonly seconds: number;
    readonly turns: number | null;
    readonly costUsd: number | null;
  };
  /** 合格なら "ok"、落ちたら "<段>/<種類>"。ゲートまで進まなければ null */
  readonly gate: string | null;
  readonly gateSeconds: number | null;
  readonly evaluator: {
    readonly status: string;
    readonly seconds: number;
    readonly costUsd: number | null;
  } | null;
};

export type TrialRun = {
  readonly runId: string;
  readonly issue: number;
  readonly title: string;
  readonly projectDir: string;
  readonly status: string;
  readonly seconds: number | null;
  readonly attempts: readonly TrialAttempt[];
  readonly costUsd: number;
  readonly pullRequest: string | null;
  /** hook の判定ごとの回数（Stop: block・pass・over_limit・error、PreToolUse: deny・error） */
  readonly stopHook: Readonly<Record<string, number>>;
  readonly preToolUseHook: Readonly<Record<string, number>>;
  /** PreToolUse hook が止めたパス */
  readonly deniedPaths: readonly string[];
};

const seconds = (ms: number): number => Math.round(ms / 1000);

function countDecisions(lines: readonly { readonly decision: string }[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const { decision } of lines) {
    counts[decision] = (counts[decision] ?? 0) + 1;
  }
  return counts;
}

export function summarizeRun({ run, stopHook, preToolUseHook }: LoadedRun): TrialRun {
  return {
    runId: run.runId,
    issue: run.issue.number,
    title: run.issue.title,
    projectDir: run.projectDir,
    status: run.status,
    seconds: run.durationMs === null ? null : seconds(run.durationMs),
    attempts: run.attempts.map((a) => ({
      attempt: a.attempt,
      outcome: a.outcome,
      worker: {
        outcome: a.worker.outcome,
        seconds: seconds(a.worker.durationMs),
        turns: a.worker.numTurns,
        costUsd: a.worker.costUsd,
      },
      gate: a.gate === null ? null : a.gate.ok ? "ok" : `${a.gate.stage}/${a.gate.kind}`,
      gateSeconds: a.gate === null ? null : seconds(a.gate.durationMs),
      evaluator:
        a.evaluator === null
          ? null
          : {
              status: a.evaluator.status,
              seconds: seconds(a.evaluator.durationMs),
              costUsd: a.evaluator.costUsd,
            },
    })),
    costUsd: Math.round(totalCostUsd(run.attempts) * 100) / 100,
    pullRequest: run.pullRequest,
    stopHook: countDecisions(stopHook),
    preToolUseHook: countDecisions(preToolUseHook),
    deniedPaths: preToolUseHook.flatMap((line) => line.hits.map((hit) => hit.path)),
  };
}

const USAGE = "使い方: node scripts/trial-summary.ts [--runs <runs ディレクトリ>] [実行 ID...]\n";

export function main(
  args: readonly string[],
  out: (text: string) => void = (text) => process.stdout.write(text),
  err: (text: string) => void = (text) => process.stderr.write(text),
  cwd: string = process.cwd(),
): number {
  let values: { runs?: string };
  let ids: string[];
  try {
    ({ values, positionals: ids } = parseArgs({
      args: [...args],
      options: { runs: { type: "string" } },
      allowPositionals: true,
      strict: true,
    }));
  } catch (error) {
    err(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 2;
  }
  let runsDir: string;
  try {
    runsDir = values.runs ?? runsDirOf(cwd);
  } catch (error) {
    err(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 2;
  }
  const { runs, skipped } = readRunRecords(runsDir, ids.length > 0 ? ids : undefined);
  for (const loaded of runs) {
    out(`${JSON.stringify(summarizeRun(loaded))}\n`);
  }
  for (const s of skipped) {
    err(
      `読み飛ばしました: ${s.runId}/${s.file}${s.line === null ? "" : `:${s.line}`}: ${s.reason}\n`,
    );
  }
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
