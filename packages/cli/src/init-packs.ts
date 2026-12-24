/**
 * `okloom init --packs`：確定したスタックに合うスタックパックを選び、推奨設定をどう入れるかの案と、
 * 版ごとの注意点を、出典と古さ付きで示す（docs/decisions.md「M3 #93」）。何も書かない。
 */
import { join } from "node:path";
import type { Output } from "./cli.ts";
import { type FilePlan, planSettings } from "./pack-settings.ts";
import { readStackFile, STACK_FILE } from "./stack.ts";
import {
  type EvaluatedItem,
  type EvaluatedPack,
  evaluateStacks,
  freshnessLabel,
  loadPacks,
  type Note,
  type Source,
  type StackPack,
  statusLabel,
} from "./stack-pack.ts";

export type PacksOptions = {
  readonly root: string;
  readonly json: boolean;
  readonly now: () => Date;
  /** テストで差し替える。既定は同梱のパック */
  readonly packs?: readonly StackPack[];
};

export type ProjectPacks = {
  readonly path: string;
  readonly packs: readonly EvaluatedPack[];
  readonly settings: readonly FilePlan[];
};

function sourceLines(sources: readonly Source[], indent: string): string[] {
  return sources.map((s) => `${indent}出典: ${s.url}（${s.retrievedAt} 取得。${s.title}）`);
}

function show(value: unknown): string {
  return JSON.stringify(value);
}

function filePlanLines(plan: FilePlan): string[] {
  const head =
    plan.action === "create"
      ? `  ${plan.file}（ないので、推奨のキーだけで作る案）`
      : plan.action === "update"
        ? `  ${plan.file}（あるので書き換えず、ないキーを足す案だけを示す）`
        : `  ${plan.file}（読めないので案を作れない: ${plan.unreadableReason}）`;
  const lines = [head];
  for (const { setting, state } of plan.keys) {
    const { item } = setting;
    const key = item.key.join(".");
    const mark =
      state.kind === "same"
        ? `同じ: ${key} = ${show(item.value)}`
        : state.kind === "missing"
          ? `足す: ${key} = ${show(item.value)}`
          : state.kind === "different"
            ? `違う: ${key} はいま ${show(state.current)}、推奨は ${show(item.value)}（書き換えない。変えるかは人が決める）`
            : `案にしない: ${key}（${state.reason}）`;
    lines.push(`    - ${mark}`);
    lines.push(
      `      ${item.description}${item.condition === null ? "" : `（${item.condition}）`}`,
    );
    lines.push(`      ${statusLabel(item.target, setting.status)}`);
    lines.push(...sourceLines(item.sources, "      "));
  }
  if (plan.proposal !== null) {
    lines.push(
      plan.action === "create"
        ? "    案（このファイルを作る）:"
        : "    案（足すキー。ファイルにすでにある表やオブジェクトには、その中に足す）:",
    );
    lines.push(...plan.proposal.split("\n").map((l) => `      ${l}`));
  }
  return lines;
}

function noteLines(note: EvaluatedItem<Note>): string[] {
  const { item, status } = note;
  const skipped = status.kind === "out-of-range" ? "（作業役には渡さない）" : "";
  return [
    `    - ${item.text}`,
    `      ${statusLabel(item.target, status)}${skipped}`,
    ...sourceLines(item.sources, "      "),
  ];
}

/** 人が読む報告 */
export function formatPacks(projects: readonly ProjectPacks[]): string {
  const lines: string[] = [];
  for (const project of projects) {
    lines.push(`プロジェクト ${project.path}`);
    if (project.packs.length === 0) {
      lines.push(
        "  合うスタックパックがありません（なくても進められます。推奨設定と版ごとの注意点は出ません）",
      );
      lines.push("");
      continue;
    }
    for (const e of project.packs) {
      lines.push(`  [${e.ecosystem}] パック ${e.pack.id}（${e.pack.title}）`);
      lines.push(
        e.freshness === null
          ? "    当てはまる項目がありません"
          : `    ${freshnessLabel(e.freshness)}`,
      );
    }
    lines.push("推奨設定:");
    if (project.settings.length === 0) lines.push("  当てはまる推奨設定がありません");
    for (const plan of project.settings) lines.push(...filePlanLines(plan));
    lines.push("版ごとの注意点（okloom run が作業役に渡す）:");
    const notes = project.packs.flatMap((e) => e.notes);
    if (notes.length === 0) lines.push("    当てはまる注意点がありません");
    for (const note of notes) lines.push(...noteLines(note));
    lines.push("");
  }
  lines.push(
    "何も書いていません。案は人が見て入れてください（既存のコードを一斉に書き換えず、変える部分に当てはめる）。",
  );
  return `${lines.join("\n")}\n`;
}

/** 確定した stack.json の各プロジェクトに、パックを当てはめて案を作る */
export function planPacks(
  root: string,
  projects: readonly { path: string; stacks: Parameters<typeof evaluateStacks>[0] }[],
  packs: readonly StackPack[],
  now: Date,
): ProjectPacks[] {
  return projects.map((project) => {
    const evaluated = evaluateStacks(project.stacks, packs, now);
    return {
      path: project.path,
      packs: evaluated,
      settings: planSettings(join(root, project.path), evaluated),
    };
  });
}

export function packsCommand(options: PacksOptions, output: Output): number {
  const read = readStackFile(options.root);
  if (!read.ok) {
    output.stderr(`okloom init: ${read.reason}\n`);
    return 1;
  }
  if (read.value.confirmedAt === null) {
    output.stderr(
      `okloom init: ${STACK_FILE} がまだ確定していません。値を確かめて okloom init --confirm で確定してから、--packs を使ってください\n`,
    );
    return 1;
  }
  let packs: readonly StackPack[];
  try {
    packs = options.packs ?? loadPacks();
  } catch (error) {
    output.stderr(`okloom init: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  const projects = planPacks(options.root, read.value.projects, packs, options.now());
  if (options.json) {
    output.stdout(`${JSON.stringify({ projects }, null, 2)}\n`);
  } else {
    output.stdout(formatPacks(projects));
  }
  return 0;
}
