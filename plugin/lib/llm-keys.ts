// LLM の API の鍵（llm-keys.json の環境変数）を、使う所にだけ渡す（docs/decisions.md「#460」）。
//
// - プロジェクトのコマンド（検証ゲートの setup・check・E2E、Stop hook の check など）には渡さない。人が
//   `OKLOOM_TEST_<名前>` で置いた値だけを、元の名前に写して渡す
// - claude には、Claude Code が認証に読むものだけを渡す
// - 作業役の claude には、別名の値も渡す。Claude Code が認証に読む名前は、元の名前で渡すと claude がその鍵で動いて
//   しまうので別名のまま渡し、Stop hook が check を動かすときに元の名前に写す
// - 接続先の URL は鍵ではないので渡すが、プロジェクトのコマンドには、利用者名とパスワードの部分を除いて渡す
//
// 名前の一覧と出典・直し方は llm-keys.json に置く。
//
// プラグインと CLI はコードを共有できないので、packages/cli/src/ に同じ内容の写しを置く（llm-keys.json も。
// 食い違いは scripts/shared-files.test.ts が検出する。正本は plugin/lib/）。

import { readFileSync } from "node:fs";
import { passedTestKeys, TEST_KEYS_ENV } from "./config.ts";

type Env = Readonly<Record<string, string | undefined>>;

type LlmKeysData = {
  readonly claude: {
    readonly names: Readonly<Record<string, boolean | string>>;
    readonly authOnly: readonly string[];
  };
  readonly keys: readonly { readonly names: readonly string[] }[];
  readonly endpoints: { readonly names: readonly string[] };
};

const DATA = JSON.parse(
  readFileSync(new URL("./llm-keys.json", import.meta.url), "utf8"),
) as LlmKeysData;

/** Claude Code が認証に読む名前と、渡す条件（true・提供元を選ぶ環境変数の名前・渡さないなら false） */
const CLAUDE_KEYS = new Map(Object.entries(DATA.claude.names));

/** LLM の鍵の環境変数の名前（大文字） */
export const LLM_KEY_NAMES: readonly string[] = [
  ...CLAUDE_KEYS.keys(),
  ...DATA.keys.flatMap((group) => group.names),
];
const KEY_NAMES: ReadonlySet<string> = new Set(LLM_KEY_NAMES);
const ENDPOINT_NAMES: ReadonlySet<string> = new Set(DATA.endpoints.names);

/** プロジェクトのコマンドに渡す鍵の別名の頭。`OKLOOM_TEST_OPENAI_API_KEY` の値を `OPENAI_API_KEY` に写して渡す */
export const TEST_ALIAS_PREFIX = "OKLOOM_TEST_";

/** Claude Code の認証にだけ使う名前か。プロジェクトのテストが使うものではないので、別名の案内には出さない */
const CLAUDE_AUTH_ONLY: ReadonlySet<string> = new Set(DATA.claude.authOnly);
export const isClaudeAuthOnly = (name: string): boolean => CLAUDE_AUTH_ONLY.has(keyOf(name));

/** 比べる形。小文字で書かれた鍵も見落とさないよう、どの OS でも大文字小文字を区別しない */
const keyOf = (name: string): string => name.toUpperCase();

/** LLM の鍵の環境変数か */
export function isLlmKeyName(name: string): boolean {
  return KEY_NAMES.has(keyOf(name));
}

/** 別名なら、元の名前（別名に書かれたままの大文字小文字）。LLM の鍵の別名でなければ null */
function aliasTarget(name: string): string | null {
  if (!keyOf(name).startsWith(TEST_ALIAS_PREFIX)) return null;
  const target = name.slice(TEST_ALIAS_PREFIX.length);
  return isLlmKeyName(target) ? target : null;
}

const isSet = (value: string | undefined): value is string => value !== undefined && value !== "";

const isOn = (value: string | undefined): boolean =>
  isSet(value) && value !== "0" && value.toLowerCase() !== "false";

export type TestKeys = {
  /** 別名の値を渡す環境変数（元の名前） */
  readonly passed: readonly string[];
  /** 環境にあったが、別名がないのでプロジェクトのコマンドに渡さない鍵 */
  readonly withheld: readonly string[];
};

/** 鍵の別名の使われ方。名前だけを返し、値は返さない */
export function testKeysOf(env: Env): TestKeys {
  const passed = new Set(passedTestKeys(env).map((name) => keyOf(name)));
  const found = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (!isSet(value)) continue;
    const target = aliasTarget(name);
    if (target !== null) passed.add(keyOf(target));
    else if (isLlmKeyName(name)) found.add(keyOf(name));
  }
  return {
    passed: [...passed].filter((name) => KEY_NAMES.has(name)).sort(),
    withheld: [...found].filter((name) => !passed.has(name)).sort(),
  };
}

export type LlmKeyOptions = {
  /** claude に渡す環境か。Claude Code が認証に読む鍵だけを残す */
  readonly forClaude?: boolean;
  /** 別名の値を渡すか。省略時は、プロジェクトのコマンドなら渡し、claude なら渡さない（作業役だけが渡す） */
  readonly testKeys?: boolean;
};

/** URL の利用者名とパスワードの部分を除く。方式のない書き方（`//u:p@h`・`u:p@h`）と、`/` を含むパスワードも */
function withoutUserinfo(url: string): string {
  const head = /^(?:[a-z][a-z0-9+.-]*:)?\/\//i.exec(url)?.[0] ?? "";
  const rest = url.slice(head.length);
  const authority = /^[^/?#]*/.exec(rest)?.[0] ?? "";
  const at = authority.lastIndexOf("@");
  if (at !== -1) return head + rest.slice(at + 1);
  // `:` の後ろがポート番号でなければ、パスワードの途中で切れている（`u:p/w@h`）。`[::1]:8080` は除く
  const cut = /^[^:[\]]*:(?!\d*$)/.test(authority) ? rest.indexOf("@") : -1;
  return cut === -1 ? url : head + rest.slice(cut + 1);
}

/**
 * LLM の鍵を、渡してよいものだけにした環境を返す。渡した環境変数の名前を TEST_KEYS_ENV に入れるので、中で動く
 * Okloom や hook がもう一度当てても、渡した鍵は残る
 */
export function withoutLlmKeys(
  env: Env,
  options: LlmKeyOptions = {},
): Record<string, string | undefined> {
  const forClaude = options.forClaude === true;
  const passing = options.testKeys ?? !forClaude;
  const lookup = new Map(Object.entries(env).map(([name, value]) => [keyOf(name), value]));
  /** Claude Code が認証に読む鍵のうち、この起動の認証に要るもの */
  const claudeNeeds = (key: string): boolean => {
    const when = CLAUDE_KEYS.get(key);
    return typeof when === "string" ? isOn(lookup.get(when)) : when === true;
  };
  /** 元の名前に写す別名（キーは比べる形の元の名前） */
  const aliases = new Map<string, { readonly name: string; readonly value: string }>();
  const already = new Set(passing ? passedTestKeys(env).map((name) => keyOf(name)) : []);
  const passed = new Set<string>();
  const result: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(env)) {
    const key = keyOf(name);
    if (key === TEST_KEYS_ENV) continue;
    const target = aliasTarget(name);
    if (target !== null) {
      if (!passing || !isSet(value)) continue;
      if (forClaude && CLAUDE_KEYS.has(keyOf(target))) {
        result[name] = value;
        passed.add(name);
      } else aliases.set(keyOf(target), { name: target, value });
    } else if (!KEY_NAMES.has(key)) {
      result[name] =
        !forClaude && ENDPOINT_NAMES.has(key) && value !== undefined
          ? withoutUserinfo(value)
          : value;
    } else if (forClaude && CLAUDE_KEYS.has(key)) {
      if (claudeNeeds(key)) result[name] = value;
    } else if (already.has(key) && isSet(value)) {
      result[name] = value;
      passed.add(name);
    }
  }
  for (const [key, { name, value }] of aliases) {
    // 前に渡した値が別の書き方の名前で残っていれば、別名の値に置き換える
    for (const other of Object.keys(result)) if (keyOf(other) === key) delete result[other];
    result[name] = value;
    passed.add(name);
  }
  if (passed.size > 0) result[TEST_KEYS_ENV] = [...passed].sort().join(",");
  return result;
}
