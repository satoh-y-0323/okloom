/**
 * 起動のたびに、動いている okloom の版が脆弱性のある版に当たっていないかを npm のレジストリの deprecate の情報で確かめる
 * （docs/decisions.md「#155」）。`npm deprecate` の警告は入れるときにしか出ないので、無人で動かしている利用者に届けるため。
 *
 * - 当たったら、リポジトリを書き換えたり push したりする操作（`commandAccess` が write）を止め、読むだけの操作は警告して続ける
 * - 確かめた結果は 1 日覚え、その間は問い合わせない。書き換える操作の前だけは毎回確かめ直す
 * - 届かない・遅いときは止めずに続ける（前に当たった結果を覚えていれば、それを使う）。確かめを切る手段は作らない
 *
 * 問い合わせ先は環境変数 `OKLOOM_NPM_REGISTRY`（なければ npm の公開レジストリ）。`OKLOOM_GH` と同じくテストで差し替えるためのもの。
 * `file:` の URL も受け付け、`<URL>/okloom/<版>` のファイルを応答として読む（ないときは 404 と同じ）。
 * 覚える場所は Okloom のホーム（`OKLOOM_HOME`、なければ `~/.okloom`）の下の `cache/version-check.json`。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PACKAGE_NAME,
  PLUGIN_UPDATE_COMMANDS,
  parseSecurityDeprecation,
  SECURITY_PREFIX,
} from "./deprecation.ts";

export const DEFAULT_REGISTRY = "https://registry.npmjs.org/";
/** 問い合わせの時間の上限。届かないときに起動を大きく遅らせない */
export const CHECK_TIMEOUT_MS = 3000;
/** 確かめた結果を覚えておく長さ（1 日） */
export const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CACHE_FILE = "version-check.json";
const CACHE_FORMAT = 1;

export type VersionStatus =
  /** 公開されていて、deprecate が付いていない */
  | { readonly kind: "current" }
  /** レジストリにない版（開発中の版・公開前の版）。deprecate は付けようがないので当たらない */
  | { readonly kind: "unpublished" }
  /** 脆弱性の文（`SECURITY_PREFIX` で始まる）の deprecate が付いている。形が崩れていれば ID などは null */
  | {
      readonly kind: "vulnerable";
      readonly message: string;
      readonly id: string | null;
      readonly fixed: string | null;
      readonly advisory: string | null;
    }
  /** 脆弱性ではない理由の deprecate が付いている */
  | { readonly kind: "deprecated"; readonly message: string };

export type Lookup =
  | { readonly ok: true; readonly status: VersionStatus }
  | { readonly ok: false; readonly reason: string };

/** 操作の種類。write はリポジトリ・git・GitHub に書くか claude を起動する操作、read は表示するだけの操作 */
export type Access = "write" | "read";

/** deprecate の文を見分ける。空の文は付いていないのと同じ（npm undeprecate の後） */
export function classifyDeprecation(deprecated: unknown): VersionStatus {
  if (typeof deprecated !== "string" || deprecated.trim() === "") return { kind: "current" };
  const message = deprecated.trim();
  if (!message.startsWith(SECURITY_PREFIX)) return { kind: "deprecated", message };
  const parsed = parseSecurityDeprecation(message);
  return {
    kind: "vulnerable",
    message,
    id: parsed?.id ?? null,
    fixed: parsed?.fixed ?? null,
    advisory: parsed?.advisory ?? null,
  };
}

function errorText(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") return "時間切れ";
    const cause = (error as { cause?: unknown }).cause;
    return cause instanceof Error ? `${error.message}: ${cause.message}` : error.message;
  }
  return String(error);
}

function fromManifest(text: string): Lookup {
  let manifest: unknown;
  try {
    manifest = JSON.parse(text);
  } catch {
    return { ok: false, reason: "応答が JSON ではありません" };
  }
  if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) {
    return { ok: false, reason: "応答の形が違います" };
  }
  return {
    ok: true,
    status: classifyDeprecation((manifest as { deprecated?: unknown }).deprecated),
  };
}

/** レジストリに、この版の情報（`<レジストリ>/okloom/<版>`）を問い合わせる */
export async function lookupVersion(
  registry: string,
  version: string,
  timeoutMs: number,
): Promise<Lookup> {
  let url: URL;
  try {
    const base = registry.endsWith("/") ? registry : `${registry}/`;
    url = new URL(`${PACKAGE_NAME}/${encodeURIComponent(version)}`, base);
  } catch {
    return { ok: false, reason: `レジストリの URL を読めません: ${registry}` };
  }
  if (url.protocol === "file:") {
    try {
      return fromManifest(await readFile(fileURLToPath(url), "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { ok: true, status: { kind: "unpublished" } };
      }
      return { ok: false, reason: errorText(error) };
    }
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return { ok: false, reason: `レジストリの URL を読めません: ${registry}` };
  }
  try {
    const response = await fetch(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 404) {
      await response.body?.cancel();
      return { ok: true, status: { kind: "unpublished" } };
    }
    if (!response.ok) {
      await response.body?.cancel();
      return { ok: false, reason: `HTTP ${response.status}` };
    }
    return fromManifest(await response.text());
  } catch (error) {
    return { ok: false, reason: errorText(error) };
  }
}

/**
 * 結果を覚えるディレクトリ。Okloom のホーム（`OKLOOM_HOME`、なければ `~/.okloom`。worktree の置き場所と同じ。
 * docs/decisions.md「M1 #22」）の下の `cache/`。ホームのディレクトリはどの OS でも書ける
 */
export function cacheDirFor(env: NodeJS.ProcessEnv, home: string = homedir()): string {
  return join(env.OKLOOM_HOME || join(home, ".okloom"), "cache");
}

export function registryFor(env: NodeJS.ProcessEnv): string {
  const own = env.OKLOOM_NPM_REGISTRY;
  return own !== undefined && own !== "" ? own : DEFAULT_REGISTRY;
}

type CacheEntry = {
  readonly version: string;
  readonly registry: string;
  readonly checkedAt: number;
  readonly status: VersionStatus;
};

const STATUS_KINDS = new Set(["current", "unpublished", "vulnerable", "deprecated"]);

function readCache(file: string, version: string, registry: string): CacheEntry | null {
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof value !== "object" || value === null) return null;
    const entry = value as Record<string, unknown>;
    const status = entry.status as Record<string, unknown> | null;
    if (
      entry.format !== CACHE_FORMAT ||
      entry.version !== version ||
      entry.registry !== registry ||
      typeof entry.checkedAt !== "string" ||
      typeof status !== "object" ||
      status === null ||
      !STATUS_KINDS.has(String(status.kind))
    ) {
      return null;
    }
    const checkedAt = Date.parse(entry.checkedAt);
    if (Number.isNaN(checkedAt)) return null;
    // 文は覚えたものを信じず、もう一度見分け直す（ファイルが書き換えられても形の崩れた結果にしない）
    const kind = status.kind;
    const restored: VersionStatus =
      kind === "current" || kind === "unpublished"
        ? { kind }
        : classifyDeprecation(typeof status.message === "string" ? status.message : "");
    if (restored.kind !== kind) return null;
    return { version, registry, checkedAt, status: restored };
  } catch {
    return null;
  }
}

function writeCache(file: string, entry: CacheEntry): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    writeFileSync(
      temporary,
      `${JSON.stringify(
        {
          format: CACHE_FORMAT,
          package: PACKAGE_NAME,
          version: entry.version,
          registry: entry.registry,
          checkedAt: new Date(entry.checkedAt).toISOString(),
          status: entry.status,
        },
        null,
        2,
      )}\n`,
    );
    renameSync(temporary, file);
  } catch {
    // 覚えられなくても、次の起動で問い合わせ直すだけなので続ける
  }
}

export type VersionCheckOptions = {
  readonly version: string;
  readonly access: Access;
  readonly registry: string;
  readonly cacheDir: string;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  readonly lookup?: (registry: string, version: string, timeoutMs: number) => Promise<Lookup>;
};

export type VersionCheck = {
  /** false なら操作を止める */
  readonly proceed: boolean;
  /** 標準エラーに出す文（なければ空） */
  readonly message: string;
  /** 見分けた結果。届かず、覚えた結果もなければ null */
  readonly status: VersionStatus | null;
  /** 問い合わせたか（覚えた結果を使ったなら false） */
  readonly queried: boolean;
};

const UPGRADE = `npm install -g ${PACKAGE_NAME}@latest、プラグインは ${PLUGIN_UPDATE_COMMANDS.join(" と ")}`;

function decide(
  status: VersionStatus,
  version: string,
  access: Access,
  queried: boolean,
): VersionCheck {
  if (status.kind === "current" || status.kind === "unpublished") {
    return { proceed: true, message: "", status, queried };
  }
  if (status.kind === "deprecated") {
    return {
      proceed: true,
      message: `okloom: この版（${PACKAGE_NAME} ${version}）は npm で非推奨になっています: ${status.message}\n`,
      status,
      queried,
    };
  }
  const lines = [
    `okloom: この版（${PACKAGE_NAME} ${version}）には脆弱性があります${status.id === null ? "" : `（${status.id}）`}。`,
    status.fixed === null
      ? `  上げ方: ${UPGRADE}`
      : `  上げる先: ${PACKAGE_NAME} ${status.fixed} 以降（${UPGRADE}）`,
    status.advisory === null
      ? `  npm の deprecate の文: ${status.message}`
      : `  詳しく: ${status.advisory}`,
    access === "write"
      ? "  リポジトリを書き換える操作なので止めました。上げてから動かし直してください。"
      : "  読むだけの操作なので続けます。書き換える操作（run・retry など）は上げるまで止まります。",
  ];
  return { proceed: access !== "write", message: `${lines.join("\n")}\n`, status, queried };
}

/**
 * 自分の版を確かめ、続けてよいかと出す文を決める。
 * 読むだけの操作は 1 日以内に覚えた結果があれば問い合わせない。書き換える操作は毎回問い合わせる。
 */
export async function checkOwnVersion(options: VersionCheckOptions): Promise<VersionCheck> {
  const now = options.now ?? Date.now;
  const file = join(options.cacheDir, CACHE_FILE);
  const cached = readCache(file, options.version, options.registry);
  const at = now();
  if (
    options.access === "read" &&
    cached !== null &&
    cached.checkedAt <= at &&
    at - cached.checkedAt < CACHE_TTL_MS
  ) {
    return decide(cached.status, options.version, options.access, false);
  }
  const lookup = options.lookup ?? lookupVersion;
  const result = await lookup(
    options.registry,
    options.version,
    options.timeoutMs ?? CHECK_TIMEOUT_MS,
  );
  if (result.ok) {
    writeCache(file, {
      version: options.version,
      registry: options.registry,
      checkedAt: now(),
      status: result.status,
    });
    return decide(result.status, options.version, options.access, true);
  }
  // 届かないときは止めずに続ける。ただし前に脆弱性が当たっていれば、古くてもその結果を使う（deprecate は普通は外さない）
  if (cached !== null && cached.status.kind === "vulnerable") {
    return decide(cached.status, options.version, options.access, true);
  }
  return {
    proceed: true,
    message:
      options.access === "write"
        ? `okloom: 脆弱性のある版かを npm のレジストリで確かめられませんでした（${result.reason}）。止めずに続けます。\n`
        : "",
    status: null,
    queried: true,
  };
}

const HELP_FLAGS = new Set(["-h", "--help"]);

/**
 * コマンドの引数から、書き換える操作か読むだけの操作かを決める。迷うものは write に倒す。
 * write：Issue・PR・ブランチ・worktree・ファイルを作る・変える・消すか、claude を起動する操作。
 */
export function commandAccess(args: readonly string[]): Access {
  const [command, ...rest] = args;
  if (command === undefined || command.startsWith("-")) return "read";
  if (rest.some((arg) => HELP_FLAGS.has(arg))) return "read";
  const has = (flag: string) => rest.includes(flag);
  switch (command) {
    case "baseline":
    case "ready":
    case "metrics":
    // 手元の実行記録を読み、印のファイルに書き足すだけ（#474）
    case "noticed":
    case "failures":
    // 監査ログは手元のファイルに足すだけで、リポジトリと GitHub は書き換えない（M7 #228）
    case "audit":
      return "read";
    // 緊急停止は止める合図を置くだけで、脆弱性のある版でも止められるようにする（M7 #227）。再開は書き換える側
    case "stop":
      return "read";
    case "resume":
      return "write";
    // ページは手元のファイル（HTML と JSON）を書くだけ。send は組織のダッシュボードのリポジトリに push する（#349）
    case "dashboard":
      return rest[0] === "send" && !has("--dry-run") ? "write" : "read";
    case "rules":
      return rest[0] === "check" || !has("--run") ? "read" : "write";
    // 組織パックは、見るだけの show・validate のほかは、写しか設定を書き換える（M7 #236・#447）
    case "pack":
      return ["add", "update", "rollback", "prune"].includes(rest[0] ?? "") ? "write" : "read";
    // 性能の改善案は、--run で Issue を作るときだけ書き換える（#306）
    case "perf":
      return rest[0] === "propose" && has("--run") ? "write" : "read";
    // PoC の試作を push し、Issue と PR に書く。poc smoke は検証ゲートが試作の中で動かす内部のコマンド（#344）
    case "poc":
      return rest[0] === "smoke" ? "read" : "write";
    // 技術選定は Issue にコメントし、PoC の Issue と PR を作る（#345）
    case "tech":
      return "write";
    case "misses":
    // 効かない指示を削る案は、--run で採点して PR を作るときだけ書き換える（#350）
    case "prune":
    case "incident-cases":
    case "security":
      return has("--run") ? "write" : "read";
    case "clean":
      return has("--dry-run") ? "read" : "write";
    case "init": {
      if (has("--run") || has("--confirm")) return "write";
      if (has("--packs") || has("--commands") || has("--baseline") || has("--project-layer")) {
        return "read";
      }
      // 計画の表示と、検証ゲートの中の確かめ（docs/decisions.md「#432」）
      if (has("--first-e2e") || has("--first-e2e-verify")) return "read";
      // 検出だけの init は .okloom/stack.json を書く。--dry-run なら書かない
      return has("--dry-run") ? "read" : "write";
    }
    case "run":
    case "retry":
    case "eval":
    case "compare":
    case "impossible":
      return "write";
    default:
      // 後から足したコマンドを分け忘れても止まる側にする（知らないコマンドは使い方を出して終わるだけ）
      return "write";
  }
}
