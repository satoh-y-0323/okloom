import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { judgeCiExpectation } from "./ci-expectation.ts";
import { MERGE_IN_PROGRESS } from "./forge.ts";
import {
  GITLAB_PIPELINE,
  GitLab,
  gitLabCiDefinitions,
  gitLabSkipCiMarker,
  isGitLabUsername,
  mergeRequestRefOf,
  mergeStatusOf,
  pipelineBucket,
  pipelineRun,
  readGitLabCiTrigger,
} from "./gitlab.ts";
import { detectForge, ForgeKindError, parseRemoteUrl } from "./open-forge.ts";
import { securityForgeRefusal } from "./security-forge.ts";
import { judgeIssue, loginsToCheck, readPermissions, type Writer } from "./trust.ts";

const work = mkdtempSync(join(tmpdir(), "okloom-gitlab-test-"));
after(() => rmSync(work, { recursive: true, force: true }));

function repo(name: string, origin: string | null, forge?: string): string {
  const dir = join(work, name);
  const run = (args: string[]) => {
    const r = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  };
  spawnSync("git", ["init", "--quiet", dir], { encoding: "utf8" });
  if (origin !== null) run(["remote", "add", "origin", origin]);
  if (forge !== undefined) run(["config", "okloom.forge", forge]);
  return dir;
}

test("リモートの URL から、ホストとプロジェクトのパスを読む（https・ssh・scp の形）", () => {
  assert.deepEqual(parseRemoteUrl("https://gitlab.com/group/sub/app.git"), {
    host: "gitlab.com",
    path: "group/sub/app",
  });
  assert.deepEqual(parseRemoteUrl("https://oauth2@gitlab.example.test:8443/g/app/"), {
    host: "gitlab.example.test:8443",
    path: "g/app",
  });
  assert.deepEqual(parseRemoteUrl("ssh://git@gitlab.example.test:2222/g/app.git"), {
    host: "gitlab.example.test",
    path: "g/app",
  });
  assert.deepEqual(parseRemoteUrl("git@gitlab.com:group/app.git"), {
    host: "gitlab.com",
    path: "group/app",
  });
  assert.equal(parseRemoteUrl("C:\\repos\\remote.git"), null);
  assert.equal(parseRemoteUrl("/tmp/remote.git"), null);
  assert.equal(parseRemoteUrl("../remote.git"), null);
});

test("置き場所の種類は、git の設定 okloom.forge、なければ origin のホスト（gitlab.com）で決め、ほかは GitHub", () => {
  assert.equal(detectForge(repo("gitlab-com", "git@gitlab.com:group/app.git")).kind, "gitlab");
  assert.equal(detectForge(repo("github-com", "https://github.com/o/r.git")).kind, "github");
  // .git の付かない URL（Claude の Cloud 環境の origin の形）も同じに読む
  assert.deepEqual(detectForge(repo("github-com-bare", "https://github.com/o/r")).origin, {
    host: "github.com",
    path: "o/r",
  });
  assert.equal(detectForge(repo("no-origin", null)).kind, "github");
  const selfHosted = repo("self-hosted", "https://git.example.test/g/app.git", "gitlab");
  assert.deepEqual(detectForge(selfHosted), {
    kind: "gitlab",
    source: "git の設定 okloom.forge",
    origin: { host: "git.example.test", path: "g/app" },
  });
  assert.equal(
    detectForge(repo("forced-github", "git@gitlab.com:g/app.git", "github")).kind,
    "github",
  );
  assert.throws(() => detectForge(repo("bad", null, "bitbucket")), ForgeKindError);
  // セキュリティ事案の流れは GitLab では止まる
  assert.match(securityForgeRefusal(selfHosted, process.env) ?? "", /置き場所は GitLab です/);
  assert.equal(securityForgeRefusal(repo("gh2", "https://github.com/o/r.git"), process.env), null);
});

test("GitLab のユーザー名の形（. と _ を使える。記号で終わらず .git で終わらない）", () => {
  for (const name of ["dev.user", "a_b", "x-1", "A", "project_1_bot_abc"]) {
    assert.ok(isGitLabUsername(name), name);
  }
  for (const name of [
    "",
    "-a",
    ".a",
    "a.",
    "a-",
    "a..b",
    "repo.git",
    "a b",
    "a/b",
    "x".repeat(256),
  ]) {
    assert.ok(!isGitLabUsername(name), name);
  }
});

test("書き手の権限は置き場所の名前の形で読み、読めた名前だけを受け付ける（GitHub の形の確かめは変えない）", () => {
  const writers: Writer[] = [{ login: "dev.user", type: "User", role: "author" }];
  // GitHub の形ではドットの名前を読まない
  assert.deepEqual(loginsToCheck(writers), []);
  const asked: string[] = [];
  const reader = {
    issueContent: () => {
      throw new Error("読まない");
    },
    issueComments: () => {
      throw new Error("読まない");
    },
    permissionOf: (login: string) => {
      asked.push(login);
      return login === "dev.user" ? ("write" as const) : ("read" as const);
    },
    isUserName: isGitLabUsername,
  };
  const permissions = readPermissions(reader, writers);
  assert.deepEqual(asked, ["dev.user"]);
  const issue = {
    number: 1,
    title: "t",
    body: "b",
    url: "u",
    state: "OPEN",
    author: writers[0] ?? null,
    bodyEditors: [],
    titleEditors: [],
    complete: true,
    labels: [],
  };
  assert.equal(judgeIssue(issue, permissions).accepted, true);
  // 権限を読んでいない（GitHub の形でもない）名前は受け付けない
  assert.equal(judgeIssue(issue, new Map()).accepted, false);
});

test("MR のマージできるかを GitHub の言葉に写す", () => {
  assert.deepEqual(mergeStatusOf("mergeable"), { mergeStateStatus: "CLEAN", reviewDecision: "" });
  assert.equal(mergeStatusOf("need_rebase").mergeStateStatus, "BEHIND");
  assert.equal(mergeStatusOf("conflict").mergeStateStatus, "DIRTY");
  assert.deepEqual(mergeStatusOf("not_approved"), {
    mergeStateStatus: "BLOCKED",
    reviewDecision: "REVIEW_REQUIRED",
  });
  assert.equal(mergeStatusOf("requested_changes").reviewDecision, "CHANGES_REQUESTED");
  assert.equal(mergeStatusOf("discussions_not_resolved").reviewDecision, "REVIEW_REQUIRED");
  assert.deepEqual(mergeStatusOf("ci_still_running"), {
    mergeStateStatus: "BLOCKED",
    reviewDecision: "",
  });
  assert.equal(mergeStatusOf("checking").mergeStateStatus, "UNKNOWN");
  assert.equal(mergeStatusOf("draft").mergeStateStatus, "DRAFT");
  assert.deepEqual(mergeRequestRefOf("https://gitlab.com/g/sub/app/-/merge_requests/12"), {
    project: "g/sub/app",
    iid: 12,
  });
  assert.equal(mergeRequestRefOf("https://github.com/o/r/pull/1"), null);
});

test("パイプラインをチェックとワークフローの実行の形に写す", () => {
  assert.equal(pipelineBucket("success"), "pass");
  assert.equal(pipelineBucket("failed"), "fail");
  assert.equal(pipelineBucket("running"), "pending");
  assert.equal(pipelineBucket("manual"), "pending");
  assert.deepEqual(pipelineRun({ status: "failed", source: "push" }), {
    workflowName: GITLAB_PIPELINE,
    event: "pull_request",
    status: "completed",
    conclusion: "failure",
  });
  assert.deepEqual(pipelineRun({ status: "running", source: "merge_request_event" }), {
    workflowName: GITLAB_PIPELINE,
    event: "pull_request",
    status: "running",
    conclusion: "",
  });
  assert.equal(pipelineRun({ status: "success", source: "schedule" }).event, "schedule");
});

test("GitLab CI の定義：条件がなければ push のたびに動き、rules などがあれば分からない", () => {
  assert.equal(
    readGitLabCiTrigger(".gitlab-ci.yml", "test:\n  script:\n    - npm test\n").pullRequest,
    "always",
  );
  const conditional = readGitLabCiTrigger(
    ".gitlab-ci.yml",
    "test:\n  script: [npm test]\n  rules:\n    - if: $CI_PIPELINE_SOURCE == 'merge_request_event'\n",
  );
  assert.equal(conditional.pullRequest, "conditional");
  assert.match(conditional.detail, /rules/);
  assert.equal(
    readGitLabCiTrigger("x", "# rules: はコメント\na:\n  script: x\n").pullRequest,
    "always",
  );
  assert.equal(gitLabSkipCiMarker("fix\n\n[ci skip]"), "[ci skip]");
  assert.equal(gitLabSkipCiMarker("[skip actions]"), null);

  const definitions = gitLabCiDefinitions(() => ".gitlab-ci.yml");
  const read = () => "test:\n  script: [npm test]\n";
  const none = judgeCiExpectation({
    required: { ok: true, names: [] },
    workflows: definitions.triggers([], read, "main", "okloom/issue-1"),
    externalCi: [],
    skipCi: null,
    removed: [],
    definitions,
  });
  assert.equal(none.verdict, "none");
  assert.match(none.reasons.join(), /GitLab CI の定義（\.gitlab-ci\.yml）はありません/);
  const expected = judgeCiExpectation({
    required: { ok: true, names: [] },
    workflows: definitions.triggers([".gitlab-ci.yml"], read, "main", "okloom/issue-1"),
    externalCi: [],
    skipCi: null,
    removed: [],
    definitions,
  });
  assert.deepEqual(expected.workflows, [GITLAB_PIPELINE]);
  assert.equal(expected.verdict, "expected");
  // 必須（パイプラインが成功しないとマージできない）なら、定義がなくても来るはず
  assert.equal(
    judgeCiExpectation({
      required: { ok: true, names: [GITLAB_PIPELINE] },
      workflows: [],
      externalCi: [],
      skipCi: null,
      removed: [],
      definitions,
    }).verdict,
    "expected",
  );
  assert.deepEqual(
    definitions.definitionFiles([".circleci/config.yml", ".gitlab-ci.yml", "a.yml"]),
    [".circleci/config.yml", ".gitlab-ci.yml"],
  );
  // 別のプロジェクトの定義は head のコミットから読めないので分からない
  const remote = gitLabCiDefinitions(() => "ci.yml@group/ci-templates");
  assert.deepEqual(remote.paths().includes("ci.yml@group/ci-templates"), false);
  assert.equal(remote.triggers([], read, "main", "okloom/issue-1")[0]?.pullRequest, "conditional");
});

test("GitLab CI の定義：読み取れない書き方でも「来ない」にしない（#453）", () => {
  const sources: Array<[string, "always" | "conditional"]> = [
    ["", "always"],
    ["test:\n  script:\n  - npm test\n", "always"],
    ["test:\n  script:\n  - npm test\n  only:\n  - main\n", "conditional"],
    ["test:\r\n  script:\r\n  - npm test\r\n  rules:\r\n  - if: $CI\r\n", "conditional"],
    ["include:\n- local: ci/test.yml\n", "conditional"],
    [".base: &base\n  script: [x]\ntest:\n  <<: *base\n", "always"],
    ["test: *job\n", "always"],
    ["{test: {script: x, rules: [{if: $CI}]}}\n", "always"],
    ["これは YAML ではない\n", "always"],
  ];
  for (const [source, expected] of sources) {
    const t = readGitLabCiTrigger(".gitlab-ci.yml", source);
    assert.equal(t.pullRequest, expected, source);
    const judged = judgeCiExpectation({
      required: { ok: true, names: [] },
      workflows: [t],
      externalCi: [],
      skipCi: null,
      removed: [],
      definitions: gitLabCiDefinitions(() => ".gitlab-ci.yml"),
    });
    assert.notEqual(judged.verdict, "none", source);
  }
});

test("Issue の中身と一緒にいまのラベルを読み、1 回で読み切れない数なら null にする（#467）", () => {
  const state = join(work, "labels-state.json");
  const labels = (count: number) => Array.from({ length: count }, (_, i) => `l${i}`);
  const issue = (iid: number, count: number) => ({
    iid,
    title: "t",
    description: "b",
    labels: labels(count),
  });
  writeFileSync(state, JSON.stringify({ issues: [issue(1, 100), issue(2, 101)] }));
  const gitlab = new GitLab({
    cwd: work,
    host: "gitlab.example.test",
    project: "group/app",
    env: {
      ...process.env,
      OKLOOM_GLAB: join(import.meta.dirname, "testing", "fake-glab.ts"),
      OKLOOM_FAKE_GLAB_STATE: state,
    },
  });
  assert.deepEqual(gitlab.issueContent(1).labels, labels(100));
  assert.equal(gitlab.issueContent(2).labels, null);
  assert.equal(gitlab.issueLabels(2).length, 101);
});

test("開いている MR のブランチ名は、このプロジェクトから出した MR のものだけ（#441）。マージの処理の途中（locked）も含め、処理中と分かる形で返す（#467）", () => {
  const state = join(work, "heads-state.json");
  const mr = (iid: number, extra: Record<string, unknown> = {}) => ({
    iid,
    source_branch: `okloom/issue-${iid}-run`,
    target_branch: "main",
    title: "t",
    description: "",
    labels: [],
    state: "opened",
    web_url: `https://gitlab.example.test/group/app/-/merge_requests/${iid}`,
    created_at: "2026-12-14T00:00:00Z",
    ...extra,
  });
  writeFileSync(
    state,
    JSON.stringify({
      issues: [],
      mergeRequests: [
        mr(1),
        mr(2, { source_project_id: 9 }),
        mr(3, { state: "locked" }),
        mr(4, { state: "merged" }),
      ],
    }),
  );
  // MR の head は、偽の glab が origin のブランチから読む
  const cwd = repo("heads", join(work, "heads", ".git"));
  const identity = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
  for (const args of [
    ["checkout", "--quiet", "-B", "main"],
    [...identity, "commit", "--quiet", "--allow-empty", "-m", "x"],
    ["branch", "okloom/issue-3-run"],
  ]) {
    const r = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  }
  const gitlab = new GitLab({
    cwd,
    host: "gitlab.example.test",
    project: "group/app",
    env: {
      ...process.env,
      OKLOOM_GLAB: join(import.meta.dirname, "testing", "fake-glab.ts"),
      OKLOOM_FAKE_GLAB_STATE: state,
    },
  });
  assert.deepEqual(gitlab.listOpenPullRequestHeads(), ["okloom/issue-1-run", "okloom/issue-3-run"]);
  const { state: shown, mergeStateStatus } = gitlab.viewPullRequest(mr(3).web_url);
  assert.deepEqual([shown, mergeStateStatus], ["OPEN", MERGE_IN_PROGRESS]);
});

test("ラベルの直し方：対象のプロジェクトを付けたコマンドにする（#468）", () => {
  const change = { add: ["okloom:needs-human"], remove: ["okloom:in-progress"] };
  const gitlab = new GitLab({ cwd: work, host: "gitlab.example.test", project: "group/sub/app" });
  assert.equal(
    gitlab.labelFix({ issue: 7 }, change),
    "glab issue update 7 -R https://gitlab.example.test/group/sub/app --label okloom:needs-human --unlabel okloom:in-progress",
  );
  const pullRequest = "https://gitlab.example.test/group/sub/app/-/merge_requests/9";
  assert.equal(
    gitlab.labelFix({ pullRequest }, { add: ["okloom:needs-review"] }),
    "glab mr update 9 -R https://gitlab.example.test/group/sub/app --label okloom:needs-review",
  );
  assert.equal(gitlab.labelFix({ pullRequest: "https://example.invalid/x" }, change), null);
});
