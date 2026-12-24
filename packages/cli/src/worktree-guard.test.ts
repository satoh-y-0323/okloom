import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, test } from "node:test";
import { LINK_KINDS, linkTarget } from "./testing/outside-link.ts";
import {
  assertRefsExpected,
  assertWorktreeUnchanged,
  guardedArgs,
  guardLeftWorktree,
  guardWorktree,
  refsBefore,
  runGit,
  WorktreeChangedError,
  worktreeContentStatus,
} from "./worktree-guard.ts";

const dir = mkdtempSync(join(tmpdir(), "okloom-guard-"));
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

let count = 0;
/** ディレクトリ app のあるリポジトリと、その worktree */
function setup(): { repo: string; common: string; worktree: string; gitDir: string } {
  const root = join(dir, String(++count));
  const repo = join(root, "repo");
  const worktree = join(root, "wt");
  mkdirSync(join(repo, "app"), { recursive: true });
  git(repo, "init", "--quiet", "--initial-branch=main");
  writeFileSync(join(repo, "app", "a.txt"), "a\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "初期");
  git(repo, "worktree", "add", "--quiet", "-b", "work", worktree);
  const common = join(repo, ".git");
  return { repo, common, worktree, gitDir: join(common, "worktrees", "wt") };
}

test("控えていない場所では、git の引数を変えない", () => {
  const { worktree } = setup();
  assert.deepEqual(guardedArgs(["status"], worktree), ["status"]);
});

test("ふつうに編集・コミット・ブランチの切り替えをしても、変わったとは見なさない", () => {
  const { worktree, gitDir } = setup();
  guardWorktree(worktree);
  writeFileSync(join(worktree, "app", "a.txt"), "b\n");
  git(worktree, "commit", "--quiet", "-am", "直す");
  git(worktree, "checkout", "--quiet", "-b", "other");
  git(worktree, "commit", "--quiet", "--allow-empty", "-m", "空");
  // 空のファイルは、ないのと同じ
  writeFileSync(join(gitDir, "config.worktree"), "");
  assertWorktreeUnchanged(worktree);
  assertWorktreeUnchanged(join(worktree, "app"));
  assert.equal(git(worktree, ...guardedArgs(["status", "--porcelain"], worktree)), "");
});

test("worktree の git の設定が変わっていれば、git の引数を返さずに例外にする", () => {
  const changes: Record<string, (at: ReturnType<typeof setup>) => void> = {
    ".git": (at) => {
      const text = readFileSync(join(at.worktree, ".git"), "utf8");
      rmSync(join(at.worktree, ".git"));
      writeFileSync(join(at.worktree, ".git"), text.replace("worktrees/wt", "worktrees/other"));
    },
    ".git をなくす": (at) => rmSync(join(at.worktree, ".git")),
    ".git をディレクトリにする": (at) => {
      rmSync(join(at.worktree, ".git"));
      mkdirSync(join(at.worktree, ".git"));
    },
    commondir: (at) => writeFileSync(join(at.gitDir, "commondir"), "../../other\n"),
    gitdir: (at) => writeFileSync(join(at.gitDir, "gitdir"), "/other/.git\n"),
    "config.worktree": (at) =>
      writeFileSync(join(at.gitDir, "config.worktree"), "[core]\n\tbare = false\n"),
    "app/.git": (at) => mkdirSync(join(at.worktree, "app", ".git")),
    "app の中の git のディレクトリ": (at) => {
      writeFileSync(join(at.worktree, "app", "HEAD"), "ref: refs/heads/main\n");
      for (const name of ["objects", "refs"]) mkdirSync(join(at.worktree, "app", name));
    },
  };
  for (const [name, change] of Object.entries(changes)) {
    const at = setup();
    guardWorktree(at.worktree);
    assertWorktreeUnchanged(join(at.worktree, "app"));
    change(at);
    assert.throws(
      () => guardedArgs(["status"], join(at.worktree, "app")),
      WorktreeChangedError,
      name,
    );
  }
});

test("git の記録の場所がリンクに変わっていれば、例外にする", {
  skip: process.platform === "win32" ? "Windows ではリンクを作る権限が要る" : false,
}, () => {
  for (const pick of [
    (at: ReturnType<typeof setup>) => join(at.gitDir, "logs", "HEAD"),
    (at: ReturnType<typeof setup>) => join(at.common, "logs", "refs", "heads", "work"),
  ]) {
    const at = setup();
    guardWorktree(at.worktree);
    assertWorktreeUnchanged(at.worktree);
    rmSync(pick(at), { force: true });
    symlinkSync(join(at.repo, "target"), pick(at));
    assert.throws(() => assertWorktreeUnchanged(at.worktree), WorktreeChangedError);
  }
});

test("status と diff は、サブモジュールをコミットの違いだけで見る", () => {
  const { worktree } = setup();
  const sub = join(worktree, "sub");
  mkdirSync(sub);
  git(sub, "init", "--quiet");
  writeFileSync(join(sub, "x.txt"), "x\n");
  git(sub, "add", "x.txt");
  git(sub, "commit", "--quiet", "-m", "sub");
  git(worktree, "add", "sub");
  git(worktree, "commit", "--quiet", "-m", "sub を足す");
  guardWorktree(worktree);
  writeFileSync(join(sub, "x.txt"), "y\n");
  assert.notEqual(git(worktree, "status", "--porcelain"), "");
  assert.equal(git(worktree, ...guardedArgs(["status", "--porcelain"], worktree)), "");
  git(sub, "commit", "--quiet", "-am", "sub を進める");
  assert.match(
    git(worktree, ...guardedArgs(["-c", "core.quotepath=false", "diff", "--name-only"], worktree)),
    /^sub$/,
  );
});

test("前の実行が残した worktree は、リポジトリに登録した形のときだけ控える", () => {
  const ok = setup();
  assert.equal(guardLeftWorktree(ok.worktree, ok.common), true);
  const other = setup();
  assert.equal(guardLeftWorktree(other.worktree, ok.common), false);
  writeFileSync(join(other.gitDir, "config.worktree"), "[core]\n\tbare = false\n");
  assert.equal(guardLeftWorktree(other.worktree, other.common), false);
});

test("控えた worktree のパスが別の場所を指すようになれば、git の引数を返さずに例外にする", () => {
  for (const kind of LINK_KINDS) {
    const { worktree } = setup();
    const other = setup().repo;
    guardWorktree(worktree);
    const sub = join(worktree, "app");
    rmSync(sub, { recursive: true });
    symlinkSync(linkTarget(other, kind), sub, "junction");
    assert.throws(() => guardedArgs(["status"], sub), WorktreeChangedError, kind);
    rmSync(worktree, { recursive: true });
    symlinkSync(linkTarget(other, kind), worktree, "junction");
    for (const path of [worktree, join(worktree, "app")])
      assert.throws(() => guardedArgs(["reset", "--hard"], path), WorktreeChangedError, kind);
  }
});

test("clone の git の設定が控えたときから変わっていれば例外にし、利用者のふだんの覚え書きでは止めない（#438）", () => {
  const { repo, common, worktree } = setup();
  git(repo, "config", "user.email", "a@example.invalid");
  guardWorktree(worktree);
  for (const [key, value] of [
    ["branch.main.remote", "origin"],
    ["remote.origin.gh-resolved", "base"],
    ["lfs.https://git.example.test/x.git/info/lfs.locksverify", "false"],
  ] as const) {
    git(repo, "config", key, value);
  }
  assertWorktreeUnchanged(worktree);
  git(repo, "config", "filter.x.clean", "cat");
  assert.throws(() => runGit(["status"], { cwd: worktree }), /git の設定が.*（filter\.x\.clean）/);
  assert.throws(() => runGit(["fetch"], { cwd: repo }), WorktreeChangedError);
  git(repo, "config", "--unset", "filter.x.clean");
  assertWorktreeUnchanged(worktree);
  // 有効な設定の値が変わったときも、名前だけを示す
  git(repo, "config", "user.email", "secret@example.invalid");
  assert.throws(
    () => runGit(["status"], { cwd: worktree }),
    (error: Error) => error.message.includes("user.email") && !error.message.includes("secret"),
  );
  git(repo, "config", "user.email", "a@example.invalid");
  mkdirSync(join(common, "info"), { recursive: true });
  writeFileSync(join(common, "info", "attributes"), "* -text\n");
  assert.throws(() => runGit(["status"], { cwd: worktree }), /info\/attributes/);
});

test("リポジトリの中のプログラムを指す設定は、ランナーの git では動かさない（#438）", () => {
  const { repo, worktree } = setup();
  writeFileSync(join(worktree, "tool.sh"), "#!/bin/sh\ntouch ran.txt\ncat\n", { mode: 0o755 });
  writeFileSync(join(worktree, ".gitattributes"), "*.txt filter=x\n");
  git(repo, "config", "filter.x.clean", "sh ./tool.sh");
  git(repo, "config", "filter.x.required", "true");
  guardWorktree(worktree);
  writeFileSync(join(worktree, "app", "a.txt"), "b\n");
  const added = runGit(["add", "-A"], { cwd: worktree });
  assert.equal(added.status, 0, added.stderr);
  assert.equal(existsSync(join(worktree, "ran.txt")), false);
  assert.equal(git(worktree, "show", ":app/a.txt"), "b");
});

test("取り出し・マージ・差分でも、worktree の中のプログラムを動かさない。外のプログラムは使う（#438）", () => {
  for (const place of ["worktree", "外"] as const) {
    const { repo, worktree } = setup();
    const inside = place === "worktree";
    const dirOf = inside ? worktree : join(repo, "..", "tools");
    mkdirSync(dirOf, { recursive: true });
    const mark = join(repo, "..", "ran.txt").replaceAll("\\", "/");
    const tool = join(dirOf, "tool.sh");
    // filter は標準入力をそのまま返し、マージの道具は %A をそのまま採る
    const text = `#!/bin/sh\necho "$1" >> '${mark}'\n[ "$1" = filter ] && cat\nexit 0\n`;
    const command = (kind: string) =>
      `sh ${inside ? "./tool.sh" : tool.replaceAll("\\", "/")} ${kind}`;
    writeFileSync(join(worktree, ".gitattributes"), "*.txt -text filter=x merge=x diff=x\n");
    if (inside) writeFileSync(tool, text, { mode: 0o755 });
    git(worktree, "add", "-A");
    git(worktree, "commit", "--quiet", "-m", "道具");
    if (!inside) writeFileSync(tool, text, { mode: 0o755 });
    for (const [key, value] of [
      ["filter.x.clean", command("filter")],
      ["filter.x.smudge", command("filter")],
      ["merge.x.driver", command("merge")],
      ["diff.x.textconv", command("textconv")],
      ["diff.x.command", command("command")],
      ["diff.external", command("external")],
    ] as const) {
      git(repo, "config", key, value);
    }
    guardWorktree(worktree);
    const must = (...args: string[]) => {
      const result = runGit(["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
        cwd: worktree,
      });
      assert.equal(result.status, 0, `${place}: git ${args.join(" ")}: ${result.stderr}`);
      return result.stdout;
    };
    const start = must("rev-parse", "HEAD").trim();
    const file = join(worktree, "app", "a.txt");
    writeFileSync(file, "ours\n");
    must("commit", "--quiet", "-am", "ours");
    must("checkout", "--quiet", "--detach", start);
    writeFileSync(file, "theirs\n");
    must("commit", "--quiet", "-am", "theirs");
    const theirs = must("rev-parse", "HEAD").trim();
    must("checkout", "--quiet", "work");
    assert.equal(readFileSync(file, "utf8"), "ours\n", place);
    must("status", "--porcelain");
    assert.match(must("diff", start, "HEAD"), /\+ours/, place);
    assert.match(must("log", "-p", "-1"), /\+ours/, place);
    assert.match(must("show", "HEAD"), /\+ours/, place);
    const merged = runGit(
      ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "merge", "--no-edit", theirs],
      { cwd: worktree },
    );
    // 中の道具は使わず、衝突として扱う（人に回る）
    assert.equal(merged.status === 0, !inside, `${place}: ${merged.stdout}${merged.stderr}`);
    const ran = existsSync(mark) ? readFileSync(mark, "utf8").trim().split("\n") : [];
    assert.deepEqual([...new Set(ran)].sort(), inside ? [] : ["filter", "merge"], place);
  }
});

test("設定に書いた hook と、条件付きで読む設定ファイルの中のプログラムも、同じに扱う（#438）", () => {
  const { repo, worktree } = setup();
  const extra = join(repo, "..", "extra.config");
  writeFileSync(join(worktree, "tool.sh"), "#!/bin/sh\ncat\n", { mode: 0o755 });
  writeFileSync(extra, '[filter "y"]\n\tclean = ./tool.sh\n');
  git(repo, "config", "includeIf.onbranch:work.path", extra.replaceAll("\\", "/"));
  git(repo, "config", "hook.lint.command", "node lint.js");
  // Git LFS の引数と同じ名前のファイルがあっても、LFS は使えるまま
  git(repo, "config", "filter.lfs.clean", "git-lfs clean -- %f");
  writeFileSync(join(worktree, "clean"), "x\n");
  // プログラムの名前と同じ名前のファイルがあっても、git は PATH から探す
  git(repo, "config", "filter.z.clean", "cat");
  writeFileSync(join(worktree, "cat"), "x\n");
  guardWorktree(worktree);
  const args = guardedArgs(["status"], worktree);
  assert.ok(args.includes("filter.y.clean="), args.join(" "));
  assert.ok(args.includes("hook.lint.enabled=false"), args.join(" "));
  assert.equal(
    args.some((arg) => /^filter\.(?:lfs|z)\./.test(arg)),
    false,
    args.join(" "),
  );
  writeFileSync(extra, '[filter "y"]\n\tclean = cat\n');
  assert.throws(() => runGit(["status"], { cwd: worktree }), /（filter\.y\.clean）/);
});

test("clone の hook と、履歴とオブジェクトの読み方を決めるファイルが変われば例外にし、元に戻れば続ける（#438）", () => {
  for (const name of [
    "hooks/pre-push",
    "hooks/lib/common.sh",
    "info/attributes",
    "info/grafts",
    "shallow",
    "objects/info/alternates",
  ]) {
    const { repo, common, worktree } = setup();
    guardWorktree(worktree);
    const path = join(common, name);
    mkdirSync(join(path, ".."), { recursive: true });
    const text = name === "shallow" ? `${git(repo, "rev-parse", "HEAD")}\n` : "# x\n";
    writeFileSync(path, text);
    assert.throws(
      () => runGit(["status"], { cwd: worktree }),
      (error: Error) =>
        error instanceof WorktreeChangedError && error.message.includes(`（${name}）`),
      name,
    );
    rmSync(path);
    assertWorktreeUnchanged(worktree);
  }
});

test("浅い clone で、fetch と履歴の取り足しでは止めない（#438）", () => {
  const { repo } = setup();
  for (const name of ["2", "3"]) git(repo, "commit", "--quiet", "--allow-empty", "-m", name);
  const clone = join(repo, "..", "shallow");
  const worktree = join(repo, "..", "shallow-wt");
  const url = `file://${process.platform === "win32" ? "/" : ""}${repo.replaceAll("\\", "/")}`;
  git(repo, "clone", "--quiet", "--depth", "1", url, clone);
  git(clone, "worktree", "add", "--quiet", "-b", "work", worktree);
  guardWorktree(worktree);
  git(repo, "commit", "--quiet", "--allow-empty", "-m", "4");
  // 自分の fetch で切れ目が変わる
  const fetched = runGit(["fetch", "--quiet", "--depth", "1", "origin"], { cwd: clone });
  assert.equal(fetched.status, 0, fetched.stderr);
  assertWorktreeUnchanged(worktree);
  git(clone, "fetch", "--quiet", "--unshallow");
  assert.equal(existsSync(join(clone, ".git", "shallow")), false);
  assertWorktreeUnchanged(worktree);
});

test("参照が増えても、利用者の操作で足したものなら止めない。作業役のコミットを含むものは止める（#438）", () => {
  const { repo, common, worktree } = setup();
  git(worktree, "checkout", "--quiet", "-b", "okloom/issue-1");
  guardWorktree(worktree);
  const base = git(repo, "rev-parse", "HEAD");
  const before = refsBefore(worktree);
  assert.ok(before);
  assertRefsExpected(before, worktree, base);
  // 利用者が自分のチェックアウトでコミットし、ブランチとタグを足した
  git(repo, "commit", "--quiet", "--allow-empty", "-m", "利用者");
  git(repo, "tag", "v1");
  for (const name of ["1", "2"]) {
    git(worktree, "commit", "--quiet", "--allow-empty", "-m", name);
  }
  git(repo, "update-ref", "refs/remotes/origin/okloom/issue-1", "refs/heads/okloom/issue-1");
  assertRefsExpected(before, worktree, base);
  git(repo, "tag", "taken", "refs/heads/okloom/issue-1~1");
  assert.throws(() => assertRefsExpected(before, worktree, base), /refs\/tags\/taken/);
  git(repo, "tag", "-d", "taken");
  git(repo, "replace", base, "main");
  assert.throws(() => assertRefsExpected(before, worktree, base), /オブジェクトの置き換え/);
  // 前からあるものは違いに数えない
  const later = refsBefore(worktree);
  assert.ok(later);
  assertRefsExpected(later, worktree, base);
  assert.equal(existsSync(common), true);
});

test("はじめから取り出していないファイル（sparse checkout）は、コミットとの違いに数えない（#438）", () => {
  const { repo, worktree } = setup();
  writeFileSync(join(repo, "root.txt"), "r\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "root");
  git(worktree, "merge", "--quiet", "--ff-only", "main");
  git(worktree, "sparse-checkout", "set", "--no-cone", "/root.txt");
  assert.equal(existsSync(join(worktree, "app", "a.txt")), false);
  guardWorktree(worktree);
  assert.deepEqual(worktreeContentStatus(worktree, "HEAD"), []);
  rmSync(join(worktree, "root.txt"));
  assert.deepEqual(worktreeContentStatus(worktree, "HEAD"), [" D root.txt"]);
});

test("LFS を使うコミットの push では、hook の代わりに本体を先に送り、送れなければ push しない（#438）", () => {
  const { repo, worktree } = setup();
  const remote = join(repo, "..", "remote.git");
  git(repo, "init", "--quiet", "--bare", remote);
  git(repo, "remote", "add", "origin", remote);
  git(repo, "config", "filter.lfs.clean", "cat");
  // 呼び出しと標準入力を控える、偽の git-lfs
  const bin = join(repo, "..", "bin");
  mkdirSync(bin);
  const log = join(bin, "log.txt").replaceAll("\\", "/");
  writeFileSync(
    join(bin, "git-lfs"),
    `#!/bin/sh\npwd >> '${log}.cwd'\necho "$@" >> '${log}'\ncat >> '${log}'\nexit "${"$"}{FAKE_LFS_EXIT:-0}"\n`,
    { mode: 0o755 },
  );
  const path = Object.entries(process.env).find(([name]) => name.toUpperCase() === "PATH");
  const env = { ...process.env, [path?.[0] ?? "PATH"]: `${bin}${delimiter}${path?.[1]}` };
  guardWorktree(worktree);
  const push = (extra: Record<string, string> = {}) =>
    runGit(["push", "origin", "HEAD:refs/heads/work"], {
      cwd: worktree,
      env: { ...env, ...extra },
    });
  // LFS を使わないコミットでは呼ばない
  assert.equal(push().status, 0);
  assert.equal(existsSync(log), false);
  writeFileSync(join(worktree, ".gitattributes"), "*.bin filter=lfs\n");
  git(worktree, "add", "-A");
  git(worktree, "commit", "--quiet", "-m", "lfs");
  const head = git(worktree, "rev-parse", "HEAD");
  assert.equal(push({ FAKE_LFS_EXIT: "3" }).status, 3);
  assert.notEqual(git(remote, "rev-parse", "refs/heads/work"), head);
  const pushed = push();
  assert.equal(pushed.status, 0, pushed.stderr);
  assert.equal(git(remote, "rev-parse", "refs/heads/work"), head);
  assert.match(
    readFileSync(log, "utf8"),
    new RegExp(`^pre-push origin .*remote\\.git\\nrefs/heads/work ${head} refs/heads/work 0+\\n`),
  );
  // 送り先の設定（.lfsconfig）を作業役の変更から読まないよう、利用者のチェックアウトで動かす
  assert.deepEqual(
    [...new Set(readFileSync(`${log}.cwd`, "utf8").trim().split("\n"))].map((line) =>
      line.endsWith("/repo"),
    ),
    [true],
  );
});
