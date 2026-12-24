import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { type Candidate, discoverCommands, type ProjectCommands } from "./command-discovery.ts";
import { type EvalSet, readEvalSet } from "./eval-set.ts";
import {
  type Attempt,
  assessProject,
  attemptTimeOf,
  type CommandResult,
  type Executor,
  evidenceOf,
  inspectRepository,
  markUnwritten,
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
      undecided: [],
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
      undecided: [],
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
  const found: ProjectCommands = {
    path: "app",
    candidates: [],
    excluded: [],
    undecided: [],
    notes: [],
  };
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
  assert.match(
    none.gaps.find((g) => g.kind === "e2e-missing")?.message ?? "",
    /okloom init --first-e2e/,
    "作り方を案内する（#432）",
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
        { path: "app", candidates: [], excluded: [], undecided: [], notes: [] },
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
    undecided: [],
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

const unknownProject: Project = {
  path: ".",
  stacks: [],
  databases: [],
  cloud: [],
  desktop: [],
  mobile: [],
  workspaces: ["parts/app"],
  unsupported: ["go.work"],
};

/** 動かすとファイルを書く偽の実行。writes はコマンドごとの、書くファイル */
function writing(dir: string, writes: Record<string, readonly string[]>): Executor {
  let n = 0;
  return async (command) => {
    for (const path of writes[command] ?? []) write(dir, path, `${"x".repeat(++n)}`);
    return attempt(0);
  };
}

test("証拠（#409）：中のディレクトリでも見分け、キャッシュの印のある場所と、setup・check も書く場所は数えない", async () => {
  const dir = mkdtempSync(join(workDir, "loose-"));
  const commands = [candidate("check", "foo test", ["test"]), candidate("e2e", "foo e2e", ["e2e"])];
  const options = {
    runs: 2,
    timeoutMs: 1000,
    progress: quiet,
    tracked: () => new Set(["parts/app/main.foo", "parts/app/tests/a.foo"]),
    unknownLanguage: true,
  };
  const found = { path: ".", candidates: commands, excluded: [], undecided: [], notes: [] };
  const [, clear] = await runProject(found, dir, {
    ...options,
    execute: writing(dir, {
      "foo test": ["target/CACHEDIR.TAG", "target/a", "parts/app/tmp/log"],
      "foo e2e": [
        "target/b",
        "parts/app/tmp/log",
        "parts/app/bin/x",
        "parts/app/results/shots/1.png",
      ],
    }),
  });
  assert.deepEqual(clear?.evidence, ["parts/app/results/"]);
  assert.equal(clear?.evidenceCandidates, undefined);

  // check も同じ場所に書くと見分けられないので、候補だけを示し、場所が決まっていないと伝える
  const both = mkdtempSync(join(workDir, "loose-both-"));
  const execute = writing(both, { "foo test": ["results/a"], "foo e2e": ["results/a"] });
  const results = await runProject(found, both, { ...options, execute });
  assert.deepEqual(results[1]?.evidence, []);
  assert.deepEqual(results[1]?.evidenceCandidates, ["results/"]);
  const report = assessProject(unknownProject, found, results, emptyView, noEvalSet);
  const gap = report.gaps.find((g) => g.kind === "e2e-no-evidence");
  assert.match(gap?.message ?? "", /通ったが、証拠の場所が決まっていない.*results\//);

  // 人が場所を書けば、E2E の後に変わったものだけを証拠にする
  const human = await runProject(
    {
      ...found,
      candidates: [
        commands[0] as Candidate,
        { ...(commands[1] as Candidate), evidence: ["results", "none/"] },
      ],
    },
    both,
    { ...options, execute },
  );
  assert.deepEqual(human[1]?.evidence, ["results/"]);
  assert.deepEqual(human[1]?.evidenceMissing, ["none/"]);
});

test("種類を決めていないコマンドが残っていれば、check が通っても条件を満たさず、書き方を示す（#409）", () => {
  const passed: CommandResult = {
    ...candidate("check", "foo test", ["test"]),
    verdict: "pass",
    outcomes: ["pass"],
    attempts: [],
    evidence: [],
    reason: null,
  };
  const undecided = (required: boolean) => [
    { command: "foo lint-all", sources: [], suggested: null, blocked: null, required },
  ];
  const assess = (required: boolean) =>
    assessProject(
      unknownProject,
      { path: ".", candidates: [passed], excluded: [], undecided: undecided(required), notes: [] },
      [passed],
      emptyView,
      noEvalSet,
    );
  const left = assess(true);
  assert.equal(left.criteria.checkPasses, false);
  assert.equal(left.gaps[0]?.kind, "commands-undecided");
  assert.match(
    left.gaps[0]?.message ?? "",
    /foo lint-all.*stack\.json.*--confirm のやり直しは要らない/,
  );
  assert.match(left.gaps.find((g) => g.kind === "e2e-missing")?.message ?? "", /"stage":"e2e"/);
  assert.equal(assess(false).criteria.checkPasses, true);
});

test("保護の案（#409）：まとめの印・部品の印・依存の定義と、名前が E2E のファイルとディレクトリを入れる", () => {
  const files = [
    "go.work",
    "go.sum",
    "main.foo",
    "parts/app/go.mod",
    "parts/app/tests/login_e2e_test.foo",
    "parts/app/tests/unit.foo",
    "App.E2ETests/Login.foo",
    "docs/e2e.md",
    "e2e-results/a.foo",
    ".github/e2e.foo",
    "web/package.json",
    "web/e2e/a.ts",
  ];
  const view: RepoView = { files, read: () => null };
  assert.deepEqual(protectedPathsOf(view, ".", unknownProject), [
    "App.E2ETests/",
    "parts/app/tests/login_e2e_test.foo",
    "go.sum",
    "go.work",
    "parts/app/go.mod",
  ]);
});

/** E2E を runs 回動かす。once は 1 回目だけ作るもの（使い回すビルドの出力）、always は毎回同じ中身で書くもの */
async function e2eOf(
  tracked: readonly string[],
  files: { once?: readonly string[]; always?: readonly string[] },
  runs = 2,
  human?: readonly string[],
): Promise<{ result: CommandResult; dir: string }> {
  const dir = mkdtempSync(join(workDir, "places-"));
  for (const path of tracked) write(dir, path);
  const e2e = candidate("e2e", "foo e2e", ["e2e"]);
  const [result] = await runProject(
    {
      path: ".",
      candidates: [human === undefined ? e2e : { ...e2e, evidence: human }],
      excluded: [],
      undecided: [],
      notes: [],
    },
    dir,
    {
      runs,
      timeoutMs: 1000,
      progress: quiet,
      tracked: () => new Set(tracked),
      unknownLanguage: true,
      execute: async () => {
        for (const path of files.once ?? []) if (!existsSync(join(dir, path))) write(dir, path);
        for (const path of files.always ?? []) write(dir, path);
        return attempt(0);
      },
    },
  );
  assert.ok(result !== undefined);
  return { result, dir };
}

const MOBILE_TRACKED = [
  "pubspec.yaml",
  "android/build.gradle.kts",
  "android/gradle/wrapper/gradle-wrapper.properties",
  "ios/Runner/AppDelegate.swift",
];
const ANDROID_BUILD = [
  "android/gradle/wrapper/gradle-wrapper.jar",
  "android/gradlew",
  "android/gradlew.bat",
];
const IOS_BUILD = ["ios/Pods/Manifest.lock", "ios/.symlinks/plugins/a"];

test("証拠（#409）：E2E の中のビルドが追跡しているディレクトリに作るものは、証拠にも候補にもしない", async () => {
  for (const once of [ANDROID_BUILD, IOS_BUILD]) {
    const { result } = await e2eOf(MOBILE_TRACKED, { once, always: ["e2e-results/a.png"] });
    assert.deepEqual(result.evidence, ["e2e-results/"]);
    assert.equal(result.evidenceCandidates, undefined);

    // 毎回書き直すビルドでも、直下に結果があれば直下だけにする
    const rebuilt = await e2eOf(MOBILE_TRACKED, { always: [...once, "e2e-results/a.png"] });
    assert.deepEqual(rebuilt.result.evidence, ["e2e-results/"]);

    // 結果を書かない E2E は、ビルドの出力があっても「証拠がある」にならない
    const none = await e2eOf(MOBILE_TRACKED, { once });
    assert.deepEqual(none.result.evidence, []);
    assert.equal(none.result.evidenceCandidates, undefined);
    const found = {
      path: ".",
      candidates: [none.result],
      excluded: [],
      undecided: [],
      notes: [],
    };
    const report = assessProject(unknownProject, found, [none.result], emptyView, noEvalSet);
    assert.equal(report.criteria.e2ePasses, false);
    assert.match(
      report.gaps.find((g) => g.kind === "e2e-no-evidence")?.message ?? "",
      /証拠（結果のファイル・スクリーンショットなど）を出力しない/,
    );
  }
});

test("証拠（#409）：直下のものが全部、一度だけ作るビルドの出力なら、中の毎回書かれる場所を見る", async () => {
  const { result } = await e2eOf(["parts/app/main.foo"], {
    once: ["out/lib", "parts/app/native/lib"],
    always: ["parts/app/results/a.txt"],
  });
  assert.deepEqual(result.evidence, ["parts/app/results/"]);
});

test("証拠（#409）：1 回しか動かさなければ、中の場所は案にせず、候補として人に決めてもらう", async () => {
  const tracked = ["parts/app/main.foo"];
  const { result } = await e2eOf(tracked, { always: ["parts/app/results/a.txt"] }, 1);
  assert.deepEqual(result.evidence, []);
  assert.deepEqual(result.evidenceCandidates, ["parts/app/results/"]);
  const found = { path: ".", candidates: [result], excluded: [], undecided: [], notes: [] };
  assert.match(
    assessProject(unknownProject, found, [result], emptyView, noEvalSet).gaps.find(
      (g) => g.kind === "e2e-no-evidence",
    )?.message ?? "",
    /証拠の場所が決まっていない.*parts\/app\/results\/.*--runs を 2 以上/,
  );
  const direct = await e2eOf(tracked, { always: ["results/a.txt"] }, 1);
  assert.deepEqual(direct.result.evidence, ["results/"], "直下の場所は、1 回でも案にする");
});

test("markUnwritten（#409）：中身も時刻も前と同じに書き直しても見分け、触らなければ書かれたことにしない", () => {
  const dir = mkdtempSync(join(workDir, "marks-"));
  for (const path of ["a/same", "b/kept", "c/gone", "d/old"]) write(dir, path);
  const before = statSync(join(dir, "a/same"));
  const rewritten = markUnwritten(dir, ["a/", "b/", "c/", "d/", "e/"]);
  // 時刻の粗いファイルシステムで、前の回と同じ時刻になった場合
  write(dir, "a/same");
  utimesSync(join(dir, "a/same"), before.atime, before.mtime);
  rmSync(join(dir, "c/gone"));
  write(dir, "d/new");
  assert.deepEqual([...rewritten()], ["a/", "d/"]);
});

test("証拠（#409）：人が書いた場所は、名前や場所で除かず、書かれたかだけを見る", async () => {
  const { result } = await e2eOf(
    ["parts/app/main.foo"],
    { always: ["parts/app/bin/report.txt", "parts/app/report.xml"] },
    1,
    ["parts/app/bin", "parts/app/report.xml", "none/"],
  );
  assert.deepEqual(result.evidence, ["parts/app/bin/", "parts/app/report.xml"]);
  assert.deepEqual(result.evidenceMissing, ["none/"]);
});

test("assessProject：既定と違う時間の上限で確かめたら、設定の案に同じ秒を入れる。既定なら書かない（#410）", () => {
  const found: ProjectCommands = {
    path: "app",
    candidates: [],
    excluded: [],
    undecided: [],
    notes: [],
  };
  const draft = (timeoutSeconds?: number) =>
    assessProject(nodeProject, found, [], emptyView, noEvalSet, undefined, timeoutSeconds).config;
  assert.equal("commandTimeoutSeconds" in draft(), false);
  assert.equal("commandTimeoutSeconds" in draft(600), false);
  assert.equal(draft(1800).commandTimeoutSeconds, 1800);
  assert.equal(draft(60).commandTimeoutSeconds, 60);
});

test("attemptTimeOf：案に入れたコマンドの、いちばん長かった回を足す。check は 2 回分（#410）", () => {
  const timed = (
    c: Candidate,
    verdict: CommandResult["verdict"],
    durations: readonly number[],
  ): CommandResult => ({
    ...result(c, verdict, c.stage === "e2e" ? ["out/"] : []),
    attempts: durations.map((durationMs) => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      spawnError: null,
      durationMs,
      outputTail: "",
    })),
  });
  const found: ProjectCommands = {
    path: "app",
    candidates: [],
    excluded: [],
    undecided: [],
    notes: [],
  };
  const report = assessProject(
    nodeProject,
    found,
    [
      timed(candidate("setup", "npm ci", []), "pass", [1000]),
      timed(candidate("check", "npm test", ["test"]), "pass", [20, 30, 10]),
      timed(candidate("check", "npm run lint", ["lint"]), "fail", [500]),
      timed(candidate("e2e", "npm run e2e", ["e2e"]), "pass", [400, 300]),
    ],
    emptyView,
    noEvalSet,
  );
  assert.equal(attemptTimeOf(report), 1000 + 2 * 30 + 400);
});
