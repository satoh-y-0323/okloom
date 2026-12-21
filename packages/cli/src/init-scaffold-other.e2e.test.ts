/**
 * 新規アプリの骨組み（`okloom init --scaffold`。docs/decisions.md「#346」）の E2E のうち、Node の通し
 * （`init-scaffold.e2e.test.ts`）のほかの場面。言語ごとの知識のパックがない言語（Go。stack.json の ecosystem other）も
 * 断らず、作業役が書いた `okloom-commands.json` のコマンドで確かめ、監査などを「未確認」として okloom:needs-human の
 * PR にすることと、すでにアプリのあるリポジトリは断ることを確かめる（Go の道具は使わない。宣言のコマンドは node で
 * 動く）。本物の claude・GitHub は使わない。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { LABEL_NEEDS_HUMAN, LABEL_NEEDS_REVIEW } from "./forge.ts";
import { runsDirOf } from "./records.ts";
import { describeRecords, runCli } from "./testing/cli-run.ts";
import type { FakeRun } from "./testing/fake-claude.ts";
import type { FakeGhState } from "./testing/fake-gh.ts";
import { git, scaffoldFixture, stackFile } from "./testing/scaffold-e2e-fixture.ts";

const fixture = scaffoldFixture("okloom-scaffold-other-e2e-");

test("すでにアプリのあるリポジトリからは骨組みを作らない（言語とパッケージマネージャでは断らない）", () => {
  const { user } = fixture.repo("existing", {
    ".okloom/stack.json": stackFile({
      ecosystem: "python",
      runtime: null,
      language: "python",
      languageVersion: "3.13",
      packageManager: "pip",
    }),
    "pyproject.toml": '[project]\nname = "x"\nversion = "0.1.0"\n',
  });
  const result = fixture.cli("existing", []).run(user, "init", "--scaffold");
  assert.equal(result.status, 1, result.detail);
  assert.match(result.stderr, /すでにアプリのファイル（pyproject\.toml）/);
  assert.doesNotMatch(result.stderr, /pip/);
});

test("パックのない言語（Go）も断らず、作業役が書いたコマンドで確かめ、未確認の項目を書いて人に回す PR を作る", () => {
  const {
    remote: goRemote,
    user: goUser,
    main: goMain,
  } = fixture.repo("go", {
    "README.md": "# word count\n",
    ".okloom/stack.json": stackFile({
      ecosystem: "other",
      runtime: null,
      language: "go",
      languageVersion: "1.25",
      packageManager: "go",
    }),
  });

  const source = {
    url: "https://go.dev/doc/tutorial/add-a-test",
    title: "Go: Add a test",
    retrievedAt: "2026-12-21",
  };
  const goWorker: FakeRun = {
    expect: {
      agent: "okloom:worker",
      promptIncludes: [
        "言語ごとの知識のパック（出典付きのデータ）がない。断らずに作る",
        "okloom-commands.json",
      ],
    },
    writeFiles: {
      "go.mod": "module example.invalid/wc\n\ngo 1.25\n",
      ".gitignore": "e2e-results/\nokloom-scaffold-evidence/\n",
      "README.md":
        "# word count\n\n標準入力の語を数える CLI。\n\n## コマンド\n\n```shell\nnode scripts/setup.mjs\nnode scripts/check.mjs\nnode scripts/e2e.mjs\n```\n",
      "scripts/setup.mjs": 'console.log("依存はありません");\n',
      "scripts/check.mjs":
        'import { readFileSync } from "node:fs";\nif (!readFileSync("go.mod", "utf8").includes("module")) process.exit(1);\n',
      "scripts/e2e.mjs":
        'import { mkdirSync, writeFileSync } from "node:fs";\nmkdirSync("e2e-results", { recursive: true });\nwriteFileSync("e2e-results/output.txt", "3\\n");\n',
      "okloom-commands.json": `${JSON.stringify(
        {
          version: 1,
          setup: [{ command: "node scripts/setup.mjs", sources: [source] }],
          check: [{ command: "node scripts/check.mjs", sources: [source] }],
          e2e: [{ command: "node scripts/e2e.mjs", sources: [source] }],
        },
        null,
        2,
      )}\n`,
    },
    commands: [
      ["git", "add", "-A"],
      ["git", "commit", "--quiet", "-m", "骨組み"],
    ],
    result: "骨組みを作りました",
    costUsd: 0.5,
  };
  const goEvaluator: FakeRun = {
    expect: { agent: "okloom:evaluator", promptIncludes: ["okloom-commands.json"] },
    structuredOutput: {
      criteria: Array.from({ length: 8 }, (_, i) => ({
        index: i + 1,
        result: "pass",
        reason: "満たしている",
        evidence: ["okloom-scaffold-evidence/e2e-results/output.txt"],
      })),
      concerns: [],
      summary: "宣言したコマンドで check と E2E が動いている",
    },
    result: "判定しました",
    costUsd: 0.25,
  };
  const goCli = fixture.cli("go", [goWorker, goEvaluator]);

  const plan = runCli(["init", "--scaffold"], { cwd: goUser, env: goCli.env });
  assert.equal(plan.status, 0, plan.detail);
  assert.match(plan.stdout, /go（go） のスタックパックがない/);

  const result = goCli.run(goUser, "init", "--scaffold", "--run");
  // 落ちたら、ゲートの段ごとのログ（実行記録の置き場所）も失敗の文に載せる
  const scaffoldDir = join(runsDirOf(goUser), "..", "scaffold");
  assert.equal(result.status, 0, `${result.detail}\n${describeRecords(scaffoldDir)}`);
  assert.equal(git(["rev-parse", "main"], goRemote), goMain);

  const state = JSON.parse(readFileSync(goCli.ghState, "utf8")) as FakeGhState;
  const pr = state.pullRequests?.[0];
  assert.ok(pr, result.detail);
  assert.deepEqual(pr.labels, [LABEL_NEEDS_REVIEW, LABEL_NEEDS_HUMAN]);
  assert.match(pr.body, /## 未確認/);
  assert.match(pr.body, /言語ごとの知識のパックがありません（go（go））/);
  assert.match(pr.body, /check `node scripts\/check\.mjs`/);
  assert.match(pr.body, /未確認：言語ごとの知識のパックに監査のコマンドがない/);
  // 作業役が書いた宣言は、設定を作ったコミットで消し、出典は PR の本文と準備の報告に残す
  assert.match(pr.body, /## 作業役が書いたコマンドと出典/);
  assert.match(
    pr.body,
    /check `node scripts\/check\.mjs`\n {2}- Go: Add a test: https:\/\/go\.dev\/doc\/tutorial\/add-a-test（2026-12-21 取得）/,
  );
  assert.match(pr.body, /設定と準備の報告のコミットで消しました/);
  const goFiles = git(["ls-tree", "-r", "--name-only", pr.head], goRemote).split("\n");
  assert.ok(!goFiles.includes("okloom-commands.json"), goFiles.join(", "));
  const skeletonFiles = git(["ls-tree", "-r", "--name-only", `${pr.head}~2`], goRemote).split("\n");
  assert.ok(skeletonFiles.includes("okloom-commands.json"), skeletonFiles.join(", "));
  assert.match(
    git(["show", `${pr.head}:.okloom/readiness.json`], goRemote),
    /https:\/\/go\.dev\/doc\/tutorial\/add-a-test/,
  );

  // 設定は作業役が書いたコマンドから作る（okloom init --commands --run と同じ発見が宣言を見つける）
  const config = JSON.parse(git(["show", `${pr.head}:.okloom/config.json`], goRemote));
  assert.deepEqual(config.setup, ["node scripts/setup.mjs"]);
  assert.deepEqual(config.check.commands, ["node scripts/check.mjs"]);
  assert.deepEqual(config.e2e.commands, ["node scripts/e2e.mjs"]);
});
