import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  allowsParallelIssues,
  baselineReportChanges,
  ConfigError,
  configPathInRepo,
  DEFAULT_SECRET_ALLOW,
  DEFAULT_SECRET_PATHS,
  e2eTestsJudged,
  expandBraces,
  investigationCommandProblem,
  investigationCredentialNames,
  isBaselineCommand,
  isE2eTestPath,
  isEvidencePath,
  isProtectedPath,
  isSecretSafeCommand,
  isTestPath,
  matchesGlobSegment,
  matchInvestigationFile,
  matchNoticedRecords,
  matchSecretPath,
  matchSecurityRecords,
  NOTICED_RECORDS_PATTERN,
  parseConfig,
  projectCommandEnv,
  readConfigAtRef,
  SECURITY_RECORDS_PATTERN,
  secretPathCandidates,
  validateConfig,
} from "./config.ts";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

const minimal = {
  version: 1,
  check: { commands: ["npm run check"] },
  e2e: { commands: ["npm run e2e"], evidence: ["test-results/"] },
  issueLabels: ["okloom"],
};

function problemsOf(value: unknown): string {
  const result = validateConfig(value);
  assert.equal(result.ok, false, "不正として扱われるはず");
  return result.ok ? "" : result.problems.join("\n");
}

test("最小の設定に既定値を埋める", () => {
  const result = validateConfig(minimal);
  assert.ok(result.ok);
  assert.deepEqual(result.config, {
    version: 1,
    setup: [],
    check: { commands: ["npm run check"] },
    e2e: { commands: ["npm run e2e"], evidence: ["test-results/"], tests: [], platforms: {} },
    tests: [],
    protectedPaths: [".okloom/", ".claude/"],
    issueLabels: ["okloom"],
    maxFailures: 3,
    approval: null,
    profile: "agile",
    maxParallelIssues: 3,
    commandTimeoutSeconds: 600,
    budget: { maxCostUsd: 5, maxMinutes: 60 },
    modes: {
      check: "enforce",
      e2e: "enforce",
      evaluator: "enforce",
      stopHook: "enforce",
      preToolUseHook: "enforce",
      testQuality: "observe",
      sandbox: "off",
    },
    effort: { worker: null, evaluator: null },
    secrets: { paths: DEFAULT_SECRET_PATHS, allow: DEFAULT_SECRET_ALLOW },
    incident: null,
    investigation: null,
    production: { deny: [] },
    packs: [],
    vulnerabilityAlerts: { enabled: false },
    perf: null,
    staging: null,
    poc: { adrDir: "docs/adr" },
    sandbox: { allow: [], deny: [], allowWrite: [], cacheEnv: [], outside: [] },
    testQuality: {
      timeoutMs: 600_000,
      maxCcnIncrease: 5,
      maxFunctionCcn: 15,
      complexityCommand: null,
      mutation: true,
      parameterize: true,
      minSameShapeTests: 3,
      links: true,
    },
    prune: { repeat: 3, maxCostUsd: 50, maxCandidates: 5, candidates: [] },
    dashboard: null,
  });
});

test("テストの品質の硬いルール（testQuality）を読む。書かなかった項目は既定値で、不正な値と知らない項目は示す（#347）", () => {
  const result = validateConfig({
    ...minimal,
    testQuality: {
      maxCcnIncrease: 3,
      complexityCommand: ["lizard"],
      mutation: false,
      parameterize: false,
      minSameShapeTests: 4,
      links: false,
    },
  });
  assert.ok(result.ok);
  assert.deepEqual(result.config.testQuality, {
    timeoutMs: 600_000,
    maxCcnIncrease: 3,
    maxFunctionCcn: 15,
    complexityCommand: ["lizard"],
    mutation: false,
    parameterize: false,
    minSameShapeTests: 4,
    links: false,
  });
  const broken = validateConfig({
    ...minimal,
    testQuality: {
      maxFunctionCcn: 0,
      complexityCommand: [],
      mutation: "yes",
      parameterize: 1,
      minSameShapeTests: 1,
      links: "no",
      extra: 1,
    },
  });
  assert.ok(!broken.ok);
  assert.ok(broken.problems.some((p) => p.startsWith("testQuality.maxFunctionCcn:")));
  assert.ok(broken.problems.some((p) => p.startsWith("testQuality.complexityCommand:")));
  assert.ok(broken.problems.some((p) => p.startsWith("testQuality.mutation:")));
  assert.ok(broken.problems.some((p) => p.startsWith("testQuality.parameterize:")));
  assert.ok(broken.problems.some((p) => p.startsWith("testQuality.minSameShapeTests:")));
  assert.ok(broken.problems.some((p) => p.startsWith("testQuality.links:")));
  assert.ok(broken.problems.some((p) => p.includes("testQuality.extra")));
});

test("検証の段と hook のモード（modes）を読む。書かなかったものは enforce", () => {
  const result = validateConfig({
    ...minimal,
    modes: { check: "observe", evaluator: "off", preToolUseHook: "observe" },
  });
  assert.ok(result.ok);
  assert.deepEqual(result.config.modes, {
    check: "observe",
    e2e: "enforce",
    evaluator: "off",
    stopHook: "enforce",
    preToolUseHook: "observe",
    testQuality: "observe",
    sandbox: "off",
  });
});

test("作業役のサンドボックス（sandbox）を読む。広すぎる接続先・知らない段・知らない項目は示す（#348）", () => {
  const result = validateConfig({
    ...minimal,
    modes: { sandbox: "enforce" },
    sandbox: {
      allow: ["registry.example.com", "*.cdn.example.com", "api.example.com:8443"],
      deny: ["bad.example.com"],
      allowWrite: ["~/.cache/tool", "build/"],
      cacheEnv: [],
      outside: ["e2e", "perf", "complexity", "mutation"],
    },
  });
  assert.ok(result.ok);
  assert.equal(result.config.modes.sandbox, "enforce");
  assert.deepEqual(result.config.sandbox, {
    allow: ["registry.example.com", "*.cdn.example.com", "api.example.com:8443"],
    deny: ["bad.example.com"],
    allowWrite: ["~/.cache/tool", "build/"],
    cacheEnv: [],
    outside: ["e2e", "perf", "complexity", "mutation"],
  });
  const broken = validateConfig({
    ...minimal,
    sandbox: { allow: ["*", "*.com", "https://x.example.com"], outside: ["worker"], extra: 1 },
  });
  assert.ok(!broken.ok);
  assert.ok(
    broken.problems.some((p) => p.startsWith("sandbox.allow[0]:")),
    broken.problems.join("\n"),
  );
  assert.ok(
    broken.problems.some((p) => p.startsWith("sandbox.allow[1]:")),
    broken.problems.join("\n"),
  );
  assert.ok(
    broken.problems.some((p) => p.startsWith("sandbox.allow[2]:")),
    broken.problems.join("\n"),
  );
  assert.ok(
    broken.problems.some((p) => p.startsWith("sandbox.outside[0]:")),
    broken.problems.join("\n"),
  );
  assert.ok(
    broken.problems.some((p) => p.includes("sandbox.extra")),
    broken.problems.join("\n"),
  );
});

test("sandbox.cacheEnv：道具の置き場所の環境変数の名前を読み、認証情報・hook・Okloom の内部・起動するものに関わる名前は示す（#407）", () => {
  const names = ["CARGO_HOME", "GOMODCACHE", "GRADLE_USER_HOME", "npm_config_cache"];
  const result = validateConfig({
    ...minimal,
    sandbox: { cacheEnv: [...names, "CARGO_HOME"] },
  });
  assert.ok(result.ok);
  assert.deepEqual(result.config.sandbox.cacheEnv, names);
  const refused = [
    "PATH",
    "HOME",
    "TMPDIR",
    "XDG_CONFIG_HOME",
    "OKLOOM_RUN_ID",
    "CLAUDE_CONFIG_DIR",
    "ANTHROPIC_API_KEY",
    "GIT_CONFIG_GLOBAL",
    "GH_TOKEN",
    "AWS_SHARED_CREDENTIALS_FILE",
    "NPM_CONFIG_USERCONFIG",
    "HTTPS_PROXY",
    "LD_PRELOAD",
    "NODE_OPTIONS",
    "npm_config__authToken",
    "MY_API_KEY",
    "A=B",
    "",
  ];
  const problems = problemsOf({ ...minimal, sandbox: { cacheEnv: refused } });
  for (const [index, name] of refused.entries()) {
    assert.ok(problems.includes(`sandbox.cacheEnv[${index}]`), `${name} が通りました\n${problems}`);
  }
});

test("効かない指示を削る比較（prune）を読む。回数は 3 以上の整数で、不正な値と知らない項目は示す（#350）", () => {
  const result = validateConfig({
    ...minimal,
    prune: { repeat: 4, maxCostUsd: 20, maxCandidates: 2, candidates: ["p-0123abcd"] },
  });
  assert.ok(result.ok);
  assert.deepEqual(result.config.prune, {
    repeat: 4,
    maxCostUsd: 20,
    maxCandidates: 2,
    candidates: ["p-0123abcd"],
  });
  const problems = problemsOf({
    ...minimal,
    prune: { repeat: 2, maxCostUsd: 0, maxCandidates: 1.5, candidates: "p-0123abcd", extra: 1 },
  });
  assert.match(problems, /prune\.repeat: 3 以上の整数/);
  assert.match(problems, /prune\.maxCostUsd/);
  assert.match(problems, /prune\.maxCandidates/);
  assert.match(problems, /prune\.candidates/);
  assert.match(problems, /prune\.extra/);
});

test("組織のダッシュボードの送り先（dashboard）を読む。認証情報の入った URL・コマンドを動かす URL・知らない項目は示す（#349）", () => {
  const url = "https://github.com/acme/okloom-records.git";
  const read = (dashboard: unknown) => {
    const result = validateConfig({ ...minimal, dashboard });
    assert.ok(result.ok, JSON.stringify(dashboard));
    return result.config.dashboard;
  };
  assert.deepEqual(read({ repository: url }), {
    repository: url,
    forge: null,
    confirmedPrivate: null,
    department: null,
  });
  const upper = "https://github.com/acme/okloom-department.git";
  assert.deepEqual(read({ repository: url, department: { repository: upper } })?.department, {
    repository: upper,
    forge: null,
    confirmedPrivate: null,
  });
  for (const [department, expected] of [
    ["x", /dashboard\.department: オブジェクト/],
    [{}, /dashboard\.department\.repository/],
    [{ repository: "https://token@git.example.test/a.git" }, /dashboard\.department\.repository/],
    [{ repository: upper, a: 1 }, /dashboard\.department\.a/],
    [{ repository: url }, /チームの送り先と別のリポジトリ/],
  ] as const) {
    assert.match(problemsOf({ ...minimal, dashboard: { repository: url, department } }), expected);
  }
  assert.deepEqual(read({ repository: url, forge: "gitlab", confirmedPrivate: url }), {
    repository: url,
    forge: "gitlab",
    confirmedPrivate: url,
    department: null,
  });
  for (const repository of [
    "git@git.example.test:team/records.git",
    "ssh://git@git.example.test:2222/team/records.git",
    "file:///srv/git/records.git",
  ]) {
    assert.equal(read({ repository })?.repository, repository);
  }
  for (const repository of [
    "https://user:token@git.example.test/a.git",
    "https://token@git.example.test/a.git",
    "http://git.example.test/a.git",
    "ext::sh -c x",
    "ext::sh",
    "--upload-pack=x",
    "../records.git",
    "",
  ]) {
    assert.match(problemsOf({ ...minimal, dashboard: { repository } }), /dashboard\.repository/);
  }
  assert.match(problemsOf({ ...minimal, dashboard: {} }), /dashboard\.repository/);
  assert.match(problemsOf({ ...minimal, dashboard: "x" }), /dashboard: オブジェクト/);
  assert.match(problemsOf({ ...minimal, dashboard: { repository: url, a: 1 } }), /dashboard\.a/);
  assert.match(
    problemsOf({ ...minimal, dashboard: { repository: url, forge: "x" } }),
    /dashboard\.forge/,
  );
});

test("modes の不正な値と知らない項目は示す", () => {
  assert.match(problemsOf({ ...minimal, modes: "observe" }), /modes: オブジェクトにしてください/);
  const problems = problemsOf({
    ...minimal,
    modes: { check: "warn", e2e: true, setup: "off" },
  });
  assert.match(problems, /modes\.setup: 知らない項目です/);
  assert.match(
    problems,
    /modes\.check: off・observe・enforce のどれかにしてください（いまの値: "warn"）/,
  );
  assert.match(
    problems,
    /modes\.e2e: off・observe・enforce のどれかにしてください（いまの値: true）/,
  );
});

test("プロセスプロファイル（profile）を読む。書かなければ agile で、waterfall だけ Issue 単位の並列をしない（M5 #166）", () => {
  const omitted = validateConfig(minimal);
  assert.ok(omitted.ok);
  assert.equal(omitted.config.profile, "agile");
  assert.equal(allowsParallelIssues(omitted.config), true);
  for (const profile of ["agile", "waterfall"] as const) {
    const result = validateConfig({ ...minimal, profile });
    assert.ok(result.ok);
    assert.equal(result.config.profile, profile);
    assert.equal(allowsParallelIssues(result.config), profile === "agile");
  }
});

test("profile の不正な値は示す（M5 #166）", () => {
  assert.match(
    problemsOf({ ...minimal, profile: "Waterfall" }),
    /profile: agile・waterfall のどれかにしてください（いまの値: "Waterfall"）/,
  );
  assert.match(problemsOf({ ...minimal, profile: 1 }), /profile: agile・waterfall のどれか/);
});

test("同時に進める Issue の数の上限（maxParallelIssues）を読む。書かなければ 3、1 以上の整数だけ（M5 #168）", () => {
  const written = validateConfig({ ...minimal, maxParallelIssues: 1 });
  assert.ok(written.ok);
  assert.equal(written.config.maxParallelIssues, 1);
  for (const value of [0, -1, 1.5, "3"]) {
    assert.match(problemsOf({ ...minimal, maxParallelIssues: value }), /maxParallelIssues/);
  }
});

test("コマンドの時間の上限（commandTimeoutSeconds）を読む。書かなければ 600 秒、1〜86400 の整数だけ（#410）", () => {
  for (const value of [1, 600, 86_400]) {
    const written = validateConfig({ ...minimal, commandTimeoutSeconds: value });
    assert.ok(written.ok);
    assert.equal(written.config.commandTimeoutSeconds, value);
  }
  for (const value of [0, -1, 1.5, "600", null, 86_401, [600]]) {
    assert.ok(
      problemsOf({ ...minimal, commandTimeoutSeconds: value }).includes(
        `commandTimeoutSeconds: 1 から 86400 までの整数（秒）にしてください（いまの値: ${JSON.stringify(value)}）`,
      ),
      JSON.stringify(value),
    );
  }
});

test("費用と時間の上限（budget）を読む。書かなかった項目は既定値", () => {
  const both = validateConfig({ ...minimal, budget: { maxCostUsd: 1.5, maxMinutes: 0.5 } });
  assert.ok(both.ok);
  assert.deepEqual(both.config.budget, { maxCostUsd: 1.5, maxMinutes: 0.5 });
  const costOnly = validateConfig({ ...minimal, budget: { maxCostUsd: 2 } });
  assert.ok(costOnly.ok);
  assert.deepEqual(costOnly.config.budget, { maxCostUsd: 2, maxMinutes: 60 });
});

test("budget の不正な値と知らない項目は示す", () => {
  assert.match(problemsOf({ ...minimal, budget: 5 }), /budget: オブジェクトにしてください/);
  const problems = problemsOf({
    ...minimal,
    budget: { maxCostUsd: 0, maxMinutes: "60", maxTokens: 1000 },
  });
  assert.match(problems, /budget\.maxTokens: 知らない項目です/);
  assert.match(problems, /budget\.maxCostUsd: 0 より大きい数にしてください（いまの値: 0）/);
  assert.match(problems, /budget\.maxMinutes: 0 より大きい数にしてください（いまの値: "60"）/);
  assert.match(problemsOf({ ...minimal, budget: { maxMinutes: -1 } }), /budget\.maxMinutes/);
});

test("エスカレーション規則（approval）を読む。パスとラベルは省ける", () => {
  const result = validateConfig({
    ...minimal,
    approval: {
      maxChangedFiles: 10,
      maxChangedLines: 300,
      escalatePaths: ["CLAUDE.md", "src/db/"],
    },
  });
  assert.ok(result.ok);
  assert.deepEqual(result.config.approval, {
    maxChangedFiles: 10,
    maxChangedLines: 300,
    escalatePaths: ["CLAUDE.md", "src/db/"],
    escalateLabels: [],
    vulnerabilityUpdates: null,
  });
});

test("依存の脆弱性を直す更新の自動マージの条件（approval.vulnerabilityUpdates）を読む。省いた項目は既定値（#298）", () => {
  const result = validateConfig({
    ...minimal,
    vulnerabilityAlerts: { enabled: true },
    approval: {
      maxChangedFiles: 10,
      maxChangedLines: 300,
      vulnerabilityUpdates: { maxBump: "patch", severities: ["critical", "high"] },
    },
  });
  assert.ok(result.ok);
  assert.deepEqual(result.config.vulnerabilityAlerts, { enabled: true });
  assert.deepEqual(result.config.approval?.vulnerabilityUpdates, {
    maxBump: "patch",
    severities: ["high", "critical"],
    relationships: ["direct", "transitive"],
    scopes: ["runtime", "development"],
    dependencyFilesOnly: true,
  });
  const defaults = validateConfig({
    ...minimal,
    approval: { maxChangedFiles: 1, maxChangedLines: 1, vulnerabilityUpdates: {} },
  });
  assert.ok(defaults.ok);
  assert.equal(defaults.config.approval?.vulnerabilityUpdates?.maxBump, "minor");
  assert.deepEqual(defaults.config.vulnerabilityAlerts, { enabled: false });
  const problems = problemsOf({
    ...minimal,
    vulnerabilityAlerts: { enabled: "yes", labels: [] },
    approval: {
      maxChangedFiles: 1,
      maxChangedLines: 1,
      vulnerabilityUpdates: {
        maxBump: "huge",
        severities: ["urgent"],
        relationships: [],
        dependencyFilesOnly: 1,
        ecosystems: ["npm"],
      },
    },
  });
  assert.match(problems, /vulnerabilityAlerts\.labels: 知らない項目です/);
  assert.match(problems, /vulnerabilityAlerts\.enabled: true か false/);
  assert.match(problems, /approval\.vulnerabilityUpdates\.ecosystems: 知らない項目です/);
  assert.match(problems, /approval\.vulnerabilityUpdates\.maxBump: patch・minor・major のどれか/);
  assert.match(problems, /approval\.vulnerabilityUpdates\.severities: .*知らない値: urgent/);
  assert.match(problems, /approval\.vulnerabilityUpdates\.relationships/);
  assert.match(problems, /approval\.vulnerabilityUpdates\.dependencyFilesOnly: true か false/);
});

test("approval の大きさの上限は必須で、不正な値と知らない項目は示す", () => {
  assert.match(problemsOf({ ...minimal, approval: [] }), /approval: オブジェクトにしてください/);
  const problems = problemsOf({
    ...minimal,
    approval: { maxChangedLines: 0, escalatePaths: ["../x"], escalateLabels: [""], paths: [] },
  });
  assert.match(problems, /approval\.paths: 知らない項目です/);
  assert.match(problems, /approval\.maxChangedFiles: 必須です/);
  assert.match(problems, /approval\.maxChangedLines: 1 以上の整数にしてください（いまの値: 0）/);
  assert.match(problems, /approval\.escalatePaths\[0\]: \.\.\/x: /);
  assert.match(problems, /approval\.escalateLabels\[0\]: 空でない文字列にしてください/);
});

test("書いた値をそのまま使う。常に保護するパスは重ねない", () => {
  const result = validateConfig({
    ...minimal,
    setup: ["npm ci"],
    protectedPaths: [".okloom/", "e2e/"],
    maxFailures: 5,
  });
  assert.ok(result.ok);
  assert.deepEqual(result.config.setup, ["npm ci"]);
  assert.deepEqual(result.config.protectedPaths, [".claude/", ".okloom/", "e2e/"]);
  assert.equal(result.config.maxFailures, 5);
});

test("不正な設定は、どこがなぜ不正かをすべて示す", () => {
  const problems = problemsOf({
    version: 2,
    check: { commands: [] },
    e2e: { commands: ["npm run e2e"], evidence: ["../out", "C:/x", "a\\b"] },
    issueLabels: [],
    maxFailures: 0,
    checks: {},
  });
  assert.match(problems, /checks: 知らない項目です/);
  assert.match(problems, /version: 1 にしてください（いまの値: 2）/);
  assert.match(problems, /check\.commands: 1 つ以上書いてください/);
  assert.match(problems, /e2e\.evidence\[0\]: \.\.\/out: /);
  assert.match(problems, /e2e\.evidence\[1\]: C:\/x: プロジェクトのディレクトリからの相対パス/);
  assert.match(problems, /e2e\.evidence\[2\]: a\\b: 区切りは \/ にしてください/);
  assert.match(problems, /issueLabels: 1 つ以上書いてください/);
  assert.match(problems, /maxFailures: 1 以上の整数にしてください（いまの値: 0）/);
});

test("必須の項目がなければ、それぞれ示す", () => {
  const problems = problemsOf({ version: 1 });
  assert.match(problems, /check: 必須です/);
  assert.match(problems, /e2e: 必須です/);
  assert.match(problems, /e2e\.evidence: 必須です/);
  assert.match(problems, /issueLabels: 必須です/);
});

test("型の違う値や空の文字列は通さない", () => {
  const problems = problemsOf({
    ...minimal,
    setup: "npm ci",
    check: { commands: ["", 1] },
    e2e: { commands: ["x"], evidence: ["out/"], extra: true },
    maxFailures: 1.5,
  });
  assert.match(problems, /setup: 文字列の配列にしてください/);
  assert.match(problems, /check\.commands\[0\]: 空でない文字列にしてください/);
  assert.match(problems, /check\.commands\[1\]: 空でない文字列にしてください/);
  assert.match(problems, /e2e\.extra: 知らない項目です/);
  assert.match(problems, /maxFailures: 1 以上の整数/);
  assert.match(problemsOf([]), /JSON のオブジェクトにしてください/);
});

test("parseConfig は読めない JSON と不正な設定を、出どころ付きの ConfigError にする", () => {
  assert.throws(
    () => parseConfig("{ version: 1 }", "x/.okloom/config.json"),
    (error: unknown) =>
      error instanceof ConfigError &&
      /x\/\.okloom\/config\.json/.test(error.message) &&
      /JSON として読めません/.test(error.message),
  );
  assert.throws(
    () => parseConfig(JSON.stringify({ version: 1 }), "src"),
    (error: unknown) => error instanceof ConfigError && error.problems.length >= 3,
  );
  assert.equal(parseConfig(`\uFEFF${JSON.stringify(minimal)}`, "bom").maxFailures, 3);
});

test("サンプルの設定は正しい", () => {
  for (const project of ["examples/web-ts", "examples/cli-py", "examples/api-ts"]) {
    const path = join(repoRoot, configPathInRepo(project));
    const config = parseConfig(readFileSync(path, "utf8"), path);
    assert.ok(config.protectedPaths.includes(".okloom/"));
    assert.ok(config.issueLabels.includes("okloom"));
  }
});

test("ルート（Okloom 自身）の設定は正しく、検証の仕組みを守り、ほかのプロジェクトの Issue を拾わない", () => {
  const projects = [".", "examples/web-ts", "examples/cli-py", "examples/api-ts"];
  const configs = projects.map((project) => {
    const path = join(repoRoot, configPathInRepo(project));
    return parseConfig(readFileSync(path, "utf8"), path);
  });
  const root = configs[0];
  assert.ok(root !== undefined);
  for (const path of [
    ".okloom/config.json",
    ".claude/settings.json",
    ".github/workflows/ci.yml",
    "plugin/hooks/hooks.json",
    "plugin/lib/config.ts",
    "plugin/agents/evaluator.md",
    "packages/cli/src/gate.ts",
    "packages/cli/src/evaluator.ts",
    "packages/cli/src/config.ts",
    "packages/cli/src/approval.ts",
    "packages/cli/src/merge.ts",
    "packages/cli/src/budget.ts",
    "packages/cli/src/verification.ts",
    "scripts/shared-files.test.ts",
    "package.json",
    "examples/web-ts/.okloom/config.json",
    "docs/decisions.md",
  ]) {
    assert.ok(isProtectedPath(root, path), path);
  }
  assert.ok(!isProtectedPath(root, "packages/cli/src/run.ts"));
  assert.ok(!isProtectedPath(root, "scripts/trial-summary.ts"));
  // ラベルの組がほかのプロジェクトの組に含まれていると、同じ Issue を 2 つのプロジェクトが拾う。
  for (const a of configs) {
    for (const b of configs) {
      if (a === b) continue;
      assert.ok(!a.issueLabels.every((label) => b.issueLabels.includes(label)));
    }
  }
});

test("configPathInRepo はプロジェクトのディレクトリを / 区切りにそろえる", () => {
  assert.equal(configPathInRepo("."), ".okloom/config.json");
  assert.equal(configPathInRepo(""), ".okloom/config.json");
  assert.equal(configPathInRepo("examples\\web-ts\\"), "examples/web-ts/.okloom/config.json");
  assert.equal(configPathInRepo("./examples/cli-py"), "examples/cli-py/.okloom/config.json");
  assert.throws(() => configPathInRepo("../other"), ConfigError);
});

test("isEvidencePath はリポジトリのルートからのパスが、プロジェクトの証拠の置き場所の中かを見る（M3 #105）", () => {
  const result = validateConfig({
    ...minimal,
    e2e: { commands: ["npm run e2e"], evidence: ["e2e-results", "out/report.xml"] },
  });
  assert.ok(result.ok);
  const { config } = result;
  // プロジェクトがリポジトリのルート
  assert.equal(isEvidencePath(config, ".", "e2e-results/junit.xml"), true);
  assert.equal(isEvidencePath(config, ".", "e2e-results"), true);
  assert.equal(isEvidencePath(config, ".", "out/report.xml"), true);
  assert.equal(isEvidencePath(config, ".", "out/other.xml"), false);
  assert.equal(isEvidencePath(config, ".", "e2e-results-old/junit.xml"), false);
  assert.equal(isEvidencePath(config, ".", "src/e2e-results/junit.xml"), false);
  // プロジェクトがサブディレクトリ
  assert.equal(
    isEvidencePath(config, "examples/cli-py", "examples/cli-py/e2e-results/a.xml"),
    true,
  );
  assert.equal(
    isEvidencePath(config, "./examples/cli-py/", "examples/cli-py/e2e-results/a.xml"),
    true,
  );
  assert.equal(isEvidencePath(config, "examples/cli-py", "e2e-results/a.xml"), false);
  assert.equal(
    isEvidencePath(config, "examples/cli-py", "examples/web-ts/e2e-results/a.xml"),
    false,
  );
  // ゲートが消すのは書いたとおりのパスなので、大文字小文字の違うものは含めない
  assert.equal(isEvidencePath(config, ".", "E2E-Results/junit.xml"), false);
});

test("isProtectedPath はそのファイルと、ディレクトリの中のすべてに当たる。終わりの / はなくてもよい（#462）", () => {
  const result = validateConfig({
    ...minimal,
    protectedPaths: ["e2e/", "contracts", "package.json"],
  });
  assert.ok(result.ok);
  const { config } = result;
  assert.equal(isProtectedPath(config, ".okloom/config.json"), true);
  assert.equal(isProtectedPath(config, "e2e/tasks.spec.ts"), true);
  assert.equal(isProtectedPath(config, "e2e\\tasks.spec.ts"), true);
  assert.equal(isProtectedPath(config, "./package.json"), true);
  assert.equal(isProtectedPath(config, "contracts/v1/api.yaml"), true);
  assert.equal(isProtectedPath(config, "contracts"), true);
  assert.equal(isProtectedPath(config, "contracts-old/api.yaml"), false);
  assert.equal(isProtectedPath(config, "src/package.json"), false);
  assert.equal(isProtectedPath(config, "e2e-old/x.ts"), false);
  assert.equal(isProtectedPath(config, "src/app.ts"), false);
});

test("isProtectedPath は書き方の違い（..・大文字小文字・Windows で無視される末尾）で回避できない", () => {
  const result = validateConfig({ ...minimal, protectedPaths: ["e2e/", "package.json"] });
  assert.ok(result.ok);
  const { config } = result;
  for (const path of [
    "src/../e2e/a.ts",
    "E2E/A.ts",
    "e2e//a.ts",
    "e2e",
    "Package.Json",
    "package.json.",
    "package.json ",
    "package.json::$DATA",
    ".claude/settings.json",
    ".OKLOOM/config.json",
  ]) {
    assert.equal(isProtectedPath(config, path), true, path);
  }
  assert.equal(isProtectedPath(config, "../e2e/a.ts"), false);
  assert.equal(isProtectedPath(config, "src/e2e/a.ts"), false);
});

// --- ベースブランチから読む ---

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    [
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "core.autocrlf=false",
      ...args,
    ],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

function write(path: string, content: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content, null, 2));
}

test("作業役が worktree で設定を変えても、ベースのコミットから読んだ設定は変わらない", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "okloom-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  write(join(repo, "app/.okloom/config.json"), minimal);
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "設定");
  const base = git(repo, "rev-parse", "HEAD");

  // 作業役の worktree
  const worktree = join(dir, "work");
  git(repo, "worktree", "add", "-q", "-b", "work", worktree);
  const workConfig = join(worktree, "app/.okloom/config.json");
  const read = () => readConfigAtRef({ repoDir: worktree, ref: base, projectDir: "app" });

  // 1. 作業中のファイルを書き換える（保護を外し、上限を増やす）
  write(workConfig, { ...minimal, protectedPaths: [], maxFailures: 99 });
  assert.equal(read().maxFailures, 3);
  assert.deepEqual(read().protectedPaths, [".okloom/", ".claude/"]);

  // 2. 作業役のブランチにコミットする
  git(worktree, "commit", "-q", "-am", "設定を書き換える");
  assert.equal(read().maxFailures, 3);

  // 3. 不正な設定にしても、判定はベースの設定で続けられる
  write(workConfig, "{ 壊れた JSON");
  assert.equal(read().maxFailures, 3);

  // 4. 作業役がベースブランチの名前を動かしても、コミット ID で読めば変わらない
  git(worktree, "update-ref", "refs/heads/main", "refs/heads/work");
  assert.equal(read().maxFailures, 3);
  assert.equal(
    readConfigAtRef({ repoDir: worktree, ref: "main", projectDir: "app" }).maxFailures,
    99,
    "ブランチ名で読むと動かされうる（コミット ID を渡す理由）",
  );
});

test("ベースに設定がない・不正・ref がおかしいときは、理由を示して止まる", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "okloom-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, "init", "-q", "-b", "main");
  write(join(dir, ".okloom/config.json"), { ...minimal, maxFailures: -1 });
  write(join(dir, "README.md"), "x");
  git(dir, "add", "README.md");
  git(dir, "commit", "-q", "-m", "設定なし");
  const withoutConfig = git(dir, "rev-parse", "HEAD");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "不正な設定");

  assert.throws(
    () => readConfigAtRef({ repoDir: dir, ref: withoutConfig, projectDir: "." }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.message.includes(`${withoutConfig}:.okloom/config.json`) &&
      /git から読めません/.test(error.message),
  );
  assert.throws(
    () => readConfigAtRef({ repoDir: dir, ref: "HEAD", projectDir: "." }),
    (error: unknown) => error instanceof ConfigError && /maxFailures/.test(error.message),
  );
  for (const ref of ["", "--output=x", "HEAD:a"]) {
    assert.throws(
      () => readConfigAtRef({ repoDir: dir, ref, projectDir: "." }),
      (error: unknown) => error instanceof ConfigError && /ref:/.test(error.message),
    );
  }
});

test("isBaselineCommand：差分テストのコマンドそのものだけを見分ける（M3 #103）", () => {
  for (const command of [
    "okloom baseline",
    "  okloom   baseline  ",
    "npx okloom baseline",
    "npx --yes okloom baseline",
    "okloom baseline --timeout 30",
    "okloom baseline --project app --timeout=5",
  ]) {
    assert.equal(isBaselineCommand(command), true, command);
  }
  for (const command of [
    "npm run check",
    "okloom baseline && npm test",
    "okloom baseline; node x.js",
    "okloom baseline --json",
    "okloom baselines",
    "node okloom baseline",
    "echo okloom baseline",
  ]) {
    assert.equal(isBaselineCommand(command), false, command);
  }
});

test("projectCommandEnv：ランナーの内部の変数を除き、差分テストのコマンドにだけ報告の置き場所を渡す（#337）", () => {
  const env = {
    PATH: "/bin",
    OKLOOM_RUN_ID: "run-1",
    OKLOOM_BASE_COMMIT: "abc",
    OKLOOM_PROJECT_DIR: "app",
    OKLOOM_EVAL_ID: "eval-1",
    OKLOOM_HOOK_RECORDS: "hooks",
    OKLOOM_EVALUATOR_RUN_ID: "run-1",
    OKLOOM_SECURITY_ID: "GHSA-1",
    OKLOOM_BASELINE_REPORT: "inherited.json",
    // Windows でコマンドを渡す変数（#441）
    OKLOOM_SHELL_COMMAND: "npm test",
    CLAUDE_PROJECT_DIR: "/outer",
    // プログラムの探し方を変える変数と、Okloom が足した印（#438）
    NoDefaultCurrentDirectoryInExePath: "1",
    OKLOOM_SEARCH_PATH_ONLY: "1",
    OKLOOM_GH: "gh",
  };
  // 差分テストではないコマンド：受け継いだ報告の置き場所も、渡された置き場所も渡さない
  assert.deepEqual(projectCommandEnv(env, "npm run check", "report.json"), {
    PATH: "/bin",
    OKLOOM_GH: "gh",
  });
  // 差分テストのコマンド：渡された置き場所だけを渡す
  assert.deepEqual(projectCommandEnv(env, "npx okloom baseline", "report.json"), {
    PATH: "/bin",
    OKLOOM_GH: "gh",
    OKLOOM_BASELINE_REPORT: "report.json",
  });
  // 置き場所を渡さなければ、差分テストのコマンドにも受け継いだ値を渡さない
  assert.deepEqual(projectCommandEnv(env, "okloom baseline"), { PATH: "/bin", OKLOOM_GH: "gh" });
  // 元の環境は変えない
  assert.equal(env.OKLOOM_RUN_ID, "run-1");
});

test("baselineReportChanges：記録と違う入力があるだけのときに、その入力を返す（M3 #103）", () => {
  const same = { id: "a", reason: "README", status: "same", diffs: [] };
  const changed = { id: "help", reason: "--help", status: "changed", diffs: ["標準出力: …"] };
  assert.deepEqual(baselineReportChanges({ version: 1, ok: false, cases: [same, changed] }), [
    { id: "help", reason: "--help", diffs: ["標準出力: …"] },
  ]);
  // 違いがない・動かせない入力や記録のない入力がある・形が違う
  assert.equal(baselineReportChanges({ version: 1, ok: true, cases: [same] }), null);
  for (const status of ["not_run", "unrecorded", "other"]) {
    assert.equal(
      baselineReportChanges({ version: 1, cases: [changed, { ...same, status }] }),
      null,
      status,
    );
  }
  assert.equal(baselineReportChanges({ version: 2, cases: [changed] }), null);
  assert.equal(baselineReportChanges({ version: 1, cases: [{ ...changed, diffs: [1] }] }), null);
  assert.equal(baselineReportChanges({ version: 1, cases: [{ ...changed, id: 1 }] }), null);
  assert.equal(baselineReportChanges("x"), null);
});

test("e2e.tests：E2E のテストの置き場所を読み、評価役が enforce のときだけ評価役が判定する（M4 #88）", () => {
  const result = validateConfig({
    ...minimal,
    e2e: { ...minimal.e2e, tests: ["e2e/", "tests/golden.txt"] },
    protectedPaths: ["e2e/"],
  });
  assert.ok(result.ok);
  const config = result.config;
  assert.deepEqual(config.e2e.tests, ["e2e/", "tests/golden.txt"]);
  assert.equal(isE2eTestPath(config, "e2e/a.spec.ts"), true);
  assert.equal(isE2eTestPath(config, "E2E/golden/out.txt"), true);
  assert.equal(isE2eTestPath(config, "tests/golden.txt"), true);
  assert.equal(isE2eTestPath(config, "tests/other.txt"), false);
  assert.equal(isE2eTestPath(config, "e2e-helpers/a.ts"), false);
  assert.equal(e2eTestsJudged(config), true);
  assert.equal(
    e2eTestsJudged({ ...config, modes: { ...config.modes, evaluator: "observe" } }),
    false,
  );
  const none = validateConfig(minimal);
  assert.ok(none.ok);
  assert.deepEqual(none.config.e2e.tests, []);
  assert.equal(e2eTestsJudged(none.config), false);
});

test("tests：E2E 以外のテストの置き場所を読み、isTestPath は e2e.tests と tests のどちらかの中を見分ける（M6 #200）", () => {
  const result = validateConfig({
    ...minimal,
    e2e: { ...minimal.e2e, tests: ["e2e/"] },
    tests: ["tests/unit/", "src/app.test.ts"],
  });
  assert.ok(result.ok);
  const config = result.config;
  assert.deepEqual(config.tests, ["tests/unit/", "src/app.test.ts"]);
  assert.equal(isTestPath(config, "e2e/a.spec.ts"), true);
  assert.equal(isTestPath(config, "tests/unit/test_a.py"), true);
  assert.equal(isTestPath(config, "src/app.test.ts"), true);
  assert.equal(isTestPath(config, "src/app.ts"), false);
  // E2E のテストの置き場所ではないので、評価役の判定（M4 #88）には入らない
  assert.equal(isE2eTestPath(config, "tests/unit/test_a.py"), false);
  const problems = problemsOf({ ...minimal, tests: ["../x/", ""] });
  assert.match(problems, /tests\[0\]: \.\.\/x\/: /);
  assert.match(problems, /tests\[1\]: 空でない文字列/);
});

test("tests：ワイルドカードを区切りと大文字小文字によらず照らし、tests のほかには書かせない（M6 #222）", () => {
  const result = validateConfig({
    ...minimal,
    tests: ["src/**/*.test.ts", "lib/*_test.py", "spec/**/", "packages/*/checks"],
  });
  assert.ok(result.ok);
  const config = result.config;
  for (const path of [
    "src/app.test.ts",
    "src/a/b/views.test.ts",
    "SRC\\A\\Views.Test.ts",
    "./src/x.test.ts",
    "lib/a_test.py",
    "spec/a/b.rb",
    "packages/a/checks/x/y.ts",
  ]) {
    assert.equal(isTestPath(config, path), true, path);
  }
  for (const path of [
    "src/app.ts",
    "src/app.test.tsx",
    "other/src/app.test.ts",
    "lib/a/b_test.py",
    "lib/a_test.pyc",
    "spec",
    "packages/a/b/checks/x.ts",
    "lib/a_test.py/x.py",
  ]) {
    assert.equal(isTestPath(config, path), false, path);
  }
  // 正規表現の記号は文字のまま照らす
  const dotted = validateConfig({ ...minimal, tests: ["a+b/*.(x).ts"] });
  assert.ok(dotted.ok);
  assert.equal(isTestPath(dotted.config, "a+b/c.(x).ts"), true);
  assert.equal(isTestPath(dotted.config, "aab/c.(x).ts"), false);

  // `*` と `**` がいくつ並んでも終わる（#462）
  const many = validateConfig({ ...minimal, tests: [`${"**/*a*a*a/".repeat(30)}x.ts`] });
  assert.ok(many.ok);
  assert.equal(isTestPath(many.config, `${"aaaa/".repeat(60)}y.ts`), false);
  assert.equal(isTestPath(many.config, `${"aaaa/".repeat(60)}x.ts`), true);

  const problems = problemsOf({
    ...minimal,
    tests: ["src/a**/x.ts"],
    protectedPaths: ["src/*.ts"],
    e2e: { ...minimal.e2e, evidence: ["out/*"], tests: ["e2e/**/"] },
  });
  assert.match(problems, /tests\[0\]: src\/a\*\*\/x\.ts: `\*\*` は区切り/);
  assert.match(
    problems,
    /protectedPaths\[0\]: src\/\*\.ts: ワイルドカード（\*）は tests にだけ書けます/,
  );
  assert.match(problems, /e2e\.evidence\[0\]: out\/\*: ワイルドカード/);
  assert.match(problems, /e2e\.tests\[0\]: e2e\/\*\*\/: ワイルドカード/);
});

test("e2e.tests：常に保護するパスと重なるもの・不正なパスは示す（M4 #88）", () => {
  const problems = problemsOf({
    ...minimal,
    e2e: { ...minimal.e2e, tests: [".okloom/evals/", ".claude", "../e2e/", ""] },
  });
  assert.match(
    problems,
    /e2e\.tests\[0\]: \.okloom\/evals\/: 常に保護するパス（\.okloom\/）と重なる/,
  );
  assert.match(problems, /e2e\.tests\[1\]: \.claude: 常に保護するパス（\.claude\/）と重なる/);
  assert.match(problems, /e2e\.tests\[2\]: \.\.\/e2e\/:/);
  assert.match(problems, /e2e\.tests\[3\]: 空でない文字列/);
  assert.match(
    problemsOf({ ...minimal, e2e: { ...minimal.e2e, tests: "e2e/" } }),
    /e2e\.tests: 文字列の配列/,
  );
});

test("effort：作業役と評価役の effort の固定を読む。書かなかった役は null（M5 #165）", () => {
  const both = validateConfig({ ...minimal, effort: { worker: "high", evaluator: "max" } });
  assert.ok(both.ok);
  assert.deepEqual(both.config.effort, { worker: "high", evaluator: "max" });
  const workerOnly = validateConfig({ ...minimal, effort: { worker: "low" } });
  assert.ok(workerOnly.ok);
  assert.deepEqual(workerOnly.config.effort, { worker: "low", evaluator: null });
  const empty = validateConfig({ ...minimal, effort: {} });
  assert.ok(empty.ok);
  assert.deepEqual(empty.config.effort, { worker: null, evaluator: null });
});

test("effort：段の名前でない値・知らない役・オブジェクトでないものは示す（M5 #165）", () => {
  assert.match(
    problemsOf({ ...minimal, effort: { worker: "ultra" } }),
    /effort\.worker: low・medium・high・xhigh・max のどれか.*"ultra"/,
  );
  assert.match(
    problemsOf({ ...minimal, effort: { evaluator: 3 } }),
    /effort\.evaluator: low・medium・high・xhigh・max のどれか/,
  );
  assert.match(
    problemsOf({ ...minimal, effort: { grader: "high" } }),
    /effort\.grader: 知らない項目です/,
  );
  assert.match(problemsOf({ ...minimal, effort: "high" }), /effort: オブジェクトにしてください/);
});

// ---------------------------------------------------------------------------
// 秘密らしいファイル（M5 #179）

const defaultSecrets = { paths: DEFAULT_SECRET_PATHS, allow: DEFAULT_SECRET_ALLOW };

test("secrets：書かなければ既定値、add と allow で足し引きする", () => {
  const plain = validateConfig(minimal);
  assert.ok(plain.ok);
  assert.deepEqual(plain.config.secrets, defaultSecrets);
  const custom = validateConfig({
    ...minimal,
    secrets: { add: ["*.secret", ".env"], allow: [".npmrc"] },
  });
  assert.ok(custom.ok);
  assert.deepEqual(custom.config.secrets.paths, [...DEFAULT_SECRET_PATHS, "*.secret"]);
  assert.deepEqual(custom.config.secrets.allow, [...DEFAULT_SECRET_ALLOW, ".npmrc"]);
  assert.equal(matchSecretPath(custom.config.secrets, "conf/app.secret"), "*.secret");
  assert.equal(matchSecretPath(custom.config.secrets, ".npmrc"), null);
  assert.equal(matchSecretPath(defaultSecrets, ".npmrc"), ".npmrc");
});

test("incident：障害のラベルを読み、重大度とセキュリティの事案のラベルは省ける（M6 #199）", () => {
  const result = validateConfig({ ...minimal, incident: { labels: ["incident"] } });
  assert.ok(result.ok);
  assert.deepEqual(result.config.incident, {
    labels: ["incident"],
    severityLabels: { low: [], medium: [], high: [] },
    defaultSeverity: "medium",
    securityLabels: [],
    answerWaitDays: 14,
    maxQuestions: 3,
  });
  const full = validateConfig({
    ...minimal,
    incident: {
      labels: ["bug"],
      severityLabels: { high: ["sev1"] },
      defaultSeverity: "low",
      securityLabels: ["security"],
      answerWaitDays: 7.5,
      maxQuestions: 1,
    },
  });
  assert.ok(full.ok);
  assert.equal(full.config.incident?.answerWaitDays, 7.5);
  assert.equal(full.config.incident?.maxQuestions, 1);
  assert.deepEqual(full.config.incident?.severityLabels.high, ["sev1"]);
  assert.equal(full.config.incident?.defaultSeverity, "low");
  assert.deepEqual(full.config.incident?.securityLabels, ["security"]);
});

test("incident：形の誤りを知らせる（M6 #199）", () => {
  const problems = problemsOf({
    ...minimal,
    incident: {
      labels: [],
      severityLabels: { critical: ["x"], high: "sev1" },
      defaultSeverity: "urgent",
      securityLabels: [""],
      answerWaitDays: 0,
      maxQuestions: 1.5,
      other: 1,
    },
  });
  assert.match(problems, /incident\.other: 知らない項目/);
  assert.match(problems, /incident\.labels: 1 つ以上/);
  assert.match(problems, /incident\.severityLabels\.critical: 知らない項目/);
  assert.match(problems, /incident\.severityLabels\.high: 文字列の配列/);
  assert.match(problems, /incident\.defaultSeverity: low・medium・high のどれか/);
  assert.match(problems, /incident\.securityLabels\[0\]: 空でない/);
  assert.match(problems, /incident\.answerWaitDays: 0 より大きい数/);
  assert.match(problems, /incident\.maxQuestions: 1 以上の整数/);
  assert.match(problemsOf({ ...minimal, incident: [] }), /incident: オブジェクトにしてください/);
  assert.match(problemsOf({ ...minimal, incident: {} }), /incident\.labels: 必須です/);
});

test("secrets：形の誤りを知らせる", () => {
  const problems = problemsOf({
    ...minimal,
    secrets: { add: ["/etc/passwd", "a\\b", "../x", "**/.env"], allow: "x", other: [] },
  });
  assert.match(problems, /secrets\.other: 知らない項目/);
  assert.match(problems, /secrets\.add\[0\]: \/etc\/passwd: 絶対パスではなく/);
  assert.match(problems, /secrets\.add\[1\]: .*区切りは \/ に/);
  assert.match(problems, /secrets\.add\[2\]: \.\.\/x:/);
  assert.match(problems, /secrets\.add\[3\]: \*\*\/\.env:/);
  assert.match(problems, /secrets\.allow: 文字列の配列/);
  assert.match(problemsOf({ ...minimal, secrets: [] }), /secrets: オブジェクトにしてください/);
});

test("matchSecretPath：Windows・Linux・macOS のパスの書き方の違いを問わず当てる", () => {
  const hits: [string, string][] = [
    [".env", ".env"],
    ["./.env", ".env"],
    ["app/.env", ".env"],
    ["app\\.env", ".env"],
    ["/home/u/proj/.env", ".env"],
    ["/Users/u/proj/./src/../.env", ".env"],
    ["C:\\Users\\u\\proj\\.env", ".env"],
    ["C:/Users/u/proj/.ENV", ".env"],
    ["proj/.env.", ".env"],
    ["proj/.env:stream", ".env"],
    ["deploy/.env.production", ".env.*"],
    ["certs/server.PEM", "*.pem"],
    ["tls/private.key", "*.key"],
    ["/home/u/.ssh/id_rsa", "id_rsa*"],
    ["/home/u/.ssh/known_hosts", ".ssh/"],
    ["C:\\Users\\u\\.aws\\credentials", ".aws/credentials"],
    ["/home/u/.docker/config.json", ".docker/config.json"],
    ["/home/u/.kube/config", ".kube/config"],
    [".git-credentials", ".git-credentials"],
    // 当たりうるグロブ
    [".e*", ".env"],
    ["deploy/.env.*", ".env.*"],
    ["certs/*.pem", "*.pem"],
  ];
  for (const [path, pattern] of hits) {
    assert.equal(matchSecretPath(defaultSecrets, path), pattern, path);
  }
  const misses = [
    ".env.example",
    "app/.env.sample",
    ".env.template",
    ".env.dist",
    "/home/u/.ssh/id_rsa.pub",
    ".envrc",
    "src/environment.ts",
    "env/config.ts",
    "docs/monkey.md",
    "kube/config",
    "config.json",
    "src/*",
    "*",
    "*.ts",
    "\u0000/x",
    ".env\u0000",
    "",
    ".",
  ];
  for (const path of misses) {
    assert.equal(matchSecretPath(defaultSecrets, path), null, JSON.stringify(path));
  }
  // グロブは、見本に当たりうるだけでは外さない（.env.local にも当たりうる）
  assert.equal(matchSecretPath(defaultSecrets, ".env.ex*"), ".env.*");
});

test("matchSecretPath：tree（ディレクトリとその下を読む）は、複数の区切りのパターンの途中とディレクトリのパターンにも当てる", () => {
  assert.equal(matchSecretPath(defaultSecrets, "/home/u/.aws", "tree"), ".aws/credentials");
  assert.equal(matchSecretPath(defaultSecrets, "/home/u/.ssh", "tree"), ".ssh/");
  assert.equal(matchSecretPath(defaultSecrets, "/home/u/.aws", "file"), null);
  // 1 つの区切りのファイル名のパターンは、名指ししたときだけ
  assert.equal(matchSecretPath(defaultSecrets, "/home/u/proj", "tree"), null);
  assert.equal(matchSecretPath(defaultSecrets, ".", "tree"), null);
});

test("matchesGlobSegment：`*` が多くても終わり、記号は文字のまま照らす（#462）", () => {
  const cases: [string, string, boolean][] = [
    ["*", "", true],
    ["a*c", "abbc", true],
    ["a*c", "abcd", false],
    ["?.ts", "a.ts", true],
    ["[ab].ts", "b.ts", true],
    ["a+(b)", "a+(b)", true],
    ["*a".repeat(500), "a".repeat(500), true],
    [`${"*a".repeat(500)}b`, "a".repeat(1000), false],
    [`${"*".repeat(2000)}.pem`, `${"x".repeat(1000)}.key`, false],
  ];
  for (const [glob, name, expected] of cases)
    assert.equal(matchesGlobSegment(glob, name), expected, `${glob.slice(0, 20)} ${name}`);
});

test("expandBraces：bash と同じに、区切りのある波かっこだけを展開する", () => {
  const cases: [string, string[]][] = [
    ["a.{pem,txt}", ["a.pem", "a.txt"]],
    ["id_rsa{,.pub}", ["id_rsa", "id_rsa.pub"]],
    ["{a,b}{c,d}", ["ac", "ad", "bc", "bd"]],
    ["x{a,{b,c}}y", ["xay", "xby", "xcy"]],
    ["{a}{b,c}", ["{a}b", "{a}c"]],
    ["f{1..3}", ["f1", "f2", "f3"]],
    ["f{3..1}", ["f3", "f2", "f1"]],
    ["f{01..10..4}", ["f01", "f05", "f09"]],
    ["{a..c}.key", ["a.key", "b.key", "c.key"]],
    // 区切りのない波かっこ・閉じない波かっこ・変数は展開しない
    ["{title}", ["{title}"]],
    ["{}", ["{}"]],
    ["{a.b}", ["{a.b}"]],
    ["a{b,c", ["a{b,c"]],
    ["${HOME}/{x,y}", ["${HOME}/x", "${HOME}/y"]],
    ["{1..2..}", ["{1..2..}"]],
  ];
  for (const [word, expected] of cases) assert.deepEqual(expandBraces(word), expected, word);
  // 上限を超える展開は、展開する波かっこを `*` にした 1 つの語にする
  assert.deepEqual(expandBraces("x{1..100000}.pem"), ["x*.pem"]);
  assert.deepEqual(expandBraces("{a,b}{1..20}{1..20}"), ["***"]);
  // 閉じない波かっこ・深い入れ子・長い並びでも終わる（#462）
  const n = 50_000;
  assert.deepEqual(expandBraces("{".repeat(n)), ["{".repeat(n)]);
  assert.deepEqual(expandBraces("{a,b}".repeat(n)), ["*".repeat(n)]);
  assert.deepEqual(expandBraces("{a,".repeat(n) + "}".repeat(n)), ["*"]);
  assert.deepEqual(expandBraces(`${"{".repeat(n)}a,b${"}".repeat(n)}`).length, 2);
});

test("matchSecretPath：区切りのない波かっこは文字として、区切りのある波かっこは展開して照らす", () => {
  // 文言の差し込み（M5 #170 の誤検出）は秘密らしいファイルに当たらない
  for (const word of ["{title}", "{count}", "msg-{count}.txt", "{a}", "{}"]) {
    assert.equal(matchSecretPath(defaultSecrets, word), null, word);
  }
  assert.equal(matchSecretPath(defaultSecrets, "README.md"), null);
  // 展開したどれかが当たれば当てる
  assert.equal(matchSecretPath(defaultSecrets, "a.{pem,txt}"), "*.pem");
  assert.equal(matchSecretPath(defaultSecrets, "/home/u/.ssh/id_rsa{,.pub}"), "id_rsa*");
  assert.equal(matchSecretPath(defaultSecrets, "~/.ssh/id_rsa{,.pub}"), "id_rsa*");
  assert.equal(matchSecretPath(defaultSecrets, "proj/{src,.env}"), ".env");
  assert.equal(matchSecretPath(defaultSecrets, "{.env,README.md}"), ".env");
  assert.equal(matchSecretPath(defaultSecrets, "certs/k{1..3}.key"), "*.key");
  // 展開したものがすべて許すもの・秘密でないものなら当てない
  assert.equal(matchSecretPath(defaultSecrets, ".env.{example,sample}"), null);
  assert.equal(matchSecretPath(defaultSecrets, "deploy.{pub,txt}"), null);
  assert.equal(matchSecretPath(defaultSecrets, "src/*.{ts,tsx}"), null);
  // 許すものと秘密を並べたら、秘密の側で当てる
  assert.equal(matchSecretPath(defaultSecrets, ".env{.example,}"), ".env");
  // 上限を超える展開は、何にでもなりうるとして当たりうる側に倒す
  assert.equal(matchSecretPath(defaultSecrets, "x{1..100000}.pem"), "*.pem");
  // パターンの波かっこも展開する
  const custom = { paths: ["*.{secret,token}"], allow: ["{public,demo}.token"] };
  assert.equal(matchSecretPath(custom, "conf/app.token"), "*.{secret,token}");
  assert.equal(matchSecretPath(custom, "conf/demo.token"), null);
  assert.equal(matchSecretPath(custom, "conf/{x}.txt"), null);
});

test("secretPathCandidates と isSecretSafeCommand", () => {
  assert.deepEqual(secretPathCandidates("--env-file=.env"), ["--env-file=.env", ".env"]);
  assert.deepEqual(secretPathCandidates("HEAD:.env"), ["HEAD:.env", ".env"]);
  assert.deepEqual(secretPathCandidates("C:\\x\\.env"), ["C:\\x\\.env"]);
  assert.ok(isSecretSafeCommand("ls", undefined));
  assert.ok(isSecretSafeCommand("git", "check-ignore"));
  assert.ok(!isSecretSafeCommand("git", "show"));
  assert.ok(!isSecretSafeCommand("git", undefined));
  assert.ok(!isSecretSafeCommand("cat", undefined));
});

test("investigation：コマンドとファイルの情報源を読み、書かなかった項目は既定値（M6 #202）", () => {
  const result = validateConfig({
    ...minimal,
    investigation: {
      sources: [
        { id: "app", file: "/var/log/app.log" },
        {
          id: "errors",
          command: ["sentry-cli", "events", "list", "--since", "{since}"],
          credentials: ["SENTRY_AUTH_TOKEN"],
          maxBytes: 1024,
        },
      ],
      redact: [{ name: "order-id", pattern: "ORD-[0-9]{6}" }],
    },
  });
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(result.config.investigation, {
    sources: [
      { kind: "file", id: "app", file: "/var/log/app.log", tailLines: 1000, maxBytes: 65536 },
      {
        kind: "command",
        id: "errors",
        command: ["sentry-cli", "events", "list", "--since", "{since}"],
        credentials: ["SENTRY_AUTH_TOKEN"],
        sinceHours: 24,
        timeoutSeconds: 60,
        maxBytes: 1024,
      },
    ],
    redact: [{ name: "order-id", pattern: "ORD-[0-9]{6}" }],
    maxTotalBytes: 262144,
  });
  assert.deepEqual(investigationCredentialNames(result.config.investigation), [
    "SENTRY_AUTH_TOKEN",
  ]);
  assert.deepEqual(investigationCredentialNames(null), []);
});

test("investigation：シェル・インラインのコード・書き換えの語は書けない（M6 #202）", () => {
  assert.equal(
    investigationCommandProblem(["gcloud", "logging", "read", "--freshness=1d"]),
    undefined,
  );
  assert.equal(investigationCommandProblem(["journalctl", "-p", "err", "-r"]), undefined);
  assert.equal(investigationCommandProblem(["node", "scripts/fetch-logs.mjs"]), undefined);
  for (const command of [
    ["bash", "-c", "tail /var/log/app.log"],
    ["C:\\Windows\\System32\\cmd.exe", "/c", "type", "app.log"],
    ["/usr/bin/env", "tail", "app.log"],
    ["pwsh", "-File", "x.ps1"],
    ["node", "-e", "require('fs')"],
    ["python3", "-c", "print(1)"],
    ["kubectl", "delete", "pod", "web-1"],
    ["curl", "-X", "POST", "https://example.com"],
    ["aws", "s3", "rm", "s3://bucket/x"],
    ["heroku", "ps:restart"],
  ]) {
    assert.ok(investigationCommandProblem(command), JSON.stringify(command));
  }
});

test("investigation：形の誤りを知らせる（M6 #202）", () => {
  const problems = problemsOf({
    ...minimal,
    investigation: {
      sources: [
        { id: "App Log", file: "app.log" },
        { id: "both", file: "a.log", command: ["tail", "a.log"] },
        { id: "dup", file: "a.log" },
        { id: "dup", file: "b.log" },
        { id: "shell", command: ["sh", "-c", "cat a.log"] },
        { id: "cred", command: ["tail"], credentials: ["NOT-A-NAME"] },
        { id: "secret", file: "config/.env" },
        { id: "extra", file: "a.log", credentials: ["X"] },
      ],
      redact: [
        { name: "empty", pattern: "x*" },
        { name: "broken", pattern: "(" },
      ],
      maxTotalBytes: 0,
    },
  });
  for (const expected of [
    /investigation\.sources\[0\]\.id: 英小文字/,
    /investigation\.sources\[1\]: command と file のどちらか 1 つ/,
    /investigation\.sources\[3\]\.id: dup: 同じ id/,
    /investigation\.sources\[4\]\.command: sh: シェル/,
    /investigation\.sources\[5\]\.credentials\[0\]: NOT-A-NAME/,
    /investigation\.sources\[6\]\.file: config\/\.env: 秘密らしいファイル/,
    /investigation\.sources\[7\]\.credentials: 知らない項目/,
    /investigation\.redact\[0\]\.pattern: 空の文字列に当たる/,
    /investigation\.redact\[1\]\.pattern: 正規表現として読めません/,
    /investigation\.maxTotalBytes: 1 以上の整数/,
  ]) {
    assert.match(problems, expected);
  }
  assert.match(
    problemsOf({ ...minimal, investigation: { sources: [] } }),
    /investigation\.sources: 情報源の配列/,
  );
});

test("matchInvestigationFile：調査キットのファイルの情報源を名指しする読み取りに当たる（M6 #202）", () => {
  const root = mkdtempSync(join(tmpdir(), "okloom-investigation-file-"));
  const absolute = join(root, "prod", "app.log");
  const result = validateConfig({
    ...minimal,
    investigation: {
      sources: [
        { id: "abs", file: absolute },
        { id: "rel", file: "logs/app.log" },
        { id: "cmd", command: ["journalctl", "-u", "app"] },
      ],
    },
  });
  assert.ok(result.ok);
  const config = result.config;
  const project = join(root, "project");
  assert.equal(
    matchInvestigationFile(config, absolute, project),
    `investigation.sources の abs（${absolute}）`,
  );
  assert.ok(matchInvestigationFile(config, absolute.toUpperCase(), project));
  assert.ok(matchInvestigationFile(config, join(root, "prod", "x", "..", "app.log"), project));
  assert.ok(matchInvestigationFile(config, join(root, "prod", "*.log"), project));
  assert.ok(matchInvestigationFile(config, join(project, "logs", "app.log"), project));
  assert.ok(matchInvestigationFile(config, "logs/app.log", project));
  // 名指ししない読み取り・ほかのファイル・`*` だけの区切りは当てない
  assert.equal(matchInvestigationFile(config, join(root, "prod"), project), null);
  assert.equal(matchInvestigationFile(config, join(root, "prod", "other.log"), project), null);
  assert.equal(matchInvestigationFile(config, join(root, "prod", "*"), project), null);
  assert.equal(matchInvestigationFile(config, join(root, "logs", "app.log"), project), null);
  assert.equal(matchInvestigationFile({ investigation: null }, absolute, project), null);
});

test("matchSecurityRecords：セキュリティ事案の記録のすべてに当たり、自分の実行の置き場所だけは当てない（M6 #219・#440）", () => {
  const root = mkdtempSync(join(tmpdir(), "okloom-security-path-"));
  const common = join(root, "repo", ".git");
  const id = "GHSA-2222-3333-4444";
  const security = join(common, "okloom", "security");
  const evidence = join(security, id, "evidence");
  const hits: [string, "file" | "tree"][] = [
    [join(evidence, "c-1", "app.txt"), "file"],
    [join(evidence, "c-1", "app.txt").toUpperCase(), "file"],
    [join(evidence, "x", "..", "c-1", "manifest.json"), "file"],
    [join(evidence, "*", "*.txt"), "file"],
    [join(security, id, "r-1", "plan.md"), "file"],
    [join(security, id, "r-1", "advisory.json"), "file"],
    [join(security, id), "tree"],
    [security, "tree"],
    [security, "file"],
    [join(common, "okloom", "*", id, "r-1", "plan.md"), "file"],
    [join(common, "okloom"), "tree"],
    [join(common, "okloom"), "file"],
    [common, "tree"],
  ];
  for (const [path, scope] of hits) {
    assert.equal(matchSecurityRecords(path, common, scope), SECURITY_RECORDS_PATTERN, path);
  }
  const misses: [string, "file" | "tree"][] = [
    [join(common, "okloom", "runs", "r-1", "run.json"), "file"],
    [join(common, "okloom", "runs", "r-1"), "tree"],
    [join(common, "HEAD"), "file"],
    [join(root, "repo"), "tree"],
    [join(root, "okloom", "security", "app.txt"), "file"],
  ];
  for (const [path, scope] of misses) {
    assert.equal(matchSecurityRecords(path, common, scope), null, path);
  }
  const own = { securityId: id, runId: "r-1" };
  const allowed = (path: string): boolean =>
    matchSecurityRecords(path, common, "file", own) === null;
  assert.ok(allowed(join(security, id, "r-1", "task.md")));
  assert.ok(!allowed(join(security, id, "r-1", "advisory.json")));
  assert.ok(!allowed(join(security, id, "r-1", "advisory.jso?")));
  assert.ok(!allowed(join(security, id, "r-1", "*")));
  assert.notEqual(matchSecurityRecords(join(security, id, "r-1"), common, "tree", own), null);
  assert.equal(
    matchSecurityRecords(join(security, id, "r-1", "gate-1"), common, "tree", own),
    null,
  );
  assert.ok(!allowed(join(security, id, "r-2", "task.md")));
  assert.ok(!allowed(join(security, id, "r-*", "task.md")));
  assert.ok(!allowed(join(security, id, "r-1", "..", "evidence", "c-1", "app.txt")));
});

test("matchNoticedRecords：評価役が気付いたことの記録とそれを含むディレクトリに当たり、実行記録のほかのものには当てない（#474）", () => {
  const root = mkdtempSync(join(tmpdir(), "okloom-noticed-path-"));
  const common = join(root, "repo", ".git");
  const okloom = join(common, "okloom");
  const run = join(okloom, "runs", "r-1");
  const graded = join(okloom, "evals", "e-1", "runs", "r-1");
  const hits: [string, "file" | "tree"][] = [
    ...[run, graded].flatMap((dir): [string, "file" | "tree"][] => [
      [join(dir, "evaluator-1", "noticed.json"), "file"],
      [join(dir, "evaluator-1", "noticed.json").toUpperCase(), "file"],
      [join(dir, "gate-1", "..", "evaluator-12", "noticed.json"), "file"],
      [join(dir, "evaluator-*", "*.json"), "file"],
      [join(dir, "evaluator-[23]", "*"), "file"],
      [join(dir, "*", "n*.json"), "file"],
      [join(dir, "evaluator-1"), "tree"],
      [dir, "tree"],
      [dir, "file"],
      [join(dir, ".."), "tree"],
    ]),
    [join(okloom, "*", "*", "evaluator-1", "noticed.json"), "file"],
    [join(okloom, "evals", "e-1"), "tree"],
    [join(okloom, "**", "noticed.json"), "file"],
    [join(common, "**", "noticed.json"), "file"],
    [okloom, "file"],
    [common, "tree"],
  ];
  for (const [path, scope] of hits) {
    assert.equal(matchNoticedRecords(path, common, scope), NOTICED_RECORDS_PATTERN, path);
  }
  const misses: [string, "file" | "tree"][] = [
    [join(run, "run.json"), "file"],
    [join(run, "gate-1", "check-1.log"), "file"],
    [join(run, "gate-1", "*"), "file"],
    [join(run, "gate-1"), "tree"],
    [join(run, "investigation"), "tree"],
    [join(run, "evaluator-1", "evaluation.json"), "file"],
    [join(okloom, "evals", "e-1", "result.json"), "file"],
    [join(okloom, "worktrees", "w-1", "src"), "tree"],
    [join(common, "HEAD"), "file"],
    [common, "file"],
    [join(root, "repo"), "tree"],
    [join(root, "repo", "*", "*"), "file"],
    [join(root, "repo", "src", "noticed.json"), "file"],
  ];
  for (const [path, scope] of misses) {
    assert.equal(matchNoticedRecords(path, common, scope), null, path);
  }
});

test("スマホの E2E の OS ごとのコマンド（e2e.platforms）を読む。あれば e2e.commands は書かなくてよい（M7 #235）", () => {
  const result = validateConfig({
    ...minimal,
    e2e: {
      evidence: ["e2e-results"],
      platforms: {
        android: { commands: ["dart run tool/e2e.dart android"] },
        ios: { commands: ["dart run tool/e2e.dart ios"] },
      },
    },
  });
  assert.ok(result.ok, result.ok ? "" : result.problems.join("\n"));
  assert.deepEqual(result.config.e2e, {
    commands: [],
    evidence: ["e2e-results"],
    tests: [],
    platforms: {
      android: { commands: ["dart run tool/e2e.dart android"] },
      ios: { commands: ["dart run tool/e2e.dart ios"] },
    },
  });
  const problems = problemsOf({
    ...minimal,
    e2e: {
      evidence: ["e2e-results"],
      platforms: { windows: { commands: ["x"] }, ios: { commands: [] } },
    },
  });
  assert.match(problems, /e2e\.platforms\.windows: android・ios のどれか/);
  assert.match(problems, /e2e\.platforms\.ios\.commands/);
  assert.match(problemsOf({ ...minimal, e2e: { evidence: ["e2e-results"] } }), /e2e\.commands/);
});

test("性能の改善のループ（perf）を読む。runs の既定は 5、wallMs は書かなくても小さいほど良い（#306）", () => {
  const result = validateConfig({
    ...minimal,
    perf: {
      commands: ["npm run perf"],
      metrics: { heapBytes: "lower", requests: "higher" },
      target: { metric: "wallMs", minImprovementPercent: 10 },
      guards: [{ metric: "heapBytes", maxRegressionPercent: 5 }],
    },
  });
  assert.ok(result.ok);
  assert.deepEqual(result.config.perf, {
    commands: ["npm run perf"],
    runs: 5,
    metrics: { wallMs: "lower", heapBytes: "lower", requests: "higher" },
    target: { metric: "wallMs", minImprovementPercent: 10 },
    guards: [{ metric: "heapBytes", maxRegressionPercent: 5 }],
    profile: null,
  });
  const runs = validateConfig({
    ...minimal,
    perf: { commands: ["x"], runs: 4, target: { metric: "wallMs", minImprovementPercent: 0 } },
  });
  assert.ok(runs.ok);
  assert.equal(runs.config.perf?.runs, 4);
  assert.deepEqual(runs.config.perf?.guards, []);
});

test("perf：目標がない・回数が少ない・知らない指標・目標と同じ指標を悪化させない指標に書くと、理由を出す（#306）", () => {
  const noTarget = problemsOf({ ...minimal, perf: { commands: ["npm run perf"] } });
  assert.match(noTarget, /perf\.target: 目標の指標を書いてください/);
  const problems = problemsOf({
    ...minimal,
    perf: {
      commands: [],
      runs: 3,
      metrics: { heapBytes: "smaller" },
      target: { metric: "ops", minImprovementPercent: -1 },
      guards: [
        { metric: "ops", maxRegressionPercent: 5 },
        { metric: "wallMs", maxRegressionPercent: "5" },
      ],
      warmup: 2,
    },
  });
  assert.match(problems, /perf\.warmup: 知らない項目です/);
  assert.match(problems, /perf\.commands/);
  assert.match(problems, /perf\.runs: 4 から 10 の整数/);
  assert.match(problems, /perf\.metrics\.heapBytes: "lower" か "higher"/);
  assert.match(problems, /perf\.target\.metric: ops は perf\.metrics にありません/);
  assert.match(problems, /perf\.target\.minImprovementPercent: 0 以上の数/);
  assert.match(problems, /perf\.guards\[0\]\.metric: 目標の指標（ops）と同じです/);
  assert.match(problems, /perf\.guards\[1\]\.maxRegressionPercent: 0 以上の数/);
});

test("perf.profile：プロファイラーのコマンドと出力のディレクトリを読み、相対パスでなければ理由を出す（#306）", () => {
  const base = {
    commands: ["npm run perf"],
    target: { metric: "wallMs", minImprovementPercent: 10 },
  };
  const result = validateConfig({
    ...minimal,
    perf: { ...base, profile: { commands: ["npm run profile"], outputs: ["profile-out/"] } },
  });
  assert.ok(result.ok);
  assert.deepEqual(result.config.perf?.profile, {
    commands: ["npm run profile"],
    outputs: ["profile-out"],
  });
  const logsOnly = validateConfig({ ...minimal, perf: { ...base, profile: { commands: ["x"] } } });
  assert.ok(logsOnly.ok);
  assert.deepEqual(logsOnly.config.perf?.profile?.outputs, []);
  const problems = problemsOf({
    ...minimal,
    perf: { ...base, profile: { commands: [], outputs: ["../out", "C:/tmp"], dir: "x" } },
  });
  assert.match(problems, /perf\.profile\.dir: 知らない項目です/);
  assert.match(problems, /perf\.profile\.commands/);
  assert.match(problems, /perf\.profile\.outputs\[0\]/);
  assert.match(problems, /perf\.profile\.outputs\[1\]: プロジェクトのディレクトリからの相対パス/);
});

test("poc.adrDir は、既定で docs/adr にし、プロジェクトの中の相対パスだけを受け付ける（#344）", () => {
  const omitted = validateConfig(minimal);
  assert.ok(omitted.ok);
  assert.deepEqual(omitted.config.poc, { adrDir: "docs/adr" });
  const written = validateConfig({ ...minimal, poc: { adrDir: "docs/decisions/" } });
  assert.ok(written.ok);
  assert.equal(written.config.poc.adrDir, "docs/decisions");
  assert.match(problemsOf({ ...minimal, poc: { adrDir: "../out" } }), /poc\.adrDir/);
  assert.match(problemsOf({ ...minimal, poc: { dir: "x" } }), /poc\.dir/);
});
