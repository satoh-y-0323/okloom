import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, sep } from "node:path";
import { after, test } from "node:test";
import {
  CacheUnusableError,
  type CacheVar,
  cacheRootOf,
  leftCacheOf,
  openCacheStore,
  removeTree,
  userCacheDir,
} from "./sandbox-cache.ts";

const dir = mkdtempSync(join(tmpdir(), "okloom-sandbox-cache-"));
after(() => removeTree(dir));
const windows = process.platform === "win32";
const copyVar: CacheVar = { env: "DEMO_CACHE", share: "copy", userDir: null };
const open = (name: string, vars: readonly CacheVar[] = [copyVar], reuse = false) =>
  openCacheStore({ root: join(dir, name), vars, fixedEnv: { DEMO_MODE: "copy" }, reuse });
const placeOf = (use: { readonly env: Readonly<Record<string, string>> }, name = "DEMO_CACHE") => {
  const place = use.env[name];
  assert.ok(place, `${name} がありません`);
  return place;
};

test("setup が書いたものを「元」にし、段には写しを渡す。写しに書いたものは、元にもほかの段にも届かない（#407）", () => {
  const store = open("isolated");
  const setup = store.open("base");
  assert.equal(setup.env.DEMO_MODE, "copy");
  const written = placeOf(setup);
  mkdirSync(join(written, "sub"));
  writeFileSync(join(written, "sub", "a.txt"), "元");
  // 置き場所の絶対パスを書く道具（仮想環境など）
  writeFileSync(join(written, "sub", "path.txt"), written);
  // setup が、キャッシュのファイルと実体を分け合う形で依存を入れた
  const installed = join(dir, "installed.txt");
  linkSync(join(written, "sub", "a.txt"), installed);
  // キャッシュの中どうしでも分け合っている
  linkSync(join(written, "sub", "a.txt"), join(written, "sub", "same.txt"));
  setup.release();
  writeFileSync(installed, "作業役が書き換えた");

  const worker = store.open("use");
  assert.equal(readFileSync(join(placeOf(worker), "sub", "a.txt"), "utf8"), "元");
  // 前の setup と同じパスなので、書かれた絶対パスが後の段でも有効（#420）
  assert.equal(readFileSync(join(placeOf(worker), "sub", "path.txt"), "utf8"), placeOf(worker));
  // 写しの中どうしだけで分け合い、量が増えない
  assert.equal(statSync(join(store.base, "DEMO_CACHE", "sub", "a.txt")).nlink, 2);
  assert.equal(statSync(join(placeOf(worker), "sub", "same.txt")).nlink, 2);
  writeFileSync(join(placeOf(worker), "sub", "a.txt"), "作業役が書き換えた");
  writeFileSync(join(placeOf(worker), "added.txt"), "作業役が足した");
  // 作業役が使っている間に始めた段にも届かない
  const gate = store.open("use");
  assert.notEqual(placeOf(gate), placeOf(worker));
  assert.equal(readFileSync(join(placeOf(gate), "sub", "a.txt"), "utf8"), "元");
  assert.deepEqual(readdirSync(placeOf(gate)), ["sub"]);
  assert.equal(readFileSync(join(store.base, "DEMO_CACHE", "sub", "a.txt"), "utf8"), "元");

  worker.release();
  assert.equal(existsSync(worker.dir), false);
  // 2 回目は何もしない
  worker.release();
  gate.release();
  assert.deepEqual(readdirSync(store.root), ["base"]);
  store.remove();
  assert.equal(existsSync(store.root), false);
});

test("元がなければ空の場所を渡す。道具の場所はいつも空で、名前ごとに分ける（#407）", () => {
  const store = open("empty");
  assert.equal(existsSync(store.root), false, "使うまで作らない");
  const use = store.open("use");
  assert.deepEqual(readdirSync(placeOf(use)), []);
  const tool = store.empty(["TOOL_A", "TOOL_B"]);
  assert.deepEqual(readdirSync(tool.dir).sort(), ["TOOL_A", "TOOL_B"]);
  assert.equal(tool.env.DEMO_CACHE, undefined);
  tool.release();
  assert.equal(existsSync(tool.dir), false);
  store.remove();
});

test("開くときに前の残りを消す。reuse なら、前のセッションの元を使う（#407）", () => {
  const first = open("reuse");
  const setup = first.open("base");
  writeFileSync(join(placeOf(setup), "a.txt"), "元");
  setup.release();
  // 片付けずに止まった段
  first.open("use");

  const reused = open("reuse", [copyVar], true);
  const use = reused.open("use");
  assert.deepEqual(readdirSync(placeOf(use)), ["a.txt"]);
  const fresh = open("reuse");
  assert.equal(existsSync(fresh.root), false);
});

test("写す場所の中を指す絶対パスのリンクは、写した先を指す。書き込めないディレクトリも写して消せる（#407）", {
  skip: windows && "Windows ではサンドボックスが効かず、リンクを作るのに権限が要る",
}, () => {
  const store = open("links");
  const setup = store.open("base");
  const place = placeOf(setup);
  mkdirSync(join(place, "module"));
  writeFileSync(join(place, "module", "a.txt"), "元", { mode: 0o444 });
  symlinkSync(join(place, "module"), join(place, "inside"));
  symlinkSync("module/a.txt", join(place, "relative"));
  symlinkSync("/nowhere/else", join(place, "outside"));
  chmodSync(join(place, "module"), 0o555);
  setup.release();
  const base = join(store.base, "DEMO_CACHE");
  assert.equal(readlinkSync(join(base, "inside")), join(base, "module"));
  const use = store.open("use");
  const copied = placeOf(use);
  assert.equal(readlinkSync(join(copied, "inside")), join(copied, "module"));
  assert.equal(readlinkSync(join(copied, "relative")), "module/a.txt");
  assert.equal(readlinkSync(join(copied, "outside")), "/nowhere/else");
  assert.equal(statSync(join(copied, "module")).mode & 0o777, 0o555);
  assert.notEqual(
    statSync(join(copied, "module", "a.txt")).ino,
    statSync(join(base, "module", "a.txt")).ino,
  );
  use.release();
  assert.equal(existsSync(use.dir), false);
  store.remove();
  assert.equal(existsSync(store.root), false);
});

test("link の置き場所は写さず、元と利用者の場所の項目へのリンクを並べる。元を優先し、利用者の場所は変えない（#407）", {
  skip: windows && "Windows ではサンドボックスが効かず、リンクを作るのに権限が要る",
}, () => {
  const userDir = join(dir, "user-browsers");
  mkdirSync(join(userDir, "chromium-1"), { recursive: true });
  mkdirSync(join(userDir, ".links"));
  const store = open("browsers", [{ env: "DEMO_BROWSERS", share: "link", userDir }]);
  const setup = store.open("base");
  const place = placeOf(setup, "DEMO_BROWSERS");
  // 使う側の印は見せない
  assert.deepEqual(readdirSync(place), ["chromium-1"]);
  mkdirSync(join(place, "chromium-2"));
  setup.release();
  const use = store.open("use");
  const given = placeOf(use, "DEMO_BROWSERS");
  assert.deepEqual(readdirSync(given).sort(), ["chromium-1", "chromium-2"]);
  assert.ok(lstatSync(join(given, "chromium-2")).isSymbolicLink());
  assert.equal(
    readlinkSync(join(given, "chromium-2")),
    join(store.base, "DEMO_BROWSERS", "chromium-2"),
  );
  store.remove();
  assert.deepEqual(readdirSync(userDir).sort(), [".links", "chromium-1"]);
});

test("途中で止まった実行の置き場所は、中身がここで作った名前だけのときに見つける（#407）", () => {
  const worktree = join(dir, "left", "issue-1");
  assert.equal(leftCacheOf(worktree), null);
  const root = cacheRootOf(worktree);
  for (const name of ["base", "base-new", "base-next", "use-1", "tool-12", "run-3"]) {
    mkdirSync(join(root, name), { recursive: true });
  }
  assert.equal(leftCacheOf(worktree), root);
  writeFileSync(join(root, "notes.txt"), "利用者のもの");
  assert.equal(leftCacheOf(worktree), null);
  rmSync(root, { recursive: true });
  writeFileSync(root, "ファイル");
  assert.equal(leftCacheOf(worktree), null);
});

test("使い終わった番号を使い回し、同時に使うものは別のパスにする。実行中の場所は起動ごとに空（#420）", () => {
  const store = open("slots");
  const first = store.reserve();
  const second = store.reserve();
  const later = store.open("use", second);
  const earlier = store.open("use", first);
  assert.deepEqual(
    [earlier, later].map((use) => use.dir.split(sep).at(-1)),
    ["use-1", "use-2"],
  );
  writeFileSync(join(placeOf(earlier), "left.txt"), "前の段");
  earlier.release();
  const next = store.open("use");
  assert.equal(next.dir, earlier.dir);
  assert.deepEqual(readdirSync(placeOf(next)), []);
  next.release();
  later.release();
  const unused = store.reserve();
  assert.equal(unused.number, 1);
  unused.free();
  assert.equal(store.reserve().number, 1);

  const runtimes = [store.runtime(), store.runtime()];
  assert.notEqual(runtimes[0]?.dir, runtimes[1]?.dir);
  for (const use of runtimes) {
    assert.deepEqual(use.env, { XDG_RUNTIME_DIR: use.dir });
    assert.deepEqual(readdirSync(use.dir), []);
    if (!windows) assert.equal(statSync(use.dir).mode & 0o777, 0o700);
    use.release();
    assert.equal(existsSync(use.dir), false);
  }
  store.remove();
});

test("段が写しの場所や中身をリンクに替えても、外のファイルを消さず、外に書かない（#420）", {
  skip: windows && "Windows ではサンドボックスが効かず、リンクを作るのに権限が要る",
}, () => {
  const outside = join(dir, "victim");
  mkdirSync(join(outside, "sub"), { recursive: true });
  writeFileSync(join(outside, "sub", "keep.txt"), "外のもの");
  // 権限を変えられていないかも見る
  chmodSync(join(outside, "sub"), 0o555);
  const intact = () => {
    assert.equal(readFileSync(join(outside, "sub", "keep.txt"), "utf8"), "外のもの");
    assert.deepEqual(readdirSync(outside), ["sub"]);
    assert.equal(statSync(join(outside, "sub")).mode & 0o777, 0o555);
  };
  const store = open("swapped");
  const setup = store.open("base");
  // setup が、置き場所をまるごと外へのリンクにした。中のリンクは、リンクのまま写す
  rmSync(placeOf(setup), { recursive: true });
  symlinkSync(outside, placeOf(setup));
  setup.release();
  intact();
  const inner = store.open("use");
  assert.equal(lstatSync(placeOf(inner)).isDirectory(), true, "外を指す場所は渡さない");
  assert.deepEqual(readdirSync(placeOf(inner)), []);
  // 中身・変数の場所・段の場所そのものを、消しにくいディレクトリと並べてリンクに替える
  mkdirSync(join(inner.dir, "locked", "deep"), { recursive: true });
  symlinkSync(outside, join(inner.dir, "locked", "link"));
  chmodSync(join(inner.dir, "locked"), 0o555);
  rmSync(placeOf(inner), { recursive: true });
  symlinkSync(outside, placeOf(inner));
  inner.release();
  assert.equal(existsSync(inner.dir), false);
  intact();
  const whole = store.open("use");
  rmSync(whole.dir, { recursive: true });
  symlinkSync(outside, whole.dir);
  whole.release();
  intact();
  const after = store.open("use");
  assert.equal(after.dir, whole.dir);
  assert.equal(lstatSync(after.dir).isDirectory(), true);
  // 置き場所の全体を替えられたら、消しにも使いにも行かない
  mkdirSync(join(outside, "..", "fake", "use-1"), { recursive: true });
  writeFileSync(join(dir, "fake", "use-1", "keep.txt"), "外のもの");
  renameSync(store.root, `${store.root}-moved`);
  symlinkSync(join(dir, "fake"), store.root);
  after.release();
  assert.equal(readFileSync(join(dir, "fake", "use-1", "keep.txt"), "utf8"), "外のもの");
  assert.throws(() => store.open("use"), CacheUnusableError);
  assert.equal(readFileSync(join(dir, "fake", "use-1", "keep.txt"), "utf8"), "外のもの");
  store.remove();
  assert.equal(existsSync(join(dir, "fake")), true, "消すのはリンクだけ");
  removeTree(`${store.root}-moved`);
  chmodSync(join(outside, "sub"), 0o755);
});

test("前の段が残したものを消し切れなければ、使わずに止める。文に手元のパスを書かない（#420）", {
  skip:
    (windows || process.getuid?.() === 0) &&
    "消せないディレクトリを、ディレクトリの権限で作れない（Windows・root）",
}, () => {
  const store = open("stuck");
  const use = store.open("use");
  writeFileSync(join(placeOf(use), "left.txt"), "前の段");
  // 親を書けなくして、消せない状態を作る
  chmodSync(store.root, 0o555);
  use.release();
  assert.equal(existsSync(use.dir), true);
  assert.throws(
    () => store.open("use"),
    (error) => {
      assert.ok(error instanceof CacheUnusableError);
      assert.match(error.message, /use-1: E[A-Z]+/);
      assert.equal(error.message.includes(store.root), false, error.message);
      return true;
    },
  );
  chmodSync(store.root, 0o700);
  // 消せるようになれば、同じ場所を空にして使う
  const again = store.open("use");
  assert.equal(again.dir, use.dir);
  assert.deepEqual(readdirSync(placeOf(again)), []);
  store.remove();
});

test("利用者の置き場所：環境変数の絶対パス、Linux の XDG の変数、パックの既定の順に決める（#407）", () => {
  const at = join(dir, "own");
  const place = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform = "linux") =>
    userCacheDir("DEMO_CACHE", "~/.cache/demo", env, platform);
  assert.equal(place({ DEMO_CACHE: at }), at);
  assert.equal(place({ DEMO_CACHE: "0" }), null);
  assert.equal(place({ XDG_CACHE_HOME: at }), join(at, "demo"));
  assert.equal(place({ XDG_CACHE_HOME: at }, "darwin"), join(homedir(), ".cache/demo"));
  assert.equal(place({}), join(homedir(), ".cache/demo"));
  assert.equal(userCacheDir("DEMO_CACHE", null, {}, "linux"), null);
});
