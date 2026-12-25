/**
 * ランナーの git の入り口（runGit）。引数と環境は git.ts が決め、ここでは動かす前に、worktree の git の設定が作ったときの
 * ままか（docs/decisions.md「サンドボックスで書ける場所の絞り込み」）と、利用者の clone の git の設定が控えたときの
 * ままか（同「#438」）を確かめる。
 *
 * worktree を作った直後に guardWorktree で控える。変わっていれば WorktreeChangedError を投げ、git を動かさない（呼ぶ側は
 * 人に回す）。サンドボックスが off でも、効かない OS でも効く。確かめは、変わっていなければファイルを読むだけで、git を
 * 起動しない。
 *
 * ベースのコードと利用者だけが動く間（作業役の前の setup など）に設定が変わるのは、想定のとおり（hook を入れる道具・
 * サブモジュール・Git LFS）なので、控え直して進む。作業役を起動する直前に watchWorker を呼ぶと、endWatch までは違いを
 * 認めない。見つけた違いは共通ディレクトリに残し、元に戻るか人が認めるまで、次の実行を始めさせない（assertCloneSettled）。
 * 参照の確かめ（assertRefsExpected）は git を起動するので、作業役の後と push の前にだけ呼ぶ
 */
import type { SpawnSyncReturns } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { withoutCloudCredentials } from "./cloud-env.ts";
import {
  contentStatus,
  execGit,
  type GitOptions,
  readFileAtCommit,
  spawnGit,
  spawnGitRaw,
  subcommandIndex,
} from "./git.ts";
import { mkdirPrivate } from "./private-dir.ts";
import { isLink, staysInside, withRealPath } from "./real-path.ts";
import { realRoot, writeJsonInside } from "./safe-write.ts";
import { openScratch, type Scratch } from "./scratch-dir.ts";
import { UnattendedGitError, unattendedGit } from "./unattended-git.ts";

/** worktree の git の設定が、作ったときから変わっている */
export class WorktreeChangedError extends Error {
  override name = "WorktreeChangedError";
}

/** 控えた worktree */
export type GuardedWorktree = {
  /** worktree のルート（実体のパス） */
  readonly root: string;
  /** worktree ごとの git のディレクトリ（<共通>/worktrees/<名前>） */
  readonly gitDir: string;
  /** git の共通ディレクトリ */
  readonly commonDir: string;
  readonly files: Readonly<Record<GuardedFile, string>>;
  /** 作業ツリーに取り出すファイルの決まり（sparse checkout）の中身のハッシュ。使っていなければ null */
  readonly sparse: string | null;
};

/** worktree ごとの git のディレクトリの中の、sparse checkout の決まり */
const SPARSE_FILE = "info/sparse-checkout";

/** 中身を控えるファイル。worktree の .git と、worktree ごとの git のディレクトリの中の 3 つ */
type GuardedFile = ".git" | (typeof GIT_DIR_FILES)[number];

/** worktree ごとの git のディレクトリの中の、git の読む場所と設定を決めるファイル */
export const GIT_DIR_FILES = ["commondir", "gitdir", "config.worktree"] as const;

/** 控えた worktree。実体のパスと、控えたときに渡されたパスの両方で引く */
const guarded = new Map<string, GuardedWorktree>();

const keyOf = (path: string): string =>
  process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);

/** clone（git の共通ディレクトリ）ごとの、この起動で控えた worktree のルート。片付けた後も残す */
const knownRoots = new Map<string, Set<string>>();

function remember(worktree: string, found: GuardedWorktree): void {
  const roots = knownRoots.get(keyOf(found.commonDir)) ?? new Set();
  knownRoots.set(keyOf(found.commonDir), roots);
  for (const path of [resolve(worktree), found.root]) {
    guarded.set(keyOf(path), found);
    roots.add(path);
  }
}

/**
 * 文の中の、控えた worktree のルートのパスを、どれも同じ印に置き換える。setup が hook や設定に worktree のパスを書く道具では、
 * worktree ごとに違うのはそこだけなので、同じ中身と見なすため（docs/decisions.md「#446」）
 */
function withoutRoots(commonDir: string, text: string): string {
  const roots = [...(knownRoots.get(keyOf(commonDir)) ?? [])].flatMap((root) => {
    if (process.platform !== "win32") return [root];
    const slashed = root.replaceAll("\\", "/");
    return [
      root,
      root.replaceAll("\\", "\\\\"),
      slashed,
      slashed.replace(/^([a-z]):/i, (_, drive: string) => `/${drive.toLowerCase()}`),
    ];
  });
  if (roots.length === 0) return text;
  const names = roots
    .sort((a, b) => b.length - a.length)
    .map((root) => root.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"));
  const flags = process.platform === "win32" ? "giu" : "gu";
  // パスの途中や、名前の続きに当たったものは、worktree のパスではない
  return text.replace(
    new RegExp(`(?<![\\p{L}\\p{N}_.~/\\\\-])(?:${names.join("|")})(?=[/\\\\"'\\s:;]|$)`, flags),
    "<worktree>",
  );
}

/** path か、その上のディレクトリで控えたもの */
function lookUp(path: string): GuardedWorktree | null {
  for (let dir = resolve(path); ; dir = dirname(dir)) {
    const found = guarded.get(keyOf(dir));
    if (found !== undefined) return found;
    if (dirname(dir) === dir) return null;
  }
}

function realOrNull(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

function kindOf(path: string): "file" | "directory" | "link" | "other" | null {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(path, { throwIfNoEntry: false });
  } catch (error) {
    // 途中がファイルなら、その下には何もない（reftable のリポジトリでは、refs/heads がふつうのファイル）
    if ((error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
  }
  if (stat === undefined) return null;
  if (isLink(path)) return "link";
  return stat.isFile() ? "file" : stat.isDirectory() ? "directory" : "other";
}

/** ふつうのファイルの中身。ないファイルは空（空のファイルは、ないのと同じに扱う）。リンクやディレクトリなら null */
function textOf(path: string): string | null {
  const kind = kindOf(path);
  if (kind === null) return "";
  return kind === "file" ? readFileSync(path, "utf8").trim() : null;
}

/** 控える。形が worktree のものでなければ null（ふつうのチェックアウトの .git のディレクトリなど） */
function readWorktree(worktree: string): GuardedWorktree | null {
  const root = realOrNull(worktree);
  if (root === null) return null;
  const pointer = textOf(join(root, ".git"));
  const target = pointer === null ? null : /^gitdir: (.+)$/.exec(pointer)?.[1];
  if (pointer === null || target === null || target === undefined) return null;
  const gitDir = realOrNull(isAbsolute(target) ? target : resolve(root, target));
  if (gitDir === null) return null;
  const [commondir, gitdir, config] = GIT_DIR_FILES.map((name) => textOf(join(gitDir, name)));
  if (!commondir || !gitdir || config === undefined || config === null) return null;
  const commonDir = realOrNull(isAbsolute(commondir) ? commondir : resolve(gitDir, commondir));
  if (commonDir === null || dirname(gitDir) !== join(commonDir, "worktrees")) return null;
  return {
    root,
    gitDir,
    commonDir,
    files: { ".git": pointer, commondir, gitdir, "config.worktree": config },
    sparse: digestOf(join(gitDir, SPARSE_FILE)),
  };
}

// ---- 利用者の clone の git の設定 ----

/** 控えた設定。clone（git の共通ディレクトリ）ごとに 1 つ */
type GuardedConfig = {
  readonly commonDir: string;
  /** 設定を読むファイルと、その中身のハッシュ（なければ null） */
  files: ReadonlyMap<string, string | null>;
  /** 有効な設定。キーから値の並び。共通ディレクトリの中の COMMON_FILES と hook は、名前から中身のハッシュ */
  settings: Map<string, readonly string[]>;
  /** hook の状態の、worktree のパスも置き換えないままのもの。次の実行に伝える記録に使う */
  rawHooks: ReadonlyMap<string, readonly string[]>;
  /**
   * この実行で、作業役（か、作業役のコミットのコード）が動き始めたか。動く前の違いは控え直し、動いた後の違いは認めない。
   * 実行の間は戻さない（後から始まるほかの Issue にも効く）。採点は事例ごとに控えを捨てる（releaseClone）
   */
  strict: boolean;
  /** ベースのコミットの setup が、この実行で書いた hook と hook の置き場所（HOOK_SETTINGS）。名前から、値の並び（JSON）の集まり */
  readonly baseHooks: Map<string, Set<string>>;
  /** ベースのコミットの setup が、設定か hook を書いたか（同じ中身の書き直しも数える）。まだ動かしていなければ null */
  setupWrites: boolean | null;
  /** ベースのコミットの setup が動いている間か */
  settingBase: boolean;
};

/** setup が worktree ごとに違う値を書くことのある、hook とその置き場所 */
const HOOKS_PATH = "core.hookspath";
const HOOK_SETTINGS = /^(?:hooks\/|core\.hookspath$)/;

const guardedConfigs = new Map<string, GuardedConfig>();

/**
 * 変わっても git の読み取りと push に効かない設定。ブランチの追跡先と、gh・git-lfs が自分で書く覚え書き。
 * 同じ clone での利用者のふだんの操作（push -u など）で、人に回さないため
 */
const UNRELATED_SETTINGS =
  /^(?:branch\.|remote\..*\.gh-resolved$|lfs\.(?:repositoryformatversion$|.*\.(?:access|locksverify)$))/i;

/** git の共通ディレクトリの中の、設定のほかに git の動きと履歴の見え方を決めるファイル */
const COMMON_FILES = [
  "info/attributes",
  "info/exclude",
  "info/grafts",
  "objects/info/alternates",
  "objects/info/http-alternates",
] as const;
/** 履歴の切れ目（浅い clone）。行が増えたときだけ、変わったと見なす（利用者が履歴を取り足せば減る） */
const SHALLOW = "shallow";

/** hook の置き場所の中のファイル（git が置く見本を除く） */
function hookFiles(commonDir: string): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const name of namesIn(join(commonDir, dir))) {
      const path = `${dir}/${name}`;
      if (name.endsWith(".sample")) continue;
      if (kindOf(join(commonDir, path)) === "directory") walk(path);
      else found.push(path);
    }
  };
  walk("hooks");
  return found.sort();
}

function namesIn(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** hook の中身のハッシュ。控えた worktree のパスの違いは数えない */
function hookDigest(commonDir: string, path: string): string | null {
  try {
    const text = withoutRoots(commonDir, readFileSync(path, "utf8"));
    // 文字として読めない中身は、バイト列のまま比べる
    if (text.includes("\ufffd")) return digestOf(path);
    return createHash("sha256").update(text).digest("hex");
  } catch {
    return null;
  }
}

/** hook の名前・中身・実行できるか */
const hookState = (
  commonDir: string,
  digest: (path: string) => string | null = (path) => hookDigest(commonDir, path),
): [string, string][] =>
  hookFiles(commonDir).map((name) => {
    const path = join(commonDir, name);
    const mode = statSync(path, { throwIfNoEntry: false })?.mode ?? 0;
    return [name, `${kindOf(path)} ${(mode & 0o111) !== 0} ${digest(path)}`];
  });

function shallowLines(commonDir: string): string[] {
  try {
    return readFileSync(join(commonDir, SHALLOW), "utf8").split("\n").filter(Boolean).sort();
  } catch {
    return [];
  }
}

/** 浅い clone の、履歴の切れ目のコミットの ID */
export function shallowCommits(cwd: string): string[] {
  const commonDir = commonDirOf(cwd);
  return commonDir === null ? [] : shallowLines(commonDir);
}

/** ファイルが書き直されたかを見分ける印。同じ中身を書き直しても変わる */
function stampOf(path: string): string | null {
  const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
  return stat === undefined ? null : [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(" ");
}

/** 設定を読むファイルと hook の、書き直されたかを見分ける印 */
const writeStamps = (entry: GuardedConfig): string =>
  JSON.stringify(
    [
      ...[...entry.files.keys()].filter((file) => file !== join(entry.commonDir, SHALLOW)),
      ...hookFiles(entry.commonDir).map((name) => join(entry.commonDir, name)),
    ]
      .sort()
      .map((file) => [file, stampOf(file)]),
  );

function digestOf(path: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return null;
  }
}

/** 設定の 1 行。bare は、値を書かずに名前だけを書いたもの（true の意味） */
type Setting = {
  readonly file: string;
  readonly key: string;
  readonly value: string;
  readonly bare: boolean;
};

/** `git config --list --show-origin -z` の出力を、書いてあるファイル・キー・値の並びにする */
function listSettings(commonDir: string, from: readonly string[] = []): Setting[] {
  const listed = execGit(
    ["--git-dir", commonDir, "config", ...from, "--list", "--includes", "--show-origin", "-z"],
    { cwd: commonDir, stdio: ["ignore", "pipe", "pipe"] },
  ).split("\0");
  const found: Setting[] = [];
  for (let i = 0; i + 1 < listed.length; i += 2) {
    const origin = listed[i] as string;
    // 環境変数と引数の設定は、実行の間に変わらない
    if (!origin.startsWith("file:")) continue;
    const item = listed[i + 1] as string;
    const at = item.indexOf("\n");
    found.push({
      file: resolve(commonDir, origin.slice("file:".length)),
      key: at === -1 ? item : item.slice(0, at),
      value: at === -1 ? "" : item.slice(at + 1),
      bare: at === -1,
    });
  }
  return found;
}

function readSettings(commonDir: string): GuardedConfig {
  const files = new Set([
    join(commonDir, "config"),
    ...COMMON_FILES.map((name) => join(commonDir, name)),
    join(commonDir, SHALLOW),
    process.env.GIT_CONFIG_GLOBAL || join(homedir(), ".gitconfig"),
    join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "git", "config"),
  ]);
  const settings = new Map<string, string[]>();
  const read = new Set<string>();
  const queue = listSettings(commonDir);
  for (const { file } of queue) read.add(file);
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const { file, key, value } = next;
    files.add(file);
    if (!UNRELATED_SETTINGS.test(key)) settings.set(key, [...(settings.get(key) ?? []), value]);
    // 場所やブランチの条件付きで読むファイル（includeIf）は、worktree の中でだけ効くことがあるので、条件に関係なく見る。
    // まだないファイルも、できれば効くので控える
    if (!/^include(?:if\..*)?\.path$/i.test(key)) continue;
    const target = value.startsWith("~/")
      ? join(homedir(), value.slice(2))
      : resolve(dirname(file), value);
    if (read.has(target)) continue;
    read.add(target);
    files.add(target);
    if (kindOf(target) === null) continue;
    const more = listSettings(commonDir, ["--file", target]);
    for (const { file: other } of more) read.add(other);
    queue.push(...more);
  }
  for (const name of COMMON_FILES) settings.set(name, [digestOf(join(commonDir, name)) ?? ""]);
  settings.set(SHALLOW, shallowLines(commonDir));
  for (const [name, state] of hookState(commonDir)) settings.set(name, [state]);
  return {
    commonDir,
    files: new Map([...files].map((f) => [f, digestOf(f)])),
    settings,
    rawHooks: new Map(hookState(commonDir, digestOf).map(([name, state]) => [name, [state]])),
    strict: false,
    baseHooks: new Map(),
    setupWrites: null,
    settingBase: false,
  };
}

/** 控えを、いまのものにする */
function adopt(entry: GuardedConfig, now: GuardedConfig): void {
  const { files, settings, rawHooks } = now;
  Object.assign(entry, { files, settings, rawHooks });
}

/** 人に見せる設定の名前。間に URL やパスが入る名前（`url.<URL>.insteadOf` など）は、その部分を出さない */
const shownSetting = (key: string): string =>
  key.replace(/^([^.]+)\..*[/\\:@].*\.([^.]+)$/s, "$1.….$2");

/** 控えたときから変わった設定の名前。値は認証情報を含みうるので出さない */
function changedSettings(entry: GuardedConfig): string[] {
  const { commonDir, settings } = entry;
  const hooks = [...settings].filter(([key]) => key.startsWith("hooks/"));
  if (
    [...entry.files].every(([file, digest]) => digestOf(file) === digest) &&
    JSON.stringify(hooks) === JSON.stringify(hookState(commonDir).map(([k, v]) => [k, [v]]))
  ) {
    return [];
  }
  let now: GuardedConfig;
  try {
    now = readSettings(entry.commonDir);
  } catch {
    return ["読めない設定"];
  }
  const shape = (values: readonly string[] | undefined): string | undefined =>
    values && JSON.stringify(values.map((value) => withoutRoots(commonDir, value)));
  const keys = new Set([...settings.keys(), ...now.settings.keys()]);
  const changed = [...keys].filter((key) => {
    const [was, is] = [settings.get(key), now.settings.get(key)];
    if (key === SHALLOW) return is?.some((line) => was?.includes(line) !== true) === true;
    if (shape(was) === shape(is)) return false;
    // ランナーの git は hook を動かさないので、setup の途中の様子は、終わってから控え直す
    if (entry.settingBase && HOOK_SETTINGS.test(key)) return false;
    return is === undefined || entry.baseHooks.get(key)?.has(JSON.stringify(is)) !== true;
  });
  // 効かない所だけが変わったなら、次からはいまの中身と比べる
  if (changed.length === 0 && !entry.settingBase) {
    adopt(entry, now);
  }
  return changed;
}

/** パスが、控えた clone のチェックアウトか git の共通ディレクトリか、控えた worktree の中なら、その clone の設定 */
function configOf(cwd: string): GuardedConfig | null {
  if (guardedConfigs.size === 0) return null;
  const inWorktree = worktreeOf(cwd);
  if (inWorktree !== null) return guardedConfigs.get(keyOf(inWorktree.commonDir)) ?? null;
  const real = realOrNull(cwd);
  if (real === null) return null;
  for (const entry of guardedConfigs.values()) {
    const { commonDir } = entry;
    if (isWithin(commonDir, real)) return entry;
    if (basename(commonDir) === ".git" && isWithin(dirname(commonDir), real)) return entry;
  }
  return null;
}

/** clone の設定を控える。控えてあればそれを返す。前の実行が見つけた違いが残っていれば投げる */
function guardClone(commonDir: string): GuardedConfig {
  const known = guardedConfigs.get(keyOf(commonDir));
  if (known !== undefined) return known;
  assertSettled(commonDir);
  const entry = readSettings(commonDir);
  guardedConfigs.set(keyOf(commonDir), entry);
  return entry;
}

/** 控えた clone の中なら、git の設定が変わっていないかを確かめる。作業役が動き始めた後に変わっていれば投げる */
function assertConfigUnchanged(cwd: string): void {
  const entry = configOf(cwd);
  // 片付けられた clone（まとめて動かすテストなど）は、git 自身の失敗に任せる
  if (entry === null || realOrNull(entry.commonDir) === null) return;
  const changed = changedSettings(entry);
  if (changed.length === 0) return;
  if (!entry.strict) {
    adopt(entry, readSettings(entry.commonDir));
    return;
  }
  recordChanges(entry, changed);
  throw new WorktreeChangedError(
    `利用者の clone の git の設定が、作業役を起動する前から変わっていました（${namesOf(changed.map(shownSetting))}）。git を動かさずに止めました。${HOW_TO_SETTLE}`,
  );
}

// ---- 見つけた違いを、次の実行に伝える ----

/** 見つけた設定の違いの記録。git の共通ディレクトリの中に置く */
export const CLONE_CHANGED_FILE = "okloom/clone-changed.json";

const namesOf = (names: readonly string[]): string =>
  [...new Set(names.map((name) => name.replace(/\p{Cc}/gu, "").slice(0, 100)))]
    .slice(0, 5)
    .join("、");

const HOW_TO_SETTLE = `設定は \`git config --list --show-origin\` で、\`hooks/\` と \`info/\` などのファイルは git の共通ディレクトリ（ふつうは \`.git/\`）で確かめ、心当たりがなければ元に戻してください。自分で変えたもの（hook を入れる道具を動かしたときや、更新された \`setup\` が書いたものも）なら、共通ディレクトリの \`${CLONE_CHANGED_FILE}\` を消してください。元に戻すか消すまで、次の実行は Issue を取り込む前に止まります`;

/** 値は認証情報を含みうるので、名前（人に見せる形）と、記録ごとの乱数を足したハッシュだけを残す */
type ChangeRecord = {
  readonly at: string;
  readonly salt: string;
  readonly settings: readonly {
    readonly name: string;
    readonly key: string;
    /** 作業役を起動する前の値のハッシュ。なかったなら null */
    readonly before: string | null;
  }[];
};

const saltedHash = (salt: string, value: unknown): string =>
  createHash("sha256")
    .update(`${salt}\0${JSON.stringify(value)}`)
    .digest("hex");

function readChangeRecord(commonDir: string): ChangeRecord | "unreadable" | null {
  const file = join(commonDir, CLONE_CHANGED_FILE);
  // 記録の置き場所がディレクトリでなければ、記録がないのではなく、読めないものとして扱う
  const place = statSync(dirname(file), { throwIfNoEntry: false });
  if (place === undefined ? kindOf(dirname(file)) !== null : !place.isDirectory()) {
    return "unreadable";
  }
  const text = textOf(file);
  if (kindOf(file) === null) return null;
  try {
    const value = JSON.parse(text ?? "") as ChangeRecord;
    const ok =
      typeof value.salt === "string" &&
      value.settings.every(
        (s) =>
          typeof s.name === "string" &&
          typeof s.key === "string" &&
          (s.before === null || typeof s.before === "string"),
      );
    return ok ? value : "unreadable";
  } catch {
    return "unreadable";
  }
}

function recordChanges(entry: GuardedConfig, changed: readonly string[]): void {
  const known = readChangeRecord(entry.commonDir);
  if (known === "unreadable") return;
  const salt = known?.salt ?? randomUUID();
  const settings = [...(known?.settings ?? [])];
  for (const name of changed) {
    const key = saltedHash(salt, name);
    // 次の実行は、この実行の worktree の場所を知らない。hook は、パスを置き換えない中身で比べる
    const was = entry.rawHooks.get(name) ?? entry.settings.get(name);
    const before = was === undefined ? null : saltedHash(salt, was);
    // 前からある項目は、控えと同じ値のものだけを、同じ違いと見なす
    if (settings.some((s) => s.key === key && s.before === before)) continue;
    settings.push({ name: shownSetting(name), key, before });
  }
  const file = join(entry.commonDir, CLONE_CHANGED_FILE);
  mkdirPrivate(dirname(file));
  const record: ChangeRecord = { at: known?.at ?? new Date().toISOString(), salt, settings };
  // okloom を利用者が別の場所へのリンクにしていれば、それに従う
  writeJsonInside(realRoot(dirname(file)), basename(file), record);
}

/**
 * 前の実行が見つけた clone の設定の違いが、元に戻っているかを確かめる。戻っていれば記録を消し、残っていれば投げる。
 * Issue を取り込む前に呼ぶ。cwd は clone の中か、git の共通ディレクトリ
 */
export function assertCloneSettled(cwd: string): void {
  const commonDir = commonDirOf(cwd);
  if (commonDir !== null) assertSettled(commonDir);
}

function assertSettled(commonDir: string): void {
  const record = readChangeRecord(commonDir);
  if (record === null) return;
  let left = ["読めない記録"];
  if (record !== "unreadable") {
    const { settings, rawHooks } = readSettings(commonDir);
    const now = new Map(
      [...settings, ...rawHooks].map(([key, values]) => [
        saltedHash(record.salt, key),
        saltedHash(record.salt, values),
      ]),
    );
    left = record.settings.filter((s) => (now.get(s.key) ?? null) !== s.before).map((s) => s.name);
  }
  if (left.length === 0) {
    rmSync(join(commonDir, CLONE_CHANGED_FILE), { force: true });
    return;
  }
  throw new WorktreeChangedError(
    `前の実行の作業役が動いている間に変わった、この clone の git の設定が、そのまま残っています（${namesOf(left)}）。${HOW_TO_SETTLE}`,
  );
}

/** パスのある clone の、git の共通ディレクトリ（実体のパス）。リポジトリの中でなければ null */
function commonDirOf(cwd: string): string | null {
  const known = worktreeOf(cwd)?.commonDir;
  if (known !== undefined) return known;
  const found = gitCommonDir(cwd);
  return found.status === 0 ? realOrNull(found.stdout.replace(/\r?\n$/, "")) : null;
}

const commonDirs = new Map<string, SpawnSyncReturns<string>>();

/**
 * git の共通ディレクトリを聞く rev-parse の結果。実行の間に変わらないので、同じ場所では 1 回だけ git を起動する。変わったかは、
 * git を動かすときに確かめる（guardedArgs）
 */
export function gitCommonDir(cwd: string): SpawnSyncReturns<string> {
  const key = keyOf(cwd);
  const known = commonDirs.get(key);
  if (known !== undefined && realOrNull(cwd) !== null && kindOf(known.stdout.trim()) !== null) {
    return known;
  }
  const found = runGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd });
  if (found.status === 0) commonDirs.set(key, found);
  return found;
}

// ---- 設定がリポジトリの中のプログラムを指すとき ----

const LFS_PROGRAM = /^(?:git-lfs|git lfs)(?:\s|$)/;

/**
 * コマンドの文が、dirs のどれかの中のファイルを名指ししているか。パスの形でない先頭の語（プログラムの名前）は PATH から
 * 探されるので、同じ名前のファイルがあっても数えない。相対パスのプログラムは、いつもリポジトリの中を指す。Git LFS は、続く語を
 * ファイルとして動かさない。
 *
 * 接続の道具（connection）では、リポジトリの外にあるプログラムに渡す鍵などのファイルを、プログラムと見なさない：git の
 * ディレクトリ（.git）の中のファイルと、オプションの後の、リポジトリで管理していないファイル
 */
function namesFileIn(command: string, dirs: readonly string[], connection = false): boolean {
  const text = command.replace(/^!/, "").trim();
  if (LFS_PROGRAM.test(text)) return false;
  const words = text.split(/[\s"']+/).filter((word) => word !== "");
  const first = words[0] ?? "";
  if (/[\\/]/.test(first) && !isAbsolute(first) && !/^[~$%]/.test(first)) return true;
  const isOption = (word: string): boolean => word.startsWith("-");
  const named = (path: string, afterOption: boolean): boolean =>
    dirs.some((dir) => {
      const file = resolve(dir, nativePath(path));
      if (statSync(file, { throwIfNoEntry: false })?.isFile() !== true) return false;
      // リンクや短い名前を通った書き方でも、実体のパスで見分ける
      const inside = withRealPath(file)
        .filter((at) => isWithin(dir, at))
        .map((at) => relative(dir, at).split(sep).join("/"));
      if (!connection) return inside.length > 0;
      return inside.some(
        (name) => !/^\.git\//i.test(name) && (!afterOption || isTracked(dir, name)),
      );
    });
  // 全体で 1 つのパスのもの（gpg.program など）と、引用符や \ で空白を含めた語
  const spaced = shellWords(text);
  return (
    words.some(
      (word, i) =>
        !isOption(word) &&
        (i > 0 || /[\\/]/.test(word)) &&
        named(word, words.slice(0, i).some(isOption)),
    ) ||
    spaced.some((word, i) => /\s/.test(word) && named(word, spaced.slice(0, i).some(isOption))) ||
    (/^\S*[\\/].*\s/.test(text) && named(text, false))
  );
}

/** 引用符と、\ で書いた空白を解いた語の並び */
const shellWords = (text: string): string[] =>
  (text.match(/(?:"[^"]*"|'[^']*'|\\ |[^\s"'])+/g) ?? []).map((word) =>
    word.replace(/["']/g, "").replaceAll("\\ ", " "),
  );

/** Windows の git は設定のコマンドを同梱の sh で動かすので、`/c/…` の形のドライブも読む */
const nativePath = (path: string): string =>
  process.platform === "win32" ? path.replace(/^\/([a-z])(?=\/)/i, "$1:") : path;

const isTracked = (dir: string, path: string): boolean =>
  spawnGit(["ls-files", "--error-unmatch", "--", `:(top,literal)${path}`], { cwd: dir }).status ===
  0;

const NETWORK_COMMANDS = new Set(["fetch", "push", "ls-remote", "clone", "pull"]);
/** 作業ツリーにファイルを取り出すコマンド。Git LFS なら、本体を取りに行く */
const CHECKOUT_COMMANDS = new Set([
  "worktree",
  "checkout",
  "checkout-index",
  "reset",
  "merge",
  "cherry-pick",
  "rebase",
]);

/**
 * git に渡す環境。変換の道具（filter）などは、作業役の書いたファイルを読み込むことがあるので、接続の要らない git には
 * 認証情報を渡さない。Git LFS だけを使う clone では、ファイルを取り出すコマンドにも、本体を取りに行くための環境を残す
 */
function envFor(
  command: string | undefined,
  config: GuardedConfig | null,
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  if (command !== undefined) {
    if (NETWORK_COMMANDS.has(command)) return env;
    if (CHECKOUT_COMMANDS.has(command) && config !== null) {
      const programs = [...config.settings]
        .filter(([key]) => /^filter\..+\.(?:clean|smudge|process)$/i.test(key))
        .flatMap(([, values]) => values);
      if (programs.length > 0 && programs.every((value) => LFS_PROGRAM.test(value))) return env;
    }
  }
  return withoutCloudCredentials(env, { readTokens: false, testKeys: false });
}

const CONNECTION_PROGRAMS =
  /^(?:core\.(?:sshcommand|gitproxy|askpass)|credential\.(?:.*\.)?helper)$/i;

/**
 * リポジトリの中のプログラムを指す設定を、動かさない形にする引数。中身の変換（filter）は変換なし、マージの道具は
 * 衝突の扱い（人に回る）、署名は署名なしにする。接続の道具なら、代わりの動きがないので投げる
 */
function withoutRepositoryPrograms(
  entry: GuardedConfig,
  cwd: string,
  command: string | undefined,
): string[] {
  const root = guardedWorktreeOf(cwd)?.root;
  // ほかの Issue の worktree の中のものも、作業役が書ける
  const roots = [...guarded.values()]
    .filter(({ commonDir }) => commonDir === entry.commonDir)
    .map((found) => found.root);
  const dirs = [
    ...new Set([...(root === undefined ? [] : [root]), ...roots]),
    ...(basename(entry.commonDir) === ".git" ? [dirname(entry.commonDir)] : []),
  ];
  const args = new Set<string>();
  for (const [key, values] of entry.settings) {
    const filter = /^(filter\..+)\.(?:clean|smudge|process)$/i.exec(key)?.[1];
    const merge = /^merge\..+\.driver$/i.test(key);
    const hook = /^(hook\..+)\.command$/i.exec(key)?.[1];
    if (hook !== undefined) {
      // 設定に書いた hook（core.hooksPath では止まらない）
      args.add(`${hook}.enabled=false`);
      continue;
    }
    const gpg = /^gpg\.(?:(?:.*\.)?program|ssh\.defaultkeycommand)$/i.test(key);
    const connection =
      command !== undefined && NETWORK_COMMANDS.has(command) && CONNECTION_PROGRAMS.test(key);
    if (filter === undefined && !merge && !gpg && !connection) continue;
    if (!values.some((value) => namesFileIn(value, dirs, connection))) continue;
    if (connection) {
      throw new WorktreeChangedError(
        `git の設定 ${key} が、リポジトリの中のプログラムを指しています。Okloom はリポジトリの中のプログラムを動かさないので、リポジトリの外に置いてください`,
      );
    }
    if (filter !== undefined) {
      for (const name of ["smudge", "clean", "process"]) args.add(`${filter}.${name}=`);
      args.add(`${filter}.required=false`);
    } else if (merge) {
      args.add(`${key}=false`);
    } else {
      args.add("commit.gpgSign=false");
    }
  }
  return [...args].flatMap((setting) => ["-c", setting]);
}

/** worktree を作った直後に呼ぶ。ここからの runGit が、この worktree の中の git と clone の設定を確かめる */
export function guardWorktree(worktree: string): void {
  const found = readWorktree(worktree);
  if (found === null) {
    throw new WorktreeChangedError(`worktree の git の設定を読めません: ${worktree}`);
  }
  remember(worktree, found);
  guardClone(found.commonDir);
  assertConfigUnchanged(found.root);
}

/** 作業役を起動する前の setup が動いている worktree。worktree ごとの設定が変わっても控え直す */
const settingUp = new Set<string>();
/** 作業役の動いている worktree。ベースのコミットと、起動する前の参照（名前から ID） */
const watched = new Map<
  string,
  {
    readonly commonDir: string;
    readonly base: string;
    readonly refs: ReadonlyMap<string, string>;
  }
>();

/** 作業役の前の setup を動かす前に呼ぶ */
export function beginSetup(worktree: string): void {
  const found = guardedWorktreeOf(worktree);
  if (found !== null) settingUp.add(keyOf(found.root));
}

/**
 * 作業役（か、作業役のコミットのコード）を動かす直前に呼ぶ。ここまでの設定と参照を控え、この後の違いを認めない。base は
 * ベースのコミット
 */
export function watchWorker(worktree: string, base: string): void {
  assertWorktreeUnchanged(worktree);
  const found = guardedWorktreeOf(worktree);
  if (found === null) return;
  settingUp.delete(keyOf(found.root));
  const { commonDir } = found;
  const entry = guardClone(commonDir);
  entry.strict = true;
  watched.set(keyOf(found.root), { commonDir, base, refs: allRefs(commonDir) });
}

/** Issue ごとの実行の終わりに呼ぶ。設定が控えたときから変わっていれば、次の実行に伝える記録に残す */
export function endWatch(worktree: string): void {
  const found = lookUp(worktree);
  if (found === null) return;
  settingUp.delete(keyOf(found.root));
  watched.delete(keyOf(found.root));
  const entry = guardedConfigs.get(keyOf(found.commonDir));
  if (entry?.strict !== true || realOrNull(entry.commonDir) === null) return;
  if ([...watched.values()].some(({ commonDir }) => commonDir === found.commonDir)) return;
  const changed = changedSettings(entry);
  if (changed.length > 0) recordChanges(entry, changed);
}

/**
 * 採点の 1 つの事例の終わりに、作業役のコミットのコードを動かし終え、worktree を片付けた後に呼ぶ。設定が控えたときのままなら
 * clone の控えを捨て、次の事例を、新しい実行と同じに控え直して始める。変わっていれば記録に残し、控えを残して次の事例を止める。
 * cwd は clone の中。ほかの worktree で作業役を見ている間は捨てない。`okloom run` では使わない
 */
export function releaseClone(cwd: string): void {
  const entry = configOf(cwd);
  if (entry === null || realOrNull(entry.commonDir) === null) return;
  const key = keyOf(entry.commonDir);
  if ([...watched.values()].some(({ commonDir }) => keyOf(commonDir) === key)) return;
  const changed = entry.strict ? changedSettings(entry) : [];
  if (changed.length > 0) recordChanges(entry, changed);
  else guardedConfigs.delete(key);
}

/** setup の順番。clone（git の共通ディレクトリ）ごとに、最後に並んだものの終わり */
const setupTurns = new Map<string, Promise<void>>();

/**
 * ランナーが設定の setup を動かすときは、いつもここを通す。同じ clone の setup は、並べて進める Issue の間でも 1 つずつ動かす。
 *
 * code が base（worktree の中身がベースのコミットだけ）なら、直前に控えと比べ、終わったら控え直す。ほかの Issue も新しい控えを
 * 使う。この clone で作業役が一度でも動いた後は、控え直すのを hook とその置き場所だけにする（ほかの設定は、同じ値の
 * 書き直しなら違いにならない）。candidate（作業役のコミットを含む）なら控え直さない。base の setup が書いたのと同じ hook を書いた
 * ときだけ、違いに数えない（worktree ごとに違う中身の hook を入れる道具があるため）
 */
export async function withSetupTurn<T>(
  worktree: string,
  code: "base" | "candidate",
  use: () => Promise<T>,
): Promise<T> {
  const found = guardedWorktreeOf(worktree);
  if (found === null) return use();
  const turn = keyOf(found.commonDir);
  const previous = setupTurns.get(turn) ?? Promise.resolve();
  let finish = (): void => {};
  const finished = new Promise<void>((done) => {
    finish = done;
  });
  setupTurns.set(
    turn,
    previous.then(() => finished),
  );
  await previous;
  try {
    assertWorktreeUnchanged(worktree);
    const entry = guardedConfigs.get(turn);
    if (code === "candidate" || entry === undefined) return await use();
    const root = keyOf(found.root);
    const already = settingUp.has(root);
    const before = writeStamps(entry);
    settingUp.add(root);
    entry.settingBase = true;
    try {
      return await use();
    } finally {
      entry.settingBase = false;
      entry.setupWrites ||= writeStamps(entry) !== before;
      const now = readSettings(entry.commonDir);
      if (!entry.strict) adopt(entry, now);
      else {
        entry.settings = withHooksOf(entry, now.settings, found.root);
        entry.rawHooks = now.rawHooks;
      }
      for (const [name, values] of entry.settings) {
        if (!HOOK_SETTINGS.test(name)) continue;
        const seen = entry.baseHooks.get(name) ?? new Set();
        entry.baseHooks.set(name, seen.add(JSON.stringify(values)));
      }
      // worktree ごとの設定も、ここまでのものを控え直す
      assertWorktreeUnchanged(worktree);
      if (!already) settingUp.delete(root);
    }
  } finally {
    finish();
  }
}

/**
 * 控えた設定の、hook とその置き場所だけを now のものにする。置き場所の設定は、前にベースの setup が書いた値か、その setup の動いた
 * worktree の中を指す値だけを認める
 */
function withHooksOf(
  entry: GuardedConfig,
  now: GuardedConfig["settings"],
  worktree: string,
): GuardedConfig["settings"] {
  const settings = new Map(entry.settings);
  for (const key of settings.keys()) if (key.startsWith("hooks/")) settings.delete(key);
  for (const [key, values] of now) if (key.startsWith("hooks/")) settings.set(key, values);
  const places = now.get(HOOKS_PATH);
  if (places === undefined) return settings;
  const own = (value: string): boolean => {
    const path = nativePath(value);
    // 置き場所は、setup の後で作られることもある。まだないディレクトリを挟んで上に戻る書き方は、解いた形でも確かめる
    return isAbsolute(path) && [path, resolve(path)].every((at) => staysInside(worktree, at));
  };
  if (entry.baseHooks.get(HOOKS_PATH)?.has(JSON.stringify(places)) || places.every(own)) {
    settings.set(HOOKS_PATH, places);
  }
  return settings;
}

/**
 * 作業役のコミットの setup を動かす前に、（新しい worktree か、新しいベースの）ベースのコミットの setup を動かしておくべきか。
 * setup が clone の git の設定か hook を書くなら、ベースのコードで書いたことがないと、想定した違いと見分けられない
 */
export function needsBaseSetup(worktree: string): boolean {
  const entry = configOf(worktree);
  if (entry === null) return false;
  return entry.setupWrites ?? hookFiles(entry.commonDir).length > 0;
}

/** パスを含む、控えた worktree。控えた後に別の場所を指すようになったパスでも、控えたものを返す */
export function guardedWorktreeOf(path: string): GuardedWorktree | null {
  if (guarded.size === 0) return null;
  const real = realOrNull(path);
  if (real === null) return null;
  return lookUp(path) ?? lookUp(real);
}

/** パスを含む worktree。控えていれば控えたもの、なければいまの形から読む（ふつうのチェックアウトなら null） */
export function worktreeOf(path: string): GuardedWorktree | null {
  const known = guardedWorktreeOf(path);
  if (known !== null) return known;
  for (let dir = realOrNull(path); dir !== null; dir = dirname(dir)) {
    if (kindOf(join(dir, ".git")) !== null) return readWorktree(dir);
    if (dirname(dir) === dir) return null;
  }
  return null;
}

/** 控えたときから変わっている所の説明。変わっていなければ null */
function changeOf(entry: GuardedWorktree, cwd: string): string | null {
  const where = (name: GuardedFile): string =>
    name === ".git" ? join(entry.root, name) : join(entry.gitDir, name);
  const real = realOrNull(cwd);
  if (isLink(entry.root) || realOrNull(entry.root) !== entry.root) return "worktree のディレクトリ";
  if (real !== null && !isWithin(entry.root, real)) return "コマンドを動かすディレクトリ";
  if (realOrNull(entry.gitDir) !== entry.gitDir) return "worktree ごとの git のディレクトリ";
  for (const name of [".git", ...GIT_DIR_FILES] as const) {
    if (textOf(where(name)) !== entry.files[name]) return name;
  }
  if (entry.sparse !== null && digestOf(join(entry.gitDir, SPARSE_FILE)) !== entry.sparse) {
    return SPARSE_FILE;
  }
  // git はここにふつうのファイルとディレクトリだけを作る
  for (const name of readdirSync(entry.gitDir)) {
    if (kindOf(join(entry.gitDir, name)) === "link") return name;
  }
  const branch = /^ref: (refs\/.+)$/.exec(textOf(join(entry.gitDir, "HEAD")) ?? "")?.[1];
  const logs = [
    join(entry.gitDir, "logs", "HEAD"),
    ...(branch === undefined ? [] : pathsDown(entry.commonDir, `logs/${branch}`)),
    ...(branch === undefined ? [] : pathsDown(entry.commonDir, branch)),
  ];
  if (logs.some((path) => kindOf(path) === "link")) return "ブランチの記録";
  // worktree のルートからコマンドのディレクトリまでの間に、ほかの git のディレクトリがないこと
  const below = relative(entry.root, real ?? entry.root);
  for (const dir of pathsDown(entry.root, below.split(sep).join("/"))) {
    if (kindOf(join(dir, ".git")) !== null) return "プロジェクトのディレクトリの .git";
    if (["HEAD", "objects", "refs"].every((name) => kindOf(join(dir, name)) !== null)) {
      return "プロジェクトのディレクトリの中の git のディレクトリ";
    }
  }
  return null;
}

function isWithin(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** base の下の path へたどる途中と終わりのパス（base は含まない） */
function pathsDown(base: string, path: string): string[] {
  const parts = path.split("/").filter((part) => part !== "");
  return parts.map((_, i) => join(base, ...parts.slice(0, i + 1)));
}

const changedMessage = (what: string): string =>
  `worktree の git の設定が、作ったときから変わっていました（${what}）。git を動かさずに止めました`;

/** 控えた worktree か clone の中なら、git の設定が変わっていないかを確かめる。変わっていれば投げる */
export function assertWorktreeUnchanged(cwd: string): void {
  let entry = guardedWorktreeOf(cwd);
  if (entry !== null) {
    let change = changeOf(entry, cwd);
    if (change === "config.worktree" || change === SPARSE_FILE) {
      entry = acceptWorktreeConfig(entry);
      change = changeOf(entry, cwd);
    }
    if (change !== null) throw new WorktreeChangedError(changedMessage(change));
  }
  assertConfigUnchanged(cwd);
}

/** 作業役が動く前なら、worktree ごとの設定を控え直す。動いた後なら、そのまま返す */
function acceptWorktreeConfig(entry: GuardedWorktree): GuardedWorktree {
  const strict = guardedConfigs.get(keyOf(entry.commonDir))?.strict === true;
  if (strict && !settingUp.has(keyOf(entry.root))) return entry;
  const now = readWorktree(entry.root);
  if (now === null) return entry;
  for (const [path, known] of guarded) if (known === entry) guarded.set(path, now);
  return now;
}

/**
 * git を動かすほかの処理（設定をコミットから読む readConfigAtRef など。plugin と写しを共有していて、ここを使えない）に、
 * worktree を渡してよいかを確かめてから、そのまま返す
 */
export function checkedCwd(cwd: string): string {
  assertWorktreeUnchanged(cwd);
  return cwd;
}

/** サブモジュールは、コミットの違いだけを見る */
const NO_SUBMODULES = [
  "-c",
  "submodule.recurse=false",
  "-c",
  "push.recurseSubmodules=no",
  "-c",
  "diff.ignoreSubmodules=dirty",
] as const;

/**
 * 動かしてよいかを確かめて、控えた worktree と clone の中で足す引数を付ける。worktree の中では、サブモジュールをコミットの
 * 違いだけで見る（.gitmodules の ignore は設定より優先されるので、status と diff には引数でも渡す）
 */
export function guardedArgs(args: readonly string[], cwd: string): string[] {
  const inWorktree = guardedWorktreeOf(cwd) !== null;
  const at = subcommandIndex(args);
  const command = args[at];
  // worktree を作るときも、その後と同じ引数でファイルを取り出す
  if (command === "worktree" && args[at + 1] === "add") {
    const commonDir = commonDirOf(cwd);
    if (commonDir !== null) guardClone(commonDir);
  }
  assertWorktreeUnchanged(cwd);
  const config = configOf(cwd);
  const flags =
    inWorktree && (command === "status" || command === "diff") ? ["--ignore-submodules=dirty"] : [];
  return [
    ...(inWorktree ? NO_SUBMODULES : []),
    ...(config === null ? [] : withoutRepositoryPrograms(config, cwd, command)),
    ...args.slice(0, at + 1),
    ...flags,
    ...args.slice(at + 1),
  ];
}

/** ランナーの git の入り口。出力を UTF-8 の文字列で返す。push では、先に Git LFS の本体を送る */
export function runGit(
  args: readonly string[],
  options: GitOptions & { readonly cwd: string },
): SpawnSyncReturns<string> {
  const checked = guardedArgs(args, options.cwd);
  const stopped = pushLfsObjects(args, options) ?? fetchMissingObjects(args, options);
  if (stopped !== null) return stopped;
  const result = spawnGit(checked, withEnvFor(args, options));
  // 自分の fetch で履歴の切れ目が変わるのは、想定のとおり
  if (args[subcommandIndex(args)] === "fetch") {
    const entry = configOf(options.cwd);
    entry?.settings.set(SHALLOW, shallowLines(entry.commonDir));
  }
  return result;
}

/** runGit と同じ。出力をバイト列で返す */
export function runGitRaw(
  args: readonly string[],
  options: GitOptions & { readonly cwd: string },
): SpawnSyncReturns<Buffer> {
  return spawnGitRaw(guardedArgs(args, options.cwd), withEnvFor(args, options));
}

const withEnvFor = (
  args: readonly string[],
  options: GitOptions & { readonly cwd: string },
): GitOptions => ({
  ...options,
  env: envFor(args[subcommandIndex(args)], configOf(options.cwd), options.env ?? process.env),
});

/** 標準出力を返し、失敗は例外にする（文はエラー出力） */
export function mustRunGit(
  args: readonly string[],
  options: GitOptions & { readonly cwd: string },
): string {
  const result = runGit(args, options);
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) {
    throw new Error(result.stderr.trim() || `git ${args.join(" ")}: 終了コード ${result.status}`);
  }
  return result.stdout;
}

/**
 * Git LFS は、大きなファイルの本体を pre-push の hook で送る。ランナーの git は hook を動かさないので、LFS を使うコミットの
 * push の前に、同じ処理（git lfs pre-push）を直接呼ぶ。送り先の設定（.lfsconfig）を作業役の変更から読まないよう、利用者の
 * チェックアウト（なければ git の共通ディレクトリ）で動かす。送れなければその結果、送れたか要らなければ null
 */
function pushLfsObjects(
  args: readonly string[],
  options: GitOptions & { readonly cwd: string },
): SpawnSyncReturns<string> | null {
  const rest = args.slice(subcommandIndex(args));
  if (rest[0] !== "push" || rest.includes("--delete")) return null;
  const [remote, spec] = rest.slice(1).filter((arg) => !arg.startsWith("-"));
  const [, source, target] = /^\+?([^:]+):(refs\/heads\/.+)$/.exec(spec ?? "") ?? [];
  if (remote === undefined || source === undefined || target === undefined) return null;
  // 設定を控えた clone では、git を起動せずに、Git LFS の設定がないことが分かる
  const guardedKeys = configOf(options.cwd)?.settings.keys();
  const lfsFilter = /^filter\.lfs\.(?:clean|process)$/i;
  if (guardedKeys !== undefined && ![...guardedKeys].some((key) => lfsFilter.test(key)))
    return null;
  const go = (list: readonly string[], more: GitOptions = {}): SpawnSyncReturns<string> =>
    spawnGit(guardedArgs(list, options.cwd), { ...options, ...more });
  const commit = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(source)
    ? source
    : go(["rev-parse", "--verify", "--quiet", `${source}^{commit}`]).stdout.trim();
  if (commit === "") return null;
  const used = go([
    "grep",
    "--quiet",
    "-e",
    "filter=lfs",
    commit,
    "--",
    ":(top,glob)**/.gitattributes",
  ]);
  if (used.status !== 0) return null;
  const configured =
    guardedKeys !== undefined ||
    go(["config", "--get-regexp", "^filter\\.lfs\\.(clean|process)$"]).status === 0;
  if (!configured) return null;
  const common = worktreeOf(options.cwd)?.commonDir;
  const top =
    common === undefined ? options.cwd : basename(common) === ".git" ? dirname(common) : common;
  const url = go(["remote", "get-url", "--push", remote]);
  const sent = spawnGit(
    guardedArgs(["lfs", "pre-push", remote, url.status === 0 ? url.stdout.trim() : remote], top),
    {
      ...options,
      cwd: top,
      input: `${target} ${commit} ${target} ${"0".repeat(commit.length)}\n`,
      stdio: "pipe",
    },
  );
  return sent.status === 0 ? null : sent;
}

/** 1 回の確かめで足りないものを取りに行く回数の上限。ディレクトリも省いた clone では、取るごとに次の階層が分かる */
const FETCH_ROUNDS = 1000;

/**
 * 中身を省いた clone（`git clone --filter=…`）では、git は足りないオブジェクトを使うときに取りに行く。ファイルを取り出す git には
 * 認証情報を渡さないので、その前に、使うコミットの足りないものを、接続する git（fetch）で取っておく。取れなければその結果、
 * 取れたか要らなければ null
 */
function fetchMissingObjects(
  args: readonly string[],
  options: GitOptions & { readonly cwd: string },
): SpawnSyncReturns<string> | null {
  const rest = args.slice(subcommandIndex(args));
  const settings = configOf(options.cwd)?.settings;
  if (settings === undefined || !CHECKOUT_COMMANDS.has(rest[0] ?? "")) return null;
  const remote = [...settings]
    .filter(([, values]) => values.at(-1) !== "false")
    .map(([key]) => /^remote\.(.+)\.promisor$/s.exec(key)?.[1])
    .find((name) => name !== undefined);
  if (remote === undefined) return null;
  const go = (list: readonly string[], more: GitOptions = {}): SpawnSyncReturns<string> =>
    runGit(list, { ...options, ...more, cwd: options.cwd });
  const commitOf = (name: string): string[] =>
    linesOf(
      go(["rev-parse", "--verify", "--quiet", "--end-of-options", `${name}^{commit}`]).stdout,
    );
  const commits = new Set(rest.slice(1).flatMap((arg) => (/^-|^$/.test(arg) ? [] : commitOf(arg))));
  if (rest[0] === "merge" || rest[0] === "cherry-pick" || rest[0] === "rebase") {
    for (const commit of [...commits]) {
      for (const base of linesOf(go(["merge-base", "--all", "HEAD", commit]).stdout)) {
        commits.add(base);
      }
    }
  }
  if (commits.size === 0) for (const head of commitOf("HEAD")) commits.add(head);
  for (const commit of commits) {
    let before = "";
    for (let round = 0; round < FETCH_ROUNDS; round++) {
      const listed = go(["rev-list", "--objects", "--missing=print", "--no-walk", commit]);
      if (listed.status !== 0) return listed;
      const missing = linesOf(listed.stdout)
        .filter((line) => line.startsWith("?"))
        .map((line) => line.slice(1));
      if (missing.length === 0) break;
      const now = missing.join("\n");
      const fetched = go(
        ["-c", "fetch.negotiationAlgorithm=noop", "fetch", "--quiet", "--no-tags"].concat(
          "--no-write-fetch-head",
          "--recurse-submodules=no",
          "--filter=blob:none",
          "--stdin",
          remote,
        ),
        { input: `${now}\n`, stdio: "pipe" },
      );
      if (fetched.status !== 0) return fetched;
      // 取っても減らなければ、後の git の失敗に任せる
      if (now === before) break;
      before = now;
    }
  }
  return null;
}

/**
 * コミットの中身と作業ツリーの違い（git.ts の contentStatus）。sparse checkout の決まりで取り出さないファイルは、違いに
 * 数えない（決まりが控えたときのままかは、git を動かす前に確かめる）
 */
export function worktreeContentStatus(
  worktree: string,
  commit: string,
  exactIdent = false,
): string[] {
  assertWorktreeUnchanged(worktree);
  const scratch = openScratchFor(worktree);
  try {
    return contentStatus(
      worktree,
      commit,
      (args, options) =>
        runGit(args, {
          ...options,
          cwd: typeof options.cwd === "string" ? options.cwd : worktree,
        }),
      worktreeOf(worktree)?.sparse !== null,
      scratch.dir,
      exactIdent,
    );
  } finally {
    scratch.close();
  }
}

/** ランナーの git の一時ファイルの置き場所を、cwd のある clone に作る（scratch-dir.ts） */
export function openScratchFor(cwd: string): Scratch {
  const commonDir = commonDirOf(cwd);
  if (commonDir === null) throw new Error(`git のリポジトリではありません: ${cwd}`);
  return openScratch(commonDir);
}

// ---- 設定を控えておいて、後で使う接続 ----

/** origin への接続のしかたを決める設定 */
const CONNECTION_SETTINGS =
  /^(?:credential\.|https?\.|url\.|ssh\.|protocol\.|core\.(?:sshcommand|askpass|gitproxy)$|remote\.origin\.(?:url|pushurl|proxy|proxyauthmethod|receivepack|vcs)$)/i;

/** 控えた接続の設定。値は認証情報を含みうるので、記録や出力に書かない */
export type Connection = {
  readonly commonDir: string;
  readonly settings: readonly (readonly [key: string, value: string])[];
};

/** origin が相対のパスなら、控えを使う所（空のリポジトリ）でも同じ場所を指すよう、絶対のパスにする */
function absoluteUrl(cwd: string, key: string, value: string): string {
  if (!/^remote\.origin\.(?:url|pushurl)$/i.test(key)) return value;
  // `C:` と `host:path` も、最初の / か \ の前に : がある
  if (isAbsolute(value) || /^[^/\\]*:/.test(value)) return value;
  const top = runGit(["rev-parse", "--show-toplevel"], { cwd });
  const path = resolve(top.status === 0 ? top.stdout.replace(/\r?\n$/, "") : cwd, value);
  return kindOf(path) === null ? value : path;
}

/** いまの origin への接続の設定を控える。clone の設定が、読む前か読んだ後に変わっていれば投げる */
export function captureConnection(cwd: string): Connection | null {
  assertWorktreeUnchanged(cwd);
  const commonDir = commonDirOf(cwd);
  if (commonDir === null) return null;
  const settings = listSettings(commonDir)
    .filter(({ key }) => CONNECTION_SETTINGS.test(key))
    .map(({ key, value, bare }) => [key, bare ? "true" : absoluteUrl(cwd, key, value)] as const);
  assertWorktreeUnchanged(cwd);
  return { commonDir, settings };
}

/** 利用者全体の設定を読ませない環境変数（GIT_CONFIG_GLOBAL）は git 2.32 から */
function canCloseSettings(): boolean {
  const [, major, minor] = /^git version (\d+)\.(\d+)/.exec(spawnGit(["--version"]).stdout) ?? [];
  return Number(major) * 1000 + Number(minor) >= 2032;
}

/**
 * 控えた接続の設定だけを渡した空のリポジトリで、origin に push する。clone の設定が後で変わっていても、その設定を読まずに
 * 動かせる（自分の印を放すとき。docs/decisions.md「#446」）。入力を求めず、timeoutMs で子孫ごと止める（unattended-git.ts）。
 * oid は args の中のコミットの ID（形式を合わせる）。push できたら true
 */
export async function pushWithConnection(
  connection: Connection,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  oid: string,
  timeoutMs?: number,
): Promise<boolean> {
  if (!canCloseSettings()) return false;
  const scratch = openScratch(connection.commonDir);
  try {
    const place = join(scratch.dir, "git");
    for (const name of ["refs", "objects"]) mkdirSync(join(place, name), { recursive: true });
    writeFileSync(join(place, "HEAD"), "ref: refs/heads/none\n");
    writeFileSync(
      join(place, "config"),
      oid.length === 64
        ? "[core]\n\trepositoryformatversion = 1\n[extensions]\n\tobjectformat = sha256\n"
        : "[core]\n\trepositoryformatversion = 0\n",
    );
    // 元の環境変数の設定は、ファイルの設定より優先されるので後に置く
    const inherited = Array.from({ length: Number(env.GIT_CONFIG_COUNT) || 0 }, (_, i) => [
      env[`GIT_CONFIG_KEY_${i}`] ?? "",
      env[`GIT_CONFIG_VALUE_${i}`] ?? "",
    ]);
    const settings = [...connection.settings, ...inherited];
    const none = join(scratch.dir, "none");
    writeFileSync(none, "");
    const git = unattendedGit(place, {
      timeoutMs,
      env: {
        ...env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: none,
        GIT_CONFIG_COUNT: String(settings.length),
        ...Object.fromEntries(
          settings.flatMap(([key, value], i) => [
            [`GIT_CONFIG_KEY_${i}`, key],
            [`GIT_CONFIG_VALUE_${i}`, value],
          ]),
        ),
      },
    });
    const pushed = await git.run(["push", "--quiet", "--no-verify", ...args]);
    return pushed.status === 0;
  } catch (error) {
    if (error instanceof UnattendedGitError) return false;
    throw error;
  } finally {
    scratch.close();
  }
}

/** コミットの中のファイルの中身。ハッシュを照らして読む（git.ts）。なければ null */
export function readCommitFile(cwd: string, commit: string, path: string): string | null {
  assertWorktreeUnchanged(cwd);
  return readFileAtCommit(commit, path, { cwd });
}

/** Okloom のブランチと、その記録・送った先・印。作業役のコミットを含んでよい参照 */
const OWN_REFS = /^refs\/(?:heads\/okloom\/|remotes\/[^/]+\/okloom\/|okloom\/)/;

const REPLACE = "refs/replace/";

/** clone のすべての参照。名前から ID */
function allRefs(commonDir: string): Map<string, string> {
  const listed = execGit(["for-each-ref", "--format=%(objectname) %(refname)"], { cwd: commonDir });
  return new Map(
    linesOf(listed).map((line) => {
      const at = line.indexOf(" ");
      return [line.slice(at + 1), line.slice(0, at)];
    }),
  );
}

const linesOf = (text: string): string[] => text.split("\n").filter((line) => line !== "");

/** 参照と記録の置き場所の中のリンク。git はここにふつうのファイルとディレクトリだけを作る */
function linkedRef(commonDir: string): string | null {
  const queue = ["refs", "logs"].map((name) => join(commonDir, name));
  for (let path = queue.pop(); path !== undefined; path = queue.pop()) {
    const kind = kindOf(path);
    if (kind === "link") return path;
    if (kind !== "directory") continue;
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (!entry.isFile()) queue.push(join(path, entry.name));
    }
  }
  return null;
}

/** 1 回の git に渡す参照の数（Windows の引数の長さの上限に収める） */
const REFS_AT_ONCE = 200;

/** 名前を挙げた参照のうち、base から後の commits の範囲のどれかを含むもの */
function refsHolding(commonDir: string, refs: readonly string[], range: readonly string[]) {
  const own = new Set(range.map((line) => line.split(" ")[0]));
  // いちばん古いコミット（親が範囲の外のもの）を含む参照は、範囲のどれかを含む参照のすべて
  const roots = range
    .map((line) => line.split(" "))
    .filter(([, ...parents]) => !parents.some((parent) => own.has(parent)))
    .map(([commit]) => `--contains=${commit}`);
  if (roots.length === 0) return [];
  const found: string[] = [];
  for (let i = 0; i < refs.length; i += REFS_AT_ONCE) {
    const names = refs.slice(i, i + REFS_AT_ONCE);
    found.push(
      ...linesOf(
        execGit(["for-each-ref", "--format=%(refname)", ...roots, ...names], { cwd: commonDir }),
      ),
    );
  }
  return found;
}

/** リモートのいまのブランチとタグの指す ID（Okloom のブランチを除く）。読めなければ空 */
function remoteTips(worktree: string, holding: readonly string[]): string[] {
  const remotes = linesOf(runGit(["remote"], { cwd: worktree }).stdout).filter(
    (name) => name === "origin" || holding.some((ref) => ref.startsWith(`refs/remotes/${name}/`)),
  );
  return remotes.flatMap((name) =>
    linesOf(runGit(["ls-remote", "--heads", "--tags", name], { cwd: worktree }).stdout)
      .map((line) => line.split("\t"))
      .filter(([, ref]) => ref !== undefined && !ref.startsWith("refs/heads/okloom/"))
      .map(([id]) => id as string),
  );
}

/**
 * 作業役の後に、利用者の clone の参照が想定のとおりかを確かめる。違えば投げる（呼ぶ側は人に回す）。見るのは、watchWorker の
 * 後に動いたか増えた参照だけ。動いただけでは、利用者のふだんの操作と見分けられないので、作業役のコミットを含むものだけを
 * 違いとする。実行の間に進んだベースを作業役かランナーが取り込んだときは、リモートにあるコミットを除いて見る
 */
export function assertRefsExpected(worktree: string, commit = "HEAD"): void {
  const found = guardedWorktreeOf(worktree);
  const before = found === null ? undefined : watched.get(keyOf(found.root));
  if (before === undefined) return;
  const { commonDir, base, refs } = before;
  const stop = (what: string): never => {
    throw new WorktreeChangedError(
      `利用者の clone の git の参照が、想定と違います（${what}）。心当たりがなければ消すか、元の場所に戻してください。自分で変えたものなら、そのままで構いません`,
    );
  };
  const link = linkedRef(commonDir);
  if (link !== null) stop(`${relative(commonDir, link).split(sep).join("/")} がリンク`);
  const moved = [...allRefs(commonDir)]
    .filter(([name, id]) => refs.get(name) !== id && !OWN_REFS.test(name))
    .map(([name]) => name);
  const replaced = moved.filter((name) => name.startsWith(REPLACE));
  if (replaced.length > 0) stop(`オブジェクトの置き換え ${replaced.slice(0, 3).join("、")}`);
  if (moved.length === 0) return;
  const range = (without: readonly string[]): string[] =>
    linesOf(
      mustRunGit(["rev-list", "--parents", "--ignore-missing", "--stdin"], {
        cwd: worktree,
        input: [commit, `^${base}`, ...without.map((id) => `^${id}`), ""].join("\n"),
        stdio: "pipe",
      }),
    );
  let holding = refsHolding(commonDir, moved, range([]));
  if (holding.length === 0) return;
  const tips = remoteTips(worktree, holding);
  if (tips.length > 0) holding = refsHolding(commonDir, holding, range(tips));
  if (holding.length > 0) stop(`作業役のコミットを含む ${holding.slice(0, 3).join("、")}`);
}

/**
 * 前の実行が残した worktree（`okloom clean`）を、git が登録した通りの形なら控えて true を返す。リポジトリの
 * 共通ディレクトリの worktrees/ の中から、この worktree を指すものを探して照らし合わせる
 */
export function guardLeftWorktree(worktree: string, repoCommonDir: string): boolean {
  const found = isLink(worktree) ? null : readWorktree(worktree);
  const common = realOrNull(repoCommonDir);
  if (found === null || found.commonDir !== common) return false;
  if (realOrNull(found.files.gitdir) !== join(found.root, ".git")) return false;
  // git は worktree を作るときに、リポジトリの config.worktree を写す
  const config = found.files["config.worktree"];
  if (config !== "" && config !== textOf(join(common, "config.worktree"))) return false;
  if (changeOf(found, found.root) !== null) return false;
  remember(worktree, found);
  return true;
}
