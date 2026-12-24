/**
 * 単体テストなどの置き場所（設定の `tests`）の発見（`okloom init --commands --run`。docs/decisions.md「M6 #222」）。
 *
 * リポジトリのファイルと、動かして通った check のコマンドだけから決定論で見つけ、根拠を付ける（claude は使わない）。
 * 見る材料と優先の順（上の材料で 1 つでも見つかれば、下は見ない）:
 * 1. 通った check のコマンドが指すテストの場所（`pytest tests/unit`・`node --test "src/**\/*.test.ts"` など）。
 *    パスを渡さない `flutter test`・`dart test` は、道具の既定の `test/`。
 *    `npm run check` のような package.json の scripts は、中で呼ぶ scripts をたどる
 * 2. テストの道具の設定：pytest の `testpaths`（pyproject.toml・pytest.ini・tox.ini・setup.cfg）。vitest・jest の
 *    設定はプログラムで書かれていて決定論で読めないので見ない
 * 3. ディレクトリの名前：`tests/`・`test/`・`spec/`・`specs/`（外側だけ）と、ソースの間に散らばる `__tests__/`（`**\/__tests__/`）
 *
 * E2E のテストの置き場所（`e2e.tests`）と重なるもの（中にあるもの・中に E2E のテストを含むもの）は入れない。
 */
import { matchesTestPattern, normalizeRelativePath } from "./config.ts";
import { nestedProjectDirs } from "./project-markers.ts";
import type { RepoView } from "./stack-detect.ts";
import { parseToml, type TomlTable, type TomlValue } from "./toml.ts";

/** どの材料で見つけたか */
export type TestPathBasis = "command" | "runner-config" | "directory";

/** 見つけた置き場所 1 つと、その根拠 */
export type TestPathFinding = {
  /** 設定の tests に書く形（プロジェクトからの相対パス。ディレクトリは `/` で終わる。`*`・`**` を含むことがある） */
  readonly path: string;
  readonly basis: TestPathBasis;
  /** 根拠のファイル（コマンドならそのコマンドを見つけた場所の 1 つ）。なければ null */
  readonly file: string | null;
  readonly detail: string;
};

/** 見つけたが入れなかったもの */
export type TestPathExcluded = { readonly path: string; readonly reason: string };

/** 報告（readiness.json のプロジェクトごとの `tests`）に残すもの */
export type TestPathReport = {
  readonly found: readonly TestPathFinding[];
  readonly excluded: readonly TestPathExcluded[];
};

/** 通った check のコマンド 1 つと、それを見つけた場所 */
export type CheckCommand = { readonly command: string; readonly file: string | null };

const joinPath = (dir: string, name: string): string => (dir === "." ? name : `${dir}/${name}`);

/** プロジェクトのファイル（プロジェクトからの相対パス）。入れ子のプロジェクトの中は除く */
function projectFiles(
  view: RepoView,
  projectPath: string,
  workspaces: readonly string[],
): string[] {
  const prefix = projectPath === "." ? "" : `${projectPath}/`;
  const nested = [...nestedProjectDirs(view.files, projectPath, workspaces)];
  return view.files
    .filter((f) => f.startsWith(prefix) && !nested.some((d) => f.startsWith(`${d}/`)))
    .map((f) => f.slice(prefix.length));
}

/** 置き場所のパターン（tests の形）に、プロジェクトのファイルが 1 つでも当たるか */
function matchesAny(pattern: string, files: readonly string[]): boolean {
  return files.some((f) => matchesTestPattern(pattern, normalizeRelativePath(f) ?? ""));
}

/**
 * 置き場所が E2E のテストの置き場所と重なるか。ディレクトリなら、どちらかがもう片方の中。ワイルドカードなら、
 * E2E のテストの置き場所の中のファイルに当たるか、ワイルドカードの前の固定の部分が E2E の置き場所の中
 */
export function overlapsE2e(
  pattern: string,
  e2eTests: readonly string[],
  files: readonly string[],
): string | null {
  const own = normalizeRelativePath(pattern) ?? "";
  for (const e2e of e2eTests) {
    const area = normalizeRelativePath(e2e) ?? "";
    const inArea = (p: string) => p === area || p.startsWith(`${area}/`);
    if (pattern.includes("*")) {
      const fixed = own.slice(0, own.indexOf("*")).replace(/\/[^/]*$/, "");
      if (fixed !== "" && inArea(fixed)) return e2e;
      if (files.some((f) => inArea(normalizeRelativePath(f) ?? "") && matchesAny(pattern, [f]))) {
        return e2e;
      }
      continue;
    }
    if (inArea(own) || area.startsWith(`${own}/`)) return e2e;
  }
  return null;
}

// --- 1. check のコマンド ---

/** シェルの語に分ける（引用符を外す）。`&&`・`||`・`;`・`|` で単純なコマンドに分ける */
function simpleCommands(text: string): string[][] {
  const commands: string[][] = [[]];
  let word = "";
  let quote: string | null = null;
  let has = false;
  const push = () => {
    if (has) (commands[commands.length - 1] as string[]).push(word);
    word = "";
    has = false;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (quote !== null) {
      if (c === quote) quote = null;
      else word += c;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      has = true;
    } else if (/\s/.test(c)) {
      push();
    } else if (c === "&" || c === "|" || c === ";") {
      push();
      if (text[i + 1] === c) i++;
      commands.push([]);
    } else {
      word += c;
      has = true;
    }
  }
  push();
  return commands.filter((words) => words.length > 0);
}

/** package.json の scripts */
function scriptsOf(view: RepoView, projectPath: string): Map<string, string> {
  const text = view.read(joinPath(projectPath, "package.json"));
  const scripts = new Map<string, string>();
  if (text === null) return scripts;
  try {
    const pkg = JSON.parse(text) as { scripts?: unknown };
    if (typeof pkg.scripts === "object" && pkg.scripts !== null) {
      for (const [name, body] of Object.entries(pkg.scripts)) {
        if (typeof body === "string") scripts.set(name, body);
      }
    }
  } catch {
    // 読めない package.json は scripts がないものとする
  }
  return scripts;
}

/** 道具を起動する前置き（`uv run`・`npx`・`python -m` など）を外す */
function withoutLauncher(words: readonly string[]): string[] {
  let rest = [...words];
  for (;;) {
    const [first, second] = rest;
    if (
      (first === "uv" || first === "poetry" || first === "pipenv" || first === "pdm") &&
      second === "run"
    ) {
      rest = rest.slice(2);
    } else if (first === "npx" || first === "pnpx" || first === "bunx") {
      rest = rest.slice(1);
    } else if ((first === "python" || first === "python3" || first === "py") && second === "-m") {
      rest = rest.slice(2);
    } else if ((first === "pnpm" || first === "yarn") && second === "exec") {
      rest = rest.slice(2);
    } else {
      return rest;
    }
  }
}

/** テストの道具の起動なら、その引数。違えば null */
function testRunnerArgs(words: readonly string[]): { runner: string; args: string[] } | null {
  const rest = withoutLauncher(words);
  const [tool, ...args] = rest;
  if (tool === undefined) return null;
  if (tool === "pytest" || tool === "py.test") return { runner: "pytest", args };
  if (tool === "node" && args.includes("--test")) return { runner: "node --test", args };
  if ((tool === "flutter" || tool === "dart") && args[0] === "test") {
    return { runner: `${tool} test`, args: args.slice(1) };
  }
  if (tool === "vitest" || tool === "jest" || tool === "mocha") {
    return { runner: tool, args: args[0] === "run" ? args.slice(1) : args };
  }
  return null;
}

/** 道具の引数のうち、プロジェクトのテストの場所を指すもの（ディレクトリ・ファイル・ワイルドカード） */
function pathArgs(args: readonly string[], files: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of args) {
    if (raw.startsWith("-")) continue;
    const arg = raw.replace(/^\.\//, "");
    if (arg === "" || arg.includes("\\") || arg.startsWith("/") || arg.split("/").includes("..")) {
      continue;
    }
    if (arg.includes("*")) {
      if (matchesAny(arg, files)) out.push(arg);
      continue;
    }
    const dir = arg.replace(/\/$/, "");
    if (files.includes(dir)) out.push(dir);
    else if (files.some((f) => f.startsWith(`${dir}/`))) out.push(`${dir}/`);
  }
  return out;
}

function fromCommands(
  view: RepoView,
  projectPath: string,
  checks: readonly CheckCommand[],
  files: readonly string[],
): TestPathFinding[] {
  const scripts = scriptsOf(view, projectPath);
  const found: TestPathFinding[] = [];
  const visit = (text: string, chain: readonly string[], file: string | null): void => {
    for (const words of simpleCommands(text)) {
      const [first, second, third] = words;
      // package.json の scripts を呼ぶもの（`npm run x`・`npm test`・`pnpm x` など）は中をたどる
      if (first === "npm" || first === "pnpm" || first === "yarn" || first === "bun") {
        const name = second === "run" || second === "run-script" ? third : second;
        if (name !== undefined && scripts.has(name) && !chain.includes(`scripts.${name}`)) {
          visit(
            scripts.get(name) as string,
            [...chain, `scripts.${name}`],
            joinPath(projectPath, "package.json"),
          );
          continue;
        }
      }
      const runner = testRunnerArgs(words);
      if (runner === null) continue;
      const paths = pathArgs(runner.args, files);
      // flutter test・dart test は、パスを渡さなければ test/ を動かす
      if (
        (runner.runner === "flutter test" || runner.runner === "dart test") &&
        runner.args.every((a) => a.startsWith("-")) &&
        files.some((f) => f.startsWith("test/"))
      ) {
        found.push({
          path: "test/",
          basis: "command",
          file,
          detail: `通った check のコマンド ${[...chain, `${runner.runner} の既定の置き場所 test/`].join(" → ")}`,
        });
      }
      for (const path of paths) {
        found.push({
          path,
          basis: "command",
          file,
          detail: `通った check のコマンド ${[...chain, `${runner.runner} の引数 ${path}`].join(" → ")}`,
        });
      }
    }
  };
  for (const check of checks) visit(check.command, [`\`${check.command}\``], check.file);
  return found;
}

// --- 2. テストの道具の設定 ---

function stringsOf(value: TomlValue | undefined): string[] {
  if (typeof value === "string") return value.split(/\s+/).filter((s) => s !== "");
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
  return [];
}

/** INI の節の中の `testpaths`（値は空白区切り。続きの行も読む） */
function iniTestpaths(text: string, sections: readonly string[]): string[] | null {
  let inSection = false;
  let collecting = false;
  let values: string[] | null = null;
  for (const line of text.split(/\r?\n/)) {
    const header = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (header !== null) {
      inSection = sections.includes((header[1] as string).trim());
      collecting = false;
      continue;
    }
    if (!inSection) continue;
    const entry = /^(\w[\w.-]*)\s*[=:]\s*(.*)$/.exec(line);
    if (entry !== null) {
      collecting = entry[1] === "testpaths";
      if (collecting) values = (entry[2] as string).split(/\s+/).filter((s) => s !== "");
      continue;
    }
    if (collecting && /^\s+\S/.test(line)) {
      values?.push(...line.trim().split(/\s+/));
    } else {
      collecting = false;
    }
  }
  return values;
}

function fromRunnerConfig(
  view: RepoView,
  projectPath: string,
  files: readonly string[],
): TestPathFinding[] {
  const sources: { file: string; read: (text: string) => string[] | null; detail: string }[] = [
    {
      file: "pyproject.toml",
      detail: "[tool.pytest.ini_options] の testpaths",
      read: (text) => {
        const table = parseToml(text);
        const tool = table.tool as TomlTable | undefined;
        const pytest = tool?.pytest as TomlTable | undefined;
        const options = pytest?.ini_options as TomlTable | undefined;
        return options?.testpaths === undefined ? null : stringsOf(options.testpaths);
      },
    },
    {
      file: "pytest.ini",
      detail: "[pytest] の testpaths",
      read: (t) => iniTestpaths(t, ["pytest"]),
    },
    { file: "tox.ini", detail: "[pytest] の testpaths", read: (t) => iniTestpaths(t, ["pytest"]) },
    {
      file: "setup.cfg",
      detail: "[tool:pytest] の testpaths",
      read: (t) => iniTestpaths(t, ["tool:pytest"]),
    },
  ];
  for (const source of sources) {
    const file = joinPath(projectPath, source.file);
    const text = view.read(file);
    if (text === null) continue;
    let paths: string[] | null;
    try {
      paths = source.read(text);
    } catch {
      continue;
    }
    if (paths === null) continue;
    // pytest は最初に見つけた設定ファイルだけを使う
    return pathArgs(paths, files).map((path) => ({
      path,
      basis: "runner-config" as const,
      file,
      detail: `pytest の設定 ${source.detail}`,
    }));
  }
  return [];
}

// --- 3. ディレクトリの名前 ---

const TEST_DIR = /^(tests?|specs?)$/i;

function fromDirectories(files: readonly string[]): TestPathFinding[] {
  const dirs: string[] = [];
  let colocated = false;
  for (const file of files) {
    const segments = file.split("/").slice(0, -1);
    if (segments.includes("__tests__")) colocated = true;
    const index = segments.findIndex((s) => TEST_DIR.test(s));
    if (index !== -1) dirs.push(segments.slice(0, index + 1).join("/"));
  }
  const outer = [...new Set(dirs)]
    .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b))
    .filter((dir, _, all) => !all.some((d) => dir.startsWith(`${d}/`)));
  const found: TestPathFinding[] = outer.map((dir) => ({
    path: `${dir}/`,
    basis: "directory",
    file: null,
    detail: `ディレクトリの名前 ${dir.slice(dir.lastIndexOf("/") + 1)}/`,
  }));
  if (colocated) {
    found.push({
      path: "**/__tests__/",
      basis: "directory",
      file: null,
      detail: "ソースの間にあるディレクトリの名前 __tests__/",
    });
  }
  return found;
}

/**
 * プロジェクトの単体テストなどの置き場所を見つける。checks は動かして通った check のコマンド、e2eTests は
 * 設定の案の e2e.tests（プロジェクトからのパス）
 */
export function discoverTestPaths(
  view: RepoView,
  projectPath: string,
  checks: readonly CheckCommand[],
  e2eTests: readonly string[],
  /** このプロジェクトにまとめた部品（stack.json の workspaces） */
  workspaces: readonly string[] = [],
): TestPathReport {
  const files = projectFiles(view, projectPath, workspaces);
  // 1 つのファイルの E2E（`tests/e2e.rs` など。#409）は、ほかのテストと同じディレクトリに並ぶので、ディレクトリごとは外さない。
  // そのファイルへの変更は、設定の e2e.tests が先に当たって評価役が判定する
  const e2eFiles = new Set(e2eTests.filter((p) => files.includes(p)));
  const onlyE2e = (path: string): boolean => {
    const inside = files.filter((f) => matchesAny(path, [f]));
    return inside.length > 0 && inside.every((f) => e2eFiles.has(f));
  };
  const areas = (path: string): readonly string[] =>
    onlyE2e(path) ? e2eTests : e2eTests.filter((p) => !e2eFiles.has(p));
  const excluded: TestPathExcluded[] = [];
  const keep = (findings: readonly TestPathFinding[]): TestPathFinding[] => {
    const kept: TestPathFinding[] = [];
    for (const finding of findings) {
      if (kept.some((k) => k.path === finding.path)) continue;
      if (excluded.some((e) => e.path === finding.path)) continue;
      const e2e = overlapsE2e(finding.path, areas(finding.path), files);
      if (e2e !== null) {
        excluded.push({
          path: finding.path,
          reason: `E2E のテストの置き場所 ${e2e} と重なる（${finding.detail}）`,
        });
        continue;
      }
      kept.push(finding);
    }
    return kept;
  };
  for (const finder of [
    () => fromCommands(view, projectPath, checks, files),
    () => fromRunnerConfig(view, projectPath, files),
    () => fromDirectories(files),
  ]) {
    const found = keep(finder());
    if (found.length > 0) return { found, excluded };
  }
  return { found: [], excluded };
}
