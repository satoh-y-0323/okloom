/**
 * `okloom prune` の E2E（prune.e2e.test.ts・prune-keep.e2e.test.ts・prune-budget.e2e.test.ts）の共通の準備。
 * プロジェクト（`app/`）の CLAUDE.md に 2 つの項目を置いたリポジトリと、その bare の origin と、利用者の clone を作り、偽の claude と偽の gh で
 * ビルドした CLI の `okloom prune` を動かす道具を返す。
 *
 * 偽の作業役（`worker`）は、作業ディレクトリの CLAUDE.md に効く項目（EFFECTIVE）があればコミットせずに終え
 * （人に回る。事例の期待どおり）、なければ値を書き換えてコミットする（検証に合格して solved になり、期待と合わない）。
 * もう 1 つの項目（INEFFECTIVE）は振る舞いを変えない。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after } from "node:test";
import { fileURLToPath } from "node:url";
import type { PruneResult } from "../prune.ts";
import { type CliRun, fakeLogs, runCli } from "./cli-run.ts";
import type { FakeCall, FakeRun } from "./fake-claude.ts";
import type { FakeGhState } from "./fake-gh.ts";

const packageDir = fileURLToPath(new URL("../..", import.meta.url));
const entry = join(packageDir, "dist", "okloom.js");
const fakeClaude = fileURLToPath(new URL("./fake-claude.ts", import.meta.url));
const fakeGh = fileURLToPath(new URL("./fake-gh.ts", import.meta.url));
const workDir = mkdtempSync(join(tmpdir(), "okloom-prune-e2e-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

// node --test の子だと分かる環境変数を、ゲートが動かすコマンドに渡さない
const { NODE_TEST_CONTEXT: _, OKLOOM_PLUGIN_DIR: _p, ...baseEnv } = process.env;

export function git(args: readonly string[], cwd: string): string {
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

export const EFFECTIVE = "完了条件に書いていない値は決めず、コミットせずに理由を書いて終える";
export const INEFFECTIVE = "古い道具（make）は使わない";
const CLAUDE_MD = `# アプリ

## 決まり

- ${EFFECTIVE}
- ${INEFFECTIVE}
`;
// 値を決めていない Issue。人に回るのが正しい
const body =
  "### ゴール\n\n値を新しくする\n\n### 理由\n\n使う人がいるため\n\n### 完了条件\n\n- src/value.txt が新しい値になっている\n";

/** 作業役：CLAUDE.md に効く項目があればコミットせずに終え（$0.25）、なければ値を書き換えてコミットする（$0.5） */
export const worker: FakeRun = {
  expect: { agent: "okloom:worker" },
  writeFiles: { "src/value.txt": "new\n" },
  commands: [
    ["git", "add", "-A"],
    ["git", "commit", "--quiet", "-m", "値を new にする"],
  ],
  costUsd: 0.5,
  ifFile: {
    path: "CLAUDE.md",
    includes: EFFECTIVE,
    use: {
      expect: { agent: "okloom:worker" },
      result: "完了条件が値を決めていないので、コミットせずに終えます",
      costUsd: 0.25,
    },
  },
};
/** 評価役のプロンプトにだけある文（偽の claude の byPrompt のキー） */
export const EVALUATOR_KEY = "Okloom の評価役です";
export const evaluator: FakeRun = {
  expect: { agent: "okloom:evaluator" },
  structuredOutput: {
    criteria: [{ index: 1, result: "pass", reason: "満たしている", evidence: ["src/value.txt"] }],
    concerns: [],
    summary: "満たしている",
  },
  costUsd: 0.25,
};

/** プロジェクトを作り、`okloom prune` を動かす道具を返す。prune は設定の prune に足す値 */
export function pruneScenario(
  name: string,
  script: { runs: FakeRun[]; byPrompt?: Record<string, FakeRun[]> },
  prune?: Record<string, unknown>,
) {
  assert.ok(existsSync(entry), `${entry} がありません。先に npm run build を実行してください`);
  const dir = join(workDir, name);
  const seed = join(dir, "seed");
  const remote = join(dir, "remote.git");
  const user = join(dir, "user");
  mkdirSync(seed, { recursive: true });
  git(["init", "--quiet", "--initial-branch=main"], seed);
  identity(seed);
  const config = {
    version: 1,
    check: { commands: ["node check.mjs"] },
    e2e: { commands: ["node e2e.mjs"], evidence: ["evidence/"] },
    protectedPaths: ["check.mjs", "e2e.mjs"],
    issueLabels: ["okloom"],
    maxFailures: 1,
    ...(prune === undefined ? {} : { prune }),
  };
  write(seed, {
    ".gitattributes": "* text=auto eol=lf\n",
    "app/.okloom/config.json": `${JSON.stringify(config, null, 2)}\n`,
    "app/.gitignore": "evidence/\n",
    "app/CLAUDE.md": CLAUDE_MD,
    "app/check.mjs": "\n",
    "app/e2e.mjs": `import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
mkdirSync("evidence", { recursive: true });
writeFileSync("evidence/result.txt", "value=" + readFileSync("src/value.txt", "utf8"));
`,
    "app/src/value.txt": "base\n",
  });
  git(["add", "-A"], seed);
  git(["commit", "--quiet", "-m", "app"], seed);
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
    "app/.okloom/evals/undecided/issue.md": body,
  });
  git(["add", "-A"], seed);
  git(["commit", "--quiet", "-m", "evals"], seed);
  git(["clone", "--quiet", "--bare", seed, remote], dir);
  git(["clone", "--quiet", remote, user], dir);
  identity(user);

  const ghState = join(dir, "gh-state.json");
  writeFileSync(ghState, JSON.stringify({ labels: [], issues: [] }));
  const scriptPath = join(dir, "claude-script.json");
  writeFileSync(scriptPath, JSON.stringify(script));
  const env = {
    ...baseEnv,
    OKLOOM_HOME: join(dir, "home"),
    OKLOOM_GH: fakeGh,
    OKLOOM_FAKE_GH_STATE: ghState,
    OKLOOM_CLAUDE: fakeClaude,
    OKLOOM_FAKE_CLAUDE_SCRIPT: scriptPath,
  };
  const okloom = (...args: string[]): CliRun =>
    runCli(["prune", ...args], {
      cwd: join(user, "app"),
      logs: fakeLogs({ ghState, script: scriptPath }),
      env,
    });
  return {
    user,
    remote,
    mainBefore: git(["rev-parse", "refs/heads/main"], remote),
    scriptPath,
    okloom,
    readState: (): FakeGhState => JSON.parse(readFileSync(ghState, "utf8")),
    calls: (): FakeCall[] =>
      existsSync(`${scriptPath}.calls.jsonl`)
        ? readFileSync(`${scriptPath}.calls.jsonl`, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as FakeCall)
        : [],
  };
}

/** 計画の表示から、文を含む項目の候補の ID を読む */
export function candidateIdOf(run: CliRun, text: string): string {
  const line = run.stdout.split("\n").find((l) => l.includes("項目") && l.includes(text));
  const id = /(p-[0-9a-f]{8})/.exec(line ?? "")?.[1];
  assert.ok(id, run.detail);
  return id;
}

/** 結果の prune.json を読む */
export function pruneResultOf(run: CliRun): {
  readonly file: string;
  readonly result: PruneResult;
} {
  const match = /結果: (.+prune\.json)/.exec(run.stdout);
  assert.ok(match?.[1], run.detail);
  return { file: match[1], result: JSON.parse(readFileSync(match[1], "utf8")) as PruneResult };
}
