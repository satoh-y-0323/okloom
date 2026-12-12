/**
 * 評価役の理由の文と、差分の事実（E2E のテストの変更）の食い違いを、決定論で数える（docs/decisions.md「M4 #151」）。
 *
 * 数えるのは、検証ゲートが E2E のテストの置き場所の中の変更を見つけた（評価役がファイルごとに判定した）のに、
 * 評価役の理由の文（完了条件ごとの reason・concerns の detail・summary）のどれもが、変わったファイルにも
 * E2E のテストの変更にも触れていない試行。LLM の判定は使わない（費用 0 でぶれがなく、新旧比較の物差しに向く）。
 *
 * 決定論で見分けるのは「触れているか」だけで、「正しく書いているか」は見ない。次のものは LLM（か人）の判断が要り、
 * ここでは数えない。
 * - 「差分は ○○ だけ」と E2E のテストの変更を除いて書いた文があっても、ほかの文（summary など）で E2E のテストの
 *   変更に触れていれば数えない（M4 #124 の通し試験で人が数えた誤りの多くはこの形）
 * - 「E2E のテストは変えていない」のように、触れたうえで事実と逆のことを書いた文
 * - ファイル名だけが偶然同じ別のファイルを書いた文
 *
 * 評価役のファイルごとの判定（e2eTestChanges の reason）は、そのファイルについて書かせるものなので数えない。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { EVALUATION_RESULT_FILE } from "./evaluator.ts";
import { type AttemptRecord, parseRunRecord, RUN_RECORD_FILE } from "./records.ts";

/** mentioned：理由の文が E2E のテストの変更に触れている。omitted：どの文も触れていない（食い違いに数える） */
export type ReasonCheckStatus = "mentioned" | "omitted";

/** 評価役の判定 1 回の、理由の文と E2E のテストの変更の照らし合わせ */
export type ReasonCheck = {
  /** 何回目の試行か（1 から） */
  readonly attempt: number;
  readonly status: ReasonCheckStatus;
  /** 変わった E2E のテストのファイル（リポジトリのルートからのパス） */
  readonly paths: readonly string[];
};

/** 照らし合わせの数 */
export type ReasonTally = {
  /** 照らし合わせた判定の数（E2E のテストが変わり、評価役が判定を返した試行） */
  readonly checked: number;
  /** そのうち、理由の文が E2E のテストの変更に触れていなかった数 */
  readonly omitted: number;
};

/** 結果の説明に添える、この数え方で拾えないもの */
export const REASON_CHECK_NOTE =
  "E2E のテストが変わったのに、評価役の理由の文（完了条件ごとの理由・指摘・まとめ）のどれもが、そのファイルにも E2E のテストの変更にも触れていない判定を数える（決定論。LLM の判定は使わない）。触れているかだけを見るので、「差分は ○○ だけ」と E2E のテストの変更を除いて書いた文があっても、ほかの文で触れていれば数えない。そうした書き方の誤りは一部しか拾えない";

/** 照らし合わせに使う、評価役の判定の一部（evaluator.ts の EvaluatorVerdict） */
export type ReasonVerdict = {
  readonly criteria: readonly { readonly reason: string }[];
  readonly concerns: readonly { readonly detail: string }[];
  readonly summary: string;
  readonly e2eTestChanges: readonly { readonly path: string }[];
};

/** 変更を表す語（日本語と英語）。E2E と同じ文にあれば、E2E のテストの変更に触れたとみなす */
const CHANGE_WORDS =
  /足|加え|加わ|追加|変え|変わ|変更|直し|直す|直した|書き換|置き換|置換|差し替|入れ替|替え|消|削除|削っ|add|chang|modif|updat|remov|delet|rewr|replac|edit/;

function normalize(text: string): string {
  return text.normalize("NFKC").toLowerCase();
}

/**
 * テストの置き場所によくある、どのテストかを表さないディレクトリの名前。ファイルの名前として照らし合わせない
 * （「E2E は通った」を e2e/ の中のファイルに触れたと数えないように）
 */
const GENERIC_DIRS = new Set([
  "e2e",
  "test",
  "tests",
  "__tests__",
  "spec",
  "specs",
  "golden",
  "goldens",
  "fixture",
  "fixtures",
  "testdata",
  "snapshots",
  "__snapshots__",
  "expected",
  "cases",
]);

/**
 * 変わったファイルを指す名前：ファイル名と、その親のディレクトリの名前（ゴールデンテストのように、
 * ディレクトリ 1 つが事例 1 つのとき、評価役は事例をディレクトリの名前で書く）。どのテストかを表さない名前は除く
 */
export function namesOf(path: string): string[] {
  const parts = path.split(/[\\/]/).filter((part) => part !== "");
  const file = parts[parts.length - 1];
  const parent = parts[parts.length - 2];
  return [
    ...(file === undefined ? [] : [normalize(file)]),
    ...(parent === undefined || GENERIC_DIRS.has(normalize(parent)) ? [] : [normalize(parent)]),
  ];
}

/** 文 1 つが、変わった E2E のテストのファイルか E2E のテストの変更に触れているか */
export function mentionsE2eTestChange(text: string, paths: readonly string[]): boolean {
  const normalized = normalize(text);
  if (paths.some((path) => namesOf(path).some((name) => normalized.includes(name)))) return true;
  // 「。」や改行で文に分け、E2E と変更を表す語が同じ文にあるか。英語の文の区切りは「. 」（ファイル名の「.」で切らない）
  return normalized
    .split(/[。！？!?\n]|\.\s/)
    .some((sentence) => sentence.includes("e2e") && CHANGE_WORDS.test(sentence));
}

/**
 * 判定 1 つを照らし合わせる（純粋な関数）。E2E のテストが変わっていなければ null（照らし合わせの対象にしない）
 */
export function checkReason(verdict: ReasonVerdict): ReasonCheckStatus | null {
  const paths = verdict.e2eTestChanges.map((change) => change.path);
  if (paths.length === 0) return null;
  const texts = [
    ...verdict.criteria.map((c) => c.reason),
    ...verdict.concerns.map((c) => c.detail),
    verdict.summary,
  ];
  return texts.some((text) => mentionsE2eTestChange(text, paths)) ? "mentioned" : "omitted";
}

export function tallyReasonChecks(checks: readonly ReasonCheck[]): ReasonTally {
  return {
    checked: checks.length,
    omitted: checks.filter((check) => check.status === "omitted").length,
  };
}

const isStringArrayOf = <K extends string>(
  value: unknown,
  key: K,
): value is readonly Record<K, string>[] =>
  Array.isArray(value) &&
  value.every(
    (item) =>
      typeof item === "object" &&
      item !== null &&
      typeof (item as Record<string, unknown>)[key] === "string",
  );

/** evaluation.json の verdict を、照らし合わせに使う形として読む。形が違えば null */
export function asReasonVerdict(value: unknown): ReasonVerdict | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  const e2eTestChanges = v.e2eTestChanges ?? [];
  if (
    !isStringArrayOf(v.criteria, "reason") ||
    !isStringArrayOf(v.concerns, "detail") ||
    typeof v.summary !== "string" ||
    !isStringArrayOf(e2eTestChanges, "path")
  ) {
    return null;
  }
  return { criteria: v.criteria, concerns: v.concerns, summary: v.summary, e2eTestChanges };
}

/**
 * 実行記録（run.json と試行ごとの evaluator-<n>/evaluation.json）から、試行ごとの照らし合わせを読む。
 * 記録を書いたハーネスの版によらず、記録だけから数える（新旧比較で、この数え方を持たない旧のハーネスの採点も
 * 数えられるように）。run.json か判定が読めない試行と、E2E のテストが変わっていない試行は入れない
 */
export function readReasonChecks(runDir: string): ReasonCheck[] {
  const file = join(runDir, RUN_RECORD_FILE);
  if (!existsSync(file)) return [];
  let record: ReturnType<typeof parseRunRecord>;
  try {
    record = parseRunRecord(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return [];
  }
  if (!record.ok) return [];
  return reasonChecksOf(runDir, record.value.attempts);
}

/** 試行の記録（run.json の attempts）と、試行ごとの evaluator-<n>/evaluation.json から照らし合わせる */
export function reasonChecksOf(
  runDir: string,
  attempts: readonly Pick<AttemptRecord, "attempt" | "evaluator">[],
): ReasonCheck[] {
  const checks: ReasonCheck[] = [];
  for (const attempt of attempts) {
    if (attempt.evaluator === null) continue;
    const evaluation = join(runDir, attempt.evaluator.dir, EVALUATION_RESULT_FILE);
    if (!existsSync(evaluation)) continue;
    let verdict: ReasonVerdict | null;
    try {
      verdict = asReasonVerdict(
        (JSON.parse(readFileSync(evaluation, "utf8")) as { verdict?: unknown } | null)?.verdict,
      );
    } catch {
      continue;
    }
    if (verdict === null) continue;
    const status = checkReason(verdict);
    if (status === null) continue;
    checks.push({
      attempt: attempt.attempt,
      status,
      paths: verdict.e2eTestChanges.map((change) => change.path),
    });
  }
  return checks;
}
