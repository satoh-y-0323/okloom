/**
 * ビルドした検証ゲート（dist/gate.js）の再現テストの段（障害の Issue。decisions.md「M6 #200」）を、小さなプロジェクトの
 * git リポジトリで確かめる。本物のサンプルアプリでの確認は gate.samples.e2e.test.ts にある。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type * as Gate from "./gate.ts";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const workDir = mkdtempSync(join(tmpdir(), "okloom-repro-e2e-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

const { runGate, formatGateFeedback, formatGateReport }: typeof Gate = await import(
  pathToFileURL(join(packageDir, "dist", "gate.js")).href
);

// node --test の子だと分かる環境変数を、ゲートが動かすコマンドに渡さない
const { NODE_TEST_CONTEXT: _, ...env } = process.env;

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

function commit(repo: string, message: string): string {
  git(["add", "-A"], repo);
  git(["commit", "--quiet", "-m", message], repo);
  return git(["rev-parse", "HEAD"], repo).trim();
}

// 合計を返す関数に障害（最後の要素を足し忘れる）がある小さなプロジェクト。check は tests/ のテストをすべて動かす
const BUGGY = "export const sum = (xs) => xs.slice(0, -1).reduce((a, b) => a + b, 0);\n";
const FIXED = "export const sum = (xs) => xs.reduce((a, b) => a + b, 0);\n";
const RUN_TESTS = `import { readdirSync } from "node:fs";
import { pathToFileURL } from "node:url";
let failed = 0;
for (const file of readdirSync("tests").filter((f) => f.endsWith(".mjs")).sort()) {
  try {
    await (await import(pathToFileURL("tests/" + file).href)).default();
    console.log("ok " + file);
  } catch (error) {
    failed += 1;
    console.error("not ok " + file + ": " + error.message);
  }
}
process.exit(failed === 0 ? 0 : 1);
`;
const E2E = `import { mkdirSync, writeFileSync } from "node:fs";
mkdirSync("evidence", { recursive: true });
writeFileSync("evidence/result.txt", "ok\\n");
console.log("e2e: ok");
`;
const EXISTING_TEST = `import { sum } from "../src/sum.mjs";
export default () => { if (sum([]) !== 0) throw new Error("空の合計が 0 でない"); };
`;
const REPRO_TEST = `import { sum } from "../src/sum.mjs";
export default () => {
  const got = sum([1, 2, 3]);
  if (got !== 6) throw new Error("sum([1, 2, 3]) が 6 でなく " + got + "（最後の要素を足していない）");
};
`;
// ベースでも通るテスト（障害を再現していない）
const WEAK_TEST = `import { sum } from "../src/sum.mjs";
export default () => { if (typeof sum([1]) !== "number") throw new Error("数でない"); };
`;

function makeRepo(name: string, override: Record<string, unknown> = {}) {
  const repo = join(workDir, name);
  mkdirSync(repo);
  git(["init", "--quiet", "--initial-branch=main"], repo);
  git(["config", "user.name", "okloom-test"], repo);
  git(["config", "user.email", "okloom-test@example.invalid"], repo);
  git(["config", "commit.gpgsign", "false"], repo);
  git(["config", "core.autocrlf", "false"], repo);
  const config = {
    version: 1,
    setup: ["node -e \"console.log('setup')\""],
    check: { commands: ["node run-tests.mjs"] },
    e2e: { commands: ["node e2e.mjs"], evidence: ["evidence/"] },
    tests: ["tests/"],
    protectedPaths: ["e2e.mjs"],
    issueLabels: ["okloom"],
    ...override,
  };
  write(repo, {
    "app/.okloom/config.json": `${JSON.stringify(config, null, 2)}\n`,
    "app/.gitignore": "evidence/\n",
    "app/run-tests.mjs": RUN_TESTS,
    "app/e2e.mjs": E2E,
    "app/src/sum.mjs": BUGGY,
    "app/tests/empty.test.mjs": EXISTING_TEST,
  });
  return { repo, base: commit(repo, "base") };
}

let outCount = 0;
function gate(
  repo: string,
  base: string,
  limits?: NonNullable<Parameters<typeof runGate>[0]["limits"]>,
  extraEnv: NodeJS.ProcessEnv = {},
) {
  outCount += 1;
  return runGate({
    sandbox: null,
    ...(limits === undefined ? {} : { limits }),
    worktreeDir: repo,
    baseRef: base,
    projectDir: "app",
    outDir: join(workDir, "runs", `attempt-${outCount}`),
    env: { ...env, ...extraEnv },
    reproduction: true,
  });
}

function worktrees(repo: string): number {
  return git(["worktree", "list", "--porcelain"], repo)
    .split("\n")
    .filter((line) => line.startsWith("worktree ")).length;
}

test("修正と再現テスト：足したテストも書き換えた既存のテストも再現テストとして見分け、どちらもベースで落ち、修正の後に通ることを確かめ、出力を記録と PR の本文に残す", async () => {
  const { repo, base } = makeRepo("fixed");
  write(repo, {
    "app/src/sum.mjs": FIXED,
    "app/tests/sum.test.mjs": REPRO_TEST,
    // 既存のテストにも、障害で落ちる確かめを足す
    "app/tests/empty.test.mjs": `import { sum } from "../src/sum.mjs";
export default () => {
  if (sum([]) !== 0) throw new Error("空の合計が 0 でない");
  if (sum([4, 5]) !== 9) throw new Error("sum([4, 5]) が 9 でない");
};
`,
  });
  commit(repo, "合計の障害を直す");

  const result = await gate(repo, base);

  assert.ok(result.ok, formatGateFeedback(result));
  assert.equal(result.passedStages.at(-1), "reproduce");
  const r = result.reproduction;
  assert.ok(r !== null);
  assert.equal(r.confirmed, true);
  assert.deepEqual(
    [...r.tests].sort((a, b) => a.path.localeCompare(b.path)),
    [
      { path: "app/tests/empty.test.mjs", status: "modified" },
      { path: "app/tests/sum.test.mjs", status: "added" },
    ],
  );
  assert.deepEqual(
    r.baseCommands.map((run) => [run.stage, run.command, run.exitCode]),
    [
      ["setup", "node -e \"console.log('setup')\"", 0],
      ["check", "node run-tests.mjs", 1],
    ],
  );
  assert.equal(r.baseFailure?.logFile, "logs/reproduce-check-1.log");
  // ベースには 2 つとも載り、それぞれが落ちた
  const baseLog = readFileSync(join(result.outDir, "logs", "reproduce-check-1.log"), "utf8");
  assert.match(baseLog, /not ok sum\.test\.mjs: sum\(\[1, 2, 3\]\) が 6 でなく 3/);
  assert.match(baseLog, /not ok empty\.test\.mjs: sum\(\[4, 5\]\) が 9 でない/);
  assert.equal(r.afterFix?.logFile, "logs/check-1.log");
  assert.equal(r.afterFix?.exitCode, 0);
  // 一時的な worktree は片付けてある
  assert.equal(worktrees(repo), 1);

  const report = formatGateReport(result);
  assert.match(report, /障害の再現テスト\*\*：修正の前のコード（ベースのコミット）で落ち/);
  assert.match(report, /`app\/tests\/sum\.test\.mjs`（追加）/);
  assert.match(report, /`app\/tests\/empty\.test\.mjs`（書き換え）/);
  assert.match(
    report,
    /ベースで落ちたコマンド: ①型・lint・テスト `node run-tests\.mjs`（失敗（1）。ログ `logs\/reproduce-check-1\.log`）/,
  );
  assert.match(report, /<summary>ベースで落ちた出力の末尾<\/summary>/);
  assert.match(report, /<summary>修正の後に通った出力の末尾<\/summary>/);
  const saved = JSON.parse(readFileSync(join(result.outDir, "gate.json"), "utf8"));
  assert.equal(saved.reproduction.confirmed, true);
});

test("ベースで最後まで動いたか分からなければ、落ちたと数えずに、確かめられなかったとする（#441）", async () => {
  const { repo, base } = makeRepo("lost");
  write(repo, { "app/src/sum.mjs": FIXED, "app/tests/sum.test.mjs": REPRO_TEST });
  commit(repo, "合計の障害を直す");
  // ベースの check を動かしたときだけ、見張りが途中で終わったことにする
  const baseLog = join(workDir, "runs", `attempt-${outCount + 1}`, "logs", "reproduce-check-1.log");

  const result = await gate(repo, base, { confirmEnd: async () => !existsSync(baseLog) });

  assert.equal(result.ok, false);
  assert.equal(result.failure?.kind, "reproduction_unverified");
  assert.equal(result.reproduction?.confirmed, false);
  assert.equal(result.reproduction?.baseCommands.at(-1)?.lost, true);
  assert.equal(worktrees(repo), 1);
});

test("ベースで出力の上限を超えたら、落ちたと数え、理由を評価役に渡す文と記録に残す（#441）", async () => {
  const { repo, base } = makeRepo("flood");
  write(repo, {
    "app/src/sum.mjs": FIXED,
    "app/tests/sum.test.mjs": `import { sum } from "../src/sum.mjs";
export default () => {
  if (sum([1, 2, 3]) !== 6) throw new Error("x".repeat(200_000));
};
`,
  });
  commit(repo, "合計の障害を直す");

  // macOS のパイプへの書き込みは非同期で、process.exit() の前に届くのは 64 KiB だけのことがある。上限はそれより小さくする
  const result = await gate(repo, base, { maxOutputBytes: 10_000 });

  assert.ok(result.ok, formatGateFeedback(result));
  assert.equal(result.reproduction?.confirmed, true);
  assert.equal(result.reproduction?.baseFailure?.overflowed, true);
  assert.match(
    formatGateReport(result),
    /ベースで落ちたコマンド: .*（出力が量の上限を超えたので止めた。ログ/,
  );
});

test("修正だけで再現テストがない：不合格にして、テストの置き場所を作業役に返す", async () => {
  const { repo, base } = makeRepo("no-test");
  write(repo, { "app/src/sum.mjs": FIXED });
  commit(repo, "直す（テストなし）");

  const result = await gate(repo, base);

  assert.equal(result.ok, false);
  assert.equal(result.failure?.stage, "reproduce");
  assert.equal(result.failure?.kind, "reproduction_missing");
  assert.match(
    formatGateFeedback(result),
    /障害を再現するテストがありません。テストの置き場所（tests\/）/,
  );
  assert.equal(result.reproduction, null);
});

test("ベースでも通るテスト：障害を再現していないので不合格", async () => {
  const { repo, base } = makeRepo("weak");
  write(repo, { "app/src/sum.mjs": FIXED, "app/tests/sum.test.mjs": WEAK_TEST });
  commit(repo, "直す（弱いテスト）");

  const result = await gate(repo, base);

  assert.equal(result.ok, false);
  assert.equal(result.failure?.kind, "reproduction_passed_at_base");
  assert.deepEqual(result.failure?.paths, ["app/tests/sum.test.mjs"]);
  assert.equal(result.reproduction?.confirmed, false);
  assert.equal(result.reproduction?.baseFailure, null);
  assert.deepEqual(
    result.reproduction?.baseCommands.map((run) => [run.stage, run.exitCode]),
    [
      ["setup", 0],
      ["check", 0],
      ["e2e", 0],
    ],
  );
  assert.equal(worktrees(repo), 1);
});

test("動かせない OS の E2E だけに再現テストがあれば、OS を示して人に回す。単体テストの弱い再現テストは、今までどおり不合格（#469）", async () => {
  const e2e = {
    evidence: ["evidence/"],
    tests: ["e2e/"],
    platforms: { ios: { commands: ["maestro test e2e/"] } },
  };
  const none = { OKLOOM_MOBILE_PLATFORMS: "none" };
  const mobile = makeRepo("mobile", { e2e });
  write(mobile.repo, { "app/src/sum.mjs": FIXED, "app/e2e/sum.yaml": "- launchApp\n" });
  commit(mobile.repo, "直す（iOS の E2E）");
  const unverified = await gate(mobile.repo, mobile.base, undefined, none);
  assert.equal(unverified.failure?.kind, "reproduction_unverified", unverified.failure?.reason);
  assert.match(unverified.failure?.reason ?? "", /動かせない OS の E2E.*（iOS：/);
  assert.deepEqual(unverified.failure?.paths, ["app/e2e/sum.yaml"]);
  assert.equal(unverified.reproduction?.confirmed, false);

  const weak = makeRepo("mobile-weak", { e2e });
  write(weak.repo, { "app/src/sum.mjs": FIXED, "app/tests/sum.test.mjs": WEAK_TEST });
  commit(weak.repo, "直す（弱い単体テスト）");
  const passed = await gate(weak.repo, weak.base, undefined, none);
  assert.equal(passed.failure?.kind, "reproduction_passed_at_base", passed.failure?.reason);
  assert.match(passed.failure?.reason ?? "", /この機械で動かせない iOS の E2E は動かしていません/);
});

test("再現テストだけで直していない：enforce なら ① で落ち、check が observe なら「修正後も落ちる」で不合格", async () => {
  const enforce = makeRepo("unfixed");
  write(enforce.repo, { "app/tests/sum.test.mjs": REPRO_TEST });
  commit(enforce.repo, "テストだけ");
  const enforced = await gate(enforce.repo, enforce.base);
  assert.equal(enforced.ok, false);
  assert.equal(enforced.failure?.stage, "check");

  const observe = makeRepo("unfixed-observe", { modes: { check: "observe" } });
  write(observe.repo, { "app/tests/sum.test.mjs": REPRO_TEST });
  commit(observe.repo, "テストだけ");
  const observed = await gate(observe.repo, observe.base);
  assert.equal(observed.ok, false);
  assert.equal(observed.failure?.stage, "reproduce");
  assert.equal(observed.failure?.kind, "reproduction_failing_after_fix");
  assert.match(observed.failure?.outputTail ?? "", /not ok sum\.test\.mjs/);
});

test("テストの置き場所が設定にない：作業役には直せない設定の誤りとして不合格", async () => {
  const { repo, base } = makeRepo("no-place", { tests: [] });
  write(repo, { "app/src/sum.mjs": FIXED, "app/tests/sum.test.mjs": REPRO_TEST });
  commit(repo, "直す");

  const result = await gate(repo, base);

  assert.equal(result.failure?.stage, "reproduce");
  assert.equal(result.failure?.kind, "config_invalid");
});
