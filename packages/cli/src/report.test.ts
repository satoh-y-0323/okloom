import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_MODES } from "./config.ts";
import type { EvaluationResult } from "./evaluator.ts";
import type { GateResult } from "./gate.ts";
import type { AttemptRecord } from "./records.ts";
import {
  formatAttemptsTable,
  formatDisputeFeedback,
  formatHandOffComment,
  formatMergedIssueCloseReason,
  formatMergedIssueComment,
  formatNoChangesFeedback,
  formatPullRequestBody,
  PR_BODY_MAX_CHARS,
  pullRequestTitle,
} from "./report.ts";
import { parseFindings } from "./review-findings.ts";

const base = "0123456789abcdef0123456789abcdef01234567";

function gate(evidenceCount = 1): GateResult {
  return {
    ok: true,
    failure: null,
    startedAt: "2026-12-10T00:00:00.000Z",
    finishedAt: "2026-12-10T00:00:01.000Z",
    durationMs: 1000,
    worktreeDir: "/w",
    baseRef: base,
    projectDir: "app",
    outDir: "/runs/x/gate-2",
    modes: { check: "enforce", e2e: "enforce" },
    skippedStages: [],
    observed: [],
    evidencePlaces: ["evidence/"],
    baselineChanges: [],
    e2eTestChanges: [],
    rewrites: [],
    e2eRetry: null,
    reproduction: null,
    mobilePlatforms: null,
    passedStages: ["config", "worktree", "protected", "setup", "check", "e2e", "evidence"],
    commands: [
      {
        stage: "check",
        command: "npm run check",
        exitCode: 0,
        signal: null,
        timedOut: false,
        timeoutMs: 1,
        durationMs: 1,
        logFile: "logs/check-1.log",
        outputTail: "",
      },
      {
        stage: "e2e",
        command: "npm run e2e",
        exitCode: 0,
        signal: null,
        timedOut: false,
        timeoutMs: 1,
        durationMs: 1,
        logFile: "logs/e2e-1.log",
        outputTail: "",
      },
    ],
    evidence: Array.from({ length: evidenceCount }, (_, i) => ({
      path: `e2e-results/shot-${i}.png`,
      stored: `evidence/e2e-results/shot-${i}.png`,
      bytes: 2048,
      sha256: "a".repeat(64),
      kind: "image" as const,
    })),
  };
}

const evaluation: EvaluationResult = {
  passed: true,
  status: "pass",
  reason: "すべて満たしている",
  criteria: ["一覧を並べ替えられる"],
  verdict: {
    criteria: [
      { index: 1, result: "pass", reason: "E2E で確かめた", evidence: ["e2e/sort.spec.ts"] },
    ],
    concerns: [],
    baselineChanges: [],
    e2eTestChanges: [],
    testLinks: [],
    summary: "すべて満たしている",
  },
  problems: [],
  claudeFailure: null,
  reports: [],
  trace: null,
  leftoverProcesses: null,
  sessionId: "s",
  costUsd: 0.25,
  startedAt: "",
  finishedAt: "",
  durationMs: 0,
  worktreeDir: "/w",
  baseRef: base,
  headCommit: "f".repeat(40),
  projectDir: "app",
  outDir: "/runs/x/evaluator-2",
};

const attempts: AttemptRecord[] = [
  {
    attempt: 1,
    startedAt: "2026-12-10T00:00:00.000Z",
    finishedAt: "2026-12-10T00:01:00.000Z",
    durationMs: 60_000,
    worker: {
      record: "worker-1.json",
      outcome: "ok",
      reason: null,
      durationMs: 40_000,
      numTurns: 5,
      costUsd: 1,
      sessionId: "a",
    },
    headCommit: "1".repeat(40),
    gate: {
      dir: "gate-1",
      ok: false,
      stage: "check",
      kind: "command_failed",
      reason: "npm run check が失敗",
      durationMs: 20_000,
    },
    evaluator: null,
    outcome: "gate_failed",
    feedback:
      "検証ゲートの「①型・lint・テスト」で不合格になりました（command_failed）。\n```\nerror\n```",
    observed: [],
    reports: [],
    traces: [],
    inspections: [],
  },
  {
    attempt: 2,
    startedAt: "2026-12-10T00:00:00.000Z",
    finishedAt: "2026-12-10T00:01:00.000Z",
    durationMs: 60_000,
    worker: {
      record: "worker-2.json",
      outcome: "ok",
      reason: null,
      durationMs: 30_000,
      numTurns: 3,
      costUsd: 0.5,
      sessionId: "b",
    },
    headCommit: "2".repeat(40),
    gate: { dir: "gate-2", ok: true, stage: null, kind: null, reason: null, durationMs: 10_000 },
    evaluator: {
      dir: "evaluator-2",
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
  },
];

const input = {
  runId: "20261210T000000Z-abcdef",
  issue: { number: 12, title: "並べ替え" },
  attempts,
  gate: gate(),
  evaluation,
  workerSummary: "並べ替えを足しました",
  commits: [`${"2".repeat(40)} 並べ替えを足す`],
  changedFiles: ["app/src/sort.ts", "app/package.json"],
  verification: {
    runId: "20261210T000000Z-abcdef",
    methods: ["tests", "e2e", "evaluator"] as const,
    modes: DEFAULT_MODES,
    observed: [],
  },
  approval: {
    autoMerge: false,
    hits: [
      {
        rule: "dependency_files" as const,
        detail: "依存の定義ファイルを変えています",
        items: ["app/package.json"],
      },
    ],
    changedFiles: 2,
    changedLines: 40,
  },
};

test("PR の本文は PR テンプレートの見出しの順に並び、Issue・証拠・判定・各回の結果を載せる", () => {
  const body = formatPullRequestBody(input);
  const template = readFileSync(
    fileURLToPath(new URL("../../../.github/pull_request_template.md", import.meta.url)),
    "utf8",
  );
  const headings = [...template.matchAll(/^## .+$/gm)].map((m) => m[0]);
  assert.ok(headings.length >= 4);
  const positions = headings.map((heading) => body.search(new RegExp(`^${heading}$`, "m")));
  assert.ok(
    positions.every((at, i) => at >= 0 && (i === 0 || at > (positions[i - 1] ?? 0))),
    JSON.stringify(positions),
  );
  assert.match(body, /^## 関連 Issue\n\nCloses #12\n/);
  assert.match(body, /- E2E：`npm run e2e` を Okloom が動かして合格。証拠 1 件/);
  assert.match(body, /- テスト：`npm run check`/);
  assert.match(body, /### 検証ゲート：合格/);
  assert.match(body, /e2e-results\/shot-0\.png/);
  assert.match(body, /### 評価役：合格/);
  assert.match(body, /\| 1 \| 一覧を並べ替えられる \| 合格 \|/);
  assert.match(
    body,
    /\| 1 \| 完了 `1111111` \| 不合格：①型・lint・テスト（command_failed） \| — \| 不合格（①②） \|/,
  );
  assert.match(body, /\| 2 \| 完了 `2222222` \| 合格 \| 合格 \| 合格 \|/);
  assert.match(body, /\$1\.75/);
  assert.match(body, /- `app\/package\.json`/);
  assert.match(body, /- `2222222` 並べ替えを足す/);
  // 承認判定は「何で検証したか」の中に、判定と根拠を載せる
  assert.match(
    body,
    /### 承認判定\n\n判定：\*\*人に回す\*\*.*\n\n- `dependency_files`：依存の定義ファイルを変えています\n {2}- `app\/package\.json`\n\n差分の大きさ：2 ファイル、40 行/,
  );
  assert.ok(body.indexOf("### 承認判定") > body.indexOf("## 何で検証したか（証拠）"));
  assert.ok(body.indexOf("### 承認判定") < body.indexOf("## 追加した依存とその理由"));
  assert.equal(pullRequestTitle(input.issue), "並べ替え (#12)");
  // 検証の記録は、機械で読めるトレーラーの形で載せる
  assert.match(
    body,
    /```text\nOkloom-Run: 20261210T000000Z-abcdef\nOkloom-Verified-By: tests, e2e, evaluator\nOkloom-Modes: check=enforce e2e=enforce evaluator=enforce stopHook=enforce preToolUseHook=enforce testQuality=observe sandbox=off\nOkloom-Observed: none\n```/,
  );
  assert.ok(body.indexOf("### 検証の記録") > body.indexOf("## 何で検証したか（証拠）"));
});

test("enforce でない段は、何で検証したかに動かしていない・止めなかったことを書き、記録に残す", () => {
  const observedGate: GateResult = {
    ...gate(0),
    modes: { check: "observe", e2e: "enforce" },
    passedStages: ["config", "worktree", "protected", "setup", "e2e"],
    observed: [
      {
        stage: "check",
        kind: "command_failed",
        reason: "npm run check が失敗しました",
        command: "npm run check",
        paths: [],
        outputTail: "",
        logFile: "logs/check-1.log",
      },
    ],
  };
  const [first, second] = attempts as [AttemptRecord, AttemptRecord];
  const body = formatPullRequestBody({
    ...input,
    gate: observedGate,
    evaluation: null,
    attempts: [
      first,
      {
        ...second,
        evaluator: null,
        observed: [{ target: "check", kind: "command_failed", reason: "落ちた" }],
      },
    ],
    verification: {
      runId: "r",
      methods: [],
      modes: { ...DEFAULT_MODES, check: "observe", evaluator: "off" },
      observed: ["check"],
    },
  });
  assert.match(
    body,
    /- テスト：`npm run check` を Okloom が動かして落ちましたが、observe なので止めませんでした/,
  );
  assert.match(body, /- その他：動かしていません（設定の modes で off）/);
  assert.match(body, /### 評価役：動かしていません（設定の modes\.evaluator が off）/);
  assert.match(body, /\*\*検証されていません\*\*/);
  assert.match(body, /enforce でない段と hook：check（observe）、evaluator（off）/);
  assert.match(body, /Okloom-Verified-By: none\n/);
  assert.match(body, /Okloom-Observed: check\n/);
  assert.match(
    body,
    /\| 2 \| 完了 `2222222` \| 合格（observe で止めず：command_failed） \| — \| 合格 \|/,
  );
});

test("依存の定義ファイルが変わっていなければ、追加した依存は「なし」", () => {
  const body = formatPullRequestBody({
    ...input,
    changedFiles: ["app/src/sort.ts"],
    approval: { autoMerge: true, hits: [], changedFiles: 1, changedLines: 3 },
  });
  assert.match(body, /## 追加した依存とその理由\n\nなし/);
  assert.match(body, /判定：\*\*自動マージしてよい\*\*/);
});

test("合格の後の指摘が上限いっぱいでも、証拠の表と後ろの節は削られず、入らない指摘は件数に数える（#487）", () => {
  const long = (char: string) => Array.from({ length: 30 }, () => char.repeat(2_000));
  const parsed = parseFindings(
    JSON.stringify({
      findings: Array.from({ length: 60 }, () => ({
        what: "*".repeat(2_000),
        steps: long("_"),
        code: long("`"),
        impact: "data_loss",
        origin: "before",
        chosen: long("`"),
      })),
    }),
    (text) => text,
  );
  assert.ok(parsed);
  const many = { ...input, gate: gate(50) };
  const evidenceIn = (body: string): number =>
    body.match(/^\| .*shot-\d+\.png.*\|$/gm)?.length ?? 0;
  const body = formatPullRequestBody({
    ...many,
    reviewFindings: {
      status: "asked",
      kind: null,
      reason: null,
      attempt: 1,
      dir: "findings-1",
      durationMs: 1,
      costUsd: 1,
      ...parsed,
    },
  });
  const section = /### 合格の後の指摘[\s\S]*?(?=\n### |\n## )/.exec(body)?.[0] ?? "";
  assert.ok(section.length > 1_000 && section.length < 10_000, String(section.length));
  const shown = section.match(/^\d+\. /gm)?.length ?? 0;
  assert.ok(shown >= 1, section);
  assert.match(section, new RegExp(`ほかに ${50 - shown} 件あります`));
  assert.ok(evidenceIn(body) >= 50, String(evidenceIn(body)));
  assert.equal(evidenceIn(body), evidenceIn(formatPullRequestBody(many)));
  assert.match(body, /### 各回の結果[\s\S]*## 追加した依存とその理由[\s\S]*Okloom が作成しました/);
});

test("作業役の応答や証拠が多くても、本文は GitHub の上限に収まる", () => {
  const body = formatPullRequestBody({
    ...input,
    gate: gate(3000),
    workerSummary: "x".repeat(100_000),
  });
  assert.ok(body.length <= PR_BODY_MAX_CHARS, String(body.length));
  assert.match(body, /## 追加した依存とその理由/);
  assert.match(body, /### 各回の結果/);
});

test("作業役と評価役の Okloom への報告を、PR の本文と人に回すコメントに載せる", () => {
  const reported: AttemptRecord[] = [
    {
      ...(attempts[0] as AttemptRecord),
      reports: [
        { role: "worker", target: "pre_tool_use_hook", detail: "npm run format が止められた" },
      ],
    },
    {
      ...(attempts[1] as AttemptRecord),
      reports: [{ role: "evaluator", target: "gate", detail: "証拠が古い" }],
    },
  ];
  const body = formatPullRequestBody({ ...input, attempts: reported });
  assert.match(body, /### Okloom への報告/);
  assert.match(
    body,
    /- 1 回目の作業役：`pre_tool_use_hook`\n\n {2}```text\n {2}npm run format が止められた/,
  );
  assert.match(body, /- 2 回目の評価役：`gate`/);
  assert.ok(body.indexOf("### Okloom への報告") > body.indexOf("### 各回の結果"));
  assert.ok(body.indexOf("### Okloom への報告") < body.indexOf("## 追加した依存とその理由"));
  const comment = formatHandOffComment({
    runId: "r1",
    branch: "b",
    attempts: reported,
    headline: "人に回します。",
    pushed: false,
  });
  assert.match(comment, /### Okloom への報告[\s\S]*証拠が古い/);
  // 報告がなければ節を作らない
  assert.doesNotMatch(formatPullRequestBody(input), /Okloom への報告/);
});

test("人に回すコメントに、各回の落ちた理由と、ラベルの外し方を書く", () => {
  const failed: AttemptRecord = { ...attempts[0], attempt: 2 } as AttemptRecord;
  const input = {
    runId: "r1",
    branch: "okloom/issue-12-r1",
    attempts: [attempts[0] as AttemptRecord, failed],
    headline: "3 回直させましたが合格しませんでした。",
    pushed: false,
  };
  const comment = formatHandOffComment(input);
  assert.match(comment, /^3 回直させましたが合格しませんでした。（実行 ID `r1`）/);
  assert.match(comment, /### 1 回目：不合格（①②）/);
  assert.match(comment, /### 2 回目：不合格（①②）/);
  // 理由の中の ``` でフェンスが閉じない
  assert.match(comment, /````text\n検証ゲート/);
  assert.match(comment, /手元のブランチ `okloom\/issue-12-r1`/);
  assert.match(comment, /`okloom:needs-human` ラベルを外す/);
  // コミットがなく、ブランチも片付けたなら、残っているとは書かない（#461）
  const empty = formatHandOffComment({ ...input, noCommits: true });
  assert.doesNotMatch(empty, /作業役のコミットは/);
  assert.match(empty, /`okloom:needs-human` ラベルを外す/);
});

test("作業役がコミットを作らなかった回は、作業役の申告を載せ、閉じるか書き足すかを人に促す（M4 #86）", () => {
  const feedback = formatNoChangesFeedback("Issue の変更はもう main に入っています。\n");
  assert.match(feedback, /コミットを 1 件も作らずに終えた/);
  assert.match(feedback, /判定には使っていない申告/);
  assert.match(feedback, /もう main に入っています。$/);
  assert.match(formatNoChangesFeedback("  "), /応答はありませんでした/);
  const noChanges: AttemptRecord = {
    ...(attempts[0] as AttemptRecord),
    gate: null,
    evaluator: null,
    outcome: "no_changes",
    feedback,
  };
  const comment = formatHandOffComment({
    runId: "r1",
    branch: "okloom/issue-12-r1",
    attempts: [noChanges],
    headline: "コミットがありません。",
    pushed: false,
  });
  assert.match(comment, /### 1 回目：中断（作業役がコミットを作らなかった）/);
  assert.match(
    comment,
    /\| 1 \| 完了 `[0-9a-f]{7}` \| — \| — \| 中断（作業役がコミットを作らなかった） \|/,
  );
  assert.match(comment, /もう main に入っています/);
  assert.match(comment, /すでに片付いているなら、閉じてください/);
  assert.match(comment, /`okloom:needs-human` ラベルを外す/);
  // コミットがないので、ブランチに残っているとは書かない
  assert.doesNotMatch(comment, /手元のブランチ/);
});

test("評価役が人が決めるべきと判定した回は、その理由と、やり直させずに人に回したことを書く（M5 #188）", () => {
  const needsHuman: AttemptRecord = {
    ...(attempts[0] as AttemptRecord),
    outcome: "evaluator_needs_human",
    feedback: "評価役の判定で不合格になりました。\n- 人が決めること: 条件 1 と 4 が食い違う",
  };
  const comment = formatHandOffComment({
    runId: "r1",
    branch: "okloom/issue-12-r1",
    attempts: [needsHuman],
    headline: "評価役が人に回しました。",
    pushed: false,
  });
  assert.match(
    comment,
    /### 1 回目：人に回す（③ が Issue のままでは決められないと判定）[\s\S]*人が決めること: 条件 1 と 4 が食い違う/,
  );
  assert.match(comment, /作業役にやり直させずに人に回しました。作業役の変更はマージしていません/);
  assert.match(comment, /手元のブランチ `okloom\/issue-12-r1`/);
  assert.match(comment, /`okloom:needs-human` ラベルを外す/);
});

test("評価役の判定への異議で人に回したコメントに、評価役の理由と作業役の報告を 1 回ずつ載せる（#479）", () => {
  const reports = [
    {
      role: "worker",
      target: "evaluator",
      detail: "前提の 1 行目に例外がある\n完了条件 1 は満たす",
    },
    { role: "worker", target: "gate", detail: "別の報告" },
    // 多く長くても、切らずに全部載せる
    ...[1, 2, 3, 4].map((n) => ({
      role: "worker" as const,
      target: "evaluator" as const,
      detail: `${"長".repeat(1_900)}（終わり ${n}）`,
    })),
  ] as const;
  const base = attempts[0] as AttemptRecord;
  const commentOf = (issueKind: "task" | "incident" | "deps"): string =>
    formatHandOffComment({
      runId: "r1",
      branch: "okloom/issue-12-r1",
      attempts: [
        { ...base, attempt: 1, outcome: "evaluator_failed", feedback: "例外は Issue にない" },
        { ...base, attempt: 2, outcome: "gate_failed", feedback: "未コミット" },
        {
          ...base,
          attempt: 3,
          outcome: "evaluator_disputed",
          reports,
          feedback: formatDisputeFeedback(reports),
        },
      ],
      headline: "人に回します。",
      pushed: false,
      issueKind,
    });
  const comment = commentOf("task");
  assert.match(comment, /### 1 回目：不合格（③）[\s\S]*例外は Issue にない/);
  assert.match(
    comment,
    /### 3 回目：人に回す（作業役が、③[^\n]*[\s\S]*- 前提の 1 行目に例外がある\n {2}完了条件 1 は満たす/,
  );
  assert.equal(comment.split("前提の 1 行目に例外がある").length, 2);
  // ほかの報告は、いつもの節に載る
  assert.match(comment, /### Okloom への報告[\s\S]*別の報告/);
  assert.match(comment, /評価役の理由は上の「1 回目」に、作業役の報告は「3 回目」/);
  for (const n of [1, 2, 3, 4]) assert.ok(comment.includes(`（終わり ${n}）`), `報告 ${n} がない`);
  // 直し方は、次の実行に効くものを種類ごとに示す
  assert.match(comment, /Issue の完了条件に書き足してから/);
  assert.match(commentOf("incident"), /Issue の報告の項目（期待した動きなど）に書き足してから/);
  assert.match(commentOf("deps"), /書き足しても次の実行には渡りません/);
  assert.match(comment, /作業役の変更は合格にしておらず、マージしていません/);
});

test("各回の結果の表に、E2E を同じコミットでやり直したことを書く。#149 より前の記録（e2eRetry がない）はそのまま（M4 #149）", () => {
  const [first, second] = attempts as [AttemptRecord, AttemptRecord];
  const retry = {
    kind: "command_failed",
    reason: "npm run screenshot が失敗しました（終了コード 1）",
    logFile: "logs/e2e-1.log",
  };
  const passed: AttemptRecord = {
    ...second,
    gate: {
      ...(second.gate as NonNullable<AttemptRecord["gate"]>),
      e2eRetry: { ...retry, passed: true },
    },
  };
  const failedTwice: AttemptRecord = {
    ...first,
    gate: {
      dir: "gate-1",
      ok: false,
      stage: "e2e",
      kind: "command_failed",
      reason: "落ちた",
      durationMs: 1,
      e2eRetry: { ...retry, passed: false },
    },
  };
  const table = formatAttemptsTable([failedTwice, passed]);
  assert.match(
    table,
    /\| 1 \| [^|]* \| 不合格：②E2E（command_failed）（E2E をやり直しても落ちた） \|/,
  );
  assert.match(
    table,
    /\| 2 \| [^|]* \| 合格（E2E が 1 回落ち、やり直して通った：command_failed） \|/,
  );
  assert.match(formatAttemptsTable([second]), /\| 2 \| [^|]* \| 合格 \|/);
});

test("自動マージした後に Okloom が Issue を閉じるときの理由は、ベースが既定のブランチか・待ったかの事実に合わせる（M7 #266）", () => {
  const merged = {
    runId: "20261217T000000Z-abcdef",
    pullRequest: "https://gitlab.example.test/group/app/-/merge_requests/2",
    mergeCommit: base,
  };
  const notDefault = formatMergedIssueComment({
    ...merged,
    baseBranch: "trial",
    reason: { kind: "not_default" },
  });
  assert.match(
    notDefault,
    /を `trial` に自動マージしました（`0123456`、実行 ID `20261217T000000Z-abcdef`）/,
  );
  assert.match(
    notDefault,
    /`trial` はリポジトリの既定のブランチではないので、PR の `Closes` ではこの Issue が閉じられません。/,
  );
  assert.doesNotMatch(notDefault, /GitHub/);

  const notClosed = formatMergedIssueComment({
    ...merged,
    baseBranch: "main",
    reason: { kind: "not_closed", waitedMs: 300_000 },
  });
  assert.match(
    notClosed,
    /`main` はリポジトリの既定のブランチなので PR の `Closes` でこの Issue が閉じられるはずですが、マージの後 5 分待っても開いたままでした。/,
  );
  assert.doesNotMatch(notClosed, /既定のブランチではない/);
  assert.match(
    formatMergedIssueComment({
      ...merged,
      baseBranch: "main",
      reason: { kind: "not_closed", waitedMs: 0 },
    }),
    /マージの後 0 秒待っても/,
  );
  // 分に丸めない（#362）：90 秒は「2 分」ではなく「1 分 30 秒」
  assert.match(
    formatMergedIssueComment({
      ...merged,
      baseBranch: "main",
      reason: { kind: "not_closed", waitedMs: 90_000 },
    }),
    /マージの後 1 分 30 秒待っても/,
  );

  const unknown = formatMergedIssueComment({
    ...merged,
    baseBranch: "main",
    reason: { kind: "unknown_default" },
  });
  assert.match(
    unknown,
    /既定のブランチを読めなかったので、PR の `Closes` でこの Issue が閉じられるかが分かりません。/,
  );
  for (const body of [notDefault, notClosed, unknown]) {
    assert.match(body, /取り込み直さないよう、Okloom が閉じます。$/);
  }

  assert.equal(
    formatMergedIssueCloseReason({ kind: "not_default" }),
    "既定のブランチ以外へのマージのため",
  );
  assert.equal(
    formatMergedIssueCloseReason({ kind: "not_closed", waitedMs: 1 }),
    "既定のブランチへのマージだが、待つ上限を過ぎても Closes で閉じられなかったため",
  );
  assert.equal(
    formatMergedIssueCloseReason({ kind: "unknown_default" }),
    "既定のブランチを読めず、Closes で閉じられるかが分からないため",
  );
});
