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
 * 人が確定したスタックの `commands` に書いた種類は、どの場所で見つけたものよりも優先する（docs/decisions.md「#409」）。
 * 種類を決められなかったコマンドは黙って捨てず、`undecided` に根拠と一緒に残して、人に種類を決めてもらう。
 *
 * ファイルを書き換えるコマンド（`--write`・`--fix` など）は check に入れず、外した理由を残す。
 * ここではコマンドを動かさない。動かして確かめるのは readiness.ts。
 */
import { type CiCommand, type CiCommands, ciCommandsOf } from "./ci-commands.ts";
import { parseScript } from "./ci-script.ts";
import { MOBILE_PLATFORMS, type MobilePlatform } from "./config.ts";
import { productionCommandsIn } from "./production-commands.ts";
import { hasUnknownLanguage, nestedProjectDirs } from "./project-markers.ts";
import {
  DECLARED_STAGES,
  declaredDetail,
  parseScaffoldCommands,
  SCAFFOLD_COMMANDS_FILE,
} from "./scaffold-commands.ts";
import type {
  CommandStage,
  Ecosystem,
  Evidence,
  Item,
  ManualCommand,
  Project,
  StackFile,
  Value,
} from "./stack.ts";
import { STACK_FILE } from "./stack.ts";
import type { RepoView } from "./stack-detect.ts";

export { type CiCommand, parseWorkflow } from "./ci-commands.ts";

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
  manual: -1,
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
  /** 人が stack.json に書いた、E2E の証拠の置き場所。書いていなければ付けない */
  readonly evidence?: readonly string[];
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

/** 見つけたが、種類（setup・check・E2E）を決められなかったコマンド（docs/decisions.md「#409」） */
export type Undecided = {
  readonly command: string;
  readonly sources: readonly Source[];
  /** 種類の見当。付かなければ null */
  readonly suggested: Stage | null;
  /** 書いてあるままでは動かせない理由。動かせるなら null */
  readonly blocked: string | null;
  /**
   * 人が種類を決めるまで準備完了にしないか。Okloom が道具の知識を持たない言語のプロジェクトの、CI の定義と Makefile の
   * ものだけ true
   */
  readonly required: boolean;
};

export type ProjectCommands = {
  readonly path: string;
  /** 動かす候補。setup・check・e2e の順で、setup は依存のインストールが先 */
  readonly candidates: readonly Candidate[];
  /** 見つけたが使わないもの（ファイルを書き換える、上の場所の候補を使う、など） */
  readonly excluded: readonly Excluded[];
  /** 種類を決められなかったもの。人が stack.json の commands で決める */
  readonly undecided: readonly Undecided[];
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

/** 本番に触れるコマンドなら、使わない理由（何に当たったかと、代わりにどうするか） */
function productionReason(text: string): string | null {
  const hits = productionCommandsIn(text);
  if (hits.length === 0) return null;
  const found = hits.map((hit) => `${hit.command}: ${hit.rule}`).join("、");
  return `本番に触れるコマンドなので、Okloom は動かさない（${found}）`;
}
const MACHINE_REASON = "プロジェクトの外（マシン全体）に入れるので、Okloom は動かさない";

/** どの段の候補にもしないコマンドなら、その理由 */
function withheldReason(text: string, name: string | null = null): string | null {
  const command = text.trim().toLowerCase();
  const label = (name ?? "").toLowerCase();
  // 本番に触れるコマンド（デプロイなど）は、どの段の候補にもしない（M7 #233）
  const production = productionReason(text);
  if (production !== null) return production;
  // サーバーのスクリプトを起動して動き続けるコマンド（`dart run e2e/sync_server.dart` など）は、パスに e2e があっても
  // 候補にしない（M7 #235。scripts の start・dev と同じ。M7 #234）
  if (/(^|[\s/])[\w.-]*serv(er|e)\.(dart|[cm]?js|ts|py)(\s|$)/.test(command)) {
    return "サーバーを起動して動き続けるので、setup・check・E2E に入れない";
  }
  // 性能のテスト（`npm run perf`・`node e2e/notes.perf.ts`・`pytest-benchmark` など）は、E2E の置き場所にあっても
  // setup・check・e2e の候補にしない。性能の改善のループは設定の perf で別に動かす（#306）
  if (
    /^(perf|bench|benchmarks?)([:_-]|$)/.test(label) ||
    /(^|[\s/._-])(perf|bench|benchmarks?)\.[cm]?[jt]s(\s|$)|\.(perf|bench)\.(py|[cm]?[jt]s)(\s|$)|\bpytest-benchmark\b|--benchmark-only\b/.test(
      command,
    )
  ) {
    return "性能のテストなので、setup・check・E2E に入れない";
  }
  return null;
}

/**
 * コマンドの文から、受け持つものを決める。ファイルを書き換えるなら "rewrites"、どれでもなければ空。
 * 名前（scripts やターゲットの名前）も手がかりにする。
 */
export function classify(text: string, name: string | null = null): Category[] | "rewrites" {
  const command = text.trim().toLowerCase();
  const label = (name ?? "").toLowerCase();
  if (withheldReason(text, name) !== null) return [];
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

/**
 * 仮想の画面の中で動かす `xvfb-run` と、そのオプション（値は引用符で囲んだものも）。外して、中のコマンドで種類を決める（#431）
 */
const XVFB_RUN =
  /^xvfb-run(?:\s+(?:-a?[efnpsw]|--(?:error-file|auth-file|server-num|xauth-protocol|server-args|wait))\s+(?:"[^"]*"|'[^']*'|\S+)|\s+-(?:"[^"]*"|'[^']*'|[^\s"'])*)*\s+/;

/**
 * Okloom が道具の知識を持たない言語のコマンドの種類。オプションとその値（`--tests`・`-p <名前>` など）の中の語は、道具に
 * よって意味が違うので見ない。見るのは、道具の名前とサブコマンド（最初のオプションより前の語）だけにして、同じ道具の
 * コマンドの判定がオプションで変わらないようにする。E2E かどうかは、名前で決めるものなので全体を見る（#409）
 */
function classifyForeign(command: string): Category[] | "rewrites" {
  const parts = command
    .split(/&&|\|\||[;|]/)
    .map((p) => p.trim().replace(XVFB_RUN, "").split(/\s+/));
  if (parts.some((words) => words.some((w) => KNOWN_RUNNERS.has(w) || w === "node"))) {
    return classify(command);
  }
  const whole = classify(command);
  if (whole === "rewrites" || whole.length === 0 || stageOf(whole) !== "check") return whole;
  const heads = parts.map((words) => {
    const option = words.findIndex((w) => w.startsWith("-"));
    return words
      .slice(0, option === -1 ? words.length : option)
      .filter((w, i) => i === 0 || !/[/\\]/.test(w))
      .join(" ");
  });
  return classify(heads.join(" && "));
}

/** 種類を決められなかったコマンドの、段の見当。言語や道具の名前は使わず、どの道具でも同じ意味の語だけで見る */
function suggestStage(command: string): Stage | null {
  const categories = classifyForeign(command);
  if (categories === "rewrites") return null;
  if (categories.length > 0) return stageOf(categories);
  const text = command.toLowerCase();
  // オプション（`--no-restore` など）の中の語は見ない
  const words = (pattern: RegExp): boolean =>
    text
      .split(/\s+/)
      .filter((word) => !word.startsWith("-"))
      .some((word) => word.split(/[:_-]/).some((part) => pattern.test(part)));
  if (/(^|\s)--(check|verify)\b/.test(text) || words(/^(verify|vet|analy[sz]e|check|lint)$/)) {
    return "check";
  }
  if (words(/^(fetch|restore|download|install|deps|bootstrap)$/)) return "setup";
  return null;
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
  /** 候補にも「決めていないコマンド」にもせず、使わないものとして示す理由 */
  readonly withheld?: string;
  /** 書いてあるままでは動かせない理由 */
  readonly blocked?: string;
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
  const production = (name: string, seen: Set<string>): string | null => {
    const reason = productionReason((targets.get(name)?.recipe ?? []).join("\n"));
    if (reason !== null) return reason;
    for (const ref of refsOf(name)) {
      const inner = seen.has(ref) ? null : production(ref, new Set([...seen, ref]));
      if (inner !== null) return inner;
    }
    return null;
  };
  const referenced = new Set<string>();
  for (const name of targets.keys())
    if (production(name, new Set([name])) === null)
      for (const ref of refsOf(name)) referenced.add(ref);
  const out: Raw[] = [];
  for (const [name, entry] of targets) {
    const source: Source = {
      kind: "makefile",
      file,
      detail: `ターゲット ${name}（行 ${entry.line}）`,
    };
    const command = `make ${name}`;
    const deploys = production(name, new Set([name]));
    if (deploys !== null) {
      out.push({ command, categories: [], source, withheld: deploys });
      continue;
    }
    const categories = categoriesOf(name, new Set([name]));
    if (referenced.has(name) && categories !== "rewrites") continue;
    // 種類を決められないターゲットは、空のまま渡して「決めていないコマンド」にする（#409）
    if (categories !== "rewrites" && categories.length === 0) {
      if (entry.recipe.length === 0 && entry.prereqs.length === 0) continue;
      const withheld = withheldReason(entry.recipe.join(" && "), name);
      out.push({ command, categories, source, ...(withheld === null ? {} : { withheld }) });
      continue;
    }
    out.push({ command, categories, source });
  }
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

/**
 * README の、シェルと明記したコードブロックのコマンド（道具の名前では絞らない）。Okloom が道具の知識を持たない言語の
 * プロジェクトで、人に示すためだけに使う（#409）。`console` のブロックは `$ ` で始まる行だけ読む
 */
export function readmeShellCommands(
  text: string,
): { command: string; line: number; blocked?: string }[] {
  const out: { command: string; line: number; blocked?: string }[] = [];
  let fence: string | null = null;
  let kind: "shell" | "console" | null = null;
  let body: { text: string; line: number }[] = [];
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const open = /^\s*(`{3,}|~{3,})\s*([\w-]*)/.exec(line);
    if (fence === null) {
      if (open === null) continue;
      fence = open[1] as string;
      const language = (open[2] ?? "").toLowerCase();
      kind = /^(sh|bash|shell|zsh|powershell|ps1|pwsh|cmd)$/.test(language)
        ? "shell"
        : /^(console|shell-session|sh-session)$/.test(language)
          ? "console"
          : null;
      body = [];
      continue;
    }
    if (line.trim().startsWith(fence)) {
      for (const statement of parseScript(body)) {
        if (statement.fragment) continue;
        const command =
          statement.dir === null ? statement.text : `cd ${statement.dir} && ${statement.text}`;
        out.push({
          command: command.replace(/\s+#.*$/, "").trim(),
          line: statement.line,
          ...(statement.blocked === null ? {} : { blocked: statement.blocked }),
        });
      }
      fence = null;
      continue;
    }
    if (kind === "shell" || (kind === "console" && /^\s*\$\s/.test(line))) {
      body.push({ text: line.trim().replace(/^[$>]\s+/, ""), line: index + 1 });
    }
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

/** E2E のテストを置くディレクトリ（プロジェクトからの相対パス）。浅いものから */
export function e2eDirs(
  view: RepoView,
  projectPath: string,
  workspaces: readonly string[] = [],
): string[] {
  const prefix = projectPath === "." ? "" : `${projectPath}/`;
  // 入れ子のプロジェクト（印のファイルのあるディレクトリ）の中は、そのプロジェクトのもの
  const nested = nestedProjectDirs(view.files, projectPath, workspaces);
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
    const e2e = e2eDirs(view, project.path, project.workspaces).filter((d) =>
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
export type DiscoverOptions = {
  readonly declared?: boolean;
  /** すべてのプロジェクトのパス。中のディレクトリで動く CI のコマンドを、いちばん近いプロジェクトに振り分ける */
  readonly projects?: readonly string[];
  /** CI の定義の中の、候補にしなかったシェルの断片の数 */
  readonly fragments?: CiCommands["fragments"];
};

/** ディレクトリを囲む、いちばん近いプロジェクト。どのプロジェクトの中でもなければ null */
function ownerOf(dir: string, projects: readonly string[]): string | null {
  return (
    projects
      .filter((p) => p === dir || (p === "." ? !dir.startsWith("..") : dir.startsWith(`${p}/`)))
      .sort((a, b) => (b === "." ? 0 : b.length) - (a === "." ? 0 : a.length))[0] ?? null
  );
}

/** どのプロジェクトのディレクトリの中でもない場所で動く CI のコマンド。人に示すためだけに使う（#409） */
export function unownedCiCommands(view: RepoView, stack: StackFile): CiCommand[] {
  const projects = stack.projects.map((p) => p.path);
  return ciCommandsOf(view).commands.filter((c) => ownerOf(c.dir, projects) === null);
}

const HUMAN_SKIP_REASON = "人が使わないと決めた（stage が skip）";

/** 人が stack.json に書いたコマンドを、候補か、動かさないもの（理由付き）にする */
function manualEntry(
  entry: ManualCommand,
  sources: readonly Source[],
): { readonly excluded: Excluded } | { readonly categories: Category[]; readonly stage: Stage } {
  const { command } = entry;
  const stage: CommandStage = entry.stage;
  const drop = (reason: string) => ({ excluded: { command, reason, sources } });
  const production = productionReason(command);
  if (production !== null) return drop(production);
  if (touchesMachine(command)) return drop(MACHINE_REASON);
  if (stage === "skip") return drop(HUMAN_SKIP_REASON);
  const found = classify(command);
  if (stage === "check" && found === "rewrites") return drop(REWRITES_REASON);
  const categories =
    found !== "rewrites" && found.length > 0 && stageOf(found) === stage ? found : [stage];
  return { categories, stage };
}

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
  const projects = options.projects ?? [project.path];
  const unknown = hasUnknownLanguage(project);
  const kindOf = unknown ? classifyForeign : classify;
  for (const ci of ciCommands) {
    if (ownerOf(ci.dir, projects) !== project.path) continue;
    const source: Source = { kind: "ci", file: ci.file, detail: ci.detail };
    const withheld = withheldReason(ci.command);
    const inner = ci.dir !== project.path;
    // 中のディレクトリで動くものは、動かす場所を付けた形で人に示す（#409）
    const command = inner
      ? `cd ${project.path === "." ? ci.dir : ci.dir.slice(project.path.length + 1)} && ${ci.command}`
      : ci.command;
    raws.push({
      command,
      categories: inner || ci.blocked !== undefined ? [] : kindOf(ci.command),
      source,
      ...(withheld === null ? {} : { withheld }),
      ...(ci.blocked === undefined ? {} : { blocked: ci.blocked }),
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
  if (unknown) {
    const count = (options.fragments ?? [])
      .filter((f) => ownerOf(f.dir, projects) === project.path)
      .reduce((sum, f) => sum + f.count, 0);
    if (count > 0) {
      notes.push(
        `CI の定義のシェルの断片（代入・条件・画面への表示など）${count} 行は、コマンドとして扱わない`,
      );
    }
  }

  // 人が種類を決めたコマンド。見つけた場所の根拠も合わせる
  const manual = new Map<string, { entry: ManualCommand; sources: Source[] }>();
  for (const [i, entry] of (project.commands ?? []).entries()) {
    const key = normalizeCommand(entry.command);
    if (manual.has(key)) continue;
    manual.set(key, {
      entry: { ...entry, command: key },
      sources: [{ kind: "manual", file: STACK_FILE, detail: `${project.path} の commands[${i}]` }],
    });
  }
  const undecided = new Map<
    string,
    { sources: Source[]; blocked: string | null; required: boolean }
  >();
  const withheldRaws = new Map<string, { reason: string; sources: Source[] }>();
  const undecide = (raw: Raw, required: boolean): void => {
    const key = normalizeCommand(raw.command);
    const reason = raw.withheld ?? (touchesMachine(raw.command) ? MACHINE_REASON : null);
    if (reason !== null) {
      const existing = withheldRaws.get(key);
      if (existing === undefined) withheldRaws.set(key, { reason, sources: [raw.source] });
      else existing.sources.push(raw.source);
      return;
    }
    const existing = undecided.get(key);
    if (existing !== undefined) existing.sources.push(raw.source);
    else undecided.set(key, { sources: [raw.source], blocked: raw.blocked ?? null, required });
  };

  // 同じコマンドをまとめる（根拠はすべて残す）
  const merged = new Map<
    string,
    { categories: Category[] | "rewrites"; sources: Source[]; note: string | null; order: number }
  >();
  for (const original of raws) {
    const raw = withEvidence(original);
    // 表示した形（証拠のオプションを足した後）で書いても、見つけたままの形で書いても当てる
    const decided =
      manual.get(normalizeCommand(original.command)) ?? manual.get(normalizeCommand(raw.command));
    if (decided !== undefined) {
      decided.sources.push(original.source);
      continue;
    }
    if (raw.categories !== "rewrites" && raw.categories.length === 0) {
      if (raw.source.kind === "ci" || raw.source.kind === "makefile") undecide(raw, unknown);
      continue;
    }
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
  if (unknown && readme !== undefined) {
    for (const { command, line, blocked } of readmeShellCommands(view.read(readme) ?? "")) {
      const key = normalizeCommand(command);
      if (manual.has(key) || merged.has(key)) continue;
      const withheld = withheldReason(command);
      undecide(
        {
          command,
          categories: [],
          source: { kind: "readme", file: readme, detail: `行 ${line}` },
          ...(withheld === null ? {} : { withheld }),
          ...(blocked === undefined ? {} : { blocked }),
        },
        false,
      );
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
    manual?: ManualCommand;
  }[] = [];
  for (const [command, entry] of merged) {
    if (touchesMachine(command)) {
      excluded.push({
        command,
        reason: MACHINE_REASON,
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
  // 人が決めたものには、場所の優先を当てない
  const human: typeof usable = [];
  for (const { entry, sources } of manual.values()) {
    const result = manualEntry(entry, sources);
    if ("excluded" in result) {
      excluded.push(result.excluded);
      continue;
    }
    human.push({
      command: entry.command,
      categories: result.categories,
      sources,
      note: null,
      order: merged.size + human.length,
      manual: entry,
    });
  }
  const drop = (entry: (typeof usable)[number], reason: string): void => {
    chosen = chosen.filter((c) => c !== entry);
    excluded.push({ command: entry.command, reason, sources: entry.sources });
  };
  // 依存のインストールは 1 つだけ。スタック（lock ファイル）から決まるものと同じものを選ぶ
  const installs = chosen.filter((c) => c.categories.includes("install"));
  const humanInstall = human.find((c) => c.categories.includes("install"));
  const install =
    humanInstall ?? installs.find((c) => c.sources.some((s) => s.kind === "stack")) ?? installs[0];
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

  chosen = [...chosen, ...human];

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
        ...(entry.manual?.evidence === undefined ? {} : { evidence: entry.manual.evidence }),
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
  const known = new Set([...candidates, ...excluded].map((c) => c.command));
  for (const [command, { reason, sources }] of withheldRaws) {
    if (!known.has(command)) excluded.push({ command, reason, sources });
  }
  return {
    path: project.path,
    candidates,
    excluded,
    undecided: [...undecided]
      .filter(([command]) => !known.has(command))
      .map(([command, entry]) => ({
        command,
        sources: entry.sources,
        suggested: entry.blocked === null ? suggestStage(command) : null,
        blocked: entry.blocked,
        required: entry.required,
      })),
    notes,
  };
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
      const production = productionReason(entry.command);
      if (found.some((c) => c.stage === stage)) {
        excluded.push({
          command: entry.command,
          reason: `${stage} のコマンドをほかの場所で見つけたので、作業役の宣言は使わない`,
          sources: [source],
        });
      } else if (production !== null) {
        excluded.push({
          command: entry.command,
          reason: production,
          sources: [source],
        });
      } else if (touchesMachine(entry.command)) {
        excluded.push({
          command: entry.command,
          reason: MACHINE_REASON,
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
  const ci = ciCommandsOf(view);
  const projects = stack.projects.map((p) => p.path);
  return stack.projects.map((project) =>
    discoverProject(view, project, ci.commands, { ...options, projects, fragments: ci.fragments }),
  );
}

/** E2E が見つからないときに、最初の E2E の作り方を示す案内（1 文。docs/decisions.md「#432」） */
export const FIRST_E2E_HINT =
  "E2E がまだないなら、okloom init --first-e2e で最初の E2E を作る計画を示す（--run で作って PR にする）";

/**
 * 人が stack.json にコマンドを書くときの案内（1 文）。stage を渡すと、その段の書き方のひな形にする。command は、証拠の場所を
 * 足す E2E のコマンド
 */
export function commandsHowTo(
  projectPath: string,
  stage: Stage | null = null,
  command = "<コマンド>",
  evidence: readonly string[] = ["<結果を書く場所>/"],
): string {
  const example =
    stage === null
      ? '{ "command": "<コマンド>", "stage": "setup か check か e2e か skip" }'
      : JSON.stringify({
          command,
          stage,
          ...(stage === "e2e" ? { evidence } : {}),
        });
  return `${STACK_FILE} のプロジェクト ${projectPath} の commands に ${example} の形で書き、okloom init --commands --run をかけ直す（--confirm のやり直しは要らない）`;
}

/** 種類を決めていないコマンドを、そのまま stack.json に貼れる形にする。見当の付かないものの stage は空 */
export function commandsJson(undecided: readonly Undecided[]): string[] {
  return [
    '"commands": [',
    ...undecided.map(
      (u, i) =>
        `  { "command": ${JSON.stringify(u.command)}, "stage": ${JSON.stringify(u.suggested ?? "")} }${i === undecided.length - 1 ? "" : ","}`,
    ),
    "]",
  ];
}

export { sourceText };
