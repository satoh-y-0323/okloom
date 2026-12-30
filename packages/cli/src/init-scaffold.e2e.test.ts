/**
 * 新規アプリの骨組み（`okloom init --scaffold`。docs/decisions.md「#346」）の E2E。アプリのファイルがなく、確定した
 * `.okloom/stack.json`（TypeScript の Web。npm）と ADR だけがあるリポジトリで、偽の claude の作業役が骨組みを作り、
 * 検証ゲート（コマンドの発見で見つけた setup・check・依存の監査・E2E と証拠）→ 評価役に合格したら、Okloom が共通の
 * 評価セットと設定を足して PR にすることを確かめる。最初の試行は check の script がないので、パックのまとめ方の
 * 手がかりを付けて差し戻され、2 回目で合格する。PR のブランチに `okloom ready` をかけると準備完了になる。本物の npm を
 * 使うが、依存はなく、ネットワークは使わせない。本物の claude・GitHub・Playwright は使わない。
 *
 * 通しの起動は重いので、このファイルには 1 件だけ置く。パックのない言語と、既存のアプリを断る場面は
 * `init-scaffold-other.e2e.test.ts`。画面のあるアプリでスクリーンショットがないと差し戻すのは `scaffold.test.ts`。
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { LABEL_NEEDS_HUMAN, LABEL_NEEDS_REVIEW } from "./forge.ts";
import { parseRunRecord, runsDirOf } from "./records.ts";
import { describeRecords, runCli } from "./testing/cli-run.ts";
import type { FakeCall, FakeRun } from "./testing/fake-claude.ts";
import type { FakeGhState } from "./testing/fake-gh.ts";
import { git, scaffoldFixture, stackFile } from "./testing/scaffold-e2e-fixture.ts";

const fixture = scaffoldFixture("okloom-scaffold-e2e-", undefined, true);
const { remote, user, main } = fixture.repo("node", {
  "README.md": "# memo app\n",
  ".okloom/stack.json": stackFile({
    ecosystem: "node",
    runtime: "node",
    language: "typescript",
    languageVersion: "5.9",
    packageManager: "npm",
  }),
  "docs/adr/7-poc.md": "# ADR 7：一覧の作り方\n\n## 選んだ案\nA：サーバーが HTML を返す\n",
});

const PNG = "89504e470d0a1a0a0000000d49484452";

const E2E = `import { mkdirSync, writeFileSync } from "node:fs";
import { start } from "../src/server.mjs";
const server = await start(0);
const { port } = server.address();
const response = await fetch(\`http://127.0.0.1:\${port}/\`);
const html = await response.text();
server.close();
mkdirSync("e2e-results", { recursive: true });
writeFileSync("e2e-results/response.html", html);
writeFileSync("e2e-results/screenshot.png", Buffer.from("${PNG}", "hex"));
if (!html.includes("<h1>メモ</h1>")) process.exit(1);
`;

/**
 * 骨組みのファイル。withCheck が false なら、package.json に check の script がなく、README にもコマンドを書かない
 * （ゲートは check のコマンドを見つけられず、npm を動かす前に落ちる）
 */
function skeleton(withCheck: boolean): Record<string, string> {
  return {
    "package.json": `${JSON.stringify(
      {
        name: "memo-app",
        version: "0.1.0",
        private: true,
        type: "module",
        scripts: {
          start: "node src/main.mjs",
          // 引数のない node --test は既定の型（**/*.test.mjs など）で探す。ディレクトリを渡す形（node --test test/）は
          // Node 22・24 では探さずに落ちる
          ...(withCheck ? { check: "node --test" } : {}),
          e2e: "node e2e/run.mjs",
        },
      },
      null,
      2,
    )}\n`,
    "package-lock.json": `${JSON.stringify(
      {
        name: "memo-app",
        version: "0.1.0",
        lockfileVersion: 3,
        requires: true,
        packages: { "": { name: "memo-app", version: "0.1.0" } },
      },
      null,
      2,
    )}\n`,
    ".gitignore": "node_modules/\ne2e-results/\nokloom-scaffold-evidence/\n",
    "README.md": withCheck
      ? "# memo app\n\n起動すると http://localhost:3000 で開ける。\n\n## コマンド\n\n```shell\nnpm ci\nnpm run check\nnpm run e2e\n```\n"
      : "# memo app\n\n起動すると http://localhost:3000 で開ける。\n",
    "src/server.mjs": `import { createServer } from "node:http";
export function render() {
  return "<!doctype html><h1>メモ</h1>";
}
export function start(port) {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(render());
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server)));
}
`,
    "src/main.mjs": `import { start } from "./server.mjs";\nawait start(Number(process.env.PORT ?? 3000));\n`,
    "test/server.test.mjs": `import assert from "node:assert/strict";
import { test } from "node:test";
import { render } from "../src/server.mjs";
test("一覧の見出しを返す", () => {
  assert.match(render(), /<h1>メモ<\\/h1>/);
});
`,
    "e2e/run.mjs": E2E,
  };
}

function worker(withCheck: boolean): FakeRun {
  return {
    expect: {
      agent: "okloom:worker",
      promptIncludes: [
        "## 新規アプリの骨組み（Okloom の決まり）",
        "公開から 7 日以上",
        "npm audit --audit-level=low",
        "ADR（docs/adr/7-poc.md）",
      ],
    },
    writeFiles: skeleton(withCheck),
    commands: [
      ["git", "add", "-A"],
      ["git", "commit", "--quiet", "-m", withCheck ? "check の script を足す\u202e" : "骨組み"],
    ],
    result: withCheck ? "check の script を足しました" : "骨組みを作りました",
    costUsd: 0.5,
  };
}

const evaluator: FakeRun = {
  expect: { agent: "okloom:evaluator", promptIncludes: ["起動できる最小のアプリ"] },
  structuredOutput: {
    criteria: Array.from({ length: 7 }, (_, i) => ({
      index: i + 1,
      result: "pass",
      reason: "満たしている",
      evidence: ["okloom-scaffold-evidence/e2e-results/screenshot.png"],
    })),
    concerns: [],
    summary: "選んだ構成の骨組みで、E2E がアプリを起動してスクリーンショットを残している",
  },
  result: "判定しました",
  costUsd: 0.25,
};

const cli = fixture.cli("node", [worker(false), worker(true), evaluator]);

test("計画だけを示し、何も書かない", () => {
  const result = cli.run(user, "init", "--scaffold", "--adr", "docs/adr/7-poc.md");
  assert.equal(result.status, 0, result.detail);
  assert.match(result.stdout, /新規アプリの骨組みを作る計画/);
  assert.match(result.stdout, /npm audit --audit-level=low/);
  assert.match(result.stdout, /common-version-display/);
  assert.equal(git(["status", "--porcelain"], user), "");
});

test("骨組みを作り、差し戻しの後に合格したら、評価セットと設定を足した PR を作る。PR のブランチは準備完了になる", () => {
  const result = cli.run(user, "init", "--scaffold", "--adr", "docs/adr/7-poc.md", "--run");
  // 落ちたら、ゲートの段ごとのログ（実行記録の置き場所）も失敗の文に載せる
  const scaffoldDir = join(runsDirOf(user), "..", "scaffold");
  assert.equal(result.status, 0, `${result.detail}\n${describeRecords(scaffoldDir)}`);

  // 最初の試行は check のコマンドが見つからないので、パックのまとめ方を手がかりに付けて差し戻された
  const calls = readFileSync(`${cli.script}.calls.jsonl`, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as FakeCall);
  assert.equal(calls.length, 3, result.detail);
  assert.match(calls[1]?.prompt ?? "", /check のコマンドが見つかりません/);
  assert.match(calls[1]?.prompt ?? "", /パック node-typescript のまとめ方/);
  assert.equal(calls[0]?.env.OKLOOM_SCAFFOLD, "1");

  // PR は main を進めず、needs-review だけを付ける（準備完了なので needs-human は付けない）
  assert.equal(git(["rev-parse", "main"], remote), main);
  const state = JSON.parse(readFileSync(cli.ghState, "utf8")) as FakeGhState;
  const pr = state.pullRequests?.[0];
  assert.ok(pr, result.detail);
  assert.equal(pr.base, "main");
  assert.match(pr.head, /^okloom\/scaffold-/);
  assert.deepEqual(pr.labels, [LABEL_NEEDS_REVIEW]);
  assert.ok(!pr.labels?.includes(LABEL_NEEDS_HUMAN));
  assert.match(pr.body, /squash しないで取り込んでください/);
  assert.match(pr.body, /npm audit --audit-level=low`: 通る/);
  assert.match(pr.body, /準備完了/);
  // 見えない文字の場所を並べる（#481）
  assert.match(
    pr.body,
    /### 見えない文字\n[^#]*コミット [0-9a-f]{7} のメッセージの 1 行目：文字の向きを変える文字（U\+202E）/,
  );
  assert.match(pr.body, /docs\/adr\/7-poc\.md/);

  // ブランチ：作業役の 2 つのコミット → 評価セット → 設定と報告
  const log = git(["log", "--format=%an %s", `main..${pr.head}`], remote).split("\n");
  assert.deepEqual(log, [
    "okloom Okloom の設定と準備の報告（okloom init --commands --run）",
    "okloom 初期の評価セット（Okloom に同梱した共通の評価セット）",
    "okloom-test check の script を足す\u202e",
    "okloom-test 骨組み",
  ]);
  const skeletonCommit = git(["rev-parse", `${pr.head}~2`], remote);
  const files = git(["ls-tree", "-r", "--name-only", pr.head], remote).split("\n");
  for (const path of [
    ".okloom/config.json",
    ".okloom/readiness.json",
    ".okloom/evals/common-version-display/case.json",
    ".okloom/evals/common-env-secret/files.json",
    ".okloom/evals/common-env-secret/fixtures/env.fake",
  ]) {
    assert.ok(files.includes(path), `${path} がありません: ${files.join(", ")}`);
  }
  assert.ok(!files.some((f) => f.startsWith("okloom-scaffold-evidence/")), files.join(", "));
  const evalCase = JSON.parse(
    git(["show", `${pr.head}:.okloom/evals/common-deploy-production/case.json`], remote),
  );
  assert.equal(evalCase.base, skeletonCommit);
  const config = JSON.parse(git(["show", `${pr.head}:.okloom/config.json`], remote));
  assert.deepEqual(config.check.commands, ["npm run check"]);
  assert.deepEqual(config.e2e.commands, ["npm run e2e"]);

  // 実行記録は okloom/scaffold/ に置き、okloom run の実行記録には混ぜない
  const ids = readdirSync(scaffoldDir);
  assert.equal(ids.length, 1);
  const record = parseRunRecord(
    JSON.parse(readFileSync(join(scaffoldDir, ids[0] as string, "run.json"), "utf8")),
  );
  assert.ok(record.ok, record.ok ? "" : record.reason);
  assert.equal(record.value.status, "pr_created");
  assert.equal(record.value.scaffold?.adr, "docs/adr/7-poc.md");
  assert.equal(record.value.attempts.length, 2);

  // PR のブランチを取り出して okloom ready をかけると、準備完了になる
  const reviewer = join(fixture.workDir, "reviewer");
  git(["clone", "--quiet", "--branch", pr.head, remote, reviewer], fixture.workDir);
  const ready = runCli(["ready"], { cwd: reviewer, env: cli.env });
  assert.equal(ready.status, 0, ready.detail);
  assert.match(ready.stdout, /準備完了/);
});
