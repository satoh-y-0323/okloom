import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  baseCheckPullRequestLines,
  formatBaseCheckComment,
  judgeBaseCheckLabel,
  runBaseCheck,
} from "./base-check.ts";
import { parseConfig } from "./config.ts";
import { ForgeError, LABEL_BASE_FAILING_OK, type LabelEvent } from "./forge.ts";
import type { SandboxSession } from "./sandbox.ts";
import type { Permission } from "./trust.ts";

const dir = mkdtempSync(join(tmpdir(), "okloom-base-check-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const node = JSON.stringify(process.execPath);
const configOf = (fields: Record<string, unknown>) =>
  parseConfig(
    JSON.stringify({
      version: 1,
      e2e: { commands: ["node e2e.mjs"], evidence: ["evidence/"] },
      issueLabels: ["okloom"],
      ...fields,
    }),
    "test",
  );

let runCount = 0;
const run = (fields: Record<string, unknown>, skippedBy: string | null = null) => {
  runCount++;
  const runDir = join(dir, `run-${runCount}`);
  return {
    runDir,
    outcome: runBaseCheck({
      sandbox: null,
      config: configOf(fields),
      workDir: dir,
      runDir,
      env: process.env,
      skippedBy,
      timeoutMs: 60_000,
      log: () => {},
    }),
  };
};

test("check がすべて通れば passed で、動かしたコマンドとログを残し、止めない", async () => {
  const { runDir, outcome } = run({
    check: { commands: [`${node} -e "console.log('one')"`, `${node} -e "console.log('two')"`] },
  });
  const { record, stop } = await outcome;
  assert.equal(stop, false);
  assert.equal(record.status, "passed");
  assert.equal(record.mode, "enforce");
  assert.equal(record.reason, null);
  assert.deepEqual(
    record.commands.map((c) => [c.exitCode, c.timedOut, c.log]),
    [
      [0, false, "base-check/check-1.log"],
      [0, false, "base-check/check-2.log"],
    ],
  );
  assert.match(readFileSync(join(runDir, "base-check", "check-2.log"), "utf8"), /two/);
});

test("落ちたら、落ちたコマンドまでを残して止め、後のコマンドは動かさない", async () => {
  const failing = `${node} -e "console.error('base broken'); process.exit(4)"`;
  const { runDir, outcome } = run({
    check: { commands: [failing, `${node} -e "console.log('never')"`] },
  });
  const { record, stop } = await outcome;
  assert.equal(stop, true);
  assert.equal(record.status, "failed");
  assert.deepEqual(
    record.commands.map((c) => [c.command, c.exitCode]),
    [[failing, 4]],
  );
  assert.match(
    record.reason ?? "",
    /終了コード 4 で終わりました（ログ: base-check\/check-1\.log）/,
  );
  assert.match(readFileSync(join(runDir, "base-check", "check-1.log"), "utf8"), /base broken/);
});

test("modes.check が observe なら、落ちても記録して止めない。off なら動かさない", async () => {
  const failing = `${node} -e "process.exit(1)"`;
  const observed = await run({ check: { commands: [failing] }, modes: { check: "observe" } })
    .outcome;
  assert.equal(observed.stop, false);
  assert.equal(observed.record.status, "failed");
  assert.equal(observed.record.mode, "observe");
  const off = await run({ check: { commands: [failing] }, modes: { check: "off" } }).outcome;
  assert.equal(off.stop, false);
  assert.equal(off.record.status, "skipped");
  assert.deepEqual(off.record.commands, []);
  assert.match(off.record.reason ?? "", /modes\.check が off/);
});

test("飛ばす明示があれば動かさず、明示した人を残す", async () => {
  const { runDir, outcome } = run(
    { check: { commands: [`${node} -e "process.exit(1)"`] } },
    "alice",
  );
  const { record, stop } = await outcome;
  assert.equal(stop, false);
  assert.equal(record.status, "skipped");
  assert.equal(record.skippedBy, "alice");
  assert.deepEqual(record.commands, []);
  assert.throws(() => readFileSync(join(runDir, "base-check", "check-1.log")));
  assert.match(baseCheckPullRequestLines(record).join("\n"), /alice が `okloom:base-failing-ok`/);
  assert.deepEqual(baseCheckPullRequestLines(null), []);
});

test("check に本番に触れるコマンドがあれば、動かさずに止める", async () => {
  const { outcome } = run({ check: { commands: ["npx wrangler deploy"] } });
  const { record, stop } = await outcome;
  assert.equal(stop, true);
  assert.equal(record.status, "failed");
  assert.deepEqual(record.commands, []);
  assert.match(record.reason ?? "", /本番に触れるコマンド/);
});

test("人に回すコメントに、落ちたコマンド・終了コード・ログの場所を書く", async () => {
  const failing = `${node} -e "process.exit(2)"`;
  const { record } = await run({ check: { commands: [failing] } }).outcome;
  const comment = formatBaseCheckComment({ runId: "r1", headline: "ベースで落ちた", record });
  assert.match(comment, /ベースで落ちた（実行 ID `r1`）/);
  assert.match(comment, /\| 2 \| `base-check\/check-1\.log` \|/);
  assert.match(comment, /okloom\/runs\/r1\//);
  assert.match(comment, /作業役は起動していません/);
});

type Reader = Parameters<typeof judgeBaseCheckLabel>[0];
const readerOf = (events: LabelEvent[], permission: Permission = "write"): Reader => ({
  labelEvents: () => events,
  permissionOf: () => permission,
  isUserName: () => true,
});
const labeled = (login: string | null, type = "User"): LabelEvent => ({
  actor: { login, type, role: "author" },
  createdAt: "2026-12-19T00:00:00Z",
});
const issue = { number: 1, labels: [LABEL_BASE_FAILING_OK] };

test("ラベルは、付けた最後の人が人のアカウントで書き込み権限を持つときだけ効く", () => {
  assert.deepEqual(judgeBaseCheckLabel(readerOf([]), { number: 1, labels: [] }), {
    by: null,
    ignored: null,
  });
  assert.deepEqual(judgeBaseCheckLabel(readerOf([labeled("alice")]), issue), {
    by: "alice",
    ignored: null,
  });
  // 最後に付けた人で決める
  const last = judgeBaseCheckLabel(readerOf([labeled("alice"), labeled("bot", "Bot")]), issue);
  assert.equal(last.by, null);
  assert.match(last.ignored ?? "", /人のアカウントではありません/);
  const readOnly = judgeBaseCheckLabel(readerOf([labeled("mallory")], "read"), issue);
  assert.equal(readOnly.by, null);
  assert.match(readOnly.ignored ?? "", /mallory に書き込み権限がありません/);
  const unknown = judgeBaseCheckLabel(readerOf([]), issue);
  assert.equal(unknown.by, null);
  assert.match(unknown.ignored ?? "", /付けた人がわかりません/);
  const unreadable = judgeBaseCheckLabel(
    {
      ...readerOf([]),
      labelEvents: () => {
        throw new ForgeError("network");
      },
    },
    issue,
  );
  assert.equal(unreadable.by, null);
  assert.match(unreadable.ignored ?? "", /読めませんでした: network/);
});

test("enforce のサンドボックスの中で落ちたら、ベースが壊れているとは限らないことと、止めた操作と直し方を添える（#372）", async () => {
  const command = `${node} -e "process.exit(1)"`;
  const session = (mode: "enforce" | "observe"): SandboxSession => ({
    status: "active",
    wrapper: () => ({
      inside: true,
      wrap: async (line) => ({ command: line, env: {}, finish: () => {} }),
    }),
    scope() {
      return { ...this, release: () => {} };
    },
    failureNote: async () => ({ text: "直し方の文", unsupported: false, known: true, clues: [] }),
    workerNotes: () => [],
    outside: () => {},
    unrouted: () => {},
    record: () => ({
      mode,
      status: "active",
      platform: "linux",
      reason: null,
      network: [],
      writable: [],
      commands: [
        {
          stage: "check",
          command,
          status: "sandboxed",
          reason: null,
          denied: [
            "deny network-outbound example.com:443 (host is not on the allow list)",
            "deny file-write-create /home/someone/.cache/x",
          ],
        },
      ],
      observedHosts: [],
      unverified: [],
    }),
    settle: async () => {},
    decideLost: () => {},
    close: async () => null,
  });
  const runWith = (name: string, mode: "enforce" | "observe") =>
    runBaseCheck({
      config: configOf({ check: { commands: [command] } }),
      workDir: dir,
      runDir: join(dir, name),
      env: process.env,
      skippedBy: null,
      timeoutMs: 60_000,
      log: () => {},
      sandbox: session(mode),
    });
  const { record, stop } = await runWith("sandbox-enforce", "enforce");
  assert.equal(stop, true);
  assert.deepEqual(record.sandbox, { deniedHosts: ["example.com:443"], deniedWrites: 1 });
  assert.match(record.reason ?? "", /ベースが壊れているのではなく/);
  assert.match(record.reason ?? "", /sandbox\.outside に check/);
  assert.match(record.reason ?? "", /直し方の文$/);
  assert.equal(record.reason?.includes("/home/someone"), false);
  const comment = formatBaseCheckComment({ runId: "r", headline: record.reason ?? "", record });
  assert.match(comment, /サンドボックスの中で動かないだけなら/);
  // observe は止めないので、サンドボックスのせいにしない
  const observed = await runWith("sandbox-observe", "observe");
  assert.equal(observed.record.sandbox, undefined);
  assert.doesNotMatch(observed.record.reason ?? "", /サンドボックス/);
});
