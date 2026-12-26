/**
 * 秘密の形（`packages/cli/packs/common/secret-patterns.json`。出典付き）と、ふつうの語との見分け。伏せる処理は redact.ts、
 * git の設定の認証情報の見分けは git-env.ts
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DATA_FILE = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "packs",
  "common",
  "secret-patterns.json",
);

export const SECRET_DATA = JSON.parse(readFileSync(DATA_FILE, "utf8")) as {
  /** `_KEY` で終わっても秘密ではない名前の、`_KEY` の前の語 */
  readonly notSecretKeys: readonly string[];
  /** `_PASS` で終わっても秘密ではない名前の、`_PASS` の前の語 */
  readonly notSecretPasses: readonly string[];
  readonly patterns: readonly {
    readonly id: string;
    readonly description: string;
    readonly pattern: string;
    readonly flags: string;
    /** 名前や文脈がなくても秘密とみなせる強い形。`random` は、ふつうの語だけでできた見本を除く */
    readonly certain?: "always" | "random";
    /** 前に伏せた跡のある所だけの形。2 回目にだけ当てる */
    readonly secondOnly?: boolean;
    readonly sources: readonly {
      readonly url: string;
      readonly title: string;
      readonly retrievedAt: string;
    }[];
  }[];
};

/** 前に伏せた跡（`[REDACTED]`・`[REDACTED:<名前か種類>]`）の形。`secret-patterns.json` の `{{redacted}}` */
const REDACTED_MARK = "\\[REDACTED(?::[^\\]\\r\\n]{0,120})?\\]";

/** もう伏せた値を飛ばす所。1 回目は跡で始まる値をすべて飛ばし、2 回目は中の形（跡だけの値）だけを飛ばす */
const MARKED = /\{\{marked\}\}(.*?)\{\{\/marked\}\}/g;

const expand = (pattern: string): string =>
  pattern
    .replaceAll("{{redacted}}", REDACTED_MARK)
    .replaceAll("{{notSecretKeys}}", SECRET_DATA.notSecretKeys.join("|"))
    .replaceAll("{{notSecretPasses}}", SECRET_DATA.notSecretPasses.join("|"));

/** 1 回目に当てる形 */
export const SECRET_PATTERN_DATA = SECRET_DATA.patterns
  .filter((item) => item.secondOnly !== true)
  .map((item) => ({ ...item, pattern: expand(item.pattern.replace(MARKED, () => "\\[REDACTED")) }));

/** 2 回目に当てる形。跡の後ろに文字が続く値を、範囲ごと伏せる（docs/decisions.md「#460」） */
export const MARKED_PATTERN_DATA = SECRET_DATA.patterns
  .filter((item) => item.secondOnly === true || item.pattern.includes("{{marked}}"))
  .map((item) => ({ ...item, pattern: expand(item.pattern.replace(MARKED, "$1")) }));

type SecretPattern = readonly [pattern: RegExp, replacement: string];

const compile = ({ pattern, flags }: { pattern: string; flags: string }): SecretPattern => {
  const keeps = /^\((?!\?)/.test(pattern);
  return [new RegExp(pattern, flags), keeps ? "$1[REDACTED]" : "[REDACTED]"];
};

/** 形で見分ける秘密。置き換えの `$1` は残す部分（1 つめの括弧がなければ空） */
export const SECRET_PATTERNS: readonly SecretPattern[] = SECRET_PATTERN_DATA.map(compile);
/** SECRET_PATTERNS をすべて当てた後に、続けて当てる形 */
export const MARKED_PATTERNS: readonly SecretPattern[] = MARKED_PATTERN_DATA.map(compile);

/** ふつうの語（短い英単語・略語・末尾の短い番号・日付やポートの数字・同じ文字の繰り返し） */
const WORD = /^(?:[A-Z]?[a-z]{0,12}\d{0,4}|[A-Z]{1,12}\d{0,4}|\d{1,8}|(.)\1*)$/;

/** 英数字の部分が、すべてふつうの語か（`postgres`・`your-token-here` など） */
const onlyWords = (parts: readonly string[]): boolean => parts.every((part) => WORD.test(part));

/** 環境変数の値が、ふつうの語・日付・パスや URL と見分けられないか。文の中に同じ語があっても、秘密とは言えない */
export function looksOrdinary(value: string): boolean {
  const parts = value.split(/[^A-Za-z0-9]+/).filter((part) => part !== "");
  return onlyWords(parts) && (parts.length <= 3 || value.includes("/"));
}

/** 名前や文脈がなくても、確かに秘密と言える強い形に当たる所 */
export function* certainShapesIn(
  text: string,
): Generator<{ readonly what: string; readonly index: number }> {
  for (const { certain, pattern, flags, description } of SECRET_PATTERN_DATA) {
    if (certain === undefined) continue;
    const keeps = /^\((?!\?)/.test(pattern);
    for (const match of text.matchAll(new RegExp(pattern, flags))) {
      const value = match[0].slice(keeps ? (match[1]?.length ?? 0) : 0);
      const sample =
        certain === "random"
          ? onlyWords(value.split(/[^A-Za-z0-9]+/))
          : /^(?:[$<{*%]|x+$)/i.test(value);
      if (!sample) yield { what: description.split("。")[0] ?? "", index: match.index };
    }
  }
}

/** 利用者や bot の名前（`my-company-bot-2`・`41898282+github-actions[bot]`）。区切りの間が、英字と短い番号か、数字だけ */
const isName = (value: string): boolean =>
  value
    .replace(/\[bot\]$/, "")
    .split(/[-_.+]+/)
    .every((part) => /^(?:[A-Za-z]*\d{0,4}|\d+)$/.test(part));

/**
 * URL などの利用者の名前の場所にあるものが、トークンか。決まった形のトークンはいつも当てる。ほかは、名前に見えるものを除き、
 * 大文字・小文字・数字の混ざった 12 文字以上か、英字と数字の混ざった 20 文字以上のもの
 */
export const isTokenAsUser = (user: string): boolean =>
  !certainShapesIn(user).next().done ||
  (!isName(user) &&
    (/^(?=.*\d)(?=.*[a-z])(?=.*[A-Z]).{12,}$/.test(user) ||
      /^(?=.*\d)(?=.*[A-Za-z])[\w.~+/=-]{20,}$/.test(user)));
