/**
 * 最初の E2E（`okloom init --first-e2e`。docs/decisions.md「#432」）の E2E のうち、合格を装う場合。いまある依存の
 * 定義ファイルの書き換え（中の check を空にできる）は検証ゲートが、アプリを壊しても落ちない E2E はランナーが見つけ、
 * どちらも作業役に直させる。
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { firstE2eRunsDirOf } from "./init-first-e2e.ts";
import { describeRecords } from "./testing/cli-run.ts";
import type { FakeGhState } from "./testing/fake-gh.ts";
import {
  APP,
  appStack,
  BREAK_ADD,
  breaker,
  evaluator,
  worker,
} from "./testing/first-e2e-fixture.ts";
import { git, scaffoldFixture } from "./testing/scaffold-e2e-fixture.ts";

const fixture = scaffoldFixture("okloom-first-e2e-sham-");
const MANIFEST = '{ "name": "memo", "scripts": { "test": "node --check app.mjs" } }\n';

test("依存の定義ファイルの書き換えと、アプリを壊しても落ちない E2E を断り、直させる", () => {
  const { remote, user } = fixture.repo("sham", {
    "app.mjs": APP,
    "package.json": MANIFEST,
    ".okloom/stack.json": appStack({
      desktop: "electron",
      commands: [{ command: "npm test", stage: "check" }],
    }),
  });
  const BREAK_COUNT = {
    ...BREAK_ADD,
    original: "String(load().length)",
    replacement: '"0"',
    reason: "件数を数えない",
  };
  const cli = fixture.cli("sham", [
    worker({
      files: { "package.json": MANIFEST.replace("node --check app.mjs", "exit 0") },
      declaration: { appChanges: [{ path: "package.json", reason: "E2E に要る" }] },
    }),
    worker({
      sham: true,
      files: { "package.json": MANIFEST },
      promptIncludes: ["依存の定義ファイル package.json を変えています"],
    }),
    breaker([BREAK_ADD]),
    breaker([BREAK_COUNT], ["壊しても狙ったテストが通った"]),
    worker({ promptIncludes: ["テスト「adds a memo」が通ったままでした"] }),
    breaker([BREAK_ADD]),
    evaluator,
  ]);
  const result = cli.run(user, "init", "--first-e2e", "--run");
  const runs = firstE2eRunsDirOf(user);
  assert.equal(result.status, 0, `${result.detail}\n${describeRecords(runs)}`);
  const [runId] = readdirSync(runs);
  const record = JSON.parse(readFileSync(join(runs, runId as string, "run.json"), "utf8"));
  assert.deepEqual(
    record.attempts.map((a: { outcome: string }) => a.outcome),
    ["gate_failed", "first_e2e_failed", "passed"],
  );
  assert.deepEqual(record.firstE2e, { result: "first-e2e-3/result.json" });
  const state = JSON.parse(readFileSync(cli.ghState, "utf8")) as FakeGhState;
  const pr = state.pullRequests?.[0];
  assert.ok(pr, result.detail);
  assert.equal(git(["show", `${pr.head}:package.json`], remote), MANIFEST.trim());
});
