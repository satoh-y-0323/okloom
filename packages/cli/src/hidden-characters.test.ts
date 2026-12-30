import assert from "node:assert/strict";
import { test } from "node:test";
import {
  HIDDEN_CHARACTER_DATA,
  hiddenInIncoming,
  hiddenInText,
  hiddenIssueComment,
  linesOf,
  MAX_FOUND,
  showHidden,
  withoutLoneSpaces,
} from "./hidden-characters.ts";

/** 番号の並び（16 進数）を文字にする。見えない文字をソースに直接書かない */
const chars = (codes: string): string =>
  codes
    .split(" ")
    .map((code) => String.fromCodePoint(Number.parseInt(code, 16)))
    .join("");
const INVISIBLE = /\p{Default_Ignorable_Code_Point}/u;

test("範囲のデータは、出典と取得日があり、種類どうしが重ならず、公式の「表示されない文字」のすべてを含む", () => {
  for (const { url, retrievedAt } of HIDDEN_CHARACTER_DATA.sources) {
    assert.match(url, /^https:\/\/www\.unicode\.org\//);
    assert.match(retrievedAt, /^\d{4}-\d{2}-\d{2}$/);
  }
  const all = new Set<number>();
  for (const { id, ranges } of HIDDEN_CHARACTER_DATA.groups) {
    for (const range of ranges) {
      const [from = 0, to = from] = range.split("-").map((hex) => Number.parseInt(hex, 16));
      for (let code = from; code <= to; code++) {
        assert.ok(!all.has(code), `${id} の ${code.toString(16)} が、ほかの種類と重なる`);
        all.add(code);
      }
    }
  }
  // Node.js の持つ Unicode の表と比べる
  const wrong: string[] = [];
  for (let code = 0; code <= 0x10ffff; code++) {
    if (INVISIBLE.test(String.fromCodePoint(code)) !== all.has(code)) wrong.push(code.toString(16));
  }
  assert.deepEqual(wrong, []);
});

const STOPPED: readonly (readonly [name: string, text: string, codes: string[], count: number])[] =
  [
    [
      "異体字セレクターの続き",
      `const s = \`あ${chars("FE01 E0100 E0101")}\``,
      ["U+FE01", "U+E0100", "U+E0101"],
      3,
    ],
    ["行の先頭の異体字セレクター", chars("FE0F"), ["U+FE0F"], 1],
    ["ASCII の後の異体字セレクター", `a${chars("FE00")}`, ["U+FE00"], 1],
    ["空白の後の異体字セレクター", `あ${chars("3000 FE01")}い`, ["U+FE01"], 1],
    ["数字の後の、公式の表にない異体字セレクター", `1${chars("FE01")}`, ["U+FE01"], 1],
    ["旗ではないタグ文字", `あ${chars("E0041")}`, ["U+E0041"], 1],
    [
      "公式の一覧にない旗",
      chars("1F3F4 E0061 E0062 E0063 E007F"),
      ["U+E0061", "U+E0062", "U+E0063", "U+E007F"],
      4,
    ],
    ["終わりのない旗", chars("1F3F4 E0067 E0062"), ["U+E0067", "U+E0062"], 2],
    ["向きを変える文字（埋め込み）", `/*${chars("202E")} } */`, ["U+202E"], 1],
    ["向きを変える文字（分離）", `あ${chars("2067")}い`, ["U+2067"], 1],
    ["幅のない文字の続き", `あ${chars("200B 200D")}い`, ["U+200B", "U+200D"], 2],
    [
      "種類を交互に混ぜた並び",
      `あ${chars("FE01 200D FE02 200C")}い`,
      ["U+FE01", "U+200D", "U+FE02", "U+200C"],
      4,
    ],
    ["間に空白をはさんだ並び", `あ${chars("200B 20 200C 9 200B")}い`, ["U+200B", "U+200C"], 3],
    [
      "何も描かれない文字をはさんだ並び",
      `あ${chars("200B 2800 200C 2800 200B")}い`,
      ["U+200B", "U+200C"],
      3,
    ],
    [
      "空白をはさんで、付く相手のない異体字セレクター",
      `葛${chars("E0100 20 E0101")}`,
      ["U+E0100", "U+E0101"],
      2,
    ],
    [
      "空白をはさんだ、ほかの表示されない文字",
      `あ${chars("AD 20 34F")}い`,
      ["U+00AD", "U+034F"],
      2,
    ],
    ["ほかの表示されない文字の続き", `あ${chars("FFA0 3164")}い`, ["U+FFA0", "U+3164"], 2],
    ["変数の名前のように置いたハングルの埋め草", `{ a,${chars("3164")}}`, ["U+3164"], 1],
    ["つなぐ相手のない絵文字のつなぎ", `${chars("2764 FE0F 200D")} x`, ["U+FE0F", "U+200D"], 2],
    ["絵文字の後ろの続き", chars("2764 FE0F FE01"), ["U+FE0F", "U+FE01"], 2],
    ["ファイルの途中の BOM の続き", `a\nあ${chars("FEFF FEFF")}`, ["U+FEFF"], 2],
  ];

test("止めるもの：文字の番号と続いている数を返す", () => {
  for (const [name, text, codes, count] of STOPPED) {
    const found = hiddenInText(text);
    assert.equal(found.length, 1, `${name}: ${JSON.stringify(found)}`);
    assert.deepEqual([found[0]?.codes, found[0]?.count], [codes, count], name);
  }
});

test("止めないもの：絵文字・異体字・1 文字だけ使う幅のない文字・先頭の BOM・エスケープ", () => {
  const passed: readonly (readonly [string, string])[] = [
    ["ハート", chars("2764 FE0F")],
    ["数字のキー", chars("31 FE0F 20E3 20 23 FE0F 20E3 20 2A FE0F 20E3")],
    ["斜線のあるゼロ", chars("30 FE00")],
    ["家族", chars("1F468 200D 1F469 200D 1F467")],
    ["虹の旗", chars("1F3F3 FE0F 200D 1F308")],
    ["燃えるハートの続き", chars("2764 FE0F 200D 1F525 2764 FE0F 200D 1F525")],
    ["イングランドの旗", chars("1F3F4 E0067 E0062 E0065 E006E E0067 E007F")],
    [
      "スコットランドとウェールズの旗",
      chars("1F3F4 E0067 E0062 E0073 E0063 E0074 E007F 1F3F4 E0067 E0062 E0077 E006C E0073 E007F"),
    ],
    ["右から左の文の、異体字セレクターと空白と向きの印", chars("2764 FE0F 20 200F 5D0")],
    ["右から左の文の、空白の前後の向きの印", chars("5D0 200F 20 200F 5D1")],
    ["アラビア語の、空白の前後のアラビア文字の印", chars("627 61C 20 61C 628")],
    ["ペルシャ語の、幅のない文字と空白と向きの印", chars("645 6CC 200C 20 200F 62E")],
    ["クメール語の、空白の前後の幅のない空白", chars("1780 200B 20 200B 1781")],
    ["漢字の異体字", chars("845B E0100 57CE")],
    ["ペルシャ語", chars("645 6CC 200C 62E 648 627 647 645")],
    ["ヒンディー語", chars("915 94D 200D 937")],
    ["モンゴル語", chars("182D 180B 180E 1820")],
    ["先頭の BOM", `${chars("FEFF")}const a = 1;\r\n`],
    ["エスケープ", String.raw`const s = "\u202e\ufe01\ufe02";`],
  ];
  for (const [name, text] of passed) assert.deepEqual(hiddenInText(text), [], name);
});

test("行の番号は、CRLF でも先頭に BOM があっても 1 から数え、数の上限で止まる", () => {
  const mark = chars("202E");
  assert.deepEqual(
    hiddenInText(`${chars("FEFF")}a\r\n${mark}\r\nb${mark}\n`).map((run) => run.line),
    [2, 3],
  );
  assert.deepEqual(linesOf(`${chars("FEFF")}a\r\nb`), ["a", "b"]);
  assert.equal(hiddenInText(`${mark}x`.repeat(1000)).length, MAX_FOUND);
});

test("とても長い 1 行でも止まらない", { timeout: 60_000 }, () => {
  const long = 2_000_000;
  assert.equal(hiddenInText(`あ${chars("FE01").repeat(long)}`)[0]?.count, long);
  assert.equal(hiddenInText(`あ${chars("200B")}${" ".repeat(long)}い`).length, 0);
});

test("番号の表記に置き換えると、見えない文字が残らず、ふつうの使い方はそのまま残る", () => {
  for (const [name, text] of STOPPED) {
    const shown = showHidden(text);
    assert.deepEqual(hiddenInText(shown), [], name);
    assert.equal(showHidden(shown), shown, name);
  }
  assert.equal(
    showHidden(`a${chars("202E")}b\nあ${chars("FE01 FE02")}い`),
    "a[U+202E]b\nあ[U+FE01・U+FE02 など、見えない文字 2 個]い",
  );
  const plain = `${chars("2764 FE0F 200D 1F525")} @${chars("200B")}name`;
  assert.equal(showHidden(plain), plain);
});

test("1 つだけの幅のない空白は除き、続いているものは、見つけられるように残す", () => {
  const space = chars("200B");
  assert.equal(withoutLoneSpaces(`@${space}a <${space}!--`), `@a <${space}!--`);
  for (const run of [`${space}${space}`, `${space}${chars("200C")}`]) {
    assert.equal(withoutLoneSpaces(`あ${run}い`), `あ${run}い`);
  }
});

test("取り込む文は、どこの何行目かを挙げ、コメントに見えない文字そのものを出さない", () => {
  const found = hiddenInIncoming([
    { where: "題名", text: "ふつうの題名" },
    { where: "本文", text: `## ゴール\nあ${chars("E0041 E0042")}い` },
  ]);
  assert.deepEqual(found, ["本文の 2 行目：タグ文字（U+E0041・U+E0042）が 2 個"]);
  const comment = hiddenIssueComment(found, "okloom:needs-human");
  assert.match(comment, /- 本文の 2 行目/);
  assert.doesNotMatch(comment, INVISIBLE);
});
