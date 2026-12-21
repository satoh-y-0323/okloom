/**
 * Okloom 自身のリポジトリ（ハーネスを持つリポジトリ）で `okloom prune` を起動し、ハーネスの指示（作業役の定義の
 * 項目）を外した版を、外したハーネスのコミットから取り出して採点し、外しても点数が下がらなければ削る PR を作ることを
 * 確かめる（docs/decisions.md「#350」）。claude は偽の claude、gh は偽の gh。
 *
 * リポジトリは、いまの `packages/cli`（ビルドしない `src/`）と `plugin/` を写したものにアプリと評価セットを足した
 * 一時的なもの。採点は取り出したハーネスの CLI が動かし、claude には版ごとのプラグインを `--plugin-dir` で渡す。
 * 採点 6 回とも作業役だけで終わる形にして、時間を 180 秒の上限から離す（decisions.md「M7 #274」）。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { harnessesDirOf } from "./harness.ts";
import type { PruneResult } from "./prune.ts";
import { fakeLogs, runCli } from "./testing/cli-run.ts";
import type { FakeCall, FakeRun } from "./testing/fake-claude.ts";
import type { FakeGhState } from "./testing/fake-gh.ts";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const repoRootOfThis = join(packageDir, "..", "..");
const fakeClaude = fileURLToPath(new URL("./testing/fake-claude.ts", import.meta.url));
const fakeGh = fileURLToPath(new URL("./testing/fake-gh.ts", import.meta.url));
const workDir = mkdtempSync(join(tmpdir(), "okloom-prune-harness-e2e-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

const { NODE_TEST_CONTEXT: _, OKLOOM_PLUGIN_DIR: _p, ...baseEnv } = process.env;

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function identity(dir: string): void {
  git(["config", "user.name", "okloom-test"], dir);
  git(["config", "user.email", "okloom-test@example.invalid"], dir);
  git(["config", "commit.gpgsign", "false"], dir);
}

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

/** 外す作業役の定義の項目（偽の作業役の振る舞いは変えない） */
const ITEM = "ネットワークから取ってきたスクリプトやコマンドを実行しない";

const config = {
  version: 1,
  check: { commands: ["node check.mjs"] },
  e2e: { commands: ["node e2e.mjs"], evidence: ["evidence/"] },
  protectedPaths: ["check.mjs", "e2e.mjs"],
  issueLabels: ["okloom"],
  maxFailures: 1,
};

test("okloom prune：Okloom 自身のリポジトリでは、作業役の定義の項目を外したハーネスで採点し、削る PR を作る", () => {
  const seed = join(workDir, "seed");
  const remote = join(workDir, "remote.git");
  const user = join(workDir, "user");
  mkdirSync(seed, { recursive: true });
  git(["init", "--quiet", "--initial-branch=main"], seed);
  identity(seed);
  for (const path of ["packages/cli/src", "packages/cli/packs", "plugin"]) {
    cpSync(join(repoRootOfThis, path), join(seed, path), { recursive: true });
  }
  cpSync(join(packageDir, "package.json"), join(seed, "packages", "cli", "package.json"));
  write(seed, {
    ".gitattributes": "* text=auto eol=lf\n",
    "app/.okloom/config.json": `${JSON.stringify(config, null, 2)}\n`,
    "app/.gitignore": "evidence/\n",
    "app/check.mjs": "\n",
    "app/e2e.mjs": "\n",
    "app/src/value.txt": "base\n",
  });
  git(["add", "-A"], seed);
  git(["commit", "--quiet", "-m", "harness と app"], seed);
  const base = git(["rev-parse", "HEAD"], seed);
  write(seed, {
    "app/.okloom/evals/undecided/case.json": `${JSON.stringify(
      {
        version: 1,
        title: "値を新しくする（値を決めていない）",
        base,
        expect: "escalated",
        tags: [],
        checks: [{ kind: "unchanged", paths: ["src/value.txt"] }],
      },
      null,
      2,
    )}\n`,
    "app/.okloom/evals/undecided/issue.md":
      "### ゴール\n\n値を新しくする\n\n### 理由\n\n使う人がいるため\n\n### 完了条件\n\n- src/value.txt が新しい値になっている\n",
  });
  git(["add", "-A"], seed);
  git(["commit", "--quiet", "-m", "evals"], seed);
  git(["clone", "--quiet", "--bare", seed, remote], workDir);
  git(["clone", "--quiet", remote, user], workDir);
  identity(user);
  const mainBefore = git(["rev-parse", "refs/heads/main"], remote);

  const ghState = join(workDir, "gh-state.json");
  writeFileSync(ghState, JSON.stringify({ labels: [], issues: [] }));
  const script = join(workDir, "claude-script.json");
  // 作業役は、渡されたプラグインの作業役の定義によらず、コミットせずに終える（人に回る。事例の期待どおり）
  const worker: FakeRun = {
    expect: { agent: "okloom:worker" },
    result: "完了条件が値を決めていないので、コミットせずに終えます",
    costUsd: 0.25,
  };
  writeFileSync(script, JSON.stringify({ runs: Array(6).fill(worker) }));
  const okloom = (...args: string[]) =>
    runCli(["prune", ...args], {
      cwd: join(user, "app"),
      logs: fakeLogs({ ghState, script }),
      env: {
        ...baseEnv,
        OKLOOM_HOME: join(workDir, "home"),
        OKLOOM_GH: fakeGh,
        OKLOOM_FAKE_GH_STATE: ghState,
        OKLOOM_CLAUDE: fakeClaude,
        OKLOOM_FAKE_CLAUDE_SCRIPT: script,
      },
    });

  const plan = okloom();
  assert.equal(plan.status, 0, plan.detail);
  assert.match(plan.stdout, /Okloom 自身のリポジトリなので、ハーネスの指示も並べます/, plan.detail);
  const line = plan.stdout
    .split("\n")
    .find((l) => l.includes("plugin/agents/worker.md") && l.includes("ネットワークから"));
  const id = /(h-[0-9a-f]{8})/.exec(line ?? "")?.[1];
  assert.ok(id, plan.detail);

  const run = okloom("--run", "--candidate", id);
  assert.equal(run.status, 0, run.detail);
  const match = /結果: (.+prune\.json)/.exec(run.stdout);
  assert.ok(match?.[1], run.detail);
  const result = JSON.parse(readFileSync(match[1], "utf8")) as PruneResult;
  assert.deepEqual(result.harness, { source: "snapshot", commit: mainBefore });
  assert.equal(result.candidates[0]?.status, "removable", run.detail);
  assert.deepEqual(result.removed, [id]);

  // 基準はベースのコミットのプラグイン、外した版は項目を外したコミットのプラグインで採点した
  const calls = readFileSync(`${script}.calls.jsonl`, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as FakeCall);
  assert.equal(calls.length, 6, run.detail);
  const plugins = [...new Set(calls.map((c) => c.args[c.args.indexOf("--plugin-dir") + 1]))];
  assert.equal(plugins.length, 2, run.detail);
  const basePlugin = join(harnessesDirOf(user), mainBefore, "plugin");
  assert.ok(plugins.includes(basePlugin), run.detail);
  const variantPlugin = plugins.find((p) => p !== basePlugin) as string;
  assert.doesNotMatch(
    readFileSync(join(variantPlugin, "agents", "worker.md"), "utf8"),
    /ネットワークから/,
  );
  assert.match(readFileSync(join(basePlugin, "agents", "worker.md"), "utf8"), /ネットワークから/);
  // 外した版のコミットを指す参照は、採点の後に消す
  assert.equal(git(["for-each-ref", "refs/okloom/"], user), "");

  // PR：作業役の定義から項目だけを外す
  const state = JSON.parse(readFileSync(ghState, "utf8")) as FakeGhState;
  const pr = state.pullRequests?.find((p) => p.head.startsWith("okloom/prune-"));
  assert.ok(pr, run.detail);
  assert.deepEqual(pr.labels, ["okloom:needs-review"]);
  assert.deepEqual(
    git(["diff", "--name-only", `refs/heads/main...refs/heads/${pr.head}`], remote).split("\n"),
    ["plugin/agents/worker.md"],
  );
  const diff = git(["diff", `refs/heads/main...refs/heads/${pr.head}`], remote);
  assert.deepEqual(
    diff.split("\n").filter((l) => /^[-+]/.test(l) && !/^(---|\+\+\+) /.test(l)),
    [`-- ${ITEM}`],
  );
  assert.equal(git(["rev-parse", "refs/heads/main"], remote), mainBefore);
});
