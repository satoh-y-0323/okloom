/**
 * 性能の改善のループ（docs/decisions.md「#306」）の E2E。ラベル okloom:perf の Issue を `okloom run` が取り込み、
 * 偽の claude の作業役が直したコミットを、検証ゲート ①② → 評価役 → 新旧の性能の比較にかけ、目標に届いたときだけ
 * PR にすることを確かめる。
 *
 * プロジェクトは、サンプルの examples/api-ts の `src/notes.ts`（メモの取得が全件をなめる）とその単体テストを写し、
 * 取得に「なめた件数」を数える遅い処理を入れたもの。性能のテストのコマンド（`perf.mjs`）は、メモを 200 件作って
 * 1 件ずつ取得し、なめた件数（scanned）と持っているオブジェクトの数（storedObjects）を書く。どちらも決定論で
 * 数える指標なので、合否は経った時間に頼らない（decisions.md「M7 #242」）。
 *
 * 振る舞いが変わる場面（単体テストが落ちる）・目標が足りない場面（書き換えたがなめる件数が同じ）・採用される場面
 * （二分探索）を 1 回の実行のやり直しで通す。ほかの指標が悪くなる場面（索引を足してオブジェクトが倍になる）、設定に
 * perf がない場面、緊急停止と費用の上限も確かめる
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
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { LABEL_NEEDS_HUMAN, LABEL_PERF } from "./forge.ts";
import { readRunRecords, runsDirOf } from "./records.ts";
import { type CliRun, cliEntry, fakeLogs, runCli } from "./testing/cli-run.ts";
import type { FakeRun } from "./testing/fake-claude.ts";
import type { FakeGhState } from "./testing/fake-gh.ts";

const baseEnv = (() => {
  const { NODE_TEST_CONTEXT: _, ...rest } = process.env;
  return rest;
})();
const fakeClaude = fileURLToPath(new URL("./testing/fake-claude.ts", import.meta.url));
const fakeGh = fileURLToPath(new URL("./testing/fake-gh.ts", import.meta.url));
const sample = fileURLToPath(new URL("../../../examples/api-ts/", import.meta.url));
// 子プロセスの cwd は実体のパスで返るので、実体のパスにしておく（macOS の /var → /private/var、Windows の短い名前）
const workDir = realpathSync.native(mkdtempSync(join(tmpdir(), "okloom-perf-e2e-")));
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

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

/** 文字列を 1 か所だけ置き換える。サンプルが変わって見つからなければ落とす */
function replaceOnce(text: string, from: string, to: string): string {
  assert.equal(
    text.split(from).length,
    2,
    `サンプルの notes.ts に次の文字列が 1 つだけありません:\n${from}`,
  );
  return text.replace(from, to);
}

const NOTES = readFileSync(join(sample, "src", "notes.ts"), "utf8");
const NOTES_TEST = readFileSync(join(sample, "src", "notes.test.ts"), "utf8");
const ORIGINAL_GET = `    get(id: number): Note | undefined {
      const note = data.notes.find((n) => n.id === id);
      return note === undefined ? undefined : copy(note);
    },`;
const STATS = `/** 性能のテストが読む数（なめた件数と、索引に持っている数） */
export const perfStats = { scanned: 0, indexEntries: 0 };

export const MAX_TITLE_LENGTH`;
const withStats = replaceOnce(NOTES, "export const MAX_TITLE_LENGTH", STATS);
const notesWithGet = (get: string, extra: { before?: string } = {}): string =>
  replaceOnce(
    extra.before === undefined
      ? withStats
      : replaceOnce(
          withStats,
          "  const save = (): void => {",
          `${extra.before}\n  const save = (): void => {`,
        ),
    ORIGINAL_GET,
    get,
  );

// 遅い処理：全件を前からなめる（なめた件数を数える）
const SLOW = notesWithGet(`    get(id: number): Note | undefined {
      for (const n of data.notes) {
        perfStats.scanned++;
        if (n.id === id) return copy(n);
      }
      return undefined;
    },`);
// 書き換えたが、なめる件数は同じ（目標が足りない）
const SAME = notesWithGet(`    get(id: number): Note | undefined {
      let found: Note | undefined;
      for (let i = 0; i < data.notes.length && found === undefined; i++) {
        perfStats.scanned++;
        const n = data.notes[i];
        if (n !== undefined && n.id === id) found = n;
      }
      return found === undefined ? undefined : copy(found);
    },`);
// 二分探索（メモは id の順に並ぶ）。余分なオブジェクトを持たない
const BINARY = notesWithGet(`    get(id: number): Note | undefined {
      let lo = 0;
      let hi = data.notes.length - 1;
      while (lo <= hi) {
        perfStats.scanned++;
        const mid = (lo + hi) >> 1;
        const n = data.notes[mid];
        if (n === undefined) break;
        if (n.id === id) return copy(n);
        if (n.id < id) lo = mid + 1;
        else hi = mid - 1;
      }
      return undefined;
    },`);
// 振る舞いを変える：見つからない id でも、最後に見たメモを返す（単体テストの get(2) が落ちる）
const WRONG = notesWithGet(`    get(id: number): Note | undefined {
      let lo = 0;
      let hi = data.notes.length - 1;
      let last: Note | undefined;
      while (lo <= hi) {
        perfStats.scanned++;
        const mid = (lo + hi) >> 1;
        const n = data.notes[mid];
        if (n === undefined) break;
        last = n;
        if (n.id === id) return copy(n);
        if (n.id < id) lo = mid + 1;
        else hi = mid - 1;
      }
      return last === undefined ? undefined : copy(last);
    },`);
// 索引を足す：なめる件数は減るが、持っているオブジェクトが倍になる（ほかの指標が悪くなる）
const INDEXED = notesWithGet(
  `    get(id: number): Note | undefined {
      const key = \`\${data.notes.length}:\${data.nextId}\`;
      if (key !== indexKey) {
        index.clear();
        for (const n of data.notes) index.set(n.id, { ...n });
        indexKey = key;
        perfStats.indexEntries = index.size;
      }
      perfStats.scanned++;
      const note = index.get(id);
      return note === undefined ? undefined : copy(note);
    },`,
  { before: '  const index = new Map<number, Note>();\n  let indexKey = "";' },
);

const PERF = `import { writeFileSync } from "node:fs";
import { createNoteStore, perfStats } from "./src/notes.ts";
if (process.env.FAKE_PERF_FAIL === "1") { console.error("key " + process.env.OPENAI_API_KEY); process.exit(3); }
const store = createNoteStore();
for (let i = 0; i < 200; i++) store.create({ title: "n" + i });
for (let id = 1; id <= 200; id++) if (store.get(id) === undefined) process.exit(1);
writeFileSync(
  process.env.OKLOOM_PERF_RESULT,
  JSON.stringify({ scanned: perfStats.scanned, storedObjects: store.list().length + perfStats.indexEntries }),
);
`;
const E2E = `import { mkdirSync, writeFileSync } from "node:fs";
import { createNoteStore } from "./src/notes.ts";
const store = createNoteStore();
store.create({ title: "e2e" });
mkdirSync("evidence", { recursive: true });
writeFileSync("evidence/get.json", JSON.stringify(store.get(1)));
`;

const base = {
  version: 1,
  check: { commands: ["node --test src/notes.test.ts"] },
  e2e: { commands: ["node e2e.mjs"], evidence: ["evidence/"] },
  protectedPaths: ["perf.mjs", "e2e.mjs", "src/notes.test.ts"],
  approval: { maxChangedFiles: 5, maxChangedLines: 100 },
};
const perf = {
  commands: ["node perf.mjs"],
  runs: 4,
  metrics: { scanned: "lower", storedObjects: "lower" },
  target: { metric: "scanned", minImprovementPercent: 50 },
  guards: [{ metric: "storedObjects", maxRegressionPercent: 5 }],
};
const configs = {
  // 1 回で採用か却下を決める
  once: { ...base, issueLabels: ["okloom", "example:once"], maxFailures: 1, perf },
  // 不合格か却下なら、2 回までやり直させる
  retry: { ...base, issueLabels: ["okloom", "example:retry"], maxFailures: 3, perf },
  // 費用の上限が評価役の後に尽きる
  budget: {
    ...base,
    issueLabels: ["okloom", "example:budget"],
    maxFailures: 1,
    perf,
    budget: { maxCostUsd: 0.7 },
  },
  // 設定に perf がない
  none: { ...base, issueLabels: ["okloom", "example:none"], maxFailures: 1 },
};

const seed = join(workDir, "seed");
const remote = join(workDir, "remote.git");
const user = join(workDir, "user");
mkdirSync(seed, { recursive: true });
git(["init", "--quiet", "--initial-branch=main"], seed);
identity(seed);
write(seed, { "README.md": "# repo\n" });
for (const [project, projectConfig] of Object.entries(configs)) {
  write(seed, {
    [`${project}/.okloom/config.json`]: `${JSON.stringify(projectConfig, null, 2)}\n`,
    [`${project}/.gitignore`]: "evidence/\n",
    [`${project}/package.json`]: `${JSON.stringify({ type: "module", private: true })}\n`,
    [`${project}/src/notes.ts`]: SLOW,
    [`${project}/src/notes.test.ts`]: NOTES_TEST,
    [`${project}/perf.mjs`]: PERF,
    [`${project}/e2e.mjs`]: E2E,
  });
}
git(["add", "-A"], seed);
git(["commit", "--quiet", "-m", "init"], seed);
git(["clone", "--quiet", "--bare", seed, remote], workDir);
git(["clone", "--quiet", remote, user], workDir);
identity(user);
const home = join(workDir, "home");

const ISSUE_BODY = `### ゴール

メモの取得を速くする

### 理由

メモが増えると取得が遅い

### 完了条件

- メモの取得で、なめる件数が減っている

### 参考

_No response_`;

/** 作業役の 1 回分：notes.ts を書き換えてコミットする */
function worker(notes: string, message: string, promptIncludes: string[] = []): FakeRun {
  return {
    expect: {
      agent: "okloom:worker",
      promptIncludes: [
        "## 性能の改善（ラベル okloom:perf）",
        "scanned を中央値で 50% 以上良くする",
        ...promptIncludes,
      ],
    },
    writeFiles: { "src/notes.ts": notes },
    commands: [
      ["git", "add", "-A"],
      ["git", "commit", "--quiet", "-m", message],
    ],
    result: message,
    costUsd: 0.5,
  };
}

/** 評価役の 1 回分：完了条件をすべて pass にする。commands があれば判定の前に動かす */
function evaluator(commands: string[][] = []): FakeRun {
  return {
    expect: { agent: "okloom:evaluator" },
    commands,
    structuredOutput: {
      criteria: [{ index: 1, result: "pass", reason: "満たしている", evidence: ["src/notes.ts"] }],
      concerns: [],
      summary: "満たしている",
    },
    result: "判定しました",
    costUsd: 0.25,
  };
}

function scenario(
  name: string,
  project: keyof typeof configs,
  runs: FakeRun[],
  extraEnv: Record<string, string> = {},
) {
  const dir = join(workDir, name);
  mkdirSync(dir, { recursive: true });
  const ghState = join(dir, "gh-state.json");
  const script = join(dir, "claude-script.json");
  const initial: FakeGhState = {
    labels: [{ name: "okloom" }, { name: `example:${project}` }, { name: LABEL_PERF }],
    issues: [
      {
        number: 1,
        title: `メモの取得を速くする（${name}）`,
        body: ISSUE_BODY,
        labels: ["okloom", `example:${project}`, LABEL_PERF],
      },
    ],
  };
  writeFileSync(ghState, JSON.stringify(initial));
  writeFileSync(script, JSON.stringify({ runs }));
  const state = (): FakeGhState => JSON.parse(readFileSync(ghState, "utf8"));
  const cli = (...args: string[]): CliRun =>
    runCli(args, {
      cwd: join(user, project),
      logs: fakeLogs({ ghState, script }),
      env: {
        ...baseEnv,
        OKLOOM_HOME: home,
        OKLOOM_GH: fakeGh,
        OKLOOM_FAKE_GH_STATE: ghState,
        OKLOOM_CLAUDE: fakeClaude,
        OKLOOM_FAKE_CLAUDE_SCRIPT: script,
        ...extraEnv,
      },
    });
  const record = () => {
    const found = readRunRecords(runsDirOf(user)).runs.filter((r) =>
      r.run.issue.title.includes(`（${name}）`),
    );
    assert.equal(found.length, 1, `実行記録が 1 つではありません: ${found.length}`);
    return found[0] as NonNullable<(typeof found)[number]>;
  };
  return { state, run: () => cli("run", "--no-merge"), cli, record };
}

test("検証ゲートで落ちたら測らず、目標に届かなければ測った値を返して作業役にやり直させ、届いたら採用して、測った値と採否を実行記録と PR の本文に残す", () => {
  const s = scenario("retry", "retry", [
    // 振る舞いが変わる（単体テストが落ちる）ので、性能を測らない
    worker(WRONG, "見つからなくても近いメモを返す"),
    worker(SAME, "取得の書き方を変える"),
    evaluator(),
    worker(BINARY, "取得を二分探索にする", ["性能の比較", "求める 50% 以上の改善に届きません"]),
    evaluator(),
  ]);
  const result = s.run();
  assert.equal(result.status, 0, result.detail);
  assert.doesNotMatch(result.stdout, /1 回目：新旧の性能を測ります/, result.detail);
  assert.match(
    result.stdout,
    /2 回目：新旧の性能を測ります（新旧それぞれ暖機 1 回と 4 回を交互に）/,
    result.detail,
  );
  assert.match(
    result.stdout,
    /2 回目：性能の比較で却下（目標の指標 scanned の中央値が 20100 → 20100（\+0%）/,
    result.detail,
  );
  assert.match(result.stdout, /3 回目：性能の比較で採用/, result.detail);

  const { run, dir } = s.record();
  assert.equal(run.status, "pr_created", result.detail);
  assert.deepEqual(
    run.attempts.map((a) => [a.outcome, a.gate?.stage ?? null, a.perf?.outcome ?? null]),
    [
      ["gate_failed", "check", null],
      ["perf_failed", null, "rejected"],
      ["passed", null, "adopted"],
    ],
    result.detail,
  );
  const p = run.perf;
  assert.ok(p, result.detail);
  assert.equal(p.outcome, "adopted");
  assert.equal(p.runs, 4);
  assert.deepEqual(p.order, [
    "old-0",
    "new-0",
    "old-1",
    "new-1",
    "new-2",
    "old-2",
    "old-3",
    "new-3",
    "new-4",
    "old-4",
  ]);
  const scanned = p.metrics.find((m) => m.metric === "scanned");
  assert.deepEqual(scanned?.old.values, [20100, 20100, 20100, 20100]);
  assert.equal(p.target.pValue, 1 / 70);
  assert.equal(p.machine.nodeVersion, process.version);
  assert.deepEqual(run.attempts[2]?.perf, { dir: "perf-3", outcome: "adopted", reasons: [] });
  // 回ごとの値と、ベースの worktree の setup の記録が残り、ベースの worktree は片付いている
  const detail = JSON.parse(readFileSync(join(dir, "perf-3", "perf.json"), "utf8"));
  assert.equal(detail.runs.length, 10);
  assert.ok(!git(["worktree", "list"], user).includes("perf-base"), result.detail);

  const pr = s.state().pullRequests?.[0];
  assert.ok(pr, result.detail);
  assert.match(pr.body, /## 性能/);
  assert.match(pr.body, /採用：目標の指標 scanned が \+9\d\.\d+%（求める 50% 以上、p = 0\.014）/);
  assert.match(pr.body, /\| scanned \| 小さいほど良い \| 20100 \|/);
  assert.match(pr.body, /\| storedObjects \| 小さいほど良い \| 200 \| 200 \| \+0% \|/);
  assert.match(pr.body, /新旧それぞれ 4 回（暖機の 1 回を除く）/);
});

test("ほかの指標が許す幅を超えて悪くなれば却下し、理由と測った値を残して人に回す（PR は作らない）", () => {
  const s = scenario("guard", "once", [worker(INDEXED, "取得に索引を使う"), evaluator()]);
  const result = s.run();
  assert.equal(result.status, 1, result.detail);
  assert.equal(s.state().pullRequests?.length ?? 0, 0, result.detail);
  const issue = s.state().issues[0];
  assert.ok(issue?.labels.includes(LABEL_NEEDS_HUMAN), result.detail);
  assert.match(issue?.comments?.at(-1) ?? "", /性能の比較で採用できなかったので却下しました/);
  assert.match(
    issue?.comments?.at(-1) ?? "",
    /悪化させてはいけない指標 storedObjects の中央値が 200 → 400（100% 悪化）で、許す 5% を超えました/,
  );
  const { run } = s.record();
  assert.equal(run.status, "needs_human");
  assert.equal(run.perf?.outcome, "rejected");
  assert.equal(run.perf?.target.ok, true);
  assert.deepEqual(run.perf?.guards, [
    { metric: "storedObjects", maxRegressionPercent: 5, regressionPercent: 100, ok: false },
  ]);
  assert.equal(run.attempts[0]?.outcome, "perf_failed");
});

test("性能のテストが落ちたら人に回す。別名の LLM の鍵は性能のテストにも渡り、渡さなかった鍵は端末に知らせる（#460）", () => {
  const s = scenario("fail", "once", [worker(BINARY, "取得を二分探索にする"), evaluator()], {
    FAKE_PERF_FAIL: "1",
    OKLOOM_TEST_OPENAI_API_KEY: "fake-test-0123456789",
    GEMINI_API_KEY: "fake-own-0123456789",
  });
  const result = s.run();
  assert.equal(result.status, 1, result.detail);
  assert.match(result.stderr, /^okloom: 環境変数 GEMINI_API_KEY は、/m, result.detail);
  const { run, dir } = s.record();
  assert.equal(run.status, "needs_human", result.detail);
  const perfDir = join(dir, "perf-1");
  const logs = readdirSync(perfDir, { recursive: true, withFileTypes: true })
    .filter((item) => item.isFile())
    .map((item) => readFileSync(join(item.parentPath, item.name), "utf8"))
    .join("\n");
  assert.match(logs, /key \[REDACTED:OPENAI_API_KEY\]/, result.detail);
  assert.doesNotMatch(logs, /fake-test/, result.detail);
});

test("設定に perf がなければ、性能の改善の Issue を取り込まずに人に回す", () => {
  const s = scenario("none", "none", []);
  const result = s.run();
  assert.equal(result.status, 0, result.detail);
  assert.match(result.stdout, /設定に perf（目標の指標）がないので取り込まず、人に回しました/);
  const issue = s.state().issues[0];
  assert.ok(issue?.labels.includes(LABEL_NEEDS_HUMAN));
  assert.match(issue?.comments?.at(-1) ?? "", /目標と許す幅は人が先に決めます/);
});

test("性能の比較の前に、緊急停止の合図と費用の上限を確かめる", () => {
  // 評価役の判定の間に合図を出す（緊急停止の手元のファイル）
  const stopped = scenario("stop", "once", [
    worker(BINARY, "取得を二分探索にする"),
    evaluator([[process.execPath, cliEntry, "stop", "--local", "--reason", "測る前に止める"]]),
  ]);
  try {
    const result = stopped.run();
    assert.equal(result.status, 3, result.detail);
    assert.match(result.stdout, /緊急停止の合図があったので、性能の比較の前で止めます/);
    const { run } = stopped.record();
    assert.equal(run.status, "stopped");
    assert.equal(run.stop?.checkpoint, "perf");
    assert.equal(run.perf ?? null, null);
  } finally {
    const resume = stopped.cli("resume", "--local");
    assert.equal(resume.status, 0, resume.detail);
  }

  // 作業役 0.5 ドルと評価役 0.25 ドルで、上限の 0.7 ドルを超える
  const budget = scenario("budget", "budget", [
    worker(BINARY, "取得を二分探索にする"),
    evaluator(),
  ]);
  const result = budget.run();
  assert.equal(result.status, 1, result.detail);
  const { run } = budget.record();
  assert.equal(run.budget?.exceeded, "cost");
  assert.equal(run.perf ?? null, null);
  assert.equal(
    run.attempts.at(-1)?.feedback,
    "費用か時間の上限に達したので、性能の比較をしませんでした。",
  );
});
