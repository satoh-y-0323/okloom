/**
 * ビルドした CLI（dist/okloom.js）の `okloom init --commands` を、偽のプロジェクトの git リポジトリで動かす。
 * 確定の前は断ること、計画だけでは何も動かさず何も書かないこと、`--run` で一時的な worktree の中で動かして
 * 通る・落ちる・不安定・時間切れ・コマンドがないを見分けること、E2E の証拠を拾うこと、報告と設定の案を
 * `.okloom/readiness.json` に書くこと、手元の作業ツリーと worktree の一覧を元のままにすることを確かめる。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import type { ReadinessFile } from "./readiness.ts";
import { runCli } from "./testing/cli-run.ts";
import { expectedDraftModes } from "./testing/enforce-draft.ts";

const workDir = mkdtempSync(join(tmpdir(), "okloom-init-commands-e2e-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

const { NODE_TEST_CONTEXT: _, ...baseEnv } = process.env;
// 偽のプロジェクトは依存を持たないので、npm ci にネットワークを使わせない
const env = {
  ...baseEnv,
  npm_config_offline: "true",
  npm_config_audit: "false",
  npm_config_fund: "false",
  npm_config_update_notifier: "false",
};

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function okloom(args: readonly string[], cwd: string) {
  const result = runCli(["init", ...args], {
    cwd,
    env,
  });
  return { ...result, code: result.status };
}

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

test("--commands は計画だけを示し、--run で一時的な worktree の中で動かして報告と設定の案を書く", () => {
  const repo = join(workDir, "repo");
  mkdirSync(repo);
  git(["init", "--quiet"], repo);
  git(["config", "user.name", "okloom-test"], repo);
  git(["config", "user.email", "okloom-test@example.invalid"], repo);
  git(["config", "commit.gpgsign", "false"], repo);
  write(repo, {
    "package.json": JSON.stringify(
      {
        name: "app",
        private: true,
        scripts: {
          typecheck: "node scripts/ok.cjs",
          lint: "node scripts/fail.cjs",
          test: "node scripts/flaky.cjs",
          e2e: "node scripts/e2e.cjs",
          format: "node scripts/ok.cjs --write",
          start: "node scripts/ok.cjs",
        },
      },
      null,
      2,
    ),
    "package-lock.json": JSON.stringify({
      name: "app",
      lockfileVersion: 3,
      requires: true,
      packages: { "": { name: "app" } },
    }),
    "scripts/ok.cjs": "process.exit(0);\n",
    "scripts/fail.cjs":
      "console.error('lint の誤り: ' + __filename + ' ' + require('node:os').homedir()); process.exit(1);\n",
    // 2 回目だけ落ちる（数えるファイルは worktree の中に作る）
    "scripts/flaky.cjs":
      "const fs = require('node:fs');\nconst n = fs.existsSync('.flaky-count') ? Number(fs.readFileSync('.flaky-count', 'utf8')) : 0;\nfs.writeFileSync('.flaky-count', String(n + 1));\nprocess.exit(n === 1 ? 1 : 0);\n",
    "scripts/e2e.cjs":
      "const fs = require('node:fs');\nfs.mkdirSync('reports', { recursive: true });\nfs.writeFileSync('reports/result.txt', 'ok');\n",
    ".github/workflows/ci.yml": [
      "on: push",
      "jobs:",
      "  check:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - run: npm ci",
      "      - run: okloom-no-such-tool format --check",
    ].join("\n"),
    ".gitignore": "node_modules/\n.flaky-count\nreports/\n",
  });
  git(["add", "-A"], repo);
  git(["commit", "--quiet", "-m", "初期"], repo);
  const worktreesBefore = git(["worktree", "list", "--porcelain"], repo);

  // 確定の前は断る
  assert.equal(okloom(["--root", repo], workDir).code, 0);
  const unconfirmed = okloom(["--root", repo, "--commands"], workDir);
  assert.equal(unconfirmed.code, 1, unconfirmed.detail);
  assert.match(unconfirmed.stderr, /まだ確定していません/, unconfirmed.detail);
  const confirmed = okloom(["--root", repo, "--confirm"], workDir);
  assert.equal(confirmed.code, 0, confirmed.detail);

  // 使い方の誤り
  assert.equal(okloom(["--root", repo, "--run"], workDir).code, 1);
  assert.equal(okloom(["--root", repo, "--commands", "--runs", "0"], workDir).code, 1);
  assert.equal(okloom(["--root", repo, "--commands", "--force"], workDir).code, 1);
  const tooLong = okloom(["--root", repo, "--commands", "--timeout", "86401"], workDir);
  assert.equal(tooLong.code, 1, tooLong.detail);
  assert.match(tooLong.stderr, /--timeout は 1 から 86400 までの整数/, tooLong.detail);

  // 手元だけの変更（コミットしていない）は worktree に入らない
  write(repo, { "scripts/ok.cjs": "process.exit(3);\n" });

  // 計画：どこで何を何回動かすかを示し、何も動かさず何も書かない
  const plan = okloom(["--root", repo, "--commands"], workDir);
  assert.equal(plan.code, 0, plan.detail);
  assert.match(plan.stdout, /動かす場所: 一時的な git worktree/, plan.detail);
  assert.match(
    plan.stdout,
    /手元にコミットしていない変更があるが、worktree には入らない/,
    plan.detail,
  );
  assert.match(plan.stdout, /setup {2}npm ci\n/, plan.detail);
  assert.match(plan.stdout, /check {2}npm run typecheck {2}×3/, plan.detail);
  assert.match(plan.stdout, /e2e {4}npm run e2e {2}×3/, plan.detail);
  assert.match(plan.stdout, /使わない: npm run format（ファイルを書き換えるので/, plan.detail);
  assert.match(plan.stdout, /まだ何も動かしていません/, plan.detail);
  assert.ok(!existsSync(join(repo, ".okloom", "readiness.json")));
  assert.ok(!existsSync(join(repo, ".flaky-count")));
  assert.ok(!existsSync(join(repo, "node_modules")));

  // 時間の上限は既定（600 秒）のまま。ここで動かすコマンドはどれもすぐ終わるので、負荷で遅くなっても
  // 時間切れにならない。時間切れの見分けは、下の別のプロジェクトで確かめる
  const run = okloom(["--root", repo, "--commands", "--run", "--runs", "2"], workDir);
  assert.equal(run.code, 0, run.detail);
  const worktree = /^worktree: (.+)$/m.exec(run.stdout)?.[1];
  assert.ok(worktree !== undefined, run.detail);
  assert.ok(!existsSync(worktree), "一時的な worktree は消す");
  assert.equal(git(["worktree", "list", "--porcelain"], repo), worktreesBefore);
  assert.match(run.stdout, /不安定 {2}npm run test（通る→落ちる）/, run.detail);
  assert.match(run.stdout, /\.okloom\/readiness\.json に書きました/, run.detail);

  const report: ReadinessFile = JSON.parse(
    readFileSync(join(repo, ".okloom", "readiness.json"), "utf8"),
  );
  assert.equal(report.location.commit, git(["rev-parse", "HEAD"], repo));
  assert.equal(report.location.uncommittedChanges, true);
  assert.equal(report.runs, 2);
  const [project] = report.projects;
  assert.ok(project !== undefined);
  assert.deepEqual(
    project.commands.map((c) => [c.stage, c.command, c.verdict, c.outcomes.length]),
    [
      ["setup", "npm ci", "pass", 1],
      ["check", "npm run typecheck", "pass", 2],
      ["check", "npm run lint", "fail", 2],
      ["check", "npm run test", "flaky", 2],
      ["check", "okloom-no-such-tool format --check", "missing", 1],
      ["e2e", "npm run e2e", "pass", 2],
    ],
  );
  assert.deepEqual(project.commands.at(-1)?.evidence, ["reports/"]);
  assert.deepEqual(project.criteria, {
    checkPasses: false,
    e2ePasses: true,
    evalSet: false,
  });
  assert.deepEqual(
    project.gaps.map((g) => g.kind),
    ["check-not-passing", "flaky", "eval-set-missing", "tests-missing"],
  );
  // enforce の確かめは srt の効く環境でだけ通る。環境ごとの期待値は expectedDraftModes（#420）
  const modes = expectedDraftModes(project, workDir, run.detail);
  assert.deepEqual(project.config, {
    version: 1,
    setup: ["npm ci"],
    check: { commands: ["npm run typecheck"] },
    e2e: { commands: ["npm run e2e"], evidence: ["reports/"] },
    protectedPaths: ["package-lock.json", "package.json"],
    issueLabels: ["okloom"],
    maxFailures: 3,
    approval: { maxChangedFiles: 10, maxChangedLines: 300 },
    profile: "agile",
    ...(modes === undefined ? {} : { modes }),
  });
  assert.deepEqual(project.configProblems, []);
  // コミットするファイルなので、出力の中の手元のパスは直す（#447）
  const lint = project.commands.find((c) => c.command === "npm run lint");
  assert.match(lint?.attempts[0]?.outputTail ?? "", /lint の誤り: scripts[\\/]fail\.cjs ~/);
  for (const path of [homedir(), worktree]) {
    assert.ok(!JSON.stringify(report).includes(JSON.stringify(path).slice(1, -1)), run.detail);
  }

  // 手元に書いたのは .okloom/ の下だけで、動かしたコマンドの跡は残らない
  assert.equal(
    git(["status", "--porcelain", "--untracked-files=all"], repo),
    ["M scripts/ok.cjs", "?? .okloom/readiness.json", "?? .okloom/stack.json"].join("\n"),
  );
  assert.ok(!existsSync(join(repo, "reports")));
  assert.ok(!existsSync(join(repo, "node_modules")));
});

test("--commands --run は、上限の時間を過ぎたコマンドを時間切れと見分ける", () => {
  // 終わらないコマンドだけを持つプロジェクトを、短い上限で動かす。終わらないものは負荷に関係なく時間切れに
  // なる。lock ファイルを置かず、依存のインストール（npm ci）を候補にしないので、短い上限で落ちるものはない
  const repo = join(workDir, "slow");
  mkdirSync(repo);
  git(["init", "--quiet"], repo);
  git(["config", "user.name", "okloom-test"], repo);
  git(["config", "user.email", "okloom-test@example.invalid"], repo);
  git(["config", "commit.gpgsign", "false"], repo);
  write(repo, {
    "package.json": JSON.stringify(
      { name: "slow", private: true, scripts: { test: "node scripts/slow.cjs" } },
      null,
      2,
    ),
    "scripts/slow.cjs": "setTimeout(() => {}, 60_000);\n",
  });
  git(["add", "-A"], repo);
  git(["commit", "--quiet", "-m", "初期"], repo);
  assert.equal(okloom(["--root", repo], workDir).code, 0);
  const confirmed = okloom(["--root", repo, "--confirm"], workDir);
  assert.equal(confirmed.code, 0, confirmed.detail);

  const run = okloom(
    ["--root", repo, "--commands", "--run", "--runs", "1", "--timeout", "1"],
    workDir,
  );
  assert.equal(run.code, 0, run.detail);
  const report: ReadinessFile = JSON.parse(
    readFileSync(join(repo, ".okloom", "readiness.json"), "utf8"),
  );
  assert.equal(report.timeoutSeconds, 1);
  assert.deepEqual(
    report.projects[0]?.commands.map((c) => [c.stage, c.command, c.verdict, c.outcomes]),
    [["check", "npm run test", "timeout", ["timeout"]]],
  );
});

test("--commands --run は、既定と違う --timeout を設定の案に入れ、設定と違う上限で確かめるときは知らせる（#410）", () => {
  const repo = join(workDir, "timeout-draft");
  mkdirSync(repo);
  git(["init", "--quiet"], repo);
  git(["config", "user.name", "okloom-test"], repo);
  git(["config", "user.email", "okloom-test@example.invalid"], repo);
  git(["config", "commit.gpgsign", "false"], repo);
  write(repo, {
    "package.json": JSON.stringify(
      { name: "draft", private: true, scripts: { test: "node scripts/ok.cjs" } },
      null,
      2,
    ),
    "scripts/ok.cjs": "",
  });
  git(["add", "-A"], repo);
  git(["commit", "--quiet", "-m", "初期"], repo);
  assert.equal(okloom(["--root", repo], workDir).code, 0);
  assert.equal(okloom(["--root", repo, "--confirm"], workDir).code, 0);

  const run = okloom(
    ["--root", repo, "--commands", "--run", "--runs", "1", "--timeout", "1800"],
    workDir,
  );
  assert.equal(run.code, 0, run.detail);
  const report: ReadinessFile = JSON.parse(
    readFileSync(join(repo, ".okloom", "readiness.json"), "utf8"),
  );
  assert.equal(report.projects[0]?.config.commandTimeoutSeconds, 1800);
  assert.match(run.stdout, /検証の時間の目安: 1 回の試行で/, run.detail);

  write(repo, {
    ".okloom/config.json": JSON.stringify({
      version: 1,
      check: { commands: ["npm test"] },
      e2e: { commands: ["npm run e2e"], evidence: ["out/"] },
      issueLabels: ["okloom"],
      commandTimeoutSeconds: 1800,
    }),
  });
  const plan = okloom(["--root", repo, "--commands"], workDir);
  assert.match(plan.stdout, /commandTimeoutSeconds は 1800 秒.*--timeout 1800/, plan.detail);
  const same = okloom(["--root", repo, "--commands", "--timeout", "1800"], workDir);
  assert.doesNotMatch(same.stdout, /メモ: .*commandTimeoutSeconds/, same.detail);
});
