/**
 * ビルドした CLI（dist/okloom.js）で、`okloom rules` から PR まで、PR をマージした後の `okloom rules check` までを
 * 通しで確かめる（偽の claude と偽の gh）。計画だけでは何も書かないこと、`--run` で振り分けを確かめて作業ブランチに
 * コミットし、push して `okloom:needs-review` の PR を作ること、手元の作業ツリーとブランチを変えないこと、
 * 例のとおりにならないルールを採用しないこと、claude の応答の形が違えば何も push しないことを確かめる。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkSkillFile } from "./project-layer.ts";
import { DEFAULT_APPROVAL } from "./readiness.ts";
import { fakeClaudeLog, fakeGhLog, runCli } from "./testing/cli-run.ts";
import type { FakeCall, FakeScript } from "./testing/fake-claude.ts";
import type { FakeGhState } from "./testing/fake-gh.ts";
import { makeOutside } from "./testing/outside-link.ts";
import { RULE_CASES } from "./testing/rule-cases.ts";

const fakeClaude = fileURLToPath(new URL("./testing/fake-claude.ts", import.meta.url));
const fakeGh = fileURLToPath(new URL("./testing/fake-gh.ts", import.meta.url));
const workDir = mkdtempSync(join(tmpdir(), "okloom-rules-e2e-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

const { NODE_TEST_CONTEXT: _, ...baseEnv } = process.env;

const [ruleCase] = RULE_CASES;
assert.ok(ruleCase !== undefined);

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function okloom(args: readonly string[], cwd: string, extraEnv: Record<string, string> = {}) {
  const result = runCli(args, {
    cwd,
    env: { ...baseEnv, ...extraEnv },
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

const config = {
  version: 1,
  setup: [],
  check: { commands: ["node -e 0"] },
  e2e: { commands: ["node -e 0"], evidence: ["test-results/"] },
  protectedPaths: ["db/migrations/"],
  issueLabels: ["okloom"],
  approval: DEFAULT_APPROVAL,
};

/** origin（bare）と、それを clone した利用者のリポジトリ。ルールのファイルは手元にだけ置く（コミットしない） */
function setUp(name: string, extra: { files?: Record<string, string>; noConfig?: boolean } = {}) {
  const origin = join(workDir, `${name}-origin.git`);
  const repo = join(workDir, name);
  git(["init", "--quiet", "--bare", "--initial-branch=main", origin], workDir);
  mkdirSync(repo);
  git(["init", "--quiet", "--initial-branch=main"], repo);
  git(["config", "user.name", "okloom-test"], repo);
  git(["config", "user.email", "okloom-test@example.invalid"], repo);
  git(["config", "commit.gpgsign", "false"], repo);
  write(repo, {
    ...ruleCase?.files,
    ...(extra.noConfig === true
      ? {}
      : { ".okloom/config.json": `${JSON.stringify(config, null, 2)}\n` }),
    ...extra.files,
  });
  git(["add", "-A"], repo);
  git(["commit", "--quiet", "-m", "first"], repo);
  git(["remote", "add", "origin", origin], repo);
  git(["push", "--quiet", "-u", "origin", "main"], repo);
  git(["remote", "set-head", "origin", "main"], repo);
  write(repo, { ".okloom/rules.md": ruleCase?.rulesMd ?? "" });
  const state = join(workDir, `${name}-gh.json`);
  writeFileSync(state, JSON.stringify({ labels: [], issues: [] } satisfies FakeGhState));
  return { origin, repo, state };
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

function runRules(name: string, repo: string, state: string, structuredOutput: unknown) {
  const claudeScript = script(name, {
    runs: [
      {
        expect: { promptIncludes: ["機械で判定できる", "### R11"] },
        structuredOutput,
        costUsd: 0.31,
      },
    ],
  });
  const result = okloom(["rules", "--run"], repo, {
    OKLOOM_CLAUDE: fakeClaude,
    OKLOOM_FAKE_CLAUDE_SCRIPT: claudeScript,
    OKLOOM_GH: fakeGh,
    OKLOOM_FAKE_GH_STATE: state,
  });
  return { result, claudeScript };
}

test("rules から PR まで：計画だけでは何も書かず、--run で振り分けを確かめて okloom:needs-review の PR を作る。マージした後に rules check が効く", () => {
  const { origin, repo, state } = setUp("plain");
  const before = snapshotLocal(repo);

  const plan = okloom(["rules"], repo);
  assert.equal(plan.code, 0, plan.detail);
  assert.match(plan.stdout, /\.okloom\/rules\.md のルール（11 件）/, plan.detail);
  assert.match(
    plan.stdout,
    /R6（15 行目、変えてはいけない場所）: 適用済みのマイグレーション/,
    plan.detail,
  );
  assert.match(plan.stdout, /origin\/main/, plan.detail);
  assert.match(plan.stdout, /何も書いていません/, plan.detail);
  assert.deepEqual(snapshotLocal(repo), before);

  const { result, claudeScript } = runRules("plain-claude", repo, state, ruleCase.answer);
  assert.equal(result.code, 0, result.detail);
  assert.match(result.stdout, /R1: 機械：自作のチェック（例のとおりに効いた）/, result.detail);
  assert.match(result.stdout, /R4: 機械：リンターの設定\n/, result.detail);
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

  const prs = ghState(state).pullRequests ?? [];
  assert.equal(prs.length, 1);
  const [pr] = prs;
  assert.ok(pr);
  assert.equal(pr.base, "main");
  assert.match(pr.head, /^okloom\/rules-\d{8}T\d{6}Z-[0-9a-f]{6}$/);
  assert.deepEqual(pr.labels, ["okloom:needs-review"]);
  for (const text of [
    "**自動ではマージしません**",
    "| R6：適用済みのマイグレーション（`db/migrations/`）は書き換えない。直すときは新しいマイグレーションを足す | 機械：hook（保護されたパス） |",
    "check に `okloom rules check`",
    "protectedPaths に `.env`",
    "$0.31",
    "### 人が確かめるべき点",
  ]) {
    assert.ok(pr.body.includes(text), `PR の本文に ${text} がない`);
  }
  assert.doesNotMatch(pr.body, /\[!WARNING\]/, "いまのコードに違反はない");
  assert.doesNotMatch(pr.body, /protectedPaths に `db\/migrations\/`/, "すでにあるパスは足さない");

  // push したブランチの中身
  const show = (path: string) => git(["show", `${pr.head}:${path}`], origin);
  assert.equal(`${show(".okloom/rules.md")}\n`, ruleCase.rulesMd);
  const checks = JSON.parse(show(".okloom/rule-checks.json")) as { checks: { id: string }[] };
  assert.deepEqual(
    checks.checks.map((c) => c.id),
    ["R1", "R2", "R3"],
  );
  const pushedConfig = JSON.parse(show(".okloom/config.json")) as typeof config;
  assert.deepEqual(pushedConfig.check.commands, ["node -e 0", "okloom rules check"]);
  assert.deepEqual(pushedConfig.protectedPaths, ["db/migrations/", ".env"]);
  assert.deepEqual(pushedConfig.approval, config.approval);
  const skill = show(".claude/skills/okloom-rules/SKILL.md");
  assert.deepEqual(checkSkillFile(`${skill}\n`, "okloom-rules"), []);
  assert.match(skill, /\*\*R9\*\*：画面の文言は/);
  assert.match(git(["log", "-1", "--format=%s", pr.head], origin), /ルール変換/);
  assert.equal(git(["rev-list", "--count", `main..${pr.head}`], origin), "1");

  // 手元の作業ツリー・ブランチ・worktree は変わらない（作業ブランチも手元に残さない）
  assert.deepEqual(snapshotLocal(repo), before);

  // PR をマージした後：okloom rules check が効く
  const merged = join(workDir, "plain-merged");
  git(["clone", "--quiet", "--branch", pr.head, origin, merged], workDir);
  const pass = okloom(["rules", "check"], merged);
  assert.equal(pass.code, 0, pass.detail);
  assert.match(pass.stdout, /ルールのチェック 3 件に違反はありません/, pass.detail);
  write(merged, {
    "src/debug.ts": "// SPDX-License-Identifier: MIT\nconsole.log('x'); // TODO 消す\n",
    "src/plain.ts": "export {};\n",
  });
  const fail = okloom(["rules", "check"], merged);
  assert.equal(fail.code, 1, fail.detail);
  assert.match(fail.stderr, /src\/debug\.ts:2: \[R1\]/, fail.detail);
  assert.match(fail.stderr, /src\/debug\.ts:2: \[R3\]/, fail.detail);
  assert.match(fail.stderr, /src\/plain\.ts: \[R2\]/, fail.detail);
});

test("例のとおりにならないルールは採用せず、いまのコードの違反は PR に警告として書く", () => {
  const { origin, repo, state } = setUp("rejected", {
    files: { "src/legacy.ts": "// SPDX-License-Identifier: MIT\n// TODO 古い\n" },
  });
  const answer = {
    rules: ruleCase.answer.rules.map((r) =>
      r.id === "R1"
        ? {
            ...r,
            // 正規表現を誤り、落ちる例が落ちない
            script: { ...(r.script as object), forbid: "console\\.error\\(" },
          }
        : r,
    ),
  };
  const { result } = runRules("rejected-claude", repo, state, answer);
  assert.equal(result.code, 0, result.detail);
  assert.match(
    result.stdout,
    /R1: 機械：自作のチェック（例のとおりにならないので採用しない）/,
    result.detail,
  );
  assert.match(result.stdout, /採用しなかったルール: R1/, result.detail);
  assert.match(result.stdout, /src\/legacy\.ts:2: \[R3\]/, result.detail);
  const [pr] = ghState(state).pullRequests ?? [];
  assert.ok(pr);
  assert.match(pr.body, /例のとおりにならない（\*\*採用しない\*\*）/);
  assert.match(pr.body, /落ちる例 `src\/a\.ts` ❌ 違反なし/);
  assert.match(
    pr.body,
    /\[!WARNING\]\n> \*\*いまのコードに、採用したチェックの違反が 1 件あります/,
  );
  const checks = JSON.parse(git(["show", `${pr.head}:.okloom/rule-checks.json`], origin)) as {
    checks: { id: string }[];
  };
  assert.deepEqual(
    checks.checks.map((c) => c.id),
    ["R2", "R3"],
  );
});

test("claude の応答の形が違えば何も push せず、ベースに設定がなければ claude を起動しない", () => {
  const { origin, repo, state } = setUp("broken");
  const before = snapshotLocal(repo);
  const { result } = runRules("broken-claude", repo, state, {
    rules: ruleCase.answer.rules.filter((r) => r.id !== "R5"),
  });
  assert.equal(result.code, 1, result.detail);
  assert.match(result.stderr, /ルール R5 の振り分けがありません/, result.detail);
  assert.match(result.stderr, /何も push していません/, result.detail);
  assert.equal(git(["branch", "--list", "--all"], origin), "* main");
  assert.equal(ghState(state).pullRequests?.length ?? 0, 0);
  assert.deepEqual(snapshotLocal(repo), before);

  const noConfig = setUp("no-config", { noConfig: true });
  const { result: refused, claudeScript } = runRules(
    "no-config-claude",
    noConfig.repo,
    noConfig.state,
    ruleCase.answer,
  );
  assert.equal(refused.code, 1, refused.detail);
  assert.match(refused.stderr, /\.okloom\/config\.json がない/, refused.detail);
  assert.deepEqual(calls(claudeScript), []);

  const empty = setUp("empty");
  write(empty.repo, { ".okloom/rules.md": "# 規約\n\nまだない\n" });
  const nothing = okloom(["rules"], empty.repo);
  assert.equal(nothing.code, 1, nothing.detail);
  assert.match(nothing.stderr, /ルールがありません/, nothing.detail);
});

/** `.okloom/` の JSON をタブの字下げに整えるフォーマッター。--write のときは Okloom のファイル以外（notes.txt）も変える */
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
} else {
  const bad = files.filter((p) => fs.readFileSync(p, "utf8") !== want(p));
  if (bad.length > 0) {
    console.error("not formatted: " + bad.join(", "));
    process.exit(1);
  }
}
`;

test("Okloom が書いた JSON は、コマンドの報告の整形のコマンドで整え、ほかのファイルへの変更は戻す", () => {
  const { origin, repo, state } = setUp("formatted", {
    noConfig: true,
    files: {
      "package.json": `${JSON.stringify(
        {
          name: "shop",
          private: true,
          scripts: { check: "node scripts/fmt.cjs", format: "node scripts/fmt.cjs --write" },
        },
        null,
        2,
      )}\n`,
      "package-lock.json": JSON.stringify({
        name: "shop",
        lockfileVersion: 3,
        requires: true,
        packages: { "": { name: "shop" } },
      }),
      "scripts/fmt.cjs": formatter,
      "notes.txt": "notes\n",
      "docs/a.txt": "a\n",
    },
  });
  // コマンドの報告（整形のコマンドを check から外したもの）を作り、設定と一緒にベースに入れる
  assert.equal(okloom(["init"], repo).code, 0);
  assert.equal(okloom(["init", "--confirm"], repo).code, 0);
  const commands = okloom(["init", "--commands", "--run", "--runs", "1"], repo);
  assert.equal(commands.code, 0, commands.detail);
  const readiness = readFileSync(join(repo, ".okloom/readiness.json"), "utf8");
  assert.match(readiness, /npm run format/);
  write(repo, { ".okloom/config.json": `${JSON.stringify(config, null, "\t")}\n` });
  git(["add", ".okloom/stack.json", ".okloom/readiness.json", ".okloom/config.json"], repo);
  git(["commit", "--quiet", "-m", "init"], repo);
  git(["push", "--quiet", "origin", "main"], repo);

  const { result } = runRules("formatted-claude", repo, state, ruleCase.answer);
  assert.equal(result.code, 0, result.detail);
  const [pr] = ghState(state).pullRequests ?? [];
  assert.ok(pr);
  assert.match(
    pr.body,
    /プロジェクトの整形のコマンドで、Okloom が書いた JSON を整えた: npm run format（pass）/,
  );
  const show = (path: string) => git(["show", `${pr.head}:${path}`], origin);
  assert.match(show(".okloom/rule-checks.json"), /^\{\n\t"version": 1,/);
  assert.match(show(".okloom/config.json"), /\n\t"check": \{\n\t\t"commands": \[/);
  assert.equal(show("notes.txt"), "notes", "Okloom のファイル以外は変えない");
  assert.equal(show("docs/a.txt"), "a");
  outside.assertKept(result.detail);
  assert.deepEqual(
    git(["diff", "--name-only", `main...${pr.head}`], origin)
      .split("\n")
      .sort(),
    [
      ".claude/skills/okloom-rules/SKILL.md",
      ".okloom/config.json",
      ".okloom/rule-checks.json",
      ".okloom/rules.md",
    ],
  );
});

test("origin/HEAD がなくても、git ls-remote で origin の既定のブランチを見つけて PR のベースにする（#194）", () => {
  const { repo, state } = setUp("nohead");
  git(["remote", "set-head", "origin", "--delete"], repo);
  const plan = okloom(["rules"], repo);
  assert.equal(plan.code, 0, plan.detail);
  assert.match(
    plan.stdout,
    /origin\/main（origin の HEAD から（git ls-remote）） から、一時的な git worktree/,
    plan.detail,
  );
  const { result } = runRules("nohead-claude", repo, state, ruleCase.answer);
  assert.equal(result.code, 0, result.detail);
  assert.match(
    result.stdout,
    /ベースのブランチ: origin\/main（origin の HEAD から（git ls-remote））/,
    result.detail,
  );
  assert.equal(ghState(state).pullRequests?.[0]?.base, "main");
});
