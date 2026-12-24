/**
 * ランナーの git の入り口（runGit）。引数と環境は git.ts が決め、ここでは動かす前に、worktree の git の設定が作ったときの
 * ままか（docs/decisions.md「サンドボックスで書ける場所の絞り込み」）と、利用者の clone の git の設定が控えたときの
 * ままか（同「#438」）を確かめる。
 *
 * worktree を作った直後に guardWorktree で控える。変わっていれば WorktreeChangedError を投げ、git を動かさない（呼ぶ側は
 * 人に回す）。サンドボックスが off でも、効かない OS でも効く。確かめは、変わっていなければファイルを読むだけで、git を
 * 起動しない。参照の確かめ（assertRefsExpected）は git を起動するので、作業役の後に 1 回だけ呼ぶ
 */
import type { SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  contentStatus,
  execGit,
  type GitOptions,
  readFileAtCommit,
  spawnGit,
  spawnGitRaw,
  subcommandIndex,
} from "./git.ts";
import { isLink } from "./real-path.ts";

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
  /** 作ったときから作業ツリーに取り出していないファイル（sparse checkout） */
  readonly skipped: ReadonlySet<string>;
};

/** 中身を控えるファイル。worktree の .git と、worktree ごとの git のディレクトリの中の 3 つ */
type GuardedFile = ".git" | (typeof GIT_DIR_FILES)[number];

/** worktree ごとの git のディレクトリの中の、git の読む場所と設定を決めるファイル */
export const GIT_DIR_FILES = ["commondir", "gitdir", "config.worktree"] as const;

/** 控えた worktree。実体のパスと、控えたときに渡されたパスの両方で引く */
const guarded = new Map<string, GuardedWorktree>();

const keyOf = (path: string): string =>
  process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);

function remember(worktree: string, found: GuardedWorktree): void {
  for (const path of [worktree, found.root]) guarded.set(keyOf(path), found);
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
  const stat = lstatSync(path, { throwIfNoEntry: false });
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
    skipped: new Set(),
  };
}

// ---- 利用者の clone の git の設定 ----

/** 控えた設定。clone（git の共通ディレクトリ）ごとに 1 つ */
type GuardedConfig = {
  readonly commonDir: string;
  /** 設定を読むファイルと、その中身のハッシュ（なければ null） */
  files: ReadonlyMap<string, string | null>;
  /** 有効な設定。キーから値の並び。共通ディレクトリの中の COMMON_FILES と hook は、名前から中身のハッシュ */
  readonly settings: Map<string, readonly string[]>;
};

const guardedConfigs = new Map<string, GuardedConfig>();

/**
 * 変わっても git の読み取りと push に効かない設定。ブランチの追跡先と、gh・git-lfs が自分で書く覚え書き。
 * 同じ clone での利用者のふだんの操作（push -u など）で、人に回さないため
 */
const UNRELATED_SETTINGS =
  /^(?:branch\.|remote\..*\.gh-resolved$|lfs\..*\.(?:access|locksverify)$)/i;

/** git の共通ディレクトリの中の、設定のほかに git の動きと履歴の見え方を決めるファイル */
const COMMON_FILES = [
  "info/attributes",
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

/** hook の名前・中身・実行できるか */
const hookState = (commonDir: string): [string, string][] =>
  hookFiles(commonDir).map((name) => {
    const path = join(commonDir, name);
    const mode = statSync(path, { throwIfNoEntry: false })?.mode ?? 0;
    return [name, `${kindOf(path)} ${(mode & 0o111) !== 0} ${digestOf(path)}`];
  });

function shallowLines(commonDir: string): string[] {
  try {
    return readFileSync(join(commonDir, SHALLOW), "utf8").split("\n").filter(Boolean).sort();
  } catch {
    return [];
  }
}

function digestOf(path: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return null;
  }
}

/** `git config --list --show-origin -z` の出力を、書いてあるファイル・キー・値の並びにする */
function listSettings(
  commonDir: string,
  from: readonly string[] = [],
): { readonly file: string; readonly key: string; readonly value: string }[] {
  const listed = execGit(
    ["--git-dir", commonDir, "config", ...from, "--list", "--includes", "--show-origin", "-z"],
    { cwd: commonDir, stdio: ["ignore", "pipe", "pipe"] },
  ).split("\0");
  const found: { file: string; key: string; value: string }[] = [];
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
    // 場所やブランチの条件付きで読むファイル（includeIf）は、worktree の中でだけ効くことがあるので、条件に関係なく見る
    if (!/^includeif\..*\.path$/i.test(key)) continue;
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
  return { commonDir, files: new Map([...files].map((f) => [f, digestOf(f)])), settings };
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
  const keys = new Set([...settings.keys(), ...now.settings.keys()]);
  const changed = [...keys].filter((key) => {
    const [was, is] = [settings.get(key), now.settings.get(key)];
    if (key === SHALLOW) return is?.some((line) => was?.includes(line) !== true) === true;
    return JSON.stringify(was) !== JSON.stringify(is);
  });
  // 効かない所だけが変わったなら、次からはいまの中身と比べる
  if (changed.length === 0) entry.files = now.files;
  return changed;
}

/** パスが、控えた clone のチェックアウトか git の共通ディレクトリか、控えた worktree の中なら、その clone の設定 */
function configOf(cwd: string): GuardedConfig | null {
  if (guardedConfigs.size === 0) return null;
  const inWorktree = guardedWorktreeOf(cwd);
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

/** 控えた clone の中なら、git の設定が変わっていないかを確かめる。変わっていれば投げる */
function assertConfigUnchanged(cwd: string): GuardedConfig | null {
  const entry = configOf(cwd);
  // 片付けられた clone（まとめて動かすテストなど）は、git 自身の失敗に任せる
  if (entry === null || realOrNull(entry.commonDir) === null) return null;
  const changed = changedSettings(entry);
  if (changed.length > 0) {
    throw new WorktreeChangedError(
      `利用者の clone の git の設定が、作業役を起動する前から変わっていました（${[...new Set(changed.map(shownSetting))].slice(0, 5).join("、")}）。git を動かさずに止めました。設定は \`git config --list --show-origin\` で、\`hooks/\` などのファイルは git の共通ディレクトリ（ふつうは \`.git/\`）で確かめ、心当たりがなければ元に戻してください。自分で変えたもの（hook を入れる道具を動かしたときも）なら、そのままで構いません。動かし直すと、いまの中身から始めます`,
    );
  }
  return entry;
}

// ---- 設定がリポジトリの中のプログラムを指すとき ----

/**
 * コマンドの文が、dirs のどれかの中のファイルを名指ししているか。パスの形でない先頭の語（プログラムの名前）は PATH から
 * 探されるので、同じ名前のファイルがあっても数えない。Git LFS は、続く語をファイルとして動かさない
 */
function namesFileIn(command: string, dirs: readonly string[]): boolean {
  const words = command
    .replace(/^!/, "")
    .split(/[\s"']+/)
    .filter((word) => word !== "");
  if (
    /^(?:git-lfs|git lfs)$/.test(
      words[0] === "git" ? words.slice(0, 2).join(" ") : (words[0] ?? ""),
    )
  )
    return false;
  return words.some((word, i) => {
    if (word.startsWith("-") || (i === 0 && !/[\\/]/.test(word))) return false;
    return dirs.some((dir) => {
      const path = resolve(dir, word);
      return isWithin(dir, path) && statSync(path, { throwIfNoEntry: false })?.isFile() === true;
    });
  });
}

const NETWORK_COMMANDS = new Set(["fetch", "push", "ls-remote", "clone", "pull"]);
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
  const dirs = [
    ...(root === undefined ? [] : [root]),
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
    const gpg = /^gpg\.(?:.*\.)?program$/i.test(key);
    const connection =
      command !== undefined && NETWORK_COMMANDS.has(command) && CONNECTION_PROGRAMS.test(key);
    if (filter === undefined && !merge && !gpg && !connection) continue;
    if (!values.some((value) => namesFileIn(value, dirs))) continue;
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
  remember(worktree, withSkipped(found));
  if (assertConfigUnchanged(found.root) === null) {
    guardedConfigs.set(keyOf(found.commonDir), readSettings(found.commonDir));
  }
}

/** sparse checkout の worktree なら、取り出していないファイルを控える */
function withSkipped(found: GuardedWorktree): GuardedWorktree {
  if (kindOf(join(found.gitDir, "info", "sparse-checkout")) !== "file") return found;
  const listed = execGit(["ls-files", "-v", "-z"], { cwd: found.root });
  const skipped = listed.split("\0").filter((line) => /^S /i.test(line));
  return { ...found, skipped: new Set(skipped.map((line) => line.slice(2))) };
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
  const entry = guardedWorktreeOf(cwd);
  if (entry !== null) {
    const change = changeOf(entry, cwd);
    if (change !== null) throw new WorktreeChangedError(changedMessage(change));
  }
  assertConfigUnchanged(cwd);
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
  assertWorktreeUnchanged(cwd);
  const config = configOf(cwd);
  const at = subcommandIndex(args);
  const command = args[at];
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
  const lfs = pushLfsObjects(args, options);
  if (lfs !== null) return lfs;
  const result = spawnGit(checked, options);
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
  return spawnGitRaw(guardedArgs(args, options.cwd), options);
}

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
  const go = (list: readonly string[], more: GitOptions = {}): SpawnSyncReturns<string> =>
    spawnGit(guardedArgs(list, options.cwd), { ...options, ...more });
  const commit = go(["rev-parse", "--verify", "--quiet", `${source}^{commit}`]).stdout.trim();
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
  const configured = go(["config", "--get-regexp", "^filter\\.lfs\\.(clean|process)$"]);
  if (used.status !== 0 || configured.status !== 0) return null;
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

/**
 * コミットの中身と作業ツリーの違い（git.ts の contentStatus）。作ったときから取り出していないファイル（sparse checkout）は
 * 違いに数えない
 */
export function worktreeContentStatus(worktree: string, commit: string): string[] {
  const skipped = guardedWorktreeOf(worktree)?.skipped ?? new Set<string>();
  return contentStatus(worktree, commit, (args, options) =>
    runGit(args, { ...options, cwd: worktree }),
  ).filter((line) => !(line.startsWith(" D ") && skipped.has(line.slice(3))));
}

/** コミットの中のファイルの中身。ハッシュを照らして読む（git.ts）。なければ null */
export function readCommitFile(cwd: string, commit: string, path: string): string | null {
  assertWorktreeUnchanged(cwd);
  return readFileAtCommit(commit, path, { cwd });
}

/** Okloom のブランチと、その記録・送った先・印。作業役のコミットを含んでよい参照 */
const OWN_REFS = /^refs\/(?:heads\/okloom\/|remotes\/[^/]+\/okloom\/|okloom\/)/;

/** 控えた clone に、いま置き換えの参照があるか */
const replaceRefs = (commonDir: string): string[] =>
  execGit(["for-each-ref", "--format=%(refname)", "refs/replace/"], { cwd: commonDir })
    .split("\n")
    .filter((line) => line !== "");

/** 作業役を起動する前の参照の様子。assertRefsExpected に渡す */
export type RefsBefore = { readonly commonDir: string; readonly replace: ReadonlySet<string> };

export function refsBefore(worktree: string): RefsBefore | null {
  const commonDir = worktreeOf(worktree)?.commonDir;
  return commonDir === undefined ? null : { commonDir, replace: new Set(replaceRefs(commonDir)) };
}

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

/**
 * 作業役の後に、利用者の clone の参照が想定のとおりかを確かめる。違えば投げる（呼ぶ側は人に回す）。
 * ほかの参照が動いただけでは、利用者のふだんの操作と見分けられないので、作業役のコミットを含むものだけを違いとする
 */
export function assertRefsExpected(before: RefsBefore, worktree: string, base: string): void {
  const { commonDir } = before;
  const stop = (what: string): never => {
    throw new WorktreeChangedError(
      `利用者の clone の git の参照が、想定と違います（${what}）。心当たりがなければ消すか、元の場所に戻してください。自分で変えたものなら、そのままで構いません`,
    );
  };
  const link = linkedRef(commonDir);
  if (link !== null) stop(`${relative(commonDir, link).split(sep).join("/")} がリンク`);
  const added = replaceRefs(commonDir).filter((ref) => !before.replace.has(ref));
  if (added.length > 0) stop(`オブジェクトの置き換え ${added.slice(0, 3).join("、")}`);
  const commits = mustRunGit(["rev-list", `${base}..HEAD`], { cwd: worktree })
    .split("\n")
    .filter((line) => line !== "");
  if (commits.length === 0) return;
  // いちばん古いコミット（親が範囲の外のもの）を含む参照は、範囲のどれかを含む参照のすべて
  const own = new Set(commits);
  const roots = mustRunGit(["rev-list", "--parents", `${base}..HEAD`], { cwd: worktree })
    .split("\n")
    .map((line) => line.split(" "))
    .filter(([commit, ...parents]) => commit !== "" && !parents.some((parent) => own.has(parent)))
    .map(([commit]) => `--contains=${commit}`);
  const holding = execGit(["for-each-ref", "--format=%(refname)", ...roots], { cwd: commonDir })
    .split("\n")
    .filter((ref) => ref !== "" && !OWN_REFS.test(ref));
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
  remember(worktree, withSkipped(found));
  return true;
}
