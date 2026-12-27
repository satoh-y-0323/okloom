/**
 * `okloom run` の自動マージ（merge.ts）の E2E のうち、自動マージで PR をマージするまで：進んだベースの取り込みと ①② のやり直し・CI が来るはずか・既定でないベースブランチ。
 * 共通の準備は testing/merge-e2e-fixture.ts にある。
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_MODES } from "./config.ts";
import { runsDirOf } from "./records.ts";
import { cliEntry as entry } from "./testing/cli-run.ts";
import {
  evaluator,
  fixture,
  git,
  issueOf,
  projectFiles,
  runOf,
  runSync,
  worker,
} from "./testing/merge-e2e-fixture.ts";
import { pastRun, writePastRun } from "./testing/past-runs.ts";
import { parseVerificationTrailers } from "./verification.ts";

test("合格：進んだベースを merge で取り込んで ①② を回し直し、来るはずの CI のチェックが遅れて現れても終わるまで待ってからマージし（M7 #244）、マージ後のベースでも回す", () => {
  assert.ok(existsSync(entry), `${entry} がありません。先に npm run build を実行してください`);
  const f = fixture("pass", {
    ".github/workflows/ci.yml":
      "name: CI\non:\n  pull_request:\n  push:\n    branches: [main]\njobs: {}\n",
    ".github/workflows/release.yml": "name: Release\non:\n  push:\n    tags: ['v*']\njobs: {}\n",
  });
  const side = f.sideCommit({ "app/src/other.txt": "other\n" });
  // GitHub がチェックを遅れて登録する：必須チェック build は 1 回目の pr view では無く、ワークフロー CI の
  // チェック test は 3 回目まで無く、5 回目までは動いている
  f.gh(
    [issueOf(1)],
    [
      { name: "build", conclusion: "SUCCESS", hiddenViews: 1 },
      { name: "test", conclusion: "SUCCESS", workflow: "CI", hiddenViews: 3, pendingViews: 5 },
    ],
    { rulesetChecks: ["build"] },
  );
  // 過去の実行の時間（#466）：この実行の速さによらず、新しい側の中央値が古い側より延びている
  for (const n of [1, 2, 3, 4, 5]) {
    const ms = n <= 3 ? 1_000 : 10_000_000;
    writePastRun(runsDirOf(f.user), pastRun({ n, checkMs: ms, e2eMs: ms }));
  }
  const result = runSync(f, "app", [worker("ok", [f.pushSide()]), evaluator]);
  assert.equal(result.status, 0, result.detail);
  assert.match(result.stdout, /承認判定：自動マージしてよい/, result.detail);
  assert.match(
    result.stdout,
    /自動マージ 1 巡目：ベース（[0-9a-f]{7}）を取り込みました/,
    result.detail,
  );
  const waits = [
    "CI が来るはずなので、そろって終わるまで待ちます",
    "必須チェックが現れるのを待っています: build",
    "ワークフローの実行が現れるのを待っています: CI",
    "CI のチェックを待っています: test",
    "PR をマージしました",
  ].map((text) => result.stdout.indexOf(text));
  assert.ok(
    waits.every((at, i) => at >= 0 && (i === 0 || at > (waits[i - 1] ?? 0))),
    result.detail,
  );
  assert.match(result.stdout, /マージ後のベースブランチは検証ゲートに合格しました/, result.detail);

  // ふつうの成功では、マージの後の PR の読み直しは 1 回だけ（#467）
  const firstCalls = f.calls().map((args) => args.slice(0, 2).join(" "));
  const views = firstCalls
    .slice(firstCalls.indexOf("pr merge"))
    .filter((call) => call === "pr view");
  assert.equal(views.length, 1, result.detail);

  const run = runOf(f, 1);
  const main = f.remoteMain();
  const [pr] = f.state().pullRequests ?? [];
  assert.ok(pr);

  // PR のブランチ：判定したコミットにベースを merge で取り込んだコミット（rebase も force push もしない）
  const prHead = git(["rev-parse", `refs/heads/${run.branch}`], f.remote);
  const judged = run.attempts.at(-1)?.headCommit;
  assert.deepEqual(
    git(["rev-list", "--parents", "-n", "1", prHead], f.remote).split(" ").slice(1),
    [judged, side],
  );

  // マージ：squash で 1 つのコミットになり、親はベース、中身は両方の変更。実行 ID の印が残る
  assert.equal(git(["rev-parse", `${main}^`], f.remote), side);
  assert.equal(git(["show", `${main}:app/src/value.txt`], f.remote), "ok");
  assert.equal(git(["show", `${main}:app/src/other.txt`], f.remote), "other");
  // 検証の記録（M2 #59）：squash のコミットに、PR の本文と同じトレーラーを書く
  assert.deepEqual(parseVerificationTrailers(git(["log", "-1", "--format=%B", main], f.remote)), {
    runId: run.runId,
    methods: ["tests", "e2e", "evaluator"],
    modes: DEFAULT_MODES,
    observed: [],
  });
  assert.deepEqual(
    parseVerificationTrailers(git(["log", "-1", "--format=%(trailers)", main], f.remote)),
    parseVerificationTrailers(pr.body),
  );
  assert.ok(
    f
      .calls()
      .some((args) =>
        args.join(" ").startsWith(`pr merge ${pr.url} --squash --match-head-commit ${prHead}`),
      ),
  );
  // マージしたのは、チェックが現れて終わった後（5 回目より後の pr view の後）
  const calls = f.calls().map((args) => args.slice(0, 2).join(" "));
  const mergedAt = calls.indexOf("pr merge");
  assert.ok(mergedAt > 0, result.detail);
  assert.ok(
    calls.slice(0, mergedAt).filter((call) => call === "pr view").length > 5,
    calls.join("\n"),
  );
  assert.ok(calls.slice(0, mergedAt).includes("run list"), calls.join("\n"));
  assert.equal(pr.state, "MERGED");
  assert.deepEqual(pr.labels, []);
  // テストの時間が延びていても、PR に示すだけで、承認判定・ラベル・終了コード・マージは変わらない（#466）
  assert.equal(pr.body.match(/\*\*前より延びています\*\*/g)?.length, 2, result.detail);
  assert.equal(f.state().issues.find((i) => i.number === 1)?.state, "CLOSED");

  // 記録：1 巡でマージし、取り込んだ後とマージ後の ①② はどちらも合格
  assert.equal(run.status, "pr_created");
  assert.equal(run.commits.length, 1);
  const merge = run.merge;
  assert.ok(merge);
  assert.equal(merge.status, "merged");
  assert.equal(merge.reason, null);
  assert.equal(merge.mergeCommit, main);
  assert.equal(merge.rounds.length, 1);
  // CI が来るはずと決めた根拠（M7 #244）
  const ci = merge.rounds[0]?.ci;
  assert.equal(ci?.verdict, "expected");
  assert.deepEqual(ci?.requiredChecks, ["build"]);
  assert.deepEqual(ci?.workflows, ["CI"]);
  assert.match(
    ci?.reasons.join("\n") ?? "",
    /ワークフロー CI（\.github\/workflows\/ci\.yml）が pull_request で動きます/,
  );
  assert.deepEqual(
    { ...merge.rounds[0], gate: merge.rounds[0]?.gate?.ok, ci: undefined },
    {
      round: 1,
      base: side,
      commit: prHead,
      gate: true,
      approval: { autoMerge: true, hits: [], changedFiles: 1, changedLines: 2 },
      outcome: "merged",
      ci: undefined,
      error: null,
    },
  );
  assert.equal(merge.afterMerge?.commit, main);
  assert.equal(merge.afterMerge?.gate?.ok, true);
  assert.equal(merge.afterMerge?.issue, null);
  const runDir = join(runsDirOf(f.user), run.runId);
  assert.ok(existsSync(join(runDir, "merge-1", "gate.json")));
  assert.ok(existsSync(join(runDir, "after-merge", "gate.json")));
  assert.match(
    readFileSync(join(runDir, "merge-1", "evidence", "evidence", "result.txt"), "utf8"),
    /other\.txt=other/,
  );

  // 順番の印は残らない。利用者の作業ツリーは変わらない
  assert.equal(existsSync(join(runsDirOf(f.user), "..", "merge.lock")), false);
  assert.equal(git(["status", "--porcelain"], f.user), "");
});

// 親のキーと同じ字下げで書いたリスト（#453）
const SAME_INDENT_CI =
  "name: CI\non:\n  push:\n    branches:\n    - main\n  pull_request:\n    branches:\n    - main\njobs: {}\n";

test("CI の定義の書き方：リストを親と同じ字下げで書いたワークフローでも、遅れて現れるチェックが合格するまで待ってからマージする（#453）", () => {
  const f = fixture("ci-same-indent", { ".github/workflows/ci.yml": SAME_INDENT_CI });
  f.gh(
    [issueOf(1)],
    [{ name: "test", conclusion: "SUCCESS", workflow: "CI", hiddenViews: 3, pendingViews: 5 }],
  );
  const result = runSync(f, "app", [worker("ok"), evaluator]);
  assert.equal(result.status, 0, result.detail);
  const merge = runOf(f, 1).merge;
  assert.equal(merge?.rounds[0]?.ci?.verdict, "expected", result.detail);
  assert.deepEqual(merge?.rounds[0]?.ci?.workflows, ["CI"]);
  assert.match(result.stdout, /ワークフローの実行が現れるのを待っています: CI/, result.detail);
  assert.equal(merge?.status, "merged", result.detail);
  // マージしたのは、チェックが現れて終わった後（5 回目より後の pr view の後）
  const calls = f.calls().map((args) => args.slice(0, 2).join(" "));
  const mergedAt = calls.indexOf("pr merge");
  assert.ok(mergedAt > 0, result.detail);
  assert.ok(
    calls.slice(0, mergedAt).filter((call) => call === "pr view").length > 5,
    calls.join("\n"),
  );
});

test("CI の定義の書き方：リストを親と同じ字下げで書いたワークフローで、遅れて現れたチェックが不合格なら、マージせずに人に回す（#453）", () => {
  const f = fixture("ci-same-indent-failed", { ".github/workflows/ci.yml": SAME_INDENT_CI });
  f.gh(
    [issueOf(1)],
    [{ name: "test", conclusion: "FAILURE", workflow: "CI", hiddenViews: 3, pendingViews: 5 }],
  );
  const before = f.remoteMain();
  const result = runSync(f, "app", [worker("ok"), evaluator]);
  assert.equal(result.status, 0, result.detail);
  const merge = runOf(f, 1).merge;
  assert.equal(merge?.status, "needs_review", result.detail);
  assert.equal(merge?.rounds[0]?.outcome, "checks_failed", result.detail);
  assert.equal(merge?.rounds[0]?.ci?.verdict, "expected");
  assert.equal(f.remoteMain(), before);
  assert.ok(!f.calls().some((args) => args[0] === "pr" && args[1] === "merge"));
  assert.deepEqual(f.state().pullRequests?.[0]?.labels, ["okloom:needs-review"]);
});

test("作業ブランチへの push で動く CI：遅れて現れても、合格すれば待ってからマージし、不合格ならマージせずに人に回す（#453）", () => {
  for (const conclusion of ["SUCCESS", "FAILURE"] as const) {
    const f = fixture(`ci-push-${conclusion.toLowerCase()}`, {
      ".github/workflows/ci.yml": "name: CI\non: push\njobs: {}\n",
    });
    f.gh(
      [issueOf(1)],
      [
        {
          name: "test",
          conclusion,
          workflow: "CI",
          event: "push",
          hiddenViews: 3,
          pendingViews: 5,
        },
      ],
    );
    const before = f.remoteMain();
    const result = runSync(f, "app", [worker("ok"), evaluator]);
    assert.equal(result.status, 0, result.detail);
    const merge = runOf(f, 1).merge;
    assert.equal(merge?.rounds[0]?.ci?.verdict, "expected", result.detail);
    assert.deepEqual(merge?.rounds[0]?.ci?.pushWorkflows, ["CI"]);
    assert.match(result.stdout, /ワークフローの実行が現れるのを待っています: CI/, result.detail);
    if (conclusion === "SUCCESS") {
      assert.equal(merge?.status, "merged", result.detail);
      continue;
    }
    assert.equal(merge?.status, "needs_review", result.detail);
    assert.equal(merge?.rounds[0]?.outcome, "checks_failed", result.detail);
    assert.equal(f.remoteMain(), before);
    assert.ok(!f.calls().some((args) => args[0] === "pr" && args[1] === "merge"));
  }
});

test("ベースにある CI の定義が PR のコミットにない：ほかの CI が合格しても、マージせずに消えたファイルの名前を付けて人に回す（#453）", () => {
  const f = fixture("ci-removed", {
    ...projectFiles(".", "example:app"),
    Jenkinsfile: "pipeline {}\n",
  });
  f.gh([issueOf(1)], [{ name: "lint", conclusion: "SUCCESS" }]);
  const before = f.remoteMain();
  const base = worker("ok");
  const removing = {
    ...base,
    commands: [["git", "rm", "--quiet", "Jenkinsfile"], ...(base.commands ?? [])],
  };
  const result = runSync(f, ".", [removing, evaluator]);
  assert.equal(result.status, 0, result.detail);
  const merge = runOf(f, 1).merge;
  assert.equal(merge?.status, "needs_review", result.detail);
  assert.equal(merge?.rounds[0]?.outcome, "escalated", result.detail);
  assert.deepEqual(merge?.rounds[0]?.ci?.removed, ["Jenkinsfile"]);
  assert.match(merge?.reason ?? "", /Jenkinsfile/);
  const [pr] = f.state().pullRequests ?? [];
  assert.deepEqual(pr?.labels, ["okloom:needs-review"]);
  assert.match(pr?.comments?.at(-1) ?? "", /Jenkinsfile/);
  assert.equal(f.remoteMain(), before);
  assert.ok(!f.calls().some((args) => args[0] === "pr" && args[1] === "merge"));
});

test("CI が来るかが分からない：必須チェックが読めず、チェックが現れないまま上限を過ぎたら、マージせずに人に回す（M7 #244）", () => {
  const f = fixture("ci-unknown");
  // GitHub がチェックを登録しないまま（待つものが起きない）。待ちは状態では終わらず、上限に届くことそのものを確かめる
  // ので、安全の上限（MERGE_SAFETY_TIMEOUT_MS）を使わず短い上限を渡す。どの長さでも結果は変わらない（#361）
  f.gh([issueOf(1)], [], { branchUnreadable: true });
  const result = runSync(f, "app", [worker("ok"), evaluator], [], {
    OKLOOM_MERGE_TIMEOUT_MS: "1000",
  });
  assert.match(
    result.stdout,
    /CI が来るかが分からないので、チェックが現れるまで待ちます/,
    result.detail,
  );
  assert.match(result.stdout, /HTTP 403/, result.detail);
  assert.match(
    result.stdout,
    /自動マージをやめ、PR を人に回します: マージできる状態になるのを時間の上限/,
    result.detail,
  );
  const [pr] = f.state().pullRequests ?? [];
  assert.equal(pr?.state ?? "OPEN", "OPEN");
  assert.deepEqual(pr?.labels, ["okloom:needs-review"]);
  assert.ok(!f.calls().some((args) => args[0] === "pr" && args[1] === "merge"));
  const merge = runOf(f, 1).merge;
  assert.equal(merge?.status, "needs_review");
  assert.equal(merge?.rounds[0]?.outcome, "timeout");
  assert.equal(merge?.rounds[0]?.ci?.verdict, "unknown");
});

test("既定でないベースブランチ：来ないはずの CI でも付いているチェックは待ってからマージし（M7 #244）、GitHub が Closes で閉じない Issue を、自動マージの後に Okloom がコメントして閉じる（M2 #62）。マージの返事だけが失敗しても、PR を読み直して同じところまで進む（#467）", () => {
  const f = fixture("non-default-base");
  git(["push", "--quiet", "origin", "main:trial"], f.user);
  f.gh([issueOf(1)], [{ name: "ci", conclusion: "SUCCESS", pendingViews: 2 }], {
    loseMergeReply: { stderr: "HTTP 502: Bad Gateway", failNextViews: 1 },
  });
  const result = runSync(f, "app", [worker("ok"), evaluator], ["--base", "trial"]);
  assert.equal(result.status, 0, result.detail);
  assert.match(result.stdout, /PR をマージしました/, result.detail);
  // CI が来るはずか（M7 #244）：保護もワークフローもないので来ないはず。付いていたチェックは待った
  assert.match(result.stdout, /CI は来ないはずなので、待たずに進みます/, result.detail);
  assert.match(result.stdout, /CI のチェックを待っています: ci/, result.detail);
  assert.match(result.stdout, /Issue #1 を閉じました/, result.detail);
  const run = runOf(f, 1);
  assert.equal(run.merge?.status, "merged");
  // 失敗で返ったマージは 1 回だけ。失敗の文を残し、マージのコミットとマージ後の検証はいつもどおり
  assert.equal(f.calls().filter((args) => args[0] === "pr" && args[1] === "merge").length, 1);
  assert.match(run.merge?.rounds.at(-1)?.error ?? "", /gh pr merge .*HTTP 502/);
  const trial = git(["rev-parse", "refs/heads/trial"], f.remote);
  assert.equal(run.merge?.mergeCommit, trial);
  assert.equal(run.merge?.afterMerge?.gate?.ok, true, result.detail);
  assert.deepEqual(f.state().pullRequests?.[0]?.labels ?? [], []);
  assert.equal(run.merge?.rounds[0]?.ci?.verdict, "none");
  assert.equal(git(["show", "refs/heads/trial:app/src/value.txt"], f.remote), "ok");
  const issue = f.state().issues.find((i) => i.number === 1);
  assert.equal(issue?.state, "CLOSED");
  assert.match(issue?.comments?.at(-1) ?? "", /既定のブランチではない/);
});
