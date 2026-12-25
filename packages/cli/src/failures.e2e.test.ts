/**
 * ビルドした CLI（dist/okloom.js）で `okloom failures` を起動し、失敗を原因ごとに分類して多い順に出す
 * （decisions.md「M4 #118」）。
 *
 * 1. 採点：偽の claude で `okloom eval` を動かし、合う事例・検証をすり抜けて正解の確かめ方で落ちる事例・ゲートに
 *    2 回落ちて人に回る事例・claude が未ログインで止まる事例を作り、`okloom failures --eval <採点 ID>` で分類する
 * 2. okloom run の実行記録：本物の claude での通し試験（docs/trials/m1.md〜m3.md）を写した事例
 *    （testing/failure-cases.ts）を、run.json・gate.json・hook の記録としてリポジトリの実行記録の置き場所に書き、
 *    `okloom failures` で分類する
 * 3. `okloom impossible`（decisions.md「M4 #120」）：1 の採点の結果から、解けなかった事例だけを
 *    `.okloom/IMPOSSIBLE.md` に記録する。項目（事例 ID・タスク・プロンプト・文脈・失敗したチェック・原因の分類・
 *    実行記録の場所）を確かめ、同じ採点をもう一度反映しても変わらないこと、次の採点で解けた事例が「解けるように
 *    なった」に移ることを確かめる
 *
 * 1 と 3 は、テストの前に 1 回だけ動かした採点の結果を使う。どれも gh を一度も呼ばないこと
 * （GitHub を使わないこと）と、`okloom failures` が記録を書き換えないことを確かめる。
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
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { FailuresReport } from "./failures.ts";
import type { ImpossibleFile, ImpossibleReport } from "./impossible.ts";
import { evalsDirOf, runsDirOf } from "./records.ts";
import { type CliRun, fakeLogs, runCli } from "./testing/cli-run.ts";
import { TRIAL_FAILURE_CASES } from "./testing/failure-cases.ts";
import type { FakeRun } from "./testing/fake-claude.ts";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const entry = join(packageDir, "dist", "okloom.js");
const ownVersion = (
  JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as { version: string }
).version;
const fakeClaude = fileURLToPath(new URL("./testing/fake-claude.ts", import.meta.url));
const fakeGh = fileURLToPath(new URL("./testing/fake-gh.ts", import.meta.url));
const workDir = mkdtempSync(join(tmpdir(), "okloom-failures-e2e-"));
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
// 本文に ``` を入れ、IMPOSSIBLE.md の囲みが崩れないことも確かめる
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
for (const id of ["gate-stuck", "solve-ok", "stopped", "wrong-answer"]) {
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
    structuredOutput: {
      summary: `value を ${value} にしました`,
      okloomReports: value.startsWith("broken")
        ? [{ target: "gate", detail: "check.mjs が broken を拒むのは誤りだと思います" }]
        : [],
    },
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

/** ディレクトリの下のファイルと更新時刻（書き換えていないことを確かめる） */
function snapshot(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => {
      const path = join(e.parentPath, e.name);
      return `${path}:${statSync(path).mtimeMs}`;
    })
    .sort();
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

/** 1 回目の採点の採点 ID。「失敗の分類」と「解けなかった事例の記録」の 2 つのテストが使う */
let evalId = "";
before(() => {
  assert.ok(existsSync(entry), `${entry} がありません。先に npm run build を実行してください`);
  // 事例は ID の順に動く
  evalId = evaluate("first", [
    // gate-stuck：2 回 ① に落ちて人に回る（作業役が gate の申告を書く）
    worker("broken"),
    worker("broken-again"),
    // solve-ok：合う
    worker("ok"),
    evaluatorPass,
    // stopped：未ログインで止まる
    { apiError: "no_credential", result: "Not logged in · Please run /login", isError: true },
    // wrong-answer：検証には合格するが、command の出力が違う
    worker("okay"),
    evaluatorPass,
  ]);
});

test("採点の結果から、点数に数えなかった回を原因ごとに分類して多い順に出す（GitHub を使わない）", () => {
  const recordsBefore = snapshot(join(evalsDirOf(repo), evalId));

  const json = cli("failures", ["--eval", evalId, "--json"]);
  assert.equal(json.status, 0, json.detail);
  const report = JSON.parse(json.stdout) as FailuresReport;
  assert.equal(report.version, 1);
  assert.deepEqual(report.source, {
    kind: "eval",
    evalId,
    dir: join(evalsDirOf(repo), evalId),
  });
  assert.equal(report.total, 4);
  assert.equal(report.failed, 3);
  assert.deepEqual(
    report.causes.map((c) => [c.id, c.count, c.examples.map((e) => e.caseId)]),
    [
      ["environment.not_logged_in", 1, ["stopped"]],
      ["gate.check", 1, ["gate-stuck"]],
      ["grading.checks_failed", 1, ["wrong-answer"]],
    ],
  );
  const byCase = Object.fromEntries(report.failures.map((f) => [f.caseId ?? "", f]));
  assert.deepEqual(
    byCase["gate-stuck"]?.attempts.map((a) => [a.attempt, a.id]),
    [
      [1, "gate.check"],
      [2, "gate.check"],
    ],
  );
  assert.match(
    byCase["gate-stuck"]?.cause.detail ?? "",
    /check\/command_failed（node check\.mjs）/,
  );
  assert.equal(byCase["wrong-answer"]?.cause.detail, "落ちた確かめ方: command");
  assert.deepEqual(
    report.attemptCauses.map((c) => [c.id, c.count]),
    [
      ["gate.check", 2],
      ["environment.not_logged_in", 1],
    ],
  );
  // 作業役の申告は、LLM の出どころとして決定論の分類と分けて数える
  assert.deepEqual(
    report.reports.map((c) => [c.id, c.count, c.source]),
    [["reported.worker.gate", 1, "reported"]],
  );
  assert.equal(byCase["gate-stuck"]?.reports.length, 2);

  const table = cli("failures", ["--eval", evalId]);
  assert.equal(table.status, 0, table.detail);
  assert.match(table.stdout, new RegExp(`# 失敗の原因（採点 ${evalId}）`), table.detail);
  assert.match(table.stdout, /採点の 4 回のうち、点数に数えなかった回 3 回。/, table.detail);
  assert.match(
    table.stdout,
    /\| 1 \| 環境：claude が動けなかった（not_logged_in） \|/,
    table.detail,
  );
  assert.match(
    table.stdout,
    /\| 1 \| 作業役の申告：gate \| `reported\.worker\.gate` \| 1 \| gate-stuck/,
    table.detail,
  );

  // 記録は書き換えず、GitHub は使わない
  assert.deepEqual(snapshot(join(evalsDirOf(repo), evalId)), recordsBefore);
  assert.equal(existsSync(`${ghState}.calls.jsonl`), false);

  const missing = cli("failures", ["--eval", "20990101T000000Z-000000"]);
  assert.equal(missing.status, 1, missing.detail);
  assert.match(missing.stderr, /result\.json がありません/, missing.detail);
});

const md = join(repo, "app", ".okloom", "IMPOSSIBLE.md");
const json = join(repo, "app", ".okloom", "impossible.json");

test("解けなかった事例を IMPOSSIBLE.md に記録し、次の採点で解けたら解けるようになったと示す", () => {
  const first = evalId;
  const recorded = cli("impossible", ["--eval", first, "--json"]);
  assert.equal(recorded.status, 0, recorded.detail);
  const report = JSON.parse(recorded.stdout) as ImpossibleReport;
  assert.deepEqual(
    report.judgements.map((j) => [j.caseId, j.verdict]),
    [
      ["gate-stuck", "unsolved"],
      ["solve-ok", "solved"],
      ["stopped", "undetermined"],
      ["wrong-answer", "unsolved"],
    ],
  );
  assert.deepEqual(
    report.changes.map((c) => [c.caseId, c.kind]),
    [
      ["gate-stuck", "recorded"],
      ["stopped", "undetermined"],
      ["wrong-answer", "recorded"],
    ],
  );
  assert.deepEqual(report.written, ["app/.okloom/IMPOSSIBLE.md", "app/.okloom/impossible.json"]);

  const file = JSON.parse(readFileSync(json, "utf8")) as ImpossibleFile;
  assert.deepEqual(
    file.entries.map((e) => [e.caseId, e.status]),
    [
      ["gate-stuck", "unsolved"],
      ["wrong-answer", "unsolved"],
    ],
  );
  const text = readFileSync(md, "utf8");
  // 事例 ID とタスク（題名と本文。本文の ``` で囲みが崩れない）
  assert.match(text, /### `gate-stuck` 事例 gate-stuck/);
  assert.match(text, /````markdown\n### ゴール\n\n値を ok にする\n\n```text\nok\n```\n/);
  // 作業役に渡したプロンプト（1 回目の試行。やり直しの節はない。中の ``` より長い囲み）
  assert.match(
    text,
    /````text\nあなたは Okloom の作業役です。GitHub Issue #0 を実装してください。/,
  );
  const prompt = file.entries[0]?.evidence.prompt?.text ?? "";
  assert.match(prompt, /"title": "事例 gate-stuck"/);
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
    /反映しなかった（この採点は反映済みか、記録より古い）: gate-stuck（0\/1 回合った）、wrong-answer（0\/1 回合った）/,
    again.detail,
  );
  assert.equal(readFileSync(md, "utf8"), text);

  // 2 回目の採点：記録した事例の 1 つだけを動かし、解ける
  const second = evaluate("second", [worker("ok"), evaluatorPass], ["--case", "gate-stuck"]);
  const resolved = cli("impossible", ["--eval", second]);
  assert.equal(resolved.status, 0, resolved.detail);
  assert.match(
    resolved.stdout,
    /解けていない事例 1 件、解けるようになった事例 1 件。/,
    resolved.detail,
  );
  assert.match(
    resolved.stdout,
    /- 解けるようになった: gate-stuck（1\/1 回合った）/,
    resolved.detail,
  );
  const after = readFileSync(md, "utf8");
  // 動かさなかった事例は、解けていないまま残る
  assert.match(
    after.slice(after.indexOf("## 解けていない事例"), after.indexOf("## 解けるようになった事例")),
    /### `wrong-answer` 事例 wrong-answer/,
  );
  assert.match(
    after.slice(after.indexOf("## 解けるようになった事例")),
    new RegExp(
      `### \`gate-stuck\` 事例 gate-stuck\n\n- 解けるようになった: 採点 \`${second}\` で 1/1 回合った`,
    ),
  );
  assert.match(after, new RegExp(`\\| \`${first}\` \\| [^|]+ \\| [^|]+ \\| 0/1 \\| 1 \\|`));

  // GitHub は使わない
  assert.equal(existsSync(`${ghState}.calls.jsonl`), false);

  const missing = cli("impossible", ["--eval", "20990101T000000Z-000000"]);
  assert.equal(missing.status, 1, missing.detail);
  assert.match(missing.stderr, /result\.json がありません/, missing.detail);
});

test("通し試験の実行記録（M1〜M3 の写し）を、試験で見つけた原因どおりに分類する", () => {
  const runsDir = runsDirOf(repo);
  for (const c of TRIAL_FAILURE_CASES) {
    const dir = join(runsDir, c.run.runId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "run.json"), `${JSON.stringify(c.run, null, 2)}\n`);
    for (const [gateDir, command] of Object.entries(c.gateCommands)) {
      mkdirSync(join(dir, gateDir), { recursive: true });
      writeFileSync(
        join(dir, gateDir, "gate.json"),
        JSON.stringify({ ok: false, failure: { command } }),
      );
    }
    const jsonl = (lines: readonly unknown[]) =>
      lines.map((l) => `${JSON.stringify(l)}\n`).join("");
    if (c.stopHook.length > 0) writeFileSync(join(dir, "stop-hook.jsonl"), jsonl(c.stopHook));
    if (c.preToolUseHook.length > 0) {
      writeFileSync(join(dir, "pre-tool-use-hook.jsonl"), jsonl(c.preToolUseHook));
    }
  }
  // run.json のない実行（M1 の hook の記録だけが残った形）は読み飛ばして続ける
  mkdirSync(join(runsDir, "20261210T000000Z-noruns"), { recursive: true });
  const before = snapshot(runsDir);

  const json = cli("failures", ["--json"]);
  assert.equal(json.status, 0, json.detail);
  assert.match(json.stderr, /読み飛ばしました: 20261210T000000Z-noruns\/run\.json/, json.detail);
  const report = JSON.parse(json.stdout) as FailuresReport;
  assert.equal(report.total, TRIAL_FAILURE_CASES.length);
  const expected = TRIAL_FAILURE_CASES.filter((c) => c.expected !== null);
  assert.equal(report.failed, expected.length);
  for (const c of expected) {
    const item = report.failures.find((f) => f.runId === c.run.runId);
    assert.ok(item, c.run.runId);
    assert.equal(item.cause.id, c.expected?.cause, c.note);
    assert.deepEqual(
      item.attempts.map((a) => a.id),
      c.expected?.attempts,
      c.note,
    );
    assert.deepEqual(item.signals, c.expected?.signals, c.note);
  }
  assert.deepEqual(
    report.causes.map((c) => [c.id, c.count]),
    [
      ["evaluator.fail", 2],
      ["merge.checks_failed", 2],
      ["budget.cost", 1],
      ["publish.failed", 1],
    ],
  );

  // 期間：M2 だけ
  const m2 = cli("failures", [
    "--since",
    "2026-12-10T16:00:00Z",
    "--until",
    "2026-12-11T00:00:00Z",
  ]);
  assert.equal(m2.status, 0, m2.detail);
  assert.match(m2.stdout, /実行 7 回のうち、失敗 4 回。/, m2.detail);
  assert.match(
    m2.stdout,
    /\| 1 \| 自動マージ：CI のチェックが落ちた \| `merge\.checks_failed` \| 2 \|/,
    m2.detail,
  );
  assert.doesNotMatch(m2.stdout, /evaluator\.fail/, m2.detail);

  assert.deepEqual(snapshot(runsDir), before);
  assert.equal(existsSync(`${ghState}.calls.jsonl`), false);
  assert.ok(readFileSync(join(runsDir, expected[0]?.run.runId ?? "", "run.json"), "utf8"));
});
