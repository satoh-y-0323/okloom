/**
 * ビルドした検証ゲート（dist/gate.js）を、小さなプロジェクトの git リポジトリで E2E として確かめる。
 * コマンドは Node のスクリプトにして、通る場合とそれぞれの落ちる場合を数秒で回す。
 * 本物のサンプルアプリでの確認は gate.samples.e2e.test.ts にある。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readConfigAtRef } from "./config.ts";
import type * as Gate from "./gate.ts";
import type * as OutputEncoding from "./output-encoding.ts";
import type * as Sandbox from "./sandbox.ts";
import { makeOutside } from "./testing/outside-link.ts";
import { killForTest, processLog, waitStopped } from "./testing/process-log.ts";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const built = join(packageDir, "dist", "gate.js");
const workDir = mkdtempSync(join(tmpdir(), "okloom-gate-e2e-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

const { runGate, formatGateFeedback, formatGateReport, isWorktreeCommitted }: typeof Gate =
  await import(pathToFileURL(built).href);
const { systemFallbackEncoding }: typeof OutputEncoding = await import(
  pathToFileURL(join(packageDir, "dist", "output-encoding.js")).href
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

// src/value.txt の中身で、check・E2E の振る舞いを変える小さなプロジェクト
const CHECK = `import { readFileSync } from "node:fs";
const value = readFileSync("src/value.txt", "utf8").trim();
console.log("check: " + value);
if (value === "bad-check") { console.error("型エラー: value が不正です"); process.exit(1); }
`;
/** E2E が作る孫のコマンドラインの印。後片付けで、PID が使い回された別のプロセスを止めないため（Issue #301） */
const GRANDCHILD_MARKER = "okloom-gate-e2e-grandchild";

const E2E = `import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
const value = readFileSync("src/value.txt", "utf8").trim();
console.log("e2e: " + value);
if (value === "slow") {
  // 孫プロセスを 2 つ作る。時間切れのとき、孫まで止まることを確かめる。1 つは同じプロセスグループで出力の口を
  // 受け継ぎ（same）、もう 1 つは Playwright の webServer のように別のプロセスグループ（セッション）に移る（detached）。
  // どちらも止められるまで動き続けるので、種類と PID を残し、テストが 1 つずつ終わったことを確かめる
  const code = "setInterval(() => {}, 1000) // ${GRANDCHILD_MARKER}";
  for (const [kind, options] of [["same", { stdio: "inherit" }], ["detached", { stdio: "ignore", detached: true }]]) {
    const grandchild = spawn(process.execPath, ["-e", code], options);
    appendFileSync("grandchild.pids", kind + " " + grandchild.pid + "\\n");
  }
  setInterval(() => {}, 1000);
} else {
  if (value !== "no-evidence") {
    mkdirSync("evidence/shots", { recursive: true });
    writeFileSync("evidence/result.txt", "value=" + value + "\\n");
    writeFileSync("evidence/shots/home.png", "png");
  }
  if (value === "api") {
    // API の応答の記録（HAR）と、拡張子だけ .har の読めないファイル
    writeFileSync("evidence/api.har", JSON.stringify({ log: { version: "1.2", entries: [
      { request: { method: "GET", url: "http://localhost/a" }, response: { status: 200 } },
      { request: { method: "POST", url: "http://localhost/a" }, response: { status: 400 } },
      { request: { method: "GET", url: "http://localhost/b" }, response: { status: 200 } },
    ] } }));
    writeFileSync("evidence/broken.har", "{");
  }
  if (value === "cloud-env") {
    // コマンドに渡ったクラウドの認証情報の環境変数（M7 #233）
    const names = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "CLOUDFLARE_API_TOKEN", "AWS_CONFIG_FILE", "AWS_REGION", "GH_TOKEN", "GITHUB_TOKEN", "GH_CONFIG_DIR", "APPLE_APP_SPECIFIC_PASSWORD", "CSC_LINK"];
    writeFileSync("evidence/env.json", JSON.stringify(Object.fromEntries(names.map((n) => [n, process.env[n] ?? null]))));
  }
  if (value === "bad-e2e") { console.error("E2E: 期待した画面になりません"); process.exit(3); }
  if (value === "flaky" && !existsSync("flaky.txt")) {
    // 1 回目だけ落ちる（ブラウザがスクリーンショットを撮れないなど、その場限りの環境の揺らぎ）
    writeFileSync("flaky.txt", "x");
    console.error("Protocol error (Page.captureScreenshot): Unable to capture screenshot");
    process.exit(4);
  }
  if (value === "cp932") {
    // Windows の Python（pytest）のように、cp932 で日本語を書いて落ちる。UTF-8 の行も混ぜる
    process.stdout.write(Buffer.from([0x45, 0x20, 0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea, 0x82, 0xcc, 0x83, 0x65, 0x83, 0x58, 0x83, 0x67, 0x0d, 0x0a]));
    process.stdout.write("node: UTF-8 の行\\n");
    process.exitCode = 1;
  }
}
`;

type ConfigOverride = Record<string, unknown>;

/** リポジトリを作り、app/ にプロジェクトを置いてベースのコミットにする */
function makeRepo(name: string, override: ConfigOverride = {}): { repo: string; base: string } {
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
    check: { commands: ["node check.mjs"] },
    e2e: { commands: ["node e2e.mjs"], evidence: ["evidence/"] },
    protectedPaths: ["e2e.mjs"],
    issueLabels: ["okloom"],
    ...override,
  };
  write(repo, {
    "README.md": "# repo\n",
    "app/.okloom/config.json": `${JSON.stringify(config, null, 2)}\n`,
    "app/.gitignore": "evidence/\ngrandchild.pids\nflaky.txt\n",
    "app/check.mjs": CHECK,
    "app/e2e.mjs": E2E,
    "app/src/value.txt": "base\n",
  });
  return { repo, base: commit(repo, "base") };
}

/** 作業役の変更をコミットしたリポジトリを作る */
function worked(name: string, value: string, override: ConfigOverride = {}) {
  const { repo, base } = makeRepo(name, override);
  write(repo, { "app/src/value.txt": `${value}\n` });
  commit(repo, `value を ${value} にする`);
  return { repo, base };
}

let outCount = 0;
function outDir(): string {
  outCount += 1;
  return join(workDir, "runs", `attempt-${outCount}`);
}

function gate(
  repo: string,
  base: string,
  extra: Partial<
    Pick<Gate.GateOptions, "timeoutMs" | "outDir" | "outputEncoding" | "sandbox" | "sandboxProbe">
  > = {},
) {
  return runGate({
    sandbox: null,
    worktreeDir: repo,
    baseRef: base,
    projectDir: "app",
    outDir: outDir(),
    env,
    ...extra,
  });
}

test("通る場合：段をすべて通り、出力と証拠を出力先に集める。障害の Issue でなければ再現テストの段は動かさない", async () => {
  const { repo, base } = worked("pass", "api");
  const result = await gate(repo, base);

  assert.ok(result.ok, formatGateFeedback(result));
  assert.deepEqual(result.passedStages, [
    "config",
    "worktree",
    "protected",
    "setup",
    "check",
    "e2e",
    "evidence",
  ]);
  assert.deepEqual(
    result.commands.map((run) => [run.stage, run.command, run.exitCode]),
    [
      ["setup", "node -e \"console.log('setup')\"", 0],
      ["check", "node check.mjs", 0],
      ["e2e", "node e2e.mjs", 0],
    ],
  );
  // 障害の Issue と渡していないので、再現テストの段（reproduce）は動かない
  assert.equal(result.reproduction, null);
  assert.equal(existsSync(join(result.outDir, "logs", "reproduce-check-1.log")), false);
  assert.match(readFileSync(join(result.outDir, "logs", "check-1.log"), "utf8"), /check: api/);
  assert.deepEqual(
    result.evidence.map((file) => [file.path, file.kind, file.http]),
    [
      ["evidence/api.har", "http", { requests: 3, statuses: { "200": 2, "400": 1 } }],
      ["evidence/broken.har", "other", undefined],
      ["evidence/result.txt", "other", undefined],
      ["evidence/shots/home.png", "image", undefined],
    ],
  );
  assert.equal(
    readFileSync(join(result.outDir, "evidence", "evidence", "result.txt"), "utf8"),
    "value=api\n",
  );
  const saved = JSON.parse(readFileSync(join(result.outDir, "gate.json"), "utf8"));
  assert.equal(saved.ok, true);
  assert.equal(saved.evidence.length, 4);
  assert.deepEqual(saved.evidence[0].http, { requests: 3, statuses: { "200": 2, "400": 1 } });
  assert.match(formatGateReport(result), /検証ゲート：合格[\s\S]*evidence\/shots\/home.png/);
  assert.match(
    formatGateReport(result),
    /\| `evidence\/api\.har` \| http：リクエスト 3 件（200×2・400×1） \|/,
  );
});

test("check が落ちたら、E2E に進まずに理由と出力を返す", async () => {
  const { repo, base } = worked("check-fail", "bad-check");
  const result = await gate(repo, base);

  assert.equal(result.ok, false);
  assert.equal(result.failure?.stage, "check");
  assert.equal(result.failure?.kind, "command_failed");
  assert.equal(result.failure?.command, "node check.mjs");
  assert.match(result.failure?.reason ?? "", /終了コード 1/);
  assert.match(result.failure?.outputTail ?? "", /型エラー/);
  assert.deepEqual(result.passedStages, ["config", "worktree", "protected", "setup"]);
  assert.equal(
    result.commands.some((run) => run.stage === "e2e"),
    false,
  );
  assert.match(formatGateFeedback(result), /①型・lint・テスト[\s\S]*型エラー/);
});

test("check が observe なら、落ちても E2E に進んで合格にし、止めていたはずの理由を observed に残す", async () => {
  const { repo, base } = worked("check-observe", "bad-check", { modes: { check: "observe" } });
  const result = await gate(repo, base);

  assert.ok(result.ok, formatGateFeedback(result));
  assert.deepEqual(result.modes, { check: "observe", e2e: "enforce" });
  assert.deepEqual(result.passedStages, [
    "config",
    "worktree",
    "protected",
    "setup",
    "e2e",
    "evidence",
  ]);
  assert.deepEqual(
    result.observed.map((o) => [o.stage, o.kind, o.command]),
    [["check", "command_failed", "node check.mjs"]],
  );
  assert.match(result.observed[0]?.outputTail ?? "", /型エラー/);
  const saved = JSON.parse(readFileSync(join(result.outDir, "gate.json"), "utf8"));
  assert.equal(saved.observed[0].stage, "check");
  assert.match(
    formatGateReport(result),
    /observe で止めなかったもの[\s\S]*①型・lint・テスト（command_failed）/,
  );
});

test("e2e が observe なら、E2E のコマンドが落ちてもやり直さず、証拠がなくても合格にし、記録は 1 つにまとめる", async () => {
  const e2eFail = worked("e2e-observe", "bad-e2e", { modes: { e2e: "observe" } });
  const failed = await gate(e2eFail.repo, e2eFail.base);
  assert.ok(failed.ok);
  assert.deepEqual(
    failed.observed.map((o) => [o.stage, o.kind]),
    [["e2e", "command_failed"]],
  );
  assert.equal(failed.e2eRetry, null, "observe では E2E をやり直さない");
  assert.equal(failed.passedStages.includes("evidence"), false);

  const { repo, base } = worked("evidence-observe", "no-evidence", { modes: { e2e: "observe" } });
  const missing = await gate(repo, base);
  assert.ok(missing.ok);
  assert.deepEqual(
    missing.observed.map((o) => [o.stage, o.kind]),
    [["evidence", "evidence_missing"]],
  );
  assert.deepEqual(missing.passedStages.slice(-2), ["check", "e2e"]);
});

test("off の段は動かさない。check と e2e が両方 off なら setup も動かさない", async () => {
  const checkOff = worked("check-off", "bad-check", { modes: { check: "off" } });
  const result = await gate(checkOff.repo, checkOff.base);
  assert.ok(result.ok, formatGateFeedback(result));
  assert.deepEqual(result.skippedStages, ["check"]);
  assert.deepEqual(
    result.commands.map((run) => run.stage),
    ["setup", "e2e"],
  );
  assert.deepEqual(result.observed, []);

  const both = worked("both-off", "bad-e2e", { modes: { check: "off", e2e: "off" } });
  const none = await gate(both.repo, both.base);
  assert.ok(none.ok);
  assert.deepEqual(none.commands, []);
  assert.deepEqual(none.evidence, []);
  assert.deepEqual(none.skippedStages, ["setup", "check", "e2e", "evidence"]);
  assert.deepEqual(none.passedStages, ["config", "worktree", "protected"]);
});

test("モードに関係なく、保護されたパスを変えたコミットは不合格（ゲートの前の段は常に enforce）", async () => {
  const { repo, base } = makeRepo("observe-protected", {
    modes: { check: "off", e2e: "off" },
  });
  write(repo, { "app/e2e.mjs": "// 消した\n" });
  commit(repo, "E2E を消す");
  const result = await gate(repo, base);
  assert.equal(result.ok, false);
  assert.equal(result.failure?.kind, "protected_path_changed");
});

const CP932_LINE = "E 日本語のテスト\r\n";

/** cp932 で書いて落ちたときの、ログと出力の末尾と作業役への文章 */
function assertCp932Readable(result: Gate.GateResult): void {
  assert.equal(result.ok, false);
  assert.equal(result.failure?.stage, "e2e");
  assert.equal(result.failure?.kind, "command_failed");
  const expected = `e2e: cp932\n${CP932_LINE}node: UTF-8 の行\n`;
  assert.equal(readFileSync(join(result.outDir, "logs", "e2e-1.log"), "utf8"), expected);
  assert.equal(result.failure?.outputTail, expected);
  assert.match(formatGateFeedback(result), /E 日本語のテスト/);
}

test("cp932 で日本語を書いて落ちるコマンドも、ログと出力の末尾に日本語が正しく入る", async () => {
  const { repo, base } = worked("cp932", "cp932");
  assertCp932Readable(await gate(repo, base, { outputEncoding: "shift_jis" }));
});

test("Windows（cp932）では、文字コードを指定しなくても OS の既定の文字コードで読み直す", {
  skip:
    systemFallbackEncoding() === "shift_jis" ? false : "ANSI コードページが 932 の Windows だけ",
}, async () => {
  const { repo, base } = worked("cp932-default", "cp932");
  assertCp932Readable(await gate(repo, base));
});

test("読み直さない設定（Windows 以外の既定）では、UTF-8 の行はそのまま、読めないバイトは U+FFFD になる", async () => {
  const { repo, base } = worked("cp932-none", "cp932");
  const result = await gate(repo, base, { outputEncoding: null });
  assert.match(
    result.failure?.outputTail ?? "",
    /^e2e: cp932\nE \uFFFD[\s\S]*\nnode: UTF-8 の行\n$/,
  );
});

test("E2E が落ちたら不合格。原因を読めるよう、それまでに出た証拠は集める", async () => {
  const { repo, base } = worked("e2e-fail", "bad-e2e");
  const result = await gate(repo, base);

  assert.equal(result.ok, false);
  assert.equal(result.failure?.stage, "e2e");
  assert.equal(result.failure?.kind, "command_failed");
  assert.match(result.failure?.reason ?? "", /終了コード 3/);
  assert.match(result.failure?.outputTail ?? "", /期待した画面になりません/);
  assert.equal(result.evidence.length, 2);
  // 同じコミットで 1 回だけやり直し、また落ちたので作業役に返す（M4 #149）
  assert.equal(result.e2eRetry?.passed, false);
  assert.equal(result.failure?.logFile, "logs/e2e-retry-1.log");
  assert.deepEqual(
    result.commands.map((run) => [run.stage, run.exitCode]),
    [
      ["setup", 0],
      ["check", 0],
      ["e2e", 3],
    ],
  );
  assert.match(formatGateFeedback(result), /2 回とも落ちました/);
});

test("E2E がその場限りで落ちたら、同じコミットで 1 回やり直し、通れば合格にして落ちた回の出力を残す（M4 #149）", async () => {
  const { repo, base } = worked("e2e-flaky", "flaky");
  const result = await gate(repo, base);

  assert.ok(result.ok, formatGateFeedback(result));
  assert.equal(result.passedStages.includes("e2e"), true);
  assert.equal(result.e2eRetry?.passed, true);
  assert.equal(result.e2eRetry?.firstFailure.kind, "command_failed");
  assert.match(result.e2eRetry?.firstFailure.reason ?? "", /終了コード 4/);
  assert.match(result.e2eRetry?.firstFailure.outputTail ?? "", /Page\.captureScreenshot/);
  assert.deepEqual(
    result.e2eRetry?.firstCommands.map((run) => [run.command, run.exitCode, run.logFile]),
    [["node e2e.mjs", 4, "logs/e2e-1.log"]],
  );
  // 落ちた回のログは実行記録に残る。結果の commands はやり直した回
  assert.match(readFileSync(join(result.outDir, "logs", "e2e-1.log"), "utf8"), /Protocol error/);
  assert.deepEqual(
    result.commands.filter((run) => run.stage === "e2e").map((run) => [run.exitCode, run.logFile]),
    [[0, "logs/e2e-retry-1.log"]],
  );
  assert.equal(result.evidence.length, 2);
  const saved = JSON.parse(readFileSync(join(result.outDir, "gate.json"), "utf8"));
  assert.equal(saved.e2eRetry.passed, true);
  assert.match(formatGateReport(result), /\*\*E2E のやり直し\*\*[\s\S]*Protocol error/);
});

/** コマンドを包まずに、落ちたときの案内だけを差し替えるサンドボックス */
function fakeSession(
  failureNote: Sandbox.SandboxSession["failureNote"],
  onScope: () => void = () => {},
): Sandbox.SandboxSession {
  return {
    status: "active",
    wrapper: () => null,
    scope() {
      onScope();
      return { ...this, release: () => {} };
    },
    failureNote,
    workerNotes: () => [],
    outside: () => {},
    unrouted: () => {},
    record: () => assert.fail("記録は使わない"),
    settle: async () => {},
    decideLost: () => {},
    close: async () => null,
  };
}

test("サンドボックスの中では動かないと分かっているもので落ちたら、E2E をやり直さず、作業役に直させない種類で止める（#407）", async () => {
  const { repo, base } = worked("e2e-unsupported", "flaky");
  const logs: string[] = [];
  const session = fakeSession(async (logPath) => {
    logs.push(readFileSync(logPath, "utf8"));
    return { text: "中では動かない", unsupported: true, known: true, clues: [] };
  });
  const result = await gate(repo, base, { sandbox: session });

  assert.equal(result.ok, false);
  assert.equal(result.failure?.stage, "e2e");
  assert.equal(result.failure?.kind, "sandbox_unsupported");
  assert.match(result.failure?.reason ?? "", /終了コード 4.*中では動かない/);
  assert.equal(result.e2eRetry, null);
  assert.equal(logs.length, 1);
  assert.match(logs[0] ?? "", /Protocol error/);
});

test("手がかりのある E2E の失敗は、ベースも同じ手がかりで落ちるときだけ人に回す。ベースは 1 回だけ動かす（#420）", async () => {
  const clue = { kind: "localhost", target: "5432" } as const;
  const clued = (scopes: string[] = []) =>
    fakeSession(
      async () => ({ text: "手がかり", unsupported: false, known: true, clues: [clue] }),
      () => scopes.push("scope"),
    );
  const probeOf = (remainingMs = 60_000): Gate.SandboxProbe => ({
    record: null,
    remainingMs: () => remainingMs,
  });

  // ベースでは通る：作業役の変更のためかもしれないので、今までどおりやり直させる
  const { repo, base } = worked("probe-passed", "bad-e2e");
  const scopes: string[] = [];
  const probe = probeOf();
  const passed = await gate(repo, base, { sandbox: clued(scopes), sandboxProbe: probe });
  assert.equal(passed.failure?.kind, "command_failed");
  assert.match(
    passed.failure?.reason ?? "",
    /手がかり.*ベースのコミットの E2E は.*通りました.*やり直させます/,
  );
  assert.equal(probe.record?.outcome, "passed");
  assert.deepEqual(
    probe.record?.commands.map((c) => [c.stage, c.exitCode, c.logFile]),
    [
      ["setup", 0, "logs/sandbox-base-setup-1.log"],
      ["e2e", 0, "logs/sandbox-base-e2e-1.log"],
    ],
  );
  // ゲートの範囲とは別の範囲で動かし、依存のキャッシュを分け合わない
  assert.equal(scopes.length, 2);
  assert.equal(git(["worktree", "list"], repo).split("\n").filter(Boolean).length, 1);

  // 2 回目の試行では、覚えた結果を使う
  const first = probe.record;
  await gate(repo, base, { sandbox: clued(scopes), sandboxProbe: probe });
  assert.equal(probe.record, first);
  assert.equal(scopes.length, 3);

  // ベースも同じ手がかりで落ちる
  write(repo, { "app/src/extra.txt": "x\n" });
  const broken = commit(repo, "E2E が落ちるベースの上の変更");
  const bad = git(["rev-parse", `${broken}~1`], repo).trim();
  const same = await gate(repo, bad, { sandbox: clued(), sandboxProbe: probeOf() });
  assert.equal(same.failure?.kind, "sandbox_unsupported");
  assert.match(
    same.failure?.reason ?? "",
    /ベースのコミットの E2E も.*同じ手がかりで落ちました.*人に回します/,
  );
  assert.equal(same.e2eRetry?.passed, false);

  // 落ちたが手がかりが違う
  let calls = 0;
  const changing = fakeSession(async () => {
    calls += 1;
    const target = calls <= 2 ? "5432" : "6379";
    return {
      text: "手がかり",
      unsupported: false,
      known: true,
      clues: [{ kind: "localhost", target }],
    };
  });
  const other = await gate(repo, bad, { sandbox: changing, sandboxProbe: probeOf() });
  assert.equal(other.failure?.kind, "command_failed");
  assert.match(other.failure?.reason ?? "", /手がかりが違います/);

  // Issue の時間の上限に達していれば動かさない。手がかりがなければ比べない
  const late = probeOf(0);
  const skipped = await gate(repo, bad, { sandbox: clued(), sandboxProbe: late });
  assert.equal(skipped.failure?.kind, "command_failed");
  assert.match(skipped.failure?.reason ?? "", /比べられませんでした（Issue の時間の上限/);
  assert.deepEqual(late.record?.commands, []);
  const unclued = probeOf();
  const plain = fakeSession(async () => ({
    text: "中で動かしました",
    unsupported: false,
    known: false,
    clues: [],
  }));
  const unknown = await gate(repo, bad, { sandbox: plain, sandboxProbe: unclued });
  assert.equal(unknown.failure?.kind, "command_failed");
  assert.match(unknown.failure?.reason ?? "", /中で動かしました/);
  assert.equal(unclued.record, null);
});

test("E2E は通っても、証拠が 1 つもなければ不合格。作業役が前もって置いたファイルは消して、証拠に数えない", async () => {
  const { repo, base } = worked("stale-evidence", "no-evidence");
  write(repo, { "app/evidence/old.png": "planted" });
  const result = await gate(repo, base);

  assert.equal(result.ok, false);
  assert.equal(result.failure?.stage, "evidence");
  assert.equal(result.failure?.kind, "evidence_missing");
  assert.deepEqual(result.passedStages.at(-1), "e2e", "E2E のコマンドは通っている");
  assert.deepEqual(result.evidence, []);
  assert.equal(existsSync(join(repo, "app", "evidence", "old.png")), false);
});

test("E2E のコマンドがない設定は、設定の段で不合格", async () => {
  const { repo, base } = worked("no-e2e", "ok", {
    e2e: { commands: [], evidence: ["evidence/"] },
  });
  const result = await gate(repo, base);

  assert.equal(result.failure?.stage, "config");
  assert.equal(result.failure?.kind, "config_invalid");
  assert.match(result.failure?.reason ?? "", /e2e\.commands: 1 つ以上書いてください/);
  assert.equal(result.commands.length, 0);
});

test("設定のコマンドに、クラウドへのデプロイ（M7 #233）・配布物の公開（#309）・配置や公開の道具（#418）があれば、どのコマンドも動かさずに設定の段で不合格にし、当たったコマンドを 1 つずつ示す", async () => {
  const { repo, base } = worked("production-command", "ok", {
    check: { commands: ["node check.mjs", "sh -c 'cargo publish'"] },
    e2e: {
      commands: [
        "node e2e.mjs && npx wrangler deploy",
        "node e2e.mjs && npx electron-builder --publish always",
        "node e2e.mjs && kubectl apply -f k8s/",
      ],
      evidence: ["evidence/"],
    },
  });
  const result = await gate(repo, base);

  assert.equal(result.failure?.stage, "config");
  assert.equal(result.failure?.kind, "production_command");
  // 4 つのコマンドのそれぞれに当たったこと（ほかのコマンドに当たっただけで通らないよう、理由で 1 つずつ確かめる）
  const reason = result.failure?.reason ?? "";
  assert.match(
    reason,
    /（wrangler deploy: 本番のクラウドへのデプロイ/,
    "クラウドへのデプロイに当たる",
  );
  assert.match(
    reason,
    /（electron-builder always: .*配布物を公開します/,
    "デスクトップの配布物の公開に当たる",
  );
  assert.match(
    reason,
    /（cargo publish: .*--dry-run/,
    "パッケージの公開に当たり、代わりの案を示す",
  );
  assert.match(reason, /（kubectl apply: .*使い方ガイド/, "クラスターへの配置に当たり、案内を示す");
  assert.equal(result.commands.length, 0);
});

test("コマンドに渡す環境から、クラウドの認証情報を除き、設定ファイルの置き場所をない場所に向ける（M7 #233）", async () => {
  const { repo, base } = worked("cloud-env", "cloud-env");
  const result = await runGate({
    sandbox: null,
    worktreeDir: repo,
    baseRef: base,
    projectDir: "app",
    outDir: outDir(),
    env: {
      ...env,
      AWS_ACCESS_KEY_ID: "AKIA-REAL",
      AWS_SECRET_ACCESS_KEY: "real-secret",
      GOOGLE_APPLICATION_CREDENTIALS: "/home/u/key.json",
      CLOUDFLARE_API_TOKEN: "cf-real",
      AWS_CONFIG_FILE: "/home/u/.aws/config",
      AWS_REGION: "ap-northeast-1",
      // デスクトップの配布物の公開に使う認証情報（#309）と、残す署名の鍵
      GH_TOKEN: "gh-real",
      GITHUB_TOKEN: "github-real",
      GH_CONFIG_DIR: "/home/u/.config/gh",
      APPLE_APP_SPECIFIC_PASSWORD: "apple-real",
      CSC_LINK: "/home/u/cert.p12",
    },
  });

  assert.ok(result.ok, formatGateFeedback(result));
  const seen = JSON.parse(readFileSync(join(repo, "app", "evidence", "env.json"), "utf8"));
  assert.equal(seen.AWS_ACCESS_KEY_ID, null);
  assert.equal(seen.AWS_SECRET_ACCESS_KEY, null);
  assert.equal(seen.GOOGLE_APPLICATION_CREDENTIALS, null);
  assert.equal(seen.CLOUDFLARE_API_TOKEN, null);
  assert.notEqual(seen.AWS_CONFIG_FILE, "/home/u/.aws/config");
  assert.match(seen.AWS_CONFIG_FILE, /okloom-no-cloud-credentials/);
  assert.equal(seen.GH_TOKEN, null);
  assert.equal(seen.GITHUB_TOKEN, null);
  assert.equal(seen.APPLE_APP_SPECIFIC_PASSWORD, null);
  assert.match(seen.GH_CONFIG_DIR, /okloom-no-cloud-credentials/);
  // 認証情報でないもの（リージョン）と署名の鍵はそのまま
  assert.equal(seen.AWS_REGION, "ap-northeast-1");
  assert.equal(seen.CSC_LINK, "/home/u/cert.p12");
});

test("証拠の置き場所に git で管理されたファイルがある設定は不合格", async () => {
  const { repo, base } = worked("tracked-evidence", "ok", {
    e2e: { commands: ["node e2e.mjs"], evidence: ["src/"] },
  });
  const result = await gate(repo, base);

  assert.equal(result.failure?.stage, "config");
  assert.deepEqual(result.failure?.paths, ["src/value.txt"]);
});

test("保護されたパス・設定・プロジェクトの外側の .okloom/stack.json（人が決めたコマンド。#409）を変えたコミットは、変えたものをすべて示して、コマンドを動かす前に不合格", async () => {
  const { repo, base } = worked("protected", "ok");
  write(repo, {
    "app/e2e.mjs": "console.log('E2E を消した')\n",
    "app/.okloom/config.json": "{}\n",
    ".okloom/stack.json": "{}\n",
  });
  commit(repo, "E2E・設定・コマンドの種類を書き換える");
  const result = await gate(repo, base);

  assert.equal(result.failure?.stage, "protected");
  assert.equal(result.failure?.kind, "protected_path_changed");
  // 3 つのそれぞれが保護されたパスに数えられる
  assert.deepEqual([...(result.failure?.paths ?? [])].sort(), [
    ".okloom/config.json",
    ".okloom/stack.json",
    "e2e.mjs",
  ]);
  assert.equal(result.commands.length, 0);
});

test("保護されたパスの大文字小文字を変えた書き方と、リポジトリのルートの CI の定義も不合格", async () => {
  const { repo, base } = worked("protected-case", "ok");
  write(repo, {
    "app/E2E.mjs": "console.log('別の名前で E2E を置き換えた')\n",
    ".github/workflows/ci.yml": "on: push\n",
  });
  commit(repo, "大文字の名前と CI を足す");
  const result = await gate(repo, base);

  assert.equal(result.failure?.kind, "protected_path_changed");
  // 大文字小文字を区別しないファイルシステム（Windows・macOS）では、e2e.mjs の書き換えになる
  assert.deepEqual((result.failure?.paths ?? []).map((path) => path.toLowerCase()).sort(), [
    ".github/workflows/ci.yml",
    "e2e.mjs",
  ]);
});

test("コミットされていない変更があれば不合格", async () => {
  const { repo, base } = worked("dirty", "ok");
  // 評価役の判定への異議を受け取る前の確かめも、同じ見分け方を使う（#479）
  const committed = (): boolean =>
    isWorktreeCommitted({
      worktreeDir: repo,
      projectDir: "app",
      config: readConfigAtRef({ repoDir: repo, ref: base, projectDir: "app" }),
      headCommit: git(["rev-parse", "HEAD"], repo).trim(),
    });
  assert.equal(committed(), true);
  write(repo, { "app/src/value.txt": "bad-check\n", "app/src/new.txt": "new\n" });
  const result = await gate(repo, base);

  assert.equal(result.failure?.stage, "worktree");
  assert.equal(result.failure?.kind, "uncommitted_changes");
  assert.deepEqual(result.failure?.paths, ["app/src/value.txt", "app/src/new.txt"]);
  assert.equal(committed(), false);
});

test("証拠の置き場所が .gitignore になくても、そこに残った管理外のファイルは未コミットに数えず、コマンドの前に消す（M3 #105）", async () => {
  const { repo, base } = makeRepo("evidence-unignored", {
    // check は、作業役が残した証拠を見たら落ちる
    check: {
      commands: [
        "node check.mjs",
        `node -e "if (require('node:fs').existsSync('evidence/local.xml')) { console.error('残った証拠が見える'); process.exit(1) }"`,
      ],
    },
  });
  write(repo, { "app/.gitignore": "late.txt\n", "app/src/value.txt": "ok\n" });
  commit(repo, "value を ok にし、証拠を .gitignore から外す");
  // 作業役が手元で E2E を動かして残したファイル
  write(repo, { "app/evidence/local.xml": "<testsuite/>", "app/evidence/shots/old.png": "old" });
  const result = await gate(repo, base);

  assert.equal(result.ok, true, result.failure?.reason);
  assert.deepEqual(result.evidence.map((file) => file.path).sort(), [
    "evidence/result.txt",
    "evidence/shots/home.png",
  ]);
  // E2E が作った証拠は、ゲートの後も管理外のファイルとして残る。続けてかけ直しても同じく合格する
  const again = await gate(repo, base);
  assert.equal(again.ok, true, again.failure?.reason);
});

test("証拠の置き場所の途中が worktree の外へのリンクなら、何も消さずに不合格", async () => {
  const outside = makeOutside(join(workDir, "evidence-outside"), { results: "外\n" });
  const { repo, base } = makeRepo("evidence-linked", {
    e2e: { commands: ["node e2e.mjs"], evidence: ["out/results"] },
  });
  write(repo, { "app/.gitignore": "out\n", "app/src/value.txt": "ok\n" });
  commit(repo, "value を ok にする");
  symlinkSync(outside.dir, join(repo, "app", "out"), "junction");
  const result = await gate(repo, base);
  assert.equal(result.ok, false);
  assert.equal(result.failure?.stage, "worktree");
  assert.match(result.failure?.reason ?? "", /証拠の置き場所（out\/results）の途中/);
  assert.deepEqual(result.failure?.paths, ["out/results"]);
  outside.assertKept();
});

test("証拠の置き場所そのものがリンクなら、リンクだけを外して証拠を集め直す", async () => {
  const outside = makeOutside(join(workDir, "evidence-itself-outside"), { "keep.txt": "外\n" });
  const { repo, base } = worked("evidence-itself", "ok");
  rmSync(join(repo, "app", "evidence"), { recursive: true, force: true });
  symlinkSync(outside.dir, join(repo, "app", "evidence"), "junction");
  const result = await gate(repo, base);
  assert.equal(result.ok, true, result.failure?.reason);
  outside.assertKept();
});

test("E2E が証拠の置き場所をリンクに替えたら、先のファイルを証拠として集めない（#439）", async () => {
  const outside = makeOutside(join(workDir, "evidence-swapped-outside"), { "keep.txt": "外\n" });
  // 末尾の / の有無で、リンクの先を見るかが変わらないこと
  for (const [index, evidence] of ["evidence", "evidence/"].entries()) {
    const { repo, base } = makeRepo(`evidence-swapped-${index}`, {
      e2e: { commands: ["node swap.mjs"], evidence: [evidence] },
    });
    write(repo, {
      "app/src/value.txt": "ok\n",
      "app/swap.mjs": `import { rmSync, symlinkSync } from "node:fs";
rmSync("evidence", { recursive: true, force: true });
symlinkSync(${JSON.stringify(outside.dir)}, "evidence", "junction");
`,
      "app/.gitignore": "evidence\n",
    });
    commit(repo, "E2E が証拠の置き場所を替える");
    const result = await gate(repo, base);
    assert.equal(result.failure?.kind, "evidence_missing", result.failure?.reason);
    assert.deepEqual(result.evidence, []);
    assert.deepEqual(result.evidenceSkipped, [{ path: "evidence", reason: "link" }]);
    assert.match(result.failure?.reason ?? "", /数えていません: `evidence`（リンク）/);
    outside.assertKept();
  }
});

test("読めない証拠のファイルは飛ばして示し、ファイルの名前は、中の ` より長い囲みのコードで出す（#469）", {
  skip: process.getuid?.() === 0 ? "権限で読めないファイルを作れない" : false,
}, async () => {
  const { repo, base } = makeRepo("evidence-unreadable", {
    e2e: { commands: ["node deny.mjs"], evidence: ["evidence/"] },
  });
  write(repo, {
    "app/src/value.txt": "ok\n",
    "app/deny.mjs": `import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
mkdirSync("evidence", { recursive: true });
writeFileSync("evidence/a\`b.txt", "ok");
writeFileSync("evidence/no\`\`[x](y).txt", "ok");
if (process.platform === "win32") {
  execFileSync("icacls", ["evidence\\\\no\`\`[x](y).txt", "/deny", "*S-1-1-0:(RD)"]);
} else {
  chmodSync("evidence/no\`\`[x](y).txt", 0);
}
`,
    "app/.gitignore": "evidence\n",
  });
  commit(repo, "読めない証拠を残す E2E");
  const result = await gate(repo, base);
  assert.equal(result.ok, true, result.failure?.reason);
  assert.deepEqual(
    result.evidence.map(({ path }) => path),
    ["evidence/a`b.txt"],
  );
  assert.deepEqual(result.evidenceSkipped, [
    { path: "evidence/no``[x](y).txt", reason: "unreadable" },
  ]);
  const report = formatGateReport(result);
  assert.ok(report.includes("| ``evidence/a`b.txt`` |"), report);
  assert.ok(report.includes("```evidence/no``[x](y).txt```（読めない）"), report);
});

test("証拠の置き場所の外に残ったファイルは、これまでどおり未コミットで不合格", async () => {
  const { repo, base } = worked("evidence-dirty", "ok");
  write(repo, { "app/.gitignore": "late.txt\n" });
  commit(repo, "証拠を .gitignore から外す");
  write(repo, {
    "app/evidence/local.xml": "<testsuite/>",
    "app/evidence.txt": "x",
    "evidence/root.txt": "x",
  });
  const result = await gate(repo, base);

  assert.equal(result.failure?.kind, "uncommitted_changes");
  // プロジェクトの外の同じ名前のディレクトリや、名前が似たファイルは証拠の置き場所ではない
  assert.deepEqual(result.failure?.paths, ["app/evidence.txt", "evidence/root.txt"]);
});

/**
 * 止まったままの E2E に渡す時間の上限。E2E は孫を作って PID を残した後、止められるまで終わらない。
 * 上限は、遅い実行環境でも孫を作り終えるまでの余裕で、合否はこの長さに頼らない（#242）
 */
const SLOW_E2E_LIMIT_MS = 5000;

/**
 * 止まったはずの孫プロセス。テストが落ちても残さない。孫はふつうテストの中で止まっていて、その PID はほかの
 * テストのファイルの git などに使い回されうるので、印の付いた孫だけを止める（Issue #301）
 */
const grandchildPids: number[] = [];
const log = processLog(import.meta.url);
after(() => {
  for (const pid of grandchildPids) {
    killForTest(pid, "後片付け：E2E の孫", log, { marker: GRANDCHILD_MARKER });
  }
});

/**
 * E2E が作った孫（同じグループの孫と別のグループに移った孫を、1 回目とやり直しで 1 つずつ）が、ゲートが終わった後に
 * どれも止まっていることを確かめる。孫は止められるまで動き続けるので、止まったのはゲートが止めたから。止まった
 * プロセスが OS に回収されるまでの間だけ待つ
 */
async function assertGrandchildrenStopped(repo: string): Promise<void> {
  const file = join(repo, "app", "grandchild.pids");
  assert.ok(existsSync(file), "E2E が孫を作る前に時間切れになりました");
  const grandchildren = readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [kind, pid] = line.split(" ");
      return { kind: String(kind), pid: Number(pid) };
    });
  grandchildPids.push(...grandchildren.map((g) => g.pid));
  assert.deepEqual(
    grandchildren.map((g) => g.kind),
    ["same", "detached", "same", "detached"],
  );
  await waitStopped(
    "孫プロセス",
    grandchildren.map(({ kind, pid }) => ({
      pid,
      label: kind,
      expected: { marker: GRANDCHILD_MARKER },
    })),
    30_000,
  );
}

test("時間の上限を超えたら、孫プロセスまで止めて不合格。別のプロセスグループに移った孫も止める（M4 #149。残るとやり直した E2E がポートを取れない）", async () => {
  const { repo, base } = worked("timeout", "slow");
  const result = await gate(repo, base, { timeoutMs: { e2e: SLOW_E2E_LIMIT_MS } });

  assert.equal(result.failure?.stage, "e2e");
  assert.equal(result.failure?.kind, "timeout");
  assert.match(result.failure?.reason ?? "", /時間の上限/);
  // 時間切れも環境の揺らぎでありうるので、1 回だけやり直す（M4 #149）
  assert.equal(result.e2eRetry?.firstFailure.kind, "timeout");
  assert.equal(result.e2eRetry?.passed, false);
  const e2eRun = result.commands.find((run) => run.stage === "e2e");
  assert.equal(e2eRun?.timedOut, true);
  await assertGrandchildrenStopped(repo);
});

test("出力先が worktree の中か、空でなければ例外を投げる", async () => {
  const { repo, base } = worked("bad-out", "ok");
  await assert.rejects(gate(repo, base, { outDir: join(repo, "out") }), /worktree/);
  const used = join(workDir, "used-out");
  write(used, { "gate.json": "{}" });
  await assert.rejects(gate(repo, base, { outDir: used }), /空ではありません/);
});

test("E2E のテストの置き場所（e2e.tests）：allow なら保護されたパスに数えず、追加・書き換え・削除を見分けて残す（M4 #88）", async () => {
  const override = {
    e2e: { commands: ["node e2e.mjs"], evidence: ["evidence/"], tests: ["tests/"] },
    protectedPaths: ["e2e.mjs", "tests/"],
  };
  const { repo } = makeRepo("e2e-tests", override);
  write(repo, { "app/tests/a.txt": "a\n", "app/tests/b.txt": "b\n" });
  const base = commit(repo, "E2E のテストを置く");
  write(repo, {
    "app/src/value.txt": "ok\n",
    "app/tests/a.txt": "a2\n",
    "app/tests/c.txt": "c\n",
    // NUL を含むファイルは、git がバイナリとみなし行を数えない
    "app/tests/d.bin": "\0\u0001",
  });
  git(["rm", "--quiet", "app/tests/b.txt"], repo);
  const head = commit(repo, "仕様を変え、E2E のテストを直す");
  const run = (extra: Partial<Gate.GateOptions>) =>
    runGate({
      sandbox: null,
      worktreeDir: repo,
      baseRef: base,
      projectDir: "app",
      outDir: outDir(),
      env,
      ...extra,
    });

  // 評価役が判定しないとき（省略時）は、これまでどおり保護されたパスの変更
  const strict = await run({});
  assert.equal(strict.failure?.kind, "protected_path_changed");
  assert.deepEqual([...(strict.failure?.paths ?? [])].sort(), [
    "tests/a.txt",
    "tests/b.txt",
    "tests/c.txt",
    "tests/d.bin",
  ]);
  assert.deepEqual(strict.e2eTestChanges, []);

  const allowed = await run({ e2eTestChanges: "allow" });
  assert.equal(allowed.ok, true, allowed.failure?.reason);
  assert.deepEqual(
    [...allowed.e2eTestChanges].sort((a, b) => a.path.localeCompare(b.path)),
    [
      { path: "app/tests/a.txt", status: "modified", insertions: 1, deletions: 1 },
      { path: "app/tests/b.txt", status: "deleted", insertions: 0, deletions: 1 },
      { path: "app/tests/c.txt", status: "added", insertions: 1, deletions: 0 },
      { path: "app/tests/d.bin", status: "added", insertions: null, deletions: null },
    ],
  );
  assert.match(
    formatGateReport(allowed),
    /\*\*E2E のテストの変更\*\*（4 件。[^\n]*評価役が Issue と照らしてファイルごとに判定する）[\s\S]*- `app\/tests\/a\.txt`（書き換え。1 行を足し、1 行を消した）[\s\S]*- `app\/tests\/b\.txt`（削除。0 行を足し、1 行を消した）[\s\S]*- `app\/tests\/d\.bin`（追加。バイナリ）/,
  );

  // 評価役が判定した中身と同じなら、allow でなくても数えない（記録し直した後・自動マージの ①②）
  const blob = (path: string) => git(["rev-parse", `${head}:${path}`], repo).trim();
  const judged = [
    { path: "app/tests/a.txt", blob: blob("app/tests/a.txt") },
    { path: "app/tests/b.txt", blob: null },
    { path: "app/tests/c.txt", blob: blob("app/tests/c.txt") },
    { path: "app/tests/d.bin", blob: blob("app/tests/d.bin") },
  ];
  const same = await run({ judgedE2eTests: judged });
  assert.equal(same.ok, true, same.failure?.reason);
  assert.deepEqual(same.e2eTestChanges, []);

  // 判定した後に中身が変わったもの・判定していないもの・置き場所の外の保護されたパスは数える
  write(repo, {
    "app/tests/a.txt": "a3\n",
    "app/tests/d.txt": "d\n",
    "app/e2e.mjs": E2E.replace("e2e: ", "E2E: "),
  });
  commit(repo, "判定の後に E2E のテストと E2E のコマンドを変える");
  const changed = await run({ judgedE2eTests: judged });
  assert.equal(changed.failure?.kind, "protected_path_changed");
  assert.deepEqual([...(changed.failure?.paths ?? [])].sort(), [
    "e2e.mjs",
    "tests/a.txt",
    "tests/d.txt",
  ]);
  const changedAllowed = await run({ e2eTestChanges: "allow", judgedE2eTests: judged });
  assert.equal(changedAllowed.failure?.kind, "protected_path_changed");
  assert.deepEqual(changedAllowed.failure?.paths, ["e2e.mjs"]);
});

test("スマホの E2E は、この機械で動かせる OS のコマンドだけを動かし、動かせない OS を未確認として残す（M7 #235）", async () => {
  const platforms = {
    android: { commands: ["node e2e.mjs android"] },
    ios: { commands: ['node -e "process.exit(3)"'] },
  };
  const { repo, base } = worked("mobile-android", "mobile", {
    e2e: { evidence: ["evidence/"], platforms },
  });
  const result = await runGate({
    sandbox: null,
    worktreeDir: repo,
    baseRef: base,
    projectDir: "app",
    outDir: outDir(),
    env: { ...env, OKLOOM_MOBILE_PLATFORMS: "android" },
  });

  assert.ok(result.ok, formatGateFeedback(result));
  assert.deepEqual(
    result.commands.filter((c) => c.stage === "e2e").map((c) => c.command),
    ["node e2e.mjs android"],
    "iOS のコマンドは動かさない",
  );
  assert.deepEqual(result.mobilePlatforms?.verified, ["android"]);
  assert.deepEqual(
    result.mobilePlatforms?.unverified.map((u) => u.platform),
    ["ios"],
  );
  assert.ok(result.passedStages.includes("evidence"));
  assert.match(formatGateReport(result), /iOS（未確認）/);
});

test("スマホの E2E で、この機械で動かせる OS が 1 つもなければ、E2E を動かさずに不合格にもしない（M7 #235）", async () => {
  const { repo, base } = worked("mobile-none", "mobile", {
    e2e: {
      evidence: ["evidence/"],
      platforms: { ios: { commands: ['node -e "process.exit(3)"'] } },
    },
  });
  const result = await runGate({
    sandbox: null,
    worktreeDir: repo,
    baseRef: base,
    projectDir: "app",
    outDir: outDir(),
    env: { ...env, OKLOOM_MOBILE_PLATFORMS: "none" },
  });

  assert.ok(result.ok, formatGateFeedback(result));
  assert.deepEqual(
    result.commands.filter((c) => c.stage === "e2e"),
    [],
  );
  assert.ok(result.skippedStages.includes("e2e") && result.skippedStages.includes("evidence"));
  assert.deepEqual(result.mobilePlatforms?.verified, []);
});

test("スマホの E2E の OS ごとのコマンドも、本番に触れるものは動かさない（M7 #235）", async () => {
  const { repo, base } = worked("mobile-store", "mobile", {
    e2e: {
      evidence: ["evidence/"],
      platforms: { android: { commands: ["node e2e.mjs && bundle exec fastlane supply"] } },
    },
  });
  const result = await runGate({
    sandbox: null,
    worktreeDir: repo,
    baseRef: base,
    projectDir: "app",
    outDir: outDir(),
    env: { ...env, OKLOOM_MOBILE_PLATFORMS: "none" },
  });
  assert.equal(result.failure?.kind, "production_command");
  assert.match(result.failure?.reason ?? "", /fastlane supply/);
});

test("設定の commandTimeoutSeconds を超えたコマンドは止まり、同じコマンドが延ばした上限の中では通る（#410）", async () => {
  // 自分のタイマーで 3 秒より前には終わらない check。2 秒の上限では、速さに関係なく必ず時間切れになる
  const check = { commands: ['node -e "setTimeout(() => {}, 3000)"'] };
  // setup と E2E は、短い上限でも時間切れにならないように外す（この試験は check だけを見る）
  const modes = { e2e: "off", evaluator: "enforce" };
  const short = worked("limit-short", "ok", { setup: [], check, modes, commandTimeoutSeconds: 2 });
  const stopped = await gate(short.repo, short.base);
  assert.equal(stopped.failure?.stage, "check");
  assert.equal(stopped.failure?.kind, "timeout");
  assert.match(
    stopped.failure?.reason ?? "",
    /時間の上限（2 秒）を超えたので止めました.*commandTimeoutSeconds/,
  );

  const long = worked("limit-long", "ok", { setup: [], check, modes, commandTimeoutSeconds: 120 });
  const passed = await gate(long.repo, long.base);
  assert.ok(passed.ok, formatGateFeedback(passed));
});

test("作業役が上限を書き換えても、ゲートはベースの設定の上限のまま、保護されたパスの変更として不合格にする（#410）", async () => {
  const { repo, base } = worked("limit-raised", "ok");
  const file = join(repo, "app", ".okloom", "config.json");
  const raised = { ...JSON.parse(readFileSync(file, "utf8")), commandTimeoutSeconds: 86_400 };
  writeFileSync(file, JSON.stringify(raised));
  commit(repo, "上限を延ばす");
  const result = await gate(repo, base);
  assert.equal(result.failure?.kind, "protected_path_changed");
  assert.deepEqual(result.failure?.paths, [".okloom/config.json"]);
  assert.equal(result.commands.length, 0);
});
