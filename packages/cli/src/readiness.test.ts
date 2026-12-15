import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { type Candidate, discoverCommands, type ProjectCommands } from "./command-discovery.ts";
import { type EvalSet, readEvalSet } from "./eval-set.ts";
import {
  type Attempt,
  assessProject,
  type CommandResult,
  type Executor,
  evidenceOf,
  inspectRepository,
  missingProgram,
  outcomeOf,
  parseReadinessFile,
  protectedPathsOf,
  type ReadinessFile,
  runProject,
  verdictOf,
} from "./readiness.ts";
import type { Project, StackFile } from "./stack.ts";
import { detectStacks, type RepoView, repoViewOf } from "./stack-detect.ts";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const workDir = mkdtempSync(join(tmpdir(), "okloom-readiness-test-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

function attempt(exitCode: number | null, extra: Partial<Attempt> = {}): Attempt {
  return {
    exitCode,
    signal: null,
    timedOut: false,
    spawnError: null,
    durationMs: 10,
    outputTail: "",
    ...extra,
  };
}

function candidate(
  stage: Candidate["stage"],
  command: string,
  categories: Candidate["categories"],
): Candidate {
  return {
    command,
    stage,
    categories,
    sources: [{ kind: "scripts", file: "package.json", detail: "x" }],
    note: null,
  };
}

function write(root: string, path: string, content = "x"): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

const quiet = (): void => {};
const noTracked = (): Set<string> => new Set();

test("outcomeOf と verdictOf：1 回の分類と、繰り返した結果のまとめ", () => {
  assert.equal(outcomeOf(attempt(0)), "pass");
  assert.equal(outcomeOf(attempt(1)), "fail");
  assert.equal(outcomeOf(attempt(127)), "missing");
  assert.equal(outcomeOf(attempt(9009)), "missing");
  assert.equal(outcomeOf(attempt(null, { spawnError: "ENOENT" })), "missing");
  assert.equal(outcomeOf(attempt(null, { timedOut: true, signal: "SIGTERM" })), "timeout");
  assert.equal(verdictOf(["pass", "pass", "pass"]), "pass");
  assert.equal(verdictOf(["fail", "fail"]), "fail");
  assert.equal(verdictOf(["pass", "fail", "pass"]), "flaky");
  assert.equal(verdictOf(["timeout", "fail"]), "flaky");
  assert.equal(verdictOf([]), "skipped");
});

test("evidenceOf：作られたか変わったファイルを、直下のディレクトリかファイルにまとめる", () => {
  const before = new Map([
    ["src/a.ts", "1:1"],
    ["report.txt", "1:1"],
  ]);
  const after = new Map([
    ["src/a.ts", "1:1"],
    ["report.txt", "2:2"],
    ["test-results/.last-run.json", "1:2"],
    ["test-results/x/trace.zip", "1:2"],
    ["golden/out.txt", "1:2"],
    ["tsconfig.tsbuildinfo", "1:2"],
    // E2E の前のビルドの出力は証拠にしない（M7 #234）
    ["dist/main.js", "1:2"],
    ["build/app.js", "1:2"],
    ["e2e-results/build/log.txt", "1:2"],
    // Flutter と Gradle がビルドで作るものも証拠にしない（M7 #235）
    [".dart_tool/package_config.json", "1:2"],
    ["android/.gradle/x.bin", "1:2"],
    ["android/local.properties", "1:2"],
    ["ios/Flutter/Generated.xcconfig", "1:2"],
  ]);
  const tracked = new Set([
    "golden/out.txt",
    "android/app/build.gradle.kts",
    "ios/Runner/Info.plist",
  ]);
  assert.deepEqual(evidenceOf(before, after, tracked), [
    "e2e-results/",
    "report.txt",
    "test-results/",
  ]);
});

test("runProject：setup が落ちたら check と E2E を動かさない", async () => {
  const calls: string[] = [];
  const execute: Executor = async (command) => {
    calls.push(command);
    return attempt(command === "npm ci" ? 1 : 0);
  };
  const results = await runProject(
    {
      path: ".",
      candidates: [
        candidate("setup", "npm ci", ["install"]),
        candidate("setup", "npm run e2e:install", ["setup"]),
        candidate("check", "npm run check", ["check"]),
      ],
      excluded: [],
      notes: [],
    },
    workDir,
    { runs: 3, timeoutMs: 1000, execute, progress: quiet, tracked: noTracked },
  );
  assert.deepEqual(calls, ["npm ci"]);
  assert.deepEqual(
    results.map((r) => [r.command, r.verdict, r.reason]),
    [
      ["npm ci", "fail", null],
      ["npm run e2e:install", "skipped", "setup の npm ci が通らなかった"],
      ["npm run check", "skipped", "setup の npm ci が通らなかった"],
    ],
  );
});

test("runProject：1 巡ずつ繰り返し、不安定・コマンドがない・時間切れを見分け、E2E の 1 回目で証拠を拾う", async () => {
  const dir = join(workDir, "run");
  mkdirSync(dir);
  write(dir, "src/app.ts");
  const calls: string[] = [];
  const execute: Executor = async (command, cwd) => {
    calls.push(command);
    const round = calls.filter((c) => c === command).length;
    if (command === "lint") return attempt(9009);
    if (command === "test") return attempt(round === 2 ? 1 : 0);
    if (command === "slow") return attempt(null, { timedOut: true });
    if (command === "e2e") {
      write(cwd, `out/run-${round}.txt`);
      write(cwd, ".pytest_cache/v");
      return attempt(0);
    }
    return attempt(0);
  };
  const results = await runProject(
    {
      path: ".",
      candidates: [
        candidate("check", "lint", ["lint"]),
        candidate("check", "test", ["test"]),
        candidate("check", "slow", ["type"]),
        candidate("e2e", "e2e", ["e2e"]),
      ],
      excluded: [],
      notes: [],
    },
    dir,
    { runs: 3, timeoutMs: 1000, execute, progress: quiet, tracked: noTracked },
  );
  assert.deepEqual(calls, [
    "lint",
    "test",
    "slow",
    "e2e",
    "test",
    "slow",
    "e2e",
    "test",
    "slow",
    "e2e",
  ]);
  assert.deepEqual(
    results.map((r) => [r.command, r.verdict, r.outcomes, r.evidence]),
    [
      ["lint", "missing", ["missing"], []],
      ["test", "flaky", ["pass", "fail", "pass"], []],
      ["slow", "timeout", ["timeout", "timeout", "timeout"], []],
      ["e2e", "pass", ["pass", "pass", "pass"], ["out/"]],
    ],
  );
});

const nodeProject: Project = {
  path: "app",
  stacks: [
    {
      ecosystem: "node",
      runtime: null,
      language: { name: "typescript", version: { status: "unknown" }, evidence: [] },
      packageManager: { name: { status: "unknown" }, version: { status: "unknown" } },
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
};

function result(
  c: Candidate,
  verdict: CommandResult["verdict"],
  evidence: string[] = [],
): CommandResult {
  return { ...c, verdict, outcomes: [], attempts: [], evidence, reason: null };
}

const emptyView: RepoView = { files: ["app/package.json", "app/e2e/a.spec.ts"], read: () => null };

const noEvalSet: EvalSet = { dir: ".okloom/evals", exists: false, cases: [] };

test("assessProject：足りないものを準備完了の条件に照らして挙げ、通ったものだけで案を作る", () => {
  const found: ProjectCommands = { path: "app", candidates: [], excluded: [], notes: [] };
  const lint = candidate("check", "npm run lint", ["lint"]);
  const test1 = candidate("check", "npm test", ["test"]);
  const e2e = candidate("e2e", "npm run e2e", ["e2e"]);
  const report = assessProject(
    nodeProject,
    found,
    [result(lint, "pass"), result(test1, "flaky"), result(e2e, "pass")],
    emptyView,
    noEvalSet,
  );
  assert.deepEqual(
    report.gaps.map((g) => g.kind),
    [
      "install-missing",
      "check-category-missing",
      "flaky",
      "e2e-no-evidence",
      "eval-set-missing",
      "tests-missing",
      "config-invalid",
    ],
  );
  assert.match(report.gaps[1]?.message ?? "", /型チェック・フォーマットの確認/);
  assert.deepEqual(report.criteria, {
    checkPasses: false,
    e2ePasses: false,
    evalSet: false,
  });
  assert.deepEqual(report.config, {
    version: 1,
    setup: [],
    check: { commands: ["npm run lint"] },
    e2e: { commands: ["npm run e2e"], evidence: [], tests: ["e2e/"] },
    protectedPaths: ["e2e/", "package.json"],
    issueLabels: ["okloom"],
    maxFailures: 3,
    approval: { maxChangedFiles: 10, maxChangedLines: 300 },
    profile: "agile",
  });
  assert.match(report.configProblems.join("\n"), /e2e\.evidence/);

  const none = assessProject(nodeProject, found, [], emptyView, noEvalSet);
  assert.deepEqual(
    none.gaps.map((g) => g.kind),
    [
      "install-missing",
      "check-missing",
      "e2e-missing",
      "eval-set-missing",
      "tests-missing",
      "config-invalid",
    ],
  );
  const failing = assessProject(
    nodeProject,
    found,
    [result(candidate("check", "npm run check", ["check"]), "fail"), result(e2e, "timeout")],
    emptyView,
    {
      dir: ".okloom/evals",
      exists: true,
      cases: [{ id: "broken", case: null, problems: ["case.json: ありません"] }],
    },
  );
  assert.deepEqual(
    failing.gaps.map((g) => g.kind),
    [
      "install-missing",
      "check-not-passing",
      "e2e-not-passing",
      "eval-set-invalid",
      "tests-missing",
      "config-invalid",
    ],
  );
});

type HandConfig = {
  setup: string[];
  check: { commands: string[] };
  e2e: { commands: string[]; evidence: string[]; tests: string[] };
  tests?: string[];
  protectedPaths: string[];
  issueLabels: string[];
  maxFailures: number;
  approval: unknown;
  profile?: string;
};

test("examples の 2 つ：すべて通ったときの案が、手で書いた設定と同じになる（違うところは理由がある）", async () => {
  const view = repoViewOf(repoRoot);
  const stackFile: StackFile = {
    version: 1,
    detectedAt: "2026-12-11T00:00:00.000Z",
    confirmedAt: "2026-12-11T00:00:00.000Z",
    projects: detectStacks(view).projects,
    warnings: [],
  };
  const found = discoverCommands(view, stackFile);
  // 本物の道具の代わりに、E2E が実際に作るファイル（Playwright の test-results/ と screenshots/、pytest の JUnit XML と
  // キャッシュ）を作る。動かすことそのものは init.e2e.test.ts と gate.samples.e2e.test.ts で確かめる
  const execute: Executor = async (command, cwd) => {
    if (command === "npm run e2e") write(cwd, "test-results/.last-run.json", "{}");
    if (command === "npm run screenshot") {
      write(cwd, "test-results/.last-run.json", '{"status":"passed"}');
      write(cwd, "screenshots/empty.png");
    }
    if (command.includes("--junitxml=e2e-results/junit.xml")) {
      write(cwd, "e2e-results/junit.xml", "<testsuites/>");
      write(cwd, ".pytest_cache/v/cache/lastfailed", "{}");
    }
    return attempt(0);
  };
  for (const path of ["examples/web-ts", "examples/cli-py"]) {
    const project = stackFile.projects.find((p) => p.path === path);
    const commands = found.find((p) => p.path === path);
    assert.ok(project !== undefined && commands !== undefined, path);
    const dir = join(workDir, path);
    mkdirSync(dir, { recursive: true });
    const results = await runProject(commands, dir, {
      runs: 2,
      timeoutMs: 1000,
      execute,
      progress: quiet,
      tracked: noTracked,
    });
    // 評価セットは、このリポジトリの examples に置いた本物のもの（M3 #95）。CI の checkout は shallow で
    // 事例のベースのコミットがないことがあるので、コミットがあるかは見ない（eval-set.test.ts で確かめる）
    const evalSet = readEvalSet(join(repoRoot, path), () => true);
    const report = assessProject(project, commands, results, view, evalSet);
    const hand: HandConfig = JSON.parse(
      readFileSync(join(repoRoot, path, ".okloom", "config.json"), "utf8"),
    );
    assert.deepEqual(report.configProblems, [], path);
    assert.deepEqual(report.criteria, {
      checkPasses: true,
      e2ePasses: true,
      evalSet: true,
    });
    assert.deepEqual(report.config.setup, hand.setup, path);
    assert.deepEqual(report.config.check, hand.check, path);
    assert.deepEqual(report.config.e2e.commands, hand.e2e.commands, path);
    assert.deepEqual([...report.config.e2e.evidence].sort(), [...hand.e2e.evidence].sort(), path);
    assert.deepEqual(report.config.e2e.tests, hand.e2e.tests, path);
    // 単体テストなどの置き場所（M6 #222）。web-ts は check の node --test のワイルドカード、cli-py は pytest の引数
    assert.deepEqual(report.config.tests, hand.tests, path);
    assert.equal(report.tests?.found[0]?.basis, "command", path);
    assert.deepEqual(
      [...report.config.protectedPaths].sort(),
      [...hand.protectedPaths].sort(),
      path,
    );
    // 不合格の上限と承認判定の規則は、コマンドを動かしても決まらないので既定値を入れる（M3 #107）。手で書いた設定と同じ
    assert.equal(report.config.maxFailures, hand.maxFailures, path);
    assert.deepEqual(report.config.approval, hand.approval, path);
    // プロファイルも決まらないので既定の agile を書く（M5 #166）。手で書いた設定は書いていない（既定の agile）
    assert.equal(report.config.profile, hand.profile ?? "agile", path);
    // 違うところ：ラベル（example:* はこのリポジトリでサンプルを分けるためのもの）は既定の okloom だけにする
    assert.deepEqual(report.config.issueLabels, ["okloom"]);
    assert.ok(hand.issueLabels.includes("okloom"));
    assert.deepEqual(
      Object.keys(hand).filter((k) => !(k in report.config)),
      [],
      path,
    );
    assert.deepEqual(
      report.gaps.map((g) => g.kind),
      [],
      path,
    );
  }
  const cliPy = found.find((p) => p.path === "examples/cli-py");
  assert.match(
    cliPy?.candidates.find((c) => c.stage === "e2e")?.note ?? "",
    /--junitxml/,
    "手で書いた設定の --junitxml は、E2E の証拠を出させるために Okloom が足したもの",
  );
});

test("protectedPathsOf：E2E のテストのディレクトリと、依存・版・道具の設定のファイル", () => {
  const view: RepoView = {
    files: [
      "svc/package.json",
      "svc/yarn.lock",
      "svc/.nvmrc",
      "svc/eslint.config.mjs",
      "svc/vitest.config.ts",
      "svc/README.md",
      "svc/src/index.ts",
      "svc/tests/e2e/a.test.ts",
      "svc/tests/e2e/fixtures/e2e/b.json",
      "svc/src/config/tsconfig.json",
      // 入れ子のプロジェクトの E2E は、そのプロジェクトのもの
      "svc/tools/gen/package.json",
      "svc/tools/gen/e2e/c.test.ts",
    ],
    read: () => null,
  };
  assert.deepEqual(protectedPathsOf(view, "svc"), [
    "tests/e2e/",
    ".nvmrc",
    "eslint.config.mjs",
    "package.json",
    "vitest.config.ts",
    "yarn.lock",
  ]);
  // Flutter のアプリ（M7 #235）：依存の定義と lock、lint の設定
  const flutter: RepoView = {
    files: [
      "pubspec.yaml",
      "pubspec.lock",
      "analysis_options.yaml",
      "lib/main.dart",
      "e2e/run.dart",
      "e2e/flows/01.yaml",
    ],
    read: () => null,
  };
  assert.deepEqual(protectedPathsOf(flutter, "."), [
    "e2e/",
    "analysis_options.yaml",
    "pubspec.lock",
    "pubspec.yaml",
  ]);
});

test("parseReadinessFile：後の段が頼る項目の形を確かめる", () => {
  const file: ReadinessFile = {
    version: 2,
    generatedAt: "2026-12-11T00:00:00.000Z",
    stackConfirmedAt: "2026-12-11T00:00:00.000Z",
    location: { kind: "worktree", commit: "abc", uncommittedChanges: false },
    runs: 3,
    timeoutSeconds: 600,
    projects: [
      assessProject(
        nodeProject,
        { path: "app", candidates: [], excluded: [], notes: [] },
        [],
        emptyView,
        noEvalSet,
      ),
    ],
  };
  const roundTrip = parseReadinessFile(JSON.parse(JSON.stringify(file)));
  assert.ok(roundTrip.ok);
  assert.deepEqual(roundTrip.value, file);
  const broken = (patch: (v: Record<string, unknown>) => void): string => {
    const value = JSON.parse(JSON.stringify(file));
    patch(value);
    const parsed = parseReadinessFile(value);
    assert.ok(!parsed.ok);
    return parsed.reason;
  };
  assert.match(
    broken((v) => {
      v.version = 1;
    }),
    /^version/,
  );
  assert.match(
    broken((v) => {
      v.location = { kind: "here" };
    }),
    /^location/,
  );
  assert.match(
    broken((v) => {
      (v.projects as Record<string, unknown>[])[0] = {
        ...(v.projects as object[])[0],
        gaps: [{ kind: "x" }],
      };
    }),
    /gaps\[0\]\.kind/,
  );
  assert.match(
    broken((v) => {
      (v.projects as Record<string, unknown>[])[0] = {
        ...(v.projects as object[])[0],
        criteria: {},
      };
    }),
    /criteria/,
  );
  // 版 1（評価セットを判定しない）の形は読まない
  assert.match(
    broken((v) => {
      (v.projects as Record<string, unknown>[])[0] = {
        ...(v.projects as object[])[0],
        criteria: { checkPasses: true, e2ePasses: true, evalSet: "not-checked" },
      };
    }),
    /criteria/,
  );
});

test("missingProgram：先頭のプログラムを PATH から探す（NAME=value と組み込みのコマンドは飛ばす）", () => {
  const bin = join(workDir, "bin");
  const tool = process.platform === "win32" ? "mytool.CMD" : "mytool";
  write(bin, tool, "");
  const env = { PATH: bin, PATHEXT: ".EXE;.CMD" };
  assert.equal(missingProgram("mytool --check", workDir, env), null);
  assert.equal(missingProgram("CI=1 FOO=bar mytool", workDir, env), null);
  assert.equal(missingProgram("echo hi", workDir, env), null);
  assert.equal(missingProgram("no-such-tool lint", workDir, env), "no-such-tool");
  assert.equal(missingProgram("./bin/mytool", workDir, env), null);
  assert.equal(missingProgram("./bin/nothing", workDir, env), "./bin/nothing");
});

test("inspectRepository：別の書き方のパス（リンク・Windows の短い名前）でも、リポジトリの中の位置を git から求める", () => {
  const repo = join(workDir, "inspect-repo");
  write(repo, "sub/package.json", "{}");
  const run = (args: string[]) => spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  run(["init", "--quiet"]);
  run(["-c", "user.name=t", "-c", "user.email=t@example.invalid", "add", "-A"]);
  run(["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "-m", "x"]);
  const link = join(workDir, "inspect-link");
  symlinkSync(repo, link, "junction");
  for (const [root, expected] of [
    [link, "."],
    [join(link, "sub"), "sub"],
  ] as const) {
    const info = inspectRepository(root);
    assert.ok(info.ok, root);
    assert.equal(info.rootInRepo, expected, root);
    assert.equal(info.uncommittedChanges, false);
  }
});

test("runProject と assessProject：この機械で動かせない OS の E2E は動かさず、設定の案の e2e.platforms に入れる（M7 #235）", async () => {
  const calls: string[] = [];
  const execute: Executor = async (command) => {
    calls.push(command);
    if (command.endsWith("android")) write(workDir, "mobile-out/android/shot.png");
    return attempt(0);
  };
  const android = {
    ...candidate("e2e", "dart run tool/e2e.dart android", ["e2e"]),
    platform: "android" as const,
  };
  const ios = {
    ...candidate("e2e", "dart run tool/e2e.dart ios", ["e2e"]),
    platform: "ios" as const,
  };
  const check = candidate("check", "flutter test", ["test"]);
  const found: ProjectCommands = {
    path: ".",
    candidates: [check, android, ios],
    excluded: [],
    notes: [],
  };
  const results = await runProject(found, workDir, {
    runs: 1,
    timeoutMs: 1000,
    execute,
    progress: quiet,
    tracked: noTracked,
    platformReason: (p) => (p === "ios" ? "iOS のシミュレーターは macOS でだけ動きます" : null),
  });
  assert.deepEqual(calls, ["flutter test", "dart run tool/e2e.dart android"]);
  assert.deepEqual(
    results.map((r) => [r.command, r.verdict, r.unverifiedPlatform ?? null]),
    [
      ["flutter test", "pass", null],
      ["dart run tool/e2e.dart android", "pass", null],
      ["dart run tool/e2e.dart ios", "skipped", "iOS のシミュレーターは macOS でだけ動きます"],
    ],
  );
  const report = assessProject(
    { ...nodeProject, path: "." },
    found,
    results,
    { files: [], read: () => null },
    noEvalSet,
  );
  assert.ok(report.gaps.some((g) => g.kind === "e2e-platform-unverified"));
  assert.equal(report.criteria.e2ePasses, true);
  assert.deepEqual(report.config.e2e.commands, []);
  assert.deepEqual(report.config.e2e.platforms, {
    android: { commands: ["dart run tool/e2e.dart android"] },
    ios: { commands: ["dart run tool/e2e.dart ios"] },
  });
  assert.ok(
    !report.configProblems.some((p) => p.includes("e2e")),
    report.configProblems.join("\n"),
  );
});
