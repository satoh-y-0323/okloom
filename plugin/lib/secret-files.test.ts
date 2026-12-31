import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { DEFAULT_SECRET_ALLOW, DEFAULT_SECRET_PATHS, matchSecretPath } from "./config.ts";
import { createGlobChecker, type GlobCheck, type ReadPlaces } from "./secret-files.ts";

const top = realpathSync.native(mkdtempSync(join(tmpdir(), "okloom-globs-")));
after(() => rmSync(top, { recursive: true, force: true }));

const SECRET = "application_default_credentials.json";
const secrets = { paths: DEFAULT_SECRET_PATHS, allow: DEFAULT_SECRET_ALLOW };

function makeDir(name: string, files: readonly string[]): string {
  const dir = join(top, name);
  mkdirSync(dir, { recursive: true });
  for (const file of files) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), "x\n");
  }
  return dir;
}

type Options = { readonly platform?: string; readonly maxEntries?: number };

function check(
  globs: string | readonly string[],
  places: ReadPlaces | undefined,
  { platform = process.platform, ...rest }: Options = {},
): GlobCheck {
  const judge = (path: string, scope: "file" | "tree") => matchSecretPath(secrets, path, scope);
  const checker = createGlobChecker({ judge, platform, ...rest });
  return checker(typeof globs === "string" ? [globs] : globs, places);
}

const here = (cwd: string, ...words: string[]): ReadPlaces => ({ cwds: [cwd], words });

test("秘密らしいファイルがなければ通し、下のどこかにあれば、そのファイルを示す", () => {
  const plain = makeDir("plain", ["a.json", "src/b.json", ".hidden/c.json"]);
  for (const glob of ["*.json", "src/*.json", "**/*.json", "*.*", "[a-z]*"])
    assert.deepEqual(check(glob, here(plain)), { kind: "clear" }, glob);

  // .gitignore に書いたもの・`.` で始まるディレクトリの中・大文字の名前も見る
  const files = [`${SECRET}`, `src/deep/${SECRET}`, `.cache/${SECRET}`, SECRET.toUpperCase()];
  for (const [index, file] of files.entries()) {
    const dir = makeDir(`with-${index}`, ["a.json", file]);
    writeFileSync(join(dir, ".gitignore"), "*.json\n.cache/\n");
    const result = check("*.json", here(dir));
    assert.equal(result.kind, "found", file);
    assert.ok(result.kind === "found" && result.file.endsWith(file), JSON.stringify(result));
    assert.ok(result.kind === "found" && result.pattern === SECRET, JSON.stringify(result));
  }
});

test("読む場所は、絞り込みの前の部分・同じコマンドのほかの語・動かしうるディレクトリのすべて", () => {
  const dir = makeDir("places", ["work/src/a.json", `other/${SECRET}`]);
  const work = join(dir, "work");
  const found: [string, ReadPlaces][] = [
    ["../other/*.json", here(work)],
    ["*.json", here(work, "../other")],
    ["*.json", here(work, "--directory=../other")],
    ["*.json", here(work, "-C../other")],
    ["*.json", { cwds: [work, join(dir, "other")], words: [] }],
    // `-C src` で移った先から見た `..`
    ["../../other/*.json", here(work, "-C", "src")],
  ];
  for (const [glob, places] of found)
    assert.equal(check(glob, places).kind, "found", `${glob} ${JSON.stringify(places)}`);
  assert.equal(check("*.json", here(work, "x", "src", "missing")).kind, "clear");
  // まだない場所は、読むものがない
  assert.equal(check("dist/*.json", here(work)).kind, "clear");
  assert.equal(check("*.json", here(join(dir, "missing"))).kind, "clear");
});

test("場所を決められない・多すぎるときは、確かめられないとする", () => {
  const dir = makeDir("unknown", ["a.json", "b.json", "c.json"]);
  const unknown: [string, ReadPlaces | undefined][] = [
    ["*.json", undefined],
    ["*.json", { cwds: [], words: [] }],
    ["\0/*.json", here(dir)],
    ["*.json", here(dir, "\0")],
    ["*.json", here("\0/a")],
    ["~other/*.json", here(dir)],
    ["*.json/**", here(dir)],
    ["*.json", here(dir, ...Array.from({ length: 1001 }, (_, i) => `w${i}`))],
  ];
  for (const [glob, places] of unknown)
    assert.equal(check(glob, places).kind, "unverified", `${glob} ${JSON.stringify(places)}`);
  // Windows では、シェルの `/tmp` などがどこを指すかを決められない
  assert.equal(check("/tmp/*.json", here(dir), { platform: "win32" }).kind, "unverified");

  assert.equal(check("*.json", here(dir), { maxEntries: 3 }).kind, "clear");
  const many = check("*.json", here(dir), { maxEntries: 2 });
  assert.ok(many.kind === "unverified" && many.reason.includes("2 件を超えて"), many.kind);
});

test("数の上限は、1 回の呼び出しの絞り込みで分け合う", () => {
  const dir = makeDir("shared", ["a.json", "b.json"]);
  const checker = createGlobChecker({
    judge: () => null,
    platform: process.platform,
    maxEntries: 3,
  });
  const places = here(dir);
  assert.equal(checker(["*.json"], places).kind, "clear");
  // 同じコマンドの同じ絞り込みは、たどり直さない
  assert.equal(checker(["*.json"], places).kind, "clear");
  assert.equal(checker(["*.yaml"], places).kind, "unverified");
});

test("/proc のすぐ下の名前は、カーネルが決めるので通す。その下は通さない", () => {
  const dir = makeDir("proc", []);
  for (const glob of ["/proc/[0-9]*", "/proc/*"])
    assert.equal(check(glob, here(dir, glob)).kind, "clear", glob);
  assert.equal(check("/proc/[0-9]*/*.json", here(dir), { platform: "win32" }).kind, "unverified");
});

test("リンクの先も見る。リンクの輪でも終わる", () => {
  const dir = makeDir("links", ["work/a.json", `other/sub/${SECRET}`]);
  const work = join(dir, "work");
  // Windows では、ディレクトリのジャンクションは権限なしで作れる
  symlinkSync(work, join(work, "loop"), "junction");
  assert.equal(check("*.json", here(work)).kind, "clear");
  symlinkSync(join(dir, "gone"), join(work, "dangling"), "junction");
  assert.equal(check("*.json", here(work)).kind, "clear");
  assert.equal(check("dangling/*.json", here(work)).kind, "clear");
  symlinkSync(join(dir, "other"), join(work, "link"), "junction");
  const result = check("*.json", here(work));
  assert.ok(result.kind === "found" && result.file.endsWith(`link/sub/${SECRET}`), result.kind);
});

test("リンクの名前と、リンク先の名前のどちらでも当てる", {
  skip: process.platform === "win32",
}, () => {
  const dir = makeDir("file-links", ["work/a.json", `other/${SECRET}`]);
  symlinkSync(join(dir, "other", SECRET), join(dir, "work", "b.json"));
  assert.equal(check("*.json", here(join(dir, "work"))).kind, "found");
  // 自分を指すリンクは、読めるものがない
  const self = makeDir("self-link", ["a.json"]);
  symlinkSync(join(self, "b.json"), join(self, "b.json"));
  assert.equal(check("*.json", here(self)).kind, "clear");
  // `\` の入った名前のディレクトリ
  const odd = makeDir("odd", [`a\\b/${SECRET}`]);
  assert.equal(check("*.json", here(odd)).kind, "found");
  assert.equal(check("a\\b/*.json", here(odd)).kind, "found");
  // リンクの先のディレクトリから見た `..`
  symlinkSync(join(dir, "other"), join(dir, "work", "linked"));
  mkdirSync(join(dir, "other", "in"));
  symlinkSync(join(dir, "other", "in"), join(self, "in"));
  assert.equal(check("../*.json", here(join(self, "in"))).kind, "found");
});

test("読めないディレクトリがあれば、確かめられないとする", {
  skip: process.platform === "win32" || process.getuid?.() === 0,
}, () => {
  const dir = makeDir("unreadable", ["a.json", "closed/b.json"]);
  chmodSync(join(dir, "closed"), 0o000);
  try {
    const result = check("*.json", here(dir));
    assert.ok(result.kind === "unverified" && result.reason.includes("EACCES"), result.kind);
  } finally {
    chmodSync(join(dir, "closed"), 0o700);
  }
});
