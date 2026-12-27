/**
 * お試しモード（`okloom run --local`。docs/decisions.md「M7 #230」）の E2E。GitHub のリモートも gh もない手元の
 * リポジトリで、`.okloom/inbox/` の Markdown を Issue として取り込み、偽の claude の作業役 → 検証ゲート ①② → 評価役 ③
 * を通して、合格したら手元のブランチと報告のファイル（`.okloom/outbox/<番号>.md`）を残し、不合格なら報告のファイルに
 * 人に回すコメントを書くことを確かめる。最後に、お試しの実行記録で `okloom metrics` が手元の PR を数えることを
 * 確かめる（M7 #265）。gh は存在しないパスに向け、呼ばれれば失敗するようにしておく
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { TeamDashboard } from "./dashboard.ts";
import { LABEL_NEEDS_HUMAN } from "./forge.ts";
import type { Metrics } from "./metrics.ts";
import { noticedCommand } from "./noticed-command.ts";
import { readRunRecords, runsDirOf } from "./records.ts";
import { STOP_EXIT_CODE } from "./stop.ts";
import { type CliRun, cliEntry, fakeLogs, runCli } from "./testing/cli-run.ts";
import type { FakeRun } from "./testing/fake-claude.ts";

const baseEnv = (() => {
  const { NODE_TEST_CONTEXT: _, ...rest } = process.env;
  return rest;
})();
const fakeClaude = fileURLToPath(new URL("./testing/fake-claude.ts", import.meta.url));
// 子プロセスの cwd は実体のパスで返るので、実体のパスにしておく（macOS の /var → /private/var、Windows の短い名前）
const workDir = realpathSync.native(mkdtempSync(join(tmpdir(), "okloom-local-e2e-")));
after(() => rmSync(workDir, { recursive: true, force: true }));

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

const CHECK = `import { readFileSync } from "node:fs";
const value = readFileSync("src/value.txt", "utf8").trim();
if (value === "broken") {
  console.error("check: value is broken");
  process.exit(1);
}
console.log("check: " + value);
`;
const E2E = `import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
const value = readFileSync("src/value.txt", "utf8").trim();
mkdirSync("evidence", { recursive: true });
writeFileSync("evidence/result.txt", "value=" + value + "\\n");
`;
const config = {
  version: 1,
  check: { commands: ["node check.mjs"] },
  e2e: { commands: ["node e2e.mjs"], evidence: ["evidence/"] },
  protectedPaths: ["check.mjs", "e2e.mjs"],
  issueLabels: ["okloom"],
  maxFailures: 1,
  approval: { maxChangedFiles: 5, maxChangedLines: 50 },
};

// GitHub のリモートのない、手元だけのリポジトリ
const repo = join(workDir, "trial");
mkdirSync(repo, { recursive: true });
git(["init", "--quiet", "--initial-branch=main"], repo);
git(["config", "user.name", "okloom-test"], repo);
git(["config", "user.email", "okloom-test@example.invalid"], repo);
git(["config", "commit.gpgsign", "false"], repo);
write(repo, {
  "app/.okloom/config.json": `${JSON.stringify(config, null, 2)}\n`,
  "app/.gitignore": "evidence/\n.okloom/inbox/\n.okloom/outbox/\n",
  "app/check.mjs": CHECK,
  "app/e2e.mjs": E2E,
  "app/src/value.txt": "base\n",
});
git(["add", "-A"], repo);
git(["commit", "--quiet", "-m", "init"], repo);
const baseCommit = git(["rev-parse", "HEAD"], repo);
const inbox = join(repo, "app", ".okloom", "inbox");
const outbox = join(repo, "app", ".okloom", "outbox");
const home = join(workDir, "home");

const issueText = (title: string, goal: string): string =>
  `# ${title}\n\n## ゴール\n\n${goal}\n\n## 理由\n\n使う人がいるため\n\n## 完了条件\n\n- src/value.txt が ok になっている\n`;

function worker(value: string, promptIncludes: readonly string[]): FakeRun {
  return {
    expect: { agent: "okloom:worker", allowedTools: "Bash,WebFetch,WebSearch", promptIncludes },
    writeFiles: { "src/value.txt": `${value}\n` },
    commands: [
      ["git", "add", "-A"],
      ["git", "commit", "--quiet", "-m", `value を ${value} にする`],
    ],
    result: `value を ${value} にしてコミットしました`,
    costUsd: 0.5,
  };
}

const evaluator: FakeRun = {
  expect: { agent: "okloom:evaluator", promptIncludes: ["src/value.txt が ok になっている"] },
  structuredOutput: {
    criteria: [
      { index: 1, result: "pass", reason: "value は ok", evidence: ["app/src/value.txt"] },
    ],
    concerns: [],
    summary: "完了条件を満たしている",
  },
  result: "判定しました",
  costUsd: 0.25,
};

// 評価役が気付いたこと（#474）。本物と同じく、判定の JSON を最後の応答の文とツールの呼び出しにも入れて返す
const NOTICED_MARK = "目印-noticed";
const SECRET = `AKIA${"A2B3".repeat(4)}`;
const noticing: FakeRun = (() => {
  const structuredOutput = {
    ...(evaluator.structuredOutput as object),
    noticed: [
      {
        kind: "vulnerability",
        file: "app/src/value.txt",
        line: 1,
        when: `${NOTICED_MARK} 条件 ${SECRET}`,
        happens: `${NOTICED_MARK} 結果\u001b[31m`,
        checked: "read",
      },
      {
        kind: "uncovered_bug",
        file: "app/src/value.txt",
        when: `${NOTICED_MARK} 空の値`,
        happens: `${NOTICED_MARK} 落ちる`,
        checked: "ran",
      },
      { kind: `${NOTICED_MARK} 崩れた種類` },
    ],
  };
  return {
    ...evaluator,
    structuredOutput,
    result: JSON.stringify(structuredOutput),
    models: ["model-a"],
    trace: [{ tool: "StructuredOutput", input: structuredOutput }],
  };
})();

/** root の下の、text を含むファイル */
const filesWith = (root: string, text: string): string[] =>
  readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => readFileSync(path, "utf8").includes(text));

let scripts = 0;
/** 偽の claude の台本で `okloom run --local`（か retry など）を動かす。gh は呼べない場所に向ける */
function local(runs: FakeRun[], ...args: string[]): CliRun & { readonly script: string } {
  return localWith({}, runs, ...args);
}
function localWith(
  extraEnv: Record<string, string>,
  runs: FakeRun[],
  ...args: string[]
): CliRun & { readonly script: string } {
  scripts += 1;
  const script = join(workDir, `claude-script-${scripts}.json`);
  writeFileSync(script, JSON.stringify({ runs }));
  const result = runCli(args, {
    cwd: join(repo, "app"),
    logs: fakeLogs({ script }),
    env: {
      ...baseEnv,
      OKLOOM_HOME: home,
      OKLOOM_GH: join(workDir, "no-gh-here"),
      OKLOOM_CLAUDE: fakeClaude,
      OKLOOM_FAKE_CLAUDE_SCRIPT: script,
      ...extraEnv,
    },
  });
  return Object.assign(result, { script });
}

const callsOf = (script: string): number =>
  existsSync(`${script}.calls.jsonl`)
    ? readFileSync(`${script}.calls.jsonl`, "utf8").split("\n").filter(Boolean).length
    : 0;
const runsOf = (issue: number) =>
  readRunRecords(runsDirOf(repo)).runs.filter((r) => r.run.issue.number === issue);
const okloomBranches = (): string[] =>
  git(["for-each-ref", "--format=%(refname:short)", "refs/heads/okloom/"], repo)
    .split("\n")
    .filter(Boolean);

test("お試しモード：inbox の Issue を取り込み、合格したら手元のブランチと報告のファイルを残す", () => {
  assert.ok(
    existsSync(cliEntry),
    `${cliEntry} がありません。先に npm run build を実行してください`,
  );
  write(inbox, {
    "1-value-ok.md": issueText("value を ok にする", "value を ok にする"),
    "memo.md": "番号のないファイルは取り込まない\n",
  });
  const result = local(
    [worker("ok", ["Issue #1", '"goal": "value を ok にする"']), noticing],
    "run",
    "--local",
  );
  assert.equal(result.status, 0, result.detail);
  assert.match(result.stdout, /ベースのブランチ: main（手元のいまのブランチ）/, result.detail);
  assert.match(result.stdout, /お試しモード: Issue は .+ から読み/, result.detail);
  assert.match(
    result.stderr,
    /memo\.md はファイル名が番号で始まらないので取り込みません/,
    result.detail,
  );
  assert.match(result.stdout, /Issue #1「value を ok にする」を取り込みました/, result.detail);
  assert.match(result.stdout, /お試しモードなので、自動マージしません/, result.detail);
  assert.match(result.stdout, /手元の PR を作りました（ブランチ okloom\/issue-1-/, result.detail);

  // 手元のブランチに合格したコミットが残り、利用者のブランチとリモートは変わらない
  const [branch] = okloomBranches();
  assert.ok(branch?.startsWith("okloom/issue-1-"), result.detail);
  assert.equal(git(["show", `${branch}:app/src/value.txt`], repo), "ok");
  assert.equal(git(["rev-parse", "main"], repo), baseCommit);
  assert.equal(git(["remote"], repo), "");

  // 実行記録と報告のファイル
  const [record] = runsOf(1);
  assert.equal(record?.run.status, "pr_created", result.detail);
  assert.equal(record?.run.merge, null);
  assert.match(record?.run.pullRequest ?? "", /^file:.+\/outbox\/1\.md#pr-1$/);
  const report = readFileSync(join(outbox, "1.md"), "utf8");
  assert.match(report, /^# Issue #1 の報告（Okloom のお試しモード）/);
  assert.match(report, new RegExp(`git merge ${branch}`));
  assert.match(report, /Okloom-Verified-By/, "PR の本文（検証の記録）を書く");

  // 評価役が気付いたこと（#474）：公開する文と端末には件数だけ。中身は noticed.json だけにあり、伏せる前の値はどこにもない
  const recordDir = record?.dir ?? "";
  assert.match(
    report,
    new RegExp(`脆弱性 1 件、完了条件にないバグ 1 件。.+okloom noticed ${record?.run.runId}`),
  );
  assert.match(
    result.stdout,
    /評価役が気付いたこと（合否には使わない）: 脆弱性 1 件/,
    result.detail,
  );
  assert.ok(!`${result.stdout}${result.stderr}`.includes(NOTICED_MARK), result.detail);
  const noticedFile = join(recordDir, "evaluator-1", "noticed.json");
  assert.deepEqual(
    [join(repo, ".git", "okloom"), outbox, home].flatMap((dir) => filesWith(dir, NOTICED_MARK)),
    [noticedFile],
  );
  assert.deepEqual(
    [join(repo, ".git", "okloom"), outbox, home].flatMap((dir) => filesWith(dir, SECRET)),
    [],
  );
  assert.deepEqual(record?.run.attempts[0]?.evaluator?.noticed, {
    file: "evaluator-1/noticed.json",
    status: "recorded",
    counts: { vulnerability: 1, uncovered_bug: 1 },
    skipped: 1,
    omitted: 0,
  });
  assert.deepEqual(JSON.parse(readFileSync(noticedFile, "utf8")).models, ["model-a"]);

  // 実行記録の置き場所は、動かした利用者だけが読める（Linux と macOS。#440）
  if (process.platform !== "win32") {
    assert.equal(statSync(join(repo, ".git", "okloom")).mode & 0o777, 0o700);
  }

  // ブランチが残っている間は取り込み直さない
  const again = local([], "run", "--local");
  assert.equal(again.status, 0, again.detail);
  assert.match(again.stdout, /取り込む Issue はありません/, again.detail);
  assert.equal(callsOf(again.script), 0);
});

test("お試しモード：不合格なら報告のファイルに人に回すコメントを書き、ファイルを書き換えると取り込み直す", () => {
  write(inbox, { "2-value.md": issueText("value を直す", "value を直す") });
  const failed = local([worker("broken", ["Issue #2"])], "run", "--local");
  assert.equal(failed.status, 1, failed.detail);
  assert.match(failed.stderr, /Issue #2 を人に回しました/, failed.detail);
  assert.equal(runsOf(2)[0]?.run.status, "needs_human", failed.detail);
  const report = readFileSync(join(outbox, "2.md"), "utf8");
  assert.match(report, /Okloom のコメント/);
  assert.match(report, new RegExp(LABEL_NEEDS_HUMAN));

  // 人に回した印が付いているので、書き換えなければ取り込まない
  const waiting = local([], "run", "--local");
  assert.match(waiting.stdout, /取り込む Issue はありません/, waiting.detail);
  assert.equal(callsOf(waiting.script), 0);

  // inbox のファイルを書き換えると印が外れ、取り込み直して合格する
  write(inbox, { "2-value.md": issueText("value を直す", "value を ok に直す") });
  const passed = local(
    [worker("ok", ['"goal": "value を ok に直す"']), evaluator],
    "run",
    "--local",
  );
  assert.equal(passed.status, 0, passed.detail);
  assert.match(passed.stdout, /手元の PR を作りました（ブランチ okloom\/issue-2-/, passed.detail);
  assert.deepEqual(
    runsOf(2)
      .map((r) => r.run.status)
      .sort(),
    ["needs_human", "pr_created"],
    passed.detail,
  );
});

/** `okloom metrics` を、gh を呼べない場所に向けて動かす（M7 #265） */
function metrics(...args: string[]): CliRun {
  return runCli(["metrics", ...args], {
    cwd: join(repo, "app"),
    env: { ...baseEnv, OKLOOM_HOME: home, OKLOOM_GH: join(workDir, "no-gh-here") },
  });
}

function metricsJson(): { run: CliRun; metrics: Metrics } {
  const run = metrics("--json");
  assert.equal(run.status, 0, run.detail);
  return { run, metrics: JSON.parse(run.stdout) as Metrics };
}

test("お試しモード：okloom metrics が手元の PR を判断待ち・取り込んだ・捨てたで見分けて数え、読めない PR は理由を出す", () => {
  const prRun = (issue: number) => {
    const record = runsOf(issue).find((r) => r.run.status === "pr_created");
    assert.ok(record !== undefined, `Issue #${issue} の PR を作った実行がありません`);
    return record.run;
  };
  const prBranch = (issue: number): string => prRun(issue).branch;

  // どちらの手元の PR もブランチが残っている：判断待ち
  const pending = metricsJson();
  assert.equal(pending.metrics.issues.outcomes.escalated, 2, pending.run.detail);
  assert.equal(pending.metrics.pullRequests.total, 2, pending.run.detail);
  assert.equal(pending.metrics.pullRequests.decisionSeconds.pending.count, 2, pending.run.detail);
  assert.deepEqual(pending.metrics.pullRequests.unreadable, [], pending.run.detail);
  const table = metrics();
  assert.equal(table.status, 0, table.detail);
  assert.match(
    table.stdout,
    /\| #1 \| 人に回した（判断待ちを含む） \|.*\| 手元 #1 \|/,
    table.detail,
  );
  assert.equal(table.stderr, "", table.detail);

  // 評価役が気付いたこと（#474）：手元で中身を読み、印を付けると、当たった割合が出る。欄のない応答の実行は 0 件に数えない
  const noticed = (...args: string[]): CliRun =>
    runCli(["noticed", ...args], {
      cwd: join(repo, "app"),
      env: { ...baseEnv, OKLOOM_HOME: home, OKLOOM_GH: join(workDir, "no-gh-here") },
    });
  const { runId } = prRun(1);
  const waiting = noticed();
  assert.match(
    waiting.stdout,
    new RegExp(`\\| ${runId} \\| #1 \\| .+ \\| 2 \\| 2 \\|`),
    waiting.detail,
  );
  const runJson = join(runsDirOf(repo), runId, "run.json");
  const before = readFileSync(runJson, "utf8");
  const marked = noticed(runId, "--hit", "1-1", "--miss", "1-2");
  assert.equal(marked.status, 0, marked.detail);
  assert.match(
    marked.stdout,
    /1-1 \[脆弱性\] app\/src\/value\.txt:1（読んだだけ）印：当たっていた/,
    marked.detail,
  );
  assert.match(
    marked.stdout,
    /1-2 \[完了条件にないバグ\].+（動かして確かめた）印：外れていた/,
    marked.detail,
  );
  assert.match(marked.stdout, /飛ばしたもの 1 件（3 件目: kind が決めた値でない）/, marked.detail);
  assert.ok(!marked.stdout.includes("\u001b"), "端末を操る文字を出さない");
  assert.equal(readFileSync(runJson, "utf8"), before, "終わった記録は書き換えない");
  const wrong = noticed(runId, "--hit", "1-3", "--hit", "1-1");
  assert.equal(wrong.status, 1, wrong.detail);
  assert.match(wrong.stderr, /この実行にない番号です: 1-3/, wrong.detail);
  const counted = metricsJson();
  assert.deepEqual(
    counted.metrics.noticed.runs,
    {
      recorded: 1,
      none: 1,
      unreadable: 0,
      notEvaluated: 1,
      partlyUnreadable: 0,
      marksUnreadable: 0,
    },
    counted.run.detail,
  );
  assert.deepEqual(
    counted.metrics.noticed.groups.map((g) => [g.passed, g.kind, g.items, g.hitRate]),
    [
      [true, "vulnerability", 1, 1],
      [true, "uncovered_bug", 1, 0],
      [false, "vulnerability", 0, null],
      [false, "uncovered_bug", 0, null],
    ],
    counted.run.detail,
  );

  // 印を書けないときは例外にせず、読めない記録があれば数を知らせる（同じプロセスで動かす）
  const inProcess = (...args: string[]) => {
    const out = { stdout: "", stderr: "" };
    const output = {
      stdout: (text: string) => {
        out.stdout += text;
      },
      stderr: (text: string) => {
        out.stderr += text;
      },
    };
    return { code: noticedCommand(args, output, repo, new Date(), {}), ...out };
  };
  const marks = join(runsDirOf(repo), runId, "noticed-marks.jsonl");
  const broken = join(runsDirOf(repo), "broken");
  const savedMarks = readFileSync(marks);
  rmSync(marks);
  mkdirSync(marks);
  mkdirSync(broken);
  const unwritable = inProcess(runId, "--hit", "1-1");
  const listed = inProcess();
  const unread = inProcess("broken");
  rmSync(marks, { recursive: true });
  rmSync(broken, { recursive: true });
  writeFileSync(marks, savedMarks);
  assert.equal(unwritable.code, 1);
  assert.match(unwritable.stderr, /^okloom noticed: 印を書けません: [^\n]+\n$/);
  assert.equal(listed.code, 0);
  assert.match(listed.stderr, /記録を読めない実行が 1 件あり/);
  assert.match(listed.stderr, /印のファイルに読めない行がある実行が 1 件/);
  assert.equal(unread.code, 1);
  assert.match(unread.stderr, /実行記録を読めません/);

  // ダッシュボード（#349）も gh を呼ばずに手元の置き場所を読む。URL は手元のパスなので出さない
  const dashboard = runCli(["dashboard"], {
    cwd: join(repo, "app"),
    env: { ...baseEnv, OKLOOM_HOME: home, OKLOOM_GH: join(workDir, "no-gh-here") },
  });
  assert.equal(dashboard.status, 0, dashboard.detail);
  assert.equal(dashboard.stderr, "", dashboard.detail);
  const pageDir = join(repo, ".git", "okloom", "dashboard");
  const data = readFileSync(join(pageDir, "team.json"), "utf8");
  const team = JSON.parse(data) as TeamDashboard;
  assert.equal(team.waiting.complete, true, dashboard.detail);
  assert.ok(
    team.waiting.items.some((w) => w.name === "手元 #1" && w.url === null),
    dashboard.detail,
  );
  assert.deepEqual(
    team.people.map((p) => p.login),
    ["local"],
  );
  for (const text of [data, readFileSync(join(pageDir, "team.html"), "utf8")]) {
    assert.doesNotMatch(text, /file:|okloom-local-e2e-/);
  }

  // #1 を取り込んでから戻し、#2 はブランチを消して捨てる
  const head1 = git(["rev-parse", prBranch(1)], repo);
  git(["merge", "--quiet", "--ff-only", prBranch(1)], repo);
  git(["revert", "--no-edit", head1], repo);
  // 実行の worktree がブランチを使っているので、先に worktree を片付ける（okloom clean と同じ）
  git(["worktree", "remove", "--force", prRun(2).worktree], repo);
  git(["branch", "--quiet", "-D", prBranch(2)], repo);
  const decided = metricsJson();
  assert.deepEqual(
    decided.metrics.perIssue.map((i) => [i.issue, i.outcome]),
    [
      [1, "human_merged"],
      [2, "rejected"],
    ],
    decided.run.detail,
  );
  assert.deepEqual(
    decided.metrics.pullRequests.reverts.human,
    { merged: 1, reverted: 1, rate: 1 },
    decided.run.detail,
  );
  assert.equal(decided.metrics.pullRequests.decisionSeconds.human.count, 2, decided.run.detail);
  // origin がないので fetch しない（警告も出さない）
  assert.equal(decided.run.stderr, "", decided.run.detail);

  // お試しの状態がなくなると PR の経過を読めない：落ちずに理由を出し、結末を「読めない」に数える
  rmSync(join(repo, ".git", "okloom", "local", "app", "state.json"));
  const unreadable = metricsJson();
  assert.equal(unreadable.metrics.issues.outcomes.unknown, 2, unreadable.run.detail);
  assert.equal(unreadable.metrics.pullRequests.unreadable.length, 2, unreadable.run.detail);
  assert.match(
    unreadable.run.stderr,
    /PR の経過を読めません（結末を「PR の経過か、マージした側が分からない」に数えます）: file:.+#pr-1: お試しモード: 手元の PR .+ がありません/,
    unreadable.run.detail,
  );
  assert.doesNotMatch(unreadable.run.stderr, /\n\s+at /, "スタックトレースを出さない");
});

test("お試しモード：手元の PR を作った後に状態を書けなくなっても、取り込む前には戻さず、くり返し取り込まない（#461）", () => {
  // 前のテストが状態を消したので、済んだ Issue は inbox から外す
  for (const name of ["1-value-ok.md", "2-value.md"]) rmSync(join(inbox, name));
  write(inbox, { "3-full.md": issueText("value を満たす", "value を ok にする") });
  const full = localWith(
    {
      NODE_OPTIONS: `--import=${new URL("./testing/fail-log-writes.ts", import.meta.url).href}`,
      // 手元の PR のある状態から、取り込み中の印が外れたとき
      TEST_FAIL_RECORD_WRITES: '^(?![^]*okloom:in-progress)[^]*"pulls": \\[\\s*\\{',
    },
    [worker("ok", ["Issue #3"]), evaluator],
    "run",
    "--local",
  );
  assert.equal(full.status, 1, full.detail);
  assert.match(full.stdout, /手元の PR を作りました/, full.detail);
  assert.match(full.stderr, /ENOSPC.*PR を人に回します/, full.detail);
  assert.doesNotMatch(full.stderr, /取り込む前に戻しました|\n\s+at /, full.detail);
  const [record] = runsOf(3);
  assert.equal(record?.run.status, "pr_created", full.detail);
  assert.equal(record?.run.environmentFailure, null, full.detail);
  const again = local([], "run", "--local");
  assert.match(again.stdout, /取り込む Issue はありません/, again.detail);
  assert.equal(callsOf(again.script), 0, again.detail);

  // 緊急停止で止めたことをコメントに書けなくても、止めた結末と終了コードは変えない
  write(inbox, { "4-stop.md": issueText("止める", "src/value.txt を ok にする") });
  const work = worker("ok", ["Issue #4"]);
  const stopping = [process.execPath, cliEntry, "stop", "--local", "--reason", "試験"];
  const stopped = localWith(
    {
      NODE_OPTIONS: `--import=${new URL("./testing/fail-log-writes.ts", import.meta.url).href}`,
      TEST_FAIL_RECORD_WRITES: "Okloom は緊急停止の合図を見つけたので",
    },
    [{ ...work, commands: [...(work.commands ?? []), stopping] }],
    "run",
    "--local",
  );
  assert.equal(stopped.status, STOP_EXIT_CODE, stopped.detail);
  assert.match(stopped.stderr, /Issue #4 に止めたことを書けませんでした.*ENOSPC/, stopped.detail);
  assert.equal(runsOf(4)[0]?.run.status, "stopped", stopped.detail);
});
