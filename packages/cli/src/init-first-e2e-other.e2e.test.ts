/**
 * 最初の E2E（`okloom init --first-e2e`。docs/decisions.md「#432」）の E2E のうち、枠組みの動かし方のデータがない場合。
 * 断らずに作り、未確認のこと（データがない・動かせない OS・ベースで落ちて外した check）と、変えた check の設定を
 * PR に示して人に回す。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { e2ePlatformOf } from "./e2e-methods.ts";
import { LABEL_NEEDS_HUMAN, LABEL_NEEDS_REVIEW } from "./forge.ts";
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
import { makeOutside } from "./testing/outside-link.ts";
import { scaffoldFixture } from "./testing/scaffold-e2e-fixture.ts";

const fixture = scaffoldFixture("okloom-first-e2e-other-");

test("動かし方のデータがない枠組みも断らず、未確認のこと・外した check・変えた check の設定を PR に示す", () => {
  // 整形のコマンドは、管理しているディレクトリを外へのリンクに替える
  const outside = makeOutside(join(fixture.workDir, "outside"), { "a.txt": "outside" });
  const { user } = fixture.repo("other", {
    "app.mjs": APP,
    "tsconfig.json": "{}\n",
    "lib/a.txt": "lib",
    "format.cjs": outside.linkCode("lib"),
    ".github/workflows/ci.yml":
      "on: push\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node format.cjs --write\n",
    ".okloom/stack.json": appStack({
      desktop: "unknown-ui",
      commands: [
        { command: "node --check app.mjs", stage: "check" },
        { command: "node missing.mjs", stage: "check" },
      ],
    }),
  });
  const other = e2ePlatformOf(process.platform) === "macos" ? "linux" : "macos";
  const cli = fixture.cli("other", [
    worker({
      promptIncludes: ["Okloom の同梱のデータにない。断らずに作る", "node missing.mjs"],
      files: { "tsconfig.json": '{ "files": [] }\n' },
      declaration: {
        platforms: [e2ePlatformOf(process.platform), other],
        appChanges: [{ path: "tsconfig.json", reason: "E2E を型の確かめから外す" }],
      },
    }),
    breaker([BREAK_ADD]),
    evaluator,
  ]);
  const result = cli.run(user, "init", "--first-e2e", "--run");
  assert.equal(result.status, 0, `${result.detail}\n${describeRecords(firstE2eRunsDirOf(user))}`);
  assert.match(result.stdout, /整形 node format\.cjs --write/, result.detail);
  outside.assertKept("整形の後に戻すときも、片付けでも、worktree の外は変えない");
  const state = JSON.parse(readFileSync(cli.ghState, "utf8")) as FakeGhState;
  const pr = state.pullRequests?.[0];
  assert.ok(pr, result.detail);
  assert.deepEqual(pr.labels, [LABEL_NEEDS_REVIEW, LABEL_NEEDS_HUMAN]);
  // check の設定の変更は、宣言があっても目立つ所に分けて示し、人に回す
  assert.match(pr.body, /check（型・lint・テスト）の設定を変えています。\*\*.*`tsconfig\.json`/);
  assert.match(pr.body, /ベースのコミットで落ちるので外しました.*`node missing\.mjs`（落ちる）/);
  assert.match(pr.body, /## 未確認/);
  assert.match(pr.body, /枠組みごとの E2E の動かし方が、Okloom の同梱のデータにありません/);
  assert.match(pr.body, new RegExp(`${other} での E2E：この機械では動かせない`));
});
