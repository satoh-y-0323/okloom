/**
 * 文字列から秘密を伏せる（docs/decisions.md「M4 #117」「#440」）。
 *
 * - 名前が秘密らしい環境変数の値（そのままの形と、URL・JSON・base64 に符号化した形）と、形で見分けられる秘密
 *   （`packages/cli/packs/common/secret-patterns.json`。出典付き）を `[REDACTED]` に置き換える
 * - 長さで切ると、秘密の途中で切れて形で見分けられなくなる。切る前に伏せる（`redactBeforeCut`・`StreamRedactor`）
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { READ_TOKENS_ENV, readTokenRedactor } from "./config.ts";
import { gitCredentialValues } from "./git-env.ts";

const DATA_FILE = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "packs",
  "common",
  "secret-patterns.json",
);

const DATA = JSON.parse(readFileSync(DATA_FILE, "utf8")) as {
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

export const SECRET_PATTERN_DATA = DATA.patterns.map((item) => ({
  ...item,
  pattern: item.pattern
    .replaceAll("{{notSecretKeys}}", DATA.notSecretKeys.join("|"))
    .replaceAll("{{notSecretPasses}}", DATA.notSecretPasses.join("|")),
}));

/** 形で見分ける秘密。置き換えの `$1` は残す部分（1 つめの括弧がなければ空） */
export const SECRET_PATTERNS: readonly (readonly [RegExp, string])[] = SECRET_PATTERN_DATA.map(
  ({ pattern, flags }) => {
    const keeps = /^\((?!\?)/.test(pattern);
    return [new RegExp(pattern, flags), keeps ? "$1[REDACTED]" : "[REDACTED]"];
  },
);

const SECRET_NAME =
  /(TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|AUTH(?!OR(?!I[ZT]))|COOKIE|SESSION)/i;
/** 終わりの語で見分ける名前（DB_PASS・STRIPE_KEY・SUPPLY_JSON_KEY_DATA など） */
const SECRET_NAME_END = /PASS$|PWD$|_KEY(?:FILE)?(?:_(?:DATA|JSON|CONTENT|BASE64|B64|PEM))?$/i;
/** 名前は似ているが、値は画面の種類・作業ディレクトリ・公開の鍵など秘密ではないもの */
const NOT_SECRET_NAME =
  /^(?:XDG_|DESKTOP_SESSION$|(?:OLD)?PWD$)|BYPASS$|PUBLIC_KEY$|PUBLISHABLE_KEY$/i;
/** 終わりの語だけが似ている名前（SORT_KEY・ALL_PASS など） */
const NOT_SECRET_NAME_END = new RegExp(
  `(?:^|_)(?:(?:${DATA.notSecretKeys.join("|")})_KEY|(?:${DATA.notSecretPasses.join("|")})_PASS)$`,
  "i",
);

/** 値を伏せる環境変数の名前か（コミットの作者の名前などの AUTHOR は伏せない） */
export function isSecretEnvName(name: string): boolean {
  // 渡したトークンの名前の一覧で、値は入っていない。伏せると、名前だけのログまで読めなくなる
  if (name === READ_TOKENS_ENV) return false;
  if (NOT_SECRET_NAME.test(name)) return false;
  return SECRET_NAME.test(name) || (SECRET_NAME_END.test(name) && !NOT_SECRET_NAME_END.test(name));
}

const declaredNames = new Set<string>();

/**
 * 設定で認証情報と書かれた環境変数の名前（調査キットの credentials）を、名前の形に関係なく伏せるものに加える。
 * この後に作る伏せる関数に効く
 */
export function declareSecretEnvNames(names: readonly string[]): void {
  for (const name of names) declaredNames.add(name.toUpperCase());
}

/** 加えた名前の数。伏せる関数を作り直すかを決めるのに使う */
export const declaredSecretEnvCount = (): number => declaredNames.size;

/** env の、値を伏せる環境変数と、環境変数で渡された git の設定の中の認証情報 */
export function secretEnvEntries(env: NodeJS.ProcessEnv): [string, string][] {
  const named = Object.entries(env).filter(
    (entry): entry is [string, string] =>
      typeof entry[1] === "string" &&
      ((declaredNames.has(entry[0].toUpperCase()) && entry[1].length >= MIN_DECLARED_LENGTH) ||
        (isSecretEnvName(entry[0]) && entry[1].length >= MIN_SECRET_LENGTH)),
  );
  return [
    ...named,
    ...gitCredentialValues(env).filter(([, value]) => value.length >= MIN_SECRET_LENGTH),
  ];
}

/** これより短い値は伏せない（短い値は普通の文字列と見分けられず、ほかの文字列まで消してしまう） */
export const MIN_SECRET_LENGTH = 8;
/** 設定で認証情報と書かれた環境変数は、短い値も伏せる */
const MIN_DECLARED_LENGTH = 4;
/** base64 の形は、これより短ければ照らさない（ほかの文字列に偶然当たる） */
const MIN_ENCODED_LENGTH = 12;

export const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** 値が base64 の列の中のどの位置から始まっても現れる部分（前後の文字に左右されない所だけ） */
function base64Forms(value: string): string[] {
  const bytes = Buffer.from(value, "utf8");
  const forms = [0, 1, 2].map((offset) => {
    const encoded = Buffer.concat([Buffer.alloc(offset), bytes]).toString("base64");
    const start = Math.ceil((offset * 8) / 6);
    return encoded.slice(start, Math.floor(((offset + bytes.length) * 8) / 6));
  });
  return forms
    .flatMap((form) => [form, form.replaceAll("+", "-").replaceAll("/", "_")])
    .filter((form) => form.length >= MIN_ENCODED_LENGTH);
}

/** 値の書き方の違い。改行のある値は、行ごとにも照らす（出力は行ごとに伏せる） */
export function secretValueForms(value: string): string[] {
  const lines = value
    .split(/\r?\n/)
    .filter((line) => line.length >= MIN_SECRET_LENGTH && !line.startsWith("-----"));
  const plain = value.includes("\n") ? [value, ...lines] : [value];
  const url = (text: string): string => {
    try {
      return encodeURIComponent(text);
    } catch {
      // 対にならないサロゲートは符号化できない
      return text;
    }
  };
  return [
    ...new Set([
      ...plain.flatMap((text) => [text, url(text), JSON.stringify(text).slice(1, -1)]),
      ...base64Forms(value),
    ]),
  ];
}

/** 秘密の値のどれか（長いものを先に）に当たる正規表現と、値の形から名前を引く表。値がなければ null */
export function secretValuePattern(
  values: readonly (readonly [name: string, value: string])[],
): { readonly pattern: RegExp; readonly names: ReadonlyMap<string, string> } | null {
  const names = new Map<string, string>();
  for (const [name, value] of values)
    for (const form of secretValueForms(value)) if (!names.has(form)) names.set(form, name);
  if (names.size === 0) return null;
  const forms = [...names.keys()].sort((a, b) => b.length - a.length);
  return { pattern: new RegExp(forms.map(escapeRegExp).join("|"), "g"), names };
}

/**
 * 文字列から秘密を伏せる関数を作る。名前が秘密らしい環境変数（`isSecretEnvName`）の値は `[REDACTED:<名前>]`、
 * 形で見分けられる秘密は `[REDACTED]` に置き換える。一度伏せた文字列にもう一度当てても変わらない。
 * 環境が 2 つ以上あれば、どれの値も伏せる。git の設定の番号は環境ごとに違うので、1 つに重ねてから渡さない
 */
export function createRedactor(...envs: readonly NodeJS.ProcessEnv[]): (text: string) => string {
  const found = secretValuePattern(envs.flatMap((env) => secretEnvEntries(env)));
  return (text: string): string => {
    let out = text;
    if (found !== null) {
      out = out.replace(found.pattern, (value) => `[REDACTED:${found.names.get(value) ?? "env"}]`);
    }
    for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
    return out;
  };
}

/** ふつうの語（短い英単語・略語・末尾の短い番号・日付やポートの数字・同じ文字の繰り返し） */
const WORD = /^(?:[A-Z]?[a-z]{0,12}\d{0,4}|[A-Z]{1,12}\d{0,4}|\d{1,8}|(.)\1*)$/;

/** 英数字の部分が、すべてふつうの語か（`postgres`・`your-token-here` など） */
const onlyWords = (parts: readonly string[]): boolean => parts.every((part) => WORD.test(part));

/** 環境変数の値が、ふつうの語・日付・パスや URL と見分けられないか。文の中に同じ語があっても、秘密とは言えない */
function looksOrdinary(value: string): boolean {
  const parts = value.split(/[^A-Za-z0-9]+/).filter((part) => part !== "");
  return onlyWords(parts) && (parts.length <= 3 || value.includes("/"));
}

export type CertainSecret = {
  /** 何の値か。値そのものは入れない */
  readonly what: string;
  readonly index: number;
};

/**
 * 文の中の、確かに秘密と言えるものだけを見つける関数を作る：強い形（データの `certain`）と、ふつうの語に見えない環境変数の
 * 値。伏せすぎても困らない所では createRedactor を使う
 */
export function createSecretFinder(
  ...envs: readonly NodeJS.ProcessEnv[]
): (text: string) => CertainSecret[] {
  const values = secretValuePattern(
    envs.flatMap((env) => secretEnvEntries(env)).filter(([, value]) => !looksOrdinary(value)),
  );
  return (text) => {
    const found: CertainSecret[] = [];
    for (const match of values === null ? [] : text.matchAll(values.pattern)) {
      // 改行のある値の 1 行が、ふつうの語だけのことがある
      if (looksOrdinary(match[0])) continue;
      found.push({
        what: `環境変数 ${values?.names.get(match[0]) ?? ""} の値`,
        index: match.index,
      });
    }
    for (const { certain, pattern, flags, description } of SECRET_PATTERN_DATA) {
      if (certain === undefined) continue;
      const keeps = /^\((?!\?)/.test(pattern);
      for (const match of text.matchAll(new RegExp(pattern, flags))) {
        const value = match[0].slice(keeps ? (match[1]?.length ?? 0) : 0);
        const sample =
          certain === "random"
            ? onlyWords(value.split(/[^A-Za-z0-9]+/))
            : /^(?:[$<{*%]|x+$)/i.test(value);
        if (!sample) found.push({ what: description.split("。")[0] ?? "", index: match.index });
      }
    }
    return found;
  };
}

/**
 * コマンドの出力をログや記録に書く前に伏せる関数を作る。envs は、封じる前の環境とコマンドに渡した環境（後のものが優先）。
 * ほかにランナーの環境の秘密も伏せる。
 * 読み取り専用のトークン（docs/decisions.md「#418」）は、渡した名前で伏せる
 */
export function createOutputRedactor(
  ...envs: readonly NodeJS.ProcessEnv[]
): (text: string) => string {
  const tokens = readTokenRedactor(Object.assign({}, ...envs)) ?? ((text: string) => text);
  const redact = createRedactor(process.env, ...envs);
  return (text) => redact(tokens(text));
}

/** 長さで切る前に、ランナーの環境の秘密と秘密の形を伏せる */
export function redactBeforeCut(text: string): string {
  return createRedactor(process.env)(text);
}

/**
 * 先頭を切り落とした文から、欠けた最初の行を捨てる。改行がなければ最初の空白まで、それもなければ全体を捨てる。
 * 欠けた値は形で見分けられず、伏せられない
 */
export function withoutPartialLine(text: string): string {
  const newline = text.indexOf("\n");
  if (newline !== -1) return text.slice(newline + 1);
  const space = text.search(/\s/);
  return space === -1 ? "" : text.slice(space + 1);
}

/** 1 行がこれより長ければ、行の終わりを待たずに伏せる（文字） */
const LINE_LIMIT = 1024 * 1024;
/** 長い 1 行を分けるときに、次に回す文字の数。切れ目にかかった秘密かどうかも、前後のこの長さで見る */
const CARRY = 4 * 1024;
/** 終わりの来ない秘密鍵を待つ上限（文字） */
const KEY_LIMIT = 64 * 1024;
const KEY_BEGIN = /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----/g;
const KEY_END = /-----END [A-Z ]{0,40}PRIVATE KEY-----/;
/**
 * 値が次の行に来る、秘密らしいヘッダーの名前で終わる所：`"name": "Cookie",`・`'Cookie',`（名前と値を続けて並べた配列）・
 * `'set-cookie': [`。行の前の部分と、後の空行は問わない
 */
const NAME_AT_END =
  /(?:["']name["']\s*:\s*["'][\w.-]{0,40}(?:authorization|cookie|session|pass|secret|token|key|credential)[\w.-]{0,40}["']\s*(?:,\s*(?:["']value["']\s*(?::\s*)?)?)?|(["'])(?:(?:proxy-)?authorization|(?:set-)?cookie2?|x-api-key|x-auth-token|x-csrf-token)\1\s*,?\s*|(?:set-)?cookie2?["']?[ \t]*:[ \t]*\[[^\]]*)$/i;
/** 名前を探す、終わりからの長さ（文字）。空行や値がこれより続けば、待たずに出す */
const NAME_LIMIT = 4096;
/** 前の行の名前を探す長さ（文字）。1 行ごとに調べるので短くする */
const PREVIOUS_NAME_LIMIT = 512;

/**
 * 流れてくる出力を、行の区切りで伏せながら返す。秘密が受け取った区切りをまたいでも伏せられるよう、終わっていない行・
 * 終わりの来ていない秘密鍵・値が次の行に来る名前の行は次まで待つ
 */
export class StreamRedactor {
  readonly #redact: (text: string) => string;
  /** 区切りを待っている分。区切りが来るまでつなげない（受け取るたびに全体を調べ直さない） */
  #pending: string[] = [];
  #length = 0;

  constructor(redact: (text: string) => string) {
    this.#redact = redact;
  }

  push(text: string): string {
    if (text === "") return "";
    this.#pending.push(text);
    this.#length += text.length;
    if (!/[\r\n]/.test(text) && this.#length <= LINE_LIMIT) return "";
    const all = this.#pending.join("");
    const cut = this.#cut(all);
    const rest = all.slice(cut);
    this.#pending = rest === "" ? [] : [rest];
    this.#length = rest.length;
    return cut === 0 ? "" : this.#redact(all.slice(0, cut));
  }

  end(): string {
    const rest = this.#pending.join("");
    this.#pending = [];
    this.#length = 0;
    return rest === "" ? "" : this.#redact(rest);
  }

  #cut(text: string): number {
    let cut = lineEnd(text, text.length);
    if (text.length - cut > LINE_LIMIT) cut = this.#insideLine(text);
    const begin = [...text.matchAll(KEY_BEGIN)].at(-1)?.index;
    if (
      begin !== undefined &&
      begin < cut &&
      text.length - begin < KEY_LIMIT &&
      !KEY_END.test(text.slice(begin, cut))
    ) {
      cut = begin;
    }
    const limit = Math.max(0, cut - NAME_LIMIT);
    let from = limit;
    for (;;) {
      const name = NAME_AT_END.exec(text.slice(from, cut));
      if (name === null) return cut;
      // 名前のある行の頭から待つ。行が長ければ、名前から待つ
      const at = from + name.index;
      const start = lineEnd(text, at);
      cut = start > limit || limit === 0 ? start : at;
      // 名前の前に、その前の行の名前の値があるかもしれないときだけ、前の行も見る
      if (!/["']/.test(text.slice(cut, at))) return cut;
      from = Math.max(limit, cut - PREVIOUS_NAME_LIMIT);
    }
  }

  /** 長い 1 行を分ける所。分けて伏せても、つなげて伏せたのと同じになる所を、終わりの少し手前から探す */
  #insideLine(text: string): number {
    const last = text.length - CARRY;
    for (let step = 0; step < 32; step++) {
      let at = last - step * (CARRY / 4);
      const code = text.charCodeAt(at);
      if (code >= 0xdc00 && code <= 0xdfff) at--;
      const before = text.slice(at - CARRY, at);
      const after = text.slice(at, at + CARRY);
      if (this.#redact(before) + this.#redact(after) === this.#redact(before + after)) return at;
    }
    return last;
  }
}

/** end より前の、最後の行の終わり（改行か復帰の次の位置）。なければ 0 */
function lineEnd(text: string, end: number): number {
  if (end <= 0) return 0;
  return Math.max(text.lastIndexOf("\n", end - 1), text.lastIndexOf("\r", end - 1)) + 1;
}
