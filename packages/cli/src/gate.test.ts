import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createE2eTurn,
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
  evidencePlaces: ["evidence/"],
  baselineChanges: [],
  e2eTestChanges: [],
  rewrites: [],
  e2eRetry: null,
  reproduction: null,
  mobilePlatforms: null,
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

test("E2E をやり直して通ったら、PR の本文に 1 回目の理由・ログ・出力の末尾を残す（M4 #149）", () => {
  const firstFailure = {
    stage: "e2e",
    kind: "command_failed",
    reason: "npm run screenshot が失敗しました（終了コード 1）",
    command: "npm run screenshot",
    paths: [],
    outputTail: "Protocol error (Page.captureScreenshot)",
    logFile: "logs/e2e-1.log",
  } as const;
  const passed: GateResult = {
    ...base,
    ok: true,
    failure: null,
    e2eRetry: { firstFailure, firstCommands: [], passed: true },
  };
  const report = formatGateReport(passed);
  assert.match(report, /\*\*E2E のやり直し\*\*[^\n]*通りました。環境の揺らぎとみなし/);
  assert.match(report, /`logs\/e2e-1\.log`/);
  assert.match(report, /1 回目の理由: npm run screenshot が失敗しました/);
  assert.match(report, /1 回目の E2E の出力の末尾[\s\S]*Protocol error/);

  const failedTwice: GateResult = {
    ...base,
    ok: false,
    failure: { ...firstFailure, logFile: "logs/e2e-retry-1.log" },
    e2eRetry: { firstFailure, firstCommands: [], passed: false },
  };
  assert.match(formatGateReport(failedTwice), /また落ちました/);
  assert.match(formatGateFeedback(failedTwice), /同じコミットで 1 回やり直し、2 回とも落ちました/);
  assert.match(formatGateFeedback(failedTwice), /1 回目の理由: npm run screenshot が失敗しました/);
  assert.doesNotMatch(formatGateFeedback(failed), /やり直し/);
});

test("E2E の順番は来た順に 1 つずつ渡し、放すまで次に渡さない。放す関数は何度呼んでもよい（M5 #168）", async () => {
  const turn = createE2eTurn();
  const events: string[] = [];
  // 各ジョブは、テストが finish を呼ぶまで順番を持ち続ける（時間ではなく、終わらせた出来事で進める）
  const finish = new Map<string, () => void>();
  const started = new Map<string, () => void>();
  const startedOf = (name: string) =>
    new Promise<void>((resolve) => {
      started.set(name, resolve);
    });
  const job = async (name: string): Promise<void> => {
    const release = await turn();
    events.push(`${name}:start`);
    const done = new Promise<void>((resolve) => {
      finish.set(name, resolve);
    });
    started.get(name)?.();
    await done;
    events.push(`${name}:end`);
    release();
    release();
  };
  const aStarted = startedOf("a");
  const bStarted = startedOf("b");
  const cStarted = startedOf("c");
  const jobs = [job("a"), job("b"), job("c")];
  await aStarted;
  // a が順番を持っている間は、b と c は始まらない。待っている間に動ける処理をすべて先に流してから確かめる
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ["a:start"]);
  finish.get("a")?.();
  await bStarted;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ["a:start", "a:end", "b:start"]);
  finish.get("b")?.();
  await cStarted;
  finish.get("c")?.();
  await Promise.all(jobs);
  assert.deepEqual(events, ["a:start", "a:end", "b:start", "b:end", "c:start", "c:end"]);
});

test("段が書き換えたファイルは、変更に含まれるものを先に本文へ載せ、要るならコミットするよう作業役に返す（#446）", () => {
  const others = Array.from({ length: 30 }, (_, i) => `gen/${i}.txt`);
  const rewrites = [
    { stage: "setup" as const, overlapping: ["src/a.txt"], others },
    { stage: "check" as const, overlapping: [], others: ["src/b.txt"] },
  ];
  const report = formatGateReport({ ...failed, rewrites });
  assert.match(
    report,
    /- setup（31 件。はじめの 1 件は、この変更に含まれるファイル）：src\/a\.txt、gen\/0\.txt.* ほか 11 件\n- check（1 件）：src\/b\.txt\n/,
  );
  const feedback = formatGateFeedback({ ...failed, rewrites });
  assert.match(feedback, /check が.*要るなら、コミットしてください: src\/b\.txt$/m);
  assert.doesNotMatch(formatGateReport(failed), /書き換わった/);
});
