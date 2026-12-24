/**
 * スタックの検出結果の形と、確認した結果のファイル（`.okloom/stack.json`）の読み書き（docs/decisions.md「M3 #90」）。
 *
 * `okloom init` が検出（stack-detect.ts）した結果をこの形で書き出し、利用者がファイルを直して
 * `okloom init --confirm` で確定する。後の段（コマンドの発見・スタックパック・プロジェクト層）は
 * `readStackFile` で読む。値はどれも、根拠のある検出（detected）・人が書いた値（manual）・見つからない（unknown）・
 * 根拠どうしが食い違う（conflict）のどれかで、推測で埋めない。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** ファイルの形の版。形を変えたら上げる */
export const STACK_FILE_VERSION = 1;

/** 確認した結果の置き場所（init をかけたディレクトリからの相対パス） */
export const STACK_FILE = ".okloom/stack.json";

/** 根拠：どのファイルのどの記述か。file は init をかけたディレクトリからの相対パス（区切りは `/`） */
export type Evidence = {
  readonly file: string;
  readonly detail: string;
};

/** 1 つの値。名前や版など */
export type Value =
  | { readonly status: "detected"; readonly value: string; readonly evidence: readonly Evidence[] }
  | { readonly status: "manual"; readonly value: string }
  | { readonly status: "unknown" }
  | {
      readonly status: "conflict";
      readonly candidates: readonly {
        readonly value: string;
        readonly evidence: readonly Evidence[];
      }[];
    };

/** 名前のあるもの（実行環境・言語・フレームワーク・ツール・DB）。evidence が空なら人が足したもの */
export type Item = {
  readonly name: string;
  readonly version: Value;
  readonly evidence: readonly Evidence[];
};

/**
 * エコシステム。node と python は検出する。other は、検出の対象でない言語（Go など）を人が書いて確定するときだけ使い、
 * 言語の名前は language.name に書く。後の段は other を「パックのない言語」として扱い、言語ごとの知識に頼らない
 * （docs/decisions.md「#346」）
 */
export const ECOSYSTEMS = ["node", "python", "other"] as const;
export type Ecosystem = (typeof ECOSYSTEMS)[number];

/**
 * 1 つのエコシステム（Node.js・Python・人が書いたほかの言語）の構成。
 * - runtime：言語と別に実行環境の版があるもの（Node.js）。Python は null（言語の版がインタプリタの版）
 * - language：typescript・javascript・python のどれか（人が直せば別の名前も入る）
 * - packageManager：名前と版（npm・pnpm・yarn・bun・uv・poetry・pipenv・pdm・pip）
 * - frameworks・tools：依存から見つけたもの（tools はテスト・lint・型・E2E の道具）
 */
export type Stack = {
  readonly ecosystem: Ecosystem;
  readonly runtime: Item | null;
  readonly language: Item;
  readonly packageManager: { readonly name: Value; readonly version: Value };
  readonly frameworks: readonly Item[];
  readonly tools: readonly Item[];
};

/**
 * 人が決めたコマンドの受け持つ段（docs/decisions.md「#409」）。setup：依存のインストールなどの準備、check：型・lint・
 * フォーマットの確認・テスト、e2e：E2E、skip：Okloom では使わない（デプロイの後片付けなど、確かめでないもの）
 */
export const COMMAND_STAGES = ["setup", "check", "e2e", "skip"] as const;
export type CommandStage = (typeof COMMAND_STAGES)[number];

/**
 * 人が `.okloom/stack.json` に書くコマンド。Okloom が種類を決められなかったコマンドの種類を決めるか、見つからなかった
 * コマンドを足す。evidence は E2E が結果を書く場所（プロジェクトからの相対パス。ディレクトリは `/` で終わる）
 */
export type ManualCommand = {
  readonly command: string;
  readonly stage: CommandStage;
  readonly evidence?: readonly string[];
};

/**
 * 1 つのプロジェクト。path は init をかけたディレクトリからの相対パス（そのディレクトリなら `.`）。
 * workspaces は、このプロジェクトに含まれる子のパッケージ（npm の workspaces・まとめた部品）のパス。
 * unsupported は、Okloom が道具の知識を持たない言語の印のファイル（`go.mod` など）。使えないという意味ではない（名前は
 * 前の版の stack.json と合わせるために残している）。
 */
export type Project = {
  readonly path: string;
  readonly stacks: readonly Stack[];
  readonly databases: readonly Item[];
  /**
   * クラウドの印（docs/decisions.md「M7 #233」）：クラウドの SDK・関数の枠組み・エミュレーター・配置の道具
   * （aws-sdk・aws-sam・serverless・functions-framework・firebase・azure-functions・cloudflare-workers・moto・
   * localstack など）。依存と、プロジェクトの直下のファイル（SAM の template.yaml・wrangler.toml など）から見つける。
   * 前の版の stack.json にはないので、読むときはないものを空とみなす
   */
  readonly cloud: readonly Item[];
  /**
   * デスクトップの印（docs/decisions.md「M7 #234」）：デスクトップアプリの枠組み（electron・tauri・neutralino・
   * nwjs・wails・flutter・qt・wxpython・toga・kivy・flet・tkinter・pywebview）。依存と、プロジェクトのファイル
   * （Electron Forge の forge.config.*・Tauri の src-tauri/tauri.conf.json など）から見つける。
   * 前の版の stack.json にはないので、読むときはないものを空とみなす
   */
  readonly desktop: readonly Item[];
  /**
   * スマホの印（docs/decisions.md「M7 #235」）：スマホのアプリの枠組みと E2E の道具（react-native・expo・flutter・
   * android（ネイティブ）・ios（ネイティブ）・xtool・capacitor・nativescript・maui・kotlin-multiplatform・maestro・
   * detox・appium など）。依存と、プロジェクトの下のファイル（AndroidManifest.xml・Xcode のプロジェクト・
   * Flutter の pubspec.yaml と android/・ios/ など）から見つける。前の版の stack.json にはないので、読むときは
   * ないものを空とみなす
   */
  readonly mobile: readonly Item[];
  readonly workspaces: readonly string[];
  readonly unsupported: readonly string[];
  /** 人が決めたコマンド（docs/decisions.md「#409」）。検出では書かない */
  readonly commands?: readonly ManualCommand[];
};

/** `.okloom/stack.json` の中身 */
export type StackFile = {
  readonly version: typeof STACK_FILE_VERSION;
  /** 検出した時刻（ISO 8601） */
  readonly detectedAt: string;
  /** `okloom init --confirm` で確定した時刻。未確認なら null */
  readonly confirmedAt: string | null;
  readonly projects: readonly Project[];
  /** 検出のときに読めなかったファイルなど（読み飛ばしたもの） */
  readonly warnings: readonly string[];
};

type Result<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

class ShapeError extends Error {}

function fail(path: string, message: string): never {
  throw new ShapeError(`${path}: ${message}`);
}

function readEvidence(value: unknown, path: string): Evidence[] {
  if (!Array.isArray(value)) {
    fail(path, "配列ではありません");
  }
  return value.map((entry, i) => {
    if (!isObject(entry) || !nonEmptyString(entry.file) || typeof entry.detail !== "string") {
      fail(`${path}[${i}]`, "file（文字列）と detail（文字列）がありません");
    }
    return { file: entry.file, detail: entry.detail };
  });
}

function readValue(value: unknown, path: string): Value {
  if (!isObject(value)) {
    fail(path, "オブジェクトではありません");
  }
  switch (value.status) {
    case "detected":
      if (!nonEmptyString(value.value)) {
        fail(`${path}.value`, "空でない文字列ではありません");
      }
      return {
        status: "detected",
        value: value.value,
        evidence: readEvidence(value.evidence, `${path}.evidence`),
      };
    case "manual":
      if (!nonEmptyString(value.value)) {
        fail(`${path}.value`, "空でない文字列ではありません");
      }
      return { status: "manual", value: value.value };
    case "unknown":
      return { status: "unknown" };
    case "conflict": {
      if (!Array.isArray(value.candidates)) {
        fail(`${path}.candidates`, "配列ではありません");
      }
      const candidates = value.candidates.map((candidate, i) => {
        const at = `${path}.candidates[${i}]`;
        if (!isObject(candidate) || !nonEmptyString(candidate.value)) {
          fail(at, "value（空でない文字列）がありません");
        }
        return {
          value: candidate.value,
          evidence: readEvidence(candidate.evidence, `${at}.evidence`),
        };
      });
      return { status: "conflict", candidates };
    }
    default:
      return fail(`${path}.status`, "detected・manual・unknown・conflict のどれでもありません");
  }
}

function readItem(value: unknown, path: string): Item {
  if (!isObject(value) || !nonEmptyString(value.name)) {
    fail(path, "name（空でない文字列）がありません");
  }
  return {
    name: value.name,
    version: readValue(value.version, `${path}.version`),
    evidence: readEvidence(value.evidence ?? [], `${path}.evidence`),
  };
}

function readItems(value: unknown, path: string): Item[] {
  if (!Array.isArray(value)) {
    fail(path, "配列ではありません");
  }
  return value.map((item, i) => readItem(item, `${path}[${i}]`));
}

function readStrings(value: unknown, path: string): string[] {
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
    fail(path, "文字列の配列ではありません");
  }
  return value;
}

function readStack(value: unknown, path: string): Stack {
  if (!isObject(value)) {
    fail(path, "オブジェクトではありません");
  }
  const ecosystem = value.ecosystem;
  if (!ECOSYSTEMS.includes(ecosystem as Ecosystem)) {
    fail(`${path}.ecosystem`, `${ECOSYSTEMS.join("・")} のどれでもありません`);
  }
  const packageManager = value.packageManager;
  if (!isObject(packageManager)) {
    fail(`${path}.packageManager`, "オブジェクトではありません");
  }
  const stack: Stack = {
    ecosystem: ecosystem as Ecosystem,
    runtime: value.runtime === null ? null : readItem(value.runtime, `${path}.runtime`),
    language: readItem(value.language, `${path}.language`),
    packageManager: {
      name: readValue(packageManager.name, `${path}.packageManager.name`),
      version: readValue(packageManager.version, `${path}.packageManager.version`),
    },
    frameworks: readItems(value.frameworks, `${path}.frameworks`),
    tools: readItems(value.tools, `${path}.tools`),
  };
  if (stack.ecosystem === "other") {
    const values = [
      stack.packageManager.name,
      stack.packageManager.version,
      ...[stack.runtime, stack.language, ...stack.frameworks, ...stack.tools].flatMap((item) =>
        item === null ? [] : [item.version],
      ),
    ];
    if (values.some((v) => v.status === "detected" || v.status === "conflict")) {
      fail(
        `${path}.ecosystem`,
        "other は人が書いて確定するものです。値は manual か unknown にしてください（検出の値は入りません）",
      );
    }
  }
  return stack;
}

function readCommands(value: unknown, path: string): ManualCommand[] {
  if (!Array.isArray(value)) {
    fail(path, "配列ではありません");
  }
  return value.map((entry, i) => {
    const at = `${path}[${i}]`;
    if (!isObject(entry) || !nonEmptyString(entry.command) || /[\r\n]/.test(entry.command)) {
      fail(at, "command（1 行の空でない文字列）がありません");
    }
    const command = entry.command.trim();
    if (!COMMAND_STAGES.includes(entry.stage as CommandStage)) {
      fail(
        `${at}.stage`,
        `${COMMAND_STAGES.join("・")} のどれかを書いてください（コマンド: ${command}）。Okloom で使わないなら skip`,
      );
    }
    const stage = entry.stage as CommandStage;
    if (entry.evidence === undefined) return { command, stage };
    if (stage !== "e2e") fail(`${at}.evidence`, "stage が e2e のコマンドにだけ書けます");
    const evidence = readStrings(entry.evidence, `${at}.evidence`);
    for (const place of evidence) {
      if (
        place.trim() === "" ||
        /^([/\\]|[A-Za-z]:)/.test(place) ||
        place.split(/[\\/]/).includes("..") ||
        /^\.?\/*$/.test(place)
      ) {
        fail(`${at}.evidence`, `プロジェクトの中の相対パスにしてください（${place}）`);
      }
    }
    return { command, stage, evidence: evidence.map((p) => p.replace(/^(\.\/)+/, "")) };
  });
}

function readProject(value: unknown, path: string): Project {
  if (!isObject(value) || !nonEmptyString(value.path)) {
    fail(path, "path（空でない文字列）がありません");
  }
  if (!Array.isArray(value.stacks)) {
    fail(`${path}.stacks`, "配列ではありません");
  }
  return {
    path: value.path,
    stacks: value.stacks.map((stack, i) => readStack(stack, `${path}.stacks[${i}]`)),
    databases: readItems(value.databases, `${path}.databases`),
    cloud: value.cloud === undefined ? [] : readItems(value.cloud, `${path}.cloud`),
    desktop: value.desktop === undefined ? [] : readItems(value.desktop, `${path}.desktop`),
    mobile: value.mobile === undefined ? [] : readItems(value.mobile, `${path}.mobile`),
    workspaces: readStrings(value.workspaces ?? [], `${path}.workspaces`),
    unsupported: readStrings(value.unsupported ?? [], `${path}.unsupported`),
    ...(value.commands === undefined
      ? {}
      : { commands: readCommands(value.commands, `${path}.commands`) }),
  };
}

/** JSON として読んだ値を、`.okloom/stack.json` の形として検証する */
export function parseStackFile(value: unknown): Result<StackFile> {
  try {
    if (!isObject(value)) {
      fail("(全体)", "オブジェクトではありません");
    }
    if (value.version !== STACK_FILE_VERSION) {
      fail("version", `${STACK_FILE_VERSION} ではありません（${JSON.stringify(value.version)}）`);
    }
    if (!nonEmptyString(value.detectedAt)) {
      fail("detectedAt", "文字列ではありません");
    }
    if (value.confirmedAt !== null && !nonEmptyString(value.confirmedAt)) {
      fail("confirmedAt", "文字列か null ではありません");
    }
    if (!Array.isArray(value.projects)) {
      fail("projects", "配列ではありません");
    }
    return {
      ok: true,
      value: {
        version: STACK_FILE_VERSION,
        detectedAt: value.detectedAt,
        confirmedAt: value.confirmedAt,
        projects: value.projects.map((project, i) => readProject(project, `projects[${i}]`)),
        warnings: readStrings(value.warnings ?? [], "warnings"),
      },
    };
  } catch (error) {
    if (error instanceof ShapeError) {
      return { ok: false, reason: error.message };
    }
    throw error;
  }
}

/** `<root>/.okloom/stack.json` のパス */
export function stackFilePath(root: string): string {
  return join(root, STACK_FILE);
}

/**
 * 後の段が読むための入り口。ファイルがなければ reason に「ありません」を返す。
 * 確認済みかどうかは `confirmedAt` で見る（未確認の結果を使うかは呼び出し側が決める）。
 */
export function readStackFile(root: string): Result<StackFile> {
  const path = stackFilePath(root);
  if (!existsSync(path)) {
    return { ok: false, reason: `${STACK_FILE} がありません（okloom init で作る）` };
  }
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return {
      ok: false,
      reason: `${STACK_FILE} を JSON として読めません: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const parsed = parseStackFile(json);
  return parsed.ok
    ? parsed
    : { ok: false, reason: `${STACK_FILE} の形が違います: ${parsed.reason}` };
}

export function writeStackFile(root: string, file: StackFile): void {
  const path = stackFilePath(root);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`);
}

/** 食い違いが残っている値の場所（`examples/web-ts の node の実行環境の版` のような文） */
export function conflictsOf(file: StackFile): string[] {
  const out: string[] = [];
  for (const fact of flatten(file.projects)) {
    if (fact.value.status === "conflict") {
      out.push(fact.label);
    }
  }
  return out;
}

/** 値を 1 行の文字列にする（表示と比べるため） */
export function showValue(value: Value): string {
  switch (value.status) {
    case "detected":
      return value.value;
    case "manual":
      return `${value.value}（人が指定）`;
    case "unknown":
      return "不明";
    case "conflict":
      return `食い違い（${value.candidates.map((c) => c.value).join(" / ")}）`;
  }
}

/** 一覧と比べやすいよう、値を場所の名前つきで平らに並べる */
export type Fact = {
  readonly label: string;
  readonly value: Value;
  /** 人が書いた値か、人が足したもの（根拠のないもの） */
  readonly manual: boolean;
};

function fact(label: string, value: Value, manual = false): Fact {
  return { label, value, manual: manual || value.status === "manual" };
}

function itemFacts(prefix: string, item: Item): Fact[] {
  return [fact(`${prefix} ${item.name} の版`, item.version, item.evidence.length === 0)];
}

export function flatten(projects: readonly Project[]): Fact[] {
  const facts: Fact[] = [];
  for (const project of projects) {
    const at = project.path;
    for (const stack of project.stacks) {
      const prefix = `${at} の ${stack.ecosystem}`;
      if (stack.runtime !== null) {
        facts.push(...itemFacts(`${prefix} の実行環境`, stack.runtime));
      }
      facts.push(...itemFacts(`${prefix} の言語`, stack.language));
      facts.push(fact(`${prefix} のパッケージマネージャ`, stack.packageManager.name));
      facts.push(fact(`${prefix} のパッケージマネージャの版`, stack.packageManager.version));
      for (const item of stack.frameworks) {
        facts.push(...itemFacts(`${prefix} のフレームワーク`, item));
      }
      for (const item of stack.tools) {
        facts.push(...itemFacts(`${prefix} のツール`, item));
      }
    }
    for (const item of project.databases) {
      facts.push(...itemFacts(`${at} の DB`, item));
    }
    for (const item of project.cloud) {
      facts.push(...itemFacts(`${at} のクラウド`, item));
    }
    for (const item of project.desktop) {
      facts.push(...itemFacts(`${at} のデスクトップ`, item));
    }
    for (const item of project.mobile) {
      facts.push(...itemFacts(`${at} のスマホ`, item));
    }
  }
  return facts;
}

/**
 * ファイルの結果と、いま検出した結果の違い。人が直した値（manual）は、検出の値と違っても違いとして出さない
 * （人の訂正を検出が覆さない）。
 */
export function diffStacks(saved: readonly Project[], detected: readonly Project[]): string[] {
  const before = new Map(flatten(saved).map((f) => [f.label, f]));
  const after = new Map(flatten(detected).map((f) => [f.label, f]));
  const lines: string[] = [];
  for (const [label, { value }] of after) {
    const old = before.get(label);
    if (old === undefined) {
      lines.push(`+ ${label}: ${showValue(value)}`);
    } else if (!old.manual && showValue(old.value) !== showValue(value)) {
      lines.push(`~ ${label}: ${showValue(old.value)} → ${showValue(value)}`);
    }
  }
  for (const [label, old] of before) {
    if (!after.has(label) && !old.manual) {
      lines.push(`- ${label}: ${showValue(old.value)}`);
    }
  }
  const savedPaths = new Set(saved.map((p) => p.path));
  const detectedPaths = new Set(detected.map((p) => p.path));
  for (const path of detectedPaths) {
    if (!savedPaths.has(path)) {
      lines.push(`+ プロジェクト ${path}`);
    }
  }
  for (const path of savedPaths) {
    if (!detectedPaths.has(path)) {
      lines.push(`- プロジェクト ${path}`);
    }
  }
  return lines;
}
