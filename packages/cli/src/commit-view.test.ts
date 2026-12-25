import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { deflateSync } from "node:zlib";
import {
  captureSetupState,
  cleanState,
  commitIdOf,
  commitMessages,
  judgedNameStatus,
  judgedNumstat,
  judgedPatch,
  looksLikeText,
  openJudgedRepo,
  ownCommit,
  ownMerge,
  refreshIdents,
  returnToJudged,
  returnToSetup,
  setupChangesOf,
  verifyCommits,
} from "./commit-view.ts";
import { GitObjectError } from "./git.ts";
import { insideSubmodules } from "./submodules.ts";
import { guardWorktree, WorktreeChangedError } from "./worktree-guard.ts";

const dir = mkdtempSync(join(tmpdir(), "okloom-view-"));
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

type Files = Readonly<Record<string, string | Buffer>>;
let count = 0;
/** before と after の 2 つのコミットのあるリポジトリ */
function setup(
  before: Files,
  after: Files,
  format = "sha1",
): { repo: string; base: string; head: string } {
  const repo = join(dir, String(++count));
  mkdirSync(repo);
  git(repo, "init", "--quiet", "--initial-branch=main", `--object-format=${format}`);
  git(repo, "config", "core.autocrlf", "false");
  const commit = (files: Files): string => {
    for (const [path, data] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), data);
    }
    git(repo, "add", "-A");
    git(repo, "commit", "--quiet", "-m", "x");
    return git(repo, "rev-parse", "HEAD");
  };
  return { repo, base: commit(before), head: commit(after) };
}

const noSha256 = (): string | false => {
  const probe = spawnSync("git", ["init", "--quiet", "--bare", "--object-format=sha256", "p"], {
    cwd: dir,
  });
  return probe.status === 0 ? false : "この git は SHA-256 に対応していない";
};

const numstat = (at: ReturnType<typeof setup>): string[] =>
  judgedNumstat(at.repo, at.base, at.head).split("\0").filter(Boolean);
/** ほとんどが文字にならないもの */
const BINARY = Buffer.from(Array.from({ length: 3000 }, (_, i) => (i * 151 + 128) % 256));

test("行の数は、head で足した属性に左右されず、ベースの属性には従う", () => {
  assert.deepEqual(
    numstat(setup({ "a.txt": "1\n" }, { ".gitattributes": "* -diff\n", "a.txt": "1\n2\n3\n" })),
    ["1\t0\t.gitattributes", "2\t0\ta.txt"],
  );
  const generated = { ".gitattributes": "gen/** -diff\n", "gen/x.txt": "1\n" };
  assert.deepEqual(numstat(setup(generated, { "gen/x.txt": "2\n", "a.txt": "1\n" })), [
    "1\t0\ta.txt",
    "-\t-\tgen/x.txt",
  ]);
});

test("HEAD などの名前は、利用者のチェックアウトではなく、渡した worktree のものを使う", () => {
  const at = setup({ "a.txt": "1\n" }, { "a.txt": "2\n" });
  const worktree = join(at.repo, "..", "linked");
  git(at.repo, "worktree", "add", "--quiet", "--detach", worktree, at.base);
  writeFileSync(join(worktree, "b.txt"), "b\n");
  git(worktree, "add", "-A");
  git(worktree, "commit", "--quiet", "-m", "b");
  const head = commitIdOf(worktree, "HEAD");
  assert.equal(judgedNumstat(worktree, at.base, head), "1\t0\tb.txt\0");
  assert.match(judgedPatch(worktree, at.base, head).patch, /\+b/);
  for (const name of ["HEAD", "main", head.slice(0, 12), "--all"]) {
    for (const judge of [verifyCommits, judgedNumstat, judgedPatch, judgedNameStatus]) {
      assert.throws(() => judge(worktree, at.base, name), GitObjectError, name);
    }
  }
});

test("行の数は、利用者の設定の属性のファイルに左右されない", () => {
  const at = setup({ "a.txt": "1\n" }, { "a.txt": "2\n" });
  writeFileSync(join(at.repo, "..", "user-attributes"), "* -diff\n");
  git(at.repo, "config", "core.attributesFile", join(at.repo, "..", "user-attributes"));
  assert.deepEqual(numstat(at), ["1\t1\ta.txt"]);
});

test("NUL があっても、ほとんどが文字のファイルは、行を数えて差分を見せる。本物のバイナリは数えない", () => {
  const at = setup(
    { "a b.txt": "1\n", "image.bin": BINARY },
    { "a b.txt": "1\n\0\n見える行\n", "image.bin": Buffer.concat([BINARY, BINARY]) },
  );
  assert.deepEqual(numstat(at), ["2\t0\ta b.txt", "-\t-\timage.bin"]);
  const { patch, stat } = judgedPatch(at.repo, at.base, at.head);
  assert.match(patch, /\+見える行/);
  assert.match(patch, /Binary files a\/image\.bin and b\/image\.bin differ/);
  assert.match(stat, /a b\.txt +\| +2 \+\+/);
});

test("文字かどうかを、読めない文字の割合で決める", () => {
  assert.equal(looksLikeText(Buffer.from("const a = 1;\0\n")), true);
  assert.equal(looksLikeText(Buffer.from("日本語の文\n")), true);
  assert.equal(looksLikeText(BINARY), false);
  assert.equal(looksLikeText(Buffer.alloc(100)), false);
});

// 名前を合わせた長さを、Windows のコマンドライン 1 つに近い大きさにする
test("文字として扱うファイルが多くても、名前に特別な文字があっても、1 回の git で差分を出す", () => {
  const text = (n: number) => Buffer.from(`\ufeffline of text ${n}\n`, "utf16le");
  const names = [
    ...Array.from({ length: 300 }, (_, i) => `${"長い名前".repeat(18)}/${i}.txt`),
    "a[1]b.txt",
    "#x.txt",
    "!y.txt",
    " z .txt",
    ...(process.platform === "win32" ? [] : ['q"\\*?.txt', "tab\there.txt"]),
  ];
  const at = setup({ "x.txt": "1\n" }, Object.fromEntries(names.map((name, i) => [name, text(i)])));
  const lines = numstat(at);
  assert.equal(lines.length, names.length);
  assert.deepEqual(
    lines.filter((line) => line.startsWith("-")),
    [],
  );
});

test("SHA-256 のリポジトリでも同じに見る", { skip: noSha256() }, () => {
  const at = setup({ "a.txt": "1\n" }, { "a.txt": "1\n2\n" }, "sha256");
  assert.equal(at.head.length, 64);
  assert.deepEqual(numstat(at), ["1\t0\ta.txt"]);
});

test("差分を出す間に clone のオブジェクトが変わっても、確かめた中身で出す", () => {
  const at = setup({ "a.txt": "1\n" }, { "a.txt": "1\n2\n", "b.txt": "b\n" });
  const repo = openJudgedRepo(at.repo, at.base, at.head);
  try {
    rmSync(join(at.repo, ".git", "objects"), { recursive: true, force: true });
    assert.equal(
      repo.git(["diff", "--numstat", "-z", at.base, at.head]),
      "1\t0\ta.txt\x001\t0\tb.txt\0",
    );
    assert.equal(repo.git(["show", `${at.head}:a.txt`]), "1\n2\n");
  } finally {
    repo.close();
  }
});

test("差分を出す git は共通ディレクトリの下の一時的な場所で動かし、認証情報を渡さず、通信させない", () => {
  const at = setup({ "a.txt": "1\n" }, { "a.txt": "2\n" });
  const before = process.env.AWS_SECRET_ACCESS_KEY;
  process.env.AWS_SECRET_ACCESS_KEY = "okloom-test-value";
  const repo = openJudgedRepo(at.repo, at.base, at.head);
  try {
    assert.equal(readdirSync(join(at.repo, ".git", "okloom", "tmp")).length, 1);
    const env = repo.git(["-c", "alias.show-env=!env", "show-env"]);
    assert.doesNotMatch(env, /okloom-test-value/);
    assert.match(env, /^GIT_NO_LAZY_FETCH=1$/m);
    assert.throws(() => repo.git(["ls-remote", at.repo]), /not allowed/);
  } finally {
    repo.close();
    if (before === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
    else process.env.AWS_SECRET_ACCESS_KEY = before;
  }
  assert.deepEqual(readdirSync(join(at.repo, ".git", "okloom", "tmp")), []);
});

test("判定するコミットの中身に戻す：管理しているファイルだけを戻し、HEAD が動いていれば止まる", async () => {
  const { repo, head } = setup({ "a.txt": "1\n" }, { "a.txt": "2\n", "b.txt": "b\n" });
  assert.deepEqual(await returnToJudged(repo, head), []);
  writeFileSync(join(repo, "a.txt"), "formatted\n");
  rmSync(join(repo, "b.txt"));
  writeFileSync(join(repo, "out.log"), "log\n");
  assert.deepEqual((await returnToJudged(repo, head)).sort(), ["a.txt", "b.txt"]);
  assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), "2\n");
  assert.equal(readFileSync(join(repo, "b.txt"), "utf8"), "b\n");
  assert.equal(readFileSync(join(repo, "out.log"), "utf8"), "log\n");
  git(repo, "commit", "--quiet", "--allow-empty", "-m", "y");
  await assert.rejects(returnToJudged(repo, head), WorktreeChangedError);
});

test("setup が変えた分は段の間で残し、後の段の書き換えだけを戻す。評価役の前はコミットの中身に戻す（#446）", async () => {
  const files = { "a.txt": "a\n", "b.txt": "b\n", "gone.txt": "x\n", "sub/tool.sh": "#!/bin/sh\n" };
  const { repo, head } = setup({ "z.txt": "1\n" }, files);
  const at = (path: string) => join(repo, path);
  const read = (path: string) => readFileSync(at(path), "utf8");
  // setup：書き換え・削除・実行できる印・管理外の出力
  writeFileSync(at("a.txt"), "setup\r\n");
  rmSync(at("gone.txt"));
  chmodSync(at("sub/tool.sh"), 0o755);
  writeFileSync(at("made.txt"), "管理外\n");
  const state = captureSetupState(repo, head);
  const modes = process.platform === "win32" ? [] : ["sub/tool.sh"];
  assert.deepEqual(setupChangesOf(state), ["a.txt", "gone.txt", ...modes]);
  // 変わっていなければ、何も書かない
  const { mtimeNs } = statSync(at("a.txt"), { bigint: true });
  assert.deepEqual(await returnToSetup(repo, state), []);
  assert.equal(statSync(at("a.txt"), { bigint: true }).mtimeNs, mtimeNs);
  // 後の段：setup の書き換えの上書きと、別のファイルの書き換え
  writeFileSync(at("a.txt"), "check\n");
  writeFileSync(at("b.txt"), "check\n");
  writeFileSync(at("gone.txt"), "check\n");
  assert.deepEqual(await returnToSetup(repo, state), ["a.txt", "b.txt", "gone.txt"]);
  assert.deepEqual(
    [read("a.txt"), read("b.txt"), read("made.txt")],
    ["setup\r\n", "b\n", "管理外\n"],
  );
  assert.equal(existsSync(at("gone.txt")), false);
  if (process.platform !== "win32") assert.equal(statSync(at("sub/tool.sh")).mode & 0o100, 0o100);
  assert.deepEqual((await returnToJudged(repo, head)).sort(), setupChangesOf(state));
  assert.deepEqual([read("a.txt"), read("gone.txt"), read("made.txt")], ["a\n", "x\n", "管理外\n"]);
  // HEAD が動いていれば、setup の後でも、ほかの段の後でも止まる
  git(repo, "commit", "--quiet", "--allow-empty", "-m", "動かした");
  assert.throws(() => captureSetupState(repo, head), WorktreeChangedError);
  await assert.rejects(returnToSetup(repo, state), WorktreeChangedError);
});

test("改行・変換の道具（LFS など）・サブモジュールの中の出力では、変わったとは見なさない。サブモジュールの追跡しているファイルの書き換えは、戻さずに名前を挙げる（#446）", async () => {
  const { repo } = setup({ "z.txt": "1\n" }, { "crlf.txt": "1\n2\n" });
  const lib = setup({ "l.txt": "1\n" }, { "l.txt": "2\n" });
  git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "--quiet", lib.repo, "lib");
  // 本体の代わりに短い文をコミットに置く道具
  const tool = join(dir, "filter.cjs");
  writeFileSync(
    tool,
    `let text = "";
process.stdin.on("data", (chunk) => (text += chunk)).on("end", () =>
  process.stdout.write(process.argv[2] === "clean" ? text.replace(/^body:/, "pointer:") : text.replace(/^pointer:/, "body:")));`,
  );
  const node = process.execPath.replaceAll("\\", "/");
  for (const name of ["clean", "smudge"]) {
    git(repo, "config", `filter.fake.${name}`, `"${node}" "${tool.replaceAll("\\", "/")}" ${name}`);
  }
  writeFileSync(join(repo, ".gitattributes"), "*.bin filter=fake\n");
  writeFileSync(join(repo, "big.bin"), "body:1\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "y");
  const head = git(repo, "rev-parse", "HEAD");
  assert.equal(git(repo, "show", `${head}:big.bin`), "pointer:1");
  git(repo, "config", "core.autocrlf", "true");
  const worktree = join(repo, "..", "same");
  git(repo, "worktree", "add", "--quiet", "--detach", worktree, head);
  guardWorktree(worktree);
  git(worktree, "-c", "protocol.file.allow=always", "submodule", "update", "--quiet", "--init");
  // 同じ中身の書き直し・もう一方の改行・サブモジュールの中のビルド
  writeFileSync(join(worktree, "big.bin"), "body:1\n");
  writeFileSync(join(worktree, "crlf.txt"), "1\n2\n");
  writeFileSync(join(worktree, "lib", "build.txt"), "x\n");
  const state = captureSetupState(worktree, head);
  assert.deepEqual(setupChangesOf(state), []);
  assert.deepEqual(await returnToSetup(worktree, state), []);
  // 中身が変われば、道具を通して戻す
  writeFileSync(join(worktree, "big.bin"), "body:2\n");
  assert.deepEqual(await returnToSetup(worktree, state), ["big.bin"]);
  assert.equal(readFileSync(join(worktree, "big.bin"), "utf8").trim(), "body:1");
  writeFileSync(join(worktree, "lib", "l.txt"), "書き換え\n");
  assert.deepEqual(await returnToSetup(worktree, state), ["lib/l.txt"]);
  const inside = captureSetupState(worktree, head);
  assert.deepEqual(setupChangesOf(inside), ["lib/l.txt"]);
  assert.deepEqual(await returnToSetup(worktree, inside), []);
  assert.deepEqual(await returnToJudged(worktree, head), []);
  // 中身のあったサブモジュールが空になれば、違いに数える
  assert.deepEqual(insideSubmodules(worktree, head, ["a.txt", "lib", "lib/l.txt", "libs"]), [
    "lib",
    "lib/l.txt",
  ]);
  const away = join(repo, "..", "lib-away");
  renameSync(join(worktree, "lib"), away);
  assert.deepEqual(await returnToSetup(worktree, state), ["lib"]);
  rmdirSync(join(worktree, "lib"));
  renameSync(away, join(worktree, "lib"));
  // サブモジュールのコミットは git では戻らない。setup が変えたと分かっているときだけ、残して進む
  git(join(worktree, "lib"), "checkout", "--quiet", "--force", "HEAD~1");
  await assert.rejects(returnToSetup(worktree, state), WorktreeChangedError);
  await assert.rejects(returnToJudged(worktree, head), WorktreeChangedError);
  const moved = captureSetupState(worktree, head);
  assert.deepEqual(setupChangesOf(moved), ["lib"]);
  assert.deepEqual(await returnToSetup(worktree, moved), []);
  await returnToJudged(worktree, head, setupChangesOf(moved));
});

test("setup が管理しているディレクトリをリンクに替えていれば、先のものを読まず、書き換えず、戻せないときは止まる（#446）", async () => {
  const { repo, head } = setup({ "z.txt": "1\n" }, { "gen/a.txt": "a\n", "b.txt": "b\n" });
  const outside = join(dir, "outside-setup");
  mkdirSync(outside);
  writeFileSync(join(outside, "a.txt"), "外\n");
  rmSync(join(repo, "gen"), { recursive: true });
  symlinkSync(outside, join(repo, "gen"), "junction");
  const state = captureSetupState(repo, head);
  assert.deepEqual(setupChangesOf(state), ["gen/a.txt"]);
  assert.equal(state.files.get("gen/a.txt")?.kind, "other");
  assert.deepEqual(await returnToSetup(repo, state), []);
  writeFileSync(join(repo, "b.txt"), "check\n");
  await assert.rejects(returnToSetup(repo, state), WorktreeChangedError);
  await returnToJudged(repo, head);
  assert.deepEqual(await returnToSetup(repo, cleanState(head)), []);
  assert.equal(readFileSync(join(outside, "a.txt"), "utf8"), "外\n");
});

test("setup が管理しているファイルをリンクに替えていれば、段の後にリンクを作り直し、先のものは書き換えない（#446）", async (t) => {
  const { repo, head } = setup({ "z.txt": "1\n" }, { "a.txt": "a\n", "b.txt": "b\n" });
  const outside = join(dir, "outside-file.txt");
  writeFileSync(outside, "外\n");
  rmSync(join(repo, "a.txt"));
  try {
    symlinkSync(outside, join(repo, "a.txt"), "file");
  } catch {
    return t.skip("この機械ではファイルへのリンクを作れません");
  }
  const state = captureSetupState(repo, head);
  assert.deepEqual(setupChangesOf(state), ["a.txt"]);
  writeFileSync(join(repo, "b.txt"), "check\n");
  assert.deepEqual(await returnToSetup(repo, state), ["b.txt"]);
  assert.equal(readlinkSync(join(repo, "a.txt")), outside);
  assert.deepEqual(await returnToJudged(repo, head), ["a.txt"]);
  assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), "a\n");
  assert.equal(readFileSync(outside, "utf8"), "外\n");
});

test("コマンドが index に足した新しいファイルは、消さずに管理外に戻す（#446）", async () => {
  const { repo, head } = setup({ "z.txt": "1\n" }, { "a.txt": "a\n" });
  writeFileSync(join(repo, "made.txt"), "setup\n");
  git(repo, "add", "made.txt");
  const state = captureSetupState(repo, head);
  writeFileSync(join(repo, "a.txt"), "check\n");
  assert.deepEqual(await returnToSetup(repo, state), ["a.txt"]);
  assert.equal(readFileSync(join(repo, "made.txt"), "utf8"), "setup\n");
  assert.equal(git(repo, "status", "--porcelain"), "?? made.txt");
  // 中身の違いがなくても、index に残さない
  git(repo, "add", "made.txt");
  assert.deepEqual(await returnToJudged(repo, head), []);
  assert.equal(git(repo, "status", "--porcelain"), "?? made.txt");
});

test("戻す git が動かなければ、人に回す例外で止まる（#446）", async () => {
  const { repo, head } = setup({ "z.txt": "1\n" }, { "a.txt": "a\n" });
  writeFileSync(join(repo, "a.txt"), "check\n");
  writeFileSync(join(repo, ".git", "index.lock"), "");
  await assert.rejects(returnToJudged(repo, head), (error: Error) => {
    assert.ok(error instanceof WorktreeChangedError);
    assert.match(error.message, /元の状態に戻せませんでした.*index\.lock/s);
    return true;
  });
});

test("Windows で使われていて戻せないファイルは、worktree に残ったプロセスを止めてから 1 回だけ戻し直す（#446）", {
  skip: process.platform !== "win32",
}, async () => {
  const { repo, head } = setup({ "z.txt": "1\n" }, { "a.txt": "a\n" });
  const worktree = join(repo, "..", "held");
  git(repo, "worktree", "add", "--quiet", "--detach", worktree, head);
  guardWorktree(worktree);
  const file = join(worktree, "a.txt");
  writeFileSync(file, "check\n");
  const holder = spawn(
    "powershell.exe",
    [
      "-NoProfile",
      "-Command",
      `$f = [IO.File]::Open('${file}', 'Open', 'Read', 'Read'); 'held'; Start-Sleep 600`,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  const exited = once(holder, "exit");
  try {
    await once(holder.stdout, "data");
    assert.deepEqual(await returnToJudged(worktree, head), ["a.txt"]);
    assert.equal(readFileSync(file, "utf8").trim(), "a");
  } finally {
    holder.kill();
    await exited;
  }
});

test("取り込みのコミットは、親が判定したコミットとベースの 2 つのものだけを認める", () => {
  const { repo, base, head } = setup({ "a.txt": "1\n" }, { "b.txt": "b\n" });
  git(repo, "checkout", "--quiet", "-b", "other", base);
  git(repo, "commit", "--quiet", "--allow-empty", "-m", "ほかの PR");
  const other = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "--quiet", "--detach", head);
  git(repo, "merge", "--quiet", "--no-ff", "-m", "m", other);
  const merged = git(repo, "rev-parse", "HEAD");
  assert.equal(ownMerge(repo, [head, other]), merged);
  assert.throws(() => ownMerge(repo, [other, head]), WorktreeChangedError);
  git(repo, "commit", "--quiet", "--allow-empty", "-m", "上に足した");
  assert.throws(() => ownMerge(repo, [head, other]), WorktreeChangedError);
});

test("Okloom のコミットは、判定したコミットの上に決めたファイルだけを変えたものだけを認める", () => {
  const { repo, head } = setup({ "a.txt": "1\n" }, { "a.txt": "2\n" });
  const add = (path: string): string => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), "x\n");
    git(repo, "add", "-A");
    git(repo, "commit", "--quiet", "-m", path);
    return git(repo, "rev-parse", "HEAD");
  };
  const own = add("evals/one/case.json");
  assert.equal(ownCommit(repo, head, ["evals"]), own);
  assert.throws(() => ownCommit(repo, head, ["eval"]), /ほかの変更: evals\/one\/case\.json/);
  add("evals/two/case.json");
  assert.throws(() => ownCommit(repo, head, ["evals"]), WorktreeChangedError);
});

test("差分の要約は、変わったパスと種類を挙げる", () => {
  const at = setup({ "a.txt": "1\n" }, { "a.txt": "2\n", "b.txt": "b\n" });
  assert.equal(judgedNameStatus(at.repo, at.base, at.head), "M\0a.txt\0A\0b.txt\0");
});

test("ディレクトリと変わったファイルの中身が、ID と合うことを確かめる", () => {
  const files = { "app/a.txt": "1\n", "same/b.txt": "b\n" };
  const ok = setup(files, { "app/a.txt": "2\n" });
  verifyCommits(ok.repo, ok.base, ok.head);
  for (const [name, type] of [
    ["HEAD:app/a.txt", "blob"],
    ["HEAD~1:app/a.txt", "blob"],
    ["HEAD:app", "tree"],
    ["HEAD:same", "tree"],
  ] as const) {
    const at = setup(files, { "app/a.txt": "2\n" });
    const id = git(at.repo, "rev-parse", name);
    const file = join(at.repo, ".git", "objects", id.slice(0, 2), id.slice(2));
    rmSync(file, { force: true });
    const data = type === "blob" ? "3\n" : "";
    writeFileSync(file, deflateSync(`${type} ${data.length}\0${data}`));
    assert.throws(() => verifyCommits(at.repo, at.base, at.head), GitObjectError, name);
  }
});

test("コミットのメッセージは、中身を ID と照らし、履歴の抜けがないことも確かめて読む", () => {
  const { repo, base } = setup({ "a.txt": "1\n" }, { "a.txt": "2\n" });
  git(repo, "commit", "--quiet", "--allow-empty", "-m", "2 つ目\n\n本文");
  git(repo, "commit", "--quiet", "--allow-empty", "-m", "3 つ目");
  const head = commitIdOf(repo, "HEAD");
  const middle = commitIdOf(repo, "HEAD~1");
  const messages = commitMessages(repo, head, [base]);
  assert.equal(messages.length, 3);
  assert.deepEqual(messages.at(1), { id: middle, message: "2 つ目\n\n本文\n" });
  assert.deepEqual(commitMessages(repo, head, [head]), []);
  const file = join(repo, ".git", "objects", middle.slice(0, 2), middle.slice(2));
  const [body = ""] = [git(repo, "cat-file", "commit", middle)];
  for (const changed of [
    body.replace("本文", "別の文"),
    // 親をなくすと、それより前のコミットが一覧から抜ける
    body.replace(/^parent .*\n/m, ""),
    body.replace(/^parent .*$/m, `parent ${base}`),
  ]) {
    assert.notEqual(changed, body);
    const data = Buffer.from(`${changed}\n`);
    rmSync(file, { force: true });
    writeFileSync(file, deflateSync(Buffer.concat([Buffer.from(`commit ${data.length}\0`), data])));
    assert.throws(() => commitMessages(repo, head, [base]));
  }
});

test("前に確かめたコミットも、もう一度確かめるときは、中身を読み直して ID と照らす", () => {
  for (const name of ["HEAD:app/a.txt", "HEAD~1:app/a.txt", "HEAD:app", "HEAD:same"]) {
    const at = setup({ "app/a.txt": "1\n", "same/b.txt": "b\n" }, { "app/a.txt": "2\n" });
    const first = verifyCommits(at.repo, at.base, at.head);
    assert.deepEqual(verifyCommits(at.repo, at.base, at.head), first);
    const id = git(at.repo, "rev-parse", name);
    const file = join(at.repo, ".git", "objects", id.slice(0, 2), id.slice(2));
    const object = readFileSync(file);
    const type = name.endsWith(".txt") ? "blob" : "tree";
    rmSync(file, { force: true });
    writeFileSync(file, deflateSync(`${type} 0\0`));
    assert.throws(() => verifyCommits(at.repo, at.base, at.head), GitObjectError, name);
    rmSync(file, { force: true });
    assert.throws(() => verifyCommits(at.repo, at.base, at.head), GitObjectError, name);
    writeFileSync(file, object);
    assert.deepEqual(verifyCommits(at.repo, at.base, at.head), first);
  }
});

test("中身が同じで、実行権か種類だけが変わったファイルも、差分に出す", () => {
  const at = setup({ "run.sh": "a.txt", "link.txt": "a.txt" }, { "b.txt": "b\n" });
  const id = git(at.repo, "rev-parse", "HEAD:link.txt");
  git(at.repo, "update-index", "--chmod=+x", "run.sh");
  git(at.repo, "update-index", "--cacheinfo", `120000,${id},link.txt`);
  git(at.repo, "update-index", "--add", "--cacheinfo", `160000,${at.base},module`);
  git(at.repo, "commit", "--quiet", "-m", "種類");
  const head = git(at.repo, "rev-parse", "HEAD");
  assert.equal(
    judgedNameStatus(at.repo, at.base, head),
    "A\0b.txt\0T\0link.txt\0A\0module\0M\0run.sh\0",
  );
  const { patch } = judgedPatch(at.repo, at.base, head);
  assert.match(patch, /old mode 100644\nnew mode 100755/);
  assert.match(patch, /new file mode 160000/);
  assert.equal(judgedNumstat(at.repo, at.base, head).split("\0").length, 5);
  // submodule からファイルへ
  assert.match(judgedNameStatus(at.repo, head, at.base), /^D\0b\.txt\0T\0link\.txt\0D\0module/);
});

test("ident の属性のあるファイルの $Id$ の中の書き換えも、書き換えに数えて戻す", async () => {
  const at = setup({ ".gitattributes": "*.c ident\n" }, { "id.c": "// $Id$\n", "b.txt": "1\n" });
  const worktree = join(at.repo, "..", "ident");
  git(at.repo, "worktree", "add", "--quiet", "--detach", worktree, at.head);
  const file = join(worktree, "id.c");
  guardWorktree(worktree);
  // 作業役がコミットしたままの形は、始める前にそろえる
  writeFileSync(file, "// $Id$\n");
  refreshIdents(worktree, at.head);
  const original = readFileSync(file, "utf8");
  assert.match(original, /\$Id: [0-9a-f]{40} \$/);
  const state = captureSetupState(worktree, at.head);
  assert.deepEqual(setupChangesOf(state), []);
  const id = /[0-9a-f]{40}/.exec(original)?.[0] ?? "";
  // 同じ大きさの書き換えも見つける
  for (const text of ["書き換え", "0".repeat(40)]) {
    writeFileSync(file, original.replace(id, text));
    assert.deepEqual(await returnToSetup(worktree, state), ["id.c"]);
    assert.equal(readFileSync(file, "utf8"), original);
    writeFileSync(file, original.replace(id, text));
    assert.deepEqual(await returnToJudged(worktree, at.head), ["id.c"]);
    assert.equal(readFileSync(file, "utf8"), original);
  }
  // setup が書き換えたものは、後の段のために残す
  const setupText = original.replace(id, "setup");
  writeFileSync(file, setupText);
  const kept = captureSetupState(worktree, at.head);
  assert.deepEqual(setupChangesOf(kept), ["id.c"]);
  writeFileSync(file, original);
  assert.deepEqual(await returnToSetup(worktree, kept), ["id.c"]);
  assert.equal(readFileSync(file, "utf8"), setupText);
});

test("ベースと同じコミットと、中身の同じコミットは、差分なしとして見る", () => {
  const at = setup({ "a.txt": "1\n" }, { "a.txt": "2\n" });
  git(at.repo, "commit", "--quiet", "--allow-empty", "-m", "empty");
  for (const head of [at.head, commitIdOf(at.repo, "HEAD")]) {
    assert.equal(judgedNumstat(at.repo, at.head, head), "");
    assert.equal(judgedNameStatus(at.repo, at.head, head), "");
    assert.deepEqual(judgedPatch(at.repo, at.head, head), { patch: "", stat: "" });
  }
});

test("変わっていないディレクトリの .gitattributes にも従う", () => {
  const files = { "same/.gitattributes": "gen.txt -diff\n", "same/gen.txt": "1\n" };
  const deep = { "x/y/.gitattributes": "*.txt -diff\n", "x/y/z/a.txt": "1\n" };
  const at = setup({ ...files, ...deep }, { "same/gen.txt": "2\n", "x/y/z/a.txt": "2\n" });
  assert.deepEqual(numstat(at), ["-\t-\tsame/gen.txt", "-\t-\tx/y/z/a.txt"]);
});
