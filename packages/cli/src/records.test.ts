import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { INCIDENT_FIELD_IDS } from "./incident.ts";
import {
  type AttemptRecord,
  evalRunsDirOf,
  evalsDirOf,
  HOOK_RECORDS_MAX_BYTES,
  parseRunRecord,
  type RunRecord,
  readRunRecords,
  readSecretCheckLines,
  readStopHookLines,
  runsDirOf,
  type SkippedRecord,
  totalCostUsd,
  writeRunRecord,
} from "./records.ts";

const root = mkdtempSync(join(tmpdir(), "okloom-records-"));
after(() => rmSync(root, { recursive: true, force: true }));

const attempt: AttemptRecord = {
  attempt: 1,
  startedAt: "2026-12-10T00:00:00.000Z",
  finishedAt: "2026-12-10T00:02:00.000Z",
  durationMs: 120_000,
  worker: {
    record: "worker-1.json",
    outcome: "ok",
    reason: null,
    durationMs: 80_000,
    numTurns: 7,
    costUsd: 0.5,
    sessionId: "s1",
  },
  headCommit: "a".repeat(40),
  gate: { dir: "gate-1", ok: true, stage: null, kind: null, reason: null, durationMs: 20_000 },
  evaluator: {
    dir: "evaluator-1",
    status: "pass",
    reason: "ok",
    durationMs: 20_000,
    costUsd: 0.25,
  },
  outcome: "passed",
  feedback: null,
  observed: [],
  reports: [],
  traces: [],
  inspections: [],
};

function runRecord(runId: string, change: Partial<RunRecord> = {}): RunRecord {
  return {
    version: 3,
    runId,
    repoRoot: "/repo",
    projectDir: ".",
    base: { branch: "main", commit: "b".repeat(40) },
    issue: { number: 54, title: "記録", url: "https://github.com/o/r/issues/54" },
    branch: `okloom/issue-54-${runId}`,
    worktree: `/home/.okloom/repos/r-1/worktrees/${runId}`,
    maxFailures: 3,
    startedAt: "2026-12-10T00:00:00.000Z",
    finishedAt: "2026-12-10T00:02:05.000Z",
    durationMs: 125_000,
    status: "pr_created",
    reason: null,
    attempts: [attempt],
    commits: ["a".repeat(40)],
    pullRequest: "https://github.com/o/r/pull/55",
    approval: {
      autoMerge: false,
      hits: [{ rule: "escalate_path", detail: "人に回すパス", items: ["CLAUDE.md"] }],
      changedFiles: 2,
      changedLines: 30,
    },
    merge: null,
    budget: { maxCostUsd: 5, maxDurationMs: 3_600_000, exceeded: null },
    modes: {
      check: "enforce",
      e2e: "enforce",
      evaluator: "enforce",
      stopHook: "enforce",
      preToolUseHook: "enforce",
      testQuality: "observe",
      sandbox: "off",
    },
    verification: { methods: ["tests", "e2e", "evaluator"], observed: [] },
    retryOf: null,
    environmentFailure: null,
    quarantined: false,
    readiness: null,
    eval: null,
    strategy: null,
    incident: null,
    investigation: null,
    stop: null,
    ...change,
  };
}

const autoMergeApproval = { autoMerge: true, hits: [], changedFiles: 1, changedLines: 2 };
const gateSummary = {
  dir: "merge-1",
  ok: true,
  stage: null,
  kind: null,
  reason: null,
  durationMs: 9_000,
};

/** 自動マージした記録 */
function mergedRecord(runId: string): RunRecord {
  return runRecord(runId, {
    approval: autoMergeApproval,
    merge: {
      status: "merged",
      reason: null,
      startedAt: "2026-12-10T00:02:05.000Z",
      finishedAt: "2026-12-10T00:03:00.000Z",
      lockWaitMs: 1_500,
      rounds: [
        {
          round: 1,
          base: "c".repeat(40),
          commit: "d".repeat(40),
          gate: gateSummary,
          approval: autoMergeApproval,
          outcome: "merged",
          ci: {
            verdict: "expected",
            requiredChecks: ["build"],
            workflows: ["CI"],
            pushWorkflows: ["CI"],
            countsPush: true,
            unnamed: { pullRequest: 1, push: 0, knownNames: ["CI"] },
            removed: ["Jenkinsfile"],
            reasons: ["ベースブランチの必須チェック：build"],
          },
          error: null,
        },
      ],
      mergeCommit: "e".repeat(40),
      afterMerge: {
        commit: "e".repeat(40),
        gate: { ...gateSummary, dir: "after-merge" },
        issue: null,
      },
    },
  });
}

function write(path: string, content: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
}

test("版 3 の run.json は検証を通り、そのままの値で読める", () => {
  const record = runRecord("r1");
  const parsed = parseRunRecord(JSON.parse(JSON.stringify(record)));
  assert.deepEqual(parsed, { ok: true, value: record });
  assert.equal(totalCostUsd(record), 0.75);
});

test("ゲートの E2E のやり直し（e2eRetry）を読む。足す前の記録にはないまま読む（M4 #149）", () => {
  const record = runRecord("r1");
  const [first] = record.attempts as [AttemptRecord];
  const retried = {
    ...record,
    attempts: [
      {
        ...first,
        gate: {
          ...(first.gate as NonNullable<AttemptRecord["gate"]>),
          e2eRetry: {
            passed: true,
            kind: "command_failed",
            reason: "npm run e2e が失敗しました（終了コード 1）",
            logFile: "logs/e2e-1.log",
          },
        },
      },
    ],
  };
  assert.deepEqual(parseRunRecord(JSON.parse(JSON.stringify(retried))), {
    ok: true,
    value: retried,
  });
  const broken = JSON.parse(JSON.stringify(retried));
  broken.attempts[0].gate.e2eRetry.passed = "yes";
  assert.equal(parseRunRecord(broken).ok, false);
});

test("古い版・版のない記録・形の崩れた記録は、理由を返す", () => {
  const cases: [unknown, RegExp][] = [
    [{ ...runRecord("r"), version: 2 }, /版 2 の記録です。読めるのは版 3 だけです/],
    [{ runId: "r" }, /版のない記録です/],
    [[], /run.json がオブジェクトではありません/],
    [{ ...runRecord("r"), issue: { number: "54", title: "t", url: "u" } }, /run.json.issue.number/],
    [{ ...runRecord("r"), status: "done" }, /run.json.status が .* のどれでもありません: done/],
    [
      {
        ...runRecord("r"),
        attempts: [{ ...attempt, worker: { ...attempt.worker, costUsd: "1" } }],
      },
      /run.json.attempts\[0\].worker.costUsd が数ではありません/,
    ],
    [{ ...runRecord("r"), startedAt: "きのう" }, /run.json.startedAt が時刻ではありません/],
    [{ ...runRecord("r"), status: "running" }, /status（running）と finishedAt が合いません/],
    [{ ...runRecord("r"), pullRequest: null }, /pr_created なのに pullRequest がありません/],
    [
      { ...runRecord("r"), approval: { autoMerge: true, hits: [] } },
      /run.json.approval.changedFiles が数ではありません/,
    ],
    [
      {
        ...runRecord("r"),
        approval: {
          autoMerge: true,
          hits: [{ rule: "issue_label", detail: "d", items: [] }],
          changedFiles: 1,
          changedLines: 1,
        },
      },
      /approval.autoMerge と、当たった規則（hits）が合いません/,
    ],
    [
      { ...mergedRecord("r"), approval: runRecord("r").approval },
      /merge があるのに、PR がないか、承認判定が自動マージしてよいではありません/,
    ],
    [
      { ...mergedRecord("r"), merge: { ...mergedRecord("r").merge, mergeCommit: null } },
      /merge.status（merged）と、mergeCommit・afterMerge が合いません/,
    ],
    [
      {
        ...mergedRecord("r"),
        merge: { ...mergedRecord("r").merge, status: "needs_review", afterMerge: null },
      },
      /merge.status（needs_review）と、mergeCommit・afterMerge が合いません/,
    ],
    [
      {
        ...mergedRecord("r"),
        merge: {
          ...mergedRecord("r").merge,
          rounds: [{ ...mergedRecord("r").merge?.rounds[0], outcome: "rebased" }],
        },
      },
      /run.json.merge.rounds\[0\].outcome が .* のどれでもありません: rebased/,
    ],
  ];
  for (const [value, reason] of cases) {
    const parsed = parseRunRecord(value);
    assert.equal(parsed.ok, false, JSON.stringify(value));
    if (!parsed.ok) assert.match(parsed.reason, reason);
  }
});

test("承認判定（approval）を足す前の版 3 の記録は、approval を null として読む", () => {
  const { approval: _, ...old } = runRecord("r");
  const parsed = parseRunRecord(old);
  assert.equal(parsed.ok, true);
  if (parsed.ok) assert.equal(parsed.value.approval, null);
});

test("自動マージの記録（merge）を読む。足す前の版 3 の記録は、merge を null として読む", () => {
  const merged = mergedRecord("r");
  assert.deepEqual(parseRunRecord(merged), { ok: true, value: merged });
  const { merge: _, ...old } = runRecord("r");
  const parsed = parseRunRecord(old);
  assert.equal(parsed.ok, true);
  if (parsed.ok) assert.equal(parsed.value.merge, null);
});

test("自動マージされたか分からない記録（unknown）を読み、マージのコミットを持つものは断る（#467）", () => {
  const merged = mergedRecord("r");
  const unknown = {
    ...merged,
    merge: { ...merged.merge, status: "unknown", reason: "x", mergeCommit: null, afterMerge: null },
  };
  assert.deepEqual(parseRunRecord(unknown), { ok: true, value: unknown });
  assert.equal(
    parseRunRecord({ ...unknown, merge: { ...merged.merge, status: "unknown", reason: "x" } }).ok,
    false,
  );
});

test("自動マージの巡の、CI が来るはずかの判定（ci）を読む。足す前の記録は null として読む（M7 #244）", () => {
  const merged = mergedRecord("r");
  const rounds = merged.merge?.rounds ?? [];
  const { ci: _, ...oldRound } = rounds[0] ?? ({} as never);
  const parsed = parseRunRecord({ ...merged, merge: { ...merged.merge, rounds: [oldRound] } });
  assert.equal(parsed.ok, true);
  if (parsed.ok) assert.equal(parsed.value.merge?.rounds[0]?.ci, null);
  const broken = parseRunRecord({
    ...merged,
    merge: { ...merged.merge, rounds: [{ ...rounds[0], ci: { verdict: "maybe" } }] },
  });
  assert.equal(broken.ok, false);
});

test("自動マージの巡の、失敗した操作と元のエラーの文（error）を読む。足す前の記録は null として読む（M7 #286）", () => {
  const merged = mergedRecord("r");
  const rounds = merged.merge?.rounds ?? [];
  const failed = {
    ...rounds[0],
    outcome: "error",
    error: "gh pr merge 1 が失敗しました（終了コード 1）: x",
  };
  const parsed = parseRunRecord({ ...merged, merge: { ...merged.merge, rounds: [failed] } });
  assert.equal(parsed.ok, true);
  if (parsed.ok) assert.equal(parsed.value.merge?.rounds[0]?.error, failed.error);
  const { error: _, ...oldRound } = rounds[0] ?? ({} as never);
  const old = parseRunRecord({ ...merged, merge: { ...merged.merge, rounds: [oldRound] } });
  assert.equal(old.ok, true);
  if (old.ok) assert.equal(old.value.merge?.rounds[0]?.error, null);
  const broken = parseRunRecord({
    ...merged,
    merge: { ...merged.merge, rounds: [{ ...rounds[0], error: 1 }] },
  });
  assert.equal(broken.ok, false);
});

test("モード（modes）・検証の記録（verification）・試行の observed を読む。足す前の版 3 の記録は null と空として読む", () => {
  const observed = runRecord("r", {
    modes: {
      check: "observe",
      e2e: "enforce",
      evaluator: "off",
      stopHook: "enforce",
      preToolUseHook: "observe",
      testQuality: "enforce",
      sandbox: "off",
    },
    verification: { methods: ["e2e"], observed: ["check", "preToolUseHook"] },
    attempts: [
      {
        ...attempt,
        evaluator: null,
        observed: [{ target: "check", kind: "command_failed", reason: "npm test が失敗しました" }],
      },
    ],
  });
  assert.deepEqual(parseRunRecord(observed), { ok: true, value: observed });
  const { modes: _m, verification: _v, ...old } = runRecord("r");
  const { observed: _o, ...oldAttempt } = attempt;
  const parsed = parseRunRecord({ ...old, attempts: [oldAttempt] });
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.value.modes, null);
    assert.equal(parsed.value.verification, null);
    assert.deepEqual(parsed.value.attempts[0]?.observed, []);
  }
  for (const change of [
    { modes: { ...runRecord("r").modes, check: "warn" } },
    { modes: { check: "enforce" } },
    { verification: { methods: [], observed: ["gate"] } },
    { attempts: [{ ...attempt, observed: [{ target: "x", kind: "k", reason: "r" }] }] },
  ]) {
    assert.equal(
      parseRunRecord({ ...runRecord("r"), ...change }).ok,
      false,
      JSON.stringify(change),
    );
  }
});

test("費用と時間の上限（budget）を読む。足す前の版 3 の記録は、budget を null として読む", () => {
  const exceeded = runRecord("r", {
    status: "needs_human",
    reason: "上限",
    pullRequest: null,
    approval: null,
    budget: { maxCostUsd: 2, maxDurationMs: 60_000, exceeded: "cost" },
  });
  assert.deepEqual(parseRunRecord(exceeded), { ok: true, value: exceeded });
  const { budget: _, ...old } = runRecord("r");
  const parsed = parseRunRecord(old);
  assert.equal(parsed.ok, true);
  if (parsed.ok) assert.equal(parsed.value.budget, null);
  for (const budget of [
    { maxCostUsd: 0, maxDurationMs: 60_000, exceeded: null },
    { maxCostUsd: 1, maxDurationMs: 60_000, exceeded: "tokens" },
    { maxCostUsd: 1, exceeded: null },
  ]) {
    assert.equal(parseRunRecord({ ...runRecord("r"), budget }).ok, false, JSON.stringify(budget));
  }
});

test("ベースのコミットの check（baseCheck）を読む。足す前の記録は省略のまま読む（#321）", () => {
  const baseCheck = {
    status: "failed",
    mode: "enforce",
    durationMs: 1200,
    commands: [
      { command: "npm test", exitCode: 1, timedOut: false, log: "base-check/check-1.log" },
      { command: "npm run lint", exitCode: null, timedOut: true, log: "base-check/check-2.log" },
    ],
    skippedBy: null,
    reason: "落ちた",
  } as const;
  const failed = runRecord("r", { status: "needs_human", reason: "落ちた", baseCheck });
  assert.deepEqual(parseRunRecord(failed), { ok: true, value: failed });
  // サンドボックスの中で落ちた記録（#372）
  const sandboxed = runRecord("r", {
    status: "needs_human",
    reason: "落ちた",
    baseCheck: { ...baseCheck, sandbox: { deniedHosts: ["example.com:443"], deniedWrites: 2 } },
  });
  assert.deepEqual(parseRunRecord(sandboxed), { ok: true, value: sandboxed });
  const parsed = parseRunRecord(runRecord("r"));
  assert.equal(parsed.ok, true);
  if (parsed.ok) assert.equal(parsed.value.baseCheck ?? null, null);
  for (const broken of [
    { ...baseCheck, status: "unknown" },
    { ...baseCheck, mode: "strict" },
    { ...baseCheck, commands: [{ command: "x", exitCode: 1.5, timedOut: false, log: "l" }] },
    { ...baseCheck, skippedBy: 1 },
    { ...baseCheck, sandbox: { deniedHosts: "example.com", deniedWrites: 2 } },
  ]) {
    assert.equal(
      parseRunRecord({ ...runRecord("r"), baseCheck: broken }).ok,
      false,
      JSON.stringify(broken),
    );
  }
});

test("差分に足された見えない文字（hiddenCharacters）を読む。形が崩れていれば断る（#481）", () => {
  const hiddenCharacters = {
    findings: [
      { path: "a.ts", line: 3, kinds: ["異体字セレクター"], codes: ["U+FE01"], count: 12 },
      { path: "b.ts", line: null, kinds: ["タグ文字"], codes: ["U+E0041"], count: 1 },
    ],
    messages: [
      { commit: "a".repeat(40), line: 1, kinds: ["タグ文字"], codes: ["U+E0041"], count: 1 },
    ],
    more: false,
    skipped: [{ path: "x.png", reason: "binary" as const }],
  };
  const record = { ...runRecord("r1"), hiddenCharacters };
  assert.deepEqual(parseRunRecord(JSON.parse(JSON.stringify(record))), { ok: true, value: record });
  const broken = {
    ...record,
    hiddenCharacters: { ...hiddenCharacters, skipped: [{ path: "x", reason: "?" }] },
  };
  assert.equal(parseRunRecord(broken).ok, false);
});

test("サンドボックスで使おうとした srt の版（sandbox.srt）を読む。足す前の記録も読める（#382）", () => {
  const old: NonNullable<RunRecord["sandbox"]> = {
    mode: "enforce",
    status: "unavailable",
    platform: "linux",
    reason: "使えない",
    network: [],
    writable: [],
    commands: [],
    observedHosts: [],
    unverified: [],
  };
  for (const sandbox of [
    old,
    { ...old, srt: { version: "0.0.99", required: "0.0.83" } },
    { ...old, srt: { version: null, required: "0.0.83" } },
    // 依存のキャッシュの置き場所（#407）
    {
      ...old,
      caches: [
        { env: "DEMO_CACHE", place: "moved" as const },
        { env: "OTHER_CACHE", place: "user" as const },
      ],
    },
  ]) {
    const value = runRecord("r", { sandbox });
    assert.deepEqual(parseRunRecord(value), { ok: true, value });
  }
  for (const srt of [null, "0.0.83", { version: "0.0.99" }, { version: 1, required: "0.0.83" }]) {
    const broken = { ...runRecord("r"), sandbox: { ...old, srt } };
    assert.equal(parseRunRecord(broken).ok, false, JSON.stringify(srt));
  }
  for (const caches of [{}, [{ env: "DEMO_CACHE" }], [{ env: "DEMO_CACHE", place: "home" }]]) {
    const broken = { ...runRecord("r"), sandbox: { ...old, caches } };
    assert.equal(parseRunRecord(broken).ok, false, JSON.stringify(caches));
  }
});

test("障害の Issue の報告の項目（incident.fields）を読む。足す前の記録は null として読む（M6 #203）", () => {
  const fields = Object.fromEntries(INCIDENT_FIELD_IDS.map((id) => [id, `${id} の中身`]));
  const incident = { labels: ["incident"], severity: "medium", severityLabels: [], answers: [] };
  const withFields = runRecord("r", {
    incident: { ...incident, fields } as unknown as RunRecord["incident"],
  });
  assert.deepEqual(parseRunRecord(JSON.parse(JSON.stringify(withFields))), {
    ok: true,
    value: withFields,
  });
  const old = parseRunRecord({ ...runRecord("r"), incident });
  assert.equal(old.ok, true);
  if (old.ok) assert.equal(old.value.incident?.fields, null);
  const broken = { ...fields, what: 1 };
  assert.equal(
    parseRunRecord({ ...runRecord("r"), incident: { ...incident, fields: broken } }).ok,
    false,
  );
});

test("緊急停止（stop）を読む。status の stopped と、自動マージを止めた pr_created だけが持つ（M7 #227）", () => {
  const stop = {
    checkpoint: "gate",
    detectedAt: "2026-12-14T00:00:00.000Z",
    signals: [
      {
        source: "github",
        by: "maintainer",
        at: "2026-12-14T00:00:00Z",
        reason: "止める",
        issue: "https://github.com/o/r/issues/9",
      },
    ],
  } as const;
  const stopped = { ...runRecord("r"), status: "stopped" as const, reason: "止めた", stop };
  assert.deepEqual(parseRunRecord(JSON.parse(JSON.stringify(stopped))), {
    ok: true,
    value: stopped,
  });
  // 足す前の記録は null として読む
  const { stop: _stop, ...old } = runRecord("r");
  const parsed = parseRunRecord(old);
  assert.equal(parsed.ok && parsed.value.stop, null);
  // stopped なのに stop がない・ほかの結末に stop がある・合図が空・知らない区切りは崩れた記録
  assert.equal(parseRunRecord({ ...stopped, stop: null }).ok, false);
  assert.equal(parseRunRecord({ ...runRecord("r"), status: "needs_human", stop }).ok, false);
  assert.equal(parseRunRecord({ ...stopped, stop: { ...stop, signals: [] } }).ok, false);
  assert.equal(parseRunRecord({ ...stopped, stop: { ...stop, checkpoint: "lunch" } }).ok, false);
  // PR を作った実行は、自動マージを止めた（merge.status が stopped）ときだけ stop を持てる
  assert.equal(
    parseRunRecord({ ...runRecord("r"), stop: { ...stop, checkpoint: "merge" } }).ok,
    false,
  );
  // 自動マージの結末と止めた理由は、実行を閉じる前（running）にも一緒に残せる（#467）
  const merged = mergedRecord("r");
  const merge = {
    ...merged.merge,
    status: "stopped" as const,
    reason: "x",
    mergeCommit: null,
    afterMerge: null,
  };
  const running = { ...merged, status: "running", finishedAt: null, stop } as const;
  assert.deepEqual(
    [merge, { ...merge, status: "needs_review" as const }, null].map(
      (kept) => parseRunRecord({ ...running, merge: kept }).ok,
    ),
    [true, false, false],
  );
});

test("知らない項目は無視して読む（同じ版のうちに項目を足せる）", () => {
  const parsed = parseRunRecord({ ...runRecord("r"), budgetUsd: 5 });
  assert.equal(parsed.ok, true);
});

test("writeRunRecord は形の崩れた記録を書かない", () => {
  const dir = join(root, "write");
  mkdirSync(dir);
  assert.throws(
    () => writeRunRecord(dir, { ...runRecord("w"), status: "running" }),
    /run.json の形が崩れています/,
  );
  writeRunRecord(dir, runRecord("w"));
  assert.equal(readRunRecords(root, ["write"]).skipped[0]?.reason.includes("runId（w）"), true);
});

test("readRunRecords は、読めない実行と hook の記録の崩れた行を理由付きで飛ばし、ほかを読む", () => {
  const runs = join(root, "runs");
  write(join(runs, "1-good", "run.json"), runRecord("1-good"));
  write(
    join(runs, "1-good", "stop-hook.jsonl"),
    [
      {
        time: "2026-12-10T00:01:00.000Z",
        sessionId: "s1",
        decision: "block",
        blocks: 1,
        problems: ["x"],
      },
      "{壊れた行",
      {
        time: "2026-12-10T00:01:30.000Z",
        sessionId: "s1",
        decision: "pass",
        blocks: 1,
        problems: [],
      },
      {
        time: "2026-12-10T00:01:40.000Z",
        sessionId: "s2",
        decision: "observe",
        blocks: 0,
        problems: ["チェックが通っていません"],
      },
    ]
      .map((line) => (typeof line === "string" ? line : JSON.stringify(line)))
      .join("\n"),
  );
  write(
    join(runs, "1-good", "pre-tool-use-hook.jsonl"),
    `${JSON.stringify({
      time: "2026-12-10T00:00:30.000Z",
      runId: "1-good",
      sessionId: "s1",
      toolName: "Bash",
      toolUseId: "t1",
      decision: "deny",
      hits: [
        { path: ".okloom/config.json", source: "リダイレクト", protectedBy: "常に保護するパス" },
      ],
      commands: [{ command: "git push", rule: "push は Okloom が行います" }],
      problems: [],
    })}\n${JSON.stringify({ decision: "allow" })}\n`,
  );
  write(join(runs, "2-old", "run.json"), { version: 2, runId: "2-old" });
  write(join(runs, "3-broken", "run.json"), "{");
  write(join(runs, "4-hook-only", "stop-hook.jsonl"), "");
  write(join(runs, "5-other-id", "run.json"), runRecord("someone-else"));
  write(join(runs, "not-a-dir.txt"), "x");

  const { runs: loaded, skipped } = readRunRecords(runs);
  assert.deepEqual(
    loaded.map((r) => r.run.runId),
    ["1-good"],
  );
  const [good] = loaded;
  assert.deepEqual(good?.preToolUseHook[0]?.commands, [
    { command: "git push", rule: "push は Okloom が行います" },
  ]);
  assert.deepEqual(
    good?.stopHook.map((line) => line.decision),
    ["block", "pass", "observe"],
  );
  assert.deepEqual(good?.preToolUseHook[0]?.hits, [
    { path: ".okloom/config.json", protectedBy: "常に保護するパス" },
  ]);
  assert.deepEqual(
    skipped.map((s) => [s.runId, s.file, s.line]),
    [
      ["1-good", "stop-hook.jsonl", 2],
      ["1-good", "pre-tool-use-hook.jsonl", 2],
      ["2-old", "run.json", null],
      ["3-broken", "run.json", null],
      ["4-hook-only", "run.json", null],
      ["5-other-id", "run.json", null],
    ],
  );
  assert.match(skipped[2]?.reason ?? "", /版 2 の記録/);
  assert.match(skipped[3]?.reason ?? "", /JSON として読めません/);
  assert.match(skipped[4]?.reason ?? "", /run.json がありません/);
  assert.match(skipped[5]?.reason ?? "", /ディレクトリの名前と違います/);

  // 実行 ID を指定すると、その実行だけを読む
  assert.deepEqual(
    readRunRecords(runs, ["9-missing"]).skipped[0]?.reason,
    "実行記録のディレクトリがありません",
  );
  assert.deepEqual(readRunRecords(join(root, "nowhere")), { runs: [], skipped: [] });
});

test("readSecretCheckLines：絞り込みを確かめた hook の記録を読み、壊れた行は理由を添えて飛ばす（#485）", () => {
  const runDir = join(root, "secret-checks");
  assert.deepEqual(readSecretCheckLines(runDir), []);
  const line = {
    time: "2026-12-31T00:00:00.000Z",
    role: "worker",
    toolName: "Grep",
    toolUseId: "toolu_1",
    checks: [{ path: "*.json", result: "clear" }],
  };
  const lines = [
    line,
    { ...line, checks: [{ path: "*.json", result: "ok" }] },
    { ...line, role: "x" },
  ];
  mkdirSync(join(runDir, "hooks"), { recursive: true });
  writeFileSync(
    join(runDir, "hooks", "secret-checks.jsonl"),
    `${lines.map((value) => JSON.stringify(value)).join("\n")}\n{`,
  );
  const skipped: SkippedRecord[] = [];
  assert.deepEqual(readSecretCheckLines(runDir, skipped), [line]);
  assert.deepEqual(
    skipped.map((s) => s.line),
    [2, 3, 4],
  );
});

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test("readRunRecords は開始時刻の順、同じなら実行 ID の順に返す（同じ秒の実行の ID の順に頼らない）", () => {
  const runs = join(root, "order");
  // 同じ秒に始まった 2 回。乱数の部分で ID の順が実行の順と逆になる
  const later = "20261210T000000Z-000000";
  const earlier = "20261210T000000Z-ffffff";
  const tie = "20261210T000000Z-888888";
  write(join(runs, later, "run.json"), runRecord(later, { startedAt: "2026-12-10T00:00:00.900Z" }));
  write(
    join(runs, earlier, "run.json"),
    runRecord(earlier, { startedAt: "2026-12-10T00:00:00.100Z" }),
  );
  write(join(runs, tie, "run.json"), runRecord(tie, { startedAt: "2026-12-10T00:00:00.900Z" }));
  assert.deepEqual(
    readRunRecords(runs).runs.map((r) => r.run.runId),
    [earlier, later, tie],
  );
  assert.deepEqual(
    readRunRecords(runs, [tie, later, earlier]).runs.map((r) => r.run.runId),
    [earlier, later, tie],
  );
});

test("置き場所は git の共通ディレクトリの下で、worktree の中からでも同じ", () => {
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "--quiet");
  git(
    repo,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.com",
    "commit",
    "--quiet",
    "--allow-empty",
    "-m",
    "init",
  );
  const worktree = join(root, "wt");
  git(repo, "worktree", "add", "--quiet", "-b", "w", worktree);
  const expected = join(realpathSync(repo), ".git", "okloom", "runs");
  assert.equal(
    realpathSync.native(join(runsDirOf(repo), "..", "..")),
    realpathSync.native(join(expected, "..", "..")),
  );
  assert.equal(runsDirOf(worktree), runsDirOf(repo));
  assert.throws(() => runsDirOf(tmpdir()), /git の共通ディレクトリがわかりません/);
  // 評価セットの採点は、同じ okloom/ の下の evals/<採点 ID>/runs に分ける（M4 #116）
  assert.equal(evalsDirOf(worktree), join(runsDirOf(repo), "..", "evals"));
  assert.equal(evalRunsDirOf(repo, "e-1"), join(runsDirOf(repo), "..", "evals", "e-1", "runs"));
});

test("やり直しのもと（retryOf）・環境のせいの失敗・隔離・報告を読む。足す前の版 3 の記録は null・false・空として読む", () => {
  const returned = runRecord("r", {
    status: "returned",
    reason: "作業役が環境のせいで動けませんでした（crashed）",
    pullRequest: null,
    approval: null,
    retryOf: "20261210T000000Z-abcdef",
    environmentFailure: { role: "evaluator", kind: "crashed", reason: "異常終了" },
    quarantined: true,
    attempts: [
      {
        ...attempt,
        reports: [
          { role: "worker", target: "pre_tool_use_hook", detail: "誤検知" },
          { role: "evaluator", target: "gate", detail: "証拠が古い" },
        ],
      },
    ],
  });
  assert.deepEqual(parseRunRecord(returned), { ok: true, value: returned });
  const { retryOf: _r, environmentFailure: _e, quarantined: _q, ...old } = runRecord("r");
  const { reports: _p, ...oldAttempt } = attempt;
  const parsed = parseRunRecord({ ...old, attempts: [oldAttempt] });
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.value.retryOf, null);
    assert.equal(parsed.value.environmentFailure, null);
    assert.equal(parsed.value.quarantined, false);
    assert.deepEqual(parsed.value.attempts[0]?.reports, []);
  }
  for (const change of [
    // 環境のせいの失敗は、戻した実行にだけある
    { environmentFailure: { role: "worker", kind: "crashed", reason: "x" } },
    // 隔離したなら、環境のせいの失敗がある
    { ...returned, environmentFailure: null },
    { ...returned, environmentFailure: { role: "runner", kind: "crashed", reason: "x" } },
    { attempts: [{ ...attempt, reports: [{ role: "worker", target: "x", detail: "d" }] }] },
    { quarantined: "yes" },
    { retryOf: 1 },
  ]) {
    assert.equal(
      parseRunRecord({ ...runRecord("r"), ...change }).ok,
      false,
      JSON.stringify(change),
    );
  }
});

test("準備完了の判定（readiness）を読む。足す前の版 3 の記録は null として読む", () => {
  const readiness = {
    ready: false,
    report: ".okloom/readiness.json",
    unmet: ["evalSet"],
    reasons: ["評価セットがある: .okloom/evals/ がありません"],
  };
  const parsed = parseRunRecord({ ...runRecord("r"), readiness });
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.value.readiness, readiness);
  const { readiness: _, ...old } = runRecord("r");
  const oldParsed = parseRunRecord(old);
  assert.ok(oldParsed.ok);
  assert.equal(oldParsed.value.readiness, null);
  for (const broken of [
    { ...readiness, unmet: ["lint"] },
    { ...readiness, reasons: [1] },
    { ...readiness, ready: "no" },
  ]) {
    assert.equal(parseRunRecord({ ...runRecord("r"), readiness: broken }).ok, false);
  }
});

test("構成と effort（strategy）を読む。足す前の版 3 の記録は null として読む（M5 #165）", () => {
  const strategy = {
    structure: "single",
    worker: { effort: "high", source: "config" },
    evaluator: { effort: null, source: "default" },
    reason:
      "構成は single（Issue を 1 つずつ進める）。作業役の effort は設定（effort.worker）で high に固定",
  };
  const parsed = parseRunRecord({ ...runRecord("r"), strategy });
  assert.ok(parsed.ok);
  // #167 より前の記録は、並列の可否と判定の材料を null として読む
  assert.deepEqual(parsed.value.strategy, { ...strategy, parallelAllowed: null, signals: null });
  const { strategy: _, ...old } = runRecord("r");
  const oldParsed = parseRunRecord(old);
  assert.ok(oldParsed.ok);
  assert.equal(oldParsed.value.strategy, null);
  for (const broken of [
    { ...strategy, structure: "team" },
    { ...strategy, worker: { effort: "ultra", source: "config" } },
    { ...strategy, evaluator: { effort: null, source: "guess" } },
    { ...strategy, evaluator: undefined },
    { ...strategy, reason: 1 },
  ]) {
    assert.equal(parseRunRecord({ ...runRecord("r"), strategy: broken }).ok, false);
  }
});

test("戦略セレクタの並列の可否と判定の材料を読む（M5 #167）", () => {
  const signals = {
    criteria: 9,
    bodyChars: 1200,
    bodyBasis: "incident",
    large: true,
    riskLabels: ["risky"],
    history: { runs: 3, retriedRuns: 1, sameIssueExhausted: 0, averageCostUsd: 0.8 },
    struggled: true,
    costCapped: false,
  };
  const strategy = {
    structure: "single",
    parallelAllowed: false,
    worker: { effort: "high", source: "selector" },
    evaluator: { effort: "high", source: "selector" },
    signals,
    reason: "大きい",
  };
  const parsed = parseRunRecord({ ...runRecord("r"), strategy });
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.value.strategy, strategy);
  const noHistory = { ...strategy, signals: { ...signals, history: null } };
  const parsedNoHistory = parseRunRecord({ ...runRecord("r"), strategy: noHistory });
  assert.ok(parsedNoHistory.ok);
  assert.deepEqual(parsedNoHistory.value.strategy, noHistory);
  // M6 #213 の前の記録（bodyBasis がない）は、本文の全体を数えていた
  const { bodyBasis: _, ...beforeBasis } = signals;
  const parsedBefore = parseRunRecord({
    ...runRecord("r"),
    strategy: { ...strategy, signals: beforeBasis },
  });
  assert.ok(parsedBefore.ok);
  assert.equal(parsedBefore.value.strategy?.signals?.bodyBasis, "body");
  for (const broken of [
    { ...strategy, parallelAllowed: "yes" },
    { ...strategy, signals: { ...signals, criteria: -1 } },
    { ...strategy, signals: { ...signals, bodyBasis: "title" } },
    { ...strategy, signals: { ...signals, riskLabels: [1] } },
    { ...strategy, signals: { ...signals, history: { ...signals.history, runs: 1.5 } } },
  ]) {
    assert.equal(parseRunRecord({ ...runRecord("r"), strategy: broken }).ok, false);
  }
});

test("採点の実行（eval）を読む。passed は採点の実行だけで、採点の実行は Issue を持たず PR を作らない（M4 #116）", () => {
  const evalRun = {
    ...runRecord("r"),
    issue: { number: 0, title: "事例", url: "" },
    status: "passed",
    pullRequest: null,
    eval: { id: "e-1", caseId: "m1-agg-min", round: 2 },
  };
  const parsed = parseRunRecord(evalRun);
  assert.deepEqual(parsed, { ok: true, value: evalRun });
  const { eval: _, ...old } = runRecord("r");
  const oldParsed = parseRunRecord(old);
  assert.ok(oldParsed.ok);
  assert.equal(oldParsed.value.eval, null);
  for (const change of [
    // passed は採点の実行だけ
    { status: "passed", pullRequest: null },
    // 採点の実行は PR を作らない
    { ...evalRun, status: "pr_created", pullRequest: "https://github.com/o/r/pull/1" },
    // 採点の実行の issue.number は 0、それ以外は 1 以上
    { ...evalRun, issue: { number: 3, title: "事例", url: "" } },
    { issue: { number: 0, title: "Issue", url: "" } },
    { ...evalRun, eval: { id: "e-1", caseId: "c", round: 0 } },
    { ...evalRun, eval: { id: "e-1", round: 1 } },
  ]) {
    assert.equal(
      parseRunRecord({ ...runRecord("r"), ...change }).ok,
      false,
      JSON.stringify(change),
    );
  }
});

test("調査キットの結果（investigation）を読む。足す前の記録は null として読む（M6 #202）", () => {
  const investigation = {
    collectedAt: "2026-12-14T10:00:00.000Z",
    dir: "investigation",
    maxTotalBytes: 262144,
    totalBytes: 120,
    sources: [
      {
        id: "app",
        kind: "file",
        status: "ok",
        detail: null,
        originalBytes: 300,
        bytes: 120,
        truncated: true,
        redactions: { email: 2, ipv4: 1 },
      },
      {
        id: "errors",
        kind: "command",
        status: "failed",
        detail: "終了コード 1",
        originalBytes: 0,
        bytes: 0,
        truncated: false,
        redactions: {},
      },
    ],
  };
  const parsed = parseRunRecord({ ...runRecord("r"), investigation });
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.value.investigation, investigation);
  const { investigation: _, ...old } = runRecord("r");
  const oldParsed = parseRunRecord(old);
  assert.ok(oldParsed.ok);
  assert.equal(oldParsed.value.investigation, null);
  for (const source of [
    { ...investigation.sources[0], status: "maybe" },
    { ...investigation.sources[0], redactions: { email: -1 } },
    { ...investigation.sources[0], kind: "http" },
  ]) {
    assert.equal(
      parseRunRecord({ ...runRecord("r"), investigation: { ...investigation, sources: [source] } })
        .ok,
      false,
    );
  }
});

test("動かした Okloom の版（#349）：読み書きでき、ない記録は省略のまま、崩れていれば断る", () => {
  const harness = {
    okloomVersion: "0.2.0",
    commit: "unknown",
    dirty: false,
    source: "unknown" as const,
  };
  const parsed = parseRunRecord(JSON.parse(JSON.stringify(runRecord("r", { harness }))));
  assert.deepEqual(parsed.ok ? parsed.value.harness : parsed.reason, harness);
  const old = parseRunRecord(runRecord("r"));
  assert.ok(old.ok && !("harness" in old.value));
  assert.equal(
    parseRunRecord({ ...runRecord("r"), harness: { ...harness, source: "npm" } }).ok,
    false,
  );
});

test("サンドボックスの記録し直しの印と、届かなかった送信の数を読む（#383）", () => {
  const command = {
    stage: "check",
    command: "node rounds",
    status: "sandboxed",
    reason: null,
    denied: [],
  } as const;
  const sandbox: NonNullable<RunRecord["sandbox"]> = {
    mode: "enforce",
    status: "active",
    platform: "linux",
    reason: null,
    network: [],
    writable: [],
    commands: [
      command,
      { ...command, rerecord: true, unrouted: 2 },
      { ...command, rerecord: true, unrouted: null },
      { ...command, rerecord: true, unsettled: true },
    ],
    observedHosts: [],
    unverified: [],
  };
  const value = runRecord("r", { sandbox });
  assert.deepEqual(parseRunRecord(value), { ok: true, value });
  const broken = {
    ...value,
    sandbox: { ...sandbox, commands: [{ ...command, unrouted: "2" }] },
  };
  assert.equal(parseRunRecord(broken).ok, false);
});

test("試行の Stop hook の結末を読む。足す前の記録は省略のまま、知らない結末は断る（#410）", () => {
  const parse = (stopHook?: unknown) =>
    parseRunRecord({
      ...runRecord("20261224-000000-aaaa"),
      attempts: [stopHook === undefined ? attempt : { ...attempt, stopHook }],
    });
  const of = (stopHook?: unknown) => {
    const parsed = parse(stopHook);
    assert.ok(parsed.ok, JSON.stringify(parsed));
    return parsed.value.attempts[0];
  };
  assert.equal(of()?.stopHook, undefined);
  assert.equal(of(null)?.stopHook, null);
  const summary = { outcome: "unverified", reason: "時間が足りない" };
  assert.deepEqual(of(summary)?.stopHook, summary);
  assert.equal(parse({ outcome: "skipped", reason: null }).ok, false);
});

test("writeRunRecord：書く先と同じ中身を別の名前でも持つファイルを変えずに、置き換える（#439）", () => {
  const top = mkdtempSync(join(tmpdir(), "okloom-run-record-"));
  try {
    const dir = join(top, "run");
    mkdirSync(dir);
    const other = join(top, "other.txt");
    writeFileSync(other, "keep\n");
    linkSync(other, join(dir, "run.json"));
    writeRunRecord(dir, runRecord("20261225T000000Z-000000"));
    assert.equal(readFileSync(other, "utf8"), "keep\n");
    assert.match(readFileSync(join(dir, "run.json"), "utf8"), /20261225T000000Z-000000/);
    assert.deepEqual(readdirSync(dir), ["run.json"]);
  } finally {
    rmSync(top, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("hook の記録は hooks/ を先に読み、ふつうのファイルでないものと大きすぎるものは、理由を付けて読まない（#439）", () => {
  const runs = join(root, "hook-records");
  const lines = (dir: string): string[] => {
    const skipped: SkippedRecord[] = [];
    const read = readStopHookLines(dir, skipped);
    return [...read.map((line) => line.decision), ...skipped.map((s) => s.reason)];
  };
  const line = (decision: string): string =>
    `${JSON.stringify({ time: "2026-01-01T00:00:00Z", runId: "r", sessionId: "s", maxBlocks: 3, decision, blocks: 0, problems: [] })}\n`;
  // 前の版の hook は、すぐ下に書いた
  const old = join(runs, "old");
  mkdirSync(join(old, "hooks"), { recursive: true });
  writeFileSync(join(old, "stop-hook.jsonl"), line("pass"));
  assert.deepEqual(lines(old), ["pass"]);
  writeFileSync(join(old, "hooks", "stop-hook.jsonl"), line("block"));
  assert.deepEqual(lines(old), ["block"]);

  const linked = join(runs, "linked");
  mkdirSync(join(linked, "hooks"), { recursive: true });
  linkSync(join(old, "stop-hook.jsonl"), join(linked, "hooks", "stop-hook.jsonl"));
  assert.match(lines(linked).join(), /ふつうのファイルではない/);

  const large = join(runs, "large");
  mkdirSync(join(large, "hooks"), { recursive: true });
  const file = join(large, "hooks", "stop-hook.jsonl");
  writeFileSync(file, line("pass"));
  truncateSync(file, HOOK_RECORDS_MAX_BYTES + 1);
  assert.match(lines(large).join(), /MiB を超えている/);
});
