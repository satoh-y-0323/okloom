/**
 * ビルドした CLI（dist/okloom.js）で `okloom compare` を起動し、新旧のハーネスを同じ評価セットで採点して比べる
 * （decisions.md「M4 #119」）。claude は偽の claude に差し替え、gh も偽の gh を渡して一度も呼ばれないことを確かめる。
 *
 * ハーネスのリポジトリは、いまの `packages/cli`（ビルドしない `src/`）と `plugin/` を写した一時的なリポジトリで、
 * 旧と、作業役の定義を変えた新の 2 つのコミットを持つ。比べる間はそれぞれのコミットから取り出した固定の場所の CLI が
 * 採点し、claude にはその場所のプラグインを `--plugin-dir` で渡すことを、偽の claude の呼び出しの記録で確かめる。
 * 新旧で作業役の答えが違う（差が出る）場合と、同じ（差が出ない）場合を確かめる。p の値・3 回以上の判定・判定の
 * 分かれ方は、純粋な関数の単体テスト（compare.test.ts）で確かめる。準備は `testing/compare-e2e-fixture.ts`、
 * 途中で止めて続ける比較は `compare-resume.e2e.test.ts`（decisions.md「M7 #274」）。
 * `--pack` で、ハーネスの代わりに組織パックの新旧（パックなしと v2）を比べられることも確かめる（M7 #237）。
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  COMPARE_PLAN_FILE,
  COMPARE_RESULT_FILE,
  type CompareResult,
  comparesDirOf,
} from "./compare.ts";
import { readEvalResult } from "./eval.ts";
import { evalsDirOf, runsDirOf } from "./records.ts";
import {
  assertRegression,
  compareResultOf,
  evalRuns,
  evaluator,
  git,
  harnessRepo,
  initRepo,
  newCommit,
  oldCommit,
  packageDir,
  pluginArg,
  pluginDirOf,
  scenario,
  unsupported,
  workDir,
  worker,
  workerMd,
  write,
} from "./testing/compare-e2e-fixture.ts";

test("差が出る：新の作業役が fix を解けなくなった回帰を見つけ、採用しない方がよいと判定する（GitHub と本番の記録に触れない）", () => {
  // 手元のハーネスのリポジトリを、比べる前に書き換えておく（コミットしていない変更は物差しに入らない）
  writeFileSync(workerMd, "手元で書き換えた作業役\n");
  // 回ごとの順番：旧→新、新→旧。旧は ok を書いて解き、新は okay を書いて command の出力が合わない
  const s = scenario("regression", [
    ...evalRuns("ok"),
    ...evalRuns("okay"),
    ...evalRuns("okay"),
    ...evalRuns("ok"),
  ]);
  const { repo } = s;
  const result = s.cli("--old", "old", "--new", "new", "--repeat", "2", "--case", "fix");
  git(["checkout", "--", "."], harnessRepo);
  assert.equal(result.status, 0, result.detail);

  const json = compareResultOf(result.stdout);
  assertRegression(json, result.detail);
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
  assert.match(result.stdout, /## 構成と effort ごと（新。判定には使わない）/, result.detail);
  assert.match(
    result.stdout,
    /\| 全体 \| single・作業役 既定・評価役 既定 ×2 \| single・作業役 既定・評価役 既定 ×2 \|/,
    result.detail,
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
  // claude には、回ごとの順番どおりに新旧のプラグインを --plugin-dir で渡した（手元のリポジトリのものではない）
  const expected = [oldCommit, newCommit, newCommit, oldCommit].flatMap((commit) =>
    Array(2).fill(pluginDirOf(commit)),
  );
  assert.deepEqual(s.calls().map(pluginArg), expected);
  assert.match(
    readFileSync(join(pluginDirOf(newCommit), "agents", "worker.md"), "utf8"),
    /新の作業役で足した一文/,
  );
  assert.doesNotMatch(
    readFileSync(join(pluginDirOf(oldCommit), "agents", "worker.md"), "utf8"),
    /新の作業役で足した一文|手元で書き換えた/,
  );

  // 本番に触れない：gh を呼ばず、okloom run の実行記録の置き場所を作らない
  assert.equal(s.ghCalled(), false);
  assert.equal(existsSync(runsDirOf(repo)), false);
  assert.equal(git(["branch", "--list", "okloom/*"], repo), "");

  // 表
  assert.match(result.stdout, /判定: \*\*採用しない方がよい\*\*/, result.detail);
  assert.match(
    result.stdout,
    /\| fix \| solved \| 2\/2（100%） \| 0\/2（0%） \| 回帰 \| 0\.167 \|/,
    result.detail,
  );
  assert.match(
    result.stdout,
    /- fix（事例 fix）: 旧 2\/2（100%） → 新 0\/2（0%）（p = 0\.167。偶然の範囲かもしれない）/,
    result.detail,
  );
  // 比較の記録は okloom/compares/<比較 ID>/ にある
  assert.equal(readdirSync(comparesDirOf(repo)).length, 1);
  assert.ok(existsSync(join(comparesDirOf(repo), json.compareId, COMPARE_PLAN_FILE)));
  assert.ok(existsSync(join(comparesDirOf(repo), json.compareId, COMPARE_RESULT_FILE)));
});

test("差が出ない：新旧で作業役の答えが同じなら、回帰も改善もなく決められない（--json・--case）", () => {
  const s = scenario("same", [worker("ok"), evaluator, worker("ok"), evaluator]);
  const result = s.cli("--old", "old", "--new", "new", "--repeat", "1", "--case", "fix", "--json");
  assert.equal(result.status, 0, result.detail);
  const json = JSON.parse(result.stdout) as CompareResult;
  assert.deepEqual(
    json.cases.map((c) => [c.id, c.old.matched, c.new.matched, c.change]),
    [["fix", 1, 1, "same"]],
  );
  assert.deepEqual(json.regressions, []);
  assert.deepEqual(json.improvements, []);
  assert.equal(json.verdict.decision, "inconclusive");
  assert.equal(json.significance.enoughRepeat, false);
  // 取り出したハーネスを使い回す
  assert.match(
    result.stderr,
    /旧のハーネス: old（[0-9a-f]{12}）を .+ に用意してあります/,
    result.detail,
  );
  assert.equal(s.ghCalled(), false);
});

test("比べられないもの：観察モードに対応する前のコミット・ないコミット・--old と --new の指定がない", () => {
  const s = scenario("errors", []);
  const before = s.cli("--old", unsupported, "--new", "new");
  assert.equal(before.status, 1, before.detail);
  assert.match(before.stderr, /観察モードに対応する前のコミットです/, before.detail);
  const missing = s.cli("--old", "no-such-ref", "--new", "new");
  assert.equal(missing.status, 1, missing.detail);
  assert.match(missing.stderr, /no-such-ref というコミットがありません/, missing.detail);
  const none = s.cli("--new", "new");
  assert.equal(none.status, 1, none.detail);
  assert.match(none.stderr, /--old と --new を指定してください/, none.detail);
  const unknown = s.bare("--resume", "20261212T000000Z-000000");
  assert.equal(unknown.status, 1, unknown.detail);
  assert.match(unknown.stderr, /比較 20261212T000000Z-000000 がありません/, unknown.detail);
  const badId = s.bare("--resume", "../x");
  assert.equal(badId.status, 1, badId.detail);
  assert.match(badId.stderr, /比較 ID の形が違います/, badId.detail);
  assert.equal(existsSync(`${join(workDir, "errors", "claude-script.json")}.calls.jsonl`), false);
});

test("組織パックの新旧を比べる（--pack）：ハーネスは同じで、事例のベースにパックを差し替えて採点し、使った版を確かめる", () => {
  // パックのリポジトリ（v2 だけ。スキルと保護されたパスを持つ）
  const packRepo = join(workDir, "acme-pack");
  initRepo(packRepo);
  write(packRepo, {
    "okloom-pack.json": `${JSON.stringify({ version: 1, name: "acme", release: "2.0.0", settings: { protectedPaths: ["docs/"] } }, null, 2)}\n`,
    "skills/checklist/SKILL.md":
      "---\nname: checklist\ndescription: 会社のチェックリスト\n---\n\n会社のチェックリスト\n",
  });
  git(["add", "-A"], packRepo);
  git(["commit", "--quiet", "-m", "v2"], packRepo);
  git(["tag", "v2.0.0"], packRepo);
  const packCommit = git(["rev-parse", "HEAD"], packRepo);

  const s = scenario("pack", [...evalRuns("ok"), ...evalRuns("ok")]);
  const { repo } = s;
  // ハーネスの比較だけのオプションの誤り
  const wrongNone = s.cli(
    "--pack",
    "acme",
    "--pack-repo",
    packRepo,
    "--old",
    "v2.0.0",
    "--new",
    "none",
  );
  assert.equal(wrongNone.status, 1, wrongNone.detail);
  assert.match(wrongNone.stderr, /--new は none にできません/);
  const packOnly = s.cli("--old", "old", "--new", "new", "--harness", "new");
  assert.equal(packOnly.status, 1, packOnly.detail);
  assert.match(packOnly.stderr, /--harness は --pack と一緒に使います/);

  const result = s.cli(
    "--pack",
    "acme",
    "--pack-repo",
    packRepo,
    "--old",
    "none",
    "--new",
    "v2.0.0",
    "--harness",
    "new",
    "--case",
    "fix",
    "--repeat",
    "1",
  );
  assert.equal(result.status, 0, result.detail);
  const json = compareResultOf(result.stdout);
  assert.deepEqual(json.pack, {
    name: "acme",
    repo: packRepo,
    old: null,
    new: { ref: "v2.0.0", commit: packCommit, version: "2.0.0" },
  });
  // ハーネスは新旧とも同じ
  assert.equal(json.old.commit, newCommit);
  assert.equal(json.new.commit, newCommit);
  assert.match(result.stdout, /# 組織パック acme の新旧の比較/, result.detail);
  assert.match(result.stdout, /- 旧のパック: acme なし/, result.detail);
  assert.match(
    result.stdout,
    /- 新のパック: acme@2\.0\.0（v2\.0\.0、[0-9a-f]{12}）/,
    result.detail,
  );

  // 採点の実行記録に、差し替えたパックが残る（旧はパックなし、新は v2 のコミット）
  for (const side of ["old", "new"] as const) {
    for (const evalId of json[side].evalIds) {
      for (const run of readEvalResult(join(evalsDirOf(repo), evalId)).runs) {
        assert.ok(run.runRecord, `${JSON.stringify(run)}\n${result.detail}`);
        const record = JSON.parse(readFileSync(run.runRecord, "utf8"));
        assert.deepEqual(
          (record.packs as { name: string; commit: string }[]).map((p) => [p.name, p.commit]),
          side === "old" ? [] : [["acme", packCommit]],
        );
      }
    }
  }
  // claude には新旧とも同じハーネスのプラグインを渡し、新だけにパックのスキルのプラグインを足した
  const calls = s.calls();
  assert.deepEqual(calls.map(pluginArg), Array(4).fill(pluginDirOf(newCommit)));
  const packPluginDirs = calls.map(
    (call) => call.args.filter((arg) => arg === "--plugin-dir").length,
  );
  assert.deepEqual(packPluginDirs, [1, 1, 2, 2]);
  // プロジェクトのリポジトリ（評価セットのベース）は変えない
  assert.equal(git(["status", "--porcelain"], repo), "");
  assert.equal(s.ghCalled(), false);
});
