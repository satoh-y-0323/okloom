/**
 * 途中で止まった `okloom compare` を `--resume` で続ける E2E（decisions.md「M4 #150」）。準備は
 * `testing/compare-e2e-fixture.ts`。新旧のハーネスを比べて回帰が出る場面（採点に使ったハーネスとプラグイン・表・判定・
 * 本番に触れないこと。「M4 #119」）も、この 1 回の比較で確かめる。比較は時間がかかるので、ほかの比較
 * （compare.e2e.test.ts）とファイルを分け、自分のリポジトリで動かして、自分の起動で増えた比較と採点だけを数える（decisions.md「M7 #274」）。
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { killTree } from "./claude.ts";
import {
  COMPARE_PLAN_FILE,
  COMPARE_RESULT_FILE,
  type CompareResult,
  comparesDirOf,
  roundDirOf,
} from "./compare.ts";
import { readEvalResult } from "./eval.ts";
import { evalRunsDirOf, evalsDirOf, readRunRecords, runsDirOf } from "./records.ts";
import {
  assertRegression,
  compareResultOf,
  evalRuns,
  git,
  harnessRepo,
  newCommit,
  oldCommit,
  packageDir,
  pluginArg,
  pluginDirOf,
  scenario,
  worker,
  workerMd,
} from "./testing/compare-e2e-fixture.ts";
import type { FakeRun } from "./testing/fake-claude.ts";
import { waitUntil } from "./testing/wait.ts";

test("差が出る比較を途中で止めて --resume で続ける：終わった回を使い、途中で止まった回と残りの回だけを動かして、新で解けなくなった回帰を見つけ、採用しない方がよいと判定する（GitHub と本番の記録に触れない）", async () => {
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
  // 手元のハーネスのリポジトリを、比べる前に書き換えておく（コミットしていない変更は物差しに入らない）
  writeFileSync(workerMd, "手元で書き換えた作業役\n");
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
  assert.ok(existsSync(join(compareDir, COMPARE_PLAN_FILE)), stopped.detail);
  // 止めるまでの claude には、回ごとの順番（旧→新、新→旧）どおりに新旧のプラグインを --plugin-dir で渡した
  assert.deepEqual(
    s.calls().map(pluginArg),
    [oldCommit, oldCommit, newCommit, newCommit, newCommit].map(pluginDirOf),
    stopped.detail,
  );

  // 続けるときは計画から読むので、新旧などは付けられない
  const extra = s.bare("--resume", compareId, "--old", "old");
  assert.equal(extra.status, 1, extra.detail);
  assert.match(extra.stderr, /--resume には --old を付けられません/, extra.detail);

  // 続ける前に、新旧のタグを動かしても、始めたときのコミットで動かす
  git(["tag", "-f", "new", oldCommit], harnessRepo);
  const callsBefore = s.callCount();
  const resumed = s.bare("--resume", compareId);
  git(["tag", "-f", "new", newCommit], harnessRepo);
  git(["checkout", "--", "."], harnessRepo);
  assert.equal(resumed.status, 0, resumed.detail);
  // 取り出したハーネスを使い回す
  assert.match(
    resumed.stdout,
    /旧のハーネス: old（[0-9a-f]{12}）を .+ に用意してあります/,
    resumed.detail,
  );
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
  // 回ごとの順番も数も、止まらなかったときと同じになる
  assertRegression(json, resumed.detail);
  // 終わった回の採点はそのまま使った
  assert.equal(json.old.evalIds[0], finished[0]?.evalId);
  assert.equal(json.new.evalIds[0], finished[1]?.evalId);
  // 止まった採点は使わず、動かし直した
  assert.ok(!json.new.evalIds.includes(stoppedEvals[0] ?? ""));
  assert.equal(json.new.ref, "new");

  // E2E のテストを変えた試行がないので、理由の文の照らし合わせは 0 件（M4 #151）
  assert.deepEqual(json.old.reasonChecks, { checked: 0, omitted: 0 });
  assert.deepEqual(json.new.reasonChecks, { checked: 0, omitted: 0 });
  // 構成と effort は実行記録から読み直して数える。設定で固定していないので、どちらも claude の既定（M5 #165）
  for (const side of ["old", "new"] as const) {
    assert.deepEqual(json[side].strategies, [
      { strategy: "single・作業役 既定・評価役 既定", runs: 2 },
    ]);
  }
  // 組み合わせごとの点数と費用（M5 #169）。選び方は新旧で同じなので、違った事例はない
  assert.deepEqual(
    json.old.byStrategy.map((g) => [g.strategy, g.matched, g.runs]),
    [["single・作業役 既定・評価役 既定", json.old.matched, 2]],
  );
  assert.deepEqual(
    json.new.byStrategy.map((g) => [g.strategy, g.matched, g.runs]),
    [["single・作業役 既定・評価役 既定", 0, 2]],
  );
  assert.deepEqual(json.strategyChanges, []);
  assert.match(resumed.stdout, /## 構成と effort ごと（新。判定には使わない）/, resumed.detail);
  assert.match(
    resumed.stdout,
    /\| 全体 \| single・作業役 既定・評価役 既定 ×2 \| single・作業役 既定・評価役 既定 ×2 \|/,
    resumed.detail,
  );

  // 採点はそれぞれ、取り出した固定の場所の CLI とプラグインで動いた
  for (const side of ["old", "new"] as const) {
    const commit = side === "old" ? oldCommit : newCommit;
    for (const evalId of json[side].evalIds) {
      const evalResult = readEvalResult(join(evalsDirOf(repo), evalId));
      assert.deepEqual(evalResult.harness, {
        okloomVersion: JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")).version,
        commit,
        dirty: false,
        source: "snapshot",
        pluginDir: pluginDirOf(commit),
      });
    }
  }
  assert.match(
    readFileSync(join(pluginDirOf(newCommit), "agents", "worker.md"), "utf8"),
    /新の作業役で足した一文/,
  );
  assert.doesNotMatch(
    readFileSync(join(pluginDirOf(oldCommit), "agents", "worker.md"), "utf8"),
    /新の作業役で足した一文|手元で書き換えた/,
  );

  // 表
  assert.match(resumed.stdout, /判定: \*\*採用しない方がよい\*\*/, resumed.detail);
  assert.match(
    resumed.stdout,
    /\| fix \| solved \| 2\/2（100%） \| 0\/2（0%） \| 回帰 \| 0\.167 \|/,
    resumed.detail,
  );
  assert.match(
    resumed.stdout,
    /- fix（事例 fix）: 旧 2\/2（100%） → 新 0\/2（0%）（p = 0\.167。偶然の範囲かもしれない）/,
    resumed.detail,
  );

  // 本番に触れない：okloom run の実行記録の置き場所を作らず、残るブランチは止まった採点のものだけ（okloom clean が消す）
  assert.equal(existsSync(runsDirOf(repo)), false);
  const [stoppedRun] = readRunRecords(evalRunsDirOf(repo, stoppedEvals[0] ?? "")).runs;
  assert.equal(
    git(["branch", "--list", "okloom/*", "--format=%(refname:short)"], repo),
    stoppedRun?.run.branch,
    resumed.detail,
  );

  // 終わった比較を続けると、claude を動かさずに結果を出し直す
  const again = s.bare("--resume", compareId, "--json");
  assert.equal(again.status, 0, again.detail);
  assert.match(again.stderr, /最後まで終わっています/, again.detail);
  assert.equal((JSON.parse(again.stdout) as CompareResult).compareId, compareId);
  assert.equal(s.callCount(), callsBefore + resumedCalls.length);
  assert.equal(s.ghCalled(), false);
});
