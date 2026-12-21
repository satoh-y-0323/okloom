/**
 * テスト用の偽のミューテーションの道具（docs/decisions.md「#347」）。scripts/test-env.ts が環境変数
 * OKLOOM_MUTATION_COMMAND で、スタックパックの道具の起動のしかた（command）だけをこれに差し替える。引数はパックの
 * まま渡るので、Stryker の形（`run <設定のファイル>`）なら設定の jsonReporter.fileName に
 * mutation-testing-report-schema の JSON を書き、mutmut の形（`run`）なら置き場所 `mutants/` だけを作る。
 *
 * 動かしたディレクトリ（プロジェクトのディレクトリ）に台本 `okloom-fake-mutation.json` があれば、それに従う。なければ
 * 変異のない結果を書く（ほかの E2E が本物の道具を取ってこずに速く終わるように）。台本の項目：
 *
 * - `mutants`：変異の並び（`file` はプロジェクトのディレクトリからのパス、`line`、`status`（Killed・Survived・
 *   NoCoverage など）、`coveredBy`・`killedBy`（テストの id。テストのファイルのパスを id にする））
 * - `tests`：結果に載せるテストのファイル（id と名前はパスのまま。tap-runner と同じくファイルが単位）
 * - `exit`・`stderr`：結果を書かずに、その終了コードで終わる（道具の失敗）
 * - `dirty`：`write` のファイル（管理しているもの）の後ろに 1 行足し、`create` のファイルを作る（道具が worktree を
 *   書き換えた）。`hang` が true なら、その後に終わらずに待つ（時間の上限で止められる）
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

type FakeMutant = {
  readonly file: string;
  readonly line: number;
  readonly status: string;
  readonly coveredBy?: readonly string[];
  readonly killedBy?: readonly string[];
};

type Scenario = {
  readonly mutants?: readonly FakeMutant[];
  readonly tests?: readonly string[];
  readonly exit?: number;
  readonly stderr?: string;
  readonly dirty?: { readonly write?: readonly string[]; readonly create?: readonly string[] };
  readonly hang?: boolean;
};

const SCENARIO_FILE = "okloom-fake-mutation.json";
const scenario: Scenario = existsSync(SCENARIO_FILE)
  ? (JSON.parse(readFileSync(SCENARIO_FILE, "utf8")) as Scenario)
  : {};

for (const path of scenario.dirty?.write ?? []) appendFileSync(path, "// fake mutation\n");
for (const path of scenario.dirty?.create ?? []) {
  mkdirSync(dirname(join(process.cwd(), path)), { recursive: true });
  writeFileSync(path, "left by the fake mutation tool\n");
}
if (scenario.hang === true) {
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}
if (scenario.exit !== undefined) {
  process.stderr.write(`${scenario.stderr ?? "fake mutation failed"}\n`);
  process.exit(scenario.exit);
}

const [, configFile] = process.argv.slice(2);
if (configFile === undefined) {
  // mutmut の形：結果の置き場所だけを作る（変異なし）
  mkdirSync("mutants", { recursive: true });
} else {
  const config = JSON.parse(readFileSync(configFile, "utf8")) as {
    readonly jsonReporter: { readonly fileName: string };
    readonly mutate: readonly string[];
  };
  const files: Record<string, { language: string; source: string; mutants: unknown[] }> = {};
  for (const [index, mutant] of (scenario.mutants ?? []).entries()) {
    const file = files[mutant.file] ?? { language: "javascript", source: "", mutants: [] };
    files[mutant.file] = file;
    file.mutants.push({
      id: String(index),
      mutatorName: "ConditionalExpression",
      replacement: "true",
      status: mutant.status,
      coveredBy: mutant.coveredBy ?? [],
      killedBy: mutant.killedBy ?? [],
      location: { start: { line: mutant.line, column: 1 }, end: { line: mutant.line, column: 2 } },
    });
  }
  const testFiles = Object.fromEntries(
    (scenario.tests ?? []).map((path) => [path, { tests: [{ id: path, name: path }] }]),
  );
  writeFileSync(
    config.jsonReporter.fileName,
    `${JSON.stringify({ schemaVersion: "1", thresholds: { high: 80, low: 60 }, files, testFiles }, null, 2)}\n`,
  );
}
