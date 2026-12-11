/**
 * `okloom failures`：失敗した実行を原因ごとに分類し、多い順に代表の事例を添えて出す（docs/decisions.md「M4 #118」）。
 *
 * 既定では `okloom run` の実行記録（git の共通ディレクトリの下の `okloom/runs/`）を、`--eval <採点 ID>` では
 * 採点（`okloom eval`）の結果と実行記録（`okloom/evals/<採点 ID>/`）を読む。分類は failure-causes.ts が決定論で
 * 付ける。GitHub は使わず、何も書き換えない。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { Output } from "./cli.ts";
import {
  type CauseCount,
  classifyFailure,
  type FailureExample,
  type FailureItem,
  isRunFailure,
  rankFailures,
  unstartedFailure,
} from "./failure-causes.ts";
import { inPeriod, type Period } from "./metrics.ts";
import {
  evalRunsDirOf,
  evalsDirOf,
  type LoadedRun,
  readRunRecords,
  runsDirOf,
  type SkippedRecord,
} from "./records.ts";

/** JSON の出力の版。形を変えたら上げる */
export const FAILURES_VERSION = 1;

export type FailuresSource =
  | { readonly kind: "runs"; readonly dir: string }
  | { readonly kind: "eval"; readonly evalId: string; readonly dir: string };

export type FailuresReport = {
  readonly version: typeof FAILURES_VERSION;
  readonly generatedAt: string;
  readonly source: FailuresSource;
  /** 実行を始めた時刻で絞った期間（採点では null） */
  readonly period: { readonly since: string | null; readonly until: string | null };
  /** 対象にした実行の数 */
  readonly total: number;
  /** 失敗に数えた実行の数 */
  readonly failed: number;
  /** 結末を決めた原因（決定論）。多い順 */
  readonly causes: readonly CauseCount[];
  /** 試行ごとの不合格の原因（決定論）。多い順 */
  readonly attemptCauses: readonly CauseCount[];
  /** 併せて起きたこと（決定論）。多い順 */
  readonly signals: readonly CauseCount[];
  /** 作業役と評価役の申告（LLM。確かめていない）。多い順 */
  readonly reports: readonly CauseCount[];
  /** 失敗ごと（実行を始めた順。採点では動かした順） */
  readonly failures: readonly FailureItem[];
};

/** okloom run の実行記録から数える。runs は期間で絞る前のものでよい */
export function analyzeRuns(
  runs: readonly LoadedRun[],
  period: Period,
): { readonly total: number; readonly failures: FailureItem[] } {
  const inRange = runs.filter((l) => l.run.eval === null && inPeriod(l.run.startedAt, period));
  return {
    total: inRange.length,
    failures: inRange.filter((l) => isRunFailure(l.run)).map((l) => classifyFailure(l)),
  };
}

/** 採点の結果（result.json）のうち、分類に使う項目 */
export type EvalRunSummary = {
  readonly caseId: string;
  readonly round: number;
  readonly expect: string;
  readonly runId: string;
  readonly runRecord: string | null;
  readonly status: string;
  readonly outcome: string;
  readonly reason: string | null;
  readonly outcomeMatches: boolean;
  readonly matched: boolean;
  readonly checks: readonly { readonly kind: string; readonly status: string }[];
};

/**
 * 読める result.json の版。版 2 はトレースの検査を、版 3 は動いたハーネスの記録（`harness` の
 * 場所とプラグイン）を足しただけで、ここで使う項目（`runs`）は版 1 と同じ
 */
const EVAL_RESULT_VERSIONS: readonly unknown[] = [1, 2, 3];

/** 採点の結果を読む。分類に使う項目の形だけを確かめ、崩れていれば例外 */
export function readEvalRuns(evalDir: string): EvalRunSummary[] {
  const file = join(evalDir, "result.json");
  if (!existsSync(file)) throw new FailuresError(`${file} がありません`);
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new FailuresError(`${file} を JSON として読めません: ${messageOf(error)}`);
  }
  const result = value as { version?: unknown; runs?: unknown };
  if (!EVAL_RESULT_VERSIONS.includes(result?.version) || !Array.isArray(result.runs)) {
    throw new FailuresError(`${file} は版 1・2・3 の採点の結果ではありません`);
  }
  return result.runs.map((run: unknown, i: number) => {
    const r = run as Record<string, unknown>;
    const ok =
      typeof r === "object" &&
      r !== null &&
      typeof r.caseId === "string" &&
      typeof r.round === "number" &&
      typeof r.expect === "string" &&
      typeof r.runId === "string" &&
      (r.runRecord === null || typeof r.runRecord === "string") &&
      typeof r.status === "string" &&
      typeof r.outcome === "string" &&
      (r.reason === null || typeof r.reason === "string") &&
      typeof r.outcomeMatches === "boolean" &&
      typeof r.matched === "boolean" &&
      Array.isArray(r.checks) &&
      r.checks.every(
        (c: unknown) =>
          typeof c === "object" &&
          c !== null &&
          typeof (c as { kind?: unknown }).kind === "string" &&
          typeof (c as { status?: unknown }).status === "string",
      );
    if (!ok) throw new FailuresError(`${file} の runs[${i}] の形が崩れています`);
    return r as unknown as EvalRunSummary;
  });
}

/** 採点の結果から数える。点数に数えなかった回が失敗 */
export function analyzeEval(
  evalRuns: readonly EvalRunSummary[],
  loaded: readonly LoadedRun[],
): { readonly total: number; readonly failures: FailureItem[] } {
  const byId = new Map(loaded.map((l) => [l.run.runId, l]));
  const failures: FailureItem[] = [];
  for (const run of evalRuns) {
    if (run.matched) continue;
    const record = byId.get(run.runId);
    if (record === undefined) {
      failures.push(
        unstartedFailure({
          runId: run.runId,
          caseId: run.caseId,
          round: run.round,
          status: run.status,
          reason: run.runRecord === null ? run.reason : `run.json を読めません（${run.runRecord}）`,
        }),
      );
      continue;
    }
    failures.push(
      classifyFailure(record, {
        caseId: run.caseId,
        round: run.round,
        expect: run.expect,
        outcome: run.outcome,
        outcomeMatches: run.outcomeMatches,
        checks: run.checks,
      }),
    );
  }
  return { total: evalRuns.length, failures };
}

export function buildReport(input: {
  readonly source: FailuresSource;
  readonly period: Period | null;
  readonly total: number;
  readonly failures: readonly FailureItem[];
  readonly now: Date;
}): FailuresReport {
  return {
    version: FAILURES_VERSION,
    generatedAt: input.now.toISOString(),
    source: input.source,
    period: {
      since: input.period?.since?.toISOString() ?? null,
      until: input.period?.until?.toISOString() ?? null,
    },
    total: input.total,
    failed: input.failures.length,
    ...rankFailures(input.failures),
    failures: input.failures,
  };
}

// ---- 表（人が読む。Markdown） ----

/** 表のセルに入れる。| と改行を崩さないようにし、長ければ切る */
function cell(text: string, max = 160): string {
  const flat = text.replace(/\r?\n/g, " ").replaceAll("|", "\\|").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function exampleText(example: FailureExample): string {
  if (example.caseId !== null) return `${example.caseId}（\`${example.runId}\`）`;
  return `\`${example.runId}\`${example.issue === null ? "" : `（#${example.issue}）`}`;
}

function rankTable(counts: readonly CauseCount[], countLabel: string): string[] {
  if (counts.length === 0) return ["なし"];
  return [
    `| 順位 | 原因 | id | ${countLabel} | 代表の事例 |`,
    "|---:|---|---|---:|---|",
    ...counts.map(
      (c, i) =>
        `| ${i + 1} | ${cell(c.label)} | \`${c.id}\` | ${c.count} | ${c.examples.map(exampleText).join("、")} |`,
    ),
  ];
}

export function formatFailuresTable(report: FailuresReport): string {
  const { source } = report;
  const lines: string[] = [];
  if (source.kind === "eval") {
    lines.push(`# 失敗の原因（採点 ${source.evalId}）`, "");
    lines.push(`採点の ${report.total} 回のうち、点数に数えなかった回 ${report.failed} 回。`, "");
  } else {
    const period = `${report.period.since ?? "はじめ"} 〜 ${report.period.until ?? "いま"}`;
    lines.push(`# 失敗の原因（okloom run の実行の開始: ${period}）`, "");
    lines.push(`実行 ${report.total} 回のうち、失敗 ${report.failed} 回。`, "");
  }
  lines.push(
    "## 結末を決めた原因（記録から決定論で分類。多い順）",
    "",
    ...rankTable(report.causes, "失敗の数"),
    "",
    "## 試行ごとの不合格の原因（決定論）",
    "",
    ...rankTable(report.attemptCauses, "試行の数"),
    "",
    "## 併せて起きたこと（決定論。observe で止めなかった段・hook・トレースの検査）",
    "",
    ...rankTable(report.signals, "失敗の数"),
    "",
    "## 作業役と評価役の申告（LLM。確かめていない。決定論の分類には使っていない）",
    "",
    ...rankTable(report.reports, "失敗の数"),
  );
  if (report.failures.length > 0) {
    lines.push(
      "",
      "## 失敗ごと",
      "",
      "| 実行 | 結末 | 結末を決めた原因 | 根拠 | 試行ごとの不合格 | 申告 |",
      "|---|---|---|---|---|---:|",
    );
    for (const item of report.failures) {
      const attempts = item.attempts.map((a) => `${a.attempt}: \`${a.id}\``).join("、");
      lines.push(
        `| ${exampleText(item)} | ${item.status} | \`${item.cause.id}\` | ${cell(item.cause.detail)} | ${attempts || "-"} | ${item.reports.length} |`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

// ---- コマンド ----

export const FAILURES_HELP = `使い方: okloom failures [オプション]

失敗した実行を原因ごとに分類し、多い順に代表の事例（実行 ID・事例 ID）を添えて出す
（docs/decisions.md「M4 #118」）。分類は実行記録・ゲートの記録・hook の記録・トレースの検査・採点の結果から
決定論で付ける。作業役と評価役が書いた Okloom への報告は、LLM の申告として別に並べる。

既定では okloom run の実行記録（git の共通ディレクトリの下の okloom/runs/）を読み、人に回した・戻した・
ランナーが失敗した実行と、自動マージで止まった実行を失敗に数える（承認判定の規則で人に回した PR は数えない）。
--eval では採点の結果を読み、点数に数えなかった回を失敗に数える。
GitHub は使わず、何も書き換えない。

終了コード: 0 = 出した、1 = 出せなかった（記録がない、引数の誤り）

オプション:
  --eval <採点 ID>  採点（okloom eval）の結果を読む（git の共通ディレクトリの下の okloom/evals/<採点 ID>/）
  --since <時刻>    この時刻以後に始めた実行を数える（okloom run の実行記録だけ）
  --until <時刻>    この時刻より前に始めた実行を数える（okloom run の実行記録だけ）
  --json            表の代わりに JSON（機械が読む形）を出す
  -h, --help        この説明を表示する
`;

class FailuresError extends Error {}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseTime(value: string | undefined, name: string): Date | null {
  if (value === undefined) return null;
  const time = Date.parse(value);
  if (Number.isNaN(time)) throw new FailuresError(`--${name} が時刻として読めません: ${value}`);
  return new Date(time);
}

function reportSkipped(skipped: readonly SkippedRecord[], output: Output): void {
  for (const s of skipped) {
    output.stderr(
      `読み飛ばしました: ${s.runId}/${s.file}${s.line === null ? "" : `:${s.line}`}: ${s.reason}\n`,
    );
  }
}

/** `okloom failures` の入口。終了コードを返す */
export function failuresCommand(
  args: readonly string[],
  output: Output,
  cwd: string = process.cwd(),
  now: Date = new Date(),
): number {
  let values: { eval?: string; since?: string; until?: string; json?: boolean; help?: boolean };
  let period: Period;
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        eval: { type: "string" },
        since: { type: "string" },
        until: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: false,
    }));
    if (values.help === true) {
      output.stdout(FAILURES_HELP);
      return 0;
    }
    period = { since: parseTime(values.since, "since"), until: parseTime(values.until, "until") };
    if (values.eval !== undefined) {
      if (values.since !== undefined || values.until !== undefined) {
        throw new FailuresError("--since と --until は --eval と一緒には使えません");
      }
      if (!/^[\w.-]+$/.test(values.eval) || values.eval.startsWith(".")) {
        throw new FailuresError(`採点 ID として読めません: ${values.eval}`);
      }
    }
  } catch (error) {
    output.stderr(`okloom failures: ${messageOf(error)}\n\n${FAILURES_HELP}`);
    return 1;
  }

  let report: FailuresReport;
  try {
    const evalId = values.eval;
    if (evalId !== undefined) {
      const evalDir = join(evalsDirOf(cwd), evalId);
      const evalRuns = readEvalRuns(evalDir);
      const { runs, skipped } = readRunRecords(
        evalRunsDirOf(cwd, evalId),
        evalRuns.filter((r) => !r.matched && r.runRecord !== null).map((r) => r.runId),
      );
      reportSkipped(skipped, output);
      const { total, failures } = analyzeEval(evalRuns, runs);
      report = buildReport({
        source: { kind: "eval", evalId, dir: evalDir },
        period: null,
        total,
        failures,
        now,
      });
    } else {
      const runsDir = runsDirOf(cwd);
      const { runs, skipped } = readRunRecords(runsDir);
      reportSkipped(skipped, output);
      const { total, failures } = analyzeRuns(runs, period);
      report = buildReport({
        source: { kind: "runs", dir: runsDir },
        period,
        total,
        failures,
        now,
      });
    }
  } catch (error) {
    // 採点の結果がない・崩れている、git の共通ディレクトリがわからない（records.ts の runsDirOf）
    if (!(error instanceof Error)) throw error;
    output.stderr(`okloom failures: ${error.message}\n`);
    return 1;
  }
  output.stdout(
    values.json === true ? `${JSON.stringify(report, null, 2)}\n` : formatFailuresTable(report),
  );
  return 0;
}
