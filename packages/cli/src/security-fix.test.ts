import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { GitHub, isPullRequestCreateCall, isReadOnlyGhCall } from "./github.ts";
import { leakFragments, parseAdvisory } from "./security.ts";
import {
  deliveryLeaks,
  FIX_COMMIT_MESSAGE,
  FIX_PR_TITLE,
  fixBranchName,
  forkProblem,
  NO_PUSH_URL,
  normalizeRemoteUrl,
  pushTargetProblem,
  renderFixPullRequestBody,
  sealedEnv,
  taskFileProblem,
} from "./security-fix.ts";
import { passedText } from "./testing/passed-text.ts";

const workDir = mkdtempSync(join(tmpdir(), "okloom-security-fix-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

function git(args: readonly string[], cwd: string, env?: NodeJS.ProcessEnv) {
  return spawnSync("git", args, { cwd, encoding: "utf8", ...(env === undefined ? {} : { env }) });
}

const ADVISORY = parseAdvisory({
  ghsa_id: "GHSA-2222-3333-4444",
  state: "triage",
  summary: "Payment token leaks through the admin export endpoint",
  description: "The /admin/export endpoint returns PAYMENT_API_TOKEN in its JSON response body.",
  vulnerabilities: [{ package: { name: "x" }, vulnerable_functions: ["exportAdminSettings"] }],
  private_fork: { full_name: "example/repo-ghsa-2222-3333-4444" },
});

test("ブランチ名・コミットのメッセージ・PR の題名と本文は決まった形で、事案の中身の断片を含まない", () => {
  assert.ok(ADVISORY.ok);
  const runId = "20261214T010203Z-abcdef";
  const branch = fixBranchName(runId);
  assert.equal(branch, "okloom/security-fix-20261214T010203Z-abcdef");
  const body = renderFixPullRequestBody({
    // コミットのメッセージにだけあった（メッセージは push しない）
    hidden: { findings: [], skipped: [] },
    runId,
    methods: ["check", "e2e", "evaluator"],
    reproductionConfirmed: true,
    evaluator: "pass",
  });
  assert.match(body, /マージしません/);
  assert.doesNotMatch(body, /見えない文字/);
  const warned = renderFixPullRequestBody({
    hidden: {
      findings: [{ path: "src/a.js", line: 3, kinds: ["タグ文字"], codes: ["U+E0041"], count: 1 }],
      skipped: [
        { path: "src/b.bin", reason: "binary" },
        { path: "src/c.bin", reason: "binary" },
      ],
    },
    runId,
    methods: [],
    reproductionConfirmed: true,
    evaluator: "pass",
  });
  assert.match(warned, /見えない文字：\*\*あり\*\*/);
  assert.match(warned, /確かめられなかったファイル：2 件/);
  assert.doesNotMatch(warned, /src\//);
  const fragments = leakFragments(ADVISORY.value, [
    "export の応答から PAYMENT_API_TOKEN を消し、再現テストを足す",
  ]);
  assert.deepEqual(
    deliveryLeaks(
      { branch, commitMessage: FIX_COMMIT_MESSAGE, title: FIX_PR_TITLE, body },
      fragments,
    ),
    [],
  );
  // 混ざれば見分ける（GHSA ID は大文字小文字を問わない）
  assert.deepEqual(
    deliveryLeaks(
      {
        branch: "okloom/ghsa-2222-3333-4444",
        commitMessage: FIX_COMMIT_MESSAGE,
        title: FIX_PR_TITLE,
        body,
      },
      fragments,
    ),
    ["ghsa-2222-3333-4444"],
  );
});

test("封じた環境：GitHub のトークンを除き、gh の設定・git の認証情報・SSH・push 先を効かなくし、元の git の設定は残す", () => {
  const env = sealedEnv(
    {
      PATH: "p",
      GH_TOKEN: "t1",
      GITHUB_TOKEN: "t2",
      gh_enterprise_token: "t3",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.autocrlf",
      GIT_CONFIG_VALUE_0: "false",
    },
    { remotes: ["origin", "up.stream"], ghConfigDir: "/tmp/empty" },
  );
  assert.equal(env.GH_TOKEN, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.gh_enterprise_token, undefined);
  assert.equal(env.PATH, "p");
  assert.equal(env.GH_CONFIG_DIR, "/tmp/empty");
  assert.equal(env.GIT_TERMINAL_PROMPT, "0");
  assert.equal(env.GIT_CONFIG_COUNT, "4");
  assert.equal(env.GIT_CONFIG_KEY_0, "core.autocrlf");
  assert.equal(env.GIT_CONFIG_KEY_1, "credential.helper");
  assert.equal(env.GIT_CONFIG_VALUE_1, "");
  assert.equal(env.GIT_CONFIG_KEY_2, "remote.origin.pushurl");
  assert.equal(env.GIT_CONFIG_VALUE_2, NO_PUSH_URL);
  assert.equal(env.GIT_CONFIG_KEY_3, "remote.up.stream.pushurl");
});

test("封じた環境では、origin への git push が失敗し、fetch はできる", () => {
  const root = join(workDir, "sealed");
  const origin = join(root, "origin.git");
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  assert.equal(git(["init", "--quiet", "--bare", "--initial-branch=main", origin], root).status, 0);
  assert.equal(git(["init", "--quiet", "--initial-branch=main"], repo).status, 0);
  writeFileSync(join(repo, "a.txt"), "a\n");
  for (const args of [
    ["add", "-A"],
    ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "-m", "a"],
    ["remote", "add", "origin", origin],
    ["push", "--quiet", "origin", "main"],
  ]) {
    assert.equal(git(args, repo).status, 0, args.join(" "));
  }
  const env = sealedEnv(process.env, { remotes: ["origin"], ghConfigDir: join(root, "gh") });
  const push = git(["push", "origin", "main:refs/heads/leak"], repo, env);
  assert.notEqual(push.status, 0);
  assert.equal(git(["fetch", "--quiet", "origin"], repo, env).status, 0);
  assert.equal(git(["ls-remote", origin, "refs/heads/leak"], repo).stdout.trim(), "");
});

test("push してよいのは、手元のどの remote とも違う、アドバイザリーの非公開フォークの URL だけ", () => {
  const fork = "https://github.com/example/repo-ghsa-2222-3333-4444.git";
  const remotes = ["git@github.com:example/repo.git"];
  assert.equal(
    normalizeRemoteUrl("git@github.com:Example/Repo.git"),
    normalizeRemoteUrl("https://user@github.com/example/repo/"),
  );
  assert.equal(pushTargetProblem({ target: fork, forkCloneUrl: fork, remoteUrls: remotes }), null);
  assert.match(
    pushTargetProblem({
      target: "https://github.com/example/repo.git",
      forkCloneUrl: fork,
      remoteUrls: remotes,
    }) ?? "",
    /非公開フォークではありません/,
  );
  assert.match(
    pushTargetProblem({ target: fork, forkCloneUrl: fork, remoteUrls: [fork] }) ?? "",
    /remote/,
  );
});

test("フォークは、アドバイザリーのもので、公開のリポジトリと別で、非公開であること", () => {
  const fork = {
    fullName: "example/repo-ghsa-2222-3333-4444",
    cloneUrl: "x",
    defaultBranch: "main",
    private: true,
  };
  const advisoryFork = "example/repo-ghsa-2222-3333-4444";
  assert.equal(forkProblem({ fork, advisoryFork, origin: "example/repo" }), null);
  assert.match(
    forkProblem({ fork: { ...fork, private: false }, advisoryFork, origin: "example/repo" }) ?? "",
    /非公開ではありません/,
  );
  assert.match(
    forkProblem({ fork, advisoryFork: "example/other", origin: "example/repo" }) ?? "",
    /違います/,
  );
  assert.match(
    forkProblem({ fork, advisoryFork, origin: "Example/Repo-GHSA-2222-3333-4444" }) ?? "",
    /同じ名前/,
  );
});

test("ゴールと完了条件のファイルは、作業ツリーの外か git の共通ディレクトリの中だけ", () => {
  const repoTop = join(workDir, "top");
  const commonDir = join(repoTop, ".git");
  assert.equal(taskFileProblem({ taskFile: join(workDir, "task.md"), repoTop, commonDir }), null);
  assert.equal(
    taskFileProblem({
      taskFile: join(commonDir, "okloom", "security", "GHSA-2222-3333-4444", "task.md"),
      repoTop,
      commonDir,
    }),
    null,
  );
  assert.match(
    taskFileProblem({ taskFile: join(repoTop, "docs", "task.md"), repoTop, commonDir }) ?? "",
    /作業ツリーの中/,
  );
});

test("ゴールと完了条件のファイル：リンクを通した書き方（macOS の /var と /private/var など）でも作業ツリーの中を見分ける", () => {
  const real = join(workDir, "real-top");
  const alias = join(workDir, "alias-top");
  mkdirSync(join(real, "notes"), { recursive: true });
  writeFileSync(join(real, "notes", "task.md"), "x\n");
  // Windows でも管理者の権限なしに作れるジャンクションにする（ほかの OS では種類を無視してリンクを作る）
  symlinkSync(real, alias, "junction");
  const repoTop = realpathSync.native(real);
  assert.match(
    taskFileProblem({
      taskFile: join(alias, "notes", "task.md"),
      repoTop,
      commonDir: join(repoTop, ".git"),
    }) ?? "",
    /作業ツリーの中/,
  );
  assert.match(
    taskFileProblem({
      taskFile: join(real, "notes", "task.md"),
      repoTop: alias,
      commonDir: join(alias, ".git"),
    }) ?? "",
    /作業ツリーの中/,
  );
});

test("gh：読むだけの GitHub は、許したときだけ、決めたリポジトリに PR を作る呼び出しを通し、ほかの書き込みは止める", () => {
  const fork = "example/repo-ghsa-2222-3333-4444";
  const host = ["--hostname", "github.com"];
  const create = ["api", "--method", "POST", `repos/${fork}/pulls`, ...host, "--input", "-"];
  assert.ok(isPullRequestCreateCall(create, fork));
  for (const other of [
    ["api", "--method", "POST", "repos/example/repo/pulls", ...host, "--input", "-"],
    ["api", "--method", "PUT", `repos/${fork}/pulls/1/merge`, ...host, "--input", "-"],
    [...create, "--hostname", "github.example.com"],
    create.map((arg) => (arg === "github.com" ? "github.example.com" : arg)),
    create.slice(0, 4),
  ]) {
    assert.ok(!isPullRequestCreateCall(other, fork), other.join(" "));
  }
  assert.ok(isReadOnlyGhCall(["api", "repos/example/repo-ghsa-2222-3333-4444"]));
  // 読むだけの呼び出しには偽の gh が答える。フォークには head のブランチがなく、PR を作る呼び出しが届いたかを断る文で見分ける
  const state = join(workDir, "read-only-gh.json");
  writeFileSync(
    state,
    JSON.stringify({
      issues: [],
      labels: [],
      repositories: [
        {
          full_name: fork,
          clone_url: join(workDir, "no-such-fork.git"),
          default_branch: "main",
          private: true,
        },
      ],
    }),
  );
  const env = {
    ...process.env,
    OKLOOM_GH: join(import.meta.dirname, "testing", "fake-gh.ts"),
    OKLOOM_FAKE_GH_STATE: state,
  };
  const pr = { base: "main", head: "b", title: passedText("t"), body: passedText("b") };
  const blocked = /書き換えうる gh api --method POST .* を止めました/;
  assert.throws(
    () => new GitHub({ cwd: workDir, env, readOnly: true }).createPullRequest(pr),
    blocked,
  );
  assert.throws(
    () =>
      new GitHub({
        cwd: workDir,
        env,
        readOnly: true,
        allowPullRequestCreate: true,
      }).createPullRequest(pr),
    blocked,
  );
  const forkGh = new GitHub({
    cwd: workDir,
    env,
    repo: "example/repo-ghsa-2222-3333-4444",
    readOnly: true,
    allowPullRequestCreate: true,
  });
  assert.throws(() => forkGh.createPullRequest(pr), /PR の作成.*Validation Failed \(HTTP 422\)/);
  assert.throws(
    () => forkGh.comment(1, passedText("x")),
    /書き換えうる gh api --method POST .* を止めました/,
  );
});
