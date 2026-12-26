import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { run } from "./cli.ts";
import { type Forge, ForgeError } from "./forge.ts";
import { GitHub, GitHubError } from "./github.ts";
import type { RunRecord } from "./records.ts";
import {
  branchNameOf,
  closeMergedIssue,
  formatIssueOutcome,
  isPickable,
  newRunId,
  prefixedOutput,
  releaseClaims,
  repoStateDir,
} from "./run.ts";
import { fakeClock } from "./testing/fake-clock.ts";

test("実行 ID は UTC の時刻と 6 桁の 16 進で、同じ時刻でも重ならない", () => {
  const now = new Date("2026-12-10T01:02:03.456Z");
  const a = newRunId(now);
  assert.match(a, /^20261210T010203Z-[0-9a-f]{6}$/);
  assert.notEqual(a, newRunId(now));
});

test("状態の置き場所は OKLOOM_HOME の下で、リポジトリのルートごとに分かれる", () => {
  const home = join("tmp", "okloom-home");
  const a = repoStateDir({ OKLOOM_HOME: home }, "C:/work/app");
  const b = repoStateDir({ OKLOOM_HOME: home }, "C:/other/app");
  assert.match(a, /app-[0-9a-f]{8}$/);
  assert.ok(a.startsWith(join(home, "repos")));
  assert.notEqual(a, b);
  assert.equal(a, repoStateDir({ OKLOOM_HOME: home }, "C:/work/app"));
});

test("取り込み中・人に回した・隔離した印のある Issue と、Okloom の PR が開いている Issue は拾わない", () => {
  const issue = (labels: string[]) => ({ number: 1, title: "", body: "", url: "", labels });
  assert.equal(isPickable(issue(["okloom"]), []), true);
  assert.equal(isPickable(issue(["okloom", "okloom:in-progress"]), []), false);
  assert.equal(isPickable(issue(["okloom:needs-human"]), []), false);
  assert.equal(isPickable(issue(["okloom", "okloom:quarantined"]), []), false);
  // PoC の Issue は okloom poc が扱う
  assert.equal(isPickable(issue(["okloom", "okloom:poc"]), []), false);
  const pr = branchNameOf(1, "20261210T010203Z-abcdef");
  assert.equal(isPickable(issue(["okloom"]), ["main", pr]), false);
  // 別の Issue（#10 や #12）の PR と、Okloom 以外のブランチは関係しない
  assert.equal(
    isPickable(issue(["okloom"]), [
      branchNameOf(10, "20261210T010203Z-abcdef"),
      branchNameOf(12, "x"),
      "feature/issue-1",
    ]),
    true,
  );
});

test("gh が見つからなければ、入れ方を添えて止まる", () => {
  const github = new GitHub({
    cwd: process.cwd(),
    env: { ...process.env, OKLOOM_GH: "okloom-no-such-gh-command" },
  });
  assert.throws(
    () => github.listOpenIssues(["okloom"]),
    (error: unknown) => {
      assert.ok(error instanceof GitHubError);
      assert.match(error.message, /GitHub CLI/);
      return true;
    },
  );
});

test("okloom run --help は run の使い方を表示し、知らないオプションは止める", async () => {
  let stdout = "";
  let stderr = "";
  const output = {
    stdout: (text: string) => {
      stdout += text;
    },
    stderr: (text: string) => {
      stderr += text;
    },
  };
  assert.equal(await run(["run", "--help"], "v26.15.1", output), 0);
  assert.match(stdout, /使い方: okloom run/);
  assert.equal(await run(["run", "--bogus"], "v26.15.1", output), 1);
  assert.match(stderr, /okloom run: .*bogus/);
});

test("並べた Issue の出力は、行ごとに頭に印を付ける。途中で切れた行には付け直さない（M5 #168）", () => {
  const written: string[] = [];
  const output = prefixedOutput(
    { stdout: (t) => written.push(t), stderr: (t) => written.push(`E:${t}`) },
    "[#2] ",
  );
  output.stdout("1 行目\n2 行目\n");
  output.stdout("途中まで");
  output.stdout("で終わる\n");
  output.stderr("理由\n");
  output.stdout("");
  assert.deepEqual(written, [
    "[#2] 1 行目\n[#2] 2 行目\n",
    "[#2] 途中まで",
    "で終わる\n",
    "E:[#2] 理由\n",
  ]);
});

test("並べた Issue の結末を、実行記録から 1 行で示す（M5 #168）", () => {
  const record = (change: Partial<RunRecord>): RunRecord =>
    ({
      runId: "r1",
      status: "pr_created",
      reason: null,
      pullRequest: "https://github.com/o/r/pull/9",
      merge: null,
      quarantined: false,
      ...change,
    }) as RunRecord;
  const merge = (status: string, more = {}) =>
    ({ status, ...more }) as unknown as RunRecord["merge"];
  const gate = { ok: false, failures: [{ code: "command_failed", message: "" }] };
  assert.equal(
    formatIssueOutcome(1, record({ merge: merge("merged") }), 0),
    "Issue #1: PR をマージしました: https://github.com/o/r/pull/9（実行 ID r1） → 終了コード 0",
  );
  assert.match(formatIssueOutcome(1, record({}), 0), /^Issue #1: PR を作りました: /);
  assert.match(
    formatIssueOutcome(1, record({ merge: merge("needs_review") }), 0),
    /自動マージせずに人に回しました/,
  );
  assert.match(
    formatIssueOutcome(1, record({ merge: merge("base_failed", { afterMerge: { gate } }) }), 1),
    /マージ後のベースブランチの検証で落ちました/,
  );
  assert.match(
    formatIssueOutcome(1, record({ merge: merge("unknown") }), 1),
    /自動マージされたかを確かめられず、人に回しました/,
  );
  assert.match(
    formatIssueOutcome(
      1,
      record({ stop: null, merge: merge("stopped", { reason: "PR が閉じられていました" }) }),
      0,
    ),
    /PR を作りました（自動マージをやめました：PR が閉じられていました）/,
  );
  // 検証を動かせなかったときは、落ちたと書かない
  assert.match(
    formatIssueOutcome(1, record({ merge: merge("base_failed", { afterMerge: null }) }), 1),
    /マージ後のベースブランチを検証できませんでした/,
  );
  assert.match(
    formatIssueOutcome(2, record({ status: "needs_human" }), 1),
    /^Issue #2: 人に回しました（実行 ID r1） → 終了コード 1$/,
  );
  assert.match(
    formatIssueOutcome(2, record({ status: "returned", quarantined: true }), 1),
    /隔離しました/,
  );
  assert.match(formatIssueOutcome(2, record({ status: "returned" }), 1), /取り込む前に戻しました/);
  assert.match(
    formatIssueOutcome(2, record({ status: "failed", reason: "git が失敗" }), 1),
    /失敗しました（git が失敗）/,
  );
  assert.equal(
    formatIssueOutcome(3, null, 1),
    "Issue #3: 実行記録を作る前に止まりました → 終了コード 1",
  );
});

/** 自動マージした後の Issue の置き場所の代わり。closesAfter 回読んだら Issue が閉じている（null なら閉じない） */
async function closeAfterMerge(closesAfter: number | null, defaultBranch: () => string) {
  const calls = { reads: 0, comments: [] as [number, string][], closed: [] as number[] };
  const forge: Pick<Forge, "defaultBranch" | "issueState" | "comment" | "closeIssue"> = {
    defaultBranch,
    issueState: () => {
      calls.reads += 1;
      return closesAfter !== null && calls.reads > closesAfter ? "CLOSED" : "OPEN";
    },
    comment: (issue, body) => {
      calls.comments.push([issue, String(body)]);
    },
    closeIssue: (issue) => {
      calls.closed.push(issue);
    },
  };
  const clock = fakeClock();
  let stdout = "";
  let stderr = "";
  await closeMergedIssue(
    forge as Forge,
    {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    },
    {
      issue: 6,
      runId: "20261217T000000Z-abcdef",
      pullRequest: "https://gitlab.example.test/group/app/-/merge_requests/2",
      baseBranch: "main",
      mergeCommit: "0123456789abcdef0123456789abcdef01234567",
    },
    { pollMs: 10_000, issueCloseTimeoutMs: 30_000 },
    clock,
  );
  return { ...calls, stdout, stderr, waitedMs: clock.now() };
}

test("既定のブランチへの自動マージで、待つ上限を過ぎても Closes で Issue が閉じられなければ、事実に合わせた理由で Okloom が閉じる（#266）", async () => {
  const never = await closeAfterMerge(null, () => "main");
  assert.equal(never.waitedMs, 30_000, "上限まで状態を読み直して待つ");
  assert.equal(never.reads, 4);
  assert.match(never.stdout, /Issue #6 が PR の Closes で閉じられるのを待ちます（上限 30 秒）/);
  assert.match(
    never.stdout,
    /Issue #6 を閉じました（既定のブランチへのマージだが、待つ上限を過ぎても Closes で閉じられなかったため）/,
  );
  assert.doesNotMatch(never.stdout, /既定のブランチ以外へのマージのため/);
  assert.deepEqual(never.closed, [6]);
  assert.equal(never.comments.length, 1);
  assert.equal(never.comments[0]?.[0], 6);
  const body = never.comments[0]?.[1] ?? "";
  assert.match(
    body,
    /`main` はリポジトリの既定のブランチなので PR の `Closes` でこの Issue が閉じられるはずですが、マージの後 30 秒待っても/,
  );
  assert.doesNotMatch(body, /既定のブランチではない/);
  assert.equal(never.stderr, "");

  // 上限の前に閉じられたら、コメントも閉じもしない
  const later = await closeAfterMerge(2, () => "main");
  assert.deepEqual([later.reads, later.comments, later.closed], [3, [], []]);
  assert.doesNotMatch(later.stdout, /閉じました/);

  // 既定のブランチを読めなければ、待たずにその理由で閉じる
  const unknown = await closeAfterMerge(null, () => {
    throw new ForgeError("読めない");
  });
  assert.deepEqual([unknown.waitedMs, unknown.closed], [0, [6]]);
  assert.match(unknown.stdout, /既定のブランチを読めず/);
});

test("自動マージした後の Issue を、ディスクの側の理由で閉じられなくても、マージの結果は変えず人に知らせる（#461）", async () => {
  const { closed, stderr } = await closeAfterMerge(null, () => {
    throw Object.assign(new Error("full"), { code: "ENOSPC" });
  });
  assert.deepEqual(closed, []);
  assert.match(stderr, /マージした Issue #6 を閉じられませんでした.*ENOSPC/);
});

test("取り込みの印を 1 件放せなくても、残りの印を放し、例外にしない（#461）", async () => {
  const released: number[] = [];
  const errors: string[] = [];
  const claim = (number: number) => ({
    picked: { issue: { number } },
    releaseClaim: async () => {
      if (number === 1) throw new Error("放せない");
      released.push(number);
    },
  });
  await releaseClaims([claim(1), claim(2), claim(3)], {
    stdout: () => {},
    stderr: (text) => errors.push(text),
  });
  assert.deepEqual(released, [2, 3]);
  assert.match(errors.join(""), /Issue #1 の取り込みの印.*--claim 1 .*放せない/);
  await releaseClaims(
    [claim(1)],
    { stdout: () => {}, stderr: (text) => errors.push(text) },
    "local",
  );
  assert.match(errors.at(-1) ?? "", /okloom clean --claim 1 --local /);
});
