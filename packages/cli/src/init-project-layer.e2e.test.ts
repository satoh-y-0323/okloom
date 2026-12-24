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
import { DEFAULT_INCIDENT_DRAFT, renderIncidentTemplate } from "./incident.ts";
import { checkSkillFile } from "./project-layer.ts";
import type { ReadinessFile } from "./readiness.ts";
import { fakeClaudeLog, fakeGhLog, runCli } from "./testing/cli-run.ts";
import type { FakeCall, FakeScript } from "./testing/fake-claude.ts";
import type { FakeGhState } from "./testing/fake-gh.ts";
import { makeOutside } from "./testing/outside-link.ts";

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
  const result = runCli(["init", ...args], {
    cwd,
    env: { ...env, ...extraEnv },
    logs: [
      ...(extraEnv.OKLOOM_FAKE_GH_STATE ? [fakeGhLog(extraEnv.OKLOOM_FAKE_GH_STATE)] : []),
      ...(extraEnv.OKLOOM_FAKE_CLAUDE_SCRIPT
        ? [fakeClaudeLog(extraEnv.OKLOOM_FAKE_CLAUDE_SCRIPT)]
        : []),
    ],
  });
  return { ...result, code: result.status };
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
function setUp(
  name: string,
  extra: {
    scripts?: Record<string, string>;
    files?: Record<string, string>;
    /** false なら refs/remotes/origin/HEAD を作らない（git init から push したリポジトリと同じ） */
    setHead?: boolean;
    /** init をかける場所（リポジトリのルートから）。省略時はルート */
    sub?: string;
  } = {},
) {
  const origin = join(workDir, `${name}-origin.git`);
  const top = join(workDir, name);
  const repo = join(top, extra.sub ?? "");
  git(["init", "--quiet", "--bare", "--initial-branch=main", origin], workDir);
  mkdirSync(repo, { recursive: true });
  git(["init", "--quiet", "--initial-branch=main"], top);
  git(["config", "user.name", "okloom-test"], repo);
  git(["config", "user.email", "okloom-test@example.invalid"], repo);
  git(["config", "commit.gpgsign", "false"], repo);
  write(repo, {
    "package.json": JSON.stringify(
      {
        name: "app",
        private: true,
        bin: { app: "bin/app.js" },
        scripts: { check: "node scripts/ok.cjs", e2e: "node scripts/e2e.cjs", ...extra.scripts },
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
    ...extra.files,
  });
  git(["add", "-A"], top);
  git(["commit", "--quiet", "-m", "first"], repo);
  git(["remote", "add", "origin", origin], repo);
  git(["push", "--quiet", "-u", "origin", "main"], repo);
  if (extra.setHead !== false) git(["remote", "set-head", "origin", "main"], repo);

  assert.equal(okloom([], repo).code, 0);
  const confirmed = okloom(["--confirm"], repo);
  assert.equal(confirmed.code, 0, confirmed.detail);
  const commands = okloom(["--commands", "--run", "--runs", "1"], repo);
  assert.equal(commands.code, 0, commands.detail);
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
  assert.equal(plan.code, 0, plan.detail);
  assert.match(plan.stdout, /CLAUDE\.md：claude の下書き/, plan.detail);
  assert.match(plan.stdout, /\.claude\/skills\/verify\/SKILL\.md/, plan.detail);
  assert.match(plan.stdout, /\.okloom\/config\.json：決定論/, plan.detail);
  assert.match(plan.stdout, /新しく置く/, plan.detail);
  // 障害用の Issue テンプレートはリポジトリのルートに置く（M6 #199）
  assert.match(
    plan.stdout,
    /\.github\/ISSUE_TEMPLATE\/incident\.yml：決定論（障害用の Issue テンプレート。必須項目と、自動で付ける障害のラベル incident）。新しく置く/,
    plan.detail,
  );
  assert.match(plan.stdout, /origin\/main/, plan.detail);
  assert.match(plan.stdout, /何も書いていません/, plan.detail);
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
  assert.equal(result.code, 0, result.detail);
  assert.match(result.stdout, /PR を作りました/, result.detail);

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
    "### 承認判定の規則（自動マージしてよい範囲）",
    "### 障害の Issue",
    "- 重大度（`severityLabels`）：high は `severity:high`",
    "- .：変わったファイル 10 個以下、かつ足した行と消した行の合計 300 行以下",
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
  // 障害の Issue の見分け方・重大度・セキュリティの事案は、init の既定値を足す（M6 #199）
  assert.deepEqual(
    config,
    JSON.parse(
      JSON.stringify({ ...readiness.projects[0]?.config, incident: DEFAULT_INCIDENT_DRAFT }),
    ),
  );
  assert.equal(
    show(".github/ISSUE_TEMPLATE/incident.yml"),
    renderIncidentTemplate(["incident"]).trimEnd(),
  );
  // 承認判定の規則の既定値（M3 #107）。人に回すパスは入れない
  assert.deepEqual((config as { approval: unknown }).approval, {
    maxChangedFiles: 10,
    maxChangedLines: 300,
  });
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

/**
 * `.okloom/` の JSON も整形の対象にするフォーマッター（Biome・Prettier の代わり）。--write で書き換え、
 * なければ確かめる。整形の形はタブの字下げで、Okloom の JSON.stringify（2 文字の空白）と合わない。
 * 書き換えるときは、Okloom のファイル以外（notes.txt と、追跡していない fmt-cache.txt）も変える
 */
const outside = makeOutside(join(workDir, "outside"), { "a.txt": "外\n", "keep.txt": "外\n" });
const formatter = `const fs = require("node:fs");
const path = require("node:path");
const files = [];
const walk = (dir) => {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith(".json")) files.push(p);
  }
};
walk(".okloom");
const want = (p) => JSON.stringify(JSON.parse(fs.readFileSync(p, "utf8")), null, "\\t") + "\\n";
if (process.argv.includes("--write")) {
  for (const p of files) fs.writeFileSync(p, want(p));
  // 管理しているディレクトリも、外へのリンクに替える
  ${outside.linkCode("docs")}
  fs.appendFileSync("notes.txt", "formatted\\n");
  fs.writeFileSync("fmt-cache.txt", "cache");
} else {
  const bad = files.filter((p) => fs.readFileSync(p, "utf8") !== want(p));
  if (bad.length > 0) {
    console.error("not formatted: " + bad.join(", "));
    process.exit(1);
  }
}
`;

test("PR の中身で setup・整形・check を動かし、整形は Okloom のファイルにだけ効かせてコミットする", () => {
  const { origin, repo, state } = setUp("formatted", {
    scripts: { check: "node scripts/fmt.cjs", format: "node scripts/fmt.cjs --write" },
    files: { "scripts/fmt.cjs": formatter, "notes.txt": "notes\n", "docs/a.txt": "a\n" },
  });
  const readiness = JSON.parse(
    readFileSync(join(repo, ".okloom/readiness.json"), "utf8"),
  ) as ReadinessFile;
  assert.ok(
    readiness.projects[0]?.excluded.some((e) => e.command === "npm run format"),
    "整形のコマンドが check から外した候補にない",
  );
  // --commands --run が書いた報告は、プロジェクトの整形のコマンドで整えてある（#194）。ほかのファイルは変えない
  const local = readFileSync(join(repo, ".okloom/readiness.json"), "utf8");
  assert.equal(local, `${JSON.stringify(JSON.parse(local), null, "\t")}\n`);
  assert.equal(readFileSync(join(repo, "notes.txt"), "utf8"), "notes\n");
  assert.equal(existsSync(join(repo, "fmt-cache.txt")), false);
  const before = snapshotLocal(repo);
  const claudeScript = script("formatted-claude", { runs: [{ structuredOutput: draft }] });
  const result = okloom(["--project-layer", "--run"], repo, {
    OKLOOM_CLAUDE: fakeClaude,
    OKLOOM_FAKE_CLAUDE_SCRIPT: claudeScript,
    OKLOOM_GH: fakeGh,
    OKLOOM_FAKE_GH_STATE: state,
  });
  assert.equal(result.code, 0, result.detail);
  assert.match(result.stdout, /この PR の中身で setup・整形・check を動かします/, result.detail);
  assert.doesNotMatch(result.stdout, /check が通りません/, result.detail);

  const [pr] = ghState(state).pullRequests ?? [];
  assert.ok(pr);
  assert.doesNotMatch(pr.body, /\[!WARNING\]/);
  assert.match(pr.body, /#### プロジェクト `\.`：通る/);
  assert.match(pr.body, /\| setup \| `npm ci` \| 通る \|/);
  assert.match(
    pr.body,
    /\| 整形 \| `npm run format` \| 通る \| 整形した: `\.okloom\/stack\.json`・`\.okloom\/config\.json` \|/,
  );
  assert.match(pr.body, /\| check \| `npm run check` \| 通る \|/);

  // コミットした .okloom/ の JSON はプロジェクトの整形に合い、ほかのファイルは変えず、作ったものも入れない
  const show = (path: string) => git(["show", `${pr.head}:${path}`], origin);
  for (const file of [".okloom/stack.json", ".okloom/readiness.json", ".okloom/config.json"]) {
    const text = show(file);
    assert.match(text, /^\{\n\t"/, `${file} がタブで字下げされていない`);
    assert.equal(text, JSON.stringify(JSON.parse(text), null, "\t"));
  }
  assert.equal(show("notes.txt"), "notes");
  assert.equal(show("docs/a.txt"), "a");
  outside.assertKept(result.detail);
  const changed = git(["diff", "--name-only", "main", pr.head], origin).split("\n").sort();
  assert.deepEqual(changed, [
    ".claude/skills/verify/SKILL.md",
    ".github/ISSUE_TEMPLATE/incident.yml",
    ".okloom/config.json",
    ".okloom/readiness.json",
    ".okloom/stack.json",
    "CLAUDE.md",
  ]);
  assert.deepEqual(snapshotLocal(repo), before);

  // やり直した --commands --run と、--baseline --run が書き直した JSON も、プロジェクトの整形に合う（#194）
  const tabbed = (file: string) => {
    const text = readFileSync(join(repo, file), "utf8");
    assert.equal(
      text,
      `${JSON.stringify(JSON.parse(text), null, "\t")}\n`,
      `${file} が整っていない`,
    );
  };
  const again = okloom(["--commands", "--run", "--runs", "1"], repo);
  assert.equal(again.code, 0, again.detail);
  assert.match(
    again.stdout,
    /\.okloom\/readiness\.json をプロジェクトの整形のコマンドで整えました/,
    again.detail,
  );
  tabbed(".okloom/readiness.json");
  const baseline = okloom(["--baseline", "--run", "--runs", "1"], repo);
  assert.equal(baseline.code, 0, baseline.detail);
  assert.match(
    baseline.stdout,
    /\.okloom\/readiness\.json・\.okloom\/baseline\.json をプロジェクトの整形のコマンドで整えました/,
    baseline.detail,
  );
  tabbed(".okloom/readiness.json");
  tabbed(".okloom/baseline.json");
  assert.equal(readFileSync(join(repo, "notes.txt"), "utf8"), "notes\n");
  assert.equal(existsSync(join(repo, "fmt-cache.txt")), false);
});

test("整形のコマンドがなく check が通らなければ、PR の本文の頭で知らせて出力を載せる", () => {
  const { repo, state } = setUp("unformatted", {
    scripts: { check: "node scripts/fmt.cjs" },
    files: { "scripts/fmt.cjs": formatter, "notes.txt": "notes\n", "docs/a.txt": "a\n" },
  });
  const claudeScript = script("unformatted-claude", { runs: [{ structuredOutput: draft }] });
  const result = okloom(["--project-layer", "--run"], repo, {
    OKLOOM_CLAUDE: fakeClaude,
    OKLOOM_FAKE_CLAUDE_SCRIPT: claudeScript,
    OKLOOM_GH: fakeGh,
    OKLOOM_FAKE_GH_STATE: state,
  });
  assert.equal(result.code, 0, result.detail);
  assert.match(
    result.stdout,
    /プロジェクト \.: この PR の中身では check が通りません（check の `npm run check` が通らない）/,
    result.detail,
  );
  const [pr] = ghState(state).pullRequests ?? [];
  assert.ok(pr);
  assert.match(pr.body, /> \*\*この PR の中身では、プロジェクトの check が通りません\*\*/);
  assert.match(pr.body, /#### プロジェクト `\.`：\*\*通らない\*\*/);
  assert.match(pr.body, /整形のコマンドが見つからなかったので、整形していない/);
  assert.match(pr.body, /not formatted: /);
  assert.deepEqual(pr.labels, ["okloom:needs-review"]);
});

test("既存の CLAUDE.md は書き換えず、案を .okloom/proposals/ に置いて差分を PR に載せる", () => {
  const { origin, repo, state } = setUp("existing");
  write(repo, { "CLAUDE.md": "# 手で書いた地図\n\n既存の説明。\n" });
  git(["add", "CLAUDE.md"], repo);
  git(["commit", "--quiet", "-m", "CLAUDE.md"], repo);
  git(["push", "--quiet", "origin", "main"], repo);

  const plan = okloom(["--project-layer"], repo);
  assert.equal(plan.code, 0, plan.detail);
  assert.match(
    plan.stdout,
    /既存があるので書き換えず、案を \.okloom\/proposals\/CLAUDE\.md に置く/,
    plan.detail,
  );

  const claudeScript = script("existing-claude", { runs: [{ structuredOutput: draft }] });
  const result = okloom(["--project-layer", "--run"], repo, {
    OKLOOM_CLAUDE: fakeClaude,
    OKLOOM_FAKE_CLAUDE_SCRIPT: claudeScript,
    OKLOOM_GH: fakeGh,
    OKLOOM_FAKE_GH_STATE: state,
  });
  assert.equal(result.code, 0, result.detail);
  assert.match(
    result.stdout,
    /既存の CLAUDE\.md は書き換えず、案を \.okloom\/proposals\/CLAUDE\.md に置きました/,
    result.detail,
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
  assert.equal(result.code, 1, result.detail);
  assert.match(result.stderr, /src\/missing\.ts はありません/, result.detail);
  assert.match(result.stderr, /何も push していません/, result.detail);
  assert.deepEqual(ghState(state).pullRequests ?? [], []);
  assert.equal(git(["branch", "--list", "okloom/*"], origin), "");
  assert.deepEqual(snapshotLocal(repo), before);
});

test("確定と報告の前は断り、一緒に使えないオプションも断る", () => {
  const repo = join(workDir, "early");
  mkdirSync(repo);
  git(["init", "--quiet"], repo);
  write(repo, { "package.json": "{}\n" });
  const refused = (args: readonly string[], stderr: RegExp): void => {
    const run = okloom(args, repo);
    assert.match(run.stderr, stderr, run.detail);
  };
  const succeeds = (args: readonly string[]): void => {
    const run = okloom(args, repo);
    assert.equal(run.code, 0, run.detail);
  };
  refused(["--project-layer"], /okloom init で検出/);
  succeeds([]);
  refused(["--project-layer"], /--confirm で確定/);
  succeeds(["--confirm"]);
  refused(["--project-layer"], /--commands --run/);
  refused(["--project-layer", "--commands"], /一緒に使えません/);
  refused(["--base", "main"], /--project-layer・--scaffold・--first-e2e のどれかと一緒に/);
});

test("origin/HEAD がなくても、origin の既定のブランチを見つけて、見つけた方法を示す（#194）", () => {
  const { origin, repo, state } = setUp("nohead", { setHead: false });
  assert.equal(
    spawnSync("git", ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], { cwd: repo }).status,
    1,
  );
  const ghEnv = { OKLOOM_GH: fakeGh, OKLOOM_FAKE_GH_STATE: state };

  // 1. git ls-remote で origin の HEAD を読む
  const plan = okloom(["--project-layer"], repo, ghEnv);
  assert.equal(plan.code, 0, plan.detail);
  assert.match(plan.stdout, /origin\/main（origin の HEAD から（git ls-remote））/, plan.detail);
  const claudeScript = script("nohead-claude", { runs: [{ structuredOutput: draft }] });
  const result = okloom(["--project-layer", "--run"], repo, {
    ...ghEnv,
    OKLOOM_CLAUDE: fakeClaude,
    OKLOOM_FAKE_CLAUDE_SCRIPT: claudeScript,
  });
  assert.equal(result.code, 0, result.detail);
  assert.match(
    result.stdout,
    /ベースのブランチ: origin\/main（origin の HEAD から（git ls-remote））/,
    result.detail,
  );
  const [pr] = ghState(state).pullRequests ?? [];
  assert.equal(pr?.base, "main");

  // 2. origin の HEAD が読めなければ、gh でリポジトリの既定のブランチを読む
  git(["symbolic-ref", "HEAD", "refs/heads/nothing"], origin);
  const viaGh = okloom(["--project-layer"], repo, ghEnv);
  assert.equal(viaGh.code, 0, viaGh.detail);
  assert.match(
    viaGh.stdout,
    /origin\/main（GitHub のリポジトリの設定から（gh repo view））/,
    viaGh.detail,
  );

  // 3. どれでもわからなければ、いまと同じく --base を求める
  const noGh = { OKLOOM_GH: join(workDir, "no-such-gh.js") };
  const unknownPlan = okloom(["--project-layer"], repo, noGh);
  assert.equal(unknownPlan.code, 0, unknownPlan.detail);
  assert.match(unknownPlan.stdout, /わからないので --base で指定する/, unknownPlan.detail);
  const unknown = okloom(["--project-layer", "--run"], repo, noGh);
  assert.equal(unknown.code, 1, unknown.detail);
  assert.match(
    unknown.stderr,
    /origin の既定のブランチがわかりません: [^\n]*置き場所（gh・glab）でもわかりませんでした[\s\S]*--base でベースのブランチを指定する/,
    unknown.detail,
  );
});

test("設定を作れないときは、PR を作らずに足りないものと次にすることを示して失敗で終わる（#194）", () => {
  const { origin, repo, state, readiness } = setUp("noconfig", {
    scripts: { check: "node scripts/fail.cjs" },
    files: { "scripts/fail.cjs": "console.error('lint error');\nprocess.exit(1);\n" },
  });
  assert.ok(
    (readiness.projects[0]?.configProblems.length ?? 0) > 0,
    "設定の案が検証に通ってしまう",
  );
  const before = snapshotLocal(repo);

  const plan = okloom(["--project-layer"], repo);
  assert.equal(plan.code, 0, plan.detail);
  assert.match(plan.stdout, /設定を作れないので、--run は PR を作らずに止まる/, plan.detail);

  const claudeScript = script("noconfig-claude", { runs: [{ structuredOutput: draft }] });
  const result = okloom(["--project-layer", "--run"], repo, {
    OKLOOM_CLAUDE: fakeClaude,
    OKLOOM_FAKE_CLAUDE_SCRIPT: claudeScript,
    OKLOOM_GH: fakeGh,
    OKLOOM_FAKE_GH_STATE: state,
  });
  assert.equal(result.code, 1, result.detail);
  assert.match(
    result.stderr,
    /\.okloom\/config\.json を作れないプロジェクトがあるので、PR を作りません/,
    result.detail,
  );
  assert.match(result.stderr, /プロジェクト \.: check\.commands/, result.detail);
  assert.match(
    result.stderr,
    /通らなかったコマンド: check の `npm run check`（落ちる）/,
    result.detail,
  );
  assert.match(result.stderr, /okloom init --commands --run をやり直し/, result.detail);
  assert.deepEqual(calls(claudeScript), []);
  assert.deepEqual(ghState(state).pullRequests ?? [], []);
  assert.equal(git(["branch", "--list", "okloom/*"], origin), "");
  assert.deepEqual(snapshotLocal(repo), before);
});

test("init の場所がサブディレクトリでも、整形の後は worktree の全体を戻し、Okloom のファイルだけをコミットする", () => {
  const shared = makeOutside(join(workDir, "outside-sub"), { "a.txt": "外\n" });
  const { origin, repo, state } = setUp("sub", {
    sub: "app",
    scripts: { check: "node scripts/check.cjs", format: "node scripts/fmt.cjs --write" },
    files: {
      // 整形の後も、init の場所の中と外の管理しているファイルが元のままか
      "scripts/check.cjs":
        'const fs = require("node:fs");\nif (fs.readFileSync("../shared/a.txt", "utf8").trim() !== "a" || fs.readFileSync("docs/a.txt", "utf8").trim() !== "a") process.exit(1);\n',
      "scripts/fmt.cjs": `${shared.linkCode("../shared")}\n${shared.linkCode("docs")}\n`,
      "docs/a.txt": "a\n",
      "../shared/a.txt": "a\n",
    },
  });
  const result = okloom(["--project-layer", "--run"], repo, {
    OKLOOM_CLAUDE: fakeClaude,
    OKLOOM_FAKE_CLAUDE_SCRIPT: script("sub-claude", { runs: [{ structuredOutput: draft }] }),
    OKLOOM_GH: fakeGh,
    OKLOOM_FAKE_GH_STATE: state,
  });
  assert.equal(result.code, 0, result.detail);
  assert.match(result.stdout, /npm run format: 通る/, result.detail);
  assert.doesNotMatch(result.stdout, /check が通りません/, result.detail);
  shared.assertKept(result.detail);
  const [pr] = ghState(state).pullRequests ?? [];
  assert.ok(pr, result.detail);
  assert.deepEqual(git(["diff", "--name-only", "main", pr.head], origin).split("\n").sort(), [
    ".github/ISSUE_TEMPLATE/incident.yml",
    "app/.claude/skills/verify/SKILL.md",
    "app/.okloom/config.json",
    "app/.okloom/readiness.json",
    "app/.okloom/stack.json",
    "app/CLAUDE.md",
  ]);
});
