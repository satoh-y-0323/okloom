/**
 * git の設定を渡す環境変数（`GIT_CONFIG_COUNT` の組と `GIT_CONFIG_PARAMETERS`）のうち、認証情報に当たる項目を見分ける
 * （docs/decisions.md「#447」）。
 *
 * - 作業役と検証のコマンドに渡す環境からは、その項目だけを除き、番号を詰め直す（cloud-env.ts）。`safe.directory` などの
 *   ふつうの設定と、値を空にして前の設定を消す項目（`credential.helper=` など）は残す
 * - 除いた値は、コマンドの出力に出たら伏せる（redact.ts）
 *
 * 形は git の公式の文書（https://git-scm.com/docs/git-config の ENVIRONMENT）による。`GIT_CONFIG_PARAMETERS` は、`git -c` が
 * 子のプロセスに渡す git の内部の形で、文書にはない。読めなければ丸ごと除く
 */

import { certainShapesIn, isTokenAsUser, looksOrdinary } from "./secret-shapes.ts";

type Env = Readonly<Record<string, string | undefined>>;
type Entry = { readonly key: string; readonly value: string };

/** 値を伏せるときに `[REDACTED:<名前>]` に出す名前 */
const REDACTED_NAME = "GIT_CONFIG";
const PAIR = /^GIT_CONFIG_(KEY|VALUE)_(\d+)$/;

/** URL の `<利用者>:<パスワード>@` の部分 */
const USERINFO = /[a-z][a-z0-9+.-]*:\/\/([^/\s?#]+)@/gi;
const USERINFO_AT = /\/\/[^/\s?#]+@/g;
/** URL の問い合わせの文字列に入った認証情報 */
const QUERY = /[?&;]([\w.-]+)=([^&\s#'"]+)/g;
const SECRET_QUERY = /token|passw|secret|api[_-]?key|access[_-]?key|signature|^(?:pat|sig|auth)$/i;
/** 認証情報そのものではない credential の設定（対話を止める・照らし方を決める） */
const PLAIN_CREDENTIAL_VARIABLES = new Set([
  "interactive",
  "guiprompt",
  "usehttppath",
  "sanitizeprompt",
  "protectprotocol",
]);
const SECRET_VARIABLE =
  /(?:token|password|passwd|passphrase|secret|pass|cookiefile|api-?key|access-?key)$|(?:^|-)pat$/;

/** 設定の名前（`section.<任意の文字列>.variable`）の、最初と最後の部分 */
function partsOf(key: string): { readonly section: string; readonly variable: string } {
  const lower = key.toLowerCase();
  return {
    section: lower.slice(0, Math.max(lower.indexOf("."), 0)),
    variable: lower.slice(lower.lastIndexOf(".") + 1),
  };
}

const userinfosIn = ({ key, value }: Entry): string[] => [
  ...[key, value].flatMap((text) => [...text.matchAll(USERINFO)].map((match) => match[1] ?? "")),
  // scheme のない `user:password@host` の形
  ...(partsOf(key).variable === "proxy" && !value.includes("://") && value.includes("@")
    ? [value.slice(0, value.lastIndexOf("@"))]
    : []),
];

const queriesIn = ({ key, value }: Entry): string[] =>
  [key, value]
    .filter((text) => text.includes("://"))
    .flatMap((text) => [...text.matchAll(QUERY)])
    .flatMap(([, name = "", secret = ""]) => (SECRET_QUERY.test(name) ? [secret] : []));

/** パスワードがあるか、利用者の所にトークンを置いたもの。`git@` や `bot@` のような名前だけのものは数えない */
const isSecretUserinfo = (userinfo: string): boolean =>
  userinfo.includes(":") || isTokenAsUser(userinfo);

/** 認証情報に当たる項目か */
function isCredential(entry: Entry): boolean {
  const { key, value } = entry;
  if (userinfosIn({ key, value: "" }).some(isSecretUserinfo)) return true;
  if (value === "") return false;
  const { section, variable } = partsOf(key);
  // 署名に使う鍵の名前か公開鍵
  if (section === "user" && variable === "signingkey") return false;
  if (userinfosIn(entry).some(isSecretUserinfo) || queriesIn(entry).length > 0) return true;
  // 読み込む先のファイルに認証情報を書いて渡す形がある
  if ((section === "include" || section === "includeif") && variable === "path") return true;
  if (section === "credential") return !PLAIN_CREDENTIAL_VARIABLES.has(variable);
  if (section === "http" && variable === "extraheader") return true;
  return (
    (section === "core" && variable === "askpass") ||
    SECRET_VARIABLE.test(variable) ||
    // 利用者の名前だけの URL は、上で名前と決めたもの
    !certainShapesIn(`${key} ${value}`.replace(USERINFO_AT, "//")).next().done
  );
}

const nameOf = (name: string, platform: NodeJS.Platform): string =>
  platform === "win32" ? name.toUpperCase() : name;

/** 番号の付いた組。`GIT_CONFIG_COUNT` の範囲の外のものも含む */
function pairsIn(env: Env, platform: NodeJS.Platform): Map<number, Partial<Entry>> {
  const pairs = new Map<number, Partial<Entry>>();
  for (const [name, value] of Object.entries(env)) {
    const match = PAIR.exec(nameOf(name, platform));
    if (match === null || value === undefined) continue;
    const at = Number(match[2]);
    pairs.set(at, { ...pairs.get(at), [match[1] === "KEY" ? "key" : "value"]: value });
  }
  return pairs;
}

const QUOTED = String.raw`(?:'[^']*'|\\['!])+`;
const PARAMETER = new RegExp(String.raw`(${QUOTED})(?:(=)(${QUOTED})?)?(?:\s+|$)`, "y");
const unquote = (text: string): string =>
  text.replace(/'([^']*)'|\\(['!])/g, (_, quoted, escaped) => quoted ?? escaped);

/** `GIT_CONFIG_PARAMETERS` の項目（`'key'='value'` と、古い git の `'key=value'`）。読めなければ null */
function parametersIn(text: string): (Entry & { readonly source: string })[] | null {
  const found: (Entry & { source: string })[] = [];
  PARAMETER.lastIndex = text.length - text.trimStart().length;
  while (PARAMETER.lastIndex < text.length) {
    const match = PARAMETER.exec(text);
    if (match === null) return null;
    const first = unquote(match[1] ?? "");
    const equal = first.indexOf("=");
    const old = match[2] === undefined && equal !== -1;
    found.push({
      key: old ? first.slice(0, equal) : first,
      value: old ? first.slice(equal + 1) : unquote(match[3] ?? ""),
      source: match[0].trim(),
    });
  }
  return found;
}

const variableIn = (env: Env, wanted: string, platform: NodeJS.Platform): string | undefined =>
  Object.entries(env).find(([name]) => nameOf(name, platform) === wanted)?.[1];

/** `GIT_CONFIG_COUNT` の数。なければ 0、読めなければ null */
function countIn(env: Env, platform: NodeJS.Platform): number | null {
  const text = variableIn(env, "GIT_CONFIG_COUNT", platform) ?? "";
  if (text === "") return 0;
  const count = /^\s*\+?(\d+)$/.exec(text)?.[1];
  return count === undefined ? null : Number(count);
}

/**
 * 認証情報に当たる git の設定を除いた環境。残す項目は順番を変えずに番号を詰め直す。名前か値の欠けた組と、数の読めない
 * `GIT_CONFIG_COUNT` の組は、git も読めないので渡さない
 */
export function withoutGitCredentials(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    const key = nameOf(name, platform);
    if (key === "GIT_CONFIG_COUNT" || key === "GIT_CONFIG_PARAMETERS" || PAIR.test(key)) continue;
    result[name] = value;
  }
  const count = countIn(env, platform) ?? 0;
  const kept = [...pairsIn(env, platform)]
    .filter(([at]) => at < count)
    .sort(([a], [b]) => a - b)
    .flatMap(([, { key, value }]) =>
      key === undefined || value === undefined ? [] : [{ key, value }],
    )
    .filter((entry) => !isCredential(entry));
  kept.forEach(({ key, value }, index) => {
    result[`GIT_CONFIG_KEY_${index}`] = key;
    result[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  if (kept.length > 0) result.GIT_CONFIG_COUNT = String(kept.length);
  const parameters = parametersIn(variableIn(env, "GIT_CONFIG_PARAMETERS", platform) ?? "") ?? [];
  const plain = parameters.filter((entry) => !isCredential(entry));
  if (plain.length > 0) {
    result.GIT_CONFIG_PARAMETERS = plain.map(({ source }) => source).join(" ");
  }
  return result;
}

/** 読めない `GIT_CONFIG_PARAMETERS` から、値を伏せるために集められるだけの項目 */
const looseParametersIn = (text: string): Entry[] =>
  text.split(/'\s+|\s+'/).map((part) => {
    const plain = part.replace(/['\\]/g, "");
    const equal = plain.indexOf("=");
    return { key: plain.slice(0, Math.max(equal, 0)), value: plain.slice(equal + 1) };
  });

/** コマンドに渡さなかった git の設定（認証情報に当たるものと、数や形が読めないもの）があるか */
export function dropsGitSettings(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const pairs = [...pairsIn(env, platform)];
  const count = countIn(env, platform);
  const parameters = parametersIn(variableIn(env, "GIT_CONFIG_PARAMETERS", platform) ?? "");
  if ((count === null && pairs.length > 0) || parameters === null) return true;
  // 数の外の組は、git も読まない
  const used = pairs
    .filter(([at]) => at < (count ?? 0))
    .map(([, { key = "", value = "" }]) => ({ key, value }));
  return [...used, ...parameters].some(isCredential);
}

/** `利用者:パスワード` の、秘密の部分。パスワードが空か `x-oauth-basic` なら、利用者の所にトークンを置いたもの */
function secretsOfUserinfo(userinfo: string): string[] {
  const colon = userinfo.indexOf(":");
  const user = colon === -1 ? userinfo : userinfo.slice(0, colon);
  const password = colon === -1 ? "" : userinfo.slice(colon + 1);
  const inUser =
    password === "" || password === "x-oauth-basic"
      ? colon === -1
        ? isTokenAsUser(user)
        : !looksOrdinary(user)
      : isTokenAsUser(user);
  const found = [...(inUser ? [user] : []), ...(password === "x-oauth-basic" ? [] : [password])];
  return found.flatMap((secret) => {
    try {
      return [secret, decodeURIComponent(secret)];
    } catch {
      return [secret];
    }
  });
}

/** ヘッダー（`名前: 値`）の値の、秘密の部分 */
function secretsOfHeader(header: string): string[] {
  const colon = header.indexOf(":");
  const name = header.slice(0, Math.max(colon, 0));
  const value = header.slice(colon + 1).trim();
  if (/cookie/i.test(name)) {
    return value.split(";").flatMap((pair) => {
      const cookie = pair.slice(pair.indexOf("=") + 1).trim();
      const named = /sess|token|auth|sid|secret/i.test(
        pair.slice(0, Math.max(pair.indexOf("="), 0)),
      );
      return named || !looksOrdinary(cookie) ? [cookie] : [];
    });
  }
  // 認証に見えない名前のヘッダーの、ふつうの語の値（`X-Env: production` など）は伏せない。伏せると出力が読めなくなる
  if (!/auth|token|key|secret|pass/i.test(name) && looksOrdinary(value)) return [];
  const [scheme = "", ...rest] = value.split(/\s+/);
  const token = rest.at(-1) ?? scheme;
  return scheme.toLowerCase() === "basic"
    ? [token, ...secretsOfUserinfo(Buffer.from(token, "base64").toString("utf8"))]
    : [token];
}

/** 助けのコマンドの中に直接書いたもの。助けの名前（`store` など）と、変数の名前（`password=$NAME`）は伏せない */
function secretsOfHelper(helper: string): string[] {
  const found = [...helper.matchAll(/password=["'\\]*([^\s;"'}\\]+)/gi)]
    .map((m) => m[1] ?? "")
    .filter((value) => !value.startsWith("$"));
  if (!found.some((value) => value.includes("%"))) return found;
  // `printf 'password=%s' <値>`
  return helper
    .split(/[\s;"'{}()\\]+/)
    .filter((word) => !/[%=$]/.test(word) && !looksOrdinary(word));
}

function secretsOf(entry: Entry): string[] {
  const { key, value } = entry;
  const { section, variable } = partsOf(key);
  const found = [...userinfosIn(entry).flatMap(secretsOfUserinfo), ...queriesIn(entry)];
  if (variable === "extraheader") found.push(...secretsOfHeader(value));
  else if (section === "credential") {
    if (variable === "helper") found.push(...secretsOfHelper(value));
    else if (isTokenAsUser(value)) found.push(value);
  } else if (SECRET_VARIABLE.test(variable) && variable !== "cookiefile") found.push(value);
  return found;
}

/** 環境変数で渡された git の設定の中の、伏せる値。名前と値の組。git の読まない組と、読めない形のものからも集める */
export function gitCredentialValues(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): [string, string][] {
  const text = variableIn(env, "GIT_CONFIG_PARAMETERS", platform) ?? "";
  const entries = [
    ...[...pairsIn(env, platform).values()].map(({ key = "", value = "" }) => ({ key, value })),
    ...(parametersIn(text) ?? looseParametersIn(text)),
  ];
  const values = entries.filter(isCredential).flatMap(secretsOf);
  return [...new Set(values)].map((value) => [REDACTED_NAME, value]);
}
