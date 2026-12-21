/**
 * `okloom run` の検証の段と hook のモード（M2 #59。observe・off）とプロセスプロファイル（waterfall）、
 * 証拠の置き場所を .gitignore に入れていないプロジェクトを確かめる。
 * 共通の準備は testing/run-e2e-fixture.ts にある。
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DEFAULT_MODES } from "./config.ts";
import { readRunRecords, runsDirOf } from "./records.ts";
import {
  evaluator,
  issueOf,
  projectConfigs,
  runDirOf,
  scenario,
  user,
  worker,
} from "./testing/run-e2e-fixture.ts";
import { parseVerificationTrailers } from "./verification.ts";

/**
 * 作業役の中から、プラグインの hook の判定処理（plugin/lib）を本物の入力の形で呼ぶコマンド。
 * 偽の claude は hook を動かさないので、作業役の環境変数（OKLOOM_RUN_ID など）を受け継いだ node で呼ぶ
 */
function hookCall(file: "stop-hook.ts" | "pre-tool-use-hook.ts", input: Record<string, unknown>) {
  const url = pathToFileURL(fileURLToPath(new URL(`../../../plugin/lib/${file}`, import.meta.url)));
  const fn = file === "stop-hook.ts" ? "runStopHook" : "runPreToolUseHook";
  const script = `import(${JSON.stringify(url.href)}).then((m) => { const out = m.${fn}({ session_id: "s1", tool_use_id: "t1", cwd: process.cwd(), ...${JSON.stringify(input)} }, { env: process.env }); if (Object.keys(out).length > 0) { console.error(JSON.stringify(out)); process.exit(1); } })`;
  return [process.execPath, "-e", script];
}

test("observe：①③ と hook が落ちても止めずに PR を作り、止めていたはずのものを実行記録・PR・トレーラーに残して人に回す", () => {
  const s = scenario(
    "modes-observe",
    [issueOf(40, "value を ok にする（observe）", ["okloom", "example:observe"])],
    [
      {
        ...worker("broken"),
        commands: [
          ["git", "add", "-A"],
          ["git", "commit", "--quiet", "-m", "value を broken にする"],
          // Stop hook：check が落ちる。observe なので止めずに記録する
          hookCall("stop-hook.ts", { hook_event_name: "Stop" }),
          // PreToolUse hook：作業役に許さない push。observe なので止めずに記録する
          hookCall("pre-tool-use-hook.ts", {
            hook_event_name: "PreToolUse",
            tool_name: "Bash",
            tool_input: { command: "git push origin HEAD" },
          }),
        ],
      },
      evaluator(false),
    ],
    {},
    "observe",
  );
  const result = s.run("--no-merge");
  assert.equal(result.status, 0, result.detail);
  // やり直さない（作業役と評価役を 1 回ずつ）
  assert.equal(s.calls().length, 2);
  assert.match(
    result.stdout,
    /1 回目：検証ゲートと評価役に合格しました。observe で止めなかったもの：check（command_failed）、evaluator（fail）/,
    result.detail,
  );
  assert.match(result.stdout, /承認判定：人に回す（verification_relaxed）/, result.detail);

  const runDir = runDirOf(result.stdout);
  const runId = runDir.split(/[\\/]/).at(-1) ?? "";
  const loaded = readRunRecords(runsDirOf(user), [runId]);
  assert.deepEqual(loaded.skipped, []);
  const [record] = loaded.runs;
  assert.ok(record);
  const { run } = record;
  assert.deepEqual(run.modes, {
    ...projectConfigs.observe.modes,
    testQuality: "observe",
    // 設定に書いていないサンドボックスは既定の off（検証を緩めたことには数えない）
    sandbox: "off",
  });
  assert.equal(run.status, "pr_created");
  const [attempt] = run.attempts;
  assert.equal(attempt?.outcome, "passed");
  assert.equal(attempt?.evaluator?.status, "fail");
  assert.deepEqual(
    attempt?.observed.map((o) => [o.target, o.kind]),
    [
      ["check", "command_failed"],
      ["evaluator", "fail"],
    ],
  );
  assert.match(attempt?.observed[0]?.reason ?? "", /node check\.mjs が失敗しました/);
  // hook の記録：止めずに observe として残る
  assert.deepEqual(
    record.stopHook.map((line) => line.decision),
    ["observe"],
  );
  assert.match(record.stopHook[0]?.problems.join("\n") ?? "", /チェックが通っていません/);
  assert.deepEqual(
    record.preToolUseHook.map((line) => line.decision),
    ["observe"],
  );
  assert.deepEqual(run.verification, {
    methods: ["e2e"],
    observed: ["check", "evaluator", "stopHook", "preToolUseHook"],
  });
  assert.deepEqual(
    run.approval?.hits.map((hit) => hit.rule),
    ["verification_relaxed"],
  );

  // PR：人に回す印を付け、本文に検証の記録を機械で読める形で残す
  const [pr] = s.state().pullRequests ?? [];
  assert.ok(pr);
  assert.deepEqual(pr.labels, ["okloom:needs-review"]);
  assert.deepEqual(parseVerificationTrailers(pr.body), {
    runId,
    methods: ["e2e"],
    modes: { ...projectConfigs.observe.modes, testQuality: "observe", sandbox: "off" },
    observed: ["check", "evaluator", "stopHook", "preToolUseHook"],
  });
  assert.match(
    pr.body,
    /- テスト：`node check\.mjs` を Okloom が動かして落ちましたが、observe なので止めませんでした/,
  );
  assert.match(pr.body, /observe で止めなかったもの\*\*（enforce なら不合格）/);
});

test("証拠の置き場所が .gitignore になくても、作業役が手元で動かした E2E の出力で Stop hook とゲートが落ちない（M3 #105）", () => {
  const s = scenario(
    "evidence-unignored",
    [
      issueOf(45, "value を ok にする（証拠が ignore されない）", [
        "okloom",
        "example:evidence-unignored",
      ]),
    ],
    [
      {
        ...worker("ok", ["コミットしないでください", "- `evidence/`"]),
        writeFiles: { "src/value.txt": "ok\n", "evidence/local.xml": "<testsuite/>" },
        commands: [
          // 作業役が手元で E2E を動かし、証拠の置き場所に出力が残る
          [process.execPath, "e2e.mjs"],
          ["git", "add", "src/value.txt"],
          ["git", "commit", "--quiet", "-m", "value を ok にする"],
          // Stop hook（enforce）：証拠の置き場所の中の管理外のファイルでは止めない
          hookCall("stop-hook.ts", { hook_event_name: "Stop" }),
        ],
      },
      evaluator(true),
    ],
    {},
    "evidence-unignored",
  );
  const result = s.run("--no-merge");
  assert.equal(result.status, 0, result.detail);
  assert.equal(s.calls().length, 2);
  assert.match(result.stdout, /1 回目：検証ゲートと評価役に合格しました/, result.detail);
  const gate = JSON.parse(
    readFileSync(join(runDirOf(result.stdout), "gate-1", "gate.json"), "utf8"),
  ) as { ok: boolean; evidence: { path: string }[] };
  assert.equal(gate.ok, true);
  assert.deepEqual(
    gate.evidence.map((file) => file.path),
    ["evidence/result.txt"],
  );
});

test("off：①②③ を動かさずに PR を作り、検証の方法は「なし」と残して人に回す", () => {
  const s = scenario(
    "modes-off",
    [issueOf(41, "value を ok にする（off）", ["okloom", "example:relaxed-off"])],
    // 評価役は起動しない（台本に入れない）
    [worker("e2e-broken")],
    {},
    "relaxed-off",
  );
  const result = s.run("--no-merge");
  assert.equal(result.status, 0, result.detail);
  assert.equal(s.calls().length, 1);
  assert.match(result.stdout, /1 回目：検証ゲートに合格しました（評価役は off）/, result.detail);
  const runDir = runDirOf(result.stdout);
  assert.ok(!existsSync(join(runDir, "evaluator-1")));
  const gate = JSON.parse(readFileSync(join(runDir, "gate-1", "gate.json"), "utf8"));
  assert.deepEqual(gate.commands, []);
  assert.deepEqual(gate.skippedStages, ["setup", "check", "e2e", "evidence"]);
  const summary = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));
  assert.equal(summary.attempts[0].evaluator, null);
  assert.deepEqual(summary.verification, { methods: [], observed: [] });
  assert.deepEqual(
    summary.approval.hits.map((hit: { rule: string }) => hit.rule),
    ["e2e_evidence_missing", "verification_relaxed"],
  );
  const [pr] = s.state().pullRequests ?? [];
  assert.deepEqual(pr?.labels, ["okloom:needs-review"]);
  assert.match(pr?.body ?? "", /Okloom-Verified-By: none\n/);
  assert.deepEqual(parseVerificationTrailers(pr?.body ?? "")?.modes, {
    ...DEFAULT_MODES,
    check: "off",
    e2e: "off",
    evaluator: "off",
  });
  assert.match(pr?.body ?? "", /\*\*検証されていません\*\*/);
});

test("waterfall：合格しても自動マージせず、承認判定で人に回す（M5 #166）", () => {
  const s = scenario(
    "profile-waterfall",
    [issueOf(42, "value を ok にする（waterfall）", ["okloom", "example:waterfall"])],
    [worker("ok"), evaluator(true)],
    {},
    "waterfall",
  );
  // --no-merge を付けない。agile なら自動マージに進む変更でも、マージしない
  const result = s.run();
  assert.equal(result.status, 0, result.detail);
  assert.match(result.stdout, /承認判定：人に回す（waterfall_profile）/, result.detail);
  const summary = JSON.parse(readFileSync(join(runDirOf(result.stdout), "run.json"), "utf8"));
  assert.equal(summary.approval.autoMerge, false);
  assert.deepEqual(
    summary.approval.hits.map((hit: { rule: string }) => hit.rule),
    ["waterfall_profile"],
  );
  const [pr] = s.state().pullRequests ?? [];
  assert.deepEqual(pr?.labels, ["okloom:needs-review"]);
  assert.notEqual(pr?.state, "MERGED");
  assert.match(pr?.body ?? "", /`waterfall_profile`：プロファイルがウォーターフォール/);
});
