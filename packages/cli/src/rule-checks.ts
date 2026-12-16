/**
 * ルールから作った自作のチェック（`.okloom/rule-checks.json`）の形と、それを動かす `okloom rules check`
 * （docs/decisions.md「M4 #122」）。
 *
 * 1 つのチェックは、対象のファイル（glob）の中身を正規表現で調べる。`forbid` は当たれば違反（当たった行ごと）、
 * `require` は当たらなければ違反（ファイルごと）。中身の改行は LF にそろえ、正規表現は JavaScript の書き方で
 * `m` を付けて使う（`^`・`$` は行の頭と終わり）。
 *
 * ファイルは `okloom rules --run` が書き、人が PR で承認してから、設定の check の `okloom rules check` で効く。
 * 例（通る例・落ちる例）を確かめる処理も、ここのファイルを調べる処理をそのまま使う。
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { Output } from "./cli.ts";
import {
  CONFIG_FILE,
  choosePackVersion,
  listSubdirs,
  PACK_FILE,
  packDirInRepo,
  packVersionDirInRepo,
  parsePackEntry,
} from "./config.ts";

export const RULE_CHECKS_FILE = ".okloom/rule-checks.json";
export const RULE_CHECKS_VERSION = 1;
/** 設定の check に入れるコマンド */
export const RULES_CHECK_COMMAND = "okloom rules check";
/** 組織パックの中の自作のチェック（docs/decisions.md「M7 #236」）。プロジェクトのものと合わせて動かす */
export const PACK_RULE_CHECKS_FILE = "rule-checks.json";
/** 調べないファイルの大きさ（バイト）。これより大きいファイルは飛ばす */
const MAX_FILE_BYTES = 1_000_000;
/** 1 つのチェックで示す違反の数の上限 */
const MAX_VIOLATIONS_SHOWN = 20;

/** 自作のチェック 1 つ（ルール 1 つから作る） */
export type PatternCheck = {
  /** 元のルールの ID（`R1` など） */
  readonly id: string;
  /** 元のルールの文 */
  readonly rule: string;
  /** 対象のファイルの glob（プロジェクトのディレクトリから、`/` 区切り） */
  readonly files: readonly string[];
  /** 対象から外すファイルの glob */
  readonly exclude: readonly string[];
  /** 当たれば違反になる正規表現。`require` とどちらか一方 */
  readonly forbid: string | null;
  /** 当たらなければ違反になる正規表現 */
  readonly require: string | null;
  /** 違反のときに示す説明 */
  readonly message: string;
};

export type RuleChecksFile = {
  readonly version: typeof RULE_CHECKS_VERSION;
  /** 元のルールのファイル（プロジェクトのディレクトリから） */
  readonly source: string;
  readonly checks: readonly PatternCheck[];
};

export type Violation = {
  readonly id: string;
  readonly path: string;
  /** 当たった行（1 始まり）。`require` の違反は null */
  readonly line: number | null;
  readonly message: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

/**
 * glob を正規表現にする。`**` は 0 個以上のディレクトリ（`**\/` の形）か、何でも、`*` と `?` は `/` を
 * 含まない文字。`/` を含まない glob は、どのディレクトリのファイル名にも当てる（`*.ts` は `src/a.ts` にも当たる）。
 * 大文字小文字は区別する
 */
export function globToRegExp(glob: string): RegExp {
  const pattern = glob.includes("/") ? glob.replace(/^\.\//, "") : `**/${glob}`;
  let source = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i] ?? "";
    if (c === "*" && pattern[i + 1] === "*") {
      if (pattern[i + 2] === "/") {
        source += "(?:.*/)?";
        i += 2;
      } else {
        source += ".*";
        i += 1;
      }
    } else if (c === "*") {
      source += "[^/]*";
    } else if (c === "?") {
      source += "[^/]";
    } else {
      source += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${source}$`);
}

/** glob の形の誤り。なければ null */
export function globProblem(glob: string): string | null {
  if (glob.trim() === "") return "空の glob です";
  if (glob.startsWith("/") || /^[A-Za-z]:/.test(glob)) return `絶対パスです: ${glob}`;
  if (glob.split("/").includes("..")) return `.. を含みます: ${glob}`;
  if (glob.includes("\\")) return `区切りは / にしてください: ${glob}`;
  return null;
}

/** 正規表現の誤り。なければ null */
export function regExpProblem(source: string): string | null {
  if (source === "") return "空の正規表現です";
  try {
    new RegExp(source, "m");
    return null;
  } catch (error) {
    return `正規表現として読めません: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** チェックの対象のファイルか */
export function isTarget(check: PatternCheck, path: string): boolean {
  const normalized = path.replaceAll("\\", "/").replace(/^\.\//, "");
  const hit = (globs: readonly string[]) => globs.some((g) => globToRegExp(g).test(normalized));
  return hit(check.files) && !hit(check.exclude);
}

/** 1 つのファイルの中身を調べる（対象かどうかは呼ぶ側が決める） */
export function checkContent(check: PatternCheck, path: string, content: string): Violation[] {
  const text = content.replaceAll("\r\n", "\n");
  if (check.forbid !== null) {
    const violations: Violation[] = [];
    for (const match of text.matchAll(new RegExp(check.forbid, "gm"))) {
      const line = text.slice(0, match.index).split("\n").length;
      if (violations.some((v) => v.line === line)) continue;
      violations.push({ id: check.id, path, line, message: check.message });
      if (match[0] === "") break;
    }
    return violations;
  }
  if (check.require !== null && !new RegExp(check.require, "m").test(text)) {
    return [{ id: check.id, path, line: null, message: check.message }];
  }
  return [];
}

/** チェックの形の誤り（at は誤りの場所の説明） */
export function patternCheckProblems(value: unknown, at: string): string[] {
  if (!isRecord(value)) return [`${at}: オブジェクトにしてください`];
  const problems: string[] = [];
  const known = ["id", "rule", "files", "exclude", "forbid", "require", "message"];
  for (const key of Object.keys(value)) {
    if (!known.includes(key)) problems.push(`${at}: 知らない項目 ${key} があります`);
  }
  if (typeof value.id !== "string" || !/^R\d+$/.test(value.id)) {
    problems.push(`${at}.id: R と数字にしてください`);
  }
  if (typeof value.rule !== "string" || value.rule.trim() === "") {
    problems.push(`${at}.rule: 空でない文字列にしてください`);
  }
  for (const key of ["files", "exclude"] as const) {
    const globs = value[key];
    if (!isStringArray(globs)) {
      problems.push(`${at}.${key}: 文字列の配列にしてください`);
      continue;
    }
    if (key === "files" && globs.length === 0) problems.push(`${at}.files: 1 つ以上にしてください`);
    for (const glob of globs) {
      const problem = globProblem(glob);
      if (problem !== null) problems.push(`${at}.${key}: ${problem}`);
    }
  }
  const forbid = value.forbid ?? null;
  const require = value.require ?? null;
  if ((forbid === null) === (require === null)) {
    problems.push(`${at}: forbid と require のどちらか一方だけを書いてください`);
  }
  for (const [key, source] of [
    ["forbid", forbid],
    ["require", require],
  ] as const) {
    if (source === null) continue;
    if (typeof source !== "string") {
      problems.push(`${at}.${key}: 文字列にしてください`);
      continue;
    }
    const problem = regExpProblem(source);
    if (problem !== null) problems.push(`${at}.${key}: ${problem}`);
  }
  if (typeof value.message !== "string" || value.message.trim() === "") {
    problems.push(`${at}.message: 空でない文字列にしてください`);
  }
  return problems;
}

export function parseRuleChecks(
  text: string,
): { ok: true; value: RuleChecksFile } | { ok: false; problems: string[] } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return {
      ok: false,
      problems: [
        `JSON として読めません: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }
  if (!isRecord(value)) return { ok: false, problems: ["オブジェクトにしてください"] };
  const problems: string[] = [];
  if (value.version !== RULE_CHECKS_VERSION) {
    problems.push(`version は ${RULE_CHECKS_VERSION} にしてください`);
  }
  if (typeof value.source !== "string") problems.push("source を文字列にしてください");
  if (!Array.isArray(value.checks)) problems.push("checks を配列にしてください");
  else {
    const seen = new Set<string>();
    value.checks.forEach((check: unknown, index: number) => {
      problems.push(...patternCheckProblems(check, `checks[${index}]`));
      if (isRecord(check) && typeof check.id === "string") {
        if (seen.has(check.id)) problems.push(`checks[${index}].id: ${check.id} が 2 回あります`);
        seen.add(check.id);
      }
    });
  }
  for (const key of Object.keys(value)) {
    if (!["version", "source", "checks"].includes(key))
      problems.push(`知らない項目 ${key} があります`);
  }
  if (problems.length > 0) return { ok: false, problems };
  const file = value as unknown as RuleChecksFile;
  return {
    ok: true,
    value: {
      ...file,
      checks: file.checks.map((c) => ({
        ...c,
        forbid: c.forbid ?? null,
        require: c.require ?? null,
      })),
    },
  };
}

/** ファイルを書く形にする（JSON。末尾に改行） */
export function renderRuleChecks(file: RuleChecksFile): string {
  return `${JSON.stringify(file, null, 2)}\n`;
}

/** git が知っているファイル（追跡しているものと、無視していない新しいもの）。dir からの相対パス */
export function listFiles(
  dir: string,
): { ok: true; files: string[] } | { ok: false; reason: string } {
  const result = spawnSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    {
      cwd: dir,
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 256 * 1024 * 1024,
    },
  );
  if (result.error !== undefined || result.status !== 0) {
    return {
      ok: false,
      reason: `git ls-files が失敗しました（git のリポジトリの中で動かしてください）: ${(result.stderr ?? "").trim() || result.error?.message}`,
    };
  }
  const files = [...new Set(result.stdout.split("\0").filter((f) => f !== ""))];
  return { ok: true, files: files.filter((f) => existsSync(join(dir, f))) };
}

/** 中身を読む。大きすぎるもの・バイナリ（NUL を含む）は null */
export function readTextFile(path: string): string | null {
  try {
    if (!statSync(path).isFile() || statSync(path).size > MAX_FILE_BYTES) return null;
    const buffer = readFileSync(path);
    if (buffer.subarray(0, 8000).includes(0)) return null;
    return buffer.toString("utf8");
  } catch {
    return null;
  }
}

export type CheckResult = {
  readonly violations: readonly Violation[];
  /** チェックごとに調べたファイルの数 */
  readonly scanned: Readonly<Record<string, number>>;
};

/** dir（プロジェクトのディレクトリ）の files をチェックにかける */
export function runChecks(
  dir: string,
  files: readonly string[],
  checks: readonly PatternCheck[],
): CheckResult {
  const violations: Violation[] = [];
  const scanned: Record<string, number> = {};
  for (const check of checks) {
    scanned[check.id] = 0;
    for (const file of files) {
      if (!isTarget(check, file)) continue;
      const content = readTextFile(join(dir, file));
      if (content === null) continue;
      scanned[check.id] = (scanned[check.id] ?? 0) + 1;
      violations.push(...checkContent(check, file.replaceAll("\\", "/"), content));
    }
  }
  return { violations, scanned };
}

/** 違反を人が読む行にする（チェックごとに上限まで） */
export function formatViolations(violations: readonly Violation[]): string[] {
  const lines: string[] = [];
  const byId = new Map<string, Violation[]>();
  for (const v of violations) byId.set(v.id, [...(byId.get(v.id) ?? []), v]);
  for (const [id, list] of byId) {
    for (const v of list.slice(0, MAX_VIOLATIONS_SHOWN)) {
      lines.push(`${v.path}${v.line === null ? "" : `:${v.line}`}: [${id}] ${v.message}`);
    }
    if (list.length > MAX_VIOLATIONS_SHOWN) {
      lines.push(`  [${id}] ほかに ${list.length - MAX_VIOLATIONS_SHOWN} 件`);
    }
  }
  return lines;
}

export const RULES_CHECK_HELP = `使い方: okloom rules check [オプション]

${RULE_CHECKS_FILE}（okloom rules --run が作り、人が PR で承認したもの）の自作のチェックを、
プロジェクトのファイル（git が追跡しているものと、無視していない新しいもの）にかける。
設定（.okloom/config.json）の check に入れて使う。

終了コード: 0 = 違反なし、1 = 違反がある・${RULE_CHECKS_FILE} が読めない

オプション:
  --root <dir>   プロジェクトのディレクトリ（既定は今のディレクトリ）
  -h, --help     この説明を表示する
`;

export function rulesCheckCommand(args: readonly string[], output: Output): number {
  let values: { root?: string | undefined; help?: boolean | undefined };
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: { root: { type: "string" }, help: { type: "boolean", short: "h" } },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    output.stderr(
      `okloom rules check: ${error instanceof Error ? error.message : String(error)}\n\n${RULES_CHECK_HELP}`,
    );
    return 1;
  }
  if (values.help === true) {
    output.stdout(RULES_CHECK_HELP);
    return 0;
  }
  const root = values.root ?? process.cwd();
  const path = join(root, RULE_CHECKS_FILE);
  // 組織パックの自作のチェックも合わせて動かす。下の層（プロジェクト）は上の層のチェックを外せない
  const packs = packRuleChecksFiles(root);
  if (packs.problems.length > 0) {
    output.stderr(
      `okloom rules check: 組織パックのチェックを読めません:\n${packs.problems.map((p) => `  - ${p}\n`).join("")}`,
    );
    return 1;
  }
  if (!existsSync(path) && packs.files.length === 0) {
    output.stderr(
      `okloom rules check: ${RULE_CHECKS_FILE} がありません。okloom rules --run で作り、PR をマージしてください\n`,
    );
    return 1;
  }
  const checks: PatternCheck[] = [];
  const sources: string[] = [];
  for (const file of [
    ...packs.files,
    ...(existsSync(path)
      ? [{ pack: null, path: RULE_CHECKS_FILE, text: readFileSync(path, "utf8") }]
      : []),
  ]) {
    const parsed = parseRuleChecks(file.text);
    if (!parsed.ok) {
      output.stderr(
        `okloom rules check: ${file.path} の形が違います:\n${parsed.problems.map((p) => `  - ${p}\n`).join("")}`,
      );
      return 1;
    }
    // パックのチェックは、どの層のものかが分かるように id にパックの名前を付ける
    checks.push(
      ...parsed.value.checks.map((check) =>
        file.pack === null ? check : { ...check, id: `${file.pack}/${check.id}` },
      ),
    );
    sources.push(file.pack === null ? parsed.value.source : `${file.pack}: ${parsed.value.source}`);
  }
  const listed = listFiles(root);
  if (!listed.ok) {
    output.stderr(`okloom rules check: ${listed.reason}\n`);
    return 1;
  }
  const result = runChecks(root, listed.files, checks);
  if (result.violations.length > 0) {
    output.stderr(
      `ルールのチェックに ${result.violations.length} 件の違反があります（元のルールは ${sources.join("・")}）:\n${formatViolations(result.violations).join("\n")}\n`,
    );
    return 1;
  }
  output.stdout(
    `ルールのチェック ${checks.length} 件に違反はありません（${checks.map((c) => `${c.id}: ${result.scanned[c.id] ?? 0} ファイル`).join("、") || "チェックなし"}）\n`,
  );
  return 0;
}

/**
 * `okloom rules check` が、プロジェクトの自作のチェックに足して動かす、組織パックの自作のチェック
 * （docs/decisions.md「M7 #236」）。プロジェクトの設定（作業ツリーの .okloom/config.json）の packs を読み、
 * リポジトリのルートの `.okloom/packs/<名前>/<版>/rule-checks.json` を上の層から順に返す。設定や packs がなければ空
 */
export function packRuleChecksFiles(projectRoot: string): {
  readonly files: readonly {
    readonly pack: string;
    readonly path: string;
    readonly text: string;
  }[];
  readonly problems: readonly string[];
} {
  const configFile = join(projectRoot, ...CONFIG_FILE.split("/"));
  if (!existsSync(configFile)) return { files: [], problems: [] };
  let packs: string[] = [];
  try {
    const value: unknown = JSON.parse(readFileSync(configFile, "utf8").replace(/^\uFEFF/, ""));
    if (isRecord(value) && Array.isArray(value.packs)) {
      packs = value.packs.filter((p): p is string => typeof p === "string");
    }
  } catch {
    // 設定の形の誤りは、設定を読むところ（検証ゲート・okloom pack show）で出す
    return { files: [], problems: [] };
  }
  if (packs.length === 0) return { files: [], problems: [] };
  const top = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: projectRoot,
    encoding: "utf8",
    windowsHide: true,
  });
  if (top.error !== undefined || top.status !== 0) {
    return {
      files: [],
      problems: [`git のリポジトリのルートが分かりません: ${(top.stderr ?? "").trim()}`],
    };
  }
  const root = top.stdout.trim();
  const files: { pack: string; path: string; text: string }[] = [];
  const problems: string[] = [];
  for (const entry of packs) {
    const parsed = parsePackEntry(entry);
    const pack = parsed.name;
    const chosen = choosePackVersion(
      parsed,
      listSubdirs(join(root, ...packDirInRepo(pack).split("/"))),
    );
    if (!chosen.ok) {
      problems.push(`組織パック ${entry}: ${chosen.problem}`);
      continue;
    }
    const packDir = packVersionDirInRepo(pack, chosen.version);
    const dir = join(root, ...packDir.split("/"));
    if (!existsSync(join(dir, PACK_FILE))) {
      problems.push(`組織パック ${entry} が ${packDir} にありません`);
      continue;
    }
    const path = join(dir, PACK_RULE_CHECKS_FILE);
    if (existsSync(path)) {
      files.push({
        pack,
        path: `${packDir}/${PACK_RULE_CHECKS_FILE}`,
        text: readFileSync(path, "utf8"),
      });
    }
  }
  return { files, problems };
}
