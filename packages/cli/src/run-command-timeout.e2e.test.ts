/**
 * コマンド 1 回の時間の上限（設定の commandTimeoutSeconds。#410）を `okloom run` の通しで確かめる。上限を超えた check は
 * Stop hook でも検証ゲートでも止まり、延ばした上限は作業役の締め切りと Bash の上限にも効く。作業役が上限を変えられない
 * ことは gate.e2e と plugin/lib/stop-hook.test.ts で、Stop hook が確かめられないまま通したときの記録は run-limits.e2e で
 * 確かめる。共通の準備は testing/run-e2e-fixture.ts にある。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  argOf,
  baseCommit,
  evaluator,
  goodBody,
  issueOf,
  pluginDir,
  runsOf,
  scenario,
  user,
  worker,
  write,
} from "./testing/run-e2e-fixture.ts";

const plugin = { OKLOOM_PLUGIN_DIR: pluginDir };

test("上限を超えた check は Stop hook でも検証ゲートでも止まり、上限の値と変え方が作業役に伝わる（#410）", () => {
  const project = "command-timeout";
  const s = scenario(
    project,
    [issueOf(410, "value を ok にする", ["okloom", `example:${project}`])],
    [
      // 1 回目：check が終わらない変更をする
      { ...worker("hang"), stopHook: true },
      // 2 回目：直す
      {
        ...worker("ok", ["時間の上限（15 秒）を超えたので止めました", "commandTimeoutSeconds"]),
        stopHook: true,
      },
      evaluator(true),
    ],
    {},
    project,
    plugin,
  );
  const result = s.run("--no-merge");
  assert.equal(result.status, 0, result.detail);
  const run = runsOf(410)[0]?.run;
  assert.ok(run, result.detail);
  assert.deepEqual(
    run.attempts.map((a) => [a.gate?.ok, a.gate?.kind, a.stopHook?.outcome ?? null]),
    [
      [false, "timeout", "block"],
      [true, null, "pass"],
    ],
    result.detail,
  );
  // Stop hook も検証ゲートも、同じ上限と、設定での変え方を示す
  for (const reason of [run.attempts[0]?.gate?.reason, run.attempts[0]?.stopHook?.reason]) {
    assert.match(reason ?? "", /時間の上限（15 秒）.*commandTimeoutSeconds/s, result.detail);
  }
});

test("上限を延ばすと、作業役の締め切りと Bash の上限も延び、Issue 1 件の時間の上限の見直しを知らせる（#410）。設定で固定した effort を作業役と評価役の --effort に渡し、理由と一緒に記録に残す（M5 #165）", () => {
  const project = "command-timeout-long";
  const bash = `if (process.env.BASH_MAX_TIMEOUT_MS !== "1200000") process.exit(1)`;
  const run1 = worker("ok", ["1200 秒"]);
  const s = scenario(
    project,
    [issueOf(411, "value を ok にする", ["okloom", `example:${project}`])],
    [
      { ...run1, commands: [["node", "-e", bash], ...(run1.commands ?? [])], stopHook: true },
      evaluator(true),
    ],
    {},
    project,
    plugin,
  );
  const result = s.run("--no-merge");
  assert.equal(result.status, 0, result.detail);
  assert.match(result.stderr, /注意: .*1200 秒.*budget\.maxMinutes も見直して/, result.detail);
  // 作業役の締め切りは、延ばした上限（80 分）ではなく Issue の残り（60 分以内）で決まる
  const run = runsOf(411)[0]?.run;
  assert.ok(run, result.detail);
  const deadline = Number(s.calls()[0]?.env.OKLOOM_WORKER_DEADLINE);
  assert.ok(deadline > Date.parse(run.startedAt), String(deadline));
  assert.ok(deadline <= Date.parse(run.startedAt) + 60 * 60_000 + 1000, String(deadline));
  assert.equal(run.attempts[0]?.stopHook?.outcome, "pass", result.detail);

  // effort：設定の値が、起動の引数・出力・実行記録に出る
  assert.deepEqual(
    s.calls().map((call) => [argOf(call, "--agent"), argOf(call, "--effort")]),
    [
      ["okloom:worker", "high"],
      ["okloom:evaluator", "low"],
    ],
    result.detail,
  );
  assert.match(
    result.stdout,
    /構成と effort: single・作業役 high（設定）・評価役 low（設定）/,
    result.detail,
  );
  assert.equal(run.strategy?.structure, "single");
  assert.deepEqual(run.strategy?.worker, { effort: "high", source: "config" });
  assert.deepEqual(run.strategy?.evaluator, { effort: "low", source: "config" });
  assert.match(run.strategy?.reason ?? "", /作業役は設定（effort\.worker）で high に固定/);
});

test("作業役の前の setup とベースのコミットの check も、同じ上限で止まり、作業役を起動しない", () => {
  for (const [project, number] of [
    ["command-timeout-setup", 413],
    ["command-timeout-base", 414],
  ] as const) {
    const s = scenario(
      project,
      [issueOf(number, "value を ok にする", ["okloom", `example:${project}`])],
      [],
      {},
      project,
    );
    const result = s.run("--no-merge");
    assert.equal(result.status, 1, result.detail);
    assert.match(result.stderr, /時間の上限（3 秒）.*commandTimeoutSeconds/s, result.detail);
    assert.deepEqual(s.calls(), [], result.detail);
  }
});

test("okloom eval の採点のコマンドも、ベースの設定の上限で止まる", () => {
  const project = "command-timeout";
  const dir = `${project}/.okloom/evals/endless`;
  write(user, {
    [`${dir}/case.json`]: JSON.stringify({
      version: 1,
      title: "終わらない採点",
      base: baseCommit,
      expect: "solved",
      checks: [{ kind: "command", command: 'node -e "setInterval(() => {}, 1000)"', exitCode: 0 }],
      tags: [],
    }),
    [`${dir}/issue.md`]: goodBody("value を ok にする"),
  });
  const s = scenario("command-timeout-eval", [], [worker("ok"), evaluator(true)], {}, project);
  const result = s.cli("eval", "--case", "endless", "--json");
  const json = JSON.parse(result.stdout) as {
    runs: { matched: boolean; checks: { status: string; reason: string }[] }[];
  };
  assert.equal(json.runs[0]?.matched, false, result.detail);
  assert.match(JSON.stringify(json.runs[0]), /時間の上限（15 秒）/, result.detail);
});
