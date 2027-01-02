import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ciProgress,
  externalCiFiles,
  formatCiExpectation,
  GITHUB_ACTIONS,
  judgeCiExpectation,
  readWorkflowTrigger,
  skipCiMarker,
  type WorkflowTrigger,
} from "./ci-expectation.ts";

/** 作業ブランチ */
const HEAD = "okloom/issue-1-20261225";

const trigger = (source: string, base = "main") =>
  readWorkflowTrigger(".github/workflows/ci.yml", source, base, HEAD);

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
    ["on:\n  pull_request:\n    branches: ['ma*']\n", /branches/],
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
  removed: [],
} as const;

/** リストの 3 つの書き方（親より深い字下げ・親と同じ字下げ・1 行）。before は親のキーまでの行 */
function listStyles(before: string, key: string, items: readonly string[]): string[] {
  const indent = " ".repeat(key.length - key.trimStart().length);
  const block = (extra: string) => items.map((item) => `${indent}${extra}- ${item}\n`).join("");
  return [
    `${before}${key}:\n${block("  ")}`,
    `${before}${key}:\n${block("")}`,
    `${before}${key}: [${items.join(", ")}]\n`,
  ];
}

/** 意味を変えずに、コメント・空行・引用符・CRLF を混ぜた形にする */
function decorated(source: string): string[] {
  const commented = source
    .split("\n")
    .map((line) => (line === "" ? line : `${line} # メモ: [a]\n\n# - 頭のコメント`))
    .join("\n");
  const quoted = (q: string) =>
    source
      .replace(/^(\s*- )(\S+)$/gm, `$1${q}$2${q}`)
      .replace(/\[(.+)\]/g, (_, inner: string) => `[${inner.replace(/[^,\s]+/g, `${q}$&${q}`)}]`);
  const forms = [source, commented, quoted('"'), quoted("'")];
  return [...forms, ...forms.map((form) => form.replaceAll("\n", "\r\n"))];
}

test("ワークフロー：リストは、深い字下げ・親と同じ字下げ・1 行のどれでも同じに読む（#453）", () => {
  const pr = "name: CI\non:\n  push:\n    branches:\n    - main\n  pull_request:\n";
  const cases: Array<[string, string, string[], WorkflowTrigger["pullRequest"]]> = [
    ["name: CI\n", "on", ["push", "pull_request"], "always"],
    ["name: CI\n", "on", ["push", "workflow_dispatch"], "never"],
    ["name: CI\n", "on", ["push", "pull_request_target"], "conditional"],
    [pr, "    branches", ["release", "main"], "always"],
    [pr, "    branches", ["release", "develop"], "never"],
    [pr, "    branches", ["release", "'m*'"], "conditional"],
    [pr, "    branches-ignore", ["gh-pages", "develop"], "always"],
    [pr, "    branches-ignore", ["gh-pages", "main"], "never"],
    [pr, "    types", ["opened", "synchronize"], "always"],
    [pr, "    types", ["labeled", "opened"], "conditional"],
    [pr, "    paths", ["src/a.ts", "docs"], "conditional"],
    [`${pr}    types:\n    - opened\n    - synchronize\n`, "    branches", ["main"], "always"],
    [`${pr}    types:\n    - opened\n    - synchronize\n`, "    branches", ["dev"], "never"],
  ];
  for (const [before, key, items, expected] of cases) {
    for (const style of listStyles(before, key, items)) {
      const source = `${style}jobs:\n  test:\n    steps:\n    - run: x\n`;
      // 引用符の中の引用符は、引用符を足す形の対象にしない
      const forms = source.includes("'") ? [source] : decorated(source);
      for (const form of forms) {
        const t = trigger(form);
        assert.equal(t.pullRequest, expected, form);
        assert.equal(t.name, "CI", form);
      }
    }
  }
});

test("ワークフロー：中身を読み取れなければ「来ない」にせず conditional にし、CI が来るかは unknown になる（#453）", () => {
  const pr = "on:\n  pull_request:\n";
  const unreadable = [
    // 中身がない
    "on:\n",
    "on: []\n",
    "on:\njobs: {}\n",
    `${pr}    branches:\n`,
    `${pr}    branches: []\n`,
    `${pr}    branches-ignore:\n`,
    `${pr}    types:\n`,
    // アンカー・別名・タグ・まとめ
    "on: *events\n",
    "on: &events [push]\n",
    "on: !!seq [push]\n",
    "on: [push, *event]\n",
    "on:\n- push\n- *event\n",
    "on:\n  - push\n  - *event\n",
    "on:\n  <<: *events\n  push:\n",
    "on:\n  push:\n  <<: *events\n",
    "on:\n  push:\n  *event :\n",
    "on:\n  push:\n  &event pull_request:\n",
    `${pr}    branches: *branches\n`,
    `${pr}    branches: [*base]\n`,
    `${pr}    branches:\n    - *base\n`,
    `${pr}    branches:\n    - &base main\n`,
    `${pr}    <<: *filters\n`,
    // 複数の行に分けた書き方・複合のキー・引用符の中のエスケープや区切り
    "on: [push,\n  pull_request]\n",
    "on:\n  [push, pull_request]\n",
    "on:\n  {push: {}, pull_request: {}}\n",
    "on: push\n  pull_request\n",
    "on: >\n  pull_request\n",
    "on:\n  pull_request\n",
    "on:\n  push:\n  ? pull_request\n",
    "on:\n-\n  pull_request\n",
    "on:\n- push\n-\n  pull_request\n",
    'on: ["push", "pull\\u005frequest"]\n',
    'on:\n  push:\n  "pull\\u005frequest":\n',
    `${pr}    branches:\n    - release\n    -\n      main\n`,
    `${pr}    branches: ['a,b']\n`,
    `${pr}    branches: ["a #b", main]\n`,
    `${pr}    branches:\n    - "ma\\x69n"\n`,
    // 大文字の名前・同じキーが 2 つ・pull_request_target もある
    "on: Pull_Request\n",
    "on:\n  push:\n  Pull_Request:\n",
    "on: pull_request\non: push\n",
    `${pr}    branches: [release]\n  pull_request_target:\n`,
  ];
  for (const source of unreadable) {
    const t = trigger(source);
    assert.equal(t.pullRequest, "conditional", source);
    assert.notEqual(t.detail, "", source);
    const judged = judgeCiExpectation({ ...none, workflows: [t] });
    assert.equal(judged.verdict, "unknown", source);
    assert.equal(ciProgress(judged, [], []).kind, "wait", source);
  }
  // 1 行のリストの最後の , は YAML で認められている
  assert.equal(trigger("on: [push, pull_request,]\n").pullRequest, "always");
  assert.equal(trigger("on: [push,]\n").pullRequest, "never");
});

test("PR でも作業ブランチへの push でも動かないと読み取れたワークフローだけなら、待たない（#453）", () => {
  for (const source of [
    "on:\n- schedule\n- workflow_dispatch\n",
    "on:\n  push:\n    branches: [main, 'release/**']\n",
    "on:\n  push:\n    tags: ['v*']\n",
    "on:\n  push:\n    branches:\n    - main\n  workflow_dispatch:\n",
    "on:\n  pull_request:\n    branches:\n    - release\n",
    "on: workflow_dispatch\n",
  ]) {
    const judged = judgeCiExpectation({ ...none, workflows: [trigger(source)] });
    assert.equal(judged.verdict, "none", source);
    assert.equal(ciProgress(judged, [], []).kind, "done", source);
  }
});

test("ワークフロー：作業ブランチへの push で動くかを読む（#453）", () => {
  const push = (filters: string) => `on:\n  push:\n${filters}`;
  const cases: Array<[string, "always" | "never" | "conditional"]> = [
    ["on: push\n", "always"],
    ["on: [push, pull_request]\n", "always"],
    ["on:\n- push\n", "always"],
    ["on:\n  push:\n", "always"],
    ["on:\n  push: {}\n", "always"],
    [push("    branches: ['**']\n"), "always"],
    [push("    branches:\n    - main\n    - '**'\n"), "always"],
    [push("    branches-ignore: [main]\n"), "always"],
    [push("    branches-ignore: [main, 'release/**']\n"), "always"],
    [push("    branches: ['**']\n    tags: ['v*']\n"), "always"],
    [push(`    branches: [${HEAD}]\n`), "always"],
    // 作業ブランチでは動かない
    ["on: pull_request\n", "never"],
    ["on: workflow_dispatch\n", "never"],
    [push("    branches: [main]\n"), "never"],
    [push("    branches:\n    - main\n    - 'release/**'\n"), "never"],
    [push("    branches: [main, 'release/**', 'v[0-9]+.x', '!release/old']\n"), "never"],
    [push("    branches:\n      - v[0-9]+.x\n"), "never"],
    [push("    branches: [main]\n    paths: ['src/**']\n"), "never"],
    [push("    paths: ['src/**']\n    branches: [main]\n"), "never"],
    [push("    tags: ['v*']\n"), "never"],
    [push("    tags:\n    - v[0-9]+.[0-9]+.[0-9]+\n    tags-ignore: ['*-rc']\n"), "never"],
    [push("    branches-ignore: ['**']\n"), "never"],
    // * は / に当たらないので、/ の数が違えば当たらない
    [push("    branches: ['*']\n"), "never"],
    [push("    branches: [main, '*.x']\n"), "never"],
    [push("    branches: ['*.*.*']\n"), "never"],
    [push("    branches: ['*/*/*']\n"), "never"],
    [push("    branches-ignore: ['*']\n"), "always"],
    // 決められない
    [push("    branches: ['*/*']\n"), "conditional"],
    [push("    branches: ['*/**/x']\n"), "conditional"],
    [push("    branches: ['*[/]*']\n"), "conditional"],
    [push("    branches: ['*', '!main']\n"), "never"],
    [push("    branches: ['okloom/**']\n"), "conditional"],
    [push("    branches: ['*/**']\n"), "conditional"],
    [push("    branches: ['okloomx?/**']\n"), "conditional"],
    [push("    branches: ['**', '!okloom/**']\n"), "conditional"],
    [push("    branches: ['!main']\n"), "conditional"],
    [push("    branches: ['okloom\\/x']\n"), "conditional"],
    [push("    branches-ignore: ['okloom/**']\n"), "conditional"],
    [push("    paths: ['src/**']\n"), "conditional"],
    [push("    paths-ignore: [docs]\n"), "conditional"],
    [push("    tags: ['v*']\n    paths: [src]\n"), "conditional"],
    [push("    tags:\n"), "conditional"],
    [push("    branches: *names\n"), "conditional"],
    ["on:\n  push: *filters\n", "conditional"],
    ["on: *events\n", "conditional"],
  ];
  for (const [source, expected] of cases) {
    assert.equal(trigger(source).push?.runs, expected, source);
  }
});

test("push で動くワークフローは、push の実行が現れて終わるまで待つ。pull_request の実行では代わりにならない（#453）", () => {
  const run = (event: string, status: string, conclusion = "") => ({
    workflowName: "CI",
    event,
    status,
    conclusion,
  });
  const only = judgeCiExpectation({ ...none, workflows: [trigger("name: CI\non: push\n")] });
  assert.equal(only.verdict, "expected");
  assert.deepEqual(only.pushWorkflows, ["CI"]);
  assert.match(only.reasons.join("\n"), /作業ブランチへの push で動きます/);
  assert.equal(ciProgress(only, [], []).kind, "wait");
  assert.equal(ciProgress(only, [], [run("pull_request", "completed", "success")]).kind, "wait");
  assert.equal(ciProgress(only, [], [run("push", "in_progress")]).kind, "wait");
  assert.equal(ciProgress(only, [], [run("push", "completed", "failure")]).kind, "fail");
  assert.equal(ciProgress(only, [], [run("push", "completed", "success")]).kind, "done");
  // 両方で動くなら、両方の実行を待つ
  const both = judgeCiExpectation({
    ...none,
    workflows: [trigger("name: CI\non: [push, pull_request]\n")],
  });
  const pr = run("pull_request", "completed", "success");
  assert.equal(ciProgress(both, [], [pr]).kind, "wait");
  assert.equal(ciProgress(both, [], [run("push", "completed", "success")]).kind, "wait");
  assert.equal(ciProgress(both, [], [pr, run("push", "completed", "success")]).kind, "done");
  // 分からないときは、push の実行も現れたものに数え、終わるまで待つ
  const unsure = judgeCiExpectation({
    ...none,
    workflows: [trigger("name: CI\non:\n  push:\n    paths: [src]\n")],
  });
  assert.equal(unsure.verdict, "unknown");
  assert.equal(ciProgress(unsure, [], []).kind, "wait");
  assert.equal(ciProgress(unsure, [], [run("push", "queued")]).kind, "wait");
  assert.equal(ciProgress(unsure, [], [run("push", "completed", "success")]).kind, "done");
});

test("ワークフロー：branches とベースの比べ方と、キーの順番（#453）", () => {
  const pr = (filters: string) => `on:\n  pull_request:\n${filters}`;
  const cases: Array<[string, string, WorkflowTrigger["pullRequest"]]> = [
    ["    branches: [main, 'release/**']\n", "main", "always"],
    ["    branches: ['release/**', main]\n", "main", "always"],
    ["    branches: ['**']\n", "main", "always"],
    ["    branches: ['release/**']\n", "main", "never"],
    ["    branches: ['*/*']\n", "main", "never"],
    ["    branches: ['*']\n", "release/1.0", "never"],
    ["    branches: ['*']\n", "main", "conditional"],
    ["    branches: ['release/**']\n", "release/1.0", "conditional"],
    ["    branches: [main, '!main']\n", "main", "conditional"],
    ["    branches: ['mainx?']\n", "main", "conditional"],
    ["    branches: ['release\\/1.0']\n", "release/1.0", "conditional"],
    ["    branches: [main, 'a\\b']\n", "main", "conditional"],
    ["    branches-ignore: ['release/**']\n", "main", "always"],
    ["    branches-ignore: ['ma*']\n", "main", "conditional"],
    // キーの順番によらない
    ["    types: [closed]\n    branches: [release]\n", "main", "never"],
    ["    branches: [release]\n    types: [closed]\n", "main", "never"],
    ["    paths: [src]\n    branches: [release]\n", "main", "never"],
    ["    branches: [release]\n    paths: [src]\n", "main", "never"],
    ["    other: x\n    branches-ignore: [main]\n", "main", "never"],
    ["    branches: [main]\n    types: [closed]\n", "main", "conditional"],
  ];
  for (const [filters, base, expected] of cases) {
    assert.equal(trigger(pr(filters), base).pullRequest, expected, `${base}\n${filters}`);
  }
});

test("ワークフロー：name: を確かに読めなければ、ほかの読めた名前に当たらない実行が現れて終わるまで待つ（#453）", () => {
  const readable: Array<[string, string]> = [
    ["name: Build and test\n", "Build and test"],
    ["name: Build #1\n", "Build"],
    ["name: CI / CD (main) - it's\n", "CI / CD (main) - it's"],
    ['name: "CI: 検査"\n', "CI: 検査"],
    ["name: 'CI'\n", "CI"],
    ["name: A  B\n", "A  B"],
    ["name:\n", ".github/workflows/ci.yml"],
    ["", ".github/workflows/ci.yml"],
  ];
  for (const [name, expected] of readable) {
    const t = trigger(`${name}on: [push, pull_request]\n`);
    assert.equal(t.name, expected, name);
    assert.equal(t.pullRequest, "always", name);
  }
  for (const name of [
    'name: "Build #1"\n',
    "name: 'It''s CI'\n",
    'name: "CI \\u2713"\n',
    "name: >-\n  Build\n  all\n",
    "name:\n  CI\n",
    "name: Build\n  all\n",
    "name: &n CI\n",
    "name: *n\n",
    "name: !!str CI\n",
    "name: null\n",
    "name: 1.10\n",
    "name: CI\nname: Other\n",
  ]) {
    const t = trigger(`${name}on: [push, pull_request]\n`);
    assert.equal(t.pullRequest, "always", name);
    assert.equal(t.push?.runs, "always", name);
    assert.equal(t.nameUnreadable, true, name);
    const lint = trigger("name: Lint\non:\n  pull_request:\n    paths: [src]\n");
    const judged = judgeCiExpectation({ ...none, workflows: [t, lint] });
    assert.equal(judged.verdict, "expected", name);
    assert.deepEqual([judged.workflows, judged.pushWorkflows], [[], []], name);
    const run = (workflowName: string, event: string, status = "completed") => ({
      workflowName,
      event,
      status,
      conclusion: status === "completed" ? "success" : "",
    });
    const kind = (...runs: ReturnType<typeof run>[]) => ciProgress(judged, [], runs).kind;
    assert.equal(kind(), "wait", name);
    // ほかの読めた名前の実行と、片方の出来事の実行だけでは足りない
    assert.equal(kind(run("Lint", "pull_request"), run("実際の名前", "push")), "wait", name);
    assert.equal(kind(run("実際の名前", "pull_request")), "wait", name);
    assert.equal(
      kind(run("実際の名前", "pull_request"), run("実際の名前", "push", "queued")),
      "wait",
      name,
    );
    assert.equal(kind(run("実際の名前", "pull_request"), run("実際の名前", "push")), "done", name);
    // 動かないと読めたものは、名前を読めなくても動かない
    assert.equal(trigger(`${name}on: workflow_dispatch\n`).pullRequest, "never", name);
  }
});

test("そろったか：name: を読めないワークフローが 2 つあれば、2 つの名前の実行を待つ（#453）", () => {
  const judged = judgeCiExpectation({
    ...none,
    workflows: [
      trigger("name: &a A\non: pull_request\n"),
      trigger("name: &b B\non: pull_request\n"),
    ],
  });
  const run = (workflowName: string) => ({
    workflowName,
    event: "pull_request",
    status: "completed",
    conclusion: "success",
  });
  assert.equal(ciProgress(judged, [], [run("A"), run("A")]).kind, "wait");
  assert.equal(ciProgress(judged, [], [run("A"), run("B")]).kind, "done");
  // リポジトリにないワークフロー（名前が空）は、現れたものの数に入れず、合否と終わったかだけに使う（#493）
  assert.equal(ciProgress(judged, [], [run("A"), run("")]).kind, "wait");
  const named = [run("A"), run("B")];
  assert.equal(ciProgress(judged, [], [...named, run("")]).kind, "done");
  const failed = ciProgress(judged, [], [...named, { ...run(""), conclusion: "failure" }]);
  assert.equal(failed.kind, "fail");
  const queued = ciProgress(judged, [], [...named, { ...run(""), status: "queued" }]);
  assert.equal(queued.kind, "wait");
});

test("判定：ベースにある CI の定義が head になければ、ほかの CI があっても待たずに人に回す（#453）", () => {
  const judged = judgeCiExpectation({ ...none, removed: ["Jenkinsfile"] });
  assert.equal(judged.verdict, "unknown");
  assert.match(judged.reasons.join("\n"), /Jenkinsfile/);
  assert.deepEqual(judged.removed, ["Jenkinsfile"]);
  assert.match(formatCiExpectation(judged), /人に回します.*Jenkinsfile/);
  const others = judgeCiExpectation({
    ...none,
    required: { ok: true, names: ["build"] },
    workflows: [always],
    removed: ["Jenkinsfile"],
  });
  const passed = [{ name: "build", bucket: "pass" as const }];
  const run = { event: "pull_request", status: "completed", conclusion: "success" };
  for (const progress of [
    ciProgress(judged, [], []),
    ciProgress(others, [], []),
    ciProgress(others, passed, [{ ...run, workflowName: "CI" }]),
  ]) {
    assert.equal(progress.kind, "hand_off");
    assert.match((progress as { reason: string }).reason, /Jenkinsfile/);
  }
  assert.deepEqual(
    GITHUB_ACTIONS.definitionFiles([
      ".circleci/config.yml",
      ".github/workflows/README.md",
      ".github/workflows/ci.yml",
      "Jenkinsfile",
      "src/Jenkinsfile",
    ]),
    [".circleci/config.yml", ".github/workflows/ci.yml", "Jenkinsfile"],
  );
});

test("ワークフロー：長い空白や記号の続く行でも読み終わる（#453）", () => {
  const wide = " ".repeat(1_000_000);
  for (const source of [
    `on: [push,${wide}pull_request${wide}x]\n`,
    `on: [push${wide}, pull_request${wide}]\n`,
    `on:\n  a${wide}b\n`,
    `on: push\n"a"${wide}b\n`,
    `on: push ${"# ".repeat(500_000)}\u2028x\n`,
  ]) {
    assert.notEqual(trigger(source).name, "");
  }
});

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
  assert.match(
    judged.reasons.join("\n"),
    /pull_request でも作業ブランチへの push でも動くワークフローはありません/,
  );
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
