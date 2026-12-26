/**
 * 差分テストの記録（docs/decisions.md「M3 #92」）。
 *
 * 既存アプリの現在の動作を記録し、改修で振る舞いが変わっていないかを確かめる正解にする（architecture.md 4 章・8 章）。
 *
 * - 記録の対象：CLI・バッチは引数ごとの終了コード・標準出力・標準エラー・作ったファイル。Web は HTTP のリクエストを
 *   順に送った応答（状態・content-type・location・本文）
 * - 入力は決定論で選び、なぜその入力かを `reason` と根拠に残す（README の例・`--help` の選択肢・E2E のテストが
 *   開く経路・画面のフォーム・ない経路・引数なし）。利用者が足した入力（`source: "manual"`）は記録し直しても残す
 * - 時刻・乱数（UUID・長い 16 進）・改行コード・行末の空白・動かした場所のパス・ポートは正規化して比べる。
 *   利用者は `normalize` に規則を足せる
 * - 記録は `<プロジェクト>/.okloom/baseline.json`。`.okloom/` は設定の検証が常に保護するので、作業役は書き換えられない
 *
 * 記録は `okloom init --baseline --run`（init-baseline.ts）が一時的な worktree で行い、確かめるのは
 * `okloom baseline`（このファイルの baselineCommand）。後者をプロジェクトの check のコマンドに入れて使う。
 */

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { type BoundedEnd, type Bounds, boundChild, boundNote } from "./bounded-child.ts";
import type { Output } from "./cli.ts";
import { withoutCloudCredentials } from "./cloud-env.ts";
import { e2eDirs } from "./command-discovery.ts";
import { BASELINE_REPORT_ENV, type BaselineCaseStatus, withoutRunnerEnv } from "./config.ts";
import { guardCommand } from "./leftover-processes.ts";
import { createOutputDecoder, systemFallbackEncoding } from "./output-encoding.ts";
import { snapshot } from "./readiness.ts";
import { withRealPath } from "./real-path.ts";
import { redactBeforeCut } from "./redact.ts";
import { realRoot, removeInside, writeJsonInside } from "./safe-write.ts";
import type { Evidence, Project, Value } from "./stack.ts";
import type { RepoView } from "./stack-detect.ts";
import { parseToml, type TomlTable } from "./toml.ts";

/** ファイルの形の版。形を変えたら上げる */
export const BASELINE_FILE_VERSION = 1;

/** 記録の置き場所（プロジェクトのディレクトリからの相対パス） */
export const BASELINE_FILE = ".okloom/baseline.json";

/** 記録と照らし合わせるコマンド。設定の案の check に入れる */
export const BASELINE_COMMAND = "okloom baseline";

/** 1 つの入力の時間の上限の既定値（秒） */
export const DEFAULT_CASE_TIMEOUT_SECONDS = 60;

/** Web のサーバーが応答するまで待つ時間の上限（ミリ秒） */
export const SERVER_START_TIMEOUT_MS = 60_000;

/** 存在しない経路を確かめるときのパス */
export const NOT_FOUND_PATH = "/okloom-baseline-not-found";

/** 出力ファイルを書かせるときのファイル名 */
export const OUTPUT_FILE_NAME = "okloom-baseline-output";

/** フォームの空の入力に入れる値 */
export const FORM_VALUE = "okloom-baseline";

/** 内容。UTF-8 のテキストなら正規化した文字列、それ以外は大きさと SHA-256 */
export type Content =
  | { readonly text: string }
  | { readonly sha256: string; readonly size: number };

export type CliInput = { readonly kind: "cli"; readonly args: readonly string[] };

export type WebRequest = {
  readonly method: string;
  readonly path: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
};

export type WebInput = { readonly kind: "web"; readonly requests: readonly WebRequest[] };

export type CliOutput = {
  readonly kind: "cli";
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
  /** 作ったか変えたファイル（プロジェクトからの相対パス）。記録の後に作ったものは消す */
  readonly files: Readonly<Record<string, Content>>;
};

export type WebResponse = {
  /** 応答がなければ null（error に理由） */
  readonly status: number | null;
  readonly contentType: string | null;
  readonly location: string | null;
  readonly body: Content;
  readonly error: string | null;
};

export type WebOutput = { readonly kind: "web"; readonly responses: readonly WebResponse[] };

export type CaseOutput = CliOutput | WebOutput;

/** 入力の選び方。manual は利用者が足したもの（記録し直しても残す） */
export const CASE_SOURCES = ["readme", "help", "e2e", "form", "generic", "manual"] as const;
export type CaseSource = (typeof CASE_SOURCES)[number];

/** 1 つの入力と、記録した出力（まだ記録していなければ null） */
export type Case = {
  readonly id: string;
  readonly source: CaseSource;
  /** なぜこの入力か */
  readonly reason: string;
  readonly evidence: readonly Evidence[];
  readonly input: CliInput | WebInput;
  readonly expected: CaseOutput | null;
};

export type CliTarget = {
  readonly kind: "cli";
  /** 起動のコマンド（shell で動かす）。引数はこの後ろに付ける */
  readonly command: string;
  readonly evidence: readonly Evidence[];
};

export type WebTarget = {
  readonly kind: "web";
  /** サーバーを起動するコマンド（shell で動かす） */
  readonly start: string;
  /** ポートを渡す環境変数 */
  readonly portEnv: string;
  readonly evidence: readonly Evidence[];
};

export type Target = CliTarget | WebTarget;

/** 正規化の規則。pattern は JavaScript の正規表現（flags の g は常に付ける） */
export type NormalizeRule = {
  readonly pattern: string;
  readonly flags?: string;
  readonly replacement: string;
};

/** `<プロジェクト>/.okloom/baseline.json` の中身 */
export type BaselineFile = {
  readonly version: typeof BASELINE_FILE_VERSION;
  readonly recordedAt: string;
  /** 記録したコミット */
  readonly commit: string;
  /** 記録で同じ入力を動かした回数（結果が 1 回でも違えば外す） */
  readonly runs: number;
  /** 1 つの入力の時間の上限（秒）。確かめるときもこれを使う */
  readonly timeoutSeconds: number;
  readonly target: Target;
  /** 利用者が足す正規化の規則（組み込みの正規化の後にかける） */
  readonly normalize: readonly NormalizeRule[];
  readonly cases: readonly Case[];
  /** 記録から外した入力と理由（記録のたびに結果が変わる・時間切れなど） */
  readonly excluded: readonly { readonly case: Case; readonly reason: string }[];
};

type Result<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

// ---------------------------------------------------------------------------
// 何を記録するか（決定論）

function valueText(value: Value): string | null {
  return value.status === "detected" || value.status === "manual" ? value.value : null;
}

function readJson(view: RepoView, path: string): Record<string, unknown> | null {
  const text = view.read(path);
  if (text === null) return null;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function readToml(view: RepoView, path: string): TomlTable | null {
  const text = view.read(path);
  if (text === null) return null;
  try {
    return parseToml(text);
  } catch {
    return null;
  }
}

function tableOf(value: unknown): TomlTable | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as TomlTable)
    : null;
}

/** Web のフレームワーク（依存の名前）。scripts.start があり、これがあれば Web とみなす */
const WEB_FRAMEWORKS = new Set([
  "express",
  "fastify",
  "koa",
  "hono",
  "next",
  "nuxt",
  "@nestjs/core",
  "@hapi/hapi",
  "@remix-run/serve",
  "astro",
  "@sveltejs/kit",
]);

/** Python のパッケージマネージャごとの、仮想環境の中でコマンドを動かす書き方 */
const PYTHON_RUNNERS: Readonly<Record<string, string>> = {
  uv: "uv run",
  poetry: "poetry run",
  pdm: "pdm run",
  pipenv: "pipenv run",
};

/** Node のパッケージマネージャごとの、scripts.start を動かす書き方 */
const NODE_START: Readonly<Record<string, string>> = {
  npm: "npm start",
  pnpm: "pnpm start",
  yarn: "yarn start",
  bun: "bun run start",
};

/** 記録の対象と、README の例を見分けるための入口の名前 */
export type Detected = { readonly target: Target; readonly names: readonly string[] };

/**
 * 記録の対象を決める。Node の scripts.start があり、サーバーの印（Playwright の webServer・README の
 * `http://localhost`・Web のフレームワーク）があれば Web。package.json の bin か pyproject.toml の
 * `[project.scripts]`（`[tool.poetry.scripts]`）があれば CLI。どちらでもなければ理由を返す。
 */
export function detectTarget(view: RepoView, project: Project): Result<Detected> {
  // デスクトップアプリ（M7 #234）は対象にしない。起動すると画面が開き、CLI の入口があっても終わらないことがある
  if (project.desktop.length > 0) {
    return {
      ok: false,
      reason: `デスクトップアプリ（${project.desktop.map((d) => d.name).join("・")}）は、現在の動作の記録の対象にしません（画面の記録の差分は扱いません）`,
    };
  }
  // スマホのアプリ（M7 #235）も対象にしない。エミュレーター・シミュレーターの中で動き、scripts.start は開発用の
  // サーバー（React Native の Metro など）を起動して終わらない
  if (project.mobile.length > 0) {
    return {
      ok: false,
      reason: `スマホのアプリ（${project.mobile.map((m) => m.name).join("・")}）は、現在の動作の記録の対象にしません（画面の記録の差分は扱いません）`,
    };
  }
  const prefix = project.path === "." ? "" : `${project.path}/`;
  const node = project.stacks.find((s) => s.ecosystem === "node");
  const python = project.stacks.find((s) => s.ecosystem === "python");
  const readmeFile = readmeOf(view, project.path);
  const readme = readmeFile === null ? "" : (view.read(readmeFile) ?? "");

  if (node !== undefined) {
    const pkg = readJson(view, `${prefix}package.json`);
    const scripts = tableOf(pkg?.scripts);
    if (scripts !== null && typeof scripts.start === "string") {
      const signs: Evidence[] = [];
      for (const file of view.files) {
        if (!file.startsWith(prefix) || file.slice(prefix.length).includes("/")) continue;
        if (!/^playwright\.config\.[cm]?[jt]s$/.test(file.slice(prefix.length))) continue;
        if ((view.read(file) ?? "").includes("webServer")) {
          signs.push({ file, detail: "Playwright の webServer（E2E がサーバーを起動する）" });
        }
      }
      if (readmeFile !== null && /https?:\/\/(localhost|127\.0\.0\.1)/.test(readme)) {
        signs.push({ file: readmeFile, detail: "http://localhost の記述" });
      }
      for (const framework of node.frameworks) {
        if (WEB_FRAMEWORKS.has(framework.name)) {
          signs.push({
            file: `${prefix}package.json`,
            detail: `Web のフレームワーク ${framework.name}`,
          });
        }
      }
      if (signs.length > 0) {
        const pm = valueText(node.packageManager.name) ?? "npm";
        return {
          ok: true,
          value: {
            target: {
              kind: "web",
              start: NODE_START[pm] ?? "npm start",
              portEnv: "PORT",
              evidence: [
                { file: `${prefix}package.json`, detail: `scripts.start: ${scripts.start}` },
                ...signs,
              ],
            },
            names: [],
          },
        };
      }
    }
    const bin = pkg?.bin;
    const bins: [string, string][] =
      typeof bin === "string" && typeof pkg?.name === "string"
        ? [[pkg.name.replace(/^@[^/]+\//, ""), bin]]
        : Object.entries(tableOf(bin) ?? {})
            .filter((e): e is [string, string] => typeof e[1] === "string")
            .sort((a, b) => a[0].localeCompare(b[0]));
    const [first] = bins;
    if (first !== undefined) {
      const path = first[1].replace(/^\.\//, "");
      return {
        ok: true,
        value: {
          target: {
            kind: "cli",
            command: `node ${quoteArg(path)}`,
            evidence: [{ file: `${prefix}package.json`, detail: `bin.${first[0]}: ${first[1]}` }],
          },
          names: [first[0], path, `./${path}`],
        },
      };
    }
  }
  if (python !== undefined) {
    const pyproject = readToml(view, `${prefix}pyproject.toml`);
    const fromProject = tableOf(tableOf(pyproject?.project)?.scripts);
    const fromPoetry = tableOf(tableOf(tableOf(pyproject?.tool)?.poetry)?.scripts);
    const [section, scripts] =
      fromProject !== null
        ? ["[project.scripts]", fromProject]
        : ["[tool.poetry.scripts]", fromPoetry];
    const names = Object.keys(scripts ?? {}).sort();
    const [name] = names;
    if (name !== undefined) {
      const pm = valueText(python.packageManager.name) ?? "pip";
      const runner = PYTHON_RUNNERS[pm];
      return {
        ok: true,
        value: {
          target: {
            kind: "cli",
            command: runner === undefined ? name : `${runner} ${name}`,
            evidence: [
              { file: `${prefix}pyproject.toml`, detail: `${section} ${name}` },
              ...(runner === undefined
                ? []
                : [{ file: `${prefix}pyproject.toml`, detail: `パッケージマネージャ ${pm}` }]),
            ],
          },
          names: [name],
        },
      };
    }
  }
  return {
    ok: false,
    reason:
      "CLI の入口（package.json の bin・pyproject.toml の [project.scripts]）も、Web のサーバーの起動（scripts.start とサーバーの印）も見つからない",
  };
}

function readmeOf(view: RepoView, projectPath: string): string | null {
  const prefix = projectPath === "." ? "" : `${projectPath}/`;
  return (
    view.files.find(
      (f) =>
        f.startsWith(prefix) &&
        /^readme(\.md|\.markdown|\.rst|\.txt)?$/i.test(f.slice(prefix.length)),
    ) ?? null
  );
}

/** README のシェルのコードブロックの行と、インラインのコード（行番号は 1 から） */
export function readmeSnippets(text: string): { text: string; line: number }[] {
  const out: { text: string; line: number }[] = [];
  let fence: string | null = null;
  let shell = false;
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const open = /^\s*(`{3,}|~{3,})\s*([\w-]*)/.exec(line);
    if (open !== null) {
      if (fence === null) {
        fence = open[1] as string;
        shell = /^(|sh|bash|shell|console|zsh|powershell|ps1|pwsh|cmd)$/i.test(open[2] ?? "");
      } else if (line.trim().startsWith(fence)) {
        fence = null;
      }
      continue;
    }
    if (fence !== null) {
      if (shell) {
        const command = line
          .replace(/^\s*[$>]\s+/, "")
          .replace(/\s+#.*$/, "")
          .trim();
        if (command !== "") out.push({ text: command, line: index + 1 });
      }
      continue;
    }
    for (const match of line.matchAll(/`([^`]+)`/g)) {
      out.push({ text: (match[1] as string).trim(), line: index + 1 });
    }
  }
  return out;
}

/** シェルの単語に分ける（引用符だけを解く）。変数・パイプ・リダイレクトなどがあれば null */
export function splitWords(text: string): string[] | null {
  const words: string[] = [];
  let current = "";
  let started = false;
  let quote: string | null = null;
  for (const char of text) {
    if (quote !== null) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) words.push(current);
      current = "";
      started = false;
    } else if (/[|&;<>$`()\\*?]/.test(char)) {
      return null;
    } else {
      current += char;
      started = true;
    }
  }
  if (quote !== null) return null;
  if (started) words.push(current);
  return words;
}

/** 入口の前に書いてよい語（`uv run csvsum`・`npx tool` など） */
const RUNNER_WORDS = new Set([
  "uv",
  "uvx",
  "run",
  "poetry",
  "pdm",
  "pipenv",
  "npx",
  "npm",
  "pnpm",
  "yarn",
  "bunx",
  "exec",
  "--",
  "node",
]);

function shellPattern(): RegExp {
  return /^[\w@%+=:,./-]+$/;
}

/** shell（sh と cmd.exe）に渡す 1 つの引数 */
export function quoteArg(arg: string): string {
  if (arg !== "" && shellPattern().test(arg)) return arg;
  if (process.platform === "win32") {
    return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
  }
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

function webCase(
  id: string,
  source: CaseSource,
  reason: string,
  path: string,
  evidence: Evidence[],
): Case {
  return {
    id,
    source,
    reason,
    evidence,
    input: { kind: "web", requests: [{ method: "GET", path }] },
    expected: null,
  };
}

function slug(text: string): string {
  const s = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return s === "" ? "root" : s;
}

/** 記録する前に決まる入力。記録の途中で決まるもの（`--help` の選択肢・フォーム）は expandCases で足す */
export function discoverCases(view: RepoView, projectPath: string, detected: Detected): Case[] {
  const prefix = projectPath === "." ? "" : `${projectPath}/`;
  const readmeFile = readmeOf(view, projectPath);
  const readme = readmeFile === null ? "" : (view.read(readmeFile) ?? "");
  const cases: Case[] = [];
  if (detected.target.kind === "cli") {
    const seen = new Set<string>();
    for (const snippet of readmeSnippets(readme)) {
      const words = splitWords(snippet.text);
      if (words === null) continue;
      const at = words.findIndex((w) => detected.names.includes(w));
      if (at === -1 || !words.slice(0, at).every((w) => RUNNER_WORDS.has(w))) continue;
      const args = words.slice(at + 1);
      const key = JSON.stringify(args);
      if (args.length === 0 || seen.has(key)) continue;
      seen.add(key);
      cases.push({
        id: `readme-${seen.size}`,
        source: "readme",
        reason: "README の使い方の例。利用者に見せている動かし方",
        evidence: [{ file: readmeFile as string, detail: `${snippet.line} 行目: ${snippet.text}` }],
        input: { kind: "cli", args },
        expected: null,
      });
    }
    cases.push({
      id: "help",
      source: "generic",
      reason:
        "使い方の表示。引数の一覧と説明が変わったことを見つける（記録のときに、選択肢を読んで入力を足す）",
      evidence: [],
      input: { kind: "cli", args: ["--help"] },
      expected: null,
    });
    cases.push({
      id: "no-args",
      source: "generic",
      reason: "引数なし。必須の引数がないときのエラーの振る舞い（終了コードと文言）",
      evidence: [],
      input: { kind: "cli", args: [] },
      expected: null,
    });
    return cases;
  }

  const paths = new Map<string, { source: CaseSource; reason: string; evidence: Evidence[] }>();
  const add = (path: string, source: CaseSource, reason: string, evidence: Evidence): void => {
    const known = paths.get(path);
    if (known === undefined) paths.set(path, { source, reason, evidence: [evidence] });
    else if (!known.evidence.some((e) => e.file === evidence.file)) known.evidence.push(evidence);
  };
  paths.set("/", { source: "generic", reason: "トップの画面", evidence: [] });
  for (const snippet of readmeSnippets(readme)) {
    for (const match of snippet.text.matchAll(/\bGET\s+(\/[^\s`'"),、）]*)/g)) {
      const path = match[1] as string;
      if (/[:{}<>*]/.test(path)) continue;
      add(path, "readme", "README に書いてある GET の経路", {
        file: readmeFile as string,
        detail: `${snippet.line} 行目: ${snippet.text}`,
      });
    }
  }
  const e2eFiles = view.files.filter((f) => {
    if (!f.startsWith(prefix) || !/\.[cm]?[jt]sx?$/.test(f)) return false;
    const rel = f.slice(prefix.length);
    return (
      e2eDirs(view, projectPath).some((d) => rel.startsWith(`${d}/`)) ||
      /\.(spec|e2e)\.[cm]?[jt]sx?$/.test(rel)
    );
  });
  for (const file of e2eFiles.sort()) {
    const text = view.read(file) ?? "";
    for (const [index, line] of text.split(/\r?\n/).entries()) {
      for (const match of line.matchAll(/\b(?:goto|get)\(\s*["'`](\/[^"'`$]*)["'`]/g)) {
        const path = match[1] as string;
        add(path, "e2e", "E2E のテストが開く経路（GET）", {
          file,
          detail: `${index + 1} 行目: ${line.trim()}`,
        });
      }
    }
  }
  for (const [path, found] of paths) {
    cases.push(webCase(`get-${slug(path)}`, found.source, found.reason, path, found.evidence));
  }
  cases.push(
    webCase("not-found", "generic", "ない経路。エラーの振る舞い（状態と本文）", NOT_FOUND_PATH, []),
  );
  return cases;
}

/** `--help` の出力から、選択肢のある長いオプションと短い別名を読む（argparse の `{a,b}` の書き方） */
export function helpChoices(
  help: string,
): { long: string; short: string | null; choices: string[] }[] {
  const out: { long: string; short: string | null; choices: string[] }[] = [];
  for (const line of help.split(/\r?\n/)) {
    const match = /(--[A-Za-z0-9][\w-]*)[ =]\{([^}\s]+)\}/.exec(line);
    if (match === null) continue;
    const long = match[1] as string;
    if (out.some((o) => o.long === long)) continue;
    const short = /(?:^|\s)(-[A-Za-z0-9])\b/.exec(line.slice(0, match.index))?.[1] ?? null;
    out.push({ long, short, choices: (match[2] as string).split(",").filter((c) => c !== "") });
  }
  return out;
}

/** `--help` の出力から、結果を書き出すファイルのオプションを読む（`--output FILE` など） */
export function helpOutputOption(help: string): { long: string; short: string | null } | null {
  for (const line of help.split(/\r?\n/)) {
    const match = /(--(?:output|out|outfile|output-file))(?:[ =]([A-Z][A-Z_]*)|\s*<[\w-]+>)/.exec(
      line,
    );
    if (match === null) continue;
    const short = /(?:^|\s)(-[A-Za-z0-9])\b/.exec(line.slice(0, match.index))?.[1] ?? null;
    return { long: match[1] as string, short };
  }
  return null;
}

/** args のオプション（長い名前か短い別名）の値を変える。なければ後ろに足す */
function withOption(
  args: readonly string[],
  option: { long: string; short: string | null },
  value: string,
): string[] {
  const out = [...args];
  for (let i = 0; i < out.length; i++) {
    const word = out[i] as string;
    if (word === option.long || (option.short !== null && word === option.short)) {
      if (i + 1 < out.length) out[i + 1] = value;
      return out;
    }
    if (word.startsWith(`${option.long}=`)) {
      out[i] = `${option.long}=${value}`;
      return out;
    }
  }
  return [...out, option.long, value];
}

function currentValue(
  args: readonly string[],
  option: { long: string; short: string | null },
): string | null {
  for (let i = 0; i < args.length; i++) {
    const word = args[i] as string;
    if (word === option.long || (option.short !== null && word === option.short)) {
      return args[i + 1] ?? null;
    }
    if (word.startsWith(`${option.long}=`)) return word.slice(option.long.length + 1);
  }
  return null;
}

type Form = { action: string; fields: [string, string][] };

function attribute(tag: string, name: string): string | null {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
  if (match === null) return null;
  return decodeEntities(match[1] ?? match[2] ?? match[3] ?? "");
}

function decodeEntities(text: string): string {
  return text
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

/** HTML の POST のフォームを読む。入力の値は value、空なら FORM_VALUE を入れる */
export function postForms(html: string, pagePath: string): Form[] {
  const forms: Form[] = [];
  for (const match of html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)) {
    const tag = match[1] as string;
    if ((attribute(tag, "method") ?? "get").toLowerCase() !== "post") continue;
    const action = attribute(tag, "action") ?? pagePath;
    if (!action.startsWith("/")) continue;
    const fields: [string, string][] = [];
    for (const input of (match[2] as string).matchAll(/<(input|textarea|select)\b([^>]*)>/gi)) {
      const attrs = input[2] as string;
      const name = attribute(attrs, "name");
      const type = (attribute(attrs, "type") ?? "text").toLowerCase();
      if (name === null || ["submit", "button", "reset", "file", "image"].includes(type)) continue;
      if ((type === "checkbox" || type === "radio") && !/\bchecked\b/i.test(attrs)) continue;
      const value = attribute(attrs, "value") ?? "";
      fields.push([name, value === "" && type !== "hidden" ? FORM_VALUE : value]);
    }
    forms.push({ action, fields });
  }
  return forms;
}

/**
 * 1 回目に動かした結果から、入力を足す。CLI は `--help` の選択肢と出力ファイルのオプションで README の最初の例を
 * 変えたもの、Web は GET で返った画面の POST のフォームを既定の値で送り、送った後に同じ画面を開くもの。
 */
export function expandCases(
  cases: readonly Case[],
  outputs: ReadonlyMap<string, CaseOutput>,
): Case[] {
  const added: Case[] = [];
  const base = cases.find((c) => c.source === "readme" && c.input.kind === "cli");
  const help = outputs.get("help");
  if (base !== undefined && base.input.kind === "cli" && help?.kind === "cli") {
    const text = `${help.stdout}\n${help.stderr}`;
    const helpEvidence = { file: "--help", detail: "記録のときの出力" };
    for (const option of helpChoices(text)) {
      const current = currentValue(base.input.args, option);
      for (const choice of option.choices) {
        if (choice === current) continue;
        added.push({
          id: `${option.long.replace(/^--/, "")}-${slug(choice)}`,
          source: "help",
          reason: `README の例（${base.id}）の ${option.long} を ${choice} にしたもの（--help の選択肢）`,
          evidence: [...base.evidence, helpEvidence],
          input: { kind: "cli", args: withOption(base.input.args, option, choice) },
          expected: null,
        });
      }
    }
    const output = helpOutputOption(text);
    if (output !== null) {
      added.push({
        id: "output-file",
        source: "help",
        reason: `README の例（${base.id}）の結果を ${output.long} でファイルに書き出したもの（出力ファイルを記録する）`,
        evidence: [...base.evidence, helpEvidence],
        input: { kind: "cli", args: withOption(base.input.args, output, OUTPUT_FILE_NAME) },
        expected: null,
      });
    }
  }
  const seen = new Set<string>();
  for (const c of cases) {
    const out = outputs.get(c.id);
    if (c.input.kind !== "web" || out?.kind !== "web") continue;
    for (const [index, response] of out.responses.entries()) {
      const request = c.input.requests[index];
      if (request === undefined || request.method !== "GET" || response.status !== 200) continue;
      if (!(response.contentType ?? "").includes("html") || !("text" in response.body)) continue;
      for (const form of postForms(response.body.text, request.path)) {
        const key = `${form.action}`;
        if (seen.has(key)) continue;
        seen.add(key);
        added.push({
          id: `form-${slug(form.action)}`,
          source: "form",
          reason: `GET ${request.path} の画面のフォーム（POST ${form.action}）を既定の値で送り、送った後の画面を開く。データを変える流れ`,
          evidence: c.evidence,
          input: {
            kind: "web",
            requests: [
              {
                method: "POST",
                path: form.action,
                headers: { "content-type": "application/x-www-form-urlencoded" },
                body: new URLSearchParams(form.fields).toString(),
              },
              { method: "GET", path: request.path },
            ],
          },
          expected: null,
        });
      }
    }
  }
  const ids = new Set(cases.map((c) => c.id));
  return added.filter((c) => !ids.has(c.id) && ids.add(c.id));
}

// ---------------------------------------------------------------------------
// 正規化

/** 正規化に使う、動かしたときの値 */
export type NormalizeContext = {
  readonly projectAbs: string;
  readonly port: number | null;
  readonly rules: readonly NormalizeRule[];
};

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 関係のない差を消す。改行コード（CRLF → LF）・行末の空白・末尾の空行、動かした場所のパス（`<project>`）と
 * 一時ディレクトリ（`<tmp>`。どちらも実体のパスを含む）、ポート（`<port>`）、日時（`<datetime>`）・時刻（`<time>`）、UUID（`<uuid>`）、
 * 32 文字以上の 16 進（`<hex>`）。日付だけ（`2026-01-31`）はデータのことが多いので残す。最後に利用者の規則をかける。
 */
export function normalizeText(text: string, context: NormalizeContext): string {
  let out = text.replace(/\r\n?/g, "\n");
  const replacements: [string, string][] = [];
  // 実体のパスも置き換える（macOS の /var → /private/var など。動かしたコマンドの cwd は実体のパスになる）
  for (const [path, label] of [
    ...withRealPath(context.projectAbs).map((p) => [p, "<project>"] as const),
    ...withRealPath(resolve(tmpdir())).map((p) => [p, "<tmp>"] as const),
  ]) {
    for (const variant of new Set([
      path,
      path.replaceAll("\\", "/"),
      path.replaceAll("\\", "\\\\"),
    ])) {
      if (variant.length > 1) replacements.push([variant, label]);
    }
  }
  // 長いものから（一時ディレクトリの下のプロジェクトを、先に <project> にする）
  for (const [path, label] of replacements.sort((a, b) => b[0].length - a[0].length)) {
    out = out.replace(
      new RegExp(escapeRegExp(path), process.platform === "win32" ? "gi" : "g"),
      label,
    );
  }
  if (context.port !== null) {
    out = out.replace(new RegExp(`(?<=[:=])${context.port}\\b`, "g"), "<port>");
  }
  out = out
    .replace(
      /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?\b/g,
      "<datetime>",
    )
    .replace(/\b\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?\b/g, "<time>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    .replace(/\b[0-9a-f]{32,}\b/gi, "<hex>")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n+$/, "\n");
  for (const rule of context.rules) {
    const flags = rule.flags?.includes("g") ? rule.flags : `${rule.flags ?? ""}g`;
    out = out.replace(new RegExp(rule.pattern, flags), rule.replacement);
  }
  return out;
}

function contentOf(bytes: Buffer, context: NormalizeContext): Content {
  if (!bytes.includes(0)) {
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      return { text: normalizeText(text, context) };
    } catch {
      // テキストではない
    }
  }
  return { sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
}

// ---------------------------------------------------------------------------
// 動かす

/** 記録と照らし合わせで同じにする環境変数。色を消し、時間帯と Python の文字コードを決める */
export function caseEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  // ランナーの内部の変数（作業役を見分ける OKLOOM_ の変数など）は記録する入力に見せない（decisions.md「#337」）
  const { NODE_TEST_CONTEXT: _, FORCE_COLOR: __, ...env } = withoutRunnerEnv(base);
  return {
    ...env,
    NO_COLOR: "1",
    TZ: "UTC",
    PYTHONUTF8: "1",
    PYTHONIOENCODING: "utf-8",
    PYTHONDONTWRITEBYTECODE: "1",
  };
}

/** 動かしたコマンドの終わり。上限で止めた・起動できなかったときの code は null */
type Ended = BoundedEnd & { readonly out: Buffer; readonly err: Buffer };

/** コマンドの終わらせ方の上限。渡さなければ bounded-child.ts の既定の値（テストが短い値を渡す） */
type CaseLimits = Pick<Bounds, "drainMs">;

/** コマンドを shell で起動する。done は、終わるか、上限か stop で子孫ごと止めた後に返る */
async function spawnShell(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number | null,
  limits: CaseLimits = {},
): Promise<{ readonly done: Promise<Ended>; readonly stop: () => void }> {
  const guard = await guardCommand(cwd);
  const child = guard.spawnShell(command, {
    cwd,
    // クラウドの認証情報を渡さない（本番に触れる操作の守り。M7 #233）
    // 依存を取らないので、読み取り専用のトークンも渡さない（出力は記録としてコミットされる。#418）。LLM の応答は毎回
    // 変わり、記録にならないので、テスト用の鍵も渡さない（#460）
    env: withoutCloudCredentials(env, { readTokens: false, testKeys: false }),
  });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  const stopper = new AbortController();
  const done = boundChild(child, {
    timeoutMs,
    ...limits,
    ...guard.bounds,
    signal: stopper.signal,
    onStdout: (chunk) => out.push(chunk),
    onStderr: (chunk) => err.push(chunk),
  }).then((end) => {
    guard.release();
    const note = boundNote(end);
    if (note !== null && (end.overflowed || end.lost)) err.push(Buffer.from(`\n(${note})\n`));
    return { ...end, out: Buffer.concat(out), err: Buffer.concat(err) };
  });
  return { done, stop: () => stopper.abort() };
}

function decode(bytes: Buffer): string {
  const decoder = createOutputDecoder(systemFallbackEncoding());
  return decoder.write(bytes) + decoder.end();
}

/** 作ったファイルを消したあと、空になったディレクトリ（前からあったものを除く）を消す */
function removeCreated(
  projectAbs: string,
  created: readonly string[],
  keptDirs: ReadonlySet<string>,
): void {
  for (const path of created) {
    removeInside(projectAbs, path);
    let dir = dirname(path);
    while (dir !== "." && dir !== "" && !keptDirs.has(dir)) {
      try {
        if (readdirSync(join(projectAbs, dir)).length > 0) break;
        rmSync(join(projectAbs, dir), { recursive: true, force: true });
      } catch {
        break;
      }
      dir = dirname(dir);
    }
  }
}

function dirsOf(paths: Iterable<string>): Set<string> {
  const dirs = new Set<string>();
  for (const path of paths) {
    for (let dir = dirname(path); dir !== "." && dir !== ""; dir = dirname(dir)) dirs.add(dir);
  }
  return dirs;
}

/** CLI の入力を 1 つ動かす。作ったファイルは読んでから消す（前からあって変わったファイルは記録するが戻さない） */
export async function runCliCase(
  target: CliTarget,
  input: CliInput,
  projectAbs: string,
  timeoutMs: number,
  rules: readonly NormalizeRule[],
  env: NodeJS.ProcessEnv = caseEnv(),
  limits: CaseLimits = {},
): Promise<CliOutput> {
  const before = snapshot(projectAbs);
  const command = [target.command, ...input.args.map(quoteArg)].join(" ");
  const { done } = await spawnShell(command, projectAbs, env, timeoutMs, limits);
  const exit = await done;
  // 出力の量の上限で止めたものと、終わった後も出力の口を持つものが残ったものも、出力が途中で切れているかもしれないので、
  // 時間切れと同じく記録しない
  const timedOut = exit.timedOut || exit.overflowed || exit.held || exit.lost;
  const after = snapshot(projectAbs);
  const context = { projectAbs, port: null, rules };
  const files: Record<string, Content> = {};
  const created: string[] = [];
  for (const [path, state] of [...after].sort((a, b) => a[0].localeCompare(b[0]))) {
    const old = before.get(path);
    if (old === state) continue;
    if (old === undefined) created.push(path);
    try {
      files[path] = contentOf(readFileSync(join(projectAbs, path)), context);
    } catch {
      // 消えた
    }
  }
  removeCreated(projectAbs, created, dirsOf(before.keys()));
  return {
    kind: "cli",
    exitCode: timedOut ? null : exit.exitCode,
    timedOut,
    stdout: normalizeText(decode(exit.out), context),
    stderr: normalizeText(decode(exit.err), context),
    files,
  };
}

/** 空いているポート */
export function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

function httpRequest(
  port: number,
  req: WebRequest,
  timeoutMs: number,
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}> {
  return new Promise((resolveRequest, reject) => {
    const body = req.body === undefined ? undefined : Buffer.from(req.body, "utf8");
    const r = request(
      {
        host: "localhost",
        port,
        method: req.method,
        path: req.path,
        headers: {
          ...(req.headers ?? {}),
          ...(body === undefined ? {} : { "content-length": String(body.length) }),
          connection: "close",
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolveRequest({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
        res.on("error", reject);
      },
    );
    r.on("timeout", () => r.destroy(new Error(`${timeoutMs} ミリ秒で応答がない`)));
    r.on("error", reject);
    r.end(body);
  });
}

function header(value: string | string[] | undefined): string | null {
  if (value === undefined) return null;
  return Array.isArray(value) ? value.join(", ") : value;
}

/** 動いているサーバー。stop で子孫ごと止める */
export type Server = { readonly port: number; readonly stop: () => Promise<void> };

/** Web のサーバーを起動する回数の上限（選んだポートを取られたときだけ選び直す。#326） */
export const SERVER_START_ATTEMPTS = 3;

/** サーバーの出力のうち、listen するポートがもう使われていたことを示すもの（Node・Python・Go など） */
const ADDRESS_IN_USE = /EADDRINUSE|address already in use/i;

/**
 * Web のサーバーを空いているポートで起動し、`/` が何か応答するまで待つ。
 * ポートを選んでから listen するまでにほかのプロセスに取られ、サーバーが応答する前に終わって出力が
 * それを示せば、ポートを選び直して起動し直す（合わせて {@link SERVER_START_ATTEMPTS} 回まで）。
 * `pickPort` はテストでポートの選び方を差し替える口
 */
export async function startServer(
  target: WebTarget,
  projectAbs: string,
  env: NodeJS.ProcessEnv = caseEnv(),
  pickPort: () => Promise<number> = freePort,
): Promise<Result<Server>> {
  let taken: { port: number; tail: string } | null = null;
  for (let attempt = 1; attempt <= SERVER_START_ATTEMPTS; attempt++) {
    const started = await startServerOnce(target, projectAbs, env, await pickPort());
    if (started.kind === "ok") return { ok: true, value: started.server };
    if (started.kind === "failed") return { ok: false, reason: started.reason };
    taken = { port: started.port, tail: started.tail };
  }
  const last = taken as { port: number; tail: string };
  return {
    ok: false,
    reason:
      `サーバー（${target.start}）が ${target.portEnv}=${last.port} で listen できなかった` +
      `（ほかのプロセスにポートを取られた・EADDRINUSE）。${SERVER_START_ATTEMPTS} 回ポートを選び直しても取られた:\n${last.tail}`,
  };
}

type StartOnce =
  | { readonly kind: "ok"; readonly server: Server }
  | { readonly kind: "port_taken"; readonly port: number; readonly tail: string }
  | { readonly kind: "failed"; readonly reason: string };

async function startServerOnce(
  target: WebTarget,
  projectAbs: string,
  env: NodeJS.ProcessEnv,
  port: number,
): Promise<StartOnce> {
  const shell = await spawnShell(
    target.start,
    projectAbs,
    { ...env, [target.portEnv]: String(port) },
    null,
  );
  const { done } = shell;
  let exited: Ended | null = null;
  void done.then((e) => {
    exited = e;
  });
  const stop = async (): Promise<void> => {
    if (exited !== null) return;
    shell.stop();
    await done;
  };
  const deadline = Date.now() + SERVER_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (exited !== null) {
      const e = exited as Ended;
      const tail = redactBeforeCut(decode(Buffer.concat([e.out, e.err]))).slice(-2000);
      if (ADDRESS_IN_USE.test(tail)) return { kind: "port_taken", port, tail };
      return {
        kind: "failed",
        reason: `サーバー（${target.start}）が応答する前に終わった（終了コード ${e.exitCode}）:\n${tail}`,
      };
    }
    try {
      await httpRequest(port, { method: "GET", path: "/" }, 2_000);
      return { kind: "ok", server: { port, stop } };
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  await stop();
  return {
    kind: "failed",
    reason: `サーバー（${target.start}）が ${SERVER_START_TIMEOUT_MS / 1000} 秒のうちに ${target.portEnv}=${port} で応答しない`,
  };
}

/** Web の入力を 1 つ動かす（リクエストを順に送る。リダイレクトはたどらない） */
export async function runWebCase(
  server: Server,
  input: WebInput,
  projectAbs: string,
  timeoutMs: number,
  rules: readonly NormalizeRule[],
): Promise<WebOutput> {
  const context = { projectAbs, port: server.port, rules };
  const responses: WebResponse[] = [];
  for (const req of input.requests) {
    try {
      const res = await httpRequest(server.port, req, timeoutMs);
      const location = header(res.headers.location);
      responses.push({
        status: res.status,
        contentType: header(res.headers["content-type"]),
        location: location === null ? null : normalizeText(location, context).trimEnd(),
        body: contentOf(res.body, context),
        error: null,
      });
    } catch (error) {
      responses.push({
        status: null,
        contentType: null,
        location: null,
        body: { text: "" },
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { kind: "web", responses };
}

/** 入力をまとめて 1 巡動かす。Web はサーバーを 1 回起動し、入力を順に送る */
export async function runCases(
  target: Target,
  cases: readonly Case[],
  projectAbs: string,
  timeoutMs: number,
  rules: readonly NormalizeRule[],
  env: NodeJS.ProcessEnv = caseEnv(),
): Promise<Result<Map<string, CaseOutput>>> {
  const outputs = new Map<string, CaseOutput>();
  if (target.kind === "cli") {
    for (const c of cases) {
      if (c.input.kind !== "cli") return { ok: false, reason: `${c.id}: CLI の入力ではありません` };
      outputs.set(c.id, await runCliCase(target, c.input, projectAbs, timeoutMs, rules, env));
    }
    return { ok: true, value: outputs };
  }
  const server = await startServer(target, projectAbs, env);
  if (!server.ok) return server;
  try {
    for (const c of cases) {
      if (c.input.kind !== "web") return { ok: false, reason: `${c.id}: Web の入力ではありません` };
      outputs.set(c.id, await runWebCase(server.value, c.input, projectAbs, timeoutMs, rules));
    }
  } finally {
    await server.value.stop();
  }
  return { ok: true, value: outputs };
}

// ---------------------------------------------------------------------------
// 記録と照らし合わせ

export type RecordOptions = {
  readonly runs: number;
  readonly timeoutMs: number;
  readonly rules: readonly NormalizeRule[];
  readonly progress: (text: string) => void;
  readonly env?: NodeJS.ProcessEnv;
};

/**
 * 記録する。まず決まっている入力を 1 回動かして入力を足し（expandCases）、それから全部の入力を runs 回動かす。
 * 回によって結果が違うもの（正規化で消せない差がある）と、時間切れ・応答がないものは外す。
 */
export async function recordCases(
  target: Target,
  initial: readonly Case[],
  projectAbs: string,
  options: RecordOptions,
): Promise<Result<{ cases: Case[]; excluded: { case: Case; reason: string }[] }>> {
  options.progress("  入力を足すために 1 回動かす …");
  const first = await runCases(
    target,
    initial,
    projectAbs,
    options.timeoutMs,
    options.rules,
    options.env,
  );
  if (!first.ok) return first;
  options.progress(" 済み\n");
  const all = [...initial, ...expandCases(initial, first.value)];
  const rounds: Map<string, CaseOutput>[] = [];
  for (let round = 1; round <= options.runs; round++) {
    options.progress(`  ${all.length} 件の入力を動かす（${round}/${options.runs} 回目） …`);
    const outputs = await runCases(
      target,
      all,
      projectAbs,
      options.timeoutMs,
      options.rules,
      options.env,
    );
    if (!outputs.ok) return outputs;
    rounds.push(outputs.value);
    options.progress(" 済み\n");
  }
  const cases: Case[] = [];
  const excluded: { case: Case; reason: string }[] = [];
  for (const c of all) {
    const stable = stableOutput(rounds, c.id, options.timeoutMs);
    if (stable.ok) cases.push({ ...c, expected: stable.value });
    else excluded.push({ case: { ...c, expected: null }, reason: stable.reason });
  }
  return { ok: true, value: { cases, excluded } };
}

/** 回ごとの結果から、記録してよい出力を選ぶ。動かせない・時間切れ・応答がない・回によって違うなら理由を返す */
function stableOutput(
  rounds: readonly Map<string, CaseOutput>[],
  id: string,
  timeoutMs: number,
): Result<CaseOutput> {
  const outputs = rounds.map((r) => r.get(id)).filter((o) => o !== undefined);
  const [output] = outputs;
  const kinds = new Set(outputs.map((o) => JSON.stringify(o)));
  if (output === undefined || outputs.length < rounds.length) {
    return { ok: false, reason: "動かせなかった" };
  }
  if (output.kind === "cli" && output.timedOut) {
    return {
      ok: false,
      reason: `${timeoutMs / 1000} 秒で終わらない（時間切れ）か、出力を最後まで読めない`,
    };
  }
  if (output.kind === "web" && output.responses.some((r) => r.error !== null)) {
    return {
      ok: false,
      reason: `応答がない（${output.responses.find((r) => r.error !== null)?.error}）`,
    };
  }
  if (kinds.size > 1) {
    return {
      ok: false,
      reason: `${outputs.length} 回動かして結果が ${kinds.size} 通りある（${firstDifference(outputs)}）。正規化で消せない差（時刻・乱数など）なら、normalize に規則を足して記録し直す`,
    };
  }
  return { ok: true, value: output };
}

export type RerecordOptions = {
  /** 記録し直すコミット（記録の commit に書く） */
  readonly commit: string;
  readonly now?: Date;
  /** 入力を動かす環境。差分テスト（okloom baseline）が動く検証ゲートの環境を渡す */
  readonly env: NodeJS.ProcessEnv;
  /** 入力を動かす口。サンドボックスの中で動かすときに差し替える（baseline-rounds.ts） */
  readonly rounds?: (request: RoundsRequest) => Promise<RoundsResult>;
};

/** 同じ入力を runs 回動かす依頼 */
export type RoundsRequest = {
  readonly target: Target;
  readonly cases: readonly Case[];
  readonly projectAbs: string;
  readonly timeoutMs: number;
  readonly rules: readonly NormalizeRule[];
  readonly runs: number;
  readonly env: NodeJS.ProcessEnv;
};
export type RoundsResult = Result<Map<string, CaseOutput>[]>;

/** 同じ入力を runs 回動かし、回ごとの出力を返す。動かせない回があれば、その理由 */
export async function runRounds(request: RoundsRequest): Promise<RoundsResult> {
  const { target, cases, projectAbs, timeoutMs, rules, runs, env } = request;
  const rounds: Map<string, CaseOutput>[] = [];
  for (let round = 1; round <= runs; round++) {
    const outputs = await runCases(target, cases, projectAbs, timeoutMs, rules, env);
    if (!outputs.ok) return outputs;
    rounds.push(outputs.value);
  }
  return { ok: true, value: rounds };
}

/**
 * 記録と違った入力（ids）だけを、いまのコードで記録の回数（runs）だけ動かして記録し直す（M3 #103）。
 * ほかの入力・外した入力・正規化の規則・対象はそのまま残す。記録にない入力・まだ記録していない入力を
 * 指したとき、回によって結果が違う・時間切れ・応答がない入力があるときは、記録し直さずに理由を返す。
 */
export async function rerecordCases(
  file: BaselineFile,
  ids: readonly string[],
  projectAbs: string,
  options: RerecordOptions,
): Promise<Result<BaselineFile>> {
  const targets: Case[] = [];
  for (const id of new Set(ids)) {
    const c = file.cases.find((item) => item.id === id);
    if (c === undefined) return { ok: false, reason: `${id}: 記録にない入力です` };
    if (c.expected === null) return { ok: false, reason: `${id}: まだ記録していない入力です` };
    targets.push(c);
  }
  if (targets.length === 0) return { ok: false, reason: "記録し直す入力がありません" };
  const timeoutMs = file.timeoutSeconds * 1000;
  const ran = await (options.rounds ?? runRounds)({
    target: file.target,
    cases: targets,
    projectAbs,
    timeoutMs,
    rules: file.normalize,
    runs: file.runs,
    env: caseEnv(options.env),
  });
  if (!ran.ok) return ran;
  const rounds = ran.value;
  const updated = new Map<string, CaseOutput>();
  for (const c of targets) {
    const stable = stableOutput(rounds, c.id, timeoutMs);
    if (!stable.ok) return { ok: false, reason: `${c.id}: ${stable.reason}` };
    updated.set(c.id, stable.value);
  }
  return {
    ok: true,
    value: {
      ...file,
      recordedAt: (options.now ?? new Date()).toISOString(),
      commit: options.commit,
      cases: file.cases.map((c) => {
        const expected = updated.get(c.id);
        return expected === undefined ? c : { ...c, expected };
      }),
    },
  };
}

function firstDifference(outputs: readonly CaseOutput[]): string {
  const [a] = outputs;
  const b = outputs.find((o) => JSON.stringify(o) !== JSON.stringify(a));
  if (a === undefined || b === undefined) return "";
  return diffOutputs(a, b)[0]?.split("\n")[0] ?? "";
}

function contentText(content: Content): string {
  return "text" in content
    ? content.text
    : `（バイナリ ${content.size} バイト sha256:${content.sha256}）`;
}

/** 行ごとに比べて、前後の同じ行を除いた違うところを示す（それぞれ 5 行まで） */
export function diffText(label: string, expected: string, actual: string): string | null {
  if (expected === actual) return null;
  const e = expected.split("\n");
  const a = actual.split("\n");
  let at = 0;
  while (at < e.length && at < a.length && e[at] === a[at]) at++;
  let tail = 0;
  while (
    tail < e.length - at &&
    tail < a.length - at &&
    e[e.length - 1 - tail] === a[a.length - 1 - tail]
  ) {
    tail++;
  }
  const lines = [`${label}: ${at + 1} 行目から違う`];
  const show = (sign: string, rest: readonly string[], who: string): void => {
    for (const line of rest.slice(0, 5)) lines.push(`  ${sign} ${line}`);
    if (rest.length > 5) lines.push(`  ${sign} …（${who}はあと ${rest.length - 5} 行）`);
  };
  show("-", e.slice(at, e.length - tail), "記録");
  show("+", a.slice(at, a.length - tail), "いま");
  return lines.join("\n");
}

function diffValue(label: string, expected: unknown, actual: unknown): string | null {
  return JSON.stringify(expected) === JSON.stringify(actual)
    ? null
    : `${label}: ${JSON.stringify(expected)} → ${JSON.stringify(actual)}`;
}

/** 記録（expected）といま（actual）の違い。同じなら空 */
export function diffOutputs(expected: CaseOutput, actual: CaseOutput): string[] {
  const diffs: (string | null)[] = [];
  if (expected.kind === "cli" && actual.kind === "cli") {
    diffs.push(diffValue("終了コード", expected.exitCode, actual.exitCode));
    diffs.push(diffValue("時間切れ", expected.timedOut, actual.timedOut));
    diffs.push(diffText("標準出力", expected.stdout, actual.stdout));
    diffs.push(diffText("標準エラー", expected.stderr, actual.stderr));
    const paths = [
      ...new Set([...Object.keys(expected.files), ...Object.keys(actual.files)]),
    ].sort();
    for (const path of paths) {
      const e = expected.files[path];
      const a = actual.files[path];
      if (e === undefined) diffs.push(`ファイル ${path}: 記録にはないファイルを作った`);
      else if (a === undefined) diffs.push(`ファイル ${path}: 記録では作ったが、いまは作らない`);
      else diffs.push(diffText(`ファイル ${path}`, contentText(e), contentText(a)));
    }
  } else if (expected.kind === "web" && actual.kind === "web") {
    const count = Math.max(expected.responses.length, actual.responses.length);
    for (let i = 0; i < count; i++) {
      const e = expected.responses[i];
      const a = actual.responses[i];
      const label = `${i + 1} 番目の応答`;
      if (e === undefined || a === undefined) {
        diffs.push(`${label}: 記録と数が違う`);
        continue;
      }
      diffs.push(diffValue(`${label}の error`, e.error, a.error));
      diffs.push(diffValue(`${label}の状態`, e.status, a.status));
      diffs.push(diffValue(`${label}の content-type`, e.contentType, a.contentType));
      diffs.push(diffValue(`${label}の location`, e.location, a.location));
      diffs.push(diffText(`${label}の本文`, contentText(e.body), contentText(a.body)));
    }
  } else {
    diffs.push("記録と種類（cli・web）が違う");
  }
  return diffs.filter((d): d is string => d !== null);
}

export type Verification = {
  readonly id: string;
  readonly reason: string;
  readonly ok: boolean;
  /** same：記録と同じ、changed：動かせたが記録と違う、unrecorded：記録がない、not_run：動かせなかった */
  readonly status: BaselineCaseStatus;
  readonly diffs: readonly string[];
};

/** 記録した入力をいまのコードで 1 回ずつ動かし、記録と比べる */
export async function verifyBaseline(
  file: BaselineFile,
  projectAbs: string,
  options: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<Result<Verification[]>> {
  const timeoutMs = options.timeoutMs ?? file.timeoutSeconds * 1000;
  const outputs = await runCases(
    file.target,
    file.cases,
    projectAbs,
    timeoutMs,
    file.normalize,
    options.env,
  );
  if (!outputs.ok) return outputs;
  return {
    ok: true,
    value: file.cases.map((c) => {
      const actual = outputs.value.get(c.id);
      if (c.expected === null) {
        const diffs = ["記録がない（okloom init --baseline --run で記録する）"];
        return { id: c.id, reason: c.reason, ok: false, status: "unrecorded", diffs };
      }
      if (actual === undefined) {
        return {
          id: c.id,
          reason: c.reason,
          ok: false,
          status: "not_run",
          diffs: ["動かせなかった"],
        };
      }
      const diffs = diffOutputs(c.expected, actual);
      const status = diffs.length === 0 ? "same" : "changed";
      return { id: c.id, reason: c.reason, ok: diffs.length === 0, status, diffs };
    }),
  };
}

// ---------------------------------------------------------------------------
// ファイル

export function baselineFilePath(projectAbs: string): string {
  return join(projectAbs, BASELINE_FILE);
}

export function existsBaseline(projectAbs: string): boolean {
  return existsSync(baselineFilePath(projectAbs));
}

export function writeBaselineFile(projectAbs: string, file: BaselineFile): void {
  writeJsonInside(projectAbs, BASELINE_FILE, file);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function caseProblem(value: unknown, kind: Target["kind"]): string | null {
  if (!isObject(value)) return "オブジェクトではありません";
  if (typeof value.id !== "string" || value.id === "") return "id（文字列）がありません";
  if (!CASE_SOURCES.includes(value.source as CaseSource)) {
    return `source: ${CASE_SOURCES.join("・")} のどれでもありません`;
  }
  if (typeof value.reason !== "string" || value.reason === "")
    return "reason（なぜこの入力か）がありません";
  if (!Array.isArray(value.evidence)) return "evidence: 配列ではありません";
  const input = value.input;
  if (!isObject(input) || input.kind !== kind) return `input.kind: ${kind} ではありません`;
  if (kind === "cli") {
    if (!Array.isArray(input.args) || !input.args.every((a) => typeof a === "string")) {
      return "input.args: 文字列の配列ではありません";
    }
  } else if (
    !Array.isArray(input.requests) ||
    input.requests.length === 0 ||
    !input.requests.every(
      (r) =>
        isObject(r) &&
        typeof r.method === "string" &&
        typeof r.path === "string" &&
        r.path.startsWith("/") &&
        (r.body === undefined || typeof r.body === "string") &&
        (r.headers === undefined ||
          (isObject(r.headers) && Object.values(r.headers).every((h) => typeof h === "string"))),
    )
  ) {
    return "input.requests: method と path（/ で始まる）のあるリクエストの配列ではありません";
  }
  if (value.expected !== null && (!isObject(value.expected) || value.expected.kind !== kind)) {
    return `expected: null か kind が ${kind} の結果ではありません`;
  }
  return null;
}

/** JSON として読んだ値を、`.okloom/baseline.json` の形として確かめる */
export function parseBaselineFile(value: unknown): Result<BaselineFile> {
  const fail = (reason: string): Result<BaselineFile> => ({ ok: false, reason });
  if (!isObject(value)) return fail("(全体): オブジェクトではありません");
  if (value.version !== BASELINE_FILE_VERSION) {
    return fail(
      `version: ${BASELINE_FILE_VERSION} ではありません（${JSON.stringify(value.version)}）`,
    );
  }
  for (const key of ["recordedAt", "commit"]) {
    if (typeof value[key] !== "string") return fail(`${key}: 文字列ではありません`);
  }
  if (
    !Number.isInteger(value.runs) ||
    !Number.isInteger(value.timeoutSeconds) ||
    (value.timeoutSeconds as number) < 1
  ) {
    return fail("runs・timeoutSeconds: 整数ではありません");
  }
  const target = value.target;
  if (!isObject(target)) return fail("target: オブジェクトではありません");
  if (target.kind === "cli") {
    if (typeof target.command !== "string" || target.command === "")
      return fail("target.command: 文字列ではありません");
  } else if (target.kind === "web") {
    if (typeof target.start !== "string" || target.start === "")
      return fail("target.start: 文字列ではありません");
    if (typeof target.portEnv !== "string" || !/^[A-Za-z_]\w*$/.test(target.portEnv)) {
      return fail("target.portEnv: 環境変数の名前ではありません");
    }
  } else {
    return fail("target.kind: cli か web ではありません");
  }
  if (!Array.isArray(target.evidence)) return fail("target.evidence: 配列ではありません");
  if (!Array.isArray(value.normalize)) return fail("normalize: 配列ではありません");
  for (const [i, rule] of value.normalize.entries()) {
    if (
      !isObject(rule) ||
      typeof rule.pattern !== "string" ||
      typeof rule.replacement !== "string"
    ) {
      return fail(`normalize[${i}]: pattern と replacement（文字列）がありません`);
    }
    if (
      rule.flags !== undefined &&
      (typeof rule.flags !== "string" || !/^[gimsuy]*$/.test(rule.flags))
    ) {
      return fail(`normalize[${i}].flags: 正規表現のフラグではありません`);
    }
    try {
      new RegExp(rule.pattern, rule.flags as string | undefined);
    } catch (error) {
      return fail(
        `normalize[${i}].pattern: 正規表現として読めません（${error instanceof Error ? error.message : String(error)}）`,
      );
    }
  }
  if (!Array.isArray(value.cases)) return fail("cases: 配列ではありません");
  if (!Array.isArray(value.excluded)) return fail("excluded: 配列ではありません");
  const ids = new Set<string>();
  const all = [
    ...value.cases.map((c, i) => [`cases[${i}]`, c] as const),
    ...value.excluded.map((e, i) => [`excluded[${i}].case`, isObject(e) ? e.case : e] as const),
  ];
  for (const [at, c] of all) {
    const problem = caseProblem(c, target.kind);
    if (problem !== null) return fail(`${at}: ${problem}`);
    const id = (c as Case).id;
    if (ids.has(id)) return fail(`${at}.id: ${id} が重なっています`);
    ids.add(id);
  }
  for (const [i, e] of value.excluded.entries()) {
    if (!isObject(e) || typeof e.reason !== "string")
      return fail(`excluded[${i}].reason: 文字列ではありません`);
  }
  return { ok: true, value: value as BaselineFile };
}

/** プロジェクトのディレクトリの記録を読む */
export function readBaselineFile(projectAbs: string): Result<BaselineFile> {
  const path = baselineFilePath(projectAbs);
  if (!existsSync(path)) {
    return {
      ok: false,
      reason: `${BASELINE_FILE} がありません（okloom init --baseline --run で記録する）`,
    };
  }
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return {
      ok: false,
      reason: `${BASELINE_FILE} を JSON として読めません: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const parsed = parseBaselineFile(json);
  return parsed.ok
    ? parsed
    : { ok: false, reason: `${BASELINE_FILE} の形が違います: ${parsed.reason}` };
}

// ---------------------------------------------------------------------------
// okloom baseline

export const BASELINE_HELP = `使い方: okloom baseline [オプション]

プロジェクトの ${BASELINE_FILE}（okloom init --baseline --run で記録した、現在の動作）の入力を
いまのコードで 1 回ずつ動かし、記録と比べる（差分テスト）。CLI は終了コード・標準出力・標準エラー・
作ったファイル、Web はサーバーを空いているポートで起動して、HTTP の応答（状態・content-type・location・本文）を
比べる。時刻・乱数・改行コード・行末の空白・動かした場所のパスなど、関係のない差は正規化してから比べる。
動かすときに作ったファイルは消す。プロジェクトの check のコマンドに入れて使う。

${BASELINE_FILE} は保護されたパス（.okloom/）にあるので、作業役は書き換えられない。okloom run では、
記録と違う入力を評価役が Issue と照らして判定し、すべて Issue が求める違いなら、Okloom が違った入力だけを
記録し直してコミットする。手で振る舞いを変えたときは、okloom init --baseline --run で記録し直し、
差分を確かめてからコミットする。

終了コード: 0 = すべて記録と同じ、1 = 違う入力がある・記録を読めない・動かせない

オプション:
  --project <dir>  プロジェクトのディレクトリ（既定は今のディレクトリ）
  --timeout <秒>   1 つの入力の時間の上限（既定は記録に書いてある値）
  --json           結果を JSON で出す
  -h, --help       この説明を表示する
`;

/** `okloom baseline` の本体 */
export async function baselineCommand(
  args: readonly string[],
  output: Output,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  let values: { project?: string; timeout?: string; json?: boolean; help?: boolean };
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        project: { type: "string" },
        timeout: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    output.stderr(
      `okloom baseline: ${error instanceof Error ? error.message : String(error)}\n\n${BASELINE_HELP}`,
    );
    return 1;
  }
  if (values.help === true) {
    output.stdout(BASELINE_HELP);
    return 0;
  }
  if (values.timeout !== undefined && !/^[1-9]\d*$/.test(values.timeout)) {
    output.stderr("okloom baseline: --timeout は 1 以上の整数にしてください\n");
    return 1;
  }
  const projectAbs = realRoot(resolve(values.project ?? "."));
  const file = readBaselineFile(projectAbs);
  if (!file.ok) {
    output.stderr(`okloom baseline: ${file.reason}\n`);
    return 1;
  }
  const result = await verifyBaseline(file.value, projectAbs, {
    ...(values.timeout === undefined ? {} : { timeoutMs: Number(values.timeout) * 1000 }),
  });
  if (!result.ok) {
    output.stderr(`okloom baseline: ${result.reason}\n`);
    return 1;
  }
  const failed = result.value.filter((v) => !v.ok);
  // 検証ゲートと Stop hook が、記録との違いだけで落ちたかを見分けるための報告（M3 #103）
  const reportPath = env[BASELINE_REPORT_ENV];
  if (reportPath !== undefined && reportPath !== "") {
    const report = { version: 1, ok: failed.length === 0, cases: result.value };
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  }
  if (values.json === true) {
    output.stdout(`${JSON.stringify({ ok: failed.length === 0, cases: result.value }, null, 2)}\n`);
  } else {
    const lines: string[] = [];
    for (const v of result.value) {
      lines.push(`${v.ok ? "同じ" : "違う"}  ${v.id}`);
      if (!v.ok) {
        lines.push(`      入力の理由: ${v.reason}`);
        for (const diff of v.diffs) lines.push(...diff.split("\n").map((l) => `      ${l}`));
      }
    }
    lines.push(
      failed.length === 0
        ? `${result.value.length} 件の入力が、すべて記録（${BASELINE_FILE}）と同じです。`
        : `${result.value.length} 件のうち ${failed.length} 件が記録（${BASELINE_FILE}）と違います。意図した変更なら、okloom init --baseline --run で記録し直してください。`,
    );
    output.stdout(`${lines.join("\n")}\n`);
  }
  return failed.length === 0 ? 0 : 1;
}
