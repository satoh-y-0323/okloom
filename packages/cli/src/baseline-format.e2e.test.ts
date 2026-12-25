/**
 * `.okloom/` の JSON もプロジェクトのフォーマッターの対象にするプロジェクトで、`okloom run` が現在の動作の
 * 記録を記録し直す流れ（docs/decisions.md「M3 #103」「M3 #111」）を、ビルドした CLI と偽の claude・偽の gh で確かめる。
 *
 * - Issue が求める違いは、評価役が intended と判定した入力だけを記録し直してコミットし、検証ゲートを回し直して PR を作る
 * - `.okloom/readiness.json` に整形のコマンドがあれば、記録し直したファイルだけを整形してコミットし、回し直す ① が
 *   整形のせいで落ちずに PR まで進む。整形のコマンドがほかのファイルを書き換えても、その変更はコミットしない
 * - 整形のコマンドがなければ、Okloom の書き方のまま進み、回し直す ① が落ちて人に回る（これまでどおり）
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { type BaselineFile, type Case, recordCases, type Target } from "./baseline.ts";
import { REWRITES_REASON } from "./command-discovery.ts";
import type { ProjectReport, ReadinessFile } from "./readiness.ts";
import { cliEntry as entry, fakeLogs, runCli } from "./testing/cli-run.ts";
import type { FakeCall, FakeRun } from "./testing/fake-claude.ts";
import type { FakeGhState } from "./testing/fake-gh.ts";

const fakeClaude = fileURLToPath(new URL("./testing/fake-claude.ts", import.meta.url));
const fakeGh = fileURLToPath(new URL("./testing/fake-gh.ts", import.meta.url));
const workDir = mkdtempSync(join(tmpdir(), "okloom-baseline-format-e2e-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

// node --test の子だと分かる環境変数を渡さない
const { NODE_TEST_CONTEXT: _, ...baseEnv } = process.env;

// 検証ゲートの check（`okloom baseline`）から呼べるよう、ビルドした CLI を呼ぶスクリプトを PATH の先頭に置く
const binDir = join(workDir, "bin");
mkdirSync(binDir);
writeFileSync(join(binDir, "okloom.cmd"), `@"${process.execPath}" "${entry}" %*\r\n`);
writeFileSync(join(binDir, "okloom"), `#!/bin/sh\nexec "${process.execPath}" "${entry}" "$@"\n`);
chmodSync(join(binDir, "okloom"), 0o755);
const pathKey = Object.keys(baseEnv).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
const env = { ...baseEnv, [pathKey]: `${binDir}${delimiter}${baseEnv[pathKey] ?? ""}` };

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function identity(repo: string): void {
  git(["config", "user.name", "okloom-test"], repo);
  git(["config", "user.email", "okloom-test@example.invalid"], repo);
  git(["config", "commit.gpgsign", "false"], repo);
  git(["config", "core.autocrlf", "false"], repo);
}

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

/** プロジェクトの書き方：タブで字下げした JSON */
const tabbed = (value: unknown): string => `${JSON.stringify(value, null, "\t")}\n`;

const APP = `const args = process.argv.slice(2);
if (args[0] === "--help") {
  console.log("usage: app NAME");
  process.exit(0);
}
console.log("hello " + args[0]);
`;
const APP_LOUD = `const args = process.argv.slice(2);
if (args[0] === "--help") {
  console.log("usage: app [--loud] NAME");
  process.exit(0);
}
const loud = args.includes("--loud");
const name = args.filter((a) => a !== "--loud")[0];
const text = "hello " + name;
console.log(loud ? text.toUpperCase() : text);
`;
const E2E = `import { mkdirSync, writeFileSync } from "node:fs";
mkdirSync("evidence", { recursive: true });
writeFileSync("evidence/result.txt", "ok\\n");
`;
// プロジェクトのフォーマッター：.okloom/ の JSON をタブの字下げにそろえる。--write なしは確かめるだけ。
// --write は、ほかのファイル（notes.txt）も書き換える
const FMT = `import { readdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
const write = process.argv.includes("--write");
const bad = [];
for (const name of readdirSync(".okloom").filter((n) => n.endsWith(".json"))) {
  const path = ".okloom/" + name;
  const text = readFileSync(path, "utf8");
  const want = JSON.stringify(JSON.parse(text), null, "\\t") + "\\n";
  if (text === want) continue;
  if (write) writeFileSync(path, want);
  else bad.push(path);
}
if (write) appendFileSync("notes.txt", "formatted\\n");
if (bad.length > 0) {
  console.error("not formatted: " + bad.join(", "));
  process.exit(1);
}
`;

const config = {
  version: 1,
  check: { commands: ["okloom baseline", "node fmt.mjs"] },
  e2e: { commands: ["node e2e.mjs"], evidence: ["evidence/"] },
  protectedPaths: ["e2e.mjs", "fmt.mjs"],
  issueLabels: ["okloom"],
  approval: { maxChangedFiles: 10, maxChangedLines: 400, escalatePaths: [], escalateLabels: [] },
};

function readiness(excluded: ProjectReport["excluded"]): ReadinessFile {
  return {
    version: 2,
    generatedAt: "2026-12-11T00:00:00.000Z",
    stackConfirmedAt: "2026-12-11T00:00:00.000Z",
    location: { kind: "worktree", commit: "a".repeat(40), uncommittedChanges: false },
    runs: 3,
    timeoutSeconds: 120,
    projects: [
      {
        path: "cli",
        commands: [],
        excluded,
        notes: [],
        criteria: { checkPasses: true, e2ePasses: true, evalSet: false },
        gaps: [],
        config: {
          version: 1,
          setup: [],
          check: config.check,
          e2e: config.e2e,
          protectedPaths: config.protectedPaths,
          issueLabels: config.issueLabels,
          maxFailures: 3,
          approval: { maxChangedFiles: 10, maxChangedLines: 300 },
        },
        configProblems: [],
      },
    ],
  };
}

// 記録：いまの app.mjs の --help と挨拶を、本物の記録の処理で記録する
const recordDir = join(workDir, "record");
write(recordDir, { "app.mjs": APP });
const target: Target = { kind: "cli", command: "node app.mjs", evidence: [] };
const cases: Case[] = [
  {
    id: "help",
    source: "help",
    reason: "--help の出力",
    evidence: [],
    input: { kind: "cli", args: ["--help"] },
    expected: null,
  },
  {
    id: "greet",
    source: "manual",
    reason: "名前を渡したときの挨拶",
    evidence: [],
    input: { kind: "cli", args: ["world"] },
    expected: null,
  },
];
const recorded = await recordCases(target, cases, recordDir, {
  runs: 2,
  timeoutMs: 30_000,
  rules: [],
  progress: () => {},
});
assert.ok(recorded.ok, recorded.ok ? "" : recorded.reason);
const baselineFile: BaselineFile = {
  version: 1,
  recordedAt: "2026-12-11T00:00:00.000Z",
  commit: "0".repeat(40),
  runs: 2,
  timeoutSeconds: 30,
  target,
  normalize: [],
  cases: recorded.value.cases,
  excluded: recorded.value.excluded,
};

/** 利用者のリポジトリ（origin は bare）を作る。readiness の excluded に整形のコマンドを入れるか選ぶ */
function repository(name: string, excluded: ProjectReport["excluded"]) {
  const seed = join(workDir, name, "seed");
  write(seed, {
    // Windows の clone でも LF で取り出す（フォーマッターが改行コードまで見るため）
    ".gitattributes": "* text=auto eol=lf\n",
    ".okloom/readiness.json": tabbed(readiness(excluded)),
    "cli/.okloom/config.json": tabbed(config),
    "cli/.okloom/baseline.json": tabbed(baselineFile),
    "cli/.gitignore": "evidence/\n",
    "cli/app.mjs": APP,
    "cli/e2e.mjs": E2E,
    "cli/fmt.mjs": FMT,
    "cli/notes.txt": "notes\n",
  });
  git(["init", "--quiet", "--initial-branch=main"], seed);
  identity(seed);
  git(["add", "-A"], seed);
  git(["commit", "--quiet", "-m", "init"], seed);
  const remote = join(workDir, name, "remote.git");
  const user = join(workDir, name, "user");
  git(["clone", "--quiet", "--bare", seed, remote], workDir);
  git(["clone", "--quiet", remote, user], workDir);
  identity(user);
  // 記録した状態で、プロジェクトの check（差分テストとフォーマッター）が通る
  for (const command of ["okloom baseline", "node fmt.mjs"]) {
    const check = spawnSync(command, {
      cwd: join(user, "cli"),
      encoding: "utf8",
      env,
      shell: true,
    });
    assert.equal(check.status, 0, `${command}: ${check.stdout}${check.stderr}`);
  }

  const dir = join(workDir, name);
  const ghState = join(dir, "gh-state.json");
  const script = join(dir, "claude-script.json");
  const state: FakeGhState = {
    labels: [{ name: "okloom" }],
    issues: [
      {
        number: 1,
        title: "--loud を足す",
        body: "### ゴール\n\n--loud を足す\n\n### 理由\n\n使う人がいるため\n\n### 完了条件\n\n- --loud で大文字になり、ヘルプに出る\n\n### 参考\n\n_No response_",
        labels: ["okloom"],
      },
    ],
  };
  writeFileSync(ghState, JSON.stringify(state));
  const runs: FakeRun[] = [
    {
      expect: {
        agent: "okloom:worker",
        promptIncludes: ["## 現在の動作の記録（okloom baseline）", "違いを隠したり"],
      },
      writeFiles: { "app.mjs": APP_LOUD },
      commands: [
        ["git", "add", "-A"],
        ["git", "commit", "--quiet", "-m", "--loud を足す"],
      ],
      result: "--loud を足しました",
      costUsd: 0.5,
    },
    {
      expect: {
        agent: "okloom:evaluator",
        promptIncludes: ["「現在の動作の記録と違う入力」（`help`）", "+ usage: app [--loud] NAME"],
      },
      structuredOutput: {
        criteria: [{ index: 1, result: "pass", reason: "満たしている", evidence: ["cli/app.mjs"] }],
        concerns: [],
        summary: "判定しました",
        okloomReports: [],
        baselineChanges: [{ id: "help", intended: true, reason: "--loud を足すとヘルプが変わる" }],
      },
      result: "判定しました",
      costUsd: 0.25,
    },
  ];
  writeFileSync(script, JSON.stringify({ runs }));
  return {
    remote,
    run: () =>
      runCli(["run", "--no-merge"], {
        cwd: join(user, "cli"),
        logs: fakeLogs({ ghState, script }),
        env: {
          ...env,
          OKLOOM_HOME: join(dir, "home"),
          OKLOOM_GH: fakeGh,
          OKLOOM_FAKE_GH_STATE: ghState,
          OKLOOM_CLAUDE: fakeClaude,
          OKLOOM_FAKE_CLAUDE_SCRIPT: script,
        },
      }),
    state: (): FakeGhState => JSON.parse(readFileSync(ghState, "utf8")),
    calls: (): FakeCall[] =>
      readFileSync(`${script}.calls.jsonl`, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as FakeCall),
  };
}

test("okloom run：Issue が求める違いは、評価役の判定の後に記録し直し、そのファイルだけをプロジェクトの整形のコマンドで整えて PR にする", () => {
  const repo = repository("formatted", [
    { command: "node fmt.mjs --write", reason: REWRITES_REASON, sources: [] },
  ]);
  const result = repo.run();
  assert.equal(result.status, 0, result.detail);
  assert.match(result.stdout, /1 回目：検証ゲートと評価役に合格しました/, result.detail);
  assert.match(
    result.stdout,
    /現在の動作の記録を、違った 1 件の入力について記録し直します/,
    result.detail,
  );
  assert.match(
    result.stdout,
    /記録し直したコミットで、検証ゲートをもう一度回します/,
    result.detail,
  );
  assert.match(
    result.stdout,
    /記録し直したファイルを整形します: node fmt\.mjs --write/,
    result.detail,
  );
  assert.match(result.stdout, /プロジェクトの整形のコマンドで記録を整えました/, result.detail);

  const pr = repo.state().pullRequests?.[0];
  assert.ok(pr, result.detail);
  assert.equal(pr.headCommit, git(["rev-parse", `refs/heads/${pr.head}`], repo.remote));
  assert.equal(
    git(["log", "-1", "--format=%s", pr.headCommit], repo.remote),
    "現在の動作の記録を更新（Issue #1）",
  );
  // 記録し直したコミットは、記録のファイルだけを変える（整形のコマンドが書き換えた notes.txt は入らない）
  assert.deepEqual(
    git(["diff", "--name-only", `${pr.headCommit}~1`, pr.headCommit], repo.remote).split("\n"),
    ["cli/.okloom/baseline.json"],
  );
  const text = git(["show", `${pr.headCommit}:cli/.okloom/baseline.json`], repo.remote);
  assert.equal(`${text}\n`, tabbed(JSON.parse(text)));
  const after = JSON.parse(text) as BaselineFile;
  const expected = (file: BaselineFile, id: string) =>
    file.cases.find((c) => c.id === id)?.expected;
  assert.deepEqual(expected(after, "greet"), expected(baselineFile, "greet"));
  assert.match(JSON.stringify(expected(after, "help")), /usage: app \[--loud\] NAME/);
  assert.equal(
    after.commit,
    git(["rev-parse", `${pr.headCommit}~1`], repo.remote),
    "記録には、記録した作業役のコミットを残す",
  );
  assert.equal(
    git(["show", `${pr.headCommit}:cli/notes.txt`], repo.remote),
    "notes",
    "整形のコマンドがほかのファイルに書いた変更はコミットしない",
  );
  assert.match(pr.body, /### 現在の動作の記録の更新/);
  assert.match(pr.body, /- `help`（記録した理由：--help の出力）/);
  assert.match(pr.body, /\| `help` \| Issue が求める変化 \| --loud を足すとヘルプが変わる \|/);
  assert.match(pr.body, /整形：プロジェクトの整形のコマンドで記録を整えました/);
  assert.match(pr.body, /`node fmt\.mjs --write`：通る/);

  // 1 回目のゲートは違いを残し、記録し直した後のゲートは違いなしで合格
  const runDir = /実行記録: (.+)/.exec(result.stdout)?.[1]?.trim();
  assert.ok(runDir, result.detail);
  const gate = (name: string) => JSON.parse(readFileSync(join(runDir, name, "gate.json"), "utf8"));
  assert.deepEqual(
    gate("gate-1").baselineChanges.map((c: { id: string }) => c.id),
    ["help"],
  );
  assert.equal(gate("gate-1-baseline").ok, true);
  assert.deepEqual(gate("gate-1-baseline").baselineChanges, []);
  assert.equal(repo.calls().length, 2);
});

test("okloom run：整形のコマンドがなければ Okloom の書き方のまま進み、回し直す ① で落ちて人に回る", () => {
  const repo = repository("unformatted", []);
  const result = repo.run();
  assert.equal(result.status, 1, result.detail);
  assert.match(
    result.stdout,
    /整形のコマンドがないので、Okloom の書き方のまま記録しました/,
    result.detail,
  );
  assert.match(
    `${result.stdout}${result.stderr}`,
    /記録し直した後の検証ゲートで落ちました/,
    result.detail,
  );
  const state = repo.state();
  assert.deepEqual(state.pullRequests ?? [], []);
  assert.ok(state.issues[0]?.labels.includes("okloom:needs-human"));
});
