import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ALL_JOBS_PATHS,
  MAX_LISTED_FILES,
  SAMPLE_UNITS,
  SAMPLES_E2E_PATHS,
  selectJobs,
  summarize,
  toOutputs,
} from "./ci-jobs.ts";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const ciYaml = readFileSync(join(repoRoot, ".github/workflows/ci.yml"), "utf8");

function chosen(event: string, files: readonly string[]): string[] {
  return selectJobs(event, files).units.map(
    (unit) =>
      `${unit.sample}${unit.matrix === undefined ? "" : `:${Object.values(unit.matrix).join("/")}`}`,
  );
}

const ALL = SAMPLE_UNITS.map(
  (unit) =>
    `${unit.sample}${unit.matrix === undefined ? "" : `:${Object.values(unit.matrix).join("/")}`}`,
);
const SAMPLES_E2E = [
  "web-ts",
  "api-ts",
  "desktop-ts:ubuntu-latest",
  "mobile-flutter:android/ubuntu-latest",
  "cli-py",
  "cloud-py",
];

test("表に書いたパスはすべて実在する（名前を変えたら表も直す）", () => {
  for (const path of [...ALL_JOBS_PATHS, ...SAMPLES_E2E_PATHS]) {
    assert.ok(existsSync(join(repoRoot, path)), `${path} がない`);
  }
});

test("examples/ のサンプルはすべて表にあり、表のサンプルはすべて examples/ にある", () => {
  const dirs = readdirSync(join(repoRoot, "examples")).filter((name) =>
    statSync(join(repoRoot, "examples", name)).isDirectory(),
  );
  const samples = [...new Set(SAMPLE_UNITS.map((unit) => unit.sample))];
  assert.deepEqual([...samples].sort(), [...dirs].sort());
});

test("ci.yml は表のすべての出力を使い、サンプルのジョブはすべて changes の出力で選ぶ", () => {
  for (const output of new Set(SAMPLE_UNITS.map((unit) => unit.output))) {
    assert.ok(
      ciYaml.includes(`needs.changes.outputs.${output}`),
      `ci.yml が ${output} を使っていない`,
    );
  }
  const jobs = [...ciYaml.matchAll(/^ {2}(example-[\w-]+):$/gm)].map((match) => match[1]);
  assert.ok(jobs.length > 0);
  for (const job of jobs) {
    const start = ciYaml.indexOf(`\n  ${job}:\n`);
    const next = ciYaml.slice(start + 1).search(/\n {2}\S/);
    const body = next === -1 ? ciYaml.slice(start) : ciYaml.slice(start, start + 1 + next);
    assert.match(body, /needs: changes/, `${job} が changes を待たない`);
    assert.match(body, /if: needs\.changes\.outputs\./, `${job} が changes の出力で選ばれない`);
  }
});

test("ゲートと init の E2E を回す組み合わせは、ci.yml で gate.samples を動かすジョブと合う", () => {
  // ci.yml で gate.samples を動かすのは、web-ts・api-ts・cli-py・cloud-py と、desktop-ts の Linux・mobile-flutter の Android
  assert.deepEqual(
    SAMPLE_UNITS.filter((unit) => unit.samplesE2e).map((unit) => unit.sample),
    ["web-ts", "api-ts", "desktop-ts", "mobile-flutter", "cli-py", "cloud-py"],
  );
});

test("push・schedule・手での実行では、すべてを動かす", () => {
  for (const event of ["push", "schedule", "workflow_dispatch"]) {
    assert.deepEqual(chosen(event, []), ALL);
  }
});

test("CLI だけを変えた PR は、サンプルのジョブを動かさない", () => {
  assert.deepEqual(
    chosen("pull_request", ["packages/cli/src/approval.ts", "packages/cli/src/approval.test.ts"]),
    [],
  );
  assert.deepEqual(
    chosen("pull_request", ["docs/decisions.md", "CLAUDE.md", "plugin/lib/stop-hook.ts"]),
    [],
  );
  assert.deepEqual(chosen("pull_request", []), []);
});

test("サンプルだけを変えた PR は、そのサンプルのジョブをすべての OS で動かす", () => {
  assert.deepEqual(chosen("pull_request", ["examples/shelf-py/src/shelf/cli.py"]), ["shelf-py"]);
  assert.deepEqual(chosen("pull_request", ["examples/desktop-ts/src/main.ts"]), [
    "desktop-ts:ubuntu-latest",
    "desktop-ts:windows-latest",
    "desktop-ts:macos-latest",
  ]);
  assert.deepEqual(
    chosen("pull_request", ["examples/mobile-flutter/lib/main.dart", "examples/web-ts/README.md"]),
    ["web-ts", "mobile-flutter:android/ubuntu-latest", "mobile-flutter:ios/macos-latest"],
  );
  // 名前が前に付くだけの別のディレクトリは数えない
  assert.deepEqual(chosen("pull_request", ["examples/web-ts-old/a.ts", "examples/README.md"]), []);
});

test("CI の定義か選び方を変えた PR は、すべてを動かす", () => {
  assert.deepEqual(chosen("pull_request", [".github/workflows/ci.yml"]), ALL);
  assert.deepEqual(chosen("pull_request", ["scripts/ci-jobs.ts"]), ALL);
  assert.deepEqual(chosen("pull_request", [".github/workflows/audit.yml"]), []);
});

test("ゲートと init の部分を変えた PR は、それを回すジョブだけを動かす", () => {
  for (const file of [
    "packages/cli/src/gate.ts",
    "packages/cli/src/init.samples.e2e.test.ts",
    "package-lock.json",
  ]) {
    assert.deepEqual(chosen("pull_request", [file]), SAMPLES_E2E, file);
  }
  // Windows の区切りでも同じ
  assert.deepEqual(chosen("pull_request", ["packages\\cli\\src\\stack-detect.ts"]), SAMPLES_E2E);
  // サンプルも変えれば、そのサンプルの残りの OS も足す
  assert.deepEqual(
    chosen("pull_request", ["packages/cli/src/gate.ts", "examples/mobile-flutter/lib/main.dart"]),
    [
      "web-ts",
      "api-ts",
      "desktop-ts:ubuntu-latest",
      "mobile-flutter:android/ubuntu-latest",
      "mobile-flutter:ios/macos-latest",
      "cli-py",
      "cloud-py",
    ],
  );
});

test("一覧が欠けうるほど多い変更は、すべてを動かす", () => {
  const many = Array.from({ length: MAX_LISTED_FILES }, (_, i) => `docs/${i}.md`);
  assert.deepEqual(chosen("pull_request", many), ALL);
});

test("出力は、matrix のないジョブが true・false、あるジョブが組み合わせの JSON", () => {
  assert.deepEqual(toOutputs(selectJobs("pull_request", ["packages/cli/src/gate.ts"])), {
    web_ts: "true",
    api_ts: "true",
    desktop_ts: '[{"os":"ubuntu-latest"}]',
    mobile_flutter: '[{"platform":"android","os":"ubuntu-latest"}]',
    shelf_py: "false",
    cli_py: "true",
    cloud_py: "true",
  });
  assert.deepEqual(toOutputs(selectJobs("pull_request", ["README.md"])), {
    web_ts: "false",
    api_ts: "false",
    desktop_ts: "[]",
    mobile_flutter: "[]",
    shelf_py: "false",
    cli_py: "false",
    cloud_py: "false",
  });
  assert.match(summarize(selectJobs("pull_request", ["README.md"])), /Node の check だけ/);
});

test("コマンドとして、標準入力の変更ファイルから出力を書く", () => {
  const result = spawnSync(
    process.execPath,
    [join(repoRoot, "scripts/ci-jobs.ts"), "pull_request"],
    {
      input: "examples/cloud-py/README.md\r\n\r\n",
      encoding: "utf8",
      env: { ...process.env, GITHUB_OUTPUT: "", GITHUB_STEP_SUMMARY: "" },
      timeout: 30_000,
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^cloud_py=true$/m);
  assert.match(result.stdout, /^web_ts=false$/m);
  assert.match(result.stdout, /^desktop_ts=\[\]$/m);
});
