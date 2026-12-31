/**
 * テストの品質の硬いルール（docs/decisions.md「#347」、docs/architecture.md 8 章）。
 *
 * 検証ゲートの ①② に合格した後、評価役の前に、作業役の差分（ベースのコミットから HEAD まで）にだけ効かせて決定論で測る。
 * いまある観点は次の 5 つ。
 *
 * - テストの数：変わったテストのファイル（設定の tests と e2e.tests の中）で、テストの宣言（TypeScript・JavaScript は
 *   `test(`・`it(`、Python は `def test_`）をベースと HEAD で数えた差。道具を使わず Okloom が数える。合否には使わず、
 *   実行記録・PR の本文・採点に出す
 * - 複雑さ：変わったファイルを、スタックパックの道具（いまは lizard。拡張子で選ぶ。設定の testQuality.complexityCommand で
 *   差し替えられる）でベースと HEAD の両方で測り、差分で足した行を含む関数（変わった関数）ごとに循環的複雑度（CCN）と
 *   引数の数を比べる。関数 1 つの CCN の増えが設定の maxCcnIncrease を超えるか、足した・増やした関数の CCN が
 *   maxFunctionCcn を超えたら、閾値を超えたとする
 * - ミューテーション：変わったコードのファイル（テストを除く）に、スタックパックの kind が mutation の道具で変異を作り、
 *   作業役が足した行の変異のうちテストが見つけないもの（生き残り）と、作業役のテストのうち何も見つけないもの（削除か
 *   統合の候補）を示す。合否には使わない（作業役に差し戻さない）。処理は mutation.ts
 * - パラメータ化：作業役が足した・変えたテストのファイルで、定数だけが違う同じ形のテストと、定数まで同じテストを、
 *   スタックパックの testDeclarations の字句の知識（shape）で決定論で見つけて示す。本文の切り出しは字下げによる近似なので、
 *   候補として示すだけで合否には使わない。処理は parameterize.ts
 * - テストの紐づけ：作業役が足した・変えたテストを決定論で一覧にし（処理は test-links.ts）、評価役にテストごとに完了条件・
 *   リポジトリの決まり・直したバグのどれに紐づくかを判定させる（evaluator.ts の testLinks）。enforce なら紐づかないテストが
 *   あれば評価役の判定を不合格にして作業役にやり直させる。この段は一覧を作るだけで、合否は評価役の判定で決まる
 *
 * 結果は passed（閾値の中）・failed（複雑さが閾値を超えた）・unverified（道具がない・動かない・時間切れ・ミューテーションで
 * 何も見つけないテストを見分けられないなどで確かめられなかった）。
 * モード（設定の modes.testQuality）による扱いは呼ぶ側（run.ts）が決める：enforce の failed は作業役にやり直させ、
 * enforce の unverified は合格しても人に回す（承認判定の test_quality_unverified）。observe はどちらも記録だけ。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { type JudgedRepo, openJudgedRepo, type SetupState } from "./commit-view.ts";
import {
  isE2eTestPath,
  isEvidencePath,
  isTestPath,
  type Mode,
  matchSecretPath,
  type OkloomConfig,
  type TestQualitySettings,
} from "./config.ts";
import {
  describeMutant,
  emptyMutation,
  fileInCode,
  listed,
  MAX_LISTED,
  type MutationResult,
  mutationNotes,
  nameInCode,
  runMutation,
  summarizeMutation,
} from "./mutation.ts";
import {
  emptyParameterize,
  findSameShapeTests,
  formatParameterizeLines,
  type ParameterizeInput,
  type ParameterizeResult,
  summarizeParameterize,
} from "./parameterize.ts";
import { runQualityTool } from "./quality-tool-run.ts";
import { makeDirInside, writeJsonRecord } from "./safe-write.ts";
import type { SandboxSession } from "./sandbox.ts";
import {
  loadPacks,
  type PackToolSandbox,
  qualityToolsFor,
  type StackPack,
  testDeclarationFor,
} from "./stack-pack.ts";
import {
  emptyTestLinks,
  formatTestLinksLines,
  listWorkerTests,
  summarizeTestLinks,
  type TestLinksResult,
} from "./test-links.ts";

/** 出力先に書く結果のファイル名 */
export const TEST_QUALITY_RESULT_FILE = "test-quality.json";

/** no_test_paths：設定に単体テストなどの置き場所（tests）がない。git_failed：差分を読めない */
export const TESTS_NOT_COUNTED = ["no_test_paths", "git_failed"] as const;
export type TestsNotCounted = (typeof TESTS_NOT_COUNTED)[number];

export const TESTS_NOT_COUNTED_LABELS: Readonly<Record<TestsNotCounted, string>> = {
  no_test_paths: "テストの置き場所の設定（tests）がない",
  git_failed: "git の差分を読めない",
};

/** テストの宣言を数えたファイル 1 つ。見分け方がパックにない言語や、中身を読めないときは before・after が null */
export type TestCountFile = {
  /** リポジトリのルートからのパス（`/` 区切り） */
  readonly path: string;
  /** 使った見分け方（`<パック>/<見分け方の id>`）。パックになければ null */
  readonly declaration: string | null;
  readonly before: number | null;
  readonly after: number | null;
};

export type TestCounts = {
  /** 増えたテストの数（ファイルごとの増えの和） */
  readonly added: number;
  /** 減ったテストの数（ファイルごとの減りの和） */
  readonly removed: number;
  readonly files: readonly TestCountFile[];
  /** 数えられなかったテストのファイル（見分け方がパックにない・中身を読めない） */
  readonly unverified: readonly string[];
  /** すべてのテストは数えられなかった理由。added・removed は数えた分だけ。あれば合否は変えずに示す（#466） */
  readonly notCounted?: TestsNotCounted;
};

/** 変わった関数 1 つの複雑さ */
export type ComplexityFunction = {
  /** リポジトリのルートからのパス */
  readonly file: string;
  readonly name: string;
  /** HEAD での行の範囲 */
  readonly start: number;
  readonly end: number;
  /** ベースでの CCN。新しい関数なら null */
  readonly ccnBefore: number | null;
  readonly ccnAfter: number;
  readonly paramsBefore: number | null;
  readonly paramsAfter: number;
};

/** 閾値を超えた関数 */
export type ComplexityViolation = ComplexityFunction & { readonly reason: string };

/** 使った道具 */
export type ComplexityToolUse = {
  readonly id: string;
  readonly version: string | null;
  readonly command: readonly string[];
  /**
   * pack：スタックパックの道具、config：設定の testQuality.complexityCommand、env：環境変数 OKLOOM_COMPLEXITY_COMMAND で
   * パックの道具の起動のしかただけを差し替えたもの（テストで本物の道具を取ってこないため）
   */
  readonly origin: "pack" | "config" | "env";
  readonly packId: string | null;
};

export const COMPLEXITY_STATUSES = [
  "measured",
  "no_files",
  "unavailable",
  "failed",
  "timeout",
] as const;
export type ComplexityStatus =
  /** 測った（閾値を超えたかは violations） */
  | "measured"
  /** 測るファイルがない（コードのファイルを変えていない） */
  | "no_files"
  /** 道具を起動できない（入っていない） */
  | "unavailable"
  /** 道具が 0 以外で終わった */
  | "failed"
  /** 時間の上限を超えた */
  | "timeout";

export type ComplexityResult = {
  readonly status: ComplexityStatus;
  /** 測れなかった理由。測れたなら null */
  readonly reason: string | null;
  readonly tools: readonly ComplexityToolUse[];
  /** 測ったファイル（リポジトリのルートから） */
  readonly files: readonly string[];
  /** 変わったコードのファイルのうち、合う道具がなく測っていないもの */
  readonly unmeasured: readonly string[];
  /** 測ったファイルの関数の CCN の和（ベース・HEAD）と、その差 */
  readonly totalBefore: number;
  readonly totalAfter: number;
  readonly delta: number;
  /** 変わった関数 */
  readonly functions: readonly ComplexityFunction[];
  readonly violations: readonly ComplexityViolation[];
  /**
   * 作業役が足した行のうち、道具の抑制のコメント（スタックパックの suppressions）を含むもの（`<パス>:<行>`）。この観点を
   * 足す前の記録にはない（#441）
   */
  readonly suppressed?: readonly string[];
};

export const TEST_QUALITY_STATUSES = ["passed", "failed", "unverified"] as const;
export type TestQualityStatus = (typeof TEST_QUALITY_STATUSES)[number];

export type TestQualityResult = {
  readonly startedAt: string;
  readonly durationMs: number;
  readonly baseRef: string;
  readonly headCommit: string;
  readonly mode: Mode;
  readonly status: TestQualityStatus;
  /** failed・unverified の理由。passed なら null */
  readonly reason: string | null;
  readonly thresholds: {
    readonly maxCcnIncrease: number;
    readonly maxFunctionCcn: number;
    readonly timeoutMs: number;
  };
  readonly tests: TestCounts;
  readonly complexity: ComplexityResult;
  /** ミューテーション（mutation.ts）。設定の testQuality.mutation が false なら status が disabled */
  readonly mutation: MutationResult;
  /**
   * パラメータ化の候補（parameterize.ts）。設定の testQuality.parameterize が false なら status が disabled。
   * この観点を足す前の記録にはない
   */
  readonly parameterize?: ParameterizeResult;
  /**
   * 評価役に紐づけを判定させる作業役のテスト（test-links.ts）。設定の testQuality.links が false なら status が disabled。
   * この観点を足す前の記録にはない
   */
  readonly links?: TestLinksResult;
};

/** 数えないファイル（文書・データ・画像など、コードでないもの）の拡張子 */
const NON_CODE_EXTENSIONS = new Set([
  "",
  ".md",
  ".markdown",
  ".txt",
  ".rst",
  ".json",
  ".jsonc",
  ".jsonl",
  ".yml",
  ".yaml",
  ".toml",
  ".ini",
  ".cfg",
  ".lock",
  ".csv",
  ".tsv",
  ".har",
  ".xml",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".svg",
  ".ico",
  ".webp",
  ".pdf",
  ".mp4",
  ".mov",
  ".webm",
  ".gitignore",
  ".gitattributes",
  ".editorconfig",
  ".env",
  ".snap",
  ".golden",
  ".out",
  ".log",
]);

export function extensionOf(path: string): string {
  const name = path.split("/").pop() ?? "";
  if (name.startsWith(".") && !name.slice(1).includes(".")) return name.toLowerCase();
  const match = /\.[^.]+$/.exec(name);
  return match === null ? "" : match[0].toLowerCase();
}

/**
 * テストの宣言の数。言語ごとの見分け方はコードに書かず、スタックパックの testDeclarations（出典付きのデータ）から
 * 拡張子で選ぶ（docs/decisions.md「#347」）。パックに見分け方がなければ null
 */
export function countTestDeclarations(
  path: string,
  text: string,
  packs: readonly StackPack[],
): number | null {
  const found = testDeclarationFor(path, packs);
  if (found === null) return null;
  return [...text.matchAll(new RegExp(found.declaration.pattern, "gm"))].length;
}

/** lizard の CSV の 1 行（関数 1 つ） */
export type LizardFunction = {
  readonly ccn: number;
  readonly params: number;
  readonly file: string;
  readonly name: string;
  readonly start: number;
  readonly end: number;
};

function csvFields(line: string): string[] {
  const fields: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      fields.push(field);
      field = "";
    } else field += c;
  }
  fields.push(field);
  return fields;
}

/**
 * lizard の `--csv` の出力を読む（列は NLOC・CCN・token・PARAM・length・location・file・function・long_name・start・end）。
 * 形の合わない行（見出し・道具の出す知らせ）は飛ばす
 */
export function parseLizardCsv(text: string): LizardFunction[] {
  const functions: LizardFunction[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const fields = csvFields(raw.trim());
    if (fields.length < 11) continue;
    const [, ccn, , params, , , file, name, , start, end] = fields;
    const numbers = [ccn, params, start, end].map((v) => Number(v));
    if (numbers.some((n) => !Number.isInteger(n) || n < 0)) continue;
    functions.push({
      ccn: numbers[0] as number,
      params: numbers[1] as number,
      file: (file as string).replaceAll("\\", "/").replace(/^\.\//, ""),
      name: name as string,
      start: numbers[2] as number,
      end: numbers[3] as number,
    });
  }
  return functions;
}

/** 同じ名前の関数が何個目かで見分ける鍵（無名の関数が並ぶため） */
function keyed(functions: readonly LizardFunction[]): Map<string, LizardFunction> {
  const counts = new Map<string, number>();
  const map = new Map<string, LizardFunction>();
  for (const fn of [...functions].sort((a, b) => a.start - b.start)) {
    const base = `${fn.file}\u0000${fn.name}`;
    const n = counts.get(base) ?? 0;
    counts.set(base, n + 1);
    map.set(`${base}\u0000${n}`, fn);
  }
  return map;
}

/**
 * ベースと HEAD の測った結果から、変わった関数（HEAD で足した行を含む関数）と閾値を超えたものを決める
 */
export function compareComplexity(
  before: readonly LizardFunction[],
  after: readonly LizardFunction[],
  addedLines: ReadonlyMap<string, ReadonlySet<number>>,
  settings: Pick<TestQualitySettings, "maxCcnIncrease" | "maxFunctionCcn">,
): { functions: ComplexityFunction[]; violations: ComplexityViolation[] } {
  const old = keyed(before);
  const functions: ComplexityFunction[] = [];
  const violations: ComplexityViolation[] = [];
  for (const [key, fn] of keyed(after)) {
    const added = addedLines.get(fn.file);
    let touched = false;
    if (added !== undefined) {
      for (let line = fn.start; line <= fn.end && !touched; line++) touched = added.has(line);
    }
    if (!touched) continue;
    const previous = old.get(key);
    const entry: ComplexityFunction = {
      file: fn.file,
      name: fn.name,
      start: fn.start,
      end: fn.end,
      ccnBefore: previous?.ccn ?? null,
      ccnAfter: fn.ccn,
      paramsBefore: previous?.params ?? null,
      paramsAfter: fn.params,
    };
    functions.push(entry);
    if (entry.ccnBefore === null) {
      if (entry.ccnAfter > settings.maxFunctionCcn) {
        violations.push({
          ...entry,
          reason: `足した関数の CCN が ${entry.ccnAfter} で、上限 ${settings.maxFunctionCcn} を超えました`,
        });
      }
      continue;
    }
    const increase = entry.ccnAfter - entry.ccnBefore;
    if (increase > settings.maxCcnIncrease) {
      violations.push({
        ...entry,
        reason: `CCN が ${entry.ccnBefore} から ${entry.ccnAfter} に ${increase} 増え、増えの上限 ${settings.maxCcnIncrease} を超えました`,
      });
    } else if (increase > 0 && entry.ccnAfter > settings.maxFunctionCcn) {
      violations.push({
        ...entry,
        reason: `CCN が ${entry.ccnBefore} から ${entry.ccnAfter} に増え、上限 ${settings.maxFunctionCcn} を超えました`,
      });
    }
  }
  return { functions, violations };
}

/** `git diff -U0` の出力から、ファイルごとに HEAD で足した行の番号を読む */
export function parseAddedLines(diff: string): Map<string, Set<number>> {
  const result = new Map<string, Set<number>>();
  let file: string | null = null;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      const path = line.slice(4).trim();
      file = path === "/dev/null" ? null : path.replace(/^b\//, "");
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk === null || file === null) continue;
    const start = Number(hunk[1]);
    const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
    const lines = result.get(file) ?? new Set<number>();
    for (let n = start; n < start + count; n++) lines.add(n);
    result.set(file, lines);
  }
  return result;
}

type GitOut =
  | { readonly ok: true; readonly out: string }
  | { readonly ok: false; readonly error: string };

/** 判定するコミットだけを写したリポジトリ（commit-view.ts）で git を動かす */
function gitIn(repo: JudgedRepo): (args: readonly string[]) => GitOut {
  return (args) => {
    try {
      return { ok: true, out: repo.git(args) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  };
}

export type TestQualityOptions = {
  /** 作業役の worktree（リポジトリのルート） */
  readonly worktreeDir: string;
  readonly baseRef: string;
  /** 測るコミット（作業役の HEAD） */
  readonly headCommit: string;
  /** setup が終わった時点の worktree の状態（commit-view.ts）。省略時は HEAD の中身 */
  readonly setupState?: SetupState;
  /** リポジトリのルートから見たプロジェクトのディレクトリ（`/` 区切り）。ルートなら `.` */
  readonly projectDir: string;
  readonly config: OkloomConfig;
  /** 結果とログを書く出力先（実行記録の置き場所の下の `test-quality-<n>/`） */
  readonly outDir: string;
  readonly env?: NodeJS.ProcessEnv;
  /** 同梱のスタックパック。省略時は packages/cli/packs から読む */
  readonly packs?: readonly StackPack[];
  /** 複雑さとミューテーションの道具を包むサンドボックス（docs/decisions.md「#372」）。null なら包まない */
  readonly sandbox: SandboxSession | null;
};

/**
 * 環境変数 OKLOOM_COMPLEXITY_COMMAND（JSON の文字列の配列）があれば、スタックパックの複雑さの道具の起動のしかたを
 * それに差し替える。道具の選び方（拡張子）は変えない。テストが本物の lizard を uvx で取ってこないためのもので、
 * scripts/test-env.ts が偽の lizard を渡す（OKLOOM_GH・OKLOOM_CLAUDE と同じ形）
 */
export function complexityCommandFromEnv(env: NodeJS.ProcessEnv): readonly string[] | null {
  const raw = env.OKLOOM_COMPLEXITY_COMMAND;
  if (raw === undefined || raw === "") return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  return Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === "string")
    ? value
    : null;
}

/** 作業役の差分にテストの品質の硬いルールを当てる。結果を出力先の test-quality.json にも書く */
export async function runTestQuality(options: TestQualityOptions): Promise<TestQualityResult> {
  const repo = openJudgedRepo(options.worktreeDir, options.baseRef, options.headCommit);
  try {
    return await measure(options, gitIn(repo));
  } finally {
    repo.close();
  }
}

async function measure(
  options: TestQualityOptions,
  git: ReturnType<typeof gitIn>,
): Promise<TestQualityResult> {
  const started = Date.now();
  const { worktreeDir, baseRef, headCommit, config, outDir } = options;
  const settings = config.testQuality;
  const env = options.env ?? process.env;
  const deadline = started + settings.timeoutMs;
  makeDirInside(outDir, "logs");
  const project = options.projectDir === "." ? "" : options.projectDir.replace(/\/+$/, "");
  const inProject = (path: string): string =>
    project === "" ? path : path.slice(project.length + 1);

  const finish = (
    tests: TestCounts,
    complexity: ComplexityResult,
    gitError: string | null = null,
    mutation: MutationResult = emptyMutation("disabled", null),
    parameterize: ParameterizeResult = emptyParameterize(
      "disabled",
      null,
      settings.minSameShapeTests,
    ),
    links: TestLinksResult = emptyTestLinks("disabled", null),
  ): TestQualityResult => {
    let status: TestQualityStatus = "passed";
    let reason: string | null = null;
    if (complexity.violations.length > 0) {
      status = "failed";
      reason = `複雑さが閾値を超えた関数があります（${complexity.violations.length} 個）`;
    } else if (gitError !== null) {
      status = "unverified";
      reason = gitError;
    } else if (complexity.status !== "measured" && complexity.status !== "no_files") {
      status = "unverified";
      reason = complexity.reason;
    } else if ((complexity.suppressed ?? []).length > 0) {
      status = "unverified";
      reason = `複雑さの道具に測らせない抑制のコメントを足しています（${complexity.suppressed?.join("、")}）`;
    } else if (complexity.unmeasured.length > 0) {
      status = "unverified";
      reason = `合う道具がなく複雑さを測っていないファイルがあります（${complexity.unmeasured.join("、")}）`;
    } else if (tests.unverified.length > 0) {
      status = "unverified";
      reason = `テストの宣言の見分け方がスタックパックになく、テストを数えていないファイルがあります（${tests.unverified.join("、")}）`;
    } else if (parameterize.status === "failed") {
      status = "unverified";
      reason = `パラメータ化：${parameterize.reason ?? parameterize.status}`;
    } else if (parameterize.unverified.length > 0) {
      status = "unverified";
      reason = `同じ形のテストの見分け方（字句）がスタックパックになく、確かめていないテストのファイルがあります（${parameterize.unverified.join("、")}）`;
    } else if (links.status === "failed") {
      status = "unverified";
      reason = `テストの紐づけ：${links.reason ?? links.status}`;
    } else if (links.unverified.length > 0) {
      status = "unverified";
      reason = `テストの見分け方（宣言と字句）がスタックパックになく、紐づけを確かめていないテストのファイルがあります（${links.unverified.join("、")}）`;
    } else if (links.omitted > 0) {
      status = "unverified";
      reason = `作業役のテストが多く、評価役に紐づけを判定させていないテストが ${links.omitted} 個あります`;
    } else if (!["measured", "no_files", "disabled"].includes(mutation.status)) {
      status = "unverified";
      reason = `ミューテーション：${mutation.reason ?? mutation.status}`;
    } else if (mutation.unmeasured.length > 0) {
      status = "unverified";
      reason = `合うミューテーションの道具がなく変異を作っていないファイルがあります（${mutation.unmeasured.join("、")}）`;
    } else if (mutation.tests.unverified !== null) {
      status = "unverified";
      reason = mutation.tests.unverified;
    }
    const result: TestQualityResult = {
      startedAt: new Date(started).toISOString(),
      durationMs: Date.now() - started,
      baseRef,
      headCommit,
      mode: config.modes.testQuality,
      status,
      reason,
      thresholds: {
        maxCcnIncrease: settings.maxCcnIncrease,
        maxFunctionCcn: settings.maxFunctionCcn,
        timeoutMs: settings.timeoutMs,
      },
      tests,
      complexity,
      mutation,
      parameterize,
      links,
    };
    writeJsonRecord(outDir, TEST_QUALITY_RESULT_FILE, result);
    return result;
  };
  const emptyComplexity = (
    status: ComplexityStatus,
    reason: string | null,
    unmeasured: readonly string[] = [],
  ): ComplexityResult => ({
    status,
    reason,
    tools: [],
    files: [],
    unmeasured,
    totalBefore: 0,
    totalAfter: 0,
    delta: 0,
    functions: [],
    violations: [],
    suppressed: [],
  });

  const nameStatus = git([
    "diff",
    "--name-status",
    "--no-renames",
    "-z",
    baseRef,
    headCommit,
    "--",
    project === "" ? "." : project,
  ]);
  if (!nameStatus.ok) {
    return finish(
      { added: 0, removed: 0, files: [], unverified: [], notCounted: "git_failed" },
      emptyComplexity("failed", nameStatus.error),
      nameStatus.error,
    );
  }
  const parts = nameStatus.out.split("\0").filter((p) => p !== "");
  const changed: { path: string; status: string }[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    changed.push({ status: (parts[i] as string)[0] as string, path: parts[i + 1] as string });
  }
  const show = (ref: string, path: string): string | null => {
    const out = git(["show", `${ref}:${path}`]);
    return out.ok ? out.out : null;
  };

  // テストの数
  const packs = options.packs ?? loadPacks();
  const testFiles: TestCountFile[] = [];
  const testsUnverified: string[] = [];
  let added = 0;
  let removed = 0;
  for (const { path, status } of changed) {
    const local = inProject(path);
    if (!isTestPath(config, local) && !isE2eTestPath(config, local)) continue;
    const found = testDeclarationFor(path, packs);
    const beforeText = status === "A" ? "" : show(baseRef, path);
    const afterText = status === "D" ? "" : show(headCommit, path);
    const before = beforeText === null ? null : countTestDeclarations(path, beforeText, packs);
    const after = afterText === null ? null : countTestDeclarations(path, afterText, packs);
    testFiles.push({
      path,
      declaration: found === null ? null : `${found.packId}/${found.declaration.id}`,
      before,
      after,
    });
    if (before !== null && after !== null) {
      if (after > before) added += after - before;
      else removed += before - after;
    } else {
      testsUnverified.push(path);
    }
  }
  const tests: TestCounts = {
    added,
    removed,
    files: testFiles,
    unverified: testsUnverified,
    ...(config.tests.length === 0 ? { notCounted: "no_test_paths" as const } : {}),
  };

  // 複雑さ
  type Measured = { complexity: ComplexityResult; gitError: string | null };
  const done = (complexity: ComplexityResult, gitError: string | null = null): Measured => ({
    complexity,
    gitError,
  });
  const measureComplexity = async (): Promise<Measured> => {
    const codeFiles = changed
      .filter((c) => c.status !== "D" && !NON_CODE_EXTENSIONS.has(extensionOf(c.path)))
      .map((c) => c.path);
    if (codeFiles.length === 0) return done(emptyComplexity("no_files", null));
    const groups: {
      tool: ComplexityToolUse;
      paths: readonly string[];
      sandbox: PackToolSandbox | null;
    }[] = [];
    let unmeasured: string[] = [];
    if (settings.complexityCommand !== null) {
      groups.push({
        tool: {
          id: "config",
          version: null,
          command: settings.complexityCommand,
          origin: "config",
          packId: null,
        },
        paths: codeFiles,
        sandbox: null,
      });
    } else {
      const chosen = qualityToolsFor("complexity", codeFiles, packs);
      const replaced = complexityCommandFromEnv(env);
      for (const { tool, packId, paths } of chosen) {
        groups.push({
          tool:
            replaced === null
              ? {
                  id: tool.id,
                  version: tool.version,
                  command: tool.command,
                  origin: "pack",
                  packId,
                }
              : { id: tool.id, version: null, command: replaced, origin: "env", packId },
          paths,
          sandbox: tool.sandbox,
        });
      }
      const measured = new Set(chosen.flatMap((c) => c.paths));
      unmeasured = codeFiles.filter((path) => !measured.has(path));
    }
    if (groups.length === 0) {
      return done(
        emptyComplexity(
          "unavailable",
          "変わったファイルに合う複雑さの道具が、スタックパックにありません",
          unmeasured,
        ),
      );
    }

    const addedDiff = git([
      "diff",
      "--text",
      "-U0",
      "--no-renames",
      "--no-color",
      baseRef,
      headCommit,
      "--",
      ...codeFiles,
    ]);
    if (!addedDiff.ok) {
      return done(emptyComplexity("failed", addedDiff.error), addedDiff.error);
    }
    const addedLines = parseAddedLines(addedDiff.out);
    const scratch = mkdtempSync(join(tmpdir(), "okloom-test-quality-"));
    try {
      const allBefore: LizardFunction[] = [];
      const allAfter: LizardFunction[] = [];
      const files: string[] = [];
      for (const [index, group] of groups.entries()) {
        for (const side of ["before", "after"] as const) {
          const root = join(scratch, `${index}-${side}`);
          mkdirSync(root, { recursive: true });
          const present: string[] = [];
          for (const path of group.paths) {
            const text = show(side === "before" ? baseRef : headCommit, path);
            if (text === null) continue;
            const target = join(root, ...path.split("/"));
            mkdirSync(dirname(target), { recursive: true });
            writeFileSync(target, text);
            present.push(path);
          }
          if (present.length === 0) continue;
          const run = await runQualityTool([...group.tool.command, "--csv", ...present], {
            cwd: root,
            env,
            timeoutMs: deadline - Date.now(),
            logPath: join(outDir, "logs", `complexity-${index}-${side}.log`),
            sandbox:
              options.sandbox?.wrapper("complexity", root, {
                hosts: group.sandbox?.registries ?? [],
                toolCacheEnv: group.sandbox?.cacheEnv ?? [],
              }) ?? null,
            explain: options.sandbox?.failureNote,
          });
          if (run.kind !== "ok") {
            return done({
              ...emptyComplexity(run.kind, run.reason, unmeasured),
              tools: groups.map((g) => g.tool),
            });
          }
          const parsed = parseLizardCsv(run.stdout);
          if (side === "before") allBefore.push(...parsed);
          else allAfter.push(...parsed);
        }
        files.push(...group.paths);
      }
      const { functions, violations } = compareComplexity(
        allBefore,
        allAfter,
        addedLines,
        settings,
      );
      // 道具を差し替えても出力の形は同じなので、パックのどの道具の抑制のコメントも見る。道具と同じく大文字と小文字を区別する
      const texts = packs
        .flatMap((pack) => pack.tools)
        .filter((tool) => tool.kind === "complexity")
        .flatMap((tool) => tool.suppressions?.texts ?? []);
      const suppressed = files.flatMap((path) => {
        const lines = (show(headCommit, path) ?? "").split("\n");
        return [...(addedLines.get(path) ?? [])]
          .filter((n) => texts.some((text) => lines[n - 1]?.includes(text) === true))
          .map((n) => `${path}:${n}`);
      });
      const sum = (list: readonly LizardFunction[]): number =>
        list.reduce((total, fn) => total + fn.ccn, 0);
      return done({
        status: "measured",
        reason: null,
        tools: groups.map((g) => g.tool),
        files,
        unmeasured,
        totalBefore: sum(allBefore),
        totalAfter: sum(allAfter),
        delta: sum(allAfter) - sum(allBefore),
        functions,
        violations,
        suppressed,
      });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  };
  const { complexity, gitError } = await measureComplexity();

  // パラメータ化（作業役が足した・変えたテストのファイル。作業役のテストを含む同じ形のまとまりだけを示す）
  const workerTestFiles = changed
    .filter(
      (c) =>
        c.status !== "D" &&
        (isTestPath(config, inProject(c.path)) || isE2eTestPath(config, inProject(c.path))),
    )
    .map((c) => c.path);
  // 作業役のテストのファイルの HEAD の中身と足した行（パラメータ化とテストの紐づけで使う）
  const readWorkerTests = (): { inputs: ParameterizeInput[] } | { error: string } => {
    const diff = git([
      "diff",
      "--text",
      "-U0",
      "--no-renames",
      "--no-color",
      baseRef,
      headCommit,
      "--",
      ...workerTestFiles,
    ]);
    if (!diff.ok) return { error: diff.error };
    const added = parseAddedLines(diff.out);
    const inputs: ParameterizeInput[] = [];
    for (const path of workerTestFiles) {
      const text = show(headCommit, path);
      if (text === null) return { error: `${path} を読めませんでした` };
      inputs.push({ path, text, added: added.get(path) ?? new Set() });
    }
    return { inputs };
  };
  const workerTests =
    workerTestFiles.length > 0 && (settings.parameterize || settings.links)
      ? readWorkerTests()
      : { inputs: [] };
  const measureParameterize = (): ParameterizeResult => {
    const min = settings.minSameShapeTests;
    if (!settings.parameterize) return emptyParameterize("disabled", null, min);
    if (workerTestFiles.length === 0) return emptyParameterize("no_files", null, min);
    if ("error" in workerTests) return emptyParameterize("failed", workerTests.error, min);
    return findSameShapeTests(workerTests.inputs, packs, min);
  };
  const parameterize = measureParameterize();
  const measureLinks = (): TestLinksResult => {
    if (!settings.links) return emptyTestLinks("disabled", null);
    if (workerTestFiles.length === 0) return emptyTestLinks("no_files", null);
    if ("error" in workerTests) return emptyTestLinks("failed", workerTests.error);
    return listWorkerTests(workerTests.inputs, packs);
  };
  const links = measureLinks();

  // ミューテーション（変わったコードのファイルのうちテストでないもの。作業役が足した行にだけ数える）
  if (!settings.mutation) {
    return finish(
      tests,
      complexity,
      gitError,
      emptyMutation("disabled", null),
      parameterize,
      links,
    );
  }
  const mutationFiles = changed
    .filter(
      (c) =>
        c.status !== "D" &&
        !NON_CODE_EXTENSIONS.has(extensionOf(c.path)) &&
        !isTestPath(config, inProject(c.path)) &&
        !isE2eTestPath(config, inProject(c.path)),
    )
    .map((c) => c.path);
  let addedLines = new Map<string, Set<number>>();
  if (mutationFiles.length > 0) {
    const diff = git([
      "diff",
      "--text",
      "-U0",
      "--no-renames",
      "--no-color",
      baseRef,
      headCommit,
      "--",
      ...mutationFiles,
    ]);
    if (!diff.ok) {
      return finish(
        tests,
        complexity,
        gitError ?? diff.error,
        emptyMutation("failed", diff.error),
        parameterize,
        links,
      );
    }
    addedLines = parseAddedLines(diff.out);
  }
  const mutation = await runMutation({
    worktreeDir,
    ...(options.setupState === undefined ? {} : { setupState: options.setupState }),
    project,
    codeFiles: mutationFiles,
    addedLines,
    workerTestFiles,
    packs,
    env,
    deadline,
    logDir: join(outDir, "logs"),
    deny: config.production.deny,
    sandbox: options.sandbox,
    isEvidence: (path) => isEvidencePath(config, options.projectDir, path),
    evidence: config.e2e.evidence.map((path) => posix.join(project, path.replaceAll("\\", "/"))),
    isSecret: (path) => matchSecretPath(config.secrets, path, "tree") !== null,
  });
  return finish(tests, complexity, gitError, mutation, parameterize, links);
}

/** 1 行の要約（ログと実行記録の試行の要約に使う） */
export function summarizeTestQuality(result: TestQualityResult): string {
  const c = result.complexity;
  const complexity =
    c.status === "measured"
      ? `複雑さ ${c.totalBefore} → ${c.totalAfter}（${c.delta >= 0 ? "+" : ""}${c.delta}）・閾値を超えた関数 ${c.violations.length} 個`
      : c.status === "no_files"
        ? "複雑さ：測るコードの変更なし"
        : `複雑さ：確かめられませんでした（${c.reason ?? c.status}）`;
  const unverified =
    result.tests.unverified.length === 0
      ? ""
      : `（数えていないテストのファイル ${result.tests.unverified.length} 個）`;
  return `テスト +${result.tests.added} / -${result.tests.removed}${unverified}、${complexity}、${summarizeMutation(result.mutation)}${result.parameterize === undefined ? "" : `、${summarizeParameterize(result.parameterize)}`}${result.links === undefined ? "" : `、${summarizeTestLinks(result.links)}`}`;
}

/** 作業役に返す理由（enforce で閾値を超えたとき） */
export function formatTestQualityFeedback(result: TestQualityResult): string {
  const lines = [
    "テストの品質の硬いルール（複雑さ）で、閾値を超えた関数がありました。関数を分けるなどして分岐を減らしてください。",
    "",
    ...result.complexity.violations.map((v) => `- ${v.file}:${v.start} ${v.name}：${v.reason}`),
  ];
  return lines.join("\n");
}

/** 表のセルに入れる文 */
function cell(text: string): string {
  return oneLine(text).replaceAll("|", "\\|");
}

/** 表ではない行に入れる文 */
function oneLine(text: string): string {
  return text.replace(/[\r\n]+/g, " ");
}

/** PR の本文の節（評価役にも同じ事実を渡す） */
export function formatTestQualitySection(result: TestQualityResult): string {
  const c = result.complexity;
  const statusLabel =
    result.status === "passed"
      ? "閾値の中"
      : result.status === "failed"
        ? "閾値を超えた"
        : "確かめられなかった";
  const lines = [
    "### テストの品質（硬いルール）",
    "",
    `モード：${result.mode}。結果：${statusLabel}${result.reason === null ? "" : `（${oneLine(result.reason)}）`}`,
    "",
    `- テストの数：${result.tests.notCounted === undefined ? "" : `未確認（${TESTS_NOT_COUNTED_LABELS[result.tests.notCounted]}）。数えた分は `}+${result.tests.added} / -${result.tests.removed}（変わったテストのファイル ${result.tests.files.length} 個）`,
  ];
  if (c.status === "measured") {
    lines.push(
      `- 複雑さ（CCN の和）：${c.totalBefore} → ${c.totalAfter}（${c.delta >= 0 ? "+" : ""}${c.delta}）。道具：${c.tools.map((t) => `${t.id}${t.version === null ? "" : ` ${t.version}`}`).join("、")}`,
      `- 閾値：関数 1 つの CCN の増え ${result.thresholds.maxCcnIncrease} まで、足した・増やした関数の CCN ${result.thresholds.maxFunctionCcn} まで`,
    );
    const shown = c.functions.filter(
      (fn) =>
        fn.ccnBefore === null || fn.ccnBefore !== fn.ccnAfter || fn.paramsBefore !== fn.paramsAfter,
    );
    if (shown.length > 0) {
      lines.push(
        "",
        "| 関数 | CCN | 引数の数 | 閾値 |",
        "|---|---|---|---|",
        ...shown.slice(0, 30).map((fn) => {
          const violation = c.violations.find(
            (v) => v.file === fn.file && v.start === fn.start && v.name === fn.name,
          );
          return `| ${cell(`${fn.file}:${fn.start} ${fn.name}`)} | ${fn.ccnBefore ?? "新規"} → ${fn.ccnAfter} | ${fn.paramsBefore ?? "新規"} → ${fn.paramsAfter} | ${violation === undefined ? "中" : "超えた"} |`;
        }),
      );
      if (shown.length > 30) lines.push("", `ほか ${shown.length - 30} 個${IN_RECORD}`);
    }
  } else if (c.status === "no_files") {
    lines.push("- 複雑さ：測るコードの変更がありません");
  } else {
    lines.push(`- 複雑さ：確かめられませんでした（${c.reason ?? c.status}）`);
  }
  if (c.unmeasured.length > 0) {
    lines.push(`- 合う道具がなく測っていないファイル：${c.unmeasured.join("、")}`);
  }
  if (result.tests.unverified.length > 0) {
    lines.push(
      `- テストの宣言の見分け方がスタックパックになく数えていないテストのファイル：${result.tests.unverified.join("、")}`,
    );
  }
  // 表の直後に箇条書きを続けると表の行として読まれるので、空の行を挟む
  if (lines.at(-1)?.startsWith("|") === true) lines.push("");
  lines.push(...formatMutationLines(result.mutation));
  if (result.parameterize !== undefined) {
    if (lines.at(-1) === "") lines.pop();
    lines.push(...formatParameterizeLines(result.parameterize));
  }
  if (result.links !== undefined) {
    if (lines.at(-1) === "") lines.pop();
    lines.push(...formatTestLinksLines(result.links));
  }
  return lines.join("\n");
}

/** テスト 1 つの見せ方。名前がファイルのパスと同じ（テストの単位がファイル）ならパスだけ */
function testLabel(t: { readonly file: string; readonly name: string }): string {
  return t.file === t.name || t.file.endsWith(`/${t.name}`)
    ? fileInCode(t.file)
    : `${fileInCode(t.file)} ${nameInCode(t.name)}`;
}

/** 一覧の残りのある場所 */
const IN_RECORD = "（実行記録の test-quality.json）";

/** PR の本文の節のうち、ミューテーションの行 */
function formatMutationLines(m: MutationResult): string[] {
  if (m.status === "disabled")
    return ["- ミューテーション：設定（testQuality.mutation）で止めています"];
  if (m.status === "no_files") return ["- ミューテーション：変異を作るコードの変更がありません"];
  const lines: string[] = [];
  if (m.status !== "measured") {
    lines.push(`- ミューテーション：確かめられませんでした（${oneLine(m.reason ?? m.status)}）`);
  } else {
    const tools = m.tools
      .map((t) => `${t.id}${t.version === null ? "" : ` ${t.version}`}`)
      .join("、");
    lines.push(
      `- ミューテーション（作業役が足した行の変異）：${m.counts.total} 個のうち、テストが見つけた ${m.counts.detected}・生き残り ${m.counts.survived}${m.counts.other > 0 ? `・道具の誤りなど ${m.counts.other}` : ""}。道具：${tools}`,
    );
    if (m.survivors.length > 0) {
      lines.push(
        "",
        "生き残った変異（作業役の変更のうち、テストで見つからないもの）：",
        "",
        ...m.survivors.slice(0, MAX_LISTED).map((mutant) => `- ${oneLine(describeMutant(mutant))}`),
      );
      if (m.survivors.length > MAX_LISTED)
        lines.push(`- ほか ${m.survivors.length - MAX_LISTED} 個${IN_RECORD}`);
      lines.push("");
    }
    const unit = m.tests.unit === "file" ? "テストのファイル" : "テスト";
    if (m.tests.candidates.length > 0) {
      lines.push(
        `- 何も見つけない${unit}（削除か統合の候補。作業役の変異を通るのに 1 つも見つけない）：`,
        ...m.tests.candidates
          .slice(0, MAX_LISTED)
          .map((t) => `  - ${oneLine(testLabel(t))}（通った変異 ${t.covered} 個）`),
      );
      if (m.tests.candidates.length > MAX_LISTED)
        lines.push(`  - ほか ${m.tests.candidates.length - MAX_LISTED} 個${IN_RECORD}`);
    } else if (
      m.tests.unverified === null &&
      m.tests.effective.length + m.tests.undetermined.length > 0
    ) {
      lines.push(`- 何も見つけない${unit}：ありません`);
    }
    if (m.tests.undetermined.length > 0) {
      lines.push(
        `- 作業役の変異を 1 つも通らず判定できない${unit}：${oneLine(listed(m.tests.undetermined.map(testLabel), IN_RECORD))}`,
      );
    }
  }
  lines.push(...mutationNotes(m).map((note) => `- ${oneLine(note)}`));
  if (m.tests.unverified !== null) lines.push(`- ${oneLine(m.tests.unverified)}`);
  if (m.unmeasured.length > 0) {
    lines.push(
      `- 合うミューテーションの道具がなく変異を作っていないファイル：${oneLine(
        listed(
          m.unmeasured.map((path) => fileInCode(path)),
          IN_RECORD,
        ),
      )}`,
    );
  }
  if (m.restore !== null && m.restore.changed.length > 0) {
    lines.push(
      m.restore.restored
        ? `- 道具が worktree を書き換えたので HEAD に戻しました：${oneLine(
            listed(
              m.restore.changed.map((path) => fileInCode(path)),
              IN_RECORD,
            ),
          )}`
        : `- 道具が書き換えた worktree を元に戻せませんでした：${oneLine(
            m.restore.error ??
              listed(
                m.restore.changed.map((path) => fileInCode(path)),
                IN_RECORD,
              ),
          )}`,
    );
  }
  const left = m.leftoverProcesses;
  if (left.length > 0) {
    lines.push(
      `- 道具が残したプロセス：止めた ${left.filter((p) => p.stopped).length} 件・止められなかった ${left.filter((p) => !p.stopped).length} 件`,
    );
  }
  return lines;
}

/** 実行記録の試行に残す要約 */
export function testQualityAttemptSummary(dir: string, result: TestQualityResult) {
  const c = result.complexity;
  return {
    dir,
    mode: result.mode,
    status: result.status,
    reason: result.reason,
    testsAdded: result.tests.added,
    testsRemoved: result.tests.removed,
    testsUnverified: result.tests.unverified.length,
    ...(result.tests.notCounted === undefined ? {} : { testsNotCounted: result.tests.notCounted }),
    complexityStatus: c.status,
    complexityDelta: c.status === "measured" ? c.delta : null,
    violations: c.violations.length,
    mutationStatus: result.mutation.status,
    mutantsSurvived: result.mutation.status === "measured" ? result.mutation.counts.survived : null,
    uselessTests:
      result.mutation.status === "measured" && result.mutation.tests.unverified === null
        ? result.mutation.tests.candidates.length
        : null,
    sameShapeGroups:
      result.parameterize?.status === "measured" ? result.parameterize.groups.length : null,
    duplicateTests:
      result.parameterize?.status === "measured" ? result.parameterize.duplicates.length : null,
  };
}
