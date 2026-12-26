/**
 * ステージングへのデプロイの段（staging.ts。docs/decisions.md「#311」）の単体テスト。本物のクラウドの代わりに、
 * 手元のディレクトリを「クラウド」に見立てる Node のスクリプトを段のコマンドにする
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, test } from "node:test";
import { withoutCloudCredentials } from "./cloud-env.ts";
import { type StagingSettings, validateConfig } from "./config.ts";
import { systemFallbackEncoding } from "./output-encoding.ts";
import { deniedCommandsIn } from "./production-commands.ts";
import { isLink } from "./real-path.ts";
import type { RunRecord } from "./records.ts";
import { UnsafePathError } from "./safe-write.ts";
import {
  formatStagingFeedback,
  formatStagingSection,
  retryStagingCleanup,
  runStaging,
  type StagingRecord,
  stagingEnv,
  stagingName,
  withoutStagingAliases,
} from "./staging.ts";
import { leftStagingOf, recordMismatch } from "./staging-cleanup.ts";
import { failLogWrites, failRecordWrites } from "./testing/fail-log-writes.ts";
import { processInfo } from "./testing/left-process.ts";
import {
  killForTest,
  processLog,
  readPidFile,
  remaining,
  waitStopped,
} from "./testing/process-log.ts";
import { waitUntil } from "./testing/wait.ts";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "okloom-staging-")));
after(() => rmSync(root, { recursive: true, force: true }));

const TOKEN = "staging-token-0123456789";
const PROD_KEY = "AKIAPRODUCTION000001";

/** 段のコマンドが読む「クラウド」（手元のディレクトリ）と、各スクリプト */
const SCRIPTS: Record<string, string> = {
  // 身元：渡されたトークンがステージングのものなら staging-account を出す
  "identity.mjs": `process.stdout.write(process.env.FAKE_CLOUD_TOKEN === ${JSON.stringify(TOKEN)} ? "staging-account\\n" : "prod-account\\n");`,
  // デプロイ：環境を記録し、クラウドに名前のディレクトリを作る。トークンを出力にも出す（伏せられることを確かめる）
  "deploy.mjs": `import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const cloud = process.env.FAKE_CLOUD_DIR;
writeFileSync(join(cloud, "deploy-env.json"), JSON.stringify({
  token: process.env.FAKE_CLOUD_TOKEN ?? null,
  alias: process.env.OKLOOM_STAGING_FAKE_TOKEN ?? null,
  aws: process.env.AWS_ACCESS_KEY_ID ?? null,
  name: process.env.OKLOOM_STAGING_NAME ?? null,
}));
console.log("deploying with token " + process.env.FAKE_CLOUD_TOKEN);
if (process.env.FAKE_DEPLOY_FAIL === "1") { console.error("deploy failed: quota"); process.exit(2); }
mkdirSync(join(cloud, process.env.OKLOOM_STAGING_NAME), { recursive: true });
writeFileSync(join(cloud, process.env.OKLOOM_STAGING_NAME, "app.txt"), "up");`,
  // 確かめ：クラウドにあることを確かめ、HAR を証拠に書く
  "verify.mjs": `import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const app = join(process.env.FAKE_CLOUD_DIR, process.env.OKLOOM_STAGING_NAME, "app.txt");
const ok = existsSync(app) && process.env.FAKE_VERIFY_FAIL !== "1";
writeFileSync(join(process.env.OKLOOM_STAGING_EVIDENCE, "health.har"), JSON.stringify({ log: { entries: [
  { request: { method: "GET", url: "https://staging.invalid/health" }, response: { status: ok ? 200 : 503 } },
] } }));
if (!ok) { console.error("health check returned 503"); process.exit(1); }`,
  // 片付け：クラウドから名前のディレクトリを消す
  "cleanup.mjs": `import { rmSync } from "node:fs";
import { join } from "node:path";
if (process.env.FAKE_CLEANUP_FAIL === "1") { console.error("cleanup failed"); process.exit(3); }
rmSync(join(process.env.FAKE_CLOUD_DIR, process.env.OKLOOM_STAGING_NAME), { recursive: true, force: true });`,
};

const settings: StagingSettings = {
  credentials: { FAKE_CLOUD_TOKEN: "OKLOOM_STAGING_FAKE_TOKEN" },
  identity: { command: "node identity.mjs", expect: ["staging-account"] },
  deploy: ["node deploy.mjs"],
  verify: ["node verify.mjs"],
  cleanup: ["node cleanup.mjs"],
  timeoutMinutes: 5,
  cleanupTimeoutMinutes: 5,
};

let count = 0;
function setup(extraEnv: Record<string, string> = {}) {
  count += 1;
  const dir = join(root, `case-${count}`);
  const work = join(dir, "work");
  const cloud = join(dir, "cloud");
  mkdirSync(work, { recursive: true });
  mkdirSync(cloud, { recursive: true });
  for (const [name, content] of Object.entries(SCRIPTS)) writeFileSync(join(work, name), content);
  const runnerEnv: NodeJS.ProcessEnv = {
    ...process.env,
    OKLOOM_STAGING_FAKE_TOKEN: TOKEN,
    AWS_ACCESS_KEY_ID: PROD_KEY,
    FAKE_CLOUD_DIR: cloud,
    ...extraEnv,
  };
  const run = (
    overrides: Partial<StagingSettings> = {},
    remainingMs: number | (() => number) = 600_000,
    onDeploy: (record: StagingRecord) => void = () => {},
  ) =>
    runStaging({
      settings: { ...settings, ...overrides },
      deny: ["node danger.mjs"],
      workDir: work,
      outDir: join(dir, "out"),
      dir: "staging-1",
      runnerEnv,
      name: "okloom-test-1",
      headCommit: "abc",
      remainingMs: typeof remainingMs === "number" ? () => remainingMs : remainingMs,
      onDeploy,
    });
  return { dir, work, cloud, out: join(dir, "out"), run };
}

test("合格：身元を確かめてデプロイし、起動を確かめて片付ける。認証情報は写した名前でだけ渡り、ランナーの本物の認証情報は渡らない", async () => {
  const s = setup();
  const { record, failureOutput } = await s.run();
  assert.equal(record.outcome, "passed", JSON.stringify(record));
  assert.equal(record.identity, "matched");
  assert.equal(record.cleanup.status, "done");
  assert.equal(failureOutput, null);
  assert.deepEqual(
    record.steps.map((step) => [step.phase, step.exitCode]),
    [
      ["identity", 0],
      ["deploy", 0],
      ["verify", 0],
      ["cleanup", 0],
    ],
  );
  const env = JSON.parse(readFileSync(join(s.cloud, "deploy-env.json"), "utf8"));
  assert.deepEqual(env, { token: TOKEN, alias: null, aws: null, name: "okloom-test-1" });
  // 片付けで一時環境が消えている
  assert.equal(existsSync(join(s.cloud, "okloom-test-1")), false);
  // 証拠の HAR を数える
  assert.deepEqual(record.evidence, [
    {
      path: "health.har",
      bytes: record.evidence[0]?.bytes ?? 0,
      http: { requests: 1, statuses: { "200": 1 } },
    },
  ]);
  // ログには認証情報の値を残さない。身元の値も残さない
  const deployLog = readFileSync(join(s.out, "deploy-1.log"), "utf8");
  assert.doesNotMatch(deployLog, new RegExp(TOKEN));
  assert.match(deployLog, /deploying with token \[REDACTED:staging-credential\]/);
  assert.doesNotMatch(readFileSync(join(s.out, "identity.log"), "utf8"), /staging-account/);
  assert.doesNotMatch(
    readFileSync(join(s.out, "staging.json"), "utf8"),
    /staging-account|staging-token/,
  );
  // PR の本文の節は結果と数だけ
  const section = formatStagingSection(record);
  assert.match(section, /デプロイして起動を確かめました/);
  assert.match(section, /`health\.har`：リクエスト 1 件（200×1）/);
  assert.doesNotMatch(section, /staging\.invalid|staging-account/);
});

test("身元が合わなければ（本番の認証情報）、デプロイせず片付けも動かさない", async () => {
  const s = setup({ OKLOOM_STAGING_FAKE_TOKEN: "production-token-999" });
  const { record } = await s.run();
  assert.equal(record.outcome, "identity_failed");
  assert.equal(record.identity, "mismatched");
  assert.equal(record.cleanup.status, "not_needed");
  assert.deepEqual(
    record.steps.map((step) => step.phase),
    ["identity"],
  );
  assert.equal(existsSync(join(s.cloud, "deploy-env.json")), false);
});

test("別名がランナーの環境になければ、何も動かさない", async () => {
  const s = setup({ OKLOOM_STAGING_FAKE_TOKEN: "" });
  const { record } = await s.run();
  assert.equal(record.outcome, "identity_failed");
  assert.equal(record.identity, "missing_credentials");
  assert.match(record.reason ?? "", /OKLOOM_STAGING_FAKE_TOKEN/);
  assert.deepEqual(record.steps, []);
});

test("段のコマンドが production.deny に当たれば、何も動かさない", async () => {
  const s = setup();
  const { record } = await s.run({ deploy: ["node deploy.mjs", "node danger.mjs --all"] });
  assert.equal(record.outcome, "denied");
  assert.deepEqual(record.steps, []);
  assert.match(record.reason ?? "", /production\.deny/);
});

test("デプロイが落ちても片付けを動かし、作業役に返す出力の末尾を伏せて残す", async () => {
  const s = setup({ FAKE_DEPLOY_FAIL: "1" });
  const { record, failureOutput } = await s.run();
  assert.equal(record.outcome, "deploy_failed");
  assert.equal(record.cleanup.status, "done");
  assert.deepEqual(
    record.steps.map((step) => step.phase),
    ["identity", "deploy", "cleanup"],
  );
  assert.match(failureOutput ?? "", /deploy failed: quota/);
  assert.doesNotMatch(failureOutput ?? "", new RegExp(TOKEN));
  const feedback = formatStagingFeedback(record, failureOutput);
  assert.match(feedback, /デプロイのコマンド（node deploy\.mjs）が落ちました（終了コード 2）/);
});

test("段のコマンドの出力からも、環境から除いた git の認証情報の値を伏せる", async () => {
  const hidden = ["Zq7x", "K2mP", "9vLd", "R4tW", "b8Nc"].join("");
  const s = setup({
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.extraheader",
    GIT_CONFIG_VALUE_0: `Authorization: Bearer ${hidden}`,
  });
  writeFileSync(join(s.work, "leak.txt"), `leaked ${hidden}\n`);
  writeFileSync(
    join(s.work, "leak.mjs"),
    'import { readFileSync } from "node:fs";\nconsole.error(readFileSync("leak.txt", "utf8"));\nprocess.exit(1);\n',
  );
  const { failureOutput } = await s.run({ deploy: ["node leak.mjs"] });
  assert.match(failureOutput ?? "", /leaked \[REDACTED:GIT_CONFIG\]/);
});

test("起動の確かめが落ちても片付ける", async () => {
  const s = setup({ FAKE_VERIFY_FAIL: "1" });
  const { record } = await s.run();
  assert.equal(record.outcome, "verify_failed");
  assert.equal(record.cleanup.status, "done");
  assert.equal(existsSync(join(s.cloud, "okloom-test-1")), false);
  assert.deepEqual(record.evidence[0]?.http, { requests: 1, statuses: { "503": 1 } });
});

test("片付けが落ちたら、落ちたコマンドを残し、PR の本文と承認判定で人に回す", async () => {
  const s = setup({ FAKE_CLEANUP_FAIL: "1" });
  const { record } = await s.run({ cleanup: ["node cleanup.mjs", "node identity.mjs"] });
  assert.equal(record.outcome, "passed");
  assert.deepEqual(record.cleanup, { status: "failed", failedCommands: ["node cleanup.mjs"] });
  // 1 つが落ちても残りの片付けは動かす
  assert.deepEqual(
    record.steps.filter((step) => step.phase === "cleanup").map((step) => step.command),
    ["node cleanup.mjs", "node identity.mjs"],
  );
  assert.match(formatStagingSection(record), /一時環境 `okloom-test-1` が残っているかもしれません/);
});

test("Issue の時間の残りがなければ動かさず、デプロイの途中で尽きたら止めて片付ける", async () => {
  const none = setup();
  const before = await none.run({}, 0);
  assert.equal(before.record.outcome, "budget_exceeded");
  assert.deepEqual(before.record.steps, []);

  // デプロイが止まったまま終わらない（時間の上限まで待つ）。Issue の残り 1.5 秒で止まり、片付けは動く
  const s = setup();
  writeFileSync(join(s.work, "hang.mjs"), "setInterval(() => {}, 1000);");
  const { record } = await s.run({ deploy: ["node hang.mjs"] }, 1_500);
  assert.equal(record.outcome, "budget_exceeded");
  assert.equal(record.steps.find((step) => step.phase === "deploy")?.timedOut, true);
  assert.equal(record.cleanup.status, "done");
});

test("別名は、ほかの段に渡す環境からどこでも除く", () => {
  const env = { OKLOOM_STAGING_FAKE_TOKEN: TOKEN, OKLOOM_RUN_ID: "x", PATH: "p" };
  assert.deepEqual(withoutStagingAliases(env), { OKLOOM_RUN_ID: "x", PATH: "p" });
  const sealed = withoutCloudCredentials(env, { forClaude: true });
  assert.equal(sealed.OKLOOM_STAGING_FAKE_TOKEN, undefined);
  assert.equal(sealed.OKLOOM_RUN_ID, "x");
  // 段の環境は封じたうえで、写した名前と一時環境の名前・証拠の置き場所だけを足す
  const stage = stagingEnv(
    { FAKE_CLOUD_TOKEN: TOKEN },
    { ...env, AWS_SECRET_ACCESS_KEY: "s" },
    "n",
    "e",
  );
  assert.equal(stage.FAKE_CLOUD_TOKEN, TOKEN);
  assert.equal(stage.OKLOOM_STAGING_FAKE_TOKEN, undefined);
  assert.equal(stage.AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(stage.OKLOOM_STAGING_NAME, "n");
  assert.equal(stage.OKLOOM_STAGING_EVIDENCE, "e");
});

test("一時環境の名前は英小文字と数字とハイフンだけ", () => {
  assert.equal(stagingName("20261218T101500Z-Issue_12-1"), "okloom-20261218t101500z-issue-12-1");
  assert.ok(stagingName("x".repeat(100)).length <= 40);
});

test("production.deny だけを当てる判定は、組み込みの規則（デプロイ）には当てない", () => {
  assert.deepEqual(deniedCommandsIn("sam deploy --config-env staging", []), []);
  assert.equal(
    deniedCommandsIn("sam deploy --config-env prod", ["sam deploy --config-env prod"]).length,
    1,
  );
});

test("設定の staging を読む：別名の頭・必須の項目・予約した名前", () => {
  const base = {
    version: 1,
    check: { commands: ["true"] },
    e2e: { commands: ["true"], evidence: ["out/"] },
    issueLabels: ["okloom"],
  };
  const good = {
    credentials: { AWS_ACCESS_KEY_ID: "OKLOOM_STAGING_AWS_ACCESS_KEY_ID" },
    identity: { command: "aws sts get-caller-identity", expect: [" 123 "] },
    deploy: ["sam deploy"],
    verify: ["node verify.mjs"],
    cleanup: ["sam delete"],
  };
  const ok = validateConfig({ ...base, staging: good });
  assert.ok(ok.ok);
  assert.deepEqual(ok.config.staging?.identity.expect, ["123"]);
  assert.equal(ok.config.staging?.timeoutMinutes, 30);
  assert.equal(ok.config.staging?.cleanupTimeoutMinutes, 30);
  const none = validateConfig(base);
  assert.ok(none.ok);
  assert.equal(none.config.staging, null);

  const problems = (staging: unknown): readonly string[] => {
    const result = validateConfig({ ...base, staging });
    assert.equal(result.ok, false);
    return result.ok ? [] : result.problems;
  };
  assert.match(
    problems({ ...good, credentials: { AWS_ACCESS_KEY_ID: "STAGING_KEY" } }).join("\n"),
    /OKLOOM_STAGING_ で始まる名前にしてください/,
  );
  assert.match(
    problems({ ...good, credentials: { A: "OKLOOM_STAGING_NAME" } }).join("\n"),
    /Okloom が段に渡す名前なので、別名に使えません/,
  );
  const { cleanup: _, identity: __, ...withoutCleanup } = good;
  const missing = problems(withoutCleanup).join("\n");
  assert.match(missing, /staging\.cleanup: 必須です/);
  assert.match(missing, /staging\.identity: 身元を確かめるコマンド/);
});

test("片付けのやり直し：production.deny・別名・身元を確かめてから片付け、伏せてログに書く（#311）", async () => {
  const retry = (
    s: ReturnType<typeof setup>,
    k: number,
    env: NodeJS.ProcessEnv = {},
    deny = ["node danger.mjs"],
  ) =>
    retryStagingCleanup({
      settings,
      deny,
      workDir: s.work,
      outDir: join(s.out, `cleanup-retry-${k}`),
      dir: `cleanup-retry-${k}`,
      runnerEnv: {
        ...process.env,
        OKLOOM_STAGING_FAKE_TOKEN: TOKEN,
        FAKE_CLOUD_DIR: s.cloud,
        ...env,
      },
      name: "okloom-test-1",
      now: () => Date.parse("2026-12-18T00:00:00Z"),
    });
  const s = setup();
  mkdirSync(join(s.cloud, "okloom-test-1"));

  const denied = await retry(s, 1, {}, ["node cleanup.mjs"]);
  assert.equal(denied.status, "skipped");
  assert.match(denied.reason ?? "", /production\.deny/);
  const missing = await retry(s, 2, { OKLOOM_STAGING_FAKE_TOKEN: "" });
  assert.equal(missing.status, "skipped");
  assert.match(missing.reason ?? "", /OKLOOM_STAGING_FAKE_TOKEN/);
  const mismatched = await retry(s, 3, { OKLOOM_STAGING_FAKE_TOKEN: "production-token-999" });
  assert.equal(mismatched.status, "skipped");
  assert.match(mismatched.reason ?? "", /staging\.identity\.expect/);
  const failed = await retry(s, 4, { FAKE_CLEANUP_FAIL: "1" });
  assert.deepEqual([failed.status, failed.failedCommands], ["failed", ["node cleanup.mjs"]]);
  assert.equal(existsSync(join(s.cloud, "okloom-test-1")), true);

  const done = await retry(s, 5);
  assert.deepEqual(done, {
    at: "2026-12-18T00:00:00.000Z",
    status: "done",
    failedCommands: [],
    reason: null,
    dir: "cleanup-retry-5",
  });
  assert.equal(existsSync(join(s.cloud, "okloom-test-1")), false);
});

/** UTF-8 の行と、cp932（Windows の日本語の ANSI コードページ）で書いた行を出すスクリプト */
const ENCODING_SCRIPT = `const stream = process.argv[2] === "err" ? process.stderr : process.stdout;
stream.write("ユーティーエフ\\n");
stream.write(Buffer.from([0x83, 0x58, 0x83, 0x5e, 0x83, 0x62, 0x83, 0x4e, 0x0a]));
if (process.argv[3] !== undefined) process.stdout.write(process.argv[3] + "\\n");`;
/** cp932 で書いた「スタック」の行 */
const CP932_LINE = Buffer.from([0x83, 0x58, 0x83, 0x5e, 0x83, 0x62, 0x83, 0x4e]);
const encodingSettings: Partial<StagingSettings> = {
  identity: { command: "node enc.mjs err staging-account", expect: ["staging-account"] },
  deploy: ["node enc.mjs out"],
  verify: ["node enc.mjs out"],
  cleanup: ["node enc.mjs err"],
};
const STAGE_LOGS = ["identity.log", "deploy-1.log", "verify-1.log", "cleanup-1.log"];

/** 段（と片付けのやり直し）を、出力の文字コードを決めて動かし、ログを返す */
async function runWithEncoding(outputEncoding?: string | null) {
  const s = setup();
  writeFileSync(join(s.work, "enc.mjs"), ENCODING_SCRIPT);
  const runnerEnv = { ...process.env, OKLOOM_STAGING_FAKE_TOKEN: TOKEN, FAKE_CLOUD_DIR: s.cloud };
  const common = {
    settings: { ...settings, ...encodingSettings },
    deny: [],
    workDir: s.work,
    runnerEnv,
    name: "okloom-test-1",
    ...(outputEncoding === undefined ? {} : { outputEncoding }),
  };
  const staged = await runStaging({
    ...common,
    outDir: s.out,
    dir: "staging-1",
    headCommit: "abc",
    remainingMs: () => 600_000,
  });
  const retryDir = join(s.out, "cleanup-retry-1");
  const retried = await retryStagingCleanup({
    ...common,
    outDir: retryDir,
    dir: "cleanup-retry-1",
  });
  const read = (dir: string, logs: string[]) =>
    logs.map((log) => readFileSync(join(dir, log), "utf8"));
  return {
    staged,
    retried,
    logs: [...read(s.out, STAGE_LOGS), ...read(retryDir, ["identity.log", "cleanup-1.log"])],
  };
}

test("段のコマンドの出力は、UTF-8 として読めない行だけを指定の文字コードで読み直し、UTF-8 の行はそのまま残す（#315）", async () => {
  // Windows の Python は、パイプへの出力を cp932 で書く。どの OS でも、文字コードを決めて渡せば同じに読める
  const { staged, retried, logs } = await runWithEncoding("shift_jis");
  assert.equal(staged.record.outcome, "passed", JSON.stringify(staged.record, null, 2));
  assert.equal(retried.status, "done");
  assert.equal(logs.length, 6);
  for (const log of logs) {
    assert.match(log, /ユーティーエフ\r?\n/);
    assert.match(log, /スタック\r?\n/);
    assert.equal(log.includes("\uFFFD"), false, log);
  }
});

test("読み直す文字コードを渡さなければ、この OS の文字コードを使う（UTF-8 のロケールの Linux・macOS は読み直さない）（#315）", async () => {
  const fallback = systemFallbackEncoding();
  const { staged, logs } = await runWithEncoding();
  assert.equal(staged.record.outcome, "passed", JSON.stringify(staged.record, null, 2));
  // UTF-8 として読める行は、どの OS でもそのまま。読めない行は、この OS の文字コードで読む（null なら
  // UTF-8 として読み、読めないところは置き換え文字になる。これまでと同じ）
  const expected = new TextDecoder(fallback ?? "utf-8").decode(CP932_LINE);
  for (const log of logs) {
    assert.match(log, /ユーティーエフ\r?\n/);
    assert.equal(log.includes(`${expected}\n`), true, `${fallback}: ${log}`);
  }
});

test("読み直さない（null）なら、UTF-8 の行はそのまま、読めない行は置き換え文字になる（#315）", async () => {
  const { logs } = await runWithEncoding(null);
  for (const log of logs) {
    assert.match(log, /ユーティーエフ\r?\n/);
    assert.equal(log.includes("スタック"), false, log);
    assert.equal(log.includes("\uFFFD"), true, log);
  }
});

test("デプロイのログを書けなければ、段を止めて片付けを動かす。片付けは、ログを書けなくても最後まで動かす（#461）", async () => {
  const s = setup();
  writeFileSync(
    join(s.work, "said-cleanup.mjs"),
    `console.log("no-space");\n${SCRIPTS["cleanup.mjs"]}`,
  );
  writeFileSync(
    join(s.work, "said-deploy.mjs"),
    `${SCRIPTS["deploy.mjs"]}\nconsole.log("no-space");\nsetInterval(() => {}, 1000);`,
  );
  const restore = failLogWrites("no-space");
  try {
    const { record, error } = await s.run({
      deploy: ["node said-deploy.mjs"],
      cleanup: ["node said-cleanup.mjs"],
    });
    assert.match(error?.message ?? "", /deploy-1\.log.*ENOSPC/);
    assert.equal(record.outcome, "deploy_failed");
    assert.equal(record.cleanup.status, "done");
    assert.deepEqual(
      record.steps.filter((step) => step.phase === "cleanup").map((step) => step.logIncomplete),
      [true],
    );
    assert.equal(existsSync(join(s.cloud, "okloom-test-1")), false);
    // 段の記録を書けなくても、片付けの結果を返す
    const restoreRecords = failRecordWrites(/"identity"/);
    try {
      const unsaved = await s.run({});
      assert.equal(unsaved.record.cleanup.status, "done");
      assert.match(unsaved.error?.message ?? "", /ENOSPC/);
    } finally {
      restoreRecords();
    }
  } finally {
    restore();
  }
});

test("ログの置き場所がリンクに替わっていたら、リンクの先に書かずに止め、片付けはログなしで最後まで動かす（#461）", async () => {
  const s = setup();
  const outside = join(s.dir, "outside");
  mkdirSync(outside);
  /** デプロイの後、起動の確かめの前に替える */
  const swapped = (): number => {
    if (existsSync(join(s.cloud, "okloom-test-1")) && !isLink(s.out)) {
      renameSync(s.out, `${s.out}-moved`);
      symlinkSync(outside, s.out, "junction");
    }
    return 600_000;
  };
  const { record, error } = await s.run(
    { cleanup: ["node missing.mjs", "node cleanup.mjs"] },
    swapped,
  );
  // 投げると、残った資源のことが実行記録に残らず、okloom clean --staging の対象にならない
  assert.ok(error instanceof UnsafePathError, String(error));
  assert.equal(record.outcome, "verify_failed");
  assert.deepEqual(record.cleanup, { status: "failed", failedCommands: ["node missing.mjs"] });
  assert.equal(existsSync(join(s.cloud, "okloom-test-1")), false);
  assert.deepEqual(readdirSync(outside), []);
});

test("最初のデプロイの直前に 1 回だけ、名前とコミットを pending で渡す。残せなければデプロイしない（#468）", async () => {
  const s = setup();
  const told: StagingRecord[] = [];
  const deployed = join(s.cloud, "deploy-env.json");
  const { record } = await s.run(
    { deploy: ["node deploy.mjs", "node deploy.mjs"] },
    600_000,
    (r) => {
      assert.equal(existsSync(deployed), false);
      told.push(r);
    },
  );
  assert.equal(record.outcome, "passed");
  assert.deepEqual(
    told.map((r) => [r.name, r.headCommit, r.outcome, r.cleanup.status]),
    [["okloom-test-1", "abc", "interrupted", "pending"]],
  );

  const failing = setup();
  const result = await failing.run({}, 600_000, () => {
    throw Object.assign(new Error("full"), { code: "ENOSPC" });
  });
  assert.equal(existsSync(join(failing.cloud, "deploy-env.json")), false);
  assert.equal(result.record.cleanup.status, "not_needed");
  assert.equal(result.error?.name, "LogWriteError");
  // 身元が合わないなど、デプロイに進まなければ呼ばない
  await setup({ OKLOOM_STAGING_FAKE_TOKEN: "" }).run({}, 600_000, () => assert.fail("呼んだ"));
});

test("残った一時環境：終わった実行か、止まったと確かめられて何も残っていない実行だけを片付ける（#468）", () => {
  const run = (status: string, cleanup: string): RunRecord =>
    ({ status, worktree: "w", staging: { cleanup: { status: cleanup } } }) as unknown as RunRecord;
  const look = (
    state: "alive" | "stopped" | "unknown",
    pids: number[] = [],
    warning = "",
    commands: string | null = null,
  ) => ({
    process: () => ({ state, reason: state }),
    inWorktree: () => ({
      found: pids.map((pid) => ({ pid, command: "deploy", foundBy: "cwd" as const })),
      warning: warning === "" ? null : warning,
    }),
    commands: () => commands,
  });
  const kind = (r: RunRecord, l = look("alive")) => leftStagingOf(r, "dir", l).kind;
  assert.equal(kind(run("needs_human", "failed")), "left");
  assert.equal(kind(run("failed", "pending")), "left");
  assert.equal(kind(run("needs_human", "done"), look("stopped")), "none");
  assert.equal(kind(run("running", "pending"), look("alive")), "none");
  assert.equal(kind(run("running", "pending"), look("stopped")), "left");
  assert.equal(kind(run("running", "failed"), look("stopped")), "left");
  assert.equal(kind(run("running", "pending"), look("unknown")), "unsure");
  assert.equal(kind(run("running", "pending"), look("stopped", [], "読めない")), "unsure");
  assert.equal(kind(run("running", "pending"), look("stopped", [], "", "まだ")), "unsure");
  const busy = leftStagingOf(run("running", "pending"), "dir", look("stopped", [41, 42]));
  assert.ok(busy.kind === "unsure" && /PID 41、42/.test(busy.reason), JSON.stringify(busy));
});

/** デプロイの途中の run.json にあたるもの */
const deploying = (worktree: string): RunRecord =>
  ({
    status: "running",
    worktree,
    staging: { cleanup: { status: "pending" } },
  }) as unknown as RunRecord;

test("デプロイの途中で Okloom だけが止まったとき：Windows ではデプロイも一緒に終わって片付けられ、ほかの OS では残っている間は片付けない（#468）", async () => {
  const dir = realpathSync.native(mkdtempSync(join(root, "killed-")));
  const runDir = join(dir, "run");
  const worktree = join(dir, "tree");
  mkdirSync(runDir);
  mkdirSync(worktree);
  const pidFile = join(dir, "deploy.pid");
  const marker = `okloom-deploy-${basename(dir)}.mjs`;
  writeFileSync(
    join(worktree, marker),
    `import { renameSync, writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(`${pidFile}.tmp`)}, String(process.pid));
renameSync(${JSON.stringify(`${pidFile}.tmp`)}, ${JSON.stringify(pidFile)});
setInterval(() => {}, 1000);
`,
  );
  const url = (name: string): string => JSON.stringify(new URL(name, import.meta.url).href);
  const okloom = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { executeCommand } from ${url("./gate.ts")};
import { tieCommands } from ${url("./leftover-processes.ts")};
import { writeProcessIdentity } from ${url("./liveness.ts")};
const [runDir, worktree, script] = process.argv.slice(1);
const tie = process.platform === "win32" ? tieCommands((mark) => writeProcessIdentity(runDir, mark)) : undefined;
if (tie === undefined) writeProcessIdentity(runDir);
await executeCommand("node " + script, worktree, process.env, 600_000, runDir + "/deploy.log", null, { tie });`,
      runDir,
      worktree,
      marker,
    ],
    { stdio: ["ignore", "inherit", "inherit"] },
  );
  const exited = new Promise((resolve) => okloom.on("exit", resolve));
  const log = processLog(import.meta.url);
  const okloomPid = okloom.pid;
  assert.ok(okloomPid !== undefined);
  const expected = { marker };
  let deploy: number | null = null;
  try {
    await waitUntil("デプロイの開始", () => existsSync(pidFile) || okloom.exitCode !== null);
    deploy = readPidFile(pidFile);
    assert.ok(deploy !== null, `終了コード ${okloom.exitCode}`);
    assert.equal(leftStagingOf(deploying(worktree), runDir).kind, "none", "Okloom が動いている");

    const { started } = processInfo(okloomPid) ?? {};
    assert.ok(started !== undefined);
    killForTest(okloomPid, "Okloom だけを止める", log, { started });
    await exited;
    const target = { pid: deploy, expected, label: "デプロイ" };
    if (process.platform !== "win32") {
      const left = leftStagingOf(deploying(worktree), runDir);
      assert.ok(left.kind === "unsure" && left.reason.includes(String(deploy)), left.kind);
      assert.ok(remaining(target) !== null);
      killForTest(deploy, "残ったデプロイを止める", log, expected);
    }
    await waitStopped("デプロイ", [target]);
    // 見張り役は、デプロイが終わった後に終わる
    await waitUntil(
      "片付けられる状態",
      () => leftStagingOf(deploying(worktree), runDir).kind === "left",
    );
  } finally {
    okloom.kill("SIGKILL");
    if (deploy !== null) killForTest(deploy, "後片付け", log, expected);
  }
});

test("片付けの前の確かめ：名前・コミットの形・ベースの履歴のどれかが実行の記録と合わなければ、理由を示す（#468）", () => {
  const repo = mkdtempSync(join(root, "mismatch-"));
  const git = (...args: string[]): string => {
    const result = spawnSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
      { cwd: repo, encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git("init", "--quiet", "-b", "main");
  git("commit", "--quiet", "--allow-empty", "-m", "base");
  const base = git("rev-parse", "HEAD");
  git("commit", "--quiet", "--allow-empty", "-m", "next");
  git("checkout", "--quiet", "--orphan", "other");
  git("commit", "--quiet", "--allow-empty", "-m", "other");
  const other = git("rev-parse", "HEAD");

  const runId = "20261227T000000Z-abcdef";
  git("update-ref", "refs/remotes/origin/main", "main");
  git("update-ref", "refs/remotes/origin/okloom/issue-1-x", "other");
  const check = (change: {
    local?: boolean;
    branch?: string;
    id?: string;
    name?: string;
    dir?: string;
    base?: string;
    head?: string;
  }) =>
    recordMismatch(repo, join(repo, "runs", runId), {
      runId: change.id ?? runId,
      issue: { url: change.local === true ? "file:///inbox/1.md" : "https://example.invalid/1" },
      base: { branch: change.branch ?? "main", commit: change.base ?? base },
      staging: {
        dir: change.dir ?? "staging-2",
        name: change.name ?? stagingName(`${runId}-2`),
        headCommit: change.head ?? other,
      },
    } as unknown as RunRecord);
  assert.equal(check({}), null);
  assert.match(check({ name: stagingName(`${runId}-1`) }) ?? "", /名前/);
  assert.match(check({ name: "production" }) ?? "", /名前/);
  assert.match(check({ dir: "../staging-2" }) ?? "", /名前/);
  assert.match(check({ id: "20261227T000000Z-000000" }) ?? "", /名前/);
  assert.match(check({ head: "main" }) ?? "", /ID の形/);
  assert.match(check({ base: "--help" }) ?? "", /ID の形/);
  assert.match(check({ base: other }) ?? "", /履歴にない/);
  // origin から始めた実行は origin のブランチだけを、お試しモードは手元のブランチだけを見る
  assert.equal(check({ local: true }), null);
  assert.match(
    check({ branch: "other", base: other }) ?? "",
    /確かめられない.*git fetch origin \+refs\/heads\/other:refs\/remotes\/origin\/other /,
  );
  assert.equal(check({ local: true, branch: "other", base: other }), null);
  assert.match(check({ base: "0".repeat(40) }) ?? "", /確かめられない/);
  assert.match(check({ branch: "okloom/issue-1-x", base: other }) ?? "", /Okloom の作ったブランチ/);
});
