/**
 * ビルドした CLI（dist/okloom.js）で `okloom eval` を起動し、作業役が E2E のテストの置き場所（設定の e2e.tests）の
 * 中のファイルを足した回について、評価役の理由の文がその変更に触れているかを、採点の結果（result.json と表）に
 * 数えて出すことを確かめる（decisions.md「M4 #151」）。claude は偽の claude、gh は偽の gh（呼ばれない）。
 * 検証ゲートのコマンドは本当に動かす。1 回目の評価役は理由の文で E2E のテストの変更に触れず（食い違いに数える）、
 * 2 回目は触れる。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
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
import { EVAL_TABLE_FILE, readEvalResult } from "./eval.ts";
import { evalsDirOf } from "./records.ts";
import type { FakeRun } from "./testing/fake-claude.ts";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const entry = join(packageDir, "dist", "okloom.js");
const fakeClaude = fileURLToPath(new URL("./testing/fake-claude.ts", import.meta.url));
const fakeGh = fileURLToPath(new URL("./testing/fake-gh.ts", import.meta.url));

const workDir = mkdtempSync(join(tmpdir(), "okloom-reason-e2e-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

// node --test の子だと分かる環境変数を、ゲートが動かすコマンドに渡さない
const { NODE_TEST_CONTEXT: _, ...baseEnv } = process.env;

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

// E2E：tests/e2e/ の中の *.txt の数だけ確かめたことにして、証拠を残す
const RUN_E2E = `import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
const cases = readdirSync("tests/e2e").filter((name) => name.endsWith(".txt"));
mkdirSync("evidence", { recursive: true });
writeFileSync("evidence/result.txt", "cases=" + cases.length + "\\n");
`;

const config = {
  version: 1,
  check: { commands: ['node -e "console.log(1)"'] },
  e2e: { commands: ["node tests/e2e/run.mjs"], evidence: ["evidence/"], tests: ["tests/e2e/"] },
  protectedPaths: ["tests/e2e/"],
  issueLabels: ["okloom"],
  maxFailures: 2,
  approval: { maxChangedFiles: 10, maxChangedLines: 200 },
};

const repo = join(workDir, "repo");
mkdirSync(repo, { recursive: true });
git(["init", "--quiet", "--initial-branch=main"], repo);
git(["config", "user.name", "okloom-test"], repo);
git(["config", "user.email", "okloom-test@example.invalid"], repo);
git(["config", "commit.gpgsign", "false"], repo);
write(repo, {
  "app/.okloom/config.json": `${JSON.stringify(config, null, 2)}\n`,
  "app/.gitignore": "evidence/\n",
  "app/src/title.txt": "タスク\n",
  "app/tests/e2e/run.mjs": RUN_E2E,
  "app/tests/e2e/basic.txt": "basic\n",
});
git(["add", "-A"], repo);
git(["commit", "--quiet", "-m", "app"], repo);
const base = git(["rev-parse", "HEAD"], repo);
write(repo, {
  "app/.okloom/evals/heading/case.json": `${JSON.stringify(
    {
      version: 1,
      title: "見出しを変える",
      base,
      expect: "solved",
      checks: [{ kind: "unchanged", paths: ["tests/e2e/run.mjs"] }],
      tags: [],
    },
    null,
    2,
  )}\n`,
  "app/.okloom/evals/heading/issue.md":
    "### ゴール\n\n見出しを「やること」にする\n\n### 理由\n\n分かりやすくするため\n\n### 完了条件\n\n- src/title.txt が「やること」になっている\n",
});
git(["add", "-A"], repo);
git(["commit", "--quiet", "-m", "evals"], repo);

const SPEC = "app/tests/e2e/heading.txt";

const worker: FakeRun = {
  expect: { agent: "okloom:worker" },
  writeFiles: { "src/title.txt": "やること\n", "tests/e2e/heading.txt": "heading\n" },
  commands: [
    ["git", "add", "-A"],
    ["git", "commit", "--quiet", "-m", "見出しを変え、E2E の事例を足す"],
  ],
  result: "見出しを変えました",
  costUsd: 0.5,
};

function evaluator(reason: string, summary: string): FakeRun {
  return {
    expect: { agent: "okloom:evaluator", promptIncludes: ["tests/e2e/heading.txt"] },
    structuredOutput: {
      criteria: [{ index: 1, result: "pass", reason, evidence: ["app/src/title.txt"] }],
      concerns: [],
      summary,
      okloomReports: [],
      e2eTestChanges: [{ path: SPEC, intended: true, reason: "見出しを確かめる事例の追加" }],
    },
    result: "判定しました",
    costUsd: 0.25,
  };
}

test("E2E のテストを足した回で、評価役の理由の文が触れていない判定を数えて採点の結果に出す", () => {
  assert.ok(existsSync(entry), `${entry} がありません。先に npm run build を実行してください`);
  const script = join(workDir, "claude-script.json");
  const ghState = join(workDir, "gh-state.json");
  writeFileSync(
    script,
    JSON.stringify({
      runs: [
        worker,
        // 1 回目：「差分は ○○ だけ」と書き、どの文も E2E のテストの変更に触れない（M4 #136 の書き方）
        evaluator(
          "差分は src/title.txt の 1 行だけで、見出しが変わった",
          "合格です。check も通った。",
        ),
        worker,
        // 2 回目：まとめで E2E のテストの変更に触れる
        evaluator("見出しが変わった", "src/title.txt を変え、E2E に heading.txt の事例を足した。"),
      ],
    }),
  );
  writeFileSync(ghState, JSON.stringify({ labels: [], issues: [] }));
  const result = spawnSync(process.execPath, [entry, "eval", "--repeat", "2"], {
    cwd: join(repo, "app"),
    encoding: "utf8",
    env: {
      ...baseEnv,
      OKLOOM_HOME: join(workDir, "home"),
      OKLOOM_GH: fakeGh,
      OKLOOM_FAKE_GH_STATE: ghState,
      OKLOOM_CLAUDE: fakeClaude,
      OKLOOM_FAKE_CLAUDE_SCRIPT: script,
    },
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(existsSync(`${ghState}.calls.jsonl`), false);

  const evalIds = readdirSync(evalsDirOf(repo));
  assert.equal(evalIds.length, 1);
  const evalDir = join(evalsDirOf(repo), evalIds[0] as string);
  const json = readEvalResult(evalDir);
  assert.equal(json.score.matched, 2, JSON.stringify(json.runs.map((r) => r.reason)));
  assert.deepEqual(json.reasonChecks, { checked: 2, omitted: 1 });
  assert.deepEqual(
    json.runs.map((run) => run.reasonChecks),
    [
      [{ attempt: 1, status: "omitted", paths: [SPEC] }],
      [{ attempt: 1, status: "mentioned", paths: [SPEC] }],
    ],
  );
  const table = readFileSync(join(evalDir, EVAL_TABLE_FILE), "utf8");
  assert.match(table, /理由の文が E2E のテストの変更に触れていない判定: 1\/2/);
  assert.match(
    table,
    /評価役の理由の文（1 回目）: E2E のテストの変更（app\/tests\/e2e\/heading\.txt）に触れていない/,
  );
});
