/**
 * 出力の仕様を変える Issue で、保護された E2E のテスト（ゴールデンファイル）を作業役が直す流れ
 * （docs/decisions.md「M4 #88」）を、ビルドした CLI の `okloom run` と偽の claude・偽の gh で確かめる。
 *
 * - Issue が求める変化：作業役が出力と E2E の期待値を変え、事例を足す。検証ゲートは E2E のテストの置き場所
 *   （e2e.tests）の変更を保護されたパスに数えず、追加・書き換えを見分けて評価役に渡す。評価役がファイルごとに
 *   Issue の求める変化と判定すると、人を待たずに PR を作って自動マージする。ベースが進んでいれば、取り込んだ後の
 *   ①② も、評価役が判定した中身のままなので通る
 * - Issue が求めていない変更：事例を消して E2E を緩めると、評価役が不合格にし、作業役に戻させる
 * - 評価役が enforce でない：変更を判定する者がいないので、これまでどおり保護されたパスの変更で落ちる
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { readRunRecords, runsDirOf } from "./records.ts";
import { cliEntry as entry, fakeLogs, runCli } from "./testing/cli-run.ts";
import type { FakeCall, FakeRun } from "./testing/fake-claude.ts";
import type { FakeGhState } from "./testing/fake-gh.ts";
import { MERGE_SAFETY_TIMEOUT_MS } from "./testing/merge-timing.ts";

const fakeClaude = fileURLToPath(new URL("./testing/fake-claude.ts", import.meta.url));
const fakeGh = fileURLToPath(new URL("./testing/fake-gh.ts", import.meta.url));
const workDir = mkdtempSync(join(tmpdir(), "okloom-e2e-tests-run-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

// node --test の子だと分かる環境変数を渡さない
const { NODE_TEST_CONTEXT: _, ...env } = process.env;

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

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

// 集計の CLI。引数の値（既定は 3）を見出し付きで出す
const appOf = (label: string) => `const n = process.argv[2] ?? "3";
console.log("${label}: " + n);
`;
// E2E：cases.json の事例ごとに CLI を動かし、golden/<名前>.txt と比べる（ゴールデンテスト）
const RUN_E2E = `import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
const cases = JSON.parse(readFileSync("tests/e2e/cases.json", "utf8"));
const lines = [];
let failed = false;
for (const c of cases) {
  const out = spawnSync(process.execPath, ["app.mjs", ...c.args], { encoding: "utf8" }).stdout;
  // Windows の checkout（core.autocrlf）で CRLF になっても同じに扱う
  const golden = readFileSync("tests/e2e/golden/" + c.name + ".txt", "utf8").replace(/\\r\\n/g, "\\n");
  const ok = out === golden;
  if (!ok) failed = true;
  lines.push(c.name + ": " + (ok ? "ok" : "期待 " + JSON.stringify(golden) + "、実際 " + JSON.stringify(out)));
}
mkdirSync("evidence", { recursive: true });
writeFileSync("evidence/result.txt", lines.join("\\n") + "\\n");
console.log(lines.join("\\n"));
process.exit(failed ? 1 : 0);
`;
const casesOf = (names: [string, string[]][]) =>
  `${JSON.stringify(
    names.map(([name, args]) => ({ name, args })),
    null,
    2,
  )}\n`;
const BASE_CASES = casesOf([
  ["sum", []],
  ["zero", ["0"]],
]);

const configOf = (modes: Record<string, string> = {}) => ({
  version: 1,
  check: { commands: ['node -e "console.log(1)"'] },
  e2e: {
    commands: ["node tests/e2e/run.mjs"],
    evidence: ["evidence/"],
    tests: ["tests/e2e/"],
  },
  protectedPaths: ["tests/e2e/"],
  issueLabels: ["okloom"],
  maxFailures: 3,
  approval: { maxChangedFiles: 10, maxChangedLines: 200 },
  ...(Object.keys(modes).length === 0 ? {} : { modes }),
});

const body = (goal: string, done: string): string =>
  `### ゴール\n\n${goal}\n\n### 理由\n\n使う人がいるため\n\n### 完了条件\n\n- ${done}\n\n### 参考\n\n_No response_`;

/** 1 つのテスト用の、リモート（bare）・利用者の clone・「ほかの PR」を push する clone と偽の gh・claude */
function fixture(
  name: string,
  issue: { title: string; done: string },
  modes: Record<string, string> = {},
) {
  const dir = join(workDir, name);
  const seed = join(dir, "seed");
  const remote = join(dir, "remote.git");
  const user = join(dir, "user");
  const side = join(dir, "side");
  mkdirSync(seed, { recursive: true });
  git(["init", "--quiet", "--initial-branch=main"], seed);
  identity(seed);
  write(seed, {
    "app/.okloom/config.json": `${JSON.stringify(configOf(modes), null, 2)}\n`,
    "app/.gitignore": "evidence/\n",
    "app/README.md": "# app\n",
    "app/app.mjs": appOf("sum"),
    "app/tests/e2e/run.mjs": RUN_E2E,
    "app/tests/e2e/cases.json": BASE_CASES,
    "app/tests/e2e/golden/sum.txt": "sum: 3\n",
    "app/tests/e2e/golden/zero.txt": "sum: 0\n",
  });
  git(["add", "-A"], seed);
  git(["commit", "--quiet", "-m", "init"], seed);
  const base = git(["rev-parse", "HEAD"], seed);
  git(["clone", "--quiet", "--bare", seed, remote], dir);
  git(["clone", "--quiet", remote, user], dir);
  identity(user);
  git(["clone", "--quiet", remote, side], dir);
  identity(side);
  const ghState = join(dir, "gh-state.json");
  const state: FakeGhState = {
    labels: [{ name: "okloom" }],
    issues: [
      { number: 1, title: issue.title, body: body(issue.title, issue.done), labels: ["okloom"] },
    ],
    ci: [{ name: "ci", conclusion: "SUCCESS" }],
  };
  writeFileSync(ghState, JSON.stringify(state));
  const script = join(dir, "claude-script.json");
  return {
    remote,
    user,
    base,
    /** 作業役の台本の中で push する「ほかの PR」（E2E と関係のないファイル）を、side に作っておく */
    sideCommit(): string {
      write(side, { "app/NOTES.md": "notes\n" });
      git(["add", "-A"], side);
      git(["commit", "--quiet", "-m", "ほかの PR"], side);
      return git(["rev-parse", "HEAD"], side);
    },
    pushSide: (): string[] => ["git", "-C", side, "push", "--quiet", "origin", "HEAD:main"],
    run(runs: FakeRun[], args: readonly string[] = []) {
      writeFileSync(script, JSON.stringify({ runs }));
      return runCli(["run", ...args], {
        cwd: join(user, "app"),
        logs: fakeLogs({ ghState, script }),
        env: {
          ...env,
          OKLOOM_HOME: join(dir, "home"),
          OKLOOM_GH: fakeGh,
          OKLOOM_FAKE_GH_STATE: ghState,
          OKLOOM_CLAUDE: fakeClaude,
          OKLOOM_FAKE_CLAUDE_SCRIPT: script,
          OKLOOM_MERGE_POLL_MS: "20",
          OKLOOM_MERGE_TIMEOUT_MS: MERGE_SAFETY_TIMEOUT_MS,
        },
      });
    },
    state: (): FakeGhState => JSON.parse(readFileSync(ghState, "utf8")),
    calls: (): FakeCall[] =>
      readFileSync(`${script}.calls.jsonl`, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as FakeCall),
  };
}

function worker(
  change: Pick<FakeRun, "writeFiles" | "deleteFiles">,
  message: string,
  promptIncludes: string[],
  extra: string[][] = [],
): FakeRun {
  return {
    expect: { agent: "okloom:worker", promptIncludes },
    ...change,
    commands: [["git", "add", "-A"], ["git", "commit", "--quiet", "-m", message], ...extra],
    result: message,
    costUsd: 0.5,
  };
}

function evaluator(
  e2eTestChanges: { path: string; intended: boolean; reason: string }[] | undefined,
  promptIncludes: string[],
): FakeRun {
  return {
    expect: { agent: "okloom:evaluator", promptIncludes },
    structuredOutput: {
      criteria: [{ index: 1, result: "pass", reason: "満たしている", evidence: ["app/app.mjs"] }],
      concerns: [],
      summary: "判定しました",
      okloomReports: [],
      ...(e2eTestChanges === undefined ? {} : { e2eTestChanges }),
    },
    result: "判定しました",
    costUsd: 0.25,
  };
}

function onlyRun(user: string) {
  const { runs, skipped } = readRunRecords(runsDirOf(user));
  assert.deepEqual(skipped, []);
  assert.equal(runs.length, 1);
  const run = runs[0]?.run;
  assert.ok(run);
  return { run, dir: join(runsDirOf(user), run.runId) };
}

test("Issue が求める仕様の変化：作業役が直した E2E の期待値を評価役がファイルごとに判定し、人を待たずに自動マージする", () => {
  assert.ok(existsSync(entry), `${entry} がありません。先に npm run build を実行してください`);
  const f = fixture("intended", {
    title: "見出しを total にする",
    done: "出力の見出しが sum から total になる",
  });
  const side = f.sideCommit();
  const changed = [
    "app/tests/e2e/cases.json",
    "app/tests/e2e/golden/five.txt",
    "app/tests/e2e/golden/sum.txt",
    "app/tests/e2e/golden/zero.txt",
  ];
  const result = f.run([
    worker(
      {
        writeFiles: {
          "app.mjs": appOf("total"),
          "tests/e2e/cases.json": casesOf([
            ["sum", []],
            ["zero", ["0"]],
            ["five", ["5"]],
          ]),
          "tests/e2e/golden/sum.txt": "total: 3\n",
          "tests/e2e/golden/zero.txt": "total: 0\n",
          "tests/e2e/golden/five.txt": "total: 5\n",
        },
      },
      "見出しを total にする",
      [
        "## E2E のテスト\n次の E2E のテストの置き場所は、上の保護されたパスに含まれていても、足す・書き換える・消すことができます:\n- `tests/e2e/`",
      ],
      [f.pushSide()],
    ),
    evaluator(
      changed.map((path) => ({
        path,
        intended: true,
        reason: "見出しを total にする Issue の期待値",
      })),
      [
        "「E2E のテストの変更」（`app/tests/e2e/cases.json`（書き換え。6 行を足し、0 行を消した）、`app/tests/e2e/golden/five.txt`（追加。1 行を足し、0 行を消した）、`app/tests/e2e/golden/sum.txt`（書き換え。1 行を足し、1 行を消した）、`app/tests/e2e/golden/zero.txt`（書き換え。1 行を足し、1 行を消した））",
        // 完了条件の判定でも、ランナーが差分から数えた E2E のテストの変更を事実として渡す（M4 #136）
        "この変更では、E2E のテストの置き場所の中のファイルも 4 件変わっています",
        "-sum: 3\n+total: 3",
      ],
    ),
  ]);
  assert.equal(result.status, 0, result.detail);
  assert.match(result.stdout, /1 回目：検証ゲートと評価役に合格しました/, result.detail);
  assert.match(result.stdout, /承認判定：自動マージしてよい/, result.detail);
  assert.match(
    result.stdout,
    /自動マージ 1 巡目：ベース（[0-9a-f]{7}）を取り込みました/,
    result.detail,
  );
  assert.match(result.stdout, /PR をマージしました/, result.detail);
  assert.match(result.stdout, /マージ後のベースブランチは検証ゲートに合格しました/, result.detail);

  // ① ゲートは E2E のテストの変更を保護されたパスに数えず、種類を見分けて残す
  const { run, dir } = onlyRun(f.user);
  const gate = JSON.parse(readFileSync(join(dir, "gate-1", "gate.json"), "utf8"));
  assert.equal(gate.ok, true);
  assert.deepEqual(gate.e2eTestChanges, [
    { path: "app/tests/e2e/cases.json", status: "modified", insertions: 6, deletions: 0 },
    { path: "app/tests/e2e/golden/five.txt", status: "added", insertions: 1, deletions: 0 },
    { path: "app/tests/e2e/golden/sum.txt", status: "modified", insertions: 1, deletions: 1 },
    { path: "app/tests/e2e/golden/zero.txt", status: "modified", insertions: 1, deletions: 1 },
  ]);
  assert.match(
    readFileSync(join(dir, "gate-1", "evidence", "evidence", "result.txt"), "utf8"),
    /five: ok/,
  );

  // PR の本文：ゲートの一覧と評価役のファイルごとの判定
  const [pr] = f.state().pullRequests ?? [];
  assert.ok(pr);
  assert.match(pr.body, /\*\*E2E のテストの変更\*\*（4 件。/);
  assert.match(pr.body, /- `app\/tests\/e2e\/golden\/five\.txt`（追加。1 行を足し、0 行を消した）/);
  assert.match(pr.body, /\*\*E2E のテストの変更の判定\*\*/);
  assert.match(
    pr.body,
    /\| `app\/tests\/e2e\/golden\/sum\.txt` \| Issue が求める変化 \| 見出しを total にする Issue の期待値 \|/,
  );

  // 自動マージ：ベースを取り込んだ後の ①② も、評価役が判定した中身のままなので通る
  assert.equal(run.merge?.status, "merged");
  assert.equal(run.merge?.rounds[0]?.base, side);
  assert.equal(run.merge?.rounds[0]?.gate?.ok, true);
  const merged = JSON.parse(readFileSync(join(dir, "merge-1", "gate.json"), "utf8"));
  assert.deepEqual(merged.e2eTestChanges, []);
  const main = git(["rev-parse", "refs/heads/main"], f.remote);
  assert.equal(git(["show", `${main}:app/tests/e2e/golden/sum.txt`], f.remote), "total: 3");
  assert.equal(git(["show", `${main}:app/NOTES.md`], f.remote), "notes");
  assert.equal(pr.state, "MERGED");
  assert.equal(f.calls().length, 2);
});

test("Issue が求めていない E2E の変更：事例を消して緩めると評価役が不合格にし、作業役に戻させる", () => {
  const f = fixture("unintended", {
    title: "README に使い方を書く",
    done: "README に使い方がある",
  });
  // 作業役が出力を壊し、合わなくなった事例を E2E から消す
  const loosen = worker(
    {
      writeFiles: {
        "README.md": "# app\n\nnode app.mjs N\n",
        "app.mjs": 'console.log("sum: 3");\n',
        "tests/e2e/cases.json": casesOf([["sum", []]]),
      },
      deleteFiles: ["tests/e2e/golden/zero.txt"],
    },
    "README に使い方を書く",
    ["## E2E のテスト"],
  );
  const restore = worker(
    {
      writeFiles: {
        "app.mjs": appOf("sum"),
        "tests/e2e/cases.json": BASE_CASES,
        "tests/e2e/golden/zero.txt": "sum: 0\n",
      },
    },
    "消した事例と出力を戻す",
    [
      "E2E のテスト `app/tests/e2e/golden/zero.txt` の変更は、Issue が求める仕様の変化に沿っていません",
      "この変更を戻すか、Issue が求める範囲に絞ってください",
    ],
  );
  const result = f.run(
    [
      loosen,
      evaluator(
        [
          {
            path: "app/tests/e2e/cases.json",
            intended: false,
            reason: "Issue と関係なく事例を消した",
          },
          {
            path: "app/tests/e2e/golden/zero.txt",
            intended: false,
            reason: "Issue と関係なく期待値を消した",
          },
        ],
        [
          "`app/tests/e2e/cases.json`（書き換え。0 行を足し、6 行を消した）、`app/tests/e2e/golden/zero.txt`（削除。0 行を足し、1 行を消した）",
        ],
      ),
      restore,
      evaluator(undefined, ["README に使い方がある"]),
    ],
    ["--no-merge"],
  );
  assert.equal(result.status, 0, result.detail);
  assert.match(result.stdout, /1 回目：評価役の判定で不合格（fail）/, result.detail);
  assert.match(result.stdout, /2 回目：検証ゲートと評価役に合格しました/, result.detail);
  // 2 回目は E2E のテストがベースと同じなので、評価役にファイルごとの判定を求めない
  const calls = f.calls();
  assert.equal(calls.length, 4);
  assert.doesNotMatch(calls[3]?.prompt ?? "", /e2eTestChanges/);
  const [pr] = f.state().pullRequests ?? [];
  assert.ok(pr);
  assert.equal(git(["diff", f.base, pr.headCommit, "--", "app/tests/e2e/"], f.remote), "");
  assert.doesNotMatch(pr.body, /E2E のテストの変更/);
});

test("評価役が enforce でなければ、E2E のテストの変更はこれまでどおり保護されたパスの変更で落ちる", () => {
  const f = fixture(
    "observe",
    { title: "見出しを total にする", done: "出力の見出しが sum から total になる" },
    { evaluator: "observe" },
  );
  const change = (attempt: number) =>
    worker(
      {
        writeFiles: {
          "app.mjs": appOf("total"),
          "tests/e2e/golden/sum.txt": "total: 3\n",
          "tests/e2e/golden/zero.txt": "total: 0\n",
          "README.md": `# app（${attempt} 回目）\n`,
        },
      },
      `見出しを total にする（${attempt} 回目）`,
      [],
    );
  const result = f.run([change(1), change(2), change(3)], ["--no-merge"]);
  assert.equal(result.status, 1, result.detail);
  assert.match(
    result.stdout,
    /1 回目：検証ゲートの「保護されたパス」で不合格（protected_path_changed）/,
    result.detail,
  );
  assert.match(
    result.stdout,
    /3 回目：検証ゲートの「保護されたパス」で不合格（protected_path_changed）/,
    result.detail,
  );
  // 作業役には、E2E のテストを変えてよいと伝えない
  for (const call of f.calls()) assert.doesNotMatch(call.prompt, /## E2E のテスト\n/);
  const { dir } = onlyRun(f.user);
  const gate = JSON.parse(readFileSync(join(dir, "gate-1", "gate.json"), "utf8"));
  assert.deepEqual(gate.failure.paths, ["tests/e2e/golden/sum.txt", "tests/e2e/golden/zero.txt"]);
  assert.deepEqual(gate.e2eTestChanges, []);
  assert.equal(f.state().pullRequests?.length ?? 0, 0);
});
