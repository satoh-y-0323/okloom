// Stop hook の判定処理。作業役が終わろうとしたときに、チェックが通っているか・未コミットの変更がないかを確かめ、
// 満たしていなければ理由を返して作業を続けさせる。止めるのは同じセッションで上限回までで、超えたら通して記録する。
//
// 設定の modes.stopHook（decisions.md「M2 #59」）が off なら何もしない。observe なら確かめるが止めず、
// 止めていたはずの理由を記録に残す（decision "observe"）。設定を読めないときは、モードに関係なく通して記録する。
//
// 差分テスト（okloom baseline）が記録と違う入力があるだけで落ちたときは、評価役が enforce なら止めない。
// 違いが Issue の求めるものかは評価役が判定する（decisions.md「M3 #103」）。
//
// E2E の証拠の置き場所（e2e.evidence）の中の git の管理外のファイルは、未コミットの変更に数えない。
// 作業役が手元で E2E を動かすと残るが、検証ゲートが消してから E2E を動かす（decisions.md「M3 #105」）。
//
// 作業役がベースから何もコミットしておらず、未コミットの変更もないときは、check を動かさずに通す。
// 落ちてもベースのままの状態（依存が入っていない worktree など）で、作業役には直すものがない。
// 何も変えなかった実行は、ランナーが検証の前に人に回す（decisions.md「M4 #86」「M4 #135」）。
//
// setup はここでは動かさない。依存は、ランナーが作業役を起動する前に worktree で setup を動かして入れる
// （decisions.md「M4 #152」）。
//
// コマンドの出力は、UTF-8 として読めない行を OS とロケールの既定の文字コードで読み直す（Windows は ANSI
// コードページ、Linux・macOS はロケールの環境変数から決める。output-encoding.ts）。日本語の Windows の cmd.exe の
// エラー（cp932）などが、止める理由と記録で文字化けしないようにする。
//
// PoC の試作（`okloom poc`。環境変数 POC_ENV。decisions.md「#344」）では、check を動かさず（PoC では型・lint・テストを
// 動かさない）、スモークテストの証拠の置き場所（POC_EVIDENCE_DIR）を未コミットに数えない。新規アプリの PoC で設定が
// ないときも、未コミットの確かめだけはする。新規アプリの骨組み（`okloom init --scaffold --run`。環境変数 SCAFFOLD_ENV。
// decisions.md「#346」）も、ベースのコミットに設定がないので、未コミットの確かめだけをする（check はゲートが動かす）。
//
// 作業役の見分け方（環境変数）と記録の置き場所は hook-common.ts を参照。

import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  baselineReportChanges,
  isBaselineCommand,
  isEvidencePath,
  type OkloomConfig,
  POC_ENV,
  POC_EVIDENCE_DIR,
  projectCommandEnv,
  readConfigAtRef,
  SCAFFOLD_ENV,
} from "./config.ts";
import {
  appendRecord,
  type Env,
  git,
  isRecord,
  isSafeId,
  messageOf,
  stateDirOf,
  workerEnvOf,
} from "./hook-common.ts";
import { createOutputDecoder, systemFallbackEncoding } from "./output-encoding.ts";

export { stateDirOf };

/** 同じセッションで止める回数の上限。これを超えたら通す（詰まり防止）。 */
export const DEFAULT_MAX_BLOCKS = 2;

/** 理由に載せる、コマンドの出力の末尾の長さ（文字数）。 */
const OUTPUT_TAIL = 4000;

/** 理由に載せる、未コミットのファイルの数。 */
const STATUS_LINES = 30;

/** Claude Code に返す JSON。空なら何も出力しない（そのまま終わらせる）。 */
export type StopHookOutput =
  | Record<string, never>
  | { readonly decision: "block"; readonly reason: string }
  | { readonly systemMessage: string };

export type StopHookEvent = {
  readonly time: string;
  readonly runId: string;
  readonly sessionId: string;
  /**
   * block：止めた。pass：条件を満たしたので通した。over_limit：満たしていないが上限を超えたので通した。
   * error：判定できずに通した。observe：満たしていないが、設定のモードが observe なので止めずに通した。
   */
  readonly decision: "block" | "pass" | "over_limit" | "error" | "observe";
  /** このセッションで止めた回数（この判定のあと）。 */
  readonly blocks: number;
  readonly maxBlocks: number;
  readonly problems: readonly string[];
};

type StopHookInput = { readonly sessionId: string; readonly cwd: string };

function parseInput(input: unknown): StopHookInput {
  if (!isRecord(input)) throw new Error("hook の入力が JSON のオブジェクトではありません");
  const { session_id: sessionId, cwd } = input;
  if (typeof sessionId !== "string" || !isSafeId(sessionId)) {
    throw new Error(`hook の入力の session_id が不正です: ${JSON.stringify(sessionId)}`);
  }
  if (typeof cwd !== "string" || cwd === "") {
    throw new Error(`hook の入力の cwd が不正です: ${JSON.stringify(cwd)}`);
  }
  return { sessionId, cwd };
}

function tail(text: string): string {
  const trimmed = text.trimEnd();
  return trimmed.length <= OUTPUT_TAIL ? trimmed : `…（前略）\n${trimmed.slice(-OUTPUT_TAIL)}`;
}

/** 設定をベースのコミットから読む。 */
function loadConfig(cwd: string, env: Env): OkloomConfig {
  const baseCommit = env.OKLOOM_BASE_COMMIT ?? "";
  if (baseCommit === "") throw new Error("環境変数 OKLOOM_BASE_COMMIT がありません");
  return readConfigAtRef({
    repoDir: cwd,
    ref: baseCommit,
    projectDir: env.OKLOOM_PROJECT_DIR || ".",
  });
}

/** `git status --porcelain=v1 -z` の出力を、1 件 1 行（名前を変えたものは「元 -> 先」）にする。 */
function statusLines(output: string): string[] {
  const entries = output.split("\0");
  const lines: string[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i] ?? "";
    if (entry === "") continue;
    // 名前の変更とコピーは、次の項目に元のパスが続く
    if (entry[0] === "R" || entry[0] === "C") {
      lines.push(`${entry.slice(0, 3)}${entries[i + 1] ?? ""} -> ${entry.slice(3)}`);
      i += 1;
    } else {
      lines.push(entry);
    }
  }
  return lines;
}

/** 作業役に直させることを並べる。空なら終わってよい。 */
function findProblems(
  cwd: string,
  env: Env,
  config: OkloomConfig | null,
  outputEncoding: string | null,
): string[] {
  const projectDir = env.OKLOOM_PROJECT_DIR || ".";
  const repoRoot = git(cwd, ["rev-parse", "--show-toplevel"]).trim();
  const poc = (env[POC_ENV] ?? "") !== "";
  const pocEvidence = `${projectDir === "." ? "" : `${projectDir}/`}${POC_EVIDENCE_DIR}`;
  const isEvidence = (path: string): boolean =>
    (config !== null && isEvidencePath(config, projectDir, path)) ||
    (poc && path.startsWith(pocEvidence));

  const problems: string[] = [];
  const status = statusLines(
    git(repoRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]),
  ).filter((line) => !(line.startsWith("?? ") && isEvidence(line.slice(3))));
  if (status.length > 0) {
    const shown = status.slice(0, STATUS_LINES).join("\n");
    const more = status.length > STATUS_LINES ? `\n…ほか ${status.length - STATUS_LINES} 件` : "";
    problems.push(
      `コミットしていない変更があります（git status --porcelain）。必要な変更はコミットし、不要なものは消してください:\n${shown}${more}`,
    );
  } else if (commitsSinceBase(repoRoot, env) === 0) {
    // 何も変えていない。check が落ちてもベースのまま（環境のせいなど）で、作業役には直すものがない
    return problems;
  }
  // PoC の試作では型・lint・テストを動かさない（decisions.md「#344」）
  if (poc || config === null) return problems;

  const projectRoot = join(repoRoot, projectDir);
  const reportDir = mkdtempSync(join(tmpdir(), "okloom-stop-"));
  try {
    for (const [index, command] of config.check.commands.entries()) {
      const report = join(reportDir, `${index + 1}.json`);
      const result = spawnSync(command, {
        cwd: projectRoot,
        // ランナーの内部の変数（作業役を見分ける OKLOOM_ の変数など）を見せない。差分テストにだけ報告の置き場所を渡す（#337）
        env: projectCommandEnv(process.env, command, report),
        shell: true,
        maxBuffer: 64 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      });
      if (result.status === 0) continue;
      if (
        result.status === 1 &&
        config.modes.evaluator === "enforce" &&
        isBaselineCommand(command) &&
        onlyBaselineChanges(report)
      ) {
        continue;
      }
      problems.push(checkProblem(command, projectDir, result, outputEncoding));
      break;
    }
  } finally {
    rmSync(reportDir, { recursive: true, force: true });
  }
  return problems;
}

/** ベースのコミットから HEAD までのコミットの数（ランナーが「何も変えなかった」と見るのと同じ数え方。M4 #86） */
function commitsSinceBase(repoRoot: string, env: Env): number {
  const baseCommit = env.OKLOOM_BASE_COMMIT ?? "";
  return Number(git(repoRoot, ["rev-list", "--count", `${baseCommit}..HEAD`]).trim());
}

/** コマンドの出力のバイト列を文字列にする（output-encoding.ts） */
function decodeOutput(bytes: Buffer | null | undefined, outputEncoding: string | null): string {
  if (bytes === null || bytes === undefined) return "";
  const decoder = createOutputDecoder(outputEncoding);
  return decoder.write(bytes) + decoder.end();
}

/** `okloom baseline` の報告が、記録と違う入力があるだけ（動かせない入力がない）か */
function onlyBaselineChanges(report: string): boolean {
  try {
    return baselineReportChanges(JSON.parse(readFileSync(report, "utf8"))) !== null;
  } catch {
    return false;
  }
}

/** 落ちたチェックを、作業役に渡す文にする。 */
function checkProblem(
  command: string,
  projectDir: string,
  result: SpawnSyncReturns<Buffer>,
  outputEncoding: string | null,
): string {
  const how =
    result.error !== undefined
      ? `起動できませんでした: ${result.error.message}`
      : result.signal !== null
        ? `シグナル ${result.signal} で止まりました`
        : `終了コード ${result.status}`;
  const output = tail(
    `${decodeOutput(result.stdout, outputEncoding)}${decodeOutput(result.stderr, outputEncoding)}`,
  );
  return `チェックが通っていません: \`${command}\`（${projectDir} で実行、${how}）\n${output}`;
}

type State = { version: 1; sessions: Record<string, { blocks: number }> };

function readState(file: string): State {
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (isRecord(value) && value.version === 1 && isRecord(value.sessions)) {
      return value as State;
    }
  } catch {
    // まだない、または読めない。最初から数える。
  }
  return { version: 1, sessions: {} };
}

export type RunStopHookOptions = {
  readonly env: Env;
  readonly maxBlocks?: number;
  readonly now?: () => Date;
  /**
   * コマンドの出力のうち UTF-8 として読めない行を読み直す文字コード。省略時は、Windows なら ANSI コードページ
   * （日本語の Windows なら `shift_jis`）、Linux・macOS ならロケールの文字コード（UTF-8 なら null。output-encoding.ts）
   */
  readonly outputEncoding?: string | null;
};

/** Stop hook の入力（JSON.parse 済み）を受け取り、Claude Code に返す JSON を決める。 */
export function runStopHook(input: unknown, options: RunStopHookOptions): StopHookOutput {
  if ((options.env.OKLOOM_RUN_ID ?? "") === "") return {};
  const maxBlocks = options.maxBlocks ?? DEFAULT_MAX_BLOCKS;
  const now = options.now ?? (() => new Date());

  let runId: string;
  let parsed: StopHookInput;
  let stateDir: string;
  try {
    const worker = workerEnvOf(options.env);
    runId = worker?.runId ?? "";
    parsed = parseInput(input);
    stateDir = stateDirOf(
      parsed.cwd,
      runId,
      worker?.evalId ?? null,
      worker?.securityId ?? null,
      worker?.pocId ?? null,
      worker?.scaffold ?? false,
    );
    mkdirSync(stateDir, { recursive: true });
  } catch (error) {
    // 記録する場所もわからない。止めずに、理由を利用者に見せる。
    return { systemMessage: `Okloom の Stop hook が動けませんでした: ${messageOf(error)}` };
  }

  const stateFile = join(stateDir, "stop-hook.json");
  const state = readState(stateFile);
  const blocksBefore = state.sessions[parsed.sessionId]?.blocks ?? 0;
  const record = (event: Omit<StopHookEvent, "time" | "runId" | "sessionId" | "maxBlocks">) => {
    const line: StopHookEvent = {
      time: now().toISOString(),
      runId,
      sessionId: parsed.sessionId,
      maxBlocks,
      ...event,
    };
    appendRecord(stateDir, "stop-hook.jsonl", line);
  };

  let problems: string[];
  let mode: OkloomConfig["modes"]["stopHook"];
  try {
    // PoC の試作（新規アプリ）では設定がないことがある。そのときも未コミットの確かめはする（decisions.md「#344」）
    let config: OkloomConfig | null;
    try {
      config = loadConfig(parsed.cwd, options.env);
    } catch (error) {
      // 新規アプリの骨組み（decisions.md「#346」）も、ベースのコミットにはまだ設定がない
      if ((options.env[POC_ENV] ?? "") === "" && (options.env[SCAFFOLD_ENV] ?? "") === "") {
        throw error;
      }
      config = null;
    }
    mode = config === null ? "enforce" : config.modes.stopHook;
    if (mode === "off") return {};
    const outputEncoding =
      options.outputEncoding === undefined ? systemFallbackEncoding() : options.outputEncoding;
    problems = findProblems(parsed.cwd, options.env, config, outputEncoding);
  } catch (error) {
    // 設定が読めないなど、作業役には直せない。止めても詰まるだけなので通し、記録する。
    const message = messageOf(error);
    record({ decision: "error", blocks: blocksBefore, problems: [message] });
    return { systemMessage: `Okloom の Stop hook が判定できずに通しました: ${message}` };
  }

  if (problems.length === 0) {
    record({ decision: "pass", blocks: blocksBefore, problems });
    return {};
  }
  if (mode === "observe") {
    record({ decision: "observe", blocks: blocksBefore, problems });
    return {};
  }
  if (blocksBefore >= maxBlocks) {
    record({ decision: "over_limit", blocks: blocksBefore, problems });
    return {
      systemMessage: `Okloom の Stop hook：条件を満たしていませんが、このセッションで ${blocksBefore} 回止めたので通しました（上限 ${maxBlocks} 回）。理由は ${join(stateDir, "stop-hook.jsonl")} に記録しました。`,
    };
  }

  const blocks = blocksBefore + 1;
  state.sessions[parsed.sessionId] = { blocks };
  writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);
  record({ decision: "block", blocks, problems });
  return {
    decision: "block",
    reason: [
      `Okloom：まだ終われません（このセッションで ${blocks} 回目。${maxBlocks} 回を超えると止めずに通し、記録に残します）。次を直してから終えてください。`,
      ...problems.map((problem, index) => `${index + 1}. ${problem}`),
    ].join("\n\n"),
  };
}
