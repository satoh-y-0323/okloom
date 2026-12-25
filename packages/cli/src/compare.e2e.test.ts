/**
 * ビルドした CLI（dist/okloom.js）で `okloom compare` を起動し、新旧のハーネスを同じ評価セットで採点して比べる
 * （decisions.md「M4 #119」）。claude は偽の claude に差し替え、gh も偽の gh を渡して一度も呼ばれないことを確かめる。
 *
 * ハーネスのリポジトリは、いまの `packages/cli`（ビルドしない `src/`）と `plugin/` を写した一時的なリポジトリで、
 * 旧と、作業役の定義を変えた新の 2 つのコミットを持つ。比べる間はそれぞれのコミットから取り出した固定の場所の CLI が
 * 採点し、claude にはその場所のプラグインを `--plugin-dir` で渡すことを、偽の claude の呼び出しの記録で確かめる。
 * ここでは、比べられないものを断ることと、`--pack` でハーネスの代わりに組織パックの新旧（パックなしと v2）を
 * 比べられること（M7 #237。新旧で作業役の答えが同じ、差が出ない場合）を確かめる。新旧のハーネスで作業役の答えが違い
 * 回帰が出る場合は、途中で止めて続ける比較（`compare-resume.e2e.test.ts`。decisions.md「M7 #274」）で確かめる。
 * p の値・3 回以上の判定・判定の分かれ方は、純粋な関数の単体テスト（compare.test.ts）で確かめる。準備は
 * `testing/compare-e2e-fixture.ts`。
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  COMPARE_RESULT_FILE,
  COMPARE_TABLE_FILE,
  type CompareResult,
  comparesDirOf,
} from "./compare.ts";
import { readEvalResult } from "./eval.ts";
import { evalsDirOf, runsDirOf } from "./records.ts";
import {
  evalRuns,
  git,
  initRepo,
  newCommit,
  pluginArg,
  pluginDirOf,
  scenario,
  unsupported,
  workDir,
  write,
} from "./testing/compare-e2e-fixture.ts";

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

test("組織パックの新旧を比べる（--pack・--json）：ハーネスは同じで、事例のベースにパックを差し替えて採点し、使った版を確かめる。答えが同じなら回帰も改善もなく決められない", () => {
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
    "--json",
  );
  assert.equal(result.status, 0, result.detail);
  // 標準出力は JSON だけ（進み具合は標準エラー）。同じものと表を okloom/compares/<比較 ID>/ に残す
  const json = JSON.parse(result.stdout) as CompareResult;
  const compareDir = join(comparesDirOf(repo), json.compareId);
  assert.deepEqual(
    JSON.parse(readFileSync(join(compareDir, COMPARE_RESULT_FILE), "utf8")),
    json,
    result.detail,
  );
  const table = readFileSync(join(compareDir, COMPARE_TABLE_FILE), "utf8");
  assert.deepEqual(json.pack, {
    name: "acme",
    repo: packRepo,
    old: null,
    new: { ref: "v2.0.0", commit: packCommit, version: "2.0.0" },
  });
  // ハーネスは新旧とも同じ
  assert.equal(json.old.commit, newCommit);
  assert.equal(json.new.commit, newCommit);
  assert.match(table, /# 組織パック acme の新旧の比較/, result.detail);
  assert.match(table, /- 旧のパック: acme なし/, result.detail);
  assert.match(table, /- 新のパック: acme@2\.0\.0（v2\.0\.0、[0-9a-f]{12}）/, result.detail);
  // 新旧で作業役の答えが同じなので、差は出ない。1 回ずつでは決められない
  assert.deepEqual(
    json.cases.map((c) => [c.id, c.old.matched, c.new.matched, c.change]),
    [["fix", 1, 1, "same"]],
  );
  assert.deepEqual(json.regressions, []);
  assert.deepEqual(json.improvements, []);
  assert.equal(json.verdict.decision, "inconclusive");
  assert.equal(json.significance.enoughRepeat, false);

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
  // 本番に触れない：gh を呼ばず、okloom run の実行記録も、採点のブランチも残さない
  assert.equal(s.ghCalled(), false);
  assert.equal(existsSync(runsDirOf(repo)), false);
  assert.equal(git(["branch", "--list", "okloom/*"], repo), "");
});
