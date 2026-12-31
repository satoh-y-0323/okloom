/**
 * テストの品質の硬いルールのうち、ミューテーションテスト（docs/decisions.md「#347」、docs/architecture.md 8 章）。
 *
 * 作業役の差分で変わったコードのファイル（テストのファイルを除く）に、スタックパックの kind が mutation の道具を
 * 拡張子とテストの道具で選び（mutation-target.ts）、作業役の worktree（①② の setup 済み）で動かす。数えるのは作業役が
 * 変えたものだけ：
 *
 * - 変異は、作業役が足した行にかかるものだけを数える（道具が範囲を絞れれば足した行にだけ作らせ、絞れなければ全体に
 *   作らせて結果を絞る）。既存のコードで生き残った変異は数えない
 * - 何も見つけないテストを判定するのは、作業役が足した・変えたテストのファイルの中のテストだけ。変異を 1 つ以上通る
 *   （coveredBy）のに 1 つも見つけない（killedBy）ものを、削除か統合の候補として示す。変異を 1 つも通らないテストは、
 *   変異を作業役のコードに限るので判定できないとして別に記録する
 * - 道具が変異ごとに見つけたテストを出さないとき（パックの capabilities.killers が false）は、候補を出さずに未確認とする
 *
 * 合否には使わず（作業役に差し戻さない）、実行記録・PR の本文・評価役に渡す事実に出す。道具がない・落ちた・
 * 時間切れ・本番に触れるコマンドで止めた・worktree を元に戻せなかったときは「確かめられなかった」とし、enforce なら
 * 呼ぶ側（test-quality.ts・run.ts）が人に回す。
 *
 * 道具は、ゲートのコマンドと同じ封じた環境で起動し（quality-tool-run.ts）、本番に触れるコマンドの判定
 * （production-commands.ts と設定の production.deny）を当てる。動かした後は、道具が書いた出力（パックの outputs）を
 * 消し、worktree が動かす前と違えば HEAD に戻す（作業役のコミットは HEAD にあるので、戻して失うものはない）
 *
 * プロジェクトを写して動かす道具には、git の管理外のものを写させない（docs/decisions.md「#486」）。そのせいで変異を作る前の
 * 試し実行が落ちたら、証拠のほかを写させて 1 回だけ動かし直す。写す先の空きが足りなければ、動かさずに理由を出す
 */

import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { type SetupState, writeSetupState } from "./commit-view.ts";
import { showHidden } from "./hidden-characters.ts";
import type { LeftoverProcess } from "./leftover-processes.ts";
import {
  copiedBytes,
  excludePattern,
  formatBytes,
  freeBytes,
  makeMutationScratch,
  SCRATCH,
  saysNoSpace,
} from "./mutation-scratch.ts";
import { type MutationTarget, mutationTargets } from "./mutation-target.ts";
import { productionCommandsIn } from "./production-commands.ts";
import { runQualityTool, type ToolRunResult } from "./quality-tool-run.ts";
import { launchablePath, staysInside, withRealPath } from "./real-path.ts";
import { copyInside, makeDirInside, writeInside } from "./safe-write.ts";
import type { SandboxSession } from "./sandbox.ts";
import { removeTree } from "./sandbox-cache.ts";
import {
  BUNDLED_PACKS_DIR,
  type JsonValue,
  type MutationReportFormat,
  type MutationTestUnit,
  type MutationToolSpec,
  type StackPack,
} from "./stack-pack.ts";
import { runGit } from "./worktree-guard.ts";
import { dropLinks, removeCreatedPath } from "./worktree-links.ts";

export const MUTATION_STATUSES = [
  "measured",
  "no_files",
  "disabled",
  "unavailable",
  "refused",
  "failed",
  "timeout",
] as const;
export type MutationStatus =
  /** 動かして結果を読んだ */
  | "measured"
  /** 変異を作るコードの変更がない（テストだけ・文書だけを変えた） */
  | "no_files"
  /** 設定の testQuality.mutation が false */
  | "disabled"
  /** 合う道具がパックにないか、起動できない */
  | "unavailable"
  /** 本番に触れるコマンドに当たったので動かさなかった */
  | "refused"
  /** 道具が 0 以外で終わったか、結果を読めなかったか、worktree を元に戻せなかった */
  | "failed"
  /** 時間の上限を超えた */
  | "timeout";

/** 変異の結果。detected：テストが見つけた（時間切れを含む）、survived：見つからなかった（どのテストも通らないものを含む）、other：道具の誤り・飛ばしたもの */
export type MutantOutcome = "detected" | "survived" | "other";

/** 作業役が足した行にかかる変異 1 つ */
export type Mutant = {
  /** リポジトリのルートからのパス */
  readonly file: string;
  readonly startLine: number;
  readonly endLine: number;
  /** 道具の言う変異の種類か名前 */
  readonly mutator: string;
  readonly replacement: string | null;
  readonly outcome: MutantOutcome;
  /** 道具の言う状態（Killed・Survived・終了コードなど） */
  readonly rawStatus: string;
  /** 通ったテストの id。道具が出さなければ null */
  readonly coveredBy: readonly string[] | null;
  /** 見つけたテストの id。道具が出さなければ null */
  readonly killedBy: readonly string[] | null;
};

/** 道具の結果の中のテスト 1 つ */
export type ReportTest = {
  readonly id: string;
  /** リポジトリのルートからのテストのファイルのパス */
  readonly file: string;
  readonly name: string;
};

/** 道具の結果を Okloom の形に読んだもの */
export type ParsedMutationReport = {
  readonly mutants: readonly Mutant[];
  readonly tests: readonly ReportTest[];
};

/** 作業役のテスト 1 つ（テストの単位はパックの capabilities.testUnit） */
export type MutationTestVerdict = {
  readonly file: string;
  readonly name: string;
  /** 通った・見つけた変異の数（作業役が足した行の変異の中で） */
  readonly covered: number;
  readonly killed: number;
};

export type MutationToolUse = {
  readonly id: string;
  readonly version: string | null;
  readonly command: readonly string[];
  /** pack：スタックパックの道具、env：環境変数 OKLOOM_MUTATION_COMMAND で起動のしかただけを差し替えたもの */
  readonly origin: "pack" | "env";
  readonly packId: string;
  readonly format: MutationReportFormat;
  readonly killers: boolean;
  readonly testUnit: MutationTestUnit;
  /** 道具が落ちたときに、足りないかもしれないものとして示す、プロジェクトごとの道具の設定の置き場所 */
  readonly projectSettings: string;
};

/** 道具を動かした後の worktree の確かめ */
export type MutationRestore = {
  /** 動かす前と違っていたパス（道具が書き換えた・残したもの） */
  readonly changed: readonly string[];
  /** changed のうち、管理しているファイル */
  readonly tracked: readonly string[];
  /** HEAD に戻した後、動かす前と同じになったか */
  readonly restored: boolean;
  /** 戻せなかった理由 */
  readonly error: string | null;
};

/** 道具に写させなかった git の管理外のもの。名前は代表だけを残す */
export type MutationExcluded = {
  readonly count: number;
  /** 数の多い所を除いた代表の名前（秘密らしい名前は入れない） */
  readonly examples: readonly string[];
  /** 件数の上限を超えたので、外さずに写した数 */
  readonly overLimit: number;
  /** 外したままでは試し実行に合格しなかったので、写させて動かし直した */
  readonly copiedOnRetry: boolean;
};

export type MutationResult = {
  readonly status: MutationStatus;
  /** 確かめられなかった理由。measured・no_files・disabled なら null */
  readonly reason: string | null;
  readonly tools: readonly MutationToolUse[];
  /** 変異を作らせたファイル（リポジトリのルートから） */
  readonly files: readonly string[];
  /** 変わったコードのファイルのうち、合う道具がなく変異を作っていないもの */
  readonly unmeasured: readonly string[];
  /** 写させなかったもの。なければ null */
  readonly excluded: MutationExcluded | null;
  /** 結果を読むときに知っておくこと（動かしたテストの範囲など） */
  readonly notes: readonly string[];
  /** 作業役が足した行にかかる変異の数 */
  readonly counts: {
    readonly total: number;
    readonly detected: number;
    readonly survived: number;
    readonly other: number;
    /** 道具の言う状態ごとの数（Killed・Survived・CompileError など） */
    readonly statuses: Readonly<Record<string, number>>;
  };
  /** 生き残った変異（作業役の変更のうち、テストで見つからないもの） */
  readonly survivors: readonly Mutant[];
  readonly tests: {
    /** テストの単位。道具を動かしていなければ null */
    readonly unit: MutationTestUnit | null;
    /** 何も見つけないテスト（削除か統合の候補） */
    readonly candidates: readonly MutationTestVerdict[];
    /** 変異を 1 つも通らず判定できないテスト（変異を作業役のコードに限るため） */
    readonly undetermined: readonly MutationTestVerdict[];
    /** 1 つ以上見つけたテスト */
    readonly effective: readonly MutationTestVerdict[];
    /** 何も見つけないテストを見分けられなかった理由（道具が見つけたテストを出さないなど）。見分けたなら null */
    readonly unverified: string | null;
  };
  readonly restore: MutationRestore | null;
  /** 道具が残したプロセス（止めたもの・止められなかったもの） */
  readonly leftoverProcesses: readonly LeftoverProcess[];
};

const EMPTY_TESTS: MutationResult["tests"] = {
  unit: null,
  candidates: [],
  undetermined: [],
  effective: [],
  unverified: null,
};

/** 何も動かさなかったときの結果 */
export function emptyMutation(
  status: MutationStatus,
  reason: string | null,
  unmeasured: readonly string[] = [],
): MutationResult {
  return {
    status,
    reason,
    tools: [],
    files: [],
    unmeasured,
    excluded: null,
    notes: [],
    counts: { total: 0, detected: 0, survived: 0, other: 0, statuses: {} },
    survivors: [],
    tests: EMPTY_TESTS,
    restore: null,
    leftoverProcesses: [],
  };
}

/**
 * 環境変数 OKLOOM_MUTATION_COMMAND（JSON の文字列の配列）があれば、スタックパックのミューテーションの道具の起動の
 * しかた（command）を差し替える。引数（arguments）と結果の読み方は変えない。テストが本物の道具を取ってこないための
 * もので、scripts/test-env.ts が偽の道具（testing/fake-mutation.ts）を渡す
 */
export function mutationCommandFromEnv(env: NodeJS.ProcessEnv): readonly string[] | null {
  const raw = env.OKLOOM_MUTATION_COMMAND;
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

/** 行の集まりを、続いた範囲の並びにする */
export function lineRanges(lines: ReadonlySet<number>): { start: number; end: number }[] {
  const sorted = [...lines].sort((a, b) => a - b);
  const ranges: { start: number; end: number }[] = [];
  for (const line of sorted) {
    const last = ranges.at(-1);
    if (last !== undefined && line === last.end + 1) last.end = line;
    else ranges.push({ start: line, end: line });
  }
  return ranges;
}

type Marks = {
  readonly configFile: string;
  readonly reportFile: string;
  readonly tempDir: string;
  readonly mutate: readonly string[];
  readonly exclude: readonly string[];
};

function substitute(text: string, marks: Marks): string {
  return text
    .replaceAll("{configFile}", marks.configFile)
    .replaceAll("{reportFile}", marks.reportFile)
    .replaceAll("{tempDir}", marks.tempDir);
}

/** パックの道具の設定の雛形の置き換えの印を埋める。配列の要素がちょうど `{mutate}`・`{exclude}` なら、範囲・写させないものの並びに広げる */
export function fillTemplate(value: JsonValue, marks: Marks): JsonValue {
  if (typeof value === "string") return substitute(value, marks);
  if (Array.isArray(value)) {
    return (value as readonly JsonValue[]).flatMap((item) =>
      item === "{mutate}"
        ? [...marks.mutate]
        : item === "{exclude}"
          ? [...marks.exclude]
          : [fillTemplate(item, marks)],
    );
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, fillTemplate(item as JsonValue, marks)]),
    );
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function idList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.filter((v) => typeof v === "string" || typeof v === "number").map(String);
}

/** mutation-testing-report-schema の状態を、Okloom の 3 つに分ける */
function schemaOutcome(status: string): MutantOutcome {
  if (status === "Killed" || status === "Timeout") return "detected";
  if (status === "Survived" || status === "NoCoverage") return "survived";
  return "other";
}

/**
 * mutation-testing-report-schema の JSON（Stryker などが出す、言語をまたいで使われる形）を読む。
 * files と testFiles のキーはプロジェクトのディレクトリからのパスで、toRepo でリポジトリのルートからのパスにする
 */
export function parseMutationTestingReport(
  value: unknown,
  toRepo: (path: string) => string,
): ParsedMutationReport | { readonly error: string } {
  if (!isRecord(value) || !isRecord(value.files)) {
    return { error: "mutation-testing-report-schema の JSON ではありません（files がありません）" };
  }
  const mutants: Mutant[] = [];
  for (const [path, file] of Object.entries(value.files)) {
    if (!isRecord(file) || !Array.isArray(file.mutants)) continue;
    for (const raw of file.mutants) {
      if (!isRecord(raw) || !isRecord(raw.location)) continue;
      const start = isRecord(raw.location.start) ? Number(raw.location.start.line) : Number.NaN;
      const end = isRecord(raw.location.end) ? Number(raw.location.end.line) : start;
      if (!Number.isInteger(start)) continue;
      const status = typeof raw.status === "string" ? raw.status : "";
      mutants.push({
        file: toRepo(path.replaceAll("\\", "/")),
        startLine: start,
        endLine: Number.isInteger(end) ? end : start,
        mutator: typeof raw.mutatorName === "string" ? raw.mutatorName : "",
        replacement: typeof raw.replacement === "string" ? raw.replacement : null,
        outcome: schemaOutcome(status),
        rawStatus: status,
        coveredBy: idList(raw.coveredBy),
        killedBy: idList(raw.killedBy),
      });
    }
  }
  const tests: ReportTest[] = [];
  if (isRecord(value.testFiles)) {
    for (const [path, file] of Object.entries(value.testFiles)) {
      if (!isRecord(file) || !Array.isArray(file.tests)) continue;
      for (const raw of file.tests) {
        if (!isRecord(raw) || (typeof raw.id !== "string" && typeof raw.id !== "number")) continue;
        tests.push({
          id: String(raw.id),
          file: toRepo(path.replaceAll("\\", "/")),
          name: typeof raw.name === "string" ? raw.name : String(raw.id),
        });
      }
    }
  }
  return { mutants, tests };
}

/** mutmut 3 の終了コード（mutmut/stats.py の status_by_exit_code）を、Okloom の 3 つに分ける */
function mutmutOutcome(code: number | null): { outcome: MutantOutcome; status: string } {
  switch (code) {
    case 1:
    case 3:
      return { outcome: "detected", status: "killed" };
    case 37:
      return { outcome: "detected", status: "caught by type check" };
    case 36:
    case 24:
    case -24:
    case 152:
    case 255:
      return { outcome: "detected", status: "timeout" };
    case 0:
      return { outcome: "survived", status: "survived" };
    case 5:
    case 33:
      return { outcome: "survived", status: "no tests" };
    case null:
      return { outcome: "other", status: "not checked" };
    case 34:
      return { outcome: "other", status: "skipped" };
    default:
      return { outcome: "other", status: `exit ${code}` };
  }
}

function walkFiles(dir: string, suffix: string): string[] {
  if (!existsSync(dir)) return [];
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...walkFiles(path, suffix));
    else if (entry.name.endsWith(suffix)) found.push(path);
  }
  return found;
}

/**
 * mutmut 3 の置き場所（既定 `mutants/`）の `<ソースのパス>.meta` を読む。exit_code_by_key（変異ごとの終了コード）と
 * source_span_by_key（変異の [始めの行, 列, 終わりの行, 列]）を使う。mutmut 3.10.0 は見つけたテストを残さない
 */
export function readMutmutResults(
  dir: string,
  toRepo: (path: string) => string,
): ParsedMutationReport | { readonly error: string } {
  if (!existsSync(dir)) return { error: `mutmut の結果の置き場所（${dir}）がありません` };
  const mutants: Mutant[] = [];
  for (const meta of walkFiles(dir, ".meta")) {
    let value: unknown;
    try {
      value = JSON.parse(readFileSync(meta, "utf8"));
    } catch (error) {
      return { error: `${meta} を JSON として読めません: ${(error as Error).message}` };
    }
    if (!isRecord(value) || !isRecord(value.exit_code_by_key)) continue;
    const spans = isRecord(value.source_span_by_key) ? value.source_span_by_key : {};
    const source = relative(dir, meta)
      .replaceAll("\\", "/")
      .replace(/\.meta$/, "");
    for (const [key, code] of Object.entries(value.exit_code_by_key)) {
      const span = spans[key];
      if (!Array.isArray(span) || !Number.isInteger(span[0])) continue;
      const { outcome, status } = mutmutOutcome(typeof code === "number" ? code : null);
      mutants.push({
        file: toRepo(source),
        startLine: span[0] as number,
        endLine: Number.isInteger(span[2]) ? (span[2] as number) : (span[0] as number),
        mutator: key,
        replacement: null,
        outcome,
        rawStatus: status,
        coveredBy: null,
        killedBy: null,
      });
    }
  }
  return { mutants, tests: [] };
}

/**
 * 道具の結果を、作業役が変えたものに絞って数える。変異は作業役が足した行にかかるもの、テストは作業役が足した・変えた
 * テストのファイルの中のもの
 */
export function attributeMutants(
  report: ParsedMutationReport,
  addedLines: ReadonlyMap<string, ReadonlySet<number>>,
  workerTestFiles: readonly string[],
  killers: boolean,
): Pick<MutationResult, "counts" | "survivors"> & {
  readonly mutants: readonly Mutant[];
  readonly tests: Omit<MutationResult["tests"], "unit" | "unverified">;
} {
  const mutants = report.mutants.filter((mutant) => {
    const added = addedLines.get(mutant.file);
    if (added === undefined) return false;
    for (let line = mutant.startLine; line <= mutant.endLine; line++) {
      if (added.has(line)) return true;
    }
    return false;
  });
  const counts = {
    total: mutants.length,
    detected: mutants.filter((m) => m.outcome === "detected").length,
    survived: mutants.filter((m) => m.outcome === "survived").length,
    other: mutants.filter((m) => m.outcome === "other").length,
    statuses: mutants.reduce<Record<string, number>>((all, m) => {
      all[m.rawStatus] = (all[m.rawStatus] ?? 0) + 1;
      return all;
    }, {}),
  };
  const survivors = mutants.filter((m) => m.outcome === "survived");
  if (!killers) return { mutants, counts, survivors, tests: emptyVerdicts() };
  const candidates: MutationTestVerdict[] = [];
  const undetermined: MutationTestVerdict[] = [];
  const effective: MutationTestVerdict[] = [];
  const files = new Set(workerTestFiles);
  const reported = new Set<string>();
  for (const test of report.tests) {
    if (!files.has(test.file)) continue;
    reported.add(test.file);
    const covered = mutants.filter((m) => m.coveredBy?.includes(test.id)).length;
    const killed = mutants.filter((m) => m.killedBy?.includes(test.id)).length;
    const verdict = { file: test.file, name: test.name, covered, killed };
    if (killed > 0) effective.push(verdict);
    else if (covered > 0) candidates.push(verdict);
    else undetermined.push(verdict);
  }
  // 道具が動かさなかった作業役のテストのファイル（別のプロセスで動かす E2E など）も、判定できないものに入れる
  for (const file of workerTestFiles) {
    if (!reported.has(file)) undetermined.push({ file, name: file, covered: 0, killed: 0 });
  }
  return { mutants, counts, survivors, tests: { candidates, undetermined, effective } };
}

function emptyVerdicts(): Omit<MutationResult["tests"], "unit" | "unverified"> {
  return { candidates: [], undetermined: [], effective: [] };
}

type GitOut =
  | { readonly ok: true; readonly out: string }
  | { readonly ok: false; readonly error: string };

function git(args: readonly string[], cwd: string): GitOut {
  const result = runGit(args, {
    cwd,
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.status !== 0) {
    return { ok: false, error: `git ${args.join(" ")}: ${result.stderr || result.error?.message}` };
  }
  return { ok: true, out: result.stdout };
}

/** worktree の状態（git status の 1 行ずつ。管理外のファイルも 1 つずつ） */
function worktreeState(worktreeDir: string): GitOut {
  return git(["status", "--porcelain=v1", "-z", "--untracked-files=all"], worktreeDir);
}

function entriesOf(state: string): Map<string, string> {
  const entries = new Map<string, string>();
  for (const item of state.split("\0")) {
    if (item.length < 4) continue;
    entries.set(item.slice(3), item.slice(0, 2));
  }
  return entries;
}

/**
 * 道具を動かした後、worktree が動かす前と違えば HEAD に戻す。管理しているファイルは HEAD の中身（setupState を渡せば、setup の
 * 書き換えのある状態）に戻し、動かす前になかった管理外のファイルを消す。動かす前からあった管理外のファイル（証拠の置き場所の
 * 出力など）は残す
 */
export function restoreWorktree(
  worktreeDir: string,
  before: string,
  setupState?: SetupState,
): MutationRestore {
  const now = worktreeState(worktreeDir);
  if (!now.ok) return { changed: [], tracked: [], restored: false, error: now.error };
  const old = entriesOf(before);
  const current = entriesOf(now.out);
  const changed = [...current]
    .filter(([path, code]) => old.get(path) !== code)
    .map(([path]) => path);
  for (const path of old.keys()) if (!current.has(path)) changed.push(path);
  const tracked = changed.filter((path) => (current.get(path) ?? old.get(path)) !== "??");
  if (changed.length === 0) return { changed, tracked, restored: true, error: null };
  try {
    dropLinks(worktreeDir);
    // setup の書き換えは、道具を動かす前からあったもの（#446）
    if (setupState !== undefined) writeSetupState(worktreeDir, setupState);
  } catch (error) {
    return {
      changed,
      tracked,
      restored: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  if (setupState === undefined) {
    const reset = git(["reset", "--quiet", "--hard", "HEAD"], worktreeDir);
    if (!reset.ok) return { changed, tracked, restored: false, error: reset.error };
  }
  // 消すものは、戻した後の状態から選ぶ（リンクに替わっていたディレクトリは、もう元に戻っている）
  const rest = worktreeState(worktreeDir);
  if (!rest.ok) return { changed, tracked, restored: false, error: rest.error };
  for (const [path, code] of entriesOf(rest.out)) {
    if (code !== "??" || old.has(path)) continue;
    const parts = path.split("/");
    removeCreatedPath(worktreeDir, path, old.keys());
    // 道具が作ったディレクトリも、空になれば消す
    for (let depth = parts.length - 1; depth > 0; depth--) {
      const parent = join(worktreeDir, ...parts.slice(0, depth));
      try {
        if (readdirSync(parent).length > 0) break;
        rmSync(parent, { recursive: true, force: true });
      } catch {
        break;
      }
    }
  }
  const after = worktreeState(worktreeDir);
  if (!after.ok) return { changed, tracked, restored: false, error: after.error };
  const left = [...entriesOf(after.out)].filter(([path, code]) => old.get(path) !== code);
  return left.length === 0
    ? { changed, tracked, restored: true, error: null }
    : {
        changed,
        tracked,
        restored: false,
        error: `HEAD に戻しても動かす前と違うパスが残りました（${left.map(([path]) => path).join("、")}）`,
      };
}

export type MutationOptions = {
  readonly worktreeDir: string;
  /** setup が終わった時点の worktree の状態。道具を動かした後、この状態に戻す。省略時は HEAD の中身 */
  readonly setupState?: SetupState;
  /** リポジトリのルートから見たプロジェクトのディレクトリ。ルートなら空文字 */
  readonly project: string;
  /** 作業役の差分で変わったコードのファイル（テストのファイルを除く。消したものを除く。リポジトリのルートから） */
  readonly codeFiles: readonly string[];
  /** 作業役の差分で足した行（ファイルごと） */
  readonly addedLines: ReadonlyMap<string, ReadonlySet<number>>;
  /** 作業役が足した・変えたテストのファイル（リポジトリのルートから） */
  readonly workerTestFiles: readonly string[];
  readonly packs: readonly StackPack[];
  readonly env: NodeJS.ProcessEnv;
  /** 段の時間の上限の時刻（Date.now() と同じ単位） */
  readonly deadline: number;
  /** ログを書くディレクトリ */
  readonly logDir: string;
  /** 設定の production.deny */
  readonly deny: readonly string[];
  /** 道具を包むサンドボックス（docs/decisions.md「#372」）。null なら包まない */
  readonly sandbox: SandboxSession | null;
  /** 証拠の置き場所の中か（リポジトリのルートから）。試し実行をやり直すときも写させない */
  readonly isEvidence?: (path: string) => boolean;
  /** 証拠の置き場所（リポジトリのルートから）。まとめて管理外になっているディレクトリの中にあっても写させない */
  readonly evidence?: readonly string[];
  /** 秘密らしいファイルか（リポジトリのルートから）。写させなかったものの代表に名前を出さない */
  readonly isSecret?: (path: string) => boolean;
  /** 空きの読み方。テストが差し替える */
  readonly freeBytes?: (dir: string) => number;
};

type Stop = { readonly status: MutationStatus; readonly reason: string };

/** dir（リポジトリのルートから）の中の、git の一覧。パスは dir からの相対で、まとめたディレクトリの末尾の / は外す */
function listedIn(
  worktreeDir: string,
  dir: string,
  what: readonly string[],
): readonly string[] | { readonly error: string } {
  const listed = git(
    ["ls-files", "-z", ...what, "--", dir === "" ? "." : `:(top,literal)${dir}/`],
    worktreeDir,
  );
  if (!listed.ok) return listed;
  return listed.out
    .split("\0")
    .filter((path) => path !== "")
    .map((path) => (dir === "" ? path : path.slice(dir.length + 1)).replace(/\/$/, ""));
}

const EXCLUDED_EXAMPLES = 3;
const EXAMPLE_LENGTH = 80;
const PATH_LENGTH = 200;
/** 道具に渡す、写させないものの数の上限。道具は、ファイルごとにすべてと照らす */
export const EXCLUDE_LIMIT = 1000;

/** 名前を、文に入れられる 1 行の短い形にする */
function shownName(name: string, length = EXAMPLE_LENGTH): string {
  const clean = [
    ...showHidden(name)
      .replace(/[\p{Cc}\u2028\u2029]/gu, " ")
      .replaceAll("`", "'"),
  ];
  return clean.length > length ? `${clean.slice(0, length).join("")}…` : clean.join("");
}

/** 名前（テスト・変異の種類など）を、コードの囲みに入れて出す */
export const nameInCode = (name: string, empty = "(名前なし)"): string =>
  name.trim() === "" ? empty : `\`${shownName(name)}\``;

/** ファイルのパスを、コードの囲みに入れて出す。suffix は行の番号など */
export const fileInCode = (path: string, suffix = ""): string =>
  `\`${shownName(path, PATH_LENGTH)}${suffix}\``;

/** ミューテーションの行で、1 つずつ並べる数の上限 */
export const MAX_LISTED = 20;

/** 上限までを 1 行に並べ、残りは件数で示す。where は、残りのある場所 */
export function listed(items: readonly string[], where = ""): string {
  const rest = items.length - MAX_LISTED;
  return `${items.slice(0, MAX_LISTED).join("、")}${rest > 0 ? ` ほか ${rest} 個${where}` : ""}`;
}

/** 管理しているものと、大文字小文字だけが違う管理外のもの。道具が区別せずに照らすので、外すと管理しているものまで外れる */
function caseCollisions(tracked: readonly string[]): (path: string) => boolean {
  const known = new Set<string>();
  for (const path of tracked) {
    for (
      let at = path.toLowerCase();
      at !== "" && !known.has(at);
      at = at.slice(0, Math.max(at.lastIndexOf("/"), 0))
    )
      known.add(at);
  }
  return (path) => known.has(path.toLowerCase());
}

/** 写させないものの代表。上の階層の名前が同じものからは 1 つだけ選ぶ */
function examplesOf(paths: readonly string[], hidden: (path: string) => boolean): string[] {
  const byTop = new Map<string, string>();
  for (const path of paths) {
    const top = path.split("/")[0] ?? path;
    if (!hidden(path) && !byTop.has(top)) byTop.set(top, path);
  }
  return [...byTop.values()].slice(0, EXCLUDED_EXAMPLES).map((name) => shownName(name));
}

function describeExcluded(excluded: MutationExcluded): string {
  const examples =
    excluded.examples.length === 0
      ? ""
      : `（${excluded.examples.map((name) => `\`${name}\``).join("、")} など）`;
  return `git の管理外の ${excluded.count} 件${examples}`;
}

type Attempt = {
  readonly stop: Stop | null;
  /** 変異を入れる前の試し実行に合格する前に、写さなかったせいかもしれない形で落ちた */
  readonly trialFailed: boolean;
  readonly report: ParsedMutationReport | null;
  readonly leftovers: readonly LeftoverProcess[];
};

type Launch = {
  /** worktree の実体のパス（launchablePath）。道具に渡すパス・作業用の場所・動かすディレクトリは、すべてこの下にそろえる */
  readonly root: string;
  readonly target: MutationTarget;
  readonly spec: MutationToolSpec;
  readonly use: MutationToolUse;
  readonly ranges: readonly string[];
  /** 写させないもの（動かすディレクトリからの相対） */
  readonly exclude: readonly string[];
  readonly logName: string;
};

/** 変異を作る所の書き方。path は動かすディレクトリからの相対 */
function mutatePatterns(
  spec: MutationToolSpec,
  path: string,
  lines: ReadonlySet<number>,
): string[] {
  const ranges = lineRanges(lines);
  const special = spec.mutateSpecial;
  if (ranges.length > 0 && special !== null && new RegExp(special.when).test(path)) {
    return [[...path].map((c) => (special.characters.includes(c) ? special.any : c)).join("")];
  }
  return ranges.map((range) =>
    (spec.mutateRange ?? "{path}:{start}-{end}")
      .replaceAll("{path}", () => path)
      .replaceAll("{start}", String(range.start))
      .replaceAll("{end}", String(range.end)),
  );
}

/** 作業用の場所を作って道具を 1 回動かし、結果を読んで片付ける */
async function launchTool(options: MutationOptions, launch: Launch): Promise<Attempt> {
  const { env } = options;
  const { root, target, spec, use, ranges, exclude, logName } = launch;
  const { tool, dir } = target;
  const cwd = join(root, dir);
  const toRepo = (path: string): string => {
    const clean = path.replace(/^\.\//, "");
    return dir === "" ? clean : `${dir}/${clean}`;
  };
  const leftovers: LeftoverProcess[] = [];
  const stopped = (status: MutationStatus, reason: string, trialFailed = false): Attempt => ({
    stop: { status, reason },
    trialFailed,
    report: null,
    leftovers,
  });
  const free = (options.freeBytes ?? freeBytes)(root);
  const noSpace = (where: string): Attempt =>
    stopped(
      "failed",
      `一時ディレクトリの容量が足りません（worktree の ${where}に写すか書く途中。動かす前の空き ${formatBytes(free)}）`,
    );
  let scratch: string;
  try {
    scratch = makeMutationScratch(root);
  } catch (error) {
    if (!saysNoSpace(String(error))) throw error;
    return noSpace("ルートの直下");
  }
  const shown = basename(scratch);
  const attempt = async (): Promise<Attempt> => {
    const marks: Marks = {
      configFile: join(scratch, SCRATCH.config, spec.configFile?.name ?? "config.json"),
      reportFile: join(scratch, SCRATCH.report),
      tempDir: join(scratch, SCRATCH.tmp),
      mutate: spec.mutateRange === null ? [] : ranges,
      exclude:
        spec.exclude === null
          ? []
          : [...exclude, ...(dir === "" ? [shown] : [])].map((path) =>
              excludePattern(spec.exclude as NonNullable<typeof spec.exclude>, path),
            ),
    };
    if (spec.configFile !== null) {
      writeInside(
        scratch,
        marks.configFile,
        `${JSON.stringify(fillTemplate(spec.configFile.content, marks), null, 2)}\n`,
      );
    }
    const toolDir = join(scratch, SCRATCH.tool);
    const argv = [...use.command, ...spec.arguments].map((arg) =>
      substitute(arg, marks).replaceAll("{toolDir}", () => toolDir),
    );
    // 起動のしかたを差し替えたときは、道具を入れない
    const prepare = use.origin === "pack" ? tool.prepare : null;
    const production = [...(prepare === null ? [] : [prepare.command]), argv].flatMap((command) =>
      productionCommandsIn(
        command.map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg)).join(" "),
        options.deny,
      ),
    );
    if (production.length > 0) {
      return stopped(
        "refused",
        `ミューテーションの道具のコマンドが本番に触れるコマンドに当たったので動かしませんでした: ${production.map((hit) => `${hit.command}（${hit.rule}）`).join("、")}`,
      );
    }
    const registries = tool.sandbox?.registries ?? [];
    const run = async (
      command: readonly string[],
      at: string,
      name: string,
      hosts: readonly string[],
    ) => {
      const logPath = join(options.logDir, name);
      const result = await runQualityTool(command, {
        cwd: at,
        env,
        timeoutMs: options.deadline - Date.now(),
        logPath,
        // 渡されたパスの形でも、残ったプロセスを探す
        cleanupDirs: [...new Set([options.worktreeDir, root])],
        sandbox:
          options.sandbox?.wrapper("mutation", at, {
            hosts,
            toolCacheEnv: tool.sandbox?.cacheEnv ?? [],
          }) ?? null,
        explain: options.sandbox?.failureNote,
      });
      leftovers.push(...result.leftoverProcesses);
      return { result, log: result.kind === "failed" ? readFileSync(logPath, "utf8") : "" };
    };
    /** 容量不足で落ちたなら、道具の長い出力の代わりに出す文 */
    const spaceProblem = (result: ToolRunResult, log: string): Attempt | null =>
      result.kind === "failed" && saysNoSpace(log) ? noSpace(`${shown}/`) : null;
    if (prepare !== null) {
      makeDirInside(scratch, toolDir);
      const from = join(BUNDLED_PACKS_DIR, prepare.files);
      for (const name of readdirSync(from)) copyInside(toolDir, name, join(from, name));
      const { result, log } = await run(
        prepare.command,
        toolDir,
        `${logName}-prepare.log`,
        registries,
      );
      if (result.kind !== "ok") {
        return (
          spaceProblem(result, log) ??
          stopped(
            result.kind === "failed" ? "unavailable" : result.kind,
            `${tool.name} を入れられませんでした: ${result.reason}`,
          )
        );
      }
    }
    // 道具を先に入れたなら、テストを動かす間はレジストリにつながせない
    const { result, log } = await run(
      argv,
      cwd,
      `${logName}.log`,
      prepare === null ? registries : [],
    );
    const projectSettings = `足りないかもしれないもの：${spec.projectSettings}`;
    if (result.kind !== "ok") {
      // 中では動かないと分かっているもので落ちたなら、道具の設定のせいではない（#426）
      const generic = result.kind === "failed" && result.sandboxUnsupported !== true;
      // テストの名前や出力にある容量不足の文を、道具のエラーと取り違えない
      const byTests = spec.testFailures.some((text) => log.includes(text));
      return (
        (byTests ? null : spaceProblem(result, log)) ??
        stopped(
          result.kind,
          generic ? `${result.reason}。${projectSettings}` : result.reason,
          generic &&
            result.sandboxDenied !== true &&
            spec.exclude !== null &&
            !log.includes(spec.exclude.trialPassed),
        )
      );
    }
    const report = readReport(spec.report, cwd, marks, toRepo);
    if ("error" in report) return stopped("failed", `${report.error}。${projectSettings}`);
    return { stop: null, trialFailed: false, report, leftovers };
  };
  let done: Attempt;
  const problems: string[] = [];
  try {
    done = await attempt();
  } catch (error) {
    // 道具が使い切ると、Okloom の側のログや設定も書けない。作業用の場所を消せば空くので、ここで止めずに理由を出す
    if (!saysNoSpace(String(error))) throw error;
    done = noSpace(`${shown}/`);
  } finally {
    for (const output of spec.outputs) {
      const path = join(cwd, ...output.split("/"));
      if (staysInside(root, dirname(path))) {
        rmSync(path, { recursive: true, force: true });
      } else {
        problems.push(
          `ミューテーションの道具の出力の置き場所（${output}）の途中がリンクになっていて、片付けられませんでした`,
        );
      }
    }
    try {
      removeTree(scratch);
    } catch (error) {
      problems.push(
        `ミューテーションの作業用の場所（${shown}/）を片付けられませんでした: ${(error as Error).message}`,
      );
    }
  }
  return problems.length === 0 ? done : stopped("failed", problems.join("。"));
}

/** 1 つの道具とディレクトリで動かす。写させなかったせいで試し実行が落ちたら、1 回だけ写させて動かし直す */
async function runTarget(
  options: MutationOptions,
  launch: Omit<Launch, "exclude">,
): Promise<Attempt & { readonly excluded: MutationExcluded | null }> {
  const { worktreeDir } = options;
  const { root, target, spec, logName } = launch;
  const failed = (reason: string) => ({
    stop: { status: "failed" as const, reason },
    trialFailed: false,
    report: null,
    leftovers: [],
    excluded: null,
  });
  if (spec.exclude === null) {
    return { ...(await launchTool(options, { ...launch, exclude: [] })), excluded: null };
  }
  const { neverCopied } = spec.exclude;
  const cwd = join(root, target.dir);
  const tracked = listedIn(worktreeDir, target.dir, []);
  if ("error" in tracked) return failed(tracked.error);
  const others = listedIn(worktreeDir, target.dir, [
    "--others",
    "--directory",
    "--no-empty-directory",
  ]);
  if ("error" in others) return failed(others.error);
  const inRepo = (path: string): string => (target.dir === "" ? path : `${target.dir}/${path}`);
  const left = others.filter((path) => !path.split("/").some((part) => neverCopied.includes(part)));
  const collides = caseCollisions(tracked);
  /** 道具に渡せる分。上限を超えたら、大きいものから選ぶ */
  const choose = (paths: readonly string[]): readonly string[] => {
    const usable = paths.filter((path) => !collides(path));
    if (usable.length <= EXCLUDE_LIMIT) return usable;
    return usable
      .map((path) => ({ path, size: copiedBytes(cwd, [path], neverCopied) }))
      .sort((a, b) => b.size - a.size)
      .slice(0, EXCLUDE_LIMIT)
      .map(({ path }) => path);
  };
  const chosen = new Set(choose(left));
  const uncut = left.filter((path) => !chosen.has(path));
  const evidencePaths = (options.evidence ?? [])
    .map((path) => path.replace(/\/+$/, ""))
    .filter((path) => target.dir === "" || path.startsWith(`${target.dir}/`))
    .map((path) => (target.dir === "" ? path : path.slice(target.dir.length + 1)))
    .filter((path) => path !== "" && path !== "." && !collides(path));
  const excluded: MutationExcluded | null =
    chosen.size === 0
      ? null
      : {
          count: chosen.size,
          examples: examplesOf([...chosen], (path) => options.isSecret?.(inRepo(path)) === true),
          overLimit: uncut.filter((path) => !collides(path)).length,
          copiedOnRetry: false,
        };
  /** 道具を入れる分の大きさ */
  const toolBytes =
    launch.use.origin === "pack" ? (target.tool.prepare?.installedMiB ?? 0) * 1024 ** 2 : 0;
  /** 写す大きさが空きに入らなければ、その文 */
  const shortage = (paths: readonly string[]): string | null => {
    const need = copiedBytes(cwd, paths, neverCopied) + toolBytes;
    const free = (options.freeBytes ?? freeBytes)(root);
    return need <= free
      ? null
      : `一時ディレクトリの容量が足りません（worktree のあるディスクの空き ${formatBytes(free)}、写すもの${toolBytes > 0 ? "と道具" : ""} ${formatBytes(need)}）`;
  };
  const short = shortage([...tracked, ...uncut]);
  if (short !== null) return failed(short);
  const first = await launchTool(options, {
    ...launch,
    exclude: [...new Set([...chosen, ...evidencePaths])],
  });
  if (!first.trialFailed || first.stop === null || excluded === null) {
    return { ...first, excluded };
  }
  const evidence = left.filter((path) => options.isEvidence?.(inRepo(path)) === true);
  const back = left.filter((path) => !evidence.includes(path));
  const because = (note: string) => ({
    ...first,
    stop: { ...(first.stop as Stop), reason: `${first.stop?.reason}。${note}` },
    excluded,
  });
  if (!back.some((path) => chosen.has(path)))
    return because(`${describeExcluded(excluded)}を写していないせいかもしれません`);
  const noRoom = shortage([...tracked, ...back]);
  if (noRoom !== null) {
    return because(
      `${describeExcluded(excluded)}を写していないせいかもしれませんが、写すと${noRoom}`,
    );
  }
  // 1 回目の結果は使わない
  const second = await launchTool(options, {
    ...launch,
    exclude: [...new Set([...choose(evidence), ...evidencePaths])],
    logName: `${logName}-retry`,
  });
  return {
    ...second,
    leftovers: [...first.leftovers, ...second.leftovers],
    excluded: { ...excluded, copiedOnRetry: true },
  };
}

/** 作業役の差分にミューテーションテストを当てる */
export async function runMutation(options: MutationOptions): Promise<MutationResult> {
  const { worktreeDir, project, codeFiles, env, workerTestFiles } = options;
  if (codeFiles.length === 0) return emptyMutation("no_files", null);
  const targets = mutationTargets({
    worktreeDir,
    project,
    files: codeFiles,
    packs: options.packs,
    workerTestFiles,
  });
  const measuredPaths = new Set(targets.flatMap((target) => target.paths));
  const unmeasured = codeFiles.filter((path) => !measuredPaths.has(path));
  if (targets.length === 0) {
    return emptyMutation(
      "unavailable",
      "変わったファイルに合うミューテーションの道具が、スタックパックにありません",
      unmeasured,
    );
  }
  const replaced = mutationCommandFromEnv(env);

  const before = worktreeState(worktreeDir);
  if (!before.ok) return emptyMutation("failed", before.error, unmeasured);
  // 途中にリンクのあるパスを渡すと、ファイルを実体のパスで見る道具で、変えたファイルとテストの関係が合わない（#486）
  const root = launchablePath(worktreeDir, withRealPath(worktreeDir).at(-1) ?? worktreeDir);

  const tools: MutationToolUse[] = [];
  const files: string[] = [];
  const reportMutants: Mutant[] = [];
  const reportTests: ReportTest[] = [];
  const leftovers: LeftoverProcess[] = [];
  const excluded: MutationExcluded[] = [];
  const stops: Stop[] = [];

  for (const [index, target] of targets.entries()) {
    const { tool, dir } = target;
    const spec = tool.mutation;
    if (spec === null) continue;
    const where = targets.length === 1 ? "" : `${dir === "" ? "ルート" : dir}：`;
    if (target.problem !== null) {
      stops.push({ status: "unavailable", reason: `${where}${target.problem}` });
      continue;
    }
    const ranges = target.paths.flatMap((path) =>
      mutatePatterns(
        spec,
        dir === "" ? path : path.slice(dir.length + 1),
        options.addedLines.get(path) ?? new Set(),
      ),
    );
    const use: MutationToolUse = {
      id: tool.id,
      version: replaced === null ? tool.version : null,
      command: replaced ?? tool.command,
      origin: replaced === null ? "pack" : "env",
      packId: target.packId,
      format: spec.report.format,
      killers: spec.capabilities.killers,
      testUnit: spec.capabilities.testUnit,
      projectSettings: spec.projectSettings,
    };
    tools.push(use);
    if (ranges.length === 0) continue; // 足した行がない（消しただけ）
    const run = await runTarget(options, {
      root,
      target,
      spec,
      use,
      ranges,
      logName: `mutation-${index}`,
    });
    leftovers.push(...run.leftovers);
    if (run.excluded !== null) excluded.push(run.excluded);
    if (run.stop !== null) {
      stops.push({ ...run.stop, reason: `${where}${run.stop.reason}` });
      // ほかのディレクトリでも同じになるもの
      if (run.stop.status === "timeout" || run.stop.status === "refused") break;
      continue;
    }
    const inGroup = new Set(target.paths);
    files.push(...target.paths);
    // 別のディレクトリの結果と、テストの id が重ならないようにする
    const own = (id: string): string => `${index}:${id}`;
    reportMutants.push(
      ...(run.report?.mutants ?? [])
        .filter((m) => inGroup.has(m.file))
        .map((m) => ({
          ...m,
          coveredBy: m.coveredBy?.map(own) ?? null,
          killedBy: m.killedBy?.map(own) ?? null,
        })),
    );
    reportTests.push(...(run.report?.tests ?? []).map((t) => ({ ...t, id: own(t.id) })));
  }

  const restore = restoreWorktree(worktreeDir, before.out, options.setupState);
  if (stops.length === 0 && !restore.restored) {
    stops.push({
      status: "failed",
      reason: `ミューテーションの道具が書き換えた worktree を元に戻せませんでした: ${restore.error ?? ""}`,
    });
  }
  // 作業役のテストのファイルは、選んだ道具が見つけたテストを出すときだけ判定する（パックの capabilities）
  const judged: string[] = [];
  const unjudged: string[] = [];
  const units = new Set<MutationTestUnit>();
  const testTargets = new Map(
    mutationTargets({
      worktreeDir,
      project,
      files: workerTestFiles,
      packs: options.packs,
      workerTestFiles,
    }).flatMap((target) => target.paths.map((path) => [path, target] as const)),
  );
  for (const file of workerTestFiles) {
    const found = testTargets.get(file);
    const spec = found?.tool.mutation ?? null;
    if (spec?.capabilities.killers === true) {
      judged.push(file);
      units.add(spec.capabilities.testUnit);
    } else {
      unjudged.push(
        spec === null
          ? `${fileInCode(file)}（合うミューテーションの道具がスタックパックにありません）`
          : `${fileInCode(file)}（${found?.tool.name} ${found?.tool.version} は変異ごとに見つけたテストを出しません）`,
      );
    }
  }
  const attributed = attributeMutants(
    { mutants: reportMutants, tests: reportTests },
    options.addedLines,
    judged,
    true,
  );
  return {
    status: stops[0]?.status ?? "measured",
    reason: stops.length === 0 ? null : stops.map((stop) => stop.reason).join("。"),
    tools,
    files,
    unmeasured,
    excluded:
      excluded.length === 0
        ? null
        : {
            count: excluded.reduce((sum, item) => sum + item.count, 0),
            examples: [...new Set(excluded.flatMap((item) => item.examples))].slice(
              0,
              EXCLUDED_EXAMPLES,
            ),
            overLimit: excluded.reduce((sum, item) => sum + item.overLimit, 0),
            copiedOnRetry: excluded.some((item) => item.copiedOnRetry),
          },
    notes: targets.flatMap((target) => (target.note === null ? [] : [target.note])),
    counts: attributed.counts,
    survivors: attributed.survivors,
    tests: {
      unit: units.size === 1 ? ([...units][0] as MutationTestUnit) : units.size > 1 ? "file" : null,
      ...attributed.tests,
      unverified:
        unjudged.length === 0
          ? null
          : `何も見つけないテストを見分けられないテストのファイルがあります：${listed(unjudged)}`,
    },
    restore,
    leftoverProcesses: leftovers,
  };
}

function readReport(
  report: { readonly format: MutationReportFormat; readonly path: string },
  projectCwd: string,
  marks: Marks,
  toRepo: (path: string) => string,
): ParsedMutationReport | { readonly error: string } {
  const filled = substitute(report.path, marks);
  const path = filled === report.path ? join(projectCwd, ...report.path.split("/")) : filled;
  if (report.format === "mutmut-3") return readMutmutResults(path, toRepo);
  if (!existsSync(path)) return { error: `道具の結果（${path}）がありません` };
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return { error: `道具の結果（${path}）を JSON として読めません: ${(error as Error).message}` };
  }
  return parseMutationTestingReport(value, toRepo);
}

/** 写させなかったものと、結果を読むときに知っておくこと */
export function mutationNotes(result: MutationResult): string[] {
  const { excluded } = result;
  if (excluded === null) return [...result.notes];
  return [
    ...result.notes,
    excluded.copiedOnRetry
      ? `${describeExcluded(excluded)}を写さずに動かすと、最初の試し実行に合格する前に落ちました。写していないせいかもしれないので、証拠のほかを写して動かし直しました`
      : `${describeExcluded(excluded)}は、写さずに動かしました。これがないと自分で飛ばすテストがあれば、その分の変異は生き残りに出ます`,
    ...(excluded.overLimit === 0
      ? []
      : [
          `管理外のものが多いので、大きいものから ${EXCLUDE_LIMIT} 件までを外し、残りの ${excluded.overLimit} 件は写しました`,
        ]),
  ];
}

/** 1 行の要約 */
export function summarizeMutation(result: MutationResult): string {
  switch (result.status) {
    case "disabled":
      return "ミューテーション：設定で止めています";
    case "no_files":
      return "ミューテーション：変異を作るコードの変更なし";
    case "measured": {
      const c = result.counts;
      const candidates =
        result.tests.unverified !== null
          ? "・何も見つけないテストは未確認"
          : `・何も見つけないテスト ${result.tests.candidates.length} 個`;
      return `ミューテーション 変異 ${c.total} 個（見つけた ${c.detected}・生き残り ${c.survived}）${candidates}`;
    }
    default:
      return `ミューテーション：確かめられませんでした（${result.reason ?? result.status}）`;
  }
}

/** 変異 1 つの見せ方（場所・種類・置き換えの先頭） */
export function describeMutant(mutant: Mutant): string {
  const lines =
    mutant.startLine === mutant.endLine
      ? `:${mutant.startLine}`
      : `:${mutant.startLine}-${mutant.endLine}`;
  const replacement =
    mutant.replacement === null ? "" : `（${nameInCode(mutant.replacement, "空")}）`;
  return `${fileInCode(mutant.file, lines)} ${nameInCode(mutant.mutator)}${replacement}`;
}
