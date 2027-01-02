/**
 * 自動マージの `okloom run` の E2E（merge*.e2e.test.ts）の共通の準備。ビルドした CLI（dist/okloom.js）の
 * `okloom run` で、承認判定で自動マージしてよいとされた PR の自動マージ（merge.ts）を通す。GitHub は偽の gh、
 * claude は偽の claude、リモートは一時ディレクトリの bare リポジトリ。偽の gh の `pr merge` は bare リポジトリの
 * ベースブランチを本当に進める。作業役の間に「ほかの PR が先にマージされた」ことは、作業役の台本の中で別の
 * clone からベースブランチに push して作る。本物の GitHub と claude には触れない。
 * 読み込んだテストのファイルごとに別の一時ディレクトリを作る。Node 22 の `--test-timeout` はテスト 1 件ではなく
 * ファイル全体にかかるため、役割ごとにファイルを分けている（#356）
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after } from "node:test";
import { fileURLToPath } from "node:url";
import { type LoadedRun, readRunRecords, runsDirOf } from "../records.ts";
import { type CliRun, fakeLogs, runCli, startCli } from "./cli-run.ts";
import { e2eProjectsDir } from "./e2e-projects-dir.ts";
import type { FakeRun } from "./fake-claude.ts";
import type { FakeGhCall, FakeGhCheck, FakeGhIssue, FakeGhState } from "./fake-gh.ts";
import { isolatedHome } from "./isolated-home.ts";
import { MERGE_SAFETY_TIMEOUT_MS } from "./merge-timing.ts";

export const fakeClaude = fileURLToPath(new URL("./fake-claude.ts", import.meta.url));
export const fakeGh = fileURLToPath(new URL("./fake-gh.ts", import.meta.url));
export const workDir = mkdtempSync(join(tmpdir(), "okloom-merge-e2e-"));
/** okloom を動かす clone・worktree・家の置き場所 */
const projectsDir = e2eProjectsDir("okloom-merge-e2e-");
after(() => {
  for (const path of [workDir, projectsDir]) rmSync(path, { recursive: true, force: true });
});

const { NODE_TEST_CONTEXT: _, ...baseEnv } = process.env;

export function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

export function identity(repo: string): void {
  git(["config", "user.name", "okloom-test"], repo);
  git(["config", "user.email", "okloom-test@example.invalid"], repo);
  git(["config", "commit.gpgsign", "false"], repo);
}

export function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

export const configOf = (label: string) => ({
  version: 1,
  check: { commands: ["node check.mjs"] },
  e2e: { commands: ["node e2e.mjs"], evidence: ["evidence/"] },
  // 障害の Issue の再現テストの置き場所（M6 #200）
  tests: ["tests/"],
  protectedPaths: ["check.mjs", "e2e.mjs"],
  issueLabels: ["okloom", label],
  approval: { maxChangedFiles: 5, maxChangedLines: 50, escalateLabels: ["security"] },
  // 障害の Issue（M6 #199）。ラベル incident の付いた Issue だけが障害になる
  incident: { labels: ["incident"], severityLabels: { high: ["severity:high"] } },
});

// ① は src/ のどれかが broken なら落ちる。src/rules.txt が no-ok なら、ok のファイルがあると落ちる
// （ベースだけなら通り、PR と合わせると落ちる変更を作るため）。tests/ のテストも動かす。② は src/ の中身を証拠に書く
export const CHECK = `import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
for (const file of existsSync("tests") ? readdirSync("tests") : []) {
  if (spawnSync(process.execPath, ["tests/" + file], { stdio: "inherit" }).status !== 0) {
    console.error("check: tests/" + file + " failed");
    process.exit(1);
  }
}
export const values = readdirSync("src").map((name) => [name, readFileSync("src/" + name, "utf8").trim()]);
if (values.some(([, value]) => value === "broken")) {
  console.error("check: broken");
  process.exit(1);
}
export const rules = existsSync("src/rules.txt") ? readFileSync("src/rules.txt", "utf8").trim() : "";
if (rules === "no-ok" && values.some(([, value]) => value === "ok")) {
  console.error("check: ok is not allowed (key " + (process.env.OPENAI_API_KEY ?? "none") + ")");
  process.exit(1);
}
console.log("check: " + values.map(([name, value]) => name + "=" + value).join(" "));
`;
export const E2E = `import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
mkdirSync("evidence", { recursive: true });
export const values = readdirSync("src").map((name) => name + "=" + readFileSync("src/" + name, "utf8").trim());
writeFileSync("evidence/result.txt", values.join("\\n") + "\\n");
`;

export const projectFiles = (dir: string, label: string): Record<string, string> => ({
  [`${dir}/.okloom/config.json`]: `${JSON.stringify(configOf(label), null, 2)}\n`,
  [`${dir}/.gitignore`]: "evidence/\n",
  [`${dir}/check.mjs`]: CHECK,
  [`${dir}/e2e.mjs`]: E2E,
  [`${dir}/src/value.txt`]: "base\n",
});

export const goodBody = (goal: string): string =>
  `### ゴール\n\n${goal}\n\n### 理由\n\n使う人がいるため\n\n### 完了条件\n\n- src/value.txt が ok になっている\n`;

/**
 * 1 つのテスト用の、リモート（bare）・利用者の clone・「ほかの PR」を push する clone（side）。
 * プロジェクトは app（ラベル example:app）と app2（ラベル example:app2）
 */
export function fixture(name: string, seedFiles: Record<string, string> = {}) {
  const dir = join(workDir, name);
  const seed = join(dir, "seed");
  const remote = join(dir, "remote.git");
  const place = join(projectsDir, name);
  const user = join(place, "user");
  const sideDir = join(dir, "side");
  mkdirSync(seed, { recursive: true });
  git(["init", "--quiet", "--initial-branch=main"], seed);
  identity(seed);
  write(seed, {
    "README.md": "# repo\n",
    ...projectFiles("app", "example:app"),
    ...projectFiles("app2", "example:app2"),
    ...seedFiles,
  });
  git(["add", "-A"], seed);
  git(["commit", "--quiet", "-m", "init"], seed);
  git(["clone", "--quiet", "--bare", seed, remote], dir);
  git(["clone", "--quiet", remote, user], dir);
  identity(user);
  // 使わないテストが多いので、初めて使うときに作る。中身は、いつ作っても始めのコミット
  const sideOf = (): string => {
    if (existsSync(sideDir)) return sideDir;
    git(["clone", "--quiet", seed, sideDir], dir);
    git(["remote", "set-url", "origin", remote], sideDir);
    identity(sideDir);
    return sideDir;
  };
  const ghState = join(dir, "gh-state.json");
  const remoteMain = () => git(["rev-parse", "refs/heads/main"], remote);
  return {
    dir,
    /** worktree の置き場所（OKLOOM_HOME） */
    home: join(place, "home"),
    /** 起動する CLI の家のディレクトリを作る場所 */
    place,
    remote,
    user,
    get side(): string {
      return sideOf();
    },
    ghState,
    remoteMain,
    /** 作業役の台本の中で push する「ほかの PR」のコミットを、side に作っておく */
    sideCommit(files: Record<string, string>): string {
      const side = sideOf();
      write(side, files);
      git(["add", "-A"], side);
      git(["commit", "--quiet", "-m", "ほかの PR"], side);
      return git(["rev-parse", "HEAD"], side);
    },
    /** side のコミットをリモートの main に push する、作業役の台本のコマンド */
    pushSide: (): string[] => ["git", "-C", sideOf(), "push", "--quiet", "origin", "HEAD:main"],
    gh(issues: FakeGhIssue[], ci?: FakeGhCheck[], extra: Partial<FakeGhState> = {}): void {
      const labels = [
        "okloom",
        "example:app",
        "example:app2",
        "security",
        "incident",
        "severity:high",
      ].map((n) => ({
        name: n,
      }));
      const state: FakeGhState = { labels, issues, ...(ci === undefined ? {} : { ci }), ...extra };
      writeFileSync(ghState, JSON.stringify(state));
    },
    state: (): FakeGhState => readGhState(ghState),
    /** gh にさせた操作の名前（fake-gh.ts の op）。呼んだ順 */
    ops: (): string[] =>
      readFileSync(`${ghState}.calls.jsonl`, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => (JSON.parse(line) as FakeGhCall).op),
  };
}
export type Fixture = ReturnType<typeof fixture>;

export function worker(value: string, extra: string[][] = []): FakeRun {
  return {
    expect: { agent: "okloom:worker" },
    writeFiles: { "src/value.txt": `${value}\n` },
    commands: [
      ["git", "add", "-A"],
      ["git", "commit", "--quiet", "-m", `value を ${value}`],
      ...extra,
    ],
    result: `value を ${value} にしました`,
    costUsd: 0.5,
  };
}

export const evaluator: FakeRun = {
  expect: { agent: "okloom:evaluator" },
  structuredOutput: {
    criteria: [{ index: 1, result: "pass", reason: "ok", evidence: ["src/value.txt"] }],
    concerns: [],
    summary: "完了条件を満たしている",
  },
  result: "判定しました",
  costUsd: 0.25,
};

export function runArgs(
  f: Fixture,
  project: string,
  runs: FakeRun[],
  script = "claude-script.json",
  extraArgs: readonly string[] = [],
  extraEnv: Record<string, string> = {},
  resume?: FakeRun,
) {
  const scriptPath = join(f.dir, script);
  writeFileSync(scriptPath, JSON.stringify({ runs, resume }));
  // 同じ場所で続けて動かすときは、台本を始めから使う（偽の claude は、呼び出しの記録の行数で進む）
  rmSync(`${scriptPath}.calls.jsonl`, { force: true });
  return {
    args: ["run", ...extraArgs],
    options: {
      cwd: join(f.user, project),
      logs: fakeLogs({ ghState: f.ghState, script: scriptPath }),
      env: {
        ...baseEnv,
        ...isolatedHome(f.place),
        OKLOOM_HOME: f.home,
        OKLOOM_GH: fakeGh,
        OKLOOM_FAKE_GH_STATE: f.ghState,
        OKLOOM_CLAUDE: fakeClaude,
        OKLOOM_FAKE_CLAUDE_SCRIPT: scriptPath,
        OKLOOM_MERGE_POLL_MS: "20",
        OKLOOM_MERGE_TIMEOUT_MS: MERGE_SAFETY_TIMEOUT_MS,
        ...extraEnv,
      },
    },
  };
}

export function runSync(
  f: Fixture,
  project: string,
  runs: FakeRun[],
  extraArgs: readonly string[] = [],
  extraEnv: Record<string, string> = {},
  /** 合格の後の指摘（#487）への応答。省けば、指摘のない応答 */
  resume?: FakeRun,
): CliRun {
  const script = "claude-script.json";
  const { args, options } = runArgs(f, project, runs, script, extraArgs, extraEnv, resume);
  return runCli(args, options);
}

export function runAsync(
  f: Fixture,
  project: string,
  runs: FakeRun[],
  script: string,
): Promise<CliRun> & { stdout: () => string } {
  const { args, options } = runArgs(f, project, runs, script);
  const started = startCli(args, options);
  // 動いている途中の標準出力を読めるようにする（順番待ちに入ったかを確かめる）
  return Object.assign(started.done, { stdout: started.stdout });
}

export const issueOf = (number: number, label = "example:app"): FakeGhIssue => ({
  number,
  title: `value を ok にする（${number}）`,
  body: goodBody(`value を ok にする（${number}）`),
  labels: ["okloom", label],
});

/**
 * 自動マージの結末が期待と違ったときの失敗の文。実行記録の merge（失敗した巡の error を含む）、PR のコメント、
 * CLI の出力と偽の gh・claude の呼び出し（result.detail）を載せる（M7 #286）
 */
export function describeMerge(
  f: Fixture,
  merge: NonNullable<LoadedRun["run"]["merge"]>,
  results: readonly CliRun[],
): string {
  const comments = (f.state().pullRequests ?? []).flatMap((pr) =>
    (pr.comments ?? []).map((body) => `--- PR #${pr.number} のコメント ---\n${body}`),
  );
  return [
    `--- merge ---\n${JSON.stringify(merge, null, 2)}`,
    ...comments,
    ...results.map((result) => result.detail),
  ].join("\n");
}

/** この clone の実行記録のうち、Issue の番号のもの */
export function runOf(f: Fixture, issue: number): LoadedRun["run"] {
  const { runs, skipped } = readRunRecords(runsDirOf(f.user));
  assert.deepEqual(skipped, []);
  const found = runs.filter((r) => r.run.issue.number === issue);
  assert.equal(found.length, 1);
  const run = found[0]?.run;
  assert.ok(run);
  return run;
}

/**
 * 偽の gh の状態を読む。偽の gh は印を取って書くが、ここは実行の途中にも印を取らずに読むので、書きかけ
 * （JSON として読めない）なら読み直す。置き換え（rename）で書くと、Windows では読んでいる間の置き換えが失敗する
 */
export function readGhState(path: string): FakeGhState {
  for (let tries = 1; ; tries++) {
    try {
      return JSON.parse(readFileSync(path, "utf8")) as FakeGhState;
    } catch (error) {
      if (!(error instanceof SyntaxError) || tries >= 50) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

/** 作業役の台本のコマンド。git(...) と common（git の共通ディレクトリ）を使える */
export const gitScript = (code: string): string[] => [
  process.execPath,
  "-e",
  `const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const common = git("rev-parse", "--path-format=absolute", "--git-common-dir");
${code}`,
];
