/**
 * `okloom init`：利用者のリポジトリのスタックを検出し、利用者に確認してもらう（docs/decisions.md「M3 #90」）。
 *
 * 1. `okloom init`：検出（stack-detect.ts）して、根拠つきで表示し、`.okloom/stack.json` に書き出す（未確認）
 * 2. 利用者が表示とファイルを見て、違うところを直す（`"status": "manual"` と `"value"` で書く）
 * 3. `okloom init --confirm`：ファイルの形を確かめ、食い違いが残っていなければ `confirmedAt` を入れて確定する
 *
 * すでにファイルがあれば上書きせず、いま検出した結果との違いを表示する（`--force` で作り直す）。
 * 書くのは `.okloom/stack.json` だけで、コミット・ブランチ・PR は作らない。
 */
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Output } from "./cli.ts";
import {
  conflictsOf,
  diffStacks,
  type Evidence,
  type Item,
  type Project,
  readStackFile,
  STACK_FILE,
  STACK_FILE_VERSION,
  type StackFile,
  showValue,
  type Value,
  writeStackFile,
} from "./stack.ts";
import { detectStacks, repoViewOf } from "./stack-detect.ts";

export const INIT_HELP = `使い方: okloom init [オプション]

リポジトリから、プロジェクトごとに言語・版・フレームワーク・DB・パッケージマネージャ・ツールを
検出し、根拠（どのファイルのどの記述か）と一緒に表示して ${STACK_FILE} に書き出す。
見つからないものは「不明」、根拠どうしが食い違うものは「食い違い」と示し、推測で埋めない。
書くのはこのファイルだけで、コミット・ブランチ・PR は作らない。

確認の流れ:
  1. okloom init で検出し、${STACK_FILE} を作る（未確認）
  2. 表示とファイルを見て、違う値を直す。値は {"status": "manual", "value": "..."} と書く。
     要らないプロジェクトや項目は消し、足りない項目は足す。食い違いは必ず直す
  3. okloom init --confirm で確定する。後の段（コマンドの発見など）は確定した結果を読む
すでに ${STACK_FILE} があれば上書きせず、いま検出した結果との違いを表示する。

終了コード: 0 = 書いた・確定した・違いを表示した、1 = 失敗した（確定では、食い違いが残っているときも）

オプション:
  --root <dir>   検出するディレクトリ（既定は今のディレクトリ）。git のリポジトリなら、
                 追跡しているファイルと、無視していない新しいファイルだけを見る
  --confirm      ${STACK_FILE} の形を確かめ、食い違いがなければ確定する
  --force        すでにある ${STACK_FILE} を作り直す（人が直した値は消える）
  --dry-run      書かずに表示だけする
  --json         表の代わりに、検出した結果を ${STACK_FILE} と同じ形の JSON で出す
  -h, --help     この説明を表示する
`;

function evidenceText(evidence: readonly Evidence[]): string {
  return evidence.map((e) => `${e.file}: ${e.detail}`).join(" / ");
}

function valueLines(value: Value, indent: string): string[] {
  if (value.status === "detected" && value.evidence.length > 0) {
    return [`${indent}根拠: ${evidenceText(value.evidence)}`];
  }
  if (value.status === "conflict") {
    return value.candidates.map((c) => `${indent}- ${c.value}（${evidenceText(c.evidence)}）`);
  }
  return [];
}

function itemLines(label: string, item: Item, indent: string): string[] {
  const lines = [`${indent}${label} ${item.name}: ${showValue(item.version)}`];
  const versionLines = valueLines(item.version, `${indent}    `);
  lines.push(...versionLines);
  if (versionLines.length === 0 && item.evidence.length > 0) {
    lines.push(`${indent}    根拠: ${evidenceText(item.evidence)}`);
  }
  return lines;
}

function itemsLines(label: string, items: readonly Item[], indent: string): string[] {
  if (items.length === 0) {
    return [`${indent}${label}: 不明（見つからない）`];
  }
  return items.flatMap((item) => itemLines(label, item, indent));
}

/** 検出した結果を、人が読む文章にする */
export function formatProjects(projects: readonly Project[], warnings: readonly string[]): string {
  const lines: string[] = [];
  for (const project of projects) {
    lines.push(`プロジェクト ${project.path}`);
    if (project.workspaces.length > 0) {
      lines.push(`  workspaces: ${project.workspaces.join(", ")}`);
    }
    if (project.unsupported.length > 0) {
      lines.push(`  対応していないスタックの印: ${project.unsupported.join(", ")}`);
    }
    if (project.stacks.length === 0) {
      lines.push(
        "  言語・版・フレームワーク・パッケージマネージャ: 不明（対応しているスタックが見つからない）",
      );
    }
    for (const stack of project.stacks) {
      lines.push(`  [${stack.ecosystem}]`);
      if (stack.runtime !== null) {
        lines.push(...itemLines("実行環境", stack.runtime, "    "));
      }
      lines.push(...itemLines("言語", stack.language, "    "));
      const pm = stack.packageManager;
      lines.push(`    パッケージマネージャ: ${showValue(pm.name)}（版: ${showValue(pm.version)}）`);
      lines.push(...valueLines(pm.name, "        "));
      lines.push(...valueLines(pm.version, "        "));
      lines.push(...itemsLines("フレームワーク", stack.frameworks, "    "));
      lines.push(...itemsLines("ツール", stack.tools, "    "));
    }
    lines.push(...itemsLines("DB", project.databases, "  "));
    lines.push("");
  }
  if (warnings.length > 0) {
    lines.push("読み飛ばしたもの:");
    lines.push(...warnings.map((w) => `  - ${w}`));
    lines.push("");
  }
  return lines.join("\n");
}

function confirm(root: string, output: Output, now: Date): number {
  const read = readStackFile(root);
  if (!read.ok) {
    output.stderr(`okloom init: ${read.reason}\n`);
    return 1;
  }
  const conflicts = conflictsOf(read.value);
  if (conflicts.length > 0) {
    output.stderr(
      `okloom init: 食い違いが残っているので確定しません。${STACK_FILE} で次の値を {"status": "manual", "value": "..."} か {"status": "unknown"} に直してください:\n${conflicts.map((c) => `  - ${c}\n`).join("")}`,
    );
    return 1;
  }
  writeStackFile(root, { ...read.value, confirmedAt: now.toISOString() });
  output.stdout(
    `${formatProjects(read.value.projects, [])}${STACK_FILE} を確定しました（${now.toISOString()}）。\n`,
  );
  return 0;
}

/** `okloom init` の本体。now はテストで差し替える */
export function initCommand(
  args: readonly string[],
  output: Output,
  now: () => Date = () => new Date(),
): number {
  let values: {
    root?: string;
    confirm?: boolean;
    force?: boolean;
    "dry-run"?: boolean;
    json?: boolean;
    help?: boolean;
  };
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        root: { type: "string" },
        confirm: { type: "boolean" },
        force: { type: "boolean" },
        "dry-run": { type: "boolean" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    output.stderr(
      `okloom init: ${error instanceof Error ? error.message : String(error)}\n\n${INIT_HELP}`,
    );
    return 1;
  }
  if (values.help === true) {
    output.stdout(INIT_HELP);
    return 0;
  }
  const root = resolve(values.root ?? ".");
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    output.stderr(`okloom init: ディレクトリがありません: ${root}\n`);
    return 1;
  }
  if (values.confirm === true) {
    if (values.force === true || values["dry-run"] === true || values.json === true) {
      output.stderr("okloom init: --confirm は --force・--dry-run・--json と一緒に使えません\n");
      return 1;
    }
    return confirm(root, output, now());
  }

  const detection = detectStacks(repoViewOf(root));
  const file: StackFile = {
    version: STACK_FILE_VERSION,
    detectedAt: now().toISOString(),
    confirmedAt: null,
    projects: detection.projects,
    warnings: detection.warnings,
  };
  const existing = existsSync(resolve(root, STACK_FILE)) ? readStackFile(root) : null;
  const write = values["dry-run"] !== true && (existing === null || values.force === true);

  if (values.json === true) {
    output.stdout(`${JSON.stringify(file, null, 2)}\n`);
  } else {
    output.stdout(formatProjects(detection.projects, detection.warnings));
  }
  const say = values.json === true ? output.stderr : output.stdout;

  if (existing !== null && values.force !== true) {
    if (!existing.ok) {
      say(`${existing.reason}\n直すか、--force で作り直してください。\n`);
      return 1;
    }
    const diff = diffStacks(existing.value.projects, detection.projects);
    const state =
      existing.value.confirmedAt === null ? "未確認" : `${existing.value.confirmedAt} に確定`;
    say(
      diff.length === 0
        ? `${STACK_FILE}（${state}）と、いま検出した結果に違いはありません。\n`
        : `${STACK_FILE}（${state}）は上書きしません。いま検出した結果との違い（人が直した値は除く）:\n${diff.map((d) => `  ${d}\n`).join("")}作り直すなら --force を付けてください。\n`,
    );
    return 0;
  }
  if (!write) {
    say(`--dry-run なので ${STACK_FILE} は書きません。\n`);
    return 0;
  }
  writeStackFile(root, file);
  const conflicts = conflictsOf(file);
  say(
    `${STACK_FILE} に書きました（未確認）。違う値を直し、okloom init --confirm で確定してください。${
      conflicts.length > 0
        ? `\n食い違いが ${conflicts.length} 件あります。確定の前に直してください。`
        : ""
    }\n`,
  );
  return 0;
}
