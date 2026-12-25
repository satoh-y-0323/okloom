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

type Env = Readonly<Record<string, string | undefined>>;
type Entry = { readonly key: string; readonly value: string };

/** 値を伏せるときに `[REDACTED:<名前>]` に出す名前 */
const REDACTED_NAME = "GIT_CONFIG";
const PAIR = /^GIT_CONFIG_(KEY|VALUE)_(\d+)$/;

/** `https://<認証情報>@…`。ssh の `git@` のような利用者の名前だけのものは数えない */
const USERINFO =
  /(?:https?:\/\/([^/\s@?#]+(?:@[^/\s@?#]+)*)|[a-z][a-z0-9+.-]*:\/\/([^/\s@:?#]*:[^/\s?#]*))@/gi;
/** 認証情報そのものではない credential の設定（対話を止める・照らし方を決める） */
const PLAIN_CREDENTIAL_VARIABLES = new Set([
  "interactive",
  "guiprompt",
  "usehttppath",
  "sanitizeprompt",
  "protectprotocol",
]);
const SECRET_VARIABLE = /(?:token|password|passwd|passphrase|secret|pass|cookiefile)$/;

/** 設定の名前（`section.<任意の文字列>.variable`）の、最初と最後の部分 */
function partsOf(key: string): { readonly section: string; readonly variable: string } {
  const lower = key.toLowerCase();
  return {
    section: lower.slice(0, Math.max(lower.indexOf("."), 0)),
    variable: lower.slice(lower.lastIndexOf(".") + 1),
  };
}

const userinfosIn = (text: string): string[] =>
  [...text.matchAll(USERINFO)].map((match) => match[1] ?? match[2] ?? "");

/** 認証情報に当たる項目か */
function isCredential({ key, value }: Entry): boolean {
  if (userinfosIn(key).length > 0) return true;
  if (value === "") return false;
  if (userinfosIn(value).length > 0) return true;
  const { section, variable } = partsOf(key);
  if (section === "credential") return !PLAIN_CREDENTIAL_VARIABLES.has(variable);
  if (section === "http" && variable === "extraheader") return true;
  // scheme のない `user:password@host` の形
  if (variable === "proxy") return value.includes("@");
  return (section === "core" && variable === "askpass") || SECRET_VARIABLE.test(variable);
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
  const count = /^\s*\+?(\d+)$/.exec(variableIn(env, "GIT_CONFIG_COUNT", platform) ?? "")?.[1];
  const kept = [...pairsIn(env, platform)]
    .filter(([at]) => at < Number(count ?? 0))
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

/** 環境変数で渡された、認証情報に当たる git の設定 */
function credentialsIn(env: Env, platform: NodeJS.Platform): Entry[] {
  const pairs = [...pairsIn(env, platform).values()].map(({ key = "", value = "" }) => ({
    key,
    value,
  }));
  const parameters = parametersIn(variableIn(env, "GIT_CONFIG_PARAMETERS", platform) ?? "") ?? [];
  return [...pairs, ...parameters].filter(isCredential);
}

/** 認証情報に当たる git の設定が、環境変数で渡されているか */
export const hasGitCredentials = (
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): boolean => credentialsIn(env, platform).length > 0;

/** `利用者:パスワード` の、秘密の部分。パスワードがなければ、利用者の所にトークンを置いたもの */
function secretsOfUserinfo(userinfo: string): string[] {
  const colon = userinfo.indexOf(":");
  const secret = colon === -1 ? userinfo : userinfo.slice(colon + 1);
  try {
    return [secret, decodeURIComponent(secret)];
  } catch {
    return [secret];
  }
}

function secretsOf({ key, value }: Entry): string[] {
  const { section, variable } = partsOf(key);
  const found = [...userinfosIn(key), ...userinfosIn(value)].flatMap(secretsOfUserinfo);
  if (variable === "extraheader") {
    const [scheme = "", ...rest] = value
      .slice(value.indexOf(":") + 1)
      .trim()
      .split(/\s+/);
    const token = rest.at(-1) ?? scheme;
    // 認証に見えない名前のヘッダーの、英単語だけの値（`X-Env: production` など）は伏せない。伏せると出力が読めなくなる
    const name = value.slice(0, Math.max(value.indexOf(":"), 0));
    if (/auth|token|key|secret|cookie|pass/i.test(name) || !/^[A-Za-z]+$/.test(token)) {
      found.push(token);
    }
    if (scheme.toLowerCase() === "basic") {
      found.push(...secretsOfUserinfo(Buffer.from(token, "base64").toString("utf8")));
    }
  } else if (variable === "proxy") {
    found.push(...secretsOfUserinfo(value.slice(0, Math.max(value.lastIndexOf("@"), 0))));
  } else if (section === "credential") {
    // 助けのコマンドの中に直接書いたもの。助けの名前（`store` など）は伏せない
    for (const match of value.matchAll(/password=([^\s;"'}]+)/gi)) found.push(match[1] ?? "");
  } else if (SECRET_VARIABLE.test(variable) && variable !== "cookiefile") {
    found.push(value);
  }
  return found;
}

/** 環境変数で渡された git の設定の中の、伏せる値。名前と値の組 */
export function gitCredentialValues(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): [string, string][] {
  const values = credentialsIn(env, platform).flatMap(secretsOf);
  return [...new Set(values)].map((value) => [REDACTED_NAME, value]);
}
