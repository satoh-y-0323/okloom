/**
 * 新規アプリの骨組み（`okloom init --scaffold`。docs/decisions.md「#346」）の E2E。アプリのファイルがなく、確定した
 * `.okloom/stack.json`（TypeScript の Web。npm）と ADR だけがあるリポジトリで、偽の claude の作業役が骨組みを作り、
 * 検証ゲート（コマンドの発見で見つけた setup・check・依存の監査・E2E と証拠）→ 評価役に合格したら、Okloom が共通の
 * 評価セットと設定を足して PR にすることを確かめる。最初の試行は E2E がスクリーンショットを作らないので差し戻され、
 * 2 回目で合格する。PR のブランチに `okloom ready` をかけると準備完了になる。本物の npm を使うが、依存はなく、
 * レジストリには問い合わせない。本物の claude・GitHub・Playwright は使わない。
 *
 * 言語ごとの知識のパックがない言語（Go。stack.json の ecosystem other）も断らず、作業役が書いた
 * `okloom-commands.json` のコマンドで確かめ、監査などを「未確認」として okloom:needs-human の PR にすることも
 * 確かめる（Go の道具は使わない。宣言のコマンドは node で動く）
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { LABEL_NEEDS_HUMAN, LABEL_NEEDS_REVIEW } from "./forge.ts";
import { parseRunRecord, runsDirOf } from "./records.ts";
import { type CliRun, fakeLogs, runCli } from "./testing/cli-run.ts";
import type { FakeCall, FakeRun } from "./testing/fake-claude.ts";
import type { FakeGhState } from "./testing/fake-gh.ts";

const baseEnv = (() => {
  const { NODE_TEST_CONTEXT: _, ...rest } = process.env;
  return rest;
})();
const fakeClaude = fileURLToPath(new URL("./testing/fake-claude.ts", import.meta.url));
const fakeGh = fileURLToPath(new URL("./testing/fake-gh.ts", import.meta.url));
const workDir = realpathSync.native(mkdtempSync(join(tmpdir(), "okloom-scaffold-e2e-")));
after(() => rmSync(workDir, { recursive: true, force: true }));

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function identity(repo: string): void {
  git(["config", "user.name", "okloom-test"], repo);
  git(["config", "user.email", "okloom-test@example.invalid"], repo);
  git(["config", "commit.gpgsign", "false"], repo);
}

/** 技術選定で人が確定した構成（#345 が作る形：値は manual） */
function stackFile(ecosystem: "node" | "python", packageManager: string): string {
  const node = ecosystem === "node";
  return `${JSON.stringify(
    {
      version: 1,
      detectedAt: "2026-12-20T00:00:00.000Z",
      confirmedAt: "2026-12-20T00:00:00.000Z",
      projects: [
        {
          path: ".",
          stacks: [
            {
              ecosystem,
              runtime: node
                ? { name: "node", version: { status: "manual", value: "24" }, evidence: [] }
                : null,
              language: {
                name: node ? "typescript" : "python",
                version: { status: "manual", value: node ? "5.9" : "3.13" },
                evidence: [],
              },
              packageManager: {
                name: { status: "manual", value: packageManager },
                version: { status: "unknown" },
              },
              frameworks: [],
              tools: [],
            },
          ],
          databases: [],
          cloud: [],
          desktop: [],
          mobile: [],
          workspaces: [],
          unsupported: [],
        },
      ],
      warnings: [],
    },
    null,
    2,
  )}\n`;
}

const seed = join(workDir, "seed");
const remote = join(workDir, "remote.git");
const user = join(workDir, "user");
mkdirSync(join(seed, ".okloom"), { recursive: true });
mkdirSync(join(seed, "docs", "adr"), { recursive: true });
git(["init", "--quiet", "--initial-branch=main"], seed);
identity(seed);
writeFileSync(join(seed, "README.md"), "# memo app\n");
writeFileSync(join(seed, ".okloom", "stack.json"), stackFile("node", "npm"));
writeFileSync(
  join(seed, "docs", "adr", "7-poc.md"),
  "# ADR 7：一覧の作り方\n\n## 選んだ案\nA：サーバーが HTML を返す\n",
);
git(["add", "-A"], seed);
git(["commit", "--quiet", "-m", "技術選定の結果"], seed);
const mainCommit = git(["rev-parse", "HEAD"], seed);
git(["clone", "--quiet", "--bare", seed, remote], workDir);
git(["clone", "--quiet", remote, user], workDir);
identity(user);
const home = join(workDir, "home");

const PNG = "89504e470d0a1a0a0000000d49484452";

/** 骨組みのファイル。screenshot が false なら、E2E はスクリーンショットではなく記録だけを書く */
function skeleton(screenshot: boolean): Record<string, string> {
  const e2e = `import { mkdirSync, writeFileSync } from "node:fs";
import { start } from "../src/server.mjs";
const server = await start(0);
const { port } = server.address();
const response = await fetch(\`http://127.0.0.1:\${port}/\`);
const html = await response.text();
server.close();
mkdirSync("e2e-results", { recursive: true });
writeFileSync("e2e-results/response.html", html);
${screenshot ? `writeFileSync("e2e-results/screenshot.png", Buffer.from("${PNG}", "hex"));` : ""}
if (!html.includes("<h1>メモ</h1>")) process.exit(1);
`;
  return {
    "package.json": `${JSON.stringify(
      {
        name: "memo-app",
        version: "0.1.0",
        private: true,
        type: "module",
        scripts: {
          start: "node src/main.mjs",
          check: "node --test test/",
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
    "README.md":
      "# memo app\n\n起動すると http://localhost:3000 で開ける。\n\n## コマンド\n\n```shell\nnpm ci\nnpm run check\nnpm run e2e\n```\n",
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
    "e2e/run.mjs": e2e,
  };
}

function worker(screenshot: boolean): FakeRun {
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
    writeFiles: skeleton(screenshot),
    commands: [
      ["git", "add", "-A"],
      ["git", "commit", "--quiet", "-m", screenshot ? "E2E でスクリーンショットを撮る" : "骨組み"],
    ],
    result: screenshot ? "スクリーンショットを足しました" : "骨組みを作りました",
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

const ghState = join(workDir, "gh-state.json");
const script = join(workDir, "claude-script.json");
writeFileSync(ghState, JSON.stringify({ labels: [], issues: [] } satisfies FakeGhState));
writeFileSync(script, JSON.stringify({ runs: [worker(false), worker(true), evaluator] }));
const env = {
  ...baseEnv,
  OKLOOM_HOME: home,
  OKLOOM_GH: fakeGh,
  OKLOOM_FAKE_GH_STATE: ghState,
  OKLOOM_CLAUDE: fakeClaude,
  OKLOOM_FAKE_CLAUDE_SCRIPT: script,
};
const init = (cwd: string, ...args: string[]): CliRun =>
  runCli(["init", ...args], { cwd, logs: fakeLogs({ ghState, script }), env, timeout: 170_000 });

test("計画だけを示し、何も書かない", () => {
  const result = init(user, "--scaffold", "--adr", "docs/adr/7-poc.md");
  assert.equal(result.status, 0, result.detail);
  assert.match(result.stdout, /新規アプリの骨組みを作る計画/);
  assert.match(result.stdout, /npm audit --audit-level=low/);
  assert.match(result.stdout, /common-version-display/);
  assert.equal(git(["status", "--porcelain"], user), "");
});

test("骨組みを作り、差し戻しの後に合格したら、評価セットと設定を足した PR を作る。PR のブランチは準備完了になる", () => {
  const result = init(user, "--scaffold", "--adr", "docs/adr/7-poc.md", "--run");
  assert.equal(result.status, 0, result.detail);

  // 最初の試行は、画面のあるアプリなのにスクリーンショットがないので差し戻された
  const calls = readFileSync(`${script}.calls.jsonl`, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as FakeCall);
  assert.equal(calls.length, 3, result.detail);
  assert.match(calls[1]?.prompt ?? "", /スクリーンショットの画像/);
  assert.equal(calls[0]?.env.OKLOOM_SCAFFOLD, "1");

  // PR は main を進めず、needs-review だけを付ける（準備完了なので needs-human は付けない）
  assert.equal(git(["rev-parse", "main"], remote), mainCommit);
  const state = JSON.parse(readFileSync(ghState, "utf8")) as FakeGhState;
  const pr = state.pullRequests?.[0];
  assert.ok(pr, result.detail);
  assert.equal(pr.base, "main");
  assert.match(pr.head, /^okloom\/scaffold-/);
  assert.deepEqual(pr.labels, [LABEL_NEEDS_REVIEW]);
  assert.ok(!pr.labels?.includes(LABEL_NEEDS_HUMAN));
  assert.match(pr.body, /squash しないで取り込んでください/);
  assert.match(pr.body, /npm audit --audit-level=low`: 通る/);
  assert.match(pr.body, /準備完了/);
  assert.match(pr.body, /docs\/adr\/7-poc\.md/);

  // ブランチ：作業役の 2 つのコミット → 評価セット → 設定と報告
  const log = git(["log", "--format=%an %s", `main..${pr.head}`], remote).split("\n");
  assert.deepEqual(log, [
    "okloom Okloom の設定と準備の報告（okloom init --commands --run）",
    "okloom 初期の評価セット（Okloom に同梱した共通の評価セット）",
    "okloom-test E2E でスクリーンショットを撮る",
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
  const scaffoldDir = join(runsDirOf(user), "..", "scaffold");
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
  const reviewer = join(workDir, "reviewer");
  git(["clone", "--quiet", "--branch", pr.head, remote, reviewer], workDir);
  const ready = runCli(["ready"], { cwd: reviewer, env });
  assert.equal(ready.status, 0, ready.detail);
  assert.match(ready.stdout, /準備完了/);
});

test("すでにアプリのあるリポジトリからは骨組みを作らない（言語とパッケージマネージャでは断らない）", () => {
  const other = join(workDir, "other");
  mkdirSync(join(other, ".okloom"), { recursive: true });
  git(["init", "--quiet", "--initial-branch=main"], other);
  identity(other);
  writeFileSync(join(other, ".okloom", "stack.json"), stackFile("python", "pip"));
  writeFileSync(join(other, "pyproject.toml"), '[project]\nname = "x"\nversion = "0.1.0"\n');
  git(["add", "-A"], other);
  git(["commit", "--quiet", "-m", "init"], other);
  const result = init(other, "--scaffold");
  assert.equal(result.status, 1, result.detail);
  assert.match(result.stderr, /すでにアプリのファイル（pyproject\.toml）/);
  assert.doesNotMatch(result.stderr, /pip/);
});

/** パックのない言語（Go）の構成。人が書いて確定したもの（ecosystem other） */
const goStackFile = `${JSON.stringify(
  {
    version: 1,
    detectedAt: "2026-12-20T00:00:00.000Z",
    confirmedAt: "2026-12-20T00:00:00.000Z",
    projects: [
      {
        path: ".",
        stacks: [
          {
            ecosystem: "other",
            runtime: null,
            language: { name: "go", version: { status: "manual", value: "1.25" }, evidence: [] },
            packageManager: {
              name: { status: "manual", value: "go" },
              version: { status: "unknown" },
            },
            frameworks: [],
            tools: [],
          },
        ],
        databases: [],
        cloud: [],
        desktop: [],
        mobile: [],
        workspaces: [],
        unsupported: [],
      },
    ],
    warnings: [],
  },
  null,
  2,
)}\n`;

test("パックのない言語（Go）も断らず、作業役が書いたコマンドで確かめ、未確認の項目を書いて人に回す PR を作る", () => {
  const goSeed = join(workDir, "go-seed");
  const goRemote = join(workDir, "go-remote.git");
  const goUser = join(workDir, "go-user");
  mkdirSync(join(goSeed, ".okloom"), { recursive: true });
  git(["init", "--quiet", "--initial-branch=main"], goSeed);
  identity(goSeed);
  writeFileSync(join(goSeed, "README.md"), "# word count\n");
  writeFileSync(join(goSeed, ".okloom", "stack.json"), goStackFile);
  git(["add", "-A"], goSeed);
  git(["commit", "--quiet", "-m", "技術選定の結果"], goSeed);
  const goMain = git(["rev-parse", "HEAD"], goSeed);
  git(["clone", "--quiet", "--bare", goSeed, goRemote], workDir);
  git(["clone", "--quiet", goRemote, goUser], workDir);
  identity(goUser);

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
  const goGhState = join(workDir, "go-gh-state.json");
  const goScript = join(workDir, "go-claude-script.json");
  writeFileSync(goGhState, JSON.stringify({ labels: [], issues: [] } satisfies FakeGhState));
  writeFileSync(goScript, JSON.stringify({ runs: [goWorker, goEvaluator] }));
  const goEnv = { ...env, OKLOOM_FAKE_GH_STATE: goGhState, OKLOOM_FAKE_CLAUDE_SCRIPT: goScript };

  const plan = runCli(["init", "--scaffold"], { cwd: goUser, env: goEnv });
  assert.equal(plan.status, 0, plan.detail);
  assert.match(plan.stdout, /go（go） のスタックパックがない/);

  const result = runCli(["init", "--scaffold", "--run"], {
    cwd: goUser,
    logs: fakeLogs({ ghState: goGhState, script: goScript }),
    env: goEnv,
    timeout: 170_000,
  });
  assert.equal(result.status, 0, result.detail);
  assert.equal(git(["rev-parse", "main"], goRemote), goMain);

  const state = JSON.parse(readFileSync(goGhState, "utf8")) as FakeGhState;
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
