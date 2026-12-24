// 配置と公開の道具の一覧（production-tools.json）の読み取りと判定（docs/decisions.md「#418」）。
//
// 道具ごとの知識（止める語・通す語・手元で閉じる形にするオプション・代わりにすること・出典）は、すべてデータに置く。
// このファイルには道具の名前を書かない。使うのは production-commands.ts。
//
// - `unknown: "stop"` の道具（ほとんどの操作が外に届くもの）は、通す語に当たらなければ止める。`"pass"` の道具
//   （手元の作業が主のもの）は、止める語に当たったときだけ止める。
// - 止める語と通す語は、頭から比べて語の多い方を取る。同じ長さなら止める。
// - `"pass"` の道具では、オプションの次の語を値とみた読み方と、みない読み方の両方で判定する。`"stop"` の道具は、
//   分からない語を止めるので、値を取ると分かっているオプションの次の語だけを値とみる。
//
// 一覧を読めないときは、どのコマンドも確かめられないので、すべて止める。
//
// プラグインと CLI はコードを共有できないので、packages/cli/src/ に同じ内容の写しを置く（production-tools.json も。
// 食い違いは scripts/shared-files.test.ts が検出する。正本は plugin/lib/）。

import { readFileSync } from "node:fs";

/** オプションの条件。options のどれかがあるか、args のどれかに当たる語があれば当たる */
export type ToolCondition = {
  readonly options?: readonly string[];
  /** オプションの値がこれに当たるときだけ */
  readonly values?: readonly string[];
  /** オプションの値がこれなら当たらない */
  readonly except?: readonly string[];
  /** オプションを切る値（`--dry-run=none` など）。書かなければ false */
  readonly off?: readonly string[];
  /** サブコマンドの前にあるものだけ */
  readonly global?: boolean;
  /** 語そのものの形 */
  readonly args?: readonly string[];
};

export type ProductionTool = {
  readonly id: string;
  readonly kind: string;
  readonly commands: readonly string[];
  readonly unknown: "stop" | "pass";
  /** サブコマンドがないとき。書かなければ通す */
  readonly bare?: "stop" | "pass";
  /** any なら、語のどこにあっても見る（ビルドの道具のタスク） */
  readonly scan?: "head" | "any";
  readonly valueOptions?: readonly string[];
  /** どのコマンドでも、当たれば通す */
  readonly unless?: readonly ToolCondition[];
  readonly stop?: readonly string[];
  readonly stopUnless?: readonly {
    readonly words: readonly string[];
    readonly unless: readonly ToolCondition[];
  }[];
  readonly stopWhen?: readonly {
    readonly words: readonly string[];
    readonly when: readonly ToolCondition[];
  }[];
  readonly pass?: readonly string[];
  /** 止めた理由（「〜します」） */
  readonly effect: string;
  /** 代わりにすること */
  readonly instead: string;
  readonly sources: readonly {
    readonly url: string;
    readonly title: string;
    readonly retrievedAt: string;
  }[];
};

export type ProductionToolList = {
  /** ほかのコマンドを起動するだけのコマンド */
  readonly launchers: readonly string[];
  /** パッケージの名前と、それが入れるコマンドの名前（違うものだけ） */
  readonly packages: Readonly<Record<string, string>>;
  readonly tools: readonly ProductionTool[];
};

export type LoadedTools =
  | { readonly ok: true; readonly list: ProductionToolList }
  | { readonly ok: false; readonly problem: string };

export type ToolHit = { readonly command: string; readonly rule: string };

const TOOLS_URL = new URL("./production-tools.json", import.meta.url);
const OUTSIDE = "この操作は Okloom の外（人か利用者の CI/CD）で行います";
/** 比べる語の数 */
const MAX_WORDS = 5;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string" && v !== "");
}

/** 一覧の形を確かめる。形が違えば例外 */
export function parseProductionTools(value: unknown): ProductionToolList {
  if (!isRecord(value) || value.version !== 1) throw new Error("version が 1 ではありません");
  const { launchers, packages, tools } = value;
  if (!isStrings(launchers)) throw new Error("launchers が文字列の配列ではありません");
  if (!isRecord(packages) || !isStrings(Object.values(packages)))
    throw new Error("packages の形が違います");
  if (!Array.isArray(tools) || tools.length === 0) throw new Error("tools がありません");
  for (const [index, tool] of tools.entries()) {
    const at = `tools[${index}]`;
    if (!isRecord(tool)) throw new Error(`${at} の形が違います`);
    if (typeof tool.id !== "string" || !isStrings(tool.commands) || tool.commands.length === 0)
      throw new Error(`${at} の id か commands の形が違います`);
    if (tool.unknown !== "stop" && tool.unknown !== "pass")
      throw new Error(`${at} の unknown は stop か pass です`);
    if (typeof tool.effect !== "string" || typeof tool.instead !== "string")
      throw new Error(`${at} の effect か instead がありません`);
    for (const key of ["valueOptions", "stop", "pass"])
      if (tool[key] !== undefined && !isStrings(tool[key]))
        throw new Error(`${at} の ${key} が文字列の配列ではありません`);
    const conditions = (list: unknown): boolean =>
      Array.isArray(list) &&
      list.length > 0 &&
      list.every((c) => isRecord(c) && (isStrings(c.options) || isStrings(c.args)));
    if (tool.unless !== undefined && !conditions(tool.unless))
      throw new Error(`${at} の unless の形が違います`);
    for (const [key, inner] of [
      ["stopUnless", "unless"],
      ["stopWhen", "when"],
    ] as const) {
      const rules = tool[key];
      if (rules === undefined) continue;
      if (
        !Array.isArray(rules) ||
        !rules.every((r) => isRecord(r) && isStrings(r.words) && conditions(r[inner]))
      )
        throw new Error(`${at} の ${key} の形が違います`);
    }
  }
  return value as unknown as ProductionToolList;
}

/** 一覧を読む。読めなければ理由を返す */
export function loadProductionTools(file: URL | string = TOOLS_URL): LoadedTools {
  try {
    return { ok: true, list: parseProductionTools(JSON.parse(readFileSync(file, "utf8"))) };
  } catch (error) {
    return { ok: false, problem: error instanceof Error ? error.message : String(error) };
  }
}

let loaded: LoadedTools | undefined;

/** 同梱の一覧（1 回だけ読む） */
export function productionTools(): LoadedTools {
  loaded ??= loadProductionTools();
  return loaded;
}

const globs = new Map<string, RegExp>();

/** `*` は 0 文字以上 */
function matchesGlob(pattern: string, text: string): boolean {
  let regex = globs.get(pattern);
  if (regex === undefined) {
    regex = new RegExp(
      `^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`,
      "s",
    );
    globs.set(pattern, regex);
  }
  return regex.test(text);
}

/** 語が型に当たるか。`pu~blish` は `pu` から後ろを省略できる */
function matchesWord(pattern: string, word: string): boolean {
  const cut = pattern.indexOf("~");
  if (cut === -1) return matchesGlob(pattern, word);
  const full = pattern.replace("~", "");
  return word.length >= cut && full.startsWith(word);
}

/** 語の並びの頭が型に当たれば、当たった語の数。当たらなければ 0。`*` だけの型は、どの並びにも 1 で当たる */
function matchLength(pattern: string, words: readonly string[]): number {
  if (pattern === "*") return 1;
  const exact = pattern.endsWith("$");
  const parts = (exact ? pattern.slice(0, -1) : pattern).split(" ");
  if (parts.length > words.length || (exact && parts.length !== words.length)) return 0;
  return parts.every((part, i) => matchesWord(part, words[i] ?? "")) ? parts.length : 0;
}

/** 止める語と通す語の型 */
function patternsOf(tool: ProductionTool): string[] {
  return [
    ...(tool.stop ?? []),
    ...(tool.stopUnless ?? []).flatMap((r) => r.words),
    ...(tool.stopWhen ?? []).flatMap((r) => r.words),
    ...(tool.pass ?? []),
  ];
}

type Reading = { readonly words: readonly string[]; readonly skip: boolean };

/**
 * サブコマンドの語の読み方（小文字。`--` とオプションを除く）。`"stop"` の道具は、valueOptions の次の語だけを値とみる。
 * `"pass"` の道具は、オプションの次の語を値とみた読み方とみない読み方の両方を返す。ただし、値を取ると分かっている
 * オプションでなく、次の語が通す語なら、値とはみない（`npm --silent run publish` の run など）
 */
function readingsOf(tool: ProductionTool, args: readonly string[]): (readonly string[])[] {
  const fork = tool.unknown === "pass";
  const valueOptions = new Set(tool.valueOptions ?? []);
  const patterns = patternsOf(tool).map((p) => p.replace(/\$$/, "").split(" "));
  const passes = (word: string): boolean => (tool.pass ?? []).some((p) => matchesWord(p, word));
  // まだ長い型に当たりうるときだけ、語を足す（読み方の数を増やさない）
  const grows = (words: readonly string[]): boolean =>
    fork
      ? patterns.some(
          (parts) =>
            parts.length > words.length && words.every((w, i) => matchesWord(parts[i] ?? "", w)),
        )
      : words.length < MAX_WORDS;
  let states: Reading[] = [{ words: [], skip: false }];
  for (const [index, arg] of args.entries()) {
    const next = new Map<string, Reading>();
    const put = (words: readonly string[], skip: boolean): void => {
      next.set(`${skip ? 1 : 0}\0${words.join("\0")}`, { words, skip });
    };
    const option = arg.startsWith("-") && arg !== "-" && arg !== "--";
    const known = valueOptions.has(arg);
    const takes =
      option &&
      !arg.includes("=") &&
      (known || (fork && !passes((args[index + 1] ?? "").toLowerCase())));
    for (const { words, skip } of states) {
      if (option && (fork || !skip)) {
        put(words, takes);
        if (takes && fork) put(words, false);
      } else if (skip || option || arg === "--" || arg.startsWith("+") || !grows(words))
        put(words, false);
      else put([...words, arg.toLowerCase()], false);
    }
    states = [...next.values()];
  }
  return [...new Map(states.map(({ words }) => [words.join("\0"), words])).values()];
}

/** オプションの出てきた所。on は効いているか */
function occurrences(
  condition: ToolCondition,
  args: readonly string[],
  valueOptions: ReadonlySet<string>,
  strict: boolean,
): boolean[] {
  const off = condition.off ?? ["false"];
  const judge = (value: string | undefined, attached: boolean): boolean => {
    const lower = value?.toLowerCase();
    if (condition.values !== undefined)
      return lower !== undefined && condition.values.some((v) => matchesGlob(v, lower));
    if (condition.except !== undefined)
      return lower === undefined || !condition.except.some((v) => matchesGlob(v, lower));
    // 離れた値で切る形（`--dry-run false`）を認める道具があるので、通す条件のときだけ見る
    return lower === undefined || !((attached || strict) && off.includes(lower));
  };
  const found: boolean[] = [];
  for (const [index, arg] of args.entries()) {
    // 前のオプションの値かもしれないものは、通す理由にしない
    if (strict && index > 0 && valueOptions.has(args[index - 1] ?? "")) continue;
    for (const option of condition.options ?? []) {
      const next = args[index + 1];
      if (arg === option) found.push(judge(next, false));
      else if (arg.startsWith(`${option}=`)) found.push(judge(arg.slice(option.length + 1), true));
      else if (option.startsWith("--") && arg === `--no-${option.slice(2)}`) found.push(false);
      else if (/^-[A-Za-z]$/.test(option) && /^-[A-Za-z]/.test(arg)) {
        const letter = option.slice(1);
        if (condition.values !== undefined || condition.except !== undefined) {
          if (arg.startsWith(option)) found.push(judge(arg.slice(2), true));
          continue;
        }
        // まとめて書いた 1 文字のオプション（`-xf`）。前の文字が値を取るなら、残りはその値
        const at = arg.indexOf(letter, 1);
        if (at === -1 || !/^-[A-Za-z]+$/.test(arg)) continue;
        const before = [...arg.slice(1, at)];
        if (strict && before.some((c) => valueOptions.has(`-${c}`))) continue;
        found.push(true);
      }
    }
  }
  return found;
}

/** オプションの条件に当たるか。strict は通す条件（切る値が 1 つでもあれば当たらない） */
function meets(
  condition: ToolCondition,
  args: readonly string[],
  globalArgs: readonly string[],
  valueOptions: ReadonlySet<string>,
  strict: boolean,
): boolean {
  const target = condition.global === true ? globalArgs : args;
  if (condition.args?.some((p) => target.some((a) => matchesGlob(p, a.toLowerCase())))) return true;
  const found = occurrences(condition, target, valueOptions, strict);
  return found.length > 0 && (strict ? found.every(Boolean) : found.some(Boolean));
}

/** サブコマンドの前のオプション（とその値） */
function globalArgsOf(args: readonly string[], valueOptions: ReadonlySet<string>): string[] {
  let index = 0;
  while (index < args.length && (args[index] ?? "").startsWith("-") && args[index] !== "--") {
    index += valueOptions.has(args[index] ?? "") ? 2 : 1;
  }
  return args.slice(0, index);
}

/** 1 つの道具で判定する。止めるなら、見せるコマンドの語（頭の名前を除く） */
function judgeTool(tool: ProductionTool, args: readonly string[]): readonly string[] | null {
  const valueOptions = new Set(tool.valueOptions ?? []);
  const end = args.indexOf("--");
  const own = end === -1 ? args : args.slice(0, end);
  const globalArgs = globalArgsOf(own, valueOptions);
  const unless = (conditions: readonly ToolCondition[] | undefined): boolean =>
    conditions?.some((c) => meets(c, own, globalArgs, valueOptions, true)) === true;
  // 使い方を出すだけ。最後の --help で、前がオプションでないもの（値ではないもの）だけを認める
  if (own.at(-1) === "--help" && !(own.at(-2) ?? "").startsWith("-")) return null;
  if (unless(tool.unless)) return null;

  const judge = (words: readonly string[]): readonly string[] | null => {
    for (const rule of tool.stopWhen ?? [])
      if (
        rule.words.some((p) => matchLength(p, words) > 0) &&
        rule.when.some((c) => meets(c, own, globalArgs, valueOptions, false))
      )
        return words.slice(0, 2);
    if (words.length === 0) return tool.bare === "stop" ? [] : null;
    const longest = (patterns: readonly string[]): number =>
      Math.max(0, ...patterns.map((p) => matchLength(p, words)));
    const pass = longest(tool.pass ?? []);
    let stop = longest(tool.stop ?? []);
    for (const rule of tool.stopUnless ?? []) {
      const length = longest(rule.words);
      if (length <= stop) continue;
      if (unless(rule.unless)) {
        // 手元で閉じる形。ほかの止める語がなければ通す
        if (stop === 0) return null;
      } else stop = length;
    }
    if (stop > 0 && stop >= pass) return words.slice(0, stop);
    if (pass > 0) return null;
    return tool.unknown === "stop" ? words.slice(0, 2) : null;
  };

  if (tool.scan === "any") {
    const tokens = args
      .filter((a) => !a.startsWith("-"))
      .flatMap((a) => a.toLowerCase().split(/[;,\s]+/))
      .filter((a) => a !== "");
    for (const index of tokens.keys()) {
      const hit = judge(tokens.slice(index, index + MAX_WORDS));
      if (hit !== null) return hit;
    }
    return null;
  }
  for (const words of readingsOf(tool, args)) {
    const hit = judge(words);
    if (hit !== null) return hit;
  }
  return null;
}

/** 名前（小文字。パスと拡張子を外したもの）と引数を、一覧で判定する。止めるなら理由を返す */
export function judgeByTools(
  name: string,
  args: readonly string[],
  tools: LoadedTools = productionTools(),
): ToolHit | null {
  if (!tools.ok)
    return {
      command: name,
      rule: `配置と公開の道具の一覧（production-tools.json）を読めないので、本番に触れるかを確かめられません。Okloom を入れ直してください（${tools.problem}）`,
    };
  for (const tool of tools.list.tools) {
    if (!tool.commands.includes(name)) continue;
    const words = judgeTool(tool, args);
    if (words === null) continue;
    const command = [name, ...words].join(" ");
    return { command, rule: `${command} は${tool.effect}。${OUTSIDE}。${tool.instead}` };
  }
  return null;
}
