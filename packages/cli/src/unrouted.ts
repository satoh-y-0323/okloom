/**
 * Linux のサンドボックス（srt）の中で、プロキシを使わずに外へ出ようとして届かなかった送信を数える
 * （docs/decisions.md「#383」）。
 *
 * srt の Linux の記録に残るのは、プロキシに頼んで断られた接続だけ。プロキシの環境変数を見ない接続（Node の http・
 * IP アドレスへの直接の接続など）は、中の名前空間に外への経路がないので止まるが、記録に残らない。カーネルが名前空間ごとに
 * 持つ数を、動かす前と後で比べて見分ける。接続先は分からない。
 */
import { readFileSync } from "node:fs";

/** `/proc/net/snmp` の「見出しの行・値の行」の組から、項目の値を読む。なければ 0 */
export function snmpValue(text: string, protocol: string, name: string): number {
  const rows = text
    .split("\n")
    .filter((line) => line.startsWith(`${protocol}:`))
    .map((line) => line.split(/\s+/).slice(1));
  const index = rows[0]?.indexOf(name) ?? -1;
  return index === -1 ? 0 : Number(rows[1]?.[index] ?? 0);
}

/** `/proc/net/snmp6` の「名前 値」の行から、項目の値を読む。なければ 0 */
export function snmp6Value(text: string, name: string): number {
  const line = text.split("\n").find((l) => l.split(/\s+/)[0] === name);
  return Number(line?.split(/\s+/)[1] ?? 0);
}

/**
 * この名前空間で、経路がないか受け手がなくて届かなかった送信の数（UDP の受け手のない分は、外の名前解決
 * （127.0.0.53 など）に届かなかったもの）。サンドボックスの外と、数えられない OS では null
 */
export function unroutedPackets(): number | null {
  if (process.platform !== "linux" || process.env.SANDBOX_RUNTIME !== "1") return null;
  const read = (path: string): string | null => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return null;
    }
  };
  const v4 = read("/proc/net/snmp");
  if (v4 === null) return null;
  // IPv6 を切った機械では snmp6 がない
  const v6 = read("/proc/net/snmp6") ?? "";
  return (
    snmpValue(v4, "Ip", "OutNoRoutes") +
    snmpValue(v4, "Udp", "NoPorts") +
    snmp6Value(v6, "Ip6OutNoRoutes") +
    snmp6Value(v6, "Udp6NoPorts")
  );
}
