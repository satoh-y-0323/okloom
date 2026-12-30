import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import {
  hiddenChangesAt,
  hiddenItems,
  hiddenSkippedLine,
  withHiddenSection,
} from "./hidden-changes.ts";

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
const text = (value: string): Buffer => Buffer.from(value, "utf8");
/** 見えない文字のない、文字として読めない所の多いバイナリ */
const BINARY = Buffer.from(Array.from({ length: 3000 }, (_, i) => (i * 151 + 128) % 256));
const utf32 = (value: string, little = true): Buffer =>
  Buffer.concat(
    [...value].map((char) => {
      const unit = Buffer.alloc(4);
      const code = char.codePointAt(0) ?? 0;
      if (little) unit.writeUInt32LE(code);
      else unit.writeUInt32BE(code);
      return unit;
    }),
  );
const utf16 = (value: string): Buffer => Buffer.from(value, "utf16le");
type Files = Readonly<Record<string, string | Buffer | null>>;
let count = 0;

/** before と after の 2 つのコミットの間の、見えない文字。null のファイルは消す */
function changes(before: Files, after: Files, message = "x") {
  const repo = join(dir, String(++count));
  mkdirSync(repo);
  git(repo, "init", "--quiet", "--initial-branch=main");
  git(repo, "config", "core.autocrlf", "false");
  const commit = (files: Files, text = "x"): string => {
    for (const [path, data] of Object.entries(files)) {
      if (data === null) {
        rmSync(join(repo, path));
        continue;
      }
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), data);
    }
    git(repo, "add", "-A");
    git(repo, "commit", "--quiet", "--allow-empty", "-m", text);
    return git(repo, "rev-parse", "HEAD");
  };
  const [base, head] = [commit(before), commit(after, message)];
  return { ...hiddenChangesAt(repo, base, head), section: withHiddenSection("", repo, base, head) };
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

test("名前は、ベースになかった部分だけを見る。改行と囲みの文字も番号の表記で挙げる", () => {
  const old = `old${HIDDEN}`;
  const before = { [`${old}/a.txt`]: "a\n" };
  assert.deepEqual(places(changes(before, { [`${old}/sub/b.txt`]: "b\n" })), []);
  const added = changes(before, { [`${old}/new${HIDDEN}/b.txt`]: "b\n" });
  assert.equal(added.findings.length, 1);
  assert.equal(added.findings[0]?.count, 2);
  const ticked = changes(before, { [`x\`${HIDDEN}.txt`]: "b\n" });
  assert.match(places(ticked)[0] ?? "", /^x\[U\+0060\]\[U\+FE01・U\+FE02 など/);
});

test("名前に改行があっても、1 行で挙げる", {
  skip: process.platform === "win32" ? "Windows では、名前に改行を使えない" : false,
}, () => {
  const [item = ""] = hiddenItems(changes({ "a.txt": "a\n" }, { [`b\n# ${HIDDEN}`]: "b\n" }));
  assert.match(item, /^b\[U\+000A\]# /);
  assert.doesNotMatch(item, /\n/);
});

test("コミットのメッセージも確かめ、コミットと行を挙げる", () => {
  const found = changes({ "a.txt": "a\n" }, { "a.txt": "b\n" }, `題名\n\nあ${HIDDEN}い`);
  assert.deepEqual(places(found), []);
  assert.deepEqual(
    found.messages.map(({ line, count }) => [line, count]),
    [[3, 2]],
  );
  assert.match(
    hiddenItems(found)[0] ?? "",
    /^コミット [0-9a-f]{7} のメッセージの 3 行目：異体字セレクター/,
  );
  assert.match(found.section, /のメッセージの 3 行目/);
});

test("すべては確かめられなかったファイルを、1 行にまとめる", () => {
  const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 12\n`;
  const files = Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`${n}.bin`, BINARY]));
  const found = changes({ "a.txt": "a\n" }, { "0.psd": pointer, ...files });
  assert.deepEqual(found.skipped[0], { path: "0.psd", reason: "lfs" });
  assert.match(
    hiddenSkippedLine(found),
    /6 件。`0\.psd`（Git LFS のポインター）、`1\.bin`（バイナリ）、.*`4\.bin`（バイナリ） ほか/,
  );
  assert.ok(found.section.includes(hiddenSkippedLine(found)), found.section);
  assert.equal(hiddenSkippedLine({ ...found, skipped: [] }), "");
});

test("文字として読める所は、制御文字の割合や壊れた所に関係なく確かめて、すべては確かめられなかったファイルを記録に残す", () => {
  const controls = "\u0001".repeat(3000);
  const wide = utf16(`\ufeffabc\nあ${HIDDEN}\n`);
  const found = changes(
    { "a.txt": "a\n" },
    {
      "binary.dat": Buffer.concat([BINARY, text(`あ${HIDDEN}`)]),
      "binary-long.dat": Buffer.concat([BINARY, text(`あ${HIDDEN.repeat(16)}`)]),
      "binary-many.dat": Buffer.concat([BINARY, text(`あ${HIDDEN}い`.repeat(256))]),
      "zero-controls.js": text(`\0${controls}\nあ${HIDDEN}\n`),
      "controls.js": text(`${controls}\nあ${HIDDEN}\n`),
      "controls-broken.js": Buffer.concat([
        text(controls),
        Buffer.from([0xff]),
        text(`\nあ${HIDDEN}\n`),
      ]),
      "wide32.txt": utf32(`\ufeffa\nあ${HIDDEN}\n`, true),
      "wide32-be.txt": utf32(`\ufeffa\nあ${HIDDEN}\n`, false),
      "wide32-mark-only.sh": Buffer.concat([
        Buffer.from([0xff, 0xfe, 0, 0]),
        text(`x\nあ${HIDDEN}\n`),
      ]),
      "wide-broken.txt": Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from([0xff])]),
      "broken.js": Buffer.concat([text("// "), Buffer.from([0xff]), text(`\nあ${HIDDEN}\n`)]),
      "zero.js": text(`a\0\nあ${HIDDEN}\n`),
      "wide-be.ps1": Buffer.from(wide).swap16(),
      "wide.ps1": wide,
      "wide-bom-only.sh": Buffer.concat([Buffer.from([0xff, 0xfe]), text(`x\nあ${HIDDEN}\n`)]),
      "empty.txt": "",
    },
  );
  assert.deepEqual(
    [...new Set(places(found))],
    [
      "binary-long.dat:13",
      "binary-many.dat:13",
      "broken.js:2",
      "controls-broken.js:2",
      "controls.js:2",
      "wide-be.ps1:2",
      "wide-bom-only.sh:2",
      "wide.ps1:2",
      "wide32-be.txt:2",
      "wide32-mark-only.sh:2",
      "wide32.txt:2",
      "zero-controls.js:2",
      "zero.js:2",
    ],
  );
  assert.deepEqual(found.skipped, [
    { path: "binary-long.dat", reason: "binary" },
    { path: "binary-many.dat", reason: "binary" },
    { path: "binary.dat", reason: "binary" },
    { path: "broken.js", reason: "not_utf8" },
    { path: "controls-broken.js", reason: "not_utf8" },
    { path: "wide-broken.txt", reason: "not_utf8" },
  ]);
});

test("バイナリの決まりとテキストの決まりの境目", () => {
  // 全体を 1000 文字にして、読めない所の数だけを変える（NUL は数えない）
  const share = (bad: number): Buffer =>
    Buffer.concat([
      Buffer.from([0]),
      Buffer.alloc(bad, 0xff),
      text(`${"a".repeat(1000 - bad - 4)}\nあ${HIDDEN}`),
    ]);
  const pairs = (n: number): string => `あ${HIDDEN}い`.repeat(n);
  const found = changes(
    { "a.txt": "a\n" },
    {
      "run-31": Buffer.concat([BINARY, text(`あ${HIDDEN.repeat(15)}\ufe01`)]),
      "run-32": Buffer.concat([BINARY, text(`あ${HIDDEN.repeat(16)}`)]),
      "share-20": share(20),
      "share-21": share(21),
      "total-511": Buffer.concat([BINARY, text(`${pairs(254)}あ${HIDDEN}\ufe01`)]),
      "total-512": Buffer.concat([BINARY, text(pairs(256))]),
    },
  );
  assert.deepEqual(
    [...new Set(found.findings.map(({ path }) => path))],
    ["run-32", "share-20", "total-512"],
  );
  assert.deepEqual(
    found.skipped.map(({ path, reason }) => `${path}:${reason}`),
    [
      "run-31:binary",
      "run-32:binary",
      "share-20:not_utf8",
      "share-21:binary",
      "total-511:binary",
      "total-512:binary",
    ],
  );
});

test("バイナリの並びは、元からある行を除いてから数える", () => {
  const lines = (n: number, mark: string): Buffer =>
    text(Array.from({ length: n }, (_, i) => `\n${mark}${i}あ${HIDDEN}`).join(""));
  const old = Buffer.concat([BINARY, lines(300, "a")]);
  const kept = changes(
    { "a.dat": old, "gone.dat": old },
    { "a.dat": Buffer.concat([old, lines(10, "b")]), "gone.dat": null, "moved.dat": old },
  );
  assert.deepEqual(places(kept), []);
  const added = changes({ "a.dat": old }, { "a.dat": Buffer.concat([old, lines(256, "b")]) });
  assert.equal(added.findings.length, 20);
});

test("BOM のあるファイルは、正しく読めた文字コードで確かめ、確かめきれない読み方が残れば記録に残す", () => {
  const mark = Buffer.from([0xff, 0xfe]);
  // UTF-16 で読むと、文字の向きを変える文字に見える並び
  const lookalike = String.fromCodePoint(0x202e);
  const found = changes(
    { "a.txt": "a\n" },
    {
      // UTF-32 として正しく読めるので、UTF-16 では読まない（U+10202E は、UTF-16 では U+202E と U+0010）
      "a-utf32.txt": utf32("\ufeffa\u{10202e}b\n"),
      // UTF-32 の BOM の付いた UTF-16
      "b-utf16.ps1": Buffer.concat([mark, Buffer.from([0, 0]), utf16(`a\nあ${HIDDEN}\n`)]),
      // 終わりの壊れた UTF-16。UTF-8 としては正しい
      "c-odd.ps1": Buffer.concat([mark, utf16(`a${lookalike}b`), text("x")]),
      "d-odd-long.ps1": Buffer.concat([mark, utf16(`a${lookalike.repeat(32)}b`), text("x")]),
      // UTF-16 としては正しく、UTF-8 の側はバイナリ
      "e-both.dat": Buffer.concat([mark, BINARY.filter((b) => b < 0xd8), text(`あ${HIDDEN}い`)]),
      "f-plain.txt": utf16("\ufeffふつうの文\nabc\n"),
      // NUL があっても、UTF-8 として正しければ、すべて確かめている
      "g-zero.txt": "a\0b\n",
    },
  );
  assert.deepEqual(places(found), ["b-utf16.ps1:2", "d-odd-long.ps1:1"]);
  assert.deepEqual(found.skipped, [
    { path: "c-odd.ps1", reason: "not_utf8" },
    { path: "d-odd-long.ps1", reason: "not_utf8" },
    { path: "e-both.dat", reason: "binary" },
  ]);
});

test("数が多ければ、ファイルごとの上限までを残し、ほかにもあると書く", () => {
  const found = changes({ "a.txt": "a\n" }, { "b.txt": `あ${HIDDEN}\n`.repeat(50) });
  assert.deepEqual([found.findings.length, found.more], [20, true]);
  assert.equal(hiddenItems(found).at(-1), "ほかにもあります");
});
