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
import {
  checkFirstE2e,
  type FirstE2eCheckResult,
  leftoverProblems,
  outsideProcesses,
  unsettledProcesses,
} from "./first-e2e-check.ts";
import { openSandbox } from "./sandbox.ts";
import { APP, BREAK_ADD, declaration, e2eScript } from "./testing/first-e2e-fixture.ts";
import { makeOutside } from "./testing/outside-link.ts";
import { killForTest, processLog, remaining } from "./testing/process-log.ts";
import { git, identity } from "./testing/scaffold-e2e-fixture.ts";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "okloom-first-e2e-check-")));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

const log = processLog(import.meta.url);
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

test("自分の置き場所で常駐する、ビルドの道具が残したものは不合格にせず、止めて分けて返す（#454）", async () => {
  // ビルドの道具の代わり。worktree の外にあり、自分の置き場所を作業ディレクトリにして常駐する
  const tool = join(root, "build-tool");
  mkdirSync(tool);
  const pids = join(tool, "pids");
  writeFileSync(join(tool, "daemon.cjs"), "setInterval(() => {}, 1000);\n");
  const { result } = await check({
    files: {
      "first-e2e/run.mjs": `import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
const daemon = spawn(process.execPath, ["daemon.cjs", "--token=abcd1234efgh5678"], { cwd: ${JSON.stringify(tool)}, detached: true, stdio: "ignore" });
daemon.unref();
appendFileSync(${JSON.stringify(pids)}, daemon.pid + "\\n");
${e2eScript(false)}`,
    },
  });
  const started = readFileSync(pids, "utf8").trim().split("\n").map(Number);
  try {
    assert.deepEqual(result.problems, []);
    assert.equal(result.intactPasses, 3);
    assert.equal(result.breaks[0]?.outcome, "caught");
    assert.deepEqual(result.unverified, []);
    const noted = outsideProcesses(result.leftovers.flatMap((run) => run.processes));
    if (process.platform !== "win32") {
      // Linux と macOS では、worktree の外で動くものは、これまでどおり探さない
      assert.deepEqual(noted, []);
      return;
    }
    assert.equal(noted.length, 1, "同じものは 1 つにまとめる");
    assert.match(noted[0]?.command ?? "", /daemon\.cjs.*--token=\[REDACTED\]/);
    assert.equal(result.leftovers.length, 4, "どの回に残ったかは記録に残す");
    const left = started.map((pid) => remaining({ pid, expected: { marker: "daemon.cjs" } }));
    assert.deepEqual(
      left.filter((detail) => detail !== null),
      [],
    );
  } finally {
    for (const pid of started)
      killForTest(pid, "後片付け：常駐の道具の代わり", log, { marker: "daemon.cjs" });
  }
});

test("相対パスで起動したサーバーが残れば、不合格にする（#454）", async () => {
  const { result } = await check({
    files: {
      "server.cjs": "setInterval(() => {}, 1000);\n",
      "first-e2e/run.mjs": `import { spawn } from "node:child_process";
spawn(process.execPath, ["server.cjs"], { detached: true, stdio: "ignore" }).unref();
${e2eScript(false)}`,
    },
  });
  assert.match(result.problems.join(), /プロセスが 1 個残っていました.*server\.cjs/);
  assert.deepEqual(result.unverified, []);
});

test("中と決められないものと、止められなかった外のものは未確認にし、止めた外のものは分けて返す（#454）", () => {
  const item = (pid: number, place: "inside" | "outside" | "unknown", stopped = true) =>
    ({ pid, command: `tool-${place}`, foundBy: "job", place, stopped }) as const;
  const settled = [item(1, "outside"), item(4, "outside"), item(3, "inside")];
  assert.deepEqual(
    outsideProcesses(settled).map((p) => p.pid),
    [1],
    "同じコマンドは 1 つにまとめる",
  );
  assert.deepEqual(unsettledProcesses(settled), []);
  assert.match(leftoverProblems(settled)[0] ?? "", /1 個残って.*PID 3/);
  // PR の本文に載るので、コマンドはコードの囲みに入れる
  const quoted = { ...item(9, "unknown"), command: "tool `a` <b>\n\n# c" };
  assert.match(unsettledProcesses([quoted])[0] ?? "", /PID 9（`tool 'a' <b> # c`）$/);
  assert.match(unsettledProcesses([{ ...quoted, command: "" }])[0] ?? "", /名前を読めない/);
  const unsettled = [item(2, "unknown"), item(5, "unknown", false), item(6, "outside", false)];
  assert.deepEqual(leftoverProblems(unsettled), []);
  assert.deepEqual(outsideProcesses(unsettled), []);
  const [unknown, running, outside] = unsettledProcesses(unsettled);
  assert.match(
    unknown ?? "",
    /決められませんでした（Okloom が止めました）.*PID 2（`tool-unknown`）/,
  );
  assert.match(running ?? "", /決められず、止められませんでした.*PID 5/);
  assert.match(outside ?? "", /worktree の外のプロセスを、止められませんでした.*PID 6/);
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

test("テストが落ちてもコマンドが成功で終わる E2E は、壊したときに見つけて不合格にする（#454）", async () => {
  const { result, launches } = await check({
    files: { "first-e2e/run.mjs": e2eScript(false).replace("failed === 0 ? 0 : 1", "0") },
  });
  assert.match(
    result.problems.join(),
    /テスト「adds a memo」が落ちたのに、E2E のコマンド `node first-e2e\/run\.mjs` が成功（終了コード 0）で終わりました/,
  );
  assert.deepEqual(
    result.breaks.map((b) => b.outcome),
    ["swallowed"],
  );
  assert.equal(launches, 1);
  // 結果を書く前に終わり、成功で返す E2E も同じ
  const silent = await check({
    files: {
      "first-e2e/run.mjs": e2eScript(false).replace("failed++;", "process.exit(0);"),
    },
  });
  assert.match(
    silent.result.problems.join(),
    /junit\.xml）が書かれないか読めないのに.*0 以外で終わる/,
  );
});

test("改行が CRLF のアプリにも、2 行以上の壊し方を当てる（#454）", async () => {
  const { result } = await check({
    files: {
      ".gitattributes": "* -text\n",
      "app.mjs": APP.replaceAll("\n", "\r\n"),
      // 当てた後の改行が混ざっていれば、起動のテストを落とす
      "first-e2e/run.mjs": e2eScript(false)
        .replace(
          'if (memo("version") !== "memo 1")',
          'if (memo("version") !== "memo 1" || /[^\\r]\\n/.test(readFileSync("app.mjs", "utf8")))',
        )
        .replace("mkdtempSync, rmSync", "mkdtempSync, readFileSync, rmSync"),
    },
    breakages: [
      {
        ...BREAK_ADD,
        original: `  writeFileSync(file, JSON.stringify([...load(), text]));\n  console.log("added");`,
        replacement: `  load();\n  console.log("added");`,
      },
    ],
  });
  assert.deepEqual(result.problems, []);
  assert.deepEqual(
    result.breaks.map((b) => [b.outcome, b.line]),
    [["caught", 11]],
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
