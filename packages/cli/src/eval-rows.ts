/**
 * 組織のダッシュボードに集める、採点 1 回（`okloom eval`）の要約の行（docs/decisions.md「#349」の 3/3）。部署の層の
 * 「ハーネスの版ごとの採点の点数」の材料で、実行の行（run-rows.ts）と同じく、許した項目だけで新しく組み立てる。
 *
 * 事例は、組の指紋（eval-set.ts の caseSetDigest。ハッシュだけ）で見分ける。事例の ID・題名・中身と、手元のパスは
 * 入れない。同じ組の採点だけが比べられるので、指紋のない結果（足す前のもの・指示を外した採点・パックを差し替えた採点）と、
 * effort を固定した採点は行にしない。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { EVAL_RESULT_FILE_COPY } from "./clean.ts";
import type { EvalResult } from "./eval.ts";
import { decodeLines, REPOSITORY, VERSION } from "./row-format.ts";

export const EVAL_ROW_VERSION = 1;

export type EvalRow = {
  readonly v: typeof EVAL_ROW_VERSION;
  readonly evalId: string;
  /** `<ホスト>/<パス>` */
  readonly repository: string;
  readonly okloomVersion: string;
  /** 採点したハーネスのコミット。版だけでは、公開の間の違いを見分けられない */
  readonly harnessCommit: string;
  /** コミットしていない変更のあるハーネスで採点したか */
  readonly dirty: boolean;
  /** 事例の組の指紋 */
  readonly caseSet: string;
  readonly finishedAt: string;
  readonly cases: number;
  readonly runs: number;
  /** 期待に合った回数 */
  readonly matched: number;
  readonly costUsd: number;
};

const matches =
  (pattern: RegExp) =>
  (value: unknown): boolean =>
    typeof value === "string" && pattern.test(value);
const count = (value: unknown): boolean => Number.isSafeInteger(value) && (value as number) >= 0;

const CHECKS: { readonly [K in keyof EvalRow]: (value: unknown) => boolean } = {
  v: (value) => value === EVAL_ROW_VERSION,
  evalId: matches(/^[0-9A-Za-z][0-9A-Za-z-]{0,63}$/),
  repository: matches(REPOSITORY),
  okloomVersion: matches(VERSION),
  harnessCommit: matches(/^[0-9a-f]{40,64}$/),
  dirty: (value) => typeof value === "boolean",
  caseSet: matches(/^[0-9a-f]{64}$/),
  finishedAt: (value) =>
    matches(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/)(value) &&
    !Number.isNaN(Date.parse(value as string)),
  cases: count,
  runs: count,
  matched: count,
  costUsd: (value) => typeof value === "number" && Number.isFinite(value) && value >= 0,
};
export const EVAL_ROW_KEYS = Object.keys(CHECKS) as readonly (keyof EvalRow)[];

/** 行として受け付けられない理由。正しければ null。値そのものは理由に入れない */
export function evalRowProblem(value: unknown): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return "オブジェクトではありません";
  }
  const row = value as Record<string, unknown>;
  if (row.v !== EVAL_ROW_VERSION) return `採点の行の形の版が ${EVAL_ROW_VERSION} ではありません`;
  if (Object.keys(row).some((key) => !Object.hasOwn(CHECKS, key))) return "知らない項目があります";
  const bad = EVAL_ROW_KEYS.find((key) => !CHECKS[key](row[key]));
  if (bad !== undefined) return `${bad} の形が違います`;
  return (row.matched as number) > (row.runs as number) ? "matched が runs を超えています" : null;
}

/** 採点の結果の行。比べられない採点と、形の合わない結果は null */
export function evalRowOf(result: Partial<EvalResult>, repository: string): EvalRow | null {
  if (result.caseSet === undefined || result.efforts?.join() !== "selector") return null;
  const row = {
    v: EVAL_ROW_VERSION,
    evalId: result.evalId,
    repository,
    okloomVersion: result.harness?.okloomVersion,
    harnessCommit: result.harness?.commit,
    dirty: result.harness?.dirty,
    caseSet: result.caseSet,
    finishedAt: result.finishedAt,
    cases: result.cases?.length,
    runs: result.score?.runs,
    matched: result.score?.matched,
    costUsd: result.cost?.totalUsd,
  };
  return evalRowProblem(row) === null ? (row as EvalRow) : null;
}

/** 行を JSON Lines にする（採点 ID ごとに 1 つ、ID の順）。形の合わない行があれば例外 */
export function encodeEvalRows(rows: readonly EvalRow[]): string {
  return [...new Map(rows.map((row) => [row.evalId, row])).values()]
    .sort((a, b) => (a.evalId < b.evalId ? -1 : a.evalId > b.evalId ? 1 : 0))
    .map((row) => {
      const problem = evalRowProblem(row);
      if (problem !== null) throw new Error(`送れない採点の行です: ${problem}`);
      return `${JSON.stringify(row, EVAL_ROW_KEYS as string[])}\n`;
    })
    .join("");
}

/** JSON Lines を読む。読めない行は、行の番号と理由を返す */
export function decodeEvalRows(text: string): {
  readonly rows: readonly EvalRow[];
  readonly problems: readonly string[];
} {
  return decodeLines<EvalRow>(text, evalRowProblem);
}

/** 手元の採点の置き場所（records.ts の evalsDirOf）から、プロジェクトの行を作る。途中の採点と読めない結果は飛ばす */
export function readEvalRows(evalsDir: string, projectDir: string, repository: string): EvalRow[] {
  if (!existsSync(evalsDir)) return [];
  return readdirSync(evalsDir).flatMap((name) => {
    let result: Partial<EvalResult> | null;
    try {
      result = JSON.parse(readFileSync(join(evalsDir, name, EVAL_RESULT_FILE_COPY), "utf8"));
    } catch {
      return [];
    }
    if (typeof result !== "object" || result === null || result.projectDir !== projectDir) {
      return [];
    }
    return evalRowOf(result, repository) ?? [];
  });
}
