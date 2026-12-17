/**
 * `okloom compare` の E2E（compare*.e2e.test.ts）の共通の準備。読み込んだテストのファイルごとに、一時ディレクトリに
 * ハーネスのリポジトリ（観察モードに対応する前・旧・新の 3 つのコミット）を作り、テストごとに別のプロジェクトの
 * リポジトリ（アプリと評価セット）を作って、偽の claude と偽の gh で `okloom compare` を動かす道具を返す。
 *
 * 比較 1 回は採点の数だけ CLI を起動し、採点ごとに git とジョブの見張り役（Windows の PowerShell）を何十回も起動する。
 * Windows でほかのテストと並べると起動 1 回ずつが数倍遅くなるので、E2E は回ごとの順番の入れ替えを確かめられる
 * 最小の形（事例 fix だけを 2 回）で動かし、途中で止めて続ける比較は別のファイルにする（decisions.md「M7 #274」）。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after } from "node:test";
import { fileURLToPath } from "node:url";
import type { CompareResult } from "../compare.ts";
import { harnessesDirOf } from "../harness.ts";
import { type CliRun, fakeLogs, runCli, type StartedCli, startCli } from "./cli-run.ts";
import type { FakeCall, FakeRun } from "./fake-claude.ts";

export const packageDir = fileURLToPath(new URL("../..", import.meta.url));
const repoRootOfThis = join(packageDir, "..", "..");
const fakeClaude = fileURLToPath(new URL("./fake-claude.ts", import.meta.url));
const fakeGh = fileURLToPath(new URL("./fake-gh.ts", import.meta.url));
export const workDir = mkdtempSync(join(tmpdir(), "okloom-compare-e2e-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

// node --test の子だと分かる環境変数を、ゲートが動かすコマンドに渡さない
const { NODE_TEST_CONTEXT: _, OKLOOM_PLUGIN_DIR: _p, ...baseEnv } = process.env;

export function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

export function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(["init", "--quiet", "--initial-branch=main"], dir);
  git(["config", "user.name", "okloom-test"], dir);
  git(["config", "user.email", "okloom-test@example.invalid"], dir);
  git(["config", "commit.gpgsign", "false"], dir);
}

export function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

// ---- ハーネスのリポジトリ：観察モードに対応する前のコミット・旧・新 ----
export const harnessRepo = join(workDir, "okloom");
initRepo(harnessRepo);
write(harnessRepo, { "README.md": "観察モードに対応する前\n" });
git(["add", "-A"], harnessRepo);
git(["commit", "--quiet", "-m", "対応する前"], harnessRepo);
export const unsupported = git(["rev-parse", "HEAD"], harnessRepo);
for (const path of ["packages/cli/src", "packages/cli/packs", "plugin"]) {
  cpSync(join(repoRootOfThis, path), join(harnessRepo, path), { recursive: true });
}
cpSync(join(packageDir, "package.json"), join(harnessRepo, "packages", "cli", "package.json"));
write(harnessRepo, { ".gitattributes": "* text=auto eol=lf\n" });
git(["add", "-A"], harnessRepo);
git(["commit", "--quiet", "-m", "旧"], harnessRepo);
export const oldCommit = git(["rev-parse", "HEAD"], harnessRepo);
git(["tag", "old"], harnessRepo);
export const workerMd = join(harnessRepo, "plugin", "agents", "worker.md");
writeFileSync(workerMd, `${readFileSync(workerMd, "utf8")}\n新の作業役で足した一文。\n`);
git(["commit", "--quiet", "-am", "新：作業役の定義を変える"], harnessRepo);
export const newCommit = git(["rev-parse", "HEAD"], harnessRepo);
git(["tag", "new"], harnessRepo);

// ---- プロジェクトのリポジトリ：アプリと評価セット（テストごとに作る） ----
const config = {
  version: 1,
  check: { commands: ["node check.mjs"] },
  e2e: { commands: ["node e2e.mjs"], evidence: ["evidence/"] },
  protectedPaths: ["check.mjs", "e2e.mjs"],
  issueLabels: ["okloom"],
  maxFailures: 2,
};
const body =
  "### ゴール\n\n値を ok にする\n\n### 理由\n\n使う人がいるため\n\n### 完了条件\n\n- src/value.txt が ok になっている\n";
const cases: Record<string, { expect: string; checks: unknown[] }> = {
  // 解く事例：command の出力で確かめる
  fix: {
    expect: "solved",
    checks: [{ kind: "command", command: "node show.mjs", exitCode: 0, stdout: "ok\n" }],
  },
  // もう片付いている事例：--case で外されることを確かめる
  keep: { expect: "escalated", checks: [{ kind: "unchanged", paths: ["src/value.txt"] }] },
};

/** アプリと評価セットを持つプロジェクトのリポジトリを、テストごとに別の場所に作る */
function makeProject(repo: string): void {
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
  for (const [id, c] of Object.entries(cases)) {
    write(repo, {
      [`app/.okloom/evals/${id}/case.json`]: `${JSON.stringify({ version: 1, title: `事例 ${id}`, base, tags: [], ...c }, null, 2)}\n`,
      [`app/.okloom/evals/${id}/issue.md`]: body,
    });
  }
  git(["add", "-A"], repo);
  git(["commit", "--quiet", "-m", "evals"], repo);
}
const home = join(workDir, "home");

export function worker(value: string): FakeRun {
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
export const evaluator: FakeRun = {
  expect: { agent: "okloom:evaluator" },
  structuredOutput: {
    criteria: [{ index: 1, result: "pass", reason: "満たしている", evidence: ["src/value.txt"] }],
    concerns: [],
    summary: "満たしている",
  },
  costUsd: 0.25,
};
/** 事例 fix だけの 1 回の採点で、作業役が fix に書く値 */
export const evalRuns = (value: string): FakeRun[] => [worker(value), evaluator];

export function scenario(name: string, runs: FakeRun[]) {
  const dir = join(workDir, name);
  mkdirSync(dir, { recursive: true });
  const repo = join(dir, "repo");
  makeProject(repo);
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
    repo,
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

export const pluginDirOf = (commit: string): string =>
  join(harnessesDirOf(harnessRepo), commit, "plugin");
export const pluginArg = (call: FakeCall): string | undefined =>
  call.args[call.args.indexOf("--plugin-dir") + 1];

export function compareResultOf(stdout: string): CompareResult {
  const match = /結果: (.+compare\.json)/.exec(stdout);
  assert.ok(match?.[1], stdout);
  return JSON.parse(readFileSync(match[1], "utf8")) as CompareResult;
}

/** 回帰の比較（旧は fix を解き、新は解けない。事例 fix を 2 回）の結果で、最後まで動かしても続けても同じもの */
export function assertRegression(json: CompareResult, detail: string): void {
  assert.equal(json.version, 5, detail);
  assert.equal(json.pack, null);
  assert.equal(json.projectDir, "app");
  assert.equal(json.old.commit, oldCommit);
  assert.equal(json.new.commit, newCommit);
  // 回ごとに順番を入れ替える
  assert.deepEqual(json.order, [
    ["old", "new"],
    ["new", "old"],
  ]);
  assert.deepEqual(
    json.cases.map((c) => [c.id, c.old.matched, c.new.matched, c.change]),
    [["fix", 2, 0, "regression"]],
  );
  assert.deepEqual(json.regressions, ["fix"]);
  assert.equal(json.old.matched, 2);
  assert.equal(json.new.matched, 0);
  assert.equal(json.old.evalIds.length, 2);
  assert.equal(json.new.evalIds.length, 2);
  assert.ok(Math.abs(json.old.costUsd - 0.75 * 2) < 1e-9);
  // 2 回ずつで全部合う・全部合わないの片側の Fisher の正確検定は 1/6（3 回の 0.05 は単体テストで確かめる）
  assert.ok(Math.abs((json.cases[0]?.pValue ?? 0) - 1 / 6) < 1e-9);
  assert.equal(json.significance.enoughRepeat, false);
  assert.equal(json.verdict.decision, "reject");
}
