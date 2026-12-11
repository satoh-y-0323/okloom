/**
 * ビルドした CLI（dist/okloom.js）で、`okloom init` から PR までを通しで確かめる（偽の claude と偽の gh）。
 * 検出・確定・コマンドを動かした報告・現在の動作の記録を作り、`--project-layer` は計画だけで何も書かないこと、
 * `--run` で一時的な worktree に作業ブランチを作って生成物と材料をコミットし、push して `okloom:needs-review` の
 * PR を作ること、手元の作業ツリーとブランチを変えないこと、既存の CLAUDE.md は書き換えずに案と差分を出すこと、
 * claude の下書きの形が違えば何も push しないことを確かめる。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkSkillFile } from "./project-layer.ts";
import type { ReadinessFile } from "./readiness.ts";
import type { FakeCall, FakeScript } from "./testing/fake-claude.ts";
import type { FakeGhState } from "./testing/fake-gh.ts";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const entry = join(packageDir, "dist", "okloom.js");
const fakeClaude = fileURLToPath(new URL("./testing/fake-claude.ts", import.meta.url));
const fakeGh = fileURLToPath(new URL("./testing/fake-gh.ts", import.meta.url));
const workDir = mkdtempSync(join(tmpdir(), "okloom-project-layer-e2e-"));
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

function okloom(args: readonly string[], cwd: string, extraEnv: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [entry, "init", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...env, ...extraEnv },
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

function script(name: string, value: FakeScript): string {
  const path = join(workDir, `${name}.json`);
  writeFileSync(path, JSON.stringify(value));
  return path;
}

function calls(scriptPath: string): FakeCall[] {
  const file = `${scriptPath}.calls.jsonl`;
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as FakeCall)
    .filter((call) => !call.args.includes("--version"));
}

function ghState(path: string): FakeGhState {
  return JSON.parse(readFileSync(path, "utf8")) as FakeGhState;
}

const draft = {
  projects: [
    {
      path: ".",
      overview: "CSV の行数を数えて表示する小さな CLI。入力のファイルを引数で受け取る。",
      map: [
        { path: "bin/", description: "CLI の入口" },
        { path: "package.json", description: "scripts（check・e2e）と bin の定義" },
        { path: "scripts/e2e.cjs", description: "E2E。CLI を起動して結果を test-results/ に書く" },
      ],
      verify: {
        kinds: ["cli"],
        perspectives: [
          { target: "app --help", check: "使い方を表示して終了コード 0 で終わる" },
          { target: "app <ファイル>", check: "行数を標準出力に 1 行で出す" },
        ],
      },
    },
  ],
};

/** origin（bare）と、それを clone した利用者のリポジトリを作り、init の材料（stack・readiness）まで作る */
function setUp(name: string) {
  const origin = join(workDir, `${name}-origin.git`);
  const repo = join(workDir, name);
  git(["init", "--quiet", "--bare", "--initial-branch=main", origin], workDir);
  mkdirSync(repo);
  git(["init", "--quiet", "--initial-branch=main"], repo);
  git(["config", "user.name", "okloom-test"], repo);
  git(["config", "user.email", "okloom-test@example.invalid"], repo);
  git(["config", "commit.gpgsign", "false"], repo);
  write(repo, {
    "package.json": JSON.stringify(
      {
        name: "app",
        private: true,
        bin: { app: "bin/app.js" },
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
    "bin/app.js":
      "#!/usr/bin/env node\nconsole.log(process.argv.length > 2 ? '1' : 'usage: app <file>');\n",
    "scripts/ok.cjs": "process.exit(0);\n",
    "scripts/e2e.cjs":
      "const fs = require('node:fs');\nfs.mkdirSync('test-results', { recursive: true });\nfs.writeFileSync('test-results/result.txt', 'ok');\n",
    ".gitignore": "node_modules/\ntest-results/\n",
  });
  git(["add", "-A"], repo);
  git(["commit", "--quiet", "-m", "first"], repo);
  git(["remote", "add", "origin", origin], repo);
  git(["push", "--quiet", "-u", "origin", "main"], repo);
  git(["remote", "set-head", "origin", "main"], repo);

  assert.equal(okloom([], repo).code, 0);
  const confirmed = okloom(["--confirm"], repo);
  assert.equal(confirmed.code, 0, confirmed.stderr);
  const commands = okloom(["--commands", "--run", "--runs", "1"], repo);
  assert.equal(commands.code, 0, commands.stderr + commands.stdout);
  const readiness = JSON.parse(
    readFileSync(join(repo, ".okloom/readiness.json"), "utf8"),
  ) as ReadinessFile;

  const state = join(workDir, `${name}-gh.json`);
  writeFileSync(state, JSON.stringify({ labels: [], issues: [] } satisfies FakeGhState));
  return { origin, repo, readiness, state };
}

function snapshotLocal(repo: string) {
  return {
    branch: git(["rev-parse", "--abbrev-ref", "HEAD"], repo),
    head: git(["rev-parse", "HEAD"], repo),
    status: git(["status", "--porcelain", "--untracked-files=all"], repo),
    worktrees: git(["worktree", "list"], repo),
    branches: git(["branch", "--list"], repo),
  };
}

test("init から PR まで：計画だけでは何も書かず、--run で作業ブランチと okloom:needs-review の PR を作る", () => {
  const { origin, repo, readiness, state } = setUp("plain");
  const before = snapshotLocal(repo);

  const plan = okloom(["--project-layer"], repo);
  assert.equal(plan.code, 0, plan.stderr);
  assert.match(plan.stdout, /CLAUDE\.md：claude の下書き/);
  assert.match(plan.stdout, /\.claude\/skills\/verify\/SKILL\.md/);
  assert.match(plan.stdout, /\.okloom\/config\.json：決定論/);
  assert.match(plan.stdout, /新しく置く/);
  assert.match(plan.stdout, /origin\/main/);
  assert.match(plan.stdout, /何も書いていません/);
  assert.deepEqual(snapshotLocal(repo), before);

  const claudeScript = script("plain-claude", {
    runs: [
      {
        expect: { promptIncludes: ["プロジェクト層の下書き", "npm run check", "npm run e2e"] },
        structuredOutput: draft,
        costUsd: 0.42,
      },
    ],
  });
  const result = okloom(["--project-layer", "--run"], repo, {
    OKLOOM_CLAUDE: fakeClaude,
    OKLOOM_FAKE_CLAUDE_SCRIPT: claudeScript,
    OKLOOM_GH: fakeGh,
    OKLOOM_FAKE_GH_STATE: state,
  });
  assert.equal(result.code, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /PR を作りました/);

  // claude は読み取りだけのツールで、決まった形の応答を求めて 1 回だけ起動する
  const [call, ...rest] = calls(claudeScript);
  assert.equal(rest.length, 0);
  assert.ok(call);
  const arg = (name: string) => call.args[call.args.indexOf(name) + 1];
  assert.equal(arg("--tools"), "Read,Grep,Glob");
  assert.equal(arg("--permission-mode"), "dontAsk");
  assert.ok(call.args.includes("--json-schema"));
  assert.notEqual(call.cwd, repo);

  // PR：人に回すラベル、ベース、本文の節
  const prs = ghState(state).pullRequests ?? [];
  assert.equal(prs.length, 1);
  const [pr] = prs;
  assert.ok(pr);
  assert.equal(pr.base, "main");
  assert.match(pr.head, /^okloom\/init-\d{8}T\d{6}Z-[0-9a-f]{6}$/);
  assert.deepEqual(pr.labels, ["okloom:needs-review"]);
  for (const heading of [
    "自動ではマージしません",
    "### 生成したもの",
    "### 検出の根拠",
    "### 動かしたコマンドの結果",
    "### 足りないもの",
    "### 人が確かめるべき点",
    "$0.42",
  ]) {
    assert.ok(pr.body.includes(heading), `PR の本文に ${heading} がない`);
  }
  assert.match(pr.body, /`npm run e2e`/);
  assert.match(pr.body, /package\.json: bin/);

  // push したブランチの中身
  const show = (path: string) => git(["show", `${pr.head}:${path}`], origin);
  const claudeMd = show("CLAUDE.md");
  assert.match(claudeMd, /CSV の行数を数えて表示する/);
  assert.match(claudeMd, /\| `bin\/` \| CLI の入口 \|/);
  assert.match(claudeMd, /`node bin\/app\.js <引数>`/);
  assert.match(claudeMd, /- `npm run check`/);
  const skill = show(".claude/skills/verify/SKILL.md");
  assert.deepEqual(checkSkillFile(`${skill}\n`, "verify"), []);
  assert.match(skill, /\*\*app --help\*\*：使い方を表示して/);
  assert.match(skill, /test-results\//);
  const config = JSON.parse(show(".okloom/config.json")) as unknown;
  assert.deepEqual(config, JSON.parse(JSON.stringify(readiness.projects[0]?.config)));
  assert.equal(
    show(".okloom/stack.json"),
    readFileSync(join(repo, ".okloom/stack.json"), "utf8").trim(),
  );
  assert.equal(
    show(".okloom/readiness.json"),
    readFileSync(join(repo, ".okloom/readiness.json"), "utf8").trim(),
  );
  assert.match(git(["log", "-1", "--format=%s", pr.head], origin), /プロジェクト層と設定/);

  // 手元の作業ツリー・ブランチ・worktree は変わらない（作業ブランチも手元に残さない）
  assert.deepEqual(snapshotLocal(repo), before);
});

test("既存の CLAUDE.md は書き換えず、案を .okloom/proposals/ に置いて差分を PR に載せる", () => {
  const { origin, repo, state } = setUp("existing");
  write(repo, { "CLAUDE.md": "# 手で書いた地図\n\n既存の説明。\n" });
  git(["add", "CLAUDE.md"], repo);
  git(["commit", "--quiet", "-m", "CLAUDE.md"], repo);
  git(["push", "--quiet", "origin", "main"], repo);

  const plan = okloom(["--project-layer"], repo);
  assert.equal(plan.code, 0, plan.stderr);
  assert.match(
    plan.stdout,
    /既存があるので書き換えず、案を \.okloom\/proposals\/CLAUDE\.md に置く/,
  );

  const claudeScript = script("existing-claude", { runs: [{ structuredOutput: draft }] });
  const result = okloom(["--project-layer", "--run"], repo, {
    OKLOOM_CLAUDE: fakeClaude,
    OKLOOM_FAKE_CLAUDE_SCRIPT: claudeScript,
    OKLOOM_GH: fakeGh,
    OKLOOM_FAKE_GH_STATE: state,
  });
  assert.equal(result.code, 0, result.stderr + result.stdout);
  assert.match(
    result.stdout,
    /既存の CLAUDE\.md は書き換えず、案を \.okloom\/proposals\/CLAUDE\.md に置きました/,
  );
  const [pr] = ghState(state).pullRequests ?? [];
  assert.ok(pr);
  assert.equal(git(["show", `${pr.head}:CLAUDE.md`], origin), "# 手で書いた地図\n\n既存の説明。");
  assert.match(git(["show", `${pr.head}:.okloom/proposals/CLAUDE.md`], origin), /リポジトリの地図/);
  assert.match(pr.body, /既存のファイルとの差分/);
  assert.match(pr.body, /-# 手で書いた地図/);
  assert.match(pr.body, /\+# このリポジトリ：リポジトリの地図/);
});

test("claude の下書きの形が違えば、何も push せず PR も作らない", () => {
  const { origin, repo, state } = setUp("invalid");
  const before = snapshotLocal(repo);
  const broken = structuredClone(draft);
  const project = broken.projects[0];
  assert.ok(project);
  project.map.push({ path: "src/missing.ts", description: "ないファイル" });
  const claudeScript = script("invalid-claude", { runs: [{ structuredOutput: broken }] });
  const result = okloom(["--project-layer", "--run"], repo, {
    OKLOOM_CLAUDE: fakeClaude,
    OKLOOM_FAKE_CLAUDE_SCRIPT: claudeScript,
    OKLOOM_GH: fakeGh,
    OKLOOM_FAKE_GH_STATE: state,
  });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /src\/missing\.ts はありません/);
  assert.match(result.stderr, /何も push していません/);
  assert.deepEqual(ghState(state).pullRequests ?? [], []);
  assert.equal(git(["branch", "--list", "okloom/*"], origin), "");
  assert.deepEqual(snapshotLocal(repo), before);
});

test("確定と報告の前は断り、一緒に使えないオプションも断る", () => {
  const repo = join(workDir, "early");
  mkdirSync(repo);
  git(["init", "--quiet"], repo);
  write(repo, { "package.json": "{}\n" });
  assert.match(okloom(["--project-layer"], repo).stderr, /okloom init で検出/);
  assert.equal(okloom([], repo).code, 0);
  assert.match(okloom(["--project-layer"], repo).stderr, /--confirm で確定/);
  assert.equal(okloom(["--confirm"], repo).code, 0);
  assert.match(okloom(["--project-layer"], repo).stderr, /--commands --run/);
  assert.match(okloom(["--project-layer", "--commands"], repo).stderr, /一緒に使えません/);
  assert.match(okloom(["--base", "main"], repo).stderr, /--project-layer と一緒に/);
});
