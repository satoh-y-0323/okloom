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

const DATA_FILE = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "packs",
  "common",
  "secret-patterns.json",
);

export const SECRET_PATTERN_DATA = (
  JSON.parse(readFileSync(DATA_FILE, "utf8")) as {
    readonly patterns: readonly {
      readonly id: string;
      readonly description: string;
      readonly pattern: string;
      readonly flags: string;
      readonly sources: readonly {
        readonly url: string;
        readonly title: string;
        readonly retrievedAt: string;
      }[];
    }[];
  }
).patterns;

/** 形で見分ける秘密。置き換えの `$1` は残す部分（1 つめの括弧がなければ空） */
export const SECRET_PATTERNS: readonly (readonly [RegExp, string])[] = SECRET_PATTERN_DATA.map(
  ({ pattern, flags }) => {
    const keeps = /^\((?!\?)/.test(pattern);
    return [new RegExp(pattern, flags), keeps ? "$1[REDACTED]" : "[REDACTED]"];
  },
);

const SECRET_NAME =
  /(TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|AUTH(?!OR(?!I[ZT]))|COOKIE|SESSION)/i;
/** 名前は似ているが、値は画面の種類など秘密ではないもの */
const NOT_SECRET_NAME = /^(XDG_|DESKTOP_SESSION$)/i;

/** 値を伏せる環境変数の名前か（コミットの作者の名前などの AUTHOR は伏せない） */
export function isSecretEnvName(name: string): boolean {
  // 渡したトークンの名前の一覧で、値は入っていない。伏せると、名前だけのログまで読めなくなる
  if (name === READ_TOKENS_ENV) return false;
  return SECRET_NAME.test(name) && !NOT_SECRET_NAME.test(name);
}

/** これより短い値は伏せない（短い値は普通の文字列と見分けられず、ほかの文字列まで消してしまう） */
export const MIN_SECRET_LENGTH = 8;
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
 * 形で見分けられる秘密は `[REDACTED]` に置き換える。一度伏せた文字列にもう一度当てても変わらない
 */
export function createRedactor(env: NodeJS.ProcessEnv): (text: string) => string {
  const found = secretValuePattern(
    Object.entries(env).filter(
      (entry): entry is [string, string] =>
        isSecretEnvName(entry[0]) &&
        typeof entry[1] === "string" &&
        entry[1].length >= MIN_SECRET_LENGTH,
    ),
  );
  return (text: string): string => {
    let out = text;
    if (found !== null) {
      out = out.replace(found.pattern, (value) => `[REDACTED:${found.names.get(value) ?? "env"}]`);
    }
    for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
    return out;
  };
}

/**
 * コマンドの出力をログや記録に書く前に伏せる関数を作る。env はコマンドに渡した環境、ほかにランナーの環境の秘密も伏せる。
 * 読み取り専用のトークン（docs/decisions.md「#418」）は、渡した名前で伏せる
 */
export function createOutputRedactor(env: NodeJS.ProcessEnv): (text: string) => string {
  const tokens = readTokenRedactor(env) ?? ((text: string) => text);
  const redact = createRedactor({ ...process.env, ...env });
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

/** 1 行がこれより長ければ、行の終わりを待たずに空白の所で伏せる（文字） */
const LINE_LIMIT = 1024 * 1024;
/** 終わりの来ない秘密鍵を待つ上限（文字） */
const KEY_LIMIT = 64 * 1024;
const KEY_BEGIN = /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----/g;
const KEY_END = /-----END [A-Z ]{0,40}PRIVATE KEY-----/;
/** 次の行に値が来る、名前だけの行 */
const NAME_LINE = /\\*["']name\\*["']\s*:[^\n]*$/i;

/**
 * 流れてくる出力を、行の区切りで伏せながら返す。秘密が受け取った区切りをまたいでも伏せられるよう、終わっていない行と、
 * 終わりの来ていない秘密鍵は次まで待つ
 */
export class StreamRedactor {
  readonly #redact: (text: string) => string;
  #pending = "";

  constructor(redact: (text: string) => string) {
    this.#redact = redact;
  }

  push(text: string): string {
    this.#pending += text;
    const cut = this.#cut();
    if (cut === 0) return "";
    const ready = this.#pending.slice(0, cut);
    this.#pending = this.#pending.slice(cut);
    return this.#redact(ready);
  }

  end(): string {
    const rest = this.#pending;
    this.#pending = "";
    return rest === "" ? "" : this.#redact(rest);
  }

  #cut(): number {
    const text = this.#pending;
    let cut = text.lastIndexOf("\n") + 1;
    if (cut === 0 && text.length > LINE_LIMIT) {
      cut = Math.max(text.lastIndexOf(" "), text.lastIndexOf("\t")) + 1 || text.length;
    }
    const begin = [...text.matchAll(KEY_BEGIN)].at(-1)?.index;
    if (
      begin !== undefined &&
      begin < cut &&
      text.length - begin < KEY_LIMIT &&
      !KEY_END.test(text.slice(begin, cut))
    ) {
      cut = begin;
    }
    while (cut > 0 && text.length - cut < LINE_LIMIT) {
      const start = text.lastIndexOf("\n", cut - 2) + 1;
      if (!NAME_LINE.test(text.slice(start, cut).trimEnd())) break;
      cut = start;
    }
    return cut;
  }
}
