/**
 * `okloom pack`：組織パック（docs/decisions.md「M7 #236」）を扱う。
 *
 * - `okloom pack add <git の URL かパス> [--ref <タグなど>]`：パックのリポジトリの指定したコミットを、リポジトリの
 *   ルートの `.okloom/packs/<名前>/<版>/` に写し、出どころ（URL・ref・コミット ID）を `source.json` に残す。
 *   作業ツリーに書くだけで、コミットと PR は人がする
 * - `okloom pack update <名前> [--ref <タグなど>] [--projects <dir>,...]`：`source.json` の出どころから新しい版を
 *   `.okloom/packs/<名前>/<版>/` に並べて写し、指定したプロジェクト（既定はそのパックを使うすべて）の設定の固定を
 *   その版に書き換える（段階的な展開。docs/decisions.md「M7 #237」）
 * - `okloom pack rollback <名前> [--to <版>] [--projects <dir>,...]`：設定の固定を、並べて残してある前の版に戻す
 * - `okloom pack prune [<名前>]`：どのプロジェクトの設定も使っていない版の写しを消す
 * - `okloom pack show`：重ねた設定と、値ごとの出どころ（どの層から来たか）を表示する
 * - `okloom pack validate <ディレクトリ>`：パックのリポジトリの中身を確かめる（パックを作る人向け）
 *
 * 重ね方と読み方の正本は config.ts（hook も使うので plugin/lib/config.ts が正本）。ここはコマンドと、
 * 作業役に渡すスキルのプラグインの組み立て（buildPackSkillsPlugin）と、`okloom tech` に渡す推奨スタック（任意の
 * `stacks.json`。形は tech.ts の parsePackStacks）を層の順に読む readPackStacksAtRef を持つ。
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Output } from "./cli.ts";
import {
  CONFIG_FILE,
  ConfigError,
  type ConfigOrigin,
  choosePackVersion,
  configPathInRepo,
  DEFAULT_LAYER,
  formatPackEntry,
  listSubdirs,
  type OkloomConfig,
  type OrgPack,
  PACK_FILE,
  PACK_MERGE_RULES,
  PACK_SOURCE_FILE,
  PACKS_DIR,
  type PackMergeRule,
  PROJECT_LAYER,
  packDirInRepo,
  packNameProblem,
  packVersionDirInRepo,
  packVersionOf,
  packVersionProblem,
  parsePackEntry,
  type ResolvedConfig,
  readResolvedConfigAtRef,
  readResolvedConfigFromFiles,
  validatePack,
} from "./config.ts";
import { readAtCommit } from "./git.ts";
import { checkSkillFile } from "./project-layer.ts";
import { isLink } from "./real-path.ts";
import { PACK_RULE_CHECKS_FILE, parseRuleChecks } from "./rule-checks.ts";
import { freshDirInside, UnsafePathError, writeInside, writeJsonInside } from "./safe-write.ts";
import { type OrgStack, PACK_STACKS_FILE, parsePackStacks } from "./tech.ts";
import { mustRunGit } from "./worktree-guard.ts";

/** パックの中のスキルの置き場所（`skills/<名前>/SKILL.md`） */
export const PACK_SKILLS_DIR = "skills";
/** 作業役と評価役に渡すスキルのプラグインの名前 */
export const PACK_SKILLS_PLUGIN = "okloom-org-packs";
const SOURCE_VERSION = 1;
const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * 写しを整形・lint の対象から外す案内（docs/decisions.md「M7 #271」）。写しはパックのコミットと同じ中身のまま
 * 置き、プロジェクトの整形で書き換えない（出どころの確かめ・compare --pack の採点と食い違わないように）
 */
export const PACK_FORMAT_HINT = `写し（${PACKS_DIR}/）はパックのコミットと同じ中身のまま置きます。プロジェクトの整形・lint の対象から外してください（Biome：biome.json の files.includes に "!**/${PACKS_DIR}"、Prettier：.prettierignore に ${PACKS_DIR}/）`;

/** `source.json`（`okloom pack add` が書く出どころ） */
export type PackSource = {
  readonly version: typeof SOURCE_VERSION;
  /** パックのリポジトリ（URL の利用者名とパスワードは落とす） */
  readonly url: string;
  /** 指定した ref（タグ・ブランチ・コミット。指定がなければ HEAD） */
  readonly ref: string;
  /** 写したコミット ID */
  readonly commit: string;
  readonly copiedAt: string;
};

const RULE_TEXT: Readonly<Record<PackMergeRule, string>> = {
  project: "プロジェクトだけが決める",
  override: "下の層が上書き",
  union: "全部の層を合わせる",
  concat: "全部の層をつなぐ",
  min: "いちばん小さい値",
  strongest: "いちばん強いモード",
  waterfall: "どれかが waterfall なら waterfall",
};

export const PACK_HELP = `使い方: okloom pack <サブコマンド> [オプション]

組織パック（会社・部署などが用意した設定・自作のチェック・スキル）を、プロジェクトの設定と重ねて使う。
パックは git のリポジトリで配り、リポジトリのルートの .okloom/packs/<名前>/ に写して版を固定する。
重ねるパックは、設定（.okloom/config.json）の packs に上の層から順に名前を並べる。
写しはパックのコミットと同じ中身のまま置くので、プロジェクトの整形・lint の対象から .okloom/packs/ を外す。

パックの写しは版ごとに .okloom/packs/<名前>/<版>/ に並べ、設定の packs に "<名前>@<版>" と書いて版を固定する
（版を書かない "<名前>" は、写しが 1 つの版だけなら使えるが、警告する）。

サブコマンド:
  add <git の URL かパス>   パックのリポジトリを写す（作業ツリーに書くだけ。コミットと PR は人がする）
  update <名前>             source.json の出どころから新しい版を並べて写し、プロジェクトの設定の固定をその版にする
                            （--projects で一部のプロジェクトだけに広げる）
  rollback <名前>           プロジェクトの設定の固定を、並べて残してある前の版（--to で版を指定）に戻す
  prune [<名前>]            どのプロジェクトの設定も使っていない版の写しを消す
  show                      重ねた設定と、値ごとの出どころ（どの層から来たか）を表示する
  validate <ディレクトリ>   パックのリポジトリの中身を確かめる

オプション:
  --ref <rev>        add・update：写すタグ・ブランチ・コミット（既定は HEAD か、update では前と同じ ref）
                     show：設定を作業ツリーではなく、このリビジョン（コミット）から読む
  --projects <dirs>  update・rollback：固定を書き換えるプロジェクトのディレクトリ（リポジトリのルートから。
                     カンマ区切り。既定はそのパックを使うすべてのプロジェクト）
  --to <版>          rollback：戻す版（既定は、いま使っている版のすぐ前に写した版）
  --project <dir>    show：プロジェクトのディレクトリ（リポジトリのルートから。既定はいまのディレクトリ）
  --json             show：JSON で出す
  -h, --help         この説明を表示する

重ね方（下の層が緩められないもの）:
  protectedPaths・secrets.add・secrets.allow（層ごとに判定し、どれかの層で秘密なら秘密）・production.deny・
  approval.escalatePaths・approval.escalateLabels・check.commands は全部の層を合わせる。approval の上限・
  budget・maxFailures・maxParallelIssues は小さいほう、modes は強いほう、profile はどれかが waterfall なら waterfall。
  setup・e2e・tests・issueLabels・effort・incident は下の層が上書きする
`;

type GitRun = (args: readonly string[], cwd: string) => string;

const gitText: GitRun = (args, cwd) =>
  mustRunGit([...args], {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 256 * 1024 * 1024,
  });

/** コミットの中のファイルの中身（バイト列）。ハッシュを照らして読む（git.ts） */
function fileBytes(ref: string, path: string, cwd: string): Buffer {
  const [object] = readAtCommit(ref, [path], { cwd });
  if (object?.type !== "blob") throw new Error(`コミットのファイルを読めません: ${path}`);
  return object.data;
}

function errorText(error: unknown): string {
  if (typeof error === "object" && error !== null && "stderr" in error) {
    const stderr = String((error as { stderr: unknown }).stderr ?? "").trim();
    if (stderr !== "") return stderr;
  }
  return error instanceof Error ? error.message : String(error);
}

/** URL の利用者名とパスワードを落とす（source.json に認証情報を残さない） */
export function withoutCredentials(url: string): string {
  return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]*@/i, "$1");
}

/**
 * Windows が装置の名前として扱い、拡張子を付けてもファイルにできない名前
 * （https://learn.microsoft.com/windows/win32/fileio/naming-a-file 2026-12-25）と、コンソールの名前（CONIN$・CONOUT$）
 */
const RESERVED_FILE_NAME = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])[ ]*(?:\.|$)/i;

/**
 * ファイルかディレクトリの 1 つの名前を、Windows・macOS・Linux のどこでも同じ名前で作れない理由。作れれば undefined。
 * 1 つの OS で確かめたパックが、ほかの OS で別の場所や別の名前に写されないように使う（docs/decisions.md「#439」）
 */
function fileNameProblem(name: string): string | undefined {
  if (name === "" || name === "." || name === "..") return "空の名前・.・.. は使えません";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: 制御文字を断るため
  const bad = /[\u0000-\u001f<>:"/\\|?*]/.exec(name);
  if (bad !== null) return `Windows で使えない文字があります（${JSON.stringify(bad[0])}）`;
  if (/[. ]$/.test(name)) return "末尾の . と空白は、Windows では落ちます";
  if (RESERVED_FILE_NAME.test(name)) return "Windows では装置の名前なので、ファイルにできません";
  return undefined;
}

/** パックのファイルのパスのうち、どの OS でも同じ場所に写せないもの */
function packPathProblems(paths: Iterable<string>): string[] {
  const problems: string[] = [];
  /** 大文字小文字と文字の組み立て方の違いをそろえたパス → 先に見たパス */
  const seen = new Map<string, string>([[PACK_SOURCE_FILE, PACK_SOURCE_FILE]]);
  for (const path of paths) {
    const parts = path.split("/");
    for (const [index, part] of parts.entries()) {
      const problem = part.toLowerCase() === ".git" ? ".git は使えません" : fileNameProblem(part);
      if (problem !== undefined) {
        problems.push(`${JSON.stringify(path)}: ファイルの名前を写せません（${problem}）`);
        break;
      }
      const until = parts.slice(0, index + 1).join("/");
      const key = until.normalize("NFC").toLowerCase();
      const same = seen.get(key) ?? until;
      seen.set(key, same);
      if (same !== until) {
        problems.push(
          `${path}: ${same} と、大文字小文字か文字の組み立て方だけが違います（同じファイルになる OS があります）`,
        );
        break;
      }
    }
  }
  return problems;
}

/**
 * パックのリポジトリの中身（パスと中身）の誤り。取り込む前（add・update・validate）は、名前・版・ファイルの名前を
 * どの OS でも同じ場所に写せるかも確かめる（portable）。すでに取り込んだ写しを読むときは確かめず、いままで使えていた
 * パックで止まらないようにする（docs/decisions.md「#439」）
 */
export function packContentProblems(
  files: ReadonlyMap<string, Buffer>,
  portable: boolean,
): {
  readonly pack: OrgPack | null;
  readonly problems: readonly string[];
} {
  const problems: string[] = portable ? packPathProblems(files.keys()) : [];
  const text = (path: string) =>
    files
      .get(path)
      ?.toString("utf8")
      .replace(/^\uFEFF/, "");
  const packText = text(PACK_FILE);
  let pack: OrgPack | null = null;
  if (packText === undefined) {
    problems.push(`${PACK_FILE} がありません（パックのリポジトリのルートに置いてください）`);
  } else {
    let value: unknown;
    try {
      value = JSON.parse(packText);
    } catch (error) {
      problems.push(`${PACK_FILE}: JSON として読めません: ${(error as Error).message}`);
    }
    if (value !== undefined) {
      const validated = validatePack(value);
      if (validated.ok) {
        pack = validated.pack;
        for (const [key, name] of portable
          ? ([
              ["name", pack.name],
              ["release", pack.release],
            ] as const)
          : []) {
          const problem = name === null ? undefined : fileNameProblem(name);
          if (problem !== undefined)
            problems.push(
              `${PACK_FILE}: ${key}: ${name}: ディレクトリの名前にできません（${problem}）`,
            );
        }
      } else problems.push(...validated.problems.map((p) => `${PACK_FILE}: ${p}`));
    }
  }
  const checks = text(PACK_RULE_CHECKS_FILE);
  if (checks !== undefined) {
    const parsed = parseRuleChecks(checks);
    if (!parsed.ok) problems.push(...parsed.problems.map((p) => `${PACK_RULE_CHECKS_FILE}: ${p}`));
  }
  const stacks = text(PACK_STACKS_FILE);
  if (stacks !== undefined) {
    let value: unknown;
    try {
      value = JSON.parse(stacks);
    } catch (error) {
      problems.push(`${PACK_STACKS_FILE}: JSON として読めません: ${(error as Error).message}`);
    }
    if (value !== undefined) {
      const parsed = parsePackStacks(value);
      if (!parsed.ok) problems.push(...parsed.problems.map((p) => `${PACK_STACKS_FILE}: ${p}`));
    }
  }
  const skills = new Set<string>();
  for (const path of files.keys()) {
    const match = new RegExp(`^${PACK_SKILLS_DIR}/([^/]+)/`).exec(path);
    if (match !== null) skills.add(match[1] as string);
  }
  for (const name of skills) {
    if (!SKILL_NAME.test(name)) {
      problems.push(`${PACK_SKILLS_DIR}/${name}: スキルの名前は英小文字・数字・- にしてください`);
      continue;
    }
    const skill = text(`${PACK_SKILLS_DIR}/${name}/SKILL.md`);
    if (skill === undefined) {
      problems.push(`${PACK_SKILLS_DIR}/${name}/SKILL.md がありません`);
      continue;
    }
    problems.push(
      ...checkSkillFile(skill.replaceAll("\r\n", "\n"), name).map(
        (p) => `${PACK_SKILLS_DIR}/${name}/SKILL.md: ${p}`,
      ),
    );
  }
  return { pack, problems };
}

/** パックのディレクトリ（作業ツリー）のファイルを読む。`.git` は除く */
function readDirFiles(dir: string): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile())
        files.set(relative(dir, path).replaceAll("\\", "/"), readFileSync(path));
    }
  };
  walk(dir);
  return files;
}

export type Fetched =
  | {
      readonly ok: true;
      readonly files: Map<string, Buffer>;
      readonly commit: string;
      readonly pack: OrgPack;
    }
  | { readonly ok: false; readonly reason: string };

/**
 * パックのリポジトリの ref のコミットを一時的な場所に取り出して読み、中身を確かめる。
 *
 * 手元のパスのリポジトリも `--no-local` で git の転送の仕組みを通して取る（Issue #369）。手元のパスからの clone は
 * 既定ではオブジェクトのファイルを写すので、そのリポジトリで git が裏で動かした自動の整理（auto gc・auto maintenance）が
 * ばらばらのオブジェクトをパックにまとめて元のファイルを消すと、`fatal: failed to copy file` で落ちる。転送の仕組みは
 * オブジェクトを git のオブジェクトの読み取りで集めるので、整理と重なっても落ちない。URL のリポジトリには効き目がない
 */
export function fetchPack(source: string, ref: string, git: GitRun = gitText): Fetched {
  const scratch = mkdtempSync(join(tmpdir(), "okloom-pack-"));
  try {
    const clone = join(scratch, "pack.git");
    try {
      git(["clone", "--quiet", "--bare", "--no-local", "--", source, clone], scratch);
    } catch (error) {
      return {
        ok: false,
        reason: `パックのリポジトリを取得できません（${source}）: ${errorText(error)}`,
      };
    }
    let commit: string | undefined;
    for (const candidate of [ref, `origin/${ref}`]) {
      try {
        commit = git(["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`], clone).trim();
        if (commit !== "") break;
      } catch {
        commit = undefined;
      }
    }
    if (commit === undefined || commit === "") {
      return { ok: false, reason: `ref が見つかりません（${ref}）` };
    }
    const listed = git(["ls-tree", "-r", "-z", "--name-only", commit], clone)
      .split("\0")
      .filter((path) => path !== "" && path !== PACK_SOURCE_FILE);
    const files = new Map<string, Buffer>();
    for (const path of listed) files.set(path, fileBytes(commit, path, clone));
    const checked = packContentProblems(files, true);
    if (checked.pack === null || checked.problems.length > 0) {
      return {
        ok: false,
        reason: `パックの中身が正しくありません（${source} の ${commit.slice(0, 12)}）:\n${checked.problems.map((p) => `  - ${p}`).join("\n")}`,
      };
    }
    return { ok: true, files, commit, pack: checked.pack };
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** root の中の写した先（dest）を作り直す */
export function writePack(
  root: string,
  dest: string,
  files: ReadonlyMap<string, Buffer>,
  source: PackSource,
): void {
  freshDirInside(root, dest);
  for (const [path, content] of files) writeInside(root, join(dest, path), content);
  writeJsonInside(root, join(dest, PACK_SOURCE_FILE), source);
}

function repoTop(cwd: string, git: GitRun): string {
  return git(["rev-parse", "--show-toplevel"], cwd).trim();
}

/** 出どころのファイル（source.json）を読む。なければ・形が違えば null */
export function parsePackSource(text: string | null): PackSource | null {
  if (text === null) return null;
  try {
    const value = JSON.parse(text.replace(/^\uFEFF/, "")) as Record<string, unknown>;
    if (
      value.version === SOURCE_VERSION &&
      typeof value.url === "string" &&
      typeof value.ref === "string" &&
      typeof value.commit === "string" &&
      typeof value.copiedAt === "string"
    ) {
      return value as unknown as PackSource;
    }
  } catch {
    // 形が違う
  }
  return null;
}

type PackOptions = {
  ref?: string | undefined;
  project?: string | undefined;
  projects?: string | undefined;
  to?: string | undefined;
  json?: boolean | undefined;
  help?: boolean | undefined;
};

export function packCommand(
  args: readonly string[],
  output: Output,
  options: { readonly cwd?: string; readonly now?: () => Date } = {},
): number {
  let values: PackOptions;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: [...args],
      options: {
        ref: { type: "string" },
        project: { type: "string" },
        projects: { type: "string" },
        to: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: true,
    }));
  } catch (error) {
    output.stderr(`okloom pack: ${(error as Error).message}\n\n${PACK_HELP}`);
    return 1;
  }
  if (values.help === true) {
    output.stdout(PACK_HELP);
    return 0;
  }
  const cwd = options.cwd ?? process.cwd();
  const now = options.now ?? (() => new Date());
  const [sub, ...rest] = positionals;
  try {
    switch (sub) {
      case "add":
      case "update":
        if (rest.length !== 1) break;
        return copyPack(sub, rest[0] as string, values, cwd, now, output);
      case "rollback":
        if (rest.length !== 1) break;
        return rollbackPack(rest[0] as string, values, cwd, output);
      case "prune":
        if (rest.length > 1) break;
        return prunePacks(rest[0], cwd, output);
      case "show":
        if (rest.length !== 0) break;
        return showPacks(values, cwd, output);
      case "validate": {
        if (rest.length !== 1) break;
        return validatePackDir(resolve(cwd, rest[0] as string), output);
      }
      default:
        break;
    }
  } catch (error) {
    if (
      error instanceof ConfigError ||
      error instanceof PackError ||
      error instanceof UnsafePathError
    ) {
      output.stderr(`okloom pack: ${error.message}\n`);
      return 1;
    }
    throw error;
  }
  output.stderr(`okloom pack: サブコマンドと引数を確かめてください\n\n${PACK_HELP}`);
  return 1;
}

/** 利用者に理由を示して止まる失敗 */
export class PackError extends Error {}

/** portable は、新しく写す（update）ときの確かめ（packContentProblems） */
function checkPackName(name: string, portable = false): void {
  const problem = packNameProblem(name) ?? (portable ? fileNameProblem(name) : undefined);
  if (problem !== undefined)
    throw new PackError(`パックの名前 ${JSON.stringify(name)}: ${problem}`);
}

/** root から path までの途中と path がリンクなら、消さずに止まる。消す前に使う */
function assertNoLinkedPath(root: string, path: string): void {
  let current = root;
  for (const part of path.split("/")) {
    current = join(current, part);
    if (isLink(current)) {
      throw new PackError(
        `${relative(root, current).replaceAll("\\", "/")} がリンクなので、何も消さずに止めました。ふつうのディレクトリに戻してください`,
      );
    }
  }
}

/** 写してある版と、その出どころ（写した時刻の古い順） */
export type CopiedVersion = { readonly version: string; readonly source: PackSource | null };

/** 作業ツリーの `.okloom/packs/<名前>/` に写してある版を、写した時刻の古い順に並べる */
export function copiedVersions(top: string, name: string): CopiedVersion[] {
  const dir = join(top, ...packDirInRepo(name).split("/"));
  return listSubdirs(dir)
    .map((version) => {
      const file = join(dir, version, PACK_SOURCE_FILE);
      return {
        version,
        source: parsePackSource(existsSync(file) ? readFileSync(file, "utf8") : null),
      };
    })
    .sort(
      (a, b) =>
        (a.source?.copiedAt ?? "").localeCompare(b.source?.copiedAt ?? "") ||
        a.version.localeCompare(b.version),
    );
}

/** 作業ツリーのプロジェクトの設定（`.okloom/config.json`）。projectDir はリポジトリのルートから */
type ProjectConfig = { readonly projectDir: string; readonly path: string; readonly text: string };

/** 作業ツリーにあるプロジェクトの設定を並べる（git が追跡しているものと、無視していない新しいもの） */
export function projectConfigs(top: string): ProjectConfig[] {
  const listed = gitText(
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--full-name"],
    top,
  )
    .split("\0")
    .filter((path) => path === CONFIG_FILE || path.endsWith(`/${CONFIG_FILE}`));
  const configs: ProjectConfig[] = [];
  for (const path of [...new Set(listed)].sort()) {
    const file = join(top, ...path.split("/"));
    if (!existsSync(file)) continue;
    const projectDir = path === CONFIG_FILE ? "." : path.slice(0, -(CONFIG_FILE.length + 1));
    configs.push({ projectDir, path, text: readFileSync(file, "utf8") });
  }
  return configs;
}

/** 設定の packs の中の、そのパックの項目（なければ undefined） */
export function packEntryIn(text: string, name: string): string | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || !("packs" in value)) return undefined;
  const packs = (value as { packs: unknown }).packs;
  if (!Array.isArray(packs)) return undefined;
  return packs.find(
    (entry): entry is string => typeof entry === "string" && parsePackEntry(entry).name === name,
  );
}

/**
 * 設定ファイルの中身の packs の、そのパックの項目を entry に書き換える。ほかの書き方（字下げ・並び・改行）は
 * そのままにする。packs の配列を文字のまま見つけられなければ、JSON を整形し直して書く
 */
export function rewritePackEntry(text: string, name: string, entry: string): string {
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const body = text.slice(bom.length);
  const value = JSON.parse(body) as Record<string, unknown>;
  const packs = Array.isArray(value.packs) ? value.packs : [];
  const expected = {
    ...value,
    packs: packs.map((p) => (typeof p === "string" && parsePackEntry(p).name === name ? entry : p)),
  };
  const wanted = JSON.stringify(expected);
  const quoted = JSON.stringify(entry);
  const item = new RegExp(`"${name}(?:@[^"\\\\]*)?"`, "g");
  for (const match of body.matchAll(/"packs"\s*:\s*\[[^\]]*\]/g)) {
    const at = match.index ?? 0;
    const replaced = match[0].replace(item, quoted);
    const candidate = body.slice(0, at) + replaced + body.slice(at + match[0].length);
    try {
      if (JSON.stringify(JSON.parse(candidate)) === wanted) return bom + candidate;
    } catch {
      // ほかの場所の "packs" だった
    }
  }
  return `${JSON.stringify(expected, null, 2)}\n`;
}

/** --projects を読み、そのパックを使うプロジェクトのうち書き換えるものを返す */
function targetProjects(
  top: string,
  name: string,
  projects: string | undefined,
): { readonly users: ProjectConfig[]; readonly targets: ProjectConfig[] } {
  const users = projectConfigs(top).filter((c) => packEntryIn(c.text, name) !== undefined);
  if (projects === undefined) return { users, targets: users };
  const wanted = projects
    .split(",")
    .map(
      (dir) =>
        dir
          .trim()
          .replaceAll("\\", "/")
          .replace(/^\.\/?/, "")
          .replace(/\/+$/, "") || ".",
    )
    .filter((dir, index, all) => all.indexOf(dir) === index);
  const targets: ProjectConfig[] = [];
  for (const dir of wanted) {
    const found = users.find((c) => c.projectDir === dir);
    if (found === undefined) {
      throw new PackError(
        `プロジェクト ${dir} の設定（${configPathInRepo(dir)}）は ${name} を packs に書いていません（${name} を使うプロジェクト: ${users.map((c) => c.projectDir).join("・") || "なし"}）`,
      );
    }
    targets.push(found);
  }
  return { users, targets };
}

/** プロジェクトの設定の固定を書き換える。書き換えたものを返す */
function repin(
  top: string,
  name: string,
  targets: readonly ProjectConfig[],
  versionOf: (project: ProjectConfig) => string,
): { readonly projectDir: string; readonly from: string; readonly to: string }[] {
  const changes: { projectDir: string; from: string; to: string }[] = [];
  for (const project of targets) {
    const from = packEntryIn(project.text, name) as string;
    const to = formatPackEntry({ name, version: versionOf(project) });
    if (from === to) continue;
    writeInside(top, project.path, rewritePackEntry(project.text, name, to));
    changes.push({ projectDir: project.projectDir, from, to });
  }
  return changes;
}

function copyPack(
  sub: "add" | "update",
  target: string,
  values: PackOptions,
  cwd: string,
  now: () => Date,
  output: Output,
): number {
  let top: string;
  try {
    top = repoTop(cwd, gitText);
  } catch (error) {
    output.stderr(`okloom pack: git のリポジトリの中で動かしてください: ${errorText(error)}\n`);
    return 1;
  }
  if (sub === "add" && values.projects !== undefined) {
    output.stderr(
      "okloom pack add: --projects は update・rollback で使います（add の後は、設定の packs に自分で足してください）\n",
    );
    return 1;
  }
  let source = target;
  let ref = values.ref ?? "HEAD";
  let expectedName: string | undefined;
  if (sub === "update") {
    checkPackName(target, true);
    expectedName = target;
    const recorded = copiedVersions(top, target)
      .map((copied) => copied.source)
      .filter((copied) => copied !== null)
      .at(-1);
    if (recorded === undefined) {
      output.stderr(
        `okloom pack update: ${packDirInRepo(target)}/<版>/${PACK_SOURCE_FILE} が読めません（okloom pack add で写したパックだけを写し直せます）\n`,
      );
      return 1;
    }
    source = recorded.url;
    ref = values.ref ?? recorded.ref;
  } else if (existsSync(resolve(cwd, target))) {
    // 手元のパスは、どこから動かしても同じものを指すよう絶対パスにする
    source = resolve(cwd, target);
  }
  if (ref.startsWith("-")) {
    output.stderr("okloom pack: --ref にはタグ・ブランチ・コミットの名前を渡してください\n");
    return 1;
  }
  // 書き換えるプロジェクトは、写す前に確かめる（誤りなら何も書かない）
  const projects = sub === "update" ? targetProjects(top, target, values.projects) : undefined;
  const fetched = fetchPack(source, ref, gitText);
  if (!fetched.ok) {
    output.stderr(`okloom pack ${sub}: ${fetched.reason}\n`);
    return 1;
  }
  const name = fetched.pack.name;
  if (expectedName !== undefined && name !== expectedName) {
    output.stderr(
      `okloom pack update: 取得したパックの名前（${name}）が、写し直す名前（${expectedName}）と違います\n`,
    );
    return 1;
  }
  const version = packVersionOf(fetched.pack.release, {
    url: source,
    ref,
    commit: fetched.commit,
  }) as string;
  const existing = copiedVersions(top, name);
  if (sub === "add" && existing.length > 0) {
    output.stderr(
      `okloom pack add: ${packDirInRepo(name)} はもうあります（版 ${existing.map((c) => c.version).join("・")}）。新しい版は okloom pack update ${name} --ref <ref> で写してください\n`,
    );
    return 1;
  }
  const dest = join(top, ...packVersionDirInRepo(name, version).split("/"));
  const same = existing.find((copied) => copied.version === version);
  // 大文字と小文字を区別しない OS では、同じディレクトリになる
  const similar = existing.find(
    (copied) =>
      copied.version !== version && copied.version.toLowerCase() === version.toLowerCase(),
  );
  if (similar !== undefined) {
    output.stderr(
      `okloom pack update: 版 ${version} は、もう写してある版 ${similar.version} と大文字と小文字だけが違います。OS によっては同じ場所になるので、パックの release を別の番号にしてから写してください\n`,
    );
    return 1;
  }
  if (same !== undefined && same.source?.commit !== fetched.commit) {
    output.stderr(
      `okloom pack update: 版 ${version} はもう写してあり、中身のコミットが違います（写してあるのは ${same.source?.commit.slice(0, 12) ?? "出どころの記録なし"}、取得したのは ${fetched.commit.slice(0, 12)}）。パックの release を上げてから写してください\n`,
    );
    return 1;
  }
  const release = fetched.pack.release === null ? "" : `（版 ${fetched.pack.release}）`;
  if (same === undefined) {
    writePack(top, dest, fetched.files, {
      version: SOURCE_VERSION,
      url: withoutCredentials(source),
      ref,
      commit: fetched.commit,
      copiedAt: now().toISOString(),
    });
    output.stdout(
      `${packVersionDirInRepo(name, version)} に ${name}${release}を写しました（${withoutCredentials(source)} の ${ref}、コミット ${fetched.commit.slice(0, 12)}）\n`,
    );
    output.stdout(`${PACK_FORMAT_HINT}\n`);
  } else {
    output.stdout(
      `${packVersionDirInRepo(name, version)} に同じコミットの ${name}${release}が写してあります\n`,
    );
  }
  const entry = formatPackEntry({ name, version });
  if (projects === undefined) {
    output.stdout(
      `設定（.okloom/config.json）の packs に "${entry}" を上の層から順になる位置に足し、okloom pack show で重ねた結果を確かめてから、コミットして PR にしてください\n`,
    );
    return 0;
  }
  const changes = repin(top, name, projects.targets, () => version);
  reportChanges(changes, output);
  const rest = projects.users.filter(
    (user) => !projects.targets.some((t) => t.projectDir === user.projectDir),
  );
  if (rest.length > 0) {
    output.stdout(
      `次のプロジェクトはいまの版のままです: ${rest.map((r) => `${r.projectDir}（${packEntryIn(r.text, name)}）`).join("・")}\n`,
    );
  }
  output.stdout(
    `okloom pack show で重ねた結果を確かめてから、コミットして PR にしてください。戻すときは okloom pack rollback ${name}${values.projects === undefined ? "" : ` --projects ${values.projects}`}、使わなくなった版の写しは okloom pack prune ${name} で消します\n`,
  );
  return 0;
}

function reportChanges(
  changes: readonly { projectDir: string; from: string; to: string }[],
  output: Output,
): void {
  if (changes.length === 0) {
    output.stdout("設定の固定を書き換えたプロジェクトはありません（もうその版でした）\n");
    return;
  }
  for (const change of changes) {
    output.stdout(
      `${configPathInRepo(change.projectDir)}: packs の "${change.from}" を "${change.to}" にしました\n`,
    );
  }
}

function rollbackPack(name: string, values: PackOptions, cwd: string, output: Output): number {
  checkPackName(name);
  if (values.to !== undefined) {
    const problem = packVersionProblem(values.to);
    if (problem !== undefined)
      throw new PackError(`--to の ${JSON.stringify(values.to)}: ${problem}`);
  }
  const top = repoTop(cwd, gitText);
  const { targets } = targetProjects(top, name, values.projects);
  if (targets.length === 0) {
    throw new PackError(`${name} を packs に書いたプロジェクトがありません`);
  }
  const copied = copiedVersions(top, name);
  const versions = copied.map((c) => c.version);
  if (values.to !== undefined && !versions.includes(values.to)) {
    throw new PackError(
      `${packVersionDirInRepo(name, values.to)}/ がありません（いまある版: ${versions.join("・") || "なし"}）。消した版は okloom pack update ${name} --ref <その版の ref> --projects <dir> で写し直してください`,
    );
  }
  const targetOf = (project: ProjectConfig): string => {
    const entry = parsePackEntry(packEntryIn(project.text, name) as string);
    const current = choosePackVersion(entry, versions);
    if (!current.ok) throw new PackError(current.problem);
    if (values.to !== undefined) return values.to;
    const index = versions.indexOf(current.version);
    if (index <= 0) {
      throw new PackError(
        `プロジェクト ${project.projectDir} の ${name} の版 ${current.version} より前に写した版がありません。okloom pack update ${name} --ref <前の ref> --projects ${project.projectDir} で前の版を写すか、--to で版を指定してください`,
      );
    }
    return versions[index - 1] as string;
  };
  // 書き換える前に、すべてのプロジェクトの戻し先を決める（途中で止まって一部だけ書き換えない）
  const chosen = new Map(targets.map((project) => [project.projectDir, targetOf(project)]));
  const changes = repin(top, name, targets, (project) => chosen.get(project.projectDir) as string);
  reportChanges(changes, output);
  output.stdout(
    "okloom pack show で重ねた結果を確かめてから、コミットして PR にしてください（PR の revert でも戻せます）\n",
  );
  return 0;
}

function prunePacks(only: string | undefined, cwd: string, output: Output): number {
  if (only !== undefined) checkPackName(only);
  const top = repoTop(cwd, gitText);
  assertNoLinkedPath(top, only === undefined ? PACKS_DIR : packDirInRepo(only));
  const names = only === undefined ? listSubdirs(join(top, ...PACKS_DIR.split("/"))) : [only];
  const configs = projectConfigs(top);
  let removed = 0;
  const keep = (dir: string, why: string): void =>
    output.stderr(`okloom pack prune: ${dir}/ は${why}ので、残しました\n`);
  for (const name of names.sort()) {
    if (packNameProblem(name) !== undefined) {
      keep(packDirInRepo(name), "パックの名前の形ではない");
      continue;
    }
    const copies = copiedVersions(top, name);
    const versions = copies.map((c) => c.version);
    const used = new Set<string>();
    for (const config of configs) {
      const entry = packEntryIn(config.text, name);
      if (entry === undefined) continue;
      const chosen = choosePackVersion(parsePackEntry(entry), versions);
      if (chosen.ok) used.add(chosen.version);
      else {
        // 固定のない設定がどの版を使うか決まらないので、この名前の版は消さない
        output.stderr(`okloom pack prune: ${chosen.problem}（${name} の写しは消しません）\n`);
        versions.forEach((v) => {
          used.add(v);
        });
      }
    }
    for (const { version, source } of copies) {
      if (used.has(version)) continue;
      if (source === null || packVersionProblem(version) !== undefined) {
        keep(
          packVersionDirInRepo(name, version),
          `okloom pack add で写したものと確かめられない（${PACK_SOURCE_FILE} がないか読めないか、版の形ではない）`,
        );
        continue;
      }
      rmSync(join(top, ...packVersionDirInRepo(name, version).split("/")), {
        recursive: true,
        force: true,
        maxRetries: 3,
      });
      removed += 1;
      output.stdout(
        `${packVersionDirInRepo(name, version)}/ を消しました（どの設定も使っていません）\n`,
      );
    }
    const dir = join(top, ...packDirInRepo(name).split("/"));
    if (existsSync(dir) && readdirSync(dir).length === 0) rmSync(dir, { recursive: true });
  }
  if (removed === 0) output.stdout("消す写しはありません\n");
  else output.stdout("コミットして PR にしてください\n");
  return 0;
}

function showPacks(values: PackOptions, cwd: string, output: Output): number {
  let top: string;
  let prefix: string;
  try {
    top = repoTop(cwd, gitText);
    prefix = gitText(["rev-parse", "--show-prefix"], cwd).trim().replace(/\/$/, "");
  } catch (error) {
    output.stderr(`okloom pack: git のリポジトリの中で動かしてください: ${errorText(error)}\n`);
    return 1;
  }
  const projectDir =
    (values.project ?? prefix)
      .replaceAll("\\", "/")
      .replace(/^\.\/?/, "")
      .replace(/\/+$/, "") || ".";
  const ref = values.ref;
  const resolved: ResolvedConfig =
    ref === undefined
      ? readResolvedConfigFromFiles({ repoDir: top, projectDir })
      : readResolvedConfigAtRef({ repoDir: top, ref, projectDir });
  const readSource = (dir: string): PackSource | null => {
    const path = `${dir}/${PACK_SOURCE_FILE}`;
    if (ref === undefined) {
      const file = join(top, ...path.split("/"));
      return parsePackSource(existsSync(file) ? readFileSync(file, "utf8") : null);
    }
    try {
      return parsePackSource(gitText(["show", `${ref}:${path}`], top));
    } catch {
      return null;
    }
  };
  for (const warning of resolved.warnings) output.stderr(`okloom pack show: 警告: ${warning}\n`);
  const layers = [
    ...resolved.packs.map((pack) => ({
      name: pack.name,
      layer: pack.layer,
      release: pack.release,
      version: pack.version,
      pinned: pack.pinned,
      source: readSource(pack.dir),
      path: pack.dir,
    })),
    {
      name: PROJECT_LAYER,
      layer: null,
      release: null,
      version: null,
      pinned: null,
      source: null,
      path: configPathInRepo(projectDir),
    },
  ];
  if (values.json === true) {
    output.stdout(
      `${JSON.stringify({ projectDir, ref: ref ?? null, layers, warnings: resolved.warnings, origins: resolved.origins, config: resolved.config }, null, 2)}\n`,
    );
    return 0;
  }
  output.stdout(formatShow(projectDir, ref, layers, resolved.origins, resolved.config));
  return 0;
}

type ShownLayer = {
  readonly name: string;
  readonly layer: string | null;
  readonly release: string | null;
  /** 写しの版（プロジェクトは null） */
  readonly version: string | null;
  /** 設定で版を固定したか（プロジェクトは null） */
  readonly pinned: boolean | null;
  readonly source: PackSource | null;
  readonly path?: string;
};

/** `okloom pack show` の表示 */
export function formatShow(
  projectDir: string,
  ref: string | undefined,
  layers: readonly ShownLayer[],
  origins: readonly ConfigOrigin[],
  config: OkloomConfig,
): string {
  const lines = [
    `プロジェクト ${projectDir} の設定（${ref === undefined ? "作業ツリー" : `リビジョン ${ref}`}）`,
    "",
    "層（上から順。下の層ほど後に重ねる）:",
  ];
  layers.forEach((layer, index) => {
    if (layer.name === PROJECT_LAYER) {
      lines.push(`  ${index + 1}. プロジェクト（${layer.path ?? ""}）`);
      return;
    }
    const facts = [
      layer.layer === null ? undefined : `層 ${layer.layer}`,
      layer.version === null
        ? undefined
        : `版 ${layer.version}${layer.pinned === true ? "（固定）" : "（固定していません）"}`,
      layer.source === null
        ? "出どころの記録なし"
        : `${layer.source.url} の ${layer.source.ref}（${layer.source.commit.slice(0, 12)}）`,
    ].filter((fact) => fact !== undefined);
    lines.push(`  ${index + 1}. ${layer.name}（${facts.join("・")}）`);
  });
  lines.push("", "値と出どころ:");
  if (origins.length === 0) lines.push("  （重ねたパックはありません）");
  for (const origin of origins) {
    const from = origin.layers
      .map((name) =>
        name === PROJECT_LAYER ? "プロジェクト" : name === DEFAULT_LAYER ? "既定値" : name,
      )
      .join("・");
    lines.push(
      `  ${origin.key} = ${JSON.stringify(origin.value)}  ← ${from}（${RULE_TEXT[origin.rule]}）`,
    );
  }
  const secretLayers = config.secrets.upper?.length ?? 0;
  lines.push(
    "",
    "ここにない値は Okloom の既定値です（常に保護するパス・秘密らしいファイルの既定など）。",
    secretLayers > 0
      ? `秘密らしいファイルは、パックの ${secretLayers} つの層とプロジェクトのそれぞれで判定し、どれかで秘密なら読ませません。`
      : "",
    `重ね方の一覧: ${Object.keys(PACK_MERGE_RULES).length} 項目（okloom pack --help）`,
  );
  return `${lines.filter((line, i, all) => !(line === "" && all[i - 1] === "")).join("\n")}\n`;
}

function validatePackDir(dir: string, output: Output): number {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    output.stderr(`okloom pack validate: ディレクトリがありません: ${dir}\n`);
    return 1;
  }
  const checked = packContentProblems(readDirFiles(dir), true);
  if (checked.pack === null || checked.problems.length > 0) {
    output.stderr(
      `okloom pack validate: パックの中身が正しくありません:\n${checked.problems.map((p) => `  - ${p}\n`).join("")}`,
    );
    return 1;
  }
  output.stdout(
    `パック ${checked.pack.name}${checked.pack.release === null ? "" : `（版 ${checked.pack.release}）`}の中身は正しい形です\n`,
  );
  return 0;
}

/**
 * パックのスキルを、作業役と評価役に `--plugin-dir` で渡す 1 つのプラグインに組む（docs/decisions.md「M7 #236」）。
 * packs は設定の packs の項目（`<名前>@<版>` か `<名前>`）。ベースのコミット（ref）の
 * `.okloom/packs/<名前>/<版>/skills/<スキル>/` を読み、同じ名前は下の層（後のパック）が上書きし、
 * プロジェクト（リポジトリのルートかプロジェクトのディレクトリの `.claude/skills/<スキル>/`）にあればパックのものは
 * 渡さない。渡すスキルがなければ null
 */
export function buildPackSkillsPlugin(options: {
  readonly repoDir: string;
  readonly ref: string;
  readonly projectDir: string;
  readonly packs: readonly string[];
  readonly outDir: string;
}): { readonly dir: string; readonly skills: readonly string[] } | null {
  const { repoDir, ref } = options;
  const exists = (path: string): boolean => {
    try {
      mustRunGit(["cat-file", "-e", `${ref}:${path}`], { cwd: repoDir, stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  };
  const chosen = new Map<string, { readonly packDir: string; readonly files: readonly string[] }>();
  for (const entry of options.packs) {
    const packDir = packDirAtRef(repoDir, ref, entry);
    if (packDir === null) continue;
    const base = `${packDir}/${PACK_SKILLS_DIR}/`;
    let listed: string[];
    try {
      listed = gitText(
        ["ls-tree", "-r", "-z", "--name-only", "--full-tree", ref, "--", base],
        repoDir,
      )
        .split("\0")
        .filter((path) => path.startsWith(base));
    } catch {
      continue;
    }
    const bySkill = new Map<string, string[]>();
    for (const path of listed) {
      const name = path.slice(base.length).split("/")[0] as string;
      if (!SKILL_NAME.test(name)) continue;
      bySkill.set(name, [...(bySkill.get(name) ?? []), path]);
    }
    for (const [name, files] of bySkill) chosen.set(name, { packDir, files });
  }
  const projectSkillDirs = [
    ".claude/skills",
    ...(options.projectDir === "." ? [] : [`${options.projectDir}/.claude/skills`]),
  ];
  const skills = [...chosen.entries()].filter(
    ([name]) => !projectSkillDirs.some((dir) => exists(`${dir}/${name}/SKILL.md`)),
  );
  if (skills.length === 0) return null;
  freshDirInside(dirname(options.outDir), options.outDir);
  writeJsonInside(options.outDir, ".claude-plugin/plugin.json", {
    name: PACK_SKILLS_PLUGIN,
    version: "0.0.0",
    description: "Okloom が組織パックのスキルを重ねて組んだもの（実行ごとに作る）",
  });
  for (const [name, { packDir, files }] of skills) {
    const base = `${packDir}/${PACK_SKILLS_DIR}/${name}/`;
    for (const path of files) {
      writeInside(
        options.outDir,
        `${PACK_SKILLS_DIR}/${name}/${path.slice(base.length)}`,
        fileBytes(ref, path, repoDir),
      );
    }
  }
  return { dir: options.outDir, skills: skills.map(([name]) => name).sort() };
}

/**
 * 組織パックの推奨スタックの一覧（`stacks.json`。docs/decisions.md「#345」）を、ベースのコミット（ref）の
 * `.okloom/packs/<名前>/<版>/stacks.json` から、設定の packs の順（上の層から）につないで読む。読めない・形の
 * 違うファイルは飛ばし、理由を problems に返す（候補は出せるので止めない）
 */
export function readPackStacksAtRef(options: {
  readonly repoDir: string;
  readonly ref: string;
  readonly packs: readonly string[];
}): { readonly stacks: OrgStack[]; readonly problems: string[] } {
  const stacks: OrgStack[] = [];
  const problems: string[] = [];
  for (const entry of options.packs) {
    const packDir = packDirAtRef(options.repoDir, options.ref, entry);
    if (packDir === null) continue;
    const path = `${packDir}/${PACK_STACKS_FILE}`;
    let text: string;
    try {
      text = gitText(["show", `${options.ref}:${path}`], options.repoDir);
    } catch {
      continue;
    }
    let value: unknown;
    try {
      value = JSON.parse(text.replace(/^\uFEFF/, ""));
    } catch (error) {
      problems.push(`${path}: JSON として読めません: ${(error as Error).message}`);
      continue;
    }
    const parsed = parsePackStacks(value);
    if (!parsed.ok) {
      problems.push(...parsed.problems.map((p) => `${path}: ${p}`));
      continue;
    }
    const name = parsePackEntry(entry).name;
    stacks.push(...parsed.value.map((stack) => ({ ...stack, pack: name })));
  }
  return { stacks, problems };
}

/** ref のコミットで、設定の packs の項目が指す写しのディレクトリ（決まらなければ null。誤りは設定を読むところで出す） */
function packDirAtRef(repoDir: string, ref: string, entry: string): string | null {
  const parsed = parsePackEntry(entry);
  const dir = packDirInRepo(parsed.name);
  let listed: string;
  try {
    listed = gitText(["ls-tree", "-z", "--full-tree", ref, "--", `${dir}/`], repoDir);
  } catch {
    return null;
  }
  const versions = listed
    .split("\0")
    .map((line) => /^\S+ tree \S+\t(.*)$/.exec(line)?.[1])
    .filter((path): path is string => path?.startsWith(`${dir}/`) === true)
    .map((path) => path.slice(dir.length + 1));
  const chosen = choosePackVersion(parsed, versions);
  return chosen.ok ? packVersionDirInRepo(parsed.name, chosen.version) : null;
}

/**
 * worktree の中で、プロジェクトの設定が重ねるパックを差し替える（`okloom compare --pack` の採点。M7 #237）。
 * `.okloom/packs/<名前>/` を消し、dir（パックの写しのディレクトリ。`source.json` を含む）があれば
 * `.okloom/packs/<名前>/<版>/` に写して設定の packs のその項目を `<名前>@<版>` にする（なければいちばん下に足す）。
 * dir が null ならパックを外す（packs から項目を消す）。書いたパスを返す（コミットは呼ぶ側）
 */
export function overlayPack(options: {
  readonly worktree: string;
  readonly projectDir: string;
  readonly name: string;
  readonly dir: string | null;
}): { readonly entry: string | null; readonly paths: readonly string[] } {
  const { worktree, name } = options;
  assertNoLinkedPath(worktree, packDirInRepo(name));
  rmSync(join(worktree, ...packDirInRepo(name).split("/")), {
    recursive: true,
    force: true,
    maxRetries: 3,
  });
  let entry: string | null = null;
  if (options.dir !== null) {
    const files = readDirFiles(options.dir);
    const checked = packContentProblems(
      new Map([...files].filter(([path]) => path !== PACK_SOURCE_FILE)),
      false,
    );
    if (checked.pack === null || checked.problems.length > 0 || checked.pack.name !== name) {
      throw new PackError(
        `${options.dir} は ${name} のパックの写しではありません${checked.problems.length > 0 ? `: ${checked.problems.join("、")}` : ""}`,
      );
    }
    const source = parsePackSource(
      files.has(PACK_SOURCE_FILE) ? (files.get(PACK_SOURCE_FILE) as Buffer).toString("utf8") : null,
    );
    const version = packVersionOf(checked.pack.release, source);
    if (version === null) {
      throw new PackError(
        `${options.dir} に release も出どころの記録（${PACK_SOURCE_FILE}）もありません`,
      );
    }
    for (const [path, content] of files)
      writeInside(worktree, `${packVersionDirInRepo(name, version)}/${path}`, content);
    entry = formatPackEntry({ name, version });
  }
  const configPath = configPathInRepo(options.projectDir);
  const configFile = join(worktree, ...configPath.split("/"));
  const value = JSON.parse(readFileSync(configFile, "utf8").replace(/^\uFEFF/, "")) as Record<
    string,
    unknown
  >;
  const packs = (Array.isArray(value.packs) ? value.packs : []).filter(
    (p) => !(typeof p === "string" && parsePackEntry(p).name === name),
  );
  const at = (Array.isArray(value.packs) ? value.packs : []).findIndex(
    (p) => typeof p === "string" && parsePackEntry(p).name === name,
  );
  if (entry !== null) packs.splice(at < 0 ? packs.length : at, 0, entry);
  const next: Record<string, unknown> = { ...value };
  if (packs.length > 0 || value.packs !== undefined) next.packs = packs;
  writeJsonInside(worktree, configPath, next);
  return { entry, paths: [packDirInRepo(name), configPath] };
}
