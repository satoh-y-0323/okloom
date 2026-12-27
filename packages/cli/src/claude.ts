/**
 * 利用者の Claude Code を `claude -p --output-format stream-json --verbose --include-hook-events` で起動し、
 * 結果を型付きで受け取る。作業役（#22）と評価役（#24）の起動はすべてここを通る。
 *
 * - 出力は 1 行ずつ読む。最後の結果（`type: "result"` の行）を結果とし、ほかの行（ツールの呼び出しと結果・
 *   hook の判定）は `traceFile` を指定したときだけトレース（trace.ts）に要約して残す。生の出力は持ち続けない
 *   （decisions.md「M4 #117」）
 *
 * - プロンプトは標準入力で渡す。コマンドラインの長さの上限（Windows は約 32K 文字）と、引数の
 *   クォートの違いを避けるため
 * - 起動の前に `claude --version` を呼び、見つからないときはここで止める。版は実行記録に残す
 * - 起動するコマンドは、`command` の指定、環境変数 OKLOOM_CLAUDE、`claude` の順に決める。
 *   `.js`・`.ts` などで終わるパスは、いま動いている Node.js で起動する（テスト用の偽の claude）
 * - 環境変数 OKLOOM_PLUGIN_DIR があれば（`pluginDirs` の指定がないとき）、その起動だけ `--plugin-dir` で
 *   そのプラグインを読ませる。入っている同じ名前のプラグイン（okloom）の代わりに使われる。観察モード
 *   （compare.ts）が、指定したコミットから作った固定の場所のプラグインで採点するのに使う（decisions.md「M4 #119」）
 * - どの起動も claude.ai のコネクタを読み込まない（CONNECTORS_OFF_ARGS と CONNECTORS_OFF_ENV。decisions.md「#425」）
 */

import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { boundChild } from "./bounded-child.ts";
import { withoutCloudCredentials } from "./cloud-env.ts";
import { type Effort, HOOK_RECORDS_DIR, HOOK_RECORDS_ENV, readTokenRedactor } from "./config.ts";
import {
  type JobKeeper,
  type LeftoverSweep,
  startJobKeeper,
  sweepLeftoverProcesses,
} from "./leftover-processes.ts";
import { outdatedPluginReason } from "./plugin-interface.ts";
import { mkdirPrivate } from "./private-dir.ts";
import { createOutputRedactor, redactBeforeCut, withoutPartialLine } from "./redact.ts";
import { writeJsonRecord, writeRecord } from "./safe-write.ts";
import { type CommandWrapper, quoteArgv, transcriptSaved, type WrappedCommand } from "./sandbox.ts";
import { formatTrace, type Trace, TraceCollector } from "./trace.ts";

export type ClaudeOptions = {
  /** claude を起動する作業ディレクトリ */
  readonly cwd: string;
  /** 標準入力で渡すプロンプト */
  readonly prompt: string;
  /** 時間の上限（ミリ秒）。超えたらプロセスごと止める */
  readonly timeoutMs: number;
  /** 確認なしで使わせるツール（`--allowedTools`）。例：["Read", "Bash(git diff *)"] */
  readonly allowedTools?: readonly string[];
  /** 使うエージェント定義（`--agent`）。プラグインのエージェントは "okloom:worker" のように書く */
  readonly agent?: string;
  /** 権限モード（`--permission-mode`） */
  readonly permissionMode?: "acceptEdits" | "auto" | "bypassPermissions" | "dontAsk" | "manual";
  /** 費用の上限（`--max-budget-usd`） */
  readonly maxBudgetUsd?: number;
  /** effort（`--effort`）。省略時は渡さず、claude の既定になる（docs/decisions.md「M5 #165」） */
  readonly effort?: Effort;
  /** モデル（`--model`）。省略時は渡さず、claude の既定になる */
  readonly model?: string;
  /**
   * 決まった文だけを渡す起動（login-refresh.ts）。ツール・MCP・プラグイン・スキル・hook・CLAUDE.md・利用者と
   * プロジェクトの設定を効かせず、会話も残さない。渡すと、tools・settingSources・strictMcpConfig・pluginDirs と環境変数
   * OKLOOM_PLUGIN_DIR は見ない
   */
  readonly sealed?: { readonly systemPrompt: string };
  /** 起動の直前に、サンドボックスの外でログインを更新したか。認証に失敗したときの案内を変える */
  readonly loginRefreshed?: boolean;
  /** 使える組み込みのツールを絞る（`--tools`）。エージェント定義の `tools` とは別に、起動の側で絞る */
  readonly tools?: readonly string[];
  /** 使わせない組み込みのツール（`--disallowedTools`）。例：セキュリティ事案の修正で ["WebFetch", "WebSearch"] */
  readonly disallowedTools?: readonly string[];
  /** 読み取りを許す追加のディレクトリ（`--add-dir`） */
  readonly addDirs?: readonly string[];
  /** 最後の応答の形（`--json-schema`）。結果は `ClaudeOutput.structuredOutput` に入る */
  readonly jsonSchema?: unknown;
  /** 読む設定の範囲（`--setting-sources`）。省略時はすべて */
  readonly settingSources?: readonly ("user" | "project" | "local")[];
  /** true なら、`--mcp-config` で渡したもの以外の MCP サーバーを読まない（`--strict-mcp-config`） */
  readonly strictMcpConfig?: boolean;
  /** この起動だけで読み込むプラグイン（`--plugin-dir`）。省略時は環境変数 OKLOOM_PLUGIN_DIR（あれば） */
  readonly pluginDirs?: readonly string[];
  /** 起動するコマンド。省略時は OKLOOM_CLAUDE、なければ "claude" */
  readonly command?: string;
  /** claude に渡す環境変数。省略時は process.env */
  readonly env?: NodeJS.ProcessEnv;
  /**
   * true なら、人が別名で置いた LLM の鍵（llm-keys.ts。#460）も渡す。テストを書いて動かす作業役だけに使う。評価役と、
   * 決まった仕事だけをする起動には渡さない
   */
  readonly testKeys?: boolean;
  /** 前の版の okloom のプラグインを読み込んだが、止めずに続けるときに、利用者に見せる文を受け取る（#460） */
  readonly onOutdatedPlugin?: (warning: string) => void;
  /** 実行記録を書くファイル。省略時は書かない */
  readonly recordFile?: string;
  /**
   * 記録に残す前に、claude が返した JSON を変える（評価役の気付いたことを、別の記録にだけ残すため。noticed.ts）。渡すと、
   * 失敗の理由と outputEnd に応答の文を写さず、種類・終了コードなどの決まった値だけにする。呼び出し側に返す output は変えない。
   * 省略時はそのまま残す
   */
  readonly recordOutput?: (raw: unknown) => unknown;
  /** トレース（trace.ts）を書くファイル。省略時はトレースを組み立てない */
  readonly traceFile?: string;
  /**
   * claude が終わった後に、ここ（worktree）の中で起動されたまま残ったプロセスを見つけて止める
   * （leftover-processes.ts。decisions.md「M5 #185」）。Windows では claude をジョブオブジェクトに入れて起動する。
   * 省略時は何もしない（利用者のプロジェクトで起動するときに、利用者のプロセスを止めないため）
   */
  readonly cleanupDir?: string;
  /**
   * claude の起動を包むサンドボックス（sandbox.ts。docs/decisions.md「#348」）。渡せば、起動のコマンドを srt で包んで
   * シェルで起動する。省略時は包まない
   */
  readonly sandbox?: CommandWrapper | null;
};

/** claude が返した結果。`is_error` が true でもここに入る（失敗の理由を読むため） */
export type ClaudeOutput = {
  /** "success"、"error_max_turns"、"error_during_execution"、"error_max_budget_usd" など */
  readonly subtype: string;
  readonly isError: boolean;
  /** 最後の応答。エラーで終わった回には無いことがあり、そのときは空文字 */
  readonly result: string;
  /** エラーで終わった回の理由（`errors`） */
  readonly errors: readonly string[];
  readonly sessionId: string;
  readonly costUsd: number;
  readonly numTurns: number;
  readonly durationMs: number;
  /** API のエラーの種類（"no_credential" など）。無ければ undefined */
  readonly apiError: string | undefined;
  readonly apiErrorStatus: number | undefined;
  /** `--json-schema` を渡したときの構造化された応答（`structured_output`）。無ければ undefined */
  readonly structuredOutput: unknown;
};

export type ClaudeFailureKind =
  /** claude のコマンドが見つからない */
  | "not_found"
  /** ログインしていない、または認証に失敗した */
  | "not_logged_in"
  /** 入っている okloom のプラグインが古く、サンドボックスの中で hook が働かない（plugin-interface.ts。#439） */
  | "plugin_outdated"
  /** 時間の上限を超えた */
  | "timeout"
  /** 結果の JSON を返さずに異常終了した */
  | "crashed"
  /** 終了コードは 0 だが、結果の JSON を読み取れない */
  | "invalid_output"
  /** claude が失敗を返した（ターン数や費用の上限、API のエラーなど） */
  | "error";

export type ClaudeRun =
  | {
      readonly ok: true;
      readonly output: ClaudeOutput;
      readonly exitCode: number;
      readonly record: RunRecord;
      /** traceFile を指定したときのトレース。指定しなければ null */
      readonly trace: Trace | null;
    }
  | {
      readonly ok: false;
      readonly kind: ClaudeFailureKind;
      /** 人が読む理由。そのまま Issue のコメントやログに出せる */
      readonly reason: string;
      /** claude が結果の JSON を返していれば、その中身 */
      readonly output: ClaudeOutput | undefined;
      readonly exitCode: number | null;
      readonly record: RunRecord;
      /** traceFile を指定したときのトレース。指定しなければ null。起動できなかったときは空 */
      readonly trace: Trace | null;
    };

/** 標準出力の行の見取り図。応答とツールの中身は残さず、種類・名前・長さだけにする */
export type OutputEnd = {
  /** 行の長さ（文字） */
  readonly chars: number;
  /** stream-json の行の type。JSON として読めなければ null */
  readonly type: string | null;
  readonly blocks: readonly {
    readonly type: string;
    readonly name: string | null;
    readonly chars: number;
  }[];
  /** claude 自身の知らせ（type が system の行）と、JSON ではない行の文。秘密を伏せて切ったもの。ほかは null */
  readonly text: string | null;
};

/** 実行記録。1 回の起動につき 1 つ。M2 で予算や監査に広げる前提の最小の形 */
export type RunRecord = {
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly cwd: string;
  /** 実際に起動したコマンドと引数（プロンプトは標準入力なので含まない） */
  readonly command: string;
  readonly args: readonly string[];
  /** `claude --version` の出力。見つからなかったときは null */
  readonly claudeVersion: string | null;
  readonly timeoutMs: number;
  readonly prompt: string;
  readonly exitCode: number | null;
  readonly signal: string | null;
  /** "ok" または失敗の種類 */
  readonly outcome: "ok" | ClaudeFailureKind;
  readonly reason: string | null;
  /** claude が返した JSON（読み取れたときだけ） */
  readonly output: unknown;
  /** 結果を返さずに終わったときの、標準出力の最後の行。結果を読めたか、何も出していなければ null */
  readonly outputEnd: OutputEnd | null;
  /** 標準エラー出力の末尾 */
  readonly stderrTail: string;
  /** claude が終わった後に止めた、残ったプロセス（`cleanupDir` を渡したときだけ。渡さなければ null） */
  readonly leftoverProcesses: LeftoverSweep | null;
  /**
   * claude の会話の記録が残ったか。サンドボックスの中で起動したときだけ確かめ、ほかは null。残らなくても作業には関わらない
   */
  readonly transcriptSaved: boolean | null;
};

const VERSION_TIMEOUT_MS = 30_000;
const STDERR_TAIL_CHARS = 4_000;
/** 結果を読めなかったときの理由に使う、標準出力の末尾 */
const STDOUT_TAIL_CHARS = 4_000;
/** 秘密を伏せる前に持っておく標準エラー出力の末尾 */
const STDERR_KEEP_CHARS = 1024 * 1024;
/** 標準出力の 1 行の長さの上限。超えた行は読まずに捨てる */
const LINE_MAX_CHARS = 100 * 1024 * 1024;
const SCRIPT_EXTENSIONS = /\.(?:[cm]?js|[cm]?ts)$/i;
/** この起動だけで読み込むプラグインのディレクトリを渡す環境変数（観察モード。decisions.md「M4 #119」） */
export const PLUGIN_DIR_ENV = "OKLOOM_PLUGIN_DIR";

/** `pluginDirs` の指定がなければ、環境変数 OKLOOM_PLUGIN_DIR のプラグインを読ませる */
export function withPluginDirFromEnv(options: ClaudeOptions): ClaudeOptions {
  if (options.pluginDirs !== undefined || options.sealed !== undefined) return options;
  const dir = (options.env ?? process.env)[PLUGIN_DIR_ENV];
  return dir ? { ...options, pluginDirs: [dir] } : options;
}

/**
 * 環境変数 OKLOOM_PLUGIN_DIR のプラグイン（あれば）に、この起動だけで読み込むプラグインを足す
 * （組織パックのスキル。docs/decisions.md「M7 #236」）。足すものがなければ undefined（withPluginDirFromEnv に任せる）
 */
export function pluginDirsWith(
  extra: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): readonly string[] | undefined {
  if (extra.length === 0) return undefined;
  const dir = env[PLUGIN_DIR_ENV];
  return [...(dir ? [dir] : []), ...extra];
}

type Invocation = { readonly file: string; readonly prefix: readonly string[] };

function resolveCommand(
  options: Pick<ClaudeOptions, "command" | "env">,
): { readonly command: string } & Invocation {
  const env = options.env ?? process.env;
  const command = options.command ?? (env.OKLOOM_CLAUDE || undefined) ?? "claude";
  if (SCRIPT_EXTENSIONS.test(command)) {
    return { command, file: process.execPath, prefix: [command] };
  }
  return { command, file: command, prefix: [] };
}

/** 何も効かせない起動の引数（ClaudeOptions の sealed）。`--tools` と `--setting-sources` の空文字は「なし」 */
export const SEALED_ARGS: readonly string[] = [
  "--safe-mode",
  "--tools",
  "",
  "--setting-sources",
  "",
  "--strict-mcp-config",
  "--disable-slash-commands",
  "--no-session-persistence",
];

/**
 * claude.ai のコネクタを読み込ませない引数。この設定は、どの設定の範囲の true も効き、ほかの設定と環境変数では
 * 戻せない（https://code.claude.com/docs/en/settings-reference 、取得日 2026-12-24）。`--settings` を渡すのはここだけ。
 * プロジェクトの `.mcp.json` の MCP サーバーには関係しない（decisions.md「#425」）
 */
export const CONNECTORS_OFF_ARGS: readonly string[] = [
  "--settings",
  JSON.stringify({ disableClaudeAiConnectors: true }),
];

/** 同じことをする環境変数。claude が中で起動する claude にも届く。利用者の環境の値より優先する */
export const CONNECTORS_OFF_ENV: Readonly<Record<string, string>> = {
  ENABLE_CLAUDEAI_MCP_SERVERS: "false",
};

/** claude に渡す引数を組み立てる。順番も含めて実行記録に残る */
export function buildArgs(options: ClaudeOptions): string[] {
  // stream-json は -p では --verbose が要る。hook の判定（hook_response）は --include-hook-events で出る
  const args = ["-p", "--output-format", "stream-json", "--verbose", "--include-hook-events"];
  args.push(...CONNECTORS_OFF_ARGS);
  if (options.agent !== undefined) {
    args.push("--agent", options.agent);
  }
  if (options.model !== undefined) {
    args.push("--model", options.model);
  }
  if (options.allowedTools !== undefined && options.allowedTools.length > 0) {
    args.push("--allowedTools", options.allowedTools.join(","));
  }
  if (options.permissionMode !== undefined) {
    args.push("--permission-mode", options.permissionMode);
  }
  if (options.maxBudgetUsd !== undefined) {
    args.push("--max-budget-usd", String(options.maxBudgetUsd));
  }
  if (options.effort !== undefined) {
    args.push("--effort", options.effort);
  }
  if (options.sealed !== undefined) {
    args.push(...SEALED_ARGS, "--system-prompt", options.sealed.systemPrompt);
    return args;
  }
  if (options.tools !== undefined) {
    args.push("--tools", options.tools.join(","));
  }
  if (options.disallowedTools !== undefined && options.disallowedTools.length > 0) {
    args.push("--disallowedTools", options.disallowedTools.join(","));
  }
  for (const dir of options.addDirs ?? []) {
    args.push("--add-dir", dir);
  }
  if (options.jsonSchema !== undefined) {
    args.push("--json-schema", JSON.stringify(options.jsonSchema));
  }
  if (options.settingSources !== undefined) {
    args.push("--setting-sources", options.settingSources.join(","));
  }
  if (options.strictMcpConfig === true) {
    args.push("--strict-mcp-config");
  }
  for (const dir of options.pluginDirs ?? []) {
    args.push("--plugin-dir", dir);
  }
  return args;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** claude の最後の結果（`type: "result"` の JSON 1 つ）を読む。形が違えば undefined */
export function parseOutput(stdout: string): { output: ClaudeOutput; raw: unknown } | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!isRecord(raw) || raw.type !== "result") {
    return undefined;
  }
  const {
    subtype,
    is_error,
    result,
    errors,
    session_id,
    total_cost_usd,
    num_turns,
    duration_ms,
    api_error,
    api_error_status,
    structured_output,
  } = raw;
  if (
    typeof subtype !== "string" ||
    typeof is_error !== "boolean" ||
    typeof session_id !== "string" ||
    typeof total_cost_usd !== "number" ||
    (result !== undefined && typeof result !== "string") ||
    (errors !== undefined && !(Array.isArray(errors) && errors.every((e) => typeof e === "string")))
  ) {
    return undefined;
  }
  return {
    raw,
    output: {
      subtype,
      isError: is_error,
      result: result ?? "",
      errors: errors ?? [],
      sessionId: session_id,
      costUsd: total_cost_usd,
      numTurns: typeof num_turns === "number" ? num_turns : 0,
      durationMs: typeof duration_ms === "number" ? duration_ms : 0,
      apiError: typeof api_error === "string" ? api_error : undefined,
      apiErrorStatus: typeof api_error_status === "number" ? api_error_status : undefined,
      structuredOutput: structured_output,
    },
  };
}

function isNotLoggedIn(output: ClaudeOutput): boolean {
  return (
    output.apiError === "no_credential" ||
    output.apiError === "authentication_failed" ||
    output.apiErrorStatus === 401
  );
}

function tail(text: string): string {
  return text.length > STDERR_TAIL_CHARS ? text.slice(-STDERR_TAIL_CHARS) : text;
}

function lastLine(text: string): string {
  const lines = text.trim().split(/\r?\n/);
  return lines.at(-1) ?? "";
}

const looksLikeJson = (line: string): boolean => line.trimStart().startsWith("{");

/** 種類や名前として決まった形の文字だけなら、そのまま返す。ほかは null（応答の文を、種類の欄から写さない） */
const codeOf = (value: unknown): string | null =>
  typeof value === "string" && /^[A-Za-z][\w.:-]{0,99}$/.test(value) ? value : null;

/** 最後の行の種類（type と subtype）。読めなければ「不明」 */
function lineKind(line: string): string {
  try {
    const event: unknown = JSON.parse(line);
    if (!isRecord(event)) return "不明";
    return [event.type, event.subtype].flatMap((value) => codeOf(value) ?? []).join("/") || "不明";
  } catch {
    return "不明";
  }
}

/** 結果の前に終わったときの最後の行を、中身を残さずに記録の形にする。hidden なら、JSON ではない行の文も残さない */
function outputEndOf(line: string, hidden: boolean): OutputEnd {
  const text = (): string => clipText(redactBeforeCut(line.trim()), STDOUT_TAIL_CHARS);
  if (!looksLikeJson(line)) {
    return { chars: line.length, type: null, blocks: [], text: hidden ? null : text() };
  }
  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch {
    event = null;
  }
  const type = isRecord(event) ? codeOf(event.type) : null;
  const message = isRecord(event) ? event.message : undefined;
  const content = isRecord(message) && Array.isArray(message.content) ? message.content : [];
  return {
    chars: line.length,
    type,
    blocks: content.filter(isRecord).map((block) => ({
      type: codeOf(block.type) ?? "",
      name: codeOf(block.name),
      chars: JSON.stringify(block).length,
    })),
    text: type === "system" ? text() : null,
  };
}

const clipText = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max)}…（以下省略）` : text;

/** `claude --version` を呼ぶ。見つからなければ null */
function readVersion(
  invocation: Invocation,
  options: ClaudeOptions,
): { version: string } | { error: string } {
  const result = spawnSync(invocation.file, [...invocation.prefix, "--version"], {
    cwd: options.cwd,
    env: withoutCloudCredentials(options.env ?? process.env, { forClaude: true }),
    encoding: "utf8",
    timeout: VERSION_TIMEOUT_MS,
    windowsHide: true,
  });
  if (result.error !== undefined) {
    return { error: result.error.message };
  }
  if (result.status !== 0) {
    return { error: `終了コード ${result.status}: ${lastLine(result.stderr)}` };
  }
  return { version: result.stdout.trim() };
}

/**
 * `claude auth status` の認証の種類（"claude.ai"・"api_key"・"oauth_token"・"third_party"・"none" など）。API には
 * 依頼しない。出力にはアカウントの情報も入るので、種類のほかは読まず、残さない。読めなければ null
 */
export function readAuthMethod(
  options: Pick<ClaudeOptions, "cwd" | "command" | "env">,
): string | null {
  const invocation = resolveCommand(options);
  const result = spawnSync(invocation.file, [...invocation.prefix, "auth", "status"], {
    cwd: options.cwd,
    env: withoutCloudCredentials(options.env ?? process.env, { forClaude: true }),
    encoding: "utf8",
    timeout: VERSION_TIMEOUT_MS,
    windowsHide: true,
  });
  try {
    const status: unknown = JSON.parse(result.stdout);
    return isRecord(status) && typeof status.authMethod === "string" ? status.authMethod : null;
  } catch {
    return null;
  }
}

/** 子プロセスとその子孫を止める。Windows は taskkill、それ以外はプロセスグループに送る。検証ゲート（gate.ts）も使う */
export function killTree(child: ChildProcess, signal: "SIGTERM" | "SIGKILL"): void {
  if (child.pid === undefined) {
    return;
  }
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    // すでに終わっている
  }
}

type Exit = {
  readonly exitCode: number | null;
  readonly signal: string | null;
  /** 最後の `type: "result"` の行。無ければ、結果の行が無かった */
  readonly resultLine: string | undefined;
  /** 標準出力の末尾（結果を読めなかったときの理由に使う） */
  readonly stdoutTail: string;
  /** 標準出力の、空でない最後の行。なければ空 */
  readonly lastOut: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  /** 起動の直後に止めた理由（plugin-interface.ts）。止めていなければ null */
  readonly refused: string | null;
  readonly spawnError: string | undefined;
};

/** 行が結果の行か。JSON として読み、type が "result" なら true */
function isResultLine(line: string): boolean {
  if (!line.includes('"result"')) return false;
  try {
    const value: unknown = JSON.parse(line);
    return isRecord(value) && value.type === "result";
  } catch {
    return false;
  }
}

function execute(
  invocation: Invocation,
  args: string[],
  options: ClaudeOptions,
  trace: TraceCollector | undefined,
  job: JobKeeper | null,
  wrapped: WrappedCommand | null,
): Promise<Exit & { readonly jobWarning: string | null }> {
  return new Promise((resolve) => {
    const argv = [...invocation.prefix, ...args];
    const sealed = withoutCloudCredentials(options.env ?? process.env, {
      forClaude: true,
      testKeys: options.testKeys === true,
    });
    // 別名から渡した値（読み取り専用のトークンと LLM の鍵）を、応答（作業役の要約・評価役の指摘）とエラーから伏せる（#418・#460）
    const redact = readTokenRedactor(sealed) ?? ((text: string) => text);
    // エラーの文は長さで切るので、その前に秘密の形も伏せる（#440）
    const redactOutput = createOutputRedactor(options.env ?? process.env, sealed);
    // サンドボックスで包むときは、srt が組んだ 1 行をシェルで起動する（sandbox.ts）
    const child = spawn(
      wrapped === null ? invocation.file : wrapped.command,
      wrapped === null ? argv : [],
      {
        cwd: options.cwd,
        shell: wrapped !== null,
        // クラウドの認証情報を渡さない。claude 自身がクラウドの Claude で動くなら、その分だけ残す（M7 #233）
        // テストの品質の段の道具の差し替え（OKLOOM_COMPLEXITY_COMMAND・OKLOOM_MUTATION_COMMAND。ランナーだけが読む）も
        // 渡さない（#347）
        env: (() => {
          const {
            OKLOOM_COMPLEXITY_COMMAND: _complexity,
            OKLOOM_MUTATION_COMMAND: _mutation,
            ...rest
          } = sealed;
          // hook は、これがあるときだけ記録を hooks/ に書く（#439）
          return { ...rest, ...CONNECTORS_OFF_ENV, [HOOK_RECORDS_ENV]: HOOK_RECORDS_DIR };
        })(),
        stdio: ["pipe", "pipe", "pipe"],
        // プロセスグループごと止めるため。Windows は taskkill /T で子孫を止める
        detached: process.platform !== "win32",
        windowsHide: true,
      },
    );
    let pending = "";
    /** 長すぎる行の残りを捨てている間 */
    let skipping = false;
    let stdoutTail = "";
    let stdoutCut = false;
    /** 空でない最後の行。長すぎて捨てた行は "{" だけ */
    let lastOut = "";
    let resultLine: string | undefined;
    let stderr = "";
    let jobWarning: string | null = null;
    let refused: string | null = null;
    let started = false;
    /** 起動の直後に止める合図。止め方は boundChild に任せる */
    const refusal = new AbortController();
    const takeLine = (raw: string): void => {
      const line = redact(raw);
      if (!started) {
        // 見るのは、最初の init の行だけ。書ける場所を絞らなければ、前の版の hook も記録を書けるので、知らせて続ける
        const stops = options.sandbox?.limitsWrites === true;
        const reason = outdatedPluginReason(raw, stops);
        started = reason !== undefined;
        if (typeof reason === "string" && stops) {
          refused = reason;
          refusal.abort();
        } else if (typeof reason === "string") options.onOutdatedPlugin?.(reason);
      }
      if (line.trim() !== "") lastOut = line;
      if (isResultLine(line)) resultLine = line;
      else trace?.addLine(line);
    };
    const takeText = (chunk: string): void => {
      stdoutTail += chunk;
      if (stdoutTail.length > STDOUT_TAIL_CHARS) {
        stdoutTail = stdoutTail.slice(-STDOUT_TAIL_CHARS);
        stdoutCut = true;
      }
      pending += chunk;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        if (skipping) skipping = false;
        else takeLine(line);
      }
      if (skipping || pending.length > LINE_MAX_CHARS) {
        skipping = true;
        pending = "";
        lastOut = "{";
      }
    };
    const stdoutText = new StringDecoder("utf8");
    const stderrText = new StringDecoder("utf8");
    // claude が標準入力を読む前に終わると EPIPE になる。終了の扱いは boundChild で行う
    child.stdin.on("error", () => {});
    // ジョブに入れてからプロンプトを渡す。claude はプロンプトを読むまでツールを動かさないので、子孫はすべてジョブに入る
    const assigned =
      job === null || child.pid === undefined ? Promise.resolve(null) : job.assign(child.pid);
    void assigned.then((error) => {
      if (error !== null) {
        jobWarning = `claude をジョブオブジェクトに入れられないので（${error}）、コマンドラインに worktree のパスを含むものだけを探しました`;
      }
      child.stdin.end(options.prompt);
    });

    void boundChild(child, {
      timeoutMs: options.timeoutMs,
      signal: refusal.signal,
      // 長く動く claude の出力は量で止めない。行ごとに読み、持つのは末尾と結果の行だけ
      maxOutputBytes: null,
      // claude が終わった後に残ったものは、呼ぶ側が探して止め、実行記録に残す
      leaveHolders: options.cleanupDir !== undefined,
      onStdout: (chunk) => takeText(stdoutText.write(chunk)),
      onStderr: (chunk) => {
        stderr += stderrText.write(chunk);
        if (stderr.length > STDERR_KEEP_CHARS * 2) {
          stderr = withoutPartialLine(stderr.slice(-STDERR_KEEP_CHARS));
        }
      },
    }).then(async (end) => {
      takeText(stdoutText.end());
      if (pending !== "") takeLine(pending);
      await assigned;
      resolve({
        exitCode: end.exitCode,
        signal: end.signal,
        resultLine,
        stdoutTail: redactOutput(stdoutCut ? withoutPartialLine(stdoutTail) : stdoutTail),
        lastOut: redactOutput(lastOut),
        stderr: redactOutput(stderr),
        timedOut: end.timedOut,
        refused,
        spawnError: end.spawnError ?? undefined,
        jobWarning,
      });
    });
  });
}

function saveRecord(file: string | undefined, record: RunRecord): void {
  if (file === undefined) {
    return;
  }
  mkdirPrivate(dirname(file));
  writeJsonRecord(dirname(file), file, record);
}

function writeTrace(file: string | undefined, collector: TraceCollector | undefined): Trace | null {
  if (file === undefined || collector === undefined) return null;
  const trace = collector.finish();
  mkdirPrivate(dirname(file));
  writeRecord(dirname(file), file, formatTrace(trace));
  return trace;
}

/**
 * claude -p を 1 回起動し、終わるまで待つ。失敗しても例外は投げず、理由を返す。サンドボックスで包めなかったときだけ、起動
 * せずに投げる（ClaudePlaceError など）
 */
export async function runClaude(options: ClaudeOptions): Promise<ClaudeRun> {
  const startedAt = new Date();
  const invocation = resolveCommand(options);
  // サンドボックスで包むときは、起動の ID を先に決めて、その起動の状態の場所だけに書かせる（decisions.md「#441」）
  const sessionId = options.sandbox?.inside === true ? randomUUID() : undefined;
  const args = [
    ...buildArgs(withPluginDirFromEnv(options)),
    ...(sessionId === undefined ? [] : ["--session-id", sessionId]),
  ];
  const collector =
    options.traceFile === undefined ? undefined : new TraceCollector(options.env ?? process.env);

  const finish = (
    fields: Pick<
      RunRecord,
      | "claudeVersion"
      | "exitCode"
      | "signal"
      | "output"
      | "outputEnd"
      | "stderrTail"
      | "leftoverProcesses"
    >,
    outcome: RunRecord["outcome"],
    reason: string | null,
  ): RunRecord => {
    const finishedAt = new Date();
    const record: RunRecord = {
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs: finishedAt.getTime() - startedAt.getTime(),
      cwd: options.cwd,
      command: invocation.command,
      args,
      timeoutMs: options.timeoutMs,
      prompt: options.prompt,
      outcome,
      reason,
      transcriptSaved:
        sessionId === undefined ? null : transcriptSaved(options.env ?? process.env, sessionId),
      ...fields,
    };
    saveRecord(options.recordFile, record);
    return record;
  };

  // Windows のジョブの見張り役は、claude --version と並べて起動する（PowerShell の起動を待たないため）
  const keeperStarting =
    options.cleanupDir !== undefined && process.platform === "win32" ? startJobKeeper() : null;
  const version = readVersion(invocation, options);
  if ("error" in version) {
    void keeperStarting?.then((keeper) => {
      if (!("unavailable" in keeper)) keeper.close();
    });
    const reason = `claude を起動できません（${invocation.command}）: ${version.error}。Claude Code を入れて PATH を通すか、環境変数 OKLOOM_CLAUDE に claude のパスを指定してください。https://code.claude.com/docs/en/setup`;
    const record = finish(
      {
        claudeVersion: null,
        exitCode: null,
        signal: null,
        output: null,
        outputEnd: null,
        stderrTail: "",
        leftoverProcesses: null,
      },
      "not_found",
      reason,
    );
    const trace = writeTrace(options.traceFile, collector);
    return {
      ok: false,
      kind: "not_found",
      reason,
      output: undefined,
      exitCode: null,
      record,
      trace,
    };
  }

  let job: JobKeeper | null = null;
  let jobWarning: string | null = null;
  if (keeperStarting !== null) {
    const started = await keeperStarting;
    if ("unavailable" in started) jobWarning = started.unavailable;
    else job = started;
  }
  const wrapped =
    options.sandbox === undefined || options.sandbox === null
      ? null
      : await options.sandbox
          .wrap(
            quoteArgv([invocation.file, ...invocation.prefix, ...args]),
            sessionId === undefined ? {} : { sessionId },
          )
          .catch((error: unknown) => {
            job?.close();
            throw error;
          });
  const launched =
    wrapped === null
      ? options
      : { ...options, env: { ...(options.env ?? process.env), ...wrapped.env } };
  const exit = await execute(invocation, args, launched, collector, job, wrapped);
  // 正常に終わったとき・時間切れ・費用の上限のどれでも、残ったプロセスを止めてから記録を書く（decisions.md「M5 #185」）
  const leftoverProcesses =
    options.cleanupDir === undefined
      ? null
      : await sweepLeftoverProcesses({
          dir: options.cleanupDir,
          job,
          jobWarning: jobWarning ?? exit.jobWarning,
          env: options.env ?? process.env,
        });
  // 残ったプロセスを止めてから片付ける。先に消すと、依存のキャッシュの同じ場所を使う次の段に書かれる（decisions.md「#420」）
  wrapped?.finish();
  const trace = writeTrace(options.traceFile, collector);
  const parsed = exit.resultLine === undefined ? undefined : parseOutput(exit.resultLine);
  const hidden = options.recordOutput !== undefined;
  const kept =
    parsed === undefined || options.recordOutput === undefined
      ? parsed?.raw
      : options.recordOutput(parsed.raw);
  const base = {
    claudeVersion: version.version,
    exitCode: exit.exitCode,
    signal: exit.signal,
    output: kept ?? null,
    outputEnd:
      parsed !== undefined || exit.lastOut === "" ? null : outputEndOf(exit.lastOut, hidden),
    stderrTail: tail(exit.stderr),
    leftoverProcesses,
  };
  const fail = (kind: ClaudeFailureKind, reason: string): ClaudeRun => ({
    ok: false,
    kind,
    reason,
    output: parsed?.output,
    exitCode: exit.exitCode,
    record: finish(base, kind, reason),
    trace,
  });

  if (exit.spawnError !== undefined) {
    return fail("crashed", `claude を起動できませんでした: ${exit.spawnError}`);
  }
  if (exit.refused !== null) return fail("plugin_outdated", exit.refused);
  if (exit.timedOut) {
    return fail(
      "timeout",
      `claude が時間の上限（${Math.round(options.timeoutMs / 1000)} 秒）を超えたので止めました`,
    );
  }
  if (parsed === undefined) {
    // stream-json の行には応答の中身が入るので、公開される理由には写さない（docs/decisions.md「#474」）
    const detail =
      lastLine(exit.stderr) ||
      (exit.lastOut !== "" && (hidden || looksLikeJson(exit.lastOut))
        ? `結果を返す前に出力が終わりました（最後の行の種類: ${lineKind(exit.lastOut)}${options.recordFile === undefined ? "" : "。起動の記録の outputEnd にも残しました"}）`
        : lastLine(exit.stdoutTail)) ||
      "出力なし";
    if (exit.exitCode !== 0) {
      const status =
        exit.exitCode === null ? `シグナル ${exit.signal}` : `終了コード ${exit.exitCode}`;
      return fail("crashed", `claude が異常終了しました（${status}）: ${detail}`);
    }
    return fail("invalid_output", `claude の出力を結果の JSON として読み取れません: ${detail}`);
  }
  const { output } = parsed;
  /** 応答の文を写さない起動で、代わりに理由に書く決まった値 */
  const codes = [
    ...(output.apiError === undefined ? [] : [`API のエラー ${codeOf(output.apiError) ?? "不明"}`]),
    ...(output.apiErrorStatus === undefined ? [] : [`状態コード ${output.apiErrorStatus}`]),
  ].join("、");
  if (isNotLoggedIn(output)) {
    return fail(
      "not_logged_in",
      `claude にログインしていないか、認証に失敗しました（${hidden ? codes : output.result || output.apiError}）。${options.loginRefreshed === true ? "サンドボックスの中ではログインの更新を保存できないので、実行の途中で期限が切れたのかもしれません。もう一度動かせば、起動の前に外で更新します。それでも同じなら、" : ""}ターミナルで claude を起動して /login でログインしてください`,
    );
  }
  if (output.isError || exit.exitCode !== 0) {
    const detail = hidden
      ? codes
      : [output.result, ...output.errors].filter((text) => text !== "").join(" / ");
    return fail(
      "error",
      `claude が失敗を返しました（${hidden ? (codeOf(output.subtype) ?? "不明") : output.subtype}、終了コード ${exit.exitCode}）: ${detail || "理由の記載なし"}`,
    );
  }
  return {
    ok: true,
    output,
    exitCode: exit.exitCode,
    record: finish(base, "ok", null),
    trace,
  };
}
