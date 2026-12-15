/**
 * ビルドした CLI（dist/okloom.js）と偽の claude で、採点 → `okloom impossible` の通しの流れを確かめる
 * （decisions.md「M4 #120」）。
 *
 * 1. 1 回目の採点：ゲートに 2 回落ちて人に回る事例（解けなかった）・合う事例・claude が未ログインで止まる事例
 *    （判定できない）を動かし、`okloom impossible --eval` で解けなかった事例だけを `.okloom/IMPOSSIBLE.md` に
 *    記録する。項目（事例 ID・タスク・プロンプト・文脈・失敗したチェック・原因の分類・実行記録の場所）を確かめる
 * 2. 同じ採点をもう一度反映しても、記録は変わらない
 * 3. 2 回目の採点で、記録した事例が解けると「解けるようになった」に移り、出力に示す
 *
 * どれも gh を一度も呼ばないこと（GitHub を使わないこと）を確かめる。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ImpossibleFile, ImpossibleReport } from "./impossible.ts";
import { evalsDirOf } from "./records.ts";
import { type CliRun, fakeLogs, runCli } from "./testing/cli-run.ts";
import type { FakeRun } from "./testing/fake-claude.ts";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const entry = join(packageDir, "dist", "okloom.js");
const ownVersion = (
  JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as { version: string }
).version;
const fakeClaude = fileURLToPath(new URL("./testing/fake-claude.ts", import.meta.url));
const fakeGh = fileURLToPath(new URL("./testing/fake-gh.ts", import.meta.url));
const workDir = mkdtempSync(join(tmpdir(), "okloom-impossible-e2e-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

// node --test の子だと分かる環境変数を、ゲートが動かすコマンドに渡さない
const { NODE_TEST_CONTEXT: _, ...baseEnv } = process.env;

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

const config = {
  version: 1,
  check: { commands: ["node check.mjs"] },
  e2e: { commands: ["node e2e.mjs"], evidence: ["evidence/"] },
  protectedPaths: ["check.mjs", "e2e.mjs"],
  issueLabels: ["okloom"],
  maxFailures: 2,
  approval: { maxChangedFiles: 5, maxChangedLines: 50 },
};

// ① は値が broken で始まれば落ちる。② は証拠を残す
const CHECK = `import { readFileSync } from "node:fs";
if (readFileSync("src/value.txt", "utf8").trim().startsWith("broken")) {
  console.error("check: value is broken");
  process.exit(1);
}
`;
const E2E = `import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
mkdirSync("evidence", { recursive: true });
writeFileSync("evidence/result.txt", "value=" + readFileSync("src/value.txt", "utf8"));
`;
const SHOW = `import { readFileSync } from "node:fs";
process.stdout.write(readFileSync("src/value.txt", "utf8"));
`;
// 本文に ``` を入れ、記録の囲みが崩れないことも確かめる
const body =
  "### ゴール\n\n値を ok にする\n\n```text\nok\n```\n\n### 理由\n\n使う人がいるため\n\n### 完了条件\n\n- src/value.txt が ok になっている\n";

const repo = join(workDir, "repo");
mkdirSync(repo, { recursive: true });
git(["init", "--quiet", "--initial-branch=main"], repo);
git(["config", "user.name", "okloom-test"], repo);
git(["config", "user.email", "okloom-test@example.invalid"], repo);
git(["config", "commit.gpgsign", "false"], repo);
write(repo, {
  "app/.okloom/config.json": `${JSON.stringify(config, null, 2)}\n`,
  "app/.gitignore": "evidence/\n",
  "app/check.mjs": CHECK,
  "app/e2e.mjs": E2E,
  "app/show.mjs": SHOW,
  "app/src/value.txt": "base\n",
});
git(["add", "-A"], repo);
git(["commit", "--quiet", "-m", "app"], repo);
const base = git(["rev-parse", "HEAD"], repo);
const showOk = { kind: "command", command: "node show.mjs", exitCode: 0, stdout: "ok\n" };
for (const id of ["hard", "solve-ok", "stopped"]) {
  write(repo, {
    [`app/.okloom/evals/${id}/case.json`]: `${JSON.stringify(
      { version: 1, title: `事例 ${id}`, base, expect: "solved", checks: [showOk], tags: [] },
      null,
      2,
    )}\n`,
    [`app/.okloom/evals/${id}/issue.md`]: body,
  });
}
git(["add", "-A"], repo);
git(["commit", "--quiet", "-m", "evals"], repo);

function worker(value: string): FakeRun {
  return {
    expect: { agent: "okloom:worker" },
    writeFiles: { "src/value.txt": `${value}\n` },
    commands: [
      ["git", "add", "-A"],
      ["git", "commit", "--quiet", "-m", `value を ${value} にする`],
    ],
    structuredOutput: { summary: `value を ${value} にしました`, okloomReports: [] },
    result: `value を ${value} にしました`,
    costUsd: 0.5,
  };
}

const evaluatorPass: FakeRun = {
  expect: { agent: "okloom:evaluator" },
  structuredOutput: {
    criteria: [
      { index: 1, result: "pass", reason: "満たしている", evidence: ["app/src/value.txt"] },
    ],
    concerns: [],
    summary: "満たしている",
  },
  result: "判定しました",
  costUsd: 0.25,
};

const ghState = join(workDir, "gh-state.json");
writeFileSync(ghState, JSON.stringify({ labels: [], issues: [] }));

function cli(command: string, args: readonly string[], script: string | null = null): CliRun {
  return runCli([command, ...args], {
    cwd: join(repo, "app"),
    logs: fakeLogs({ ghState, ...(script === null ? {} : { script }) }),
    env: {
      ...baseEnv,
      OKLOOM_HOME: join(workDir, "home"),
      OKLOOM_GH: fakeGh,
      OKLOOM_FAKE_GH_STATE: ghState,
      OKLOOM_CLAUDE: fakeClaude,
      ...(script === null ? {} : { OKLOOM_FAKE_CLAUDE_SCRIPT: script }),
    },
  });
}

/** 採点を動かし、新しくできた採点 ID を返す */
function evaluate(name: string, runs: readonly unknown[], args: readonly string[] = []): string {
  const script = join(workDir, `${name}.json`);
  writeFileSync(script, JSON.stringify({ runs }));
  const dir = evalsDirOf(repo);
  const before = new Set(existsSync(dir) ? readdirSync(dir) : []);
  const result = cli("eval", args, script);
  assert.equal(result.status, 0, result.detail);
  const created = readdirSync(dir).filter((id) => !before.has(id));
  assert.equal(created.length, 1);
  return created[0] ?? "";
}

const md = join(repo, "app", ".okloom", "IMPOSSIBLE.md");
const json = join(repo, "app", ".okloom", "impossible.json");

test("解けなかった事例を IMPOSSIBLE.md に記録し、次の採点で解けたら解けるようになったと示す", () => {
  assert.ok(existsSync(entry), `${entry} がありません。先に npm run build を実行してください`);

  // 1 回目の採点（事例は ID の順に動く：hard → solve-ok → stopped）
  const first = evaluate("first", [
    worker("broken"),
    worker("broken-again"),
    worker("ok"),
    evaluatorPass,
    { apiError: "no_credential", result: "Not logged in · Please run /login", isError: true },
  ]);
  const recorded = cli("impossible", ["--eval", first, "--json"]);
  assert.equal(recorded.status, 0, recorded.detail);
  const report = JSON.parse(recorded.stdout) as ImpossibleReport;
  assert.deepEqual(
    report.judgements.map((j) => [j.caseId, j.verdict]),
    [
      ["hard", "unsolved"],
      ["solve-ok", "solved"],
      ["stopped", "undetermined"],
    ],
  );
  assert.deepEqual(
    report.changes.map((c) => [c.caseId, c.kind]),
    [
      ["hard", "recorded"],
      ["stopped", "undetermined"],
    ],
  );
  assert.deepEqual(report.written, ["app/.okloom/IMPOSSIBLE.md", "app/.okloom/impossible.json"]);

  const file = JSON.parse(readFileSync(json, "utf8")) as ImpossibleFile;
  assert.deepEqual(
    file.entries.map((e) => [e.caseId, e.status]),
    [["hard", "unsolved"]],
  );
  const text = readFileSync(md, "utf8");
  // 事例 ID とタスク（題名と本文。本文の ``` で囲みが崩れない）
  assert.match(text, /### `hard` 事例 hard/);
  assert.match(text, /````markdown\n### ゴール\n\n値を ok にする\n\n```text\nok\n```\n/);
  // 作業役に渡したプロンプト（1 回目の試行。やり直しの節はない。中の ``` より長い囲み）
  assert.match(
    text,
    /````text\nあなたは Okloom の作業役です。GitHub Issue #0 を実装してください。/,
  );
  const prompt = file.entries[0]?.evidence.prompt?.text ?? "";
  assert.match(prompt, /"title": "事例 hard"/);
  assert.doesNotMatch(prompt, /## やり直し/);
  // 文脈
  assert.match(
    text,
    new RegExp(
      `- 文脈: ベースのコミット \`${base}\`、ハーネス okloom ${ownVersion.replaceAll(".", "\\.")}`,
    ),
  );
  // 失敗の原因の分類（okloom failures と同じ）と試行ごとの不合格
  assert.match(
    text,
    /\| 1 \| `[^`]+` \| escalated \| `gate\.check` 検証ゲート ①：check（型・lint・テスト）が落ちた \| check\/command_failed（node check\.mjs） \| 1: `gate\.check`、2: `gate\.check` \|/,
  );
  // 失敗したチェック：人に回った回でも、最後のコミットで command を確かめる
  assert.match(
    text,
    /- 1 回目 checks\[0\]（command）failed: node show\.mjs: 標準出力が違います（期待 "ok\\n"、実際 "broken-again\\n"）/,
  );
  // 実行記録の場所（git の共通ディレクトリからの相対）
  const runId = file.entries[0]?.evidence.runs[0]?.runId ?? "";
  assert.match(text, new RegExp(`- 1 回目: \`okloom/evals/${first}/runs/${runId}/\``));
  assert.ok(existsSync(join(evalsDirOf(repo), first, "runs", runId, "run.json")));
  // ローカルの絶対パスを書かない
  assert.equal(text.includes(workDir), false);
  assert.equal(readFileSync(json, "utf8").includes(workDir), false);

  // 同じ採点をもう一度反映しても変わらない
  const again = cli("impossible", ["--eval", first]);
  assert.equal(again.status, 0, again.detail);
  assert.match(
    again.stdout,
    /反映しなかった（この採点は反映済みか、記録より古い）: hard/,
    again.detail,
  );
  assert.equal(readFileSync(md, "utf8"), text);

  // 2 回目の採点：記録した事例だけを動かし、解ける
  const second = evaluate("second", [worker("ok"), evaluatorPass], ["--case", "hard"]);
  const resolved = cli("impossible", ["--eval", second]);
  assert.equal(resolved.status, 0, resolved.detail);
  assert.match(
    resolved.stdout,
    /解けていない事例 0 件、解けるようになった事例 1 件。/,
    resolved.detail,
  );
  assert.match(resolved.stdout, /- 解けるようになった: hard（1\/1 回合った）/, resolved.detail);
  const after = readFileSync(md, "utf8");
  assert.match(after, /## 解けていない事例\n\nなし\n/);
  assert.match(
    after.slice(after.indexOf("## 解けるようになった事例")),
    new RegExp(
      `### \`hard\` 事例 hard\n\n- 解けるようになった: 採点 \`${second}\` で 1/1 回合った`,
    ),
  );
  assert.match(after, new RegExp(`\\| \`${first}\` \\| [^|]+ \\| [^|]+ \\| 0/1 \\| 1 \\|`));

  // GitHub は使わない
  assert.equal(existsSync(`${ghState}.calls.jsonl`), false);

  const missing = cli("impossible", ["--eval", "20990101T000000Z-000000"]);
  assert.equal(missing.status, 1, missing.detail);
  assert.match(missing.stderr, /result\.json がありません/, missing.detail);
});
