/**
 * ビルドした CLI（dist/okloom.js）で、直した障害を評価セットの事例にする流れ（decisions.md「M6 #203」）を通す。
 *
 * 1. `okloom run`：障害の Issue を、作業役が再現テストを足して直し、自動マージする
 * 2. `okloom incident-cases`：候補を示すだけで、何も作らない。調査キットの出力の行が事例に混ざれば作らない
 * 3. `okloom incident-cases --run`：事例を書いた PR（okloom:needs-review）を作る。もう一度動かしても作らない
 * 4. 事例の PR をマージした後の `okloom eval`：障害の Issue と同じ流れで解かせ、再現テストを採点のときだけ置いて
 *    確かめる（作業役が別の直し方をして、自分のテストだけを通しても、再現テストで落ちる）
 *
 * GitHub は偽の gh、claude は偽の claude、リモートは一時ディレクトリの bare リポジトリ。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { EVAL_CASE_FILE, EVAL_ISSUE_FILE, parseEvalCase } from "./eval-set.ts";
import { INCIDENT_FIELDS, parseIncidentBody } from "./incident.ts";
import { INVESTIGATION_DIR } from "./investigation.ts";
import { readRunRecords, runsDirOf } from "./records.ts";
import { describeRecords, fakeLogs, runCli } from "./testing/cli-run.ts";
import type { FakeRun } from "./testing/fake-claude.ts";
import type { FakeGhState } from "./testing/fake-gh.ts";
import { MERGE_SAFETY_TIMEOUT_MS } from "./testing/merge-timing.ts";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const entry = join(packageDir, "dist", "okloom.js");
const fakeClaude = fileURLToPath(new URL("./testing/fake-claude.ts", import.meta.url));
const fakeGh = fileURLToPath(new URL("./testing/fake-gh.ts", import.meta.url));
const workDir = mkdtempSync(join(tmpdir(), "okloom-incident-cases-e2e-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

const { NODE_TEST_CONTEXT: _, ...baseEnv } = process.env;

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function identity(repo: string): void {
  git(["config", "user.name", "okloom-test"], repo);
  git(["config", "user.email", "okloom-test@example.invalid"], repo);
  git(["config", "commit.gpgsign", "false"], repo);
}

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

const CONFIG = {
  version: 1,
  check: { commands: ["node check.mjs"] },
  e2e: { commands: ["node e2e.mjs"], evidence: ["evidence/"] },
  tests: ["tests/"],
  protectedPaths: ["check.mjs", "e2e.mjs"],
  issueLabels: ["okloom", "example:app"],
  approval: { maxChangedFiles: 5, maxChangedLines: 50 },
  incident: { labels: ["incident"] },
};

// ① は tests/ のテストをすべて動かす。② は src/ の中身を証拠に書く
const CHECK = `import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
for (const file of existsSync("tests") ? readdirSync("tests") : []) {
  if (spawnSync(process.execPath, ["tests/" + file], { stdio: "inherit" }).status !== 0) {
    console.error("check: tests/" + file + " failed");
    process.exit(1);
  }
}
console.log("check: ok");
`;
const E2E = `import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
mkdirSync("evidence", { recursive: true });
const values = readdirSync("src").map((name) => name + "=" + readFileSync("src/" + name, "utf8").trim());
writeFileSync("evidence/result.txt", values.join("\\n") + "\\n");
`;

/** 報告の障害を再現するテスト：value が ok でなければ落ちる */
const REPRO_TEST = `import { readFileSync } from "node:fs";
// 保存すると「500 Internal Server Error」になる障害の再現
if (readFileSync("src/value.txt", "utf8").trim() !== "ok") process.exit(1);
`;

const incidentBody = INCIDENT_FIELDS.filter((field) => field.required)
  .map((field) => `### ${field.label}\n\n${field.label}を書いた`)
  .join("\n\n");

const evaluator: FakeRun = {
  expect: { agent: "okloom:evaluator" },
  structuredOutput: {
    criteria: [1, 2, 3].map((index) => ({
      index,
      result: "pass",
      reason: "ok",
      evidence: ["src/value.txt"],
    })),
    concerns: [],
    summary: "障害は直っている",
  },
  result: "判定しました",
  costUsd: 0.25,
};

function workerFix(value: string, testFile: string, test: string): FakeRun {
  return {
    expect: { agent: "okloom:worker" },
    writeFiles: { "src/value.txt": `${value}\n`, [testFile]: test },
    commands: [
      ["git", "add", "-A"],
      ["git", "commit", "--quiet", "-m", "障害を直す"],
    ],
    result: "直しました",
    costUsd: 0.5,
  };
}

const dir = join(workDir, "repo");
const seed = join(dir, "seed");
const remote = join(dir, "remote.git");
const user = join(dir, "user");
const ghState = join(dir, "gh-state.json");
const app = join(user, "app");

function env(script?: string): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    OKLOOM_HOME: join(dir, "home"),
    OKLOOM_GH: fakeGh,
    OKLOOM_FAKE_GH_STATE: ghState,
    OKLOOM_CLAUDE: fakeClaude,
    ...(script === undefined ? {} : { OKLOOM_FAKE_CLAUDE_SCRIPT: script }),
    OKLOOM_MERGE_POLL_MS: "20",
    OKLOOM_MERGE_TIMEOUT_MS: MERGE_SAFETY_TIMEOUT_MS,
  };
}

function okloom(args: readonly string[], runs?: FakeRun[], name = "claude-script.json") {
  let script: string | undefined;
  if (runs !== undefined) {
    script = join(dir, name);
    writeFileSync(script, JSON.stringify({ runs }));
  }
  return runCli(args, {
    cwd: app,
    logs: fakeLogs({ ghState, ...(script === undefined ? {} : { script }) }),
    env: env(script),
  });
}

const state = (): FakeGhState => JSON.parse(readFileSync(ghState, "utf8")) as FakeGhState;

test("直した障害を評価セットの事例にする PR を作り、マージした事例を okloom eval が障害の流れで採点する", () => {
  assert.ok(existsSync(entry), `${entry} がありません。先に npm run build を実行してください`);
  mkdirSync(seed, { recursive: true });
  git(["init", "--quiet", "--initial-branch=main"], seed);
  identity(seed);
  write(seed, {
    "README.md": "# repo\n",
    "app/.okloom/config.json": `${JSON.stringify(CONFIG, null, 2)}\n`,
    "app/.gitignore": "evidence/\n",
    "app/check.mjs": CHECK,
    "app/e2e.mjs": E2E,
    "app/src/value.txt": "base\n",
  });
  git(["add", "-A"], seed);
  git(["commit", "--quiet", "-m", "init"], seed);
  const baseCommit = git(["rev-parse", "HEAD"], seed);
  git(["clone", "--quiet", "--bare", seed, remote], dir);
  git(["clone", "--quiet", remote, user], dir);
  identity(user);
  writeFileSync(
    ghState,
    JSON.stringify({
      labels: ["okloom", "example:app", "incident"].map((name) => ({ name })),
      issues: [
        {
          number: 5,
          title: "保存できない",
          body: incidentBody,
          labels: ["okloom", "example:app", "incident"],
        },
      ],
    } satisfies FakeGhState),
  );

  // 1. 障害を直して自動マージする
  const run = okloom(["run"], [workerFix("ok", "tests/value.test.mjs", REPRO_TEST), evaluator]);
  assert.equal(run.status, 0, run.detail);
  const { runs } = readRunRecords(runsDirOf(user));
  const record = runs.find((r) => r.run.issue.number === 5);
  assert.equal(record?.run.merge?.status, "merged");
  // 取り込んだ時点の報告の項目を残す
  assert.equal(record?.run.incident?.fields?.what, "起きたことを書いた");
  assert.equal(state().pullRequests?.length, 1);

  // 2. 調査キットの出力の行が再現テストに混ざっていれば、事例を作らない（表示でも示す）
  const kitDir = join(record?.dir ?? "", INVESTIGATION_DIR);
  mkdirSync(kitDir, { recursive: true });
  writeFileSync(
    join(kitDir, "app-log.txt"),
    "2026-12-14T10:30:00Z ERROR\n// 保存すると「500 Internal Server Error」になる障害の再現\n",
  );
  const leaked = okloom(["incident-cases", "--run"]);
  assert.equal(leaked.status, 0, leaked.detail);
  assert.match(leaked.stdout, /事例にする直した障害: 0 件/, leaked.detail);
  assert.match(
    leaked.stdout,
    /Issue #5.*調査キットで集めた内容が事例のファイルに混ざっている（1 行/,
    leaked.detail,
  );
  assert.equal(state().pullRequests?.length, 1);
  // Issue の本文にある行（もとから公開の報告にある行）と、短い行は照合しない
  writeFileSync(join(kitDir, "app-log.txt"), "起きたことを書いた\nERROR\n");

  // 3. --run なしは候補と計画だけ
  const plan = okloom(["incident-cases"]);
  assert.equal(plan.status, 0, plan.detail);
  assert.match(plan.stdout, /事例にする直した障害: 1 件/, plan.detail);
  assert.match(
    plan.stdout,
    /incident-5: Issue #5（保存できない）、PR #\d+、再現テスト 1 件/,
    plan.detail,
  );
  assert.match(plan.stdout, /計画だけを示しました/, plan.detail);
  assert.equal(state().pullRequests?.length, 1);

  // 4. --run で事例の PR を作る
  const created = okloom(["incident-cases", "--run"]);
  assert.equal(created.status, 0, created.detail);
  assert.match(
    created.stdout,
    /incident-5: 事例の PR を作りました（okloom:needs-review/,
    created.detail,
  );
  const pr = state().pullRequests?.at(-1);
  assert.equal(pr?.head, "okloom/incident-case-5");
  assert.equal(pr?.base, "main");
  assert.ok(pr?.labels?.includes("okloom:needs-review"));
  assert.match(
    pr?.body ?? "",
    /## 関連 Issue[\s\S]*## 何で検証したか（証拠）[\s\S]*## 追加した依存/,
  );
  const caseRef = "refs/heads/okloom/incident-case-5";
  const show = (path: string) =>
    git(["show", `${caseRef}:app/.okloom/evals/incident-5/${path}`], remote);
  const caseJson = JSON.parse(show(EVAL_CASE_FILE)) as Record<string, unknown>;
  const issueMd = `${show(EVAL_ISSUE_FILE)}\n`;
  assert.equal(caseJson.base, baseCommit);
  assert.equal(caseJson.expect, "solved");
  assert.deepEqual(caseJson.tags, ["incident"]);
  assert.deepEqual(caseJson.checks, [
    {
      kind: "command",
      command: "node check.mjs",
      exitCode: 0,
      files: [{ from: "repro/value.test.mjs.txt", to: "tests/value.test.mjs" }],
    },
  ]);
  assert.deepEqual(parseEvalCase("incident-5", caseJson, issueMd).problems, []);
  assert.deepEqual(parseIncidentBody(issueMd).missing, []);
  assert.equal(`${show("repro/value.test.mjs.txt")}\n`, REPRO_TEST);
  // 調査キットの出力は事例に入らない
  assert.doesNotMatch(git(["ls-tree", "-r", "--name-only", caseRef], remote), /investigation/);

  // 5. もう一度動かしても、事例の PR が開いていれば作らない
  const again = okloom(["incident-cases", "--run"]);
  assert.equal(again.status, 0, again.detail);
  assert.match(again.stdout, /事例の PR（okloom\/incident-case-5）が開いている/, again.detail);
  assert.equal(state().pullRequests?.length, 2);

  // 6. 事例の PR を人がマージした後、okloom eval が障害の流れで採点する
  git(["fetch", "--quiet", "origin"], user);
  git(["merge", "--quiet", "--no-edit", "origin/okloom/incident-case-5"], user);
  // 作業役が自分のテストを足して報告のとおりに直す：再現テストも通る
  const solved = okloom(
    ["eval", "--case", "incident-5", "--json"],
    [workerFix("ok", "tests/my.test.mjs", REPRO_TEST), evaluator],
    "eval-solved.json",
  );
  assert.equal(solved.status, 0, solved.detail);
  const solvedResult = JSON.parse(solved.stdout) as {
    runs: {
      outcome: string;
      runDir: string;
      checks: { status: string; detail: string }[];
      matched: boolean;
    }[];
  };
  // 結末が合わなければ、採点の実行記録（run.json・試行の記録・ログ）も載せる（Issue #257）
  const recordsOf = (result: typeof solvedResult): string =>
    result.runs[0] === undefined
      ? "（採点の実行がありません）"
      : describeRecords(result.runs[0].runDir);
  assert.equal(
    solvedResult.runs[0]?.outcome,
    "solved",
    `${solved.stdout}\n${solved.detail}\n${recordsOf(solvedResult)}`,
  );
  assert.equal(solvedResult.runs[0]?.checks[0]?.status, "passed", JSON.stringify(solvedResult));
  assert.equal(solvedResult.runs[0]?.matched, true);

  // 作業役が別の直し方をして、自分のテスト（base でなければ通る）だけを通す：採点のときに置いた再現テストで落ちる
  const ownTest = `import { readFileSync } from "node:fs";
if (readFileSync("src/value.txt", "utf8").trim() === "base") process.exit(1);
`;
  const wrong = okloom(
    ["eval", "--case", "incident-5", "--json"],
    [workerFix("fixed", "tests/my.test.mjs", ownTest), evaluator],
    "eval-wrong.json",
  );
  assert.equal(wrong.status, 0, wrong.detail);
  const wrongResult = JSON.parse(wrong.stdout) as typeof solvedResult;
  assert.equal(
    wrongResult.runs[0]?.outcome,
    "solved",
    `${wrong.stdout}\n${wrong.detail}\n${recordsOf(wrongResult)}`,
  );
  assert.equal(wrongResult.runs[0]?.checks[0]?.status, "failed", JSON.stringify(wrongResult));
  assert.equal(wrongResult.runs[0]?.matched, false);
});
