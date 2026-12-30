import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { hiddenChangesAt, hiddenItems, hiddenSection } from "./hidden-changes.ts";

const dir = mkdtempSync(join(tmpdir(), "okloom-hidden-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync(
    "git",
    ["-c", "user.name=okloom-test", "-c", "user.email=okloom-test@example.invalid", ...args],
    { cwd, encoding: "utf8" },
  );
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

/** 見えない文字。ソースに直接書かない */
const HIDDEN = "\ufe01\ufe02";
type Files = Readonly<Record<string, string | Buffer | null>>;
let count = 0;

/** before と after の 2 つのコミットの間の、見えない文字。null のファイルは消す */
function changes(before: Files, after: Files) {
  const repo = join(dir, String(++count));
  mkdirSync(repo);
  git(repo, "init", "--quiet", "--initial-branch=main");
  git(repo, "config", "core.autocrlf", "false");
  const commit = (files: Files): string => {
    for (const [path, data] of Object.entries(files)) {
      if (data === null) {
        rmSync(join(repo, path));
        continue;
      }
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), data);
    }
    git(repo, "add", "-A");
    git(repo, "commit", "--quiet", "--allow-empty", "-m", "x");
    return git(repo, "rev-parse", "HEAD");
  };
  const [base, head] = [commit(before), commit(after)];
  return { ...hiddenChangesAt(repo, base, head), section: hiddenSection(repo, base, head) };
}
const places = (found: ReturnType<typeof changes>): string[] =>
  found.findings.map((f) => `${f.path}:${f.line}`);

test("増えた行だけを見る：元からある行・行の移動・改行の変更・名前の変更では止めず、増えた分は止める", () => {
  const old = `a\nあ${HIDDEN}\n`;
  const before = { "src/a.txt": old, "move.txt": `x\nい${HIDDEN}\n`, "eol.txt": `う${HIDDEN}\n` };
  const kept = changes(before, {
    "src/a.txt": `先頭に足した行\n${old}`,
    "move.txt": null,
    "moved/to.txt": `x\ny\nい${HIDDEN}\n`,
    "eol.txt": `う${HIDDEN}\r\n`,
  });
  assert.deepEqual([kept.findings, kept.section], [[], ""]);
  const added = changes(before, {
    "src/a.txt": `${old}あ${HIDDEN}\n`,
    "new.any": `1\n2 あ${HIDDEN}`,
    "move.txt": `x\nい${HIDDEN} を書き換えた\n`,
  });
  assert.deepEqual(places(added), ["move.txt:2", "new.any:2", "src/a.txt:3"]);
  assert.deepEqual(
    hiddenItems(added)[1],
    "new.any の 2 行目：異体字セレクター（U+FE01・U+FE02）が 2 個",
  );
  assert.match(added.section, /- `new\.any の 2 行目：/);
  // 消しただけなら止めない
  assert.deepEqual(places(changes(before, { "src/a.txt": "a\n" })), []);
});

test("差分を出さない属性・ディレクトリの深さ・名前の文字に左右されない。名前に隠したものは番号の表記で挙げる", () => {
  const found = changes(
    { ".gitattributes": "dist/** -diff\n*.bin binary\n", "a.txt": "a\n" },
    {
      "dist/deep/日本語 x.js": `あ${HIDDEN}\n`,
      "x.bin": `あ${HIDDEN}\n`,
      "a\u202eb.txt": "ふつうの中身\n",
    },
  );
  assert.deepEqual(places(found), ["a[U+202E]b.txt:null", "dist/deep/日本語 x.js:1", "x.bin:1"]);
  assert.match(
    hiddenItems(found)[0] ?? "",
    /（ファイルの名前）：文字の向きを変える文字（U\+202E）が 1 個/,
  );
});

test("UTF-8 で読めない所があれば、読める所を確かめて記録に残す。バイナリは飛ばして記録に残し、UTF-16 は読む", () => {
  const binary = Buffer.from(Array.from({ length: 3000 }, (_, i) => (i * 151 + 128) % 256));
  const text = (value: string): Buffer => Buffer.from(value, "utf8");
  const wide = Buffer.from(`\ufeffabc\nあ${HIDDEN}\n`, "utf16le");
  const found = changes(
    { "a.txt": "a\n" },
    {
      "binary.dat": Buffer.concat([binary, text(`あ${HIDDEN}`)]),
      "broken.js": Buffer.concat([text("// "), Buffer.from([0xff]), text(`\nあ${HIDDEN}\n`)]),
      "zero.js": text(`a\0\nあ${HIDDEN}\n`),
      "wide-be.ps1": Buffer.from(wide).swap16(),
      "wide.ps1": wide,
      "wide-bom-only.sh": Buffer.concat([Buffer.from([0xff, 0xfe]), text(`x\nあ${HIDDEN}\n`)]),
      "empty.txt": "",
    },
  );
  assert.deepEqual(places(found), [
    "broken.js:2",
    "wide-be.ps1:2",
    "wide-bom-only.sh:2",
    "wide.ps1:2",
    "zero.js:2",
  ]);
  assert.deepEqual(found.skipped, [
    { path: "binary.dat", reason: "binary" },
    { path: "broken.js", reason: "not_utf8" },
  ]);
});

test("数が多ければ、ファイルごとの上限までを残し、ほかにもあると書く", () => {
  const found = changes({ "a.txt": "a\n" }, { "b.txt": `あ${HIDDEN}\n`.repeat(50) });
  assert.deepEqual([found.findings.length, found.more], [20, true]);
  assert.equal(hiddenItems(found).at(-1), "ほかにもあります");
});
