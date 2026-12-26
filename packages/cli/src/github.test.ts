import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GitHub, GitHubError, isNotLaunchable, isReadOnlyGhCall } from "./github.ts";
import { passedText } from "./testing/passed-text.ts";

function errorWith(code: string): Error {
  return Object.assign(new Error(`spawnSync gh ${code}`), { code });
}

test("見つからない・起動できない失敗は、ENOENT のほか EACCES（Linux で PATH に入れない場所があるとき）なども含める", () => {
  for (const code of ["ENOENT", "EACCES", "EPERM", "ENOTDIR"]) {
    assert.equal(isNotLaunchable(errorWith(code)), true, code);
  }
  for (const code of ["ETIMEDOUT", "ENOBUFS"]) {
    assert.equal(isNotLaunchable(errorWith(code)), false, code);
  }
  assert.equal(isNotLaunchable(new Error("no code")), false);
});

test("読むだけの gh は、gh repo view と、メソッドも本文の欄も渡さない gh api のパスだけ（M6 #205）", () => {
  const allowed = [
    ["repo", "view", "--json", "nameWithOwner"],
    ["api", "repos/o/r/security-advisories/GHSA-2222-3333-4444"],
    ["api", "repos/o/r/collaborators/someone/permission"],
  ];
  const refused = [
    ["api", "graphql", "-f", "query=query { viewer { login } }"],
    ["api", "repos/o/r/security-advisories/GHSA-2222-3333-4444", "-X", "PATCH"],
    ["api", "repos/o/r/security-advisories/GHSA-2222-3333-4444", "--method=PATCH"],
    ["api", "repos/o/r/security-advisories/GHSA-2222-3333-4444/forks", "--method", "POST"],
    ["api", "repos/o/r/issues", "-f", "title=x"],
    ["api", "repos/o/r/issues", "--raw-field=title=x"],
    ["api", "repos/o/r/issues", "--input", "body.json"],
    ["api", "--method", "POST", "repos/o/r/issues"],
    ["api", "repos/o/r/issues", "-XPOST"],
    ["api", "repos/o/r/issues", "-ftitle=x"],
    ["api", "repos/o/r/issues", "-Fbody=@secret.md"],
    ["issue", "comment", "1", "--body-file", "-"],
    ["issue", "create", "--title", "x"],
    ["pr", "create", "--title", "x"],
    ["label", "create", "x"],
    [],
  ];
  for (const args of allowed) assert.equal(isReadOnlyGhCall(args), true, args.join(" "));
  for (const args of refused) assert.equal(isReadOnlyGhCall(args), false, args.join(" "));
});

test("readOnly の GitHub は、書き換えうる gh を起動せずに止める", () => {
  const github = new GitHub({
    cwd: process.cwd(),
    repo: "o/r",
    readOnly: true,
    env: { ...process.env, OKLOOM_GH: "this-command-does-not-exist-okloom" },
  });
  assert.throws(
    () => github.comment(1, passedText("secret")),
    (error: unknown) => error instanceof GitHubError && error.message.includes("書き換えうる gh"),
  );
});

test("PR の操作は、PR の数だけ gh を起動せずに 1 つの問い合わせでまとめて読み、消えた PR が混ざっても、ほかの PR は同じ問い合わせの答えから読む（#228）", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "okloom-github-activity-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = join(dir, "state.json");
  const url = (n: number) => `https://github.com/example/repo/pull/${n}`;
  const pr = (n: number) => ({
    number: n,
    base: "main",
    head: `b${n}`,
    title: "t",
    body: "",
    headCommit: "0",
    url: url(n),
    activity: [
      { kind: "LabeledEvent", actor: "alice", at: "2026-12-14T00:00:00Z", label: `l${n}` },
    ],
  });
  writeFileSync(state, JSON.stringify({ pullRequests: [1, 2, 3].map(pr) }));
  const github = new GitHub({
    cwd: dir,
    env: {
      ...process.env,
      OKLOOM_GH: join(import.meta.dirname, "testing", "fake-gh.ts"),
      OKLOOM_FAKE_GH_STATE: state,
    },
  });
  const calls = () =>
    readFileSync(`${state}.calls.jsonl`, "utf8")
      .split("\n")
      .filter((l) => l !== "").length;

  const read = github.pullRequestActivities([url(1), url(2), url(3), "not a url"]);
  assert.equal(calls(), 1);
  for (const n of [1, 2, 3]) {
    const activity = read.get(url(n));
    assert.ok(Array.isArray(activity), `PR ${n}`);
    assert.deepEqual(
      activity.map((a) => [a.kind, a.actor?.login, a.label]),
      [["LabeledEvent", "alice", `l${n}`]],
    );
  }
  assert.ok(read.get("not a url") instanceof GitHubError);

  // 消えた PR（9）が混ざっても、同じ 1 回の問い合わせでほかの PR を読み、9 だけを読めないとする
  const again = github.pullRequestActivities([url(1), url(9)]);
  assert.equal(calls(), 2);
  assert.ok(Array.isArray(again.get(url(1))));
  const missing = again.get(url(9));
  assert.ok(missing instanceof GitHubError);
  assert.match(missing.message, /Could not resolve to a PullRequest with the number of 9/);
});

test("Issue の中身と一緒に、いまのラベルを 1 回で読む（#467）", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "okloom-github-labels-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = join(dir, "state.json");
  const labels = ["okloom", "okloom:no-auto-merge"];
  writeFileSync(
    state,
    JSON.stringify({ issues: [{ number: 1, title: "t", body: "b", state: "CLOSED", labels }] }),
  );
  const github = new GitHub({
    cwd: dir,
    env: {
      ...process.env,
      OKLOOM_GH: join(import.meta.dirname, "testing", "fake-gh.ts"),
      OKLOOM_FAKE_GH_STATE: state,
    },
  });
  const content = github.issueContent(1);
  assert.deepEqual([content.state, content.labels], ["CLOSED", labels]);
});

test("開いている PR の head のブランチ名は、このリポジトリから出した PR のものだけ（#441）", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "okloom-github-heads-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = join(dir, "state.json");
  const pr = (n: number, extra: Record<string, unknown> = {}) => ({
    number: n,
    base: "main",
    head: `okloom/issue-${n}-run`,
    title: "t",
    body: "",
    headCommit: "0",
    url: `https://github.com/example/repo/pull/${n}`,
    ...extra,
  });
  writeFileSync(state, JSON.stringify({ pullRequests: [pr(1), pr(2, { fromFork: true })] }));
  const github = new GitHub({
    cwd: dir,
    env: {
      ...process.env,
      OKLOOM_GH: join(import.meta.dirname, "testing", "fake-gh.ts"),
      OKLOOM_FAKE_GH_STATE: state,
    },
  });
  assert.deepEqual(github.listOpenPullRequestHeads(), ["okloom/issue-1-run"]);
});

test("ラベルの直し方：対象のリポジトリを付けたコマンドにする。シェルが読み替える値が混ざれば言わない（#468）", () => {
  const change = { add: ["okloom:needs-human"], remove: ["okloom:in-progress"] };
  const repo = new GitHub({ cwd: process.cwd(), repo: "o/r" });
  assert.equal(
    repo.labelFix({ issue: 7 }, change),
    "gh issue edit 7 --repo o/r --add-label okloom:needs-human --remove-label okloom:in-progress",
  );
  const pullRequest = "https://github.com/o/r/pull/9";
  assert.equal(
    repo.labelFix({ pullRequest }, { add: ["okloom:needs-review"] }),
    `gh pr edit ${pullRequest} --repo o/r --add-label okloom:needs-review`,
  );
  assert.equal(
    new GitHub({ cwd: process.cwd() }).labelFix({ issue: 7 }, { remove: ["okloom:in-progress"] }),
    "gh issue edit 7 --remove-label okloom:in-progress",
  );
  assert.equal(repo.labelFix({ issue: 7 }, { add: ["a;b"] }), null);
});
