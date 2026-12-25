/** 最初の E2E の確かめ（first-e2e-check.ts。docs/decisions.md「#432」）のうち、通しの E2E で見ない場面 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { validateConfig } from "./config.ts";
import { parseFirstE2eDeclaration } from "./first-e2e.ts";
import { checkFirstE2e, type FirstE2eCheckResult, leftoverProblems } from "./first-e2e-check.ts";
import { openSandbox } from "./sandbox.ts";
import { APP, BREAK_ADD, declaration, e2eScript } from "./testing/first-e2e-fixture.ts";
import { makeOutside } from "./testing/outside-link.ts";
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
  readonly breakages?: readonly unknown[];
  /** コミットするリンク（リポジトリの中のパス → 指す先） */
  readonly links?: Readonly<Record<string, string>>;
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
  for (const [path, to] of Object.entries(options.links ?? {})) symlinkSync(to, join(repo, path));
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
      return { ok: true, output: { breakages: options.breakages ?? [BREAK_ADD] } };
    },
    declaration: parsed.value,
    config: config.config,
    repoTop: repo,
    baseCommit: git(["rev-parse", "HEAD"], repo),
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
  `spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "x", "--token=abcd1234efgh5678"], { detached: true, stdio: "ignore" }).unref();
process.exit(failed`,
)}`,
    },
  });
  // どれが残ったかが、PID とコマンド（秘密は伏せる）で分かる
  assert.match(
    result.problems.join(),
    /プロセスが \d+ 個残っていました。Okloom が止めたもの \d+ 個: .*PID \d+（.*setInterval.*--token=\[REDACTED\]/,
  );
  // 実行記録（result.json）には、残ったもののすべてを残す
  assert.deepEqual(
    result.leftovers.map((item) => item.run),
    ["そのままで 1 回目"],
  );
  assert.match(result.leftovers[0]?.processes.map((p) => p.command).join() ?? "", /setInterval/);
  assert.doesNotMatch(JSON.stringify(result), /abcd1234efgh5678/);
});

test("残ったプロセスの文は、止めたものと止められなかったものを分け、多ければ最初の数件と残りの数にする（#450）", () => {
  const item = (pid: number, stopped: boolean) =>
    ({ pid, command: `node ${pid}.js`, foundBy: "job", stopped }) as const;
  assert.deepEqual(leftoverProblems([]), []);
  assert.deepEqual(
    leftoverProblems([...[1, 2, 3, 4, 5, 6, 7].map((n) => item(n, true)), item(8, false)]),
    [
      "E2E の後に、プロセスが 8 個残っていました。Okloom が止めたもの 7 個: PID 1（node 1.js）、PID 2（node 2.js）、PID 3（node 3.js）、PID 4（node 4.js）、PID 5（node 5.js）、ほか 2 件。止められなかったもの 1 個: PID 8（node 8.js）",
    ],
  );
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

/** 準備のコマンドで、worktree の中のディレクトリ from を、外の to を指すリンクに置き換える */
const linkScript = (from: string, to: string): string =>
  `import { rmSync, symlinkSync } from "node:fs";
rmSync(${JSON.stringify(from)}, { recursive: true, force: true });
symlinkSync(${JSON.stringify(to)}, ${JSON.stringify(from)}, "junction");
`;

test("結果の場所がリンクで外を指せば、外のファイルを消さずに不合格にする", async () => {
  const outside = join(root, "outside-results");
  mkdirSync(outside);
  writeFileSync(join(outside, "junit.xml"), "keep");
  const { result } = await check({
    files: { "first-e2e/link.mjs": linkScript("first-e2e/results", outside) },
    declaration: { setup: ["node first-e2e/link.mjs"] },
  });
  assert.match(result.problems.join(), /リンクでプロジェクトの外を指しています/);
  assert.equal(readFileSync(join(outside, "junit.xml"), "utf8"), "keep");
});

test("壊すファイルがリンクの先にあれば、外のファイルを書き換えずに、判定に使えないとする", async () => {
  const outside = join(root, "outside-lib");
  mkdirSync(outside);
  writeFileSync(join(outside, "add.mjs"), "a + b\n");
  const { result } = await check({
    files: {
      "lib/add.mjs": "a + b\n",
      "first-e2e/link.mjs": linkScript("lib", outside),
    },
    declaration: { setup: ["node first-e2e/link.mjs"] },
    breakages: [
      {
        test: "adds a memo",
        path: "lib/add.mjs",
        original: "a + b",
        replacement: "a",
        reason: "足さない",
      },
    ],
  });
  assert.deepEqual(result.problems, []);
  assert.equal(result.breaks[0]?.outcome, "invalid");
  assert.match(result.breaks[0]?.detail ?? "", /通常のファイルではない/);
  // 使い捨ての worktree を消した後も、リンクの先は残る
  assert.equal(readFileSync(join(outside, "add.mjs"), "utf8"), "a + b\n");
});

test("E2E のディレクトリの途中がリンクなら、外のディレクトリを消さない", {
  skip: process.platform === "win32" && "Windows は、リンクのコミットに特別な権限が要る",
}, async () => {
  const outside = join(root, "outside-e2e");
  mkdirSync(join(outside, "first-e2e"), { recursive: true });
  writeFileSync(join(outside, "first-e2e", "keep.txt"), "keep");
  const { result } = await check({
    links: { nested: outside },
    changed: ["app.mjs"],
    declaration: {
      directory: "nested/first-e2e/",
      evidence: ["nested/first-e2e/results/"],
      junit: "nested/first-e2e/results/junit.xml",
    },
  });
  assert.match(result.problems.join(), /リンクでプロジェクトの外を指しています/);
  assert.equal(readFileSync(join(outside, "first-e2e", "keep.txt"), "utf8"), "keep");
});

test("コードを戻すときも、リンクに替わったディレクトリの先には書かない", async () => {
  const checked = makeOutside(join(root, "outside-check"), { "add.mjs": "outside\n" });
  const afterCheck = await check({
    files: { "lib/add.mjs": "a + b\n", "link.cjs": checked.linkCode("lib") },
    checkCommand: "node link.cjs",
    changed: ["app.mjs"],
  });
  checked.assertKept("check の後");
  assert.deepEqual(afterCheck.result.problems, []);

  const broken = makeOutside(join(root, "outside-break"), { "add.mjs": "outside\n" });
  const afterBreak = await check({
    files: { "lib/add.mjs": "a + b\n", "first-e2e/link.cjs": broken.linkCode("lib") },
    declaration: { setup: ["node first-e2e/link.cjs"] },
  });
  broken.assertKept("壊した後");
  assert.deepEqual(afterBreak.result.problems, []);
  assert.equal(afterBreak.result.breaks[0]?.outcome, "caught");
});
