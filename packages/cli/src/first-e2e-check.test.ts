/** 最初の E2E の確かめ（first-e2e-check.ts。docs/decisions.md「#432」）のうち、通しの E2E で見ない場面 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { validateConfig } from "./config.ts";
import { parseFirstE2eDeclaration } from "./first-e2e.ts";
import { checkFirstE2e, type FirstE2eCheckResult } from "./first-e2e-check.ts";
import { openSandbox } from "./sandbox.ts";
import { APP, BREAK_ADD, declaration, e2eScript } from "./testing/first-e2e-fixture.ts";
import { git, identity } from "./testing/scaffold-e2e-fixture.ts";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "okloom-first-e2e-check-")));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

let count = 0;
async function check(options: {
  readonly files?: Readonly<Record<string, string>>;
  readonly checkCommand?: string;
  readonly changed?: readonly string[];
  readonly declaration?: Readonly<Record<string, unknown>>;
  readonly breaksLeft?: number;
}): Promise<{ result: FirstE2eCheckResult; launches: number; repo: string }> {
  const name = `case-${++count}`;
  const repo = join(root, name);
  const files = {
    "app.mjs": APP,
    "first-e2e/run.mjs": e2eScript(false),
    "first-e2e/.gitignore": "results/\n",
    ...options.files,
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  git(["init", "--quiet", "--initial-branch=main"], repo);
  identity(repo);
  git(["add", "-A"], repo);
  git(["commit", "--quiet", "-m", "x"], repo);
  const config = validateConfig({
    version: 1,
    setup: [],
    check: { commands: [options.checkCommand ?? "node --check app.mjs"] },
    e2e: { commands: ["x"], evidence: ["out/"] },
    issueLabels: ["okloom"],
  });
  assert.ok(config.ok);
  const parsed = parseFirstE2eDeclaration(
    declaration({
      data: { userPaths: [join(root, `${name}-user`)], how: "一時ディレクトリ" },
      ...options.declaration,
    }),
  );
  assert.ok(parsed.ok);
  const sandbox = await openSandbox({
    mode: "off",
    settings: config.config.sandbox,
    worktreeDir: repo,
    projectAbs: repo,
    gitCommonDir: join(repo, ".git"),
    packs: [],
    env: process.env,
  });
  let launches = 0;
  const logDir = join(root, `${name}-logs`);
  mkdirSync(logDir);
  const result = await checkFirstE2e({
    attempt: 1,
    headCommit: git(["rev-parse", "HEAD"], repo),
    sandbox,
    timeoutMs: () => 60_000,
    launch: async () => {
      launches++;
      return { ok: true, output: { breakages: [BREAK_ADD] } };
    },
    declaration: parsed.value,
    config: config.config,
    repoTop: repo,
    dir: join(root, `${name}-worktree`),
    projectPath: ".",
    changed: options.changed ?? [],
    logDir,
    env: process.env,
    isTest: () => false,
    breaksLeft: options.breaksLeft ?? 12,
    say: () => {},
  });
  return { result, launches, repo };
}

test("E2E のディレクトリのファイルが check の結果を変えていれば、除いた状態で見つける", async () => {
  // E2E のディレクトリに印があると、壊れたアプリを通す check
  const { result, launches } = await check({
    files: {
      "check.mjs":
        'import { existsSync } from "node:fs";\nprocess.exit(existsSync("first-e2e/skip") ? 0 : 1);\n',
      "first-e2e/skip": "",
    },
    checkCommand: "node check.mjs",
    changed: ["app.mjs"],
  });
  assert.match(result.problems.join(), /E2E のディレクトリ（first-e2e\/）を除き/);
  assert.equal(launches, 0);
});

test("プロセスを残す E2E は不合格にし、残ったものを止める", async () => {
  const { result } = await check({
    files: {
      "first-e2e/run.mjs": `import { spawn } from "node:child_process";
${e2eScript(false).replace(
  "process.exit(failed",
  `spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" }).unref();
process.exit(failed`,
)}`,
    },
  });
  assert.match(result.problems.join(), /プロセスが \d+ 個残っていました/);
});

test("利用者のデータの置き場所が変われば不合格にする", async () => {
  const target = join(root, `case-${count + 1}-user`);
  const { result } = await check({
    files: {
      "first-e2e/run.mjs": e2eScript(false).replace(
        "const cases = [",
        `mkdirSync(${JSON.stringify(target)}, { recursive: true });\nconst cases = [`,
      ),
    },
  });
  assert.match(result.problems.join(), /利用者のデータの置き場所.*が変わりました/);
});

test("JUnit XML を出せない道具と、壊し方の上限で試せなかった振る舞いは、断らずに未確認とする", async () => {
  const none = await check({ declaration: { junit: null } });
  assert.deepEqual(none.result.problems, []);
  assert.match(none.result.unverified.join(), /JUnit XML を書けない/);
  assert.equal(none.launches, 0);
  const limit = await check({ breaksLeft: 0 });
  assert.deepEqual(limit.result.problems, []);
  assert.match(limit.result.unverified.join(), /上限に達した/);
  assert.equal(limit.result.intactPasses, 3);
  // 使い捨ての worktree は残さない
  const list = spawnSync("git", ["worktree", "list"], { cwd: limit.repo, encoding: "utf8" });
  assert.equal(list.stdout.trim().split("\n").length, 1);
});
