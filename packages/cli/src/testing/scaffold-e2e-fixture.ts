/**
 * 新規アプリの骨組み（`okloom init --scaffold`）の E2E（init-scaffold*.e2e.test.ts）の共通の準備。読み込んだテストの
 * ファイルごとに一時ディレクトリを作り、確定した `.okloom/stack.json` と ADR だけがあるリポジトリ（origin は手元の
 * bare リポジトリ）を作って、偽の claude と偽の gh で CLI を起動する道具を返す。
 *
 * 骨組みの通しの起動は、本物の npm を何度も起動するので重い。重い起動はファイルに 1 件だけにし、役割ごとにファイルを
 * 分ける（docs/decisions.md「#346」）。骨組みは依存を持たないので、npm にネットワークを使わせない。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after } from "node:test";
import { fileURLToPath } from "node:url";
import { type CliRun, fakeLogs, runCli } from "./cli-run.ts";
import type { FakeRun } from "./fake-claude.ts";
import type { FakeGhState } from "./fake-gh.ts";

const fakeClaude = fileURLToPath(new URL("./fake-claude.ts", import.meta.url));
const fakeGh = fileURLToPath(new URL("./fake-gh.ts", import.meta.url));

/** 骨組みの通しの起動の上限。止まったときに抜け出すためだけのもの */
const RUN_TIMEOUT_MS = 170_000;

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

type StackOptions = {
  readonly ecosystem: "node" | "python" | "other";
  readonly runtime: string | null;
  readonly language: string;
  readonly languageVersion: string;
  readonly packageManager: string;
};

/** 技術選定で人が確定した構成（#345 が作る形：値は manual） */
export function stackFile(options: StackOptions): string {
  return `${JSON.stringify(
    {
      version: 1,
      detectedAt: "2026-12-20T00:00:00.000Z",
      confirmedAt: "2026-12-20T00:00:00.000Z",
      projects: [
        {
          path: ".",
          stacks: [
            {
              ecosystem: options.ecosystem,
              runtime:
                options.runtime === null
                  ? null
                  : {
                      name: options.runtime,
                      version: { status: "manual", value: "24" },
                      evidence: [],
                    },
              language: {
                name: options.language,
                version: { status: "manual", value: options.languageVersion },
                evidence: [],
              },
              packageManager: {
                name: { status: "manual", value: options.packageManager },
                version: { status: "unknown" },
              },
              frameworks: [],
              tools: [],
            },
          ],
          databases: [],
          cloud: [],
          desktop: [],
          mobile: [],
          workspaces: [],
          unsupported: [],
        },
      ],
      warnings: [],
    },
    null,
    2,
  )}\n`;
}

export type ScaffoldRepo = {
  /** origin（bare リポジトリ） */
  readonly remote: string;
  /** 利用者の clone */
  readonly user: string;
  /** origin の main のコミット */
  readonly main: string;
};

export type ScaffoldFixture = {
  readonly workDir: string;
  /** seed のファイルをコミットした origin と、その clone を作る */
  readonly repo: (name: string, files: Readonly<Record<string, string>>) => ScaffoldRepo;
  /** 偽の gh の状態と偽の claude の台本を書き、CLI を起動する道具を返す */
  readonly cli: (name: string, runs: readonly FakeRun[]) => ScaffoldCli;
};

export type ScaffoldCli = {
  readonly ghState: string;
  readonly script: string;
  readonly env: NodeJS.ProcessEnv;
  /** `okloom <args>` を cwd で起動する。上限は骨組みの通しの起動に合わせる */
  readonly run: (cwd: string, ...args: string[]) => CliRun;
};

/**
 * projectsDir（リポジトリと worktree の置き場所）は、サンドボックスを使う E2E だけが渡す（e2e-projects-dir.ts）。
 * linkedTmp なら、CLI の一時ディレクトリを、別の場所へのリンクにする（macOS の /tmp と同じ形）
 */
export function scaffoldFixture(
  prefix: string,
  projectsDir?: string,
  linkedTmp = false,
): ScaffoldFixture {
  const workDir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  const projects = projectsDir ?? workDir;
  after(() => {
    for (const dir of new Set([workDir, projects])) rmSync(dir, { recursive: true, force: true });
  });
  const { NODE_TEST_CONTEXT: _, ...rest } = process.env;
  const tmp = join(workDir, "tmp-link");
  if (linkedTmp) {
    mkdirSync(join(workDir, "tmp-real"));
    symlinkSync(join(workDir, "tmp-real"), tmp, "junction");
  }
  const baseEnv = {
    ...rest,
    ...(linkedTmp ? { TMPDIR: tmp, TEMP: tmp, TMP: tmp } : {}),
    OKLOOM_HOME: join(projects, "home"),
    // 骨組みは依存を持たないので、npm ci・npm audit・npm の更新の確かめにネットワークを使わせない
    npm_config_offline: "true",
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_update_notifier: "false",
  };

  const repo = (name: string, files: Readonly<Record<string, string>>): ScaffoldRepo => {
    const seed = join(projects, `${name}-seed`);
    const remote = join(projects, `${name}-remote.git`);
    const user = join(projects, `${name}-user`);
    mkdirSync(seed, { recursive: true });
    git(["init", "--quiet", "--initial-branch=main"], seed);
    identity(seed);
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(seed, path)), { recursive: true });
      writeFileSync(join(seed, path), text);
    }
    git(["add", "-A"], seed);
    git(["commit", "--quiet", "-m", "技術選定の結果"], seed);
    const main = git(["rev-parse", "HEAD"], seed);
    git(["clone", "--quiet", "--bare", seed, remote], workDir);
    git(["clone", "--quiet", remote, user], workDir);
    identity(user);
    return { remote, user, main };
  };

  const cli = (name: string, runs: readonly FakeRun[]): ScaffoldCli => {
    const ghState = join(workDir, `${name}-gh-state.json`);
    const script = join(workDir, `${name}-claude-script.json`);
    writeFileSync(ghState, JSON.stringify({ labels: [], issues: [] } satisfies FakeGhState));
    writeFileSync(script, JSON.stringify({ runs }));
    const env = {
      ...baseEnv,
      OKLOOM_GH: fakeGh,
      OKLOOM_FAKE_GH_STATE: ghState,
      OKLOOM_CLAUDE: fakeClaude,
      OKLOOM_FAKE_CLAUDE_SCRIPT: script,
    };
    const run = (cwd: string, ...args: string[]): CliRun =>
      runCli(args, { cwd, logs: fakeLogs({ ghState, script }), env, timeout: RUN_TIMEOUT_MS });
    return { ghState, script, env, run };
  };

  return { workDir, repo, cli };
}
