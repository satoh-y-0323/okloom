import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { DEFAULT_PRUNE } from "./config.ts";
import { type EvalResult, type EvalRunResult, summarizeEval } from "./eval.ts";
import type { EvalCase } from "./eval-set.ts";
import {
  type CandidateOutcome,
  commitWithChanges,
  detectableDrop,
  estimatePrune,
  formatEstimate,
  formatPrunePullRequestBody,
  judgeVariant,
  type PruneResult,
  pullRequestChanges,
  readInstructionFiles,
  removedIds,
  roundOrder,
} from "./prune.ts";
import { enumerateCandidates } from "./prune-candidates.ts";

const root = mkdtempSync(join(tmpdir(), "okloom-prune-"));
after(() => rmSync(root, { recursive: true, force: true }));

const evalCase = (id: string): EvalCase => ({
  version: 1,
  id,
  title: `事例 ${id}`,
  base: "a".repeat(40),
  expect: "solved",
  checks: [],
  tags: [],
  body: "本文",
});

function runOf(
  caseId: string,
  outcome: "solved" | "escalated" | "aborted",
  removed?: string[],
): EvalRunResult {
  const matched = outcome === "solved";
  return {
    caseId,
    round: 1,
    expect: "solved",
    runId: `${caseId}-run`,
    runDir: `/runs/${caseId}`,
    runRecord: null,
    status: matched ? "passed" : outcome === "aborted" ? "failed" : "needs_human",
    outcome,
    reason: matched ? null : "合わない",
    outcomeMatches: matched,
    checks: [],
    checksPassed: true,
    matched,
    approval: null,
    costUsd: 1,
    gradingCostUsd: null,
    durationMs: 60_000,
    attempts: 1,
    inspections: [],
    headCommit: null,
    ...(removed === undefined ? {} : { removedInstructions: removed }),
  };
}

/** 1 回分の採点の結果。outcomes は事例ごとの結末 */
function evalResult(
  id: string,
  outcomes: Record<string, "solved" | "escalated" | "aborted">,
  removed?: string[],
): EvalResult {
  return summarizeEval({
    evalId: id,
    repoRoot: "/repo",
    projectDir: "app",
    harness: {
      okloomVersion: "0.0.0",
      commit: "1".repeat(40),
      dirty: false,
      source: "checkout",
      pluginDir: null,
    },
    startedAt: "2026-12-21T00:00:00.000Z",
    finishedAt: "2026-12-21T00:10:00.000Z",
    repeat: 1,
    cases: Object.keys(outcomes).map(evalCase),
    runs: Object.entries(outcomes).map(([c, o]) => runOf(c, o, removed)),
  });
}

const times = <T>(n: number, f: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => f(i));
const judge = (
  baseline: EvalResult[],
  variant: EvalResult[],
  projectIds: string[] = [],
  repeat = 3,
) =>
  judgeVariant({
    id: "P-x",
    repeat,
    baseline,
    variant,
    projectIds,
    repoRoot: "/repo",
    projectDir: "app",
  });

test("回ごとに、基準と候補の並びを 1 つずつ回す", () => {
  assert.deepEqual(roundOrder(["base", "a", "b"], 1), ["base", "a", "b"]);
  assert.deepEqual(roundOrder(["base", "a", "b"], 2), ["a", "b", "base"]);
  assert.deepEqual(roundOrder(["base", "a", "b"], 4), ["base", "a", "b"]);
  assert.deepEqual(roundOrder([], 1), []);
});

test("削ってよい：回帰がなく点数が下がらない。外せた事例を数える", () => {
  const baseline = times(3, (i) => evalResult(`b${i}`, { fix: "solved", keep: "solved" }));
  const variant = times(3, (i) =>
    evalResult(`v${i}`, { fix: "solved", keep: "solved" }, ["p-00000001"]),
  );
  const result = judge(baseline, variant, ["p-00000001"]);
  assert.equal(result.status, "removable");
  assert.deepEqual(result.applied, { "p-00000001": 6 });
  assert.equal(result.variant?.matched, 6);
  assert.equal(result.decision, "inconclusive");
});

test("残す：外すと回帰がある（1 回のばらつきでも残す側に倒れる）", () => {
  const baseline = times(3, (i) => evalResult(`b${i}`, { fix: "solved" }));
  const variant = [
    evalResult("v0", { fix: "solved" }),
    evalResult("v1", { fix: "escalated" }),
    evalResult("v2", { fix: "solved" }),
  ];
  const result = judge(baseline, variant);
  assert.equal(result.status, "keep");
  assert.deepEqual(result.regressions, ["fix"]);
  assert.equal(result.decision, "reject");
});

test("未判定：回が足りない・途中で止まった回がある・どの事例にもない指示・3 回未満", () => {
  const ok = (id: string, removed?: string[]) => evalResult(id, { fix: "solved" }, removed);
  const baseline = times(3, (i) => ok(`b${i}`));
  // 費用の上限で回が足りない
  const short = judge(baseline, [ok("v0")]);
  assert.equal(short.status, "undecided");
  assert.match(short.reasons[0] ?? "", /費用の上限/);
  // 途中で止まった回
  const aborted = judge(baseline, [ok("v0"), evalResult("v1", { fix: "aborted" }), ok("v2")]);
  assert.equal(aborted.status, "undecided");
  assert.match(aborted.reasons[0] ?? "", /途中で止まった回/);
  // どの事例のベースにもない指示（外せた実行が 0）
  const missing = judge(
    baseline,
    times(3, (i) => ok(`v${i}`, [])),
    ["p-00000002"],
  );
  assert.equal(missing.status, "undecided");
  assert.match(missing.reasons[0] ?? "", /どの事例のベースのコミットにもない/);
  // 3 回未満
  const few = judge([ok("b0")], [ok("v0")], [], 1);
  assert.equal(few.status, "undecided");
  assert.match(few.reasons[0] ?? "", /3 回以上/);
});

test("見分けられる悪化の大きさ：片側の Fisher の正確検定で p < 0.05 になる下がり幅", () => {
  // 3 回ずつで全部合う：全部落ちて初めて見分けられる（okloom compare と同じ計算。p = 1/20）
  assert.equal(detectableDrop(3, 3), 3);
  // 3 回のうち 2 回合う：0 回まで下がっても見分けられない
  assert.equal(detectableDrop(2, 3), null);
  // 6 回ずつで全部合う：3 回分下がれば p ≈ 0.09、4 回分で p ≈ 0.03
  assert.equal(detectableDrop(6, 6), 4);
  assert.equal(detectableDrop(0, 6), null);
  assert.equal(detectableDrop(24, 24), 5);
});

test("見積もり：基準と候補を (N+1)×事例×回数、2 件以上なら全部外した版の分を足す。記録がなければ見積もれない", () => {
  assert.deepEqual(estimatePrune({ candidates: 2, cases: 4, repeat: 3, history: null }), {
    runs: 36,
    combinedRuns: 12,
    costUsd: null,
    durationMs: null,
  });
  const estimate = estimatePrune({
    candidates: 1,
    cases: 2,
    repeat: 3,
    history: { runs: 10, meanCostUsd: 0.5, meanDurationMs: 60_000 },
  });
  assert.equal(estimate.combinedRuns, 0);
  assert.equal(estimate.costUsd, 6);
  const lines = formatEstimate({
    candidates: 1,
    cases: 2,
    settings: DEFAULT_PRUNE,
    history: null,
    noHistoryReason: "採点の記録がありません",
  });
  assert.match(
    lines[1] ?? "",
    /見積もれません（採点の記録がありません）。費用の上限 \$50\.00 だけで止めます/,
  );
});

const outcome = (id: string, status: CandidateOutcome["status"]): CandidateOutcome => ({
  candidate: {
    id,
    origin: "project",
    unit: "item",
    path: "CLAUDE.md",
    heading: null,
    text: `項目 ${id}`,
    occurrence: 0,
    lines: 1,
  },
  status,
  reasons: [],
  variant: null,
  regressions: [],
  decision: null,
  pValueDown: null,
  applied: {},
});

test("PR に入れる候補：削ってよいもの。2 件以上なら、全部外した版も削ってよいときだけ", () => {
  const one = [outcome("p-1", "removable"), outcome("p-2", "keep")];
  assert.deepEqual(removedIds(one, null), ["p-1"]);
  const two = [outcome("p-1", "removable"), outcome("p-2", "removable")];
  const combined = (status: CandidateOutcome["status"]): PruneResult["combined"] => ({
    ...outcome("all", status),
    ids: ["p-1", "p-2"],
  });
  assert.deepEqual(removedIds(two, combined("removable")), ["p-1", "p-2"]);
  assert.deepEqual(removedIds(two, combined("keep")), []);
  assert.deepEqual(removedIds(two, combined("undecided")), []);
});

test("2 つ選んで判定が分かれたら、PR では削ってよい項目だけを外し、残す項目は元のまま残す", () => {
  const keepLine = "- 完了条件に書いていない値は決めず、コミットせずに理由を書いて終える";
  const dropLine = "- 古い道具（make）は使わない";
  const content = `# アプリ

このアプリの決まりをまとめる。

## 決まり

${keepLine}
  - 迷ったら Issue に質問を書く
${dropLine}

## コマンド

| 用途 | コマンド |
|---|---|
| 確かめ | \`npm run check\` |
`;
  const files = new Map([["app/CLAUDE.md", content]]);
  const listed = enumerateCandidates({ files, projectDir: "app", harness: false });
  const itemOf = (text: string) => {
    const found = listed.find((c) => c.unit === "item" && c.text?.includes(text) === true);
    assert.ok(found, text);
    return found;
  };
  const keep = itemOf("完了条件に書いていない値");
  const drop = itemOf("古い道具");
  const selected = [keep, drop];

  // 判定から PR の中身まで、okloom prune --run と同じ順につなぐ
  const baseline = times(3, (i) => evalResult(`b${i}`, { one: "solved" }));
  const variants = new Map([
    [keep.id, times(3, (i) => evalResult(`k${i}`, { one: "escalated" }, [keep.id]))],
    [drop.id, times(3, (i) => evalResult(`d${i}`, { one: "solved" }, [drop.id]))],
  ]);
  const candidates: CandidateOutcome[] = selected.map((c) => ({
    candidate: c,
    ...judge(baseline, variants.get(c.id) ?? [], [c.id]),
  }));
  assert.deepEqual(
    candidates.map((c) => c.status),
    ["keep", "removable"],
  );
  const { removed, changes } = pullRequestChanges(files, selected, removedIds(candidates, null));
  assert.deepEqual(removed, [drop]);
  assert.deepEqual([...changes], [["app/CLAUDE.md", content.replace(`${dropLine}\n`, "")]]);
});

test("PR の本文：候補ごとの結果・見分けられる悪化・表の行を単位にしないこと", () => {
  const body = formatPrunePullRequestBody({
    version: 1,
    pruneId: "P",
    repoRoot: "/repo",
    projectDir: "app",
    base: { branch: "main", commit: "a".repeat(40) },
    harness: { source: "running", commit: null },
    repeat: 3,
    cases: [],
    maxCostUsd: 50,
    costUsd: 9,
    stoppedByBudget: false,
    startedAt: "",
    finishedAt: "",
    baseline: { matched: 6, runs: 6, aborted: 0, costUsd: 3, evalIds: [] },
    detectableDrop: 4,
    candidates: [outcome("p-1", "removable"), outcome("p-2", "keep")],
    combined: null,
    removed: ["p-1"],
    pullRequest: null,
  });
  assert.match(body, /\| p-1 \| .* \| 削ってよい \|/);
  assert.match(body, /\| p-2 \| .* \| 残す \|/);
  assert.match(body, /6\/6 から 4 回分以上下がれば見分けられます/);
  assert.match(
    body,
    /表の行（1 行が長い指示の表など）・段落・深い階層の項目は、候補の単位にしていません/,
  );
});

function git(args: string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test("外したコミットを、作業ツリーと index を使わずにベースの上に作る", () => {
  const repo = join(root, "repo");
  git(["init", "--quiet", "--initial-branch=main", repo], root);
  git(["config", "user.name", "t"], repo);
  git(["config", "user.email", "t@example.invalid"], repo);
  git(["config", "commit.gpgsign", "false"], repo);
  spawnSync("git", ["config", "core.autocrlf", "false"], { cwd: repo });
  writeFileSync(join(repo, "CLAUDE.md"), "## 決まり\n\n- 残す\n- 外す\n");
  git(["add", "-A"], repo);
  git(["commit", "--quiet", "-m", "base"], repo);
  const base = git(["rev-parse", "HEAD"], repo);
  const files = readInstructionFiles(repo, base, ".", false);
  const candidate = enumerateCandidates({ files, projectDir: ".", harness: false }).find(
    (c) => c.text === "外す",
  );
  assert.ok(candidate !== undefined);
  const commit = commitWithChanges({
    top: repo,
    base,
    changes: new Map([["CLAUDE.md", "## 決まり\n\n- 残す\n"]]),
    message: "外す",
    identity: true,
  });
  assert.equal(git(["show", `${commit}:CLAUDE.md`], repo), "## 決まり\n\n- 残す");
  assert.equal(git(["rev-parse", `${commit}^`], repo), base);
  assert.equal(git(["log", "-1", "--format=%an", commit], repo), "Okloom");
  // 手元の作業ツリーとブランチは変わらない
  assert.equal(git(["rev-parse", "HEAD"], repo), base);
  assert.equal(git(["status", "--porcelain"], repo), "");
});
