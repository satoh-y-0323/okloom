/**
 * git を起動する 1 つの入り口（docs/decisions.md「#438」）。ランナーと hook の git は、すべてここの引数と環境で動く。
 *
 * - git の場所は PATH の絶対パスのディレクトリだけから探し、動かすディレクトリの中のものは使わない
 * - リポジトリの hook と fsmonitor を動かさず、外の差分の道具と textconv を使わない
 * - オブジェクトの置き換え・grafts・commit-graph を見ず、コミットの ID が指す中身だけを読む
 * - 受け継いだ環境変数が、ほかのリポジトリや index を指さない
 *
 * コミットから読むファイル（設定・組織パック・lock ファイル）は、コミットの ID から中身まで、ハッシュを照らしながら読む
 * （readFilesAtCommit）。作業役の動いた worktree では、CLI は worktree-guard.ts の runGit を通す。
 *
 * packages/cli/src/git.ts に同じ内容の写しを置く（scripts/shared-files.test.ts）
 */
import { type SpawnSyncOptions, type SpawnSyncReturns, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

type Env = Readonly<Record<string, string | undefined>>;

/**
 * Windows のプログラム探しで、動かすディレクトリを先に探さない印。Windows も Node.js も、子に渡した環境ではなく、起動する側の
 * プロセスの環境で見る
 */
const SEARCH_ENV = "NoDefaultCurrentDirectoryInExePath";
let searchAdded = false;

/** このプロセスが起動するプログラムを、動かすディレクトリからは探さない。CLI と hook の入り口で最初に呼ぶ */
export function searchProgramsInPathOnly(): void {
  if (process.platform !== "win32" || process.env[SEARCH_ENV] !== undefined) return;
  process.env[SEARCH_ENV] = "1";
  searchAdded = true;
}

/** searchProgramsInPathOnly が足した印を除く。プロジェクトのコマンドの中の、プログラムの探し方は変えない */
export function withoutSearchMark(env: Env): Record<string, string | undefined> {
  const copy = { ...env };
  if (searchAdded) {
    for (const name of Object.keys(copy)) {
      if (name.toLowerCase() === SEARCH_ENV.toLowerCase()) delete copy[name];
    }
  }
  return copy;
}

/** ほかのリポジトリ・index・差分の道具を指す環境変数。受け継がない */
const REPOSITORY_ENV = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
  "GIT_SHALLOW_FILE",
  "GIT_REPLACE_REF_BASE",
  "GIT_ATTR_SOURCE",
  "GIT_EXTERNAL_DIFF",
];

/** どの git にも付ける設定 */
const SETTINGS = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "core.untrackedCache=false",
  "core.commitGraph=false",
];

/** 差分を出すコマンド。利用者の設定の、外の差分の道具と textconv を使わない */
const DIFF_COMMANDS = new Set(["diff", "show", "log"]);

const programs = new Map<string, string>();

/** git のプログラム。PATH の絶対パスのディレクトリから探す。見つからなければ名前のまま（起動のエラーにする） */
function gitProgram(env: Env): string {
  const names = Object.keys(env).filter((name) =>
    process.platform === "win32" ? name.toLowerCase() === "path" : name === "PATH",
  );
  const path = env[names.at(-1) ?? "PATH"] ?? "";
  const known = programs.get(path);
  if (known !== undefined) return known;
  const file = process.platform === "win32" ? "git.exe" : "git";
  for (const entry of path.split(delimiter)) {
    const dir = entry.replace(/^"(.*)"$/, "$1");
    if (!isAbsolute(dir)) continue;
    const candidate = join(dir, file);
    const stat = statSync(candidate, { throwIfNoEntry: false });
    if (stat?.isFile() !== true) continue;
    if (process.platform !== "win32" && (stat.mode & 0o111) === 0) continue;
    programs.set(path, candidate);
    return candidate;
  }
  return "git";
}

const VALUED = new Set(["-c", "-C", "--git-dir", "--work-tree"]);

/** 先頭の全体のオプション（`-c <値>`・`--git-dir=…` など）の後の、サブコマンドの位置 */
export function subcommandIndex(args: readonly string[]): number {
  let at = 0;
  while (args[at]?.startsWith("-") === true) at += VALUED.has(args[at] ?? "") ? 2 : 1;
  return at;
}

export type GitInvocation = {
  readonly file: string;
  readonly args: string[];
  readonly env: Record<string, string | undefined>;
};

/** 起動の形（プログラム・引数・環境）を決める。indexFile を渡すと、その index で動かす */
export function gitInvocation(
  args: readonly string[],
  env: Env = process.env,
  indexFile?: string,
): GitInvocation {
  const copy: Record<string, string | undefined> = { ...env };
  for (const name of REPOSITORY_ENV) delete copy[name];
  copy.GIT_NO_REPLACE_OBJECTS = "1";
  copy.GIT_GRAFT_FILE = "/dev/null";
  if (indexFile !== undefined) copy.GIT_INDEX_FILE = indexFile;
  const at = subcommandIndex(args);
  const command = args[at];
  return {
    file: gitProgram(copy),
    args: [
      ...SETTINGS.flatMap((setting) => ["-c", setting]),
      ...args.slice(0, at + 1),
      ...(command !== undefined && DIFF_COMMANDS.has(command)
        ? ["--no-ext-diff", "--no-textconv"]
        : []),
      ...args.slice(at + 1),
    ],
    env: copy,
  };
}

export type GitOptions = Omit<SpawnSyncOptions, "encoding" | "shell"> & {
  readonly indexFile?: string;
};

/** 出力をバイト列で返す */
export function spawnGitRaw(
  args: readonly string[],
  options: GitOptions = {},
): SpawnSyncReturns<Buffer> {
  const { indexFile, env, ...rest } = options;
  // 受け継いだものは黙って除くが、呼ぶ側が自分で足したものは、捨てると別のリポジトリや index を変えるので断る
  const added = REPOSITORY_ENV.find(
    (name) => env?.[name] !== undefined && env[name] !== process.env[name],
  );
  if (added !== undefined) {
    throw new Error(
      `git に ${added} を環境変数で渡せません。index は indexFile、場所は引数で渡してください`,
    );
  }
  const call = gitInvocation(args, env ?? process.env, indexFile);
  return spawnSync(call.file, call.args, {
    windowsHide: true,
    maxBuffer: Number.POSITIVE_INFINITY,
    ...rest,
    env: call.env,
  }) as SpawnSyncReturns<Buffer>;
}

/** 出力を UTF-8 の文字列で返す */
export function spawnGit(
  args: readonly string[],
  options: GitOptions = {},
): SpawnSyncReturns<string> {
  const result = spawnGitRaw(args, options);
  const text = (value: Buffer | null | undefined): string => value?.toString("utf8") ?? "";
  return {
    ...result,
    output: [],
    stdout: text(result.stdout),
    stderr: text(result.stderr),
  };
}

/** 標準出力を返し、失敗は例外にする（文はエラー出力） */
export function execGit(args: readonly string[], options: GitOptions = {}): string {
  const result = spawnGit(args, options);
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) {
    throw new Error(result.stderr.trim() || `git ${args.join(" ")}: 終了コード ${result.status}`);
  }
  return result.stdout;
}

/** 読んだ中身が、ID の指す中身ではない */
export class GitObjectError extends Error {
  override name = "GitObjectError";
}

export type GitObject = { readonly oid: string; readonly type: string; readonly data: Buffer };

/** 中身から計算した ID（SHA-1 か SHA-256。ID の長さで決める） */
export function objectId(type: string, data: Buffer, like: string): string {
  return createHash(like.length === 64 ? "sha256" : "sha1")
    .update(`${type} ${data.length}\0`)
    .update(data)
    .digest("hex");
}

/**
 * 名前（ID か `<コミット>:<パス>` など）のオブジェクトを 1 回の起動でまとめて読み、中身のハッシュが ID と合うことを
 * 確かめる。ないものは null
 */
export function readObjects(
  names: readonly string[],
  options: GitOptions = {},
): (GitObject | null)[] {
  if (names.length === 0) return [];
  if (names.some((name) => /[\r\n]/.test(name))) {
    throw new GitObjectError("改行を含む名前のファイルは、コミットから読めません");
  }
  const result = spawnGitRaw(["cat-file", "--batch"], {
    ...options,
    input: `${names.join("\n")}\n`,
    stdio: "pipe",
  });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) {
    throw new GitObjectError(`git cat-file: ${result.stderr.toString("utf8").trim()}`);
  }
  const out = result.stdout;
  let at = 0;
  return names.map((name) => {
    const end = out.indexOf(10, at);
    if (end === -1) throw new GitObjectError(`git cat-file の出力を読めません: ${name}`);
    const header = out.subarray(at, end).toString("utf8");
    at = end + 1;
    const match = /^([0-9a-f]{40}|[0-9a-f]{64}) (commit|tree|blob|tag) (\d+)$/.exec(header);
    if (match === null) {
      if (/ (?:missing|submodule)$/.test(header)) return null;
      throw new GitObjectError(`git のオブジェクトを読めません: ${header}`);
    }
    const [, oid = "", type = "", size = "0"] = match;
    const data = out.subarray(at, at + Number(size));
    at += Number(size) + 1;
    if (objectId(type, data, oid) !== oid) {
      throw new GitObjectError(`git のオブジェクトの中身が ID と合いません: ${oid}（${name}）`);
    }
    return { oid, type, data };
  });
}

export type TreeEntry = { readonly mode: string; readonly name: string; readonly oid: string };

/** ディレクトリ（tree）の中身。oidBytes は ID の長さ（バイト） */
export function parseTree(data: Buffer, oidBytes: number): TreeEntry[] {
  const entries: TreeEntry[] = [];
  for (let at = 0; at < data.length; ) {
    const space = data.indexOf(32, at);
    const end = data.indexOf(0, space);
    entries.push({
      mode: data.subarray(at, space).toString("latin1"),
      name: data.subarray(space + 1, end).toString("utf8"),
      oid: data.subarray(end + 1, end + 1 + oidBytes).toString("hex"),
    });
    at = end + 1 + oidBytes;
  }
  return entries;
}

export const isTreeEntry = (entry: TreeEntry): boolean => /^0?40000$/.test(entry.mode);

/** コミットの指すディレクトリ（tree）の ID */
export function treeOfCommit(commit: GitObject): string {
  const tree = /^tree ([0-9a-f]+)\n/.exec(commit.data.toString("latin1"))?.[1];
  if (commit.type !== "commit" || tree === undefined) {
    throw new GitObjectError(`コミットではありません: ${commit.oid}`);
  }
  return tree;
}

/**
 * コミットの中のパスを、コミットの ID から順にハッシュを照らして読む。パスごとに、そこまでのディレクトリも一緒に
 * 1 回の起動で読む。ないパスは null。空のパスはルートのディレクトリ
 */
export function readAtCommit(
  ref: string,
  paths: readonly string[],
  options: GitOptions = {},
): (GitObject | null)[] {
  const steps = (path: string): string[] => {
    const parts = path.split("/").filter((part) => part !== "");
    return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
  };
  const wanted = [...new Set(paths.flatMap(steps))];
  const [commit, root, ...rest] = readObjects(
    [`${ref}^{commit}`, `${ref}^{tree}`, ...wanted.map((path) => `${ref}:${path}`)],
    options,
  );
  if (!commit || !root) throw new GitObjectError(`コミットを読めません: ${ref}`);
  const differs = (path: string): GitObjectError =>
    new GitObjectError(`コミット ${commit.oid} の中身を確かめられません: ${path || "（ルート）"}`);
  if (treeOfCommit(commit) !== root.oid) throw differs("");
  const found = new Map<string, GitObject | null>(wanted.map((path, i) => [path, rest[i] ?? null]));
  return paths.map((path) => {
    let parent = root;
    for (const step of steps(path)) {
      const name = step.slice(step.lastIndexOf("/") + 1);
      const entry =
        parent.type === "tree"
          ? parseTree(parent.data, parent.oid.length / 2).find((e) => e.name === name)
          : undefined;
      if (entry === undefined) return null;
      const object = found.get(step) ?? null;
      // サブモジュールの中身は、このリポジトリにはない
      if (object === null && entry.mode === "160000") return null;
      if (object?.oid !== entry.oid) throw differs(step);
      parent = object;
    }
    return parent;
  });
}

/** コミットの中のファイルの中身（UTF-8）。ファイルがなければ null */
export function readFileAtCommit(
  ref: string,
  path: string,
  options: GitOptions = {},
): string | null {
  const [object] = readAtCommit(ref, [path], options);
  return object?.type === "blob" ? object.data.toString("utf8") : null;
}

/** コミットの中のディレクトリの、すぐ下のディレクトリの名前。なければ空 */
export function listDirsAtCommit(ref: string, dir: string, options: GitOptions = {}): string[] {
  const [object] = readAtCommit(ref, [dir], options);
  if (object?.type !== "tree") return [];
  return parseTree(object.data, object.oid.length / 2)
    .filter(isTreeEntry)
    .map((entry) => entry.name);
}

/**
 * コミットの中身と、作業ツリーのファイルの違い（`git status --porcelain=v1 -z` の行）。使っている index の印や控えた時刻に
 * 頼らず、新しい index ですべてのファイルの中身を比べる。管理外のファイルも含む
 */
export function contentStatus(
  worktree: string,
  commit: string,
  run: (args: readonly string[], options: GitOptions) => SpawnSyncReturns<string> = spawnGit,
): string[] {
  const dir = mkdtempSync(join(tmpdir(), "okloom-index-"));
  try {
    const options = { cwd: worktree, indexFile: join(dir, "index") };
    const go = (args: readonly string[]): string => {
      const result = run(args, options);
      if (result.error !== undefined) throw result.error;
      if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.trim()}`);
      return result.stdout;
    };
    go(["read-tree", commit]);
    return go(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"])
      .split("\0")
      .filter((line) => line !== "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
