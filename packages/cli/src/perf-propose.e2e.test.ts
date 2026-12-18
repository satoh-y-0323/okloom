/**
 * ビルドした CLI（dist/okloom.js）の `okloom perf propose` を、偽の gh と偽の claude で動かす（docs/decisions.md「#306」）。
 *
 * - `--run` なしでは計画だけを示し、claude を起動せず、Issue も作らない
 * - `--run` で、origin のベースのブランチの最新から一時的な worktree を作って setup とプロファイラーを動かし、
 *   `.cpuprofile` を上位の関数の表にまとめ、手元のパスを相対に直し、秘密を伏せて claude（Read・Grep・Glob だけ）に渡す
 * - 触るファイルと根拠を確かめ、本文に秘密が残る案・開いている同じ案・上限を超える案を捨て、残りを決まった形の
 *   `okloom:perf` の Issue にする。公開の場所に手元のパスと秘密が出ない。worktree は片付ける
 * - 設定に perf.profile がない・お試しモード・プロファイラーが落ちたときは、理由を示して何も作らない
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { LABEL_PERF } from "./forge.ts";
import { proposalKey, proposalKeyOf } from "./perf-profile.ts";
import { CLAUDE_RECORD_FILE, LOGS_DIR, PROFILE_DIR, PROPOSALS_FILE } from "./perf-propose.ts";
import { withRealPath } from "./real-path.ts";
import { type CliRun, fakeLogs, runCli } from "./testing/cli-run.ts";
import type { FakeCall, FakeRun } from "./testing/fake-claude.ts";
import type { FakeGhState } from "./testing/fake-gh.ts";

const pluginDir = fileURLToPath(new URL("../../../plugin", import.meta.url));
const fakeClaude = fileURLToPath(new URL("./testing/fake-claude.ts", import.meta.url));
const fakeGh = fileURLToPath(new URL("./testing/fake-gh.ts", import.meta.url));
const workDir = mkdtempSync(join(tmpdir(), "okloom-perf-propose-e2e-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

const { NODE_TEST_CONTEXT: _, ...baseEnv } = process.env;

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

/** プロファイラーの出力に混ぜる秘密の形（伏せられて、claude にも Issue にも出ない） */
const FAKE_TOKEN = `ghp_${"A".repeat(36)}`;

/**
 * 偽のプロファイラー。決まった中身の .cpuprofile（場所は作業ディレクトリの絶対パスの file: の URL）と、テキストでない
 * ファイルを書き、cProfile の -s tottime に似た表と、作業ディレクトリの絶対パスと秘密の形を標準出力に出す
 */
const PROFILE_SCRIPT = `import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const url = (file) => pathToFileURL(join(process.cwd(), file)).href;
const node = (id, functionName, file, lineNumber) => ({
  id, callFrame: { functionName, scriptId: String(id), url: file === "" ? "" : url(file), lineNumber, columnNumber: 0 },
  hitCount: 0, children: [],
});
const profile = {
  nodes: [node(1, "(root)", "", -1), node(2, "scanAll", "src/notes.mjs", 41), node(3, "parseLine", "src/parse.mjs", 11)],
  startTime: 0, endTime: 10000,
  samples: [2, 3, 2, 1], timeDeltas: [0, 6000, 2000, 2000],
};
mkdirSync("profile-out", { recursive: true });
writeFileSync(join("profile-out", "app.cpuprofile"), JSON.stringify(profile));
writeFileSync(join("profile-out", "app.prof"), Buffer.from([0, 1, 2, 3]));
console.log("   ncalls  tottime  percall  cumtime  percall filename:lineno(function)");
console.log("     5000    0.700    0.000    0.700    0.000 notes.mjs:42(scanAll)");
console.log("cwd: " + process.cwd());
console.log("token: ${FAKE_TOKEN}");
`;

const perfBase = {
  commands: ["node perf.mjs"],
  metrics: { heapUsedBytes: "lower" },
  target: { metric: "wallMs", minImprovementPercent: 10 },
  guards: [{ metric: "heapUsedBytes", maxRegressionPercent: 20 }],
};
const baseConfig = {
  version: 1,
  setup: ["node setup.mjs"],
  check: { commands: ["node check.mjs"] },
  e2e: { commands: ["node check.mjs"], evidence: ["evidence/"] },
  protectedPaths: ["check.mjs"],
  issueLabels: ["okloom", "example:perf"],
};

function setup(name: string, options: { profileCommand?: string; noProfile?: boolean } = {}) {
  const root = join(workDir, name);
  const origin = join(root, "origin.git");
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  git(["init", "--quiet", "--bare", "--initial-branch=main", origin], root);
  git(["init", "--quiet", "--initial-branch=main"], repo);
  git(["config", "user.name", "okloom-test"], repo);
  git(["config", "user.email", "okloom-test@example.invalid"], repo);
  git(["config", "commit.gpgsign", "false"], repo);
  const perf =
    options.noProfile === true
      ? perfBase
      : {
          ...perfBase,
          profile: {
            commands: [options.profileCommand ?? "node profile.mjs"],
            outputs: ["profile-out"],
          },
        };
  write(repo, {
    ".okloom/config.json": `${JSON.stringify({ ...baseConfig, perf }, null, 2)}\n`,
    ".gitignore": "profile-out/\nsetup-done\n",
    "setup.mjs": `import { writeFileSync } from "node:fs";\nwriteFileSync("setup-done", "ok");\n`,
    "profile.mjs": PROFILE_SCRIPT,
    "perf.mjs": `console.log("{}");\n`,
    "check.mjs": `console.log("ok");\n`,
    "src/notes.mjs":
      "export function scanAll(notes, id) {\n  return notes.find((n) => n.id === id);\n}\n",
    "src/parse.mjs": "export function parseLine(line) {\n  return line.split(',');\n}\n",
  });
  git(["add", "-A"], repo);
  git(["commit", "--quiet", "-m", "app"], repo);
  git(["remote", "add", "origin", origin], repo);
  git(["push", "--quiet", "origin", "main"], repo);
  const ghState = join(root, "gh-state.json");
  const script = join(root, "claude-script.json");
  return { root, origin, repo, ghState, script };
}

type Fixture = ReturnType<typeof setup>;

function okloom(fixture: Fixture, args: readonly string[]): CliRun {
  return runCli(["perf", "propose", ...args], {
    cwd: fixture.repo,
    logs: fakeLogs({ ghState: fixture.ghState, script: fixture.script }),
    env: {
      ...baseEnv,
      OKLOOM_HOME: join(fixture.root, "home"),
      OKLOOM_GH: fakeGh,
      OKLOOM_FAKE_GH_STATE: fixture.ghState,
      OKLOOM_CLAUDE: fakeClaude,
      OKLOOM_FAKE_CLAUDE_SCRIPT: fixture.script,
      OKLOOM_PLUGIN_DIR: pluginDir,
    },
  });
}

function writeState(fixture: Fixture, state: FakeGhState): void {
  writeFileSync(fixture.ghState, JSON.stringify(state));
}
const readState = (fixture: Fixture): FakeGhState =>
  JSON.parse(readFileSync(fixture.ghState, "utf8")) as FakeGhState;

function claudeCalls(fixture: Fixture): FakeCall[] {
  const file = `${fixture.script}.calls.jsonl`;
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as FakeCall);
}

function ghCreates(fixture: Fixture): number {
  const file = `${fixture.ghState}.calls.jsonl`;
  if (!existsSync(file)) return 0;
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .filter((line) => {
      const args = (JSON.parse(line) as { args: string[] }).args;
      return args[0] === "issue" && args[1] === "create";
    }).length;
}

/** 実行の記録の置き場所（ただ 1 つの実行） */
function recordDir(fixture: Fixture): string {
  const base = join(fixture.repo, ".git", "okloom", "perf");
  const runs = existsSync(base) ? readdirSync(base) : [];
  assert.equal(runs.length, 1, `実行の記録: ${runs.join(", ")}`);
  return join(base, runs[0] as string);
}

const worktrees = (fixture: Fixture): string[] =>
  git(["worktree", "list", "--porcelain"], fixture.repo)
    .split("\n")
    .filter((line) => line.startsWith("worktree "));

const initialState = (extra: Partial<FakeGhState> = {}): FakeGhState => ({
  labels: [{ name: "okloom" }, { name: "example:perf" }],
  issues: [],
  ...extra,
});

const draft = (overrides: Record<string, unknown>) => ({
  title: "メモの取得で全件をなめない",
  goal: "ID で引くときに全件をなめず、索引から引く",
  reason: "scanAll が自分の時間の多くを使っている",
  approach: "Map の索引を持つ",
  files: ["src/notes.mjs"],
  evidence: ["scanAll"],
  ...overrides,
});

test("perf propose：--run なしでは計画だけを示し、claude を起動せず Issue も作らない（#306）", () => {
  const fixture = setup("plan");
  writeState(fixture, initialState());
  const run = okloom(fixture, []);
  assert.equal(run.status, 0, run.detail);
  assert.match(run.stdout, /プロファイラーのコマンド（いまのコミットの設定）: node profile\.mjs/);
  assert.match(run.stdout, /--run を付けると:/);
  assert.match(run.stdout, /計画だけを示しました（何も書いていません）/);
  assert.deepEqual(claudeCalls(fixture), []);
  assert.equal(ghCreates(fixture), 0);
  assert.equal(existsSync(join(fixture.repo, ".git", "okloom", "perf")), false);
});

test("perf propose --run：プロファイラーの出力をまとめて伏せ、確かめた案だけを決まった形の okloom:perf の Issue にする（#306）", () => {
  const fixture = setup("run");
  const duplicate = draft({
    title: "同じ案（もう Issue がある）",
    files: ["src/parse.mjs"],
    evidence: ["parseLine"],
  });
  writeState(
    fixture,
    initialState({
      issues: [
        {
          number: 7,
          title: "性能の改善: 前に作った案",
          body: `<!-- okloom:perf-proposal ${proposalKey(duplicate)} -->\n## ゴール\n\n前の案\n`,
          labels: ["okloom", LABEL_PERF],
        },
      ],
    }),
  );
  const proposals = [
    draft({}),
    draft({ title: "ないファイル", files: ["src/none.mjs"] }),
    draft({ title: "出力にない根拠", evidence: ["noSuchFunction"] }),
    draft({
      title: "秘密が混ざる",
      reason: `トークン ${FAKE_TOKEN} を使う箇所`,
      evidence: ["parseLine"],
    }),
    duplicate,
    draft({
      title: "行の読み取りを速くする",
      files: ["src/parse.mjs"],
      evidence: ["parseLine", "tottime"],
    }),
    draft({
      title: "上限を超える案",
      files: ["src/parse.mjs", "src/notes.mjs"],
      evidence: ["ncalls"],
    }),
  ];
  const runs: FakeRun[] = [
    {
      expect: {
        allowedTools: "Read,Grep,Glob",
        promptIncludes: ["scanAll", "src/notes.mjs:42", "性能の改善: 前に作った案", "多くて 2 件"],
      },
      structuredOutput: { proposals },
      costUsd: 0.4,
    },
  ];
  writeFileSync(fixture.script, JSON.stringify({ runs }));

  const run = okloom(fixture, ["--run", "--max", "2"]);
  assert.equal(run.status, 0, run.detail);
  assert.match(run.stdout, /claude の案 7 件のうち、2 件を Issue にしました/);

  // claude は読むだけの道具で、集めた出力とログのディレクトリを読める
  const [call] = claudeCalls(fixture);
  assert.ok(call !== undefined, run.detail);
  assert.equal(call.args[call.args.indexOf("--tools") + 1], "Read,Grep,Glob");
  const dir = recordDir(fixture);
  const addDirs = call.args.flatMap((arg, i) => (arg === "--add-dir" ? [call.args[i + 1]] : []));
  // git が返す置き場所は実体のパス（macOS の /private/var、Windows の長い名前）なので、実体のパスで比べる
  assert.deepEqual(
    addDirs.map((d) => realpathSync.native(d as string)),
    [PROFILE_DIR, LOGS_DIR].map((d) => realpathSync.native(join(dir, d))),
  );
  // 渡したプロンプトに手元のリポジトリの作業ツリーのパスと秘密がない（表はプロジェクトからの相対のパス）
  assert.ok(!call.prompt.includes(FAKE_TOKEN));
  assert.ok(!call.prompt.includes("file://"), call.prompt);

  // 集めたもの：.cpuprofile は表に、テキストでないものは集めない。ログは伏せて残す
  const summary = readFileSync(
    join(dir, PROFILE_DIR, "profile-out", "app.cpuprofile.summary.md"),
    "utf8",
  );
  assert.match(summary, /\| 1 \| scanAll \| src\/notes\.mjs:42 \| 8 \| 80\.0% \|/);
  assert.equal(existsSync(join(dir, PROFILE_DIR, "profile-out", "app.prof")), false);
  const log = readFileSync(join(dir, LOGS_DIR, "profile-1.log"), "utf8");
  assert.match(log, /notes\.mjs:42\(scanAll\)/);
  assert.match(log, /cwd: \.\n/);
  assert.match(log, /token: \[REDACTED:secret\]/);
  assert.ok(existsSync(join(dir, CLAUDE_RECORD_FILE)));

  // Issue：確かめた 2 件だけ。ラベルは okloom:perf と設定の issueLabels。完了条件は設定から決まる
  const state = readState(fixture);
  const created = state.issues.filter((issue) => issue.number !== 7);
  assert.deepEqual(
    created.map((issue) => issue.title),
    ["性能の改善: メモの取得で全件をなめない", "性能の改善: 行の読み取りを速くする"],
  );
  for (const issue of created) {
    assert.deepEqual([...issue.labels].sort(), ["example:perf", LABEL_PERF, "okloom"].sort());
    assert.match(issue.body, /^<!-- okloom:perf-proposal [0-9a-f]{12} -->\n## ゴール/);
    assert.match(issue.body, /目標の指標 `wallMs`（小さいほど良い）の中央値が 10% 以上良くなり/);
    assert.match(
      issue.body,
      /悪化させてはいけない指標 `heapUsedBytes`（小さいほど良い）の中央値の悪化が 20% 以内/,
    );
    assert.match(issue.body, /新旧それぞれ 5 回測る/);
  }
  assert.equal(proposalKeyOf(created[0]?.body ?? ""), proposalKey(draft({})));
  // 公開の場所に、手元のパスと秘密が出ない
  const published = JSON.stringify(state.issues);
  assert.ok(!published.includes(FAKE_TOKEN));
  for (const path of withRealPath(workDir)) {
    assert.ok(!published.replace(/\\\\/g, "/").includes(path.replace(/\\/g, "/")), path);
  }

  // 捨てた案と理由を記録に残す
  const record = JSON.parse(readFileSync(join(dir, PROPOSALS_FILE), "utf8")) as {
    rejected: { title: string; reasons: string[] }[];
    created: { url: string }[];
    collected: { skipped: { path: string }[] };
  };
  const reasons = Object.fromEntries(record.rejected.map((r) => [r.title, r.reasons.join(" / ")]));
  assert.match(
    reasons["性能の改善: ないファイル"] ?? "",
    /src\/none\.mjs がベースのコミットにありません/,
  );
  assert.match(
    reasons["性能の改善: 出力にない根拠"] ?? "",
    /noSuchFunction」がプロファイラーの出力にありません/,
  );
  assert.match(reasons["性能の改善: 秘密が混ざる"] ?? "", /秘密の値か個人の情報/);
  assert.match(
    reasons["性能の改善: 同じ案（もう Issue がある）"] ?? "",
    /同じ案の開いている Issue/,
  );
  assert.match(reasons["性能の改善: 上限を超える案"] ?? "", /作る数の上限（2 件）/);
  assert.equal(record.created.length, 2);
  assert.deepEqual(
    record.collected.skipped.map((s) => s.path),
    ["profile-out/app.prof"],
  );

  // 一時的な worktree は片付け、手元の作業ツリーは変えない
  assert.equal(worktrees(fixture).length, 1);
  assert.equal(git(["status", "--porcelain"], fixture.repo), "");
});

test("perf propose：設定に perf.profile がない・お試しモード・プロファイラーが落ちたときは、理由を示して何も作らない（#306）", () => {
  const noProfile = setup("no-profile", { noProfile: true });
  writeState(noProfile, initialState());
  const missing = okloom(noProfile, []);
  assert.equal(missing.status, 1, missing.detail);
  assert.match(missing.stderr, /perf\.profile（プロファイラーのコマンド）がありません/);

  const local = okloom(noProfile, ["--local", "--run"]);
  assert.equal(local.status, 1, local.detail);
  assert.match(local.stderr, /お試しモード（--local）では、まだ改善案の Issue を作れません/);

  const failing = setup("failing", { profileCommand: 'node -e "process.exit(3)"' });
  writeState(failing, initialState());
  writeFileSync(failing.script, JSON.stringify({ runs: [] }));
  const failed = okloom(failing, ["--run"]);
  assert.equal(failed.status, 1, failed.detail);
  assert.match(failed.stderr, /が失敗しました（終了コード 3）/);
  assert.deepEqual(claudeCalls(failing), []);
  assert.equal(ghCreates(failing), 0);
  assert.equal(worktrees(failing).length, 1);
});
