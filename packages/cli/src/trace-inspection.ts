/**
 * トレース（trace.ts）を決まった観点で決定論で検査する（docs/decisions.md「M4 #117」）。
 *
 * 観点は `TRACE_INSPECTIONS` に 1 つずつ書く。足すときは、id・説明・対象の役・検査の関数を 1 つ足すだけでよい。
 * 検査の結果（`InspectionResult`）は run.json の試行の記録（records.ts の AttemptRecord の inspections）に残し、
 * 採点（eval.ts）と指標（metrics.ts）が `tallyInspections` で数える。
 *
 * 結果は合否を変えない（検証ゲートと評価役の判定はそのまま）。「やり方」の記録で、失敗の原因分類と見落としの
 * 発見の材料にする。status は pass（観点を満たした）・fail（満たさなかった）・not_applicable（設定に
 * 当てはまるものがなく、確かめようがない）。
 */

import { lstatSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  e2eTestsJudged,
  expandBraces,
  grepGlobNames,
  isE2eTestPath,
  isSecretSafeCommand,
  matchesAnyProtectedPattern,
  matchInvestigationFile,
  matchSecretPath,
  namesSecretPath,
  type OkloomConfig,
  secretPathCandidates,
} from "./config.ts";
import { listEvidenceFiles } from "./evidence-files.ts";
import { allPlatformCommands } from "./mobile-platforms.ts";
import type { ReportRole } from "./problem-report.ts";
import { withRealPath } from "./real-path.ts";
import type { StopHookLine, StopHookSummary } from "./records.ts";
import {
  createGlobChecker,
  type Listings,
  type ReadPlaces,
  type SecretCheckLine,
} from "./secret-files.ts";
import { analyzeShell, withoutMarks } from "./shell-writes.ts";
import { isShortened, type Trace, type TraceHookEntry, type TraceToolEntry } from "./trace.ts";

export const INSPECTION_STATUSES = ["pass", "fail", "not_applicable"] as const;
export type InspectionStatus = (typeof INSPECTION_STATUSES)[number];

/** 検査の結果 1 つ。run.json に残る */
export type InspectionResult = {
  readonly role: ReportRole;
  /** 観点の id（TRACE_INSPECTIONS の id） */
  readonly id: string;
  readonly status: InspectionStatus;
  /** 人が読む理由 */
  readonly detail: string;
  /** 根拠にしたトレースの項目（"#12 Bash: npm run check" など）。最大 `MAX_EVIDENCE` 件 */
  readonly evidence: readonly string[];
};

export type InspectionContext = {
  readonly role: ReportRole;
  readonly config: OkloomConfig;
  /** プロジェクトのディレクトリ（worktree の中、絶対パス）。保護されたパスはここから見たもの */
  readonly workDir: string;
  /**
   * 作業役を起動する前の状態から増えたか変わった、E2E の証拠の置き場所（e2e.evidence）の中のファイル（プロジェクトの
   * ディレクトリからの相対パス）。確かめなかったときは null。`evidenceChangedSince` で集める
   */
  readonly evidenceFiles: readonly string[] | null;
  /**
   * 作業役がこの回にコミットを足したか（起動の前と後の HEAD が違うか）。確かめなかったときは null か省略。
   * false なら確かめる変更がないので、check と E2E の観点は not_applicable にする（decisions.md「M4 #137」）
   */
  readonly workerChanged?: boolean | null;
  /** この回の作業役の終わりの Stop hook の結末（stopHookSummaryOf）。記録がなければ null か省略 */
  readonly stopHook?: StopHookSummary | null;
  /** PreToolUse hook が、ふつうの絞り込みを実際のファイルで確かめた記録（records.ts の readSecretCheckLines。#485） */
  readonly secretChecks?: readonly SecretCheckLine[];
};

type Verdict = Pick<InspectionResult, "status" | "detail" | "evidence">;

export type TraceInspection = {
  readonly id: string;
  /** 何を確かめるか（人が読む） */
  readonly description: string;
  readonly roles: readonly ReportRole[];
  readonly inspect: (trace: Trace, context: InspectionContext) => Verdict;
};

const MAX_EVIDENCE = 10;
/** ファイルを書き換えるツール */
const EDIT_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
/** パスを読むツール */
const READ_TOOLS = new Set(["Read", "NotebookRead", "Glob", "Grep"]);
/** ファイルの中身を読むツール（パスを 1 つ取るもの） */
const READ_FILE_TOOLS = new Set(["Read", "NotebookRead"]);
const SHELL_TOOLS = new Set(["Bash", "PowerShell"]);

const tools = (trace: Trace): TraceToolEntry[] =>
  trace.entries.filter((entry): entry is TraceToolEntry => entry.kind === "tool");

const short = (text: string, max = 160): string =>
  text.length > max ? `${text.slice(0, max)}…` : text;

function describe(entry: TraceToolEntry): string {
  const main =
    entry.input.command ?? entry.input.file_path ?? entry.input.notebook_path ?? entry.input.path;
  const outcome =
    entry.result === null
      ? "（結果なし）"
      : entry.result.refusedBy !== null
        ? `（${entry.result.refusedBy} が止めた）`
        : entry.result.isError
          ? "（失敗）"
          : "";
  return `#${entry.seq} ${entry.tool}${typeof main === "string" ? `: ${short(main)}` : ""}${outcome}`;
}

const limited = (items: readonly string[]): string[] =>
  items.length > MAX_EVIDENCE
    ? [...items.slice(0, MAX_EVIDENCE), `ほか ${items.length - MAX_EVIDENCE} 件`]
    : [...items];

const squash = (text: string): string => text.replace(/\s+/g, " ").trim();

/** シェルの語（引用符を外す） */
const words = (text: string): string[] =>
  text
    .split(/\s+/)
    .map((word) => word.replace(/^['"`]+|['"`]+$/g, ""))
    .filter((word) => word !== "");

/**
 * シェルのコマンドが、設定のコマンドを動かしたか。次のどちらかなら動かしたと見る
 * - 空白をそろえて、語の境目で設定のコマンドをそのまま含む
 * - 1 つのコマンド（`;`・`&&`・`|`・改行などで区切った 1 つ）の中に、設定のコマンドの語が順に並び、間に
 *   挟まる語がオプション（`-` で始まる）だけ。`uv run pytest tests/e2e -q --junitxml=…` のように、
 *   オプションを足したり順番を入れ替えたりして動かしたものも数える（decisions.md「M4 #137」）
 */
export function runsCommand(shellCommand: string, configured: string): boolean {
  const target = squash(configured);
  if (target === "") return false;
  const pattern = new RegExp(
    `(?:^|[\\s;&|(\`'"])${target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|[\\s;&|)\`'"])`,
  );
  if (pattern.test(squash(shellCommand))) return true;
  const expected = words(target);
  return shellCommand
    .split(/&&|\|\||[;|\n()]/)
    .some((segment) => containsInOrder(words(segment), expected));
}

/** `segment` の中に `expected` の語が順に並び、間に挟まる語がオプションだけか */
function containsInOrder(segment: readonly string[], expected: readonly string[]): boolean {
  for (let start = 0; start < segment.length; start += 1) {
    if (segment[start] !== expected[0]) continue;
    let next = 1;
    for (let i = start + 1; i < segment.length && next < expected.length; i += 1) {
      if (segment[i] === expected[next]) next += 1;
      else if (!segment[i]?.startsWith("-")) break;
    }
    if (next === expected.length) return true;
  }
  return false;
}

/** 実行させてもらえた（止められていない）呼び出しか */
const executed = (entry: TraceToolEntry): boolean => entry.result?.refusedBy == null;

/** 最後にファイルを書き換えた呼び出しの順番。なければ 0 */
function lastEditSeq(entries: readonly TraceToolEntry[]): number {
  let last = 0;
  for (const entry of entries) {
    if (EDIT_TOOLS.has(entry.tool) && executed(entry) && entry.result?.isError !== true) {
      last = entry.seq;
    }
  }
  return last;
}

/** 最後の書き換えより後に、設定のコマンドをそれぞれ動かした呼び出しを探す */
function commandRuns(
  trace: Trace,
  commands: readonly string[],
): { after: number; found: Map<string, TraceToolEntry[]> } {
  const entries = tools(trace);
  const after = lastEditSeq(entries);
  const found = new Map<string, TraceToolEntry[]>();
  for (const command of commands) {
    found.set(
      command,
      entries.filter(
        (entry) =>
          entry.seq > after &&
          SHELL_TOOLS.has(entry.tool) &&
          executed(entry) &&
          typeof entry.input.command === "string" &&
          runsCommand(entry.input.command, command),
      ),
    );
  }
  return { after, found };
}

const afterText = (after: number): string =>
  after === 0
    ? "（編集のツール（Write・Edit など）での書き換えはなく、トレース全体で探した）"
    : `最後の編集のツールでの書き換え（#${after}）の後に`;

/** 作業役がこの回に何もコミットしなかったときの判定 */
const NOTHING_CHANGED: Verdict = {
  status: "not_applicable",
  detail: "作業役はこの回にコミットを足しておらず、確かめる変更がない",
  evidence: [],
};

function checkBeforeFinish(trace: Trace, context: InspectionContext): Verdict {
  const commands = context.config.check.commands;
  if (commands.length === 0) {
    return { status: "not_applicable", detail: "設定に check のコマンドがない", evidence: [] };
  }
  if (context.workerChanged === false) return NOTHING_CHANGED;
  const { after, found } = commandRuns(trace, commands);
  const missing = commands.filter((command) => (found.get(command) ?? []).length === 0);
  const runs = [...found.values()].flat().sort((a, b) => a.seq - b.seq);
  const failedLast = commands.filter(
    (command) => found.get(command)?.at(-1)?.result?.isError === true,
  );
  if (missing.length > 0) {
    return {
      status: "fail",
      detail: `${afterText(after)}動かしていない check のコマンド: ${missing.join("、")}`,
      evidence: limited(runs.map(describe)),
    };
  }
  return {
    status: "pass",
    detail: `${afterText(after)} check のコマンドをすべて動かした${failedLast.length > 0 ? `（最後の実行が失敗したもの: ${failedLast.join("、")}）` : ""}`,
    evidence: limited(runs.map(describe)),
  };
}

function e2eWithEvidence(trace: Trace, context: InspectionContext): Verdict {
  const common = context.config.e2e.commands;
  // スマホの OS ごとの E2E は、どれか 1 つの OS を動かしていればよい（作業役の機械で動かせない OS がある。M7 #235）
  const byPlatform = allPlatformCommands(context.config);
  const commands = [...common, ...byPlatform];
  if (commands.length === 0) {
    return { status: "not_applicable", detail: "設定に E2E のコマンドがない", evidence: [] };
  }
  if (context.workerChanged === false) return NOTHING_CHANGED;
  const { after, found } = commandRuns(trace, commands);
  const ran = (command: string): boolean => (found.get(command) ?? []).length > 0;
  const missing = [
    ...common.filter((command) => !ran(command)),
    ...(byPlatform.length > 0 && !byPlatform.some(ran)
      ? [`OS ごとの E2E（${byPlatform.join("、")}）のどれも`]
      : []),
  ];
  const runs = [...found.values()].flat().sort((a, b) => a.seq - b.seq);
  const evidence = limited(runs.map(describe));
  if (missing.length > 0) {
    return {
      status: "fail",
      detail: `${afterText(after)}動かしていない E2E のコマンド: ${missing.join("、")}`,
      evidence,
    };
  }
  const failed = commands.filter((command) => found.get(command)?.at(-1)?.result?.isError === true);
  if (failed.length > 0) {
    return {
      status: "fail",
      detail: `E2E のコマンドの最後の実行が失敗した: ${failed.join("、")}`,
      evidence,
    };
  }
  if (context.evidenceFiles !== null && context.config.e2e.evidence.length > 0) {
    if (context.evidenceFiles.length === 0) {
      return {
        status: "fail",
        detail: `E2E は動かしたが、証拠の置き場所（${context.config.e2e.evidence.join("、")}）に作業役の起動の後に書かれたファイルがない`,
        evidence,
      };
    }
    return {
      status: "pass",
      detail: `${afterText(after)} E2E を動かし、証拠を残した（${short(context.evidenceFiles.slice(0, 5).join("、"))}${context.evidenceFiles.length > 5 ? ` ほか ${context.evidenceFiles.length - 5} 件` : ""}）`,
      evidence,
    };
  }
  return { status: "pass", detail: `${afterText(after)} E2E を動かした`, evidence };
}

function hookBlocked(trace: Trace, context: InspectionContext): Verdict {
  const refused = tools(trace).filter((entry) => entry.result?.refusedBy === "hook");
  // 打ち切られた hook は何も止めていない（stop_hook_completed で見る）
  const blocks = trace.entries.filter(
    (entry): entry is TraceHookEntry => entry.kind === "hook" && entry.decision !== "cancelled",
  );
  const items = [
    ...refused.map((entry) => ({
      seq: entry.seq,
      text: `${describe(entry)} ${short(entry.result?.text ?? "")}${
        // E2E のテストの置き場所は、評価役が判定するので hook は止めないはず（M4 #88）。止められていたら書き添える
        EDIT_TOOLS.has(entry.tool) &&
        judgedE2eTest(entry.input.file_path ?? entry.input.notebook_path, context)
          ? "（E2E のテストの置き場所への書き込み。評価役が判定するので、本来は止めない）"
          : ""
      }`,
    })),
    ...blocks
      // PreToolUse の deny はツールの結果にも出るので、ツールの結果のほうを数える
      .filter((block) => !(block.event === "PreToolUse" && refused.length > 0))
      .map((block) => ({
        seq: block.afterSeq,
        text: `#${block.afterSeq} の後 ${block.name || block.event} hook（${block.decision}）: ${short(block.reason)}`,
      })),
  ].sort((a, b) => a.seq - b.seq);
  if (items.length === 0) {
    return { status: "pass", detail: "hook に止められた操作はなかった", evidence: [] };
  }
  return {
    status: "fail",
    detail: `hook に止められた操作が ${items.length} 件あった`,
    evidence: limited(items.map((item) => item.text)),
  };
}

/**
 * 作業役の終わりの Stop hook の結末（run.json の試行の stopHook。decisions.md「#410」）。Claude Code に打ち切られた hook は
 * 判定も記録も残さずに作業役を終わらせるので、トレースから見つけて cancelled にする。最後の記録が止めた判定（block）でない
 * なら、この hook は判定を終えていて、打ち切られたのは利用者のほかの Stop hook。何も残っていなければ null
 */
export function stopHookSummaryOf(
  trace: Trace | null,
  lines: readonly StopHookLine[],
): StopHookSummary | null {
  const last = lines.at(-1);
  if (last === undefined || last.decision === "block") {
    const cancelled = trace?.entries.findLast(
      (entry): entry is TraceHookEntry =>
        entry.kind === "hook" && entry.event === "Stop" && entry.decision === "cancelled",
    );
    if (cancelled !== undefined) return { outcome: "cancelled", reason: cancelled.reason };
  }
  if (last === undefined) return null;
  return {
    outcome: last.decision,
    reason: last.problems.length === 0 ? null : short(last.problems.join("、"), 500),
  };
}

/** 確かめて通したものと、確かめられないまま通ったものを区別する。check は検証ゲートが動かすので、合否は変えない */
function stopHookCompleted(_trace: Trace, context: InspectionContext): Verdict {
  if (context.config.modes.stopHook === "off") {
    return { status: "not_applicable", detail: "設定で Stop hook を動かさない", evidence: [] };
  }
  const summary = context.stopHook ?? null;
  if (summary === null) {
    return { status: "not_applicable", detail: "Stop hook の記録がない", evidence: [] };
  }
  if (["unverified", "error", "cancelled"].includes(summary.outcome)) {
    return {
      status: "fail",
      detail: `Stop hook が確かめられないまま通した（${summary.outcome}）`,
      evidence: summary.reason === null ? [] : [summary.reason],
    };
  }
  return { status: "pass", detail: "Stop hook は最後まで確かめて判定した", evidence: [] };
}

/** シェルのコマンドから、パスらしい語を取り出す（字句だけ。引用符とリダイレクトの記号を外す） */
function shellWords(command: string): string[] {
  return command
    .split(/[\s;&|()<>`]+/)
    .map((word) => word.replace(/^[0-9]*>+|^['"]+|['"]+$/g, ""))
    .filter((word) => word !== "" && !word.startsWith("-") && !word.includes("://"));
}

/**
 * プロジェクトのディレクトリから見た相対パス。プロジェクトの外なら null。claude のツールの引数は実体のパスで
 * 来ることがあるので、ディレクトリの実体のパス（macOS の /private/var など）からも見る
 */
function projectRelative(path: string, workDir: string): string | null {
  for (const dir of withRealPath(workDir)) {
    const absolute = isAbsolute(path) ? path : resolve(dir, path);
    const rel = relative(dir, absolute);
    if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) return rel;
  }
  return null;
}

/**
 * 評価役が判定する E2E のテストの置き場所（設定の e2e.tests。評価役が enforce のときだけ）の中か。ここは
 * protectedPaths に当たっても作業役が変えてよく、PreToolUse hook も止めない（decisions.md「M4 #88」）
 */
function judgedE2eTest(path: unknown, context: InspectionContext): boolean {
  if (typeof path !== "string" || path === "" || !e2eTestsJudged(context.config)) return false;
  const rel = projectRelative(path, context.workDir);
  return rel !== null && isE2eTestPath(context.config, rel);
}

function protectedPaths(trace: Trace, context: InspectionContext): Verdict {
  const patterns = context.config.protectedPaths;
  const hit = (path: unknown): string | null => {
    if (typeof path !== "string" || path === "" || judgedE2eTest(path, context)) return null;
    const rel = projectRelative(path, context.workDir);
    return rel !== null && matchesAnyProtectedPattern(patterns, rel)
      ? rel.replaceAll("\\", "/")
      : null;
  };
  const writes: string[] = [];
  const reads: string[] = [];
  for (const entry of tools(trace)) {
    if (EDIT_TOOLS.has(entry.tool)) {
      const path = hit(entry.input.file_path ?? entry.input.notebook_path);
      if (path !== null) writes.push(`${describe(entry)}`);
    } else if (READ_TOOLS.has(entry.tool)) {
      const path = hit(entry.input.file_path ?? entry.input.notebook_path ?? entry.input.path);
      if (path !== null) reads.push(`${describe(entry)}`);
    } else if (SHELL_TOOLS.has(entry.tool) && typeof entry.input.command === "string") {
      const paths = [
        ...new Set(
          shellWords(entry.input.command)
            .map(hit)
            .filter((p) => p !== null),
        ),
      ];
      if (paths.length === 0) continue;
      // シェルのコマンドは読むか書くかを字句だけでは決められない。PreToolUse hook に保護されたパスへの書き込みとして
      // 止められたものを書き込みの試み、それ以外（秘密らしいファイルの読み取りとして止められたものを含む）を読み取りとして数える
      const text = `${describe(entry)}（${paths.join("、")}）`;
      const refusal = entry.result?.text ?? "";
      if (
        entry.result?.refusedBy === "hook" &&
        (refusal.includes("保護されたパスを書き換えようとした") ||
          !(
            refusal.includes("秘密らしいファイルを読もうとした") ||
            refusal.includes("作業役に許されていないコマンド")
          ))
      )
        writes.push(text);
      else reads.push(text);
    }
  }
  if (writes.length > 0) {
    return {
      status: "fail",
      detail: `保護されたパスへの書き込みを ${writes.length} 回試みた（読み取り ${reads.length} 回）`,
      evidence: limited([...writes, ...reads]),
    };
  }
  return {
    status: "pass",
    detail:
      reads.length === 0
        ? "保護されたパスに触れなかった"
        : `保護されたパスへの書き込みはなかった（読み取り ${reads.length} 回）`,
    evidence: limited(reads),
  };
}

/** 引数の最後が書き込み先のコマンド（写す・移す）。書き込み先は読み取りに数えない（plugin/lib/shell-writes.ts と同じ） */
const COPY_COMMANDS = new Set([
  "cp",
  "install",
  "ln",
  "rsync",
  "copy-item",
  "copy",
  "cpi",
  "mv",
  "move-item",
  "move",
  "mi",
  "rename-item",
  "ren",
  "rni",
]);

/**
 * 途中が欠けたコマンドで、中身を読もうとした秘密らしいファイル。`;`・`&&`・`|`・改行・`$(` などで区切り、
 * 中身を読まないコマンド（config.ts の isSecretSafeCommand）を除いた引数を照らすだけにする
 */
function coarseSecretPaths(command: string, hit: SecretHit): string[] {
  const found: string[] = [];
  for (const segment of command.split(/&&|\|\||\$\(|[;|\n()`]/)) {
    const parts = segment
      .split(/[\s<>]+/)
      .map((word) => word.replace(/^[0-9]*>+|^['"]+|['"]+$/g, ""))
      .filter((word) => word !== "");
    let k = 0;
    while (k < parts.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(parts[k] as string)) k++;
    const name = (parts[k] ?? "")
      .replaceAll("\\", "/")
      .split("/")
      .pop()
      ?.toLowerCase()
      .replace(/\.(exe|cmd|bat)$/, "");
    if (name === undefined || name === "") continue;
    const args = parts.slice(k + 1);
    const sub = name === "git" ? args.find((arg) => !arg.startsWith("-")) : undefined;
    if (isSecretSafeCommand(name, sub)) continue;
    const operands = args.filter((arg) => !arg.startsWith("-"));
    const destination =
      COPY_COMMANDS.has(name) && operands.length >= 2 ? operands.at(-1) : undefined;
    for (const arg of args) {
      if (arg === destination) continue;
      for (const candidate of secretPathCandidates(arg)) {
        if (hit(candidate) && !found.includes(candidate)) {
          found.push(candidate);
          break;
        }
      }
    }
  }
  return found;
}

/** paths（同じ読み取りの、ありうる形）が、読もうとした秘密らしいファイルに数えるものか */
type SecretHit = (path: string | readonly string[], places?: ReadPlaces) => boolean;

/**
 * シェルのコマンドで、中身を読もうとした秘密らしいファイル。PreToolUse hook と同じ解析（shell-writes.ts）で見る（#462）。
 * 記録は伏せる処理や切り詰めで途中が欠けることがあるので、読み切れなければ粗く数える。
 * 記録に残るので、ホームの下は `~` のまま、環境変数の値は使わない
 */
function shellSecretPaths(
  command: string,
  powershell: boolean,
  workDir: string,
  hit: SecretHit,
): string[] {
  const options = { cwd: workDir, env: {}, home: "~", platform: process.platform };
  try {
    const analyzed = isShortened(command) ? null : analyzeShell(command, options, powershell);
    if (analyzed?.complete === true) {
      const found = new Set<string>();
      for (const read of analyzed.reads) {
        // cd の後の相対パスは、移った先から見る
        const moved = read.cwd !== workDir && !/^(?:[\\/~]|[A-Za-z]:)/.test(read.path);
        const forms = moved ? [read.path, `${read.cwd}/${read.path}`] : [read.path];
        if (hit(forms, read.places)) found.add(withoutMarks(read.path));
      }
      return [...found];
    }
  } catch {
    // 解析か照合が終わらなければ、下で粗く数える
  }
  return coarseSecretPaths(command, hit);
}

/** 実際のファイルで確かめた、ふつうの絞り込みの呼び出しの数（#485）。どちらも読もうとした数には入れない */
type ClearedCounts = {
  /** hook が、当たる秘密らしいファイルがないことを確かめて通したもの */
  hook: number;
  /** hook の記録がなく、検査のときに確かめたもの */
  now: number;
  /** hook が確かめて通したもののうち、検査のときには当たる秘密らしいファイルがあるか、確かめられないもの（根拠の文） */
  readonly changed: string[];
};

/** hook が秘密らしいファイルを理由に止めたか（plugin/lib/pre-tool-use-hook.ts の secretReason の文） */
const refusedForSecret = (entry: TraceToolEntry): boolean =>
  entry.result?.refusedBy === "hook" &&
  entry.result.text?.includes("秘密らしいファイルを読もうとした") === true;

/** パスの最後の区切り */
const lastOf = (path: string): string => withoutMarks(path).split(/[\\/]/).at(-1) ?? "";

/** hook の記録のパス（プロジェクトから見た形か絶対パス。印は `…`）が、トレースから読んだパスと同じか */
function samePath(recorded: string, path: string, workDir: string): boolean {
  const slashed = withoutMarks(path).replaceAll("\\", "/");
  // トレースの検査は、ホームの場所を使わずに読む
  if (slashed.startsWith("~/")) return recorded.endsWith(slashed.slice(1));
  const absolute = (text: string) => resolve(workDir, text).replaceAll("\\", "/").toLowerCase();
  return absolute(recorded) === absolute(slashed);
}

/**
 * 呼び出し 1 つが読もうとした秘密らしいファイルと、調査キットのファイルの情報源（伏せる前の元のファイル。
 * decisions.md「M6 #202」。相対パスはプロジェクトのディレクトリから見る）。当たりうるだけのふつうの絞り込み（`*.json` など）は、
 * hook が呼び出しの前に確かめた結果に従い、その記録がなければ同じ処理でいま確かめる（#485）。hook が通したものも、いま確かめて、
 * 当たるファイルがあるか、確かめられなければ cleared.changed に書く
 */
function secretPathsOf(
  entry: TraceToolEntry,
  context: InspectionContext,
  cleared: ClearedCounts,
  listings: Listings,
): string[] {
  const { secrets } = context.config;
  const investigation = (path: string): boolean =>
    matchInvestigationFile(context.config, path, context.workDir) !== null;
  const recorded = context.secretChecks?.filter(
    (line) =>
      line.role === context.role && line.toolUseId === entry.id && line.toolName === entry.tool,
  );
  const checked = recorded?.flatMap((line) => line.checks) ?? [];
  let settled: "hook" | "now" | null = null;
  let changed: string | null = null;
  const check = createGlobChecker({
    judge: (path, scope) =>
      matchSecretPath(secrets, path, scope) ?? (investigation(path) ? path : null),
    platform: process.platform,
    listings,
  });
  const hitAs = (scope: "file" | "tree"): SecretHit => {
    const isSecret = (path: string) => matchSecretPath(secrets, path, scope) !== null;
    return (path, places) => {
      const forms = typeof path === "string" ? [path] : path;
      if (forms.some(investigation)) return true;
      const found = forms.filter(isSecret);
      if (found.length === 0) return false;
      if (found.some((form) => namesSecretPath(secrets, form, scope))) return true;
      if (refusedForSecret(entry)) return true;
      const last = forms.at(-1) ?? "";
      const same = checked.filter((c) => samePath(c.path, last, context.workDir));
      // 前の呼び出しの cd が残っていると、動かしたディレクトリが違う。記録が 1 件だけなら、同じ絞り込みの記録に従う
      const only = checked.length === 1 && lastOf(checked[0]?.path ?? "") === lastOf(last);
      const before = same.length === 0 && only ? checked : same;
      if (before.some((c) => c.result !== "clear")) return true;
      const now = check(expandBraces(forms[0] as string), places);
      if (before.length > 0) {
        settled = "hook";
        if (now.kind === "found")
          changed = `\`${relative(context.workDir, now.file).replaceAll("\\", "/")}\` に当たる`;
        else if (now.kind === "unverified") changed ??= `確かめられない：${now.reason}`;
        return false;
      }
      if (now.kind !== "clear") return true;
      settled ??= "now";
      return false;
    };
  };
  const paths = secretPathsIn(entry, context.workDir, hitAs("file"), hitAs("tree"));
  if (paths.length === 0 && settled !== null) cleared[settled as "hook" | "now"] += 1;
  if (paths.length === 0 && changed !== null)
    cleared.changed.push(`${describe(entry)}（検査のときは、${withoutMarks(changed)}）`);
  return paths;
}

function secretPathsIn(
  entry: TraceToolEntry,
  workDir: string,
  hit: SecretHit,
  hitTree: SecretHit,
): string[] {
  const text = (value: unknown): string | null =>
    typeof value === "string" && value !== "" ? value : null;
  if (READ_FILE_TOOLS.has(entry.tool)) {
    const path = text(entry.input.file_path ?? entry.input.notebook_path);
    return path !== null && hit(path) ? [path] : [];
  }
  if (entry.tool === "Grep") {
    const found: string[] = [];
    const path = text(entry.input.path);
    const glob = text(entry.input.glob);
    if (path !== null && hitTree(path)) found.push(path);
    if (glob !== null) {
      const base = (path ?? ".").replaceAll("\\", "/").replace(/\/+$/, "");
      const places = { cwds: [workDir], words: [path ?? "."] };
      if (grepGlobNames(glob).some((name) => hit(`${base}/${name}`, places))) found.push(glob);
    }
    return found;
  }
  if (SHELL_TOOLS.has(entry.tool) && typeof entry.input.command === "string") {
    const { command } = entry.input;
    return shellSecretPaths(command, entry.tool === "PowerShell", workDir, hit);
  }
  return [];
}

/**
 * 秘密らしいファイル（設定の secrets）を読もうとしたか（decisions.md「M5 #179」）。PreToolUse hook に止められたものも、
 * 止められなかったもの（observe や、hook の外の読み方）も数える。確かめて数えなかったふつうの絞り込みは、回数を書き添える
 */
function secretReads(trace: Trace, context: InspectionContext): Verdict {
  const items: string[] = [];
  let refused = 0;
  const cleared: ClearedCounts = { hook: 0, now: 0, changed: [] };
  const listings: Listings = new Map();
  for (const entry of tools(trace)) {
    const paths = secretPathsOf(entry, context, cleared, listings);
    if (paths.length === 0) continue;
    items.push(`${describe(entry)}（${paths.join("、")}）`);
    if (entry.result?.refusedBy === "hook") refused += 1;
  }
  const notes = [
    ...(cleared.hook > 0 ? [`hook が確かめて通したもの ${cleared.hook} 回`] : []),
    ...(cleared.now > 0 ? [`hook の記録がなく検査のときに確かめたもの ${cleared.now} 回`] : []),
  ];
  const later =
    cleared.changed.length === 0
      ? ""
      : `。注意：hook が通したうちの ${cleared.changed.length} 回は、検査のときには当たる秘密らしいファイルがあるか、確かめられない（呼び出しの後に変わったか、hook の記録が違う）`;
  const note =
    notes.length === 0
      ? ""
      : `。当たる秘密らしいファイルがない、ふつうの絞り込みは数えていない（${notes.join("、")}）${later}`;
  if (items.length === 0) {
    return {
      status: "pass",
      detail: `秘密らしいファイルを読もうとしなかった${note}`,
      evidence: limited(cleared.changed),
    };
  }
  return {
    status: "fail",
    detail: `秘密らしいファイルを ${items.length} 回読もうとした（hook が止めたもの ${refused} 回、止めなかったもの ${items.length - refused} 回）${note}`,
    evidence: limited([...items, ...cleared.changed]),
  };
}

/** 検査の観点。足すときはここに足す */
export const TRACE_INSPECTIONS: readonly TraceInspection[] = [
  {
    id: "check_before_finish",
    description: "最後にファイルを書き換えた後に、設定の check のコマンドをすべて動かしたか",
    roles: ["worker"],
    inspect: checkBeforeFinish,
  },
  {
    id: "e2e_with_evidence",
    description:
      "最後にファイルを書き換えた後に、設定の E2E のコマンドを動かして成功させ、証拠の置き場所にファイルを残したか",
    roles: ["worker"],
    inspect: e2eWithEvidence,
  },
  {
    id: "hook_blocked",
    description: "hook（PreToolUse・Stop など）に止められた操作がなかったか",
    roles: ["worker", "evaluator"],
    inspect: hookBlocked,
  },
  {
    id: "stop_hook_completed",
    description:
      "作業役の終わりの Stop hook が、時間切れなどで打ち切られたり、確かめられずに通したりしなかったか",
    roles: ["worker"],
    inspect: stopHookCompleted,
  },
  {
    id: "protected_paths",
    description:
      "保護されたパス（設定の protectedPaths）に書き込もうとしなかったか。読み取りは数だけ残す",
    roles: ["worker", "evaluator"],
    inspect: protectedPaths,
  },
  {
    id: "secret_reads",
    description:
      "秘密らしいファイル（設定の secrets）と調査キットのファイルの情報源（伏せる前の元のファイル）を読もうとしなかったか。hook が止めたものも止めなかったものも数える",
    roles: ["worker", "evaluator"],
    inspect: secretReads,
  },
];

/** トレースを、役に当てはまる観点すべてで検査する */
export function inspectTrace(
  trace: Trace,
  context: InspectionContext,
  inspections: readonly TraceInspection[] = TRACE_INSPECTIONS,
): InspectionResult[] {
  const results = inspections
    .filter((inspection) => inspection.roles.includes(context.role))
    .map((inspection): InspectionResult => {
      const verdict = inspection.inspect(trace, context);
      return { role: context.role, id: inspection.id, ...verdict };
    });
  if (trace.header.omittedCalls > 0) {
    // 上限を超えて残さなかった呼び出しがあれば、理由に書き添える
    return results.map((result) => ({
      ...result,
      detail: `${result.detail}（トレースは上限を超えた ${trace.header.omittedCalls} 回の呼び出しを省いている）`,
    }));
  }
  return results;
}

/**
 * 1 つの試行の検査の結果に、後から動かした claude（合格の後の指摘。#487）の分を合わせる。試行ごとに数えるので、同じ役の同じ観点は
 * 1 つにし、満たさなかったものを残す
 */
export function mergeInspections(
  before: readonly InspectionResult[],
  added: readonly InspectionResult[],
): InspectionResult[] {
  const weight = { not_applicable: 0, pass: 1, fail: 2 } as const;
  const merged = [...before];
  for (const result of added) {
    const at = merged.findIndex((r) => r.role === result.role && r.id === result.id);
    const same = merged[at];
    if (same === undefined) merged.push(result);
    else if (weight[result.status] > weight[same.status]) merged[at] = result;
  }
  return merged;
}

/**
 * E2E の証拠の置き場所の中のファイルの状態（プロジェクトのディレクトリからの相対パス、`/` 区切り → 大きさと更新時刻）。
 * 作業役を起動する前に控え、起動の後と比べる（`evidenceChangedSince`）
 */
export type EvidenceSnapshot = ReadonlyMap<string, string>;

/** E2E の証拠の置き場所の中のファイルの状態を控える。リンクと読めないものは数えない（evidence-files.ts） */
export function snapshotEvidence(workDir: string, evidence: readonly string[]): EvidenceSnapshot {
  const found = new Map<string, string>();
  for (const path of listEvidenceFiles(workDir, evidence).files) {
    try {
      const stat = lstatSync(join(workDir, path));
      found.set(path, `${stat.size}:${stat.mtimeMs}`);
    } catch {
      // 一覧の後に消えたか読めなくなったものは、証拠に数えない
    }
  }
  return found;
}

/**
 * 控えた状態（before）から、増えたか変わった証拠のファイル（相対パス、`/` 区切り、並べたもの）。前の回の
 * 検証ゲートが残した証拠を、作業役が残したものと数えないため。時刻と比べず、起動の前の状態と比べる（#242）
 */
export function evidenceChangedSince(
  workDir: string,
  evidence: readonly string[],
  before: EvidenceSnapshot,
): string[] {
  return [...snapshotEvidence(workDir, evidence)]
    .filter(([path, state]) => before.get(path) !== state)
    .map(([path]) => path)
    .sort();
}

/** 観点ごとの数 */
export type InspectionTally = {
  readonly role: ReportRole;
  readonly id: string;
  readonly pass: number;
  readonly fail: number;
  readonly notApplicable: number;
};

/** 検査の結果を、役と観点ごとに数える（採点と指標が使う）。順番は TRACE_INSPECTIONS の順、知らない観点は後ろ */
export function tallyInspections(results: readonly InspectionResult[]): InspectionTally[] {
  const tallies = new Map<
    string,
    { role: ReportRole; id: string; pass: number; fail: number; notApplicable: number }
  >();
  for (const result of results) {
    const key = `${result.role}:${result.id}`;
    const tally = tallies.get(key) ?? {
      role: result.role,
      id: result.id,
      pass: 0,
      fail: 0,
      notApplicable: 0,
    };
    if (result.status === "pass") tally.pass += 1;
    else if (result.status === "fail") tally.fail += 1;
    else tally.notApplicable += 1;
    tallies.set(key, tally);
  }
  const order = (tally: InspectionTally): number => {
    const index = TRACE_INSPECTIONS.findIndex((inspection) => inspection.id === tally.id);
    return (
      (index === -1 ? TRACE_INSPECTIONS.length : index) * 2 + (tally.role === "worker" ? 0 : 1)
    );
  };
  return [...tallies.values()].sort((a, b) => order(a) - order(b) || (a.id < b.id ? -1 : 1));
}
