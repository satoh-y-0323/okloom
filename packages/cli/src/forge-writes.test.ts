/**
 * 人に回す後始末（forge-writes.ts）と、ランナー自身の失敗の知らせ（run.ts の reportRunFailure）を、決まった回数だけ失敗する
 * 置き場所で確かめる（docs/decisions.md「#468」）
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Forge, ForgeError, type PullRequestView } from "./forge.ts";
import {
  commentOnce,
  labelHint,
  readAgain,
  refuseIssue,
  settleIssue,
  settlePullRequest,
} from "./forge-writes.ts";
import type { RunRecord } from "./records.ts";
import { reportRunFailure } from "./run.ts";

type Name =
  | "editLabels"
  | "comment"
  | "issueComments"
  | "viewPullRequest"
  | "addPullRequestLabels"
  | "commentPullRequest";

/**
 * fail に書いた回数だけ、その操作を失敗させる。lost なら、コメントは書けたのに返事だけが失われたことにする
 */
function fakeForge(
  fail: Partial<Record<Name, number>> = {},
  options: { lost?: boolean; complete?: boolean; view?: Partial<PullRequestView> } = {},
) {
  const left = { ...fail };
  const calls: string[] = [];
  const comments: string[] = [];
  const act = (name: Name, detail: string): void => {
    calls.push(`${name} ${detail}`.trim());
    const count = left[name] ?? 0;
    if (count === 0) return;
    left[name] = count - 1;
    throw new ForgeError(`${name} が失敗`);
  };
  const forge = {
    labelFix: (target: object) => `fix ${JSON.stringify(target)}`,
    editLabels: (issue: number, change: { add?: string[]; remove?: string[] }) =>
      act("editLabels", `${issue} +${change.add ?? ""} -${change.remove ?? ""}`),
    comment: (_issue: number, body: string) => {
      if (options.lost === true) comments.push(body);
      act("comment", "");
      if (options.lost !== true) comments.push(body);
    },
    issueComments: () => {
      act("issueComments", "");
      return { comments: comments.map((body) => ({ body })), complete: options.complete ?? true };
    },
    viewPullRequest: () => {
      act("viewPullRequest", "");
      return { state: "OPEN", labels: [], ...options.view };
    },
    addPullRequestLabels: (_url: string, labels: string[]) =>
      act("addPullRequestLabels", labels.join(",")),
    commentPullRequest: (_url: string, body: string) => {
      act("commentPullRequest", "");
      comments.push(body);
    },
  } as unknown as Forge;
  return { forge, calls, comments };
}

const notice = { runId: "run-1", kind: "hand-off" } as const;
const labels = { add: ["okloom:needs-human"], remove: ["okloom:in-progress"] };
const LABELS = "editLabels 7 +okloom:needs-human -okloom:in-progress";
const url = "https://example.invalid/o/r/pull/9";

test("Issue の後始末：コメントとラベルを別々に試み、残ったものと直すコマンドを示す（#468）", () => {
  // コメントが書けなくても、ラベルは変える
  const noComment = fakeForge({ comment: 2 });
  const errors: string[] = [];
  const warn = (text: string) => void errors.push(text);
  assert.equal(settleIssue(noComment.forge, 7, { body: "本文", labels, notice }, warn), true);
  assert.deepEqual(noComment.calls, ["comment", "issueComments", "comment", LABELS]);
  assert.match(errors.join(""), /Issue #7 にコメントを書けませんでした: comment が失敗/);
  assert.doesNotMatch(errors.join(""), /直し方/);

  // ラベルは 3 回目に通れば直ったとする
  const twice = fakeForge({ editLabels: 2 });
  assert.equal(settleIssue(twice.forge, 7, { body: "本文", labels, notice }, assert.fail), true);
  assert.deepEqual(twice.calls, ["comment", LABELS, LABELS, LABELS]);

  // 3 回とも落ちれば、コメントは残し、直すコマンドを示す
  errors.length = 0;
  const noLabel = fakeForge({ editLabels: 9 });
  assert.equal(settleIssue(noLabel.forge, 7, { body: "本文", labels, notice }, warn), false);
  assert.equal(noLabel.calls.length, 4);
  assert.equal(noLabel.comments.length, 1);
  assert.match(errors.join(""), / {2}直し方: fix \{"issue":7\}\n$/);
  // 置き場所がコマンドを言えなければ、足すものと外すものを書く
  assert.equal(
    labelHint({ labelFix: () => null }, { issue: 7 }, labels),
    "  直し方: okloom:needs-human を付ける、okloom:in-progress を外す\n",
  );
});

test("コメント：返事だけが失われていれば書き直さず、ないと確かめられたときだけあと 1 回書く。見分けは実行 ID と種類の両方（#468）", () => {
  const lost = fakeForge({ comment: 1 }, { lost: true });
  assert.equal(commentOnce(lost.forge, 7, "本文", notice), null);
  assert.deepEqual(lost.calls, ["comment", "issueComments"]);

  // 同じ実行の別の知らせと、別の実行の同じ知らせは、書けた証拠にしない
  const other = fakeForge();
  commentOnce(other.forge, 7, "本文", { ...notice, kind: "stopped" });
  commentOnce(other.forge, 7, "本文", { ...notice, runId: "run-2" });
  const retried = fakeForge({ comment: 1 });
  retried.comments.push(...other.comments);
  assert.equal(commentOnce(retried.forge, 7, "本文", notice), null);
  assert.equal(retried.comments.length, 3);

  // 読めない・一覧が全部でないときは、二重に書かない
  for (const unsure of [
    fakeForge({ comment: 1, issueComments: 1 }),
    fakeForge({ comment: 1 }, { complete: false }),
  ]) {
    assert.match(commentOnce(unsure.forge, 7, "本文", notice)?.message ?? "", /comment が失敗/);
    assert.deepEqual(unsure.calls, ["comment", "issueComments"]);
  }
  // 置き場所の失敗でない例外は隠さない
  const broken = { ...fakeForge().forge, comment: () => assert.fail("不具合") };
  assert.throws(() => commentOnce(broken, 7, "本文", notice), /不具合/);
});

test("取り込みを断る：ラベルが付いたときだけコメントし、付かなければ投げて Issue を元のまま残す（#468）", () => {
  const ok = fakeForge({ comment: 9 });
  const errors: string[] = [];
  const warn = (text: string) => void errors.push(text);
  refuseIssue(ok.forge, 7, { body: "本文", runId: "r" }, warn);
  assert.equal(ok.calls[0], "editLabels 7 +okloom:needs-human -");
  assert.match(errors.join(""), /理由のコメントを書けませんでした/);
  const unlabeled = fakeForge({ editLabels: 9 });
  assert.throws(
    () => refuseIssue(unlabeled.forge, 7, { body: "本文", runId: "r" }, warn),
    ForgeError,
  );
  assert.equal(unlabeled.calls.includes("comment"), false);
});

test("PR の後始末：印とコメントを別々に試みる。読む操作は合計 3 回まで（#468）", () => {
  const f = fakeForge({ addPullRequestLabels: 9 });
  const errors: string[] = [];
  settlePullRequest(f.forge, url, "本文", (text) => void errors.push(text));
  assert.deepEqual(f.comments, ["本文"]);
  assert.match(errors.join(""), /直し方: fix \{"pullRequest":"\S+\/9"\}/);

  let reads = 0;
  const read = (failures: number) => () => {
    reads += 1;
    if (reads <= failures) throw new ForgeError("読めない");
    return "読めた";
  };
  assert.equal(readAgain(read(2)), "読めた");
  reads = 0;
  assert.throws(() => readAgain(read(3)), /読めない/);
  assert.equal(reads, 3);
});

test("ランナー自身の失敗：PR がなければ Issue を、あれば PR を理由付きで人に回す。マージの結末が決まっているか、PR が開いていなければ何も書かない（#467・#468）", () => {
  const record = (change: Partial<RunRecord> = {}): RunRecord =>
    ({
      runId: "run-1",
      branch: "okloom/issue-7-run-1",
      issue: { number: 7 },
      pullRequest: null,
      merge: null,
      ...change,
    }) as RunRecord;
  const report = (
    f: ReturnType<typeof fakeForge>,
    change: Partial<RunRecord> = {},
    told = false,
  ): void =>
    reportRunFailure({
      forge: f.forge,
      record: record(change),
      reason: "証拠が前の試行のままです",
      told,
      output: { stdout: () => {}, stderr: () => {} },
    });
  const issue = fakeForge();
  report(issue);
  assert.deepEqual(issue.calls, ["comment", LABELS]);
  assert.match(issue.comments[0] ?? "", /人に回しました（実行 ID `run-1`）[\s\S]*証拠が前の試行/);

  const pr = fakeForge();
  report(pr, { pullRequest: url });
  assert.deepEqual(pr.calls, [
    "viewPullRequest",
    "addPullRequestLabels okloom:needs-review",
    "commentPullRequest",
  ]);
  assert.match(pr.comments[0] ?? "", /自動マージしません（実行 ID `run-1`）/);

  // この実行がもう PR に知らせていれば、印が付いていなくても 2 つ目を書かない
  const told = fakeForge();
  report(told, { pullRequest: url }, true);
  assert.deepEqual(told.calls, []);

  const merged = fakeForge({}, { view: { state: "MERGED" } });
  report(merged, { pullRequest: url });
  assert.deepEqual(merged.calls, ["viewPullRequest"]);
  const unknown = fakeForge();
  report(unknown, { pullRequest: url, merge: { status: "unknown" } as RunRecord["merge"] });
  assert.deepEqual(unknown.calls, []);
});
