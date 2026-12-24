import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  type FormatterCommands,
  formatRecordedBaseline,
  formatterCommands,
} from "./baseline-format.ts";
import { REWRITES_REASON } from "./command-discovery.ts";
import { type ProjectReport, type ReadinessFile, shellExecutor } from "./readiness.ts";
import { makeOutside } from "./testing/outside-link.ts";

const workDir = mkdtempSync(join(tmpdir(), "okloom-baseline-format-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function project(path: string, excluded: ProjectReport["excluded"]): ProjectReport {
  return {
    path,
    commands: [],
    excluded,
    notes: [],
    criteria: { checkPasses: true, e2ePasses: true, evalSet: true },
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

function readiness(projects: ProjectReport[]): ReadinessFile {
  return {
    version: 2,
    generatedAt: "2026-12-11T00:00:00.000Z",
    stackConfirmedAt: "2026-12-11T00:00:00.000Z",
    location: { kind: "worktree", commit: "a".repeat(40), uncommittedChanges: false },
    runs: 3,
    timeoutSeconds: 120,
    projects,
  };
}

let count = 0;
function repo(): string {
  count++;
  const dir = join(workDir, `repo-${count}`);
  mkdirSync(join(dir, "app", ".okloom"), { recursive: true });
  mkdirSync(join(dir, ".okloom"), { recursive: true });
  git(["init", "--quiet"], dir);
  git(["config", "user.name", "okloom-test"], dir);
  git(["config", "user.email", "okloom-test@example.invalid"], dir);
  git(["config", "commit.gpgsign", "false"], dir);
  git(["config", "core.autocrlf", "false"], dir);
  return dir;
}

test("formatterCommands：readiness.json の、プロジェクトの「書き換える」コマンドだけを読む", () => {
  const dir = repo();
  const none = formatterCommands(dir, "app");
  assert.deepEqual(none.commands, []);
  assert.match(none.reason ?? "", /readiness\.json がありません/);

  writeFileSync(
    join(dir, ".okloom", "readiness.json"),
    JSON.stringify(
      readiness([
        project("app", [
          { command: "npm run format", reason: REWRITES_REASON, sources: [] },
          { command: "sudo apt install x", reason: "マシン全体", sources: [] },
        ]),
        project("other", []),
      ]),
    ),
  );
  assert.deepEqual(formatterCommands(dir, "./app/"), {
    commands: ["npm run format"],
    timeoutMs: 120_000,
    reason: null,
  });
  const other = formatterCommands(dir, "other");
  assert.deepEqual(other.commands, []);
  assert.match(other.reason ?? "", /プロジェクト other の整形のコマンドがありません/);
  const missing = formatterCommands(dir, "web");
  assert.deepEqual(missing.commands, []);
  assert.match(missing.reason ?? "", /プロジェクト web の報告がありません/);
});

const baselineValue = { version: 1, cases: [{ id: "a", output: ["x", "y"] }] };
const written = `${JSON.stringify(baselineValue, null, 2)}\n`;

/** 記録（Okloom の書き方）と、ほかのファイルをコミットした状態から、記録だけを書き換えた作業ツリーを作る */
function prepared(formatterSource: string): string {
  const dir = repo();
  writeFileSync(join(dir, "app", ".okloom", "baseline.json"), "{}\n");
  writeFileSync(join(dir, "app", "other.json"), '{ "a": 1 }\n');
  writeFileSync(join(dir, "app", "fmt.cjs"), formatterSource);
  git(["add", "."], dir);
  git(["commit", "--quiet", "-m", "初期"], dir);
  writeFileSync(join(dir, "app", ".okloom", "baseline.json"), written);
  return dir;
}

function formatters(...commands: string[]): FormatterCommands {
  return { commands, timeoutMs: 60_000, reason: null };
}

async function format(dir: string, commands: FormatterCommands) {
  return await formatRecordedBaseline({
    worktree: dir,
    projectAbs: join(dir, "app"),
    path: "app/.okloom/baseline.json",
    formatters: commands,
    execute: shellExecutor(join(dir, "..", `logs-${count}`)),
  });
}

// タブで字下げし直し、ほかの JSON も書き換える整形のコマンド。引数で終わり方と値の変え方を選ぶ
const FORMATTER = `const fs = require("node:fs");
const mode = process.argv[2] ?? "ok";
const file = ".okloom/baseline.json";
const value = JSON.parse(fs.readFileSync(file, "utf8"));
if (mode === "change") value.cases[0].output = ["changed"];
fs.writeFileSync(file, mode === "break" ? "{" : JSON.stringify(value, null, "\\t") + "\\n");
fs.writeFileSync("other.json", JSON.stringify({ a: 1 }, null, "\\t") + "\\n");
fs.writeFileSync("created.txt", "x\\n");
process.exit(mode === "fail" || mode === "break" ? 1 : 0);
`;

test("formatRecordedBaseline：整形は記録のファイルにだけ効かせ、ほかのファイルの変更は戻す", async () => {
  const dir = prepared(FORMATTER);
  const result = await format(dir, formatters("node fmt.cjs"));
  assert.equal(result.applied, true);
  assert.deepEqual(result.commands, [{ command: "node fmt.cjs", outcome: "pass" }]);
  assert.match(result.note, /整形のコマンドで記録を整えました/);
  const text = readFileSync(join(dir, "app", ".okloom", "baseline.json"), "utf8");
  assert.equal(text, `${JSON.stringify(baselineValue, null, "\t")}\n`);
  assert.equal(readFileSync(join(dir, "app", "other.json"), "utf8"), '{ "a": 1 }\n');
  // ほかのファイルの書き換えは戻し、新しく作ったファイルは消す
  assert.equal(git(["status", "--porcelain"], dir), "M app/.okloom/baseline.json");
});

test("formatRecordedBaseline：整形のコマンドがディレクトリをリンクに替えても、元に戻し、外のファイルは変えない", async () => {
  const outside = makeOutside(join(workDir, "outside"), { "a.txt": "外\n", "keep.txt": "外\n" });
  const dir = prepared(
    `${FORMATTER.replace("process.exit", "exitWith")}
${outside.linkCode("docs")}
${outside.linkCode("made")}
`.replace("exitWith", "process.exitCode = "),
  );
  mkdirSync(join(dir, "app", "docs"));
  writeFileSync(join(dir, "app", "docs", "a.txt"), "a\n");
  writeFileSync(join(dir, "app", "docs", "b.txt"), "b\n");
  git(["add", "app/docs"], dir);
  git(["commit", "--quiet", "-m", "docs"], dir);
  const result = await format(dir, formatters("node fmt.cjs"));
  assert.equal(result.applied, true, result.note);
  outside.assertKept();
  assert.equal(readFileSync(join(dir, "app", "docs", "b.txt"), "utf8"), "b\n");
  assert.equal(git(["status", "--porcelain"], dir), "M app/.okloom/baseline.json");
});

test("formatRecordedBaseline：0 以外で終わっても、値が同じなら整形したものを使う", async () => {
  const dir = prepared(FORMATTER);
  const result = await format(dir, formatters("node fmt.cjs fail"));
  assert.equal(result.applied, true);
  assert.deepEqual(result.commands, [{ command: "node fmt.cjs fail", outcome: "fail" }]);
  assert.match(result.note, /落ちた整形のコマンド：node fmt\.cjs fail（fail）/);
  assert.equal(
    readFileSync(join(dir, "app", ".okloom", "baseline.json"), "utf8"),
    `${JSON.stringify(baselineValue, null, "\t")}\n`,
  );
});

test("formatRecordedBaseline：値が変わった・読めなくなったら、整形を捨てて Okloom の書いた中身に戻す", async () => {
  for (const mode of ["change", "break"]) {
    const dir = prepared(FORMATTER);
    const result = await format(dir, formatters(`node fmt.cjs ${mode}`));
    assert.equal(result.applied, false, mode);
    assert.match(result.note, /整形を捨てて Okloom の書き方のまま記録しました/);
    assert.equal(readFileSync(join(dir, "app", ".okloom", "baseline.json"), "utf8"), written);
    assert.equal(readFileSync(join(dir, "app", "other.json"), "utf8"), '{ "a": 1 }\n');
  }
});

test("formatRecordedBaseline：コマンドがない・見つからないときは、Okloom の書き方のまま進む", async () => {
  const dir = prepared(FORMATTER);
  const none = await format(dir, { commands: [], timeoutMs: 1000, reason: "報告がない" });
  assert.deepEqual(none, {
    commands: [],
    applied: false,
    note: "整形のコマンドがないので、Okloom の書き方のまま記録しました（報告がない）",
  });
  const missing = await format(dir, formatters("okloom-no-such-formatter --write"));
  assert.equal(missing.applied, false);
  assert.deepEqual(missing.commands, [
    { command: "okloom-no-such-formatter --write", outcome: "missing" },
  ]);
  assert.match(missing.note, /記録は変わりませんでした。落ちた整形のコマンド/);
  assert.equal(readFileSync(join(dir, "app", ".okloom", "baseline.json"), "utf8"), written);
});
