/**
 * 作業役と評価役のトレース（実行中に何をしたか）を、`claude -p --output-format stream-json` の出力から
 * 組み立てて残す（docs/decisions.md「M4 #117」）。
 *
 * 残すのは、ツールの呼び出し（ツールの名前と、ツールごとに決めた入力の項目）と、その結果の要約（失敗したか・
 * 誰に止められたか・長さ・短い抜粋）、作業を止めた hook の判定だけ。生の出力は残さない。
 * - ファイルの中身（Read の結果・Write と Edit の書き込む中身・シェルのコマンドのヒアドキュメント）は残さず、
 *   長さ（行数）だけを残す。長いシェルのコマンドは、先頭と末尾を残して中ほどを省く
 * - 文字列はすべて秘密を伏せて（`createRedactor`）から、項目ごとの上限で切る
 * - 1 回の起動で残すツールの呼び出しは `MAX_TRACE_CALLS` まで。超えた分は数だけを残す
 *
 * ファイル（`<実行記録>/worker-<n>.trace.jsonl` と `<評価役の出力先>/trace.jsonl`）は JSON Lines で、
 * 1 行目が要約（`TraceHeader`）、2 行目からが呼び出し順の項目（`TraceEntry`）。読むのは `readTraceFile`。
 */
import { readFileSync } from "node:fs";

/** トレースのファイルの形の版。形を変えたら上げ、decisions.md に書く */
export const TRACE_VERSION = 1;
/** 1 回の起動で残すツールの呼び出しの上限 */
export const MAX_TRACE_CALLS = 3000;
/** Bash のコマンドなど、入力の主な文字列の上限（文字数） */
const MAX_MAIN_INPUT = 2000;
/** そのほかの入力の文字列の上限 */
const MAX_OTHER_INPUT = 200;
/** 結果の抜粋の上限 */
const MAX_RESULT_TEXT = 1000;
/** hook の理由の上限 */
const MAX_HOOK_REASON = 1000;

/** ツールの呼び出し 1 回と、その結果の要約 */
export type TraceToolEntry = {
  readonly kind: "tool";
  /** 呼び出しの順番（1 から） */
  readonly seq: number;
  readonly id: string;
  readonly tool: string;
  /** サブエージェントの中の呼び出しなら、親の呼び出しの id */
  readonly parent: string | null;
  /** ツールごとに決めた項目だけを、秘密を伏せて上限で切ったもの */
  readonly input: Readonly<Record<string, string | number | boolean | null>>;
  /** 結果が来なかった（時間切れなどで止まった）なら null */
  readonly result: {
    readonly isError: boolean;
    /** 実行させなかったもの（"hook" など。claude の tool_result_meta の refused_by）。実行したなら null */
    readonly refusedBy: string | null;
    /** 結果の長さ（文字数） */
    readonly chars: number;
    /** 抜粋。秘密を伏せたもの。ファイルの中身など残さないものは null */
    readonly text: string | null;
  } | null;
};

/** 作業を止めた hook の判定と、時間切れなどで Claude Code に打ち切られた hook（PreToolUse の deny は、ツールの結果の refusedBy にも出る） */
export type TraceHookEntry = {
  readonly kind: "hook";
  /** 直前のツールの呼び出しの順番。まだ呼んでいなければ 0 */
  readonly afterSeq: number;
  /** "Stop"・"PreToolUse" など */
  readonly event: string;
  readonly name: string;
  /** cancelled：Claude Code が打ち切った（時間切れなど）。hook は判定していない（#410） */
  readonly decision: "block" | "deny" | "cancelled";
  readonly reason: string;
};

export type TraceEntry = TraceToolEntry | TraceHookEntry;

/** トレースのファイルの 1 行目 */
export type TraceHeader = {
  readonly kind: "header";
  readonly version: typeof TRACE_VERSION;
  /** 残したツールの呼び出しの数 */
  readonly toolCalls: number;
  /** 上限を超えて残さなかったツールの呼び出しの数 */
  readonly omittedCalls: number;
  /** 読み取れなかった出力の行の数 */
  readonly unreadableLines: number;
};

export type Trace = {
  readonly header: TraceHeader;
  readonly entries: readonly TraceEntry[];
};

// ---- 秘密を伏せる ----

/** 値を伏せる環境変数の名前 */
export const SECRET_ENV_NAME =
  /(TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|AUTH|COOKIE|SESSION)/i;
/** これより短い値は伏せない（短い値は普通の文字列と見分けられず、ほかの文字列まで消してしまう） */
export const MIN_SECRET_LENGTH = 8;

/** 形で見分ける秘密。置き換えの `$1` は残す部分 */
export const SECRET_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
    "[REDACTED]",
  ],
  [/\bsk-ant-[A-Za-z0-9_-]{8,}/g, "[REDACTED]"],
  [/\bsk-[A-Za-z0-9_-]{20,}/g, "[REDACTED]"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "[REDACTED]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, "[REDACTED]"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED]"],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, "[REDACTED]"],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, "[REDACTED]"],
  [/\bnpm_[A-Za-z0-9]{30,}/g, "[REDACTED]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[REDACTED]"],
  // URL の中の利用者名とパスワード（https://user:pass@host）
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+@/gi, "$1[REDACTED]@"],
  // Authorization: Bearer xxx など
  [/(\bauthorization\s*[:=]\s*(?:bearer|basic|token)?\s*)[^\s"'`]+/gi, "$1[REDACTED]"],
  // password=xxx、"api_key": "xxx" など（名前は残し、値を伏せる）
  [
    /(\b[\w.-]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential)[\w.-]*["']?\s*[:=]\s*["']?)(?!\[REDACTED)[^\s"'`,;&]{4,}/gi,
    "$1[REDACTED]",
  ],
];

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * 文字列から秘密を伏せる関数を作る。名前が秘密らしい環境変数（`SECRET_ENV_NAME`）の値と、形で見分けられる
 * 秘密（API キー・トークン・秘密鍵・URL の中のパスワードなど）を `[REDACTED]` に置き換える
 */
export function createRedactor(env: NodeJS.ProcessEnv): (text: string) => string {
  const values = Object.entries(env)
    .filter(
      (entry): entry is [string, string] =>
        SECRET_ENV_NAME.test(entry[0]) &&
        typeof entry[1] === "string" &&
        entry[1].length >= MIN_SECRET_LENGTH,
    )
    .sort((a, b) => b[1].length - a[1].length);
  const envPattern =
    values.length === 0 ? null : new RegExp(values.map(([, v]) => escapeRegExp(v)).join("|"), "g");
  const names = new Map(values.map(([name, value]) => [value, name]));
  return (text: string): string => {
    let out = text;
    if (envPattern !== null) {
      out = out.replace(envPattern, (value) => `[REDACTED:${names.get(value) ?? "env"}]`);
    }
    for (const [pattern, replacement] of SECRET_PATTERNS) {
      out = out.replace(pattern, replacement);
    }
    return out;
  };
}

// ---- 組み立て ----

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const head = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max)}…（${text.length} 文字のうち先頭 ${max} 文字）` : text;
const tail = (text: string, max: number): string =>
  text.length > max ? `（${text.length} 文字のうち末尾 ${max} 文字）…${text.slice(-max)}` : text;

/** ヒアドキュメントの始まり（`<<EOF`・`<<-'EOF'`・`<< "EOF"`。`<<<` は除く） */
const HEREDOC_START = /(?<!<)<<(?!<)(-?)[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/g;

/**
 * シェルのコマンドから、ヒアドキュメントの中身（書き込むファイルの中身など）を除き、行数だけを残す。
 * 中身はファイルの中身と同じで残さない。また、`python - <<'EOF' … EOF` で書き換えてから check を続けて
 * 動かすコマンドでは、中身が長いと上限で後ろの check が切れて、検査が見落とす（decisions.md「M4 #137」）
 */
export function omitHeredocBodies(command: string): string {
  const lines = command.split("\n");
  const out: string[] = [];
  /** 中身を読んでいる途中のヒアドキュメント（先頭が今のもの） */
  const pending: { delimiter: string; stripTabs: boolean }[] = [];
  let bodyLines = 0;
  for (const line of lines) {
    const current = pending[0];
    if (current !== undefined) {
      const candidate = current.stripTabs ? line.replace(/^\t+/, "") : line;
      if (candidate.replace(/\r$/, "") !== current.delimiter) {
        bodyLines += 1;
        continue;
      }
      out.push(`…（ヒアドキュメントの中身 ${bodyLines} 行を省いた）`, line);
      pending.shift();
      bodyLines = 0;
      continue;
    }
    out.push(line);
    for (const match of line.matchAll(HEREDOC_START)) {
      pending.push({ delimiter: match[3] ?? "", stripTabs: match[1] === "-" });
    }
  }
  if (pending.length > 0) out.push(`…（ヒアドキュメントの中身 ${bodyLines} 行を省いた）`);
  return out.join("\n");
}

/** 長いコマンドは先頭と末尾を残し、中ほどを省く（末尾で動かす check などを残す） */
const middle = (text: string, max: number): string => {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  return `${text.slice(0, half)}…（${text.length} 文字のうち中ほどの ${text.length - half * 2} 文字を省いた）…${text.slice(-half)}`;
};

/** シェルのコマンドを動かすツール。結果は末尾（テストの結果など）を残す */
const SHELL_TOOLS = new Set(["Bash", "PowerShell", "Monitor"]);
/** ファイルの中身を返す・書くツール。中身は残さない */
const CONTENT_TOOLS = new Set([
  "Read",
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
  "NotebookRead",
]);

type InputValue = string | number | boolean | null;

/** ツールごとに残す入力の項目。書いていないツールは、文字列・数・真偽値の項目を短く切って残す */
function summarizeInput(
  tool: string,
  input: Record<string, unknown>,
  redact: (text: string) => string,
): Record<string, InputValue> {
  const out: Record<string, InputValue> = {};
  const text = (key: string, max: number): void => {
    const value = input[key];
    if (typeof value === "string") out[key] = head(redact(value), max);
  };
  const plain = (key: string): void => {
    const value = input[key];
    if (typeof value === "number" || typeof value === "boolean") out[key] = value;
  };
  const length = (key: string, as: string): void => {
    const value = input[key];
    if (typeof value === "string") out[as] = value.length;
  };
  switch (tool) {
    case "Bash":
    case "PowerShell":
    case "Monitor":
      if (typeof input.command === "string") {
        out.command = middle(omitHeredocBodies(redact(input.command)), MAX_MAIN_INPUT);
      }
      text("description", MAX_OTHER_INPUT);
      plain("run_in_background");
      plain("timeout");
      return out;
    case "Read":
    case "NotebookRead":
      text("file_path", MAX_MAIN_INPUT);
      text("notebook_path", MAX_MAIN_INPUT);
      plain("offset");
      plain("limit");
      return out;
    case "Write":
      text("file_path", MAX_MAIN_INPUT);
      length("content", "contentChars");
      return out;
    case "Edit":
      text("file_path", MAX_MAIN_INPUT);
      length("old_string", "oldChars");
      length("new_string", "newChars");
      plain("replace_all");
      return out;
    case "MultiEdit": {
      text("file_path", MAX_MAIN_INPUT);
      const edits = input.edits;
      if (Array.isArray(edits)) out.edits = edits.length;
      return out;
    }
    case "NotebookEdit":
      text("notebook_path", MAX_MAIN_INPUT);
      text("edit_mode", MAX_OTHER_INPUT);
      length("new_source", "newChars");
      return out;
    case "Glob":
    case "Grep":
      text("pattern", MAX_MAIN_INPUT);
      text("path", MAX_MAIN_INPUT);
      text("glob", MAX_OTHER_INPUT);
      text("output_mode", MAX_OTHER_INPUT);
      return out;
    case "Task":
    case "Agent":
      text("subagent_type", MAX_OTHER_INPUT);
      text("description", MAX_OTHER_INPUT);
      length("prompt", "promptChars");
      return out;
    case "WebFetch":
      // クエリ文字列にトークンが入ることがあるので、? から後ろは残さない
      if (typeof input.url === "string")
        out.url = head(redact(input.url.replace(/[?#].*$/, "")), MAX_MAIN_INPUT);
      return out;
    case "WebSearch":
      text("query", MAX_OTHER_INPUT);
      return out;
    case "StructuredOutput":
      // 最後の応答。中身は実行記録の output に残る
      return out;
    default:
      for (const [key, value] of Object.entries(input)) {
        if (typeof value === "string") out[key] = head(redact(value), MAX_OTHER_INPUT);
        else if (typeof value === "number" || typeof value === "boolean" || value === null) {
          out[key] = value;
        }
      }
      return out;
  }
}

/** tool_result の content（文字列か、text などの塊の配列）を 1 つの文字列にする */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) =>
      isRecord(block) && typeof block.text === "string"
        ? block.text
        : isRecord(block) && typeof block.type === "string"
          ? `[${block.type}]`
          : "",
    )
    .join("\n");
}

/** hook の結果から、止めた判定か、打ち切られたことを読む。どちらでもなければ undefined */
function hookBlock(
  event: Record<string, unknown>,
): Pick<TraceHookEntry, "decision" | "reason"> | undefined {
  if (event.outcome === "cancelled") {
    return { decision: "cancelled", reason: "Claude Code が hook を打ち切った（時間切れなど）" };
  }
  if (event.exit_code === 2) {
    const stderr = typeof event.stderr === "string" ? event.stderr : "";
    return { decision: event.hook_event === "PreToolUse" ? "deny" : "block", reason: stderr };
  }
  const output = typeof event.output === "string" ? event.output : "";
  if (output.trim() === "") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  if (parsed.decision === "block") {
    return { decision: "block", reason: typeof parsed.reason === "string" ? parsed.reason : "" };
  }
  const specific = parsed.hookSpecificOutput;
  if (isRecord(specific) && specific.permissionDecision === "deny") {
    const reason = specific.permissionDecisionReason;
    return { decision: "deny", reason: typeof reason === "string" ? reason : "" };
  }
  return undefined;
}

type MutableTool = {
  kind: "tool";
  seq: number;
  id: string;
  tool: string;
  parent: string | null;
  input: Record<string, InputValue>;
  result: TraceToolEntry["result"];
};

/**
 * stream-json の出力の行を 1 つずつ受け取り、トレースを組み立てる。行を受け取るたびに要約するので、
 * 生の出力を持ち続けない
 */
export class TraceCollector {
  readonly #redact: (text: string) => string;
  readonly #entries: (MutableTool | TraceHookEntry)[] = [];
  readonly #tools = new Map<string, MutableTool>();
  #seq = 0;
  #omitted = 0;
  #unreadable = 0;

  constructor(env: NodeJS.ProcessEnv) {
    this.#redact = createRedactor(env);
  }

  /** 出力の 1 行（JSON）を読む。読み取れない行は数だけ数える */
  addLine(line: string): void {
    if (line.trim() === "") return;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      this.#unreadable += 1;
      return;
    }
    this.addEvent(event);
  }

  addEvent(event: unknown): void {
    if (!isRecord(event)) return;
    if (event.type === "assistant" || event.type === "user") {
      const message = event.message;
      if (!isRecord(message) || !Array.isArray(message.content)) return;
      const parent = typeof event.parent_tool_use_id === "string" ? event.parent_tool_use_id : null;
      for (const block of message.content) {
        if (!isRecord(block)) continue;
        if (block.type === "tool_use") this.#addToolUse(block, parent);
        else if (block.type === "tool_result") this.#addToolResult(block, event);
      }
      return;
    }
    if (event.type === "system" && event.subtype === "hook_response") {
      const blocked = hookBlock(event);
      if (blocked === undefined) return;
      this.#entries.push({
        kind: "hook",
        afterSeq: this.#seq,
        event: typeof event.hook_event === "string" ? event.hook_event : "",
        name: typeof event.hook_name === "string" ? event.hook_name : "",
        decision: blocked.decision,
        reason: head(this.#redact(blocked.reason), MAX_HOOK_REASON),
      });
    }
  }

  #addToolUse(block: Record<string, unknown>, parent: string | null): void {
    const id = typeof block.id === "string" ? block.id : "";
    const tool = typeof block.name === "string" ? block.name : "";
    if (id === "" || this.#tools.has(id)) return;
    if (this.#seq >= MAX_TRACE_CALLS) {
      this.#omitted += 1;
      return;
    }
    this.#seq += 1;
    const entry: MutableTool = {
      kind: "tool",
      seq: this.#seq,
      id,
      tool,
      parent,
      input: isRecord(block.input) ? summarizeInput(tool, block.input, this.#redact) : {},
      result: null,
    };
    this.#tools.set(id, entry);
    this.#entries.push(entry);
  }

  #addToolResult(block: Record<string, unknown>, event: Record<string, unknown>): void {
    const id = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
    const entry = this.#tools.get(id);
    if (entry === undefined || entry.result !== null) return;
    const meta = Array.isArray(event.tool_result_meta)
      ? event.tool_result_meta.find((m) => isRecord(m) && m.id === id)
      : undefined;
    const refusedBy =
      isRecord(meta) && typeof meta.refused_by === "string" ? meta.refused_by.slice(0, 100) : null;
    const isError = block.is_error === true;
    const raw = resultText(block.content);
    let text: string | null;
    if (isError || refusedBy !== null) text = head(this.#redact(raw), MAX_RESULT_TEXT);
    else if (CONTENT_TOOLS.has(entry.tool)) text = null;
    else if (SHELL_TOOLS.has(entry.tool)) text = tail(this.#redact(raw), MAX_RESULT_TEXT);
    else text = head(this.#redact(raw), MAX_OTHER_INPUT);
    entry.result = { isError, refusedBy, chars: raw.length, text };
  }

  finish(): Trace {
    const entries: TraceEntry[] = this.#entries.map((entry) => ({ ...entry }));
    return {
      header: {
        kind: "header",
        version: TRACE_VERSION,
        toolCalls: this.#seq,
        omittedCalls: this.#omitted,
        unreadableLines: this.#unreadable,
      },
      entries,
    };
  }
}

/** トレースを JSON Lines の文字列にする */
export function formatTrace(trace: Trace): string {
  return [trace.header, ...trace.entries].map((line) => `${JSON.stringify(line)}\n`).join("");
}

/** トレースのファイルを読む。形が違えば理由を返す */
export function readTraceFile(
  file: string,
): { ok: true; trace: Trace } | { ok: false; reason: string } {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    return {
      ok: false,
      reason: `読めません: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  let header: unknown;
  try {
    header = JSON.parse(lines[0] ?? "");
  } catch {
    return { ok: false, reason: "1 行目が JSON ではありません" };
  }
  if (!isRecord(header) || header.kind !== "header" || header.version !== TRACE_VERSION) {
    return { ok: false, reason: `1 行目が版 ${TRACE_VERSION} の要約ではありません` };
  }
  try {
    const entries = lines.slice(1).map((line) => JSON.parse(line) as TraceEntry);
    return { ok: true, trace: { header: header as TraceHeader, entries } };
  } catch {
    return { ok: false, reason: "JSON ではない行があります" };
  }
}
