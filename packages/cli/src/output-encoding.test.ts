import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createOutputDecoder,
  encodingForCodePage,
  encodingForLocale,
  fallbackEncodingFor,
  type OutputDecoder,
  systemFallbackEncoding,
} from "./output-encoding.ts";

/** cp932 の「日本語」と「テスト」 */
const SJIS_NIHONGO = [0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea];
const SJIS_TEST = [0x83, 0x65, 0x83, 0x58, 0x83, 0x67];

function ascii(text: string): number[] {
  return [...Buffer.from(text, "ascii")];
}

/** バイト列を、指定した位置で切ったチャンクとして読ませる */
function decodeChunks(decoder: OutputDecoder, bytes: Buffer, cuts: readonly number[]): string {
  let text = "";
  let start = 0;
  for (const cut of [...cuts, bytes.length]) {
    text += decoder.write(bytes.subarray(start, cut));
    start = cut;
  }
  return text + decoder.end();
}

const UTF8_TEXT = "✓ 1 passed\nエラー: 期待と違います\n\uFEFFBOM も残す\n最後の行";

test("読み直さないとき（UTF-8 のロケールの Linux・macOS など）、UTF-8 の文字がチャンクの境目で切れても、そのまま読む", () => {
  const bytes = Buffer.from(UTF8_TEXT, "utf8");
  for (let cut = 1; cut < bytes.length; cut += 1) {
    assert.equal(decodeChunks(createOutputDecoder(null), bytes, [cut]), UTF8_TEXT);
  }
});

test("読み直すときも、UTF-8 の出力はチャンクの切れ方によらず、そのまま読む", () => {
  const bytes = Buffer.from(UTF8_TEXT, "utf8");
  for (let cut = 1; cut < bytes.length; cut += 1) {
    assert.equal(decodeChunks(createOutputDecoder("shift_jis"), bytes, [cut]), UTF8_TEXT);
  }
});

test("UTF-8 として読めない行は、指定した文字コード（cp932）で読み直す。文字の途中で切れても読める", () => {
  const bytes = Buffer.from([
    ...ascii("E   AssertionError: "),
    ...SJIS_NIHONGO,
    ...ascii("\r\n"),
    ...SJIS_TEST,
  ]);
  const expected = "E   AssertionError: 日本語\r\nテスト";
  for (let cut = 1; cut < bytes.length; cut += 1) {
    assert.equal(decodeChunks(createOutputDecoder("shift_jis"), bytes, [cut]), expected);
  }
});

test("UTF-8 の行と cp932 の行が混ざっても、行ごとに読み分ける", () => {
  const bytes = Buffer.concat([
    Buffer.from("npm: 日本語\n", "utf8"),
    Buffer.from([...SJIS_TEST, ...ascii(" failed\n")]),
    Buffer.from("npm: テスト\n", "utf8"),
  ]);
  assert.equal(
    decodeChunks(createOutputDecoder("shift_jis"), bytes, []),
    "npm: 日本語\nテスト failed\nnpm: テスト\n",
  );
});

test("改行のない出力は、たまりすぎたら行の終わりを待たずに返す", () => {
  const decoder = createOutputDecoder("shift_jis");
  assert.equal(decoder.write(Buffer.alloc(1000, 0x2e)), "");
  assert.equal(decoder.write(Buffer.alloc(64 * 1024, 0x2e)).length, 1000 + 64 * 1024);
  assert.equal(decoder.end(), "");
});

test("Windows のコードページを、TextDecoder が読める名前にする", () => {
  assert.equal(encodingForCodePage(932), "shift_jis");
  assert.equal(encodingForCodePage(936), "gbk");
  assert.equal(encodingForCodePage(1252), "windows-1252");
  assert.equal(encodingForCodePage(65001), null);
  assert.equal(encodingForCodePage(437), null);
});

test("ロケールの名前から、文字コードを決める（Linux・macOS）", () => {
  assert.equal(encodingForLocale("ja_JP.eucJP"), "euc-jp");
  assert.equal(encodingForLocale("ja_JP.EUC-JP"), "euc-jp");
  assert.equal(encodingForLocale("ja_JP.SJIS"), "shift_jis");
  assert.equal(encodingForLocale("ja_JP.Shift_JIS"), "shift_jis");
  assert.equal(encodingForLocale("zh_CN.GB18030"), "gb18030");
  assert.equal(encodingForLocale("zh_TW.Big5"), "big5");
  assert.equal(encodingForLocale("ko_KR.eucKR"), "euc-kr");
  assert.equal(encodingForLocale("de_DE.ISO-8859-15@euro"), "iso-8859-15");
  assert.equal(encodingForLocale("en_US.iso88591"), "iso-8859-1");
  // UTF-8・ASCII・文字コードが書いていない・知らないものは読み直さない
  for (const locale of [
    "ja_JP.UTF-8",
    "en_US.utf8",
    "C.UTF-8",
    "C",
    "POSIX",
    "ja_JP",
    "en_US.ANSI_X3.4-1968",
    "xx_XX.no-such-charset",
  ]) {
    assert.equal(encodingForLocale(locale), null, locale);
  }
});

test("読み直す文字コードは、Windows ではコードページから、Linux と macOS ではロケールから決める", () => {
  const noCodePage = () => assert.fail("Windows 以外でコードページを読まない");
  // Windows：ANSI コードページ。ロケールの環境変数は見ない
  assert.equal(
    fallbackEncodingFor("win32", { LANG: "ja_JP.eucJP" }, () => 932),
    "shift_jis",
  );
  assert.equal(
    fallbackEncodingFor("win32", {}, () => 1252),
    "windows-1252",
  );
  assert.equal(
    fallbackEncodingFor("win32", {}, () => 65001),
    null,
  );
  assert.equal(
    fallbackEncodingFor("win32", {}, () => null),
    null,
  );
  for (const platform of ["linux", "darwin"] as const) {
    // LC_ALL・LC_CTYPE・LANG の順で、最初に値があるもの
    assert.equal(fallbackEncodingFor(platform, { LANG: "ja_JP.eucJP" }, noCodePage), "euc-jp");
    assert.equal(
      fallbackEncodingFor(platform, { LC_CTYPE: "ja_JP.SJIS", LANG: "ja_JP.eucJP" }, noCodePage),
      "shift_jis",
    );
    assert.equal(
      fallbackEncodingFor(
        platform,
        { LC_ALL: "ja_JP.UTF-8", LC_CTYPE: "ja_JP.SJIS", LANG: "ja_JP.eucJP" },
        noCodePage,
      ),
      null,
    );
    assert.equal(
      fallbackEncodingFor(platform, { LC_ALL: "", LANG: "ja_JP.eucJP" }, noCodePage),
      "euc-jp",
    );
    // 既定の UTF-8 と、ロケールがないとき（macOS の GUI から起動したときなど）は読み直さない
    assert.equal(fallbackEncodingFor(platform, { LANG: "en_US.UTF-8" }, noCodePage), null);
    assert.equal(fallbackEncodingFor(platform, {}, noCodePage), null);
  }
});

test("EUC-JP のロケールでは、EUC-JP の行を読み直し、UTF-8 の行はそのまま読む", () => {
  const encoding = fallbackEncodingFor("linux", { LANG: "ja_JP.eucJP" }, () => null);
  const bytes = Buffer.concat([
    Buffer.from([0xa4, 0xa2, 0xa4, 0xa4, 0xa4, 0xa6, 0x0a]), // 「あいう」の EUC-JP
    Buffer.from("UTF-8 の行\n"),
  ]);
  const decoder = createOutputDecoder(encoding);
  assert.equal(decoder.write(bytes) + decoder.end(), "あいう\nUTF-8 の行\n");
});

test("この OS の読み直す文字コードは、読める名前か null", () => {
  const encoding = systemFallbackEncoding();
  if (encoding !== null) assert.doesNotThrow(() => new TextDecoder(encoding));
  if (process.platform !== "win32") {
    assert.equal(
      encoding,
      fallbackEncodingFor(process.platform, process.env, () => null),
    );
  }
});
