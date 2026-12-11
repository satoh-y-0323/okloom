/**
 * Okloom が動かすコマンド（検証ゲート・Stop hook など）の出力を、文字列にする。
 *
 * プラグイン（plugin/lib/）と CLI（packages/cli/src/）の両方が使う。プラグインはビルドも npm の依存も
 * 持たないので、同じ内容のファイルを 2 か所に置き、正本は plugin/lib/output-encoding.ts にする
 * （食い違いは scripts/shared-files.test.ts が検出する。decisions.md「M4 #135」）。
 *
 * 出力は UTF-8 として読む。Windows では、UTF-8 として読めない行だけを OS の既定の文字コード
 * （ANSI コードページ。日本語の Windows なら cp932）で読み直す。Python など多くのコマンドは、
 * パイプに書くとき OS の既定の文字コードで書くため（Issue #49）。子プロセスの環境変数は変えない。
 * Windows 以外では読み直さず、これまでと同じく UTF-8 として読む。
 */
import { spawnSync } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

/** 出力のバイト列を、受け取った順に文字列にする */
export type OutputDecoder = {
  /** 文字列にできたところまでを返す。残りは次の write か end で返す */
  write(chunk: Buffer): string;
  /** 残りをすべて返す */
  end(): string;
};

/**
 * 改行がないまま、これだけたまったら行の終わりを待たずに読む。進み具合の表示のように
 * 改行を出さないコマンドで、出力をため込み続けないため
 */
const MAX_LINE_BYTES = 64 * 1024;
const LF = 0x0a;

/**
 * 出力の読み方を作る。`fallback` は UTF-8 として読めない行を読み直す文字コード
 * （WHATWG Encoding の名前。例：`shift_jis`）。null なら読み直さず、UTF-8 として読む
 * （読めないバイトは U+FFFD になる）。
 *
 * 読み直しは行ごとに決める。シェルを通したコマンドでは、UTF-8 で書くもの（Node など）と
 * OS の既定の文字コードで書くもの（Python など）の出力が 1 つのパイプに混ざるため。
 * 改行（0x0A）は、cp932 などの 2 バイト文字の途中には現れないので、行の区切りに使える。
 */
export function createOutputDecoder(fallback: string | null): OutputDecoder {
  if (fallback === null) {
    const decoder = new StringDecoder("utf8");
    return { write: (chunk) => decoder.write(chunk), end: () => decoder.end() };
  }
  // BOM は取り除かずにそのまま残す（StringDecoder と同じ）
  const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const other = new TextDecoder(fallback);
  const decodeLine = (bytes: Uint8Array): string => {
    try {
      return utf8.decode(bytes);
    } catch {
      return other.decode(bytes);
    }
  };
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  const takePending = (rest: Buffer): Buffer => {
    const line = pending.length === 0 ? rest : Buffer.concat([...pending, rest]);
    pending = [];
    pendingBytes = 0;
    return line;
  };
  return {
    write(chunk) {
      let text = "";
      let start = 0;
      for (let end = chunk.indexOf(LF); end !== -1; end = chunk.indexOf(LF, start)) {
        text += decodeLine(takePending(chunk.subarray(start, end + 1)));
        start = end + 1;
      }
      if (start < chunk.length) {
        pending.push(chunk.subarray(start));
        pendingBytes += chunk.length - start;
        if (pendingBytes >= MAX_LINE_BYTES) text += decodeLine(takePending(Buffer.alloc(0)));
      }
      return text;
    },
    end() {
      return pendingBytes === 0 ? "" : decodeLine(takePending(Buffer.alloc(0)));
    },
  };
}

/** Windows のコードページ番号を、TextDecoder が読める文字コードの名前にする。読めないものは null */
export function encodingForCodePage(codePage: number): string | null {
  const label =
    codePage >= 1250 && codePage <= 1258
      ? `windows-${codePage}`
      : (
          {
            866: "ibm866",
            874: "windows-874",
            932: "shift_jis",
            936: "gbk",
            949: "euc-kr",
            950: "big5",
          } as Readonly<Record<number, string>>
        )[codePage];
  if (label === undefined) return null;
  try {
    // Node が full-icu でなければ、UTF-8 以外を読めない
    new TextDecoder(label);
    return label;
  } catch {
    return null;
  }
}

let systemFallback: string | null | undefined;

/**
 * UTF-8 として読めない出力を読み直す文字コード。Windows では ANSI コードページ
 * （レジストリの `HKLM\SYSTEM\CurrentControlSet\Control\Nls\CodePage` の `ACP`）、
 * それ以外の OS と、読めないとき（UTF-8 のコードページ 65001 を含む）は null
 */
export function systemFallbackEncoding(): string | null {
  if (process.platform !== "win32") return null;
  if (systemFallback === undefined) {
    const codePage = readAnsiCodePage();
    systemFallback = codePage === null ? null : encodingForCodePage(codePage);
  }
  return systemFallback;
}

function readAnsiCodePage(): number | null {
  const result = spawnSync(
    "reg",
    ["query", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage", "/v", "ACP"],
    { encoding: "utf8", windowsHide: true },
  );
  if (result.error !== undefined || result.status !== 0) return null;
  const match = /\bACP\s+REG_SZ\s+(\d+)/.exec(result.stdout);
  return match === null ? null : Number(match[1]);
}
