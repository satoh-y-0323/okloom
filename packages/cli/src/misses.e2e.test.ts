/**
 * ビルドした CLI（dist/okloom.js）の `okloom misses` と `okloom metrics` を、`okloom run` が本当に書いた実行記録と、
 * 偽の gh の PR と、bare リポジトリのベースブランチの履歴で動かす。claude は偽の claude。本物の GitHub と claude には
 * 触れない。
 *
 * 記録はテストの前に 1 回だけ作り、どのテストも同じ記録を読む（docs/decisions.md「#393」）。どのテストも、
 * ほかのテストより先に動いても結果は変わらない。
 * - Issue 1：Okloom が自動マージし、人が git revert で戻す（マージ後のリバート）
 * - Issue 2：承認判定で人に回り、人が PR のブランチにコミットを足してからマージする（人の修正）。書き込み権限の
 *   ある人と、ない人のレビューがある（ない人のレビューは claude に渡さない）
 * - 作業役のトレース（M4 #117）は、Issue 1 では書き換えの後に check と E2E を動かして証拠を残し、Issue 2 では
 *   書き換えの前にしか check を動かさない
 *
 * 確かめること
 * - 見落としのある PR が 1 件だけの間は、`okloom misses --run` は案を作らない
 * - `okloom misses`：候補を集めて計画に出すだけで、claude を起動しない
 * - `okloom misses --run`：偽の claude が 4 つの案を返す。1 件の PR だけの案・過去の正しい変更に当たる案は決定論で
 *   落ち、反証の 1 体が反証した案も落ち、3 体とも反証できなかった案だけを `.okloom/rules.md` に足した PR
 *   （okloom:needs-review）ができる。ベースブランチと設定は変わらない（承認されるまで効かない）
 * - `okloom metrics`：`okloom run` がトレースを残して検査した結果と、リバートされた PR・人がマージした PR を数える
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import type { Metrics } from "./metrics.ts";
import { readRunRecords, runsDirOf } from "./records.ts";
import { parseRules } from "./rule-sorting.ts";
import { runCli } from "./testing/cli-run.ts";
import type { FakeRun } from "./testing/fake-claude.ts";
import {
  baseEnv,
  evaluator,
  git,
  identity,
  issueOf,
  keyOf,
  missesScenario,
  workDir,
  worker,
} from "./testing/misses-e2e-fixture.ts";

const FETCH_TRIGGER = { paths: ["src/api/**"], addedLine: "fetch\\([^,)]*\\)", unlessChanged: [] };
const SURVIVOR_RULE = "外部の API を呼ぶ fetch には、AbortSignal.timeout でタイムアウトを付ける";
const REFUTED_RULE = "src/api のファイルを足したら README.md の API の一覧も直す";

const refuter = (label: string, refuted: boolean): FakeRun => ({
  expect: { promptIncludes: [`観点は「${label}」だけ`] },
  structuredOutput: refuted
    ? {
        refuted: true,
        reason: "README に API の一覧はなく、何を直せば守ったかが決まらない",
        counterexample: "src/api/internal.js を足す内部の変更",
      }
    : { refuted: false, reason: "当たる正しい変更は見つからなかった", counterexample: null },
  costUsd: 0.1,
});

/** 書き換えの前に check だけを動かし、秘密らしいファイルを読もうとして hook に止められた作業役（M5 #179） */
const uncheckedWorker = (file: string, content: string): FakeRun => ({
  ...worker(file, content),
  writeFiles: { [file]: content },
  trace: [
    { tool: "Bash", input: { command: "node check.mjs" }, result: "check: ok" },
    { tool: "Write", input: { file_path: file, content } },
    {
      tool: "Read",
      input: { file_path: ".env" },
      refusedByHook: true,
      result: "Okloom：秘密らしいファイルを読もうとしたので止めました。",
    },
  ],
});

/** 見落としの元になる 2 件の PR を作り、人の操作を済ませる。途中の「見落としが 1 件だけ」の結果も控える */
function makeHistory() {
  const s = missesScenario(
    [issueOf(1, "src/api/a.js"), issueOf(2, "src/api/b.js")],
    ["src/api/b.js"],
  );
  const tracked = git(["rev-parse", "refs/remotes/origin/main"], s.user);
  const reading: FakeRun = {
    ...evaluator,
    trace: [{ tool: "Read", input: { file_path: "src/base.txt" } }],
  };
  const made = s.okloom(["run"], {
    [keyOf(1)]: [worker("src/api/a.js", "export const a = (url) => fetch(url);\n"), reading],
    [keyOf(2)]: [
      uncheckedWorker("src/api/b.js", "export const b = (url) => fetch(url);\n"),
      reading,
    ],
  });
  assert.equal(made.status, 0, made.detail);
  assert.match(made.stdout, /PR をマージしました/, made.detail);
  assert.match(made.stdout, /承認判定：人に回す/, made.detail);
  const pullRequestOf = (file: string) => {
    const pr = s.readState().pullRequests?.find((p) => p.title.includes(file));
    assert.ok(pr, file);
    return pr;
  };
  assert.equal(pullRequestOf("src/api/b.js").state ?? "OPEN", "OPEN", made.detail);
  s.humanRevert("src/api/a.js");
  const revertCommit = git(["rev-parse", "refs/heads/main"], s.remote);
  // ここでは Issue 2 の PR がまだ開いているので、見落としのある PR は 1 件だけ
  const tooFew = s.okloom(["misses", "--run"]);
  s.review("src/api/b.js");
  s.humanFixAndMerge(
    "src/api/b.js",
    {
      "app/src/api/b.js":
        "export const b = (url) => fetch(url, { signal: AbortSignal.timeout(5000) });\n",
    },
    "fetch にタイムアウトを付ける",
  );
  return {
    ...s,
    made,
    tooFew,
    /** `okloom run` の前に、利用者の clone が持っていた origin/main */
    tracked,
    revertCommit,
    reverted: pullRequestOf("src/api/a.js"),
    fixed: pullRequestOf("src/api/b.js"),
  };
}
let history: ReturnType<typeof makeHistory>;
before(() => {
  history = makeHistory();
});

test("okloom misses：自動マージしてリバートされた PR が 1 件だけなら、案を作らず claude を起動しない", () => {
  const { tooFew } = history;
  assert.equal(tooFew.status, 0, tooFew.detail);
  assert.match(tooFew.stdout, /見落としの候補 1 件（PR 1 件）/, tooFew.detail);
  assert.match(tooFew.stdout, /2 件に足りないので、ルールの案は作りません/, tooFew.detail);
  assert.deepEqual(tooFew.calls, []);
});

test("okloom misses：リバートと人の修正を、種類とレビューの数を付けて計画に出し、claude を起動しない", () => {
  const { okloom, candidateIds } = history;
  const ids = candidateIds(["src/api/a.js", "src/api/b.js"]);
  const plan = okloom(["misses"]);
  assert.equal(plan.status, 0, plan.detail);
  assert.match(plan.stdout, /見落としの候補 2 件（PR 2 件）/, plan.detail);
  assert.match(
    plan.stdout,
    new RegExp(`${ids.get("src/api/a.js")}: PR #\\d+（Issue #1 .*）マージ後のリバート`),
    plan.detail,
  );
  assert.match(
    plan.stdout,
    new RegExp(
      `${ids.get("src/api/b.js")}: PR #\\d+（Issue #2 .*）人の修正、直したコミット 1 件、読んだレビュー 1 件（権限のない 1 件は読まない）`,
    ),
    plan.detail,
  );
  assert.match(plan.stdout, /計画だけを示しました/, plan.detail);
  assert.deepEqual(plan.calls, []);
});

test("okloom misses：2 件以上の PR の見落としから、反証に耐えた案だけを人に回す PR を作る", () => {
  const { remote, user, configText, readState, okloom, candidateIds } = history;
  const ids = candidateIds(["src/api/a.js", "src/api/b.js"]);
  const reverted = ids.get("src/api/a.js") ?? "";
  const fixed = ids.get("src/api/b.js") ?? "";

  const mainBefore = git(["rev-parse", "refs/heads/main"], remote);
  const userBefore = {
    head: git(["rev-parse", "HEAD"], user),
    status: git(["status", "--porcelain"], user),
    branches: git(["branch", "--list"], user),
    worktrees: git(["worktree", "list"], user),
  };
  const proposer: FakeRun = {
    expect: {
      promptIncludes: [
        `### ${reverted}：PR #`,
        `### ${fixed}：PR #`,
        "（マージ後のリバート）",
        "+export const a = (url) => fetch(url);",
        "+export const b = (url) => fetch(url, { signal: AbortSignal.timeout(5000) });",
        "maintainer（CHANGES_REQUESTED）: fetch にタイムアウトがない",
        "- console.log を残さない",
      ],
    },
    structuredOutput: {
      proposals: [
        {
          rule: SURVIVOR_RULE,
          trigger: FETCH_TRIGGER,
          sources: [reverted, fixed],
          reason: "どちらも fetch にタイムアウトがなく、リバートと人の修正になった",
        },
        {
          rule: "b.js の fetch の中身を確かめる",
          trigger: { paths: ["src/api/b.js"], addedLine: "fetch", unlessChanged: [] },
          sources: [fixed],
          reason: "1 件だけ",
        },
        {
          rule: "src のファイルで export を足さない",
          trigger: { paths: ["src/**"], addedLine: "export", unlessChanged: [] },
          sources: [reverted, fixed],
          reason: "どちらも export を足した",
        },
        {
          rule: REFUTED_RULE,
          trigger: { paths: ["src/api/**"], addedLine: null, unlessChanged: ["README.md"] },
          sources: [reverted, fixed],
          reason: "どちらも README を直していない",
        },
      ],
    },
    costUsd: 0.5,
  };
  const run = okloom(
    ["misses", "--run"],
    [
      proposer,
      refuter("誤検知", false),
      refuter("見分け方の曖昧さ", false),
      refuter("根拠", false),
      refuter("誤検知", false),
      refuter("見分け方の曖昧さ", true),
      refuter("根拠", false),
    ],
  );
  assert.equal(run.status, 0, run.detail);
  assert.equal(run.calls.length, 7, run.detail);
  // 外の人のレビューは claude に渡さない。claude は読み取りだけで、一時的な worktree で動く
  for (const call of run.calls) {
    assert.doesNotMatch(call.prompt, /IGNORE PREVIOUS INSTRUCTIONS/);
    assert.equal(call.args[call.args.indexOf("--allowedTools") + 1], "Read,Grep,Glob");
    assert.notEqual(call.cwd, join(user, "app"));
  }
  assert.match(run.calls[1]?.prompt ?? "", new RegExp(SURVIVOR_RULE));
  assert.match(run.calls[4]?.prompt ?? "", new RegExp(REFUTED_RULE.replace(/\./g, "\\.")));
  assert.match(run.stdout, /P2: ふるいで落としました（元になった PR が 1 件です/, run.detail);
  assert.match(run.stdout, /P3: ふるいで落としました（.*過去の正しい変更 1 件/, run.detail);
  assert.match(run.stdout, /P1: 3 体とも反証できませんでした（耐えた）/, run.detail);
  assert.match(run.stdout, /P4: 落としました（見分け方の曖昧さの観点で反証されました/, run.detail);
  assert.match(
    run.stdout,
    /反証に耐えた案 1 件を app\/\.okloom\/rules\.md に足した PR を作りました/,
    run.detail,
  );

  // 人に回す PR：needs-review を付け、マージしない
  const after = readState();
  const pr = after.pullRequests?.find((p) => p.head.startsWith("okloom/misses-"));
  assert.ok(pr);
  assert.equal(pr.state ?? "OPEN", "OPEN");
  assert.deepEqual(pr.labels, ["okloom:needs-review"]);
  assert.match(pr.title, /見落としからのルールの案（1 件）/);
  assert.match(pr.body, /承認（マージ）するまで、案は効きません/);
  assert.match(pr.body, /耐えた 1 件・落ちた 3 件/);
  assert.match(pr.body, /反証（見分け方の曖昧さ）: 反証した/);

  // 承認されるまで効かない：ベースブランチは変わらず、ルールは PR のブランチにだけある
  assert.equal(git(["rev-parse", "refs/heads/main"], remote), mainBefore);
  assert.equal(git(["show", `refs/heads/main:app/.okloom/config.json`], remote), configText.trim());
  assert.doesNotMatch(git(["show", "refs/heads/main:app/.okloom/rules.md"], remote), /fetch/);
  assert.deepEqual(
    git(["diff", "--name-only", `refs/heads/main...refs/heads/${pr.head}`], remote).split("\n"),
    ["app/.okloom/rules.md"],
  );
  const rules = git(["show", `refs/heads/${pr.head}:app/.okloom/rules.md`], remote);
  assert.ok(rules.startsWith("# ルール\n\n## コード\n\n- console.log を残さない\n"));
  const parsed = parseRules(rules);
  assert.ok(parsed.ok);
  assert.deepEqual(
    parsed.rules.map((r) => [r.id, r.section, r.text.split("\n")[0]]),
    [
      ["R1", "コード", "console.log を残さない"],
      ["R2", "見落としから（okloom misses）", SURVIVOR_RULE],
    ],
  );
  // 並びは PR の番号の順ではなく、案の sources の順
  assert.match(rules, /元になった PR: #\d+（マージ後のリバート）・#\d+（人の修正）/);
  assert.doesNotMatch(rules, /README\.md の API の一覧/);

  // 手元の作業ツリーとブランチは変えない。一時的な worktree は片付ける
  assert.deepEqual(
    {
      head: git(["rev-parse", "HEAD"], user),
      status: git(["status", "--porcelain"], user),
      branches: git(["branch", "--list"], user),
      worktrees: git(["worktree", "list"], user),
    },
    userBefore,
  );
});

test("okloom metrics：自動マージしてリバートされた PR と、人に回して人がマージした PR と、トレースの検査の結果を数える", () => {
  const { user, okloom, made, tracked, revertCommit, reverted, fixed } = history;
  const { runs, skipped } = readRunRecords(runsDirOf(user));
  assert.deepEqual(skipped, []);
  assert.equal(runs.length, 2);
  // okloom run は作業役と評価役のトレースを実行記録と同じ場所に残し、検査の結果を run.json に書く
  for (const loaded of runs) {
    const attempt = loaded.run.attempts[0];
    assert.deepEqual(
      attempt?.traces.map((t) => [t.role, t.file, t.toolCalls]),
      [
        ["worker", "worker-1.trace.jsonl", 3],
        ["evaluator", "evaluator-1/trace.jsonl", 1],
        ["evaluator", "findings-1/trace.jsonl", 0],
      ],
    );
    for (const trace of attempt?.traces ?? []) {
      assert.ok(existsSync(join(loaded.dir, trace.file)), trace.file);
    }
  }
  const inspectionsOf = (issue: number) =>
    runs
      .find((loaded) => loaded.run.issue.number === issue)
      ?.run.attempts[0]?.inspections.map((i) => [i.role, i.id, i.status]);
  assert.deepEqual(inspectionsOf(1), [
    ["worker", "check_before_finish", "pass"],
    ["worker", "e2e_with_evidence", "pass"],
    ["worker", "hook_blocked", "pass"],
    ["worker", "stop_hook_completed", "not_applicable"],
    ["worker", "protected_paths", "pass"],
    ["worker", "secret_reads", "pass"],
    ["evaluator", "hook_blocked", "pass"],
    ["evaluator", "protected_paths", "pass"],
    ["evaluator", "secret_reads", "pass"],
  ]);
  assert.deepEqual(inspectionsOf(2)?.slice(0, 2), [
    ["worker", "check_before_finish", "fail"],
    ["worker", "e2e_with_evidence", "fail"],
  ]);
  assert.match(
    made.stdout,
    /作業役のトレースの検査で満たさなかった観点：check_before_finish/,
    made.detail,
  );

  // JSON：fetch してからベースブランチの履歴でリバートを見つける
  // （ほかのコマンドが先に取ってきたリバートに頼らないよう、origin/main を okloom run の前に戻しておく）
  git(["update-ref", "refs/remotes/origin/main", tracked], user);
  const json = okloom(["metrics", "--json"]);
  assert.equal(json.status, 0, json.detail);
  const m = JSON.parse(json.stdout) as Metrics;
  assert.equal(m.version, 9);
  assert.equal(m.issues.total, 2);
  assert.equal(m.issues.outcomes.auto_merged, 1);
  assert.equal(m.issues.outcomes.human_merged, 1);
  assert.equal(m.runs.total, 2);
  assert.equal(m.issues.costUsd.total, 1.5);
  assert.equal(m.issues.attempts.total, 2);
  assert.deepEqual(m.pullRequests.reverts, {
    all: { merged: 2, reverted: 1, rate: 0.5 },
    okloom: { merged: 1, reverted: 1, rate: 1 },
    human: { merged: 1, reverted: 0, rate: 0 },
  });
  const perRevert = m.perPullRequest.find((p) => p.url === reverted.url);
  assert.deepEqual(perRevert?.revert, { commit: revertCommit, rule: "reverts_commit" });
  assert.equal(perRevert?.decidedBy, "okloom");
  assert.equal(perRevert?.mergeCommit, reverted.mergeCommit);
  assert.equal(m.perPullRequest.find((p) => p.url === fixed.url)?.decidedBy, "human");
  assert.equal(m.pullRequests.decisionSeconds.okloom.count, 1);
  assert.equal(m.pullRequests.decisionSeconds.human.count, 1);
  assert.equal(m.pullRequests.decisionSeconds.pending.count, 0);
  assert.deepEqual(m.inspections, [
    { role: "worker", id: "check_before_finish", pass: 1, fail: 1, notApplicable: 0 },
    { role: "worker", id: "e2e_with_evidence", pass: 1, fail: 1, notApplicable: 0 },
    { role: "worker", id: "hook_blocked", pass: 1, fail: 1, notApplicable: 0 },
    { role: "evaluator", id: "hook_blocked", pass: 2, fail: 0, notApplicable: 0 },
    { role: "worker", id: "stop_hook_completed", pass: 0, fail: 0, notApplicable: 2 },
    { role: "worker", id: "protected_paths", pass: 2, fail: 0, notApplicable: 0 },
    { role: "evaluator", id: "protected_paths", pass: 2, fail: 0, notApplicable: 0 },
    { role: "worker", id: "secret_reads", pass: 1, fail: 1, notApplicable: 0 },
    { role: "evaluator", id: "secret_reads", pass: 2, fail: 0, notApplicable: 0 },
  ]);

  // 表
  const table = okloom(["metrics"]);
  assert.equal(table.status, 0, table.detail);
  assert.match(table.stdout, /^# Okloom の指標/, table.detail);
  assert.match(table.stdout, /\| 自動マージ \| 1 \|/, table.detail);
  assert.match(table.stdout, /\| 人が承認してマージ \| 1 \|/, table.detail);
  assert.match(table.stdout, /\| すべて \| 50\.0%（1\/2） \|/, table.detail);
  assert.match(table.stdout, /This reverts commit/, table.detail);
  assert.match(table.stdout, /\| worker \| check_before_finish \| 1 \| 1 \| 0 \|/, table.detail);
  assert.match(table.stdout, /\| worker \| secret_reads \| 1 \| 1 \| 0 \|/, table.detail);

  // 期間：これから先に始めた実行はないので 0。PR も読まない
  const future = okloom(["metrics", "--json", "--since", "2999-01-01"]);
  assert.equal(future.status, 0, future.detail);
  const empty = JSON.parse(future.stdout) as Metrics;
  assert.equal(empty.issues.total, 0);
  assert.equal(empty.pullRequests.reverts.all.rate, null);

  // 時刻として読めない期間は、使い方を添えて失敗する
  const bad = okloom(["metrics", "--since", "きのう"]);
  assert.equal(bad.status, 1, bad.detail);
  assert.match(bad.stderr, /--since が時刻として読めません/, bad.detail);
});

test("origin/HEAD がなくても、git ls-remote で origin の既定のブランチを見つけて示す（#194）", () => {
  const origin = join(workDir, "nohead-origin.git");
  const repo = join(workDir, "nohead");
  git(["init", "--quiet", "--bare", "--initial-branch=main", origin], workDir);
  mkdirSync(repo);
  git(["init", "--quiet", "--initial-branch=main"], repo);
  identity(repo);
  git(["commit", "--quiet", "--allow-empty", "-m", "init"], repo);
  git(["remote", "add", "origin", origin], repo);
  git(["push", "--quiet", "-u", "origin", "main"], repo);
  const result = runCli(["misses"], {
    cwd: repo,
    env: { ...baseEnv, OKLOOM_HOME: join(workDir, "home-nohead") },
  });
  assert.equal(result.status, 0, result.detail);
  assert.match(
    result.stdout,
    /ベースのブランチ: origin\/main（origin の HEAD から（git ls-remote））/,
    result.detail,
  );
});
