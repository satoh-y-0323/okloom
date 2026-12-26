import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { LINK_KINDS, linkTarget } from "./testing/outside-link.ts";
import { waitStopped } from "./testing/process-log.ts";
import { waitUntil } from "./testing/wait.ts";
import {
  assertCloneSettled,
  assertRefsExpected,
  assertWorktreeUnchanged,
  beginSetup,
  CLONE_CHANGED_FILE,
  captureConnection,
  endWatch,
  guardedArgs,
  guardLeftWorktree,
  guardWorktree,
  needsBaseSetup,
  pushWithConnection,
  releaseClone,
  runGit,
  WorktreeChangedError,
  watchWorker,
  withSetupTurn,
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

/** 控えて、作業役が動き始めたことにする */
function watch(worktree: string): string {
  const base = git(worktree, "rev-parse", "HEAD");
  guardWorktree(worktree);
  watchWorker(worktree, base);
  return base;
}

test("控えていない場所では、git の引数を変えない", () => {
  const { worktree } = setup();
  assert.deepEqual(guardedArgs(["status"], worktree), ["status"]);
});

test("ふつうに編集・コミット・ブランチの切り替えをしても、変わったとは見なさない", () => {
  const { worktree, gitDir } = setup();
  watch(worktree);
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
    watch(at.worktree);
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
    watch(at.worktree);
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
  watch(worktree);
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
    watch(worktree);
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
  watch(worktree);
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
  watch(worktree);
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
    watch(worktree);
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
  watch(worktree);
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
    "info/exclude",
    "info/grafts",
    "shallow",
    "objects/info/alternates",
  ]) {
    const { repo, common, worktree } = setup();
    watch(worktree);
    const path = join(common, name);
    mkdirSync(join(path, ".."), { recursive: true });
    const was = existsSync(path) ? readFileSync(path) : null;
    const text = name === "shallow" ? `${git(repo, "rev-parse", "HEAD")}\n` : "# x\n";
    writeFileSync(path, text);
    assert.throws(
      () => runGit(["status"], { cwd: worktree }),
      (error: Error) =>
        error instanceof WorktreeChangedError && error.message.includes(`（${name}）`),
      name,
    );
    if (was === null) rmSync(path);
    else writeFileSync(path, was);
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
  watch(worktree);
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
  const base = watch(worktree);
  assertRefsExpected(worktree);
  // 利用者が自分のチェックアウトでコミットし、ブランチとタグを足した
  git(repo, "commit", "--quiet", "--allow-empty", "-m", "利用者");
  git(repo, "tag", "v1");
  for (const name of ["1", "2"]) {
    git(worktree, "commit", "--quiet", "--allow-empty", "-m", name);
  }
  git(repo, "update-ref", "refs/remotes/origin/okloom/issue-1", "refs/heads/okloom/issue-1");
  assertRefsExpected(worktree);
  git(repo, "tag", "taken", "refs/heads/okloom/issue-1~1");
  assert.throws(() => assertRefsExpected(worktree), /refs\/tags\/taken/);
  git(repo, "tag", "-d", "taken");
  git(repo, "replace", base, "main");
  assert.throws(() => assertRefsExpected(worktree), /オブジェクトの置き換え/);
  // 前からあるものは違いに数えない
  watchWorker(worktree, base);
  assertRefsExpected(worktree);
  assert.equal(existsSync(common), true);
});

test("実行の間に進んだベースを作業役が取り込んでも、止めない（#438）", () => {
  const { repo, worktree } = setup();
  const remote = join(repo, "..", "remote.git");
  git(repo, "init", "--quiet", "--bare", remote);
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "--quiet", "origin", "main");
  git(worktree, "checkout", "--quiet", "-b", "okloom/issue-1");
  watch(worktree);
  git(worktree, "commit", "--quiet", "--allow-empty", "-m", "作業役");
  // ほかの人の変更が origin の main に入り、利用者も取り込んだ
  git(repo, "commit", "--quiet", "--allow-empty", "-m", "ほかの人");
  git(repo, "push", "--quiet", "origin", "main");
  git(worktree, "merge", "--quiet", "--no-edit", "origin/main");
  assertRefsExpected(worktree);
  // 利用者のブランチが、作業役のコミットまで進んだら止める
  git(repo, "merge", "--quiet", "--ff-only", "okloom/issue-1");
  assert.throws(() => assertRefsExpected(worktree), /refs\/heads\/main/);
});

test("作業役の前の setup が変えた設定は控え直し、起動した後の違いは止める（#438）", () => {
  const { repo, common, worktree, gitDir } = setup();
  guardWorktree(worktree);
  beginSetup(worktree);
  // hook を入れる道具・サブモジュール・Git LFS・worktree ごとの設定
  git(worktree, "config", "core.hooksPath", ".husky/_");
  git(worktree, "config", "submodule.lib.url", "https://git.example.test/lib.git");
  mkdirSync(join(common, "hooks"), { recursive: true });
  writeFileSync(join(common, "hooks", "pre-push"), "#!/bin/sh\n");
  git(worktree, "sparse-checkout", "set", "--no-cone", "/app/");
  assert.equal(runGit(["status"], { cwd: worktree }).status, 0);
  watchWorker(worktree, git(repo, "rev-parse", "HEAD"));
  assert.equal(runGit(["status"], { cwd: worktree }).status, 0);
  // 並べて進めるほかの Issue の setup が同じ値を書いても、止めない
  git(worktree, "config", "core.hooksPath", ".husky/_");
  assert.equal(runGit(["status"], { cwd: worktree }).status, 0);
  const config = readFileSync(join(gitDir, "config.worktree"), "utf8");
  writeFileSync(join(gitDir, "config.worktree"), `${config}[core]\n\tbare = false\n`);
  assert.throws(() => runGit(["status"], { cwd: worktree }), /config\.worktree/);
  writeFileSync(join(gitDir, "config.worktree"), config);
  writeFileSync(join(gitDir, "info", "sparse-checkout"), "/x/\n");
  assert.throws(() => runGit(["status"], { cwd: worktree }), /sparse-checkout/);
  writeFileSync(join(gitDir, "info", "sparse-checkout"), "/app/\n");
  // Issue の処理が終わっても、同じ実行の中では、変わった設定で git を動かさない
  endWatch(worktree);
  assertCloneSettled(repo);
  git(worktree, "config", "core.hooksPath", ".other");
  assert.throws(() => runGit(["status"], { cwd: worktree }), /core\.hookspath/i);
});

test("採点の事例の終わりには、設定が変わっていなければ控え直し、変わったか、ほかの作業役を見ている間は控えを残す（#446）", () => {
  const { repo, worktree } = setup();
  const other = join(repo, "..", "other");
  git(repo, "worktree", "add", "--quiet", "-b", "other", other);
  watch(worktree);
  watch(other);
  endWatch(worktree);
  releaseClone(repo);
  const status = () => runGit(["status"], { cwd: repo });
  git(repo, "config", "core.hooksPath", ".other");
  assert.throws(status, WorktreeChangedError);
  git(repo, "config", "--unset", "core.hooksPath");
  assertCloneSettled(repo);
  endWatch(other);
  releaseClone(repo);
  // 次の事例。前の事例と違う設定から控え直す
  git(repo, "config", "core.hooksPath", ".other");
  watch(worktree);
  assert.equal(status().status, 0);
  git(repo, "config", "alias.st", "status");
  endWatch(worktree);
  releaseClone(repo);
  assert.throws(status, /alias\.st/);
  assert.throws(() => assertCloneSettled(repo), /alias\.st/);
});

test("見つけた設定の違いは値を残さずに記録し、元に戻るか人が記録を消すまで、次の実行を始めない（#438）", () => {
  const { repo, common, worktree } = setup();
  git(repo, "config", "user.email", "first@example.invalid");
  watch(worktree);
  assertCloneSettled(repo);
  git(repo, "config", "user.email", "second@example.invalid");
  git(repo, "config", "url.https://name:value@git.example.test/.insteadOf", "x:");
  assert.throws(() => runGit(["status"], { cwd: worktree }), /clone-changed\.json/);
  const file = join(common, CLONE_CHANGED_FILE);
  assert.doesNotMatch(readFileSync(file, "utf8"), /first|second|name:value/);
  for (const place of [repo, join(repo, "app"), common]) {
    assert.throws(
      () => assertCloneSettled(place),
      (error: Error) => error instanceof WorktreeChangedError && /user\.email/.test(error.message),
    );
  }
  // 元に戻す
  git(repo, "config", "user.email", "first@example.invalid");
  assert.throws(() => assertCloneSettled(repo), /（url\.….insteadof）/);
  git(repo, "config", "--unset", "url.https://name:value@git.example.test/.insteadOf");
  assertCloneSettled(repo);
  assert.equal(existsSync(file), false);
  // 自分で変えたものと認める
  git(repo, "config", "user.email", "third@example.invalid");
  assert.throws(() => runGit(["status"], { cwd: worktree }), WorktreeChangedError);
  rmSync(file);
  assertCloneSettled(repo);
  // 読めない記録では始めない
  writeFileSync(file, "{");
  assert.throws(() => assertCloneSettled(repo), /読めない記録/);
});

test("worktree のパスを含む hook も、元の中身に戻せば、次の起動は止まらない（#446）", async () => {
  const { repo, common, worktree } = setup();
  const hook = join(common, "hooks", "pre-commit");
  const content = `#!/bin/sh\ncd "${worktree}" && ./x\n`;
  guardWorktree(worktree);
  await withSetupTurn(worktree, "base", async () => writeFileSync(hook, content));
  watchWorker(worktree, git(worktree, "rev-parse", "HEAD"));
  writeFileSync(hook, "#!/bin/sh\n./y\n");
  assert.throws(() => runGit(["status"], { cwd: worktree }), /hooks\/pre-commit/);
  // 次の起動は、この worktree の場所を知らない
  const guard = new URL("./worktree-guard.ts", import.meta.url).href;
  const next = () =>
    spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { assertCloneSettled } from ${JSON.stringify(guard)}; assertCloneSettled(${JSON.stringify(repo)});`,
      ],
      { encoding: "utf8" },
    );
  assert.match(next().stderr, /そのまま残っています（hooks\/pre-commit）/);
  writeFileSync(hook, content);
  const settled = next();
  assert.equal(settled.status, 0, settled.stderr);
  assert.equal(existsSync(join(common, CLONE_CHANGED_FILE)), false);
});

test("相対のパスの origin も、控えた接続で印を消せる（#446）", async () => {
  const { repo } = setup();
  const commit = git(repo, "rev-parse", "HEAD");
  const far = join(repo, "..", "far.git");
  git(repo, "init", "--quiet", "--bare", far);
  git(repo, "remote", "add", "origin", "../far.git");
  git(repo, "push", "--quiet", "origin", `${commit}:refs/okloom/x`);
  const connection = captureConnection(join(repo, "app"));
  assert.ok(connection);
  if (/^git version 2\.31\./.test(git(repo, "--version"))) return;
  assert.equal(
    await pushWithConnection(connection, ["origin", ":refs/okloom/x"], process.env, commit),
    true,
  );
  assert.equal(git(far, "for-each-ref", "refs/okloom/"), "");
});

test("実行の終わりにも設定の違いを確かめて記録する（#438）", () => {
  const { repo, common, worktree } = setup();
  watch(worktree);
  git(repo, "config", "core.hooksPath", "x");
  endWatch(worktree);
  assert.equal(existsSync(join(common, CLONE_CHANGED_FILE)), true);
});

test("include で読むファイルは、まだなくても控える（#438）", () => {
  const { repo, worktree } = setup();
  const extra = join(repo, "..", "later.config");
  git(repo, "config", "include.path", extra.replaceAll("\\", "/"));
  watch(worktree);
  writeFileSync(extra, "[user]\n\tname = x\n");
  assert.throws(() => runGit(["status"], { cwd: worktree }), /（user\.name）/);
});

test("変換の道具には、認証情報を渡さない。接続の要る git には渡す（#438）", () => {
  const { repo, worktree } = setup();
  const seen = join(repo, "..", "seen.txt").replaceAll("\\", "/");
  // 名前だけで動かす道具。中で worktree のファイルを読み込むことがある
  const alias = `!echo "$OKLOOM_STAGING_TOKEN$AWS_SECRET_ACCESS_KEY$NPM_TOKEN$OTHER" > '${seen}'`;
  git(repo, "config", "alias.probe", alias);
  git(
    repo,
    "config",
    "filter.x.clean",
    `echo "$OKLOOM_STAGING_TOKEN$AWS_SECRET_ACCESS_KEY$OTHER" > '${seen}'; cat`,
  );
  git(repo, "config", "filter.x.smudge", "cat");
  writeFileSync(join(worktree, ".gitattributes"), "*.txt filter=x\n");
  guardWorktree(worktree);
  writeFileSync(join(worktree, "app", "a.txt"), "b\n");
  const env = {
    ...process.env,
    OKLOOM_STAGING_TOKEN: "staging",
    AWS_SECRET_ACCESS_KEY: "cloud",
    NPM_TOKEN: "",
    OTHER: "other",
  };
  assert.equal(runGit(["add", "-A"], { cwd: worktree, env }).status, 0);
  assert.equal(readFileSync(seen, "utf8").trim(), "other");
  // 接続の道具
  git(repo, "config", "core.sshCommand", `echo "$AWS_SECRET_ACCESS_KEY$OTHER" > '${seen}'; false`);
  runGit(["ls-remote", "ssh://git.example.test/x"], { cwd: worktree, env });
  assert.equal(readFileSync(seen, "utf8").trim(), "cloudother");
});

/** 届いたリクエストの行と Authorization のヘッダーを log に書き、いつも 401 を返すサーバー */
const AUTH_SERVER = `
const [port, log] = process.argv.slice(1);
const fs = require("node:fs");
require("node:http")
  .createServer((request, response) => {
    fs.appendFileSync(log, request.url + " " + (request.headers.authorization ?? "なし") + "\\n");
    response.writeHead(401, { "www-authenticate": "Basic realm=x" }).end();
  })
  .listen(0, "127.0.0.1", function () {
    fs.writeFileSync(port + ".tmp", String(this.address().port));
    fs.renameSync(port + ".tmp", port);
  });
`;

test("環境変数で渡された git の認証情報も、変換の道具には渡さず、ランナーの fetch と push では働く（#447）", async (t) => {
  const { repo, worktree } = setup();
  const seen = join(repo, "..", "seen-config.txt").replaceAll("\\", "/");
  git(
    repo,
    "config",
    "filter.x.clean",
    `git config --get-regexp '(extraheader|^okloom[.])' > '${seen}'; cat`,
  );
  git(repo, "config", "filter.x.smudge", "cat");
  writeFileSync(join(worktree, ".gitattributes"), "*.txt filter=x\n");
  const [portFile, log] = [join(repo, "..", "port"), join(repo, "..", "requests.txt")];
  const server = spawn(process.execPath, ["-e", AUTH_SERVER, portFile, log], { stdio: "ignore" });
  t.after(() => server.kill());
  await waitUntil("サーバーが待ち受けるの", () => existsSync(portFile));
  const url = `http://127.0.0.1:${readFileSync(portFile, "utf8")}/`;
  guardWorktree(worktree);
  writeFileSync(join(worktree, "app", "a.txt"), "b\n");
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_0: `http.${url}.extraheader`,
    GIT_CONFIG_VALUE_0: "Authorization: Bearer sample",
    GIT_CONFIG_KEY_1: "okloom.probe",
    GIT_CONFIG_VALUE_1: "1",
    GIT_CONFIG_KEY_2: "credential.helper",
    GIT_CONFIG_VALUE_2: "",
  };
  assert.equal(runGit(["add", "-A"], { cwd: worktree, env }).status, 0);
  assert.equal(readFileSync(seen, "utf8").trim(), "okloom.probe 1");
  for (const command of ["fetch", "push"]) {
    writeFileSync(log, "");
    const result = runGit([command, `${url}x.git`, "HEAD:refs/heads/x"], { cwd: worktree, env });
    assert.match(readFileSync(log, "utf8"), /^\S+ Bearer sample\n/, result.stderr);
  }
  // パスワードを答えるプログラムも、ランナーの接続では、利用者が渡したものをそのまま使う
  const ask = join(repo, "..", "ask.sh");
  writeFileSync(ask, "#!/bin/sh\necho sample\n", { mode: 0o755 });
  const { GIT_TERMINAL_PROMPT: _, ...asking } = env;
  for (const command of ["fetch", "push"]) {
    writeFileSync(log, "");
    const result = runGit([command, `${url}x.git`, "HEAD:refs/heads/x"], {
      cwd: worktree,
      env: {
        ...asking,
        GIT_ASKPASS: ask,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "credential.helper",
        GIT_CONFIG_VALUE_0: "",
      },
    });
    const basic = Buffer.from("sample:sample").toString("base64");
    assert.ok(readFileSync(log, "utf8").includes(` Basic ${basic}\n`), result.stderr);
  }
});

test("リポジトリの中の接続のプログラムは断り、鍵などのファイルは断らない（#438）", () => {
  const { repo, common, worktree } = setup();
  writeFileSync(join(repo, "connect.sh"), "exit 1\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "道具");
  git(repo, "remote", "add", "origin", join(repo, "..", "none.git"));
  writeFileSync(join(common, "deploy_key"), "x\n");
  writeFileSync(join(repo, "store"), "x\n");
  writeFileSync(join(repo, "saved"), "x\n");
  const slash = (path: string) => path.replaceAll("\\", "/");
  guardWorktree(worktree);
  const refused = (key: string, value: string): boolean => {
    git(repo, "config", key, value);
    try {
      guardedArgs(["push", "origin", "x"], repo);
      return false;
    } catch (error) {
      assert.ok(error instanceof WorktreeChangedError, String(error));
      return true;
    } finally {
      git(repo, "config", "--unset", key);
    }
  };
  assert.equal(refused("credential.helper", "store"), false);
  assert.equal(refused("credential.helper", "store --file saved"), false);
  assert.equal(refused("core.sshCommand", `ssh -i ${slash(join(common, "deploy_key"))}`), false);
  assert.equal(refused("core.sshCommand", "sh ./connect.sh"), true);
  assert.equal(refused("core.sshCommand", `sh -e ${slash(join(repo, "connect.sh"))}`), true);
  assert.equal(refused("core.sshCommand", "tools/ssh"), true);
});

test("リポジトリの中のプログラムは、設定のパスの書き方が違っても見分ける（#438）", () => {
  const { repo, worktree } = setup();
  mkdirSync(join(repo, "my tools"));
  writeFileSync(join(repo, "connect.sh"), "exit 1\n");
  writeFileSync(join(repo, "my tools", "connect.sh"), "exit 1\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "道具");
  const slash = (path: string) => path.replaceAll("\\", "/");
  const alias = join(repo, "..", "alias");
  symlinkSync(repo, alias, process.platform === "win32" ? "junction" : "dir");
  const real = realpathSync.native(repo);
  const spellings = [
    `sh -e ${slash(join(real, "connect.sh"))}`,
    `sh -e ${slash(join(alias, "connect.sh"))}`,
    `sh -e "${slash(join(real, "my tools", "connect.sh"))}"`,
    `sh -e '${slash(join(alias, "my tools", "connect.sh"))}'`,
    `sh -e ${slash(join(alias, "my tools", "connect.sh")).replaceAll(" ", "\\ ")}`,
  ];
  if (process.platform === "win32") {
    const upper = slash(join(real, "connect.sh")).toUpperCase();
    spellings.push(`sh -e ${upper}`, `sh -e ${upper.replace(/^([A-Z]):/, "/$1")}`);
    // 短い名前（8.3 形式）を作らない設定の場所では、長い名前のまま
    const short = spawnSync("cmd.exe", ["/d", "/c", `for %I in ("${real}") do @echo %~sI`], {
      encoding: "utf8",
      windowsVerbatimArguments: true,
    }).stdout.trim();
    spellings.push(`sh -e ${slash(short)}/connect.sh`);
  }
  guardWorktree(worktree);
  for (const spelling of spellings) {
    git(repo, "config", "core.sshCommand", spelling);
    assert.throws(() => guardedArgs(["push", "origin", "x"], repo), WorktreeChangedError, spelling);
    git(repo, "config", "--unset", "core.sshCommand");
    for (const [key, off] of [
      ["filter.tool.smudge", "filter.tool.smudge="],
      ["merge.tool.driver", "merge.tool.driver=false"],
      ["gpg.ssh.defaultKeyCommand", "commit.gpgSign=false"],
    ] as const) {
      git(repo, "config", key, spelling);
      assert.ok(guardedArgs(["status"], repo).includes(off), `${key} ${spelling}`);
      git(repo, "config", "--unset", key);
    }
  }
  // リポジトリの外の道具は、そのまま使う
  const outside = join(repo, "..", "outside tool.sh");
  writeFileSync(outside, "exit 0\n");
  git(repo, "config", "core.sshCommand", `sh -e "${slash(outside)}"`);
  assert.ok(guardedArgs(["push", "origin", "x"], repo).includes("push"));
});

test("はじめから取り出していないファイル（sparse checkout）は、コミットとの違いに数えない（#438）", () => {
  const { repo, worktree } = setup();
  writeFileSync(join(repo, "root.txt"), "r\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "root");
  git(worktree, "merge", "--quiet", "--ff-only", "main");
  git(worktree, "sparse-checkout", "set", "--no-cone", "/root.txt");
  assert.equal(existsSync(join(worktree, "app", "a.txt")), false);
  watch(worktree);
  assert.deepEqual(worktreeContentStatus(worktree, "HEAD"), []);
  rmSync(join(worktree, "root.txt"));
  assert.deepEqual(worktreeContentStatus(worktree, "HEAD"), [" D root.txt"]);
  git(worktree, "checkout", "--", "root.txt");
  // 範囲の外の新しいファイルがベースから来ても、違いに数えない
  writeFileSync(join(repo, "app", "new.txt"), "n\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "new");
  git(worktree, "merge", "--quiet", "--ff-only", "main");
  assert.equal(existsSync(join(worktree, "app", "new.txt")), false);
  assert.deepEqual(worktreeContentStatus(worktree, "HEAD"), []);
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
  // git は、同梱の git-lfs のある場所を PATH より先に見ることがある。GIT_EXEC_PATH の場所は、それよりも先に見る
  const env = { ...process.env, GIT_EXEC_PATH: bin };
  watch(worktree);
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

test("作業役が動いている間の setup は、ベースのコードなら控え直し、候補のコードならベースが書いた hook だけを認める（#438）", async () => {
  const { repo, common, worktree } = setup();
  const other = join(repo, "..", "other");
  watch(worktree);
  git(repo, "worktree", "add", "--quiet", "-b", "other", other);
  guardWorktree(other);
  const hook = (text: string) => writeFileSync(join(common, "hooks", "pre-commit"), text);
  mkdirSync(join(common, "hooks"), { recursive: true });
  const base = (at: string, text: string) => withSetupTurn(at, "base", async () => hook(text));
  await base(worktree, "A");
  await base(other, "B");
  runGit(["status"], { cwd: worktree });
  runGit(["status"], { cwd: other });
  // ベースの setup の途中の hook では、ほかの Issue の git を止めない
  await withSetupTurn(other, "base", async () => {
    hook("途中");
    runGit(["status"], { cwd: worktree });
    hook("B");
  });
  await withSetupTurn(worktree, "candidate", async () => hook("A"));
  runGit(["status"], { cwd: worktree });
  await withSetupTurn(worktree, "candidate", async () => hook("C"));
  assert.throws(() => runGit(["status"], { cwd: worktree }), WorktreeChangedError);
  // 違いが残っている間は、次の setup も始めない
  await assert.rejects(base(other, "B"), WorktreeChangedError);
  hook("A");
  await withSetupTurn(worktree, "candidate", async () => {
    git(repo, "config", "core.hooksPath", "x");
  });
  assert.throws(() => runGit(["status"], { cwd: worktree }), WorktreeChangedError);
});

test("ベースの setup が clone の設定か hook を書くかを、同じ中身の書き直しでも見分ける（#446）", async () => {
  const { repo, common, worktree } = setup();
  const hook = () => writeFileSync(join(common, "hooks", "pre-commit"), "A");
  mkdirSync(join(common, "hooks"), { recursive: true });
  // 前の実行が入れた hook と設定が、もうある
  hook();
  git(repo, "config", "tool.version", "1");
  guardWorktree(worktree);
  await withSetupTurn(worktree, "base", async () => {
    writeFileSync(join(worktree, "built.txt"), "x");
  });
  assert.equal(needsBaseSetup(worktree), false);
  await withSetupTurn(worktree, "base", async () => hook());
  assert.equal(needsBaseSetup(worktree), true);

  const second = setup();
  git(second.repo, "config", "tool.version", "1");
  guardWorktree(second.worktree);
  await withSetupTurn(second.worktree, "base", async () => {
    git(second.repo, "config", "tool.version", "1");
  });
  assert.equal(needsBaseSetup(second.worktree), true);
});

test("hook の中のパスは、Okloom の作った worktree のパスと完全に合うものだけを、同じと見なす（#446）", async () => {
  const { repo, common, worktree } = setup();
  const other = join(repo, "..", "other");
  git(repo, "worktree", "add", "--quiet", "-b", "other", other);
  guardWorktree(other);
  watch(worktree);
  mkdirSync(join(common, "hooks"), { recursive: true });
  const hook = (at: string) =>
    writeFileSync(join(common, "hooks", "pre-commit"), `#!/bin/sh\ncd "${at}" && ./x\n`);
  await withSetupTurn(worktree, "base", async () => hook(worktree));
  hook(other);
  runGit(["status"], { cwd: worktree });
  for (const at of [`${other}2`, `/mnt${other}`, join(other, "..", "somewhere")]) {
    hook(at);
    assert.throws(() => runGit(["status"], { cwd: worktree }), WorktreeChangedError, at);
  }
  hook(worktree);
  runGit(["status"], { cwd: worktree });
});

test("控えた接続での push は、入力を求めず、返事のない接続では上限で、起動したものごと止まる（#446）", async () => {
  const { repo } = setup();
  const commit = git(repo, "rev-parse", "HEAD");
  // 返事をせず、git が止まっても自分では終わらない ssh（120 秒は、テストが途中で落ちたときに残さないため）
  const seen = join(repo, "..", "ssh.json");
  const hang = join(repo, "..", "hang.cjs");
  writeFileSync(
    hang,
    `require("node:fs").writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ pid: process.pid, args: process.argv.slice(2), prompt: process.env.GIT_TERMINAL_PROMPT, askpass: process.env.SSH_ASKPASS_REQUIRE }));
setTimeout(() => {}, 120_000);`,
  );
  const slash = (path: string) => path.replaceAll("\\", "/");
  git(repo, "config", "core.sshCommand", `"${slash(process.execPath)}" "${slash(hang)}"`);
  git(repo, "config", "ssh.variant", "simple");
  git(repo, "remote", "add", "far", "ssh://example.invalid/x.git");
  git(repo, "config", "remote.origin.url", "ssh://example.invalid/x.git");
  const connection = captureConnection(repo);
  assert.ok(connection);
  // 後から変えた値は使わない
  git(repo, "config", "core.sshCommand", "false");
  const target = ["origin", `${commit}:refs/okloom/x`];
  // Windows では、本体を起動するだけの git（cmd\\git.exe）が PATH の先にある形でも確かめる
  const found = spawnSync("git", ["--exec-path"], { encoding: "utf8" }).stdout.trim();
  const entry = join(found, "..", "..", "..", "cmd");
  const env = { ...process.env };
  if (process.platform === "win32" && existsSync(join(entry, "git.exe"))) {
    const name = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
    env[name] = `${entry};${env[name]}`;
  }
  assert.equal(await pushWithConnection(connection, target, env, commit, 5_000), false);
  // git 2.31 では、控えた接続での push をしない（決定の表）
  if (/^git version 2\.31\./.test(git(repo, "--version"))) return;
  const { pid, args, prompt, askpass } = JSON.parse(readFileSync(seen, "utf8"));
  assert.equal(args[0], "example.invalid");
  assert.deepEqual([prompt, askpass], ["0", "never"]);
  await waitStopped("控えた接続の ssh", [{ pid, expected: { marker: "hang.cjs" } }]);
});

test("作業役が一度でも動いた後のベースの setup では、hook のほかの設定を控え直さない（#438・#446）", async () => {
  const twoOf = () => {
    const at = setup();
    const other = join(at.repo, "..", "other");
    git(at.repo, "worktree", "add", "--quiet", "-b", "other", other);
    guardWorktree(at.worktree);
    guardWorktree(other);
    return { ...at, other };
  };
  const changes: Record<string, (repo: string, common: string) => void> = {
    接続の道具: (repo) => git(repo, "config", "core.sshCommand", "sh x.sh"),
    "hook の置き場所": (repo) => git(repo, "config", "core.hooksPath", "tools"),
    属性: (_, common) => writeFileSync(join(common, "info", "attributes"), "* -diff\n"),
  };
  for (const [name, change] of Object.entries(changes)) {
    // 作業役が、setup の前から動いているとき・setup の間に動き始めたとき・setup の前に終わっているとき
    for (const when of ["前から", "間に", "終わった"]) {
      const { repo, common, worktree, other } = twoOf();
      mkdirSync(join(common, "info"), { recursive: true });
      const early = when !== "間に";
      if (early) watchWorker(worktree, git(repo, "rev-parse", "HEAD"));
      if (when === "終わった") endWatch(worktree);
      await assert.rejects(
        withSetupTurn(other, "base", async () => {
          if (!early) watchWorker(worktree, git(repo, "rev-parse", "HEAD"));
          change(repo, common);
        }),
        WorktreeChangedError,
        `${name}：${when}`,
      );
      assert.throws(() => runGit(["push", "origin", "x"], { cwd: worktree }), WorktreeChangedError);
      endWatch(when === "終わった" ? other : worktree);
      assert.throws(() => assertCloneSettled(repo), WorktreeChangedError, name);
    }
  }
  // 1 つ目の setup が書いたものを同じ値で書き直すのと、hook の置き場所に自分の worktree を書くのでは止まらない
  const { repo, common, worktree, other } = twoOf();
  const tools = (at: string) => {
    git(repo, "config", "core.hooksPath", join(at, ".hooks"));
    git(repo, "config", "filter.lfs.clean", "git-lfs clean -- %f");
    git(repo, "config", "submodule.lib.url", "https://example.invalid/lib.git");
    writeFileSync(join(common, "info", "attributes"), "*.bin filter=lfs\n");
  };
  mkdirSync(join(common, "info"), { recursive: true });
  await withSetupTurn(worktree, "base", async () => tools(worktree));
  watchWorker(worktree, git(repo, "rev-parse", "HEAD"));
  await withSetupTurn(other, "base", async () => tools(other));
  watchWorker(other, git(repo, "rev-parse", "HEAD"));
  await withSetupTurn(worktree, "candidate", async () => tools(worktree));
  for (const at of [worktree, other]) {
    assert.equal(runGit(["status"], { cwd: at }).status, 0);
    endWatch(at);
  }
  assertCloneSettled(repo);
});

test("ほかの作業役が動いている間に setup が書いた hook の置き場所は、実体が自分の worktree の中のときだけ認める（#438）", async () => {
  // リンクを通った書き方。置き場所は、まだ作られていないことがある
  const places: Record<string, { inside: boolean; place: (at: string, root: string) => string }> = {
    まだない置き場所: { inside: true, place: (at) => join(at, ".hooks") },
    リンクを通った書き方: {
      inside: true,
      place: (_, root) => {
        symlinkSync(root, join(root, "via"), "junction");
        return join(root, "via", "other", ".hooks", "_");
      },
    },
    外を指すリンク: {
      inside: false,
      place: (at, root) => {
        mkdirSync(join(root, "outside"));
        symlinkSync(join(root, "outside"), join(at, ".hooks"), "junction");
        return join(at, ".hooks");
      },
    },
    上に戻る書き方: { inside: false, place: (at) => `${at}/none/../../outside` },
  };
  for (const [name, { inside, place }] of Object.entries(places)) {
    const { repo, worktree } = setup();
    const root = join(repo, "..");
    const other = join(root, "other");
    git(repo, "worktree", "add", "--quiet", "-b", "other", other);
    guardWorktree(worktree);
    guardWorktree(other);
    watchWorker(worktree, git(repo, "rev-parse", "HEAD"));
    const turn = withSetupTurn(other, "base", async () => {
      git(repo, "config", "core.hooksPath", place(other, root));
    });
    if (inside) await assert.doesNotReject(turn, name);
    else await assert.rejects(turn, WorktreeChangedError, name);
    endWatch(worktree);
  }
});

test("同じ clone の setup は、1 つずつ動かす（#438）", async () => {
  const { repo, worktree } = setup();
  const other = join(repo, "..", "other");
  git(repo, "worktree", "add", "--quiet", "-b", "other", other);
  guardWorktree(worktree);
  guardWorktree(other);
  const steps: string[] = [];
  let release = (): void => {};
  const held = new Promise<void>((done) => {
    release = done;
  });
  const first = withSetupTurn(worktree, "base", async () => {
    steps.push("1 始め");
    await held;
    steps.push("1 終わり");
    throw new Error("落ちた");
  });
  const second = withSetupTurn(other, "candidate", async () => steps.push("2"));
  await new Promise((done) => setImmediate(done));
  release();
  await assert.rejects(first, /落ちた/);
  await second;
  assert.deepEqual(steps, ["1 始め", "1 終わり", "2"]);
});

test("作業役が違いの記録を先に置いても、消しても、壊しても、違いが残っていれば次の実行を始めない（#438）", () => {
  const forged = (value: string): string => {
    const hash = (text: unknown) =>
      createHash("sha256")
        .update(`s\0${JSON.stringify(text)}`)
        .digest("hex");
    const item = { name: "x", key: hash("core.editor"), before: hash([value]) };
    return JSON.stringify({ at: "x", salt: "s", settings: [item] });
  };
  const cases: Record<string, (file: string) => void> = {
    先に置く: (file) => writeFileSync(file, forged("changed")),
    壊す: (file) => writeFileSync(file, "{"),
    空にする: (file) => writeFileSync(file, ""),
    ディレクトリ: (file) => mkdirSync(file),
    リンク: (file) => symlinkSync(join(file, "..", "none"), file, "junction"),
  };
  for (const [name, before] of Object.entries(cases)) {
    const { repo, common, worktree } = setup();
    watch(worktree);
    const file = join(common, CLONE_CHANGED_FILE);
    mkdirSync(join(common, "okloom"), { recursive: true });
    before(file);
    git(repo, "config", "core.editor", "changed");
    assert.throws(() => runGit(["status"], { cwd: worktree }), WorktreeChangedError, name);
    endWatch(worktree);
    assert.throws(() => assertCloneSettled(repo), WorktreeChangedError, name);
  }
  // 見つけた後に消しても、実行の終わりに残し直す
  const { repo, common, worktree } = setup();
  watch(worktree);
  git(repo, "config", "core.editor", "changed");
  assert.throws(() => runGit(["status"], { cwd: worktree }), WorktreeChangedError);
  rmSync(join(common, CLONE_CHANGED_FILE));
  endWatch(worktree);
  assert.throws(() => assertCloneSettled(repo), WorktreeChangedError);
  // 置き場所がファイルに替わっていても、記録がないとは見なさない
  rmSync(join(common, "okloom"), { recursive: true });
  writeFileSync(join(common, "okloom"), "");
  assert.throws(() => assertCloneSettled(repo), WorktreeChangedError);
});

test("中身を省いた clone では、足りない中身を利用者の環境で取ってから、認証情報なしで取り出す（#438）", () => {
  const { repo } = setup();
  git(repo, "config", "uploadpack.allowFilter", "true");
  git(repo, "config", "uploadpack.allowAnySHA1InWant", "true");
  const slash = (path: string) => path.replaceAll("\\", "/");
  const up = slash(join(repo, "..", "up.sh"));
  writeFileSync(
    up,
    `#!/bin/sh\n[ -n "$GH_TOKEN" ] || { echo "auth required" >&2; exit 1; }\nexec git-upload-pack "$@"\n`,
  );
  const before = process.env.GH_TOKEN;
  process.env.GH_TOKEN = "dummy";
  try {
    for (const filter of ["blob:none", "tree:0"]) {
      const content = readFileSync(join(repo, "app", "a.txt"), "utf8").trim();
      const clone = join(repo, "..", `clone-${filter.replace(":", "-")}`);
      const url = pathToFileURL(repo).href;
      git(
        repo,
        "clone",
        "--quiet",
        "--no-checkout",
        `--filter=${filter}`,
        "-u",
        `sh ${up}`,
        url,
        clone,
      );
      git(clone, "config", "remote.origin.uploadpack", `sh ${up}`);
      const tree = `${clone}-wt`;
      const added = runGit(["worktree", "add", "--quiet", "-b", "okloom/x", tree, "origin/main"], {
        cwd: clone,
      });
      assert.equal(added.status, 0, `${filter}: ${added.stderr}`);
      assert.equal(readFileSync(join(tree, "app", "a.txt"), "utf8").trim(), content);
      // 取れなければ、理由の分かる失敗にする
      delete process.env.GH_TOKEN;
      writeFileSync(join(repo, "app", "a.txt"), `${filter}\n`);
      git(repo, "commit", "--quiet", "-am", filter);
      process.env.GH_TOKEN = "dummy";
      git(clone, "fetch", "--quiet", "origin");
      delete process.env.GH_TOKEN;
      const failed = runGit(["checkout", "--quiet", "--detach", "origin/main"], { cwd: clone });
      assert.notEqual(failed.status, 0, filter);
      assert.match(failed.stderr, /auth required/, filter);
      process.env.GH_TOKEN = "dummy";
    }
  } finally {
    if (before === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = before;
  }
});
