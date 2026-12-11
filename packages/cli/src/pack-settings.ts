/**
 * スタックパックの推奨設定を、利用者のリポジトリにどう入れるかの案（docs/decisions.md「M3 #93」）。
 *
 * 設定ファイルを読んで、推奨のキーごとに「同じ」「ない」「違う値」を見分け、ないキーだけを足す案を作る。
 * すでにある値は書き換えず（違う値は並べて示すだけ）、ファイルを書くこともしない（設定を置いて PR にするのは #94）。
 * ファイルがなければ、推奨のキーだけで作る案にする。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  EvaluatedItem,
  EvaluatedPack,
  JsonValue,
  Setting,
  SettingFormat,
} from "./stack-pack.ts";
import { parseToml, type TomlValue } from "./toml.ts";

/** 1 つのキーの状態 */
export type KeyState =
  | { readonly kind: "same" }
  | { readonly kind: "missing" }
  | { readonly kind: "different"; readonly current: unknown }
  /** 対象の版を外れたので案にしない */
  | { readonly kind: "skipped"; readonly reason: string };

export type KeyPlan = {
  readonly setting: EvaluatedItem<Setting>;
  readonly state: KeyState;
};

/** 1 つの設定ファイルへの案 */
export type FilePlan = {
  /** プロジェクトのディレクトリからのパス */
  readonly file: string;
  readonly format: SettingFormat;
  /**
   * - create：ファイルがないので、推奨のキーだけで作る
   * - update：あるファイルに、ないキーを足す（ほかは変えない）
   * - unreadable：読めないので案を作れない（キーと値だけを示す）
   */
  readonly action: "create" | "update" | "unreadable";
  readonly unreadableReason: string | null;
  readonly keys: readonly KeyPlan[];
  /** 足す案（create ならファイル全体、update ならないキーだけ）。足すものがなければ null */
  readonly proposal: string | null;
};

/**
 * JSON with comments（tsconfig.json・biome.jsonc）を読む。文字列の外の `//`・`/* *\/` の注釈と、
 * `}`・`]` の前の余分な `,` を除いてから JSON.parse にかける
 */
export function parseJsonc(text: string): unknown {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 2;
    } else {
      out += c;
      i++;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 並び順に左右されない比較のための文字列 */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function lookup(root: unknown, key: readonly string[]): { found: boolean; value: unknown } {
  let current: unknown = root;
  for (const part of key) {
    if (!isObject(current) || !(part in current)) return { found: false, value: undefined };
    current = current[part];
  }
  return { found: true, value: current };
}

function keyState(root: unknown, setting: EvaluatedItem<Setting>): KeyState {
  if (setting.status.kind === "out-of-range") {
    return {
      kind: "skipped",
      reason: `${setting.item.target.name} ${setting.status.version} は対象の版 ${setting.item.target.range} を外れている`,
    };
  }
  const { found, value } = lookup(root, setting.item.key);
  if (!found) return { kind: "missing" };
  return canonical(value) === canonical(setting.item.value)
    ? { kind: "same" }
    : { kind: "different", current: value };
}

/** キーの並びと値から、入れ子のオブジェクトを作る */
function nest(
  entries: readonly { key: readonly string[]; value: JsonValue }[],
): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  for (const { key, value } of entries) {
    let current = root;
    for (const part of key.slice(0, -1)) {
      const next = current[part];
      current[part] = isObject(next) ? next : {};
      current = current[part] as Record<string, unknown>;
    }
    const last = key.at(-1);
    if (last !== undefined) current[last] = value;
  }
  return root;
}

const BARE_KEY = /^[A-Za-z0-9_-]+$/;

function tomlKey(part: string): string {
  return BARE_KEY.test(part) ? part : JSON.stringify(part);
}

function tomlValue(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(tomlValue).join(", ")}]`;
  if (isObject(value)) {
    return `{ ${Object.entries(value)
      .map(([k, v]) => `${tomlKey(k)} = ${tomlValue(v)}`)
      .join(", ")} }`;
  }
  return JSON.stringify(value);
}

/** TOML の断片：表ごとにまとめて `[tool.mypy]` と `strict = true` のように書く */
function tomlSnippet(entries: readonly { key: readonly string[]; value: JsonValue }[]): string {
  const tables = new Map<string, string[]>();
  for (const { key, value } of entries) {
    const table = key.slice(0, -1).map(tomlKey).join(".");
    const last = key.at(-1) ?? "";
    const lines = tables.get(table) ?? [];
    lines.push(`${tomlKey(last)} = ${tomlValue(value)}`);
    tables.set(table, lines);
  }
  return [...tables.entries()]
    .map(([table, lines]) => (table === "" ? lines : [`[${table}]`, ...lines]).join("\n"))
    .join("\n\n");
}

function snippet(
  format: SettingFormat,
  entries: readonly { key: readonly string[]; value: JsonValue }[],
): string {
  return format === "json" ? JSON.stringify(nest(entries), null, 2) : tomlSnippet(entries);
}

function readSettingsFile(path: string, format: SettingFormat): unknown {
  const text = readFileSync(path, "utf8");
  return format === "json" ? parseJsonc(text) : (parseToml(text) as TomlValue);
}

/** 1 つのプロジェクトの、パックの推奨設定の案。projectDir はプロジェクトのディレクトリの絶対パス */
export function planSettings(projectDir: string, evaluated: readonly EvaluatedPack[]): FilePlan[] {
  type Group = {
    action: "create" | "update";
    file: string;
    format: SettingFormat;
    settings: EvaluatedItem<Setting>[];
  };
  const groups = new Map<string, Group>();
  for (const e of evaluated) {
    for (const setting of e.settings) {
      const existing = setting.item.files.find((f) => existsSync(join(projectDir, f)));
      const file = existing ?? setting.item.files[0] ?? "";
      const group = groups.get(file) ?? {
        action: existing === undefined ? "create" : "update",
        file,
        format: setting.item.format,
        settings: [],
      };
      group.settings.push(setting);
      groups.set(file, group);
    }
  }
  const plans: FilePlan[] = [];
  for (const { action, file, format, settings } of groups.values()) {
    let root: unknown = {};
    let unreadableReason: string | null = null;
    if (action === "update") {
      try {
        root = readSettingsFile(join(projectDir, file), format);
      } catch (error) {
        unreadableReason = error instanceof Error ? error.message : String(error);
      }
    }
    const keys = settings.map((setting) => ({
      setting,
      state:
        unreadableReason === null
          ? keyState(root, setting)
          : setting.status.kind === "out-of-range"
            ? keyState({}, setting)
            : ({ kind: "missing" } as const),
    }));
    const missing = keys
      .filter((k) => k.state.kind === "missing")
      .map((k) => ({ key: k.setting.item.key, value: k.setting.item.value }));
    plans.push({
      file,
      format,
      action: unreadableReason === null ? action : "unreadable",
      unreadableReason,
      keys,
      proposal: missing.length === 0 ? null : snippet(format, missing),
    });
  }
  return plans.sort((a, b) => a.file.localeCompare(b.file));
}
