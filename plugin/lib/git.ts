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
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

type Env = Readonly<Record<string, string | undefined>>;

/**
 * Windows のプログラム探しで、動かすディレクトリを先に探さない印。Windows も Node.js も、子に渡した環境ではなく、起動する側の
 * プロセスの環境で見る
 */
const SEARCH_ENV = "NoDefaultCurrentDirectoryInExePath";
/** SEARCH_ENV を Okloom が足したことの印。okloom が起動した okloom と hook でも、利用者のものと見分ける */
const SEARCH_MARK_ENV = "OKLOOM_SEARCH_PATH_ONLY";

/** このプロセスが起動するプログラムを、動かすディレクトリからは探さない。CLI と hook の入り口で最初に呼ぶ */
export function searchProgramsInPathOnly(): void {
  if (process.platform !== "win32" || process.env[SEARCH_ENV] !== undefined) return;
  process.env[SEARCH_ENV] = "1";
  process.env[SEARCH_MARK_ENV] = "1";
}

/** searchProgramsInPathOnly が足した印を除く。プロジェクトのコマンドの中の、プログラムの探し方は変えない */
export function withoutSearchMark(env: Env): Record<string, string | undefined> {
  if (env[SEARCH_MARK_ENV] === undefined) return { ...env };
  const added = [SEARCH_ENV, SEARCH_MARK_ENV].map((name) => name.toLowerCase());
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !added.includes(name.toLowerCase())),
  );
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

/**
 * hook の置き場所。中に何も置けない所にする（ふつうのファイルの下には、ファイルを作れない）。Windows の git は、/dev/null を
 * いまのドライブのディレクトリとして探すので、いま動いている Node.js のプログラムを指す
 */
const NO_HOOKS = process.platform === "win32" ? process.execPath : "/dev/null";

/** コミットの ID が指す中身だけを読ませる設定。評価役が自分で動かす git にも渡す（evaluator.ts） */
export const READ_SETTINGS: readonly string[] = [
  "core.fsmonitor=false",
  "core.untrackedCache=false",
  "core.commitGraph=false",
  // GIT_GRAFT_FILE を使うと出る、grafts の古さの案内
  "advice.graftFileDeprecated=false",
];

/** どの git にも付ける設定 */
const SETTINGS = [`core.hooksPath=${NO_HOOKS}`, ...READ_SETTINGS];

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

/** name は、コミットの中の名前のバイト列をそのまま 1 バイト 1 文字（latin1）で持つ。UTF-8 でない名前も別々に見分ける */
export type TreeEntry = { readonly mode: string; readonly name: string; readonly oid: string };

/** 文字列の名前を、TreeEntry の name と同じ形にする */
const rawName = (name: string): string => Buffer.from(name, "utf8").toString("latin1");

/** ディレクトリ（tree）の中身。oidBytes は ID の長さ（バイト） */
export function parseTree(data: Buffer, oidBytes: number): TreeEntry[] {
  const entries: TreeEntry[] = [];
  for (let at = 0; at < data.length; ) {
    const space = data.indexOf(32, at);
    const end = data.indexOf(0, space);
    entries.push({
      mode: data.subarray(at, space).toString("latin1"),
      name: data.subarray(space + 1, end).toString("latin1"),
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
      const name = rawName(step.slice(step.lastIndexOf("/") + 1));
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
    .map((entry) => Buffer.from(entry.name, "latin1").toString("utf8"));
}

/** Windows で、置き場所のパスの長さのためにファイルを取り出せなくならないようにする引数。ほかの OS では効かない */
export const LONG_PATHS = ["-c", "core.longpaths=true"] as const;

/** 中身と実行権が同じ、ふつうのファイルか。実行権は、git が見る設定のときだけ比べる（呼ぶ側が決める） */
function sameFile(a: string, b: string, compareMode: boolean): boolean {
  const [x, y] = [a, b].map((path) => lstatSync(path, { throwIfNoEntry: false }));
  if (x?.isFile() !== true || y?.isFile() !== true || x.size !== y.size) return false;
  if (compareMode && (x.mode & 0o100) !== (y.mode & 0o100)) return false;
  return readFileSync(a).equals(readFileSync(b));
}

const IDENT = /\$Id:[^$\r\n]*\$/g;

/** `$Id$` か `$Id: … $` のある、ふつうのファイルか */
function hasIdent(path: string): boolean {
  if (lstatSync(path, { throwIfNoEntry: false })?.isFile() !== true) return false;
  const data = readFileSync(path);
  return data.includes("$Id:") || data.includes("$Id$");
}

/** 中身が同じか。exact でなければ、`$Id: <ID> $` の ID の違いは同じと見なす */
function sameIdents(path: string, original: string, exact: boolean): boolean {
  const [a, b] = [readFileSync(path), readFileSync(original)];
  if (exact || a.equals(b)) return a.equals(b);
  const plain = (data: Buffer): string =>
    data
      .toString("latin1")
      .replaceAll("\r\n", "\n")
      .replace(IDENT, (id) => (/^\$Id: [0-9a-f]{40}(?:[0-9a-f]{24})? \$$/.test(id) ? "$Id$" : id));
  return plain(a) === plain(b);
}

/**
 * コミットの中身と、作業ツリーのファイルの違い（`git status --porcelain=v1 -z` の行）。使っている index の印や控えた時刻に
 * 頼らず、新しい index ですべてのファイルの中身を比べる。管理外のファイルも含む。
 *
 * 改行の形などがコミットの中でそろっていないファイル（`.gitattributes` に text とあるのに CRLF のままコミットしたもの）は、
 * 取り出したままでも git には違って見える。コミットからもう一度取り出したものと同じなら、違いに数えない。
 *
 * sparse なら、いまの sparse checkout の決まりで取り出さないファイルがないことも、違いに数えない。place は、一時的な index と
 * 取り出したファイルを置くディレクトリ
 *
 * git は `ident` の属性のあるファイルの `$Id: … $` の中を比べないので、そこも比べる。取り出し直したものと、バイト列で違えば違いに
 * 数える。exactIdent でなければ、git が書く形（ID だけ。前のコミットのものを含む）の違いは許す
 */
export function contentStatus(
  worktree: string,
  commit: string,
  run: (args: readonly string[], options: GitOptions) => SpawnSyncReturns<string> = spawnGit,
  sparse = false,
  place: string = tmpdir(),
  exactIdent = false,
): string[] {
  const dir = mkdtempSync(join(place, "okloom-index-"));
  try {
    const go = (args: readonly string[], options: GitOptions = {}): string => {
      const result = run(args, { cwd: worktree, indexFile: join(dir, "index"), ...options });
      if (result.error !== undefined) throw result.error;
      if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.trim()}`);
      return result.stdout;
    };
    const list = (out: string): string[] => out.split("\0").filter((line) => line !== "");
    go(["read-tree", commit]);
    let lines = list(
      go(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]),
    );
    if (sparse && lines.some((line) => line.startsWith(" D "))) {
      // 決まりは、取り出すときにだけ当たる。空の場所に取り出してみて、git が飛ばしたファイルを読む
      const indexFile = join(dir, "sparse");
      mkdirSync(join(dir, "tree"));
      go([...LONG_PATHS, "--work-tree", join(dir, "tree"), "read-tree", "-m", "-u", commit], {
        indexFile,
      });
      const skipped = new Set(
        list(go(["ls-files", "-v", "-z"], { indexFile }))
          .filter((line) => /^S /i.test(line))
          .map((line) => line.slice(2)),
      );
      lines = lines.filter((line) => !(line.startsWith(" D ") && skipped.has(line.slice(3))));
    }
    const listed = new Set(lines.map((line) => line.slice(3)));
    const idents = list(go(["ls-files", "-z", "--full-name", "--", ":(top,attr:ident)"])).filter(
      (path) => !listed.has(path),
    );
    const modified = lines.filter((line) => line.startsWith(" M ")).map((line) => line.slice(3));
    if (modified.length + idents.length === 0) return lines;
    const root = go(["rev-parse", "--show-toplevel"]).replace(/\r?\n$/, "");
    const fileMode = go(["config", "--type=bool", "--default=true", "core.fileMode"]).trim();
    const suspects = idents.filter((path) => hasIdent(join(root, path)));
    if (modified.length + suspects.length === 0) return lines;
    const out = join(dir, "out");
    const again = run([...LONG_PATHS, "checkout-index", `--prefix=${out}/`, "--stdin", "-z"], {
      cwd: root,
      indexFile: join(dir, "index"),
      input: [...modified, ...suspects].map((path) => `${path}\0`).join(""),
      stdio: "pipe",
    });
    // 取り出せなければ（変換のプログラムの失敗など）、違うものとして扱う
    const hidden = (paths: readonly string[]) => paths.map((path) => ` M ${path}`);
    if (again.error !== undefined || again.status !== 0) return [...lines, ...hidden(suspects)];
    const same = new Set(
      modified.filter((path) => sameFile(join(root, path), join(out, path), fileMode === "true")),
    );
    return [
      ...lines.filter((line) => !(line.startsWith(" M ") && same.has(line.slice(3)))),
      ...hidden(
        suspects.filter((path) => !sameIdents(join(root, path), join(out, path), exactIdent)),
      ),
    ];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
