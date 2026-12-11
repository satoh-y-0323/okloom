import assert from "node:assert/strict";
import { test } from "node:test";
import {
  describeE2eTestChange,
  type EvidenceFile,
  formatGateFeedback,
  formatGateReport,
  type GateResult,
} from "./gate.ts";

const base = {
  startedAt: "2026-12-10T00:00:00.000Z",
  finishedAt: "2026-12-10T00:01:00.000Z",
  durationMs: 60_000,
  worktreeDir: "/w",
  baseRef: "0123456789abcdef0123456789abcdef01234567",
  projectDir: "app",
  outDir: "/runs/1",
  modes: { check: "enforce", e2e: "enforce" },
  passedStages: [],
  skippedStages: [],
  observed: [],
  commands: [],
  evidence: [],
  baselineChanges: [],
  e2eTestChanges: [],
} as const;

function evidence(count: number): EvidenceFile[] {
  return Array.from({ length: count }, (_, index) => ({
    path: `screenshots/page-${index}.png`,
    stored: `evidence/screenshots/page-${index}.png`,
    bytes: 2048,
    sha256: "ab".repeat(32),
    kind: "image" as const,
  }));
}

const failed: GateResult = {
  ...base,
  ok: false,
  failure: {
    stage: "e2e",
    kind: "command_failed",
    reason: "npm run e2e が失敗しました（終了コード 1）",
    command: "npm run e2e",
    paths: [],
    outputTail: "```\nError: 見つかりません\n",
    logFile: "logs/e2e-1.log",
  },
};

test("作業役への文章に、段・理由・出力の末尾を入れる。出力の ``` でフェンスが崩れない", () => {
  const text = formatGateFeedback(failed);
  assert.match(text, /「②E2E」で不合格/);
  assert.match(text, /終了コード 1/);
  assert.match(text, /````text\n```\nError: 見つかりません\n````/);
});

test("PR の本文は上限の文字数に収め、載らない証拠の数を書く", () => {
  const result: GateResult = { ...base, ok: true, failure: null, evidence: evidence(1000) };
  const report = formatGateReport(result, 5_000);
  assert.ok(report.length <= 5_000, `${report.length} 文字`);
  assert.match(report, /証拠\*\*：1000 件、計 2\.0 MB/);
  assert.match(report, /ほか \d+ 件（実行記録の evidence\/ にあります）/);
});

test("コマンドの表の | はエスケープする", () => {
  const result: GateResult = {
    ...base,
    ok: true,
    failure: null,
    commands: [
      {
        stage: "check",
        command: "a | b",
        exitCode: 0,
        signal: null,
        timedOut: false,
        timeoutMs: 1000,
        durationMs: 1500,
        logFile: "logs/check-1.log",
        outputTail: "",
      },
    ],
  };
  assert.match(
    formatGateReport(result),
    /\| ①型・lint・テスト \| `a \\\| b` \| 成功 \| 1\.5 秒 \|/,
  );
});

test("enforce でない段があれば、モードと、observe で止めなかったものを PR の本文に載せる", () => {
  const result: GateResult = {
    ...base,
    ok: true,
    failure: null,
    modes: { check: "observe", e2e: "off" },
    skippedStages: ["e2e", "evidence"],
    observed: [
      {
        stage: "check",
        kind: "command_failed",
        reason: "npm test が失敗しました（終了コード 1）",
        command: "npm test",
        paths: [],
        outputTail: "",
        logFile: "logs/check-1.log",
      },
    ],
  };
  const report = formatGateReport(result);
  assert.match(report, /モード: ①型・lint・テスト `observe`、②E2E `off`/);
  assert.match(
    report,
    /\*\*observe で止めなかったもの\*\*（enforce なら不合格）:\n\n- ①型・lint・テスト（command_failed）：npm test が失敗しました/,
  );
  assert.doesNotMatch(formatGateReport({ ...base, ok: true, failure: null }), /モード:|observe/);
});

test("E2E のテストの変更を、種類と足した行・消した行の数の文にする。バイナリは行を数えない（M4 #136）", () => {
  assert.equal(
    describeE2eTestChange({
      path: "e2e/a.spec.ts",
      status: "modified",
      insertions: 6,
      deletions: 0,
    }),
    "書き換え。6 行を足し、0 行を消した",
  );
  assert.equal(
    describeE2eTestChange({
      path: "e2e/b.spec.ts",
      status: "deleted",
      insertions: 0,
      deletions: 9,
    }),
    "削除。0 行を足し、9 行を消した",
  );
  assert.equal(
    describeE2eTestChange({
      path: "e2e/c.png",
      status: "added",
      insertions: null,
      deletions: null,
    }),
    "追加。バイナリ",
  );
});
