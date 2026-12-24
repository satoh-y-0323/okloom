/**
 * 最初の E2E（`okloom init --first-e2e`。docs/decisions.md「#432」）の E2E のうち、枠組みの動かし方のデータがない場合。
 * 断らずに作り、未確認のこと（データがない・動かせない OS・ベースで落ちて外した check）を PR に示して人に回す。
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

test("動かし方のデータがない枠組みも断らず、未確認のことと外した check を PR に示す", () => {
  // 整形のコマンドは、管理しているディレクトリを外へのリンクに替える
  const outside = makeOutside(join(fixture.workDir, "outside"), { "a.txt": "outside" });
  const { user } = fixture.repo("other", {
    "app.mjs": APP,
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
      declaration: { platforms: [e2ePlatformOf(process.platform), other] },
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
  assert.match(pr.body, /ベースのコミットで落ちるので外しました.*`node missing\.mjs`（落ちる）/);
  assert.match(pr.body, /## 未確認/);
  assert.match(pr.body, /枠組みごとの E2E の動かし方が、Okloom の同梱のデータにありません/);
  assert.match(pr.body, new RegExp(`${other} での E2E：この機械では動かせない`));
});
