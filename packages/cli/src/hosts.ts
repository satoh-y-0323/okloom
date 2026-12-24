/** 接続先（`ホスト[:ポート]`）の見分け。サンドボックスの許可（sandbox.ts）と、init の案（sandbox-observe.ts）が使う */
import { isIP } from "node:net";

/**
 * 名前で届く、クラウドのメタデータの窓口（認証情報を返す）。出典：Google Cloud「View and query VM metadata」
 * （https://docs.cloud.google.com/compute/docs/metadata/querying-metadata 。取得日 2026-12-22）。
 * ほかのクラウドの窓口は IP アドレス（169.254.169.254 など）なので、IP アドレスとして外れる
 */
const METADATA_HOSTS = ["metadata.google.internal", "metadata.goog"];

/** `ホスト[:ポート]` を分ける。コロンが 2 つ以上なら IPv6 */
export function splitHost(entry: string): { host: string; port: string | null } {
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(entry);
  if (bracketed !== null) return { host: bracketed[1] ?? "", port: bracketed[2] ?? null };
  const match = /^([^:]+):(\d+)$/.exec(entry);
  return match === null
    ? { host: entry, port: null }
    : { host: match[1] ?? "", port: match[2] ?? null };
}

/** 動かすマシンやネットワークの中に届きうるので、人が決めずに許さない接続先の理由。当たらなければ null */
export function insideHostReason(entry: string): string | null {
  const host = splitHost(entry).host.toLowerCase().replace(/\.$/, "");
  if (isIP(host) !== 0 || host.includes(":")) {
    return "IP アドレス（クラウドのメタデータの窓口や、サンドボックスの外のネットワークに届きうる）";
  }
  if (host === "localhost" || host.endsWith(".localhost")) {
    return "localhost（許すと、サンドボックスの外のこのマシンのサービスに届く）";
  }
  if (METADATA_HOSTS.includes(host)) return "クラウドのメタデータの窓口（認証情報を返す）";
  if (!host.includes(".")) {
    return "点のない 1 語のホスト名（動かすネットワークによって違う相手に届く）";
  }
  return null;
}

/** 英数字とハイフンの語を点でつないだ、1 つのホストを指す名前（日本語などの名前は `xn--` の形） */
const SINGLE_HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

/** 1 つのホストを指す名前でなければ、その理由。IP アドレスは insideHostReason が見分ける */
export function notSingleHostReason(entry: string): string | null {
  return SINGLE_HOST.test(splitHost(entry).host.toLowerCase())
    ? null
    : "1 つのホストを指す名前ではない（英数字・ハイフン・点だけの名前を許します。日本語などの名前は `xn--` の形）";
}

/** 人が設定に書いた接続先（ワイルドカード・ポート付きを含む）が、entry を許しているか */
export function coveredBy(allow: readonly string[], entry: string): boolean {
  const seen = splitHost(entry.toLowerCase());
  return allow.some((pattern) => {
    const allowed = splitHost(pattern.toLowerCase());
    const host = allowed.host.startsWith("*.")
      ? seen.host.endsWith(allowed.host.slice(1))
      : seen.host === allowed.host;
    // sandbox.ts は 443 と 80 のポートを省いて記録する
    const port =
      allowed.port === null ||
      (seen.port === null ? ["443", "80"].includes(allowed.port) : seen.port === allowed.port);
    return host && port;
  });
}
