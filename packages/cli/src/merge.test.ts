import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { ciProgress, judgeCiExpectation } from "./ci-expectation.ts";
import type { PullRequestView } from "./forge.ts";
import {
  type AutoMergeOptions,
  acquireMergeLock,
  autoMerge,
  checkAfterMerge,
  DEFAULT_MERGE_TIMING,
  formatMergeTimeoutHeadline,
  mergeTimingFromEnv,
  nextMergeStep,
} from "./merge.ts";
import { formatBaseFailedIssue, formatMergeHandOffComment } from "./report.ts";
import { UnsafePathError } from "./safe-write.ts";
import { failRecordWrites } from "./testing/fail-log-writes.ts";
import { fakeClock } from "./testing/fake-clock.ts";

const root = mkdtempSync(join(tmpdir(), "okloom-merge-"));
after(() => rmSync(root, { recursive: true, force: true }));

const head = "a".repeat(40);
const view = (change: Partial<PullRequestView> = {}): PullRequestView => ({
  state: "OPEN",
  isDraft: false,
  labels: [],
  headRefOid: head,
  mergeStateStatus: "CLEAN",
  reviewDecision: "",
  checks: [{ name: "check", bucket: "pass" }],
  mergeCommit: null,
  ...change,
});
const settled = { headCommit: head, ci: { kind: "done" } as const };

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
  const review = nextMergeStep(
    view({ mergeStateStatus: "BLOCKED", reviewDecision: "REVIEW_REQUIRED" }),
    settled,
  );
  assert.equal(review.kind, "hand_off");
  if (review.kind === "hand_off") assert.equal(review.outcome, "escalated");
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
  assert.deepEqual(nextMergeStep(none, { headCommit: head, ci: waiting }), {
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
      ci: failed,
    }),
    { kind: "hand_off", outcome: "checks_failed", reason: failed.reason },
  );
  // ベースが進んでいれば、CI を待たずに取り込み直す
  assert.equal(
    nextMergeStep(view({ checks: [], mergeStateStatus: "BEHIND" }), {
      headCommit: head,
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
    assert.deepEqual(nextMergeStep(view(overrides), { headCommit: head, ci }), expected);
  }
  assert.equal(nextMergeStep(view({ state: "CLOSED" }), { headCommit: head, ci }).kind, "stop");
});

test("チェックが 1 つもないとき：来るはずなら待ち、来ないはずならマージし、分からなければ待つ（M7 #244）", () => {
  const noChecks = view({ checks: [] });
  const stepOf = (input: Parameters<typeof judgeCiExpectation>[0]) =>
    nextMergeStep(noChecks, {
      headCommit: head,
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
  const locks = {
    where: () => "共有の印",
    holder: () => undefined,
    tryTake: () => ({
      kind: "taken",
      release: async () => {
        throw Object.assign(new Error("full"), { code: "ENOSPC" });
      },
    }),
  };
  const result = await autoMerge({
    runId: "run-a",
    runDir,
    pullRequest: "pr",
    stop: () => "止める合図",
    locks,
    timing: { pollMs: 1, timeoutMs: 1000, issueCloseTimeoutMs: 1 },
    forge: { addPullRequestLabels: () => {}, commentPullRequest: () => {} },
    output: { stdout: () => {}, stderr: (text: string) => errors.push(text) },
  } as unknown as AutoMergeOptions);
  assert.equal(result.status, "stopped");
  assert.equal(result.reason, "止める合図");
  assert.match(errors.join(""), /順番の印を消せませんでした.*ENOSPC/);
  assert.equal(existsSync(join(place, "merge.lock")), false);
  rmSync(place, { recursive: true });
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
