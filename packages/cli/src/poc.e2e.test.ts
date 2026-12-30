/**
 * PoC の流れ（`okloom poc`。docs/decisions.md「#344」）の E2E。設定のない新規アプリのリポジトリで、偽の gh の PoC の
 * Issue から、偽の claude の作業役が案ごとの試作（作業役の poc/smoke.json のスモークテスト）を作り、検証ゲート（E2E の
 * スモークテストと証拠）→ 評価役に合格した試作を、証拠と一緒に別々のブランチに push し、比べた結果を Issue に
 * コメントすることを確かめる。続けて、書き込み権限のある人の選んだ案から ADR の PR を作り（書き込み権限のない人の
 * コメントは使わない）、選ばれなかった試作を片付けること、捨てる日を過ぎた試作を片付けて人に回すこと、見出しの
 * 足りない Issue を人に回すこと、Issue に書いたスモークテストを使い、作れなかった試作も push して表に載せること、載せられない証拠を作業役がコミットした試作は push しないこと、すべての案が作れなければ人に回すこと、`okloom poc smoke` が production.deny に当たるコマンドを動かさないことを確かめる。試作は main にマージしない
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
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
import {
  LABEL_IN_PROGRESS,
  LABEL_NEEDS_HUMAN,
  LABEL_NEEDS_REVIEW,
  LABEL_POC,
  LABEL_POC_DECIDED,
  LABEL_POC_DISCARDED,
  LABEL_POC_READY,
} from "./forge.ts";
import { COMPARISON_MARKER, parseComparisonData } from "./poc.ts";
import { parseRunRecord, runsDirOf } from "./records.ts";
import { type CliRun, fakeLogs, runCli } from "./testing/cli-run.ts";
import type { FakeRun } from "./testing/fake-claude.ts";
import type { FakeGhState } from "./testing/fake-gh.ts";

const baseEnv = (() => {
  const { NODE_TEST_CONTEXT: _, ...rest } = process.env;
  return rest;
})();
const fakeClaude = fileURLToPath(new URL("./testing/fake-claude.ts", import.meta.url));
const fakeGh = fileURLToPath(new URL("./testing/fake-gh.ts", import.meta.url));
// 子プロセスの cwd は実体のパスで返るので、実体のパスにしておく（macOS の /var → /private/var、Windows の短い名前）
const workDir = realpathSync.native(mkdtempSync(join(tmpdir(), "okloom-poc-e2e-")));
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

// 新規アプリ：README だけで、.okloom/config.json はない
const seed = join(workDir, "seed");
const remote = join(workDir, "remote.git");
const user = join(workDir, "user");
mkdirSync(seed, { recursive: true });
git(["init", "--quiet", "--initial-branch=main"], seed);
identity(seed);
writeFileSync(join(seed, "README.md"), "# new app\n");
git(["add", "-A"], seed);
git(["commit", "--quiet", "-m", "init"], seed);
const mainCommit = git(["rev-parse", "HEAD"], seed);
git(["clone", "--quiet", "--bare", seed, remote], workDir);
git(["clone", "--quiet", remote, user], workDir);
identity(user);
const home = join(workDir, "home");

const POC_BODY = `## ゴール
メモの一覧を表示する画面を、どの作り方で作るか決める

## 理由
作り方で、起動の速さと作りやすさが変わるため

## 案
### A：素の HTML
サーバーが HTML をそのまま返す

### B：クライアントで描く
ブラウザの JavaScript で一覧を描く

## 比べる観点と指標
- 一覧が表示されること
- \`startup_ms\`：起動から一覧が出るまでの時間（小さいほうがよい）

## 捨てる日
2099-12-31
`;

/** 作業役の 1 回分：試作とスモークテスト（poc/smoke.json）を書いてコミットする。スモークテストは証拠と指標を書く */
function prototype(name: string, startupMs: number): FakeRun {
  const smoke = `import { mkdirSync, writeFileSync } from "node:fs";
import { render } from "./app.mjs";
if (!render().includes("<li>")) process.exit(1);
mkdirSync("poc/evidence", { recursive: true });
writeFileSync("poc/evidence/screen.png", Buffer.from("89504e470d0a1a0a", "hex"));
writeFileSync("poc/evidence/metrics.json", JSON.stringify({ startup_ms: ${startupMs} }));
writeFileSync("poc/evidence/run.log", "GET / 200\\n");
writeFileSync("poc/evidence/report.json", JSON.stringify({ rootDir: process.cwd() }));
writeFileSync("poc/evidence/trace.zip", Buffer.from("504b030414000000", "hex"));
`;
  return {
    expect: {
      agent: "okloom:worker",
      promptIncludes: ["## PoC（試作）", "poc/smoke.json", "本番の認証情報"],
    },
    writeFiles: {
      "app.mjs": `export const render = () => "<ul><li>${name}</li></ul>";\n`,
      "smoke.mjs": smoke,
      "poc/smoke.json": `${JSON.stringify({ smoke: ["node smoke.mjs"] })}\n`,
    },
    commands: [
      ["git", "add", "-A"],
      ["git", "commit", "--quiet", "-m", `${name} の試作`],
    ],
    result: `${name} の試作を作りました`,
    costUsd: 0.5,
  };
}

/** Issue にスモークテスト（node smoke.mjs）を書いた PoC の作業役。poc/smoke.json は書かない。works が false なら一覧を出さない */
function issuePrototype(name: string, works: boolean): FakeRun {
  return {
    expect: {
      agent: "okloom:worker",
      promptIncludes: [
        "## PoC（試作）",
        "変えられません（Issue に書いたもの）",
        "`node smoke.mjs`",
      ],
    },
    writeFiles: {
      "app.mjs": `export const render = () => "${works ? `<ul><li>${name}</li></ul>` : "<p>まだ</p>"}";\n`,
      "smoke.mjs": `import { mkdirSync, writeFileSync } from "node:fs";
import { render } from "./app.mjs";
mkdirSync("poc/evidence", { recursive: true });
writeFileSync("poc/evidence/screen.png", Buffer.from("89504e470d0a1a0a", "hex"));
writeFileSync("poc/evidence/metrics.json", JSON.stringify({ startup_ms: 80 }));
if (!render().includes("<li>")) process.exit(1);
`,
    },
    commands: [
      ["git", "add", "-A"],
      ["git", "commit", "--quiet", "-m", `${name} の試作`],
    ],
    result: `${name} の試作を作りました`,
    costUsd: 0.5,
  };
}

const HIDDEN = `glpat-${"aB3x".repeat(6)}`;
/** 載せられない証拠だけを作る試作 */
const allWithheld = (name: string): FakeRun => {
  const run = issuePrototype(name, true);
  const smoke = (run.writeFiles?.["smoke.mjs"] ?? "")
    .replace("screen.png", `${HIDDEN}.txt`)
    .replace(/Buffer\.from\([^)]*\)/, '"ok"');
  return { ...run, writeFiles: { ...run.writeFiles, "smoke.mjs": smoke } };
};
/** 証拠を自分でコミットしてから消す試作 */
const committedThenRemoved = (name: string): FakeRun => {
  const run = issuePrototype(name, true);
  return {
    ...run,
    writeFiles: { ...run.writeFiles, "poc/evidence/note.log": `${HIDDEN}\n` },
    commands: [
      ...(run.commands ?? []),
      ["git", "rm", "--quiet", "poc/evidence/note.log"],
      ["git", "commit", "--quiet", "-m", "消す"],
    ],
  };
};

/** やり直しの作業役：何も変えずに終わる */
function retry(): FakeRun {
  return {
    expect: { agent: "okloom:worker", promptIncludes: ["## PoC（試作）"] },
    result: "直せませんでした",
    costUsd: 0.1,
  };
}

/** worktree の外のファイル。試作の証拠の名前でも見えるようにする（#439） */
const outsideFile = join(workDir, "outside.txt");
writeFileSync(outsideFile, "keep\n");
/** 検証ゲートの後に、証拠を外のファイルへのハードリンクに替える */
const AFTER_GATE = [
  process.execPath,
  "-e",
  `const fs = require("node:fs");
fs.rmSync("poc/evidence/screen.png");
fs.linkSync(${JSON.stringify(outsideFile)}, "poc/evidence/screen.png");
`,
];

/** 評価役の 1 回分：PoC の完了条件（作業役がスモークテストを書くときは 6 つ、ほかは 5 つ）をすべて pass にする */
function evaluator(summary: string, count = 6, commands: string[][] = []): FakeRun {
  return {
    commands,
    expect: { agent: "okloom:evaluator", promptIncludes: ["poc/evidence/metrics.json"] },
    structuredOutput: {
      criteria: Array.from({ length: count }, (_, i) => i + 1).map((index) => ({
        index,
        result: "pass",
        reason: "満たしている",
        evidence: ["poc/evidence/screen.png"],
      })),
      concerns: [],
      summary,
    },
    result: "判定しました",
    costUsd: 0.25,
  };
}

const dir = join(workDir, "scenario");
mkdirSync(dir, { recursive: true });
const ghState = join(dir, "gh-state.json");
const script = join(dir, "claude-script.json");
const initial: FakeGhState = {
  labels: [{ name: LABEL_POC }],
  permissions: { maintainer: "admin", stranger: "read" },
  issues: [
    { number: 7, title: "一覧の作り方", body: POC_BODY, labels: [LABEL_POC] },
    {
      number: 8,
      title: "捨てる日を過ぎた PoC",
      body: POC_BODY.replace("2099-12-31", "2000-01-01"),
      labels: [LABEL_POC, LABEL_POC_READY],
    },
    {
      number: 10,
      title: "スモークテストを決めた PoC",
      body: `${POC_BODY.replace("素の HTML", "表で出す")
        .replace("クライアントで描く", "壊れた試作")
        .replace(
          "## 比べる観点",
          "### C：載らない証拠\n名前に秘密の入った証拠だけを作る\n\n### D：自分でコミット\n証拠を作業役がコミットする\n\n## 比べる観点",
        )}
## スモークテスト
\`\`\`shell
node smoke.mjs
\`\`\`
`,
      labels: [LABEL_POC],
    },
    {
      number: 11,
      title: "どの案も作れない PoC",
      body: `${POC_BODY.replace("素の HTML", "動かない一").replace("クライアントで描く", "動かない二")}
## スモークテスト
\`\`\`shell
node smoke.mjs
\`\`\`
`,
      labels: [LABEL_POC],
    },
    {
      number: 9,
      title: "見出しの足りない PoC",
      body: "## ゴール\n何かを決める\n\n## 案\n### A：ひとつだけ\n",
      labels: [LABEL_POC],
    },
    { number: 40, title: "見えない\u202e題名", body: POC_BODY, labels: [LABEL_POC] },
  ],
};
writeFileSync(ghState, JSON.stringify(initial));
writeFileSync(
  script,
  JSON.stringify({
    runs: [],
    byPrompt: {
      "案 A「素の HTML」": [
        prototype("素の HTML", 120),
        evaluator("素の HTML は速く表示した", 6, [AFTER_GATE]),
      ],
      // Issue にスモークテストを書いた PoC：B の試作はスモークテストに落ち続け、やり直しの上限で作れなかったとなる
      "案 A「表で出す」": [issuePrototype("表で出す", true), evaluator("表で出した", 5)],
      "案 B「壊れた試作」": [issuePrototype("壊れた試作", false), retry(), retry()],
      "案 C「載らない証拠」": [allWithheld("載らない証拠"), evaluator("動いた", 5)],
      "案 D「自分でコミット」": [committedThenRemoved("自分でコミット"), evaluator("動いた", 5)],
      // どの案の作業役もコミットを作らずに終わる PoC（やり直しの上限まで落ち続けるのは、上の「壊れた試作」）
      "案 A「動かない一」": [retry()],
      "案 B「動かない二」": [retry()],
      "案 B「クライアントで描く」": [
        prototype("クライアントで描く", 300),
        evaluator("クライアントで描く試作も表示した"),
      ],
    },
  }),
);
const state = (): FakeGhState => JSON.parse(readFileSync(ghState, "utf8"));
const setState = (change: (value: FakeGhState) => void): void => {
  const value = state();
  change(value);
  writeFileSync(ghState, JSON.stringify(value));
};
const poc = (...args: string[]): CliRun =>
  runCli(["poc", ...args], {
    cwd: user,
    logs: fakeLogs({ ghState, script }),
    env: {
      ...baseEnv,
      OKLOOM_HOME: home,
      OKLOOM_GH: fakeGh,
      OKLOOM_FAKE_GH_STATE: ghState,
      OKLOOM_CLAUDE: fakeClaude,
      OKLOOM_FAKE_CLAUDE_SCRIPT: script,
    },
  });
const issueOf = (number: number) => {
  const issue = state().issues.find((i) => i.number === number);
  assert.ok(issue, `Issue #${number}`);
  return issue;
};
const remoteBranches = (): string[] =>
  git(["for-each-ref", "--format=%(refname:short)", "refs/heads/"], remote)
    .split("\n")
    .filter(Boolean);

test("PoC の Issue から、案ごとの試作を別々のブランチで作り、証拠を比べた結果を Issue にコメントする", () => {
  const result = poc("--issue", "7");
  assert.equal(result.status, 0, result.detail);
  assert.match(result.stdout, /設定: なし（既定値で動かします）/);

  // 試作は案ごとのブランチに push し、main は進めない
  const branches = remoteBranches();
  const a = branches.find((b) => b.startsWith("okloom/poc-7-a-"));
  const b = branches.find((b) => b.startsWith("okloom/poc-7-b-"));
  assert.ok(a && b, branches.join(", "));
  assert.equal(git(["rev-parse", "main"], remote), mainCommit);
  // 証拠（スクリーンショットと指標）は、ランナーが試作のブランチにコミットした
  const files = git(["ls-tree", "-r", "--name-only", a], remote).split("\n");
  for (const path of [
    "app.mjs",
    "poc/smoke.json",
    "poc/evidence/screen.png",
    "poc/evidence/metrics.json",
  ]) {
    assert.ok(files.includes(path), `${path} が ${a} にありません: ${files.join(", ")}`);
  }

  // 証拠のコミットに入るのは、検証ゲートで集めた証拠だけ。外のファイルは変わらない
  assert.deepEqual(git(["diff", "--name-only", `${a}~1`, a], remote).split("\n"), [
    "poc/evidence/metrics.json",
    "poc/evidence/run.log",
    "poc/evidence/screen.png",
  ]);
  assert.equal(git(["cat-file", "-s", `${a}:poc/evidence/screen.png`], remote), "8");
  assert.equal(readFileSync(outsideFile, "utf8"), "keep\n");

  // 比べた結果のコメント
  const issue = issueOf(7);
  const comment = (issue.comments ?? []).find((c) => c.startsWith(COMPARISON_MARKER));
  assert.ok(comment, result.detail);
  assert.match(comment, /\| A：素の HTML \| 動いた \| \*\*120\*\* \|/);
  assert.match(comment, /\| B：クライアントで描く \| 動いた \| 300 \|/);
  assert.ok(
    comment.includes(
      `![poc/evidence/screen.png](https://github.com/example/repo/blob/${a.split("/").map(encodeURIComponent).join("/")}/poc/evidence/screen.png?raw=true)`,
    ),
    comment,
  );
  // 手元のパスの入った報告と、中を確かめられない zip は載せずに、コメントと端末で知らせる（#447）
  assert.match(
    comment,
    /- ブランチに載せなかった証拠: `poc\/evidence\/report\.json`（手元の絶対パス。/,
  );
  assert.match(
    comment,
    /- ブランチに載せなかった証拠: `poc\/evidence\/trace\.zip`（中を確かめられない形。/,
  );
  assert.ok(!comment.includes(home), comment);
  assert.match(result.stderr, /証拠 poc\/evidence\/report\.json は、ブランチに載せませんでした/);
  assert.match(comment, /素の HTML は速く表示した/);
  assert.match(comment, /## 選んだ案/);
  const data = parseComparisonData(comment);
  assert.equal(data?.smokeSource, "worker");
  assert.deepEqual(
    data?.results.map((r) => [r.option, r.status, r.metrics.startup_ms]),
    [
      ["A", "passed", 120],
      ["B", "passed", 300],
    ],
  );
  assert.ok(issue.labels.includes(LABEL_POC_READY), issue.labels.join(", "));
  assert.ok(!issue.labels.includes(LABEL_IN_PROGRESS), issue.labels.join(", "));

  // 実行記録は okloom/poc/<番号>/ に置き、okloom run の実行記録には混ぜない
  const pocDir = join(runsDirOf(user), "..", "poc", "7");
  const records = readdirNames(pocDir).map((id) =>
    parseRunRecord(JSON.parse(readFileSync(join(pocDir, id, "run.json"), "utf8"))),
  );
  assert.deepEqual(
    records.map((r) => (r.ok ? [r.value.status, r.value.poc?.option] : r.reason)).sort(),
    [
      ["passed", "A"],
      ["passed", "B"],
    ],
  );
  assert.equal(existsSync(runsDirOf(user)) ? readdirNames(runsDirOf(user)).length : 0, 0);

  // 作業役には PoC だと知らせ、検証ゲートは作業役のスモークテストを動かした（型・lint・テストは動かさない）
  const calls = readFileSync(`${script}.calls.jsonl`, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { env: Record<string, string>; prompt: string });
  const workers = calls.filter((c) => c.prompt.includes("あなたは Okloom の作業役です"));
  assert.equal(workers.length, 2);
  for (const call of workers) assert.equal(call.env.OKLOOM_POC, "7");
});

test("案を選ぶコメントを読めなければ、書き直しの案内を 1 回だけ書く。案内を書いたかは、書き込み権限のある人のコメントで見る（#447）", () => {
  setState((value) => {
    const issue = value.issues.find((i) => i.number === 7);
    assert.ok(issue);
    issue.replies = [
      {
        id: "IC_choice",
        body: "## 選んだ案\nZ\n\n## 理由\nよい",
        createdAt: "2099-01-01T00:00:00Z",
      },
      {
        body: "<!-- okloom:poc-invalid IC_choice -->\n読めませんでした",
        author: "stranger",
        createdAt: "2099-01-01T01:00:00Z",
      },
    ];
  });
  const notices = (): number =>
    (issueOf(7).comments ?? []).filter((c) => c.includes("okloom:poc-invalid IC_choice")).length;
  for (const _ of [1, 2]) {
    const result = poc("--issue", "7");
    assert.equal(result.status, 0, result.detail);
    assert.match(result.stdout, /案を選ぶコメントを読めませんでした/, result.detail);
    assert.equal(notices(), 1, result.detail);
  }
});

test("案を選ぶコメントに見えない文字があれば、使わずに人に回し、直し方を案内する（#481）", () => {
  setState((value) => {
    const issue = value.issues.find((i) => i.number === 7);
    assert.ok(issue);
    issue.replies = [
      { body: "## 選んだ案\nA\n\n## 理由\nよい\u202e", createdAt: "2099-01-01T00:00:00Z" },
    ];
  });
  const result = poc("--issue", "7");
  assert.equal(result.status, 1, result.detail);
  const comment = (issueOf(7).comments ?? []).at(-1) ?? "";
  assert.match(
    comment,
    /案を選ぶコメントの 5 行目：文字の向きを変える文字（U\+202E）/,
    result.detail,
  );
  assert.match(comment, /元のコメントを編集するか消して/, result.detail);
  assert.ok(issueOf(7).labels.includes(LABEL_NEEDS_HUMAN), result.detail);
  // 人が確かめて、ラベルを外した後
  setState((value) => {
    const issue = value.issues.find((i) => i.number === 7);
    assert.ok(issue);
    issue.labels = issue.labels.filter((label) => label !== LABEL_NEEDS_HUMAN);
  });
});

test("書き込み権限のある人が選んだ案から ADR の PR を作り、選ばれなかった試作を片付ける", () => {
  setState((value) => {
    const issue = value.issues.find((i) => i.number === 7);
    assert.ok(issue);
    issue.replies = [
      // 書き込み権限のない人のコメントは使わない
      {
        body: "## 選んだ案\nB\n\n## 理由\nこちらがよい",
        author: "stranger",
        createdAt: "2099-01-01T00:00:00Z",
      },
      {
        body: "## 選んだ案\nA\n\n## 理由\n起動がいちばん速かった",
        createdAt: "2099-01-02T00:00:00Z",
      },
    ];
  });
  const result = poc("--issue", "7");
  assert.equal(result.status, 0, result.detail);
  assert.match(result.stdout, /書き込み権限のない人が書いたので使いません/);

  const pr = (state().pullRequests ?? []).find((p) => p.head.startsWith("okloom/adr-7-"));
  assert.ok(pr, result.detail);
  assert.equal(pr.base, "main");
  assert.ok(pr.labels?.includes(LABEL_NEEDS_REVIEW), pr.labels?.join(", "));
  assert.match(pr.body, /Closes #7/);
  assert.match(pr.body, /## 本番の実装の Issue の下書き/);
  const adr = git(["show", `${pr.head}:docs/adr/7-poc.md`], remote);
  assert.match(adr, /- 選んだ案：A：素の HTML/);
  assert.match(adr, /- 選んだ人：maintainer/);
  assert.match(adr, /起動がいちばん速かった/);
  assert.match(adr, /\| A：素の HTML \| 動いた \| \*\*120\*\* \|/);

  // 選ばれなかった B は消し、選んだ A は捨てる日まで残す
  const branches = remoteBranches();
  assert.ok(
    branches.some((b) => b.startsWith("okloom/poc-7-a-")),
    branches.join(", "),
  );
  assert.ok(!branches.some((b) => b.startsWith("okloom/poc-7-b-")), branches.join(", "));
  const issue = issueOf(7);
  assert.ok(issue.labels.includes(LABEL_POC_DECIDED), issue.labels.join(", "));
  assert.ok(!issue.labels.includes(LABEL_POC_READY), issue.labels.join(", "));
  assert.match((issue.comments ?? []).at(-1) ?? "", /選ばれなかった試作を片付けました/);

  // もう一度動かしても、PR を作り直さない
  const again = poc("--issue", "7");
  assert.equal(again.status, 0, again.detail);
  assert.equal(
    (state().pullRequests ?? []).filter((p) => p.head.startsWith("okloom/adr-7-")).length,
    1,
  );
});

test("捨てる日を過ぎた試作は、ブランチを片付けて、選ばれていなければ人に回す", () => {
  // 前の実行が残した試作のブランチ
  git(["push", "--quiet", "origin", `${mainCommit}:refs/heads/okloom/poc-8-a-old`], user);
  const result = poc("--issue", "8");
  assert.equal(result.status, 1, result.detail);
  assert.ok(!remoteBranches().includes("okloom/poc-8-a-old"), remoteBranches().join(", "));
  const issue = issueOf(8);
  assert.ok(issue.labels.includes(LABEL_POC_DISCARDED), issue.labels.join(", "));
  assert.ok(issue.labels.includes(LABEL_NEEDS_HUMAN), issue.labels.join(", "));
  assert.match((issue.comments ?? []).at(-1) ?? "", /okloom\/poc-8-a-old/);
});

test("捨てる日を過ぎても、利用者が取り出した試作と、手元で進めたブランチは残して知らせる", () => {
  setState((value) => {
    for (const number of [12, 13])
      value.issues.push({
        number,
        title: "手元で見ている PoC",
        body: POC_BODY.replace("2099-12-31", "2000-01-01"),
        labels: [LABEL_POC, LABEL_POC_READY],
      });
  });
  const taken = join(workDir, "taken");
  git(["worktree", "add", "--quiet", "-b", "okloom/poc-12-a-x", taken, mainCommit], user);
  writeFileSync(join(taken, "memo.txt"), "未コミットのメモ\n");
  const first = poc("--issue", "12");
  assert.equal(readFileSync(join(taken, "memo.txt"), "utf8"), "未コミットのメモ\n", first.detail);
  assert.match(first.stdout, /残しました.*okloom\/poc-12-a-x/, first.detail);
  // 消し方も、手元のパスのまま端末にだけ出す
  assert.match(
    first.stdout,
    /取り出した worktree を片付ける\n\s+git branch -D okloom\/poc-12-a-x/,
    first.detail,
  );
  assert.equal(git(["rev-parse", "okloom/poc-12-a-x"], user), mainCommit);
  const comment = (issueOf(12).comments ?? []).at(-1) ?? "";
  assert.match(comment, /okloom\/poc-12-a-x/);
  assert.ok(!comment.includes("taken"), comment);
  git(["worktree", "remove", "--force", taken], user);

  // 手元で進め、push していないブランチ
  const id = git(
    ["commit-tree", `${mainCommit}^{tree}`, "-p", mainCommit, "-m", "手元の続き"],
    user,
  );
  git(["branch", "okloom/poc-13-a-x", id], user);
  git(["branch", "okloom/poc-13-b-x", mainCommit], user);
  git(["push", "--quiet", "origin", `${mainCommit}:refs/heads/okloom/poc-13-a-x`], user);
  git(["push", "--quiet", "origin", `${id}:refs/heads/okloom/poc-13-b-x`], user);
  // シェルやコメントの表示でほかの意味になる文字のある名前
  const odd = "okloom/poc-13-c-x;$y`z";
  git(["branch", odd, id], user);
  const second = poc("--issue", "13");
  assert.equal(git(["rev-parse", "okloom/poc-13-a-x"], user), id, second.detail);
  assert.deepEqual(
    git(["for-each-ref", "--format=%(refname:short)", "refs/heads/okloom/poc-13-*"], user),
    `okloom/poc-13-a-x\nokloom/poc-13-b-x\n${odd}`,
  );
  assert.deepEqual(
    remoteBranches().filter((name) => name.includes("poc-13-")),
    ["okloom/poc-13-a-x", "okloom/poc-13-b-x"],
    "origin と手元のどちらかで進んだ試作は、両方を残す",
  );
  assert.match(second.stdout, /残しました.*okloom\/poc-13-a-x/, second.detail);
  assert.match(second.stdout, /git branch -D okloom\/poc-13-a-x/, second.detail);
  assert.match(second.stdout, /git push origin --delete okloom\/poc-13-b-x/, second.detail);
  assert.match(
    second.stdout,
    /残しました.*okloom\/poc-13-c-x\?\?y\?z.*\n.*\n.*コマンドは出しません/,
  );
  assert.ok(!second.stdout.includes(odd), second.detail);
  assert.match((issueOf(13).comments ?? []).at(-1) ?? "", /`okloom\/poc-13-c-x\?\?y\?z`/);
});

test("Issue に書いたスモークテストをすべての案で動かし、作れなかった試作も push して表に載せる。証拠を 1 つも載せなかった案はそう書き、作業役が載せられない証拠をコミットした試作は push しない（#447）", () => {
  // 作れなかった試作があっても、比べた結果を人が読めるので、人に回したとはしない
  const result = poc("--issue", "10");
  assert.equal(result.status, 0, result.detail);
  const branches = remoteBranches();
  const a = branches.find((b) => b.startsWith("okloom/poc-10-a-"));
  const b = branches.find((b) => b.startsWith("okloom/poc-10-b-"));
  assert.ok(a && b, branches.join(", "));
  assert.equal(git(["rev-parse", "main"], remote), mainCommit);
  // 作れなかった試作のブランチには、Okloom は証拠をコミットしない
  const files = git(["ls-tree", "-r", "--name-only", b], remote).split("\n");
  assert.ok(files.includes("app.mjs"), files.join(", "));
  assert.ok(!files.includes("poc/evidence/screen.png"), files.join(", "));

  const issue = issueOf(10);
  const comment = (issue.comments ?? []).find((c) => c.startsWith(COMPARISON_MARKER));
  assert.ok(comment, result.detail);
  assert.match(comment, /スモークテスト：Issue に書いたコマンド/);
  assert.match(comment, /\| A：表で出す \| 動いた \| \*\*80\*\* \|/);
  assert.match(comment, /\| B：壊れた試作 \| 作れなかった \|/);
  assert.match(comment, /作れませんでした：/);
  const data = parseComparisonData(comment);
  assert.equal(data?.smokeSource, "issue");
  assert.deepEqual(
    data?.results.map((r) => [r.option, r.status]),
    [
      ["A", "passed"],
      ["B", "failed"],
      ["C", "passed"],
      ["D", "failed"],
    ],
  );
  assert.ok(issue.labels.includes(LABEL_POC_READY), issue.labels.join(", "));

  // C は証拠を 1 つも載せず、D は push しない（#447）
  assert.deepEqual(
    branches
      .filter((name) => name.startsWith("okloom/poc-10-"))
      .map((name) => name.slice(0, "okloom/poc-10-a".length))
      .sort(),
    ["okloom/poc-10-a", "okloom/poc-10-b", "okloom/poc-10-c"],
    "D の試作は push しない",
  );
  assert.match(comment, /\| C：載らない証拠 \| 動いた（証拠は載せていません） \|/);
  assert.match(comment, /この案の証拠は、ブランチに 1 つも載せていません/);
  assert.match(comment, /\| D：自分でコミット \| 作れなかった \|.*（push なし）/);
  assert.match(
    comment,
    /ブランチに載せなかった証拠: `poc\/evidence\/note\.log`（秘密の値。作業役がコミットしていた/,
  );
  // 名前に入った値は、コメントにも端末にも出さない
  assert.ok(!comment.includes(HIDDEN), comment);
  assert.ok(!result.stderr.includes(HIDDEN), result.stderr);
  // すべての一覧は実行記録に残す
  const runs = join(runsDirOf(user), "..", "poc", "10");
  const lists = readdirNames(runs)
    .map((id) => join(runs, id, "withheld-evidence.json"))
    .filter((path) => existsSync(path))
    .map((path) => readFileSync(path, "utf8"));
  assert.equal(lists.length, 2, "載せなかった証拠のある C と D だけが一覧を残す");
  assert.ok(
    lists.some((text) => text.includes("poc/evidence/note.log")),
    lists.join(),
  );
  assert.ok(!lists.join().includes(HIDDEN), lists.join());
  assert.match(result.stderr, /証拠 poc\/evidence\/\S*REDACTED\S* は、ブランチに載せませんでした/);
});

test("残した試作に、コミットしていない変更があれば残し、証拠の出力だけなら片付ける", () => {
  const branch = git(["for-each-ref", "--format=%(refname:short)", "refs/heads/okloom/"], user)
    .split("\n")
    .find((name) => name.startsWith("okloom/poc-10-b-"));
  assert.ok(branch);
  const entry = git(["worktree", "list", "--porcelain"], user)
    .split("\n\n")
    .find((text) => text.endsWith(`branch refs/heads/${branch}`));
  const worktree = /^worktree (.+)$/m.exec(entry ?? "")?.[1];
  assert.ok(worktree, entry);
  const discard = (): CliRun => {
    setState((value) => {
      const issue = value.issues.find((item) => item.number === 10);
      assert.ok(issue);
      issue.body = issue.body.replace("2099-12-31", "2000-01-01");
      issue.labels = [LABEL_POC, LABEL_POC_READY];
    });
    return poc("--issue", "10");
  };
  mkdirSync(join(worktree, "poc", "evidence"), { recursive: true });
  writeFileSync(join(worktree, "poc", "evidence", "extra.txt"), "証拠\n");
  writeFileSync(join(worktree, "memo.txt"), "調べたメモ\n");
  const first = discard();
  assert.equal(readFileSync(join(worktree, "memo.txt"), "utf8"), "調べたメモ\n", first.detail);
  assert.match(first.stdout, /残しました: .*worktree/, first.detail);
  assert.match(first.stdout, /理由: worktree.*コミットされていない変更/, first.detail);
  assert.match(first.stdout, /--force は、コミットしていない変更も消します/, first.detail);
  assert.ok(remoteBranches().includes(branch), "手元を残す試作は、origin のブランチも残す");
  const comment = (issueOf(10).comments ?? []).at(-1) ?? "";
  assert.equal(comment.split(`\`${branch}\``).length, 2, comment);
  // 案内のコマンドは、そのままで通る
  const shown = /okloom clean (--worktree) "(.+)" (--force)\n/.exec(first.stdout);
  assert.ok(shown, first.detail);
  const clean = runCli(["clean", ...shown.slice(1), "--dry-run"], {
    cwd: user,
    env: { ...baseEnv, OKLOOM_HOME: home },
  });
  assert.equal(clean.status, 0, clean.detail);
  rmSync(join(worktree, "memo.txt"));
  const second = discard();
  assert.equal(existsSync(worktree), false, second.detail);
  assert.ok(!remoteBranches().includes(branch), second.detail);
});

test("すべての案が作れなかったら、比べるものがないので理由をコメントして人に回す", () => {
  const result = poc("--issue", "11");
  assert.equal(result.status, 1, result.detail);
  assert.match(result.stderr, /試作をすべて作れなかった/);
  const issue = issueOf(11);
  assert.ok(issue.labels.includes(LABEL_NEEDS_HUMAN), issue.labels.join(", "));
  assert.ok(!issue.labels.includes(LABEL_POC_READY), issue.labels.join(", "));
  assert.ok(!issue.labels.includes(LABEL_IN_PROGRESS), issue.labels.join(", "));
  const comments = issue.comments ?? [];
  // 比べた結果のコメント（選び方を待つ印）は書かない
  assert.ok(!comments.some((c) => c.startsWith(COMPARISON_MARKER)), comments.join("\n---\n"));
  const comment = comments.at(-1) ?? "";
  assert.match(comment, /試作をすべて作れませんでした/);
  assert.match(comment, /- 案 A：動かない一：/);
  assert.match(comment, /\| B：動かない二 \| 作れなかった \|/);
  assert.equal(git(["rev-parse", "main"], remote), mainCommit);
});

test("okloom poc smoke は、ベースのコミットの設定の production.deny に当たるコマンドを動かさない", () => {
  const repo = join(workDir, "smoke-repo");
  const app = join(repo, "app");
  mkdirSync(join(app, ".okloom"), { recursive: true });
  mkdirSync(join(app, "poc"), { recursive: true });
  git(["init", "--quiet", "--initial-branch=main"], repo);
  identity(repo);
  writeFileSync(
    join(app, "deploy.mjs"),
    'import { writeFileSync } from "node:fs";\nwriteFileSync("deployed.txt", JSON.stringify([process.env.OPENAI_API_KEY ?? null, process.env.GEMINI_API_KEY ?? null]));\n',
  );
  writeFileSync(join(app, "poc", "smoke.json"), JSON.stringify({ smoke: ["node deploy.mjs"] }));
  git(["add", "-A"], repo);
  git(["commit", "--quiet", "-m", "no config"], repo);
  const withoutConfig = git(["rev-parse", "HEAD"], repo);
  const config = {
    version: 1,
    check: { commands: ["node -e 0"] },
    e2e: { commands: ["node -e 0"], evidence: ["poc/evidence/"] },
    issueLabels: ["okloom"],
    production: { deny: ["node deploy.mjs"] },
  };
  writeFileSync(join(app, ".okloom", "config.json"), JSON.stringify(config));
  git(["add", "-A"], repo);
  git(["commit", "--quiet", "-m", "config"], repo);
  const withConfig = git(["rev-parse", "HEAD"], repo);
  // 作業役が手元の設定から deny を消しても、ベースのコミットの設定で止める
  writeFileSync(
    join(app, ".okloom", "config.json"),
    JSON.stringify({ ...config, production: { deny: [] } }),
  );
  const smoke = (base: string): CliRun =>
    runCli(["poc", "smoke", "--base", base], {
      cwd: app,
      env: { ...baseEnv, OKLOOM_TEST_OPENAI_API_KEY: "fake-test", GEMINI_API_KEY: "fake-own" },
    });

  const denied = smoke(withConfig);
  assert.equal(denied.status, 1, denied.detail);
  assert.match(denied.stderr, /本番に触れるコマンドなので動かしません: node deploy\.mjs/);
  assert.match(denied.stderr, /production\.deny/);
  assert.equal(existsSync(join(app, "deployed.txt")), false);

  // 設定のない（新規アプリの）ベースでは、組み込みの規則だけを当てる
  const allowed = smoke(withoutConfig);
  assert.equal(allowed.status, 0, allowed.detail);
  // 検証ゲートのコマンドと同じ環境で動かす（#460）
  assert.equal(readFileSync(join(app, "deployed.txt"), "utf8"), '["fake-test",null]');

  // --base がなければ動かさない
  const missing = runCli(["poc", "smoke"], { cwd: app });
  assert.equal(missing.status, 1, missing.detail);
  assert.match(missing.stderr, /--base/);
});

test("見出しの足りない PoC の Issue と、見えない文字のある Issue（#481）は、作業役を起動せずに理由をコメントして人に回す", () => {
  const before = existsSync(`${script}.calls.jsonl`)
    ? readFileSync(`${script}.calls.jsonl`, "utf8").split("\n").filter(Boolean).length
    : 0;
  const result = poc("--issue", "9");
  assert.equal(result.status, 1, result.detail);
  const issue = issueOf(9);
  assert.ok(issue.labels.includes(LABEL_NEEDS_HUMAN), issue.labels.join(", "));
  const comment = (issue.comments ?? []).at(-1) ?? "";
  assert.match(comment, /見出し「理由」がないか/);
  assert.match(comment, /捨てる日/);
  assert.match(comment, /案を 2〜4 個/);
  const hidden = poc("--issue", "40");
  assert.equal(hidden.status, 1, hidden.detail);
  assert.ok(issueOf(40).labels.includes(LABEL_NEEDS_HUMAN), hidden.detail);
  assert.match(
    (issueOf(40).comments ?? []).at(-1) ?? "",
    /題名の 1 行目：文字の向きを変える文字（U\+202E）/,
    hidden.detail,
  );
  const after = readFileSync(`${script}.calls.jsonl`, "utf8").split("\n").filter(Boolean).length;
  assert.equal(after, before);
});

function readdirNames(path: string): string[] {
  return existsSync(path) ? readdirSync(path) : [];
}
