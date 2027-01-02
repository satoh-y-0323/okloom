import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { ciProgress, GITHUB_ACTIONS, judgeCiExpectation } from "./ci-expectation.ts";
import { ForgeError, MERGE_IN_PROGRESS, type PullRequestView } from "./forge.ts";
import { currentProcess } from "./liveness.ts";
import {
  type AutoMergeOptions,
  acquireMergeLock,
  autoMerge,
  checkAfterMerge,
  DEFAULT_MERGE_TIMING,
  formatMergeTimeoutHeadline,
  MERGE_RESULT_READS,
  mergeTimingFromEnv,
  nextMergeStep,
  notReadyReason,
  readCiExpectation,
  readMergeResult,
  TAKEOVER_SUFFIX,
} from "./merge.ts";
import {
  formatBaseFailedIssue,
  formatMergedElsewhereComment,
  formatMergeHandOffComment,
} from "./report.ts";
import { UnsafePathError } from "./safe-write.ts";
import { confirmedStopOf, createStopGuard, formatStopReason, type StopReader } from "./stop.ts";
import { failRecordWrites } from "./testing/fail-log-writes.ts";
import { fakeClock } from "./testing/fake-clock.ts";
import { issueDigest } from "./trust.ts";

const root = mkdtempSync(join(tmpdir(), "okloom-merge-"));
after(() => rmSync(root, { recursive: true, force: true }));

const head = "a".repeat(40);
const view = (change: Partial<PullRequestView> = {}): PullRequestView => ({
  state: "OPEN",
  isDraft: false,
  labels: [],
  baseRefName: "main",
  headRefOid: head,
  mergeStateStatus: "CLEAN",
  reviewDecision: "",
  checks: [{ name: "check", bucket: "pass" }],
  mergeCommit: null,
  ...change,
});
const settled = { headCommit: head, baseBranch: "main", ci: { kind: "done" } as const };

test("時間切れの見出しは、上限を分に丸めず実際の値どおりに出す（#362）", () => {
  const cases: Array<[number, string]> = [
    [1000, "1 秒"],
    [29_000, "29 秒"],
    [30_000, "30 秒"],
    [90_000, "1 分 30 秒"],
    [60 * 60 * 1000, "60 分"],
  ];
  for (const [ms, shown] of cases) {
    assert.equal(
      formatMergeTimeoutHeadline(ms),
      `マージできる状態になるのを時間の上限（${shown}）まで待ちました`,
    );
  }
});

test("チェックがすべて通り、マージできる状態ならマージする", () => {
  assert.deepEqual(nextMergeStep(view(), settled), { kind: "merge" });
  assert.deepEqual(nextMergeStep(view({ mergeStateStatus: "HAS_HOOKS" }), settled), {
    kind: "merge",
  });
});

test("人が止めた PR はマージしない：okloom:needs-review・閉じた・下書き・人がマージした", () => {
  const cases: [Partial<PullRequestView>, RegExp][] = [
    [{ labels: ["okloom:needs-review"] }, /okloom:needs-review/],
    [{ state: "CLOSED" }, /閉じられていました/],
    [{ state: "MERGED" }, /すでにマージされていました/],
    [{ isDraft: true }, /下書き/],
    [{ baseRefName: "release" }, /ベースが release に変えられていました/],
  ];
  for (const [change, reason] of cases) {
    const step = nextMergeStep(view(change), settled);
    assert.equal(step.kind, "stop", JSON.stringify(change));
    if (step.kind === "stop") assert.match(step.reason, reason);
  }
  // ラベルはチェックの失敗より先に見る（人の判断を優先する）
  const both = nextMergeStep(
    view({ labels: ["okloom:needs-review"], checks: [{ name: "ci", bucket: "fail" }] }),
    settled,
  );
  assert.equal(both.kind, "stop");
});

test("チェックが落ちたら人に回し、待ちがあれば待つ", () => {
  const failed = nextMergeStep(
    view({
      checks: [
        { name: "lint", bucket: "pass" },
        { name: "test (windows)", bucket: "fail" },
        { name: "e2e", bucket: "pending" },
      ],
    }),
    settled,
  );
  assert.deepEqual(failed, {
    kind: "hand_off",
    outcome: "checks_failed",
    reason: "CI のチェックが落ちました: test (windows)",
  });
  const pending = nextMergeStep(view({ checks: [{ name: "e2e", bucket: "pending" }] }), settled);
  assert.deepEqual(pending, { kind: "wait", reason: "CI のチェックを待っています: e2e" });
});

test("GitHub が head を反映するまで・マージできるかわかるまで・ブランチ保護の条件を待つ", () => {
  assert.equal(nextMergeStep(view({ headRefOid: "b".repeat(40) }), settled).kind, "wait");
  assert.equal(nextMergeStep(view({ mergeStateStatus: "UNKNOWN" }), settled).kind, "wait");
  assert.equal(nextMergeStep(view({ mergeStateStatus: "BLOCKED" }), settled).kind, "wait");
  assert.equal(nextMergeStep(view({ mergeStateStatus: MERGE_IN_PROGRESS }), settled).kind, "wait");
});

test("ブランチ保護に止められた PR は、待つ CI がなく 2 巡続いたときだけ人に回す。変更の要求ならすぐ回す（#493）", () => {
  const blocked = (reviewDecision: string, extra: object = {}) =>
    nextMergeStep(view({ mergeStateStatus: "BLOCKED", reviewDecision }), { ...settled, ...extra });
  const first = blocked("REVIEW_REQUIRED");
  assert.equal(first.kind === "wait" && first.protection, true);
  const second = blocked("REVIEW_REQUIRED", { protectedBefore: true });
  assert.deepEqual([second.kind, "outcome" in second && second.outcome], ["hand_off", "escalated"]);
  const ci = { kind: "wait", reason: "CI を待っています" };
  assert.deepEqual(blocked("REVIEW_REQUIRED", { protectedBefore: true, ci }), ci);
  // 来るかが分からないだけの CI は待たずに数える
  const unsure = { protectedBefore: true, ci: { ...ci, uncertain: true } };
  assert.equal(blocked("REVIEW_REQUIRED", unsure).kind, "hand_off");
  assert.equal(blocked("CHANGES_REQUESTED", { ci }).kind, "hand_off");
});

test("マージの操作を送る直前に、開いていて head とベースが同じで、止められていないことを確かめる（#493）", () => {
  const expected = {
    headCommit: view().headRefOid,
    baseBranch: view().baseRefName,
    mergeStateStatus: "CLEAN",
  };
  for (const mergeStateStatus of ["CLEAN", "UNSTABLE", "HAS_HOOKS"]) {
    const same = notReadyReason(view({ mergeStateStatus }), { ...expected, mergeStateStatus });
    assert.equal(same, null, mergeStateStatus);
  }
  const blocked = { ...expected, mergeStateStatus: "BLOCKED" };
  assert.notEqual(notReadyReason(view({ mergeStateStatus: "BLOCKED" }), blocked), null);
  const changed = [
    { mergeStateStatus: "UNSTABLE" },
    { mergeStateStatus: "BLOCKED" },
    { mergeStateStatus: "UNKNOWN" },
    { mergeStateStatus: "BEHIND" },
    { state: "CLOSED" },
    { headRefOid: "b".repeat(40) },
    { baseRefName: "other" },
    { isDraft: true },
    { labels: ["okloom:needs-review"] },
  ];
  for (const extra of changed) {
    assert.match(notReadyReason(view(extra), expected) ?? "", /変わっていました/);
  }
});

test("ベースが進んで取り込みが要る（BEHIND・DIRTY）なら、取り込み直す", () => {
  assert.deepEqual(nextMergeStep(view({ mergeStateStatus: "BEHIND" }), settled), {
    kind: "base_moved",
  });
  assert.deepEqual(nextMergeStep(view({ mergeStateStatus: "DIRTY" }), settled), {
    kind: "base_moved",
  });
});

test("CI がそろうのを待つ間は待ち、ワークフローが落ちたら人に回す。チェックが落ちたのと同じく先に見る", () => {
  const none = view({ checks: [] });
  const waiting = {
    kind: "wait",
    reason: "ワークフローの実行が現れるのを待っています: CI",
  } as const;
  assert.deepEqual(nextMergeStep(none, { headCommit: head, baseBranch: "main", ci: waiting }), {
    kind: "wait",
    reason: waiting.reason,
  });
  assert.equal(nextMergeStep(none, settled).kind, "merge");
  const failed = {
    kind: "fail",
    reason: "GitHub のワークフローが落ちました: CI（failure）",
  } as const;
  assert.deepEqual(
    nextMergeStep(view({ checks: [{ name: "e2e", bucket: "pending" }] }), {
      headCommit: head,
      baseBranch: "main",
      ci: failed,
    }),
    { kind: "hand_off", outcome: "checks_failed", reason: failed.reason },
  );
  // ベースが進んでいれば、CI を待たずに取り込み直す
  assert.equal(
    nextMergeStep(view({ checks: [], mergeStateStatus: "BEHIND" }), {
      headCommit: head,
      baseBranch: "main",
      ci: waiting,
    }).kind,
    "base_moved",
  );
});

test("CI の定義がなくなっていれば、待たずに人に回す。閉じた PR では何もしない（#453）", () => {
  const ci = { kind: "hand_off", reason: "CI の定義がありません：Jenkinsfile" } as const;
  const expected = { kind: "hand_off", outcome: "escalated", reason: ci.reason };
  for (const overrides of [
    {},
    { headRefOid: "b".repeat(40) },
    { checks: [{ name: "e2e", bucket: "pending" as const }] },
    { mergeStateStatus: "BLOCKED" },
  ]) {
    assert.deepEqual(
      nextMergeStep(view(overrides), { headCommit: head, baseBranch: "main", ci }),
      expected,
    );
  }
  assert.equal(
    nextMergeStep(view({ state: "CLOSED" }), { headCommit: head, baseBranch: "main", ci }).kind,
    "stop",
  );
});

test("チェックが 1 つもないとき：来るはずなら待ち、来ないはずならマージし、分からなければ待つ（M7 #244）", () => {
  const noChecks = view({ checks: [] });
  const stepOf = (input: Parameters<typeof judgeCiExpectation>[0]) =>
    nextMergeStep(noChecks, {
      headCommit: head,
      baseBranch: "main",
      ci: ciProgress(judgeCiExpectation(input), noChecks.checks, []),
    });
  const base = {
    required: { ok: true, names: [] },
    workflows: [],
    externalCi: [],
    skipCi: null,
    removed: [],
  } as const;
  const workflow = {
    file: ".github/workflows/ci.yml",
    name: "CI",
    pullRequest: "always",
    detail: "",
  } as const;
  // 来るはず：必須チェックか、pull_request で動くワークフローがある
  assert.equal(stepOf({ ...base, required: { ok: true, names: ["build"] } }).kind, "wait");
  assert.equal(stepOf({ ...base, workflows: [workflow] }).kind, "wait");
  // 来ないはず：待たずにマージへ進む
  assert.deepEqual(stepOf(base), { kind: "merge" });
  // 分からない：チェックが現れるまで待つ（時間の上限を過ぎたら autoMerge が人に回す）
  assert.equal(stepOf({ ...base, required: { ok: false, error: "HTTP 403" } }).kind, "wait");
  assert.equal(stepOf({ ...base, skipCi: "[skip ci]" }).kind, "wait");
  assert.equal(
    stepOf({ ...base, workflows: [{ ...workflow, pullRequest: "conditional", detail: "paths" }] })
      .kind,
    "wait",
  );
});

test("マージの操作を送った後の読み直し：判定したコミットが対象のブランチに入ったときだけマージ済みとし、分からなければ分からないと返す（#467）", async () => {
  const merged = { state: "MERGED", mergeCommit: "c".repeat(40) };
  const lost = new ForgeError("つながらない");
  type Read = Partial<PullRequestView> | Error;
  /** reads を順に返し、最後のものをくり返す。stopAt 回目に確かめたときから緊急停止の合図がある */
  const resultOf = async (reads: Read[], stopAt = Number.POSITIVE_INFINITY) => {
    const clock = fakeClock();
    let count = 0;
    let asked = 0;
    const result = await readMergeResult({
      view: () => {
        const read = reads[Math.min(count, reads.length - 1)] as Read;
        count += 1;
        if (read instanceof Error) throw read;
        return view(read);
      },
      headCommit: head,
      baseBranch: "main",
      pollMs: 1000,
      stop: () => {
        asked += 1;
        return asked >= stopAt ? "止める合図" : null;
      },
      clock,
    });
    return { result, reads: count, waited: clock.now() };
  };
  const done = { kind: "merged", mergeCommit: merged.mergeCommit };
  assert.deepEqual(await resultOf([merged]), { result: done, reads: 1, waited: 0 });
  assert.deepEqual(await resultOf([lost, {}, merged]), { result: done, reads: 3, waited: 2000 });

  // 判定していないコミット・別のブランチ・閉じられた PR は、マージ済みと認めない
  for (const [change, kind, reason] of [
    [{ ...merged, headRefOid: "b".repeat(40) }, "elsewhere", /head：bbbbbbb/],
    [{ ...merged, baseRefName: "release" }, "elsewhere", /ベース：release/],
    [{ state: "CLOSED" }, "closed", /閉じられていました/],
  ] as const) {
    const { result, reads } = await resultOf([change]);
    assert.equal(result.kind, kind);
    if ("reason" in result) assert.match(result.reason, reason);
    assert.equal(reads, 1);
  }

  const waited = (MERGE_RESULT_READS - 1) * 1000;
  assert.deepEqual(await resultOf([{}]), {
    result: { kind: "open", stopped: null },
    reads: MERGE_RESULT_READS,
    waited,
  });
  // 最後の読み直しが失敗したら、前に開いていても、いまは分からない
  assert.deepEqual(await resultOf([{}, lost]), {
    result: { kind: "unknown", error: "PR を読めません: つながらない" },
    reads: MERGE_RESULT_READS,
    waited,
  });
  // 操作は送った後なので、どの例外でも投げない
  assert.equal((await resultOf([new TypeError("想定外")])).result.kind, "unknown");
  // 置き場所がマージを処理している途中なら、開いたままとは言わない
  const merging = { mergeStateStatus: MERGE_IN_PROGRESS };
  assert.deepEqual(await resultOf([merging]), {
    result: { kind: "unknown", error: "置き場所がまだマージを処理しています" },
    reads: MERGE_RESULT_READS,
    waited,
  });
  assert.deepEqual(await resultOf([merging, merged]), { result: done, reads: 2, waited: 1000 });

  // 緊急停止：待たずにあと 1 回だけ読み、分かった事実を返す
  assert.deepEqual(await resultOf([lost, merged], 1), { result: done, reads: 2, waited: 0 });
  assert.deepEqual(await resultOf([{}], 1), {
    result: { kind: "open", stopped: "止める合図" },
    reads: 2,
    waited: 0,
  });
  assert.equal((await resultOf([lost], 1)).result.kind, "unknown");
});

test("マージの操作を送った後の読み直し：停止の合図も一緒に読めないだけなら待ち、手元の停止のファイルか読めた停止の Issue があれば待たない（#467）", async () => {
  const merged = { state: "MERGED", mergeCommit: "c".repeat(40) };
  const file = join(root, "STOP");
  /** 接続が切れていて、until ミリ秒で戻る置き場所 */
  const resultOf = async (until: number, stopIssue = false) => {
    const clock = fakeClock();
    const reach = <T>(value: T): T => {
      if (clock.now() < until) throw new ForgeError("つながらない");
      return value;
    };
    const issue = {
      number: 9,
      title: "止める",
      url: "https://github.com/o/r/issues/9",
      labels: [],
    };
    const actor = { login: "dev", type: "User", role: "author" };
    const forge = {
      kind: "github",
      listOpenIssues: () => (stopIssue ? [issue] : reach([])),
      labelEvents: () => [{ actor, createdAt: "2026-12-26T00:00:00Z" }],
      permissionOf: () => "write",
    } as unknown as StopReader;
    const guard = createStopGuard(file, forge, { stdout: () => {}, stderr: () => {} });
    // マージの操作の前の確かめは、読めなければ止まる
    assert.ok(until === 0 || guard("merge") !== null);
    const result = await readMergeResult({
      view: () => reach(view(merged)),
      headCommit: head,
      baseBranch: "main",
      pollMs: 1000,
      stop: () => {
        const stop = confirmedStopOf(guard("merge"));
        return stop === null ? null : formatStopReason(stop);
      },
      clock,
    });
    return [result.kind, clock.now()];
  };
  assert.deepEqual(await resultOf(1500), ["merged", 2000]);
  assert.deepEqual(await resultOf(1500, true), ["unknown", 0]);
  writeFileSync(file, "{}");
  assert.deepEqual(await resultOf(1500), ["unknown", 0]);
  rmSync(file);
});

test("CI の定義とコミットのメッセージを、パスの長い worktree でも読む（#467）", (t) => {
  const place = mkdtempSync(join(tmpdir(), "okloom-merge-long-"));
  t.after(() => rmSync(place, { recursive: true, force: true }));
  const run = (args: string[], cwd: string): string => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.trim();
  };
  const repo = join(place, "repo");
  const file = ".github/workflows/continuous-integration.yml";
  mkdirSync(join(repo, dirname(file)), { recursive: true });
  run(["init", "--quiet"], repo);
  writeFileSync(join(repo, file), "name: CI\non: pull_request\njobs: {}\n");
  run(["add", "-A"], repo);
  const who = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
  run([...who, "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "init"], repo);
  const commit = run(["rev-parse", "HEAD"], repo);
  // worktree は作れて、中のファイルのパスが Windows の上限（260）に届く長さ。名前は短くし（git の管理の場所の
  // パスにも入る）、親のディレクトリで長さをそろえる
  let parent = place;
  while (parent.length < 180) parent = join(parent, "d".repeat(20));
  const worktree = join(parent, "w".repeat(225 - parent.length - 1));
  mkdirSync(parent, { recursive: true });
  run(["worktree", "add", "--quiet", "--detach", "--no-checkout", worktree, commit], repo);
  const expectation = readCiExpectation(
    {
      worktree,
      baseBranch: "main",
      branch: "okloom/issue-1-run",
      forge: { ci: { requiredStatusChecks: () => [], definitions: GITHUB_ACTIONS } },
    } as unknown as AutoMergeOptions,
    commit,
    commit,
  );
  assert.equal(expectation.verdict, "expected", JSON.stringify(expectation));
  assert.deepEqual(expectation.workflows, ["CI"]);
});

test("待ち時間は環境変数で変えられ、不正な値は例外にする", () => {
  assert.deepEqual(mergeTimingFromEnv({}), DEFAULT_MERGE_TIMING);
  assert.deepEqual(
    mergeTimingFromEnv({
      OKLOOM_MERGE_POLL_MS: "10",
      OKLOOM_MERGE_TIMEOUT_MS: "5000",
      OKLOOM_ISSUE_CLOSE_TIMEOUT_MS: "0",
      // チェックが現れるのを待つ時間はもうない（M7 #244）。残っていても読まない
      OKLOOM_MERGE_SETTLE_MS: "0",
    }),
    { pollMs: 10, timeoutMs: 5000, issueCloseTimeoutMs: 0 },
  );
  assert.throws(
    () => mergeTimingFromEnv({ OKLOOM_MERGE_POLL_MS: "1.5" }),
    /OKLOOM_MERGE_POLL_MS は 0 以上の整数/,
  );
  assert.throws(() => mergeTimingFromEnv({ OKLOOM_MERGE_TIMEOUT_MS: "-1" }), /0 以上の整数/);
});

test("マージの順番：取れるのは 1 つだけで、放すと次が取れる。時間の上限を過ぎたら null", async () => {
  const lockPath = join(root, "one.lock");
  const first = await acquireMergeLock(lockPath, "run-1", { pollMs: 5, timeoutMs: 1000 });
  assert.ok(first);
  assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).runId, "run-1");
  // 時間の上限は偽の時計で確かめる。待つたびに 5 ms 進み、50 ms で諦める
  let waitedFor = "";
  const clock = fakeClock();
  const second = await acquireMergeLock(
    lockPath,
    "run-2",
    { pollMs: 5, timeoutMs: 50 },
    (holder) => {
      waitedFor = holder;
    },
    clock,
  );
  assert.equal(second, null);
  assert.equal(waitedFor, "run-1");
  assert.equal(clock.now(), 50);
  assert.equal(clock.sleeps(), 10);
  // 最初に確かめたときにもう上限を過ぎていても（負荷で 1 巡目が遅れたときと同じ）、持ち主は知らせる
  let waitedAtOnce = "";
  const atOnce = await acquireMergeLock(
    lockPath,
    "run-2",
    { pollMs: 5, timeoutMs: 0 },
    (holder) => {
      waitedAtOnce = holder;
    },
  );
  assert.equal(atOnce, null);
  assert.equal(waitedAtOnce, "run-1");

  // 待っていると知らせた（待ちに入った）ときに持ち主が放すと、次に確かめたときに取れる
  const got = await acquireMergeLock(
    lockPath,
    "run-3",
    { pollMs: 5, timeoutMs: 5000 },
    () => first.release(),
    fakeClock(),
  );
  assert.ok(got);
  assert.equal(got.waitedMs, 5);
  got.release();
  assert.equal(existsSync(lockPath), false);
});

test("マージの順番：印を書けなければ、持ち主を読めない印を残さずに投げる（#461）", async () => {
  const lockPath = join(mkdtempSync(join(tmpdir(), "okloom-merge-full-")), "merge.lock");
  const restore = failRecordWrites(/"nonce"/);
  try {
    await assert.rejects(
      acquireMergeLock(lockPath, "run-a", { pollMs: 1, timeoutMs: 1 }),
      /順番の印（merge\.lock）を書けませんでした（ENOSPC）/,
    );
  } finally {
    restore();
  }
  assert.equal(existsSync(lockPath), false);
  rmSync(dirname(lockPath), { recursive: true });
});

test("自動マージ：共有の順番の印を消せなくても、決まった結末を返す（#461）", async () => {
  const place = mkdtempSync(join(tmpdir(), "okloom-merge-release-"));
  const runDir = join(place, "runs", "run-a");
  mkdirSync(runDir, { recursive: true });
  const errors: string[] = [];
  const events: string[] = [];
  const locks = {
    where: () => "共有の印",
    holder: () => undefined,
    tryTake: () => ({
      kind: "taken",
      release: async () => {
        events.push("release");
        throw Object.assign(new Error("full"), { code: "ENOSPC" });
      },
    }),
  };
  const result = await autoMerge({
    runId: "run-a",
    runDir,
    pullRequest: "pr",
    stop: () => "止める合図",
    keep: (merge: { status: string }) => events.push(`keep ${merge.status}`),
    locks,
    timing: { pollMs: 1, timeoutMs: 1000, issueCloseTimeoutMs: 1 },
    forge: { addPullRequestLabels: () => {}, commentPullRequest: () => {} },
    output: { stdout: () => {}, stderr: (text: string) => errors.push(text) },
  } as unknown as AutoMergeOptions);
  assert.equal(result.status, "stopped");
  assert.equal(result.reason, "止める合図");
  // 結末は、次の実行に順番を譲る前に記録する（#467）
  assert.deepEqual(events, ["keep stopped", "release"]);
  assert.match(errors.join(""), /順番の印を消せませんでした.*ENOSPC/);
  assert.equal(existsSync(join(place, "merge.lock")), false);
  rmSync(place, { recursive: true });
});

test("マージの操作を送った後の結末：緊急停止と記録するのは、それで止めたときだけ。成功で返っても開いたままなら unknown（#467）", async (t) => {
  const place = mkdtempSync(join(tmpdir(), "okloom-merge-after-"));
  t.after(() => rmSync(place, { recursive: true, force: true }));
  const repo = join(place, "repo");
  const remote = join(place, "remote.git");
  const run = (args: string[], cwd = repo): string => {
    const who = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
    const result = spawnSync("git", [...who, "-c", "commit.gpgsign=false", ...args], {
      cwd,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.trim();
  };
  run(["init", "--quiet", "--bare", remote], place);
  run(["init", "--quiet", "-b", "main", repo], place);
  mkdirSync(join(place, "runs", "run-a"), { recursive: true });
  mkdirSync(join(repo, ".okloom"));
  const config = {
    version: 1,
    issueLabels: ["okloom"],
    check: { commands: ["node --version"] },
    e2e: { commands: ["node --version"], evidence: ["e2e-results/"] },
    approval: { maxChangedFiles: 10, maxChangedLines: 300 },
  };
  writeFileSync(join(repo, ".okloom", "config.json"), JSON.stringify(config));
  run(["add", "-A"]);
  run(["commit", "--quiet", "-m", "base"]);
  run(["remote", "add", "origin", remote]);
  run(["push", "--quiet", "origin", "main"]);
  run(["checkout", "--quiet", "-b", "okloom/issue-1-run"]);
  writeFileSync(join(repo, "a.txt"), "a\n");
  run(["add", "-A"]);
  run(["commit", "--quiet", "-m", "change"]);
  const commit = run(["rev-parse", "HEAD"]);
  const issue = { title: "t", body: "b", state: "OPEN", labels: [] };

  /** failed：マージの操作が失敗で返る。reads：その後の PR の読み取りごとの状態（最後のものが続く）。before：送る直前の読み取りごとの状態（なくなれば送ってよい） */
  const outcomeOf = async (
    failed: boolean,
    stop: string | null,
    reads: readonly Partial<PullRequestView>[],
    before: readonly Partial<PullRequestView>[] = [],
    /** 待つ間の読み取りごとの状態（最後のものが続く）と、必須チェックを読めるか */
    waiting: {
      readonly views?: readonly Partial<PullRequestView>[];
      readonly required?: () => string[];
    } = {},
  ) => {
    const { views = [{}], required = () => [] } = waiting;
    let looked = 0;
    let sent = false;
    let peeks = 0;
    let read = 0;
    let halted = 0;
    const comments: string[] = [];
    const issueLabels: string[] = [];
    const result = await autoMerge({
      runId: "run-a",
      runDir: join(place, "runs", "run-a"),
      repoRoot: repo,
      worktree: repo,
      projectDir: ".",
      baseBranch: "main",
      branch: "okloom/issue-1-run",
      headCommit: commit,
      issueNumber: 1,
      issueDigest: issueDigest(issue as never),
      issueAnswers: [],
      pullRequest: "pr",
      e2e: { passedCommands: 1, evidenceFiles: 1 },
      recordedBaseline: null,
      baseRewrites: null,
      judgedE2eTests: [],
      trailers: "",
      env: process.env,
      timing: { pollMs: 1, timeoutMs: 60_000, issueCloseTimeoutMs: 1 },
      clock: fakeClock(),
      stop: () => null,
      confirmedStop: () => stop,
      halted: () => halted++,
      output: { stdout: () => {}, stderr: () => {} },
      forge: {
        ci: { requiredStatusChecks: required, definitions: GITHUB_ACTIONS, workflowRuns: () => [] },
        issueContent: () => issue,
        viewPullRequest: () =>
          view({
            headRefOid: commit,
            checks: [],
            ...views[Math.min(looked++, views.length - 1)],
          }),
        peekPullRequest: () => {
          const now = sent ? reads[Math.min(read++, reads.length - 1)] : before[peeks++];
          return view({ headRefOid: commit, checks: [], ...now });
        },
        mergePullRequest: () => {
          sent = true;
          if (failed) throw new ForgeError("HTTP 502");
        },
        editLabels: (_: number, { add }: { add: string[] }) => issueLabels.push(...add),
        addPullRequestLabels: () => {},
        commentPullRequest: (_: string, body: string) => comments.push(body),
      },
    } as unknown as AutoMergeOptions);
    return { result, halted, sent, peeks, looked, issueLabels, comment: comments.join("\n") };
  };

  // 送る直前に止められていれば送らずに待ち、送ってよい状態になってから送る（#493）
  const blocked = { mergeStateStatus: "BLOCKED" };
  const closed = await outcomeOf(true, "合図", [{}, { state: "CLOSED" }], [blocked, blocked]);
  assert.deepEqual([closed.sent, closed.peeks], [true, 3]);
  assert.deepEqual([closed.result.status, closed.halted], ["stopped", 0], closed.comment);
  assert.match(closed.result.reason ?? "", /閉じられていました/);

  // 読み直した状態が、その巡で先に読んだものと違えば、次の巡で判断し直す
  const changed = { mergeStateStatus: "UNSTABLE" };
  const again = await outcomeOf(true, "合図", [{}, { state: "CLOSED" }], [changed]);
  assert.deepEqual([again.sent, again.peeks, again.looked], [true, 2, 2]);

  // ブランチ保護で止められたままなら、CI が来るかが分からなくても 2 巡で人に回す。間に変われば数え直す
  const held = { mergeStateStatus: "BLOCKED", reviewDecision: "REVIEW_REQUIRED" };
  const unreadable = (): string[] => {
    throw new ForgeError("HTTP 403");
  };
  const unknown = { mergeStateStatus: "UNKNOWN" };
  for (const [views, required, rounds] of [
    [[held], () => [], 2],
    [[held], unreadable, 2],
    [[held, unknown, held], () => [], 4],
  ] as const) {
    const handed = await outcomeOf(true, null, [{}], [], { views, required });
    assert.deepEqual([handed.sent, handed.looked], [false, rounds], handed.comment);
    assert.match(handed.result.reason ?? "", /ブランチ保護でマージが止められています/);
  }

  const other = { state: "MERGED", headRefOid: "b".repeat(40), mergeCommit: "c".repeat(40) };
  const elsewhere = await outcomeOf(true, "合図", [{}, other]);
  assert.deepEqual([elsewhere.result.status, elsewhere.halted], ["stopped", 0]);
  assert.equal(elsewhere.result.mergeCommit, null);
  assert.deepEqual(elsewhere.issueLabels, ["okloom:needs-human"]);
  assert.match(elsewhere.comment, /違う形でマージされていました/);

  const stopped = await outcomeOf(true, "合図", [{}]);
  assert.deepEqual([stopped.result.status, stopped.halted], ["stopped", 1]);
  assert.equal(stopped.result.reason, "合図");

  const queued = await outcomeOf(false, null, [{}]);
  assert.deepEqual([queued.result.status, queued.halted], ["unknown", 0]);
  assert.match(queued.result.reason ?? "", /受け付けられましたが、PR はまだマージされていません/);
  assert.deepEqual(queued.issueLabels, ["okloom:needs-human"]);
  assert.match(queued.comment, /マージキューに入っているか/);
});

test("マージの後は、どの例外でも、確かめられなかったこととマージのコミットを残す（#461）", async () => {
  const errors: string[] = [];
  const unexpected = (): never => {
    throw new UnsafePathError("リンクに替わっていた");
  };
  const options = {
    runId: "run-a",
    baseBranch: "main",
    pullRequest: "pr",
    issueNumber: 1,
    get repoRoot(): string {
      return unexpected();
    },
    forge: { createIssue: unexpected },
    output: { stdout: () => {}, stderr: (text: string) => errors.push(text) },
  } as unknown as AutoMergeOptions;
  const merged = "a".repeat(40);
  const [status, , rest] = await checkAfterMerge(
    options,
    merged,
    0,
    ((...args: unknown[]) => args) as never,
  ).then((result) => result as unknown as [string, string, object]);
  assert.equal(status, "base_failed");
  assert.deepEqual(rest, {
    lockWaitMs: 0,
    mergeCommit: merged,
    afterMerge: { commit: merged, gate: null, issue: null },
  });
  assert.match(errors.join(""), /確かめられませんでした。Issue を作れませんでした: リンクに/);
});

test("マージの順番：止まった実行（もういないプロセス）の印は消して取り直す", async () => {
  const lockPath = join(root, "stale.lock");
  // 終わったプロセスの番号を使う
  const child = spawn(process.execPath, ["-e", ""]);
  const pid = child.pid;
  await new Promise((resolve) => child.on("exit", resolve));
  writeFileSync(lockPath, JSON.stringify({ pid, host: hostname(), runId: "dead" }));
  const lock = await acquireMergeLock(lockPath, "alive", { pollMs: 5, timeoutMs: 1000 });
  assert.ok(lock);
  assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).runId, "alive");
  lock.release();

  // 別のホストの印は確かめられないので、消さずに待つ
  writeFileSync(lockPath, JSON.stringify({ pid, host: `${hostname()}-other`, runId: "remote" }));
  const clock = fakeClock();
  assert.equal(
    await acquireMergeLock(lockPath, "x", { pollMs: 5, timeoutMs: 30 }, () => {}, clock),
    null,
  );
  assert.equal(clock.now(), 30);
  assert.ok(existsSync(lockPath));
});

test("マージの順番：PID が使い回されていても、開始の違う印は引き継ぐ。引き継ぐのは消す印を作れた 1 つだけ（#468）", async () => {
  const lockPath = join(root, "reused.lock");
  const own = currentProcess();
  assert.ok(own.start !== null);
  const reused = JSON.stringify({ ...own, start: own.start - 60_000, runId: "dead" });
  writeFileSync(lockPath, reused);
  const lock = await acquireMergeLock(lockPath, "alive", { pollMs: 5, timeoutMs: 0 });
  assert.ok(lock);
  assert.equal(existsSync(`${lockPath}${TAKEOVER_SUFFIX}`), false);
  lock.release();

  // 消す途中で止まった実行の印が残っていれば、引き継がない
  writeFileSync(lockPath, reused);
  writeFileSync(`${lockPath}${TAKEOVER_SUFFIX}`, "");
  const wait = () =>
    acquireMergeLock(lockPath, "x", { pollMs: 5, timeoutMs: 10 }, () => {}, fakeClock());
  assert.equal(await wait(), null);
  assert.equal(readFileSync(lockPath, "utf8"), reused);
  rmSync(`${lockPath}${TAKEOVER_SUFFIX}`);

  // 確かめられない印（書きかけ・動いている自分のもの・別の OS で作ったもの）は消さない
  for (const held of [
    "",
    JSON.stringify({ ...own, runId: "self" }),
    JSON.stringify({ ...own, platform: "other", start: 0, runId: "other-os" }),
  ]) {
    writeFileSync(lockPath, held);
    assert.equal(await wait(), null, held);
    assert.equal(readFileSync(lockPath, "utf8"), held);
  }
});

test("マージの順番：同時に取りに行く複数のプロセスは、放してすぐ終わる持ち主がいても、重ならずに 1 つずつ進む", async () => {
  const lockPath = join(root, "many.lock");
  const log = join(root, "many.log");
  const script = `
import { appendFileSync } from "node:fs";
import { acquireMergeLock } from ${JSON.stringify(new URL("./merge.ts", import.meta.url).href)};
const lock = await acquireMergeLock(process.argv[1], process.argv[2], { pollMs: 5, timeoutMs: 20000 });
appendFileSync(process.argv[3], "start " + process.argv[2] + "\\n");
await new Promise((r) => setTimeout(r, 50));
appendFileSync(process.argv[3], "end " + process.argv[2] + "\\n");
lock.release();
`;
  const runs = ["a", "b", "c", "d", "e", "f"].map(
    (id) =>
      new Promise<number | null>((resolve) => {
        const child = spawn(
          process.execPath,
          ["--input-type=module", "-e", script, lockPath, id, log],
          { stdio: "inherit" },
        );
        child.on("exit", resolve);
      }),
  );
  assert.deepEqual(await Promise.all(runs), [0, 0, 0, 0, 0, 0]);
  const lines = readFileSync(log, "utf8").trim().split("\n");
  assert.equal(lines.length, 12);
  for (let i = 0; i < lines.length; i += 2) {
    const id = lines[i]?.split(" ")[1];
    assert.deepEqual([lines[i], lines[i + 1]], [`start ${id}`, `end ${id}`], lines.join("\n"));
  }
});

test("自動マージをやめるときの PR のコメントと、マージ後に落ちたときの Issue", () => {
  const comment = formatMergeHandOffComment({
    runId: "20261210T000000Z-abcdef",
    reason: "最新のベースブランチ（`ccccccc`）を取り込むと衝突しました",
    details: "衝突したファイル:\n\n- `app/src/value.txt`",
    rounds: [
      {
        round: 1,
        base: "c".repeat(40),
        commit: null,
        gate: null,
        approval: null,
        outcome: "conflict",
        ci: null,
        error: null,
      },
    ],
  });
  assert.match(comment, /自動マージせず、人に回しました（実行 ID `20261210T000000Z-abcdef`）/);
  assert.match(comment, /理由：最新のベースブランチ/);
  assert.match(comment, /- `app\/src\/value.txt`/);
  assert.match(comment, /\| 1 \| `ccccccc` \| — \| — \| 衝突 \|/);
  assert.match(
    comment,
    /`okloom:needs-review` を付けたので、Okloom はこの PR をもうマージしません/,
  );

  const elsewhere = formatMergedElsewhereComment({
    runId: "r1",
    issueNumber: 8,
    reason: "違う形でマージされていました",
  });
  assert.match(elsewhere, /中身を判定しておらず[\s\S]*Issue #8 が片付いていれば閉じて/);

  const failed = {
    runId: "r1",
    baseBranch: "main",
    commit: "e".repeat(40),
    mergeCommit: "e".repeat(40),
    pullRequest: "https://github.com/o/r/pull/9",
    issueNumber: 8,
    failure: "検証ゲートの「①型・lint・テスト」で不合格になりました（command_failed）。",
  };
  const issue = formatBaseFailedIssue({ ...failed, judged: true });
  assert.equal(issue.title, "main が、Okloom の自動マージの後の検証で落ちました（eeeeeee）");
  for (const heading of ["## ゴール", "## 理由", "## 完了条件", "## 参考"]) {
    assert.ok(issue.body.includes(`\n${heading}\n`) || issue.body.startsWith(heading), heading);
  }
  assert.match(issue.body, /https:\/\/github.com\/o\/r\/pull\/9（Issue #8）/);
  assert.match(issue.body, /自動ではリバートしません/);
  assert.match(issue.body, /```text\n検証ゲートの「①型・lint・テスト」で不合格/);
  assert.match(issue.body, /`okloom\/runs\/r1\/`/);

  // 動かせなかったときは、落ちたとは書かない（#446）
  const unverified = formatBaseFailedIssue({ ...failed, failure: "設定が変わった", judged: false });
  assert.match(unverified.title, /検証できませんでした（eeeeeee）/);
  assert.match(unverified.body, /変更が検証で落ちたのではありません/);
  assert.doesNotMatch(unverified.body, /リバート/);
});

test("コマンドの上限を延ばした分は既定の上限に足し、環境変数があればそちらを使う（#410）", () => {
  assert.equal(mergeTimingFromEnv({}, 1000).timeoutMs, DEFAULT_MERGE_TIMING.timeoutMs + 1000);
  assert.equal(mergeTimingFromEnv({ OKLOOM_MERGE_TIMEOUT_MS: "5000" }, 1000).timeoutMs, 5000);
});
