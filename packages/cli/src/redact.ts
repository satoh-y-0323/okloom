/**
 * 文字列から秘密を伏せる（docs/decisions.md「M4 #117」「#440」）。
 *
 * - 名前が秘密らしい環境変数の値（そのままの形と、URL・JSON・base64 に符号化した形）と、形で見分けられる秘密
 *   （`packages/cli/packs/common/secret-patterns.json`。出典付き）を `[REDACTED]` に置き換える
 * - 長さで切ると、秘密の途中で切れて形で見分けられなくなる。切る前に伏せる（`redactBeforeCut`・`StreamRedactor`）
 */
import {
  escapeRegExp,
  MIN_SECRET_LENGTH,
  passedReadTokens,
  passedTestKeys,
  READ_TOKENS_ENV,
  readTokenRedactor,
  secretValueForms,
  secretValuePattern,
  TEST_KEYS_ENV,
} from "./config.ts";
import { gitCredentialValues } from "./git-env.ts";
import { isLlmKeyName, TEST_ALIAS_PREFIX } from "./llm-keys.ts";
import {
  certainShapesIn,
  looksOrdinary,
  MARKED_PATTERN_DATA,
  MARKED_PATTERNS,
  SECRET_DATA,
  SECRET_PATTERN_DATA,
  SECRET_PATTERNS,
} from "./secret-shapes.ts";

export {
  escapeRegExp,
  MARKED_PATTERN_DATA,
  MARKED_PATTERNS,
  SECRET_PATTERN_DATA,
  SECRET_PATTERNS,
  secretValueForms,
  secretValuePattern,
};

const SECRET_NAME =
  /(TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|AUTH(?!OR(?!I[ZT]))|COOKIE|SESSION)/i;
/** 終わりの語で見分ける名前（DB_PASS・STRIPE_KEY・SUPPLY_JSON_KEY_DATA など） */
const SECRET_NAME_END = /PASS$|PWD$|_KEY(?:FILE)?(?:_(?:DATA|JSON|CONTENT|BASE64|B64|PEM))?$/i;
/** 名前は似ているが、値は画面の種類・作業ディレクトリ・公開の鍵など秘密ではないもの */
const NOT_SECRET_NAME =
  /^(?:XDG_|DESKTOP_SESSION$|(?:OLD)?PWD$)|BYPASS$|PUBLIC_KEY$|PUBLISHABLE_KEY$/i;
/** 終わりの語だけが似ている名前（SORT_KEY・ALL_PASS など） */
const NOT_SECRET_NAME_END = new RegExp(
  `(?:^|_)(?:(?:${SECRET_DATA.notSecretKeys.join("|")})_KEY|(?:${SECRET_DATA.notSecretPasses.join("|")})_PASS)$`,
  "i",
);

/** 値を伏せる環境変数の名前か（コミットの作者の名前などの AUTHOR は伏せない） */
export function isSecretEnvName(name: string): boolean {
  // 渡したトークンの名前の一覧で、値は入っていない。伏せると、名前だけのログまで読めなくなる
  if (name === READ_TOKENS_ENV || name === TEST_KEYS_ENV) return false;
  const target = name.toUpperCase().startsWith(TEST_ALIAS_PREFIX)
    ? name.slice(TEST_ALIAS_PREFIX.length)
    : name;
  if (isLlmKeyName(target)) return true;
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
  const passed = new Set([...passedReadTokens(env), ...passedTestKeys(env)]);
  const named = Object.entries(env).filter((entry): entry is [string, string] => {
    const [name, value] = entry;
    if (typeof value !== "string") return false;
    if (passed.has(name) || declaredNames.has(name.toUpperCase()))
      return value.length >= MIN_DECLARED_LENGTH;
    const min = ALIAS_NAME.test(name) ? MIN_DECLARED_LENGTH : MIN_SECRET_LENGTH;
    return isSecretEnvName(name) && value.length >= min;
  });
  return [
    ...named,
    ...gitCredentialValues(env).filter(([, value]) => value.length >= MIN_SECRET_LENGTH),
  ];
}

/** 設定で認証情報と書かれた環境変数と、鍵やトークンの別名（人が置いたもの）は、短い値も伏せる */
const MIN_DECLARED_LENGTH = 4;

/** 鍵とトークンの別名の頭（読み取り専用は cloud-env.ts、LLM の鍵は llm-keys.ts） */
const ALIAS_NAME = new RegExp(`^(?:OKLOOM_READ_|${TEST_ALIAS_PREFIX})`, "i");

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
    for (const [pattern, replacement] of [...SECRET_PATTERNS, ...MARKED_PATTERNS])
      out = out.replace(pattern, replacement);
    return out;
  };
}

export type CertainSecret = {
  /** 何の値か。値そのものは入れない */
  readonly what: string;
  readonly index: number;
};

/** 文の中の、確かに秘密と言えるもの：強い形と、ふつうの語に見えない環境変数の値。順に見つける */
function certainSecretScanner(
  envs: readonly NodeJS.ProcessEnv[],
): (text: string) => Generator<CertainSecret> {
  const values = secretValuePattern(
    envs.flatMap((env) => secretEnvEntries(env)).filter(([, value]) => !looksOrdinary(value)),
  );
  return function* (text) {
    for (const match of values === null ? [] : text.matchAll(values.pattern)) {
      // 改行のある値の 1 行が、ふつうの語だけのことがある
      if (looksOrdinary(match[0])) continue;
      yield { what: `環境変数 ${values?.names.get(match[0]) ?? ""} の値`, index: match.index };
    }
    yield* certainShapesIn(text);
  };
}

/**
 * 文の中の、確かに秘密と言えるものだけを見つける関数を作る。伏せすぎても困らない所では createRedactor を使う
 */
export function createSecretFinder(
  ...envs: readonly NodeJS.ProcessEnv[]
): (text: string) => CertainSecret[] {
  const scan = certainSecretScanner(envs);
  return (text) => [...scan(text)];
}

/** 確かに秘密と言えるものが 1 つでもあるかを見る関数を作る。大きいファイルのため、1 つ見つけたら終える */
export function createSecretDetector(
  ...envs: readonly NodeJS.ProcessEnv[]
): (text: string) => boolean {
  const scan = certainSecretScanner(envs);
  return (text) => scan(text).next().done !== true;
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
 * `'set-cookie': [`（引用符で囲んだ要素の中の ] は、一覧の終わりとみなさない）。行の前の部分と、後の空行は問わない。
 * 先読みと後方参照で要素の並びを 1 回だけ読み、読み直して時間が伸びないようにする
 */
const NAME_AT_END =
  /(?:["']name["']\s*:\s*["'][\w.-]{0,40}(?:authorization|cookie|session|pass|secret|token|key|credential)[\w.-]{0,40}["']\s*(?:,\s*(?:["']value["']\s*(?::\s*)?)?)?|(["'])(?:(?:proxy-)?authorization|(?:set-)?cookie2?|x-api-key|x-auth-token|x-csrf-token)\1\s*,?\s*|["']?(?:set-)?cookie2?["']?[ \t]*:[ \t]*\[(?=((?:\s*(["'])(?:(?!\3)[^\r\n\\]|\\[^\r\n])*\3\s*,)*))\2[^\]]*)$/i;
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
