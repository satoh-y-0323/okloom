/**
 * ビルドした CLI（dist/okloom.js）で `okloom compare` を起動し、新旧のハーネスを同じ評価セットで採点して比べる
 * （decisions.md「M4 #119」）。claude は偽の claude に差し替え、gh も偽の gh を渡して一度も呼ばれないことを確かめる。
 *
 * ハーネスのリポジトリは、いまの `packages/cli`（ビルドしない `src/`）と `plugin/` を写した一時的なリポジトリで、
 * 旧と、作業役の定義を変えた新の 2 つのコミットを持つ。比べる間はそれぞれのコミットから取り出した固定の場所の CLI が
 * 採点し、claude にはその場所のプラグインを `--plugin-dir` で渡すことを、偽の claude の呼び出しの記録で確かめる。
 * 新旧で作業役の答えが違う（差が出る）場合と、同じ（差が出ない）場合を確かめる。
 * `--pack` で、ハーネスの代わりに組織パックの新旧（パックなしと v2）を比べられることも確かめる（M7 #237）。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { killTree } from "./claude.ts";
import {
  COMPARE_PLAN_FILE,
  COMPARE_RESULT_FILE,
  type CompareResult,
  comparesDirOf,
  roundDirOf,
} from "./compare.ts";
import { readEvalResult } from "./eval.ts";
import { harnessesDirOf } from "./harness.ts";
import { evalsDirOf, runsDirOf } from "./records.ts";
import { type CliRun, fakeLogs, runCli, type StartedCli, startCli } from "./testing/cli-run.ts";
import type { FakeCall, FakeRun } from "./testing/fake-claude.ts";
import { waitUntil } from "./testing/wait.ts";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const repoRootOfThis = join(packageDir, "..", "..");
const fakeClaude = fileURLToPath(new URL("./testing/fake-claude.ts", import.meta.url));
const fakeGh = fileURLToPath(new URL("./testing/fake-gh.ts", import.meta.url));
const workDir = mkdtempSync(join(tmpdir(), "okloom-compare-e2e-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

// node --test の子だと分かる環境変数を、ゲートが動かすコマンドに渡さない
const { NODE_TEST_CONTEXT: _, OKLOOM_PLUGIN_DIR: _p, ...baseEnv } = process.env;

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(["init", "--quiet", "--initial-branch=main"], dir);
  git(["config", "user.name", "okloom-test"], dir);
  git(["config", "user.email", "okloom-test@example.invalid"], dir);
  git(["config", "commit.gpgsign", "false"], dir);
}

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

// ---- ハーネスのリポジトリ：観察モードに対応する前のコミット・旧・新 ----
const harnessRepo = join(workDir, "okloom");
initRepo(harnessRepo);
write(harnessRepo, { "README.md": "観察モードに対応する前\n" });
git(["add", "-A"], harnessRepo);
git(["commit", "--quiet", "-m", "対応する前"], harnessRepo);
const unsupported = git(["rev-parse", "HEAD"], harnessRepo);
for (const path of ["packages/cli/src", "packages/cli/packs", "plugin"]) {
  cpSync(join(repoRootOfThis, path), join(harnessRepo, path), { recursive: true });
}
cpSync(join(packageDir, "package.json"), join(harnessRepo, "packages", "cli", "package.json"));
write(harnessRepo, { ".gitattributes": "* text=auto eol=lf\n" });
git(["add", "-A"], harnessRepo);
git(["commit", "--quiet", "-m", "旧"], harnessRepo);
const oldCommit = git(["rev-parse", "HEAD"], harnessRepo);
git(["tag", "old"], harnessRepo);
const workerMd = join(harnessRepo, "plugin", "agents", "worker.md");
writeFileSync(workerMd, `${readFileSync(workerMd, "utf8")}\n新の作業役で足した一文。\n`);
git(["commit", "--quiet", "-am", "新：作業役の定義を変える"], harnessRepo);
const newCommit = git(["rev-parse", "HEAD"], harnessRepo);
git(["tag", "new"], harnessRepo);

// ---- プロジェクトのリポジトリ：アプリと評価セット ----
const config = {
  version: 1,
  check: { commands: ["node check.mjs"] },
  e2e: { commands: ["node e2e.mjs"], evidence: ["evidence/"] },
  protectedPaths: ["check.mjs", "e2e.mjs"],
  issueLabels: ["okloom"],
  maxFailures: 2,
};
const repo = join(workDir, "repo");
initRepo(repo);
write(repo, {
  "app/.okloom/config.json": `${JSON.stringify(config, null, 2)}\n`,
  "app/.gitignore": "evidence/\n",
  "app/check.mjs": `import { readFileSync } from "node:fs";
if (readFileSync("src/value.txt", "utf8").startsWith("broken")) process.exit(1);
`,
  "app/e2e.mjs": `import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
mkdirSync("evidence", { recursive: true });
writeFileSync("evidence/result.txt", "value=" + readFileSync("src/value.txt", "utf8"));
`,
  "app/show.mjs": `import { readFileSync } from "node:fs";
process.stdout.write(readFileSync("src/value.txt", "utf8"));
`,
  "app/src/value.txt": "base\n",
});
git(["add", "-A"], repo);
git(["commit", "--quiet", "-m", "app"], repo);
const base = git(["rev-parse", "HEAD"], repo);
const body =
  "### ゴール\n\n値を ok にする\n\n### 理由\n\n使う人がいるため\n\n### 完了条件\n\n- src/value.txt が ok になっている\n";
const cases: Record<string, { expect: string; checks: unknown[] }> = {
  // 解く事例：command の出力で確かめる
  fix: {
    expect: "solved",
    checks: [{ kind: "command", command: "node show.mjs", exitCode: 0, stdout: "ok\n" }],
  },
  // もう片付いている事例：作業役は何も変えず、人に回るのが正しい
  keep: { expect: "escalated", checks: [{ kind: "unchanged", paths: ["src/value.txt"] }] },
};
for (const [id, c] of Object.entries(cases)) {
  write(repo, {
    [`app/.okloom/evals/${id}/case.json`]: `${JSON.stringify({ version: 1, title: `事例 ${id}`, base, tags: [], ...c }, null, 2)}\n`,
    [`app/.okloom/evals/${id}/issue.md`]: body,
  });
}
git(["add", "-A"], repo);
git(["commit", "--quiet", "-m", "evals"], repo);
const home = join(workDir, "home");

function worker(value: string): FakeRun {
  return {
    expect: { agent: "okloom:worker" },
    writeFiles: { "src/value.txt": `${value}\n` },
    commands: [
      ["git", "add", "-A"],
      ["git", "commit", "--quiet", "-m", `value を ${value} にする`],
    ],
    costUsd: 0.5,
  };
}
const evaluator: FakeRun = {
  expect: { agent: "okloom:evaluator" },
  structuredOutput: {
    criteria: [{ index: 1, result: "pass", reason: "満たしている", evidence: ["src/value.txt"] }],
    concerns: [],
    summary: "満たしている",
  },
  costUsd: 0.25,
};
const nothing: FakeRun = {
  expect: { agent: "okloom:worker" },
  structuredOutput: { summary: "もう片付いているので何も変えませんでした", okloomReports: [] },
  costUsd: 0.1,
};
/** 1 回の採点（事例 fix・keep の順）で、作業役が fix に書く値 */
const evalRuns = (value: string): FakeRun[] => [worker(value), evaluator, nothing];

function scenario(name: string, runs: FakeRun[]) {
  const dir = join(workDir, name);
  mkdirSync(dir, { recursive: true });
  const script = join(dir, "claude-script.json");
  const ghState = join(dir, "gh-state.json");
  writeFileSync(script, JSON.stringify({ runs }));
  writeFileSync(ghState, JSON.stringify({ labels: [], issues: [] }));
  const env = {
    ...baseEnv,
    OKLOOM_HOME: home,
    OKLOOM_GH: fakeGh,
    OKLOOM_FAKE_GH_STATE: ghState,
    OKLOOM_CLAUDE: fakeClaude,
    OKLOOM_FAKE_CLAUDE_SCRIPT: script,
  };
  const logs = fakeLogs({ ghState, script });
  const cli = (...args: string[]): CliRun =>
    runCli(["compare", "--harness-repo", harnessRepo, ...args], {
      cwd: join(repo, "app"),
      logs,
      env,
      // --repeat 3 の比較は、テストを並べて動かす Windows では 120 秒（scripts/test-timeout.ts）に近づく。
      // claude の起動ごとに残ったプロセスを探す（M5 #185）ので、テスト 1 件の上限（180 秒）の内側に上げる
      timeout: 170_000,
    });
  /** --harness-repo を付けずに起動する（--resume は付けられないため） */
  const bare = (...args: string[]): CliRun =>
    runCli(["compare", ...args], {
      cwd: join(repo, "app"),
      logs,
      env,
    });
  /** 止めるために、待たずに起動する（POSIX はプロセスグループごと止められるように detached） */
  const start = (...args: string[]): StartedCli =>
    startCli(["compare", "--harness-repo", harnessRepo, ...args], {
      cwd: join(repo, "app"),
      env,
      logs,
      detached: process.platform !== "win32",
      windowsHide: true,
    });
  const callCount = (): number =>
    existsSync(`${script}.calls.jsonl`)
      ? readFileSync(`${script}.calls.jsonl`, "utf8").split("\n").filter(Boolean).length
      : 0;
  return {
    cli,
    bare,
    start,
    callCount,
    calls: (): FakeCall[] =>
      readFileSync(`${script}.calls.jsonl`, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as FakeCall),
    ghCalled: () => existsSync(`${ghState}.calls.jsonl`),
  };
}

const pluginDirOf = (commit: string): string => join(harnessesDirOf(harnessRepo), commit, "plugin");
const pluginArg = (call: FakeCall): string | undefined =>
  call.args[call.args.indexOf("--plugin-dir") + 1];

function compareResultOf(stdout: string): CompareResult {
  const match = /結果: (.+compare\.json)/.exec(stdout);
  assert.ok(match?.[1], stdout);
  return JSON.parse(readFileSync(match[1], "utf8")) as CompareResult;
}

/** 最後まで動かした比較の結果（続けた比較と比べる） */
let fullResult: CompareResult | undefined;

/** 比較ごとに違うもの（ID・時刻・時間）を除く */
function comparable(result: CompareResult): unknown {
  return JSON.parse(JSON.stringify(result), (key, value) =>
    ["compareId", "evalIds", "startedAt", "finishedAt", "durationMs", "meanDurationMs"].includes(
      key,
    )
      ? null
      : value,
  );
}

test("差が出る：新の作業役が fix を解けなくなった回帰を見つけ、採用しない方がよいと判定する（GitHub と本番の記録に触れない）", () => {
  // 手元のハーネスのリポジトリを、比べる前に書き換えておく（コミットしていない変更は物差しに入らない）
  writeFileSync(workerMd, "手元で書き換えた作業役\n");
  // 回ごとの順番：旧→新、新→旧、旧→新。旧は ok を書いて解き、新は okay を書いて command の出力が合わない
  const s = scenario("regression", [
    ...evalRuns("ok"),
    ...evalRuns("okay"),
    ...evalRuns("okay"),
    ...evalRuns("ok"),
    ...evalRuns("ok"),
    ...evalRuns("okay"),
  ]);
  const result = s.cli("--old", "old", "--new", "new", "--repeat", "3");
  git(["checkout", "--", "."], harnessRepo);
  assert.equal(result.status, 0, result.detail);

  const json = compareResultOf(result.stdout);
  fullResult = json;
  assert.equal(json.version, 5);
  assert.equal(json.pack, null);
  assert.equal(json.projectDir, "app");
  assert.equal(json.old.commit, oldCommit);
  assert.equal(json.new.commit, newCommit);
  assert.deepEqual(json.order, [
    ["old", "new"],
    ["new", "old"],
    ["old", "new"],
  ]);
  assert.deepEqual(
    json.cases.map((c) => [c.id, c.old.matched, c.new.matched, c.change]),
    [
      ["fix", 3, 0, "regression"],
      ["keep", 3, 3, "same"],
    ],
  );
  assert.deepEqual(json.regressions, ["fix"]);
  assert.equal(json.old.matched, 6);
  assert.equal(json.new.matched, 3);
  assert.ok(Math.abs(json.old.costUsd - 0.85 * 3) < 1e-9);
  assert.ok(Math.abs((json.cases[0]?.pValue ?? 0) - 0.05) < 1e-9);
  assert.equal(json.verdict.decision, "reject");
  // E2E のテストを変えた試行がないので、理由の文の照らし合わせは 0 件（M4 #151）
  assert.deepEqual(json.old.reasonChecks, { checked: 0, omitted: 0 });
  assert.deepEqual(json.new.reasonChecks, { checked: 0, omitted: 0 });
  // 構成と effort は実行記録から読み直して数える。設定で固定していないので、どちらも claude の既定（M5 #165）
  for (const side of ["old", "new"] as const) {
    assert.deepEqual(json[side].strategies, [
      { strategy: "single・作業役 既定・評価役 既定", runs: 6 },
    ]);
  }
  // 組み合わせごとの点数と費用（M5 #169）。選び方は新旧で同じなので、違った事例はない
  assert.deepEqual(
    json.old.byStrategy.map((g) => [g.strategy, g.matched, g.runs]),
    [["single・作業役 既定・評価役 既定", json.old.matched, 6]],
  );
  assert.deepEqual(
    json.new.byStrategy.map((g) => [g.strategy, g.matched, g.runs]),
    [["single・作業役 既定・評価役 既定", 3, 6]],
  );
  assert.deepEqual(json.strategyChanges, []);
  assert.match(result.stdout, /## 構成と effort ごと（新。判定には使わない）/, result.detail);
  assert.match(
    result.stdout,
    /\| 全体 \| single・作業役 既定・評価役 既定 ×6 \| single・作業役 既定・評価役 既定 ×6 \|/,
    result.detail,
  );

  // 採点はそれぞれ、取り出した固定の場所の CLI とプラグインで動いた
  assert.equal(json.old.evalIds.length, 3);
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
  const expected = [oldCommit, newCommit, newCommit, oldCommit, oldCommit, newCommit].flatMap(
    (commit) => Array(3).fill(pluginDirOf(commit)),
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
    /\| fix \| solved \| 3\/3（100%） \| 0\/3（0%） \| 回帰 \| 0\.050 \|/,
    result.detail,
  );
  assert.match(
    result.stdout,
    /- fix（事例 fix）: 旧 3\/3（100%） → 新 0\/3（0%）（p = 0\.050）/,
    result.detail,
  );
  // 比較の記録は okloom/compares/<比較 ID>/ にある
  assert.equal(readdirSync(comparesDirOf(repo)).length, 1);
  assert.ok(existsSync(join(comparesDirOf(repo), json.compareId, COMPARE_PLAN_FILE)));
  assert.ok(existsSync(join(comparesDirOf(repo), json.compareId, COMPARE_RESULT_FILE)));
});

test("途中で止まった比較を --resume で続ける：終わった回を使い、途中で止まった回と残りの回だけを動かして、最後まで動かしたときと同じ結果になる", async () => {
  // 1 回目の旧・新を終え、2 回目の新（新→旧の順）の作業役を動かしている間に、比較をプロセスごと止める
  // （PC の再起動の代わり）。続けると 2 回目の新から動かし直す
  const stalled: FakeRun = { ...worker("okay"), delayMs: 30_000 };
  const s = scenario("resume", [
    ...evalRuns("ok"),
    ...evalRuns("okay"),
    stalled,
    ...evalRuns("okay"),
    ...evalRuns("ok"),
    ...evalRuns("ok"),
    ...evalRuns("okay"),
  ]);
  const before = new Set(existsSync(comparesDirOf(repo)) ? readdirSync(comparesDirOf(repo)) : []);
  const started = s.start("--old", "old", "--new", "new", "--repeat", "3");
  const { child } = started;
  await waitUntil(
    "2 回目の新が始まるの",
    () => {
      assert.equal(child.exitCode, null, `比較が先に終わりました\n${started.stdout()}`);
      return s.callCount() >= 7;
    },
    120_000,
    () => started.stdout(),
  );
  killTree(child, "SIGKILL");
  const stopped = await started.done;
  const { stdout } = stopped;

  const [compareId] = readdirSync(comparesDirOf(repo)).filter((id) => !before.has(id));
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
  // 止まった採点は、okloom clean が見分ける印（process.json）だけを残し、result.json はない
  const stoppedEvals = readdirSync(evalsDirOf(repo)).filter(
    (id) =>
      existsSync(join(evalsDirOf(repo), id, "process.json")) &&
      !existsSync(join(evalsDirOf(repo), id, "result.json")),
  );
  assert.equal(stoppedEvals.length, 1);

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
  // 残りの回だけを動かした：2 回目の新・旧、3 回目の旧・新（回ごとの順番どおり）
  const resumedCalls = s.calls().slice(callsBefore);
  assert.deepEqual(
    resumedCalls.map(pluginArg),
    [newCommit, oldCommit, oldCommit, newCommit].flatMap((commit) =>
      Array(3).fill(pluginDirOf(commit)),
    ),
  );

  const json = compareResultOf(resumed.stdout);
  assert.equal(json.compareId, compareId);
  assert.deepEqual(json.order, [
    ["old", "new"],
    ["new", "old"],
    ["old", "new"],
  ]);
  assert.equal(json.old.evalIds.length, 3);
  assert.equal(json.new.evalIds.length, 3);
  // 終わった回の採点はそのまま使った
  assert.equal(json.old.evalIds[0], finished[0]?.evalId);
  assert.equal(json.new.evalIds[0], finished[1]?.evalId);
  // 止まった採点は使わず、動かし直した
  assert.ok(!json.new.evalIds.includes(stoppedEvals[0] ?? ""));
  assert.equal(json.new.ref, "new");
  assert.equal(json.new.commit, newCommit);
  // 最後まで動かしたときと同じ結果（ID・時刻・時間のほか）
  assert.ok(fullResult, "最後まで動かした比較の結果がありません");
  assert.deepEqual(comparable(json), comparable(fullResult));

  // 終わった比較を続けると、claude を動かさずに結果を出し直す
  const again = s.bare("--resume", compareId, "--json");
  assert.equal(again.status, 0, again.detail);
  assert.match(again.stderr, /最後まで終わっています/, again.detail);
  assert.equal((JSON.parse(again.stdout) as CompareResult).compareId, compareId);
  assert.equal(s.callCount(), callsBefore + resumedCalls.length);
  assert.equal(s.ghCalled(), false);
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

  const s = scenario("pack", [...evalRuns("ok").slice(0, 2), ...evalRuns("ok").slice(0, 2)]);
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
