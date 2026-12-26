/**
 * ステージングへのデプロイの段（docs/decisions.md「#311」）の E2E。`okloom run` が、検証ゲートと評価役に合格した
 * 変更を、偽のデプロイのコマンドで手元のディレクトリ（「クラウド」に見立てる）にデプロイして起動を確かめ、片付けて
 * から PR にすることを確かめる。本物のクラウドには触れない。
 *
 * ステージングの認証情報（偽のトークン）は、ランナーの環境に別名 OKLOOM_STAGING_FAKE_TOKEN で置く。段のコマンドは
 * 写した名前 FAKE_CLOUD_TOKEN で受け取る。作業役・評価役（偽の claude と、その中で動かすコマンド）・検証ゲートの
 * コマンドは、環境を記録するスクリプトで、別名も写した名前も渡っていないことを確かめる。ランナーにある本物らしい
 * クラウドの認証情報（AWS_ACCESS_KEY_ID）は、段にも渡らないことを確かめる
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
import { LABEL_NEEDS_HUMAN, LABEL_NEEDS_REVIEW } from "./forge.ts";
import { readRunRecords, runsDirOf } from "./records.ts";
import { type CliRun, cliEntry, fakeLogs, runCli } from "./testing/cli-run.ts";
import type { FakeCall, FakeRun } from "./testing/fake-claude.ts";
import type { FakeGhState } from "./testing/fake-gh.ts";

const baseEnv = (() => {
  const { NODE_TEST_CONTEXT: _, ...rest } = process.env;
  return rest;
})();
const fakeClaude = fileURLToPath(new URL("./testing/fake-claude.ts", import.meta.url));
const fakeGh = fileURLToPath(new URL("./testing/fake-gh.ts", import.meta.url));
// 子プロセスの cwd は実体のパスで返るので、実体のパスにしておく（macOS の /var → /private/var、Windows の短い名前）
const workDir = realpathSync.native(mkdtempSync(join(tmpdir(), "okloom-staging-e2e-")));
after(() => rmSync(workDir, { recursive: true, force: true }));

const TOKEN = "staging-token-e2e-0123456789";
const PROD_KEY = "AKIAPRODUCTIONE2E001";

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function identity(repo: string): void {
  git(["config", "user.name", "okloom-test"], repo);
  git(["config", "user.email", "okloom-test@example.invalid"], repo);
  git(["config", "commit.gpgsign", "false"], repo);
}

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

/** 渡された環境を記録する。どの段で動いたかを引数で受け取る */
const DUMP_ENV = `import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const dir = process.env.FAKE_ENV_DIR;
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, process.argv[2] + "-" + process.pid + ".json"), JSON.stringify({
  label: process.argv[2],
  alias: process.env.OKLOOM_STAGING_FAKE_TOKEN ?? null,
  token: process.env.FAKE_CLOUD_TOKEN ?? null,
  aws: process.env.AWS_ACCESS_KEY_ID ?? null,
}));
`;
const CHECK = `import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
execFileSync(process.execPath, ["dumpenv.mjs", "gate"], { stdio: "inherit" });
if (readFileSync("src/value.txt", "utf8").trim() === "") process.exit(1);
`;
const E2E = `import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
mkdirSync("evidence", { recursive: true });
writeFileSync("evidence/value.json", JSON.stringify(readFileSync("src/value.txt", "utf8").trim()));
`;
// 身元：渡されたトークンがステージングのものなら staging-account を出す
const IDENTITY = `process.stdout.write(process.env.FAKE_CLOUD_TOKEN === ${JSON.stringify(TOKEN)} ? "staging-account\\n" : "other-account\\n");`;
// デプロイ：環境を記録し、値をクラウドの一時環境に置く
const DEPLOY = `import { copyFileSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
execFileSync(process.execPath, ["dumpenv.mjs", "deploy"], { stdio: "inherit" });
const app = join(process.env.FAKE_CLOUD_DIR, process.env.OKLOOM_STAGING_NAME);
mkdirSync(app, { recursive: true });
copyFileSync("src/value.txt", join(app, "value.txt"));
console.log("deployed with " + process.env.FAKE_CLOUD_TOKEN);
`;
// 確かめ：一時環境の値が good なら 200、違えば 503。HAR を証拠に書く
const VERIFY = `import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const value = readFileSync(join(process.env.FAKE_CLOUD_DIR, process.env.OKLOOM_STAGING_NAME, "value.txt"), "utf8").trim();
const status = value === "good" ? 200 : 503;
writeFileSync(join(process.env.OKLOOM_STAGING_EVIDENCE, "health.har"), JSON.stringify({ log: { entries: [
  { request: { method: "GET", url: "https://staging.invalid/health" }, response: { status } },
] } }));
if (status !== 200) { console.error("health check returned " + status + " (value: " + value + ", key: " + process.env.OPENAI_API_KEY + ")"); process.exit(1); }
`;
// 片付け：一時環境を消す。FAKE_CLEANUP_FAIL が 1 なら落ちる
const CLEANUP = `import { rmSync } from "node:fs";
import { join } from "node:path";
if (process.env.FAKE_CLEANUP_FAIL === "1") { console.error("cleanup failed"); process.exit(3); }
rmSync(join(process.env.FAKE_CLOUD_DIR, process.env.OKLOOM_STAGING_NAME), { recursive: true, force: true });
`;

const staging = {
  credentials: { FAKE_CLOUD_TOKEN: "OKLOOM_STAGING_FAKE_TOKEN" },
  identity: { command: "node staging/identity.mjs", expect: ["staging-account"] },
  deploy: ["node staging/deploy.mjs"],
  verify: ["node staging/verify.mjs"],
  cleanup: ["node staging/cleanup.mjs"],
};
const base = {
  version: 1,
  check: { commands: ["node check.mjs"] },
  e2e: { commands: ["node e2e.mjs"], evidence: ["evidence/"] },
  protectedPaths: ["check.mjs", "e2e.mjs", "dumpenv.mjs", "staging/"],
  approval: { maxChangedFiles: 5, maxChangedLines: 100 },
};
const configs = {
  // ステージングの段がある
  staged: { ...base, issueLabels: ["okloom", "example:staged"], maxFailures: 2, staging },
  // 費用の上限が評価役の後に尽きる
  budget: {
    ...base,
    issueLabels: ["okloom", "example:budget"],
    maxFailures: 1,
    staging,
    budget: { maxCostUsd: 0.7 },
  },
  // E2E のコマンドに本番に触れるコマンドがある（ステージングの段があってもゲートが止める）
  prod: {
    ...base,
    e2e: { ...base.e2e, commands: ["node e2e.mjs", "wrangler deploy"] },
    issueLabels: ["okloom", "example:prod"],
    maxFailures: 1,
    staging,
  },
};

const seed = join(workDir, "seed");
const remote = join(workDir, "remote.git");
const user = join(workDir, "user");
mkdirSync(seed, { recursive: true });
git(["init", "--quiet", "--initial-branch=main"], seed);
identity(seed);
write(seed, { "README.md": "# repo\n" });
for (const [project, projectConfig] of Object.entries(configs)) {
  write(seed, {
    [`${project}/.okloom/config.json`]: `${JSON.stringify(projectConfig, null, 2)}\n`,
    [`${project}/.gitignore`]: "evidence/\n",
    [`${project}/src/value.txt`]: "old\n",
    [`${project}/check.mjs`]: CHECK,
    [`${project}/e2e.mjs`]: E2E,
    [`${project}/dumpenv.mjs`]: DUMP_ENV,
    [`${project}/staging/identity.mjs`]: IDENTITY,
    [`${project}/staging/deploy.mjs`]: DEPLOY,
    [`${project}/staging/verify.mjs`]: VERIFY,
    [`${project}/staging/cleanup.mjs`]: CLEANUP,
  });
}
git(["add", "-A"], seed);
git(["commit", "--quiet", "-m", "init"], seed);
git(["clone", "--quiet", "--bare", seed, remote], workDir);
git(["clone", "--quiet", remote, user], workDir);
identity(user);
const home = join(workDir, "home");

const ISSUE_BODY = `### ゴール

値を good にする

### 理由

いまの値は古い

### 完了条件

- src/value.txt が good になっている

### 参考

_No response_`;

/** 作業役の 1 回分：値を書き換えてコミットし、作業役の環境を記録する */
function worker(value: string, promptIncludes: string[] = []): FakeRun {
  return {
    expect: { agent: "okloom:worker", promptIncludes },
    writeFiles: { "src/value.txt": `${value}\n` },
    commands: [
      ["node", "dumpenv.mjs", "worker"],
      ["git", "add", "-A"],
      ["git", "commit", "--quiet", "-m", `値を ${value} にする`],
    ],
    result: `値を ${value} にしました`,
    costUsd: 0.5,
  };
}

/** 評価役の 1 回分：評価役の環境を記録し、完了条件をすべて pass にする */
function evaluator(commands: string[][] = []): FakeRun {
  return {
    expect: { agent: "okloom:evaluator" },
    commands: [["node", "dumpenv.mjs", "evaluator"], ...commands],
    structuredOutput: {
      criteria: [{ index: 1, result: "pass", reason: "満たしている", evidence: ["src/value.txt"] }],
      concerns: [],
      summary: "満たしている",
    },
    result: "判定しました",
    costUsd: 0.25,
  };
}

type EnvDump = { label: string; alias: string | null; token: string | null; aws: string | null };

function scenario(
  name: string,
  project: keyof typeof configs,
  runs: FakeRun[],
  extraEnv: Record<string, string> = {},
) {
  const dir = join(workDir, name);
  const cloud = join(dir, "cloud");
  const envDir = join(dir, "env");
  mkdirSync(cloud, { recursive: true });
  const ghState = join(dir, "gh-state.json");
  const script = join(dir, "claude-script.json");
  const initial: FakeGhState = {
    labels: [{ name: "okloom" }, { name: `example:${project}` }],
    issues: [
      {
        number: 1,
        title: `値を good にする（${name}）`,
        body: ISSUE_BODY,
        labels: ["okloom", `example:${project}`],
      },
    ],
  };
  writeFileSync(ghState, JSON.stringify(initial));
  writeFileSync(script, JSON.stringify({ runs }));
  const state = (): FakeGhState => JSON.parse(readFileSync(ghState, "utf8"));
  const cliWith = (env: Record<string, string>, ...args: string[]): CliRun =>
    runCli(args, {
      cwd: join(user, project),
      logs: fakeLogs({ ghState, script }),
      env: {
        ...baseEnv,
        OKLOOM_HOME: home,
        OKLOOM_GH: fakeGh,
        OKLOOM_FAKE_GH_STATE: ghState,
        OKLOOM_CLAUDE: fakeClaude,
        OKLOOM_FAKE_CLAUDE_SCRIPT: script,
        OKLOOM_STAGING_FAKE_TOKEN: TOKEN,
        AWS_ACCESS_KEY_ID: PROD_KEY,
        FAKE_CLOUD_DIR: cloud,
        FAKE_ENV_DIR: envDir,
        ...extraEnv,
        ...env,
      },
    });
  const cli = (...args: string[]): CliRun => cliWith({}, ...args);
  const record = () => {
    const found = readRunRecords(runsDirOf(user)).runs.filter((r) =>
      r.run.issue.title.includes(`（${name}）`),
    );
    assert.equal(found.length, 1, `実行記録が 1 つではありません: ${found.length}`);
    return found[0] as NonNullable<(typeof found)[number]>;
  };
  const envs = (): EnvDump[] =>
    existsSync(envDir)
      ? readdirSync(envDir)
          .sort()
          .map((file) => JSON.parse(readFileSync(join(envDir, file), "utf8")) as EnvDump)
      : [];
  const claudeCalls = (): FakeCall[] =>
    existsSync(`${script}.calls.jsonl`)
      ? readFileSync(`${script}.calls.jsonl`, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as FakeCall)
      : [];
  return {
    state,
    cloud,
    envs,
    claudeCalls,
    run: () => cli("run", "--no-merge"),
    cli,
    cliWith,
    record,
  };
}

/** 作業役・評価役・検証ゲートに、別名も写した名前もランナーの本物の認証情報も渡っていない */
function assertSealed(s: ReturnType<typeof scenario>, detail: string): void {
  const others = s.envs().filter((e) => e.label !== "deploy");
  assert.ok(
    others.some((e) => e.label === "worker"),
    detail,
  );
  assert.ok(
    others.some((e) => e.label === "gate"),
    detail,
  );
  for (const e of others) {
    assert.deepEqual(
      { ...e, label: "" },
      { label: "", alias: null, token: null, aws: null },
      e.label,
    );
  }
  for (const call of s.claudeCalls()) {
    assert.deepEqual(
      Object.keys(call.env).filter((key) => key.startsWith("OKLOOM_STAGING_")),
      [],
      detail,
    );
  }
}

test("ステージングでの確かめが落ちたら、片付けてから出力を作業役に返してやり直させ、確かめられたら片付けて PR にする。認証情報はデプロイの段にだけ渡る", () => {
  const s = scenario(
    "retry",
    "staged",
    [
      worker("works-locally"),
      evaluator(),
      // 別名で置いた LLM の鍵は段のコマンドにも渡り、出力では伏せる（#460）
      worker("good", [
        "ステージングへのデプロイ",
        "health check returned 503",
        "key: [REDACTED:OPENAI_API_KEY]",
      ]),
      evaluator(),
    ],
    { OKLOOM_TEST_OPENAI_API_KEY: "fake-test-0123456789", GEMINI_API_KEY: "fake-own-0123456789" },
  );
  const result = s.run();
  assert.equal(result.status, 0, result.detail);
  assert.match(result.stdout, /1 回目：ステージングにデプロイして起動を確かめます/, result.detail);
  assert.match(result.stderr, /^okloom: 環境変数 GEMINI_API_KEY は、/m, result.detail);
  assert.match(
    result.stdout,
    /2 回目：ステージングで起動を確かめました。片付け: done/,
    result.detail,
  );

  const { run, dir } = s.record();
  assert.equal(run.status, "pr_created", result.detail);
  assert.deepEqual(
    run.attempts.map((a) => [a.outcome, a.staging?.dir, a.staging?.outcome, a.staging?.cleanup]),
    [
      ["staging_failed", "staging-1", "verify_failed", "done"],
      ["passed", "staging-2", "passed", "done"],
    ],
    result.detail,
  );
  assert.equal(run.staging?.outcome, "passed");
  assert.equal(run.staging?.identity, "matched");
  assert.equal(run.staging?.cleanup.status, "done");
  assert.deepEqual(
    run.staging?.evidence.map((e) => [e.path, e.http]),
    [["health.har", { requests: 1, statuses: { "200": 1 } }]],
  );
  // 一時環境は、どちらの回も片付いている
  assert.deepEqual(readdirSync(s.cloud), [], result.detail);
  // デプロイの段にだけ、写した名前で認証情報が渡り、ランナーの本物の認証情報と別名は渡らない
  const deploy = { label: "deploy", alias: null, token: TOKEN, aws: null };
  assert.deepEqual(
    s.envs().filter((e) => e.label === "deploy"),
    [deploy, deploy],
    result.detail,
  );
  assertSealed(s, result.detail);
  // 出力のログでは認証情報を伏せる
  for (const attempt of ["staging-1", "staging-2"]) {
    const deployLog = readFileSync(join(dir, attempt, "deploy-1.log"), "utf8");
    assert.doesNotMatch(deployLog, new RegExp(TOKEN), attempt);
  }
  // PR の本文には結果と数だけ（URL は載せない）
  const pr = s.state().pullRequests?.[0];
  assert.ok(pr, result.detail);
  assert.match(pr.body, /## ステージング/);
  assert.match(pr.body, /デプロイして起動を確かめました/);
  assert.match(pr.body, /`health\.har`：リクエスト 1 件（200×1）/);
  assert.doesNotMatch(pr.body, /staging\.invalid|staging-account/);
  assert.doesNotMatch(pr.labels?.join(",") ?? "", new RegExp(LABEL_NEEDS_REVIEW));
});

test("片付けが落ちたら、PR は作って okloom:needs-review で人に回し、残った一時環境を PR の本文に書く。okloom clean --staging で片付けをやり直せる", () => {
  const s = scenario("cleanup", "staged", [worker("good"), evaluator()], {
    FAKE_CLEANUP_FAIL: "1",
  });
  const result = s.run();
  assert.equal(result.status, 0, result.detail);
  const { run } = s.record();
  assert.equal(run.staging?.cleanup.status, "failed");
  assert.ok(
    run.approval?.hits.some((hit) => hit.rule === "staging_cleanup_failed"),
    result.detail,
  );
  const pr = s.state().pullRequests?.[0];
  assert.ok(pr, result.detail);
  assert.ok(pr.labels?.includes(LABEL_NEEDS_REVIEW), result.detail);
  assert.match(pr.body, /一時環境 `okloom-[a-z0-9-]+` が残っているかもしれません/);
  assert.match(pr.body, /staging_cleanup_failed/);
  const name = run.staging?.name ?? "";
  assert.deepEqual(readdirSync(s.cloud), [name]);

  // --staging がなければ、片付けが残っていることを示すだけ
  const listed = s.cliWith({ FAKE_CLEANUP_FAIL: "0" }, "clean");
  assert.equal(listed.status, 0, listed.detail);
  assert.match(
    listed.stdout,
    new RegExp(`片付けが残っています: .*${name}.*okloom clean --staging`),
  );
  assert.deepEqual(readdirSync(s.cloud), [name]);
  assert.equal(s.record().run.staging?.cleanup.retries, undefined);

  // --dry-run なら、動かすコマンドを示すだけ
  const dry = s.cliWith({ FAKE_CLEANUP_FAIL: "0" }, "clean", "--staging", "--dry-run");
  assert.equal(dry.status, 0, dry.detail);
  assert.match(dry.stdout, /片付けをやり直すコマンド.*node staging\/cleanup\.mjs/);
  assert.equal(s.record().run.staging?.cleanup.retries, undefined);

  // 身元が合わなければ、片付けを動かさない
  const mismatched = s.cliWith(
    { FAKE_CLEANUP_FAIL: "0", OKLOOM_STAGING_FAKE_TOKEN: "production-token-e2e-999" },
    "clean",
    "--staging",
  );
  assert.equal(mismatched.status, 1, mismatched.detail);
  assert.match(mismatched.stderr, /片付けられません: .*staging\.identity\.expect/);
  assert.deepEqual(readdirSync(s.cloud), [name]);

  // 片付けのコマンドがまた落ちる
  const failed = s.cliWith({}, "clean", "--staging");
  assert.equal(failed.status, 1, failed.detail);
  assert.deepEqual(readdirSync(s.cloud), [name]);

  // デプロイの後に止まった実行（終わりを書けず、running のまま）にする。始めたプロセスの印は、実行が残したもの（#468）
  const recordFile = join(s.record().dir, "run.json");
  const stopped = JSON.parse(readFileSync(recordFile, "utf8"));
  Object.assign(stopped, { status: "running", finishedAt: null, durationMs: null });
  stopped.staging.outcome = "interrupted";
  stopped.staging.cleanup.status = "pending";
  writeFileSync(recordFile, JSON.stringify(stopped));
  const found = s.cliWith({}, "clean");
  assert.match(found.stdout, new RegExp(`片付けが残っています: .*${name}`), found.detail);

  // 片付ける。段を動かしたコミットの一時的な worktree で動かし、終わったら消す
  const done = s.cliWith({ FAKE_CLEANUP_FAIL: "0" }, "clean", "--staging");
  assert.equal(done.status, 0, done.detail);
  assert.match(done.stdout, new RegExp(`一時環境 ${name} を片付けました`));
  assert.deepEqual(readdirSync(s.cloud), []);
  const { run: after, dir } = s.record();
  assert.equal(after.staging?.cleanup.status, "done");
  assert.equal(after.attempts[0]?.staging?.cleanup, "done");
  assert.deepEqual(
    after.staging?.cleanup.retries?.map((r) => [r.status, r.dir, r.failedCommands]),
    [
      ["skipped", "cleanup-retry-1", []],
      ["failed", "cleanup-retry-2", ["node staging/cleanup.mjs"]],
      ["done", "cleanup-retry-3", []],
    ],
  );
  assert.equal(existsSync(`${run.worktree}-staging-cleanup`), false);
  assert.doesNotMatch(git(["worktree", "list"], user), /staging-cleanup/);
  for (const k of [1, 2, 3]) {
    for (const file of readdirSync(join(dir, "staging-1", `cleanup-retry-${k}`))) {
      if (file.endsWith(".log")) {
        assert.doesNotMatch(
          readFileSync(join(dir, "staging-1", `cleanup-retry-${k}`, file), "utf8"),
          new RegExp(TOKEN),
        );
      }
    }
  }
  // もう片付けるものはない
  const again = s.cliWith({ FAKE_CLEANUP_FAIL: "0" }, "clean", "--staging");
  assert.equal(again.status, 0, again.detail);
  assert.doesNotMatch(again.stdout, /片付けが残っています|一時環境/);
});

test("身元が合わない（本番か別の環境の認証情報）なら、デプロイせずに人に回す", () => {
  const s = scenario("identity", "staged", [worker("good"), evaluator()], {
    OKLOOM_STAGING_FAKE_TOKEN: "production-token-e2e-999",
  });
  const result = s.run();
  assert.equal(result.status, 1, result.detail);
  assert.equal(s.envs().filter((e) => e.label === "deploy").length, 0);
  const { run } = s.record();
  assert.equal(run.status, "needs_human");
  assert.equal(run.staging?.identity, "mismatched");
  assert.equal(run.attempts[0]?.outcome, "blocked");
  const issue = s.state().issues[0];
  assert.ok(issue?.labels.includes(LABEL_NEEDS_HUMAN), result.detail);
  assert.match(
    issue?.comments?.at(-1) ?? "",
    /staging\.identity\.expect のどれとも合いませんでした/,
  );
  assert.equal(s.state().pullRequests?.length ?? 0, 0);
});

test("ステージングの段があっても、検証ゲートは本番に触れるコマンドを止め、デプロイしない", () => {
  const s = scenario("prod", "prod", [worker("good")]);
  const result = s.run();
  assert.equal(result.status, 1, result.detail);
  const { run } = s.record();
  assert.equal(run.attempts[0]?.gate?.kind, "production_command", result.detail);
  assert.equal(run.staging ?? null, null);
  assert.equal(s.envs().filter((e) => e.label === "deploy").length, 0);
});

test("ステージングの前に、緊急停止の合図と費用の上限を確かめる", () => {
  const stopped = scenario("stop", "staged", [
    worker("good"),
    evaluator([
      [process.execPath, cliEntry, "stop", "--local", "--reason", "デプロイの前に止める"],
    ]),
  ]);
  try {
    const result = stopped.run();
    assert.equal(result.status, 3, result.detail);
    assert.match(
      result.stdout,
      /緊急停止の合図があったので、ステージングへのデプロイの前で止めます/,
    );
    const { run } = stopped.record();
    assert.equal(run.stop?.checkpoint, "staging");
    assert.equal(stopped.envs().filter((e) => e.label === "deploy").length, 0);
  } finally {
    const resume = stopped.cli("resume", "--local");
    assert.equal(resume.status, 0, resume.detail);
  }

  // 作業役 0.5 ドルと評価役 0.25 ドルで、上限の 0.7 ドルを超える
  const budget = scenario("budget", "budget", [worker("good"), evaluator()]);
  const result = budget.run();
  assert.equal(result.status, 1, result.detail);
  const { run } = budget.record();
  assert.equal(run.budget?.exceeded, "cost");
  assert.equal(run.staging ?? null, null);
  assert.equal(
    run.attempts.at(-1)?.feedback,
    "費用か時間の上限に達したので、ステージングにデプロイしませんでした。",
  );
});
