// Stop hook の判定処理。作業役が終わろうとしたときに、チェックが通っているか・未コミットの変更がないかを確かめ、
// 満たしていなければ理由を返して作業を続けさせる。止めるのは同じセッションで上限回までで、超えたら通して記録する。
//
// Okloom のランナーが作業役を起動するときに渡す環境変数で動く。OKLOOM_RUN_ID がないとき（利用者がふだん
// Claude Code を使うとき）は何もしない。
// - OKLOOM_RUN_ID：実行の ID。回数と記録の置き場所に使う
// - OKLOOM_BASE_COMMIT：ベースのコミット ID。設定はここから読む（作業中のファイルは読まない）
// - OKLOOM_PROJECT_DIR：リポジトリのルートから見たプロジェクトのディレクトリ（既定は `.`）

import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readConfigAtRef } from "./config.ts";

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
  /** block：止めた。pass：条件を満たしたので通した。over_limit：満たしていないが上限を超えたので通した。error：判定できずに通した。 */
  readonly decision: "block" | "pass" | "over_limit" | "error";
  /** このセッションで止めた回数（この判定のあと）。 */
  readonly blocks: number;
  readonly maxBlocks: number;
  readonly problems: readonly string[];
};

type StopHookInput = { readonly sessionId: string; readonly cwd: string };

type Env = Readonly<Record<string, string | undefined>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** パスの 1 区切りとして使える ID か。 */
function isSafeId(value: string): boolean {
  return /^[A-Za-z0-9._-]{1,200}$/.test(value) && value !== "." && value !== "..";
}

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

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/**
 * 回数と記録の置き場所。git の共通ディレクトリ（worktree をまたいで 1 つ）の下に置く。
 * 作業役の worktree の外で、git の管理にも入らず、作業役のコミットに混ざらない。ランナーはリポジトリから見つけられる。
 */
export function stateDirOf(cwd: string, runId: string): string {
  const commonDir = git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim();
  return join(commonDir, "okloom", "runs", runId);
}

function tail(text: string): string {
  const trimmed = text.trimEnd();
  return trimmed.length <= OUTPUT_TAIL ? trimmed : `…（前略）\n${trimmed.slice(-OUTPUT_TAIL)}`;
}

/** 作業役に直させることを並べる。空なら終わってよい。 */
function findProblems(cwd: string, env: Env): string[] {
  const baseCommit = env.OKLOOM_BASE_COMMIT ?? "";
  if (baseCommit === "") throw new Error("環境変数 OKLOOM_BASE_COMMIT がありません");
  const projectDir = env.OKLOOM_PROJECT_DIR || ".";
  const repoRoot = git(cwd, ["rev-parse", "--show-toplevel"]).trim();
  const config = readConfigAtRef({ repoDir: cwd, ref: baseCommit, projectDir });

  const problems: string[] = [];
  const status = git(repoRoot, ["status", "--porcelain=v1", "--untracked-files=all"])
    .split("\n")
    .filter((line) => line !== "");
  if (status.length > 0) {
    const shown = status.slice(0, STATUS_LINES).join("\n");
    const more = status.length > STATUS_LINES ? `\n…ほか ${status.length - STATUS_LINES} 件` : "";
    problems.push(
      `コミットしていない変更があります（git status --porcelain）。必要な変更はコミットし、不要なものは消してください:\n${shown}${more}`,
    );
  }

  const projectRoot = join(repoRoot, projectDir);
  for (const command of config.check.commands) {
    const result = spawnSync(command, {
      cwd: projectRoot,
      shell: true,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (result.status === 0) continue;
    const how =
      result.error !== undefined
        ? `起動できませんでした: ${result.error.message}`
        : result.signal !== null
          ? `シグナル ${result.signal} で止まりました`
          : `終了コード ${result.status}`;
    const output = tail(`${result.stdout ?? ""}${result.stderr ?? ""}`);
    problems.push(
      `チェックが通っていません: \`${command}\`（${projectDir} で実行、${how}）\n${output}`,
    );
    break;
  }
  return problems;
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
};

/** Stop hook の入力（JSON.parse 済み）を受け取り、Claude Code に返す JSON を決める。 */
export function runStopHook(input: unknown, options: RunStopHookOptions): StopHookOutput {
  const runId = options.env.OKLOOM_RUN_ID ?? "";
  if (runId === "") return {};
  const maxBlocks = options.maxBlocks ?? DEFAULT_MAX_BLOCKS;
  const now = options.now ?? (() => new Date());

  let parsed: StopHookInput;
  let stateDir: string;
  try {
    if (!isSafeId(runId)) throw new Error(`環境変数 OKLOOM_RUN_ID が不正です: ${runId}`);
    parsed = parseInput(input);
    stateDir = stateDirOf(parsed.cwd, runId);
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
    appendFileSync(join(stateDir, "stop-hook.jsonl"), `${JSON.stringify(line)}\n`);
  };

  let problems: string[];
  try {
    problems = findProblems(parsed.cwd, options.env);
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

function messageOf(error: unknown): string {
  if (isRecord(error) && typeof error.stderr === "string" && error.stderr.trim() !== "") {
    return error.stderr.trim();
  }
  return error instanceof Error ? error.message : String(error);
}
