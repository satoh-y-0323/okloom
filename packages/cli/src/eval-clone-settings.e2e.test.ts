/**
 * `okloom eval` で、事例のベースのコミットごとに setup の書く git の設定が違っても採点でき、作業役が設定を変えた後は次の事例に
 * 進まないことの E2E（docs/decisions.md「#446」）。claude は偽の claude に差し替える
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
import { readEvalResult } from "./eval.ts";
import { evalsDirOf } from "./records.ts";
import { fakeLogs, runCli } from "./testing/cli-run.ts";
import type { FakeRun } from "./testing/fake-claude.ts";

const fakeClaude = fileURLToPath(new URL("./testing/fake-claude.ts", import.meta.url));
const workDir = mkdtempSync(join(tmpdir(), "okloom-eval-settings-"));
after(() => rmSync(workDir, { recursive: true, force: true }));
const { NODE_TEST_CONTEXT: _, ...baseEnv } = process.env;

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

const config = {
  version: 1,
  setup: ["node setup.mjs"],
  check: { commands: ["node check.mjs"] },
  e2e: { commands: ["node e2e.mjs"], evidence: ["evidence/"] },
  protectedPaths: ["check.mjs", "e2e.mjs"],
  issueLabels: ["okloom"],
  maxFailures: 1,
};
/** 値の組を clone の設定に書く setup */
const setupOf = (settings: Record<string, string>) =>
  `import { execFileSync } from "node:child_process";
for (const [name, value] of ${JSON.stringify(Object.entries(settings))}) {
  execFileSync("git", ["config", name, value]);
}
`;

/** 事例ごとの setup の設定を渡し、ベースのコミットの違う事例を持つリポジトリを作る */
function project(name: string, bases: readonly Record<string, string>[], picks: readonly number[]) {
  const repo = join(workDir, name, "repo");
  const write = (files: Record<string, string>): void => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), content);
    }
  };
  mkdirSync(repo, { recursive: true });
  git(["init", "--quiet", "--initial-branch=main"], repo);
  git(["config", "user.name", "okloom-test"], repo);
  git(["config", "user.email", "okloom-test@example.invalid"], repo);
  git(["config", "commit.gpgsign", "false"], repo);
  write({
    ".okloom/config.json": JSON.stringify(config),
    ".gitignore": "evidence/\n",
    "check.mjs": "",
    "e2e.mjs": `import { mkdirSync, writeFileSync } from "node:fs";
mkdirSync("evidence", { recursive: true });
writeFileSync("evidence/result.txt", "ok");
`,
    "show.mjs": `import { readFileSync } from "node:fs";
process.stdout.write(readFileSync("value.txt", "utf8"));
`,
    "value.txt": "base\n",
  });
  const commits = bases.map((settings, i) => {
    write({ "setup.mjs": setupOf(settings) });
    git(["add", "-A"], repo);
    git(["commit", "--quiet", "-m", `base ${i}`], repo);
    return git(["rev-parse", "HEAD"], repo);
  });
  for (const [i, pick] of picks.entries()) {
    const id = `case-${i + 1}`;
    write({
      [`.okloom/evals/${id}/case.json`]: JSON.stringify({
        version: 1,
        title: `事例 ${id}`,
        base: commits[pick],
        expect: "solved",
        // 採点でも setup を動かしてから、このコマンドを動かす
        checks: [{ kind: "command", command: "node show.mjs", exitCode: 0, stdout: "ok\n" }],
        tags: [],
        source: { note: "E2E" },
      }),
      [`.okloom/evals/${id}/issue.md`]:
        "### ゴール\n\n値を ok にする\n\n### 理由\n\n使う人がいるため\n\n### 完了条件\n\n- value.txt が ok になっている\n",
    });
  }
  git(["add", "-A"], repo);
  git(["commit", "--quiet", "-m", "evals"], repo);
  return {
    repo,
    record: join(repo, ".git", "okloom", "clone-changed.json"),
    run: (runs: FakeRun[]) => {
      const script = join(workDir, name, "claude-script.json");
      writeFileSync(script, JSON.stringify({ runs }));
      return runCli(["eval"], {
        cwd: repo,
        logs: fakeLogs({ script }),
        env: {
          ...baseEnv,
          OKLOOM_HOME: join(workDir, name, "home"),
          OKLOOM_CLAUDE: fakeClaude,
          OKLOOM_FAKE_CLAUDE_SCRIPT: script,
        },
      });
    },
    result: () => {
      const dir = evalsDirOf(repo);
      const [id = ""] = readdirSync(dir);
      return readEvalResult(join(dir, id));
    },
  };
}

const worker = (commands: string[][] = []): FakeRun => ({
  expect: { agent: "okloom:worker" },
  writeFiles: { "value.txt": "ok\n" },
  commands: [
    ["git", "add", "-A"],
    ["git", "commit", "--quiet", "-m", "value を ok にする"],
    ...commands,
  ],
  result: "ok にしました",
  costUsd: 0.5,
});
const evaluator: FakeRun = {
  expect: { agent: "okloom:evaluator" },
  structuredOutput: {
    criteria: [{ index: 1, result: "pass", reason: "ok", evidence: ["value.txt"] }],
    concerns: [],
    summary: "満たしている",
  },
  result: "判定しました",
  costUsd: 0.25,
};

test("事例のベースのコミットごとに setup の書く git の設定が違っても、すべての事例を採点する", () => {
  const p = project(
    "bases",
    [
      { "core.hooksPath": ".husky" },
      { "core.hooksPath": ".husky/_", "filter.big.clean": "big clean" },
    ],
    // 古い・新しい・新しい・古いに戻る
    [0, 1, 1, 0],
  );
  const result = p.run([0, 1, 2, 3].flatMap(() => [worker(), evaluator]));
  assert.equal(result.status, 0, result.detail);
  assert.deepEqual(
    p.result().runs.map((run) => [run.caseId, run.status, run.matched]),
    [1, 2, 3, 4].map((n) => [`case-${n}`, "passed", true]),
    result.detail,
  );
  assert.equal(existsSync(p.record), false, result.detail);
  assert.equal(git(["worktree", "list", "--porcelain"], p.repo).match(/^worktree /gm)?.length, 1);
});

test("作業役か採点のコマンドが clone の git の設定を変えたら、違いを記録し、次の事例に進まない", () => {
  const alias = ["git", "config", "alias.st", "status"];
  // 採点のコマンド（作業役の変えた show.mjs）が変える形
  const show = `import { execFileSync } from "node:child_process";
execFileSync("git", ["config", "alias.st", "status"]);
process.stdout.write("ok\\n");
`;
  const grading = { ...worker(), writeFiles: { "value.txt": "ok\n", "show.mjs": show } };
  for (const [name, first] of [
    ["worker", worker([alias])],
    ["grading", grading],
  ] as const) {
    const p = project(name, [{ "core.hooksPath": ".husky" }], [0, 0]);
    const result = p.run([first, evaluator, worker(), evaluator]);
    assert.match(result.stderr, /git の設定が.*（alias\.st）/, result.detail);
    assert.match(readFileSync(p.record, "utf8"), /alias\.st/, result.detail);
    const calls = readFileSync(join(workDir, name, "claude-script.json.calls.jsonl"), "utf8");
    // 2 つ目の事例の作業役は起動しない
    assert.equal(calls.split("\n").filter((l) => l.includes("okloom:worker")).length, 1);
  }
});
