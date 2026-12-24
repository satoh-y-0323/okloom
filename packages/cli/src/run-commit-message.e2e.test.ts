/**
 * 作業役のコミットのメッセージに手元の絶対パスが入っていたら、push せずに作業役に直させ、直らなければ人に回すことを
 * `okloom run` で確かめる（docs/decisions.md「#440」）。共通の準備は testing/run-e2e-fixture.ts にある。
 */
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readRunRecords, runsDirOf } from "./records.ts";
import type { FakeRun } from "./testing/fake-claude.ts";
import {
  evaluator,
  git,
  issueOf,
  remote,
  remoteBranches,
  scenario,
  user,
  worker,
} from "./testing/run-e2e-fixture.ts";

const LOCAL = join(homedir(), "work", "note.txt");
const outcomesOf = (issue: number) =>
  readRunRecords(runsDirOf(user))
    .runs.find((r) => r.run.issue.number === issue)
    ?.run.attempts.map((a) => a.outcome);
const amended = (message: string): FakeRun => ({
  ...worker("ok"),
  commands: [["git", "commit", "--amend", "--quiet", "-m", message]],
});
const first: FakeRun = {
  ...worker("ok"),
  commands: [
    ["git", "add", "-A"],
    ["git", "commit", "--quiet", "-m", `value を直す\n\n${LOCAL} を参考にした`],
  ],
};

test("コミットのメッセージに手元のパスがあれば、検証の前に作業役に直させ、直ったものだけを push する", () => {
  const s = scenario(
    "commit-message",
    [issueOf(440, "value を ok にする")],
    [first, amended("value を ok にする"), evaluator(true)],
  );
  const result = s.run("--no-merge");
  assert.equal(result.status, 0, result.detail);
  assert.deepEqual(outcomesOf(440), ["commit_message_failed", "passed"], result.detail);
  const branch = remoteBranches()
    .split("\n")
    .find((line) => line.includes("issue-440-"))
    ?.split(" ")[0];
  assert.ok(branch, result.detail);
  const messages = git(["log", "--format=%B", branch], remote);
  assert.match(messages, /value を ok にする/, result.detail);
  assert.ok(!messages.includes(LOCAL), messages);
});

test("直らなければ push せずに人に回し、コメントにもパスを出さない", () => {
  const s = scenario(
    "commit-message-human",
    [issueOf(441, "value を ok にする")],
    [first, amended("Fixes #7"), amended("@octocat の案で直す")],
  );
  const result = s.run("--no-merge");
  assert.notEqual(result.status, 0, result.detail);
  assert.deepEqual(
    outcomesOf(441),
    ["commit_message_failed", "commit_message_failed", "commit_message_failed"],
    result.detail,
  );
  assert.doesNotMatch(remoteBranches(), /issue-441-/, result.detail);
  const comments = JSON.stringify(s.issue(441));
  assert.match(comments, /コミットのメッセージ/, result.detail);
  assert.doesNotMatch(comments, /Fixes #7/, result.detail);
  // コードの囲みの中のメンションは働かないので、文字のまま残る。囲みの外には出さない
  const outside = comments.replace(/```text\\n.*?\\n```/g, "");
  assert.notEqual(outside, comments, comments);
  assert.doesNotMatch(outside, /@octocat/, result.detail);
  assert.ok(
    !comments.includes("work/note.txt\n") && !comments.includes(JSON.stringify(LOCAL).slice(1, -1)),
    comments,
  );
});
