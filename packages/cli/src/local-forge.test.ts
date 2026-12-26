import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  closeSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { ForgeError, LABEL_IN_PROGRESS, LABEL_NEEDS_HUMAN } from "./forge.ts";
import {
  isLocalPullRequestUrl,
  LOCAL_LOGIN,
  LocalForge,
  parseInboxContent,
  parseInboxFileName,
} from "./local-forge.ts";
import { passedText } from "./testing/passed-text.ts";
import { judgeIssue } from "./trust.ts";

const workDir = realpathSync.native(mkdtempSync(join(tmpdir(), "okloom-local-forge-")));
after(() => rmSync(workDir, { recursive: true, force: true }));

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function repoWithCommit(name: string): string {
  const repo = join(workDir, name);
  mkdirSync(repo, { recursive: true });
  git(["init", "--quiet", "--initial-branch=main"], repo);
  git(["config", "user.name", "okloom-test"], repo);
  git(["config", "user.email", "okloom-test@example.invalid"], repo);
  git(["config", "commit.gpgsign", "false"], repo);
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(["add", "-A"], repo);
  git(["commit", "--quiet", "-m", "init"], repo);
  return repo;
}

test("inbox のファイル名から番号を読む", () => {
  assert.deepEqual(parseInboxFileName("12-add-filter.md"), { number: 12, slug: "add-filter" });
  assert.deepEqual(parseInboxFileName("3.md"), { number: 3, slug: "" });
  assert.deepEqual(parseInboxFileName("7-フィルター.MD"), { number: 7, slug: "フィルター" });
  assert.equal(parseInboxFileName("memo.md"), null);
  assert.equal(parseInboxFileName("0-zero.md"), null);
  assert.equal(parseInboxFileName("1-a.txt"), null);
});

test("inbox のファイルの中身から題名と本文を読む", () => {
  assert.deepEqual(parseInboxContent("\uFEFF\r\n# 題名\r\n\r\n## ゴール\r\nなにか\r\n", "x"), {
    title: passedText("題名"),
    body: passedText("## ゴール\nなにか"),
  });
  assert.deepEqual(parseInboxContent("## ゴール\nなにか\n", "既定"), {
    title: passedText("既定"),
    body: passedText("## ゴール\nなにか"),
  });
});

test("手元の書き手は書き込み権限のある人として受け付ける", () => {
  const repo = repoWithCommit("trust");
  const forge = new LocalForge({ repoRoot: repo, projectDir: ".", issueLabels: ["okloom"] });
  mkdirSync(forge.inboxDir, { recursive: true });
  writeFileSync(join(forge.inboxDir, "1-a.md"), "# A\n\n## ゴール\nx\n");
  const content = forge.issueContent(1);
  assert.equal(content.author?.login, LOCAL_LOGIN);
  const decision = judgeIssue(content, new Map([[LOCAL_LOGIN, forge.permissionOf(LOCAL_LOGIN)]]));
  assert.equal(decision.accepted, true);
  assert.equal(forge.permissionOf("someone"), "none");
});

test("人に回した印は、inbox のファイルを書き換えると外れる。取り込み中の印は残る", () => {
  const repo = repoWithCommit("labels");
  const forge = new LocalForge({ repoRoot: repo, projectDir: "app", issueLabels: ["okloom"] });
  mkdirSync(forge.inboxDir, { recursive: true });
  const file = join(forge.inboxDir, "1-a.md");
  writeFileSync(file, "# A\n\n本文\n");
  assert.deepEqual(
    forge.listOpenIssues(["okloom"]).map((issue) => issue.number),
    [1],
  );
  assert.deepEqual(forge.listOpenIssues(["okloom:stop"]), []);
  forge.editLabels(1, { add: [LABEL_NEEDS_HUMAN, LABEL_IN_PROGRESS] });
  assert.deepEqual(forge.issueLabels(1), ["okloom", LABEL_NEEDS_HUMAN, LABEL_IN_PROGRESS]);
  writeFileSync(file, "# A\n\n書き換えた本文\n");
  assert.deepEqual(forge.issueLabels(1), ["okloom", LABEL_IN_PROGRESS]);
});

test("コメントは報告のファイルに追記し、Okloom のコメントとして読み返せる", () => {
  const repo = repoWithCommit("comments");
  const forge = new LocalForge({ repoRoot: repo, projectDir: ".", issueLabels: [] });
  forge.comment(4, passedText("1 つめ"));
  forge.comment(4, passedText("2 つめ"));
  const report = readFileSync(forge.reportFileOf(4), "utf8");
  assert.match(report, /^# Issue #4 の報告/);
  assert.ok(report.indexOf("1 つめ") < report.indexOf("2 つめ"));
  assert.deepEqual(
    forge.issueComments(4).comments.map((c) => [c.body, c.author?.login]),
    [
      ["1 つめ", LOCAL_LOGIN],
      ["2 つめ", LOCAL_LOGIN],
    ],
  );
});

test("報告は、開いて見ている間も書き足し、リンクなら先を変えずに、前の報告を失わない（#439）", () => {
  const repo = repoWithCommit("reports");
  const forge = new LocalForge({ repoRoot: repo, projectDir: ".", issueLabels: [] });
  forge.comment(1, passedText("1 つめ"));
  const file = forge.reportFileOf(1);
  const fd = openSync(file, "r");
  try {
    forge.comment(1, passedText("2 つめ"));
  } finally {
    closeSync(fd);
  }
  assert.match(readFileSync(file, "utf8"), /1 つめ[\s\S]*2 つめ/);
  // 別の名前でも見えるファイル：中身を引き継いで置き換える
  const other = join(workDir, "other.md");
  linkSync(file, other);
  forge.comment(1, passedText("3 つめ"));
  assert.match(readFileSync(file, "utf8"), /1 つめ[\s\S]*2 つめ[\s\S]*3 つめ/);
  assert.doesNotMatch(readFileSync(other, "utf8"), /3 つめ/);
  // リンク：先を変えずに、ふつうのファイルに替えたことを書く
  rmSync(file);
  const elsewhere = join(workDir, "elsewhere");
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, file, "junction");
  forge.comment(1, passedText("4 つめ"));
  assert.match(readFileSync(file, "utf8"), /このファイルはリンクだった[\s\S]*4 つめ/);
  assert.deepEqual(readdirSync(elsewhere), []);
  // 報告を書けなければ、状態も進めない
  rmSync(file);
  mkdirSync(file);
  assert.throws(() => forge.comment(1, passedText("5 つめ")));
  assert.equal(forge.issueComments(1).comments.length, 4);
});

test("報告の場所にふつうのファイルでないものがあれば、読まずに置き換える（#439）", {
  skip: process.platform === "win32",
}, () => {
  const repo = repoWithCommit("report-fifo");
  const forge = new LocalForge({ repoRoot: repo, projectDir: ".", issueLabels: [] });
  forge.comment(1, passedText("1 つめ"));
  const file = forge.reportFileOf(1);
  rmSync(file);
  assert.equal(spawnSync("mkfifo", [file]).status, 0);
  forge.comment(1, passedText("2 つめ"));
  assert.match(readFileSync(file, "utf8"), /2 つめ/);
});

test("手元の PR は、ブランチが残れば開いている・ベースに取り込めばマージ済み・消せば閉じた", () => {
  const repo = repoWithCommit("pulls");
  const forge = new LocalForge({ repoRoot: repo, projectDir: ".", issueLabels: [] });
  const branch = "okloom/issue-5-run";
  git(["checkout", "--quiet", "-b", branch], repo);
  writeFileSync(join(repo, "b.txt"), "b\n");
  git(["add", "-A"], repo);
  git(["commit", "--quiet", "-m", "b"], repo);
  git(["checkout", "--quiet", "main"], repo);
  const url = forge.createPullRequest({
    base: "main",
    head: branch,
    title: passedText("t"),
    body: passedText("本文"),
  });
  assert.ok(isLocalPullRequestUrl(url));
  assert.match(readFileSync(forge.reportFileOf(5), "utf8"), /git merge okloom\/issue-5-run/);
  assert.deepEqual(forge.listOpenPullRequestHeads(), [branch]);
  assert.equal(forge.viewPullRequest(url).state, "OPEN");
  assert.equal(forge.pullRequestTimeline(url).mergeCommit, null);
  const head = git(["rev-parse", branch], repo);
  git(["merge", "--quiet", "--ff-only", branch], repo);
  assert.equal(forge.viewPullRequest(url).state, "MERGED");
  const timeline = forge.pullRequestTimeline(url);
  assert.notEqual(timeline.mergedAt, null);
  // 取り込んだ head のコミットをマージのコミットとする（リバートを見分けるため）
  assert.equal(timeline.mergeCommit, head);
  // 取り込んだ時刻は、初めて読んだときのものを残す
  assert.equal(forge.pullRequestTimeline(url).mergedAt, timeline.mergedAt);
  assert.deepEqual(forge.listOpenPullRequestHeads(), []);
  assert.throws(
    () => forge.mergePullRequest(url, { headCommit: "x", body: passedText("") }),
    ForgeError,
  );
  assert.throws(
    () => forge.createIssue({ title: passedText("t"), body: passedText("b") }),
    ForgeError,
  );

  // 取り込まずにブランチを消せば閉じた
  git(["checkout", "--quiet", "-b", "okloom/issue-6-run"], repo);
  writeFileSync(join(repo, "c.txt"), "c\n");
  git(["add", "-A"], repo);
  git(["commit", "--quiet", "-m", "c"], repo);
  git(["checkout", "--quiet", "main"], repo);
  const closed = forge.createPullRequest({
    base: "main",
    head: "okloom/issue-6-run",
    title: passedText("t"),
    body: passedText("本文"),
  });
  git(["branch", "--quiet", "-D", "okloom/issue-6-run"], repo);
  assert.equal(forge.viewPullRequest(closed).state, "CLOSED");
  assert.equal(forge.pullRequestTimeline(closed).mergeCommit, null);
  assert.notEqual(forge.pullRequestTimeline(closed).closedAt, null);
});

test("ラベルの直し方：示したファイルの示した所を直すと、ラベルが変わる（#468）", () => {
  const repo = repoWithCommit("label-fix");
  const forge = new LocalForge({ repoRoot: repo, projectDir: ".", issueLabels: [] });
  mkdirSync(forge.inboxDir, { recursive: true });
  writeFileSync(join(forge.inboxDir, "1-a.md"), "# A\n");
  forge.editLabels(1, { add: [LABEL_IN_PROGRESS] });
  const fix = forge.labelFix(
    { issue: 1 },
    { add: [LABEL_NEEDS_HUMAN], remove: [LABEL_IN_PROGRESS] },
  );
  const shown = /^(.+) の issues の "(\d+)" の labels を直す（"(.+)" を足す、"(.+)" を消す）$/.exec(
    fix,
  );
  assert.ok(shown !== null, fix);
  const [, file = "", number = "", add, remove] = shown;
  assert.deepEqual([add, remove], [LABEL_NEEDS_HUMAN, LABEL_IN_PROGRESS]);
  const state = JSON.parse(readFileSync(file, "utf8"));
  state.issues[number].labels = [add];
  writeFileSync(file, JSON.stringify(state));
  assert.deepEqual(forge.issueLabels(1), [LABEL_NEEDS_HUMAN]);
});
