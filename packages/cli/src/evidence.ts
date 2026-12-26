/**
 * セキュリティ事案の証拠の保全（docs/decisions.md「M6 #219」、docs/architecture.md の 13 章）。
 *
 * - `okloom security <GHSA ID> --preserve --run`：人が明示して起動したときだけ、設定の `investigation.sources` の
 *   情報源（調査キット。M6 #202 の書き換えるコマンドを拒む規則をそのまま使う）から読み取り専用で集め、
 *   `<git の共通ディレクトリ>/okloom/security/<GHSA ID>/evidence/<採取 ID>/` にだけ写す
 * - 伏せるのは認証情報の値と秘密の形だけ（investigation.ts の createInvestigationRedactor の secretsOnly）。
 *   IP アドレス・メールアドレスなど攻撃の痕跡は伏せない。設定の investigation.redact も当てない
 * - 範囲は調査キットより広げる：コマンドの `{since}` は `--since`（既定 7 日前）、ファイルは末尾の行数で切らずに
 *   全体を読む。上限は情報源ごと 64 MiB・全体 512 MiB で、超えたら新しい方を残し、切ったことを一覧に書く
 * - 一覧（manifest.json）に、写しごとの SHA-256・元の中身の SHA-256・集めた時刻・情報源・コマンドを書き、写しと
 *   一覧は読み取り専用にする。一覧そのものの SHA-256 は端末に出し、人に別の場所へ控えてもらう
 * - `okloom security <GHSA ID> --verify-evidence`：一覧のハッシュと写しを照らし、変わっていないかを確かめる
 * - 写しは LLM（作業役・評価役・下書きの claude）に渡さない（PreToolUse hook の matchSecurityRecords が名指しの
 *   読み取りを止める）。GitHub は読むだけ（アドバイザリーの ID を確かめるだけ）で、git も書き換えない。端末には
 *   写しの中身を出さない
 * - Okloom は写しを消さない（`okloom clean` も触らない）。消すのは人
 */

import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { Output } from "./cli.ts";
import {
  ConfigError,
  type InvestigationSettings,
  type InvestigationSource,
  type OkloomConfig,
  readConfigAtRef,
} from "./config.ts";
import { GitHub, GitHubError } from "./github.ts";
import {
  createInvestigationRedactor,
  decode,
  expandPlaceholders,
  type InvestigationStatus,
  keepTail,
  type Raw,
  runSourceCommand,
  TailBuffer,
} from "./investigation.ts";
import { mkdirPrivate } from "./private-dir.ts";
import { inspectRepository } from "./readiness.ts";
import { newRunId } from "./run.ts";
import { GHSA_ID_PATTERN, parseAdvisory, securityDirOf, startedInsideRunner } from "./security.ts";
import { securityForgeRefusal } from "./security-forge.ts";

/** 置き場所（okloom/security/<GHSA ID>/）の下の、写しを置くディレクトリの名前 */
export const EVIDENCE_DIR = "evidence";
/** 採取ごとの一覧 */
export const EVIDENCE_MANIFEST = "manifest.json";
export const EVIDENCE_MANIFEST_VERSION = 1;
/** `--since` がないときの範囲（日） */
export const DEFAULT_EVIDENCE_SINCE_DAYS = 7;
/** 情報源ごとの上限（伏せた後のバイト） */
export const EVIDENCE_MAX_BYTES = 64 * 1024 * 1024;
/** 全体の上限 */
export const EVIDENCE_MAX_TOTAL_BYTES = 512 * 1024 * 1024;
/** 伏せると長さが変わるので、上限より少し多めに読む */
const READ_MARGIN = 1024 * 1024;
/** ファイルを読む単位 */
const CHUNK = 1024 * 1024;

/** 一覧の情報源ごとの記録 */
export type EvidenceEntry = {
  readonly id: string;
  readonly kind: "command" | "file";
  /** コマンドなら起動した argv（`{since}`・`{until}` を置き換えたもの）。ファイルなら null */
  readonly command: readonly string[] | null;
  /** ファイルなら読んだファイルの絶対パス。コマンドなら null */
  readonly file: string | null;
  /** この情報源を集め始めた時刻 */
  readonly collectedAt: string;
  readonly status: InvestigationStatus;
  readonly detail: string | null;
  /** 写しのファイル名（`<id>.txt`）。集めなかった（skipped）なら null */
  readonly copy: string | null;
  /** 読んだ大きさ（コマンドは標準出力と標準エラー出力、ファイルは全体。伏せる前） */
  readonly originalBytes: number;
  /** 読んだもの（コマンドは標準出力、ファイルは全体）の SHA-256。読めなければ null */
  readonly originalSha256: string | null;
  /** 写しの大きさ（伏せて切り詰めた後） */
  readonly bytes: number;
  /** 写しの SHA-256。写しがなければ null */
  readonly sha256: string | null;
  readonly truncated: boolean;
  /** 伏せた数（種類ごと。credential と secret だけ。数え方は investigation.ts の redactions と同じ） */
  readonly redactions: Readonly<Record<string, number>>;
};

export type EvidenceManifest = {
  readonly version: number;
  readonly ghsaId: string;
  readonly collectionId: string;
  readonly collectedAt: string;
  /** コマンドの `{since}`・`{until}` */
  readonly since: string;
  readonly until: string;
  readonly host: string;
  /** コマンドを起動し、相対パスのファイルを読んだディレクトリ */
  readonly projectDir: string;
  /** 設定を読んだコミット */
  readonly commit: string;
  readonly redaction: string;
  readonly maxBytes: number;
  readonly maxTotalBytes: number;
  readonly totalBytes: number;
  readonly entries: readonly EvidenceEntry[];
};

export const EVIDENCE_REDACTION_NOTE =
  "認証情報の値（情報源の credentials と、名前が秘密らしい環境変数の値）と秘密の形だけを [REDACTED:<種類>] に伏せた。IP アドレス・メールアドレスなどは伏せていない";

const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

/** ファイルを全体読み、SHA-256 を数えながら末尾 limit バイトを残す */
function readWholeFile(path: string, limit: number): Raw {
  try {
    const size = statSync(path).size;
    const tail = new TailBuffer(limit);
    const hash = createHash("sha256");
    const fd = openSync(path, "r");
    try {
      const buffer = Buffer.alloc(CHUNK);
      for (;;) {
        const n = readSync(fd, buffer, 0, CHUNK, null);
        if (n === 0) break;
        const chunk = Buffer.from(buffer.subarray(0, n));
        hash.update(chunk);
        tail.push(chunk);
      }
    } finally {
      closeSync(fd);
    }
    const bytes = tail.bytes();
    const cut = tail.total > bytes.length;
    let text = decode(bytes);
    // 途中から読んだなら、最初の行は欠けているので捨てる
    if (cut) text = text.slice(text.indexOf("\n") + 1);
    return {
      status: "ok",
      detail: null,
      text,
      originalBytes: Math.max(size, tail.total),
      cut,
      originalSha256: hash.digest("hex"),
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      status: "error",
      detail: `読めません（${code ?? (error as Error).message}）`,
      text: "",
      originalBytes: 0,
      cut: false,
      originalSha256: "",
    };
  }
}

export type EvidenceCollectOptions = {
  readonly settings: InvestigationSettings;
  /** コマンドを起動し、相対パスのファイルを読むディレクトリ */
  readonly cwd: string;
  /** ランナーの環境（認証情報を含む）。情報源のコマンドにだけ渡す */
  readonly env: NodeJS.ProcessEnv;
  readonly since: Date;
  readonly now?: Date;
  readonly maxBytes?: number;
  readonly maxTotalBytes?: number;
};

export type CollectedEvidence = {
  readonly collectedAt: string;
  readonly since: string;
  readonly until: string;
  readonly maxBytes: number;
  readonly maxTotalBytes: number;
  readonly totalBytes: number;
  readonly entries: readonly EvidenceEntry[];
  /** 写し（名前は `<id>.txt`） */
  readonly files: readonly { readonly name: string; readonly content: string }[];
};

/** 写す元の説明（argv か絶対パス） */
export function evidenceTarget(
  source: InvestigationSource,
  cwd: string,
  since: Date,
  until: Date,
): { readonly command: string[] | null; readonly file: string | null } {
  return source.kind === "command"
    ? { command: expandPlaceholders(source.command, since, until), file: null }
    : { command: null, file: isAbsolute(source.file) ? source.file : resolve(cwd, source.file) };
}

/** 情報源から集め、認証情報の値と秘密の形だけを伏せる。伏せる前の中身はディスクに書かない */
export async function collectEvidence(options: EvidenceCollectOptions): Promise<CollectedEvidence> {
  const { settings, cwd, env, since } = options;
  const until = options.now ?? new Date();
  const maxBytes = options.maxBytes ?? EVIDENCE_MAX_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? EVIDENCE_MAX_TOTAL_BYTES;
  const redact = createInvestigationRedactor(settings, env, { secretsOnly: true });
  let remaining = maxTotalBytes;
  let total = 0;
  const entries: EvidenceEntry[] = [];
  const files: { name: string; content: string }[] = [];
  for (const source of settings.sources) {
    const target = evidenceTarget(source, cwd, since, until);
    const startedAt = new Date().toISOString();
    if (remaining <= 0) {
      entries.push({
        id: source.id,
        kind: source.kind,
        ...target,
        collectedAt: startedAt,
        status: "skipped",
        detail: `全体の上限（${maxTotalBytes} バイト）に達したので集めていません`,
        copy: null,
        originalBytes: 0,
        originalSha256: null,
        bytes: 0,
        sha256: null,
        truncated: true,
        redactions: {},
      });
      continue;
    }
    const limit = maxBytes + READ_MARGIN;
    const raw =
      source.kind === "command"
        ? await runSourceCommand(source, cwd, env, { since, until, limit })
        : readWholeFile(target.file as string, limit);
    const redacted = redact(raw.text);
    const detail = raw.detail === null ? null : redact(raw.detail).text;
    const cap = Math.min(maxBytes, remaining);
    const kept = keepTail(redacted.text, cap);
    const bytes = Buffer.byteLength(kept.text, "utf8");
    total += bytes;
    remaining = kept.truncated && cap < maxBytes ? 0 : remaining - bytes;
    const name = `${source.id}.txt`;
    files.push({ name, content: kept.text });
    entries.push({
      id: source.id,
      kind: source.kind,
      ...target,
      collectedAt: startedAt,
      status: raw.status,
      detail,
      copy: name,
      originalBytes: raw.originalBytes,
      originalSha256: raw.originalSha256 === "" ? null : raw.originalSha256,
      bytes,
      sha256: sha256(Buffer.from(kept.text, "utf8")),
      truncated: raw.cut || kept.truncated,
      redactions: redacted.counts,
    });
  }
  return {
    collectedAt: until.toISOString(),
    since: since.toISOString(),
    until: until.toISOString(),
    maxBytes,
    maxTotalBytes,
    totalBytes: total,
    entries,
    files,
  };
}

/**
 * 写しと一覧を dir（新しく作る）に書き、読み取り専用にする。既にあれば書かない（上書きしない）。
 * 返すのは一覧のファイルの SHA-256
 */
export function writeEvidence(
  dir: string,
  collected: CollectedEvidence,
  meta: Pick<EvidenceManifest, "ghsaId" | "collectionId" | "projectDir" | "commit">,
): { readonly manifest: EvidenceManifest; readonly manifestSha256: string } {
  mkdirPrivate(dir);
  for (const file of collected.files) {
    writeFileSync(join(dir, file.name), file.content, { flag: "wx", mode: 0o400 });
  }
  const manifest: EvidenceManifest = {
    version: EVIDENCE_MANIFEST_VERSION,
    ghsaId: meta.ghsaId,
    collectionId: meta.collectionId,
    collectedAt: collected.collectedAt,
    since: collected.since,
    until: collected.until,
    host: hostname(),
    projectDir: meta.projectDir,
    commit: meta.commit,
    redaction: EVIDENCE_REDACTION_NOTE,
    maxBytes: collected.maxBytes,
    maxTotalBytes: collected.maxTotalBytes,
    totalBytes: collected.totalBytes,
    entries: collected.entries,
  };
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  writeFileSync(join(dir, EVIDENCE_MANIFEST), text, { flag: "wx", mode: 0o400 });
  return { manifest, manifestSha256: sha256(text) };
}

export type EvidenceVerification = {
  readonly collectionId: string;
  /** 一覧のファイルの SHA-256。読めなければ null */
  readonly manifestSha256: string | null;
  /** 照らした写しの数 */
  readonly checked: number;
  /** 食い違い。空なら変わっていない */
  readonly problems: readonly string[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 採取 1 つ（evidence/<採取 ID>/）の一覧と写しを照らす */
export function verifyCollection(dir: string, collectionId: string): EvidenceVerification {
  const problems: string[] = [];
  const manifestPath = join(dir, EVIDENCE_MANIFEST);
  let text: string;
  try {
    text = readFileSync(manifestPath, "utf8");
  } catch (error) {
    return {
      collectionId,
      manifestSha256: null,
      checked: 0,
      problems: [`一覧（${EVIDENCE_MANIFEST}）を読めません: ${(error as Error).message}`],
    };
  }
  const manifestSha256 = sha256(text);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { collectionId, manifestSha256, checked: 0, problems: ["一覧が JSON ではありません"] };
  }
  if (
    !isRecord(parsed) ||
    parsed.version !== EVIDENCE_MANIFEST_VERSION ||
    parsed.collectionId !== collectionId ||
    !Array.isArray(parsed.entries)
  ) {
    return {
      collectionId,
      manifestSha256,
      checked: 0,
      problems: ["一覧の形が違います（版・採取 ID・entries）"],
    };
  }
  const listed = new Set<string>([EVIDENCE_MANIFEST]);
  let checked = 0;
  for (const entry of parsed.entries) {
    if (!isRecord(entry)) {
      problems.push("一覧の entries に形の違う項目があります");
      continue;
    }
    if (entry.copy === null) continue;
    if (typeof entry.copy !== "string" || typeof entry.sha256 !== "string") {
      problems.push(`一覧の ${String(entry.id)} に写しの名前か SHA-256 がありません`);
      continue;
    }
    listed.add(entry.copy);
    const path = join(dir, entry.copy);
    if (!existsSync(path)) {
      problems.push(`${entry.copy} がありません`);
      continue;
    }
    checked++;
    const actual = sha256(readFileSync(path));
    if (actual !== entry.sha256) {
      problems.push(
        `${entry.copy} の SHA-256 が一覧と違います（一覧 ${entry.sha256}、いま ${actual}）`,
      );
    }
  }
  for (const name of readdirSync(dir)) {
    if (!listed.has(name)) problems.push(`一覧にないファイルがあります: ${name}`);
  }
  return { collectionId, manifestSha256, checked, problems };
}

/** 置き場所（okloom/security/<GHSA ID>）の下の採取をすべて照らす。採取の古い順 */
export function verifyEvidence(securityDir: string): EvidenceVerification[] {
  const root = join(securityDir, EVIDENCE_DIR);
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .map((name) => verifyCollection(join(root, name), name));
}

/** `--since` の値を読む。なければ既定（7 日前）。未来と読めない値は理由を返す */
export function parseSince(
  value: string | undefined,
  now: Date,
): { ok: true; since: Date } | { ok: false; reason: string } {
  if (value === undefined) {
    return {
      ok: true,
      since: new Date(now.getTime() - DEFAULT_EVIDENCE_SINCE_DAYS * 24 * 3_600_000),
    };
  }
  const since = new Date(value);
  if (Number.isNaN(since.getTime())) {
    return {
      ok: false,
      reason: `--since は時刻（例 2026-12-01T00:00:00Z）で渡してください: ${value}`,
    };
  }
  if (since.getTime() >= now.getTime()) {
    return { ok: false, reason: `--since が今より後です: ${value}` };
  }
  return { ok: true, since };
}

const describeTarget = (target: {
  readonly command: readonly string[] | null;
  readonly file: string | null;
}): string =>
  target.command !== null
    ? `コマンド ${JSON.stringify(target.command)}`
    : `ファイル ${JSON.stringify(target.file)}（全体）`;

export type PreserveOptions = {
  readonly ghsaId: string;
  readonly root: string;
  readonly run: boolean;
  readonly since?: string | undefined;
  readonly repo?: string | undefined;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
};

/** `okloom security <GHSA ID> --preserve [--run]` */
export async function securityPreserveCommand(
  options: PreserveOptions,
  output: Output,
): Promise<number> {
  const env = options.env ?? process.env;
  const now = options.now ?? new Date();
  const say = (text: string): void => output.stderr(`okloom security: ${text}\n`);
  if (startedInsideRunner(env)) {
    say("作業役・評価役の中からは動かしません。人が手元で起動してください");
    return 1;
  }
  if (!GHSA_ID_PATTERN.test(options.ghsaId)) {
    say(`アドバイザリーの ID は GHSA-xxxx-xxxx-xxxx の形で渡してください: ${options.ghsaId}`);
    return 1;
  }
  const since = parseSince(options.since, now);
  if (!since.ok) {
    say(since.reason);
    return 1;
  }
  const info = inspectRepository(options.root);
  if (!info.ok) {
    say(info.reason);
    return 1;
  }
  // GitLab のプロジェクトでは、設定も読まずに理由を示して止まる（security-forge.ts）
  const refusal = securityForgeRefusal(info.top, env);
  if (refusal !== null) {
    say(refusal);
    return 1;
  }
  let config: OkloomConfig;
  try {
    config = readConfigAtRef({ repoDir: info.top, ref: info.commit, projectDir: info.rootInRepo });
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    say(error.message);
    return 1;
  }
  const settings = config.investigation;
  if (settings === null || settings.sources.length === 0) {
    say(
      "設定の investigation.sources に情報源がありません。写す情報源（コマンドとファイル）を .okloom/config.json に書いてください",
    );
    return 1;
  }
  // アドバイザリーは ID を確かめるためだけに読む（読むだけの gh）。状態は問わない
  const github = new GitHub({ cwd: info.top, repo: options.repo, env, readOnly: true });
  let ghsaId: string;
  try {
    const parsed = parseAdvisory(github.securityAdvisory(options.ghsaId));
    if (!parsed.ok) {
      say(parsed.reason);
      return 1;
    }
    ghsaId = parsed.value.ghsaId;
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    say(
      `アドバイザリーを読めません（読めるのはリポジトリの管理者・セキュリティ管理者・協力者だけ）: ${error.message}`,
    );
    return 1;
  }
  let securityDir: string;
  try {
    securityDir = securityDirOf(info.top, ghsaId);
  } catch (error) {
    say(error instanceof Error ? error.message : String(error));
    return 1;
  }
  const projectDir = resolve(info.top, info.rootInRepo);
  const evidenceRoot = join(securityDir, EVIDENCE_DIR);
  output.stdout(
    [
      `アドバイザリー: ${ghsaId}`,
      `写しの置き場所: ${evidenceRoot}（git の管理外。手元だけ）`,
      `範囲: コマンドの {since} は ${since.since.toISOString()}、{until} は集める時刻。ファイルは全体`,
      `上限: 情報源ごと ${EVIDENCE_MAX_BYTES} バイト・全体 ${EVIDENCE_MAX_TOTAL_BYTES} バイト（超えたら新しい方を残す）`,
      "伏せるもの: 認証情報の値と秘密の形だけ（IP アドレス・メールアドレスなどは伏せない）",
      "情報源:",
      ...settings.sources.map(
        (source) =>
          `  - ${source.id}: ${describeTarget(evidenceTarget(source, projectDir, since.since, now))}`,
      ),
      "",
    ].join("\n"),
  );
  if (!options.run) {
    output.stdout(
      [
        "--run を付けると、情報源から読み取り専用で集め、置き場所の <採取 ID>/ に写しと一覧（manifest.json。写しごとの SHA-256）を書きます。",
        "GitHub には何も書かず、git も書き換えません。写しは LLM に渡しません。",
        "",
        "計画だけを示しました（何も書いていません）。",
        "",
      ].join("\n"),
    );
    return 0;
  }
  const collectionId = newRunId(now);
  const dir = join(evidenceRoot, collectionId);
  const collected = await collectEvidence({
    settings,
    cwd: projectDir,
    env,
    since: since.since,
    now,
  });
  const written = writeEvidence(dir, collected, {
    ghsaId,
    collectionId,
    projectDir,
    commit: info.commit,
  });
  output.stdout(
    [
      `写しを書きました: ${dir}`,
      ...written.manifest.entries.map(
        (entry) =>
          `  - ${entry.id}: ${entry.status}${entry.detail === null ? "" : `（${entry.detail}）`}・${entry.bytes} バイト${entry.truncated ? "・切り詰めあり" : ""}${entry.sha256 === null ? "" : `・SHA-256 ${entry.sha256}`}`,
      ),
      "",
      `一覧（${EVIDENCE_MANIFEST}）の SHA-256: ${written.manifestSha256}`,
      "  この値を、このマシンの外（手元のメモ・アドバイザリーの非公開のやりとりなど）に控えてください。一覧ごと書き換えられても見分けられます",
      `  変わっていないかは okloom security ${ghsaId} --verify-evidence で確かめられます`,
      "  写しは攻撃の痕跡を伏せずに残しています。公開の場所や LLM に渡さないでください。Okloom は写しを消しません",
      "",
    ].join("\n"),
  );
  return 0;
}

export type VerifyOptions = {
  readonly ghsaId: string;
  readonly root: string;
  readonly env?: NodeJS.ProcessEnv;
};

/** `okloom security <GHSA ID> --verify-evidence`。GitHub にも問い合わせず、手元の写しだけを照らす */
export function securityVerifyEvidenceCommand(options: VerifyOptions, output: Output): number {
  const env = options.env ?? process.env;
  const say = (text: string): void => output.stderr(`okloom security: ${text}\n`);
  if (startedInsideRunner(env)) {
    say("作業役・評価役の中からは動かしません。人が手元で起動してください");
    return 1;
  }
  if (!GHSA_ID_PATTERN.test(options.ghsaId)) {
    say(`アドバイザリーの ID は GHSA-xxxx-xxxx-xxxx の形で渡してください: ${options.ghsaId}`);
    return 1;
  }
  let securityDir: string;
  try {
    securityDir = securityDirOf(options.root, options.ghsaId);
  } catch (error) {
    say(error instanceof Error ? error.message : String(error));
    return 1;
  }
  const results = verifyEvidence(securityDir);
  if (results.length === 0) {
    say(`写しがありません: ${join(securityDir, EVIDENCE_DIR)}`);
    return 1;
  }
  const lines: string[] = [];
  for (const result of results) {
    lines.push(
      `${result.collectionId}: ${result.problems.length === 0 ? "変わっていません" : "食い違いがあります"}（写し ${result.checked} 件）`,
      `  一覧の SHA-256: ${result.manifestSha256 ?? "読めません"}（控えた値と同じかを確かめてください）`,
      ...result.problems.map((problem) => `  - ${problem}`),
    );
  }
  output.stdout(`${lines.join("\n")}\n`);
  return results.every((result) => result.problems.length === 0) ? 0 : 1;
}
