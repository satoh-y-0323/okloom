import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { validateConfig } from "./config.ts";
import {
  type E2eRun,
  expandUserPath,
  type FirstE2eDeclaration,
  firstE2eChangeProblems,
  firstE2eWorkerSection,
  parseFirstE2eDeclaration,
  productionProblems,
  snapshotUserData,
  userDataChanges,
  verifyFirstE2e,
} from "./first-e2e.ts";
import {
  type Breakage,
  breakageProblem,
  checkFirstE2e,
  judgeBreak,
  parseBreakages,
} from "./first-e2e-check.ts";
import type { openSandbox } from "./sandbox.ts";
import type { Project } from "./stack.ts";
import { declaration as declarationText } from "./testing/first-e2e-fixture.ts";
import { makeOutside } from "./testing/outside-link.ts";

const dir = mkdtempSync(join(tmpdir(), "okloom-first-e2e-unit-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function parsed(overrides: Readonly<Record<string, unknown>> = {}): FirstE2eDeclaration {
  const result = parseFirstE2eDeclaration(declarationText(overrides));
  assert.ok(result.ok, result.ok ? "" : result.problems.join("\n"));
  return result.value;
}

function problemsOf(overrides: Readonly<Record<string, unknown>>): string {
  const result = parseFirstE2eDeclaration(declarationText(overrides));
  return result.ok ? "" : result.problems.join("\n");
}

test("宣言：振る舞いがない・起動の確かめしかない・外に出るパスは認めない", () => {
  assert.match(problemsOf({ behaviors: [] }), /起動の確かめだけでは E2E と認めません/);
  assert.match(
    problemsOf({ behaviors: [{ behavior: "起動する", test: "starts" }] }),
    /startup のテストを behaviors に書けません/,
  );
  assert.match(problemsOf({ directory: "../x/" }), /プロジェクトの中の相対パス/);
  assert.match(problemsOf({ junit: "C:\\x.xml" }), /プロジェクトの中の相対パス/);
  assert.match(problemsOf({ platforms: ["beos"] }), /platforms は/);
  assert.equal(parsed({ junit: null }).junit, null);
});

test("変えたファイル：いまある依存の定義ファイルは変えさせず、新しいものは E2E のディレクトリの中だけ", () => {
  const check = (changed: string[], appChanges: unknown[] = [], tests: string[] = []) =>
    firstE2eChangeProblems({
      declaration: parsed({ appChanges }),
      projectPath: "app",
      changed,
      baseFiles: ["app/package.json", "app/src/main.js", "app/src/main.test.js", "app/checks/a.js"],
      tests,
    });
  assert.deepEqual(
    check(["app/first-e2e/package.json", "app/first-e2e/a.js", "app/okloom-first-e2e.json"]),
    [],
  );
  assert.match(
    check(["app/package.json"], [{ path: "package.json", reason: "要る" }]).join(),
    /依存の定義ファイル app\/package\.json を変えています/,
  );
  assert.match(check(["app/tools/package.json"]).join(), /の外に作っています/);
  assert.match(check(["app/src/main.js"]).join(), /宣言の appChanges にありません/);
  assert.deepEqual(check(["app/src/main.js"], [{ path: "src/main.js", reason: "要る" }]), []);
  // 新しいディレクトリの外に置いたファイルも、宣言がなければ止める（追加・書き換え・削除は同じ一覧に入る）
  assert.match(check(["app/conftest.py"]).join(), /宣言の appChanges にありません/);
  // いまあるテストは、宣言があっても変えさせない。新しく足すのは宣言があれば通す
  const test = (path: string, tests: string[] = []) =>
    check([`app/${path}`], [{ path, reason: "要る" }], tests).join();
  assert.match(test("src/main.test.js"), /いまあるテスト app\/src\/main\.test\.js/);
  assert.match(test("checks/a.js", ["checks/"]), /いまあるテスト app\/checks\/a\.js/);
  assert.equal(test("checks/a.js"), "");
  assert.equal(test("src/new.test.js"), "");
  assert.match(check([], [{ path: "src/main.js", reason: "要る" }]).join(), /変わっていません/);
  assert.match(
    firstE2eChangeProblems({
      declaration: parsed(),
      projectPath: ".",
      changed: [],
      baseFiles: ["first-e2e/old.js"],
      tests: [],
    }).join(),
    /ベースにもうあります/,
  );
});

test("本番に触れるコマンドの宣言は動かさない", () => {
  assert.match(productionProblems(parsed({ command: "npm publish" }), []).join(), /npm publish/);
  assert.deepEqual(productionProblems(parsed(), []), []);
});

test("利用者のデータ：環境変数と ~ を開き、変わったことを名前・大きさ・時刻だけで見つける", () => {
  assert.equal(expandUserPath("%APPDATA%/x", { APPDATA: "/data" }), "/data/x");
  assert.equal(expandUserPath("$NOPE/x", {}), null);
  const env = { DATA: dir };
  const before = snapshotUserData(["$DATA"], env);
  assert.deepEqual(before.problems, []);
  writeFileSync(join(dir, "note.txt"), "x");
  assert.equal(userDataChanges(before.state, snapshotUserData(["$DATA"], env).state), 1);
  // ほかの OS の場所は飛ばすが、この機械の場所が 1 つもなければ確かめられない
  assert.deepEqual(snapshotUserData(["$DATA", "%NOPE%/x"], env).problems, []);
  assert.match(snapshotUserData(["%NOPE%/x"], env).problems.join(), /この機械/);
  assert.match(snapshotUserData(["~"], env).problems.join(), /使えません/);
});

const run = (cases: E2eRun["cases"]): E2eRun => ({
  passed: false,
  label: "落ちる",
  cases,
  outputTail: "",
  userData: [],
});

test("壊した結果：起動のテストが通り、狙ったテストが落ちたときだけ「落ちた」とする", () => {
  const d = parsed();
  const judge = (start: "pass" | "fail", target: "pass" | "fail" | "skipped") =>
    judgeBreak(
      d,
      "adds a memo",
      run([
        { name: "starts", outcome: start },
        { name: "adds a memo", outcome: target },
      ]),
    ).outcome;
  assert.equal(judge("pass", "fail"), "caught");
  assert.equal(judge("pass", "pass"), "survived");
  assert.equal(judge("fail", "fail"), "invalid");
  assert.equal(judge("pass", "skipped"), "invalid");
  assert.equal(judgeBreak(d, "adds a memo", run(null)).outcome, "invalid");
});

test("壊し方の案：アプリのファイルの、ちょうど 1 か所だけに当てる", () => {
  const good: Breakage = {
    test: "adds a memo",
    path: "src/app.js",
    original: "a + b",
    replacement: "a",
    reason: "足さない",
  };
  const problem = (overrides: Partial<Breakage>, text = "return a + b;", plain = true) =>
    breakageProblem({
      breakage: { ...good, ...overrides },
      declaration: parsed(),
      tracked: new Set(["src/app.js", "first-e2e/run.mjs", "package.json", ".okloom/config.json"]),
      isTest: () => false,
      deny: [],
      plain: () => plain,
      read: () => text,
    });
  assert.equal(problem({}), null);
  assert.match(problem({}, "a + b; a + b") ?? "", /2 か所/);
  assert.match(problem({ path: "../x.js" }) ?? "", /git が管理する/);
  assert.match(problem({}, undefined, false) ?? "", /通常のファイルではない/);
  assert.match(problem({ path: "first-e2e/run.mjs" }) ?? "", /E2E のファイル/);
  assert.match(problem({ path: "package.json" }) ?? "", /依存の定義/);
  assert.match(problem({ path: ".okloom/config.json" }) ?? "", /設定かテスト/);
  assert.match(problem({ replacement: "a + b" }) ?? "", /変わらない/);
  assert.deepEqual(parseBreakages({ breakages: [good, { path: 1 }] }), [good]);
  assert.deepEqual(parseBreakages(null), []);
});

test("動かせないと宣言した E2E は、1 回も動かさずに未確認とする", async () => {
  const config = validateConfig({
    version: 1,
    setup: [],
    check: { commands: ["x"] },
    e2e: { commands: ["x"], evidence: ["out/"] },
    issueLabels: ["okloom"],
  });
  assert.ok(config.ok);
  const never = (): never => {
    throw new Error("動かしてはいけない");
  };
  const result = await checkFirstE2e({
    attempt: 1,
    headCommit: "HEAD",
    sandbox: null as unknown as Awaited<ReturnType<typeof openSandbox>>,
    timeoutMs: never,
    launch: never,
    declaration: parsed({ notRunnable: "データの向き先を変えられない" }),
    config: config.config,
    repoTop: dir,
    baseCommit: "HEAD",
    dir: join(dir, "never"),
    projectPath: ".",
    changed: [],
    logDir: dir,
    env: {},
    isTest: () => false,
    breaksLeft: 1,
    say: () => {},
  });
  assert.deepEqual(result.problems, []);
  assert.match(result.unverified.join(), /1 回も動かしていません: データの向き先/);
});

test("作業役への節：データにある枠組みは出典付きで、ない枠組みは未確認として渡す", () => {
  const project: Project = {
    path: ".",
    stacks: [],
    databases: [],
    cloud: [],
    desktop: [{ name: "tauri", version: { status: "unknown" }, evidence: [] }],
    mobile: [],
    workspaces: [],
    unsupported: [],
  };
  const known = firstE2eWorkerSection(project, "darwin");
  assert.match(known, /macos（この機械）：Okloom は本物のアプリで確かめていない/);
  assert.match(known, /出典: https:\/\/v2\.tauri\.app/);
  assert.match(firstE2eWorkerSection({ ...project, desktop: [] }), /同梱のデータにない/);
});

test("証拠の写しの置き場所がリンクで外を指せば、外のファイルに触れずに不合格にする", async () => {
  const projectAbs = join(dir, "evidence-link");
  mkdirSync(projectAbs);
  writeFileSync(join(projectAbs, "okloom-first-e2e.json"), declarationText());
  const outside = makeOutside(join(dir, "evidence-outside"), { "keep.txt": "keep" });
  symlinkSync(outside.dir, join(projectAbs, "okloom-first-e2e-evidence"), "junction");
  const result = await verifyFirstE2e({
    projectAbs,
    project: { path: "." } as Project,
    projectPath: ".",
    changed: ["okloom-first-e2e.json"],
    baseFiles: [],
    tests: [],
    deny: [],
    execute: () => assert.fail("コマンドは動かさない"),
    timeoutMs: 1000,
    env: {},
    say: () => {},
  });
  assert.equal(result.ok, false);
  assert.match(result.problems.join(), /リンクでプロジェクトの外を指しています/);
  outside.assertKept();
});
