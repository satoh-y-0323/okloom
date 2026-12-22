/**
 * ビルドした CLI（dist/okloom.js）の `okloom ready` を、偽のプロジェクトの git リポジトリで動かす。
 * `okloom init`・`--confirm`・`--commands --run` で作った本物の報告を材料に、評価セットがないと準備完了でないこと、
 * 事例を置いてコミットすると準備完了になること（報告が古いことは添え書きにする）、設定のコマンドが報告で動いて
 * いなければ準備完了でないこと、ベースのコミットのない事例を見分けること、何も書かないことを確かめる。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import type { ReadinessFile } from "./readiness.ts";
import type { ReadyResult } from "./ready.ts";
import { runCli } from "./testing/cli-run.ts";

const workDir = mkdtempSync(join(tmpdir(), "okloom-ready-e2e-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

const { NODE_TEST_CONTEXT: _, ...baseEnv } = process.env;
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
  const result = runCli(args, { cwd, env });
  return { ...result, code: result.status };
}

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

function commit(repo: string, message: string): string {
  git(["add", "-A"], repo);
  git(["commit", "--quiet", "-m", message], repo);
  return git(["rev-parse", "HEAD"], repo);
}

test("okloom ready：報告と評価セットから、条件ごとの合否と根拠を出す", () => {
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
        scripts: { check: "node scripts/ok.cjs", e2e: "node scripts/e2e.cjs" },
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
    "scripts/e2e.cjs":
      "const fs = require('node:fs');\nfs.mkdirSync('reports', { recursive: true });\nfs.writeFileSync('reports/e2e.txt', 'ok');\n",
    ".gitignore": "node_modules/\nreports/\n.okloom/stack.json\n.okloom/readiness.json\n",
  });
  const base = commit(repo, "初期");

  // 報告がなければ判定できない
  const noReport = okloom(["ready", "--root", repo], workDir);
  assert.equal(noReport.code, 1, noReport.detail);
  assert.match(
    noReport.stderr,
    /\.okloom\/readiness\.json がありません（okloom init --commands --run で作る）/,
    noReport.detail,
  );

  assert.equal(okloom(["init", "--root", repo], workDir).code, 0);
  assert.equal(okloom(["init", "--root", repo, "--confirm"], workDir).code, 0);
  const run = okloom(["init", "--root", repo, "--commands", "--run", "--runs", "1"], workDir);
  assert.equal(run.code, 0, run.detail);
  assert.match(run.stdout, /評価セットがある ×/, run.detail);
  const report: ReadinessFile = JSON.parse(
    readFileSync(join(repo, ".okloom", "readiness.json"), "utf8"),
  );
  assert.equal(report.version, 2);
  assert.deepEqual(report.projects[0]?.criteria, {
    checkPasses: true,
    e2ePasses: true,
    evalSet: false,
  });
  assert.ok(report.projects[0]?.gaps.some((g) => g.kind === "eval-set-missing"));

  const missing = okloom(["ready", "--root", repo], workDir);
  assert.equal(missing.code, 1, missing.detail);
  assert.match(missing.stdout, /^プロジェクト \.: 準備完了でない$/m, missing.detail);
  assert.match(
    missing.stdout,
    /^ {2}○ チェックが通る\n.*\n {6}npm run check: 通る（1 回）$/m,
    missing.detail,
  );
  assert.match(missing.stdout, /^ {6}npm run e2e: 通る（1 回）、証拠 reports\/$/m, missing.detail);
  assert.match(
    missing.stdout,
    /^ {2}× 評価セットがある\n {6}\.okloom\/evals\/ がありません$/m,
    missing.detail,
  );

  // 事例を置いてコミットすると準備完了（報告は前のコミットのものなので、添え書きが出る）
  write(repo, {
    ".okloom/evals/first/case.json": JSON.stringify({
      version: 1,
      title: "最初の事例",
      base,
      expect: "solved",
      checks: [{ kind: "command", command: "npm run check", exitCode: 0 }],
      tags: [],
    }),
    ".okloom/evals/first/issue.md": "## ゴール\nなにかを足す\n",
  });
  commit(repo, "評価セット");
  const before = git(["status", "--porcelain", "--ignored"], repo);
  const ready = okloom(["ready", "--root", repo], workDir);
  assert.equal(ready.code, 0, ready.detail);
  assert.match(ready.stdout, /^プロジェクト \.: 準備完了$/m, ready.detail);
  assert.match(
    ready.stdout,
    /^ {2}○ 評価セットがある\n {6}\.okloom\/evals\/ に 1 件（解けるはず 1・人に回るはず 0）: first$/m,
    ready.detail,
  );
  assert.match(
    ready.stdout,
    /^ {2}メモ: チェックと E2E の結果は、コミット [0-9a-f]{12} で動かしたもの/m,
    ready.detail,
  );
  assert.match(ready.stdout, /すべてのプロジェクトが準備完了です。/, ready.detail);
  assert.equal(git(["status", "--porcelain", "--ignored"], repo), before, "何も書かない");

  const json = okloom(["ready", "--root", repo, "--json"], workDir);
  assert.equal(json.code, 0, json.detail);
  const result: ReadyResult = JSON.parse(json.stdout);
  assert.equal(result.ready, true);
  assert.deepEqual(
    result.projects.map((p) => [p.path, p.check.ok, p.e2e.ok, p.evalSet.ok]),
    [[".", true, true, true]],
  );

  // 設定があれば、設定のコマンドが報告で通ったかを見る
  write(repo, {
    ".okloom/config.json": JSON.stringify({
      version: 1,
      setup: ["npm ci"],
      check: { commands: ["npm run check", "npm run lint"] },
      e2e: { commands: ["npm run e2e"], evidence: ["reports/"] },
      protectedPaths: [],
      issueLabels: ["okloom"],
    }),
  });
  const configured = okloom(["ready", "--root", repo], workDir);
  assert.equal(configured.code, 1, configured.detail);
  assert.match(
    configured.stdout,
    /^ {2}× チェックが通る\n {6}npm run check: 通る（1 回）\n {6}npm run lint: 報告で動かしていない（設定にだけある）$/m,
    configured.detail,
  );
  assert.match(configured.stdout, /^ {2}○ E2E が 1 本以上通る$/m, configured.detail);

  // ベースのコミットがリポジトリにない事例は使えない
  write(repo, {
    ".okloom/config.json": JSON.stringify({
      version: 1,
      check: { commands: ["npm run check"] },
      e2e: { commands: ["npm run e2e"], evidence: ["reports/"] },
      protectedPaths: [],
      issueLabels: ["okloom"],
    }),
    ".okloom/evals/second/case.json": JSON.stringify({
      version: 1,
      title: "2 件目",
      base: "f".repeat(40),
      expect: "escalated",
      checks: [],
      tags: [],
    }),
    ".okloom/evals/second/issue.md": "本文\n",
  });
  const unknownBase = okloom(["ready", "--root", repo], workDir);
  assert.equal(unknownBase.code, 1, unknownBase.detail);
  // サンドボックスが off なら srt の有無は 1 行だけ。off でないのに版の合う srt がなければ、入れ方まで示す（#374）
  assert.match(
    unknownBase.stdout,
    /^サンドボックス（modes\.sandbox。いまは off）: sandbox-runtime は.*\n$/m,
    unknownBase.detail,
  );
  assert.doesNotMatch(unknownBase.stdout, /npm install/, unknownBase.detail);
  const configPath = join(repo, ".okloom", "config.json");
  const observing = JSON.parse(readFileSync(configPath, "utf8"));
  writeFileSync(configPath, JSON.stringify({ ...observing, modes: { sandbox: "observe" } }));
  const used = okloom(["ready", "--root", repo], workDir);
  const usedJson = okloom(["ready", "--root", repo, "--json"], workDir);
  const { installed, required } = JSON.parse(usedJson.stdout).sandbox.srt;
  assert.match(used.stdout, /^サンドボックスの sandbox-runtime（/m, used.detail);
  assert.equal(used.stdout.includes("npm install"), installed !== required, used.detail);
  assert.match(unknownBase.stdout, /^ {2}○ チェックが通る$/m, unknownBase.detail);
  assert.match(
    unknownBase.stdout,
    /^ {6}事例 second: base: コミット f{40} がリポジトリにありません/m,
    unknownBase.detail,
  );
});

test("okloom ready：知らないオプションは断り、--help で説明を出す", () => {
  const bad = okloom(["ready", "--nope"], workDir);
  assert.equal(bad.code, 1, bad.detail);
  assert.match(bad.stderr, /使い方: okloom ready/, bad.detail);
  const help = okloom(["ready", "--help"], workDir);
  assert.equal(help.code, 0, help.detail);
  assert.match(help.stdout, /準備完了の条件/, help.detail);
  const all = okloom(["--help"], workDir);
  assert.match(all.stdout, /^ {2}ready /m, all.detail);
});
