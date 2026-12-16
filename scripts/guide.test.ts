import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { run } from "../packages/cli/src/cli.ts";

/**
 * 使い方ガイド（docs/guide/ja.md と en.md）の確かめ（docs/decisions.md「M7 #238」）。
 * - コマンドの例（コードブロックとインラインのコードの `okloom …`）のコマンドとサブコマンドが CLI にあり、
 *   書いたオプションがそのコマンドの `--help` の出力に載っていること。ヘルプは CLI の本体（cli.ts の run）を
 *   呼んで得るので、ビルドもネットワークも要らない
 * - 日本語版と英語版の見出しの並び・コードブロックの数・コマンドの例が同じで、互いにリンクしていること。
 *   文の意味が同じかは機械で確かめられないので、PR で人が読む
 */

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const GUIDES = { ja: "docs/guide/ja.md", en: "docs/guide/en.md" } as const;

function read(path: string): string {
  return readFileSync(join(repoRoot, path), "utf8").replace(/\r\n/g, "\n");
}

/** CLI を呼んで、標準出力と終了コードを返す */
async function cli(args: readonly string[]): Promise<{ code: number; stdout: string }> {
  let stdout = "";
  const code = await run(args, process.versions.node, {
    stdout: (text) => {
      stdout += text;
    },
    stderr: () => {},
  });
  return { code, stdout };
}

type Parsed = {
  /** 見出しの深さ（コードブロックの外の `#` の数）を順に */
  readonly headings: readonly number[];
  /** コードブロックの数 */
  readonly blocks: number;
  /** コードブロックの中のコマンドの例（正規化したもの）を順に */
  readonly blockCommands: readonly string[];
  /** インラインのコードの中のコマンドの例（正規化したもの） */
  readonly inlineCommands: readonly string[];
};

/**
 * 1 行（かインラインのコード 1 つ）から `okloom …` を取り出して正規化する。`okloom` の後に空白が続くものだけを
 * コマンドとみなす（`okloom:needs-human`・`okloom/runs/`・`okloom@okloom` は違う）。シェルのコメント・パイプ・
 * `&&`・`;` の後は外す。`<…>` の置き場所は、言語で書き方が違うので `<>` にそろえる
 */
function commandsIn(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/(?:^|\s)okloom[ \t]+([^\n]*)/g)) {
    const rest = (match[1] ?? "")
      .replace(/<[^>]*>/g, "<>")
      .split(/\s#|\||&&|;/)[0]
      ?.trim();
    if (rest !== undefined && rest !== "") found.push(`okloom ${rest.split(/\s+/).join(" ")}`);
  }
  return found;
}

function parseGuide(markdown: string): Parsed {
  const headings: number[] = [];
  const blockCommands: string[] = [];
  const inlineCommands: string[] = [];
  let blocks = 0;
  let inBlock = false;
  for (const line of markdown.split("\n")) {
    if (/^\s*```/.test(line)) {
      if (!inBlock) blocks += 1;
      inBlock = !inBlock;
      continue;
    }
    if (inBlock) {
      blockCommands.push(...commandsIn(line));
      continue;
    }
    const heading = /^(#{1,6}) /.exec(line);
    if (heading?.[1] !== undefined) headings.push(heading[1].length);
    for (const code of line.matchAll(/`([^`]+)`/g)) {
      inlineCommands.push(...commandsIn(code[1] ?? ""));
    }
  }
  assert.equal(inBlock, false, "閉じていないコードブロックがあります");
  return { headings, blocks, blockCommands, inlineCommands };
}

/** `okloom --help` のコマンドの一覧（「コマンド:」の節の各行の最初の語） */
async function topLevelCommands(): Promise<Set<string>> {
  const { stdout } = await cli(["--help"]);
  const section = stdout.split("コマンド:")[1]?.split("\n\n")[0] ?? "";
  const names = [...section.matchAll(/^ {2}([a-z][a-z-]*)/gm)].map((m) => m[1] ?? "");
  assert.ok(names.length >= 10, `okloom --help からコマンドの一覧を読めません:\n${stdout}`);
  return new Set(names);
}

const TOP_LEVEL_FLAGS = new Set(["--version", "-v", "--help", "-h"]);

/** コマンドの例 1 つを、CLI のヘルプと照らす。食い違いを文で返す（なければ空） */
async function problemsOf(example: string, commands: Set<string>): Promise<string[]> {
  const [, name = "", ...rest] = example.split(" ");
  if (name === "<>") return [];
  if (TOP_LEVEL_FLAGS.has(name)) return [];
  if (!commands.has(name)) return [`コマンド ${name} は okloom --help にありません`];

  const top = await cli([name, "--help"]);
  let help = top.stdout;
  const problems: string[] = [];
  const [second] = rest;
  if (second !== undefined && !second.startsWith("-") && second !== "<>") {
    // 2 つ目の語はサブコマンド（pack add・audit show・rules check など）。ヘルプの行の先頭か使い方に載っていること
    const escaped = second.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const listed = new RegExp(`(^|\\n)\\s+(okloom ${name} )?${escaped}(\\s|$)`).test(help);
    if (!listed) {
      problems.push(`サブコマンド ${name} ${second} は okloom ${name} --help に載っていません`);
    } else {
      const sub = await cli([name, second, "--help"]);
      if (sub.code === 0) help = `${help}\n${sub.stdout}`;
    }
  }
  for (const token of rest) {
    if (!token.startsWith("-")) continue;
    const flag = token.split("=")[0] ?? token;
    const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (!new RegExp(`(^|[^\\w-])${escaped}(?![\\w-])`).test(help)) {
      problems.push(`オプション ${flag} は okloom ${name} --help に載っていません`);
    }
  }
  return problems;
}

const parsed = {
  ja: parseGuide(read(GUIDES.ja)),
  en: parseGuide(read(GUIDES.en)),
};

for (const [lang, path] of Object.entries(GUIDES) as [keyof typeof GUIDES, string][]) {
  test(`${path} のコマンドの例が CLI のヘルプと食い違わない`, async () => {
    const { blockCommands, inlineCommands } = parsed[lang];
    const examples = [...new Set([...blockCommands, ...inlineCommands])];
    // 取り出し方が壊れて何も照らさないまま通ることがないように
    assert.ok(examples.length >= 30, `コマンドの例が少なすぎます（${examples.length} 件）`);
    const commands = await topLevelCommands();
    const problems: string[] = [];
    for (const example of examples) {
      for (const problem of await problemsOf(example, commands)) {
        problems.push(`${example}\n    → ${problem}`);
      }
    }
    assert.deepEqual(
      problems,
      [],
      `${path} のコマンドの例を直してください:\n${problems.join("\n")}`,
    );
  });
}

test("日本語版と英語版の見出しの並びが同じ", () => {
  assert.deepEqual(
    parsed.en.headings,
    parsed.ja.headings,
    "見出しの数か深さが食い違っています。片方を変えたら、同じ変更でもう片方も変えてください",
  );
});

test("日本語版と英語版のコードブロックの数とコマンドの例が同じ", () => {
  assert.equal(parsed.en.blocks, parsed.ja.blocks, "コードブロックの数が食い違っています");
  assert.deepEqual(
    parsed.en.blockCommands,
    parsed.ja.blockCommands,
    "コードブロックのコマンドの例（順と中身）が食い違っています",
  );
  assert.deepEqual(
    [...parsed.en.inlineCommands].sort(),
    [...parsed.ja.inlineCommands].sort(),
    "本文のコマンドの例が食い違っています",
  );
});

test("日本語版と英語版が互いにリンクし、README から両方にリンクしている", () => {
  assert.match(read(GUIDES.ja), /\]\(en\.md\)/);
  assert.match(read(GUIDES.en), /\]\(ja\.md\)/);
  const readme = read("README.md");
  assert.match(readme, /\]\(docs\/guide\/ja\.md\)/);
  assert.match(readme, /\]\(docs\/guide\/en\.md\)/);
});

test("コマンドの例の照らし方が、ないオプションとサブコマンドを見つける", async () => {
  const commands = await topLevelCommands();
  assert.deepEqual(await problemsOf("okloom run --local --no-merge", commands), []);
  assert.deepEqual(await problemsOf("okloom pack update <> --ref <> --projects <>", commands), []);
  assert.deepEqual(await problemsOf("okloom rules check", commands), []);
  assert.deepEqual(await problemsOf("okloom run --no-such-option", commands), [
    "オプション --no-such-option は okloom run --help に載っていません",
  ]);
  assert.deepEqual(await problemsOf("okloom pack nosuch", commands), [
    "サブコマンド pack nosuch は okloom pack --help に載っていません",
  ]);
  assert.deepEqual(await problemsOf("okloom nosuch", commands), [
    "コマンド nosuch は okloom --help にありません",
  ]);
  assert.deepEqual(commandsIn("git config okloom.forge gitlab"), []);
  assert.deepEqual(commandsIn('okloom stop --reason "<理由>"   # 止める'), [
    'okloom stop --reason "<>"',
  ]);
});
