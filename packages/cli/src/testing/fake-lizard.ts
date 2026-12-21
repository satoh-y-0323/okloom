/**
 * テスト用の偽の lizard（docs/decisions.md「#347」）。本物と同じ `--csv` の列（NLOC・CCN・token・PARAM・length・location・
 * file・function・long_name・start・end）で、ファイルの中の関数ごとの循環的複雑度を出す。
 *
 * 関数は `function 名前(` で始まる行から、次の `function` の行の前（なければファイルの終わり）までとし、CCN は 1 ＋
 * その範囲の `if`・`for`・`while`・`case`・`&&`・`||`・`?` の数、引数の数は括弧の中のカンマで数える。本物の lizard を
 * 動かさずに（uv とネットにつながずに）、テストの品質の段の比べ方と閾値を確かめるためのもの。
 *
 * 環境変数 OKLOOM_FAKE_LIZARD_SLEEP_MS があれば、その時間だけ待ってから出す（時間の上限の確かめ）。
 * 環境変数 OKLOOM_FAKE_LIZARD_EXIT があれば、何も出さずにその終了コードで終わる（道具の失敗の確かめ）
 */
import { readFileSync } from "node:fs";

const args = process.argv.slice(2).filter((arg) => arg !== "--csv");
const exit = process.env.OKLOOM_FAKE_LIZARD_EXIT;
if (exit !== undefined) {
  process.stderr.write("fake lizard failed\n");
  process.exit(Number(exit));
}
const sleepMs = Number(process.env.OKLOOM_FAKE_LIZARD_SLEEP_MS ?? "0");
if (sleepMs > 0) await new Promise((resolve) => setTimeout(resolve, sleepMs));

const rows: string[] = [];
for (const file of args) {
  const lines = readFileSync(file, "utf8").split("\n");
  const starts: { name: string; params: number; line: number }[] = [];
  lines.forEach((text, index) => {
    const match = /(?:function|def)\s+(\w+)\s*\(([^)]*)\)/.exec(text);
    if (match === null) return;
    const params = (match[2] as string).trim() === "" ? 0 : (match[2] as string).split(",").length;
    starts.push({ name: match[1] as string, params, line: index + 1 });
  });
  starts.forEach((fn, i) => {
    const end = i + 1 < starts.length ? (starts[i + 1] as { line: number }).line - 1 : lines.length;
    const body = lines.slice(fn.line - 1, end).join("\n");
    const branches = body.match(/\b(if|for|while|case|elif)\b|&&|\|\||\?/g)?.length ?? 0;
    const ccn = 1 + branches;
    const nloc = end - fn.line + 1;
    rows.push(
      `${nloc},${ccn},${nloc * 5},${fn.params},${nloc},"${fn.name}@${fn.line}-${end}@${file}","${file}","${fn.name}","${fn.name}( )",${fn.line},${end}`,
    );
  });
}
process.stdout.write(rows.map((row) => `${row}\n`).join(""));
