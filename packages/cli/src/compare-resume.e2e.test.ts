/**
 * 途中で止まった `okloom compare` を `--resume` で続ける E2E（decisions.md「M4 #150」）。準備は
 * `testing/compare-e2e-fixture.ts`。比較は時間がかかるので、最後まで動かす比較（compare.e2e.test.ts）とファイルを分け、
 * 自分のリポジトリで動かして、自分の起動で増えた比較と採点だけを数える（decisions.md「M7 #274」）。
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { killTree } from "./claude.ts";
import { COMPARE_RESULT_FILE, type CompareResult, comparesDirOf, roundDirOf } from "./compare.ts";
import { readEvalResult } from "./eval.ts";
import { evalsDirOf } from "./records.ts";
import {
  assertRegression,
  compareResultOf,
  evalRuns,
  git,
  harnessRepo,
  newCommit,
  oldCommit,
  pluginArg,
  pluginDirOf,
  scenario,
  worker,
} from "./testing/compare-e2e-fixture.ts";
import type { FakeRun } from "./testing/fake-claude.ts";
import { waitUntil } from "./testing/wait.ts";

test("途中で止まった比較を --resume で続ける：終わった回を使い、途中で止まった回と残りの回だけを動かして、最後まで動かしたときと同じ結果になる", async () => {
  // 1 回目の旧・新を終え、2 回目の新（新→旧の順）の作業役を動かしている間に、比較をプロセスごと止める
  // （PC の再起動の代わり）。続けると 2 回目の新から動かし直す。止める合図は時間ではなく、偽の claude の
  // 呼び出しの数（2 回目の新の作業役が始まった）で決める
  const stalled: FakeRun = { ...worker("okay"), delayMs: 30_000 };
  const s = scenario("resume", [
    ...evalRuns("ok"),
    ...evalRuns("okay"),
    stalled,
    ...evalRuns("okay"),
    ...evalRuns("ok"),
  ]);
  const { repo } = s;
  // このテストの起動の前からあった比較と採点（このテストのリポジトリなので空のはず。あっても数えない）
  const listOf = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir) : []);
  const comparesBefore = new Set(listOf(comparesDirOf(repo)));
  const evalsBefore = new Set(listOf(evalsDirOf(repo)));
  const started = s.start("--old", "old", "--new", "new", "--repeat", "2", "--case", "fix");
  const { child } = started;
  await waitUntil(
    "2 回目の新が始まるの",
    () => {
      assert.equal(child.exitCode, null, `比較が先に終わりました\n${started.stdout()}`);
      return s.callCount() >= 5;
    },
    120_000,
    () => started.stdout(),
  );
  killTree(child, "SIGKILL");
  const stopped = await started.done;
  const { stdout } = stopped;

  const [compareId] = listOf(comparesDirOf(repo)).filter((id) => !comparesBefore.has(id));
  assert.ok(compareId, stopped.detail);
  const compareDir = join(comparesDirOf(repo), compareId);
  assert.match(
    stdout,
    new RegExp(`okloom compare --resume ${compareId} で続けられます`),
    stopped.detail,
  );
  assert.equal(existsSync(join(compareDir, COMPARE_RESULT_FILE)), false);
  const finished = (["old", "new"] as const).map((side) =>
    readEvalResult(roundDirOf(compareDir, side, 1)),
  );
  // 2 回目の新は途中で止まった（採点の結果がない）
  assert.equal(existsSync(join(roundDirOf(compareDir, "new", 2), "result.json")), false);
  // 止まった採点は、okloom clean が見分ける印（process.json）だけを残し、result.json はない。
  // このテストの起動で増えた採点だけを数える
  const startedEvals = listOf(evalsDirOf(repo)).filter((id) => !evalsBefore.has(id));
  assert.equal(startedEvals.length, 3, stopped.detail);
  const stoppedEvals = startedEvals.filter(
    (id) =>
      existsSync(join(evalsDirOf(repo), id, "process.json")) &&
      !existsSync(join(evalsDirOf(repo), id, "result.json")),
  );
  assert.equal(stoppedEvals.length, 1, stopped.detail);

  // 続けるときは計画から読むので、新旧などは付けられない
  const extra = s.bare("--resume", compareId, "--old", "old");
  assert.equal(extra.status, 1, extra.detail);
  assert.match(extra.stderr, /--resume には --old を付けられません/, extra.detail);

  // 続ける前に、新旧のタグを動かしても、始めたときのコミットで動かす
  git(["tag", "-f", "new", oldCommit], harnessRepo);
  const callsBefore = s.callCount();
  const resumed = s.bare("--resume", compareId);
  git(["tag", "-f", "new", newCommit], harnessRepo);
  assert.equal(resumed.status, 0, resumed.detail);
  assert.match(resumed.stdout, /1 回目の旧は採点を終えています/, resumed.detail);
  assert.match(resumed.stdout, /1 回目の新は採点を終えています/, resumed.detail);
  // 残りの回だけを動かした：2 回目の新・旧（回ごとの順番どおり）
  const resumedCalls = s.calls().slice(callsBefore);
  assert.deepEqual(
    resumedCalls.map(pluginArg),
    [newCommit, oldCommit].flatMap((commit) => Array(2).fill(pluginDirOf(commit))),
  );

  const json = compareResultOf(resumed.stdout);
  assert.equal(json.compareId, compareId);
  // 最後まで動かしたときと同じ結果になる
  assertRegression(json, resumed.detail);
  // 終わった回の採点はそのまま使った
  assert.equal(json.old.evalIds[0], finished[0]?.evalId);
  assert.equal(json.new.evalIds[0], finished[1]?.evalId);
  // 止まった採点は使わず、動かし直した
  assert.ok(!json.new.evalIds.includes(stoppedEvals[0] ?? ""));
  assert.equal(json.new.ref, "new");

  // 終わった比較を続けると、claude を動かさずに結果を出し直す
  const again = s.bare("--resume", compareId, "--json");
  assert.equal(again.status, 0, again.detail);
  assert.match(again.stderr, /最後まで終わっています/, again.detail);
  assert.equal((JSON.parse(again.stdout) as CompareResult).compareId, compareId);
  assert.equal(s.callCount(), callsBefore + resumedCalls.length);
  assert.equal(s.ghCalled(), false);
});
