/**
 * 新規アプリの骨組み（`okloom init --scaffold`。docs/architecture.md 4 章。docs/decisions.md「#346」）の、コマンドの外の部分。
 *
 * 仕組みは言語に依らない。言語ごとの知識（パッケージマネージャ・監査のコマンド・版を日付で絞る設定・check と E2E のまとめ方）は
 * 出典付きのデータとしてスタックパック（`packs/` の `scaffold`）に置き、ここには書かない。パックにない言語も断らず、作業役が
 * 公式のページで調べ、決定論で確かめられない部分を「未確認」（`unverifiedOf`）として人に回す。
 *
 * - 入力の確かめ（`scaffoldTargetOf`）：確定した `.okloom/stack.json` のプロジェクトが 1 つで、アプリのファイルがまだない
 * - 作業役に渡す Issue の欄（`scaffoldSections`）と、骨組みの決まりの節（`scaffoldWorkerSection`）
 * - 依存の版の決め方：パックに書いた環境変数で、公開から 7 日以上たった版にだけ解決させる（`resolutionEnv`）
 * - 検証ゲートが動かす確かめ（`verifyScaffold`）：既存のコマンドの発見（command-discovery.ts。作業役が書いた
 *   `okloom-commands.json` を含む）で setup・check・E2E を見つけて動かし、パックの依存の監査・stack.json の版との
 *   照らし合わせ・E2E の証拠（画面のあるアプリはスクリーンショット）を見る。判定はこのコードがするので、作業役は自分を
 *   判定するチェックを変えられない
 * - 同梱の共通の評価セット（`packages/cli/evals/common/`）を、骨組みのコミットをベースにしてプロジェクトに写す
 * - lock ファイルから直接の依存と版を読み、PR の本文に出典（レジストリの URL）と取得日を付けて載せる
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { detectTarget } from "./baseline.ts";
import { type Candidate, discoverCommands, type ProjectCommands } from "./command-discovery.ts";
import { EVAL_CASE_FILE, EVAL_DIR, EVAL_ISSUE_FILE, parseEvalCase } from "./eval-set.ts";
import type { IssueSections } from "./issue.ts";
import { MARKER_LANGUAGES } from "./project-markers.ts";
import {
  type Executor,
  evidenceOf,
  outcomeOf,
  snapshot,
  trackedFiles,
  verdictLabel,
} from "./readiness.ts";
import { SCAFFOLD_COMMANDS_FILE } from "./scaffold-commands.ts";
import {
  conflictsOf,
  type Item,
  type Project,
  STACK_FILE,
  type Stack,
  type StackFile,
  type Value,
} from "./stack.ts";
import { repoViewOf } from "./stack-detect.ts";
import {
  type LockReader,
  loadPacks,
  type PackScaffold,
  type StackPack,
  selectPacks,
} from "./stack-pack.ts";
import { parseToml, type TomlTable, type TomlValue } from "./toml.ts";
import { reconcileVersions } from "./version-range.ts";

/** 検証ゲートが E2E の証拠を写す置き場所（プロジェクトのディレクトリからの相対パス）。ランナーが組む設定の e2e.evidence */
export const SCAFFOLD_EVIDENCE_DIR = "okloom-scaffold-evidence/";

/** 依存を、公開からこの日数以上たった版にだけ解決させる（リポジトリの決まり「公開から 7 日以上」と同じ） */
export const DEPENDENCY_AGE_DAYS = 7;

/** 写した共通の評価セットの事例の ID の頭 */
export const COMMON_EVAL_PREFIX = "common-";

/** 同梱の共通の評価セットの置き場所（src からも dist からも `packages/cli/evals/common/`） */
export const COMMON_EVALS_DIR = fileURLToPath(new URL("../evals/common/", import.meta.url));

/** スタックに当てはまるパックの骨組みの知識 */
export type ScaffoldKnowledge = {
  readonly packId: string;
  readonly scaffold: PackScaffold;
};

export type ScaffoldTarget = {
  readonly project: Project;
  readonly stack: Stack;
  /** パッケージマネージャの名前（人が書いた値。なければ null） */
  readonly manager: string | null;
  /** 当てはまるパックの知識。パックにない言語・パッケージマネージャは null（作業役が調べ、未確認として人に回す） */
  readonly knowledge: ScaffoldKnowledge | null;
};

/** 値の文字（人が書いた値か、根拠のある検出）。ないなら null */
export function valueText(value: Value): string | null {
  return value.status === "manual" || value.status === "detected" ? value.value : null;
}

/** スタックに当てはまるパックの骨組みの知識（パックが合い、パッケージマネージャが同じもの）。なければ null */
export function scaffoldKnowledgeOf(
  stack: Stack,
  packs: readonly StackPack[] = loadPacks(),
): ScaffoldKnowledge | null {
  const manager = valueText(stack.packageManager.name);
  for (const pack of selectPacks(stack, packs)) {
    if (pack.scaffold !== null && pack.scaffold.packageManager === manager) {
      return { packId: pack.id, scaffold: pack.scaffold };
    }
  }
  return null;
}

/**
 * 骨組みを作れる入力か。確定済み・食い違いがない・プロジェクトが 1 つ・エコシステムが 1 つ・アプリのファイル（プロジェクトの印の
 * ファイルと、パックに書いたアプリのファイル）がまだない。言語とパッケージマネージャでは断らない（パックがなければ
 * knowledge が null）。exists はプロジェクトのディレクトリからの相対パスのファイルがあるか
 */
export function scaffoldTargetOf(
  file: StackFile,
  exists: (path: string) => boolean,
  packs: readonly StackPack[] = loadPacks(),
):
  | { readonly ok: true; readonly value: ScaffoldTarget }
  | { readonly ok: false; readonly problems: string[] } {
  const problems: string[] = [];
  if (file.confirmedAt === null) {
    problems.push(`${STACK_FILE} が確定していません（okloom init --confirm で確定する）`);
  }
  for (const conflict of conflictsOf(file)) problems.push(`食い違いが残っています: ${conflict}`);
  if (file.projects.length !== 1) {
    problems.push(
      `${STACK_FILE} のプロジェクトが ${file.projects.length} 個あります。骨組みはプロジェクト 1 つだけを作ります`,
    );
    return { ok: false, problems };
  }
  const project = file.projects[0] as Project;
  if (project.stacks.length !== 1) {
    problems.push(
      `プロジェクト ${project.path} の構成（stacks）が ${project.stacks.length} 個あります。骨組みは 1 つの言語の構成から作ります`,
    );
    return { ok: false, problems };
  }
  const stack = project.stacks[0] as Stack;
  const appFiles = new Set<string>([
    ...MARKER_LANGUAGES.flatMap((l) => l.markers).filter((name) => !name.includes("*")),
    ...packs.flatMap((pack) => pack.scaffold?.appFiles ?? []),
  ]);
  const found = [
    ...new Set([...project.unsupported, ...[...appFiles].filter((path) => exists(path))]),
  ];
  if (found.length > 0) {
    problems.push(
      `プロジェクト ${project.path} にはすでにアプリのファイル（${found.join("・")}）があります。既存アプリは okloom init --commands から始めてください`,
    );
  }
  return problems.length === 0
    ? {
        ok: true,
        value: {
          project,
          stack,
          manager: valueText(stack.packageManager.name),
          knowledge: scaffoldKnowledgeOf(stack, packs),
        },
      }
    : { ok: false, problems };
}

/** 言語とパッケージマネージャの表示（stack.json の値） */
export function languageLabel(target: ScaffoldTarget): string {
  return `${target.stack.language.name}${target.manager === null ? "" : `（${target.manager}）`}`;
}

function itemLine(label: string, item: Item): string {
  const version = valueText(item.version);
  return `- ${label}: ${item.name}${version === null ? "（版の指定なし）" : ` ${version}`}`;
}

/** stack.json の構成を、人と作業役が読む箇条書きにする */
export function stackSummary(target: ScaffoldTarget): string {
  const { project, stack } = target;
  const lines = [`- プロジェクト: ${project.path}`];
  if (stack.runtime !== null) lines.push(itemLine("実行環境", stack.runtime));
  lines.push(itemLine("言語", stack.language));
  const pmVersion = valueText(stack.packageManager.version);
  lines.push(
    `- パッケージマネージャ: ${target.manager ?? "指定なし"}${pmVersion === null ? "" : ` ${pmVersion}`}`,
  );
  for (const item of stack.frameworks) lines.push(itemLine("フレームワーク", item));
  for (const item of stack.tools) lines.push(itemLine("ツール", item));
  for (const item of project.databases) lines.push(itemLine("DB", item));
  for (const [label, items] of [
    ["クラウド", project.cloud],
    ["デスクトップ", project.desktop],
    ["スマホ", project.mobile],
  ] as const) {
    for (const item of items) lines.push(itemLine(label, item));
  }
  return lines.join("\n");
}

/** 依存を解決してよい最後の時刻（今日の 0 時（UTC）から 7 日前） */
export function resolutionCutoff(now: Date): string {
  const day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return new Date(day - DEPENDENCY_AGE_DAYS * 86_400_000).toISOString().replace(".000Z", "Z");
}

/**
 * 作業役と検証の環境に足す、依存の版を公開から 7 日以上たったものにだけ解決させる設定（decisions.md「#346」）。
 * 環境変数の名前はパックのデータ（npm の npm_config_before・uv の UV_EXCLUDE_NEWER など）。パックがなければ足さず、
 * 作業役が公式のレジストリで公開日を確かめる（未確認として人に回す）
 */
export function resolutionEnv(target: ScaffoldTarget, now: Date): Record<string, string> {
  const cutoff = resolutionCutoff(now);
  const names = target.knowledge?.scaffold.resolutionEnv.names ?? [];
  return Object.fromEntries(names.map((name) => [name, cutoff]));
}

/**
 * 決定論で確かめられず、人が確かめる項目（PR の本文と okloom:needs-human）。パックのない言語では、言語ごとの知識の
 * 出どころが作業役の調べたものになる。discovered はコマンドの発見の結果（作業役の宣言を使ったかを見る）
 */
export function unverifiedOf(target: ScaffoldTarget, discovered: ProjectCommands | null): string[] {
  const out: string[] = [];
  if (target.knowledge === null) {
    out.push(
      `言語ごとの知識のパックがありません（${languageLabel(target)}）。構成・コマンド・依存の版の決め方は、作業役が公式のページで調べたものです`,
    );
    out.push("依存の監査：パックに監査のコマンドがないので、Okloom は動かしていません");
    out.push(
      `依存の版：公開から ${DEPENDENCY_AGE_DAYS} 日以上たった版だけにする絞り込みと、${STACK_FILE} の版と lock ファイルの照らし合わせを、Okloom はしていません`,
    );
  }
  const declared = (discovered?.candidates ?? []).filter((c) =>
    c.sources.some((s) => s.kind === "declared"),
  );
  if (declared.length > 0) {
    out.push(
      `コマンド：${declared.map((c) => `${c.stage} \`${c.command}\``).join("・")} は、作業役が ${SCAFFOLD_COMMANDS_FILE} に書いたものです（出典は下の「作業役が書いたコマンドと出典」）。評価役が中身を判定しましたが、型・lint・テストと E2E を本当に動かしているかを人が確かめてください`,
    );
  }
  return out;
}

/** 作業役と評価役に渡す Issue の欄。Okloom が書いた文と、stack.json・ADR の中身だけで組む */
export function scaffoldSections(
  target: ScaffoldTarget,
  adr: { readonly path: string; readonly text: string } | null,
): IssueSections {
  const screen =
    "E2E は本物のアプリを起動して確かめ、証拠を残す。画面のあるアプリ（Web・デスクトップ・スマホ）はスクリーンショットの画像、画面のないもの（CLI・API・ジョブ）は出力や応答の記録";
  const done = [
    `\`${STACK_FILE}\` の構成（言語・実行環境・フレームワーク・ツール・パッケージマネージャと、書いてある版）で動く、起動できる最小のアプリがある。${STACK_FILE} にない大きな枠組みを足していない${adr === null ? "" : `。ADR（${adr.path}）の決定に合っている`}`,
    "setup（依存のインストールと準備）・check（型チェック・lint・単体テスト）・E2E を、それぞれ 1 コマンドで動かせる。README.md の「コマンド」の節に、3 つのコマンドを書いている",
    "check に型チェック・lint・単体テストが入っていて、単体テストが 1 本以上ある",
    screen,
    "依存は lock ファイルで固定し、依存の監査で既知の脆弱性がない",
    "依存の置き場所・E2E の出力などの生成物は .gitignore に入れ、コミットしていない",
    "本番の認証情報・本番の資源を使っていない",
  ];
  if (target.knowledge === null) {
    done.push(
      `Okloom に言語ごとの知識のパックがないので、作業役が \`${SCAFFOLD_COMMANDS_FILE}\` に setup・check・E2E のコマンドを書いている。check は本当に型チェック・lint・単体テストを、E2E は本当にアプリを起動して確かめていて、出典はその言語や道具の公式のページである`,
    );
  }
  return {
    goal: `技術選定で選んだ構成（\`${STACK_FILE}\`）で、新規アプリの起動できる骨組みを作る。機能は最小でよい。後から Okloom が Issue ごとに機能を足していく土台にする。`,
    reason:
      "PoC の試作は捨てるか作り直す決まりなので、選んだ構成から本番用の骨組みを作り直す。setup・check・E2E がそれぞれ 1 コマンドで動き、E2E が証拠を残せば、Okloom の無人運転のループ（検証ゲートと評価役）に載せられる。",
    done: done.map((line) => `- ${line}`).join("\n"),
    decide: "",
    prerequisites: [
      `これは新規アプリの骨組みで、ベースのコミットにはまだアプリがない（\`${STACK_FILE}\` と ADR などの文書だけ）。`,
      `骨組みが合格したら、Okloom が初期の評価セット（.okloom/evals/）と設定（.okloom/config.json）を足し、PR にして人に回す。作業役は .okloom/ の下を書かない（Okloom の設定なので、検証ゲートと hook が守る）`,
      "",
      `構成（${STACK_FILE}。人が確定した値）:`,
      stackSummary(target),
    ].join("\n"),
    references:
      adr === null
        ? "ADR はない（構成は技術選定で人が確定した stack.json だけ）"
        : `ADR（${adr.path}）:\n${adr.text.trim()}`,
  };
}

/** 出典の箇条（作業役と人が読む） */
function sourceLine(sources: readonly { url: string; retrievedAt: string }[]): string {
  return sources.map((s) => `${s.url}（${s.retrievedAt} 取得）`).join("・");
}

/** 作業役のプロンプトに足す、骨組みの決まりの節（Okloom が書いた文と、パックのデータだけ） */
export function scaffoldWorkerSection(target: ScaffoldTarget, now: Date): string {
  const cutoff = resolutionCutoff(now);
  const knowledge = target.knowledge;
  const declaredForm = `\`${SCAFFOLD_COMMANDS_FILE}\` に \`{"version": 1, "setup": [{"command": "…", "sources": [{"url": "https://…", "title": "…", "retrievedAt": "YYYY-MM-DD"}]}], "check": [ … ], "e2e": [ … ]}\` の形で書く（check と E2E は 1 つずつ。sources は調べた公式のページの URL・題名・取得日）`;
  const specific =
    knowledge === null
      ? [
          `- ${languageLabel(target)} は、Okloom に言語ごとの知識のパック（出典付きのデータ）がない。断らずに作る。プロジェクトの作り方・依存の固定（lock ファイル）・型チェック・lint・単体テスト・E2E・依存の監査の道具は、あなたの知識ではなく公式のページで調べて決める`,
          `- 依存の版は公式のレジストリで調べ、${cutoff} より前に公開された版にする（公開から ${DEPENDENCY_AGE_DAYS} 日以上。Okloom はこの言語の版を日付で絞れない）。lock ファイルで固定する`,
          `- Okloom はこの言語のコマンドを自分で見つけられない。setup（依存のインストール）・check（型チェック・lint・単体テストをまとめた 1 つ）・E2E（1 つ）のコマンドを、${declaredForm}。README.md の「コマンド」の節にも同じコマンドを書く`,
          "- 依存の監査の道具が公式にあれば、check の中で動かす。Okloom はこの言語の監査を動かせないので、PR では監査とコマンドを「未確認」として人に回す",
        ]
      : [
          `- 構成と版は \`${STACK_FILE}\` に従う。版の書いてある項目は、その版（範囲）にする。Okloom は lock ファイルの版と照らし合わせ、外れれば差し戻す`,
          `- そのほかの依存の版は、あなたの知識ではなく公式のレジストリで決める。この環境では ${knowledge.scaffold.resolutionEnv.names.map((n) => `\`${n}\``).join("・")} で、${cutoff} より後に公開された版を選ばない（公開から ${DEPENDENCY_AGE_DAYS} 日以上たった版だけにするため。出典: ${sourceLine(knowledge.scaffold.resolutionEnv.sources)}）。版を手で書くときも、インストールのコマンドで解決させる`,
          `- Okloom は、あなたのコミットから決定論でコマンドを見つけて動かす（okloom init --commands と同じ）。setup → check → 依存の監査（\`${knowledge.scaffold.audit.command}\`。出典: ${sourceLine(knowledge.scaffold.audit.sources)}）→ E2E の順で、どれかが見つからないか落ちれば差し戻す。check と E2E は 1 つずつにまとめる`,
          ...knowledge.scaffold.guidance.text.map((line) => `- ${line}`),
          `- 上のまとめ方の出典（パック ${knowledge.packId}）: ${sourceLine(knowledge.scaffold.guidance.sources)}`,
          `- Okloom が見つけられないコマンドが要るときだけ、${declaredForm}`,
        ];
  return [
    "## 新規アプリの骨組み（Okloom の決まり）",
    "",
    "- この作業は、新規アプリの骨組みを作る。手順は固定しない。公式の生成コマンドを使うかは、あなたが決めてよい。生成したものは、完了条件に合うように直す",
    ...specific,
    "- E2E が作るファイル（スクリーンショット・記録）は、プロジェクトの直下のディレクトリ（`e2e-results/` など）に書き、そのディレクトリを .gitignore に入れる。画面のあるアプリでは、Okloom は E2E が作った画像（.png・.jpg・.webp）がなければ差し戻す",
    `- \`.okloom/\` の下（${STACK_FILE}・評価セット・設定）は書かない。Okloom が骨組みの合格の後に足す`,
  ].join("\n");
}

/** スクリーンショットの画像のファイルの名前 */
export const IMAGE = /\.(png|jpe?g|webp|gif)$/i;

/** 名前を比べる形（大文字小文字と、Python の区切りの `_`・`.`・`-` を同じにする） */
function normalizeName(name: string): string {
  return name.toLowerCase().replace(/[_.]+/g, "-");
}

/** 直接の依存と、lock ファイルで解決した版 */
export type LockedDependency = {
  readonly name: string;
  readonly version: string;
  /** 開発用の依存か */
  readonly dev: boolean;
};

function isTable(value: TomlValue | undefined): value is TomlTable {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function keysOf(value: unknown): string[] {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.keys(value)
    : [];
}

function lockedNpm(projectAbs: string): LockedDependency[] | null {
  const pkg = readJson(join(projectAbs, "package.json"));
  const lock = readJson(join(projectAbs, "package-lock.json"));
  if (pkg === null || lock === null) return null;
  const packages = (lock.packages ?? {}) as Record<string, { version?: unknown }>;
  const out: LockedDependency[] = [];
  for (const [field, dev] of [
    ["dependencies", false],
    ["devDependencies", true],
  ] as const) {
    for (const name of keysOf(pkg[field])) {
      const version = packages[`node_modules/${name}`]?.version;
      if (typeof version === "string") out.push({ name, version, dev });
    }
  }
  return out;
}

/** PEP 508 の依存の文から名前を取り出す */
function requirementName(text: string): string | null {
  const match = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(text);
  return match?.[1] ?? null;
}

function lockedUv(projectAbs: string): LockedDependency[] | null {
  let pyproject: TomlTable;
  let lock: TomlTable;
  try {
    pyproject = parseToml(readFileSync(join(projectAbs, "pyproject.toml"), "utf8"));
    lock = parseToml(readFileSync(join(projectAbs, "uv.lock"), "utf8"));
  } catch {
    return null;
  }
  const versions = new Map<string, string>();
  const packages = lock.package;
  if (Array.isArray(packages)) {
    for (const entry of packages) {
      if (isTable(entry) && typeof entry.name === "string" && typeof entry.version === "string") {
        versions.set(normalizeName(entry.name), entry.version);
      }
    }
  }
  const direct: { name: string; dev: boolean }[] = [];
  const add = (values: TomlValue | undefined, dev: boolean): void => {
    if (!Array.isArray(values)) return;
    for (const value of values) {
      const name = typeof value === "string" ? requirementName(value) : null;
      if (name !== null) direct.push({ name, dev });
    }
  };
  const project = pyproject.project;
  if (isTable(project)) add(project.dependencies, false);
  const groups = pyproject["dependency-groups"];
  if (isTable(groups)) for (const group of Object.values(groups)) add(group, true);
  const tool = pyproject.tool;
  if (isTable(tool) && isTable(tool.uv)) add(tool.uv["dev-dependencies"], true);
  const out: LockedDependency[] = [];
  const seen = new Set<string>();
  for (const { name, dev } of direct) {
    const key = normalizeName(name);
    const version = versions.get(key);
    if (version === undefined || seen.has(key)) continue;
    seen.add(key);
    out.push({ name, version, dev });
  }
  return out;
}

/** lock ファイルから直接の依存と版を読む（読み方はパックの lockReader）。lock ファイルか定義のファイルが読めなければ null */
export function lockedDependencies(
  projectAbs: string,
  reader: LockReader,
): LockedDependency[] | null {
  return reader === "npm" ? lockedNpm(projectAbs) : lockedUv(projectAbs);
}

/** 依存の版の出典（公式のレジストリのページ。URL の形はパックの registryUrl） */
export function registryUrlOf(template: string, dep: LockedDependency): string {
  return template
    .replaceAll(
      "{name}",
      encodeURIComponent(dep.name).replaceAll("%40", "@").replaceAll("%2F", "/"),
    )
    .replaceAll("{version}", encodeURIComponent(dep.version));
}

/**
 * stack.json に版を書いた項目（言語・フレームワーク・ツール）が依存にあれば、lock ファイルで解決した版がその版（範囲）に
 * 入るかを見る。依存にない項目（実行環境・名前の違う道具）は評価役に任せる
 */
export function pinProblems(stack: Stack, locked: readonly LockedDependency[]): string[] {
  if (stack.ecosystem === "other") return [];
  const syntax = stack.ecosystem === "node" ? "node" : "python";
  const byName = new Map(locked.map((dep) => [normalizeName(dep.name), dep]));
  const items = [stack.language, ...stack.frameworks, ...stack.tools];
  const problems: string[] = [];
  for (const item of items) {
    const want = valueText(item.version);
    const dep = byName.get(normalizeName(item.name));
    if (want === null || dep === undefined) continue;
    if (reconcileVersions([want, dep.version], syntax) === null) {
      problems.push(
        `${STACK_FILE} の ${item.name} は ${want} ですが、lock ファイルでは ${dep.version} に解決しています`,
      );
    }
  }
  return problems;
}

/** 画面のあるアプリか（E2E の証拠にスクリーンショットの画像を求める） */
export function hasScreen(projectAbs: string, project: Project): boolean {
  if (project.desktop.length > 0 || project.mobile.length > 0) return true;
  const detected = detectTarget(repoViewOf(projectAbs), { ...project, path: "." });
  return detected.ok && detected.value.target.kind === "web";
}

export type VerifyStage = "setup" | "check" | "e2e";

export type VerifyResult = {
  readonly ok: boolean;
  readonly problems: readonly string[];
  /** E2E の段で写した証拠（プロジェクトのディレクトリからの相対パス） */
  readonly evidence: readonly string[];
};

/** ディレクトリの下のファイル（プロジェクトからの相対パス） */
export function filesUnder(projectAbs: string, entry: string): string[] {
  const abs = join(projectAbs, entry);
  if (!existsSync(abs)) return [];
  if (!statSync(abs).isDirectory()) return [entry];
  return readdirSync(abs, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) =>
      join(e.parentPath, e.name)
        .slice(projectAbs.length + 1)
        .split(/[\\/]/)
        .join("/"),
    );
}

/**
 * 検証ゲートの中で、骨組みを確かめる（`okloom init --scaffold-verify <段>`）。repoTop はリポジトリのルート（stack.json の
 * 置き場所）、projectAbs はプロジェクトのディレクトリ。コマンドはコマンドの発見（作業役が書いた
 * `okloom-commands.json` を含む）から取り、言語ごとの知識はパックのデータから取る。
 * - setup：setup（すべて）。見つからなければ落とす
 * - check：check（ちょうど 1 つ）→ パックの依存の監査 → stack.json の版との照らし合わせ。パックがなければ監査と照らし合わせは
 *   しない（未確認として人に回す。不合格のやり直しには数えない）
 * - e2e：E2E（ちょうど 1 つ）を動かし、作ったファイルを証拠として SCAFFOLD_EVIDENCE_DIR に写す。証拠がない・画面のある
 *   アプリで画像がなければ落とす
 */
export async function verifyScaffold(options: {
  readonly stage: VerifyStage;
  readonly stack: StackFile;
  readonly repoTop: string;
  readonly execute: Executor;
  readonly timeoutMs: number;
  readonly say: (text: string) => void;
  readonly packs?: readonly StackPack[];
}): Promise<VerifyResult> {
  const { stage, stack, repoTop, execute, timeoutMs, say } = options;
  const target = scaffoldTargetOf(stack, () => false, options.packs);
  if (!target.ok) return { ok: false, problems: target.problems, evidence: [] };
  const { project, knowledge } = target.value;
  const projectAbs = join(repoTop, project.path);
  const discovered = discoverCommands(repoViewOf(repoTop), stack, { declared: true })[0];
  const candidates = discovered?.candidates ?? [];
  const of = (s: Candidate["stage"]): Candidate[] => candidates.filter((c) => c.stage === s);
  const problems: string[] = [];
  const run = async (stageLabel: string, command: string): Promise<boolean> => {
    say(`${stageLabel}: ${command}\n`);
    const attempt = await execute(command, projectAbs, timeoutMs);
    const outcome = outcomeOf(attempt);
    say(`  → ${verdictLabel(outcome)}\n`);
    if (outcome === "pass") return true;
    problems.push(
      `${stageLabel} の \`${command}\` が通りません（${verdictLabel(outcome)}${attempt.spawnError === null ? "" : `: ${attempt.spawnError}`}）${attempt.outputTail === "" ? "" : `\n${attempt.outputTail}`}`,
    );
    return false;
  };
  const notes = (discovered?.notes ?? []).map((note) => `（コマンドの発見のメモ: ${note}）`);
  const hint =
    knowledge === null
      ? `${SCAFFOLD_COMMANDS_FILE} に、出典付きで書いてください`
      : `作業役への節の、パック ${knowledge.packId} のまとめ方に従ってください（見つけられない言語の道具なら ${SCAFFOLD_COMMANDS_FILE} に出典付きで書く）`;
  const missing = (label: string): VerifyResult => {
    problems.push(`${label} のコマンドが見つかりません。${hint}${notes.join("")}`);
    return { ok: false, problems, evidence: [] };
  };
  const tooMany = (label: string, found: readonly Candidate[]): void => {
    problems.push(
      `${label} のコマンドが ${found.length} 個見つかりました（${found.map((c) => `\`${c.command}\``).join("・")}）。1 つのコマンドにまとめてください。${hint}`,
    );
  };

  if (stage === "setup") {
    const setup = of("setup");
    if (setup.length === 0) return missing("setup");
    for (const c of setup) {
      if (!(await run("setup", c.command))) break;
    }
    return { ok: problems.length === 0, problems, evidence: [] };
  }

  if (stage === "check") {
    const check = of("check");
    if (check.length === 0) return missing("check");
    if (check.length > 1) tooMany("check", check);
    for (const c of check) await run("check", c.command);
    if (knowledge === null) {
      say("依存の監査: 未確認（言語ごとの知識のパックに監査のコマンドがない。PR で人に回す）\n");
    } else {
      await run("依存の監査", knowledge.scaffold.audit.command);
      const locked = lockedDependencies(projectAbs, knowledge.scaffold.lockReader);
      if (locked === null) {
        problems.push("lock ファイルか依存の定義のファイルを読めません");
      } else {
        problems.push(...pinProblems(target.value.stack, locked));
      }
    }
    return { ok: problems.length === 0, problems, evidence: [] };
  }

  const e2e = of("e2e");
  if (e2e.length === 0) return missing("E2E");
  if (e2e.length > 1) tooMany("E2E", e2e);
  const tracked = trackedFiles(projectAbs);
  const before = snapshot(projectAbs);
  for (const c of e2e) await run("E2E", c.command);
  const made = evidenceOf(before, snapshot(projectAbs), tracked).filter(
    (path) => path !== SCAFFOLD_EVIDENCE_DIR,
  );
  const files = made.flatMap((entry) => filesUnder(projectAbs, entry.replace(/\/$/, "")));
  if (files.length === 0) {
    problems.push("E2E が証拠のファイル（スクリーンショット・記録）を作っていません");
  } else if (hasScreen(projectAbs, project) && !files.some((file) => IMAGE.test(file))) {
    problems.push(
      `画面のあるアプリなのに、E2E がスクリーンショットの画像（.png・.jpg・.webp）を作っていません（作ったもの: ${files.join("、")}）`,
    );
  }
  const copied: string[] = [];
  for (const file of files) {
    const to = join(projectAbs, SCAFFOLD_EVIDENCE_DIR, file);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(join(projectAbs, file), to);
    copied.push(`${SCAFFOLD_EVIDENCE_DIR}${file}`);
  }
  if (copied.length > 0) say(`証拠: ${copied.join("、")}\n`);
  return { ok: problems.length === 0, problems, evidence: copied };
}

/** 同梱の共通の評価セットの事例 1 件 */
export type CommonEvalTemplate = {
  readonly id: string;
  /** 事例のディレクトリ（絶対パス） */
  readonly dir: string;
  readonly title: string;
};

/** 同梱の共通の評価セットの事例を読む（ID の順）。case.json に base を書かない形 */
export function commonEvalTemplates(dir: string = COMMON_EVALS_DIR): CommonEvalTemplate[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .map((id) => {
      const json = readJson(join(dir, id, EVAL_CASE_FILE));
      return { id, dir: join(dir, id), title: typeof json?.title === "string" ? json.title : id };
    });
}

/** 事例の case.json に、ベースのコミットを入れた中身（キーの順は version・title・base・残り） */
export function instantiateCase(template: CommonEvalTemplate, base: string): string {
  const json = readJson(join(template.dir, EVAL_CASE_FILE)) ?? {};
  const { version, title, ...rest } = json;
  return `${JSON.stringify({ version, title, base, ...rest }, null, 2)}\n`;
}

/**
 * 共通の評価セットを、プロジェクトの `.okloom/evals/common-<ID>/` に写す（ベースは骨組みのコミット）。写した事例を
 * 評価セットの形で確かめ、形が違えば例外にする。写したファイル（プロジェクトのディレクトリからの相対パス）を返す
 */
export function installCommonEvals(
  projectAbs: string,
  base: string,
  templates: readonly CommonEvalTemplate[] = commonEvalTemplates(),
): string[] {
  const written: string[] = [];
  for (const template of templates) {
    const caseDir = `${EVAL_DIR}/${COMMON_EVAL_PREFIX}${template.id}`;
    const text = instantiateCase(template, base);
    const body = readFileSync(join(template.dir, EVAL_ISSUE_FILE), "utf8");
    const parsed = parseEvalCase(`${COMMON_EVAL_PREFIX}${template.id}`, JSON.parse(text), body);
    if (parsed.problems.length > 0) {
      throw new Error(
        `同梱の共通の評価セット ${template.id} の形が違います: ${parsed.problems.join("、")}`,
      );
    }
    for (const file of filesUnder(template.dir, ".")) {
      const relativePath = file.replace(/^\.\//, "");
      if (relativePath === EVAL_CASE_FILE) continue;
      const to = join(projectAbs, caseDir, relativePath);
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(join(template.dir, relativePath), to);
      written.push(`${caseDir}/${relativePath}`);
    }
    writeFileSync(join(projectAbs, caseDir, EVAL_CASE_FILE), text);
    written.push(`${caseDir}/${EVAL_CASE_FILE}`);
  }
  return written.sort();
}
