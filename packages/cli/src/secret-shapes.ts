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
    readonly sources: readonly {
      readonly url: string;
      readonly title: string;
      readonly retrievedAt: string;
    }[];
  }[];
};

export const SECRET_PATTERN_DATA = SECRET_DATA.patterns.map((item) => ({
  ...item,
  pattern: item.pattern
    .replaceAll("{{notSecretKeys}}", SECRET_DATA.notSecretKeys.join("|"))
    .replaceAll("{{notSecretPasses}}", SECRET_DATA.notSecretPasses.join("|")),
}));

/** 形で見分ける秘密。置き換えの `$1` は残す部分（1 つめの括弧がなければ空） */
export const SECRET_PATTERNS: readonly (readonly [RegExp, string])[] = SECRET_PATTERN_DATA.map(
  ({ pattern, flags }) => {
    const keeps = /^\((?!\?)/.test(pattern);
    return [new RegExp(pattern, flags), keeps ? "$1[REDACTED]" : "[REDACTED]"];
  },
);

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

/** 値そのものが、トークンの形か：強い形か、数字と英字の混ざった 20 文字以上の、ふつうの語ではないもの */
export const looksLikeToken = (value: string): boolean =>
  !certainShapesIn(value).next().done ||
  (/^(?=.*\d)(?=.*[A-Za-z])[\w.~+/=-]{20,}$/.test(value) && !looksOrdinary(value));
