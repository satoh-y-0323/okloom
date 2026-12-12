import assert from "node:assert/strict";
import { test } from "node:test";
import {
  consecutiveEnvironmentFailures,
  formatQuarantineComment,
  isEnvironmentFailureKind,
  QUARANTINE_AFTER,
  shouldQuarantine,
} from "./quarantine.ts";
import type { EnvironmentFailureRecord, RunRecord } from "./records.ts";

let seq = 0;

/** 試験に要る項目だけを持つ実行の記録。順番は配列の順（開始時刻の順） */
function run(
  issue: number,
  failure: Partial<EnvironmentFailureRecord> | null,
  change: Partial<RunRecord> = {},
): RunRecord {
  seq++;
  return {
    runId: `r${seq}`,
    startedAt: `2026-12-11T00:00:${String(seq).padStart(2, "0")}.000Z`,
    issue: { number: issue, title: "t", url: "u" },
    status: failure === null ? "needs_human" : "returned",
    environmentFailure:
      failure === null
        ? null
        : { role: "worker", kind: "crashed", reason: "claude が異常終了しました", ...failure },
    quarantined: false,
    readiness: null,
    eval: null,
    strategy: null,
    ...change,
  } as RunRecord;
}

test("環境のせいの種類：無い・未ログイン・異常終了・壊れた出力。時間切れと claude の失敗は含めない", () => {
  for (const kind of ["not_found", "not_logged_in", "crashed", "invalid_output"]) {
    assert.equal(isEnvironmentFailureKind(kind), true, kind);
  }
  for (const kind of ["timeout", "error", "ok"]) {
    assert.equal(isEnvironmentFailureKind(kind), false, kind);
  }
});

test("同じ Issue が異常終了か壊れた出力で続けて 2 回戻ったら隔離する", () => {
  assert.equal(QUARANTINE_AFTER, 2);
  const once = [run(1, null), run(1, {})];
  assert.equal(shouldQuarantine(once, 1), false);
  const twice = [...once, run(1, { role: "evaluator", kind: "invalid_output" })];
  assert.equal(shouldQuarantine(twice, 1), true);
  assert.deepEqual(
    consecutiveEnvironmentFailures(twice, 1).map((r) => r.runId),
    [once[1]?.runId, twice[2]?.runId],
  );
});

test("別の Issue の実行は間に入っても数えず、別の結末の実行と隔離した実行で数え直す", () => {
  // 別の Issue は飛ばす
  assert.equal(shouldQuarantine([run(1, {}), run(2, {}), run(1, {})], 1), true);
  // 間に人に回した実行があれば続いていない
  assert.equal(shouldQuarantine([run(1, {}), run(1, null), run(1, {})], 1), false);
  // 隔離した後は、ラベルを外してから続けて 2 回戻るまで隔離しない
  const quarantined = run(1, {}, { quarantined: true });
  assert.equal(shouldQuarantine([run(1, {}), quarantined, run(1, {})], 1), false);
  assert.equal(shouldQuarantine([run(1, {}), quarantined, run(1, {}), run(1, {})], 1), true);
});

test("claude が無い・未ログインは戻すが、隔離の回数に数えない（どの Issue でも同じく失敗するため）", () => {
  const runs = [run(1, { kind: "not_logged_in" }), run(1, { kind: "not_found" })];
  assert.equal(shouldQuarantine(runs, 1), false);
  assert.equal(shouldQuarantine([run(1, {}), run(1, { kind: "not_found" })], 1), false);
});

test("隔離のコメントに、各回の役・種類・理由と、ラベルを外せば戻ることを書く", () => {
  const runs = [
    run(7, {}),
    run(7, { role: "evaluator", kind: "invalid_output", reason: "出力が | 壊れている\n2 行目" }),
  ];
  const text = formatQuarantineComment(runs);
  assert.match(text, /2 回続けて/);
  assert.match(text, /`okloom:quarantined` が付いている間は取り込みません/);
  assert.match(text, new RegExp(`\\| \`${runs[0]?.runId}\` \\| .+ \\| 作業役 \\| \`crashed\` \\|`));
  assert.match(text, /\| 評価役 \| `invalid_output` \| 出力が \\\| 壊れている 2 行目 \|/);
  assert.match(text, /ラベルを外してください/);
  assert.match(text, /okloom retry <実行 ID>/);
});
