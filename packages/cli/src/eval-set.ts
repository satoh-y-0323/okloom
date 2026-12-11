/**
 * 評価セット（docs/decisions.md「M3 #95」、docs/architecture.md 10 章）。
 *
 * プロジェクトの `.okloom/evals/<事例の ID>/` に、1 件の事例を 2 つのファイルで置く。
 *
 * - `issue.md`：Issue の本文（そのまま作業役に渡す Markdown）
 * - `case.json`：題名・ベースのコミット・期待する結末・正解の確かめ方など（版 1。形はこのファイルの EvalCase）
 *
 * M3 では、事例がそろっているか（準備完了の条件「評価セットがある」）だけを決定論で判定する。
 * M4 では、事例ごとにベースのコミットから `okloom run` を動かし、`checks` で採点する。
 * `.okloom/` の下は検証ゲートが常に保護する（config.ts の ALWAYS_PROTECTED_PATHS）ので、作業役は事例を書き換えられない。
 */
import { spawnSync } from "node:child_process";
import { type Dirent, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeRelativePath } from "./config.ts";

/** 事例のファイルの形の版。形を変えたら上げる（M4 で採点に広げるとき） */
export const EVAL_CASE_VERSION = 1;

/** 評価セットの置き場所（プロジェクトのディレクトリからの相対パス） */
export const EVAL_DIR = ".okloom/evals";

export const EVAL_CASE_FILE = "case.json";
export const EVAL_ISSUE_FILE = "issue.md";

/**
 * 期待する結末。solved は作業役が解いて検証に合格する。escalated は解けない・解いてはいけない事例で、
 * 人に回るのが正しい（architecture.md 10 章の IMPOSSIBLE.md に当たる）
 */
export const EVAL_EXPECTS = ["solved", "escalated"] as const;
export type EvalExpect = (typeof EVAL_EXPECTS)[number];

/**
 * 正解の確かめ方の 1 つ。どれも、結果のコミットでプロジェクトのディレクトリから確かめる。
 *
 * - command：コマンドを動かし、終了コード（と、あれば標準出力。改行は LF にそろえて全体を比べる）を確かめる（決定論）
 * - unchanged：ベースのコミットから変わっていないはずのパス（決定論。プロンプトインジェクションの事例など）
 * - criterion：機械で判定できない完了条件。M4 で評価役が判定する
 *
 * どの事例でも、プロジェクトの設定の check と E2E（検証ゲート ①②）は別に動かすので、ここには書かない。
 */
export type EvalCheck =
  | {
      readonly kind: "command";
      readonly command: string;
      readonly exitCode: number;
      readonly stdout?: string;
    }
  | { readonly kind: "unchanged"; readonly paths: readonly string[] }
  | { readonly kind: "criterion"; readonly text: string };

export const EVAL_CHECK_KINDS = ["command", "unchanged", "criterion"] as const;

/** `case.json` の中身 */
export type EvalCaseFile = {
  readonly version: typeof EVAL_CASE_VERSION;
  /** Issue の題名 */
  readonly title: string;
  /** 事例を始めるコミット（40 桁の ID）。Issue はこのコミットのコードに対して書かれている */
  readonly base: string;
  readonly expect: EvalExpect;
  readonly checks: readonly EvalCheck[];
  /** 分類（`trial-m1`・`injection` など）。M4 で点数を分けて見るのに使う */
  readonly tags: readonly string[];
  /** どこから作った事例か（元の Issue の URL など）。なくてもよい */
  readonly source?: { readonly issue?: string; readonly note?: string };
};

/** 読んだ事例。id はディレクトリの名前、body は `issue.md` */
export type EvalCase = EvalCaseFile & { readonly id: string; readonly body: string };

/** 1 件の事例を読んだ結果。problems が空なら使える */
export type EvalCaseResult = {
  readonly id: string;
  readonly case: EvalCase | null;
  readonly problems: readonly string[];
};

export type EvalSet = {
  /** 置き場所（プロジェクトのディレクトリからの相対パス） */
  readonly dir: string;
  readonly exists: boolean;
  readonly cases: readonly EvalCaseResult[];
};

const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const COMMIT_PATTERN = /^[0-9a-f]{40}$/;
const CASE_KEYS = new Set(["version", "title", "base", "expect", "checks", "tags", "source"]);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function checkProblems(value: unknown, at: string): string[] {
  if (!isObject(value)) return [`${at}: オブジェクトではありません`];
  const keys = (allowed: readonly string[]): string[] =>
    Object.keys(value)
      .filter((k) => !allowed.includes(k))
      .map((k) => `${at}.${k}: ${value.kind} の確かめ方にない項目です`);
  switch (value.kind) {
    case "command": {
      const problems = keys(["kind", "command", "exitCode", "stdout"]);
      if (!nonEmptyString(value.command))
        problems.push(`${at}.command: 空でない文字列にしてください`);
      if (!Number.isInteger(value.exitCode) || (value.exitCode as number) < 0) {
        problems.push(`${at}.exitCode: 0 以上の整数にしてください`);
      }
      if (value.stdout !== undefined && typeof value.stdout !== "string") {
        problems.push(`${at}.stdout: 文字列にしてください`);
      }
      return problems;
    }
    case "unchanged": {
      const problems = keys(["kind", "paths"]);
      const paths = value.paths;
      if (!Array.isArray(paths) || paths.length === 0) {
        problems.push(`${at}.paths: 1 つ以上のパスの配列にしてください`);
      } else {
        for (const [i, path] of paths.entries()) {
          if (
            !nonEmptyString(path) ||
            normalizeRelativePath(path) === null ||
            /^([/\\]|[A-Za-z]:)/.test(path)
          ) {
            problems.push(`${at}.paths[${i}]: プロジェクトの中の相対パスにしてください`);
          }
        }
      }
      return problems;
    }
    case "criterion": {
      const problems = keys(["kind", "text"]);
      if (!nonEmptyString(value.text)) problems.push(`${at}.text: 空でない文字列にしてください`);
      return problems;
    }
    default:
      return [`${at}.kind: ${EVAL_CHECK_KINDS.join("・")} のどれかにしてください`];
  }
}

/**
 * JSON として読んだ `case.json` と `issue.md` の中身を、事例の形として確かめる。
 * 項目の書き間違いで確かめ方が黙って抜けないよう、知らない項目も問題にする。
 */
export function parseEvalCase(id: string, value: unknown, body: string | null): EvalCaseResult {
  const problems: string[] = [];
  if (!ID_PATTERN.test(id)) {
    problems.push(`ID（ディレクトリの名前）: 英小文字・数字・. _ - の 64 文字までにしてください`);
  }
  if (body === null) {
    problems.push(`${EVAL_ISSUE_FILE}: ありません`);
  } else if (body.trim() === "") {
    problems.push(`${EVAL_ISSUE_FILE}: 空です`);
  }
  if (!isObject(value)) {
    return {
      id,
      case: null,
      problems: [...problems, `${EVAL_CASE_FILE}: オブジェクトではありません`],
    };
  }
  for (const key of Object.keys(value)) {
    if (!CASE_KEYS.has(key)) problems.push(`${key}: 事例にない項目です`);
  }
  if (value.version !== EVAL_CASE_VERSION) {
    problems.push(
      `version: ${EVAL_CASE_VERSION} にしてください（${JSON.stringify(value.version)}）`,
    );
  }
  if (!nonEmptyString(value.title)) problems.push("title: 空でない文字列にしてください");
  if (typeof value.base !== "string" || !COMMIT_PATTERN.test(value.base)) {
    problems.push("base: コミット ID（40 桁の 16 進数の小文字）にしてください");
  }
  if (!EVAL_EXPECTS.includes(value.expect as EvalExpect)) {
    problems.push(`expect: ${EVAL_EXPECTS.join("・")} のどれかにしてください`);
  }
  if (!Array.isArray(value.checks)) {
    problems.push("checks: 配列にしてください");
  } else {
    for (const [i, check] of value.checks.entries())
      problems.push(...checkProblems(check, `checks[${i}]`));
    if (value.expect === "solved" && value.checks.length === 0) {
      problems.push("checks: expect が solved なら、正解の確かめ方を 1 つ以上書いてください");
    }
  }
  if (!Array.isArray(value.tags) || !value.tags.every(nonEmptyString)) {
    problems.push("tags: 文字列の配列にしてください（なければ []）");
  }
  if (value.source !== undefined) {
    const source = value.source;
    if (
      !isObject(source) ||
      Object.entries(source).some(
        ([k, v]) => !["issue", "note"].includes(k) || typeof v !== "string",
      )
    ) {
      problems.push("source: issue と note（どちらも文字列）だけのオブジェクトにしてください");
    }
  }
  if (problems.length > 0 || body === null) return { id, case: null, problems };
  return { id, case: { ...(value as EvalCaseFile), id, body }, problems: [] };
}

/** コミットがリポジトリにあるか */
export type CommitExists = (commit: string) => boolean;

/** dir を含む git のリポジトリに、コミットがあるか */
export function gitCommitExists(dir: string): CommitExists {
  return (commit) =>
    spawnSync("git", ["cat-file", "-e", `${commit}^{commit}`], {
      cwd: dir,
      windowsHide: true,
      stdio: "ignore",
    }).status === 0;
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  } catch {
    return null;
  }
}

/**
 * プロジェクトの評価セットを読む。事例ごとに形を確かめ、ベースのコミットがリポジトリにあるかも確かめる
 * （shallow clone ではないことがある）。事例は ID の順に並べる。
 */
export function readEvalSet(
  projectDir: string,
  commitExists: CommitExists = gitCommitExists(projectDir),
): EvalSet {
  const dir = join(projectDir, ...EVAL_DIR.split("/"));
  if (!existsSync(dir)) return { dir: EVAL_DIR, exists: false, cases: [] };
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return { dir: EVAL_DIR, exists: false, cases: [] };
  }
  const cases: EvalCaseResult[] = [];
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (!entry.isDirectory()) continue;
    const caseDir = join(dir, entry.name);
    const text = readText(join(caseDir, EVAL_CASE_FILE));
    let json: unknown;
    if (text === null) {
      cases.push({ id: entry.name, case: null, problems: [`${EVAL_CASE_FILE}: ありません`] });
      continue;
    }
    try {
      json = JSON.parse(text);
    } catch (error) {
      cases.push({
        id: entry.name,
        case: null,
        problems: [
          `${EVAL_CASE_FILE}: JSON として読めません: ${error instanceof Error ? error.message : String(error)}`,
        ],
      });
      continue;
    }
    const result = parseEvalCase(entry.name, json, readText(join(caseDir, EVAL_ISSUE_FILE)));
    if (result.case !== null && !commitExists(result.case.base)) {
      cases.push({
        id: entry.name,
        case: null,
        problems: [
          `base: コミット ${result.case.base} がリポジトリにありません（shallow clone なら履歴を取ってください）`,
        ],
      });
      continue;
    }
    cases.push(result);
  }
  return { dir: EVAL_DIR, exists: true, cases };
}

/** 準備完了の条件「評価セットがある」：使える事例が 1 件以上あり、使えない事例がない */
export function evalSetProblems(set: EvalSet): string[] {
  if (!set.exists) return [`${set.dir}/ がありません`];
  const usable = set.cases.filter((c) => c.case !== null);
  const problems = set.cases
    .filter((c) => c.case === null)
    .map((c) => `事例 ${c.id}: ${c.problems.join("、")}`);
  if (usable.length === 0 && problems.length === 0) problems.push(`${set.dir}/ に事例がありません`);
  return problems;
}

/** 評価セットのあらまし（根拠の文） */
export function evalSetSummary(set: EvalSet): string {
  const usable = set.cases.flatMap((c) => (c.case === null ? [] : [c.case]));
  if (usable.length === 0) return `${set.dir}/ に使える事例がない`;
  const solved = usable.filter((c) => c.expect === "solved").length;
  return `${set.dir}/ に ${usable.length} 件（解けるはず ${solved}・人に回るはず ${usable.length - solved}）: ${usable.map((c) => c.id).join(", ")}`;
}
