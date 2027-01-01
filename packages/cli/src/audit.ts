/**
 * 監査ログ（docs/decisions.md「M7 #228」、docs/architecture.md 12 章）。
 *
 * エージェントが何を読み、何を変え、誰が承認したかを、実行をまたいで 1 か所
 * （`<git の共通ディレクトリ>/okloom/audit/audit.jsonl`）に追記だけで残す。
 * - 1 行 1 出来事の JSON Lines。各行は、前の行のハッシュ（`prev`）と、自分の中身から求めたハッシュ（`hash`。
 *   SHA-256）を持つ。途中の行を書き換えたり消したりすると、`okloom audit verify` がつなぎの切れ目で見つける。
 *   末尾をまとめて消したものは、つなぎだけでは見分けられないので、控えておいた最後のハッシュと
 *   `--expect` で比べる
 * - 出来事は実行記録（run.json・トレース・hook の記録）と GitHub の PR の操作から組み立て、まだ書いていない
 *   出来事（`key` で見分ける）だけを足す（`syncAudit`）。`okloom run`・`okloom retry` の終わりと `okloom audit sync` が
 *   動かす。途中で落ちても、次の同期で追いつく。この機能より前の実行記録も、最初の同期で取り込む
 * - 緊急停止と再開（`okloom stop`・`okloom resume`）と、セキュリティ事案（`okloom security`）は、コマンドが
 *   終わったときに直接足す。セキュリティ事案は中身を出さない印だけ（GHSA ID・種類・実行 ID・起動した人・時刻・
 *   結末・フォーク・PR・証拠の一覧の SHA-256 とファイルの数）で、読んだ・書いたファイルとコマンドは載せない
 * - ファイルの中身は載せない（パスだけ）。文字列は、秘密（トレースと同じ形と、名前が秘密らしい環境変数の値）と
 *   個人情報（調査キットと同じメールアドレス・電話番号・IP アドレス・カード番号）を `[REDACTED:<種類>]` に伏せる。
 *   GitHub のログイン名は「誰が承認したか」に要るので残す
 * - 採点（`okloom eval`・`okloom compare`）は GitHub にも本流にも触れないので載せない
 *
 * 書くときはロックのファイル（`audit.lock`）で 1 つずつにする。同じ機械の中の複数のランナーで壊れないための
 * もので、ほかの機械から共有のディレクトリに書くことは想定しない（外に出すときは `okloom audit show --json`）。
 */

import { createHash } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Output } from "./cli.ts";
import { ForgeError, type PullRequestActivity } from "./forge.ts";
import { nameStatusList } from "./gate.ts";
import { createInvestigationRedactor } from "./investigation.ts";
import {
  currentHost,
  currentProcessMark,
  judgeLiveness,
  type Liveness,
  parseProcessMark,
} from "./liveness.ts";
import { isLocalPullRequestUrl } from "./local-forge.ts";
import { openForge } from "./open-forge.ts";
import { mkdirPrivate } from "./private-dir.ts";
import { withRealPath } from "./real-path.ts";
import {
  type AttemptRecord,
  type LoadedRun,
  type PreToolUseHookLine,
  parseRunRecord,
  readRunRecords,
  runsDirOf,
  type StopHookLine,
} from "./records.ts";
import { GHSA_ID_PATTERN } from "./security.ts";
import { localStopper, STOP_SOURCE_NAMES, type StopRecord } from "./stop.ts";
import { readTraceFile, type Trace, type TraceToolEntry } from "./trace.ts";
import { runGit } from "./worktree-guard.ts";

/** 監査ログの行の形の版。形を変えたら上げ、decisions.md に書く */
export const AUDIT_VERSION = 1;
export const AUDIT_FILE = "audit.jsonl";
export const AUDIT_LOCK_FILE = "audit.lock";
/** 最初の行の prev */
export const GENESIS_HASH = "0".repeat(64);
/**
 * ロックを待つ上限。止まったときに終わらせる安全の上限で、ロックを取り上げる判定には使わない（持ち主が止まったかは
 * ロックに書いた印で見分ける）。ロックを持つのは監査ログを読んで足す間だけ（GitHub を読む間は持たない）
 */
const LOCK_WAIT_MS = 30_000;
/** 1 回の試行で載せるパス・コマンドの上限（種類ごと）。超えた分は数だけを残す */
const MAX_ITEMS = 300;
/** 理由などの文の上限 */
const MAX_TEXT = 500;

// ---- 形 ----

/** 出来事をした人 */
export type AuditActor =
  /** Okloom のランナー（作業役・評価役・ゲート・承認判定・自動マージ） */
  | { readonly kind: "okloom" }
  /** GitHub で操作した人（ログイン名と、User・Bot などの種類） */
  | { readonly kind: "github"; readonly login: string | null; readonly type: string }
  /** GitLab で操作した人（ユーザー名と、User・Bot などの種類。decisions.md「M7 #231」） */
  | { readonly kind: "gitlab"; readonly login: string | null; readonly type: string }
  /** 手元でコマンドを動かした人（OS のユーザー名と git の user.name） */
  | { readonly kind: "local"; readonly name: string };

export const AUDIT_EVENT_TYPES = [
  "run_started",
  "attempt",
  "run_finished",
  "merge",
  "pr_merged",
  "pr_closed",
  "pr_reopened",
  "pr_labeled",
  "pr_unlabeled",
  "pr_reviewed",
  "stop",
  "resume",
  "security",
] as const;
export type AuditEventType = (typeof AUDIT_EVENT_TYPES)[number];

type JsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

/** 出来事 1 つ */
export type AuditEvent = {
  /** 同じ出来事を 2 度書かないための鍵 */
  readonly key: string;
  readonly type: AuditEventType;
  /** 出来事が起きた時刻（ISO 8601）。書いた時刻ではない */
  readonly time: string;
  readonly actor: AuditActor;
  readonly runId: string | null;
  /** Issue の番号 */
  readonly issue: number | null;
  /** PR の URL */
  readonly pr: string | null;
  /** セキュリティアドバイザリーの GHSA ID */
  readonly ghsa: string | null;
  /** 種類ごとの中身。秘密と個人情報は伏せてある */
  readonly data: { readonly [key: string]: JsonValue };
};

/** 監査ログの 1 行 */
export type AuditLine = {
  readonly v: typeof AUDIT_VERSION;
  /** 1 から続く番号 */
  readonly seq: number;
  /** 前の行の hash。最初の行は GENESIS_HASH */
  readonly prev: string;
  readonly event: AuditEvent;
  /** `hashOf` で求めたもの */
  readonly hash: string;
};

/** つなぎの問題 1 つ。line はファイルの行番号（1 から） */
export type AuditProblem = { readonly line: number; readonly reason: string };

export type AuditRead = {
  /** 読めた行（壊れた行は除く） */
  readonly lines: readonly AuditLine[];
  readonly problems: readonly AuditProblem[];
};

// ---- ハッシュのつなぎ ----

/** キーを並べ替えた JSON（同じ中身なら同じ文字列になる） */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** 行のハッシュ。版・番号・前の行のハッシュ・出来事から求める */
export function hashOf(line: Omit<AuditLine, "hash">): string {
  return createHash("sha256")
    .update(canonicalJson({ v: line.v, seq: line.seq, prev: line.prev, event: line.event }))
    .digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asAuditLine(value: unknown): AuditLine | string {
  if (!isRecord(value)) return "オブジェクトではありません";
  if (value.v !== AUDIT_VERSION) return `版 ${AUDIT_VERSION} の行ではありません`;
  if (typeof value.seq !== "number" || !Number.isInteger(value.seq) || value.seq < 1) {
    return "seq が 1 以上の整数ではありません";
  }
  if (typeof value.prev !== "string" || typeof value.hash !== "string") {
    return "prev か hash が文字列ではありません";
  }
  const event = value.event;
  if (
    !isRecord(event) ||
    typeof event.key !== "string" ||
    typeof event.time !== "string" ||
    !(AUDIT_EVENT_TYPES as readonly unknown[]).includes(event.type) ||
    !isRecord(event.actor) ||
    !isRecord(event.data)
  ) {
    return "event の形が違います";
  }
  return value as unknown as AuditLine;
}

/**
 * 監査ログの中身を読み、つなぎを確かめる。番号が 1 ずつ続くか、prev が前の行の hash か、hash が中身から
 * 求めたものと同じか、最後の行が改行で終わっているか（書きかけでないか）を見る。問題があっても、読めた行は返す
 */
export function verifyAuditText(text: string): AuditRead {
  const lines: AuditLine[] = [];
  const problems: AuditProblem[] = [];
  if (text === "") return { lines, problems };
  const rows = text.split("\n");
  const last = rows.pop();
  if (last !== "") {
    // 改行で終わらない最後の行は、書きかけか後から書き足されたもの
    rows.push(last ?? "");
    problems.push({
      line: rows.length,
      reason: "最後の行が改行で終わっていません（書きかけか、手で書き足された行）",
    });
  }
  let prevHash = GENESIS_HASH;
  let prevSeq = 0;
  for (const [index, row] of rows.entries()) {
    const lineNo = index + 1;
    let parsed: unknown;
    try {
      parsed = JSON.parse(row);
    } catch {
      problems.push({ line: lineNo, reason: "JSON として読めません" });
      continue;
    }
    const line = asAuditLine(parsed);
    if (typeof line === "string") {
      problems.push({ line: lineNo, reason: line });
      continue;
    }
    if (line.seq !== prevSeq + 1) {
      problems.push({
        line: lineNo,
        reason: `番号が続いていません（${prevSeq} の次が ${line.seq}。行が消されたか、入れ替えられた）`,
      });
    }
    if (line.prev !== prevHash) {
      problems.push({
        line: lineNo,
        reason: "前の行のハッシュとつながっていません（前の行が書き換えられたか、消された）",
      });
    }
    if (hashOf(line) !== line.hash) {
      problems.push({
        line: lineNo,
        reason: "中身から求めたハッシュと合いません（この行が書き換えられた）",
      });
    }
    lines.push(line);
    prevHash = line.hash;
    prevSeq = line.seq;
  }
  return { lines, problems };
}

/** 監査ログのファイルを読む。なければ空 */
export function readAuditFile(file: string): AuditRead {
  if (!existsSync(file)) return { lines: [], problems: [] };
  return verifyAuditText(readFileSync(file, "utf8"));
}

/** 監査ログの置き場所（`<git の共通ディレクトリ>/okloom/audit/audit.jsonl`）。cwd はリポジトリか worktree の中 */
export function auditFileOf(cwd: string): string {
  return join(dirname(runsDirOf(cwd)), "audit", AUDIT_FILE);
}

const sleepSync = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/**
 * ロックを取って fn を動かす。取れなければ例外。ロックには持ち主の印（PID・ホスト名・開始時刻。liveness.ts）を書き、
 * 持ち主が止まった（同じ機械でそのプロセスがない・OS の起動より前に始めた）ロックだけを消して取り直す。経った時間では
 * 取り上げない（遅い機械で、書いている途中のロックを取り上げて 2 つが同時に書くのを避ける）。印が読めない
 * （書きかけ）か別の機械の印なら、持ち主が消すのを待つ
 */
function withLock<T>(lockPath: string, fn: () => T, waitMs: number = LOCK_WAIT_MS): T {
  const started = Date.now();
  let fd: number | null = null;
  while (fd === null) {
    try {
      fd = openSync(lockPath, "wx");
    } catch (error) {
      // Windows では、消している途中のファイルを作ろうとすると EPERM になる（merge.ts・remote-lock.ts と同じ。#286）
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST" && code !== "EPERM") throw error;
      let text: string | null = null;
      let readCode = "";
      try {
        text = readFileSync(lockPath, "utf8");
      } catch (readError) {
        // 持ち主が消したので、もう一度取りにいく。消している途中（EPERM）なら、消え終わるのを待つ
        readCode = (readError as NodeJS.ErrnoException).code ?? "";
        if (readCode === "ENOENT") continue;
      }
      const holder: Liveness =
        text === null
          ? {
              state: "unknown",
              reason: `ロックのファイルを作れず（${code}）、読めません（${readCode}）。Windows では消している途中のことがあります`,
            }
          : judgeLiveness(parseProcessMark(text), currentHost());
      if (holder.state === "stopped") {
        try {
          // 消す直前にもう一度読み、見分けたのと同じロックのときだけ消す（ほかの待ち手が取り直したロックを消さない）
          if (readFileSync(lockPath, "utf8") === text) unlinkSync(lockPath);
        } catch {
          // 誰かが先に消した
        }
        continue;
      }
      if (Date.now() - started > waitMs) {
        throw new Error(
          `監査ログのロック（${lockPath}）を ${waitMs / 1000} 秒待っても取れません（${holder.reason}）。ほかの okloom が書いていなければ、このファイルを消してください`,
        );
      }
      sleepSync(50);
    }
  }
  try {
    writeSync(fd, `${JSON.stringify(currentProcessMark())}\n`);
    closeSync(fd);
    return fn();
  } finally {
    try {
      unlinkSync(lockPath);
    } catch {
      // すでに消えている
    }
  }
}

/**
 * 出来事を監査ログの末尾に足す。すでにある鍵の出来事は足さない。足した行を返す。最後の行が壊れていて
 * （書きかけ・JSON でない）つなぐ先が決まらなければ、何も足さずに例外を投げる
 */
export function appendAuditEvents(
  file: string,
  events: readonly AuditEvent[],
  options: { readonly lockWaitMs?: number } = {},
): AuditLine[] {
  if (events.length === 0) return [];
  mkdirPrivate(dirname(file));
  return withLock(
    join(dirname(file), AUDIT_LOCK_FILE),
    () => {
      const text = existsSync(file) ? readFileSync(file, "utf8") : "";
      if (text !== "" && !text.endsWith("\n")) {
        throw new Error(
          `監査ログ（${file}）の最後の行が改行で終わっていないので、足せません。okloom audit verify で確かめてください`,
        );
      }
      // つなぐ先は最後の行。読めなければ（JSON でない・形が違う）つなぐ先が決まらない
      let lastLine: AuditLine | undefined;
      const lastRow = text.split("\n").at(-2);
      if (lastRow !== undefined) {
        let parsed: AuditLine | string;
        try {
          parsed = asAuditLine(JSON.parse(lastRow));
        } catch {
          parsed = "JSON として読めません";
        }
        if (typeof parsed === "string") {
          throw new Error(
            `監査ログ（${file}）の最後の行を読めないので（${parsed}）、足せません。okloom audit verify で確かめてください`,
          );
        }
        lastLine = parsed;
      }
      const read = verifyAuditText(text);
      const keys = new Set(read.lines.map((line) => line.event.key));
      let prev = lastLine?.hash ?? GENESIS_HASH;
      let seq = lastLine?.seq ?? 0;
      const added: AuditLine[] = [];
      for (const event of events) {
        if (keys.has(event.key)) continue;
        keys.add(event.key);
        seq += 1;
        const body = { v: AUDIT_VERSION, seq, prev, event } as const;
        const line: AuditLine = { ...body, hash: hashOf(body) };
        added.push(line);
        prev = line.hash;
      }
      if (added.length > 0) {
        appendFileSync(file, added.map((line) => `${JSON.stringify(line)}\n`).join(""));
      }
      return added;
    },
    options.lockWaitMs,
  );
}

// ---- 伏せる ----

/** 伏せない項目（時刻・コミット・URL・ログイン名など、伏せる形に紛れて当たると読めなくなるもの） */
const KEEP_KEYS = new Set([
  "at",
  "time",
  "startedAt",
  "finishedAt",
  "detectedAt",
  "commit",
  "commits",
  "mergeCommit",
  "url",
  "pullRequest",
  "login",
  "runId",
  "manifestSha256",
  "from",
  "to",
]);

/**
 * 出来事の中身の文字列から、秘密（トレースと同じ形・名前が秘密らしい環境変数の値）と個人情報（調査キットと
 * 同じ形）を伏せる関数を作る
 */
export function createAuditRedactor(env: NodeJS.ProcessEnv): (event: AuditEvent) => AuditEvent {
  const redactor = createInvestigationRedactor({ sources: [], redact: [], maxTotalBytes: 0 }, env);
  const walk = (value: JsonValue, key: string | null): JsonValue => {
    if (typeof value === "string") {
      return key !== null && KEEP_KEYS.has(key) ? value : redactor(value).text;
    }
    if (Array.isArray(value)) return value.map((item) => walk(item, key));
    if (isRecord(value)) {
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, walk(v as JsonValue, k)]),
      ) as JsonValue;
    }
    return value;
  };
  return (event) => ({
    ...event,
    data: walk(event.data, null) as AuditEvent["data"],
  });
}

// ---- 実行記録から出来事を組み立てる ----

const short = (text: string | null, max = MAX_TEXT): string | null =>
  text === null ? null : text.length > max ? `${text.slice(0, max)}…（${text.length} 文字）` : text;

/** 上限で切った並びと、切った数 */
function capped(items: readonly string[]): { items: string[]; omitted: number } {
  const unique = [...new Set(items)];
  return { items: unique.slice(0, MAX_ITEMS), omitted: Math.max(0, unique.length - MAX_ITEMS) };
}

/**
 * base（プロジェクトのディレクトリ）の中のパスなら base からの相対パス（区切りは /）。外ならそのまま。相対パスは
 * base から読む。claude のツールの引数と hook の記録のパスは、渡した base と書き方が違うことがある（macOS の
 * /var → /private/var・リンク・Windows の短い名前 `RUNNER~1`）ので、base とパスの両方を、渡した形と実体の形
 * （パスが消えていれば、親のディレクトリの実体の形）で比べる
 */
export function displayPath(path: string, base: string): string {
  const dirs = withRealPath(base);
  for (const dir of dirs) {
    const absolute = isAbsolute(path) ? path : resolve(dir, path);
    const forms = [
      ...withRealPath(absolute),
      ...withRealPath(dirname(absolute)).map((parent) => join(parent, basename(absolute))),
    ];
    for (const form of forms) {
      for (const from of dirs) {
        const rel = relative(from, form);
        if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) {
          return rel.replaceAll("\\", "/");
        }
      }
    }
  }
  return path;
}

const READ_TOOLS = new Set(["Read", "NotebookRead"]);
const SEARCH_TOOLS = new Set(["Glob", "Grep"]);
const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const SHELL_TOOLS = new Set(["Bash", "PowerShell", "Monitor"]);
const WEB_TOOLS = new Set(["WebFetch", "WebSearch"]);

const inputText = (entry: TraceToolEntry, key: string): string | null => {
  const value = entry.input[key];
  return typeof value === "string" ? value : null;
};

/** 呼び出しの対象（パス・コマンド・URL）を短く */
function targetOf(entry: TraceToolEntry, projectDir: string): string {
  const path = inputText(entry, "file_path") ?? inputText(entry, "notebook_path");
  if (path !== null) return displayPath(path, projectDir);
  return (
    short(
      inputText(entry, "command") ??
        inputText(entry, "pattern") ??
        inputText(entry, "url") ??
        inputText(entry, "query") ??
        "",
      200,
    ) ?? ""
  );
}

/**
 * トレースから、読んだ・探した・書いたファイル（パスだけ）と、動かしたコマンド、Web を見た先、止められた呼び出しを
 * 集める。パスはプロジェクトのディレクトリからの相対。止められた（refusedBy がある）呼び出しは、読んだ・書いたに数えない
 */
export function traceActivity(trace: Trace, projectDir: string): { [key: string]: JsonValue } {
  const reads: string[] = [];
  const searches: string[] = [];
  const writes: string[] = [];
  const commands: string[] = [];
  const web: string[] = [];
  const refused: { tool: string; target: string; by: string }[] = [];
  for (const entry of trace.entries) {
    if (entry.kind !== "tool") continue;
    const refusedBy = entry.result?.refusedBy ?? null;
    if (refusedBy !== null) {
      refused.push({ tool: entry.tool, target: targetOf(entry, projectDir), by: refusedBy });
      continue;
    }
    if (READ_TOOLS.has(entry.tool)) reads.push(targetOf(entry, projectDir));
    else if (WRITE_TOOLS.has(entry.tool)) writes.push(targetOf(entry, projectDir));
    else if (SHELL_TOOLS.has(entry.tool)) {
      const command = inputText(entry, "command");
      if (command !== null) commands.push(command);
    } else if (SEARCH_TOOLS.has(entry.tool)) {
      const pattern = inputText(entry, "pattern") ?? "";
      const path = inputText(entry, "path");
      searches.push(path === null ? pattern : `${pattern}（${displayPath(path, projectDir)}）`);
    } else if (WEB_TOOLS.has(entry.tool)) {
      web.push(targetOf(entry, projectDir));
    }
  }
  const r = capped(reads);
  const s = capped(searches);
  const w = capped(writes);
  const cmd = commands.slice(0, MAX_ITEMS);
  const wb = capped(web);
  return {
    reads: r.items,
    searches: s.items,
    writes: w.items,
    commands: cmd,
    web: wb.items,
    refused: refused.slice(0, MAX_ITEMS),
    omitted: {
      reads: r.omitted,
      searches: s.omitted,
      writes: w.omitted,
      commands: commands.length - cmd.length,
      web: wb.omitted,
      refused: Math.max(0, refused.length - MAX_ITEMS),
      calls: trace.header.omittedCalls,
    },
  };
}

function activityOf(
  dir: string,
  attempt: AttemptRecord,
  role: "worker" | "evaluator",
  projectDir: string,
  /** 同じ役の何番目の起動か。評価役の 2 番目は、合格の後の指摘（#487） */
  nth = 0,
): { [key: string]: JsonValue } | null {
  const ref = attempt.traces.filter((t) => t.role === role)[nth];
  if (ref === undefined) return null;
  const read = readTraceFile(join(dir, ref.file));
  if (!read.ok) return { unreadable: `トレース ${ref.file} を読めません: ${read.reason}` };
  return traceActivity(read.trace, projectDir);
}

/**
 * 試行のコミットで変わったファイル（パスと、追加・変更・削除）を git の差分から決定論で求める（decisions.md
 * 「M7 #269」）。作業役がどのツール（Write・Edit・Bash のリダイレクト・スクリプト）で書いても埋まる。
 * from は前の試行の終わりの HEAD（1 回目はベースのコミット）、to はこの試行の終わりの HEAD。試行の間に worktree を
 * 戻さないので、前の試行の変更は入らない。名前の変更は削除と追加にする（承認判定の差分と同じ --no-renames）。
 * パスはリポジトリのルートからの相対（プロジェクトの外の変更も落とさない）。コミットを読めなければ理由を残す
 */
export function commitChanges(
  repoRoot: string,
  from: string,
  to: string,
): { [key: string]: JsonValue } {
  if (from === to) return { from, to, files: [], omitted: 0 };
  const result = runGit(["diff", "--name-status", "-z", "--no-renames", from, to], {
    cwd: repoRoot,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error !== undefined || result.status !== 0) {
    const reason =
      result.error?.message ?? (result.stderr || result.stdout || "").trim().split("\n")[0] ?? "";
    return { from, to, unreadable: `git diff ${from}..${to} を読めません: ${reason}` };
  }
  const files = nameStatusList(result.stdout);
  return {
    from,
    to,
    files: files.slice(0, MAX_ITEMS).map((f) => ({ path: f.path, status: f.status })),
    omitted: Math.max(0, files.length - MAX_ITEMS),
  };
}

const within = (time: string, from: string, to: string): boolean => {
  const t = Date.parse(time);
  return t >= Date.parse(from) && t <= Date.parse(to);
};

/** 試行の間に hook が止めた（observe なら止めるはずだった）操作 */
function hooksOf(
  projectDir: string,
  attempt: AttemptRecord,
  preToolUse: readonly PreToolUseHookLine[],
  stop: readonly StopHookLine[],
): JsonValue[] {
  const out: JsonValue[] = [];
  for (const line of preToolUse) {
    if (!within(line.time, attempt.startedAt, attempt.finishedAt)) continue;
    out.push({
      hook: "PreToolUse",
      at: line.time,
      role: line.role,
      tool: line.toolName,
      decision: line.decision,
      paths: [...line.hits.map((h) => h.path), ...line.secrets.map((s) => s.path)].map((path) =>
        displayPath(path, projectDir),
      ),
    });
  }
  for (const line of stop) {
    if (line.decision === "pass" || !within(line.time, attempt.startedAt, attempt.finishedAt)) {
      continue;
    }
    out.push({
      hook: "Stop",
      at: line.time,
      role: "worker",
      decision: line.decision,
      problems: line.problems.slice(0, 5).map((p) => short(p, 200) ?? ""),
    });
  }
  return out.slice(0, MAX_ITEMS);
}

function stopData(stop: StopRecord | null): JsonValue {
  if (stop === null) return null;
  return {
    checkpoint: stop.checkpoint,
    detectedAt: stop.detectedAt,
    signals: stop.signals.map((s) => ({
      source: s.source,
      by: s.by,
      at: s.at,
      issue: s.issue,
    })),
  };
}

const OKLOOM: AuditActor = { kind: "okloom" };

/** 鍵と、まだ書いていなければ組み立てる関数 */
type Candidate = { readonly key: string; readonly build: () => AuditEvent };

/** 1 回の実行の記録から組み立てられる出来事（鍵だけを先に決め、中身は書くときだけ組み立てる） */
export function runCandidates(loaded: LoadedRun, repoRoot: string): Candidate[] {
  const { run, dir } = loaded;
  const base = {
    runId: run.runId,
    issue: run.issue.number === 0 ? null : run.issue.number,
    ghsa: null,
  };
  const candidates: Candidate[] = [
    {
      key: `run:${run.runId}:started`,
      build: () => ({
        ...base,
        key: `run:${run.runId}:started`,
        type: "run_started",
        time: run.startedAt,
        actor: OKLOOM,
        pr: null,
        data: {
          title: run.issue.title,
          url: run.issue.url,
          writers:
            run.issue.writers === undefined || run.issue.writers === null
              ? null
              : { author: run.issue.writers.author, editors: [...run.issue.writers.editors] },
          base: { branch: run.base.branch, commit: run.base.commit },
          branch: run.branch,
          projectDir: run.projectDir,
          retryOf: run.retryOf,
          incident: run.incident === null ? null : { severity: run.incident.severity },
          // 起動した人（#334）。この項目を足す前の実行と採点の実行には項目を足さない
          ...(run.launchedBy === undefined || run.launchedBy === null
            ? {}
            : { launchedBy: { login: run.launchedBy.login, host: run.launchedBy.host } }),
          // 依存の脆弱性の対応（#298）。ほかの実行には項目を足さない
          ...(run.vulnerability === undefined || run.vulnerability === null
            ? {}
            : {
                vulnerability: {
                  alert: run.vulnerability.alert,
                  ghsaId: run.vulnerability.ghsaId,
                  package: run.vulnerability.package,
                  severity: run.vulnerability.severity,
                  vulnerableRange: run.vulnerability.vulnerableRange,
                  patched: run.vulnerability.patched,
                },
              }),
        },
      }),
    },
  ];
  // 作業役と評価役はプロジェクトのディレクトリで動き、PreToolUse hook もそこからの相対パスで記録するので、
  // トレースと hook の記録のパスをどの OS でも同じ基準（プロジェクトのディレクトリ）で揃える
  const projectDir = run.projectDir === "." ? run.worktree : join(run.worktree, run.projectDir);
  for (const [index, attempt] of run.attempts.entries()) {
    const key = `run:${run.runId}:attempt:${attempt.attempt}`;
    const from =
      index === 0 ? run.base.commit : (run.attempts[index - 1]?.headCommit ?? run.base.commit);
    candidates.push({
      key,
      build: () => ({
        ...base,
        key,
        type: "attempt",
        time: attempt.finishedAt,
        actor: OKLOOM,
        pr: null,
        data: {
          attempt: attempt.attempt,
          startedAt: attempt.startedAt,
          finishedAt: attempt.finishedAt,
          outcome: attempt.outcome,
          worker: {
            outcome: attempt.worker.outcome,
            reason: short(attempt.worker.reason),
            commit: attempt.headCommit,
            activity: activityOf(dir, attempt, "worker", projectDir),
            changes: commitChanges(repoRoot, from, attempt.headCommit),
          },
          gate:
            attempt.gate === null
              ? null
              : {
                  ok: attempt.gate.ok,
                  stage: attempt.gate.stage,
                  kind: attempt.gate.kind,
                  reason: short(attempt.gate.reason),
                },
          evaluator:
            attempt.evaluator === null
              ? null
              : {
                  status: attempt.evaluator.status,
                  reason: short(attempt.evaluator.reason),
                  activity: activityOf(dir, attempt, "evaluator", projectDir),
                  // 合格の後の指摘を聞いた起動（#487）。読んだパスと動かしたコマンドだけで、指摘の中身は入れない
                  ...(attempt.traces.filter((t) => t.role === "evaluator").length > 1
                    ? { followUp: activityOf(dir, attempt, "evaluator", projectDir, 1) }
                    : {}),
                },
          hooks: hooksOf(projectDir, attempt, loaded.preToolUseHook, loaded.stopHook),
        },
      }),
    });
  }
  if (run.status !== "running" && run.finishedAt !== null) {
    const key = `run:${run.runId}:finished`;
    const finishedAt = run.finishedAt;
    candidates.push({
      key,
      build: () => ({
        ...base,
        key,
        type: "run_finished",
        time: finishedAt,
        actor: OKLOOM,
        pr: run.pullRequest,
        data: {
          status: run.status,
          reason: short(run.reason),
          pullRequest: run.pullRequest,
          commits: [...run.commits],
          approval:
            run.approval === null
              ? null
              : {
                  autoMerge: run.approval.autoMerge,
                  rules: run.approval.hits.map((h) => h.rule),
                  changedFiles: run.approval.changedFiles,
                  changedLines: run.approval.changedLines,
                },
          environmentFailure:
            run.environmentFailure === null
              ? null
              : { role: run.environmentFailure.role, kind: run.environmentFailure.kind },
          quarantined: run.quarantined,
          stop: run.status === "stopped" ? stopData(run.stop) : null,
          // 依存の脆弱性の対応（#298）で、合格したコミットの lock ファイルで確かめた更新
          ...(run.vulnerability?.update === undefined || run.vulnerability.update === null
            ? {}
            : {
                vulnerabilityUpdate: {
                  package: run.vulnerability.package,
                  from: [...run.vulnerability.update.from],
                  to: [...run.vulnerability.update.to],
                  bump: run.vulnerability.update.bump,
                  fixed: run.vulnerability.update.fixed,
                },
              }),
        },
      }),
    });
  }
  const merge = run.merge;
  if (merge !== null) {
    const key = `run:${run.runId}:merge`;
    candidates.push({
      key,
      build: () => {
        const approval = merge.rounds.at(-1)?.approval ?? null;
        return {
          ...base,
          key,
          type: "merge",
          time: merge.finishedAt,
          actor: OKLOOM,
          pr: run.pullRequest,
          data: {
            status: merge.status,
            reason: short(merge.reason),
            rounds: merge.rounds.map((r) => r.outcome),
            mergeCommit: merge.mergeCommit,
            approval:
              approval === null
                ? null
                : { autoMerge: approval.autoMerge, rules: approval.hits.map((h) => h.rule) },
            afterMerge:
              merge.afterMerge === null
                ? null
                : {
                    commit: merge.afterMerge.commit,
                    ok: merge.afterMerge.gate?.ok ?? false,
                    issue: merge.afterMerge.issue,
                  },
            stop: merge.status === "stopped" ? stopData(run.stop) : null,
          },
        };
      },
    });
  }
  return candidates;
}

const ACTIVITY_TYPES: Record<PullRequestActivity["kind"], AuditEventType> = {
  MergedEvent: "pr_merged",
  ClosedEvent: "pr_closed",
  ReopenedEvent: "pr_reopened",
  LabeledEvent: "pr_labeled",
  UnlabeledEvent: "pr_unlabeled",
  PullRequestReview: "pr_reviewed",
};

/** 置き場所（GitHub・GitLab）の PR の操作を出来事にする。forge はした人の置き場所 */
export function activityEvents(
  pr: string,
  owner: { readonly runId: string; readonly issue: number | null },
  activity: readonly PullRequestActivity[],
  forge: "github" | "gitlab" = "github",
): AuditEvent[] {
  return activity.map((a) => ({
    key: `gh:${pr}:${a.id}`,
    type: ACTIVITY_TYPES[a.kind],
    time: a.at,
    actor: {
      kind: forge,
      login: a.actor?.login ?? null,
      type: a.actor?.type ?? "Unknown",
    },
    runId: owner.runId,
    issue: owner.issue,
    pr,
    ghsa: null,
    data: {
      ...(a.label === null ? {} : { label: a.label }),
      ...(a.state === null ? {} : { state: a.state }),
      ...(a.commit === null ? {} : { commit: a.commit }),
    },
  }));
}

/**
 * PR の操作をもう読まなくてよいか。マージした、または閉じた後に開き直していない PR は、それ以上の承認が
 * 起きないとみなして読まない
 */
export function pullRequestSettled(events: readonly AuditEvent[], pr: string): boolean {
  let closed = false;
  const own = events
    .filter((e) => e.pr === pr)
    .sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
  for (const event of own) {
    if (event.type === "pr_merged") return true;
    if (event.type === "pr_closed") closed = true;
    if (event.type === "pr_reopened") closed = false;
  }
  return closed;
}

export type SyncResult = {
  readonly appended: number;
  readonly warnings: readonly string[];
};

/** PR の操作を読むもの（GitHub・GitLab。テストで差し替える） */
export type ActivityReader = {
  /** 置き場所の種類（した人の書き方に使う。なければ GitHub） */
  readonly kind?: "github" | "gitlab" | "local" | undefined;
  /** PR ごとの操作か、読めなかった理由（forge.ts。まとめて読み、PR の数だけ gh を起動しない） */
  readonly pullRequestActivities: (
    prs: readonly string[],
  ) => ReadonlyMap<string, PullRequestActivity[] | ForgeError>;
};

/**
 * 実行記録と GitHub の PR の操作から、まだ書いていない出来事を監査ログに足す。forge が null なら置き場所（GitHub）は読まない。
 * 読めなかった実行記録・PR は警告にして、ほかは足す
 */
export function syncAudit(input: {
  readonly repoRoot: string;
  readonly env: NodeJS.ProcessEnv;
  readonly forge: ActivityReader | null;
}): SyncResult {
  const file = auditFileOf(input.repoRoot);
  const existing = readAuditFile(file);
  const keys = new Set(existing.lines.map((l) => l.event.key));
  const warnings: string[] = [];
  const { runs, skipped } = readRunRecords(runsDirOf(input.repoRoot));
  for (const s of skipped) {
    warnings.push(`実行記録を読み飛ばしました: ${s.runId}/${s.file}: ${s.reason}`);
  }
  const ordered = [...runs].sort((a, b) => a.run.startedAt.localeCompare(b.run.startedAt));
  const events: AuditEvent[] = [];
  for (const loaded of ordered) {
    if (loaded.run.eval !== null) continue;
    for (const candidate of runCandidates(loaded, input.repoRoot)) {
      if (!keys.has(candidate.key)) events.push(candidate.build());
    }
  }
  if (input.forge !== null) {
    const known = [...existing.lines.map((l) => l.event), ...events];
    // PR ごとに、最後にその PR を作った実行を持ち主にする
    const owners = new Map<string, { runId: string; issue: number | null }>();
    for (const loaded of ordered) {
      const { run } = loaded;
      if (run.pullRequest === null || run.eval !== null) continue;
      owners.set(run.pullRequest, {
        runId: run.runId,
        issue: run.issue.number === 0 ? null : run.issue.number,
      });
    }
    // お試しモードの手元の PR には操作の記録がないので、置き場所に聞かない（decisions.md「M7 #230」）
    const open = [...owners.keys()].filter(
      (pr) => !isLocalPullRequestUrl(pr) && !pullRequestSettled(known, pr),
    );
    const read = open.length === 0 ? new Map() : input.forge.pullRequestActivities(open);
    for (const pr of open) {
      const owner = owners.get(pr);
      const activity = read.get(pr) ?? new ForgeError("置き場所が答えを返しませんでした");
      if (owner === undefined) continue;
      if (activity instanceof ForgeError) {
        warnings.push(`${pr} の操作を置き場所から読めません: ${activity.message}`);
        continue;
      }
      for (const event of activityEvents(
        pr,
        owner,
        activity,
        input.forge.kind === "gitlab" ? "gitlab" : "github",
      )) {
        if (!keys.has(event.key)) events.push(event);
      }
    }
  }
  const redact = createAuditRedactor(input.env);
  const appended = appendAuditEvents(
    file,
    events
      .map(redact)
      .sort((a, b) => Date.parse(a.time) - Date.parse(b.time) || a.key.localeCompare(b.key)),
  );
  return { appended: appended.length, warnings };
}

/** okloom run・okloom retry の終わりに同期する。失敗しても実行の結末は変えず、警告だけを出す */
export function syncAuditAfterRun(input: {
  readonly repoRoot: string;
  readonly env: NodeJS.ProcessEnv;
  readonly repo: string | undefined;
  readonly output: Output;
  /** お試しモード（decisions.md「M7 #230」）。置き場所（GitHub）は読まない */
  readonly local?: boolean;
}): void {
  try {
    const forge =
      input.local === true
        ? null
        : openForge({ cwd: input.repoRoot, repo: input.repo, env: input.env });
    const result = syncAudit({ repoRoot: input.repoRoot, env: input.env, forge });
    for (const warning of result.warnings) {
      input.output.stderr(`okloom: 監査ログ: ${warning}\n`);
    }
  } catch (error) {
    input.output.stderr(
      `okloom: 監査ログに書けませんでした（okloom audit sync で追いつけます）: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
}

// ---- コマンドが直接足す出来事 ----

/** 手元でコマンドを動かした人（OS のユーザー名と git の user.name。緊急停止の手元の合図と同じ書き方） */
export function localActor(cwd: string): AuditActor {
  return { kind: "local", name: localStopper(cwd) };
}

/**
 * コマンド（緊急停止・再開・セキュリティ事案）が出来事を 1 つ足す。書けなくてもコマンドの結末は変えず、
 * 警告だけを出す
 */
export function recordAuditEvent(
  cwd: string,
  env: NodeJS.ProcessEnv,
  event: Omit<AuditEvent, "key" | "actor" | "time"> & { readonly key?: string },
  output: Output,
  now: Date = new Date(),
): void {
  try {
    const time = now.toISOString();
    const full: AuditEvent = {
      ...event,
      key: event.key ?? `${event.type}:${time}:${process.pid}`,
      time,
      actor: localActor(cwd),
    };
    appendAuditEvents(auditFileOf(cwd), [createAuditRedactor(env)(full)]);
  } catch (error) {
    output.stderr(
      `okloom: 監査ログに書けませんでした: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
}

const SHA256_HEX = (data: string): string => createHash("sha256").update(data).digest("hex");

/** okloom security の引数から、GHSA ID・種類・置き場所の起点・--run かを読む（形が違えば null） */
function securityInvocation(args: readonly string[]): {
  ghsaId: string;
  kind: "draft" | "fix" | "preserve" | "verify";
  root: string;
  run: boolean;
} | null {
  try {
    const { values, positionals } = parseArgs({
      args: [...args],
      options: {
        root: { type: "string" },
        repo: { type: "string" },
        run: { type: "boolean" },
        fix: { type: "boolean" },
        task: { type: "string" },
        preserve: { type: "boolean" },
        since: { type: "string" },
        "verify-evidence": { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: true,
    });
    const [ghsaId] = positionals;
    if (values.help === true || ghsaId === undefined || !GHSA_ID_PATTERN.test(ghsaId)) return null;
    const kind =
      values["verify-evidence"] === true
        ? "verify"
        : values.preserve === true
          ? "preserve"
          : values.fix === true
            ? "fix"
            : "draft";
    return { ghsaId, kind, root: resolve(values.root ?? process.cwd()), run: values.run === true };
  } catch {
    return null;
  }
}

/** 置き場所のディレクトリの中の名前（なければ空） */
function entriesOf(dir: string): Set<string> {
  try {
    return new Set(readdirSync(dir));
  } catch {
    return new Set();
  }
}

/**
 * `okloom security` を動かし、終わったら中身を出さない印だけを監査ログに足す（decisions.md「M7 #228」）。
 * 計画を見せるだけ（--run なし）の起動、引数の形が違う起動、何も作らずに断った起動（確かめる証拠がない
 * --verify-evidence を含む）は足さない。印は、置き場所に新しくできた実行
 * （`<実行 ID>/`）か採取（`evidence/<採取 ID>/`）のディレクトリから読む
 */
export async function auditSecurity(
  args: readonly string[],
  output: Output,
  run: () => number | Promise<number>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const invocation = securityInvocation(args);
  if (invocation === null || (invocation.kind !== "verify" && !invocation.run)) return run();
  let base: string;
  try {
    base = join(dirname(runsDirOf(invocation.root)), "security", invocation.ghsaId);
  } catch {
    return run();
  }
  const evidenceDir = join(base, "evidence");
  const runsBefore = entriesOf(base);
  const evidenceBefore = entriesOf(evidenceDir);
  const exitCode = await run();
  const data: { [key: string]: JsonValue } = { kind: invocation.kind, exitCode };
  let pr: string | null = null;
  let runId: string | null = null;
  if (invocation.kind === "draft" || invocation.kind === "fix") {
    const created = [...entriesOf(base)].filter((n) => !runsBefore.has(n) && n !== "evidence");
    runId = created.sort().at(-1) ?? null;
    if (runId !== null && invocation.kind === "fix") {
      try {
        const parsed = parseRunRecord(
          JSON.parse(readFileSync(join(base, runId, "run.json"), "utf8")),
        );
        if (parsed.ok) {
          data.status = parsed.value.status;
          data.fork = parsed.value.security?.fork ?? null;
          pr = parsed.value.pullRequest;
        }
      } catch {
        data.status = null;
      }
    }
  }
  if (invocation.kind === "preserve") {
    const created = [...entriesOf(evidenceDir)].filter((n) => !evidenceBefore.has(n)).sort();
    const collection = created.at(-1) ?? null;
    data.collectionId = collection;
    if (collection !== null) {
      try {
        const text = readFileSync(join(evidenceDir, collection, "manifest.json"), "utf8");
        const manifest = JSON.parse(text) as { entries?: unknown };
        data.manifestSha256 = SHA256_HEX(text);
        data.files = Array.isArray(manifest.entries) ? manifest.entries.length : null;
      } catch {
        data.manifestSha256 = null;
      }
    }
  }
  // 何も作らずに断った起動（作業役の中から・情報源がない・証拠がないなど）は残さない。手元に何も書かない決まりを守る
  const acted =
    invocation.kind === "verify"
      ? evidenceBefore.size > 0
      : invocation.kind === "preserve"
        ? data.collectionId !== null
        : runId !== null;
  if (!acted) return exitCode;
  recordAuditEvent(
    invocation.root,
    env,
    {
      type: "security",
      runId,
      issue: null,
      pr,
      ghsa: invocation.ghsaId,
      data,
    },
    output,
  );
  return exitCode;
}

// ---- 表示 ----

function actorText(actor: AuditActor): string {
  switch (actor.kind) {
    case "okloom":
      return "Okloom";
    case "github":
    case "gitlab":
      return `@${actor.login ?? "（不明）"}${actor.type === "User" ? "" : `（${actor.type}）`}`;
    case "local":
      return actor.name;
  }
}

/**
 * 緊急停止・再開の scope（github・gitlab・local）を表示の名前にする。知らない値はそのまま出す
 * （decisions.md「M7 #267」）
 */
function scopeText(value: JsonValue | undefined): string {
  const scope = str(value);
  return Object.hasOwn(STOP_SOURCE_NAMES, scope)
    ? STOP_SOURCE_NAMES[scope as keyof typeof STOP_SOURCE_NAMES]
    : scope;
}

const str = (value: JsonValue | undefined): string =>
  value === undefined || value === null
    ? ""
    : typeof value === "string"
      ? value
      : JSON.stringify(value);

const countOf = (value: JsonValue | undefined): number => (Array.isArray(value) ? value.length : 0);

/** 試行のコミットで変わったファイルの要約。この項目を足す前（M7 #269 より前）の行は「記録なし」 */
function changesText(value: JsonValue | undefined): string {
  if (value === undefined || value === null || typeof value !== "object" || Array.isArray(value)) {
    return "変えたファイル 記録なし";
  }
  const changes = value as { [key: string]: JsonValue };
  if (typeof changes.unreadable === "string") return "変えたファイル 読めない";
  const files = Array.isArray(changes.files) ? changes.files : [];
  const count = (status: string): number =>
    files.filter((f) => (f as { status?: JsonValue }).status === status).length;
  const omitted = typeof changes.omitted === "number" ? changes.omitted : 0;
  const total = files.length + omitted;
  if (total === 0) return "変えたファイル 0";
  const detail = `追加 ${count("added")}・変更 ${count("modified")}・削除 ${count("deleted")}${omitted > 0 ? `・ほか ${omitted}` : ""}`;
  return `変えたファイル ${total}（${detail}）`;
}

/** 出来事の要約（1 行） */
export function summaryOf(event: AuditEvent): string {
  const d = event.data;
  switch (event.type) {
    case "run_started": {
      const writers = d.writers as { author?: string | null } | null;
      const vulnerability = d.vulnerability as { package?: string; ghsaId?: string } | undefined;
      return `Issue を取り込んだ（書き手 ${writers === null ? "記録なし" : `@${writers.author ?? "不明"}`}${vulnerability === undefined ? "" : `、依存 ${vulnerability.package ?? ""} の脆弱性 ${vulnerability.ghsaId ?? ""}`}）`;
    }
    case "attempt": {
      const worker = (d.worker ?? {}) as { [key: string]: JsonValue };
      const activity = (worker.activity ?? {}) as { [key: string]: JsonValue };
      const gate = d.gate as { ok?: boolean; kind?: string | null } | null;
      const evaluator = d.evaluator as { status?: string } | null;
      return [
        `試行 ${str(d.attempt)}: ${str(d.outcome)}`,
        `作業役 読む ${countOf(activity.reads)}・書く ${countOf(activity.writes)}・コマンド ${countOf(activity.commands)}・${changesText(worker.changes)}`,
        `hook ${countOf(d.hooks)}`,
        `ゲート ${gate === null ? "なし" : gate.ok === true ? "合格" : `不合格（${gate.kind ?? ""}）`}`,
        `評価役 ${evaluator === null ? "なし" : (evaluator.status ?? "")}`,
      ].join("・");
    }
    case "run_finished": {
      const update = d.vulnerabilityUpdate as
        | { package?: string; from?: string[]; to?: string[] }
        | undefined;
      const updated =
        update === undefined
          ? ""
          : `・${update.package ?? ""} ${(update.from ?? []).join("・")} → ${(update.to ?? []).join("・") || "（なし）"}`;
      return `結末 ${str(d.status)}${d.reason === null ? "" : `（${str(d.reason).split("\n")[0]}）`}${updated}`;
    }
    case "merge":
      return `自動マージ ${str(d.status)}${d.mergeCommit === null ? "" : ` ${str(d.mergeCommit).slice(0, 12)}`}`;
    case "pr_merged":
      return "PR をマージした";
    case "pr_closed":
      return "PR を閉じた";
    case "pr_reopened":
      return "PR を開き直した";
    case "pr_labeled":
      return `ラベル ${str(d.label)} を付けた`;
    case "pr_unlabeled":
      return `ラベル ${str(d.label)} を外した`;
    case "pr_reviewed":
      return `レビュー ${str(d.state)}`;
    case "stop":
      return `緊急停止（${scopeText(d.scope)}）`;
    case "resume":
      return `再開（${scopeText(d.scope)}）`;
    case "security":
      return `セキュリティ事案 ${str(d.kind)}（終了コード ${str(d.exitCode)}）`;
  }
}

export function formatAuditLine(line: AuditLine): string {
  const e = line.event;
  const refs = [
    e.runId === null ? null : `実行 ${e.runId}`,
    e.issue === null ? null : `Issue #${e.issue}`,
    e.pr === null ? null : `PR ${e.pr}`,
    e.ghsa === null ? null : e.ghsa,
  ].filter((r) => r !== null);
  return `#${line.seq} ${e.time} ${e.type} ${actorText(e.actor)}${refs.length === 0 ? "" : ` [${refs.join(" ")}]`} ${summaryOf(e)}`;
}

export type AuditFilter = {
  readonly since: Date | null;
  readonly until: Date | null;
  readonly issue: number | null;
  /** PR の番号か URL */
  readonly pr: string | null;
  readonly runId: string | null;
  /** 起動した人のログイン名（#334）。省略すれば絞らない */
  readonly launchedBy?: string | null;
};

/** 実行を始めた出来事に書いた、起動した人のログイン名。なければ null */
function launchedLogin(event: AuditEvent): string | null {
  const value = event.data.launchedBy;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const login = (value as { readonly [key: string]: JsonValue }).login;
  return typeof login === "string" ? login : null;
}

/** 期間・Issue・PR・実行・起動した人で絞る */
export function filterAudit(lines: readonly AuditLine[], filter: AuditFilter): AuditLine[] {
  // 起動した人で絞るときは、その人が始めた実行の出来事だけを出す（実行の出来事は run_started で起動した人がわかる）
  const launchedRuns =
    filter.launchedBy === undefined || filter.launchedBy === null
      ? null
      : new Set(
          lines
            .filter(
              ({ event }) =>
                event.type === "run_started" &&
                event.runId !== null &&
                launchedLogin(event) === filter.launchedBy,
            )
            .map(({ event }) => event.runId),
        );
  return lines.filter(({ event }) => {
    if (launchedRuns !== null && (event.runId === null || !launchedRuns.has(event.runId))) {
      return false;
    }
    const time = Date.parse(event.time);
    if (filter.since !== null && time < filter.since.getTime()) return false;
    if (filter.until !== null && time >= filter.until.getTime()) return false;
    if (filter.issue !== null && event.issue !== filter.issue) return false;
    if (filter.runId !== null && event.runId !== filter.runId) return false;
    if (filter.pr !== null) {
      if (event.pr === null) return false;
      const wanted = filter.pr;
      if (/^\d+$/.test(wanted)) {
        if (!event.pr.endsWith(`/pull/${wanted}`)) return false;
      } else if (event.pr !== wanted.replace(/\/+$/, "")) return false;
    }
    return true;
  });
}

// ---- コマンド ----

export const AUDIT_HELP = `使い方: okloom audit <show|verify|sync> [オプション]

監査ログ（git の共通ディレクトリの下の okloom/audit/audit.jsonl）を読む・確かめる・追いつかせる。
エージェントが何を読み（パスだけ）・何を変え・どのコマンドを動かし、hook が何を止め、ゲートと評価役がどう
判定し、誰が PR をマージ・承認したかを、実行をまたいで追記だけで残す。各行は前の行のハッシュとつながる。

  show     出来事を古い順に出す
    --since <時刻>  この時刻以降の出来事（ISO 8601 か日付）
    --until <時刻>  この時刻より前の出来事
    --issue <番号>  この Issue の出来事
    --pr <番号|URL> この PR の出来事
    --run <実行 ID> この実行の出来事
    --launched-by <ログイン名>
                    この人が起動した実行の出来事（チームで使うとき。#334）
    --json          機械が読む形（行の配列）で出す
  verify   ハッシュのつなぎを確かめる（途中の書き換え・削除・入れ替えを見つける）。最後のハッシュと行の数を出す
    --expect <ハッシュ>  前に控えた最後のハッシュ（12 文字以上の先頭でもよい）が記録の中にあるかも確かめる。
                         なければ、控えた後に末尾が消されたか書き換えられた
  sync     実行記録と GitHub の PR の操作から、まだ書いていない出来事を足す（okloom run の終わりにも動く）
    --no-github     GitHub を読まない（人の承認は足さない）

終了コード: 0 = できた（verify はつなぎが正しい）、1 = 失敗（verify はつなぎに問題がある）
`;

function parseTime(value: string | undefined, name: string): Date | null {
  if (value === undefined) return null;
  const time = Date.parse(value);
  if (Number.isNaN(time)) throw new Error(`--${name} を時刻として読めません: ${value}`);
  return new Date(time);
}

/** `okloom audit` の入口 */
export function auditEntry(
  args: readonly string[],
  output: Output,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): number {
  const [sub, ...rest] = args;
  if (sub === undefined || sub === "-h" || sub === "--help") {
    output.stdout(AUDIT_HELP);
    return sub === undefined ? 1 : 0;
  }
  let values: {
    since?: string;
    until?: string;
    issue?: string;
    pr?: string;
    run?: string;
    "launched-by"?: string;
    json?: boolean;
    expect?: string;
    "no-github"?: boolean;
    help?: boolean;
  };
  try {
    ({ values } = parseArgs({
      args: rest,
      options: {
        since: { type: "string" },
        until: { type: "string" },
        issue: { type: "string" },
        pr: { type: "string" },
        run: { type: "string" },
        "launched-by": { type: "string" },
        json: { type: "boolean" },
        expect: { type: "string" },
        "no-github": { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    output.stderr(
      `okloom audit: ${error instanceof Error ? error.message : String(error)}\n\n${AUDIT_HELP}`,
    );
    return 1;
  }
  if (values.help === true) {
    output.stdout(AUDIT_HELP);
    return 0;
  }
  let file: string;
  let repoRoot: string;
  try {
    file = auditFileOf(cwd);
    repoRoot = cwd;
  } catch (error) {
    output.stderr(`okloom audit: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  try {
    if (sub === "show") return showCommand(file, values, output);
    if (sub === "verify") return verifyCommand(file, values.expect, output);
    if (sub === "sync") {
      const forge = values["no-github"] === true ? null : openForge({ cwd: repoRoot, env });
      const result = syncAudit({ repoRoot, env, forge });
      for (const warning of result.warnings) output.stderr(`okloom audit: ${warning}\n`);
      output.stdout(`監査ログに ${result.appended} 件を足しました（${file}）\n`);
      return 0;
    }
  } catch (error) {
    output.stderr(`okloom audit: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  output.stderr(`okloom audit: 不明なサブコマンドです: ${sub}\n\n${AUDIT_HELP}`);
  return 1;
}

function showCommand(
  file: string,
  values: {
    since?: string;
    until?: string;
    issue?: string;
    pr?: string;
    run?: string;
    "launched-by"?: string;
    json?: boolean;
  },
  output: Output,
): number {
  let filter: AuditFilter;
  try {
    const issue = values.issue === undefined ? null : Number(values.issue);
    if (issue !== null && (!Number.isInteger(issue) || issue < 1)) {
      throw new Error(`--issue は Issue の番号です: ${values.issue}`);
    }
    filter = {
      since: parseTime(values.since, "since"),
      until: parseTime(values.until, "until"),
      issue,
      pr: values.pr ?? null,
      runId: values.run ?? null,
      launchedBy: values["launched-by"] ?? null,
    };
  } catch (error) {
    output.stderr(`okloom audit: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  const read = readAuditFile(file);
  if (read.problems.length > 0) {
    output.stderr(
      `okloom audit: 監査ログのつなぎに ${read.problems.length} 件の問題があります。okloom audit verify で確かめてください\n`,
    );
  }
  const lines = filterAudit(read.lines, filter);
  if (values.json === true) {
    output.stdout(`${JSON.stringify(lines, null, 2)}\n`);
  } else if (lines.length === 0) {
    output.stdout("当てはまる出来事はありません\n");
  } else {
    output.stdout(lines.map((line) => `${formatAuditLine(line)}\n`).join(""));
  }
  return 0;
}

function verifyCommand(file: string, expect: string | undefined, output: Output): number {
  if (expect !== undefined && !/^[0-9a-f]{12,64}$/.test(expect)) {
    output.stderr("okloom audit: --expect には 12 文字以上の 16 進のハッシュを渡してください\n");
    return 1;
  }
  const read = readAuditFile(file);
  const problems = [...read.problems];
  if (expect !== undefined && !read.lines.some((line) => line.hash.startsWith(expect))) {
    problems.push({
      line: read.lines.length,
      reason: `控えたハッシュ ${expect} が記録にありません（控えた後に、末尾が消されたか書き換えられた）`,
    });
  }
  const last = read.lines.at(-1);
  output.stdout(
    `監査ログ: ${file}\n行の数: ${read.lines.length}\n最後のハッシュ: ${last?.hash ?? "（まだ行がありません）"}\n`,
  );
  if (problems.length === 0) {
    output.stdout("つなぎは正しいです（途中の書き換え・削除は見つかりません）\n");
    return 0;
  }
  output.stdout(
    `つなぎに問題があります（${problems.length} 件）:\n${problems.map((p) => `  ${p.line} 行目: ${p.reason}\n`).join("")}`,
  );
  return 1;
}
