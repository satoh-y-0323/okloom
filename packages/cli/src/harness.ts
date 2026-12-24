/**
 * 採点に使うハーネス（CLI と、作業役・評価役の定義と hook を含むプラグイン）を、指定したコミットから固定の場所に
 * 取り出す。観察モード（compare.ts）が新旧の両方をここで用意し、採点（`okloom eval`）をその場所から動かす
 * （docs/decisions.md「M4 #119」）。
 *
 * - 置き場所は、ハーネスのリポジトリの `<git の共通ディレクトリ>/okloom/harnesses/<コミット>/`。コミットごとに 1 つで、
 *   中身は git の中身（`packages/cli/` と `plugin/`）だけ。手元のチェックアウトを更新・ビルドし直しても変わらない
 * - 取り出しは、コミットの blob を `git cat-file --batch` で読み、そのままのバイト列で書く（改行の変換をしない）。
 *   リポジトリの index・作業ツリー・ブランチには触れない。書き終えてから目印（`okloom-harness.json`）を書き、名前を
 *   変えて置く
 * - 使い回す前に、ファイルの一覧と中身（blob の ID）がコミットと同じかを確かめる。違えば消して取り出し直す
 * - CLI はビルドしない。Node が型を取り除いて `packages/cli/src/okloom.ts` をそのまま動かす（`tsc` は型を消すだけ
 *   なので、`dist/` と同じ動きになる。npm の依存もない）。プラグインは、claude を起動するたびに `--plugin-dir` で
 *   渡す（環境変数 OKLOOM_PLUGIN_DIR。claude.ts）
 * - 比べられるのは、観察モードに対応したコミット（このファイルがあるもの）だけ。それより前の採点は、手元の
 *   プラグインを読み、記録するハーネスのコミットも違うので、新旧の物差しをそろえられない
 */

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { PLUGIN_DIR_ENV } from "./claude.ts";
import { mkdirPrivate } from "./private-dir.ts";
import { runsDirOf } from "./records.ts";

/** 取り出したハーネスの目印（置き場所の直下）。中身は HarnessStamp */
export const HARNESS_STAMP_FILE = "okloom-harness.json";
export const HARNESS_STAMP_VERSION = 1;
/** 取り出すパス（リポジトリのルートから） */
export const HARNESS_PATHS = ["packages/cli", "plugin"] as const;
/** 観察モードに対応したコミットにあるファイル。ないコミットは比べられない */
export const HARNESS_REQUIRED_FILE = "packages/cli/src/harness.ts";
/** 取り出したハーネスの CLI の入口と、プラグインのディレクトリ（置き場所からの相対パス） */
export const HARNESS_CLI_ENTRY = "packages/cli/src/okloom.ts";
export const HARNESS_PLUGIN_DIR = "plugin";

export type HarnessStamp = {
  readonly version: typeof HARNESS_STAMP_VERSION;
  readonly commit: string;
  readonly createdAt: string;
};

export type PreparedHarness = {
  /** 指定したもの（ブランチ・タグ・コミット） */
  readonly ref: string;
  readonly commit: string;
  /** 置き場所（絶対パス） */
  readonly dir: string;
  /** CLI の入口（絶対パス）。`node <entry> eval ...` で動かす */
  readonly entry: string;
  /** プラグインのディレクトリ（絶対パス）。OKLOOM_PLUGIN_DIR に渡す */
  readonly pluginDir: string;
  readonly okloomVersion: string;
  /** 前に取り出したものを使い回した */
  readonly reused: boolean;
};

export class HarnessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HarnessError";
  }
}

function git(
  args: readonly string[],
  cwd: string,
  options: { env?: NodeJS.ProcessEnv; input?: string } = {},
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.input === undefined ? {} : { input: options.input }),
  });
  if (result.error !== undefined) {
    throw new HarnessError(`git を起動できません: ${result.error.message}`);
  }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function gitOk(
  args: readonly string[],
  cwd: string,
  options: { env?: NodeJS.ProcessEnv; input?: string } = {},
): string {
  const result = git(args, cwd, options);
  if (result.status !== 0) {
    throw new HarnessError(`git ${args.join(" ")} が失敗しました: ${result.stderr.trim()}`);
  }
  return result.stdout;
}

/** 取り出したハーネスの置き場所（`<git の共通ディレクトリ>/okloom/harnesses`） */
export function harnessesDirOf(cwd: string): string {
  return join(runsDirOf(cwd), "..", "harnesses");
}

/** 指定（ブランチ・タグ・コミット）をコミットの ID にする */
export function resolveHarnessCommit(repo: string, ref: string): string {
  const result = git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], repo);
  if (result.status !== 0 || result.stdout.trim() === "") {
    throw new HarnessError(
      `ハーネスのリポジトリ（${repo}）に ${ref} というコミットがありません。--harness-repo で Okloom のリポジトリを指定してください`,
    );
  }
  return result.stdout.trim();
}

/** コミットの中の、取り出すファイルと blob の ID（パスは / 区切り） */
function blobsOf(repo: string, commit: string): Map<string, string> {
  const out = gitOk(["ls-tree", "-r", "-z", "--full-tree", commit, "--", ...HARNESS_PATHS], repo);
  const blobs = new Map<string, string>();
  for (const entry of out.split("\0")) {
    if (entry === "") continue;
    // <mode> SP <type> SP <object> TAB <path>
    const tab = entry.indexOf("\t");
    const [, type, object] = entry.slice(0, tab).split(" ");
    if (type === "blob" && object !== undefined) blobs.set(entry.slice(tab + 1), object);
  }
  return blobs;
}

/** blob をそのままのバイト列で dir の下に書く */
function writeBlobs(repo: string, blobs: ReadonlyMap<string, string>, dir: string): void {
  const entries = [...blobs.entries()];
  const result = spawnSync("git", ["cat-file", "--batch"], {
    cwd: repo,
    input: `${entries.map(([, object]) => object).join("\n")}\n`,
    windowsHide: true,
    maxBuffer: 512 * 1024 * 1024,
  });
  if (result.error !== undefined) {
    throw new HarnessError(`git を起動できません: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new HarnessError(
      `git cat-file --batch が失敗しました: ${result.stderr.toString().trim()}`,
    );
  }
  const out = result.stdout;
  let offset = 0;
  for (const [path, object] of entries) {
    // <object> SP blob SP <size> LF <中身> LF
    const lf = out.indexOf(0x0a, offset);
    const header = out.subarray(offset, lf).toString("utf8").split(" ");
    if (header[0] !== object || header[1] !== "blob") {
      throw new HarnessError(`git cat-file --batch の出力を読めません: ${header.join(" ")}`);
    }
    const size = Number(header[2]);
    const file = join(dir, ...path.split("/"));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, out.subarray(lf + 1, lf + 1 + size));
    offset = lf + 1 + size + 1;
  }
}

function listFiles(root: string): string[] {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else files.push(relative(root, path).replaceAll("\\", "/"));
    }
  };
  walk(root);
  return files;
}

function readStamp(dir: string): HarnessStamp | null {
  try {
    const value: unknown = JSON.parse(readFileSync(join(dir, HARNESS_STAMP_FILE), "utf8"));
    if (
      typeof value === "object" &&
      value !== null &&
      (value as { version?: unknown }).version === HARNESS_STAMP_VERSION &&
      typeof (value as { commit?: unknown }).commit === "string" &&
      typeof (value as { createdAt?: unknown }).createdAt === "string"
    ) {
      return value as HarnessStamp;
    }
  } catch {
    // 読めない・壊れている目印は、ないものとして扱う
  }
  return null;
}

/**
 * 取り出したハーネスが、コミットの中身と同じかを確かめる。ファイルの一覧（目印を除く）と、中身の blob の ID
 * （`git hash-object --no-filters`）を比べる。違うところを返す（同じなら空）
 */
export function harnessDifferences(
  repo: string,
  dir: string,
  commit: string,
  blobs: ReadonlyMap<string, string> = blobsOf(repo, commit),
): string[] {
  const stamp = readStamp(dir);
  if (stamp === null) return [`${HARNESS_STAMP_FILE} がないか読めません`];
  if (stamp.commit !== commit) return [`${HARNESS_STAMP_FILE} のコミットが ${stamp.commit} です`];
  const files = listFiles(dir).filter((file) => file !== HARNESS_STAMP_FILE);
  const problems: string[] = [];
  for (const file of files) {
    if (!blobs.has(file)) problems.push(`コミットにないファイル: ${file}`);
  }
  const present = new Set(files);
  for (const file of blobs.keys()) {
    if (!present.has(file)) problems.push(`なくなったファイル: ${file}`);
  }
  if (problems.length > 0) return problems;
  const paths = [...blobs.keys()];
  const hashes = gitOk(["hash-object", "--no-filters", "--stdin-paths"], repo, {
    input: `${paths.map((p) => join(dir, p)).join("\n")}\n`,
  })
    .trim()
    .split("\n");
  for (const [i, path] of paths.entries()) {
    if (hashes[i] !== blobs.get(path)) problems.push(`中身が変わったファイル: ${path}`);
  }
  return problems;
}

/** CLI のパッケージ（`packages/cli/`）の版 */
function versionAt(packageDir: string): string {
  try {
    const value: unknown = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
    if (typeof value === "object" && value !== null && "version" in value) {
      return typeof value.version === "string" ? value.version : "unknown";
    }
  } catch {
    // 版がわからなくても動かせる
  }
  return "unknown";
}

function prepared(ref: string, commit: string, dir: string, reused: boolean): PreparedHarness {
  return {
    ref,
    commit,
    dir,
    entry: join(dir, ...HARNESS_CLI_ENTRY.split("/")),
    pluginDir: join(dir, HARNESS_PLUGIN_DIR),
    okloomVersion: versionAt(join(dir, "packages", "cli")),
    reused,
  };
}

/**
 * 指定したコミットのハーネスを固定の場所に用意する。前に取り出したものがコミットと同じなら使い回し、違えば
 * 取り出し直す。観察モードに対応する前のコミットは例外
 */
export function prepareHarness(repo: string, ref: string): PreparedHarness {
  const commit = resolveHarnessCommit(repo, ref);
  if (git(["cat-file", "-e", `${commit}:${HARNESS_REQUIRED_FILE}`], repo).status !== 0) {
    throw new HarnessError(
      `${ref}（${commit.slice(0, 12)}）は観察モードに対応する前のコミットです（${HARNESS_REQUIRED_FILE} がありません）。採点に使うプラグインとハーネスのコミットをそろえられないので比べられません`,
    );
  }
  const root = harnessesDirOf(repo);
  const dir = join(root, commit);
  const blobs = blobsOf(repo, commit);
  if (existsSync(dir)) {
    if (harnessDifferences(repo, dir, commit, blobs).length === 0) {
      return prepared(ref, commit, dir, true);
    }
    rmSync(dir, { recursive: true, force: true });
  }
  mkdirPrivate(root);
  const temp = join(root, `.tmp-${commit}-${randomBytes(4).toString("hex")}`);
  try {
    writeBlobs(repo, blobs, temp);
    const stamp: HarnessStamp = {
      version: HARNESS_STAMP_VERSION,
      commit,
      createdAt: new Date().toISOString(),
    };
    writeFileSync(join(temp, HARNESS_STAMP_FILE), `${JSON.stringify(stamp, null, 2)}\n`);
    const problems = harnessDifferences(repo, temp, commit, blobs);
    if (problems.length > 0) {
      throw new HarnessError(
        `${commit.slice(0, 12)} のハーネスを取り出せませんでした: ${problems.slice(0, 5).join("、")}`,
      );
    }
    renameSync(temp, dir);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  return prepared(ref, commit, dir, false);
}

/** いま動いている採点のハーネス。`result.json` の `harness` に書く */
export type RunningHarness = {
  readonly okloomVersion: string;
  /** ハーネスのコミット。わからなければ "unknown" */
  readonly commit: string;
  /** コミットしていない変更が CLI かプラグインにあるか（snapshot は常に false） */
  readonly dirty: boolean;
  /**
   * どこから動いているか。snapshot：観察モードがコミットから取り出した固定の場所。checkout：Okloom の
   * リポジトリのチェックアウト。unknown：それ以外（npm で入れたものなど）
   */
  readonly source: "snapshot" | "checkout" | "unknown";
  /** `--plugin-dir` で読ませたプラグイン（OKLOOM_PLUGIN_DIR）。null なら入っているプラグイン */
  readonly pluginDir: string | null;
};

/**
 * 同じ場所を指すか。Windows では、一時ディレクトリが `C:\Users\RUNNER~1\...` のような
 * 8.3 形式の短い名前になり、git は長い名前で返す。JS の realpathSync は短い名前を
 * 長い名前に直さないので、OS に解決させる native を使う。大文字と小文字も区別しない
 */
function samePath(a: string, b: string): boolean {
  try {
    const ra = realpathSync.native(a);
    const rb = realpathSync.native(b);
    return process.platform === "win32" ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
  } catch {
    return false;
  }
}

/**
 * いま動いている CLI がどのハーネスかを調べる。CLI の場所（`packages/cli/`）から 2 つ上に目印があれば
 * 観察モードが取り出したもの、Okloom のリポジトリの中ならそのチェックアウトの HEAD を返す
 */
export function describeRunningHarness(
  env: NodeJS.ProcessEnv,
  packageDir: string = fileURLToPath(new URL("..", import.meta.url)),
): RunningHarness {
  const root = dirname(dirname(packageDir));
  const okloomVersion = versionAt(packageDir);
  const pluginDir = env[PLUGIN_DIR_ENV] || null;
  const stamp = readStamp(root);
  if (stamp !== null) {
    return { okloomVersion, commit: stamp.commit, dirty: false, source: "snapshot", pluginDir };
  }
  const top = git(["rev-parse", "--show-toplevel"], packageDir);
  if (top.status === 0 && samePath(join(top.stdout.trim(), "packages", "cli"), packageDir)) {
    const repo = top.stdout.trim();
    const head = git(["rev-parse", "HEAD"], repo);
    const status = git(["status", "--porcelain", "--", ...HARNESS_PATHS], repo);
    if (head.status === 0) {
      return {
        okloomVersion,
        commit: head.stdout.trim(),
        dirty: status.status === 0 && status.stdout.trim() !== "",
        source: "checkout",
        pluginDir,
      };
    }
  }
  return { okloomVersion, commit: "unknown", dirty: false, source: "unknown", pluginDir };
}
