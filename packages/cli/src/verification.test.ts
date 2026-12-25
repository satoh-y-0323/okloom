import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_MODES } from "./config.ts";
import type { EvaluationResult } from "./evaluator.ts";
import type { GateResult } from "./gate.ts";
import {
  formatVerificationTrailers,
  observationsOf,
  observedTargets,
  parseVerificationTrailers,
  type VerificationRecord,
  verificationMethodsOf,
} from "./verification.ts";

function gate(change: Partial<GateResult> = {}): GateResult {
  return {
    ok: true,
    failure: null,
    startedAt: "2026-12-10T00:00:00.000Z",
    finishedAt: "2026-12-10T00:00:01.000Z",
    durationMs: 1000,
    worktreeDir: "/w",
    baseRef: "b".repeat(40),
    projectDir: ".",
    outDir: "/runs/x/gate-1",
    modes: { check: "enforce", e2e: "enforce" },
    passedStages: ["config", "worktree", "protected", "setup", "check", "e2e", "evidence"],
    skippedStages: [],
    observed: [],
    commands: [],
    evidence: [],
    baselineChanges: [],
    e2eTestChanges: [],
    setupChanges: [],
    ...change,
  } as GateResult;
}

const passed = { passed: true, status: "pass", reason: "ok" } as EvaluationResult;
const failed = {
  passed: false,
  status: "fail",
  reason: "条件 1 が満たされていない",
} as EvaluationResult;

test("合格した方法は、動かして落ちなかった段だけを数える", () => {
  assert.deepEqual(verificationMethodsOf(gate(), passed), ["tests", "e2e", "evaluator"]);
  // off の段と評価役を動かさなかったときは数えない
  assert.deepEqual(
    verificationMethodsOf(
      gate({
        passedStages: ["config", "worktree", "protected", "setup", "e2e", "evidence"],
        skippedStages: ["check"],
      }),
      null,
    ),
    ["e2e"],
  );
  // observe で落ちた評価役・E2E は数えない
  assert.deepEqual(
    verificationMethodsOf(
      gate({ passedStages: ["config", "worktree", "protected", "setup", "check", "e2e"] }),
      failed,
    ),
    ["tests"],
  );
  assert.deepEqual(
    verificationMethodsOf(
      gate({ passedStages: ["config", "worktree", "protected"], skippedStages: ["setup"] }),
      null,
    ),
    [],
  );
});

test("observe で止めなかったものを、段ごとに並べる。評価役は observe のときだけ数える", () => {
  const observedGate = gate({
    observed: [
      {
        stage: "evidence",
        kind: "evidence_missing",
        reason: "証拠がない",
        command: null,
        paths: [],
        outputTail: null,
        logFile: null,
      },
    ],
  });
  assert.deepEqual(observationsOf(observedGate, failed, "observe"), [
    { target: "e2e", kind: "evidence_missing", reason: "証拠がない" },
    { target: "evaluator", kind: "fail", reason: "条件 1 が満たされていない" },
  ]);
  assert.deepEqual(observationsOf(gate(), failed, "enforce"), []);
  assert.deepEqual(observationsOf(gate(), passed, "observe"), []);
  assert.deepEqual(
    observedTargets([{ target: "preToolUseHook" }, { target: "check" }, { target: "check" }]),
    ["check", "preToolUseHook"],
  );
});

test("トレーラーを書いて読み戻せる。「なし」も残す", () => {
  const record: VerificationRecord = {
    runId: "20261210T000000Z-abcdef",
    methods: [],
    modes: { ...DEFAULT_MODES, evaluator: "off", stopHook: "observe" },
    observed: ["stopHook"],
  };
  const text = formatVerificationTrailers(record);
  assert.equal(
    text,
    [
      "Okloom-Run: 20261210T000000Z-abcdef",
      "Okloom-Verified-By: none",
      "Okloom-Modes: check=enforce e2e=enforce evaluator=off stopHook=observe preToolUseHook=enforce testQuality=observe sandbox=off",
      "Okloom-Observed: stopHook",
    ].join("\n"),
  );
  assert.deepEqual(parseVerificationTrailers(text), record);
  // testQuality（#347）より前のトレーラーは、その段を off として読む
  assert.deepEqual(parseVerificationTrailers(text.replace(" testQuality=observe", "")), {
    ...record,
    modes: { ...record.modes, testQuality: "off" },
  });
  // sandbox（#348）より前のトレーラーは、その段を off として読む
  assert.deepEqual(parseVerificationTrailers(text.replace(" sandbox=off", "")), record);
  // squash のコミットの本文や PR の本文（CRLF・前後の文・コードブロック）の中からも読む
  const body = `Okloom が自動マージしました（Issue #1）。\r\n\r\n\`\`\`text\r\n${text.replaceAll("\n", "\r\n")}\r\n\`\`\`\r\n`;
  assert.deepEqual(parseVerificationTrailers(body), record);
  const full: VerificationRecord = {
    runId: "r",
    methods: ["tests", "e2e", "evaluator"],
    modes: DEFAULT_MODES,
    observed: [],
  };
  assert.deepEqual(parseVerificationTrailers(formatVerificationTrailers(full)), full);
});

test("キーが足りない・値が読めない記録は null", () => {
  const text = formatVerificationTrailers({
    runId: "r",
    methods: ["tests"],
    modes: DEFAULT_MODES,
    observed: [],
  });
  assert.equal(parseVerificationTrailers("Okloom-Run: r\n"), null);
  for (const [from, to] of [
    ["Okloom-Verified-By: tests", "Okloom-Verified-By: lint"],
    ["check=enforce", "check=warn"],
    [" preToolUseHook=enforce", ""],
    ["Okloom-Observed: none", "Okloom-Observed: gate"],
  ] as const) {
    assert.equal(parseVerificationTrailers(text.replace(from, to)), null, to);
  }
});
