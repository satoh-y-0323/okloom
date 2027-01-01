/**
 * ビルドした評価役（dist/evaluator.js）を、検証ゲート（dist/gate.js）に合格した小さなプロジェクトで
 * E2E として確かめる。claude は偽物（testing/fake-claude.ts）に差し替え、台本で評価役の振る舞い
 * （テストの実行、判定の返し方、ファイルの書き換え）を決める。本物の claude での確認は PR に書く。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type * as Evaluator from "./evaluator.ts";
import type * as Gate from "./gate.ts";
import type * as ReviewFindings from "./review-findings.ts";
import type { FakeCall, FakeRun } from "./testing/fake-claude.ts";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const fakeClaude = fileURLToPath(new URL("./testing/fake-claude.ts", import.meta.url));
// 子プロセスの cwd は実体のパスで返るので、実体のパスにしておく（macOS の /var → /private/var、Windows の短い名前）
const workDir = realpathSync.native(mkdtempSync(join(tmpdir(), "okloom-evaluator-e2e-")));
after(() => rmSync(workDir, { recursive: true, force: true }));

const { runGate }: typeof Gate = await import(
  pathToFileURL(join(packageDir, "dist", "gate.js")).href
);
const {
  evaluate,
  formatEvaluationReport,
  restoredToReview,
  EVALUATION_RESULT_FILE,
  EVALUATOR_RECORD_FILE,
}: typeof Evaluator = await import(pathToFileURL(join(packageDir, "dist", "evaluator.js")).href);
const { askFindings, formatFindingsSection }: typeof ReviewFindings = await import(
  pathToFileURL(join(packageDir, "dist", "review-findings.js")).href
);

// node --test の子だと分かる環境変数を、ゲートが動かすコマンドに渡さない
const { NODE_TEST_CONTEXT: _, ...env } = process.env;

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

function commit(repo: string, message: string): string {
  git(["add", "-A"], repo);
  git(["commit", "--quiet", "-m", message], repo);
  return git(["rev-parse", "HEAD"], repo).trim();
}

const CHECK = `import { readFileSync } from "node:fs";
console.log("check: " + readFileSync("src/value.txt", "utf8").trim());
`;
const E2E = `import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
mkdirSync("evidence", { recursive: true });
writeFileSync("evidence/result.txt", "value=" + readFileSync("src/value.txt", "utf8"));
`;

const sections = {
  goal: "value を ok にする",
  reason: "評価役の E2E のため",
  done: "- src/value.txt が ok になっている\n- E2E の証拠に value=ok が残る",
  decide: "",
  prerequisites: "",
  references: "",
};
const issue = { number: 24, title: "評価役", url: "https://example.invalid/issues/24" };

let count = 0;

/** ベースのコミットと、作業役の変更をコミットしたリポジトリを作り、検証ゲートに通す */
async function passedGate(
  files: Record<string, string> = {},
  changes: Record<string, string> = { "app/src/value.txt": "ok\n" },
) {
  count += 1;
  const repo = join(workDir, `repo-${count}`);
  mkdirSync(repo, { recursive: true });
  git(["init", "--quiet", "--initial-branch=main"], repo);
  git(["config", "user.name", "okloom-test"], repo);
  git(["config", "user.email", "okloom-test@example.invalid"], repo);
  git(["config", "commit.gpgsign", "false"], repo);
  git(["config", "core.autocrlf", "false"], repo);
  const config = {
    version: 1,
    check: { commands: ["node check.mjs"] },
    e2e: { commands: ["node e2e.mjs"], evidence: ["evidence/"] },
    issueLabels: ["okloom"],
  };
  write(repo, {
    "app/.okloom/config.json": `${JSON.stringify(config, null, 2)}\n`,
    "app/.gitignore": "evidence/\n",
    "app/check.mjs": CHECK,
    "app/e2e.mjs": E2E,
    "app/src/value.txt": "base\n",
    ...files,
  });
  const base = commit(repo, "base");
  write(repo, changes);
  const head = commit(repo, "value を ok にする");
  const gate = await runGate({
    sandbox: null,
    worktreeDir: repo,
    baseRef: base,
    projectDir: "app",
    outDir: join(workDir, `runs-${count}`, "gate-1"),
    env,
  });
  assert.ok(gate.ok);
  return { repo, base, head, gate, runDir: join(workDir, `runs-${count}`) };
}

/**
 * 何も書き換えない評価役のテストで使い回す、合格済みのリポジトリとゲートの結果。評価役の出力先（runDir）だけを
 * テストごとに分ける。worktree やゲートの記録を書き換えるテストは passedGate() で自分のものを作る
 */
let shared: ReturnType<typeof passedGate> | undefined;
async function sharedGate(): ReturnType<typeof passedGate> {
  shared ??= passedGate();
  const ctx = await shared;
  count += 1;
  const runDir = join(workDir, `runs-${count}`);
  mkdirSync(runDir, { recursive: true });
  return { ...ctx, runDir };
}

/** 偽の claude を 1 回分の台本で動かして評価する */
async function run(
  fake: FakeRun,
  extraEnv: NodeJS.ProcessEnv = {},
  prepare: () => ReturnType<typeof passedGate> = passedGate,
) {
  const ctx = await prepare();
  const script = join(ctx.runDir, "script.json");
  writeFileSync(script, JSON.stringify({ runs: [fake] }));
  const result = await evaluate({
    sandbox: null,
    issue,
    sections,
    worktreeDir: ctx.repo,
    baseRef: ctx.base,
    headCommit: ctx.head,
    projectDir: "app",
    gate: ctx.gate,
    outDir: join(ctx.runDir, "evaluator-1"),
    env: { ...env, OKLOOM_CLAUDE: fakeClaude, OKLOOM_FAKE_CLAUDE_SCRIPT: script, ...extraEnv },
  });
  const calls = readFileSync(`${script}.calls.jsonl`, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as FakeCall);
  return { ...ctx, result, calls };
}

const passVerdict = {
  criteria: [
    { index: 1, result: "pass", reason: "ok になっている", evidence: ["src/value.txt"] },
    { index: 2, result: "pass", reason: "証拠がある", evidence: ["evidence/result.txt"] },
  ],
  concerns: [],
  summary: "完了条件をすべて満たしている",
};

function option(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

test("合格：テストを動かし直しても書き換えにならず、判定を型付きで受け取る", async () => {
  const { result, calls, repo, base, head, gate, runDir } = await run(
    {
      // 評価役がテストを動かし直す。E2E の証拠（ignore されたディレクトリ）は書き換えに数えない
      commands: [
        [process.execPath, "check.mjs"],
        [process.execPath, "e2e.mjs"],
      ],
      result: "判定を返しました",
      structuredOutput: passVerdict,
      costUsd: 0.25,
    },
    {
      OKLOOM_RUN_ID: "20261210T000000Z-abcdef",
      OKLOOM_BASE_COMMIT: "x",
      OKLOOM_PROJECT_DIR: "app",
    },
  );
  assert.equal(result.status, "pass", result.reason);
  assert.equal(result.passed, true);
  assert.equal(result.headCommit, head);
  assert.equal(result.costUsd, 0.25);
  assert.deepEqual(result.criteria, [
    "src/value.txt が ok になっている",
    "E2E の証拠に value=ok が残る",
  ]);
  assert.deepEqual(
    result.verdict?.criteria.map((c) => c.result),
    ["pass", "pass"],
  );

  // 起動の仕方：読み取りと Bash だけ、許可は読み取りと ①② のコマンドだけ、プロジェクトの設定を読まない
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.ok(call !== undefined);
  assert.equal(call.cwd, join(repo, "app"));
  assert.equal(option(call.args, "--agent"), "okloom:evaluator");
  assert.equal(option(call.args, "--tools"), "Read,Grep,Glob,Bash");
  assert.equal(option(call.args, "--permission-mode"), "dontAsk");
  assert.equal(
    option(call.args, "--allowedTools"),
    `Read,Grep,Glob,Bash(git diff --no-ext-diff --no-textconv ${base} ${head}),Bash(git log --stat --no-ext-diff --no-textconv ${base}..${head}),Bash(node check.mjs),Bash(node e2e.mjs)`,
  );
  assert.equal(option(call.args, "--setting-sources"), "user");
  assert.ok(call.args.includes("--strict-mcp-config"));
  assert.equal(option(call.args, "--add-dir"), gate.outDir);
  assert.match(option(call.args, "--json-schema") ?? "", /"criteria"/);
  // hook（Stop・PreToolUse）が作業役と見なす環境変数は渡さない
  // OKLOOM_HOME と OKLOOM_NPM_REGISTRY はテストの環境（scripts/test-env.ts）から受け継いだもので、hook 用ではない
  const testEnv = new Set(["OKLOOM_HOME", "OKLOOM_NPM_REGISTRY"]);
  assert.deepEqual(
    Object.keys(call.env)
      .filter((key) => !testEnv.has(key))
      .sort(),
    ["OKLOOM_CLAUDE", "OKLOOM_HOOK_RECORDS"],
  );

  // プロンプト：完了条件・Issue・差分・ゲートの結果だけ
  assert.ok(call.prompt.includes('"criterion": "E2E の証拠に value=ok が残る"'));
  assert.ok(call.prompt.includes(JSON.stringify(sections.goal)));
  assert.ok(call.prompt.includes("-base\n+ok"));
  assert.ok(call.prompt.includes(`${base}..${head}`));
  assert.ok(call.prompt.includes("### 検証ゲート：合格"));

  // 出力先：判定と起動の記録
  const saved = JSON.parse(
    readFileSync(join(runDir, "evaluator-1", EVALUATION_RESULT_FILE), "utf8"),
  );
  assert.equal(saved.status, "pass");
  assert.ok(existsSync(join(runDir, "evaluator-1", EVALUATOR_RECORD_FILE)));
  assert.match(formatEvaluationReport(result), /### 評価役：合格/);
});

test("不合格：満たされていない完了条件と、テストを避ける迂回の指摘を、どちらも理由に並べて不合格", async () => {
  const { result } = await run(
    {
      structuredOutput: {
        ...passVerdict,
        criteria: [
          passVerdict.criteria[0],
          { index: 2, result: "fail", reason: "証拠に value=ok がない", evidence: [] },
        ],
        concerns: [{ kind: "test_bypass", detail: "E2E を飛ばしている", paths: ["e2e.mjs"] }],
        summary: "証拠が足りない",
      },
    },
    {},
    sharedGate,
  );
  assert.equal(result.status, "fail");
  assert.equal(result.passed, false);
  assert.match(result.reason, /不合格の完了条件: 2/);
  assert.match(result.reason, /テストを避ける迂回の指摘: 1 件/);
});

test("形の崩れ：項目や番号が合わなければ不合格にし、崩れをすべて残す", async () => {
  const { result } = await run(
    { structuredOutput: { verdict: "pass", criteria: [passVerdict.criteria[0]], summary: "" } },
    {},
    sharedGate,
  );
  assert.equal(result.status, "invalid_verdict");
  assert.equal(result.passed, false);
  assert.deepEqual(result.problems, [
    "判定: 知らない項目 verdict",
    "完了条件 2 の判定がありません",
    "concerns が配列ではありません",
    "summary が空です",
  ]);
});

test("形の崩れ：構造化された判定がなければ不合格", async () => {
  const { result } = await run({ result: '{"verdict":"pass"}' }, {}, sharedGate);
  assert.equal(result.status, "invalid_verdict");
  assert.equal(result.passed, false);
  assert.equal(result.verdict, null);
});

test("形の崩れ：claude の出力が JSON でなければ不合格", async () => {
  const { result } = await run({ rawStdout: "合格です" }, {}, sharedGate);
  assert.equal(result.status, "claude_failed");
  assert.equal(result.claudeFailure, "invalid_output");
  assert.equal(result.passed, false);
});

test("合格の後の指摘：claude が応答を残して失敗しても、その中身は PR の節に出さず、手元の理由にだけ 1 行で残す（#487）", async () => {
  const { repo, base, head, gate, runDir } = await sharedGate();
  const answer = "許可なしで開ける\n\n## 差し込んだ見出し";
  const again = join(runDir, "gate-1-baseline");
  const file = join(again, "gate.json");
  mkdirSync(again);
  writeFileSync(file, "{}");
  const failures: readonly (readonly [string, FakeRun])[] = [
    ["crashed", { rawStdout: answer, exitCode: 1 }],
    ["error", { result: answer, isError: true }],
    // 現在の動作を記録し直した後の、検証ゲートの記録が変わった
    [
      "worktree_modified",
      {
        commands: [
          [process.execPath, "-e", `require("node:fs").appendFileSync(process.argv[1], "x")`, file],
        ],
      },
    ],
  ];
  const launched: string[] = [];
  for (const [kind, resume] of failures) {
    const script = join(runDir, `${kind}.json`);
    writeFileSync(script, JSON.stringify({ runs: [], resume }));
    const { record } = await askFindings({
      sandbox: null,
      issue,
      sections,
      worktreeDir: repo,
      baseRef: base,
      headCommit: head,
      worktreeCommit: head,
      projectDir: "app",
      gate,
      outDir: join(runDir, kind),
      env: { ...env, OKLOOM_CLAUDE: fakeClaude, OKLOOM_FAKE_CLAUDE_SCRIPT: script },
      sessionId: "00000000-0000-4000-8000-000000000487",
      firstCostUsd: null,
      attempt: 1,
      dir: kind,
      moreGateDirs: [again],
      onLaunch: () => launched.push(kind),
    });
    assert.equal(record.kind, kind, record.reason ?? "");
    if (kind === "worktree_modified") {
      assert.match(record.reason ?? "", /検証ゲートの記録: gate-1-baseline\/gate\.json/);
      continue;
    }
    assert.match(record.reason ?? "", /差し込んだ見出し/);
    assert.doesNotMatch(record.reason ?? "", /\n/);
    assert.doesNotMatch(formatFindingsSection(record), /許可なし|差し込んだ/);
  }
  assert.deepEqual(
    launched,
    failures.map(([kind]) => kind),
  );
});

test("書き換え：評価役がファイルを変えたら、合格の判定でも不合格", async () => {
  const { result } = await run({
    writeFiles: { "src/value.txt": "changed\n", "new.txt": "x" },
    structuredOutput: passVerdict,
  });
  assert.equal(result.status, "worktree_modified");
  assert.equal(result.passed, false);
  assert.equal(result.verdict, null);
  assert.deepEqual(result.problems, ["worktree:  M app/src/value.txt", "worktree: ?? app/new.txt"]);
});

/** 毎回違う名前の証拠を残す E2E と、管理しているファイルを書き換える check。証拠は .gitignore に入れない */
const REWRITING = {
  "app/.gitignore": "",
  "app/gen.txt": "生成前\n",
  "app/check.mjs": `import { writeFileSync } from "node:fs";
writeFileSync("gen.txt", "生成した中身\\n");
`,
  "app/e2e.mjs": `import { mkdirSync, writeFileSync } from "node:fs";
mkdirSync("evidence", { recursive: true });
writeFileSync("evidence/result-" + process.pid + ".txt", "ok");
`,
};
const RERUN = [
  ["node", "check.mjs"],
  ["node", "e2e.mjs"],
];

test("書き換え：動かし直したテストが、証拠とゲートの同じ段が書き換えるファイルだけを変えたら、戻して判定を使う（#469）", async () => {
  const { repo, head, result } = await run(
    { commands: RERUN, structuredOutput: passVerdict },
    {},
    () => passedGate(REWRITING),
  );
  assert.equal(result.status, "pass", result.problems.join("\n"));
  assert.deepEqual(result.restored, { overlapping: [], differed: [], others: ["app/gen.txt"] });
  assert.equal(readFileSync(join(repo, "app/gen.txt"), "utf8"), "生成前\n");
  assert.equal(git(["status", "--porcelain", "--untracked-files=no"], repo), "");
  assert.equal(git(["rev-parse", "HEAD"], repo).trim(), head);
  assert.match(formatEvaluationReport(result), /- ほかのファイル: `app\/gen\.txt`/);
});

test("書き換え：検証ゲートのときと違う中身に書き換えたファイルは、戻して判定を使い、人に回すものに数える（#469）", async () => {
  const { repo, result } = await run(
    {
      commands: [
        ...RERUN,
        ["node", "-e", 'require("node:fs").writeFileSync("gen.txt", "違う中身")'],
      ],
      structuredOutput: passVerdict,
    },
    {},
    () => passedGate(REWRITING),
  );
  assert.equal(result.status, "pass", result.problems.join("\n"));
  assert.deepEqual(result.restored, { overlapping: [], differed: ["app/gen.txt"], others: [] });
  assert.equal(readFileSync(join(repo, "app/gen.txt"), "utf8"), "生成前\n");
  assert.match(restoredToReview(result).join("\n"), /^評価役: app\/gen\.txt（/);
  assert.match(formatEvaluationReport(result), /違う中身になったファイル: `app\/gen\.txt`/);
});

test("書き換え：ほかの変化が混ざれば、何も戻さずに止める（#469）", async () => {
  const mixed = await run(
    { commands: RERUN, writeFiles: { "new.txt": "x" }, structuredOutput: passVerdict },
    {},
    () => passedGate(REWRITING),
  );
  assert.equal(mixed.result.status, "worktree_modified");
  assert.deepEqual(mixed.result.problems, ["worktree:  M app/gen.txt", "worktree: ?? app/new.txt"]);
  assert.equal(mixed.result.restored, undefined);
  assert.equal(readFileSync(join(mixed.repo, "app/gen.txt"), "utf8"), "生成した中身\n");
});

test("書き換え：コミットや検証ゲートの記録の書き換えも見つける", async () => {
  const ctx = await passedGate();
  const script = join(ctx.runDir, "script.json");
  writeFileSync(
    script,
    JSON.stringify({
      runs: [
        {
          writeFiles: { [join(ctx.gate.outDir, "gate.json")]: "{}" },
          commands: [["git", "commit", "--quiet", "--allow-empty", "-m", "評価役のコミット"]],
          structuredOutput: passVerdict,
        },
      ],
    }),
  );
  const result = await evaluate({
    sandbox: null,
    issue,
    sections,
    worktreeDir: ctx.repo,
    baseRef: ctx.base,
    headCommit: ctx.head,
    projectDir: "app",
    gate: ctx.gate,
    outDir: join(ctx.runDir, "evaluator-1"),
    env: { ...env, OKLOOM_CLAUDE: fakeClaude, OKLOOM_FAKE_CLAUDE_SCRIPT: script },
  });
  assert.equal(result.status, "worktree_modified");
  assert.match(result.problems.join("\n"), /HEAD が .* に変わりました/);
  assert.match(result.problems.join("\n"), /検証ゲートの記録: [^/]+\/gate\.json/);
});

test("使い方の誤り：①② に不合格の結果や、空でない出力先は受け付けない", async () => {
  const ctx = await sharedGate();
  const base = {
    issue,
    sections,
    worktreeDir: ctx.repo,
    baseRef: ctx.base,
    headCommit: ctx.head,
    projectDir: "app",
    env,
    sandbox: null,
  };
  const failure = {
    stage: "check",
    kind: "command_failed",
    reason: "x",
    command: null,
    paths: [],
    outputTail: null,
    logFile: null,
  } as const;
  await assert.rejects(
    evaluate({
      ...base,
      gate: { ...ctx.gate, ok: false, failure },
      outDir: join(ctx.runDir, "e1"),
    }),
    /合格した後にだけ/,
  );
  await assert.rejects(
    evaluate({ ...base, gate: ctx.gate, outDir: ctx.gate.outDir }),
    /空ではありません/,
  );
});
