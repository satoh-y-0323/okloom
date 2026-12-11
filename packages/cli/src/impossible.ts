/**
 * `okloom impossible`：採点（`okloom eval`）で解けなかった事例を、プロジェクトの `.okloom/IMPOSSIBLE.md` に記録する
 * （docs/decisions.md「M4 #120」。architecture.md 10 章の「採用」）。
 *
 * - 「解けなかった」は、1 回の採点で、期待が solved の事例を動かした回が 1 回も合わず、そのうち 1 回以上は
 *   実際に挑んで落ちた（結末を決めた原因が環境（environment）とランナー（runner）以外）もの。環境やランナーの
 *   せいで止まった回だけなら「判定できない」として記録しない
 * - 記録の正本は `.okloom/impossible.json`（版は IMPOSSIBLE_VERSION。形はこのファイルの ImpossibleFile）。
 *   `IMPOSSIBLE.md` はそこから毎回すべて書き直す。どちらも Okloom が書き、人は手で直さない
 * - 項目は、事例 ID・タスク（Issue の題名と本文）・作業役に渡したプロンプト（1 回目の実行の 1 回目の試行）・
 *   文脈（ベースのコミット・ハーネスの版とコミット）・回ごとの失敗の原因の分類（failure-causes.ts）と失敗した
 *   チェック・実行記録の場所（git の共通ディレクトリからの相対）・採点ごとの履歴
 * - 記録した事例が次の採点で 1 回でも合えば「解けるようになった」に移す。また解けなければ「解けていない」に戻す
 * - 同じ採点を 2 回反映しても変わらない。記録より古い採点は、その事例には反映しない
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import type { Output } from "./cli.ts";
import { type EvalResult, readEvalResult } from "./eval.ts";
import { EVAL_DIR, EVAL_ISSUE_FILE } from "./eval-set.ts";
import { causeLabel, type FailureItem } from "./failure-causes.ts";
import { analyzeEval } from "./failures.ts";
import { evalRunsDirOf, evalsDirOf, type LoadedRun, readRunRecords } from "./records.ts";

/** impossible.json の版。形を変えたら上げ、decisions.md に書く */
export const IMPOSSIBLE_VERSION = 1;
/** 正本（Okloom が読む）。プロジェクトのディレクトリからの相対 */
export const IMPOSSIBLE_JSON = ".okloom/impossible.json";
/** 人が読む記録。プロジェクトのディレクトリからの相対 */
export const IMPOSSIBLE_MD = ".okloom/IMPOSSIBLE.md";

/** 実際に挑んだ回に数えない原因の大分類（環境とランナーのせいで止まった） */
const NOT_TRIED_GROUPS: ReadonlySet<string> = new Set(["environment", "runner"]);

export type HarnessRef = {
  readonly okloomVersion: string;
  readonly commit: string;
  readonly dirty: boolean;
};

/** 失敗したチェック 1 つ */
export type ImpossibleCheck = {
  readonly index: number;
  readonly kind: string;
  readonly status: "failed" | "error";
  readonly detail: string;
};

/** 合わなかった 1 回の実行 */
export type ImpossibleRun = {
  readonly runId: string;
  readonly round: number;
  readonly outcome: string;
  readonly reason: string | null;
  /** 結末を決めた原因（failure-causes.ts。決定論） */
  readonly cause: { readonly id: string; readonly detail: string };
  /** 試行ごとの不合格の原因の id（試行の順） */
  readonly attemptCauses: readonly string[];
  readonly failedChecks: readonly ImpossibleCheck[];
  /** 実行記録の場所（git の共通ディレクトリからの相対。`/` 区切り） */
  readonly record: string;
};

/** 解けなかった採点 1 回の証拠 */
export type ImpossibleEvidence = {
  readonly evalId: string;
  readonly finishedAt: string;
  /** ベースのコミット。わからなければ null */
  readonly baseCommit: string | null;
  readonly harness: HarnessRef;
  readonly task: { readonly title: string; readonly body: string | null };
  /** 作業役に渡したプロンプト（1 回目の実行の 1 回目の試行）。記録がなければ null */
  readonly prompt: { readonly runId: string; readonly text: string } | null;
  /** 合わなかった回（動かした順） */
  readonly runs: readonly ImpossibleRun[];
};

/** 採点 1 回の、この事例の結果 */
export type ImpossibleHistory = {
  readonly evalId: string;
  readonly finishedAt: string;
  readonly harness: HarnessRef;
  readonly matched: number;
  readonly runs: number;
  /** 実際に挑んだ回（環境とランナーのせいで止まった回を除く） */
  readonly tried: number;
};

export type ImpossibleEntry = {
  readonly caseId: string;
  readonly status: "unsolved" | "solved";
  /** 初めて記録した採点 */
  readonly firstEvalId: string;
  /** 最後に解けなかった採点の証拠 */
  readonly evidence: ImpossibleEvidence;
  /** この事例を反映した採点（古い順） */
  readonly history: readonly ImpossibleHistory[];
};

export type ImpossibleFile = {
  readonly version: typeof IMPOSSIBLE_VERSION;
  readonly projectDir: string;
  /** 事例 ID の順 */
  readonly entries: readonly ImpossibleEntry[];
};

/** 採点 1 回の、事例ごとの判定 */
export type CaseVerdict = "solved" | "unsolved" | "undetermined" | "not_applicable";

export type CaseJudgement = {
  readonly caseId: string;
  readonly expect: string;
  readonly matched: number;
  readonly runs: number;
  readonly tried: number;
  readonly verdict: CaseVerdict;
};

/**
 * 事例ごとに、解けたか・解けなかったかを決める（純粋な関数）。failures は analyzeEval の結果（合わなかった回）。
 * expect が solved でない事例は対象外（人に回るべき事例が合格したのは検証の見落としで、okloom failures が数える）
 */
export function judgeCases(
  result: Pick<EvalResult, "cases" | "runs">,
  failures: readonly FailureItem[],
): CaseJudgement[] {
  const causeOf = new Map(failures.map((f) => [f.runId, f.cause]));
  return result.cases.map((c) => {
    const own = result.runs.filter((run) => run.caseId === c.id);
    const matched = own.filter((run) => run.matched).length;
    const tried = own.filter((run) => {
      if (run.matched) return true;
      const cause = causeOf.get(run.runId);
      return cause !== undefined && !NOT_TRIED_GROUPS.has(cause.group);
    }).length;
    const verdict: CaseVerdict =
      c.expect !== "solved"
        ? "not_applicable"
        : matched > 0
          ? "solved"
          : tried > 0
            ? "unsolved"
            : "undetermined";
    return { caseId: c.id, expect: c.expect, matched, runs: own.length, tried, verdict };
  });
}

/** 反映した結果の、事例ごとの変化 */
export type ImpossibleChangeKind =
  /** 新しく記録した */
  | "recorded"
  /** 記録していて、また解けなかった（証拠を新しくした） */
  | "still_unsolved"
  /** 記録していて、解けるようになった */
  | "resolved"
  /** 解けるようになっていたが、また解けなくなった */
  | "relapsed"
  /** 解けるようになっていて、また解けた */
  | "still_solved"
  /** 環境やランナーのせいで止まった回だけで、判定できなかった（記録は変えない） */
  | "undetermined"
  /** この採点はすでに反映したか、記録より古い（記録は変えない） */
  | "skipped";

export type ImpossibleChange = {
  readonly caseId: string;
  readonly kind: ImpossibleChangeKind;
  readonly matched: number;
  readonly runs: number;
};

/** 採点 1 回分の材料（I/O で集めたもの） */
export type EvalEvidenceInput = {
  readonly evalId: string;
  readonly finishedAt: string;
  readonly harness: HarnessRef;
  readonly judgements: readonly CaseJudgement[];
  /** 解けなかった事例の証拠（caseId ごと） */
  readonly evidence: ReadonlyMap<string, ImpossibleEvidence>;
};

/** 記録に採点 1 回を反映する（純粋な関数） */
export function applyEval(
  file: ImpossibleFile,
  input: EvalEvidenceInput,
): { readonly file: ImpossibleFile; readonly changes: ImpossibleChange[] } {
  const entries = new Map(file.entries.map((e) => [e.caseId, e]));
  const changes: ImpossibleChange[] = [];
  for (const j of input.judgements) {
    if (j.verdict === "not_applicable") continue;
    const change = (kind: ImpossibleChangeKind): void => {
      changes.push({ caseId: j.caseId, kind, matched: j.matched, runs: j.runs });
    };
    const entry = entries.get(j.caseId);
    if (j.verdict === "undetermined") {
      if (entry !== undefined || j.runs > 0) change("undetermined");
      continue;
    }
    if (entry === undefined && j.verdict === "solved") continue;
    const latest = entry?.history.at(-1);
    if (
      entry !== undefined &&
      (entry.history.some((h) => h.evalId === input.evalId) ||
        (latest !== undefined && latest.finishedAt > input.finishedAt))
    ) {
      change("skipped");
      continue;
    }
    const history: ImpossibleHistory = {
      evalId: input.evalId,
      finishedAt: input.finishedAt,
      harness: input.harness,
      matched: j.matched,
      runs: j.runs,
      tried: j.tried,
    };
    if (j.verdict === "unsolved") {
      const evidence = input.evidence.get(j.caseId);
      if (evidence === undefined) throw new Error(`事例 ${j.caseId} の証拠がありません`);
      entries.set(j.caseId, {
        caseId: j.caseId,
        status: "unsolved",
        firstEvalId: entry?.firstEvalId ?? input.evalId,
        evidence,
        history: [...(entry?.history ?? []), history],
      });
      change(
        entry === undefined
          ? "recorded"
          : entry.status === "solved"
            ? "relapsed"
            : "still_unsolved",
      );
      continue;
    }
    // solved（entry は必ずある）
    if (entry === undefined) continue;
    entries.set(j.caseId, { ...entry, status: "solved", history: [...entry.history, history] });
    change(entry.status === "unsolved" ? "resolved" : "still_solved");
  }
  const sorted = [...entries.values()].sort((a, b) =>
    a.caseId < b.caseId ? -1 : a.caseId > b.caseId ? 1 : 0,
  );
  return { file: { ...file, entries: sorted }, changes };
}

// ---- Markdown ----

/** 中身に含まれる最も長いバッククォートの並びより長い囲み */
function fenceFor(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  return "`".repeat(Math.max(3, longest + 1));
}

function codeBlock(text: string, lang: string): string[] {
  const fence = fenceFor(text);
  return [`${fence}${lang}`, text.replace(/\n$/, ""), fence];
}

function cell(text: string, max = 200): string {
  const flat = text.replace(/\r?\n/g, " ").replaceAll("|", "\\|").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

const short = (commit: string): string => commit.slice(0, 12);

function harnessText(h: HarnessRef): string {
  return `okloom ${h.okloomVersion}（コミット \`${short(h.commit)}\`${h.dirty ? "、コミットしていない変更あり" : ""}）`;
}

function entryLines(entry: ImpossibleEntry): string[] {
  const { evidence } = entry;
  const last = entry.history.at(-1);
  const lines = [`### \`${entry.caseId}\` ${cell(evidence.task.title)}`, ""];
  if (entry.status === "solved" && last !== undefined) {
    lines.push(
      `- 解けるようになった: 採点 \`${last.evalId}\` で ${last.matched}/${last.runs} 回合った（${harnessText(last.harness)}）`,
    );
  }
  lines.push(
    `- 初めて記録した採点: \`${entry.firstEvalId}\`。最後に解けなかった採点: \`${evidence.evalId}\`（${evidence.finishedAt}）`,
    `- 文脈: ベースのコミット ${evidence.baseCommit === null ? "（不明）" : `\`${evidence.baseCommit}\``}、ハーネス ${harnessText(evidence.harness)}`,
    "",
    "#### 失敗の原因と失敗したチェック（最後に解けなかった採点）",
    "",
    "| 回 | 実行 | 結末 | 結末を決めた原因 | 根拠 | 試行ごとの不合格 |",
    "|---:|---|---|---|---|---|",
  );
  for (const run of evidence.runs) {
    const attempts = run.attemptCauses.map((id, i) => `${i + 1}: \`${id}\``).join("、");
    lines.push(
      `| ${run.round} | \`${run.runId}\` | ${run.outcome} | \`${run.cause.id}\` ${cell(causeLabel(run.cause.id))} | ${cell(run.cause.detail)} | ${attempts || "-"} |`,
    );
  }
  const checks = evidence.runs.flatMap((run) =>
    run.failedChecks.map(
      (c) =>
        `- ${run.round} 回目 checks[${c.index}]（${c.kind}）${c.status}: ${cell(c.detail, 400)}`,
    ),
  );
  lines.push("", ...(checks.length === 0 ? ["- 失敗したチェック: なし"] : checks));
  lines.push(
    "",
    "#### 実行記録（git の共通ディレクトリからの相対。採点した手元にだけある）",
    "",
    ...evidence.runs.map((run) => `- ${run.round} 回目: \`${run.record}\``),
    "",
    "#### 採点ごとの結果",
    "",
    "| 採点 | 終わった時刻 | ハーネス | 合った回 | 実際に挑んだ回 |",
    "|---|---|---|---:|---:|",
    ...entry.history.map(
      (h) =>
        `| \`${h.evalId}\` | ${h.finishedAt} | ${harnessText(h.harness)} | ${h.matched}/${h.runs} | ${h.tried} |`,
    ),
    "",
    "#### タスク（Issue の題名と本文）",
    "",
    `題名: ${cell(evidence.task.title)}`,
    "",
  );
  if (evidence.task.body === null) {
    lines.push("本文: （評価セットに issue.md が見つからなかった）");
  } else {
    lines.push(
      "<details><summary>本文（issue.md）</summary>",
      "",
      ...codeBlock(evidence.task.body, "markdown"),
      "",
      "</details>",
    );
  }
  lines.push("", "#### 作業役に渡したプロンプト", "");
  if (evidence.prompt === null) {
    lines.push("（作業役を起動する前に止まったか、起動の記録がない）");
  } else {
    lines.push(
      `<details><summary>実行 ${evidence.prompt.runId} の 1 回目の試行（worker-1.json の prompt）</summary>`,
      "",
      ...codeBlock(evidence.prompt.text, "text"),
      "",
      "</details>",
    );
  }
  lines.push("");
  return lines;
}

/** IMPOSSIBLE.md の中身（impossible.json から決定論で書く） */
export function formatImpossibleMarkdown(file: ImpossibleFile): string {
  const unsolved = file.entries.filter((e) => e.status === "unsolved");
  const solved = file.entries.filter((e) => e.status === "solved");
  const lines = [
    "# 解けなかった事例（IMPOSSIBLE.md）",
    "",
    `> このファイルは \`okloom impossible\` が \`${IMPOSSIBLE_JSON}\` から書きます。手で直さないでください（次に書くときに上書きされます）。`,
    "",
    "採点（`okloom eval`）で、期待が solved の事例を動かした回が 1 回も合わず、そのうち 1 回以上は実際に挑んで落ちた（環境やランナーのせいで止まったのではない）事例の記録です。次の採点で 1 回でも合えば「解けるようになった事例」に移します（docs/decisions.md「M4 #120」）。",
    "",
    `- プロジェクト: \`${file.projectDir}\``,
    `- 解けていない事例: ${unsolved.length} 件`,
    `- 解けるようになった事例: ${solved.length} 件`,
    "",
    "## 解けていない事例",
    "",
  ];
  if (unsolved.length === 0) lines.push("なし", "");
  for (const entry of unsolved) lines.push(...entryLines(entry));
  lines.push("## 解けるようになった事例", "");
  if (solved.length === 0) lines.push("なし", "");
  for (const entry of solved) lines.push(...entryLines(entry));
  return `${lines.join("\n").replace(/\n+$/, "")}\n`;
}

// ---- impossible.json の読み書き ----

export class ImpossibleError extends Error {}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === "string";
const isNullableString = (v: unknown): v is string | null => v === null || typeof v === "string";
const isCount = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;

function isHarness(v: unknown): v is HarnessRef {
  return (
    isObject(v) && isString(v.okloomVersion) && isString(v.commit) && typeof v.dirty === "boolean"
  );
}

function isRun(v: unknown): v is ImpossibleRun {
  return (
    isObject(v) &&
    isString(v.runId) &&
    isCount(v.round) &&
    isString(v.outcome) &&
    isNullableString(v.reason) &&
    isObject(v.cause) &&
    isString(v.cause.id) &&
    isString(v.cause.detail) &&
    Array.isArray(v.attemptCauses) &&
    v.attemptCauses.every(isString) &&
    Array.isArray(v.failedChecks) &&
    v.failedChecks.every(
      (c) =>
        isObject(c) &&
        isCount(c.index) &&
        isString(c.kind) &&
        (c.status === "failed" || c.status === "error") &&
        isString(c.detail),
    ) &&
    isString(v.record)
  );
}

function isEvidence(v: unknown): v is ImpossibleEvidence {
  return (
    isObject(v) &&
    isString(v.evalId) &&
    isString(v.finishedAt) &&
    isNullableString(v.baseCommit) &&
    isHarness(v.harness) &&
    isObject(v.task) &&
    isString(v.task.title) &&
    isNullableString(v.task.body) &&
    (v.prompt === null ||
      (isObject(v.prompt) && isString(v.prompt.runId) && isString(v.prompt.text))) &&
    Array.isArray(v.runs) &&
    v.runs.every(isRun)
  );
}

function isHistory(v: unknown): v is ImpossibleHistory {
  return (
    isObject(v) &&
    isString(v.evalId) &&
    isString(v.finishedAt) &&
    isHarness(v.harness) &&
    isCount(v.matched) &&
    isCount(v.runs) &&
    isCount(v.tried)
  );
}

/** impossible.json の中身を確かめる。崩れていれば何が崩れているかを返す */
export function parseImpossibleFile(value: unknown): ImpossibleFile | string {
  if (!isObject(value)) return "JSON のオブジェクトではありません";
  if (value.version !== IMPOSSIBLE_VERSION) return `版が ${IMPOSSIBLE_VERSION} ではありません`;
  if (!isString(value.projectDir)) return "projectDir がありません";
  if (!Array.isArray(value.entries)) return "entries が配列ではありません";
  for (const [i, e] of value.entries.entries()) {
    const ok =
      isObject(e) &&
      isString(e.caseId) &&
      (e.status === "unsolved" || e.status === "solved") &&
      isString(e.firstEvalId) &&
      isEvidence(e.evidence) &&
      Array.isArray(e.history) &&
      e.history.length > 0 &&
      e.history.every(isHistory);
    if (!ok) return `entries[${i}] の形が崩れています`;
  }
  return value as ImpossibleFile;
}

/** プロジェクトの impossible.json を読む。なければ空の記録 */
export function readImpossibleFile(projectAbs: string, projectDir: string): ImpossibleFile {
  const file = join(projectAbs, IMPOSSIBLE_JSON);
  if (!existsSync(file)) return { version: IMPOSSIBLE_VERSION, projectDir, entries: [] };
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new ImpossibleError(`${file} を JSON として読めません: ${messageOf(error)}`);
  }
  const parsed = parseImpossibleFile(value);
  if (typeof parsed === "string") throw new ImpossibleError(`${file}: ${parsed}`);
  return parsed;
}

function writeImpossibleFiles(projectAbs: string, file: ImpossibleFile): void {
  const json = join(projectAbs, IMPOSSIBLE_JSON);
  mkdirSync(dirname(json), { recursive: true });
  writeFileSync(json, `${JSON.stringify(file, null, 2)}\n`);
  writeFileSync(join(projectAbs, IMPOSSIBLE_MD), formatImpossibleMarkdown(file));
}

// ---- 採点の記録から材料を集める ----

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 作業役の起動の記録（worker-1.json）からプロンプトを読む。なければ null */
function readWorkerPrompt(runDir: string): string | null {
  const file = join(runDir, "worker-1.json");
  if (!existsSync(file)) return null;
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    return isObject(value) && isString(value.prompt) ? value.prompt : null;
  } catch {
    return null;
  }
}

/** 事例の issue.md（いまの評価セット）。なければ null */
function readCaseBody(projectAbs: string, caseId: string): string | null {
  const file = join(projectAbs, EVAL_DIR, caseId, EVAL_ISSUE_FILE);
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}

/** 事例の case.json の base（run.json がないときの代わり）。読めなければ null */
function readCaseBase(projectAbs: string, caseId: string): string | null {
  try {
    const value: unknown = JSON.parse(
      readFileSync(join(projectAbs, EVAL_DIR, caseId, "case.json"), "utf8"),
    );
    return isObject(value) && isString(value.base) ? value.base : null;
  } catch {
    return null;
  }
}

/** 解けなかった事例の証拠を、採点の結果・分類・実行記録から作る */
export function evidenceOf(input: {
  readonly result: Pick<EvalResult, "evalId" | "finishedAt" | "harness" | "cases" | "runs">;
  readonly caseId: string;
  readonly failures: readonly FailureItem[];
  readonly loaded: readonly LoadedRun[];
  readonly runsDir: string;
  readonly body: string | null;
  readonly caseBase: string | null;
}): ImpossibleEvidence {
  const { result, caseId } = input;
  const failureOf = new Map(input.failures.map((f) => [f.runId, f]));
  const loadedOf = new Map(input.loaded.map((l) => [l.run.runId, l]));
  const own = result.runs.filter((run) => run.caseId === caseId && !run.matched);
  const runs = own.map((run): ImpossibleRun => {
    const failure = failureOf.get(run.runId);
    return {
      runId: run.runId,
      round: run.round,
      outcome: run.outcome,
      reason: run.reason,
      cause: failure === undefined ? { id: "unclassified.unknown", detail: "" } : failure.cause,
      attemptCauses: failure?.attempts.map((a) => a.id) ?? [],
      failedChecks: run.checks.flatMap((c) =>
        c.status === "failed" || c.status === "error"
          ? [{ index: c.index, kind: c.kind, status: c.status, detail: c.detail }]
          : [],
      ),
      record: `okloom/evals/${result.evalId}/runs/${run.runId}/`,
    };
  });
  const baseCommit =
    own.map((run) => loadedOf.get(run.runId)?.run.base.commit).find((c) => c !== undefined) ??
    input.caseBase;
  let prompt: ImpossibleEvidence["prompt"] = null;
  for (const run of own) {
    const text = readWorkerPrompt(join(input.runsDir, run.runId));
    if (text !== null) {
      prompt = { runId: run.runId, text };
      break;
    }
  }
  const title = result.cases.find((c) => c.id === caseId)?.title ?? caseId;
  return {
    evalId: result.evalId,
    finishedAt: result.finishedAt,
    baseCommit,
    harness: harnessRef(result.harness),
    task: { title, body: input.body },
    prompt,
    runs,
  };
}

function harnessRef(h: EvalResult["harness"]): HarnessRef {
  return { okloomVersion: h.okloomVersion, commit: h.commit, dirty: h.dirty };
}

// ---- コマンド ----

export const IMPOSSIBLE_HELP = `使い方: okloom impossible --eval <採点 ID> [オプション]

採点（okloom eval）の結果から、解けなかった事例をプロジェクトの ${IMPOSSIBLE_MD} に記録する
（docs/decisions.md「M4 #120」）。

解けなかった事例：期待が solved の事例を動かした回が 1 回も合わず、そのうち 1 回以上は実際に挑んで
落ちた（環境やランナーのせいで止まったのではない）もの。事例 ID・タスク（Issue の題名と本文）・作業役に
渡したプロンプト・文脈（ベースのコミット・ハーネスの版）・失敗したチェック・失敗の原因の分類
（okloom failures と同じ）・実行記録の場所を記録する。

記録した事例が、反映した採点で 1 回でも合えば「解けるようになった」に移し、そのことを出力に示す。
同じ採点を 2 回反映しても変わらない。記録の正本は ${IMPOSSIBLE_JSON} で、${IMPOSSIBLE_MD} はそこから
書き直す。どちらも Okloom が書く（手で直さない）。プロジェクトは採点したプロジェクト（result.json の
projectDir）で、いまのディレクトリの git のリポジトリの中に書く。GitHub は使わない。

終了コード: 0 = 反映した（解けない事例があっても 0）、1 = 反映できなかった（採点の結果がない・記録が
            崩れている・引数の誤り）

オプション:
  --eval <採点 ID>  反映する採点（git の共通ディレクトリの下の okloom/evals/<採点 ID>/）
  --json            結果を JSON で出す
  -h, --help        この説明を表示する
`;

export type ImpossibleReport = {
  readonly evalId: string;
  readonly projectDir: string;
  /** 書いたファイル（リポジトリのルートからの相対）。書かなかったら空 */
  readonly written: readonly string[];
  readonly judgements: readonly CaseJudgement[];
  readonly changes: readonly ImpossibleChange[];
  readonly unsolved: number;
  readonly solved: number;
};

const CHANGE_LABELS: Readonly<Record<ImpossibleChangeKind, string>> = {
  recorded: "新しく記録した（解けなかった）",
  still_unsolved: "記録していて、また解けなかった",
  resolved: "解けるようになった",
  relapsed: "解けるようになっていたが、また解けなくなった",
  still_solved: "解けるようになっていて、また解けた",
  undetermined: "判定できなかった（環境やランナーのせいで止まった回だけ）",
  skipped: "反映しなかった（この採点は反映済みか、記録より古い）",
};

export function formatImpossibleReport(report: ImpossibleReport): string {
  const lines = [
    `採点 ${report.evalId}（プロジェクト ${report.projectDir}）を反映しました。`,
    report.written.length === 0
      ? "記録するものがないので、ファイルは書いていません。"
      : `書いたファイル: ${report.written.join("、")}`,
    `解けていない事例 ${report.unsolved} 件、解けるようになった事例 ${report.solved} 件。`,
  ];
  for (const kind of Object.keys(CHANGE_LABELS) as ImpossibleChangeKind[]) {
    const items = report.changes.filter((c) => c.kind === kind);
    if (items.length === 0) continue;
    lines.push(
      `- ${CHANGE_LABELS[kind]}: ${items.map((c) => `${c.caseId}（${c.matched}/${c.runs} 回合った）`).join("、")}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  if (result.error !== undefined) {
    throw new ImpossibleError(`git を起動できません: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new ImpossibleError(`git ${args.join(" ")} が失敗しました: ${result.stderr.trim()}`);
  }
  return result.stdout.trim();
}

/** 採点 1 回を、プロジェクトの記録に反映する */
export function recordImpossible(evalId: string, cwd: string): ImpossibleReport {
  const evalDir = join(evalsDirOf(cwd), evalId);
  let result: EvalResult;
  try {
    result = readEvalResult(evalDir);
  } catch (error) {
    throw new ImpossibleError(messageOf(error));
  }
  const repoRoot = git(["rev-parse", "--show-toplevel"], cwd);
  const { projectDir } = result;
  const projectAbs = projectDir === "." ? repoRoot : join(repoRoot, projectDir);
  const runsDir = evalRunsDirOf(cwd, evalId);
  const { runs: loaded } = readRunRecords(
    runsDir,
    result.runs.filter((r) => !r.matched && r.runRecord !== null).map((r) => r.runId),
  );
  const { failures } = analyzeEval(result.runs, loaded);
  const judgements = judgeCases(result, failures);
  const evidence = new Map<string, ImpossibleEvidence>();
  for (const j of judgements) {
    if (j.verdict !== "unsolved") continue;
    evidence.set(
      j.caseId,
      evidenceOf({
        result,
        caseId: j.caseId,
        failures,
        loaded,
        runsDir,
        body: readCaseBody(projectAbs, j.caseId),
        caseBase: readCaseBase(projectAbs, j.caseId),
      }),
    );
  }
  const before = readImpossibleFile(projectAbs, projectDir);
  const { file, changes } = applyEval(before, {
    evalId,
    finishedAt: result.finishedAt,
    harness: harnessRef(result.harness),
    judgements,
    evidence,
  });
  const exists = existsSync(join(projectAbs, IMPOSSIBLE_JSON));
  const written: string[] = [];
  if (exists || file.entries.length > 0) {
    writeImpossibleFiles(projectAbs, file);
    const rel = (path: string): string => (projectDir === "." ? path : `${projectDir}/${path}`);
    written.push(rel(IMPOSSIBLE_MD), rel(IMPOSSIBLE_JSON));
  }
  return {
    evalId,
    projectDir,
    written,
    judgements,
    changes,
    unsolved: file.entries.filter((e) => e.status === "unsolved").length,
    solved: file.entries.filter((e) => e.status === "solved").length,
  };
}

/** `okloom impossible` の入口。終了コードを返す */
export function impossibleCommand(
  args: readonly string[],
  output: Output,
  cwd: string = process.cwd(),
): number {
  let values: { eval?: string; json?: boolean; help?: boolean };
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        eval: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: false,
    }));
    if (values.help === true) {
      output.stdout(IMPOSSIBLE_HELP);
      return 0;
    }
    if (values.eval === undefined) throw new ImpossibleError("--eval <採点 ID> を指定してください");
    if (!/^[\w.-]+$/.test(values.eval) || values.eval.startsWith(".")) {
      throw new ImpossibleError(`採点 ID として読めません: ${values.eval}`);
    }
  } catch (error) {
    output.stderr(`okloom impossible: ${messageOf(error)}\n\n${IMPOSSIBLE_HELP}`);
    return 1;
  }
  let report: ImpossibleReport;
  try {
    report = recordImpossible(values.eval, cwd);
  } catch (error) {
    // 採点の結果がない・崩れている、記録が崩れている、git の共通ディレクトリがわからない
    if (!(error instanceof Error)) throw error;
    output.stderr(`okloom impossible: ${error.message}\n`);
    return 1;
  }
  output.stdout(
    values.json === true ? `${JSON.stringify(report, null, 2)}\n` : formatImpossibleReport(report),
  );
  return 0;
}
