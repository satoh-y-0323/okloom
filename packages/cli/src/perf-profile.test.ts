import assert from "node:assert/strict";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type { PerfSettings } from "./config.ts";
import {
  findLocalPaths,
  formatProfileSummary,
  normalizeProjectPath,
  type PerfProposalDraft,
  parsePerfProposals,
  perfIssueBody,
  perfIssueTitle,
  proposalKey,
  proposalKeyOf,
  relativizePaths,
  screenPerfProposal,
  summarizeCpuProfile,
} from "./perf-profile.ts";

const settings: PerfSettings = {
  commands: ["npm run perf"],
  runs: 5,
  metrics: { wallMs: "lower", heapUsedBytes: "lower", ops: "higher" },
  target: { metric: "wallMs", minImprovementPercent: 10 },
  guards: [{ metric: "heapUsedBytes", maxRegressionPercent: 20 }],
  profile: { commands: ["npm run profile"], outputs: ["profile-out"] },
};

const node = (id: number, functionName: string, url: string, lineNumber: number, hitCount = 0) => ({
  id,
  callFrame: { functionName, scriptId: "1", url, lineNumber, columnNumber: 0 },
  hitCount,
  children: [],
});

test("summarizeCpuProfile：標本と時間の差から自分の時間を数え、同じ関数をまとめ、根と何もしない時間を除く（#306）", () => {
  const profile = {
    nodes: [
      node(1, "(root)", "", -1),
      node(2, "scanAll", "file:///app/src/notes.ts", 41),
      node(3, "scanAll", "file:///app/src/notes.ts", 41),
      node(4, "parse", "file:///app/src/parse.ts", 9),
      node(5, "(idle)", "", -1),
      node(6, "", "file:///app/src/x.ts", 0),
    ],
    startTime: 0,
    endTime: 10_000,
    // 次の標本までの時間を、その標本の関数に数える
    samples: [2, 3, 4, 2, 5, 6, 1],
    timeDeltas: [0, 3000, 2000, 1000, 2000, 5000, 1000],
  };
  const result = summarizeCpuProfile(profile);
  assert.ok(result.ok);
  // scanAll: 3000（2）+ 2000（3）+ 2000（2 の 2 回目）= 7 ms、parse: 1 ms、無名: 1 ms。idle の 5 ms と root は除く
  assert.deepEqual(
    result.summary.functions.map((f) => [f.functionName, f.url, f.line, f.selfMs]),
    [
      ["scanAll", "file:///app/src/notes.ts", 42, 7],
      ["parse", "file:///app/src/parse.ts", 10, 1],
      ["(無名)", "file:///app/src/x.ts", 1, 1],
    ],
  );
  assert.equal(result.summary.totalMs, 9);
  assert.equal(result.summary.functions[0]?.percent.toFixed(1), "77.8");
  const table = formatProfileSummary("profile-out/a.cpuprofile", result.summary);
  assert.match(table, /\| 1 \| scanAll \| file:\/\/\/app\/src\/notes\.ts:42 \| 7 \| 77\.8% \|/);
  assert.match(table, /上位 3 件/);
});

test("summarizeCpuProfile：標本がなければ hitCount を全体の時間で割り振り、上位の数で切る。形が違えば理由（#306）", () => {
  const profile = {
    nodes: [node(1, "a", "a.js", 0, 3), node(2, "b", "b.js", 0, 1), node(3, "c", "c.js", 0, 0)],
    startTime: 0,
    endTime: 4000,
  };
  const result = summarizeCpuProfile(profile, 1);
  assert.ok(result.ok);
  assert.deepEqual(
    result.summary.functions.map((f) => [f.functionName, f.selfMs]),
    [["a", 3]],
  );
  assert.equal(summarizeCpuProfile({ samples: [] }).ok, false);
  assert.equal(summarizeCpuProfile({ nodes: [{ id: 1 }] }).ok, false);
});

test("relativizePaths：プロジェクトの絶対パスを相対に、ほかを印に直す。区切りと file: の URL の違いも当てる（#306）", () => {
  const project =
    process.platform === "win32"
      ? "C:\\tmp\\okloom-perf-1\\worktree"
      : "/tmp/okloom-perf-1/worktree";
  const url = pathToFileURL(project).href;
  const text = [
    `${project}${process.platform === "win32" ? "\\" : "/"}src${process.platform === "win32" ? "\\" : "/"}notes.ts`,
    `${url}/src/notes.ts:42`,
    `cwd=${project}`,
    "/home/someone/.npm/x",
  ].join("\n");
  const out = relativizePaths(text, [
    { path: project, replace: "" },
    { path: "/home/someone", replace: "~" },
  ]);
  const expectedFirst = process.platform === "win32" ? "src\\notes.ts" : "src/notes.ts";
  assert.deepEqual(out.split("\n"), [expectedFirst, "src/notes.ts:42", "cwd=.", "~/.npm/x"]);
  // Windows では大文字と小文字を区別しない
  assert.equal(
    relativizePaths("c:/TMP/w/a.ts", [{ path: "C:\\tmp\\w", replace: "" }], "win32"),
    "a.ts",
  );
});

test("findLocalPaths：手元のパスと、利用者のディレクトリらしい絶対パスを見つける（#306）", () => {
  assert.deepEqual(findLocalPaths("src/notes.ts を直す", ["/tmp/w"]), []);
  assert.deepEqual(findLocalPaths("見る: /tmp/w/src/a.ts", ["/tmp/w"]), ["/tmp/w"]);
  assert.deepEqual(findLocalPaths("C:\\Users\\someone\\app を見る", []), [
    "利用者のディレクトリらしい絶対パス",
  ]);
  assert.deepEqual(findLocalPaths("`/home/someone/app`", []), [
    "利用者のディレクトリらしい絶対パス",
  ]);
});

const draft: PerfProposalDraft = {
  title: "メモの取得で全件をなめない",
  goal: "ID で引くときに全件をなめず、索引から引く",
  reason: "scanAll が自分の時間の 77.8% を使っている",
  approach: "Map の索引を持つ",
  files: ["./src/notes.ts"],
  evidence: ["scanAll", "77.8%"],
};

test("parsePerfProposals：形を確かめる。空の項目や配列でないものは理由を返す（#306）", () => {
  const ok = parsePerfProposals({ proposals: [{ ...draft, title: " 題 " }] });
  assert.ok(ok.ok);
  assert.equal(ok.proposals[0]?.title, "題");
  assert.deepEqual(parsePerfProposals({ proposals: [] }), { ok: true, proposals: [] });
  assert.equal(parsePerfProposals({}).ok, false);
  assert.match(
    (parsePerfProposals({ proposals: [{ ...draft, goal: "" }] }) as { reason: string }).reason,
    /proposals\[0\]\.goal/,
  );
  assert.match(
    (parsePerfProposals({ proposals: [{ ...draft, files: [] }] }) as { reason: string }).reason,
    /files/,
  );
});

test("screenPerfProposal：触るファイルはベースにあるもの、根拠は出力に文字どおりある断片に限る（#306）", () => {
  const corpus = "| 1 | scanAll | src/notes.ts:42 | 7 | 77.8% |";
  const exists = (path: string) => path === "src/notes.ts";
  assert.deepEqual(screenPerfProposal(draft, { fileExists: exists, corpus }), []);
  assert.deepEqual(
    screenPerfProposal(
      {
        ...draft,
        files: ["src/missing.ts", "../outside.ts", "C:/abs.ts"],
        evidence: ["fastPath", "ab"],
      },
      { fileExists: exists, corpus },
    ),
    [
      "触るファイル src/missing.ts がベースのコミットにありません",
      "触るファイル ../outside.ts がプロジェクトの中の相対のパスではありません",
      "触るファイル C:/abs.ts がプロジェクトの中の相対のパスではありません",
      "根拠「fastPath」がプロファイラーの出力にありません",
      "根拠「ab」が短すぎます（3 文字以上）",
    ],
  );
  assert.equal(normalizeProjectPath(".\\src\\a.ts"), "src/a.ts");
});

test("perfIssueBody：印・ゴール・理由・設定から決まる完了条件・参考を決まった形で組む（#306）", () => {
  const body = perfIssueBody({ draft, settings, baseCommit: "0123456789abcdef", runId: "R1" });
  const key = proposalKey(draft);
  assert.equal(proposalKeyOf(body), key);
  // 書き方の違い（./ の有無・並び）では印が変わらない
  assert.equal(proposalKey({ files: ["src/notes.ts"], evidence: ["77.8%", "scanAll"] }), key);
  assert.equal(
    body,
    [
      `<!-- okloom:perf-proposal ${key} -->`,
      "## ゴール",
      "",
      "ID で引くときに全件をなめず、索引から引く",
      "",
      "目標の指標 `wallMs` を 10% 以上改善する（新旧の中央値で比べる）。",
      "",
      "## 理由",
      "",
      "scanAll が自分の時間の 77.8% を使っている",
      "",
      "ベースのコミット 0123456789ab でプロファイラーを動かした結果から、`okloom perf propose` が作った案です。",
      "",
      "## 完了条件",
      "",
      "- 目標の指標 `wallMs`（小さいほど良い）の中央値が 10% 以上良くなり、Mann–Whitney の U 検定で p < 0.05（Okloom がベースと新しいコミットを同じマシンで交互に、新旧それぞれ 5 回測る。暖機の 1 回は数えない）",
      "- 悪化させてはいけない指標 `heapUsedBytes`（小さいほど良い）の中央値の悪化が 20% 以内",
      "- 設定の check と E2E が通り、利用者から見た振る舞いを変えない",
      "",
      "## 参考",
      "",
      "- 改善の方向（案）: Map の索引を持つ",
      "- 触るファイル: `src/notes.ts`",
      "- プロファイルの根拠: `scanAll`、`77.8%`",
      "- 記録: `okloom perf propose` の実行 R1（git の共通ディレクトリの下の okloom/perf/R1/）",
      "",
    ].join("\n"),
  );
  assert.equal(perfIssueTitle(draft), "性能の改善: メモの取得で全件をなめない");
  assert.equal(
    perfIssueTitle({ ...draft, title: "あ".repeat(100) }).length,
    "性能の改善: ".length + 80,
  );
});
