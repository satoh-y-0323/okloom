/**
 * CI（`.github/workflows/ci.yml`）で、サンプルアプリのジョブのどれを動かすかを決める（docs/decisions.md「#294」）。
 *
 * PR のときは、変えたパスからジョブ（と OS）を選ぶ。main への push・毎日の定時の実行・手での実行では、すべてを動かす。
 * Node の check のジョブはここで選ばず、PR でもいつも動かす（ルートの lint・docs の確かめがあるため）。
 *
 * パスとジョブの対応は、このファイルの表（`SAMPLE_UNITS`・`ALL_JOBS_PATHS`・`SAMPLES_E2E_PATHS`）だけに書く。
 *
 * 使い方：`node scripts/ci-jobs.ts <イベント名>`。PR のときは変えたファイルのパスを標準入力に 1 行ずつ渡す
 * （名前を変えたファイルは前の名前も）。結果を `GITHUB_OUTPUT` に書き（ないときは標準出力）、選んだ理由を標準出力と
 * `GITHUB_STEP_SUMMARY` に書く。
 */
import { appendFileSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** サンプルのジョブの 1 つの組み合わせ（matrix の 1 つ）。 */
export type SampleUnit = {
  /** ci.yml の `needs.changes.outputs` の名前 */
  readonly output: string;
  /** サンプルのディレクトリ（`examples/<名前>/`） */
  readonly sample: string;
  /** matrix の 1 つ。matrix のないジョブは undefined */
  readonly matrix?: Readonly<Record<string, string>>;
  /** このジョブの中で、ゲートと init の E2E（gate.samples・init.samples）を回すか */
  readonly samplesE2e: boolean;
};

/** ci.yml のサンプルのジョブと、その matrix の組み合わせのすべて。ci.yml を変えたら合わせる。 */
export const SAMPLE_UNITS: readonly SampleUnit[] = [
  { output: "web_ts", sample: "web-ts", samplesE2e: true },
  { output: "api_ts", sample: "api-ts", samplesE2e: true },
  { output: "desktop_ts", sample: "desktop-ts", matrix: { os: "ubuntu-latest" }, samplesE2e: true },
  {
    output: "desktop_ts",
    sample: "desktop-ts",
    matrix: { os: "windows-latest" },
    samplesE2e: false,
  },
  { output: "desktop_ts", sample: "desktop-ts", matrix: { os: "macos-latest" }, samplesE2e: false },
  {
    output: "mobile_flutter",
    sample: "mobile-flutter",
    matrix: { platform: "android", os: "ubuntu-latest" },
    samplesE2e: true,
  },
  {
    output: "mobile_flutter",
    sample: "mobile-flutter",
    matrix: { platform: "ios", os: "macos-latest" },
    samplesE2e: false,
  },
  { output: "shelf_py", sample: "shelf-py", samplesE2e: false },
  { output: "cli_py", sample: "cli-py", samplesE2e: true },
  { output: "cloud_py", sample: "cloud-py", samplesE2e: true },
];

/** 変えたら、すべてのジョブを動かすパス（CI の定義そのものと、この選び方）。 */
export const ALL_JOBS_PATHS: readonly string[] = [
  ".github/workflows/ci.yml",
  "scripts/ci-jobs.ts",
  "scripts/ci-jobs.test.ts",
];

/**
 * 変えたら、ゲートと init の E2E を回すジョブ（`samplesE2e`）を動かすパス。サンプルを使って確かめる CLI の部分：
 * 3 つのテストとその道具、ゲート（`gate.ts` とその部品）、テストの品質の段、init と差分テスト、写しの正本、ビルドとテストの土台。
 * import をたどると `cli.ts` を通って CLI のほぼ全部に届くので、たどらずに名前で書く（取りこぼしは main への push と
 * 毎日の実行で見つかる）。
 */
export const SAMPLES_E2E_PATHS: readonly string[] = [
  // テストとその道具
  "packages/cli/src/gate.samples.e2e.test.ts",
  "packages/cli/src/init.samples.e2e.test.ts",
  "packages/cli/src/test-quality.samples.e2e.test.ts",
  "packages/cli/src/any-language.samples.e2e.test.ts",
  "packages/cli/src/testing/any-language-e2e-fixture.ts",
  "packages/cli/src/testing/cli-run.ts",
  "packages/cli/src/testing/enforce-draft.ts",
  "packages/cli/src/testing/fake-claude.ts",
  "packages/cli/src/testing/fake-gh.ts",
  // 検証ゲート
  "packages/cli/src/gate.ts",
  "packages/cli/src/git.ts",
  "packages/cli/src/worktree-guard.ts",
  "packages/cli/src/commit-view.ts",
  "packages/cli/src/http-evidence.ts",
  "packages/cli/src/mobile-platforms.ts",
  "packages/cli/src/output-encoding.ts",
  "packages/cli/src/production-commands.ts",
  "packages/cli/src/cloud-env.ts",
  "packages/cli/src/leftover-processes.ts",
  "packages/cli/src/real-path.ts",
  "packages/cli/src/config.ts",
  // テストの品質の段（#347）と、その道具の版とコマンドを持つスタックパック
  "packages/cli/src/test-quality.ts",
  "packages/cli/src/mutation.ts",
  "packages/cli/src/mutation-scratch.ts",
  "packages/cli/src/mutation-target.ts",
  "packages/cli/src/parameterize.ts",
  "packages/cli/src/test-links.ts",
  "packages/cli/src/quality-tool-run.ts",
  "packages/cli/src/stack-pack.ts",
  "packages/cli/packs/node-typescript.json",
  "packages/cli/packs/python-uv.json",
  "packages/cli/packs/tools/stryker/package.json",
  "packages/cli/packs/tools/stryker/package-lock.json",
  // init と差分テスト
  "packages/cli/src/init.ts",
  "packages/cli/src/init-commands.ts",
  "packages/cli/src/init-baseline.ts",
  "packages/cli/src/init-format.ts",
  "packages/cli/src/init-project-layer.ts",
  "packages/cli/src/project-layer.ts",
  "packages/cli/src/baseline.ts",
  "packages/cli/src/baseline-format.ts",
  "packages/cli/src/readiness.ts",
  "packages/cli/src/sandbox-observe.ts",
  "packages/cli/src/sandbox-enforce.ts",
  "packages/cli/src/command-discovery.ts",
  "packages/cli/src/ci-commands.ts",
  "packages/cli/src/ci-script.ts",
  "packages/cli/src/project-markers.ts",
  "packages/cli/packs/common/project-markers.json",
  "packages/cli/src/test-paths.ts",
  "packages/cli/src/stack.ts",
  "packages/cli/src/stack-detect.ts",
  "packages/cli/src/toml.ts",
  "packages/cli/src/version-range.ts",
  // packages/cli/src/ に写しを置くものの正本
  "plugin/lib/config.ts",
  "plugin/lib/git.ts",
  "plugin/lib/output-encoding.ts",
  "plugin/lib/production-commands.ts",
  // ビルドとテストの土台
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "packages/cli/package.json",
  "packages/cli/tsconfig.build.json",
  "scripts/test-env.ts",
  "scripts/process-log-dir.ts",
  "scripts/test-timeout.ts",
];

/** PR の変更ファイルの一覧を API で読める上限。これ以上は一覧が欠けるので、すべてを動かす。 */
export const MAX_LISTED_FILES = 3000;

export type Selection = {
  /** `SAMPLE_UNITS` の並びで、動かすもの */
  readonly units: readonly SampleUnit[];
  /** 選んだ理由（人が読む） */
  readonly reasons: readonly string[];
};

/** イベントと変えたファイルから、動かすサンプルのジョブを選ぶ。 */
export function selectJobs(event: string, changedFiles: readonly string[]): Selection {
  if (event !== "pull_request") {
    return { units: SAMPLE_UNITS, reasons: [`${event} なので、すべてのジョブを動かす`] };
  }
  if (changedFiles.length >= MAX_LISTED_FILES) {
    return {
      units: SAMPLE_UNITS,
      reasons: [
        `変えたファイルが ${changedFiles.length} 件で一覧が欠けうるので、すべてのジョブを動かす`,
      ],
    };
  }
  const files = changedFiles.map((file) => file.replaceAll("\\", "/"));
  const reasons: string[] = [];
  const all = files.filter((file) => ALL_JOBS_PATHS.includes(file));
  if (all.length > 0) {
    return {
      units: SAMPLE_UNITS,
      reasons: [`CI の定義か選び方を変えたので、すべてのジョブを動かす（${all.join("、")}）`],
    };
  }
  const chosen = new Set<SampleUnit>();
  const samplesE2e = files.filter((file) => SAMPLES_E2E_PATHS.includes(file));
  if (samplesE2e.length > 0) {
    for (const unit of SAMPLE_UNITS) {
      if (unit.samplesE2e) chosen.add(unit);
    }
    reasons.push(
      `ゲートと init の E2E が確かめる部分を変えたので、それを回すジョブを動かす（${samplesE2e.join("、")}）`,
    );
  }
  const samples = [...new Set(SAMPLE_UNITS.map((unit) => unit.sample))];
  for (const sample of samples) {
    const prefix = `examples/${sample}/`;
    const touched = files.filter((file) => file.startsWith(prefix));
    if (touched.length === 0) continue;
    for (const unit of SAMPLE_UNITS) {
      if (unit.sample === sample) chosen.add(unit);
    }
    reasons.push(`${prefix} を変えたので、そのジョブを動かす（${touched.length} ファイル）`);
  }
  if (reasons.length === 0) {
    reasons.push("サンプルのジョブに関係するパスを変えていないので、Node の check だけを動かす");
  }
  return { units: SAMPLE_UNITS.filter((unit) => chosen.has(unit)), reasons };
}

/**
 * ci.yml に渡す値。matrix のないジョブは `"true"`・`"false"`、matrix のあるジョブは選んだ組み合わせの JSON の配列
 * （空なら `[]`）。
 */
export function toOutputs(selection: Selection): Record<string, string> {
  const outputs: Record<string, string> = {};
  for (const output of new Set(SAMPLE_UNITS.map((unit) => unit.output))) {
    const units = SAMPLE_UNITS.filter((unit) => unit.output === output);
    const chosen = selection.units.filter((unit) => unit.output === output);
    if (units.some((unit) => unit.matrix !== undefined)) {
      outputs[output] = JSON.stringify(chosen.map((unit) => unit.matrix));
    } else {
      outputs[output] = chosen.length > 0 ? "true" : "false";
    }
  }
  return outputs;
}

function describeUnit(unit: SampleUnit): string {
  const matrix = unit.matrix === undefined ? "" : ` (${Object.values(unit.matrix).join(", ")})`;
  return `examples/${unit.sample}${matrix}`;
}

/** 人が読む要約（Markdown）。 */
export function summarize(selection: Selection): string {
  const lines = [
    "## サンプルのジョブの選び方（scripts/ci-jobs.ts）",
    "",
    ...selection.reasons.map((r) => `- ${r}`),
    "",
  ];
  lines.push("ジョブ：");
  for (const unit of SAMPLE_UNITS) {
    lines.push(`- ${selection.units.includes(unit) ? "動かす" : "飛ばす"}：${describeUnit(unit)}`);
  }
  return `${lines.join("\n")}\n`;
}

function main(): void {
  const event = process.argv[2];
  if (event === undefined) {
    process.stderr.write(
      "使い方: node scripts/ci-jobs.ts <イベント名>（PR のときは変えたファイルを標準入力に）\n",
    );
    process.exit(2);
  }
  const files =
    event === "pull_request"
      ? readFileSync(0, "utf8")
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line !== "")
      : [];
  const selection = selectJobs(event, files);
  const outputs = Object.entries(toOutputs(selection))
    .map(([key, value]) => `${key}=${value}\n`)
    .join("");
  const summary = summarize(selection);
  process.stdout.write(summary);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, outputs);
  } else {
    process.stdout.write(outputs);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
