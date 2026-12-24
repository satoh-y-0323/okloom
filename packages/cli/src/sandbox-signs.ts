/**
 * enforce のサンドボックスの中で落ちたコマンドの、原因の手がかり（docs/decisions.md「#420」）。
 *
 * サンドボックスが止めた操作の記録に残らないもの（外の localhost・UNIX ソケット・プロキシを使わない接続）を、出力の文と、
 * 作業役には書き換えられない事実（中の名前空間のカーネルの数・サンドボックスの外の様子）の両方がそろったときだけ手がかりに
 * する。出力は作業役のコードが自由に書けるので、手がかりだけでは合否も人に回すかも決めない。
 *
 * 出力の文は言語や道具ごとにコードに書かず、出典付きのデータ（`packages/cli/packs/common/sandbox-signs.json`）から読む
 */
import { readFileSync, statSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { snmp6Value, snmpValue } from "./unrouted.ts";

const DATA_FILE = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "packs",
  "common",
  "sandbox-signs.json",
);

export type SignId = "unwritable" | "refusedSocket" | "noRoute" | "loopback";

export const SANDBOX_SIGNS = (
  JSON.parse(readFileSync(DATA_FILE, "utf8")) as {
    readonly signs: readonly {
      readonly id: SignId;
      readonly patterns: readonly string[];
      readonly sources: readonly {
        readonly url: string;
        readonly title: string;
        readonly retrievedAt: string;
      }[];
    }[];
  }
).signs;

function patternOf(id: SignId, flags = "i"): RegExp {
  const sign = SANDBOX_SIGNS.find((s) => s.id === id);
  if (sign === undefined) throw new Error(`${DATA_FILE} に ${id} がありません`);
  return new RegExp(sign.patterns.join("|"), flags);
}

/** 書けなかったときの文 */
export const UNWRITABLE = patternOf("unwritable");
const REFUSED_SOCKET = patternOf("refusedSocket");
const NO_ROUTE = patternOf("noRoute");
const LOOPBACK = patternOf("loopback", "gi");

/** 確かめるポートとソケットの数の上限 */
const TARGET_LIMIT = 20;
/** 外の localhost が答えないときに抜け出す、安全の上限（ミリ秒） */
const CONNECT_LIMIT_MS = 2_000;

export type SandboxClueKind = "localhost" | "unix_socket" | "unrouted";

/** 手がかり 1 つ。target は localhost ならポート、unix_socket ならソケットの名前（パスは書かない）、ほかは null */
export type SandboxClue = { readonly kind: SandboxClueKind; readonly target: string | null };

/** 中の名前空間のカーネルの数。名前空間は起動ごとに新しいので、終わりの値だけで足りる。読めなければ null */
export type NetCounts = {
  /** 相手に断られた TCP の接続（RFC 1213 の tcpAttemptFails） */
  readonly refused: number | null;
  /** 経路がないか受け手がなくて届かなかった送信（unrouted.ts と同じ数え方） */
  readonly unrouted: number | null;
};

/**
 * コマンドが終わった後に、中の名前空間の数をファイルに書き出す 1 行にする（Linux）。終了コードは変えない。
 * file はシェルに渡せる形に引用してあるもの
 */
export function withNetCounts(command: string, file: string): string {
  return `(\n${command}\n)\nokloom_status=$?\ncat /proc/net/snmp /proc/net/snmp6 > ${file} 2>/dev/null\nexit $okloom_status`;
}

/** withNetCounts が書き出したものを読む。ファイルがなければ（時間切れで止めたなど）null */
export function readNetCounts(file: string): NetCounts | null {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const sum = (values: readonly (number | null)[]): number | null =>
    values.reduce<number | null>((a, b) => (a === null || b === null ? null : a + b), 0);
  return {
    refused: snmpValue(text, "Tcp", "AttemptFails"),
    unrouted: sum([
      snmpValue(text, "Ip", "OutNoRoutes"),
      snmpValue(text, "Udp", "NoPorts"),
      // IPv6 を切った機械では項目がない
      ...(/^Ip6/m.test(text)
        ? [snmp6Value(text, "Ip6OutNoRoutes"), snmp6Value(text, "Udp6NoPorts")]
        : []),
    ]),
  };
}

/** 出力に出た、同じマシンのポート */
export function loopbackPortsIn(output: string): number[] {
  const ports = [...output.matchAll(LOOPBACK)]
    .map((match) => Number(match.groups?.port))
    .filter((port) => port > 0 && port <= 65_535);
  return [...new Set(ports)].slice(0, TARGET_LIMIT);
}

/** 出力の、止められたときの文と同じ行に出た絶対パス */
export function refusedPathsIn(output: string): string[] {
  const paths = output
    .split(/\r?\n/)
    .filter((line) => REFUSED_SOCKET.test(line))
    .flatMap((line) => [...line.matchAll(/(?<![\w.~-])\/[^\s'"`,;:()[\]]+/g)])
    .map((match) => posix.normalize(match[0]).replace(/^\/+/, "/").replace(/\.+$/, ""));
  return [...new Set(paths)].slice(0, TARGET_LIMIT);
}

/** サンドボックスの外の様子。テストで差し替える */
export type OutsideProbe = {
  /** 外の localhost で待ち受けているか */
  listening(port: number): Promise<boolean>;
  /** 外では UNIX ソケットか */
  isSocket(path: string): boolean;
};

function accepts(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (value: boolean) => () => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(CONNECT_LIMIT_MS, done(false));
    socket.once("connect", done(true));
    socket.once("error", done(false));
  });
}

export const OUTSIDE: OutsideProbe = {
  listening: async (port) =>
    (await Promise.all(["127.0.0.1", "::1"].map((host) => accepts(host, port)))).includes(true),
  isSocket: (path) => {
    try {
      return statSync(path).isSocket();
    } catch {
      return false;
    }
  },
};

/** 落ちたコマンドの出力と、中の数と、外の様子から、手がかりを集める */
export async function cluesOf(
  output: string,
  counts: NetCounts | null,
  outside: OutsideProbe = OUTSIDE,
): Promise<SandboxClue[]> {
  const ports = (counts?.refused ?? 0) > 0 ? loopbackPortsIn(output) : [];
  const listening = await Promise.all(ports.map((port) => outside.listening(port)));
  const sockets = refusedPathsIn(output).filter((path) => outside.isSocket(path));
  return [
    ...ports
      .filter((_, i) => listening[i])
      .map((port) => ({ kind: "localhost" as const, target: String(port) })),
    ...[...new Set(sockets.map((path) => posix.basename(path)))].map((name) => ({
      kind: "unix_socket" as const,
      target: name,
    })),
    ...((counts?.unrouted ?? 0) > 0 && NO_ROUTE.test(output)
      ? [{ kind: "unrouted" as const, target: null }]
      : []),
  ];
}

/** 2 つの起動が、同じ手がかりで落ちたか */
export function sharedClues(
  a: readonly SandboxClue[],
  b: readonly SandboxClue[],
): readonly SandboxClue[] {
  return a.filter((x) => b.some((y) => y.kind === x.kind && y.target === x.target));
}

/** 手がかりと直し方の文。公開されるコメントにも書く */
export function clueNote(clues: readonly SandboxClue[]): string {
  const list = (kind: SandboxClueKind): string =>
    clues
      .filter((c) => c.kind === kind)
      .map((c) => `\`${c.target}\``)
      .join("、");
  const has = (kind: SandboxClueKind): boolean => clues.some((c) => c.kind === kind);
  const causes = [
    ...(has("localhost")
      ? [
          `このマシンの localhost のポート ${list("localhost")} では、サンドボックスの外でサービスが動いています。サンドボックスの中の localhost は外と別なので、届きません`,
        ]
      : []),
    ...(has("unix_socket")
      ? [
          `UNIX ソケット（${list("unix_socket")}）への接続が断られました。サンドボックスの中からは使えません`,
        ]
      : []),
    ...(has("unrouted")
      ? [
          "プロキシを使わない接続が、外に届きませんでした。サンドボックスの中からは、プロキシの環境変数（HTTP_PROXY・HTTPS_PROXY）を見る接続だけが、許した接続先に届きます",
        ]
      : []),
  ];
  return `サンドボックスの中で動かないためかもしれない手がかりがあります。${causes.join("。")}。直し方：要るサービスをコマンドの中で起動して使う（localhost の場合）、プロキシの環境変数を見る形で接続して接続先を設定の sandbox.allow に足す（外への接続の場合）、どちらもできなければ、人がその段を設定の sandbox.outside に足してサンドボックスの外で動かす（足すと、その実行は毎回人に回ります）`;
}
