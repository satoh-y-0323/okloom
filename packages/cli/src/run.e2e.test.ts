/**
 * ビルドした CLI（dist/okloom.js）で `okloom run` を起動し、Issue の取り込み → worktree → 作業役 →
 * 検証ゲート ①② → 評価役 ③ → やり直し → push と PR の作成（または人に回す）までを通す。
 * GitHub は偽の gh（状態は JSON ファイル）、claude は偽の claude に差し替え、リモートは一時ディレクトリの
 * bare リポジトリにする。本物の GitHub と claude には触れない。検証ゲートのコマンドは本当に動かす。
 * ここは基本の流れ（試行・やり直し・人に回す・ベースの見つけ方・作業役の失敗）を確かめる。
 * 共通の準備は testing/run-e2e-fixture.ts にある。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_MODES } from "./config.ts";
import { readRunRecords, runsDirOf } from "./records.ts";
import { runCli } from "./testing/cli-run.ts";
import {
  argOf,
  baseCommit,
  baseEnv,
  entry,
  evaluator,
  fakeClaude,
  fakeGh,
  git,
  home,
  issueOf,
  remote,
  remoteBranches,
  runDirOf,
  scenario,
  user,
  userStatusBefore,
  workDir,
  worker,
} from "./testing/run-e2e-fixture.ts";
import { parseVerificationTrailers } from "./verification.ts";

// 自動マージ（merge.ts）は merge.e2e.test.ts で確かめる。ここでは --no-merge で PR を作るところまでを見る
test("1 回目で合格：push して PR を作り、取り込み中の印を外す（--no-merge ならマージしない）", () => {
  assert.ok(existsSync(entry), `${entry} がありません。先に npm run build を実行してください`);
  const s = scenario(
    "first-pass",
    [
      {
        number: 1,
        title: "見出しが足りない",
        body: "### ゴール\n\nなにか\n",
        labels: ["okloom", "example:app"],
      },
      issueOf(2, "value を ok にする"),
      issueOf(3, "取り込み中", ["okloom", "example:app", "okloom:in-progress"]),
      issueOf(4, "別のプロジェクト", ["okloom"]),
      { ...issueOf(5, "閉じた"), state: "CLOSED" },
    ],
    [
      worker("ok", [
        "Issue #2",
        '"goal": "value を ok にする"',
        "- `node check.mjs`",
        "- `e2e.mjs`",
      ]),
      evaluator(true),
    ],
  );
  const result = s.run("--no-merge");
  assert.equal(result.status, 0, result.detail);
  assert.match(
    result.stdout,
    /Issue #1 は見出しが足りないので取り込まず、人に回しました（理由、完了条件）/,
    result.detail,
  );
  assert.match(result.stdout, /Issue #2「value を ok にする」を取り込みました/, result.detail);
  assert.match(result.stdout, /1 回目：検証ゲートと評価役に合格しました/, result.detail);

  // GitHub：#1 は人に回してコメント、#2 は取り込み中の印を外して PR、ほかは触らない
  assert.deepEqual(s.issue(1)?.labels, ["okloom", "example:app", "okloom:needs-human"]);
  assert.match(s.issue(1)?.comments?.[0] ?? "", /次の見出しがないか、中身が空です: 理由、完了条件/);
  assert.deepEqual(s.issue(2)?.labels, ["okloom", "example:app"]);
  assert.equal(s.issue(2)?.comments, undefined);
  for (const n of [3, 4, 5]) {
    assert.deepEqual(
      s.issue(n),
      s.initial.issues.find((i) => i.number === n),
    );
  }

  // 作業役には hook 用の環境変数を渡し、評価役には渡さない
  const [workerCall, evaluatorCall] = s.calls();
  assert.ok(workerCall && evaluatorCall);
  const runId = workerCall.env.OKLOOM_RUN_ID;
  assert.ok(runId);
  assert.match(runId, /^\d{8}T\d{6}Z-[0-9a-f]{6}$/);
  // npm のレジストリの差し替え（scripts/test-env.ts）はテストの環境から受け継いだもの
  const {
    OKLOOM_NPM_REGISTRY: _registry,
    OKLOOM_WORKER_DEADLINE: deadline,
    ...workerEnv
  } = workerCall.env;
  // Stop hook が自分で切り上げるための、作業役の締め切り（#410。値は run-command-timeout.e2e で確かめる）
  assert.match(deadline ?? "", /^\d{13}$/);
  assert.deepEqual(workerEnv, {
    OKLOOM_HOME: home,
    OKLOOM_GH: fakeGh,
    OKLOOM_CLAUDE: fakeClaude,
    OKLOOM_RUN_ID: runId,
    OKLOOM_BASE_COMMIT: baseCommit,
    OKLOOM_PROJECT_DIR: "app",
    // hook の記録の置き場所（#439。実行記録の中の hooks/）
    OKLOOM_HOOK_RECORDS: "hooks",
    // プログラムを PATH からだけ探す変数を Okloom が足した印。hook は、これを見て check に渡す環境から変数を除く
    ...(process.platform === "win32" ? { OKLOOM_SEARCH_PATH_ONLY: "1" } : {}),
  });
  assert.ok(
    workerCall.args.includes("--permission-mode") && workerCall.args.includes("acceptEdits"),
  );
  assert.doesNotMatch(workerCall.prompt, /## やり直し/);
  // 確定した stack.json に合うスタックパックの注意点を、出典つきで作業役に渡す（評価役には渡さない）
  assert.match(
    result.stdout,
    /スタックの注意点: app\/\.okloom\/stack\.json のスタックに当てはまる注意点を 3 件渡します/,
    result.detail,
  );
  assert.match(
    workerCall.prompt,
    /## スタックの注意点（スタックパック）[\s\S]*- \[typescript 7\.0\.2\] TypeScript 7 では[\s\S]*https:\/\/devblogs\.microsoft\.com\/typescript\/announcing-typescript-7-0\//,
  );
  assert.doesNotMatch(evaluatorCall.prompt, /## スタックの注意点/);
  // 障害でない Issue では、評価役の Issue のデータに報告の項目（incident）を入れない（M6 評価役への報告の項目）
  assert.doesNotMatch(evaluatorCall.prompt, /"incident"|障害の報告/);
  assert.equal(evaluatorCall.env.OKLOOM_RUN_ID, undefined);
  // 費用と時間の上限（既定 $5・60 分）：残りを起動の上限とプロンプトで渡す
  assert.equal(argOf(workerCall, "--max-budget-usd"), "5");
  assert.match(workerCall.prompt, /## 予算[\s\S]*上限 \$5\.00、これまでに使った額 \$0\.00/);
  assert.equal(argOf(evaluatorCall, "--max-budget-usd"), "4.5");
  // 設定で effort を固定していなければ、--effort を渡さない（claude の既定。M5 #165）
  assert.equal(workerCall.args.includes("--effort"), false);
  assert.equal(evaluatorCall.args.includes("--effort"), false);
  assert.match(evaluatorCall.prompt, /## 予算[\s\S]*これまでに使った額 \$0\.50、残り \$4\.50/);

  // 実行記録は git の共通ディレクトリの下（worktree の外、git の管理外）に 1 か所にまとまり、版 3 として読める
  const runDir = runDirOf(result.stdout);
  assert.equal(runDir, join(runsDirOf(user), runId));
  const read = readRunRecords(runsDirOf(user), [runId]);
  assert.deepEqual(read.skipped, []);
  const summary = read.runs[0]?.run;
  assert.ok(summary);
  assert.equal(summary.version, 3);
  assert.equal(summary.runId, runId);
  assert.equal(summary.status, "pr_created");
  assert.equal(summary.reason, null);
  assert.equal(summary.pullRequest, s.state().pullRequests?.[0]?.url);
  assert.ok(summary.finishedAt !== null && summary.durationMs !== null && summary.durationMs >= 0);
  assert.equal(summary.projectDir, "app");
  assert.deepEqual(summary.base, { branch: "main", commit: baseCommit });
  // 構成と effort（M5 #165・#167）。設定で固定しておらず、小さくリスクもなく、過去の実行もないので、どちらの役も
  // claude の既定で、並列してよい
  assert.deepEqual(
    { ...summary.strategy, reason: undefined, signals: undefined },
    {
      structure: "single",
      parallelAllowed: true,
      worker: { effort: null, source: "default" },
      evaluator: { effort: null, source: "default" },
      signals: undefined,
      reason: undefined,
    },
  );
  assert.deepEqual(summary.strategy?.signals?.history, {
    runs: 0,
    retriedRuns: 0,
    sameIssueExhausted: 0,
    averageCostUsd: null,
  });
  // 準備完了でなくても止めず、警告して記録する（M3 #95）
  assert.match(
    result.stderr,
    /okloom run: 警告: プロジェクト app は準備完了ではありません（止めずに進みます。/,
    result.detail,
  );
  assert.deepEqual(summary.readiness, {
    ready: false,
    report: null,
    unmet: ["check", "e2e", "evalSet"],
    reasons: [
      ".okloom/readiness.json が見つからない（okloom init --commands --run で作る）。チェックと E2E が通るかを確かめていない",
    ],
  });
  assert.equal(summary.issue.number, 2);
  assert.equal(summary.attempts.length, 1);
  const [attempt] = summary.attempts;
  assert.ok(attempt);
  assert.equal(attempt.outcome, "passed");
  assert.equal(attempt.worker.costUsd, 0.5);
  assert.equal(attempt.evaluator?.costUsd, 0.25);
  assert.deepEqual(summary.budget, { maxCostUsd: 5, maxDurationMs: 3_600_000, exceeded: null });
  assert.ok(attempt.worker.durationMs >= 0 && attempt.durationMs >= attempt.worker.durationMs);
  assert.ok(attempt.gate !== null && attempt.gate.durationMs > 0);
  assert.equal(summary.commits.length, 1);
  assert.ok(existsSync(join(runDir, "worker-1.json")));
  assert.ok(existsSync(join(runDir, "gate-1", "gate.json")));
  assert.ok(existsSync(join(runDir, "evaluator-1", "evaluation.json")));

  // worktree：Okloom のホームの下。ベースのコミット（fetch したリモートの先端）から作ったブランチに、作業役のコミットがある
  const worktree: string = summary.worktree;
  assert.ok(worktree.startsWith(join(home, "repos")), worktree);
  assert.equal(workerCall.cwd, join(worktree, "app"));
  assert.equal(summary.branch, `okloom/issue-2-${runId}`);
  const head = git(["rev-parse", "HEAD"], worktree);
  assert.equal(git(["rev-parse", "HEAD~1"], worktree), baseCommit);
  assert.ok(existsSync(join(worktree, "app", "later.txt")));

  // push：判定したコミットが、リモートのブランチの先端にある
  assert.match(remoteBranches(), new RegExp(`^${summary.branch} ${head}$`, "m"));

  // PR：ベースブランチ向けで、本文は PR テンプレートの見出しに沿い、証拠と判定と各回の結果を載せる
  const prs = s.state().pullRequests ?? [];
  assert.equal(prs.length, 1);
  const pr = prs[0];
  assert.ok(pr);
  assert.equal(summary.pullRequest, pr.url);
  assert.match(result.stdout, new RegExp(`PR を作りました: ${pr.url}`), result.detail);
  assert.equal(pr.base, "main");
  assert.equal(pr.head, summary.branch);
  assert.equal(pr.headCommit, head);
  assert.equal(pr.title, "value を ok にする (#2)");
  assert.match(pr.body, /^## 関連 Issue\n\nCloses #2\n/);
  assert.match(pr.body, /## 変えたこと[\s\S]*value を ok にしてコミットしました/);
  assert.match(pr.body, /## 何で検証したか（証拠）/);
  assert.match(pr.body, /- E2E：`node e2e\.mjs` を Okloom が動かして合格。証拠 1 件/);
  assert.match(pr.body, /### 検証ゲート：合格/);
  assert.match(pr.body, /\| `evidence\/result\.txt` \| other \|/);
  assert.match(pr.body, /### 評価役：合格/);
  assert.match(pr.body, /\| 1 \| src\/value\.txt が ok になっている \| 合格 \| value は ok \|/);
  assert.match(pr.body, /\| 1 \| 完了 `[0-9a-f]{7}` \| 合格 \| 合格 \| 合格 \|/);
  assert.match(pr.body, /## 追加した依存とその理由\n\nなし/);
  assert.equal(readFileSync(join(runDir, "pr-body.md"), "utf8"), pr.body);

  // 承認判定：規則に当たらないので自動マージしてよい。PR に印を付けず、判定を本文と実行記録に残す
  assert.match(result.stdout, /承認判定：自動マージしてよい/, result.detail);
  assert.match(pr.body, /### 承認判定\n\n判定：\*\*自動マージしてよい\*\*/);
  assert.match(pr.body, /差分の大きさ：1 ファイル、2 行/);
  assert.deepEqual(pr.labels, []);
  assert.deepEqual(summary.approval, {
    autoMerge: true,
    hits: [],
    changedFiles: 1,
    changedLines: 2,
  });

  // 検証の記録（M2 #59）：既定ではすべて enforce。合格した方法を、実行記録と PR の本文に残す
  assert.deepEqual(summary.modes, DEFAULT_MODES);
  assert.deepEqual(summary.verification, {
    methods: ["tests", "e2e", "evaluator"],
    observed: [],
  });
  assert.deepEqual(attempt.observed, []);
  assert.deepEqual(parseVerificationTrailers(pr.body), {
    runId,
    methods: ["tests", "e2e", "evaluator"],
    modes: DEFAULT_MODES,
    observed: [],
  });

  // --no-merge なので自動マージに進まない。ベースブランチは動かない
  assert.match(result.stdout, /--no-merge なので、自動マージしません/, result.detail);
  assert.equal(summary.merge, null);
  assert.equal(git(["rev-parse", "refs/heads/main"], remote), baseCommit);
  assert.equal(pr.state ?? "OPEN", "OPEN");

  // 利用者の作業ツリーは変わらない
  assert.equal(git(["status", "--porcelain"], user), userStatusBefore);
  assert.equal(readFileSync(join(user, "app", "src", "value.txt"), "utf8").trim(), "base");

  // もう一度動かしても、PR が開いている #2 は取り込み直さない（Issue はマージまで開いている）
  const again = s.run();
  assert.equal(again.status, 0, again.detail);
  assert.match(again.stdout, /取り込む Issue はありません/, again.detail);
  assert.equal(s.calls().length, 2);
  assert.equal(s.state().pullRequests?.length, 1);
});

test("2 回目で合格：①の落ちた理由を渡して同じ worktree で直させ、PR に各回の結果を載せる", () => {
  const s = scenario(
    "second-pass",
    [issueOf(7, "value を直す", ["okloom", "example:app", "security"])],
    [
      worker("broken"),
      worker("ok", ["## やり直し（2 回目）", "command_failed", "check: value is broken"]),
      evaluator(true),
    ],
  );
  const result = s.run();
  assert.equal(result.status, 0, result.detail);
  assert.match(
    result.stdout,
    /1 回目：検証ゲートの「①型・lint・テスト」で不合格（command_failed）/,
    result.detail,
  );
  assert.match(result.stdout, /2 回目：検証ゲートと評価役に合格しました/, result.detail);

  const calls = s.calls();
  assert.equal(calls.length, 3);
  const [first, second] = calls;
  assert.ok(first && second);
  // 同じ実行・同じ worktree で、新しく起動する（--resume しない）
  assert.equal(second.cwd, first.cwd);
  assert.equal(second.env.OKLOOM_RUN_ID, first.env.OKLOOM_RUN_ID);
  assert.equal(second.args.includes("--resume"), false);

  const runDir = runDirOf(result.stdout);
  const summary = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));
  assert.deepEqual(
    summary.attempts.map((a: { outcome: string }) => a.outcome),
    ["gate_failed", "passed"],
  );
  assert.equal(summary.commits.length, 2);
  assert.ok(existsSync(join(runDir, "gate-2", "gate.json")));
  assert.equal(existsSync(join(runDir, "evaluator-1")), false);

  const [pr] = s.state().pullRequests ?? [];
  assert.ok(pr);
  assert.match(pr.body, /^## 関連 Issue\n\nCloses #7\n/);
  assert.match(
    pr.body,
    /\| 1 \| 完了 `[0-9a-f]{7}` \| 不合格：①型・lint・テスト（command_failed） \| — \| 不合格（①②） \|/,
  );
  assert.match(pr.body, /\| 2 \| 完了 `[0-9a-f]{7}` \| 合格 \| 合格 \| 合格 \|/);
  assert.match(pr.body, /2 回目で合格/);
  assert.equal(pr.headCommit, git(["rev-parse", "HEAD"], summary.worktree));
  assert.deepEqual(s.issue(7)?.labels, ["okloom", "example:app", "security"]);

  // 承認判定：Issue のラベルの規則に当たるので人に回す。PR に印を付け、当たった規則を本文と実行記録に残す
  assert.match(result.stdout, /承認判定：人に回す（issue_label）/, result.detail);
  assert.deepEqual(pr.labels, ["okloom:needs-review"]);
  assert.match(pr.body, /判定：\*\*人に回す\*\*[\s\S]*- `issue_label`：[^\n]*\n {2}- `security`/);
  assert.equal(summary.approval.autoMerge, false);
  assert.deepEqual(
    summary.approval.hits.map((hit: { rule: string }) => hit.rule),
    ["issue_label"],
  );
  assert.ok(s.state().labels.some((label) => label.name === "okloom:needs-review"));
});

test("Issue に okloom:no-auto-merge が付いていれば、合格しても自動マージせず okloom:needs-review の PR にし、effort を上げて並列しない（#288）", () => {
  const s = scenario(
    "no-auto-merge",
    [
      issueOf(9, "value を ok にする（レビューしたい）", [
        "okloom",
        "example:app",
        "okloom:no-auto-merge",
      ]),
    ],
    [worker("ok", ["Issue #9"]), evaluator(true)],
  );
  // --no-merge を付けない。ラベルがなければ自動マージに進む変更でも、マージしない
  const result = s.run();
  assert.equal(result.status, 0, result.detail);
  assert.match(result.stdout, /承認判定：人に回す（no_auto_merge_label）/, result.detail);

  // 戦略セレクタ：リスクがあるとみなし、作業役と評価役の effort を high にして、並列しない
  const [workerCall, evaluatorCall] = s.calls();
  assert.ok(workerCall && evaluatorCall);
  assert.equal(argOf(workerCall, "--effort"), "high");
  assert.equal(argOf(evaluatorCall, "--effort"), "high");
  const summary = JSON.parse(readFileSync(join(runDirOf(result.stdout), "run.json"), "utf8"));
  assert.equal(summary.strategy.parallelAllowed, false);
  assert.deepEqual(summary.strategy.signals.riskLabels, ["okloom:no-auto-merge"]);
  assert.match(summary.strategy.reason, /リスクがある（ラベル okloom:no-auto-merge）/);

  // 承認判定：規則に関係なく人に回し、理由を PR と実行記録に残す。マージはしない
  assert.equal(summary.status, "pr_created");
  assert.equal(summary.approval.autoMerge, false);
  assert.deepEqual(
    summary.approval.hits.map((hit: { rule: string }) => hit.rule),
    ["no_auto_merge_label"],
  );
  assert.equal(summary.merge, null);
  const [pr] = s.state().pullRequests ?? [];
  assert.ok(pr);
  assert.deepEqual(pr.labels, ["okloom:needs-review"]);
  assert.notEqual(pr.state, "MERGED");
  assert.match(pr.body, /- `no_auto_merge_label`：Issue に okloom:no-auto-merge が付いているので/);
  // 人が付けたラベルは Okloom が外さない。Okloom が使うラベルとして作る
  assert.deepEqual(s.issue(9)?.labels, ["okloom", "example:app", "okloom:no-auto-merge"]);
  assert.ok(s.state().labels.some((label) => label.name === "okloom:no-auto-merge"));
});

test("3 回不合格：①・③・② の理由を順に渡し、上限で Issue にラベルとまとめのコメントを付けて止まる", () => {
  const s = scenario(
    "three-failures",
    [issueOf(8, "value を ok にする（失敗する）")],
    [
      worker("broken"),
      worker("ok", ["## やり直し（2 回目）", "check: value is broken"]),
      evaluator(false),
      worker("e2e-broken", [
        "## やり直し（3 回目）",
        "check: value is broken",
        "見た目が仕様と違う",
      ]),
    ],
  );
  const result = s.run();
  assert.equal(result.status, 1, result.detail);
  assert.match(result.stdout, /2 回目：評価役の判定で不合格（fail）/, result.detail);
  assert.match(
    result.stdout,
    /3 回目：検証ゲートの「②E2E」で不合格（command_failed）/,
    result.detail,
  );
  assert.match(result.stderr, /Issue #8 を人に回しました/, result.detail);
  assert.equal(s.calls().length, 4);

  const issue = s.issue(8);
  assert.deepEqual(issue?.labels, ["okloom", "example:app", "okloom:needs-human"]);
  assert.equal(issue?.comments?.length, 1);
  const comment = issue?.comments?.[0] ?? "";
  assert.match(comment, /作業役に 3 回直させましたが、検証に合格しませんでした（上限 3 回）/);
  assert.match(comment, /### 1 回目：不合格（①②）[\s\S]*check: value is broken/);
  assert.match(comment, /### 2 回目：不合格（③）[\s\S]*見た目が仕様と違う/);
  assert.match(comment, /### 3 回目：不合格（①②）[\s\S]*e2e: value is e2e-broken/);
  assert.match(comment, /push していません/);

  // push も PR もしない
  assert.equal(s.state().pullRequests, undefined);
  const runDir = runDirOf(result.stderr);
  const summary = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));
  assert.equal(summary.status, "needs_human");
  assert.deepEqual(
    summary.attempts.map((a: { outcome: string }) => a.outcome),
    ["gate_failed", "evaluator_failed", "gate_failed"],
  );
  assert.doesNotMatch(remoteBranches(), new RegExp(summary.branch));
  assert.equal(summary.pullRequest, null);
  // 合格していないので承認判定はしない
  assert.equal(summary.approval, null);
});

test("評価役が人が決めるべきと判定したら、やり直しに回さずに理由を添えて人に回す（M5 #188）", () => {
  const needsHuman = evaluator(false);
  const s = scenario(
    "evaluator-needs-human",
    [issueOf(9, "value を ok にする（条件が食い違う）")],
    [
      worker("ok"),
      {
        ...needsHuman,
        expect: {
          agent: "okloom:evaluator",
          promptIncludes: ["src/value.txt が ok になっている", 'kind "needs_human"'],
        },
        structuredOutput: {
          ...(needsHuman.structuredOutput as object),
          concerns: [
            {
              kind: "needs_human",
              detail: "完了条件 1 と 2 が食い違うので、どちらを取るかは人が決める",
              paths: ["app/src/value.txt"],
            },
          ],
        },
      },
    ],
  );
  const result = s.run();
  assert.equal(result.status, 1, result.detail);
  assert.match(
    result.stdout,
    /1 回目：評価役が、Issue のままでは決められないと判定しました/,
    result.detail,
  );
  // 作業役をもう一度起動しない
  assert.equal(s.calls().length, 2);

  const issue = s.issue(9);
  assert.deepEqual(issue?.labels, ["okloom", "example:app", "okloom:needs-human"]);
  const comment = issue?.comments?.[0] ?? "";
  assert.match(comment, /評価役が、この Issue のままでは決められないこと/);
  assert.match(
    comment,
    /### 1 回目：人に回す（③ が Issue のままでは決められないと判定）[\s\S]*人が決めること: 完了条件 1 と 2 が食い違うので、どちらを取るかは人が決める/,
  );
  assert.match(comment, /作業役にやり直させずに人に回しました/);
  assert.match(comment, /push していません/);
  assert.equal(s.state().pullRequests, undefined);

  const runDir = runDirOf(result.stderr);
  const summary = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));
  assert.equal(summary.status, "needs_human");
  assert.deepEqual(
    summary.attempts.map((a: { outcome: string }) => a.outcome),
    ["evaluator_needs_human"],
  );
  assert.equal(summary.attempts[0].evaluator.status, "needs_human");
  const evaluation = JSON.parse(
    readFileSync(join(runDir, "evaluator-1", "evaluation.json"), "utf8"),
  );
  assert.equal(evaluation.status, "needs_human");
  assert.equal(evaluation.passed, false);
});

test("取り込める Issue がなければ、作業役を起動せずに終わる", () => {
  const s = scenario(
    "nothing",
    [issueOf(9, "x", ["okloom", "example:app", "okloom:needs-human"])],
    [],
  );
  const result = s.run();
  assert.equal(result.status, 0, result.detail);
  assert.match(result.stdout, /取り込む Issue はありません/, result.detail);
  assert.equal(s.calls().length, 0);
});

test("refs/remotes/origin/HEAD がなくても、git ls-remote で origin の既定のブランチを見つけてベースにする（#212）", () => {
  // gh repo create --source . --push で作った直後のリポジトリには、手元の origin/HEAD がない
  git(["remote", "set-head", "origin", "--delete"], user);
  try {
    const s = scenario(
      "no-origin-head",
      [issueOf(30, "origin/HEAD なしで value を ok にする")],
      [worker("ok", ["Issue #30"]), evaluator(true)],
    );
    const result = s.run("--no-merge");
    assert.equal(result.status, 0, result.detail);
    assert.match(
      result.stdout,
      /ベースのブランチ: origin\/main（origin の HEAD から（git ls-remote））/,
      result.detail,
    );
    assert.match(result.stdout, /1 回目：検証ゲートと評価役に合格しました/, result.detail);
    const pr = s.state().pullRequests?.[0];
    assert.equal(pr?.base, "main");
    const read = readRunRecords(runsDirOf(user), [s.calls()[0]?.env.OKLOOM_RUN_ID ?? ""]);
    assert.deepEqual(read.runs[0]?.run.base, { branch: "main", commit: baseCommit });
  } finally {
    git(["remote", "set-head", "origin", "main"], user);
  }
});

test("origin の既定のブランチが見つからなければ、--base を求めて止まる（#212）", () => {
  // origin に届かず（git ls-remote が落ちる）、gh も起動できないリポジトリ
  const lone = join(workDir, "no-base");
  mkdirSync(lone, { recursive: true });
  git(["init", "--quiet", "--initial-branch=main"], lone);
  git(["remote", "add", "origin", join(workDir, "missing.git")], lone);
  const result = runCli(["run"], {
    cwd: lone,
    env: { ...baseEnv, OKLOOM_HOME: home, OKLOOM_GH: join(workDir, "missing-gh") },
  });
  assert.equal(result.status, 1, result.detail);
  assert.match(
    result.stderr,
    /origin の既定のブランチがわかりません: refs\/remotes\/origin\/HEAD がなく、git ls-remote でも置き場所（gh・glab）でもわかりませんでした[\s\S]*--base でベースのブランチを指定する/,
    result.detail,
  );
});

test("作業役が環境のせいで動けなければ Issue を戻し、claude が失敗を返せば人に回す", () => {
  const s = scenario(
    "worker-failures",
    [issueOf(6, "もう 1 つ")],
    [
      // 1 回目の実行：未ログイン（環境のせいなので、Issue は取り込む前に戻す）
      { apiError: "no_credential", result: "Not logged in · Please run /login", isError: true },
      // 2 回目の実行：claude が失敗を返す（直させずに人に回す）
      { subtype: "error_max_turns", errors: ["ターン数の上限"] },
    ],
  );
  const notLoggedIn = s.run();
  assert.equal(notLoggedIn.status, 1, notLoggedIn.detail);
  assert.match(notLoggedIn.stderr, /ログインしていない/, notLoggedIn.detail);
  assert.match(notLoggedIn.stderr, /Issue #6 を取り込む前に戻しました/, notLoggedIn.detail);
  assert.deepEqual(s.issue(6)?.labels, ["okloom", "example:app"]);
  assert.equal(s.issue(6)?.comments, undefined);
  const firstWorktree = /worktree: (.+)/.exec(notLoggedIn.stdout)?.[1]?.trim();
  assert.ok(firstWorktree);
  assert.equal(existsSync(firstWorktree), false);
  assert.doesNotMatch(git(["branch", "--list", "okloom/issue-6-*"], user), /okloom/);

  const failed = s.run();
  assert.equal(failed.status, 1, failed.detail);
  assert.match(failed.stderr, /Issue #6 を人に回しました/, failed.detail);
  assert.deepEqual(s.issue(6)?.labels, ["okloom", "example:app", "okloom:needs-human"]);
  const comment = s.issue(6)?.comments?.[0] ?? "";
  assert.match(comment, /作業役が 1 回目で終わりませんでした/);
  assert.match(comment, /error_max_turns/);
  assert.equal(s.calls().length, 2);
  assert.equal(s.state().pullRequests, undefined);

  // 戻した実行（returned）と人に回した実行（needs_human）の結末と理由が記録に残る
  // readRunRecords は開始時刻の順に返す（同じ秒の 2 回でも、実行 ID の順ではなく実行の順になる）
  const runs = readRunRecords(runsDirOf(user)).runs.filter((r) => r.run.issue.number === 6);
  assert.deepEqual(
    runs.map((r) => r.run.status),
    ["returned", "needs_human"],
  );
  assert.match(runs[0]?.run.reason ?? "", /not_logged_in/);
  assert.match(runs[1]?.run.reason ?? "", /作業役が 1 回目で終わりませんでした/);
  assert.equal(runs[1]?.run.attempts[0]?.outcome, "worker_failed");
});
