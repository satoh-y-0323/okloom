import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ciProgress,
  externalCiFiles,
  judgeCiExpectation,
  readWorkflowTrigger,
  skipCiMarker,
  type WorkflowTrigger,
} from "./ci-expectation.ts";

const trigger = (source: string, base = "main") =>
  readWorkflowTrigger(".github/workflows/ci.yml", source, base);

test("ワークフロー：条件なしの pull_request は always。name: が名前、なければファイルのパス", () => {
  const cases = [
    "name: CI\non:\n  pull_request:\n  push:\n    branches: [main]\n",
    "name: CI\non: pull_request\n",
    "name: CI\non: [push, pull_request]\n",
    'name: "CI"\n"on":\n  - push\n  - pull_request\n',
    "name: CI # コメント\non:\n  pull_request: {}\n",
    "name: CI\non:\n  pull_request:\n    types: [opened, synchronize, reopened]\n",
    "name: CI\non:\n  pull_request:\n    branches:\n      - main\n      - release\n",
    "name: CI\non:\n  pull_request:\n    branches-ignore: [gh-pages]\n",
  ];
  for (const source of cases) {
    const t = trigger(source);
    assert.equal(t.pullRequest, "always", source);
    assert.equal(t.name, "CI");
  }
  assert.equal(trigger("on: pull_request\njobs: {}\n").name, ".github/workflows/ci.yml");
});

test("ワークフロー：pull_request で動かないものは never、条件があるか読めないものは conditional", () => {
  const never: string[] = [
    "on:\n  push:\n    branches: [main]\n",
    "on: [push, workflow_dispatch]\n",
    "on:\n  pull_request:\n    branches: [release]\n",
    "on:\n  pull_request:\n    branches-ignore: [main]\n",
  ];
  for (const source of never) assert.equal(trigger(source).pullRequest, "never", source);
  const conditional: Array<[string, RegExp]> = [
    ["on:\n  pull_request:\n    paths: ['src/**']\n", /paths/],
    ["on:\n  pull_request:\n    paths-ignore:\n      - docs/**\n", /paths-ignore/],
    ["on:\n  pull_request:\n    types: [labeled]\n", /types/],
    ["on:\n  pull_request:\n    branches: ['release/**']\n", /ワイルドカード/],
    ["on:\n  pull_request_target:\n", /pull_request_target/],
    ["on: { pull_request: {} }\n", /読めません/],
    ["jobs: {}\n", /on: を読めません/],
  ];
  for (const [source, detail] of conditional) {
    const t = trigger(source);
    assert.equal(t.pullRequest, "conditional", source);
    assert.match(t.detail, detail);
  }
});

test("[skip ci] などの印と、GitHub Actions 以外の CI の定義を拾う", () => {
  assert.equal(skipCiMarker("直す\n\n[skip ci]"), "[skip ci]");
  assert.equal(skipCiMarker("[CI SKIP] 直す"), "[CI SKIP]");
  assert.equal(skipCiMarker("直す\n\nskip-checks: true\n"), "skip-checks: true");
  assert.equal(skipCiMarker("skip ci の説明を直す"), null);
  assert.deepEqual(
    externalCiFiles([
      ".circleci/config.yml",
      "Jenkinsfile",
      ".github/workflows/ci.yml",
      "src/a.ts",
    ]),
    [".circleci/", "Jenkinsfile"],
  );
});

const always: WorkflowTrigger = {
  file: ".github/workflows/ci.yml",
  name: "CI",
  pullRequest: "always",
  detail: "",
};
const paths: WorkflowTrigger = {
  file: ".github/workflows/docs.yml",
  name: "Docs",
  pullRequest: "conditional",
  detail: "paths があり、変えたファイルで動くかが決まります",
};
const none = {
  required: { ok: true, names: [] },
  workflows: [],
  externalCi: [],
  skipCi: null,
} as const;

test("判定：必須チェックか、条件なしの pull_request のワークフローがあれば来るはず。根拠を残す", () => {
  const byRequired = judgeCiExpectation({ ...none, required: { ok: true, names: ["build"] } });
  assert.equal(byRequired.verdict, "expected");
  assert.deepEqual(byRequired.requiredChecks, ["build"]);
  assert.match(byRequired.reasons.join("\n"), /必須チェック：build/);
  // 条件付きのワークフローや読めない保護があっても、確かな材料があれば来るはず（条件付きは根拠に残す）
  const byWorkflow = judgeCiExpectation({
    ...none,
    required: { ok: false, error: "HTTP 403" },
    workflows: [always, paths],
  });
  assert.equal(byWorkflow.verdict, "expected");
  assert.deepEqual(byWorkflow.workflows, ["CI"]);
  assert.match(byWorkflow.reasons.join("\n"), /HTTP 403/);
  assert.match(byWorkflow.reasons.join("\n"), /Docs.*paths/);
});

test("判定：必須チェックが読めて空で、pull_request で動くものも外部の CI もなければ来ないはず", () => {
  const judged = judgeCiExpectation({
    ...none,
    workflows: [
      { ...always, name: "Release", pullRequest: "never", detail: "pull_request で動きません" },
    ],
  });
  assert.equal(judged.verdict, "none");
  assert.match(judged.reasons.join("\n"), /pull_request で動くワークフローはありません/);
  assert.equal(judgeCiExpectation(none).verdict, "none");
});

test("判定：確かな材料がなく、読めない・条件付き・外部の CI・[skip ci] のどれかがあれば分からない", () => {
  const inputs = [
    { ...none, required: { ok: false, error: "HTTP 404" } as const },
    { ...none, workflows: [paths] },
    { ...none, externalCi: [".circleci/"] },
    { ...none, skipCi: "[skip ci]" },
  ];
  for (const input of inputs) {
    assert.equal(judgeCiExpectation(input).verdict, "unknown", JSON.stringify(input));
  }
});

test("そろったか：必須チェックは名前ごとに、ワークフローは pull_request の実行が現れて完了するまで待つ", () => {
  const expected = judgeCiExpectation({
    ...none,
    required: { ok: true, names: ["build"] },
    workflows: [always],
  });
  const run = (status: string, conclusion = "", event = "pull_request") => ({
    workflowName: "CI",
    event,
    status,
    conclusion,
  });
  assert.match(
    (ciProgress(expected, [], []) as { reason: string }).reason,
    /必須チェックが現れる.*build/,
  );
  const built = [{ name: "build", bucket: "pass" } as const];
  // push で動いた実行は、この PR の CI ではない
  assert.match(
    (ciProgress(expected, built, [run("completed", "success", "push")]) as { reason: string })
      .reason,
    /ワークフローの実行が現れる.*CI/,
  );
  assert.match(
    (ciProgress(expected, built, [run("in_progress")]) as { reason: string }).reason,
    /終わるのを待っています: CI/,
  );
  assert.deepEqual(ciProgress(expected, built, [run("completed", "success")]), { kind: "done" });
  assert.deepEqual(ciProgress(expected, built, [run("completed", "failure")]), {
    kind: "fail",
    reason: "GitHub のワークフローが落ちました: CI（failure）",
  });
});

test("そろったか：分からないときは、チェックか実行が現れるまで待ち、現れたら終わるまで待つ。来ないはずなら待たない", () => {
  const unknown = judgeCiExpectation({ ...none, workflows: [paths] });
  assert.match(
    (ciProgress(unknown, [], []) as { reason: string }).reason,
    /CI が来るかが分からない/,
  );
  assert.equal(
    ciProgress(
      unknown,
      [],
      [{ workflowName: "Docs", event: "pull_request", status: "queued", conclusion: "" }],
    ).kind,
    "wait",
  );
  assert.deepEqual(ciProgress(unknown, [{ name: "docs", bucket: "pass" }], []), { kind: "done" });
  assert.deepEqual(ciProgress(judgeCiExpectation(none), [], []), { kind: "done" });
});
