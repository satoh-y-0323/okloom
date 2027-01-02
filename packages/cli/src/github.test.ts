import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { MAX_COMMIT_READS } from "./forge.ts";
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

test("読むだけの gh は、メソッドも本文の欄も渡さない gh api のパスだけ（M6 #205）", () => {
  const allowed = [
    ["api", "repos/o/r"],
    ["api", "repos/o/r/issues?state=open", "--include"],
    ["api", "repos/o/r/security-advisories/GHSA-2222-3333-4444"],
    ["api", "repos/o/r/collaborators/someone/permission", "--hostname", "github.com"],
    ["api", "user", "--jq", ".login", "--hostname", "github.com"],
    ["api", "repos/o/r/dependabot/alerts", "--paginate", "--jq", ".[]"],
  ];
  const refused = [
    ["repo", "view", "--json", "nameWithOwner"],
    ["api", "graphql"],
    ["api", "/graphql"],
    ["api", "repos/o/r/pulls/1/merge", "--method", "PUT", "--input", "-"],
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
    ["api", "repos/o/r/issues", "-iXPOST"],
    ["api", "repos/o/r/issues", "-if", "title=x"],
    ["api", "repos/o/r/issues", "--unknown"],
    ["api", "repos/o/r/issues", "repos/o/r/pulls"],
    ["api", "repos/o/r", "--hostname", "example.test"],
    ["api", "repos/o/r", "--hostname=example.test"],
    ["api", "repos/o/r", "--hostname"],
    ["api", "repos/o/r", "--jq", "env"],
    ["api", "https://example.test/repos/o/r"],
    ["api", "repos/o/r/../../../graphql"],
    ["api", "orgs/o"],
    ["api", "repos/{owner}/{repo}"],
    ["issue", "comment", "1", "--body-file", "-"],
    ["issue", "create", "--title", "x"],
    ["pr", "create", "--title", "x"],
    ["label", "create", "x"],
    [],
  ];
  for (const args of allowed) assert.equal(isReadOnlyGhCall(args), true, args.join(" "));
  for (const args of refused) assert.equal(isReadOnlyGhCall(args), false, args.join(" "));
  const enterprise = ["api", "repos/o/r", "--hostname", "ghe.example.test"];
  assert.equal(isReadOnlyGhCall(enterprise, "ghe.example.test"), true);
});

test("readOnly の GitHub は、書き換えうる gh を起動せずに止める", (t) => {
  const github = new GitHub({
    cwd: process.cwd(),
    repo: "o/r",
    readOnly: true,
    env: ghEnv(t, { "GET repos/o/r": REPO }).env,
  });
  assert.throws(
    () => github.comment(1, passedText("secret")),
    (error: unknown) => error instanceof GitHubError && error.message.includes("書き換えうる gh"),
  );
});

test("PR の操作は、PR 1 件に 1 回で読み（同じ PR は 2 回読まない）、消えた PR が混ざっても、ほかの PR は読む（#228・#493）", (t) => {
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

  const read = github.pullRequestActivities([url(1), url(2), url(3), url(1), "not a url"]);
  assert.equal(calls(), 3);
  for (const n of [1, 2, 3]) {
    const activity = read.get(url(n));
    assert.ok(Array.isArray(activity), `PR ${n}`);
    assert.deepEqual(
      activity.map((a) => [a.kind, a.actor?.login, a.label]),
      [["LabeledEvent", "alice", `l${n}`]],
    );
  }
  assert.ok(read.get("not a url") instanceof GitHubError);

  // 消えた PR（9）が混ざっても、ほかの PR を読み、9 だけを読めないとする
  const again = github.pullRequestActivities([url(1), url(9)]);
  assert.equal(calls(), 5);
  assert.ok(Array.isArray(again.get(url(1))));
  const missing = again.get(url(9));
  assert.ok(missing instanceof GitHubError);
  assert.match(missing.message, /pull\/9 の操作の履歴の読み取り.*HTTP 404/);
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
    new GitHub({
      cwd: process.cwd(),
      env: { ...process.env, GH_HOST: "", GH_REPO: "ghe.example.test/o/r" },
    }).labelFix({ issue: 7 }, { remove: ["okloom:in-progress"] }),
    "gh issue edit 7 --repo ghe.example.test/o/r --remove-label okloom:in-progress",
  );
  assert.equal(repo.labelFix({ issue: 7 }, { add: ["a;b"] }), null);
  assert.equal(
    new GitHub({
      cwd: process.cwd(),
      env: { ...process.env, GH_HOST: "" },
      repo: "ghe.example.test/o/r",
    }).onSameHost("o/fork"),
    "ghe.example.test/o/fork",
  );
});

// ---- REST の応答を決めて確かめる（#493） ----

type Reply = { readonly status?: number; readonly body: unknown; readonly stderr?: string };

/**
 * 決めた応答を返すだけの gh。鍵は `GET repos/o/r/pulls/1` の形（問い合わせの ? より後は省いてよい）。配列なら呼ばれた順に
 * 1 つずつ返し、最後のものを繰り返す
 */
function ghEnv(t: TestContext, routes: Readonly<Record<string, Reply | readonly Reply[]>>) {
  const dir = mkdtempSync(join(tmpdir(), "okloom-github-rest-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "calls.jsonl");
  const script = join(dir, "gh.mjs");
  writeFileSync(log, "");
  writeFileSync(
    script,
    `import { appendFileSync, readFileSync } from "node:fs";
const routes = ${JSON.stringify(routes)};
const args = process.argv.slice(2);
const at = args.indexOf("--method");
const method = at < 0 ? "GET" : args[at + 1];
const path = at < 0 ? args[1] : args[at + 2];
const key = method + " " + path;
const short = key.split("?")[0];
const before = readFileSync(${JSON.stringify(log)}, "utf8").split("\\n").filter(Boolean).map((l) => JSON.parse(l));
const input = args.includes("--input") ? JSON.parse(readFileSync(0, "utf8")) : null;
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ key, short, input, host: args[args.indexOf("--hostname") + 1] }) + "\\n");
const found = routes[key] ?? routes[short] ?? { status: 404, body: { message: "Not Found" } };
const nth = before.filter((call) => call.short === short).length;
const { status = 200, body, stderr } = Array.isArray(found) ? found[Math.min(nth, found.length - 1)] : found;
process.stdout.write(JSON.stringify(body));
if (status >= 400) {
  process.stderr.write(stderr ?? "gh: " + body.message + " (HTTP " + status + ")\\n");
  process.exitCode = 1;
}
`,
  );
  return {
    env: { ...process.env, OKLOOM_GH: script },
    calls: (): { key: string; short: string; input: unknown; host: string }[] =>
      readFileSync(log, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
  };
}

const PR_URL = "https://github.com/o/r/pull/1";
const HEAD = "a".repeat(40);
const REPO: Reply = { body: { full_name: "o/r", html_url: "https://github.com/o/r" } };

function pull(extra: Record<string, unknown> = {}): Reply {
  return {
    body: {
      number: 1,
      html_url: PR_URL,
      state: "open",
      draft: false,
      merged_at: null,
      merge_commit_sha: "e".repeat(40),
      mergeable_state: "blocked",
      labels: [],
      head: { ref: "b", sha: HEAD },
      base: { ref: "main" },
      ...extra,
    },
  };
}

/** head のチェック。checks は [名前, 結論（null は終わっていない）] */
function checksOf(checks: readonly (readonly [string, string | null])[], sha = HEAD) {
  const check_runs = checks.map(([name, conclusion]) => ({
    name,
    status: conclusion === null ? "in_progress" : "completed",
    conclusion,
  }));
  return {
    [`GET repos/o/r/commits/${sha}/check-runs`]: {
      body: { total_count: check_runs.length, check_runs },
    },
    [`GET repos/o/r/commits/${sha}/status`]: { body: { total_count: 0, statuses: [] } },
  };
}

function branchOf(contexts: readonly string[]): Record<string, Reply> {
  return {
    "GET repos/o/r/branches/main": {
      body: { protection: { required_status_checks: { contexts } } },
    },
    "GET repos/o/r/rules/branches/main": { body: [] },
  };
}

const review = (login: string, state: string, type = "User") => ({ user: { login, type }, state });
const permission = (login: string, value: string): Record<string, Reply> => ({
  [`GET repos/o/r/collaborators/${login}/permission`]: { body: { permission: value } },
});

test("reviewDecision：止められている PR のレビューの状態を、レビュー・権限・必須チェックから組み立てる（#493）", (t) => {
  const passed = checksOf([["test", "success"]]);
  const people = { ...permission("dev", "write"), ...permission("outsider", "read") };
  const cases: readonly {
    readonly name: string;
    readonly reviews?: readonly unknown[];
    readonly routes?: Record<string, Reply | readonly Reply[]>;
    readonly expected: string;
  }[] = [
    {
      name: "書き込み権限のある人の変更の要求",
      reviews: [review("dev", "CHANGES_REQUESTED")],
      expected: "CHANGES_REQUESTED",
    },
    {
      name: "後のコメントだけのレビューは、変更の要求を消さない",
      reviews: [review("dev", "CHANGES_REQUESTED"), review("dev", "COMMENTED")],
      expected: "CHANGES_REQUESTED",
    },
    {
      name: "後の承認は、変更の要求を消す",
      reviews: [review("dev", "CHANGES_REQUESTED"), review("dev", "APPROVED")],
      expected: "REVIEW_REQUIRED",
    },
    {
      name: "取り下げられた変更の要求は数えない",
      reviews: [review("dev", "CHANGES_REQUESTED"), review("dev", "DISMISSED")],
      expected: "REVIEW_REQUIRED",
    },
    {
      name: "書き込み権限のない人の変更の要求は数えない",
      reviews: [review("outsider", "CHANGES_REQUESTED")],
      routes: checksOf([["test", null]]),
      expected: "",
    },
    { name: "必須チェックを待っている", routes: checksOf([["test", null]]), expected: "" },
    { name: "必須チェックがまだ現れない", routes: checksOf([]), expected: "" },
    { name: "必須チェックが落ちた", routes: checksOf([["test", "failure"]]), expected: "" },
    { name: "必須チェックは通ったのに止められている", expected: "REVIEW_REQUIRED" },
    {
      name: "必須チェックを読めない",
      routes: {
        "GET repos/o/r/branches/main": {
          status: 403,
          body: { message: "Resource not accessible" },
        },
      },
      expected: "REVIEW_REQUIRED",
    },
    {
      name: "bot の変更の要求は数えない",
      reviews: [review("dev", "CHANGES_REQUESTED", "Bot")],
      routes: checksOf([["test", null]]),
      expected: "",
    },
  ];
  for (const { name, reviews = [], routes = {}, expected } of cases) {
    const { env } = ghEnv(t, {
      "GET repos/o/r/pulls/1": pull(),
      "GET repos/o/r/pulls/1/reviews": { body: reviews },
      ...passed,
      ...people,
      ...branchOf(["test"]),
      ...routes,
    });
    const view = new GitHub({ cwd: process.cwd(), env }).viewPullRequest(PR_URL);
    assert.equal(view.mergeStateStatus, "BLOCKED", name);
    assert.equal(view.reviewDecision, expected, name);
  }
});

test("PR のチェックは、読んだ head のコミットの check run と commit status を合わせる。総数より少なければ読めないとする（#493）", (t) => {
  const path = `GET repos/o/r/commits/${HEAD}`;
  const routes = {
    "GET repos/o/r/pulls/1": pull({ mergeable_state: "unstable" }),
    ...checksOf([
      ["a", "success"],
      ["b", "skipped"],
      ["c", "cancelled"],
      ["d", null],
    ]),
    [`${path}/status`]: {
      body: {
        total_count: 2,
        statuses: [
          { context: "e", state: "pending" },
          { context: "f", state: "error" },
        ],
      },
    },
  };
  const ok = ghEnv(t, routes);
  const view = new GitHub({ cwd: process.cwd(), env: ok.env }).viewPullRequest(PR_URL);
  assert.deepEqual(
    view.checks.map(({ name, bucket }) => [name, bucket]),
    [
      ["a", "pass"],
      ["b", "pass"],
      ["c", "fail"],
      ["d", "pending"],
      ["e", "pending"],
      ["f", "fail"],
    ],
  );
  assert.equal(view.mergeStateStatus, "UNSTABLE");
  assert.equal(view.reviewDecision, "");
  // 止められていなければ、レビューと必須チェックは読まない
  assert.equal(ok.calls().length, 3);

  const short = ghEnv(t, {
    ...routes,
    [`${path}/check-runs`]: { body: { total_count: 2, check_runs: [{ name: "a" }] } },
  });
  assert.throws(
    () => new GitHub({ cwd: process.cwd(), env: short.env }).viewPullRequest(PR_URL),
    /チェックの読み取りを読み切れません（2 件のうち 1 件/,
  );
});

test("PR の状態：マージ済みは merged_at で決め、マージ前の試しのコミットを mergeCommit にせず、知らない mergeable_state は UNKNOWN にする（#493）", (t) => {
  const read = (extra: Record<string, unknown>) =>
    new GitHub({
      cwd: process.cwd(),
      env: ghEnv(t, { "GET repos/o/r/pulls/1": pull(extra), ...checksOf([]) }).env,
    }).viewPullRequest(PR_URL);
  const open = read({ mergeable_state: "something_new" });
  assert.deepEqual(
    [open.state, open.mergeCommit, open.mergeStateStatus],
    ["OPEN", null, "UNKNOWN"],
  );
  const merged = read({ state: "closed", merged_at: "2027-01-01T00:00:00Z" });
  assert.deepEqual([merged.state, merged.mergeCommit], ["MERGED", "e".repeat(40)]);
  const closed = read({ state: "closed" });
  assert.deepEqual([closed.state, closed.mergeCommit], ["CLOSED", null]);
});

test("マージは判定したコミットの sha を渡し、断られたら何をしようとしたかを書いて、ほかの窓口で試し直さない（#493）", (t) => {
  const { env, calls } = ghEnv(t, {
    "PUT repos/o/r/pulls/1/merge": {
      status: 409,
      body: { message: "Head branch was modified. Review and try the merge again." },
    },
  });
  const github = new GitHub({ cwd: process.cwd(), env });
  assert.throws(
    () => github.mergePullRequest(PR_URL, { headCommit: HEAD, body: passedText("本文") }),
    (error: unknown) =>
      error instanceof GitHubError &&
      error.status === 409 &&
      /PR https:\S+ のマージ（gh api .*）が失敗しました（終了コード 1）: gh: Head branch was modified/.test(
        error.message,
      ),
  );
  assert.deepEqual(
    calls().map(({ key, input }) => [key, input]),
    [
      [
        "PUT repos/o/r/pulls/1/merge",
        { sha: HEAD, merge_method: "squash", commit_message: "本文" },
      ],
    ],
  );
});

test("回数の上限の 403 は、権限がない 403 と見分けられる文にする（#493）", (t) => {
  const read = (reply: Reply): string => {
    const { env } = ghEnv(t, { "GET repos/example/repo": reply });
    try {
      new GitHub({ cwd: process.cwd(), env }).nameWithOwner();
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    return "";
  };
  const limited = /回数の上限に当たりました（権限の問題ではありません）/;
  assert.match(
    read({ status: 403, body: { message: "You have exceeded a secondary rate limit" } }),
    limited,
  );
  assert.match(read({ status: 429, body: { message: "Too Many Requests" } }), limited);
  const denied = read({ status: 403, body: { message: "Resource not accessible" } });
  assert.match(denied, /対象のリポジトリの読み取り.*Resource not accessible \(HTTP 403\).*GH_REPO/);
  assert.doesNotMatch(denied, limited);
});

test("ラベル：付いているものだけを外し、読んだ後に外された 404 は済んだことにし、まだ付いていれば失敗にする（#493）", (t) => {
  const attached = (labels: string[]): Reply => ({
    body: { labels: labels.map((name) => ({ name })) },
  });
  const run = (issue: Reply | readonly Reply[]) => {
    const gh = ghEnv(t, {
      "GET repos/o/r": REPO,
      "GET repos/o/r/issues/7": issue,
      "POST repos/o/r/issues/7/labels": { body: [] },
    });
    new GitHub({ cwd: process.cwd(), repo: "o/r", env: gh.env }).editLabels(7, {
      add: ["okloom:needs-human"],
      remove: ["okloom:in-progress"],
    });
    return gh.calls().map((call) => call.key);
  };
  assert.deepEqual(run(attached(["okloom"])), [
    "GET repos/o/r",
    "POST repos/o/r/issues/7/labels",
    "GET repos/o/r/issues/7",
  ]);
  const before = attached(["okloom:in-progress"]);
  assert.equal(
    run([before, attached([])]).at(-2),
    "DELETE repos/o/r/issues/7/labels/okloom%3Ain-progress",
  );
  assert.throws(() => run(before), /ラベル okloom:in-progress の取り外し.*HTTP 404/);
});

test("一覧は 1 ページに収まらなくても読む：Issue は PR を除いて 200 件まで、開いている PR は読む間にずれても抜かさない（#493）", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "okloom-github-pages-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = join(dir, "state.json");
  const issues = Array.from({ length: 250 }, (_, i) => ({
    number: i + 1,
    title: "t",
    body: "",
    labels: ["okloom"],
  }));
  const pullRequests = Array.from({ length: 150 }, (_, i) => ({
    number: 1000 + i,
    base: "main",
    head: `b${i}`,
    title: "t",
    body: "",
    headCommit: "0",
    labels: ["okloom"],
    url: `https://github.com/example/repo/pull/${1000 + i}`,
  }));
  writeFileSync(state, JSON.stringify({ issues, pullRequests }));
  const github = new GitHub({
    cwd: dir,
    env: {
      ...process.env,
      OKLOOM_GH: join(import.meta.dirname, "testing", "fake-gh.ts"),
      OKLOOM_FAKE_GH_STATE: state,
    },
  });
  const numbers = github.listOpenIssues(["okloom"]).map((issue) => issue.number);
  assert.deepEqual([numbers.length, numbers[0], numbers.at(-1)], [200, 51, 250]);
  assert.equal(github.listOpenPullRequestHeads().length, 150);

  // 1 ページ目を読んだ後に新しい PR（100 番）が閉じ、1 件ずつ前にずれる
  const item = (n: number) => ({
    head: { ref: `b${n}`, repo: { id: 1 } },
    base: { repo: { id: 1 } },
  });
  const range = (from: number, to: number) =>
    Array.from({ length: from - to + 1 }, (_, i) => item(from - i));
  const shifting = ghEnv(t, {
    "GET repos/o/r": REPO,
    "GET repos/o/r/pulls": [
      { body: range(150, 51) },
      { body: range(49, 1) },
      { body: range(49, 1) },
      { body: range(149, 50) },
    ],
  });
  const heads = new GitHub({
    cwd: process.cwd(),
    repo: "o/r",
    env: shifting.env,
  }).listOpenPullRequestHeads();
  assert.ok(heads.includes("b50"));
  assert.equal(heads.length, 150);
});

test("対象のリポジトリは 1 回だけ読み、PR もそこに作る（#493）", (t) => {
  const { env, calls } = ghEnv(t, {
    "GET repos/other/app": {
      body: {
        full_name: "other/app",
        default_branch: "trunk",
        html_url: "https://github.com/other/app",
      },
    },
    "POST repos/other/app/pulls": { body: { html_url: "https://github.com/other/app/pull/3" } },
  });
  const github = new GitHub({ cwd: process.cwd(), env: { ...env, GH_REPO: "other/app" } });
  assert.equal(github.defaultBranch(), "trunk");
  const pr = { base: "trunk", head: "b", title: passedText("t"), body: passedText("b") };
  assert.equal(github.createPullRequest(pr), "https://github.com/other/app/pull/3");
  assert.deepEqual(
    calls().map(({ key }) => key),
    ["GET repos/other/app", "POST repos/other/app/pulls"],
  );
});

test("決めたホストをすべての gh api に渡し、応答のリポジトリが違うホストなら何も書かない（#493）", (t) => {
  const host = "ghe.example.test";
  const answer = (name: string): Reply => ({
    body: { full_name: "o/r", html_url: `https://${name}:8443/o/r`, login: "me" },
  });
  const open = (name: string, repo?: string) => {
    const gh = ghEnv(t, {
      "GET repos/o/r": answer(name),
      "POST repos/o/r/issues/1/comments": { body: {} },
      "POST repos/o/r/pulls": { body: { html_url: `https://${host}:8443/o/r/pull/3` } },
      "GET repos/o/r/pulls/3": pull({ html_url: `https://${host}/o/r/pull/3` }),
    });
    const env = { ...gh.env, GH_HOST: host, GH_REPO: `${host}/o/r` };
    return { gh, github: new GitHub({ cwd: process.cwd(), env, repo }) };
  };
  const right = open(host);
  const pr = { base: "main", head: "b", title: passedText("t"), body: passedText("b") };
  right.github.comment(1, passedText("x"));
  right.github.peekPullRequest(right.github.createPullRequest(pr));
  const calls = right.gh.calls();
  assert.equal(calls.length, 4);
  for (const call of calls) assert.equal(call.host, host, call.key);

  for (const repo of [undefined, `${host}/o/r`]) {
    const wrong = open("github.com", repo);
    assert.throws(
      () => wrong.github.comment(1, passedText("x")),
      /応答のリポジトリのホスト.*GH_HOST/,
    );
    assert.throws(() => wrong.github.createPullRequest(pr), /応答のリポジトリのホスト/);
    assert.ok(wrong.gh.calls().every((call) => call.key.startsWith("GET ")));
  }
});

test("GitHub Enterprise のトークンの環境変数があれば、GH_HOST で指定したホストにだけ送る（#493）", (t) => {
  const host = "ghe.example.test";
  const url = `https://${host}/o/r/pull/1`;
  const gh = ghEnv(t, { "GET repos/o/r/pulls/1": pull({ html_url: url }) });
  const peek = (extra: Record<string, string>, pr = url) =>
    new GitHub({ cwd: process.cwd(), env: { ...gh.env, GH_HOST: "", ...extra } }).peekPullRequest(
      pr,
    );
  const TOKEN = ["made", "up"].join("-");
  for (const name of ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]) {
    assert.throws(
      () => peek({ [name]: TOKEN }),
      (error: unknown) =>
        error instanceof GitHubError &&
        error.message.includes("GH_HOST") &&
        !error.message.includes(TOKEN),
    );
  }
  assert.equal(gh.calls().length, 0);
  peek({ GH_ENTERPRISE_TOKEN: TOKEN, GH_HOST: host });
  peek({ GH_ENTERPRISE_TOKEN: TOKEN }, PR_URL);
  peek({});
  assert.equal(gh.calls().length, 3);
});

test("peekPullRequest は PR だけを読み、チェックを読めなくても状態を返す（#493）", (t) => {
  const { env, calls } = ghEnv(t, { "GET repos/o/r/pulls/1": pull() });
  const github = new GitHub({ cwd: process.cwd(), env });
  const peek = github.peekPullRequest(PR_URL);
  assert.deepEqual(
    [peek.state, peek.headRefOid, peek.baseRefName, peek.mergeStateStatus],
    ["OPEN", HEAD, "main", "BLOCKED"],
  );
  assert.equal(calls().length, 1);
  assert.throws(() => github.viewPullRequest(PR_URL), /HTTP 404/);
});

test("レビューの書き手は人のアカウントだけで、bot は null にする（#493）", (t) => {
  const { env } = ghEnv(t, {
    "GET repos/o/r/pulls/1": pull(),
    "GET repos/o/r/pulls/1/reviews": {
      body: [review("dev", "COMMENTED"), review("dev[bot]", "COMMENTED", "Bot")],
    },
  });
  const { reviews } = new GitHub({ cwd: process.cwd(), env }).pullRequestReviewed(PR_URL);
  assert.deepEqual(
    reviews.map((each) => each.author),
    ["dev", null],
  );
});

test("ワークフローの名前は、リポジトリにないもの（404）だけを空にして続け、ほかの失敗は失敗にする（#493）", (t) => {
  const read = (workflow: Reply) => {
    const gh = ghEnv(t, {
      "GET repos/o/r": REPO,
      "GET repos/o/r/actions/runs": {
        body: {
          total_count: 2,
          workflow_runs: [1, 2].map(() => ({
            workflow_id: 9,
            event: "pull_request",
            status: "completed",
            conclusion: "success",
          })),
        },
      },
      "GET repos/o/r/actions/workflows/9": workflow,
    });
    const runs = new GitHub({ cwd: process.cwd(), repo: "o/r", env: gh.env }).workflowRuns(HEAD);
    const names = gh.calls().filter((call) => call.key.includes("/workflows/"));
    return { runs, names: names.length };
  };
  const { runs, names } = read({ status: 404, body: { message: "Not Found" } });
  assert.deepEqual([runs.length, names], [2, 1]);
  assert.throws(() => read({ status: 403, body: { message: "Forbidden" } }), /HTTP 403/);
});

test("失敗の文に出す GitHub の応答は、秘密を伏せてから切る（#493）", (t) => {
  const token = `ghp_${"a1B2".repeat(10)}`;
  for (const padding of [0, 980]) {
    const message = `${"x ".repeat(padding / 2)}${token} ${"y".repeat(2000)}`;
    const { env } = ghEnv(t, { "GET repos/o/r/pulls/1": { status: 422, body: { message } } });
    assert.throws(
      () => new GitHub({ cwd: process.cwd(), env }).peekPullRequest(PR_URL),
      (error: unknown) =>
        error instanceof GitHubError &&
        !error.message.includes(token.slice(0, 12)) &&
        error.message.length < 1500,
      String(padding),
    );
  }
});

test("コミットごとに PR を読むのは上限までで、超えた分は結果に入れない（#493）", (t) => {
  const commits = Array.from({ length: MAX_COMMIT_READS + 1 }, (_, i) =>
    (i + 1).toString(16).padStart(40, "0"),
  );
  const routes: Record<string, Reply> = {
    "GET repos/o/r": REPO,
    "GET repos/o/r/pulls": { body: [] },
  };
  for (const commit of commits) routes[`GET repos/o/r/commits/${commit}/pulls`] = { body: [] };
  const { env, calls } = ghEnv(t, routes);
  const github = new GitHub({ cwd: process.cwd(), repo: "o/r", env });
  const found = github.pullRequestsOfCommits("main", commits);
  assert.equal(found.size, MAX_COMMIT_READS);
  assert.equal(found.has(commits.at(-1) ?? ""), false);
  const reads = calls().filter((call) => call.key.includes("/commits/"));
  assert.equal(reads.length, MAX_COMMIT_READS);
});
