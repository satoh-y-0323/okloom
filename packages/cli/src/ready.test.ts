import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Candidate } from "./command-discovery.ts";
import { parseConfig } from "./config.ts";
import type { EvalSet } from "./eval-set.ts";
import type { CommandResult, ProjectReport, ReadinessFile } from "./readiness.ts";
import {
  formatReady,
  judgeProject,
  judgeRunReadiness,
  type ProjectConfig,
  readProjectConfig,
} from "./ready.ts";

const workDir = mkdtempSync(join(tmpdir(), "okloom-ready-test-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

const COMMIT = "a".repeat(40);
const BASE = "b".repeat(40);

function result(
  stage: Candidate["stage"],
  command: string,
  verdict: CommandResult["verdict"],
  evidence: string[] = [],
): CommandResult {
  return {
    stage,
    command,
    categories: [],
    sources: [],
    note: null,
    verdict,
    outcomes: verdict === "skipped" ? [] : ["pass", "pass", "pass"],
    attempts: [],
    evidence,
    reason: null,
  };
}

function project(commands: CommandResult[], checkPasses = true, e2ePasses = true): ProjectReport {
  return {
    path: "app",
    commands,
    excluded: [],
    notes: [],
    criteria: { checkPasses, e2ePasses, evalSet: true },
    gaps: [],
    config: {
      version: 1,
      setup: [],
      check: { commands: [] },
      e2e: { commands: [], evidence: [] },
      protectedPaths: [],
      issueLabels: ["okloom"],
      maxFailures: 3,
      approval: { maxChangedFiles: 10, maxChangedLines: 300 },
    },
    configProblems: [],
  };
}

function report(projects: ProjectReport[]): ReadinessFile {
  return {
    version: 2,
    generatedAt: "2026-12-11T00:00:00.000Z",
    stackConfirmedAt: "2026-12-11T00:00:00.000Z",
    location: { kind: "worktree", commit: COMMIT, uncommittedChanges: false },
    runs: 3,
    timeoutSeconds: 600,
    projects,
  };
}

const evalSet: EvalSet = {
  dir: ".okloom/evals",
  exists: true,
  cases: [
    {
      id: "m1-min",
      problems: [],
      case: {
        id: "m1-min",
        body: "本文",
        version: 1,
        title: "min",
        base: BASE,
        expect: "solved",
        checks: [{ kind: "criterion", text: "x" }],
        tags: [],
      },
    },
  ],
};
const noEvalSet: EvalSet = { dir: ".okloom/evals", exists: false, cases: [] };

function config(text: Record<string, unknown>): ProjectConfig {
  return {
    ok: true,
    config: parseConfig(
      JSON.stringify({ version: 1, protectedPaths: [], issueLabels: ["okloom"], ...text }),
      "test",
    ),
  };
}

const ran = [
  result("setup", "npm ci", "pass"),
  result("check", "npm run lint", "pass"),
  result("check", "npm test", "flaky"),
  result("e2e", "npm run e2e", "pass", ["test-results/"]),
  result("e2e", "npm run smoke", "pass"),
];

test("judgeProject：設定がなければ報告の判定を使い、条件ごとに根拠を添える", () => {
  const p = project(ran, false, true);
  const judged = judgeProject(report([p]), p, null, evalSet, COMMIT);
  assert.equal(judged.ready, false);
  assert.deepEqual(judged.check, {
    ok: false,
    reasons: [
      ".okloom/config.json がないので、報告の判定を使う",
      "npm run lint: 通る（3 回）",
      "npm test: 不安定（3 回）",
    ],
  });
  assert.deepEqual(judged.e2e, {
    ok: true,
    reasons: [
      ".okloom/config.json がないので、報告の判定を使う",
      "npm run e2e: 通る（3 回）、証拠 test-results/",
      "npm run smoke: 通る（3 回）、証拠を作らない",
    ],
  });
  assert.deepEqual(judged.evalSet, {
    ok: true,
    reasons: [".okloom/evals/ に 1 件（解けるはず 1・人に回るはず 0）: m1-min"],
  });
  assert.deepEqual(judged.notes, [], "報告がいまの HEAD のものなら、添え書きはない");
});

test("judgeProject：設定があれば、無人運転で動かす設定のコマンドが報告で通ったかを見る", () => {
  const p = project(ran);
  const ok = judgeProject(
    report([p]),
    p,
    config({
      check: { commands: ["npm run lint"] },
      e2e: { commands: ["npm run smoke", "npm run e2e"], evidence: ["test-results/"] },
    }),
    evalSet,
    COMMIT,
  );
  assert.equal(ok.ready, true);
  assert.deepEqual(ok.check.reasons, ["npm run lint: 通る（3 回）"]);
  assert.equal(ok.e2e.ok, true, "証拠を作る E2E が 1 本あればよい");

  const notRun = judgeProject(
    report([p]),
    p,
    config({
      check: { commands: ["npm run lint", "npm run typecheck"] },
      e2e: { commands: ["npm run smoke", "npm run e2e:other"], evidence: ["x/"] },
    }),
    evalSet,
    COMMIT,
  );
  assert.deepEqual(notRun.check, {
    ok: false,
    reasons: [
      "npm run lint: 通る（3 回）",
      "npm run typecheck: 報告で動かしていない（設定にだけある）",
    ],
  });
  assert.deepEqual(notRun.e2e, {
    ok: false,
    reasons: [
      "npm run smoke: 通る（3 回）、証拠を作らない",
      "npm run e2e:other: 報告で動かしていない（設定にだけある）",
    ],
  });

  const flaky = judgeProject(
    report([p]),
    p,
    config({
      check: { commands: ["npm test"] },
      e2e: { commands: ["npm run e2e"], evidence: ["t/"] },
    }),
    evalSet,
    COMMIT,
  );
  assert.equal(flaky.check.ok, false);

  const off = judgeProject(
    report([p]),
    p,
    config({
      check: { commands: ["npm run lint"] },
      e2e: { commands: ["npm run e2e"], evidence: ["t/"] },
      modes: { check: "off", e2e: "off" },
    }),
    evalSet,
    COMMIT,
  );
  assert.match(off.check.reasons.join(), /modes\.check が off/);
  assert.match(off.e2e.reasons.join(), /modes\.e2e が off/);
  assert.equal(off.ready, false);

  const broken = judgeProject(report([p]), p, { ok: false, reason: "壊れている" }, evalSet, COMMIT);
  assert.deepEqual(
    [broken.check, broken.e2e],
    [
      { ok: false, reasons: ["壊れている"] },
      { ok: false, reasons: ["壊れている"] },
    ],
  );
});

test("judgeProject：verify スキルに前の版の汎用の観点の節が残っていれば、消してよいと添える（#343）", () => {
  const p = project(ran, false, true);
  const fresh = judgeProject(report([p]), p, null, evalSet, COMMIT, "# verify\n\n## 観点\n\n- x\n");
  assert.deepEqual(fresh.notes, []);
  const old = judgeProject(
    report([p]),
    p,
    null,
    evalSet,
    COMMIT,
    "## 観点\n\n- x\n\n## API で確かめること\n\n- y\n\n## クラウドのジョブ・サービスで確かめること\n",
  );
  assert.equal(old.ready, fresh.ready, "判定には効かない");
  assert.equal(old.notes.length, 1);
  assert.match(
    old.notes[0] ?? "",
    /^\.claude\/skills\/verify\/SKILL\.md に、前の版の okloom init が写した汎用の観点の節（「API で確かめること」・「クラウドのジョブ・サービスで確かめること」）が残っている。いまは Okloom のプラグインのスキル okloom:verify が持つので、節ごと消してよい/,
  );
});

test("judgeProject：評価セットがない・報告が古いとき", () => {
  const p = project(ran);
  const judged = judgeProject(report([p]), p, null, noEvalSet, "c".repeat(40));
  assert.deepEqual(judged.evalSet, { ok: false, reasons: [".okloom/evals/ がありません"] });
  assert.equal(judged.ready, false);
  assert.deepEqual(judged.notes, [
    `チェックと E2E の結果は、コミット ${"a".repeat(12)} で動かしたもの（2026-12-11T00:00:00.000Z）。いまの HEAD は ${"c".repeat(12)}。動かし直すなら okloom init --commands --run`,
  ]);
  const text = formatReady({
    ready: false,
    report: { generatedAt: "", commit: COMMIT },
    projects: [judged],
  });
  assert.match(text, /^プロジェクト app: 準備完了でない$/m);
  assert.match(text, /^ {2}○ チェックが通る$/m);
  assert.match(text, /^ {2}× 評価セットがある\n {6}\.okloom\/evals\/ がありません$/m);
  assert.match(text, /^ {2}メモ: チェックと E2E の結果は/m);
  assert.match(text, /準備完了でないプロジェクトがあります。\n$/);
});

test("judgeProject：プロファイルを示す。設定がなければ agile、不正なら null で、判定には効かない（M5 #166）", () => {
  const p = project(ran);
  const commands = {
    check: { commands: ["npm run lint"] },
    e2e: { commands: ["npm run e2e"], evidence: ["test-results/"] },
  };
  const none = judgeProject(report([p]), p, null, evalSet, COMMIT);
  const omitted = judgeProject(report([p]), p, config(commands), evalSet, COMMIT);
  const agile = judgeProject(
    report([p]),
    p,
    config({ ...commands, profile: "agile" }),
    evalSet,
    COMMIT,
  );
  const waterfall = judgeProject(
    report([p]),
    p,
    config({ ...commands, profile: "waterfall" }),
    evalSet,
    COMMIT,
  );
  const broken = judgeProject(report([p]), p, { ok: false, reason: "壊れている" }, evalSet, COMMIT);
  assert.deepEqual(
    [none.profile, omitted.profile, agile.profile, waterfall.profile, broken.profile],
    ["agile", "agile", "agile", "waterfall", null],
  );
  assert.deepEqual(
    [omitted.ready, agile.ready, waterfall.ready],
    [true, true, true],
    "プロファイルで準備完了は変わらない",
  );
  const text = formatReady({
    ready: true,
    report: { generatedAt: "", commit: COMMIT },
    projects: [waterfall, agile],
  });
  assert.match(
    text,
    /^ {2}プロファイル: waterfall（合格した PR も自動マージせず人に回す。Issue 単位の並列をしない）$/m,
  );
  assert.match(text, /^ {2}プロファイル: agile（合格した PR は承認判定の規則で自動マージする）$/m);
});

test("readProjectConfig：なければ null、壊れていれば理由", () => {
  const dir = join(workDir, "config");
  assert.equal(readProjectConfig(dir), null);
  mkdirSync(join(dir, ".okloom"), { recursive: true });
  writeFileSync(join(dir, ".okloom", "config.json"), "{}");
  const broken = readProjectConfig(dir);
  assert.ok(broken !== null && !broken.ok);
  assert.match(broken.reason, /^\.okloom\/config\.json が不正（/);
});

test("judgeRunReadiness：プロジェクトから上へ報告を探し、そのプロジェクトの結果で判定する（run の警告と記録）", () => {
  const repo = join(workDir, "run-repo");
  mkdirSync(repo);
  const git = (...args: string[]) =>
    spawnSync("git", args, { cwd: repo, encoding: "utf8" }).stdout.trim();
  git("init", "--quiet");
  git("config", "user.name", "okloom-test");
  git("config", "user.email", "okloom-test@example.invalid");
  git("config", "commit.gpgsign", "false");
  git("commit", "--quiet", "--allow-empty", "-m", "初期");
  const head = git("rev-parse", "HEAD");

  const none = judgeRunReadiness(repo, "app");
  assert.equal(none.ready, false);
  assert.equal(none.report, null);
  assert.deepEqual(none.unmet, ["check", "e2e", "evalSet"]);

  // 報告はリポジトリのルート（init をかけたディレクトリ）にあり、プロジェクトは app
  const file = {
    ...report([project(ran)]),
    location: { kind: "worktree", commit: head, uncommittedChanges: false },
  };
  mkdirSync(join(repo, ".okloom"), { recursive: true });
  writeFileSync(join(repo, ".okloom", "readiness.json"), JSON.stringify(file));
  const noEvals = judgeRunReadiness(repo, "app");
  assert.deepEqual(noEvals, {
    ready: false,
    report: ".okloom/readiness.json",
    unmet: ["evalSet"],
    reasons: ["評価セットがある: .okloom/evals/ がありません"],
  });

  mkdirSync(join(repo, "app", ".okloom", "evals", "first"), { recursive: true });
  writeFileSync(
    join(repo, "app", ".okloom", "evals", "first", "case.json"),
    JSON.stringify({
      version: 1,
      title: "t",
      base: head,
      expect: "escalated",
      checks: [],
      tags: [],
    }),
  );
  writeFileSync(join(repo, "app", ".okloom", "evals", "first", "issue.md"), "本文");
  assert.deepEqual(judgeRunReadiness(repo, "app"), {
    ready: true,
    report: ".okloom/readiness.json",
    unmet: [],
    reasons: [],
  });

  // 報告にないプロジェクト
  const other = judgeRunReadiness(repo, "other");
  assert.equal(other.ready, false);
  assert.deepEqual(other.reasons, [
    ".okloom/readiness.json に、このプロジェクト（other）の結果がない",
  ]);
});

test("judgeProject：種類を決めていないコマンドが残っていれば、設定があってもチェックを満たさず、書き方を示す（#409）", () => {
  const undecided = (required: boolean) => [
    { command: "foo lint-all", sources: [], suggested: null, blocked: null, required },
  ];
  const judge = (required: boolean) => {
    const target = { ...project(ran), undecided: undecided(required) };
    return judgeProject(report([target]), target, null, evalSet, COMMIT).check;
  };
  const left = judge(true);
  assert.equal(left.ok, false);
  assert.match(left.reasons.join("\n"), /foo lint-all/);
  assert.match(left.reasons.join("\n"), /stack\.json.*commands/);
  assert.equal(judge(false).ok, true, "示すだけのものは、判定を変えない");
});

test("judgeProject：知識のない言語で check も E2E も見つからなければ、何を書けばよいかを示す（#409）", () => {
  const target = { ...project([], false, false), unknownLanguage: true as const };
  const judged = judgeProject(report([target]), target, null, evalSet, COMMIT);
  assert.match(judged.check.reasons.join("\n"), /"stage":"check"/);
  assert.match(judged.e2e.reasons.join("\n"), /"stage":"e2e","evidence"/);
  assert.match(
    judged.e2e.reasons.join("\n"),
    /okloom init --first-e2e/,
    "作り方を案内する（#432）",
  );
});

test("judgeProject：延ばしたコマンドの上限が Issue 1 件の時間の上限に収まらなければ、見直しを添える。判定には効かない（#410）", () => {
  const p = project([
    result("check", "npm test", "pass"),
    result("e2e", "npm run e2e", "pass", ["out/"]),
  ]);
  const judge = (extra: Record<string, unknown>) =>
    judgeProject(
      report([p]),
      p,
      config({
        check: { commands: ["npm test"] },
        e2e: { commands: ["npm run e2e"], evidence: ["out/"] },
        ...extra,
      }),
      evalSet,
      COMMIT,
    );
  assert.deepEqual(judge({}).notes, []);
  const long = judge({ commandTimeoutSeconds: 1800 });
  assert.equal(long.ready, true);
  assert.match(long.notes.join("\n"), /1800 秒.*budget\.maxMinutes も見直して/);
  assert.deepEqual(judge({ commandTimeoutSeconds: 1800, budget: { maxMinutes: 240 } }).notes, []);
});
