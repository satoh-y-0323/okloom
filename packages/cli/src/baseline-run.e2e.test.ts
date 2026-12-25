/**
 * 差分テスト（`okloom baseline`）を check に入れたプロジェクトで、振る舞いを変える Issue を `okloom run` で
 * 処理する流れ（docs/decisions.md「M3 #103」）を、ビルドした CLI と偽の claude・偽の gh で確かめる。
 *
 * - 検証ゲート：記録と違う入力があるだけなら、allow のときは落とさずに違いを残す。fail（既定）なら落とす。
 *   差分テストでないコマンドが報告を書いても数えない。Okloom が記録し直した記録は、中身が同じなら保護されたパスの
 *   変更に数えない
 * - Issue が求める違い：評価役が入力ごとに intended と判定すると、Okloom が違った入力だけを記録し直してコミットし、
 *   検証ゲートを回し直して PR を作る
 * - Issue が求めていない違い：評価役が intended でないと判定すると不合格で、作業役にやり直させる
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  type BaselineFile,
  type Case,
  parseBaselineFile,
  recordCases,
  type Target,
} from "./baseline.ts";
import { runGate } from "./gate.ts";
import { cliEntry as entry, fakeLogs, runCli } from "./testing/cli-run.ts";
import type { FakeCall, FakeRun } from "./testing/fake-claude.ts";
import type { FakeGhState } from "./testing/fake-gh.ts";

const fakeClaude = fileURLToPath(new URL("./testing/fake-claude.ts", import.meta.url));
const fakeGh = fileURLToPath(new URL("./testing/fake-gh.ts", import.meta.url));
const workDir = mkdtempSync(join(tmpdir(), "okloom-baseline-run-e2e-"));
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
}

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

// 記録の対象の CLI。--help と、名前を受け取って挨拶する
const APP = `const args = process.argv.slice(2);
if (args[0] === "--help") {
  console.log("usage: app NAME");
  process.exit(0);
}
console.log("hello " + args[0]);
`;
// Issue が求める変更：--loud を足す（ヘルプの出力も変わる）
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

const config = {
  version: 1,
  check: { commands: ["okloom baseline"] },
  e2e: { commands: ["node e2e.mjs"], evidence: ["evidence/"] },
  protectedPaths: ["e2e.mjs"],
  issueLabels: ["okloom"],
  approval: { maxChangedFiles: 10, maxChangedLines: 200, escalatePaths: [], escalateLabels: [] },
};

// 記録：いまの app.mjs の --help と挨拶を、本物の記録の処理で記録する
const seed = join(workDir, "seed");
mkdirSync(seed, { recursive: true });
write(seed, {
  "cli/.okloom/config.json": `${JSON.stringify(config, null, 2)}\n`,
  "cli/.gitignore": "evidence/\n",
  "cli/app.mjs": APP,
  "cli/e2e.mjs": E2E,
});
const target: Target = { kind: "cli", command: "node app.mjs", evidence: [] };
const initial: Case[] = [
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
const recorded = await recordCases(target, initial, join(seed, "cli"), {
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
assert.ok(parseBaselineFile(JSON.parse(JSON.stringify(baselineFile))).ok);
write(seed, { "cli/.okloom/baseline.json": `${JSON.stringify(baselineFile, null, 2)}\n` });
git(["init", "--quiet", "--initial-branch=main"], seed);
identity(seed);
git(["add", "-A"], seed);
git(["commit", "--quiet", "-m", "init"], seed);
const baseCommit = git(["rev-parse", "HEAD"], seed);

let serial = 0;
/** 検証ゲートを動かす worktree（seed の clone）を作り、files を書いてコミットする */
function worktreeWith(files: Record<string, string>): string {
  const dir = join(workDir, `wt-${++serial}`);
  git(["clone", "--quiet", seed, dir], workDir);
  identity(dir);
  write(dir, files);
  git(["add", "-A"], dir);
  git(["commit", "--quiet", "--allow-empty", "-m", "change"], dir);
  return dir;
}

test("検証ゲート：記録と違う入力があるだけなら、allow のときだけ落とさずに違いを残す", async () => {
  const dir = worktreeWith({ "cli/app.mjs": APP_LOUD });
  const gate = (name: string, allow: boolean) =>
    runGate({
      sandbox: null,
      worktreeDir: dir,
      baseRef: baseCommit,
      projectDir: "cli",
      outDir: join(workDir, "gates", `${serial}-${name}`),
      env,
      ...(allow ? { baselineChanges: "allow" as const } : {}),
    });

  // 既定（fail）：これまでどおり ① で落ちる
  const failed = await gate("fail", false);
  assert.equal(failed.ok, false);
  assert.equal(failed.failure?.stage, "check");
  assert.equal(failed.failure?.command, "okloom baseline");
  assert.deepEqual(failed.baselineChanges, []);

  // allow：落とさずに、違った入力（help だけ）を残して ② まで進む
  const allowed = await gate("allow", true);
  assert.equal(allowed.ok, true, JSON.stringify(allowed.failure));
  assert.deepEqual(
    allowed.baselineChanges.map((c) => c.id),
    ["help"],
  );
  assert.match(allowed.baselineChanges[0]?.diffs.join("\n") ?? "", /\+ usage: app \[--loud\] NAME/);
  assert.ok(allowed.passedStages.includes("evidence"));
  const check = allowed.commands.find((c) => c.stage === "check");
  assert.equal(check?.exitCode, 1);
});

test("検証ゲート：動かせない入力・差分テストでないコマンドの報告は、allow でも落とす", async () => {
  // 差分テストそのものを動かせない（記録を読めない）ときは報告がなく、allow でも ① で落ちる
  const brokenRecord = worktreeWith({ "cli/app.mjs": APP_LOUD });
  write(brokenRecord, { "cli/.okloom/baseline.json": "{" });
  git(["commit", "--quiet", "-am", "壊す"], brokenRecord);
  const unreadable = await runGate({
    sandbox: null,
    worktreeDir: brokenRecord,
    baseRef: git(["rev-parse", "HEAD"], brokenRecord),
    projectDir: "cli",
    outDir: join(workDir, "gates", "unreadable"),
    env,
    baselineChanges: "allow",
  });
  assert.equal(unreadable.ok, false);
  assert.equal(unreadable.failure?.command, "okloom baseline");

  // check のほかのコマンドが、報告の置き場所に「違いだけ」の報告を書いて落ちても、差分テストではないので数えない
  const fake = `import { writeFileSync } from "node:fs";
writeFileSync(process.env.OKLOOM_BASELINE_REPORT, JSON.stringify({ version: 1, ok: false, cases: [{ id: "x", reason: "r", status: "changed", diffs: ["d"] }] }));
process.exit(1);
`;
  const dir = worktreeWith({ "cli/fake-check.mjs": fake });
  write(dir, {
    "cli/.okloom/config.json": `${JSON.stringify({ ...config, check: { commands: ["node fake-check.mjs"] } }, null, 2)}\n`,
  });
  git(["commit", "--quiet", "-am", "設定"], dir);
  const result = await runGate({
    sandbox: null,
    worktreeDir: dir,
    baseRef: git(["rev-parse", "HEAD"], dir),
    projectDir: "cli",
    outDir: join(workDir, "gates", "fake-report"),
    env,
    baselineChanges: "allow",
  });
  assert.equal(result.ok, false);
  assert.equal(result.failure?.command, "node fake-check.mjs");
  assert.deepEqual(result.baselineChanges, []);
});

test("検証ゲート：出力の量の上限で止めた差分テストは、「違いだけ」の報告があっても落とし、直し方を示す（#441）", async () => {
  // 報告を書いてから、止められるまで出力を続ける okloom。止めなければ 128 MiB で終わる
  const bin = join(workDir, "flood-bin");
  write(bin, {
    "okloom.mjs": `import { writeFileSync } from "node:fs";
import { once } from "node:events";
writeFileSync(process.env.OKLOOM_BASELINE_REPORT, JSON.stringify({ version: 1, ok: false, cases: [{ id: "x", reason: "r", status: "changed", diffs: ["d"] }] }));
const chunk = ("x".repeat(1023) + "\\n").repeat(1024);
for (let i = 0; i < 128; i++) if (!process.stdout.write(chunk)) await once(process.stdout, "drain");
process.exitCode = 1;
`,
    okloom: `#!/bin/sh\nexec node "${join(bin, "okloom.mjs")}" "$@"\n`,
    "okloom.cmd": `@node "${join(bin, "okloom.mjs")}" %*\r\n`,
  });
  chmodSync(join(bin, "okloom"), 0o755);
  const outDir = join(workDir, "gates", "flood");
  const result = await runGate({
    sandbox: null,
    worktreeDir: worktreeWith({}),
    baseRef: baseCommit,
    projectDir: "cli",
    outDir,
    env: { ...env, [pathKey]: `${bin}${delimiter}${env[pathKey]}` },
    baselineChanges: "allow",
  });
  assert.equal(result.ok, false, JSON.stringify(result.commands));
  assert.equal(result.failure?.command, "okloom baseline");
  assert.deepEqual(result.baselineChanges, []);
  assert.match(
    result.failure?.outputTail ?? "",
    /出力が上限（100 MiB）を超えたので止めました。コマンドの出力を減らすか、出力をファイルに向けて/,
  );
  rmSync(outDir, { recursive: true, force: true });
});

test("検証ゲート：Okloom が記録し直した記録は、中身が同じときだけ保護されたパスの変更に数えない", async () => {
  const changed = { ...baselineFile, commit: "1".repeat(40) };
  const dir = worktreeWith({
    "cli/.okloom/baseline.json": `${JSON.stringify(changed, null, 2)}\n`,
  });
  const path = "cli/.okloom/baseline.json";
  const blob = git(["rev-parse", `HEAD:${path}`], dir);
  const gate = (name: string, recordedBaseline: { path: string; blob: string } | null) =>
    runGate({
      sandbox: null,
      worktreeDir: dir,
      baseRef: baseCommit,
      projectDir: "cli",
      outDir: join(workDir, "gates", `recorded-${name}`),
      env,
      recordedBaseline,
    });
  const none = await gate("none", null);
  assert.equal(none.failure?.kind, "protected_path_changed");
  assert.deepEqual(none.failure?.paths, [".okloom/baseline.json"]);
  const same = await gate("same", { path, blob });
  assert.equal(same.ok, true, JSON.stringify(same.failure));
  const other = await gate("other", {
    path,
    blob: git(["rev-parse", `${baseCommit}:${path}`], dir),
  });
  assert.equal(other.failure?.kind, "protected_path_changed");
});

// ---------------------------------------------------------------------------
// okloom run

const remote = join(workDir, "remote.git");
const user = join(workDir, "user");
git(["clone", "--quiet", "--bare", seed, remote], workDir);
git(["clone", "--quiet", remote, user], workDir);
identity(user);
const home = join(workDir, "home");

const body = (goal: string, done: string): string =>
  `### ゴール\n\n${goal}\n\n### 理由\n\n使う人がいるため\n\n### 完了条件\n\n- ${done}\n\n### 参考\n\n_No response_`;

function scenario(
  name: string,
  issue: { number: number; title: string; done: string },
  runs: FakeRun[],
) {
  const dir = join(workDir, name);
  mkdirSync(dir, { recursive: true });
  const ghState = join(dir, "gh-state.json");
  const script = join(dir, "claude-script.json");
  const initial: FakeGhState = {
    labels: [{ name: "okloom" }],
    issues: [
      {
        number: issue.number,
        title: issue.title,
        body: body(issue.title, issue.done),
        labels: ["okloom"],
      },
    ],
  };
  writeFileSync(ghState, JSON.stringify(initial));
  writeFileSync(script, JSON.stringify({ runs }));
  return {
    run: () =>
      runCli(["run", "--no-merge"], {
        cwd: join(user, "cli"),
        logs: fakeLogs({ ghState, script }),
        env: {
          ...env,
          OKLOOM_HOME: home,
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

function worker(files: Record<string, string>, message: string, promptIncludes: string[]): FakeRun {
  return {
    expect: { agent: "okloom:worker", promptIncludes },
    writeFiles: files,
    commands: [
      ["git", "add", "-A"],
      ["git", "commit", "--quiet", "-m", message],
    ],
    result: message,
    costUsd: 0.5,
  };
}

/** 評価役が判定を終えた印（worktree の外）。印があると、APP_STAGES が index だけに変更を入れる */
const judgedMark = join(workDir, "judged");
const APP_STAGES = `import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
if (existsSync(${JSON.stringify(judgedMark)})) {
  const id = execFileSync("git", ["hash-object", "-w", "--stdin"], { input: "not judged\\n", encoding: "utf8" }).trim();
  execFileSync("git", ["update-index", "--add", "--cacheinfo", "100644," + id + ",cli/app.mjs"]);
}
${APP_LOUD}`;

function evaluator(
  baselineChanges: { id: string; intended: boolean; reason: string }[] | undefined,
  promptIncludes: string[],
  commands: string[][] = [],
): FakeRun {
  return {
    expect: { agent: "okloom:evaluator", promptIncludes },
    commands,
    structuredOutput: {
      criteria: [{ index: 1, result: "pass", reason: "満たしている", evidence: ["cli/app.mjs"] }],
      concerns: [],
      summary: "判定しました",
      okloomReports: [],
      ...(baselineChanges === undefined ? {} : { baselineChanges }),
    },
    result: "判定しました",
    costUsd: 0.25,
  };
}

function runDirOf(stdout: string): string {
  const dir = /実行記録: (.+)/.exec(stdout)?.[1]?.trim();
  assert.ok(dir, stdout);
  return dir;
}

test("okloom run：Issue が求める違いは、評価役の判定の後に Okloom が記録し直して PR にする", () => {
  const s = scenario(
    "intended",
    { number: 1, title: "--loud を足す", done: "--loud で大文字になり、ヘルプに出る" },
    [
      worker({ "app.mjs": APP_LOUD }, "--loud を足す", [
        "## 現在の動作の記録（okloom baseline）",
        "違いを隠したり",
      ]),
      evaluator(
        [{ id: "help", intended: true, reason: "--loud を足すとヘルプが変わる" }],
        ["「現在の動作の記録と違う入力」（`help`）", "+ usage: app [--loud] NAME"],
      ),
    ],
  );
  const result = s.run();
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

  // PR の head は、記録し直したコミット。記録の help だけが変わり、greet はそのまま
  const pr = s.state().pullRequests?.[0];
  assert.ok(pr);
  assert.equal(pr.headCommit, git(["rev-parse", `refs/heads/${pr.head}`], remote));
  assert.match(
    git(["log", "-1", "--format=%s", pr.headCommit], remote),
    /^現在の動作の記録を更新（Issue #1）$/,
  );
  assert.deepEqual(
    git(["diff", "--name-only", `${pr.headCommit}~1`, pr.headCommit], remote).split("\n"),
    ["cli/.okloom/baseline.json"],
  );
  const after = JSON.parse(
    git(["show", `${pr.headCommit}:cli/.okloom/baseline.json`], remote),
  ) as BaselineFile;
  const expected = (file: BaselineFile, id: string) =>
    file.cases.find((c) => c.id === id)?.expected;
  assert.deepEqual(expected(after, "greet"), expected(baselineFile, "greet"));
  assert.match(JSON.stringify(expected(after, "help")), /usage: app \[--loud\] NAME/);
  assert.equal(after.commit, git(["rev-parse", `${pr.headCommit}~1`], remote));
  assert.match(pr.body, /### 現在の動作の記録の更新/);
  assert.match(pr.body, /- `help`（記録した理由：--help の出力）/);
  assert.match(pr.body, /\| `help` \| Issue が求める変化 \| --loud を足すとヘルプが変わる \|/);
  // readiness.json がないので、整形せずに Okloom の書き方のまま記録する（M3 #111）
  assert.match(pr.body, /整形：整形のコマンドがないので、Okloom の書き方のまま記録しました/);

  // 1 回目のゲートは違いを残し、記録し直した後のゲートは違いなしで合格
  const runDir = runDirOf(result.stdout);
  const first = JSON.parse(readFileSync(join(runDir, "gate-1", "gate.json"), "utf8"));
  assert.deepEqual(
    first.baselineChanges.map((c: { id: string }) => c.id),
    ["help"],
  );
  const again = JSON.parse(readFileSync(join(runDir, "gate-1-baseline", "gate.json"), "utf8"));
  assert.equal(again.ok, true);
  assert.deepEqual(again.baselineChanges, []);
  assert.equal(s.calls().length, 2);
});

test("okloom run：判定の後にプロジェクトのコマンドが index に入れた変更は、記録のコミットに混ざらず、人に回る（#439）", () => {
  const s = scenario(
    "staged",
    { number: 9, title: "--loud を足す", done: "--loud で大文字になり、ヘルプに出る" },
    [
      worker({ "app.mjs": APP_STAGES }, "--loud を足す", []),
      evaluator(
        [{ id: "help", intended: true, reason: "--loud を足すとヘルプが変わる" }],
        [],
        [
          [
            process.execPath,
            "-e",
            `require("node:fs").writeFileSync(${JSON.stringify(judgedMark)}, "")`,
          ],
        ],
      ),
    ],
  );
  const result = s.run();
  rmSync(judgedMark, { force: true });
  assert.equal(result.status, 0, result.detail);
  const run = JSON.parse(
    readFileSync(join(runDirOf(`${result.stdout}${result.stderr}`), "run.json"), "utf8"),
  );
  assert.deepEqual(
    run.approval.hits.find((hit: { rule: string }) => hit.rule === "files_rewritten")?.items,
    ["現在の動作の記録し直し: cli/app.mjs（この変更に含まれるファイル）"],
    result.detail,
  );
  assert.ok(s.state().pullRequests?.[0]?.labels?.includes("okloom:needs-review"), result.detail);
  assert.deepEqual(
    git(["diff", "--name-only", `${run.branch}~1`, run.branch], user).split("\n"),
    ["cli/.okloom/baseline.json"],
    result.detail,
  );
});

test("okloom run：Issue が求めていない違いは不合格で、作業役に記録どおりに戻させる", () => {
  const unintended = APP.replace('"hello "', '"hi "');
  const s = scenario(
    "unintended",
    { number: 2, title: "README を足す", done: "README.md がある" },
    [
      worker({ "app.mjs": unintended, "README.md": "# app\n" }, "README を足す", []),
      evaluator(
        [{ id: "greet", intended: false, reason: "Issue は挨拶を変えることを求めていない" }],
        ["`greet`"],
      ),
      worker({ "app.mjs": APP }, "挨拶を戻す", [
        "入力 `greet` は、Issue が求める変化ではありません",
        "記録どおりに戻してください",
      ]),
      evaluator(undefined, ["README.md がある"]),
    ],
  );
  const result = s.run();
  assert.equal(result.status, 0, result.detail);
  assert.match(result.stdout, /1 回目：評価役の判定で不合格（fail）/, result.detail);
  assert.match(result.stdout, /2 回目：検証ゲートと評価役に合格しました/, result.detail);
  assert.doesNotMatch(result.stdout, /記録し直します/, result.detail);
  // 2 回目の評価役には、記録との違いの判定を求めない
  const calls = s.calls();
  assert.equal(calls.length, 4);
  assert.doesNotMatch(calls[3]?.prompt ?? "", /baselineChanges/);
  const pr = s.state().pullRequests?.[0];
  assert.ok(pr);
  assert.equal(git(["log", "-1", "--format=%s", pr.headCommit], remote), "挨拶を戻す");
  assert.equal(
    git(["diff", `${baseCommit}`, pr.headCommit, "--", "cli/.okloom/baseline.json"], remote),
    "",
  );
  assert.doesNotMatch(pr.body, /### 現在の動作の記録の更新/);
});
