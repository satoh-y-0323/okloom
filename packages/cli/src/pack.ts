/**
 * `okloom pack`：組織パック（docs/decisions.md「M7 #236」）を扱う。
 *
 * - `okloom pack add <git の URL かパス> [--ref <タグなど>]`：パックのリポジトリの指定したコミットを、リポジトリの
 *   ルートの `.okloom/packs/<名前>/` に写し、出どころ（URL・ref・コミット ID）を `source.json` に残す。
 *   作業ツリーに書くだけで、コミットと PR は人がする
 * - `okloom pack update <名前> [--ref <タグなど>]`：`source.json` の出どころから写し直す（版を上げる・戻す）
 * - `okloom pack show`：重ねた設定と、値ごとの出どころ（どの層から来たか）を表示する
 * - `okloom pack validate <ディレクトリ>`：パックのリポジトリの中身を確かめる（パックを作る人向け）
 *
 * 重ね方と読み方の正本は config.ts（hook も使うので plugin/lib/config.ts が正本）。ここはコマンドと、
 * 作業役に渡すスキルのプラグインの組み立て（buildPackSkillsPlugin）を持つ。
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Output } from "./cli.ts";
import {
  ConfigError,
  type ConfigOrigin,
  configPathInRepo,
  type OkloomConfig,
  type OrgPack,
  PACK_FILE,
  PACK_MERGE_RULES,
  PACK_SOURCE_FILE,
  type PackMergeRule,
  PROJECT_LAYER,
  packDirInRepo,
  type ResolvedConfig,
  readResolvedConfigAtRef,
  readResolvedConfigFromFiles,
  validatePack,
} from "./config.ts";
import { checkSkillFile } from "./project-layer.ts";
import { PACK_RULE_CHECKS_FILE, parseRuleChecks } from "./rule-checks.ts";

/** パックの中のスキルの置き場所（`skills/<名前>/SKILL.md`） */
export const PACK_SKILLS_DIR = "skills";
/** 作業役と評価役に渡すスキルのプラグインの名前 */
export const PACK_SKILLS_PLUGIN = "okloom-org-packs";
const SOURCE_VERSION = 1;
const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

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

サブコマンド:
  add <git の URL かパス>   パックのリポジトリを写す（作業ツリーに書くだけ。コミットと PR は人がする）
  update <名前>             source.json の出どころから写し直す（--ref で版を上げる・戻す）
  show                      重ねた設定と、値ごとの出どころ（どの層から来たか）を表示する
  validate <ディレクトリ>   パックのリポジトリの中身を確かめる

オプション:
  --ref <rev>       add・update：写すタグ・ブランチ・コミット（既定は HEAD か、update では前と同じ ref）
                    show：設定を作業ツリーではなく、このリビジョン（コミット）から読む
  --project <dir>   show：プロジェクトのディレクトリ（リポジトリのルートから。既定はいまのディレクトリ）
  --json            show：JSON で出す
  -h, --help        この説明を表示する

重ね方（下の層が緩められないもの）:
  protectedPaths・secrets.add・secrets.allow（層ごとに判定し、どれかの層で秘密なら秘密）・production.deny・
  approval.escalatePaths・approval.escalateLabels・check.commands は全部の層を合わせる。approval の上限・
  budget・maxFailures・maxParallelIssues は小さいほう、modes は強いほう、profile はどれかが waterfall なら waterfall。
  setup・e2e・tests・issueLabels・effort・incident は下の層が上書きする
`;

type GitRun = (args: readonly string[], cwd: string) => string;

const gitText: GitRun = (args, cwd) =>
  execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 256 * 1024 * 1024,
  });

function gitBytes(args: readonly string[], cwd: string): Buffer {
  return execFileSync("git", [...args], {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 256 * 1024 * 1024,
  });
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

/** パックのリポジトリの中身（パスと中身）の誤り。add・update・validate が使う */
export function packContentProblems(files: ReadonlyMap<string, Buffer>): {
  readonly pack: OrgPack | null;
  readonly problems: readonly string[];
} {
  const problems: string[] = [];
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
      if (validated.ok) pack = validated.pack;
      else problems.push(...validated.problems.map((p) => `${PACK_FILE}: ${p}`));
    }
  }
  const checks = text(PACK_RULE_CHECKS_FILE);
  if (checks !== undefined) {
    const parsed = parseRuleChecks(checks);
    if (!parsed.ok) problems.push(...parsed.problems.map((p) => `${PACK_RULE_CHECKS_FILE}: ${p}`));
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

type Fetched =
  | {
      readonly ok: true;
      readonly files: Map<string, Buffer>;
      readonly commit: string;
      readonly pack: OrgPack;
    }
  | { readonly ok: false; readonly reason: string };

/** パックのリポジトリの ref のコミットを一時的な場所に取り出して読み、中身を確かめる */
function fetchPack(source: string, ref: string, git: GitRun): Fetched {
  const scratch = mkdtempSync(join(tmpdir(), "okloom-pack-"));
  try {
    const clone = join(scratch, "pack.git");
    try {
      git(["clone", "--quiet", "--bare", "--", source, clone], scratch);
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
    for (const path of listed) files.set(path, gitBytes(["show", `${commit}:${path}`], clone));
    const checked = packContentProblems(files);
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

/** 写した先を作り直す */
function writePack(dest: string, files: ReadonlyMap<string, Buffer>, source: PackSource): void {
  rmSync(dest, { recursive: true, force: true, maxRetries: 3 });
  for (const [path, content] of files) {
    const target = join(dest, ...path.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  writeFileSync(join(dest, PACK_SOURCE_FILE), `${JSON.stringify(source, null, 2)}\n`);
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
        return addPack(sub, rest[0] as string, values.ref, cwd, now, output);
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
    if (error instanceof ConfigError) {
      output.stderr(`okloom pack: ${error.message}\n`);
      return 1;
    }
    throw error;
  }
  output.stderr(`okloom pack: サブコマンドと引数を確かめてください\n\n${PACK_HELP}`);
  return 1;
}

function addPack(
  sub: "add" | "update",
  target: string,
  refOption: string | undefined,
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
  let source = target;
  let ref = refOption ?? "HEAD";
  let expectedName: string | undefined;
  if (sub === "update") {
    expectedName = target;
    const dest = join(top, ...packDirInRepo(target).split("/"));
    const sourceFile = join(dest, PACK_SOURCE_FILE);
    const recorded = parsePackSource(
      existsSync(sourceFile) ? readFileSync(sourceFile, "utf8") : null,
    );
    if (recorded === null) {
      output.stderr(
        `okloom pack update: ${packDirInRepo(target)}/${PACK_SOURCE_FILE} が読めません（okloom pack add で写したパックだけを写し直せます）\n`,
      );
      return 1;
    }
    source = recorded.url;
    ref = refOption ?? recorded.ref;
  } else if (existsSync(resolve(cwd, target))) {
    // 手元のパスは、どこから動かしても同じものを指すよう絶対パスにする
    source = resolve(cwd, target);
  }
  if (ref.startsWith("-")) {
    output.stderr("okloom pack: --ref にはタグ・ブランチ・コミットの名前を渡してください\n");
    return 1;
  }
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
  const dest = join(top, ...packDirInRepo(name).split("/"));
  if (sub === "add" && existsSync(dest)) {
    output.stderr(
      `okloom pack add: ${packDirInRepo(name)} はもうあります。版を変えるなら okloom pack update ${name} --ref <ref> を使ってください\n`,
    );
    return 1;
  }
  const previous = parsePackSource(
    existsSync(join(dest, PACK_SOURCE_FILE))
      ? readFileSync(join(dest, PACK_SOURCE_FILE), "utf8")
      : null,
  );
  writePack(dest, fetched.files, {
    version: SOURCE_VERSION,
    url: withoutCredentials(source),
    ref,
    commit: fetched.commit,
    copiedAt: now().toISOString(),
  });
  const release = fetched.pack.release === null ? "" : `（版 ${fetched.pack.release}）`;
  output.stdout(
    `${packDirInRepo(name)} に ${name}${release}を写しました（${withoutCredentials(source)} の ${ref}、コミット ${fetched.commit.slice(0, 12)}${previous === null ? "" : `。前は ${previous.commit.slice(0, 12)}`}）\n`,
  );
  output.stdout(
    `設定（.okloom/config.json）の packs に ${name} を上の層から順になる位置に足し、okloom pack show で重ねた結果を確かめてから、コミットして PR にしてください。戻すときは、その PR を revert するか okloom pack update ${name} --ref <前の ref> で写し直します\n`,
  );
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
  const readSource = (name: string): PackSource | null => {
    const path = `${packDirInRepo(name)}/${PACK_SOURCE_FILE}`;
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
  const layers = [
    ...resolved.packs.map((pack) => ({
      name: pack.name,
      layer: pack.layer,
      release: pack.release,
      source: readSource(pack.name),
    })),
    {
      name: PROJECT_LAYER,
      layer: null,
      release: null,
      source: null,
      path: configPathInRepo(projectDir),
    },
  ];
  if (values.json === true) {
    output.stdout(
      `${JSON.stringify({ projectDir, ref: ref ?? null, layers, origins: resolved.origins, config: resolved.config }, null, 2)}\n`,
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
      layer.release === null ? undefined : `版 ${layer.release}`,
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
      .map((name) => (name === PROJECT_LAYER ? "プロジェクト" : name))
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
  const checked = packContentProblems(readDirFiles(dir));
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
 * ベースのコミット（ref）の `.okloom/packs/<名前>/skills/<スキル>/` を読み、同じ名前は下の層（後のパック）が上書きし、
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
      execFileSync("git", ["cat-file", "-e", `${ref}:${path}`], { cwd: repoDir, stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  };
  const chosen = new Map<string, { readonly pack: string; readonly files: readonly string[] }>();
  for (const pack of options.packs) {
    const base = `${packDirInRepo(pack)}/${PACK_SKILLS_DIR}/`;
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
    for (const [name, files] of bySkill) chosen.set(name, { pack, files });
  }
  const projectSkillDirs = [
    ".claude/skills",
    ...(options.projectDir === "." ? [] : [`${options.projectDir}/.claude/skills`]),
  ];
  const skills = [...chosen.entries()].filter(
    ([name]) => !projectSkillDirs.some((dir) => exists(`${dir}/${name}/SKILL.md`)),
  );
  if (skills.length === 0) return null;
  rmSync(options.outDir, { recursive: true, force: true, maxRetries: 3 });
  mkdirSync(join(options.outDir, ".claude-plugin"), { recursive: true });
  writeFileSync(
    join(options.outDir, ".claude-plugin", "plugin.json"),
    `${JSON.stringify(
      {
        name: PACK_SKILLS_PLUGIN,
        version: "0.0.0",
        description: "Okloom が組織パックのスキルを重ねて組んだもの（実行ごとに作る）",
      },
      null,
      2,
    )}\n`,
  );
  for (const [name, { pack, files }] of skills) {
    const base = `${packDirInRepo(pack)}/${PACK_SKILLS_DIR}/${name}/`;
    for (const path of files) {
      const target = join(
        options.outDir,
        PACK_SKILLS_DIR,
        name,
        ...path.slice(base.length).split("/"),
      );
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, gitBytes(["show", `${ref}:${path}`], repoDir));
    }
  }
  return { dir: options.outDir, skills: skills.map(([name]) => name).sort() };
}
