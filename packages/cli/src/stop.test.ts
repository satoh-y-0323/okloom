import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { type Issue, LABEL_STOP, type LabelEvent } from "./forge.ts";
import { GitHubError } from "./github.ts";
import {
  createStopGuard,
  formatStoppedIssueComment,
  formatStopReason,
  formatStopSignal,
  readForgeStop,
  readLocalStop,
  readStop,
  type StopReader,
  type StopRecord,
  writeLocalStop,
} from "./stop.ts";
import type { Permission } from "./trust.ts";

const dir = mkdtempSync(join(tmpdir(), "okloom-stop-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const stopIssue = (number: number, title = `止める ${number}`): Issue => ({
  number,
  title,
  body: "",
  url: `https://github.com/o/r/issues/${number}`,
  labels: [LABEL_STOP],
});

/** 停止の Issue・ラベルを付けた出来事・権限を決めた StopReader */
function reader(input: {
  readonly issues: readonly Issue[];
  readonly events: Readonly<Record<number, readonly LabelEvent[]>>;
  readonly permissions?: Readonly<Record<string, Permission>>;
  readonly fail?: boolean;
}): StopReader & { readonly asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    listOpenIssues(labels) {
      if (input.fail === true) throw new GitHubError("gh issue list が失敗しました（HTTP 502）");
      assert.deepEqual(labels, [LABEL_STOP]);
      return [...input.issues];
    },
    labelEvents(number, label) {
      assert.equal(label, LABEL_STOP);
      return [...(input.events[number] ?? [])];
    },
    permissionOf(login) {
      asked.push(login);
      return input.permissions?.[login] ?? "read";
    },
  };
}

const user = (login: string) => ({ login, type: "User", role: "author" as const });

test("GitHub の合図：最後に okloom:stop を付けた人に書き込み権限があるときだけ有効", () => {
  const github = reader({
    issues: [stopIssue(1), stopIssue(2), stopIssue(3), stopIssue(4), stopIssue(5)],
    events: {
      // 前に外部の人が付け、後で管理者が付け直した：最後の人で決める
      1: [
        { actor: user("outsider"), createdAt: "2026-12-14T00:00:00Z" },
        { actor: user("admin1"), createdAt: "2026-12-14T01:00:00Z" },
      ],
      2: [{ actor: user("outsider"), createdAt: "2026-12-14T02:00:00Z" }],
      3: [
        { actor: { login: "bot", type: "Bot", role: "author" }, createdAt: "2026-12-14T03:00:00Z" },
      ],
      4: [],
      5: [{ actor: null, createdAt: "2026-12-14T05:00:00Z" }],
    },
    permissions: { admin1: "admin", outsider: "read" },
  });
  const state = readForgeStop(github);
  assert.deepEqual(state.signals, [
    {
      source: "github",
      by: "admin1",
      at: "2026-12-14T01:00:00Z",
      reason: "止める 1",
      issue: "https://github.com/o/r/issues/1",
    },
  ]);
  assert.equal(state.ignored.length, 4);
  assert.match(state.ignored[0] ?? "", /#2.*outsider に書き込み権限がありません（read）/);
  assert.match(state.ignored[1] ?? "", /#3.*人のアカウントではありません（Bot bot）/);
  assert.match(state.ignored[2] ?? "", /#4.*付けた人がわかりません/);
  assert.match(state.ignored[3] ?? "", /#5.*人のアカウントではありません/);
  // bot と読めない人の権限は読まない
  assert.deepEqual(github.asked, ["admin1", "outsider"]);
});

test("GitHub を読めなければ、止まっているものとして扱う（安全側）", () => {
  const state = readStop(join(dir, "none", "STOP"), reader({ issues: [], events: {}, fail: true }));
  assert.equal(state.signals.length, 1);
  assert.equal(state.signals[0]?.source, "github");
  assert.equal(state.signals[0]?.by, null);
  assert.match(state.signals[0]?.reason ?? "", /読めませんでした.*HTTP 502/);
});

test("GitLab の合図：出どころを gitlab として残し、表示も GitLab と書く（#267）", () => {
  const gitlab = {
    ...reader({
      issues: [stopIssue(1)],
      events: { 1: [{ actor: user("dev.user"), createdAt: "2026-12-14T01:00:00Z" }] },
      permissions: { "dev.user": "write" },
    }),
    kind: "gitlab" as const,
    isUserName: (name: string) => /^[\w.-]+$/.test(name),
  };
  const [signal] = readForgeStop(gitlab).signals;
  assert.equal(signal?.source, "gitlab");
  assert.equal(signal?.by, "dev.user");

  const failed = readStop(join(dir, "none", "STOP"), {
    ...reader({ issues: [], events: {}, fail: true }),
    kind: "gitlab",
  });
  const [unreadable] = failed.signals;
  assert.equal(unreadable?.source, "gitlab");
  assert.match(unreadable?.reason ?? "", /^GitLab の停止の合図を読めませんでした/);
  assert.ok(unreadable);
  assert.match(formatStopSignal(unreadable), /^GitLab・理由「GitLab の停止の合図を/);
  assert.match(
    formatStoppedIssueComment({
      runId: "r",
      branch: "b",
      stop: { checkpoint: "gate", detectedAt: "2026-12-14T01:00:00Z", signals: [unreadable] },
    }),
    /- GitLab の停止の合図を読めなかった/,
  );
  // 古い実行記録の "github" は GitHub の合図として読む
  assert.match(
    formatStopSignal({ source: "github", by: null, at: null, reason: null, issue: null }),
    /^GitHub$/,
  );
});

test("手元の合図：ファイルの止めた人・時刻・理由を読み、読めないファイルも合図とみなす。GitHub の合図と合わせる", () => {
  const ok = join(dir, "ok-STOP");
  writeFileSync(
    ok,
    JSON.stringify({ by: "OS のユーザー a", at: "2026-12-14T00:00:00Z", reason: "見直す" }),
  );
  assert.deepEqual(readLocalStop(ok), {
    source: "local",
    by: "OS のユーザー a",
    at: "2026-12-14T00:00:00Z",
    reason: "見直す",
    issue: null,
  });
  const broken = join(dir, "broken-STOP");
  writeFileSync(broken, "止めて");
  const signal = readLocalStop(broken);
  assert.equal(signal?.source, "local");
  assert.match(signal?.reason ?? "", /停止のファイルを読めません/);
  assert.equal(readLocalStop(join(dir, "missing")), null);

  const both = readStop(
    ok,
    reader({
      issues: [stopIssue(7)],
      events: { 7: [{ actor: user("w"), createdAt: "2026-12-14T07:00:00Z" }] },
      permissions: { w: "write" },
    }),
  );
  assert.deepEqual(
    both.signals.map((s) => [s.source, s.by]),
    [
      ["local", "OS のユーザー a"],
      ["github", "w"],
    ],
  );
  // GitHub を読まない（--status --local）
  assert.equal(readStop(ok, null).signals.length, 1);
});

test("手元の合図は、git の共通ディレクトリの下の okloom を別の場所へのリンクにしていても書ける（#439）", () => {
  const common = join(dir, "linked-git");
  const elsewhere = join(dir, "linked-okloom");
  mkdirSync(common);
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, join(common, "okloom"), "junction");
  writeLocalStop(join(common, "okloom", "STOP"), {
    by: "a",
    at: "2026-12-14T00:00:00Z",
    reason: "見直す",
  });
  assert.equal(readLocalStop(join(elsewhere, "STOP"))?.reason, "見直す");
});

test("区切りの guard：合図がなければ null、あれば区切りと見つけた時刻を付ける。無視した合図の警告は 1 回だけ", () => {
  const errors: string[] = [];
  const output = { stdout: () => {}, stderr: (text: string) => errors.push(text) };
  const events: Record<number, LabelEvent[]> = {
    8: [{ actor: user("outsider"), createdAt: "2026-12-14T08:00:00Z" }],
  };
  const issues = [stopIssue(8)];
  const guard = createStopGuard(join(dir, "none", "STOP"), reader({ issues, events }), output);
  assert.equal(guard("pick"), null);
  assert.equal(guard("worker"), null);
  assert.equal(errors.length, 1);
  assert.match(errors[0] ?? "", /無視しました/);

  events[8] = [{ actor: user("maintainer"), createdAt: "2026-12-14T09:00:00Z" }];
  const stop = createStopGuard(
    join(dir, "none", "STOP"),
    reader({ issues, events, permissions: { maintainer: "admin" } }),
    output,
  )("evaluator");
  assert.equal(stop?.checkpoint, "evaluator");
  assert.ok(!Number.isNaN(Date.parse(stop?.detectedAt ?? "")));
  assert.equal(stop?.signals[0]?.by, "maintainer");
});

test("止めたときの理由とコメント：コメントには合図の Issue の題名を写さない", () => {
  const stop: StopRecord = {
    checkpoint: "gate",
    detectedAt: "2026-12-14T10:00:00Z",
    signals: [
      {
        source: "github",
        by: "maintainer",
        at: "2026-12-14T09:59:00Z",
        reason: "@someone を呼ぶ題名",
        issue: "https://github.com/o/r/issues/9",
      },
      { source: "local", by: "OS のユーザー a", at: null, reason: null, issue: null },
    ],
  };
  const reason = formatStopReason(stop);
  assert.match(reason, /検証ゲートの前で止めました/);
  assert.match(reason, /止めた人 maintainer/);
  assert.match(reason, /手元の停止のファイル/);
  const comment = formatStoppedIssueComment({ runId: "r1", branch: "okloom/issue-1-r1", stop });
  assert.match(comment, /検証ゲートの前で/);
  assert.match(comment, /issues\/9（maintainer）/);
  assert.match(comment, /ランナーの機械の停止のファイル/);
  assert.match(comment, /okloom\/issue-1-r1/);
  assert.doesNotMatch(comment, /@someone/);
});
