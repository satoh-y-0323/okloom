/**
 * `okloom run` の実行記録から、通し試験（docs/trials/）に載せる数字をまとめる。
 *
 * 使い方: node scripts/trial-summary.ts <runs ディレクトリ> <git の共通ディレクトリ> [実行 ID...]
 *   runs ディレクトリ   ~/.okloom/repos/<名前>-<ハッシュ>/runs
 *   git の共通ディレクトリ  `git rev-parse --git-common-dir` の場所（hook の記録がその下の okloom/runs/ にある）
 *   実行 ID を省くと、runs ディレクトリの中をすべて読む
 *
 * 標準出力に、実行ごとの JSON（TrialRun）を 1 行ずつ書く。記録を読むだけで、何も書き換えない。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export type TrialAttempt = {
  readonly attempt: number;
  readonly outcome: string;
  readonly worker: {
    readonly outcome: string;
    readonly seconds: number | null;
    readonly turns: number | null;
    readonly costUsd: number | null;
  };
  /** 合格なら "ok"、落ちたら "<段>/<種類>"。ゲートまで進まなければ null */
  readonly gate: string | null;
  readonly gateSeconds: number | null;
  readonly evaluator: {
    readonly status: string;
    readonly seconds: number | null;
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

type Json = Record<string, unknown>;

function readJson(path: string): Json | null {
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Json) : null;
}

function readLines(path: string): Json[] {
  if (!existsSync(path)) {
    return [];
  }
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Json);
}

const seconds = (ms: unknown): number | null =>
  typeof ms === "number" ? Math.round(ms / 1000) : null;
const numberOr = (value: unknown): number | null => (typeof value === "number" ? value : null);
const record = (value: unknown): Json =>
  typeof value === "object" && value !== null ? (value as Json) : {};

function countDecisions(lines: readonly Json[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const line of lines) {
    const decision = String(line.decision);
    counts[decision] = (counts[decision] ?? 0) + 1;
  }
  return counts;
}

export function summarizeRun(
  runsDir: string,
  gitCommonDir: string,
  runId: string,
): TrialRun | null {
  const dir = join(runsDir, runId);
  const run = readJson(join(dir, "run.json"));
  if (run === null) {
    return null;
  }
  const attempts: TrialAttempt[] = [];
  let costUsd = 0;
  for (const raw of Array.isArray(run.attempts) ? run.attempts : []) {
    const attempt = record(raw);
    const worker = record(attempt.worker);
    const workerRecord =
      typeof worker.record === "string" ? readJson(join(dir, worker.record)) : null;
    const gate = attempt.gate === null || attempt.gate === undefined ? null : record(attempt.gate);
    const gateRecord = gate === null ? null : readJson(join(dir, String(gate.dir), "gate.json"));
    const evaluator =
      attempt.evaluator === null || attempt.evaluator === undefined
        ? null
        : record(attempt.evaluator);
    const evaluatorRecord =
      evaluator === null ? null : readJson(join(dir, String(evaluator.dir), "claude.json"));
    costUsd += (numberOr(worker.costUsd) ?? 0) + (numberOr(evaluator?.costUsd) ?? 0);
    attempts.push({
      attempt: Number(attempt.attempt),
      outcome: String(attempt.outcome),
      worker: {
        outcome: String(worker.outcome),
        seconds: seconds(workerRecord?.durationMs),
        turns: numberOr(record(workerRecord?.output).num_turns),
        costUsd: numberOr(worker.costUsd),
      },
      gate: gate === null ? null : gate.ok === true ? "ok" : `${gate.stage}/${gate.kind}`,
      gateSeconds: seconds(gateRecord?.durationMs),
      evaluator:
        evaluator === null
          ? null
          : {
              status: String(evaluator.status),
              seconds: seconds(evaluatorRecord?.durationMs),
              costUsd: numberOr(evaluator.costUsd),
            },
    });
  }
  const hookDir = join(gitCommonDir, "okloom", "runs", runId);
  const preToolUse = readLines(join(hookDir, "pre-tool-use-hook.jsonl"));
  const issue = record(run.issue);
  const startedAt = Date.parse(String(run.startedAt));
  const finishedAt = typeof run.finishedAt === "string" ? Date.parse(run.finishedAt) : Number.NaN;
  return {
    runId,
    issue: Number(issue.number),
    title: String(issue.title),
    projectDir: String(run.projectDir),
    status: String(run.status),
    seconds: Number.isNaN(finishedAt) ? null : seconds(finishedAt - startedAt),
    attempts,
    costUsd: Math.round(costUsd * 100) / 100,
    pullRequest: typeof run.pullRequest === "string" ? run.pullRequest : null,
    stopHook: countDecisions(readLines(join(hookDir, "stop-hook.jsonl"))),
    preToolUseHook: countDecisions(preToolUse),
    deniedPaths: preToolUse.flatMap((line) =>
      (Array.isArray(line.hits) ? line.hits : []).map((hit) => String(record(hit).path)),
    ),
  };
}

function main(args: readonly string[]): number {
  const [runsDir, gitCommonDir, ...ids] = args;
  if (runsDir === undefined || gitCommonDir === undefined) {
    process.stderr.write(
      "使い方: node scripts/trial-summary.ts <runs ディレクトリ> <git の共通ディレクトリ> [実行 ID...]\n",
    );
    return 2;
  }
  for (const id of ids.length > 0 ? ids : readdirSync(runsDir).sort()) {
    const summary = summarizeRun(runsDir, gitCommonDir, id);
    if (summary !== null) {
      process.stdout.write(`${JSON.stringify(summary)}\n`);
    }
  }
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
