/**
 * コマンドの発見（`okloom init --commands`。docs/decisions.md「M3 #91」）。
 *
 * 確定したスタック（`.okloom/stack.json`）と、リポジトリのファイルの記述だけから、プロジェクトごとに
 * setup（依存のインストールなど）・check（型・lint・フォーマット・テスト）・E2E のコマンドの候補を決める
 * （決定論。claude にもネットワークにも頼らない）。候補にはどこで見つけたか（根拠）を付ける。
 *
 * 見る場所と優先の順（同じ種類のコマンドが複数の場所にあれば、上の場所のものだけを使う）:
 * 1. タスクの定義：`package.json` の scripts、`Makefile` のターゲット
 * 2. CI の定義：`.github/workflows/*.yml` の `run:`（`working-directory` でプロジェクトに振り分ける）
 * 3. README：コードブロックとインラインのコードのうち、知っている道具（npm・uv など）で始まるもの
 * 4. スタック：パッケージマネージャと lock ファイルから依存のインストール、Python の道具（ruff・mypy・pytest）
 * 5. 作業役の宣言：新規アプリの骨組みで、Okloom が道具を知らない言語のために作業役が書いた `okloom-commands.json`
 *    （scaffold-commands.ts）。骨組みの中（`DiscoverOptions` の declared）でだけ読み、上の場所で何も見つからなかった段
 *    （setup・check・E2E）にだけ使う
 *
 * ファイルを書き換えるコマンド（`--write`・`--fix` など）は check に入れず、外した理由を残す。
 * ここではコマンドを動かさない。動かして確かめるのは readiness.ts。
 */
import { MOBILE_PLATFORMS, type MobilePlatform } from "./config.ts";
import { productionCommandsIn } from "./production-commands.ts";
import {
  DECLARED_STAGES,
  declaredDetail,
  parseScaffoldCommands,
  SCAFFOLD_COMMANDS_FILE,
} from "./scaffold-commands.ts";
import type { Ecosystem, Evidence, Item, Project, StackFile, Value } from "./stack.ts";
import { STACK_FILE } from "./stack.ts";
import type { RepoView } from "./stack-detect.ts";

/** コマンドが受け持つもの。install は依存のインストール、setup はそのほかの準備、check は中身の分からない集約 */
export const CATEGORIES = [
  "install",
  "setup",
  "check",
  "type",
  "lint",
  "format",
  "test",
  "e2e",
] as const;
export type Category = (typeof CATEGORIES)[number];

/** 設定（.okloom/config.json）のどこに入るか */
export type Stage = "setup" | "check" | "e2e";

/** 見つけた場所の種類。数の小さいほうを優先する */
export const SOURCE_RANKS = {
  scripts: 0,
  makefile: 0,
  ci: 1,
  readme: 2,
  stack: 3,
  baseline: 4,
  declared: 5,
} as const;
export type SourceKind = keyof typeof SOURCE_RANKS;

export type Source = Evidence & { readonly kind: SourceKind };

export type Candidate = {
  readonly command: string;
  readonly stage: Stage;
  readonly categories: readonly Category[];
  readonly sources: readonly Source[];
  /** 見つけたコマンドから変えたところ（E2E の証拠を出させるオプションを足した、など）。なければ null */
  readonly note: string | null;
  /**
   * スマホの E2E のうち、1 つの OS だけのもの（コマンドの語に android か ios の片方だけがある。M7 #235）。
   * 設定の案では e2e.platforms に入れ、この機械で動かせない OS のものは動かさない。それ以外は書かない
   */
  readonly platform?: MobilePlatform;
};

/** スマホのプロジェクトの E2E のコマンドが、どの OS のものか。語に android か ios の片方だけがあれば、その OS */
export function platformOfCommand(command: string): MobilePlatform | null {
  const words = command.toLowerCase().split(/[\s=:/,]+/);
  const found = MOBILE_PLATFORMS.filter((p) => words.includes(p));
  return found.length === 1 ? (found[0] ?? null) : null;
}

export type Excluded = {
  readonly command: string;
  readonly reason: string;
  readonly sources: readonly Source[];
};

export type ProjectCommands = {
  readonly path: string;
  /** 動かす候補。setup・check・e2e の順で、setup は依存のインストールが先 */
  readonly candidates: readonly Candidate[];
  /** 見つけたが使わないもの（ファイルを書き換える、上の場所の候補を使う、など） */
  readonly excluded: readonly Excluded[];
  /** 見つからなかったこと（依存のインストールを決められない、など） */
  readonly notes: readonly string[];
};

/** コマンドの頭にある知っている道具（README から拾うときに使う） */
const KNOWN_RUNNERS = new Set([
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "npx",
  "uv",
  "uvx",
  "poetry",
  "pdm",
  "pipenv",
  "pip",
  "pip3",
  "pytest",
  "make",
  "ruff",
  "mypy",
  "pyright",
  "tox",
  "nox",
  "black",
  "flake8",
  "pylint",
  "tsc",
  "playwright",
  "python",
  "python3",
  "flutter",
  "dart",
  "maestro",
  "detox",
]);

/** npm の scripts のうち、アプリを起動して動き続けるもの */
const LAUNCH_SCRIPT = /^(start|dev|serve|watch|preview)([:-]|$)/;

/** npm の scripts のうち、ライフサイクルのもの（直接は動かさない） */
const LIFECYCLE_SCRIPT = /^(pre|post)|^(prepare|prepack|install|uninstall|prepublishOnly)$/;

/**
 * ファイルを書き換える（整形・自動修正の）コマンドを、check に入れずに使わないものとするときの理由。
 * `okloom init --project-layer --run` は、この理由のコマンドを Okloom が書いたファイルの整形に使う（M3 #104）
 */
export const REWRITES_REASON = "ファイルを書き換えるので、check に入れない";

/** ファイルを書き換えるコマンド */
function rewrites(command: string): boolean {
  if (/(^|\s)--(write|fix|apply|fix-only)(\s|=|$)/.test(command)) return true;
  if (/(^|\s)-w(\s|$)/.test(command) && /\b(prettier|biome)\b/.test(command)) return true;
  // フォーマッタを確認のオプションなしで動かすと、ファイルを直す
  // dart format は --set-exit-if-changed と --output=none のときだけ確かめるだけ（M7 #235）
  if (/\bdart\s+format\b/.test(command)) {
    return !(/--set-exit-if-changed/.test(command) && /--output[=\s]none\b/.test(command));
  }
  if (/\b(ruff\s+format|black|isort|prettier|biome\s+format)\b/.test(command)) {
    return !/(^|\s)--(check|diff|list-different)(\s|$)|(^|\s)-c(\s|$)/.test(command);
  }
  return false;
}

/**
 * コマンドの文から、受け持つものを決める。ファイルを書き換えるなら "rewrites"、どれでもなければ空。
 * 名前（scripts やターゲットの名前）も手がかりにする。
 */
export function classify(text: string, name: string | null = null): Category[] | "rewrites" {
  const command = text.trim().toLowerCase();
  const label = (name ?? "").toLowerCase();
  // 本番に触れるコマンド（デプロイなど）は、どの段の候補にもしない（M7 #233）
  if (productionCommandsIn(text).length > 0) return [];
  // サーバーのスクリプトを起動して動き続けるコマンド（`dart run e2e/sync_server.dart` など）は、パスに e2e があっても
  // 候補にしない（M7 #235。scripts の start・dev と同じ。M7 #234）
  if (/(^|[\s/])[\w.-]*serv(er|e)\.(dart|[cm]?js|ts|py)(\s|$)/.test(command)) return [];
  // 性能のテスト（`npm run perf`・`node e2e/notes.perf.ts`・`pytest-benchmark` など）は、E2E の置き場所にあっても
  // setup・check・e2e の候補にしない。性能の改善のループは設定の perf で別に動かす（#306）
  if (
    /^(perf|bench|benchmarks?)([:_-]|$)/.test(label) ||
    /(^|[\s/._-])(perf|bench|benchmarks?)\.[cm]?[jt]s(\s|$)|\.(perf|bench)\.(py|[cm]?[jt]s)(\s|$)|\bpytest-benchmark\b|--benchmark-only\b/.test(
      command,
    )
  ) {
    return [];
  }
  if (rewrites(command)) return "rewrites";
  if (
    /^(npm\s+(ci|install|i)|pnpm\s+(install|i)|yarn\s+install|yarn$|bun\s+install|uv\s+sync|poetry\s+install|pdm\s+(install|sync)|pipenv\s+(install|sync)|(python3?\s+-m\s+)?pip\s+install|(flutter|dart)\s+pub\s+get)(\s|$)/.test(
      command,
    )
  ) {
    return ["install"];
  }
  if (
    /\b(playwright|cypress)\s+install\b|\brun\s+\S*install\b/.test(command) ||
    /(^|[^a-z])install\b/.test(label)
  ) {
    return ["setup"];
  }
  // 整形と lint の道具に渡したパス（`dart format lib test e2e` など）の e2e・test は、E2E とテストのしるしにしない（M7 #235）。
  // ほかのコマンドとつないだもの（`biome check && node --test`）は、つないだ先も見る
  const formatOrLint =
    !/&&|\|\||[;|]/.test(command) &&
    /^(npx\s+|uv\s+run\s+)?(dart\s+format|(flutter|dart)\s+analyze|ruff|black|isort|prettier|biome|eslint)\b/.test(
      command,
    );
  if (
    !formatOrLint &&
    /(^|[^a-z0-9])e2e([^a-z0-9]|$)|\bplaywright\s+test\b|\bcypress\s+run\b|\bscreenshots?\b|\bacceptance\b|\bemulators:exec\b|\b(maestro|detox|patrol)\s+test\b|\bflutter\s+(test\s+\S*integration_test|drive)\b/.test(
      `${command} ${label}`,
    )
  ) {
    return ["e2e"];
  }
  const categories = new Set<Category>();
  const text2 = `${command} ${label}`;
  if (/\b(tsc|vue-tsc|mypy|pyright)\b|type-?check/.test(text2)) categories.add("type");
  if (
    /\b(eslint|flake8|pylint|lint)\b|\bruff\s+check\b|\bbiome\s+(check|lint|ci)\b|\b(flutter|dart)\s+analyze\b/.test(
      text2,
    )
  ) {
    categories.add("lint");
  }
  if (
    /\bbiome\s+(check|ci|format)\b|\bformat\b.*--check|--check.*\bformat\b|\b(prettier|black)\b.*(--check|-c\b)|\b(format|fmt)[:-]check\b|\bdart\s+format\b/.test(
      text2,
    )
  ) {
    categories.add("format");
  }
  if (
    !formatOrLint &&
    /\b(test|tests|pytest|vitest|jest|mocha|ava|unittest|tox|nox)\b|node\s+--test\b/.test(text2)
  ) {
    categories.add("test");
  }
  if (categories.size === 0 && /^(check|verify|validate|ci|all)$/.test(label)) {
    categories.add("check");
  }
  return [...categories];
}

export function stageOf(categories: readonly Category[]): Stage {
  if (categories.includes("install") || categories.includes("setup")) return "setup";
  if (categories.includes("e2e")) return "e2e";
  return "check";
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

/** `./a/b/` → `a/b`、空や `.` → `.` */
export function normalizeDir(dir: string): string {
  const cleaned = dir
    .trim()
    .replace(/^["']|["']$/g, "")
    .replace(/\\/g, "/")
    .replace(/^(\.\/)+/, "")
    .replace(/\/+$/, "");
  return cleaned === "" || cleaned === "." ? "." : cleaned;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function plainValue(value: Value): string | null {
  return value.status === "detected" || value.status === "manual" ? value.value : null;
}

/** 生の候補（同じコマンドをまとめる前） */
type Raw = {
  readonly command: string;
  readonly categories: readonly Category[] | "rewrites";
  readonly source: Source;
  readonly note?: string;
};

/** package.json の scripts。ほかの script を呼ぶもの（集約）に呼ばれる script は、集約に任せる */
function scriptCandidates(view: RepoView, dir: string, runner: string): Raw[] {
  const file = joinPath(dir, "package.json");
  const text = view.read(file);
  if (text === null) return [];
  let pkg: unknown;
  try {
    pkg = JSON.parse(text);
  } catch {
    return [];
  }
  const scripts = isObject(pkg) && isObject(pkg.scripts) ? pkg.scripts : {};
  const bodies = new Map<string, string>();
  for (const [name, body] of Object.entries(scripts)) {
    if (typeof body === "string" && !LIFECYCLE_SCRIPT.test(name)) bodies.set(name, body);
  }
  const refsOf = (body: string): string[] => {
    const refs: string[] = [];
    for (const match of body.matchAll(/\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([\w:.-]+)/g)) {
      const name = match[1] as string;
      if (bodies.has(name)) refs.push(name);
    }
    return refs;
  };
  const categoriesOf = (name: string, seen: Set<string>): Category[] | "rewrites" => {
    const body = bodies.get(name) ?? "";
    if (rewrites(body.toLowerCase())) return "rewrites";
    const refs = refsOf(body).filter((r) => !seen.has(r));
    // ほかの script を呼んだうえで自分でも動かすもの（`npm run build && playwright test` など）は、
    // 呼ぶ部分を除いた残りでも見分ける（M7 #234）
    const rest = body.replace(/\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?[\w:.-]+/g, (call) =>
      refsOf(call).length > 0 ? "" : call,
    );
    const own = refs.length > 0 && rest.replace(/[&|;\s]/g, "") === "" ? [] : classify(rest, name);
    const all = new Set<Category>(own === "rewrites" ? [] : own);
    for (const ref of refs) {
      const inner = categoriesOf(ref, new Set([...seen, ref]));
      if (inner !== "rewrites") for (const c of inner) all.add(c);
    }
    if (all.size === 0 && refs.length > 0) {
      const byName = classify("", name);
      if (byName !== "rewrites") for (const c of byName) all.add(c);
    }
    return [...all];
  };
  // 本番に触れる script（呼ぶ script が触れるものも）は候補にせず、集約とも数えない（M7 #233）
  const production = (name: string, seen: Set<string>): boolean => {
    const body = bodies.get(name) ?? "";
    if (productionCommandsIn(body).length > 0) return true;
    return refsOf(body).some((r) => !seen.has(r) && production(r, new Set([...seen, r])));
  };
  const referenced = new Set<string>();
  for (const [name, body] of bodies)
    if (!production(name, new Set([name]))) for (const ref of refsOf(body)) referenced.add(ref);
  const out: Raw[] = [];
  for (const name of bodies.keys()) {
    if (production(name, new Set([name]))) continue;
    // アプリを起動して動き続ける script（start・dev など）は、ビルドを呼んでいても候補にしない（M7 #234）
    if (LAUNCH_SCRIPT.test(name)) continue;
    const categories = categoriesOf(name, new Set([name]));
    if (categories !== "rewrites" && categories.length === 0) continue;
    // 集約から呼ばれる script は、集約を動かせば動くので候補にしない
    if (referenced.has(name) && categories !== "rewrites") continue;
    out.push({
      command: `${runner} run ${name}`,
      categories,
      source: { kind: "scripts", file, detail: `scripts.${name}` },
    });
  }
  return out;
}

/** Makefile のターゲット。ほかのターゲットから呼ばれる（前提に書かれる）ものは、呼ぶ側に任せる */
function makefileCandidates(view: RepoView, dir: string): Raw[] {
  const file = joinPath(dir, "Makefile");
  const text = view.read(file);
  if (text === null) return [];
  const targets = new Map<string, { prereqs: string[]; recipe: string[]; line: number }>();
  let current: string | null = null;
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const target = /^([A-Za-z0-9][\w.-]*)\s*:(?!=)\s*([^#;]*)/.exec(line);
    if (target !== null) {
      current = target[1] as string;
      const prereqs = (target[2] ?? "").split(/\s+/).filter((p) => p !== "");
      targets.set(current, { prereqs, recipe: [], line: index + 1 });
    } else if (line.startsWith("\t") && current !== null) {
      targets.get(current)?.recipe.push(line.trim().replace(/^[@-]+/, ""));
    } else if (line.trim() !== "" && !line.startsWith("#")) {
      current = null;
    }
  }
  const refsOf = (name: string): string[] => {
    const entry = targets.get(name);
    if (entry === undefined) return [];
    const refs = [...entry.prereqs];
    for (const line of entry.recipe) {
      for (const match of line.matchAll(/(?:\$\(MAKE\)|\bmake)\s+([\w.-]+)/g)) {
        refs.push(match[1] as string);
      }
    }
    return refs.filter((r) => targets.has(r));
  };
  const categoriesOf = (name: string, seen: Set<string>): Category[] | "rewrites" => {
    const entry = targets.get(name);
    if (entry === undefined) return [];
    const body = entry.recipe.join(" && ");
    if (rewrites(body.toLowerCase())) return "rewrites";
    const refs = refsOf(name).filter((r) => !seen.has(r));
    const all = new Set<Category>();
    const own = classify(body, name);
    if (own !== "rewrites" && (refs.length === 0 || body !== "")) for (const c of own) all.add(c);
    for (const ref of refs) {
      const inner = categoriesOf(ref, new Set([...seen, ref]));
      if (inner !== "rewrites") for (const c of inner) all.add(c);
    }
    return [...all];
  };
  const production = (name: string, seen: Set<string>): boolean => {
    const body = (targets.get(name)?.recipe ?? []).join("\n");
    if (productionCommandsIn(body).length > 0) return true;
    return refsOf(name).some((r) => !seen.has(r) && production(r, new Set([...seen, r])));
  };
  const referenced = new Set<string>();
  for (const name of targets.keys())
    if (!production(name, new Set([name]))) for (const ref of refsOf(name)) referenced.add(ref);
  const out: Raw[] = [];
  for (const [name, entry] of targets) {
    if (production(name, new Set([name]))) continue;
    const categories = categoriesOf(name, new Set([name]));
    if (categories !== "rewrites" && categories.length === 0) continue;
    if (referenced.has(name) && categories !== "rewrites") continue;
    out.push({
      command: `make ${name}`,
      categories,
      source: { kind: "makefile", file, detail: `ターゲット ${name}（行 ${entry.line}）` },
    });
  }
  return out;
}

/** CI の 1 つの run の行と、それを動かすディレクトリ */
export type CiCommand = {
  readonly command: string;
  readonly dir: string;
  readonly file: string;
  readonly detail: string;
};

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

function scalar(text: string): string {
  const value = text.replace(/\s+#.*$/, "").trim();
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

/**
 * GitHub Actions のワークフローから `run:` のコマンドを行ごとに拾う（YAML の読み取り器は持たず、字下げで読む）。
 * `working-directory` は、ステップのもの・ジョブの `defaults.run` のもの・ワークフローの `defaults.run` のものの順に効く。
 * `${{ }}` を含む行は、手元で同じ値にならないので拾わない。`if:` が `failure()`・`cancelled()` のステップ（落ちたときに
 * 調べる材料を出す・片付ける）も拾わない。
 */
export function parseWorkflow(file: string, text: string): CiCommand[] {
  const lines = text.split(/\r?\n/);
  const out: CiCommand[] = [];
  let workflowDir: string | null = null;
  let jobIndent = -1;
  let job: string | null = null;
  let jobDir: string | null = null;
  let stepIndent = -1;
  let stepDir: string | null = null;
  let stepOnFailure = false;
  let stepRuns: { command: string; line: number }[] = [];
  const flush = (): void => {
    // 落ちたとき・止めたときだけ動くステップ（調べる材料を出す・片付ける）は、プロジェクトのコマンドではない
    if (stepOnFailure) stepRuns = [];
    for (const run of stepRuns) {
      out.push({
        command: run.command,
        dir: normalizeDir(stepDir ?? jobDir ?? workflowDir ?? "."),
        file,
        detail: `jobs.${job ?? "?"} の run（行 ${run.line}）`,
      });
    }
    stepRuns = [];
    stepDir = null;
    stepOnFailure = false;
  };
  let inJobs = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const indent = indentOf(line);
    if (indent === 0) {
      flush();
      inJobs = /^jobs\s*:/.test(trimmed);
      job = null;
      continue;
    }
    const wd = /^(?:-\s+)?working-directory\s*:\s*(.+)$/.exec(trimmed);
    if (!inJobs) {
      if (wd !== null) workflowDir = scalar(wd[1] as string);
      continue;
    }
    if (jobIndent === -1) jobIndent = indent;
    if (indent === jobIndent) {
      flush();
      job = trimmed.replace(/\s*:.*$/, "");
      jobDir = null;
      stepIndent = -1;
      continue;
    }
    if (trimmed.startsWith("- ")) {
      if (stepIndent === -1 || indent <= stepIndent) {
        flush();
        stepIndent = indent;
      }
    }
    if (wd !== null) {
      if (stepIndent !== -1 && indent >= stepIndent) {
        stepDir = scalar(wd[1] as string);
      } else {
        jobDir = scalar(wd[1] as string);
      }
      continue;
    }
    const condition = /^(?:-\s+)?if\s*:\s*(.+)$/.exec(trimmed);
    if (condition !== null && stepIndent !== -1 && indent >= stepIndent) {
      if (/\b(failure|cancelled)\(\)/.test(condition[1] as string)) stepOnFailure = true;
      continue;
    }
    const run = /^(?:-\s+)?run\s*:\s*(.*)$/.exec(trimmed);
    if (run === null || stepIndent === -1 || indent < stepIndent) continue;
    const value = (run[1] as string).trim();
    const body: { text: string; line: number }[] = [];
    if (/^[|>][-+]?\s*(#.*)?$/.test(value)) {
      const keyIndent = trimmed.startsWith("- ") ? indent + 2 : indent;
      while (i + 1 < lines.length) {
        const next = lines[i + 1] as string;
        if (next.trim() !== "" && indentOf(next) <= keyIndent) break;
        i++;
        if (next.trim() !== "") body.push({ text: next.trim(), line: i + 1 });
      }
    } else if (value !== "") {
      body.push({ text: scalar(value), line: i + 1 });
    }
    let pending = "";
    let pendingLine = 0;
    for (const entry of body) {
      if (entry.text.startsWith("#")) continue;
      if (pending === "") pendingLine = entry.line;
      if (entry.text.endsWith("\\")) {
        pending += `${entry.text.slice(0, -1).trim()} `;
        continue;
      }
      const command = `${pending}${entry.text}`.trim();
      pending = "";
      if (!command.includes("${{")) stepRuns.push({ command, line: pendingLine });
    }
  }
  flush();
  return out;
}

/** README のコードブロックとインラインのコードから、知っている道具で始まるコマンドを拾う */
export function readmeCommands(text: string): { command: string; line: number }[] {
  const out: { command: string; line: number }[] = [];
  const take = (raw: string, line: number): void => {
    const command = raw
      .replace(/^\s*[$>]\s+/, "")
      .replace(/\s+#.*$/, "")
      .trim();
    const first = command.split(/\s+/)[0] ?? "";
    if (KNOWN_RUNNERS.has(first)) out.push({ command, line });
  };
  let fence: string | null = null;
  let shellBlock = false;
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const open = /^\s*(`{3,}|~{3,})\s*([\w-]*)/.exec(line);
    if (open !== null) {
      if (fence === null) {
        fence = open[1] as string;
        shellBlock = /^(|sh|bash|shell|console|zsh|powershell|ps1|pwsh|cmd)$/i.test(open[2] ?? "");
      } else if (line.trim().startsWith(fence)) {
        fence = null;
      }
      continue;
    }
    if (fence !== null) {
      if (shellBlock) take(line, index + 1);
      continue;
    }
    for (const match of line.matchAll(/`([^`]+)`/g)) take(match[1] as string, index + 1);
  }
  return out;
}

const NODE_INSTALL: Readonly<
  Record<string, { locked: string; lockFiles: string[]; plain: string }>
> = {
  npm: {
    locked: "npm ci",
    lockFiles: ["package-lock.json", "npm-shrinkwrap.json"],
    plain: "npm install",
  },
  pnpm: {
    locked: "pnpm install --frozen-lockfile",
    lockFiles: ["pnpm-lock.yaml"],
    plain: "pnpm install",
  },
  yarn: { locked: "yarn install --immutable", lockFiles: ["yarn.lock"], plain: "yarn install" },
  bun: {
    locked: "bun install --frozen-lockfile",
    lockFiles: ["bun.lock", "bun.lockb"],
    plain: "bun install",
  },
};

const PYTHON_INSTALL: Readonly<
  Record<string, { locked: string; lockFiles: string[]; plain: string; runner: string }>
> = {
  uv: { locked: "uv sync --locked", lockFiles: ["uv.lock"], plain: "uv sync", runner: "uv run " },
  poetry: {
    locked: "poetry install",
    lockFiles: ["poetry.lock"],
    plain: "poetry install",
    runner: "poetry run ",
  },
  pdm: { locked: "pdm sync", lockFiles: ["pdm.lock"], plain: "pdm install", runner: "pdm run " },
  pipenv: {
    locked: "pipenv sync",
    lockFiles: ["Pipfile.lock"],
    plain: "pipenv install",
    runner: "pipenv run ",
  },
};

function hasFile(view: RepoView, path: string): boolean {
  return view.files.includes(path);
}

/** スタックから決まるもの：依存のインストールと、Python の道具の既定のコマンド */
function stackCandidates(
  view: RepoView,
  project: Project,
  notes: string[],
): { raws: Raw[]; runners: Map<Ecosystem, string> } {
  const raws: Raw[] = [];
  const runners = new Map<Ecosystem, string>();
  for (const stack of project.stacks) {
    const pm = plainValue(stack.packageManager.name);
    const at = `${project.path} の ${stack.ecosystem}`;
    if (stack.ecosystem === "other") {
      // パックのない言語（人が書いた stack.json の other）。Okloom は道具を知らないので、スタックからは候補を作らない。
      // 新規アプリの骨組みでは、作業役が書いた okloom-commands.json を候補にする（docs/decisions.md「#346」）
      notes.push(
        `${at}（${stack.language.name}）：Okloom が道具を知らない言語なので、スタックから依存のインストールを候補にしない`,
      );
      continue;
    }
    const table = stack.ecosystem === "node" ? NODE_INSTALL : PYTHON_INSTALL;
    const entry = pm === null ? undefined : table[pm];
    if (pm === null || entry === undefined) {
      notes.push(
        `${at}：パッケージマネージャが${pm === null ? "決まっていない" : ` ${pm} で、Okloom が依存のインストールのコマンドを知らない`}ので、依存のインストールを候補にしない`,
      );
      if (stack.ecosystem === "node") runners.set("node", "npm");
      continue;
    }
    const lock = entry.lockFiles.find((f) => hasFile(view, joinPath(project.path, f)));
    let command = lock === undefined ? entry.plain : entry.locked;
    if (
      pm === "yarn" &&
      lock !== undefined &&
      /^1\./.test(plainValue(stack.packageManager.version) ?? "")
    ) {
      command = "yarn install --frozen-lockfile";
    }
    raws.push({
      command,
      categories: ["install"],
      source: {
        kind: "stack",
        file: STACK_FILE,
        detail: `${at} のパッケージマネージャ ${pm}${lock === undefined ? "（lock ファイルなし）" : ` と ${joinPath(project.path, lock)}`}`,
      },
    });
    if (stack.ecosystem === "node") {
      runners.set("node", pm);
      continue;
    }
    const runner = "runner" in entry ? (entry.runner as string) : "";
    runners.set("python", runner);
    raws.push(...pythonToolCandidates(view, project, stack.tools, runner));
  }
  return { raws, runners };
}

/** プロジェクトの印のファイル（stack-detect.ts と同じもの。入れ子のプロジェクトを見分ける） */
export const PROJECT_MARKERS = new Set([
  "package.json",
  "pyproject.toml",
  "setup.py",
  "setup.cfg",
  "Pipfile",
  "go.mod",
  "Cargo.toml",
  "Gemfile",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "composer.json",
  "mix.exs",
  "Package.swift",
  "pubspec.yaml",
]);

/** E2E のテストを置くディレクトリ（プロジェクトからの相対パス）。浅いものから */
export function e2eDirs(view: RepoView, projectPath: string): string[] {
  const prefix = projectPath === "." ? "" : `${projectPath}/`;
  // 入れ子のプロジェクト（印のファイルのあるディレクトリ）の中は、そのプロジェクトのもの
  const nested = new Set(
    view.files
      .filter((f) => f.startsWith(prefix) && PROJECT_MARKERS.has(baseOf(f)))
      .map(dirOf)
      .filter((d) => d !== projectPath),
  );
  const dirs = new Set<string>();
  for (const file of view.files) {
    if (!file.startsWith(prefix)) continue;
    if ([...nested].some((d) => file.startsWith(`${d}/`))) continue;
    const segments = file.slice(prefix.length).split("/").slice(0, -1);
    const index = segments.findIndex((s) => /^(e2e|e2e-tests?|end-to-end)$/i.test(s));
    if (index !== -1) dirs.add(segments.slice(0, index + 1).join("/"));
  }
  return [...dirs].sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
}

function pythonToolCandidates(
  view: RepoView,
  project: Project,
  tools: readonly Item[],
  runner: string,
): Raw[] {
  const names = new Set(tools.map((t) => t.name));
  const source = (tool: string): Source => ({
    kind: "stack",
    file: STACK_FILE,
    detail: `${project.path} の python のツール ${tool}`,
  });
  const raws: Raw[] = [];
  const add = (command: string, categories: Category[], tool: string): void => {
    raws.push({ command: `${runner}${command}`, categories, source: source(tool) });
  };
  if (names.has("ruff")) {
    add("ruff check", ["lint"], "ruff");
    add("ruff format --check", ["format"], "ruff");
  }
  if (names.has("black")) add("black --check .", ["format"], "black");
  if (names.has("flake8")) add("flake8", ["lint"], "flake8");
  if (names.has("mypy")) add("mypy .", ["type"], "mypy");
  if (names.has("pyright")) add("pyright", ["type"], "pyright");
  if (names.has("pytest")) {
    const e2e = e2eDirs(view, project.path).filter((d) =>
      view.files.some((f) =>
        new RegExp(
          `^${joinPath(project.path, d).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/.*\\.py$`,
        ).test(f),
      ),
    );
    if (e2e.length > 0) {
      add(`pytest ${e2e.map((d) => `--ignore=${d}`).join(" ")}`, ["test"], "pytest");
      add(`pytest ${e2e.join(" ")}`, ["e2e"], "pytest");
    } else {
      add("pytest", ["test"], "pytest");
    }
  }
  return raws;
}

/** pytest の E2E が証拠を出さないなら、JUnit XML を出させる */
function withEvidence(raw: Raw): Raw {
  if (
    raw.categories !== "rewrites" &&
    raw.categories.includes("e2e") &&
    /\bpytest\b/.test(raw.command) &&
    !/--junit-?xml/.test(raw.command)
  ) {
    return {
      ...raw,
      command: `${raw.command} --junitxml=e2e-results/junit.xml`,
      note: "E2E の証拠を残すため、--junitxml=e2e-results/junit.xml を足した",
    };
  }
  return raw;
}

/** マシン全体に入れるコマンド（pip・グローバルの npm・sudo・OS のパッケージ・Playwright の --with-deps） */
function touchesMachine(command: string): boolean {
  return /^(python3?\s+-m\s+)?pip3?\s+install\b|^sudo\b|^(apt|apt-get|brew|choco|winget)\s|(^|\s)(-g|--global)(\s|$)|--with-deps\b/.test(
    command,
  );
}

function normalizeCommand(command: string): string {
  return command.trim().replace(/\s+/g, " ");
}

function sourceText(sources: readonly Source[]): string {
  return sources.map((s) => `${s.file}: ${s.detail}`).join(" / ");
}

/**
 * 発見の選び方。declared は、作業役が書いた `okloom-commands.json` を候補にするか。新規アプリの骨組み
 * （`okloom init --scaffold`）の中だけで true にする。ほかでは読まない（作業役がこのファイルを書き換えて、Okloom が
 * 動かすコマンドを変えられないように。設定の正本は `.okloom/config.json`。docs/decisions.md「#346」）
 */
export type DiscoverOptions = { readonly declared?: boolean };

/** 1 つのプロジェクトの候補を決める */
export function discoverProject(
  view: RepoView,
  project: Project,
  ciCommands: readonly CiCommand[],
  options: DiscoverOptions = {},
): ProjectCommands {
  const notes: string[] = [];
  const { raws: stackRaws, runners } = stackCandidates(view, project, notes);
  const raws: Raw[] = [];
  if (project.stacks.some((s) => s.ecosystem === "node")) {
    raws.push(...scriptCandidates(view, project.path, runners.get("node") ?? "npm"));
  }
  raws.push(...makefileCandidates(view, project.path));
  for (const ci of ciCommands) {
    if (ci.dir !== project.path) continue;
    raws.push({
      command: ci.command,
      categories: classify(ci.command),
      source: { kind: "ci", file: ci.file, detail: ci.detail },
    });
  }
  const readme = view.files.find(
    (f) => dirOf(f) === project.path && /^readme(\.(md|markdown|rst|txt))?$/i.test(baseOf(f)),
  );
  if (readme !== undefined) {
    for (const { command, line } of readmeCommands(view.read(readme) ?? "")) {
      raws.push({
        command,
        categories: classify(command),
        source: { kind: "readme", file: readme, detail: `行 ${line}` },
      });
    }
  }
  raws.push(...stackRaws);

  // 同じコマンドをまとめる（根拠はすべて残す）
  const merged = new Map<
    string,
    { categories: Category[] | "rewrites"; sources: Source[]; note: string | null; order: number }
  >();
  for (const raw of raws.map(withEvidence)) {
    if (raw.categories !== "rewrites" && raw.categories.length === 0) continue;
    const key = normalizeCommand(raw.command);
    const existing = merged.get(key);
    if (existing === undefined) {
      merged.set(key, {
        categories: raw.categories === "rewrites" ? "rewrites" : [...raw.categories],
        sources: [raw.source],
        note: raw.note ?? null,
        order: merged.size,
      });
    } else {
      existing.sources.push(raw.source);
    }
  }
  const rank = (sources: readonly Source[]): number =>
    Math.min(...sources.map((s) => SOURCE_RANKS[s.kind]));

  const excluded: Excluded[] = [];
  const usable: {
    command: string;
    categories: Category[];
    sources: Source[];
    note: string | null;
    order: number;
  }[] = [];
  for (const [command, entry] of merged) {
    if (touchesMachine(command)) {
      excluded.push({
        command,
        reason: "プロジェクトの外（マシン全体）に入れるので、Okloom は動かさない",
        sources: entry.sources,
      });
    } else if (entry.categories === "rewrites") {
      excluded.push({
        command,
        reason: REWRITES_REASON,
        sources: entry.sources,
      });
    } else {
      usable.push({ command, ...entry, categories: entry.categories });
    }
  }

  // 種類ごとに、いちばん優先の場所で見つけたものだけを使う
  const best = new Map<Category, number>();
  for (const entry of usable) {
    for (const category of entry.categories) {
      best.set(
        category,
        Math.min(best.get(category) ?? Number.POSITIVE_INFINITY, rank(entry.sources)),
      );
    }
  }
  let chosen = usable.filter((entry) =>
    entry.categories.some((c) => rank(entry.sources) === best.get(c)),
  );
  const drop = (entry: (typeof usable)[number], reason: string): void => {
    chosen = chosen.filter((c) => c !== entry);
    excluded.push({ command: entry.command, reason, sources: entry.sources });
  };
  // 依存のインストールは 1 つだけ。スタック（lock ファイル）から決まるものと同じものを選ぶ
  const installs = chosen.filter((c) => c.categories.includes("install"));
  const install = installs.find((c) => c.sources.some((s) => s.kind === "stack")) ?? installs[0];
  for (const entry of installs) {
    if (entry !== install) {
      drop(entry, `依存のインストールは 1 つにする（${install?.command} を使う）`);
    }
  }
  // E2E のコマンドを頭に含む check（`pytest` と `pytest tests/e2e`）は、E2E まで動かすので check に入れない
  const words = (command: string): string[] => command.split(" ");
  for (const entry of chosen.filter((c) => stageOf(c.categories) === "check")) {
    const e2e = chosen.find(
      (c) =>
        stageOf(c.categories) === "e2e" &&
        words(c.command).length > words(entry.command).length &&
        words(entry.command).every((w, i) => words(c.command)[i] === w),
    );
    if (e2e !== undefined) {
      drop(entry, `E2E（${e2e.command}）まで動かすので、check に入れない`);
    }
  }
  for (const entry of usable) {
    if (chosen.includes(entry) || excluded.some((e) => e.command === entry.command)) continue;
    const winners = chosen
      .filter((c) => c.categories.some((x) => entry.categories.includes(x)))
      .flatMap((c) => c.sources.filter((s) => SOURCE_RANKS[s.kind] === rank(c.sources)))
      .map((s) => s.kind);
    excluded.push({
      command: entry.command,
      reason: `同じ種類（${entry.categories.join("・")}）のコマンドを優先の高い場所（${[...new Set(winners)].join("・")}）で見つけたので使わない`,
      sources: entry.sources,
    });
  }

  const stageOrder: Record<Stage, number> = { setup: 0, check: 1, e2e: 2 };
  const mobile = project.mobile.length > 0;
  const candidates: Candidate[] = chosen
    .map((entry) => {
      const stage = stageOf(entry.categories);
      const platform = mobile && stage === "e2e" ? platformOfCommand(entry.command) : null;
      return {
        command: entry.command,
        stage,
        categories: entry.categories,
        sources: entry.sources,
        note: entry.note,
        order: entry.order,
        ...(platform === null ? {} : { platform }),
      };
    })
    .sort(
      (a, b) =>
        stageOrder[a.stage] - stageOrder[b.stage] ||
        Number(b.categories.includes("install")) - Number(a.categories.includes("install")) ||
        a.order - b.order,
    )
    .map(({ order: _, ...candidate }) => candidate);
  if (options.declared === true) {
    candidates.push(...declaredCandidates(view, project.path, candidates, excluded, notes));
  }
  candidates.sort((a, b) => stageOrder[a.stage] - stageOrder[b.stage]);
  return { path: project.path, candidates, excluded, notes };
}

/**
 * 作業役が `okloom-commands.json` に書いたコマンドを、ほかの場所で何も見つからなかった段にだけ候補にする
 * （docs/decisions.md「#346」）。本番に触れるもの・マシン全体に入れるものは外す
 */
function declaredCandidates(
  view: RepoView,
  projectPath: string,
  found: readonly Candidate[],
  excluded: Excluded[],
  notes: string[],
): Candidate[] {
  const file = joinPath(projectPath, SCAFFOLD_COMMANDS_FILE);
  const text = view.read(file);
  if (text === null) return [];
  const parsed = parseScaffoldCommands(text);
  if (!parsed.ok) {
    notes.push(`${file} を読めないので使わない（${parsed.reason}）`);
    return [];
  }
  const out: Candidate[] = [];
  for (const stage of DECLARED_STAGES) {
    const declared = parsed.value[stage];
    if (declared.length === 0) continue;
    for (const entry of declared) {
      const source: Source = { kind: "declared", file, detail: declaredDetail(entry) };
      if (found.some((c) => c.stage === stage)) {
        excluded.push({
          command: entry.command,
          reason: `${stage} のコマンドをほかの場所で見つけたので、作業役の宣言は使わない`,
          sources: [source],
        });
      } else if (productionCommandsIn(entry.command).length > 0) {
        excluded.push({
          command: entry.command,
          reason: "本番に触れるコマンドなので、Okloom は動かさない",
          sources: [source],
        });
      } else if (touchesMachine(entry.command)) {
        excluded.push({
          command: entry.command,
          reason: "プロジェクトの外（マシン全体）に入れるので、Okloom は動かさない",
          sources: [source],
        });
      } else {
        out.push({
          command: entry.command,
          stage,
          categories: [stage === "setup" ? "setup" : stage],
          sources: [source],
          note: null,
        });
      }
    }
  }
  return out;
}

/** すべてのプロジェクトの候補を決める。CI の定義はルートの `.github/workflows/` から読む */
export function discoverCommands(
  view: RepoView,
  stack: StackFile,
  options: DiscoverOptions = {},
): ProjectCommands[] {
  const ciCommands: CiCommand[] = [];
  for (const file of view.files) {
    if (/^\.github\/workflows\/[^/]+\.ya?ml$/.test(file)) {
      ciCommands.push(...parseWorkflow(file, view.read(file) ?? ""));
    }
  }
  return stack.projects.map((project) => discoverProject(view, project, ciCommands, options));
}

export { sourceText };
