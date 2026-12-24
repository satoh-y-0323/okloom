/**
 * スタックの検出（`okloom init`。docs/decisions.md「M3 #90」）。
 *
 * リポジトリ（init をかけたディレクトリ）のファイルの一覧から、プロジェクト（`package.json`・`pyproject.toml` など
 * のあるディレクトリ）を見つけ、プロジェクトごとに言語・版・フレームワーク・DB・パッケージマネージャ・ツールを
 * ファイルの記述だけから決める（決定論。ネットワークにもコマンドの実行にも頼らない）。値には根拠（ファイルと記述）
 * を付け、見つからなければ「不明」、根拠どうしが食い違えば「食い違い」にして、推測で埋めない。
 *
 * 言語・版・道具を自動で調べるのは Node.js（JavaScript・TypeScript）と Python。ほかの言語の印（`go.mod` など。名前は
 * project-markers.ts のデータ）はプロジェクトとして挙げ、`unsupported` に印を入れて、スタックは空（不明）にする。
 * 印のファイルの置き方と CI の動かす場所から、まとめて確かめる単位を決める（`groupUnits`。docs/decisions.md「#409」）。
 *
 * 版の読み方：
 * - Node.js：package.json の `engines.node`・`volta.node`、`.nvmrc`、`.node-version`、`.tool-versions` の `nodejs`
 * - Python：`.python-version`、pyproject.toml の `requires-python`・`tool.poetry.dependencies.python`、`uv.lock` の
 *   `requires-python`、`.tool-versions` の `python`、`runtime.txt`、Pipfile の `python_version`
 * - 依存（フレームワーク・ツール）：lock ファイルで解決した版（`package-lock.json`・`uv.lock`・`poetry.lock`・
 *   `pdm.lock`・`Pipfile.lock`）。lock がなければ宣言の書き方（`^1.2.0` など）をそのまま
 * いずれもプロジェクトのディレクトリの中のファイルだけを見る（親ディレクトリの `.nvmrc` などはたどらない）。
 */
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ciCommandsOf } from "./ci-commands.ts";
import { groupMarkerLanguageOf, KNOWN_LANGUAGES, markerLanguageOf } from "./project-markers.ts";
import type { Evidence, Item, Project, Stack, Value } from "./stack.ts";
import { parseToml, type TomlTable, type TomlValue } from "./toml.ts";
import { type RangeSyntax, reconcileVersions } from "./version-range.ts";
import { worktreeGit } from "./worktree-guard.ts";

/** 言語・版・道具を自動で調べる言語の印 */
const NODE_MARKERS = ["package.json"] as const;
const PYTHON_MARKERS = ["pyproject.toml", "setup.py", "setup.cfg", "Pipfile"] as const;
const COMPOSE_FILE = /^(docker-)?compose(\.[\w-]+)?\.ya?ml$/;
const REQUIREMENTS_FILE = /^(requirements([-_.][\w-]+)?|[\w-]+[-_]requirements)\.txt$/;

/** 歩いて一覧を作るとき（git の外）に入らないディレクトリ */
const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".venv",
  "venv",
  "__pycache__",
  "dist",
  "build",
  "target",
  "vendor",
]);

/** 依存の名前から、フレームワーク・ツール・DB の名前を引く表 */
const NODE_FRAMEWORKS: Readonly<Record<string, string>> = {
  next: "next",
  react: "react",
  vue: "vue",
  nuxt: "nuxt",
  svelte: "svelte",
  "@sveltejs/kit": "sveltekit",
  "@angular/core": "angular",
  "solid-js": "solid",
  astro: "astro",
  "@remix-run/react": "remix",
  gatsby: "gatsby",
  express: "express",
  fastify: "fastify",
  koa: "koa",
  hono: "hono",
  "@nestjs/core": "nestjs",
  electron: "electron",
  "react-native": "react-native",
  expo: "expo",
};
const NODE_TOOLS: Readonly<Record<string, string>> = {
  "@biomejs/biome": "biome",
  eslint: "eslint",
  prettier: "prettier",
  jest: "jest",
  vitest: "vitest",
  mocha: "mocha",
  ava: "ava",
  "@playwright/test": "playwright",
  playwright: "playwright",
  cypress: "cypress",
  vite: "vite",
  webpack: "webpack",
  esbuild: "esbuild",
  rollup: "rollup",
  tsx: "tsx",
  "ts-node": "ts-node",
};
const NODE_DATABASES: Readonly<Record<string, string>> = {
  pg: "postgresql",
  postgres: "postgresql",
  mysql: "mysql",
  mysql2: "mysql",
  mongodb: "mongodb",
  mongoose: "mongodb",
  redis: "redis",
  ioredis: "redis",
  "better-sqlite3": "sqlite",
  sqlite3: "sqlite",
};
const PYTHON_FRAMEWORKS: Readonly<Record<string, string>> = {
  django: "django",
  flask: "flask",
  fastapi: "fastapi",
  starlette: "starlette",
  tornado: "tornado",
  aiohttp: "aiohttp",
  pyramid: "pyramid",
  sanic: "sanic",
  litestar: "litestar",
  streamlit: "streamlit",
  click: "click",
  typer: "typer",
};
const PYTHON_TOOLS: Readonly<Record<string, string>> = {
  pytest: "pytest",
  ruff: "ruff",
  mypy: "mypy",
  black: "black",
  flake8: "flake8",
  pylint: "pylint",
  pyright: "pyright",
  isort: "isort",
  tox: "tox",
  nox: "nox",
  playwright: "playwright",
  "pytest-playwright": "playwright",
  coverage: "coverage",
};
const PYTHON_DATABASES: Readonly<Record<string, string>> = {
  psycopg: "postgresql",
  psycopg2: "postgresql",
  "psycopg2-binary": "postgresql",
  asyncpg: "postgresql",
  pymysql: "mysql",
  mysqlclient: "mysql",
  "mysql-connector-python": "mysql",
  aiomysql: "mysql",
  pymongo: "mongodb",
  motor: "mongodb",
  redis: "redis",
};
/** compose のイメージ名（最後の `/` の後、タグの前）から DB の名前を引く表 */
const IMAGE_DATABASES: Readonly<Record<string, string>> = {
  postgres: "postgresql",
  postgresql: "postgresql",
  postgis: "postgresql",
  mysql: "mysql",
  mariadb: "mariadb",
  mongo: "mongodb",
  mongodb: "mongodb",
  redis: "redis",
  valkey: "valkey",
  elasticsearch: "elasticsearch",
  opensearch: "opensearch",
  memcached: "memcached",
  cassandra: "cassandra",
  neo4j: "neo4j",
  clickhouse: "clickhouse",
  "clickhouse-server": "clickhouse",
  couchdb: "couchdb",
};
const PRISMA_PROVIDERS: Readonly<Record<string, string>> = {
  postgresql: "postgresql",
  postgres: "postgresql",
  mysql: "mysql",
  sqlite: "sqlite",
  sqlserver: "sqlserver",
  mongodb: "mongodb",
  cockroachdb: "cockroachdb",
};

/** 検出に渡すリポジトリの見え方。テストで差し替えるため、ファイルの一覧と読み取りを分ける */
export type RepoView = {
  /** init をかけたディレクトリからの相対パス（区切りは `/`）の一覧 */
  readonly files: readonly string[];
  /** 相対パスのファイルを読む。読めなければ null */
  readonly read: (path: string) => string | null;
};

export type Detection = {
  readonly projects: readonly Project[];
  /** 読めなかったファイルなど。検出は止めずに読み飛ばす */
  readonly warnings: readonly string[];
  /** 印のあるディレクトリをまとめたときの、まとめ先・まとめたもの・理由（docs/decisions.md「#409」） */
  readonly groups: readonly UnitGroup[];
};

export type UnitGroup = {
  readonly path: string;
  readonly members: readonly string[];
  readonly reason: string;
};

/**
 * ディレクトリのファイルの一覧。git のリポジトリの中なら、追跡しているファイルと、無視していない新しいファイル
 * （`git ls-files --cached --others --exclude-standard`）。git の外なら歩いて集め、`node_modules` などは入らない。
 */
export function listFiles(root: string): string[] {
  const result = spawnSync(
    "git",
    worktreeGit(["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "."], root),
    { cwd: root, encoding: "utf8", windowsHide: true, maxBuffer: 256 * 1024 * 1024 },
  );
  if (result.error === undefined && result.status === 0) {
    return [...new Set(result.stdout.split("\0").filter((f) => f !== ""))].sort();
  }
  const out: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) {
          walk(join(dir, entry.name), `${prefix}${entry.name}/`);
        }
      } else if (entry.isFile()) {
        out.push(`${prefix}${entry.name}`);
      }
    }
  };
  walk(root, "");
  return out.sort();
}

/** 本物のディレクトリの見え方 */
export function repoViewOf(root: string): RepoView {
  return {
    files: listFiles(root),
    read: (path) => {
      try {
        return readFileSync(join(root, path), "utf8");
      } catch {
        return null;
      }
    },
  };
}

function dirOf(path: string): string {
  const index = path.lastIndexOf("/");
  return index === -1 ? "." : path.slice(0, index);
}

function baseOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function joinPath(dir: string, name: string): string {
  return dir === "." ? name : `${dir}/${name}`;
}

/** dir が ancestor と同じか、その下にあるか */
function within(dir: string, ancestor: string): boolean {
  return ancestor === "." || dir === ancestor || dir.startsWith(`${ancestor}/`);
}

/** npm の workspaces の書き方（`packages/*`・`apps/**`）を正規表現にする */
function workspacePattern(pattern: string): RegExp {
  const cleaned = pattern.replace(/^\.\//, "").replace(/\/+$/, "");
  const source = cleaned
    .split("/")
    .map((segment) =>
      segment === "**"
        ? ".*"
        : segment.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*"),
    )
    .join("/");
  return new RegExp(`^${source}$`);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringOf(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

type Candidate = { readonly value: string; readonly evidence: readonly Evidence[] };

/**
 * 候補から値を決める。候補がなければ不明。同じ値（前後の空白と版の頭の `v` を除く）にまとまれば検出。
 * syntax を渡したときは、版そのものと、それを含む範囲だけなら、版そのものを値にする（version-range.ts）。
 * それ以外は食い違い
 */
function decide(candidates: readonly Candidate[], syntax: RangeSyntax | null): Value {
  if (candidates.length === 0) {
    return { status: "unknown" };
  }
  const normalize = (value: string): string => value.trim().replace(/^v(?=\d)/i, "");
  const groups = new Map<string, Evidence[]>();
  for (const candidate of candidates) {
    const key = normalize(candidate.value);
    groups.set(key, [...(groups.get(key) ?? []), ...candidate.evidence]);
  }
  const evidence = candidates.flatMap((c) => c.evidence);
  if (groups.size === 1) {
    const [value] = groups.keys();
    return { status: "detected", value: value ?? "", evidence };
  }
  if (syntax !== null) {
    const reconciled = reconcileVersions([...groups.keys()], syntax);
    if (reconciled !== null) {
      return { status: "detected", value: reconciled, evidence };
    }
  }
  return {
    status: "conflict",
    candidates: [...groups].map(([value, ev]) => ({ value, evidence: ev })),
  };
}

/** 依存 1 つ：宣言した場所と書き方 */
type Dependency = {
  readonly name: string;
  readonly spec: string;
  readonly evidence: Evidence;
};

/** 名前の表に当たる依存を、名前ごとにまとめた Item にする。版は lock の解決した版を優先する */
function itemsFrom(
  dependencies: readonly Dependency[],
  table: Readonly<Record<string, string>>,
  resolved: (name: string) => Candidate | null,
): Item[] {
  const byName = new Map<string, { deps: Dependency[] }>();
  for (const dependency of dependencies) {
    const name = table[dependency.name];
    if (name === undefined) {
      continue;
    }
    const entry = byName.get(name) ?? { deps: [] };
    entry.deps.push(dependency);
    byName.set(name, entry);
  }
  return [...byName]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, { deps }]) => {
      const evidence = deps.map((d) => d.evidence);
      const locked = [...new Set(deps.map((d) => d.name))]
        .map((dep) => resolved(dep))
        .filter((c): c is Candidate => c !== null);
      let version: Value;
      if (locked.length > 0) {
        version = decide(
          locked.map((c) => ({ value: c.value, evidence: [...evidence, ...c.evidence] })),
          null,
        );
      } else {
        const specs = deps
          .filter((d) => d.spec !== "")
          .map((d) => ({ value: d.spec, evidence: [d.evidence] }));
        version = decide(specs, null);
      }
      return { name, version, evidence };
    });
}

/** 同じ名前の DB をまとめる（compose のタグが版、ドライバの依存は版を持たない） */
function mergeDatabases(
  entries: readonly { name: string; tag: string | null; evidence: Evidence }[],
): Item[] {
  const byName = new Map<string, { evidence: Evidence[]; tags: Candidate[] }>();
  for (const entry of entries) {
    const current = byName.get(entry.name) ?? { evidence: [], tags: [] };
    current.evidence.push(entry.evidence);
    if (entry.tag !== null) {
      current.tags.push({ value: entry.tag, evidence: [entry.evidence] });
    }
    byName.set(entry.name, current);
  }
  return [...byName]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, { evidence, tags }]) => ({ name, version: decide(tags, null), evidence }));
}

class Context {
  readonly warnings: string[] = [];
  private readonly fileSet: Set<string>;
  private readonly view: RepoView;

  constructor(view: RepoView) {
    this.view = view;
    this.fileSet = new Set(view.files);
  }

  has(dir: string, name: string): boolean {
    return this.fileSet.has(joinPath(dir, name));
  }

  filesIn(dir: string): string[] {
    return this.view.files.filter((f) => dirOf(f) === dir);
  }

  /** dir の下のすべてのファイル（下のディレクトリも含む） */
  filesUnder(dir: string): string[] {
    const prefix = dir === "." ? "" : `${dir}/`;
    return this.view.files.filter((f) => f.startsWith(prefix));
  }

  text(path: string): string | null {
    const content = this.view.read(path);
    if (content === null) {
      this.warnings.push(`${path} を読めません`);
    }
    return content;
  }

  json(path: string): Record<string, unknown> | null {
    const content = this.text(path);
    if (content === null) {
      return null;
    }
    try {
      const value: unknown = JSON.parse(content);
      if (isObject(value)) {
        return value;
      }
      this.warnings.push(`${path} が JSON のオブジェクトではないので読み飛ばしました`);
    } catch (error) {
      this.warnings.push(
        `${path} を JSON として読めないので読み飛ばしました: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return null;
  }

  toml(path: string): TomlTable | null {
    const content = this.text(path);
    if (content === null) {
      return null;
    }
    try {
      return parseToml(content);
    } catch (error) {
      this.warnings.push(
        `${path} を TOML として読めないので読み飛ばしました: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  /** 最初の空でない行（`#` で始まる行を除く） */
  firstLine(path: string): string | null {
    const content = this.text(path);
    if (content === null) {
      return null;
    }
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed !== "" && !trimmed.startsWith("#")) {
        return trimmed;
      }
    }
    return null;
  }

  /** `.tool-versions`（asdf・mise）の、指定した道具の版 */
  toolVersion(dir: string, names: readonly string[]): Candidate | null {
    if (!this.has(dir, ".tool-versions")) {
      return null;
    }
    const path = joinPath(dir, ".tool-versions");
    const content = this.text(path) ?? "";
    for (const line of content.split(/\r?\n/)) {
      const [tool, version] = line.trim().split(/\s+/);
      if (tool !== undefined && names.includes(tool) && version !== undefined) {
        return { value: version, evidence: [{ file: path, detail: line.trim() }] };
      }
    }
    return null;
  }
}

function nodeStack(ctx: Context, dir: string): Stack {
  const pkgPath = joinPath(dir, "package.json");
  const pkg = ctx.json(pkgPath) ?? {};
  const dependencies: Dependency[] = [];
  for (const field of ["dependencies", "devDependencies", "optionalDependencies"] as const) {
    const deps = pkg[field];
    if (!isObject(deps)) {
      continue;
    }
    for (const [name, spec] of Object.entries(deps)) {
      const text = typeof spec === "string" ? spec : "";
      dependencies.push({
        name,
        spec: text,
        evidence: { file: pkgPath, detail: `${field}.${name} = ${JSON.stringify(text)}` },
      });
    }
  }

  // lock ファイル。解決した版は package-lock.json（npm-shrinkwrap.json）からだけ読む
  const locks: { name: string; file: string; detail: string }[] = [];
  let npmLock: Record<string, unknown> | null = null;
  let npmLockPath = "";
  for (const file of ["npm-shrinkwrap.json", "package-lock.json"]) {
    if (ctx.has(dir, file)) {
      const path = joinPath(dir, file);
      npmLock ??= ctx.json(path);
      npmLockPath ||= path;
      const version = npmLock?.lockfileVersion;
      locks.push({
        name: "npm",
        file: path,
        detail: version === undefined ? "あり" : `lockfileVersion = ${String(version)}`,
      });
    }
  }
  for (const [file, name] of [
    ["yarn.lock", "yarn"],
    ["pnpm-lock.yaml", "pnpm"],
    ["bun.lock", "bun"],
    ["bun.lockb", "bun"],
  ] as const) {
    if (ctx.has(dir, file)) {
      locks.push({ name, file: joinPath(dir, file), detail: "あり" });
    }
  }
  const lockPackages = isObject(npmLock?.packages) ? npmLock.packages : {};
  const resolved = (name: string): Candidate | null => {
    const entry = lockPackages[`node_modules/${name}`];
    const version = isObject(entry) ? stringOf(entry.version) : null;
    return version === null
      ? null
      : {
          value: version,
          evidence: [
            { file: npmLockPath, detail: `packages["node_modules/${name}"].version = ${version}` },
          ],
        };
  };

  // パッケージマネージャ：lock ファイルと package.json の packageManager
  const pmNames: Candidate[] = locks.map((l) => ({
    value: l.name,
    evidence: [{ file: l.file, detail: l.detail }],
  }));
  const pmVersions: Candidate[] = [];
  const packageManagerField = stringOf(pkg.packageManager);
  if (packageManagerField !== null) {
    const match = /^([\w-]+)@([^+\s]+)/.exec(packageManagerField);
    const evidence = [
      { file: pkgPath, detail: `packageManager = ${JSON.stringify(packageManagerField)}` },
    ];
    pmNames.push({ value: match?.[1] ?? packageManagerField, evidence });
    if (match?.[2] !== undefined) {
      pmVersions.push({ value: match[2], evidence });
    }
  }
  const pmName = decide(pmNames, null);
  if (pmName.status === "detected") {
    for (const field of ["engines", "volta"] as const) {
      const table = pkg[field];
      const version = isObject(table) ? stringOf(table[pmName.value]) : null;
      if (version !== null) {
        pmVersions.push({
          value: version,
          evidence: [
            { file: pkgPath, detail: `${field}.${pmName.value} = ${JSON.stringify(version)}` },
          ],
        });
      }
    }
  }

  // Node.js の版
  const nodeVersions: Candidate[] = [];
  for (const field of ["engines", "volta"] as const) {
    const table = pkg[field];
    const version = isObject(table) ? stringOf(table.node) : null;
    if (version !== null) {
      nodeVersions.push({
        value: version,
        evidence: [{ file: pkgPath, detail: `${field}.node = ${JSON.stringify(version)}` }],
      });
    }
  }
  for (const file of [".nvmrc", ".node-version"]) {
    if (ctx.has(dir, file)) {
      const path = joinPath(dir, file);
      const line = ctx.firstLine(path);
      if (line !== null) {
        nodeVersions.push({ value: line, evidence: [{ file: path, detail: line }] });
      }
    }
  }
  const toolVersion = ctx.toolVersion(dir, ["nodejs", "node"]);
  if (toolVersion !== null) {
    nodeVersions.push(toolVersion);
  }

  // 言語：typescript の依存か tsconfig.json があれば TypeScript
  const typescript = dependencies.filter((d) => d.name === "typescript");
  const tsconfig = ctx.has(dir, "tsconfig.json")
    ? [{ file: joinPath(dir, "tsconfig.json"), detail: "あり" }]
    : [];
  let language: Item;
  if (typescript.length > 0 || tsconfig.length > 0) {
    const [item] = itemsFrom(typescript, { typescript: "typescript" }, resolved);
    language = {
      name: "typescript",
      version: item?.version ?? { status: "unknown" },
      evidence: [...(item?.evidence ?? []), ...tsconfig],
    };
  } else {
    language = {
      name: "javascript",
      version: { status: "unknown" },
      evidence: [{ file: pkgPath, detail: "あり" }],
    };
  }

  return {
    ecosystem: "node",
    runtime: {
      name: "node",
      version: decide(nodeVersions, "node"),
      evidence: [{ file: pkgPath, detail: "あり" }],
    },
    language,
    packageManager: { name: pmName, version: decide(pmVersions, "node") },
    frameworks: itemsFrom(dependencies, NODE_FRAMEWORKS, resolved),
    tools: itemsFrom(dependencies, NODE_TOOLS, resolved),
  };
}

function nodeDatabases(ctx: Context, dir: string, stackDeps: readonly Dependency[]) {
  const entries: { name: string; tag: string | null; evidence: Evidence }[] = [];
  for (const dep of stackDeps) {
    const name = NODE_DATABASES[dep.name];
    if (name !== undefined) {
      entries.push({ name, tag: null, evidence: dep.evidence });
    }
  }
  const schema = joinPath(dir, "prisma/schema.prisma");
  if (ctx.has(dir, "prisma/schema.prisma")) {
    const content = ctx.text(schema) ?? "";
    const match = /datasource\s+\w+\s*\{[^}]*?provider\s*=\s*"(\w+)"/.exec(content);
    const name = match?.[1] === undefined ? undefined : PRISMA_PROVIDERS[match[1]];
    if (match?.[1] !== undefined && name !== undefined) {
      entries.push({
        name,
        tag: null,
        evidence: { file: schema, detail: `datasource の provider = "${match[1]}"` },
      });
    }
  }
  return entries;
}

/** PEP 508 の依存の書き方（`ruff==0.17.6`・`django[argon2]>=5; python_version>"3.10"`）を名前と版の指定に分ける */
function parseRequirement(text: string): { name: string; spec: string } | null {
  const match = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*(\[[^\]]*\])?\s*([^;#]*)/.exec(text);
  if (match?.[1] === undefined) {
    return null;
  }
  return {
    name: match[1].toLowerCase().replace(/[-_.]+/g, "-"),
    spec: (match[3] ?? "").trim().replace(/^\(|\)$/g, ""),
  };
}

function tomlTable(value: TomlValue | undefined): TomlTable | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
}

function tomlString(value: TomlValue | undefined): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** `[[package]]` の name と version を読む（uv.lock・poetry.lock・pdm.lock） */
function lockedPackages(lock: TomlTable | null): Map<string, string> {
  const out = new Map<string, string>();
  const packages = lock?.package;
  if (Array.isArray(packages)) {
    for (const entry of packages) {
      const table = tomlTable(entry);
      const name = tomlString(table?.name);
      const version = tomlString(table?.version);
      if (name !== null && version !== null) {
        out.set(name.toLowerCase().replace(/[-_.]+/g, "-"), version);
      }
    }
  }
  return out;
}

function pythonStack(ctx: Context, dir: string): { stack: Stack; dependencies: Dependency[] } {
  const pyprojectPath = joinPath(dir, "pyproject.toml");
  const pyproject = ctx.has(dir, "pyproject.toml") ? ctx.toml(pyprojectPath) : null;
  const project = tomlTable(pyproject?.project);
  const tool = tomlTable(pyproject?.tool);
  const poetry = tomlTable(tool?.poetry);
  const dependencies: Dependency[] = [];
  const addRequirement = (text: TomlValue, file: string, where: string): void => {
    if (typeof text !== "string") {
      return;
    }
    const requirement = parseRequirement(text);
    if (requirement !== null) {
      dependencies.push({
        ...requirement,
        evidence: { file, detail: `${where}: ${JSON.stringify(text)}` },
      });
    }
  };
  const addTable = (table: TomlTable | null, file: string, where: string): void => {
    for (const [name, spec] of Object.entries(table ?? {})) {
      if (name === "python") {
        continue;
      }
      const text = typeof spec === "string" ? spec : (tomlString(tomlTable(spec)?.version) ?? "");
      dependencies.push({
        name: name.toLowerCase().replace(/[-_.]+/g, "-"),
        spec: text === "*" ? "" : text,
        evidence: { file, detail: `${where}.${name} = ${JSON.stringify(text)}` },
      });
    }
  };

  if (Array.isArray(project?.dependencies)) {
    for (const dep of project.dependencies) {
      addRequirement(dep, pyprojectPath, "project.dependencies");
    }
  }
  for (const [group, deps] of Object.entries(tomlTable(project?.["optional-dependencies"]) ?? {})) {
    for (const dep of Array.isArray(deps) ? deps : []) {
      addRequirement(dep, pyprojectPath, `project.optional-dependencies.${group}`);
    }
  }
  for (const [group, deps] of Object.entries(tomlTable(pyproject?.["dependency-groups"]) ?? {})) {
    for (const dep of Array.isArray(deps) ? deps : []) {
      addRequirement(dep, pyprojectPath, `dependency-groups.${group}`);
    }
  }
  addTable(tomlTable(poetry?.dependencies), pyprojectPath, "tool.poetry.dependencies");
  addTable(tomlTable(poetry?.["dev-dependencies"]), pyprojectPath, "tool.poetry.dev-dependencies");
  for (const [group, table] of Object.entries(tomlTable(poetry?.group) ?? {})) {
    addTable(
      tomlTable(tomlTable(table)?.dependencies),
      pyprojectPath,
      `tool.poetry.group.${group}.dependencies`,
    );
  }
  for (const file of ctx.filesIn(dir).filter((f) => REQUIREMENTS_FILE.test(baseOf(f)))) {
    for (const line of (ctx.text(file) ?? "").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed !== "" && !trimmed.startsWith("#") && !trimmed.startsWith("-")) {
        addRequirement(trimmed, file, "行");
      }
    }
  }
  const pipfilePath = joinPath(dir, "Pipfile");
  const pipfile = ctx.has(dir, "Pipfile") ? ctx.toml(pipfilePath) : null;
  addTable(tomlTable(pipfile?.packages), pipfilePath, "packages");
  addTable(tomlTable(pipfile?.["dev-packages"]), pipfilePath, "dev-packages");

  // lock ファイルとパッケージマネージャ
  const pmNames: Candidate[] = [];
  const locked = new Map<string, { version: string; file: string }>();
  for (const [file, name] of [
    ["uv.lock", "uv"],
    ["poetry.lock", "poetry"],
    ["pdm.lock", "pdm"],
  ] as const) {
    if (!ctx.has(dir, file)) {
      continue;
    }
    const path = joinPath(dir, file);
    pmNames.push({ value: name, evidence: [{ file: path, detail: "あり" }] });
    for (const [pkg, version] of lockedPackages(ctx.toml(path))) {
      if (!locked.has(pkg)) {
        locked.set(pkg, { version, file: path });
      }
    }
  }
  if (ctx.has(dir, "Pipfile.lock")) {
    const path = joinPath(dir, "Pipfile.lock");
    pmNames.push({ value: "pipenv", evidence: [{ file: path, detail: "あり" }] });
    const lock = ctx.json(path);
    for (const section of ["default", "develop"]) {
      const table = lock?.[section];
      for (const [pkg, entry] of Object.entries(isObject(table) ? table : {})) {
        const version = isObject(entry) ? stringOf(entry.version) : null;
        if (version !== null) {
          locked.set(pkg.toLowerCase().replace(/[-_.]+/g, "-"), {
            version: version.replace(/^==/, ""),
            file: path,
          });
        }
      }
    }
  } else if (pipfile !== null) {
    pmNames.push({ value: "pipenv", evidence: [{ file: pipfilePath, detail: "あり" }] });
  }
  if (poetry !== null) {
    pmNames.push({
      value: "poetry",
      evidence: [{ file: pyprojectPath, detail: "[tool.poetry] あり" }],
    });
  }
  if (pmNames.length === 0) {
    const requirements = ctx.filesIn(dir).filter((f) => REQUIREMENTS_FILE.test(baseOf(f)));
    for (const file of requirements) {
      pmNames.push({
        value: "pip",
        evidence: [{ file, detail: "あり（ほかの lock ファイルなし）" }],
      });
    }
  }
  const pmName = decide(pmNames, null);
  const pmVersions: Candidate[] = [];
  const uvRequired = tomlString(tomlTable(tool?.uv)?.["required-version"]);
  if (pmName.status === "detected" && pmName.value === "uv" && uvRequired !== null) {
    pmVersions.push({
      value: uvRequired,
      evidence: [
        { file: pyprojectPath, detail: `tool.uv.required-version = ${JSON.stringify(uvRequired)}` },
      ],
    });
  }

  const resolved = (name: string): Candidate | null => {
    const entry = locked.get(name);
    return entry === undefined
      ? null
      : {
          value: entry.version,
          evidence: [{ file: entry.file, detail: `${name} = ${entry.version}` }],
        };
  };

  // Python の版
  const versions: Candidate[] = [];
  if (ctx.has(dir, ".python-version")) {
    const path = joinPath(dir, ".python-version");
    const line = ctx.firstLine(path);
    if (line !== null) {
      versions.push({ value: line, evidence: [{ file: path, detail: line }] });
    }
  }
  const requiresPython = tomlString(project?.["requires-python"]);
  if (requiresPython !== null) {
    versions.push({
      value: requiresPython,
      evidence: [
        {
          file: pyprojectPath,
          detail: `project.requires-python = ${JSON.stringify(requiresPython)}`,
        },
      ],
    });
  }
  const poetryPython = tomlString(tomlTable(poetry?.dependencies)?.python);
  if (poetryPython !== null) {
    versions.push({
      value: poetryPython,
      evidence: [
        {
          file: pyprojectPath,
          detail: `tool.poetry.dependencies.python = ${JSON.stringify(poetryPython)}`,
        },
      ],
    });
  }
  if (ctx.has(dir, "uv.lock")) {
    const path = joinPath(dir, "uv.lock");
    const lockPython = tomlString(ctx.toml(path)?.["requires-python"]);
    if (lockPython !== null) {
      versions.push({
        value: lockPython,
        evidence: [{ file: path, detail: `requires-python = ${JSON.stringify(lockPython)}` }],
      });
    }
  }
  const pipfilePython =
    tomlString(tomlTable(pipfile?.requires)?.python_full_version) ??
    tomlString(tomlTable(pipfile?.requires)?.python_version);
  if (pipfilePython !== null) {
    versions.push({
      value: pipfilePython,
      evidence: [
        { file: pipfilePath, detail: `requires の python の版 = ${JSON.stringify(pipfilePython)}` },
      ],
    });
  }
  const toolVersion = ctx.toolVersion(dir, ["python"]);
  if (toolVersion !== null) {
    versions.push(toolVersion);
  }
  if (ctx.has(dir, "runtime.txt")) {
    const path = joinPath(dir, "runtime.txt");
    const line = ctx.firstLine(path);
    const match = line === null ? null : /^python-(\d+(\.\d+)*)$/.exec(line);
    if (line !== null && match?.[1] !== undefined) {
      versions.push({ value: match[1], evidence: [{ file: path, detail: line }] });
    }
  }

  const markers = [...PYTHON_MARKERS, "requirements.txt"]
    .filter((m) => ctx.has(dir, m))
    .map((m) => ({ file: joinPath(dir, m), detail: "あり" }));
  return {
    stack: {
      ecosystem: "python",
      runtime: null,
      language: { name: "python", version: decide(versions, "python"), evidence: markers },
      packageManager: { name: pmName, version: decide(pmVersions, null) },
      frameworks: itemsFrom(dependencies, PYTHON_FRAMEWORKS, resolved),
      tools: itemsFrom(dependencies, PYTHON_TOOLS, resolved),
    },
    dependencies,
  };
}

/** compose ファイルの `image:` の行から DB を拾う（YAML を全部は読まない） */
function composeDatabases(ctx: Context, path: string) {
  const entries: { name: string; tag: string | null; evidence: Evidence }[] = [];
  for (const line of (ctx.text(path) ?? "").split(/\r?\n/)) {
    const match = /^\s*image:\s*["']?([^"'\s#]+)["']?/.exec(line);
    if (match?.[1] === undefined) {
      continue;
    }
    const image = match[1];
    const withoutDigest = image.split("@")[0] ?? image;
    const lastSlash = withoutDigest.lastIndexOf("/");
    const colon = withoutDigest.indexOf(":", lastSlash + 1);
    const repository = colon === -1 ? withoutDigest : withoutDigest.slice(0, colon);
    const tag = colon === -1 ? null : withoutDigest.slice(colon + 1);
    const base = repository.slice(repository.lastIndexOf("/") + 1).toLowerCase();
    const name = repository.toLowerCase().includes("mssql") ? "sqlserver" : IMAGE_DATABASES[base];
    if (name !== undefined) {
      entries.push({ name, tag, evidence: { file: path, detail: `image: ${image}` } });
    }
  }
  return entries;
}

/**
 * クラウドの印（docs/decisions.md「M7 #233」）。依存の名前（頭が `@aws-sdk/` などなら頭で当てる）から、
 * クラウドの SDK・関数の枠組み・エミュレーター・配置の道具の名前を引く表。Node と Python で共通
 */
const CLOUD_PACKAGES: Readonly<Record<string, string>> = {
  "aws-sdk": "aws-sdk",
  boto3: "aws-sdk",
  botocore: "aws-sdk",
  aioboto3: "aws-sdk",
  "aws-lambda-powertools": "aws-lambda-powertools",
  "@aws-lambda-powertools/logger": "aws-lambda-powertools",
  chalice: "aws-chalice",
  "aws-cdk-lib": "aws-cdk",
  "aws-cdk": "aws-cdk",
  serverless: "serverless",
  "serverless-offline": "serverless",
  moto: "moto",
  localstack: "localstack",
  "@google-cloud/functions-framework": "functions-framework",
  "functions-framework": "functions-framework",
  "firebase-functions": "firebase",
  "firebase-admin": "firebase",
  "firebase-tools": "firebase",
  "@azure/functions": "azure-functions",
  "azure-functions": "azure-functions",
  azurite: "azurite",
  wrangler: "cloudflare-workers",
  "@cloudflare/workers-types": "cloudflare-workers",
  "@cloudflare/vitest-pool-workers": "cloudflare-workers",
  miniflare: "cloudflare-workers",
};
const CLOUD_PACKAGE_PREFIXES: readonly (readonly [string, string])[] = [
  ["@aws-sdk/", "aws-sdk"],
  ["@google-cloud/", "google-cloud-sdk"],
  ["google-cloud-", "google-cloud-sdk"],
  ["@azure/", "azure-sdk"],
  ["azure-", "azure-sdk"],
];

/** クラウドの印になるファイル（プロジェクトのディレクトリの直下）。中身で決めるものは when で見る */
const CLOUD_FILES: readonly {
  readonly file: RegExp;
  readonly name: string;
  readonly when?: RegExp;
}[] = [
  { file: /^template\.ya?ml$/, name: "aws-sam", when: /AWS::Serverless/ },
  { file: /^samconfig\.(toml|ya?ml)$/, name: "aws-sam" },
  { file: /^serverless\.(ya?ml|ts|js|json)$/, name: "serverless" },
  { file: /^cdk\.json$/, name: "aws-cdk" },
  { file: /^firebase\.json$/, name: "firebase" },
  { file: /^host\.json$/, name: "azure-functions", when: /extensionBundle|"version"\s*:\s*"2\.0"/ },
  { file: /^wrangler\.(toml|json|jsonc)$/, name: "cloudflare-workers" },
  { file: /^service\.ya?ml$/, name: "cloud-run", when: /serving\.knative\.dev/ },
  { file: /^Pulumi\.ya?ml$/, name: "pulumi" },
  { file: /\.tf$/, name: "terraform" },
];

/** compose ファイルのイメージのうち、クラウドのエミュレーター */
const CLOUD_IMAGES: Readonly<Record<string, string>> = {
  localstack: "localstack",
  "localstack-pro": "localstack",
  azurite: "azurite",
  "cloud-sdk": "google-cloud-sdk",
  "fake-gcs-server": "google-cloud-sdk",
};

/** 依存の名前からクラウドの印を引く */
function cloudPackage(name: string): string | undefined {
  const lower = name.toLowerCase();
  return (
    CLOUD_PACKAGES[lower] ??
    CLOUD_PACKAGE_PREFIXES.find(([prefix]) => lower.startsWith(prefix))?.[1]
  );
}

/** プロジェクトのディレクトリの直下のファイルと compose ファイルから、クラウドの印を集める */
function cloudFileEntries(
  ctx: Context,
  dir: string,
  composeFiles: readonly string[],
): { name: string; tag: string | null; evidence: Evidence }[] {
  const entries: { name: string; tag: string | null; evidence: Evidence }[] = [];
  for (const file of ctx.filesIn(dir)) {
    const base = baseOf(file);
    for (const rule of CLOUD_FILES) {
      if (!rule.file.test(base)) continue;
      if (rule.when !== undefined && !rule.when.test(ctx.text(file) ?? "")) continue;
      entries.push({ name: rule.name, tag: null, evidence: { file, detail: base } });
    }
  }
  for (const path of composeFiles) {
    for (const line of (ctx.text(path) ?? "").split(/\r?\n/)) {
      const match = /^\s*image:\s*["']?([^"'\s#:@]+)/.exec(line);
      const image = match?.[1];
      if (image === undefined) continue;
      const name = CLOUD_IMAGES[image.slice(image.lastIndexOf("/") + 1).toLowerCase()];
      if (name !== undefined)
        entries.push({ name, tag: null, evidence: { file: path, detail: `image: ${image}` } });
    }
  }
  return entries;
}

/**
 * デスクトップの印（docs/decisions.md「M7 #234」）。依存の名前（頭が `@tauri-apps/` などなら頭で当てる）から、
 * デスクトップアプリの枠組みの名前を引く表。Node と Python で共通
 */
const DESKTOP_PACKAGES: Readonly<Record<string, string>> = {
  electron: "electron",
  "electron-builder": "electron",
  "electron-vite": "electron",
  "electron-packager": "electron",
  "@electron/packager": "electron",
  nw: "nwjs",
  "nw-builder": "nwjs",
  "@wailsio/runtime": "wails",
  pyside6: "qt",
  pyside2: "qt",
  pyqt6: "qt",
  pyqt5: "qt",
  wxpython: "wxpython",
  toga: "toga",
  briefcase: "toga",
  kivy: "kivy",
  flet: "flet",
  customtkinter: "tkinter",
  pywebview: "pywebview",
};
const DESKTOP_PACKAGE_PREFIXES: readonly (readonly [string, string])[] = [
  ["@electron-forge/", "electron"],
  ["@tauri-apps/", "tauri"],
  ["@neutralinojs/", "neutralino"],
];

/** デスクトップの印になるファイル（プロジェクトのディレクトリからの相対のパス）。中身で決めるものは when で見る */
const DESKTOP_FILES: readonly {
  readonly file: RegExp;
  readonly name: string;
  readonly when?: RegExp;
}[] = [
  { file: /^forge\.config\.[cm]?[jt]s$/, name: "electron" },
  { file: /^electron-builder\.(ya?ml|json5?|toml|[cm]?[jt]s)$/, name: "electron" },
  { file: /^(src-tauri\/)?tauri\.conf\.json5?$/, name: "tauri" },
  { file: /^(src-tauri\/)?Tauri\.toml$/, name: "tauri" },
  { file: /^neutralino\.config\.json$/, name: "neutralino" },
  { file: /^wails\.json$/, name: "wails" },
];

/** 依存の名前からデスクトップの印を引く */
function desktopPackage(name: string): string | undefined {
  const lower = name.toLowerCase();
  return (
    DESKTOP_PACKAGES[lower] ??
    DESKTOP_PACKAGE_PREFIXES.find(([prefix]) => lower.startsWith(prefix))?.[1]
  );
}

/**
 * プロジェクトのディレクトリのファイルから、デスクトップの印を集める。Flutter は pubspec.yaml に flutter があり、
 * デスクトップの OS のディレクトリ（windows/・macos/・linux/）があるときだけ印にする
 */
function desktopFileEntries(
  ctx: Context,
  dir: string,
): { name: string; tag: string | null; evidence: Evidence }[] {
  const entries: { name: string; tag: string | null; evidence: Evidence }[] = [];
  const prefix = dir === "." ? "" : `${dir}/`;
  const under = ctx.filesUnder(dir);
  for (const file of under) {
    const relative = file.slice(prefix.length);
    for (const rule of DESKTOP_FILES) {
      if (!rule.file.test(relative)) continue;
      if (rule.when !== undefined && !rule.when.test(ctx.text(file) ?? "")) continue;
      entries.push({ name: rule.name, tag: null, evidence: { file, detail: relative } });
    }
  }
  const pubspec = joinPath(dir, "pubspec.yaml");
  if (ctx.has(dir, "pubspec.yaml") && /^\s+flutter:/m.test(ctx.text(pubspec) ?? "")) {
    const platforms = ["windows", "macos", "linux"].filter((os) =>
      under.some((f) => f.startsWith(`${prefix}${os}/`)),
    );
    if (platforms.length > 0) {
      entries.push({
        name: "flutter",
        tag: null,
        evidence: { file: pubspec, detail: `flutter（${platforms.join("・")}）` },
      });
    }
  }
  return entries;
}

/**
 * スマホの印（docs/decisions.md「M7 #235」）。依存の名前（頭が `@capacitor/` などなら頭で当てる）から、
 * スマホのアプリの枠組みか E2E の道具の名前を引く表
 */
const MOBILE_PACKAGES: Readonly<Record<string, string>> = {
  "react-native": "react-native",
  expo: "expo",
  "@nativescript/core": "nativescript",
  "@nativescript/android": "nativescript",
  "@nativescript/ios": "nativescript",
  detox: "detox",
  appium: "appium",
  buildozer: "kivy",
};
const MOBILE_PACKAGE_PREFIXES: readonly (readonly [string, string])[] = [
  ["@capacitor/android", "capacitor"],
  ["@capacitor/ios", "capacitor"],
];

/** スマホの印になるファイル（プロジェクトのディレクトリからの相対のパス）。中身で決めるものは when で見る */
const MOBILE_FILES: readonly {
  readonly file: RegExp;
  readonly name: string;
  readonly when?: RegExp;
}[] = [
  { file: /(^|\/)src\/main\/AndroidManifest\.xml$/, name: "android" },
  { file: /(^|\/)build\.gradle(\.kts)?$/, name: "android", when: /com\.android\.application/ },
  {
    file: /(^|\/)[^/]+\.xcodeproj\/project\.pbxproj$/,
    name: "ios",
    when: /SDKROOT = iphoneos/,
  },
  { file: /^xtool\.yml$/, name: "xtool" },
  { file: /^capacitor\.config\.(json|[cm]?[jt]s)$/, name: "capacitor" },
  { file: /^\.detoxrc(\.[cm]?js|\.json)?$|^detox\.config\.[cm]?js$/, name: "detox" },
  { file: /^\.maestro\/.+\.ya?ml$/, name: "maestro" },
  { file: /^[^/]+\.csproj$/, name: "maui", when: /<UseMaui>\s*true\s*<\/UseMaui>/i },
  {
    file: /(^|\/)build\.gradle\.kts$/,
    name: "kotlin-multiplatform",
    when: /kotlin\(\s*"multiplatform"\s*\)|kotlin\.multiplatform/,
  },
];

/** スマホの OS のディレクトリ（Flutter・React Native などが親のプロジェクトの下に置く） */
const MOBILE_PLATFORM_DIRS = ["android", "ios"] as const;

/** 依存の名前からスマホの印を引く */
function mobilePackage(name: string): string | undefined {
  const lower = name.toLowerCase();
  return (
    MOBILE_PACKAGES[lower] ??
    MOBILE_PACKAGE_PREFIXES.find(([prefix]) => lower.startsWith(prefix))?.[1]
  );
}

/**
 * プロジェクトのディレクトリのファイルから、スマホの印を集める。Flutter は pubspec.yaml に flutter があり、
 * スマホの OS のディレクトリ（android/・ios/）があるときだけ印にする。同じ名前の印は証拠を 1 つにまとめる
 */
function mobileFileEntries(
  ctx: Context,
  dir: string,
  nested: readonly string[],
): { name: string; tag: string | null; evidence: Evidence }[] {
  const entries: { name: string; tag: string | null; evidence: Evidence }[] = [];
  const prefix = dir === "." ? "" : `${dir}/`;
  // 入れ子のプロジェクトの中の印は、そのプロジェクトのもの
  const under = ctx
    .filesUnder(dir)
    .filter((file) => !nested.some((other) => file.startsWith(`${other}/`)));
  const seen = new Set<string>();
  for (const file of under) {
    const relative = file.slice(prefix.length);
    if (relative.split("/").some((segment) => IGNORED_SEGMENTS.has(segment))) continue;
    for (const rule of MOBILE_FILES) {
      if (seen.has(rule.name) || !rule.file.test(relative)) continue;
      if (rule.when !== undefined && !rule.when.test(ctx.text(file) ?? "")) continue;
      seen.add(rule.name);
      entries.push({ name: rule.name, tag: null, evidence: { file, detail: relative } });
    }
  }
  const pubspec = joinPath(dir, "pubspec.yaml");
  if (ctx.has(dir, "pubspec.yaml") && /^\s+flutter:/m.test(ctx.text(pubspec) ?? "")) {
    const platforms = MOBILE_PLATFORM_DIRS.filter((os) =>
      under.some((f) => f.startsWith(`${prefix}${os}/`)),
    );
    if (platforms.length > 0) {
      entries.push({
        name: "flutter",
        tag: null,
        evidence: { file: pubspec, detail: `flutter（${platforms.join("・")}）` },
      });
    }
  }
  return entries;
}

/** スマホの印を探すときに見ないディレクトリ（ビルドの出力と依存） */
const IGNORED_SEGMENTS = new Set(["node_modules", "build", "Pods", ".dart_tool", ".gradle"]);

/**
 * スマホとデスクトップの OS のディレクトリ（`android/`・`ios/` など）が、Node か Flutter のプロジェクトの下にあれば、
 * その中の `build.gradle` などを別のプロジェクトにせず、親のプロジェクトの一部とみなす（M7 #235）
 */
function platformChildOf(dir: string, owners: (candidate: string) => boolean): boolean {
  const segments = dir === "." ? [] : dir.split("/");
  return segments.some(
    (segment, index) =>
      ["android", "ios", "macos", "windows", "linux"].includes(segment) &&
      owners(index === 0 ? "." : segments.slice(0, index).join("/")),
  );
}

/**
 * 道具の知識のない言語の印のあるディレクトリを、まとめて確かめる単位にする（docs/decisions.md「#409」）。印のファイルの
 * 中は読まず、置き方だけで決める。dirs は印のあるディレクトリと印、known は node か python のプロジェクトのディレクトリ。
 * 1. 同じ言語の印か、まとめの印（`*.sln`・`go.work` など）が上のディレクトリにあれば、いちばん外側にまとめる
 * 2. どちらもなくても、上のディレクトリで CI のコマンドが動き、そのディレクトリの中では動いていなければ、上にまとめる。
 *    上が別のプロジェクトなら、その CI のコマンドは上のプロジェクトのものとみなしてまとめない
 */
function groupUnits(
  view: RepoView,
  dirs: ReadonlyMap<string, readonly string[]>,
  known: ReadonlySet<string>,
): { units: Map<string, string[]>; groups: UnitGroup[] } {
  const depth = (dir: string): number => (dir === "." ? 0 : dir.split("/").length);
  const languagesIn = new Map<string, Map<string, string>>();
  const note = (dir: string, language: string | null, base: string): void => {
    if (language === null) return;
    const entry = languagesIn.get(dir) ?? new Map<string, string>();
    if (!entry.has(language)) entry.set(language, base);
    languagesIn.set(dir, entry);
  };
  for (const file of view.files)
    note(dirOf(file), groupMarkerLanguageOf(baseOf(file)), baseOf(file));
  for (const [dir, bases] of dirs)
    for (const base of bases) note(dir, markerLanguageOf(base), base);
  const ciDirs = new Set(
    ciCommandsOf(view)
      .commands.map((c) => c.dir)
      .filter((dir) => !dir.split("/").includes("..")),
  );

  const units = new Map<string, string[]>();
  const grouped = new Map<string, { members: string[]; reasons: Set<string> }>();
  for (const [dir, bases] of [...dirs].sort(
    ([a], [b]) => depth(a) - depth(b) || a.localeCompare(b),
  )) {
    const languages = new Set(bases.map(markerLanguageOf));
    const outer = [...languagesIn]
      .filter(
        ([other, ids]) => within(dir, other) && [...ids.keys()].some((id) => languages.has(id)),
      )
      .sort(([a], [b]) => depth(a) - depth(b))[0];
    let owner = dir;
    let reason = "";
    if (outer !== undefined && outer[0] !== dir) {
      owner = outer[0];
      const mark = [...outer[1]].find(([id]) => languages.has(id))?.[1];
      reason = `${joinPath(owner, mark ?? "")} がある`;
    } else if (![...ciDirs].some((c) => within(c, dir))) {
      const above = [...ciDirs]
        .filter((c) => c !== dir && within(dir, c))
        .sort((a, b) => depth(b) - depth(a))[0];
      const inProject =
        above !== undefined && [...known, ...dirs.keys()].some((d) => d !== dir && within(dir, d));
      if (above !== undefined && !inProject) {
        owner = above;
        reason = `CI のコマンドが ${owner === "." ? "ルート" : owner} で動き、中のディレクトリでは動いていない`;
      }
    }
    if (owner === dir) {
      units.set(dir, [...new Set([...(units.get(dir) ?? []), ...bases])]);
      continue;
    }
    const marks = [
      ...(dirs.get(owner) ?? []),
      ...[...(languagesIn.get(owner)?.values() ?? [])].filter(
        (b) => !(dirs.get(owner) ?? []).includes(b),
      ),
    ];
    units.set(owner, [
      ...new Set([
        ...(units.get(owner) ?? []),
        ...(marks.length > 0 ? marks : bases.map((b) => `${dir}/${b}`)),
      ]),
    ]);
    const entry = grouped.get(owner) ?? { members: [], reasons: new Set<string>() };
    entry.members.push(dir);
    entry.reasons.add(reason);
    grouped.set(owner, entry);
  }
  return {
    units,
    groups: [...grouped].map(([path, { members, reasons }]) => ({
      path,
      members: members.sort(),
      reason: [...reasons].join("、"),
    })),
  };
}

/** プロジェクトを見つけ、プロジェクトごとにスタックを検出する */
export function detectStacks(view: RepoView): Detection {
  const ctx = new Context(view);
  const dirsWith = (names: readonly string[]): Set<string> =>
    new Set(view.files.filter((f) => names.includes(baseOf(f))).map(dirOf));
  const nodeDirs = dirsWith(NODE_MARKERS);
  const pythonDirs = dirsWith(PYTHON_MARKERS);
  for (const file of view.files) {
    if (REQUIREMENTS_FILE.test(baseOf(file))) {
      pythonDirs.add(dirOf(file));
    }
  }
  const markedDirs = new Map<string, string[]>();
  const owners = (candidate: string): boolean =>
    nodeDirs.has(candidate) || view.files.includes(joinPath(candidate, "pubspec.yaml"));
  for (const file of view.files) {
    const base = baseOf(file);
    const language = markerLanguageOf(base);
    if (language !== null && !KNOWN_LANGUAGES.includes(language)) {
      const dir = dirOf(file);
      if (platformChildOf(dir, owners)) continue;
      markedDirs.set(dir, [...(markedDirs.get(dir) ?? []), base]);
    }
  }
  const { units: unsupportedDirs, groups } = groupUnits(
    view,
    markedDirs,
    new Set([...nodeDirs, ...pythonDirs]),
  );

  // npm の workspaces に含まれるパッケージは、親のプロジェクトの一部として扱う
  const workspaceOf = new Map<string, string[]>();
  const members = new Set<string>();
  for (const dir of [...nodeDirs].sort()) {
    if (members.has(dir)) {
      continue;
    }
    const pkg = ctx.json(joinPath(dir, "package.json"));
    const field = pkg?.workspaces;
    const patterns = Array.isArray(field)
      ? field
      : isObject(field) && Array.isArray(field.packages)
        ? field.packages
        : [];
    const regexes = patterns
      .filter((p): p is string => typeof p === "string" && !p.startsWith("!"))
      .map(workspacePattern);
    const found: string[] = [];
    for (const other of nodeDirs) {
      if (other === dir || !within(other, dir)) {
        continue;
      }
      const relative = dir === "." ? other : other.slice(dir.length + 1);
      if (regexes.some((r) => r.test(relative))) {
        found.push(other);
        members.add(other);
      }
    }
    workspaceOf.set(dir, found.sort());
  }

  const projectDirs = new Set<string>([
    ...[...nodeDirs].filter((d) => !members.has(d)),
    ...pythonDirs,
    ...unsupportedDirs.keys(),
  ]);
  // compose ファイルは、いちばん近い親のプロジェクトに付ける。なければそのディレクトリをプロジェクトにする
  const composeFiles = view.files.filter((f) => COMPOSE_FILE.test(baseOf(f)));
  const composeOf = new Map<string, string[]>();
  for (const file of composeFiles) {
    const dir = dirOf(file);
    const owner =
      [...projectDirs].filter((p) => within(dir, p)).sort((a, b) => b.length - a.length)[0] ?? dir;
    projectDirs.add(owner);
    composeOf.set(owner, [...(composeOf.get(owner) ?? []), file]);
  }
  if (projectDirs.size === 0) {
    projectDirs.add(".");
  }

  const projects: Project[] = [];
  for (const dir of [...projectDirs].sort((a, b) =>
    a === "." ? -1 : b === "." ? 1 : a.localeCompare(b),
  )) {
    const stacks: Stack[] = [];
    const databaseEntries: { name: string; tag: string | null; evidence: Evidence }[] = [];
    const cloudEntries = cloudFileEntries(ctx, dir, composeOf.get(dir) ?? []);
    const desktopEntries = desktopFileEntries(ctx, dir);
    const mobileEntries = mobileFileEntries(
      ctx,
      dir,
      [...projectDirs].filter((other) => other !== dir && within(other, dir)),
    );
    if (nodeDirs.has(dir) && !members.has(dir)) {
      const stack = nodeStack(ctx, dir);
      stacks.push(stack);
      const pkg = ctx.json(joinPath(dir, "package.json")) ?? {};
      const deps: Dependency[] = [];
      for (const field of ["dependencies", "devDependencies", "optionalDependencies"] as const) {
        const table = pkg[field];
        for (const name of Object.keys(isObject(table) ? table : {})) {
          deps.push({
            name,
            spec: "",
            evidence: { file: joinPath(dir, "package.json"), detail: `${field}.${name}` },
          });
        }
      }
      databaseEntries.push(...nodeDatabases(ctx, dir, deps));
      for (const dep of deps) {
        const name = cloudPackage(dep.name);
        if (name !== undefined) cloudEntries.push({ name, tag: null, evidence: dep.evidence });
        const desktop = desktopPackage(dep.name);
        if (desktop !== undefined)
          desktopEntries.push({ name: desktop, tag: null, evidence: dep.evidence });
        const mobile = mobilePackage(dep.name);
        if (mobile !== undefined)
          mobileEntries.push({ name: mobile, tag: null, evidence: dep.evidence });
      }
    }
    if (pythonDirs.has(dir)) {
      const { stack, dependencies } = pythonStack(ctx, dir);
      stacks.push(stack);
      for (const dep of dependencies) {
        const name = PYTHON_DATABASES[dep.name];
        if (name !== undefined) {
          databaseEntries.push({ name, tag: null, evidence: dep.evidence });
        }
        const cloud = cloudPackage(dep.name);
        if (cloud !== undefined)
          cloudEntries.push({ name: cloud, tag: null, evidence: dep.evidence });
        const desktop = desktopPackage(dep.name);
        if (desktop !== undefined)
          desktopEntries.push({ name: desktop, tag: null, evidence: dep.evidence });
        const mobile = mobilePackage(dep.name);
        if (mobile !== undefined)
          mobileEntries.push({ name: mobile, tag: null, evidence: dep.evidence });
      }
    }
    for (const file of composeOf.get(dir) ?? []) {
      databaseEntries.push(...composeDatabases(ctx, file));
    }
    projects.push({
      path: dir,
      stacks,
      databases: mergeDatabases(databaseEntries),
      cloud: mergeDatabases(cloudEntries),
      desktop: mergeDatabases(desktopEntries),
      mobile: mergeDatabases(mobileEntries),
      workspaces: [
        ...new Set([
          ...(workspaceOf.get(dir) ?? []),
          ...(groups.find((g) => g.path === dir)?.members ?? []),
        ]),
      ].sort(),
      unsupported: unsupportedDirs.get(dir) ?? [],
    });
  }
  return { projects, warnings: [...new Set(ctx.warnings)], groups };
}
