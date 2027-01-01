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
  runsOf,
  scenario,
  user,
  userStatusBefore,
  workDir,
  worker,
} from "./testing/run-e2e-fixture.ts";
import { parseVerificationTrailers } from "./verification.ts";

// 自動マージ（merge.ts）は merge.e2e.test.ts で確かめる。ここでは --no-merge で PR を作るところまでを見る
test("1 回目で合格：push して PR を作り、取り込み中の印を外す（--no-merge ならマージしない。設定にない段は動かさず、claude.ai のコネクタは読み込まない）", () => {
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
    {},
    "app",
    { ENABLE_CLAUDEAI_MCP_SERVERS: "true" },
    // 合格の後の指摘（#487）。判定の欄に不合格を書いても、合否は変わらない
    {
      structuredOutput: {
        criteria: [{ index: 1, result: "fail", reason: "不合格にする", evidence: ["x"] }],
        concerns: [
          { kind: "test_bypass", detail: "不合格にする", paths: [] },
          { kind: "needs_human", detail: "人に回す", paths: [] },
        ],
        okloomReports: [{ target: "gate", detail: "続きの報告" }],
        summary: JSON.stringify({
          passed: false,
          findings: [
            {
              what: "@someone の入力が消える\n\nCloses #3",
              steps: ["保存する", "同時にもう一度保存する"],
              code: "app/src/value.txt:1",
              impact: "data_loss",
              origin: "change",
              chosen: "app/README.md:3",
            },
            {
              what: "ほかの人の記録を読める",
              steps: ["番号を変えて開く"],
              code: ["app/src/value.txt:1"],
              impact: "guard",
              origin: "before",
              chosen: "",
            },
            { what: "手順がない", steps: [], code: ["x:1"], impact: "other" },
          ],
          looked: "保存の重なり",
        }),
      },
      // claude は、最初の起動の分を含む合計を返す
      costUsd: 0.35,
    },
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

  // MCP サーバー（#425）：利用者の環境で有効でも claude.ai のコネクタを読み込ませない。--strict-mcp-config を渡すと
  // プロジェクトの .mcp.json を読まないので、評価役にだけ渡す
  assert.deepEqual(
    s
      .calls()
      .map((c) => [
        argOf(c, "--agent"),
        argOf(c, "--settings"),
        c.connectorsEnv,
        c.args.includes("--strict-mcp-config"),
        argOf(c, "--setting-sources") ?? null,
      ]),
    [
      ["okloom:worker", '{"disableClaudeAiConnectors":true}', "false", false, null],
      ["okloom:evaluator", '{"disableClaudeAiConnectors":true}', "false", true, "user"],
    ],
    result.detail,
  );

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

  // 合格の後の指摘（#487）：同じ会話の続きを、評価役と同じ守り・同じ応答の形で 1 回だけ起動する
  const [asked, ...moreAsked] = s.resumes();
  assert.ok(asked, result.detail);
  assert.equal(moreAsked.length, 0, result.detail);
  const sessionId = JSON.parse(
    readFileSync(join(runDirOf(result.stdout), "evaluator-1", "evaluation.json"), "utf8"),
  ).sessionId;
  const at = asked.args.indexOf("--resume");
  assert.deepEqual(asked.args.slice(at, at + 3), ["--resume", sessionId, "--fork-session"]);
  const sameArgs = (args: readonly string[]) =>
    args.filter((_, i) => args[i - 1] !== "--max-budget-usd");
  assert.deepEqual(
    sameArgs(asked.args.toSpliced(at, 3)),
    sameArgs(evaluatorCall.args),
    "続きの引数が、評価役の起動と違う",
  );
  assert.equal(argOf(asked, "--max-budget-usd"), "4.25");
  assert.deepEqual([asked.env, asked.cwd], [evaluatorCall.env, evaluatorCall.cwd]);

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
  const { reviewFindings } = summary;
  assert.ok(reviewFindings);
  assert.deepEqual(
    reviewFindings.findings.map((f) => [f.impact, f.origin, f.chosen]),
    [
      ["guard", "before", null],
      ["data_loss", "change", "app/README.md:3"],
    ],
    result.detail,
  );
  assert.equal(reviewFindings.dropped, 1);
  assert.ok(Math.abs((reviewFindings.costUsd ?? 0) - 0.1) < 1e-9, "続きの分だけの費用ではない");
  assert.deepEqual(attempt.reports, [], "続きの報告を読んだ");
  assert.deepEqual(
    attempt.traces.map((t) => t.file),
    ["worker-1.trace.jsonl", "evaluator-1/trace.jsonl", "findings-1/trace.jsonl"],
  );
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
  // 合格の後の指摘：守りのものは PR に件数だけ、中身は端末と手元の記録に出す。文の中の書き方は働かせない
  const section = /### 合格の後の指摘[\s\S]*?\n### /.exec(pr.body)?.[0] ?? "";
  assert.match(section, /1\. \*\*保存したデータや入れた内容が失われる・壊れる\*\*/, result.detail);
  assert.match(section, /起こし方：保存する → 同時にもう一度保存する/);
  assert.match(section, /選んだ動きだと書いています：`app\/README\.md:3`/);
  assert.match(section, /秘密の守りが破れるという指摘が 1 件あります/);
  assert.match(section, /読めなかった指摘が 1 件/);
  assert.doesNotMatch(section, /@someone|Closes #3/);
  assert.doesNotMatch(pr.body, /ほかの人の記録を読める|番号を変えて開く/);
  assert.match(result.stdout, /秘密の守りが破れる: ほかの人の記録を読める/, result.detail);
  assert.match(pr.body, /claude が返した値の合計）: \$0\.85/);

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

  // 設定に staging（#311）と perf（#306）がなければ、その段は動かさず、記録も表示もしない
  assert.equal(summary.staging ?? null, null, "run.json に staging がある");
  assert.equal(attempt.staging, undefined, "試行の記録に staging がある");
  assert.equal(summary.perf ?? null, null, "run.json に perf がある");
  assert.equal(attempt.perf ?? null, null, "試行の記録に perf がある");
  assert.doesNotMatch(result.stdout, /ステージング|性能/, result.detail);
  assert.doesNotMatch(pr.body, /ステージング|性能/);

  // --no-merge なので自動マージに進まない。ベースブランチは動かない
  assert.match(result.stdout, /--no-merge なので、自動マージしません/, result.detail);
  assert.equal(summary.merge, null);
  assert.equal(git(["rev-parse", "refs/heads/main"], remote), baseCommit);
  assert.equal(pr.state ?? "OPEN", "OPEN");

  // 利用者の作業ツリーは変わらない
  assert.equal(git(["status", "--porcelain"], user), userStatusBefore);
  assert.equal(readFileSync(join(user, "app", "src", "value.txt"), "utf8").trim(), "base");

  // 監査ログ：続きの起動が読んだものは載せるが、指摘の中身は載せない
  const audit = readFileSync(join(runsDirOf(user), "..", "audit", "audit.jsonl"), "utf8");
  assert.match(audit, /"followUp":/);
  assert.doesNotMatch(audit, /ほかの人の記録を読める|入力が消える/);

  // もう一度動かしても、PR が開いている #2 は取り込み直さない（Issue はマージまで開いている）
  const again = s.run();
  assert.equal(again.status, 0, again.detail);
  assert.match(again.stdout, /取り込む Issue はありません/, again.detail);
  assert.equal(s.calls().length, 2);
  assert.equal(s.state().pullRequests?.length, 1);
});

/** 評価役の中で動かす。合格の後の指摘の出力先に、先にファイルを置く */
const BLOCK_FINDINGS = `const { mkdirSync, writeFileSync } = require("node:fs");
const git = require("node:child_process").execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" }).trim();
const dir = git + "/okloom/runs/" + process.env.OKLOOM_EVALUATOR_RUN_ID + "/findings-2";
mkdirSync(dir);
writeFileSync(dir + "/x", "");`;

test("2 回目で合格：①の落ちた理由を渡して同じ worktree で直させ、PR に各回の結果を載せる。okloom:no-auto-merge などのラベルがあれば、effort を上げて並列せず、自動マージせずに人に回す（#288）。差分に見えない文字を足せば、場所と番号を載せて人に回す（#481）", () => {
  const labels = ["okloom", "example:app", "security", "okloom:no-auto-merge"];
  const retried = worker("ok", [
    "## やり直し（2 回目）",
    "command_failed",
    "check: value is broken",
  ]);
  const s = scenario(
    "second-pass",
    [issueOf(7, "value を直す", labels)],
    [
      worker("broken"),
      {
        ...retried,
        writeFiles: {
          ...retried.writeFiles,
          "src/note.txt": "1 行目\nあ\ufe01\u{e0101}\n",
        },
        commands: [
          // UTF-8 として正しくない中身（PNG の先頭）。writeFiles では文字しか書けない
          [
            process.execPath,
            "-e",
            'require("node:fs").writeFileSync("src/data.bin", Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"))',
          ],
          ...(retried.commands ?? []),
        ],
        result: "あ\ufe01\u{e0101} を足しました",
      },
      // 合格の後の指摘の出力先を、使えない状態にする（#487）
      { ...evaluator(true), commands: [[process.execPath, "-e", BLOCK_FINDINGS]] },
    ],
  );
  // --no-merge を付けない。ラベルがなければ自動マージに進む変更でも、マージしない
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
  assert.equal(summary.status, "pr_created");
  assert.deepEqual(
    summary.attempts.map((a: { outcome: string }) => a.outcome),
    ["gate_failed", "passed"],
  );
  // 戦略セレクタ：リスクがあるとみなし、作業役と評価役の effort を high にして、並列しない
  assert.deepEqual(
    calls.map((call) => argOf(call, "--effort")),
    ["high", "high", "high"],
    result.detail,
  );
  assert.equal(summary.strategy.parallelAllowed, false);
  assert.deepEqual(summary.strategy.signals.riskLabels, ["security", "okloom:no-auto-merge"]);
  assert.match(summary.strategy.reason, /リスクがある（ラベル security, okloom:no-auto-merge）/);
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
  // 合格の後の指摘を聞く準備が失敗しても、合格のまま PR まで進み、理由は手元にだけ残す（#487）
  assert.equal(s.resumes().length, 0, result.detail);
  assert.equal(summary.reviewFindings.status, "unavailable");
  assert.equal(summary.reviewFindings.kind, "exception");
  assert.match(summary.reviewFindings.reason, /findings-2/);
  assert.match(pr.body, /聞けませんでした（聞く準備か記録で失敗しました）/);
  assert.doesNotMatch(pr.body, /findings-2/);
  assert.equal(pr.headCommit, git(["rev-parse", "HEAD"], summary.worktree));
  // 人が付けたラベルは Okloom が外さない
  assert.deepEqual(s.issue(7)?.labels, labels);

  // 承認判定：Issue のラベルの規則と okloom:no-auto-merge に当たるので人に回す。PR に印を付け、当たった規則を
  // 本文と実行記録に残す。マージはしない
  assert.match(
    result.stdout,
    /承認判定：人に回す（hidden_characters、no_auto_merge_label、issue_label）/,
    result.detail,
  );
  assert.deepEqual(pr.labels, ["okloom:needs-review"]);
  assert.notEqual(pr.state, "MERGED");
  assert.equal(summary.merge, null);
  assert.match(pr.body, /判定：\*\*人に回す\*\*[\s\S]*- `issue_label`：[^\n]*\n {2}- `security`/);
  assert.match(pr.body, /- `no_auto_merge_label`：Issue に okloom:no-auto-merge が付いているので/);
  assert.equal(summary.approval.autoMerge, false);
  assert.deepEqual(
    summary.approval.hits.map((hit: { rule: string }) => hit.rule),
    ["hidden_characters", "no_auto_merge_label", "issue_label"],
  );
  // 見えない文字：場所と番号と数を PR と実行記録に残し、文字そのものは出さない
  assert.match(
    pr.body,
    /- `hidden_characters`：[^\n]*エスケープ[^\n]*\n {2}- `app\/src\/note\.txt の 2 行目：異体字セレクター（U\+FE01・U\+E0101）が 2 個`/,
    result.detail,
  );
  assert.match(
    pr.body,
    /あ\[U\+FE01・U\+E0101 など、見えない文字 2 個\] を足しました/,
    result.detail,
  );
  assert.match(
    pr.body,
    /確かめられなかったファイル：1 件。`app\/src\/data\.bin`（バイナリ）/,
    result.detail,
  );
  assert.doesNotMatch(pr.body, /[\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/u, result.detail);
  assert.deepEqual(
    summary.hiddenCharacters,
    {
      findings: [
        {
          path: "app/src/note.txt",
          line: 2,
          kinds: ["異体字セレクター"],
          codes: ["U+FE01", "U+E0101"],
          count: 2,
        },
      ],
      messages: [],
      more: false,
      skipped: [{ path: "app/src/data.bin", reason: "binary" }],
    },
    result.detail,
  );
  // Okloom が使うラベルとして作る
  for (const name of ["okloom:needs-review", "okloom:no-auto-merge"]) {
    assert.ok(
      s.state().labels.some((label) => label.name === name),
      name,
    );
  }
});

test("合格の後の指摘を聞く間にコミットが足されたら、PR を作らずに人に回す（#487）", () => {
  const s = scenario(
    "findings-commit",
    [issueOf(487, "value を ok にする")],
    [worker("ok"), evaluator(true)],
    {},
    "app",
    {},
    { commands: [["git", "commit", "--quiet", "--allow-empty", "-m", "後から足す"]] },
  );
  const result = s.run("--no-merge");
  assert.equal(result.status, 1, result.detail);
  assert.deepEqual(s.state().pullRequests ?? [], [], result.detail);
  assert.deepEqual(s.issue(487)?.labels, ["okloom", "example:app", "okloom:needs-human"]);
  assert.match(s.issue(487)?.comments?.at(-1) ?? "", /元に戻せなかったので、PR を作りませんでした/);
});

test("3 回不合格：①・③・② の理由を順に渡し、上限で Issue にラベルとまとめのコメントを付けて止まる", () => {
  const s = scenario(
    "three-failures",
    [issueOf(8, "value を ok にする（失敗する）")],
    [
      worker("broken"),
      worker("ok", ["## やり直し（2 回目）", "check: value is broken"]),
      evaluator(false),
      {
        ...worker("e2e-broken", [
          "## やり直し（3 回目）",
          "check: value is broken",
          "見た目が仕様と違う",
        ]),
        // 評価役の判定への異議を報告しても、コミットを増やしていれば、いつもどおり検証する（#479）
        structuredOutput: {
          summary: "一部を直した",
          okloomReports: [{ target: "evaluator", detail: "見た目は前提のとおり" }],
        },
      },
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

test("評価役の不合格の後、作業役が何も変えずに判定が Issue と食い違うと報告したら、評価役をもう一度動かさずに人に回す（#479）", () => {
  const issue = issueOf(479, "value を ok にする（前提に例外がある）");
  const s = scenario(
    "evaluator-disputed",
    [
      {
        ...issue,
        body: `${issue.body.replace("_No response_", "- docs/look.md")}\n\n### この Issue の中で決めること\n\n- 色\n\n### 前提\n\n- 見た目は変えない`,
      },
    ],
    [
      worker("ok"),
      {
        ...evaluator(false),
        // 作業役と同じ欄が、評価役にも届く
        expect: {
          agent: "okloom:evaluator",
          promptIncludes: [
            '"decide": "- 色"',
            '"prerequisites": "- 見た目は変えない"',
            '"references": "- docs/look.md"',
          ],
        },
      },
      {
        expect: {
          agent: "okloom:worker",
          promptIncludes: ["見た目が仕様と違う", 'okloomReports に target "evaluator"'],
        },
        structuredOutput: {
          summary: "変えなかった",
          okloomReports: [
            {
              target: "evaluator",
              detail: `前提の「見た目は変えない」と食い違う（${join(user, "app", "look.md")}）`,
            },
          ],
        },
        result: "変えなかった",
        costUsd: 0.5,
      },
    ],
  );
  const result = s.run();
  assert.equal(result.status, 1, result.detail);
  assert.match(
    result.stdout,
    /2 回目：作業役が、評価役の判定は Issue と食い違うと報告し/,
    result.detail,
  );
  // 評価役も作業役も、もう一度は起動しない
  assert.equal(s.calls().length, 3, result.detail);

  const after = s.issue(479);
  assert.deepEqual(after?.labels, ["okloom", "example:app", "okloom:needs-human"], result.detail);
  const comment = after?.comments?.[0] ?? "";
  assert.match(comment, /### 1 回目：不合格（③）[\s\S]*見た目が仕様と違う/);
  assert.match(
    comment,
    /### 2 回目：人に回す（作業役が[\s\S]*前提の「見た目は変えない」と食い違う/,
  );
  assert.match(comment, /push していません/);
  // 作業役の文も、外に出す文の入り口を通る（手元のパスが残らない）
  assert.equal(comment.includes(user), false, comment);
  assert.match(comment, /look\.md/);
  // 作業役の報告だけでは合格にならない
  assert.equal(s.state().pullRequests, undefined);
  const summary = JSON.parse(readFileSync(join(runDirOf(result.stderr), "run.json"), "utf8"));
  assert.equal(summary.status, "needs_human");
  assert.deepEqual(
    summary.attempts.map((a: { outcome: string }) => a.outcome),
    ["evaluator_failed", "evaluator_disputed"],
  );
});

test("評価役の判定への異議を報告しても、コミットしていない変更が残っていれば、検証ゲートで直させ、片付けて同じコミットのまま報告したら人に回す（#479）", () => {
  const dispute = {
    summary: "見た目は変えていない",
    okloomReports: [{ target: "evaluator", detail: "見た目は前提のとおり" }],
  };
  const s = scenario(
    "evaluator-disputed-uncommitted",
    [issueOf(480, "value を ok にする（途中で終える）")],
    [
      worker("ok"),
      evaluator(false),
      {
        ...worker("half", ["見た目が仕様と違う"]),
        commands: [],
        structuredOutput: dispute,
      },
      // 間に ①② の不合格が挟まっても、評価役が不合格にしたコミットのままなら異議
      {
        ...worker("ok", ["コミットされていない変更", "1 回目の検証で評価役が不合格にしたもの"]),
        commands: [],
        structuredOutput: dispute,
      },
    ],
  );
  const result = s.run();
  assert.equal(result.status, 1, result.detail);
  const summary = JSON.parse(readFileSync(join(runDirOf(result.stderr), "run.json"), "utf8"));
  assert.deepEqual(
    summary.attempts.map((a: { outcome: string }) => a.outcome),
    ["evaluator_failed", "gate_failed", "evaluator_disputed"],
    result.detail,
  );
  // 評価役は 1 回しか動かさない
  assert.equal(s.calls().length, 4, result.detail);
  assert.match(
    s.issue(480)?.comments?.[0] ?? "",
    /評価役の理由は上の「1 回目」に、作業役の報告は「3 回目」/,
    result.detail,
  );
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

test("作業役が環境のせいで動けなければ、Issue を取り込む前に戻す。refs/remotes/origin/HEAD がなくても、git ls-remote で origin の既定のブランチを見つけてベースにする（#212）", () => {
  // gh repo create --source . --push で作った直後のリポジトリには、手元の origin/HEAD がない
  git(["remote", "set-head", "origin", "--delete"], user);
  try {
    const s = scenario(
      "worker-not-logged-in",
      [issueOf(6, "もう 1 つ")],
      // 未ログイン（環境のせいなので、Issue は取り込む前に戻す）。claude が失敗を返して人に回す場面は run-trust.e2e の retry
      [{ apiError: "no_credential", result: "Not logged in · Please run /login", isError: true }],
    );
    const result = s.run();
    assert.equal(result.status, 1, result.detail);
    assert.match(
      result.stdout,
      /ベースのブランチ: origin\/main（origin の HEAD から（git ls-remote））/,
      result.detail,
    );
    assert.match(result.stderr, /ログインしていない/, result.detail);
    assert.match(result.stderr, /Issue #6 を取り込む前に戻しました/, result.detail);
    assert.deepEqual(s.issue(6)?.labels, ["okloom", "example:app"]);
    assert.equal(s.issue(6)?.comments, undefined);
    const worktree = /worktree: (.+)/.exec(result.stdout)?.[1]?.trim();
    assert.ok(worktree, result.detail);
    assert.equal(existsSync(worktree), false, "worktree が残っている");
    assert.doesNotMatch(git(["branch", "--list", "okloom/issue-6-*"], user), /okloom/);
    assert.equal(s.calls().length, 1);
    assert.equal(s.state().pullRequests, undefined);

    // 戻した実行（returned）の結末・理由・ベースが記録に残る
    const runs = runsOf(6).map((r) => r.run);
    assert.deepEqual(
      runs.map((r) => [r.status, r.base]),
      [["returned", { branch: "main", commit: baseCommit }]],
      result.detail,
    );
    assert.match(runs[0]?.reason ?? "", /not_logged_in/);
  } finally {
    git(["remote", "set-head", "origin", "main"], user);
  }
});
