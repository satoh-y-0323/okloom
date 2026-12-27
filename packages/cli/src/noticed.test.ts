import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  appendNoticedMarks,
  formatNoticedSection,
  formatNoticedTable,
  modelsOf,
  NOTICED_FILE,
  NOTICED_GUIDE_VERSION,
  NOTICED_MARKS_FILE,
  NOTICED_MAX,
  NOTICED_SCHEMA,
  type NoticedSummary,
  noticedField,
  noticedStep,
  noticedWithoutRecord,
  parseNoticed,
  readNoticedMarks,
  readRunNoticed,
  recordNoticed,
  tallyNoticed,
  withoutNoticed,
  withoutNoticedOutput,
} from "./noticed.ts";
import { noticedCommand, oneLine } from "./noticed-command.ts";

const workDir = mkdtempSync(join(tmpdir(), "okloom-noticed-"));
after(() => rmSync(workDir, { recursive: true, force: true }));
let dirs = 0;
function newDir(): string {
  dirs += 1;
  const dir = join(workDir, String(dirs));
  mkdirSync(dir);
  return dir;
}

const item = {
  kind: "vulnerability",
  file: "src/a.ts",
  line: 3,
  when: "空の名前を渡す",
  happens: "すべての行が返る",
  checked: "read",
};
const NOW = new Date("2026-12-27T00:00:00.000Z");

test("評価役に渡す観点の文を変えたら、観点の版を上げる", () => {
  // 版ごとの文（プロンプト・JSON Schema・評価役の定義の noticed の行）の SHA-256。文を変えたら NOTICED_GUIDE_VERSION を上げ、新しい版の行を足す（前の版の行は残す）
  const hashes: Readonly<Record<number, string>> = {
    1: "dbf0a89f181d32a05870a8cbb71eb94138e2f10c27f55e45388dcb60a68504a6",
    2: "260ffae536aa80dfca2ad475718754af939acd3d67be7ec680e7af14c856a441",
  };
  // 評価役の定義は、同じ話の行だけを見る
  const agent = readFileSync(
    new URL("../../../plugin/agents/evaluator.md", import.meta.url),
    "utf8",
  );
  const lines = agent.split(/\r?\n/).filter((line) => line.includes("noticed"));
  assert.equal(lines.length, 1);
  const text = [noticedStep(5), noticedField(5), JSON.stringify(NOTICED_SCHEMA), ...lines].join(
    "\n",
  );
  assert.equal(
    createHash("sha256").update(text).digest("hex"),
    hashes[NOTICED_GUIDE_VERSION],
    "文が変わっています",
  );
});

test("応答の noticed を読む：欄がない・配列でない・0 件を分け、崩れた要素は理由を残して飛ばす", () => {
  const read = (noticed: unknown) => parseNoticed({ noticed }, workDir);
  for (const value of [undefined, null, "x", [], {}, { criteria: [] }]) {
    assert.equal(parseNoticed(value, workDir).status, "missing", JSON.stringify(value));
  }
  for (const value of [null, 7, "abc", { 0: item }, '{"a":1}']) {
    assert.equal(read(value).status, "malformed", JSON.stringify(value));
  }
  assert.deepEqual(read([]), {
    status: "recorded",
    items: [],
    skipped: 0,
    reasons: [],
    omitted: 0,
  });
  // 配列を JSON の文字列にして返しても読む
  assert.deepEqual(read(JSON.stringify([item])), read([item]));
  const mixed = read([
    7,
    { ...item, kind: "好み" },
    { ...item, file: " " },
    { ...item, when: undefined },
    { ...item, happens: 3 },
    { ...item, checked: "たぶん" },
    { ...item, line: "12", extra: true },
  ]);
  assert.deepEqual(mixed.items, [{ number: 1, ...item, line: null }]);
  assert.equal(mixed.skipped, 6);
  assert.deepEqual(mixed.reasons, [
    "1 件目: オブジェクトではない",
    "2 件目: kind が決めた値でない",
    "3 件目: file がない",
    "4 件目: when（起こる条件）がない",
    "5 件目: happens（起こること）がない",
    "6 件目: checked が決めた値でない",
  ]);
  const many = read([...Array(NOTICED_MAX + 3).fill(item), ...Array(40).fill(null)]);
  assert.equal(many.items.length, NOTICED_MAX);
  // 上限まで残した後のものは、読まずに数だけ数える
  assert.equal(many.omitted, 43);
  assert.equal(many.skipped, 0);
  const unread = Object.defineProperty({}, "kind", { get: () => assert.fail("読んだ") });
  assert.equal(read([...Array(NOTICED_MAX).fill(item), unread]).omitted, 1);
  const broken = read(Array(40).fill(null));
  assert.equal(broken.skipped, 40);
  assert.equal(broken.reasons.length, 10);
});

test("中身は秘密を伏せてから切り、worktree より前のパスを残さない", () => {
  const secret = `AKIA${"A2B3".repeat(4)}`;
  // 500 文字の切れ目にかかる秘密も、伏せてから切る
  const parsed = parseNoticed(
    {
      noticed: [
        {
          ...item,
          file: join(workDir, "src", "a.ts"),
          when: `${"あ".repeat(490)} ${secret} の後`,
          happens: `鍵 ${secret} が出る`,
        },
      ],
    },
    workDir,
  );
  const [first] = parsed.items;
  assert.equal(first?.file, "src/a.ts");
  assert.doesNotMatch(JSON.stringify(parsed), /AKIA/);
  assert.match(first?.when ?? "", /…（以下省略）$/);
  assert.ok((first?.when.length ?? 0) < 520);
});

test("判定に渡す応答と起動の記録から、中身を除く", () => {
  const verdict = { criteria: [], noticed: [item], summary: "まとめ" };
  assert.deepEqual(withoutNoticed(verdict), { criteria: [], summary: "まとめ" });
  assert.equal(withoutNoticed("x"), "x");
  assert.equal(withoutNoticed(undefined), undefined);
  const keys = ["criteria", "summary"];
  const meta = {
    type: "result",
    subtype: "success",
    total_cost_usd: 1,
    session_id: "0f8fad5b-d9cb-469f-a165-70867728950e",
    modelUsage: { "claude-x-1[1m]": { inputTokens: 3 } },
  };
  // 除いた残りが判定の欄だけなら、判定は残す。応答の文は、形を問わず残さない
  const kept = withoutNoticedOutput(
    { ...meta, result: JSON.stringify(verdict), errors: ["空の名前"], structured_output: verdict },
    keys,
  ) as Record<string, unknown>;
  assert.deepEqual(kept.structured_output, { criteria: [], summary: "まとめ" });
  assert.deepEqual({ ...kept, ...meta }, kept);
  assert.doesNotMatch(JSON.stringify(kept), /すべての行が返る|空の名前/);
  const shapes: unknown[] = [
    { verdict },
    [verdict],
    JSON.stringify(verdict),
    { Noticed: [item] },
    { criteria: [{ noticed: [item] }], summary: "" },
    { criteria: [], summary: JSON.stringify(verdict) },
  ];
  for (const shape of shapes) {
    const text = JSON.stringify(
      withoutNoticedOutput({ ...meta, structured_output: shape, extra: item }, keys),
    );
    assert.doesNotMatch(text, /すべての行が返る|空の名前/, JSON.stringify(shape));
    assert.match(text, /total_cost_usd/);
  }
  assert.deepEqual(withoutNoticedOutput({ type: "result" }, keys), { type: "result" });
  assert.equal(withoutNoticedOutput(null, keys), null);
  assert.deepEqual(modelsOf({ modelUsage: { b: {}, a: {} } }), ["a", "b"]);
  assert.deepEqual(modelsOf(null), []);
});

function record(runDir: string, attempt: number, response: unknown): NoticedSummary {
  const dir = `evaluator-${attempt}`;
  mkdirSync(join(runDir, dir), { recursive: true });
  return recordNoticed({
    structuredOutput: response,
    raw: { modelUsage: { "model-a": {} } },
    okloomVersion: "9.9.9",
    worktree: workDir,
    outDir: join(runDir, dir),
    dir,
    now: NOW,
  });
}
const runOf = (...summaries: (NoticedSummary | undefined | null)[]) => ({
  attempts: summaries.map((noticed, i) => ({
    attempt: i + 1,
    // 最後の試行だけ合格
    evaluator:
      noticed === null
        ? null
        : {
            status: i === summaries.length - 1 ? "pass" : "fail",
            ...(noticed === undefined ? {} : { noticed }),
          },
  })),
});

test("記録には版とモデルを残し、返す要約は件数だけ。書けなければ理由を示して続ける", () => {
  const runDir = newDir();
  const summary = record(runDir, 1, { noticed: [item, { ...item, kind: "uncovered_bug" }, 1] });
  assert.deepEqual(summary, {
    file: `evaluator-1/${NOTICED_FILE}`,
    status: "recorded",
    counts: { vulnerability: 1, uncovered_bug: 1 },
    skipped: 1,
    omitted: 0,
  });
  const file = JSON.parse(readFileSync(join(runDir, "evaluator-1", NOTICED_FILE), "utf8"));
  assert.equal(file.version, 1);
  assert.equal(file.guideVersion, NOTICED_GUIDE_VERSION);
  assert.equal(file.okloomVersion, "9.9.9");
  assert.deepEqual(file.models, ["model-a"]);
  assert.equal(file.items.length, 2);
  // 記録の場所がディレクトリでふさがっている
  const blocked = newDir();
  mkdirSync(join(blocked, "evaluator-1", NOTICED_FILE, "x"), { recursive: true });
  const failed = record(blocked, 1, { noticed: [item] });
  assert.equal(failed.status, "not_saved");
  assert.equal(readRunNoticed(runOf(failed), blocked).state, "unreadable");
});

test("指標：記録あり・記録なし・読めない・評価役なしを分け、観点の版と観点ごとに当たった割合を出す", () => {
  const recorded = newDir();
  const run = runOf(
    record(recorded, 1, { noticed: [item, item, { ...item, kind: "uncovered_bug" }] }),
    record(recorded, 2, { noticed: [item] }),
  );
  appendNoticedMarks(recorded, [{ id: "1-1", mark: "miss" }], NOW);
  appendNoticedMarks(
    recorded,
    [
      { id: "1-1", mark: "hit" },
      { id: "1-2", mark: "miss" },
      { id: "2-1", mark: "hit" },
    ],
    NOW,
  );
  appendNoticedMarks(recorded, [{ id: "2-1", mark: "clear" }], NOW);
  const empty = newDir();
  const missing = newDir();
  const future = newDir();
  const futureSummary = record(future, 1, { noticed: [item] });
  writeFileSync(join(future, "evaluator-1", NOTICED_FILE), '{"version":99}');
  const runs = [
    readRunNoticed(run, recorded),
    readRunNoticed(runOf(record(empty, 1, { noticed: [] })), empty),
    readRunNoticed(runOf(record(missing, 1, {})), missing),
    readRunNoticed(runOf(undefined), newDir()),
    readRunNoticed(runOf(futureSummary), future),
    noticedWithoutRecord(runOf(null)),
  ];
  assert.deepEqual(
    runs.map((r) => r.state),
    ["recorded", "recorded", "none", "none", "unreadable", "not_evaluated"],
  );
  const metrics = tallyNoticed(runs);
  assert.deepEqual(metrics.runs, {
    recorded: 2,
    none: 2,
    unreadable: 1,
    notEvaluated: 1,
    partlyUnreadable: 0,
    marksUnreadable: 0,
  });
  // 1 回目（不合格）と 2 回目（合格）の試行を分けて数える
  assert.deepEqual(
    metrics.groups.map((g) => [
      g.guideVersion,
      g.passed,
      g.kind,
      g.items,
      g.hit,
      g.miss,
      g.unmarked,
      g.hitRate,
    ]),
    [
      [NOTICED_GUIDE_VERSION, true, "vulnerability", 1, 0, 0, 1, null],
      [NOTICED_GUIDE_VERSION, true, "uncovered_bug", 0, 0, 0, 0, null],
      [NOTICED_GUIDE_VERSION, false, "vulnerability", 2, 1, 1, 0, 0.5],
      [NOTICED_GUIDE_VERSION, false, "uncovered_bug", 1, 0, 0, 1, null],
    ],
  );
  const table = formatNoticedTable(metrics).join("\n");
  assert.match(table, /記録のある実行 2、記録なし 2/);
  assert.match(table, /\| 2 \| 不合格 \| 脆弱性 \| 2 \| 1 \| 1 \| 0 \| 50\.0%（1\/2） \|/);
  assert.match(table, /\| 2 \| 合格 \| 脆弱性 \| 1 \| 0 \| 0 \| 1 \| - \|/);
  assert.deepEqual(formatNoticedTable(tallyNoticed([noticedWithoutRecord(runOf(null))])), []);
});

test("印：途中で切れた行があっても後の印を読み、読めない行を数える", () => {
  const runDir = newDir();
  writeFileSync(join(runDir, NOTICED_MARKS_FILE), '{"version":1,"id":"1-');
  appendNoticedMarks(runDir, [{ id: "1-1", mark: "hit" }], NOW);
  const { marks, unreadable } = readNoticedMarks(runDir);
  assert.deepEqual([...marks], [["1-1", "hit"]]);
  assert.equal(unreadable, 1);
});

test("公開する節は、件数と読み方だけ。記録がなければ 0 件と書かない", () => {
  const base: NoticedSummary = {
    file: "evaluator-1/noticed.json",
    status: "recorded",
    counts: { vulnerability: 2, uncovered_bug: 0 },
    skipped: 0,
    omitted: 0,
  };
  const text = formatNoticedSection(base, "run-1");
  assert.match(text, /脆弱性 2 件、完了条件にないバグ 0 件/);
  assert.match(text, /`okloom noticed run-1`/);
  const missing = formatNoticedSection(
    { ...base, status: "missing", counts: { vulnerability: 0, uncovered_bug: 0 } },
    "run-1",
  );
  assert.match(text, /最後の評価の件数/);
  assert.doesNotMatch(text, /ほかに/);
  assert.match(
    formatNoticedSection({ ...base, skipped: 1, omitted: 4 }, "run-1"),
    /ほかに、形が崩れていて飛ばしたもの 1 件、上限を超えて残さなかったもの 4 件。/,
  );
  // 最後の評価に記録がなくても、前の試行にあれば読み方を案内する
  assert.match(
    formatNoticedSection(undefined, "run-1", true),
    /前の試行の評価には記録があります。.*`okloom noticed run-1`/,
  );
  assert.doesNotMatch(missing, /前の試行/);
  assert.doesNotMatch(missing, /0 件/);
  assert.match(missing, /記録がない/);
  assert.equal(formatNoticedSection(undefined, "run-1"), "");
});

test("okloom noticed は、文の中の制御文字・改行・向きを変える文字を端末に出さず、引数の誤りで失敗する", () => {
  assert.equal(oneLine("a\u001b[31mb\nc\u202ed\u200be\u2028f\u{e0041}g"), "a [31mb c d e f g");
  const repo = newDir();
  assert.equal(spawnSync("git", ["init", "--quiet"], { cwd: repo }).status, 0);
  const command = (...args: string[]) => {
    let stdout = "";
    let stderr = "";
    const code = noticedCommand(
      args,
      {
        stdout: (text) => {
          stdout += text;
        },
        stderr: (text) => {
          stderr += text;
        },
      },
      repo,
      NOW,
    );
    return { code, stdout, stderr };
  };
  assert.match(command("--help").stdout, /使い方: okloom noticed/);
  assert.match(command().stdout, /印を付けていないものはありません/);
  for (const [args, reason] of [
    [["--hit", "1-1"], /実行 ID を渡して/],
    [["a", "b"], /1 つだけ/],
    [["--what"], /what/],
    [["no-such-run"], /記録がありません/],
    [["../runs"], /記録がありません/],
  ] as const) {
    const result = command(...args);
    assert.equal(result.code, 1, args.join(" "));
    assert.match(result.stderr, reason);
  }
  assert.equal(existsSync(join(repo, NOTICED_MARKS_FILE)), false);
  // 作業役と評価役の中では動かない
  for (const name of ["OKLOOM_RUN_ID", "OKLOOM_EVALUATOR_RUN_ID"]) {
    let stderr = "";
    const output = {
      stdout: () => assert.fail("出した"),
      stderr: (text: string) => (stderr += text),
    };
    assert.equal(noticedCommand([], output, repo, NOW, { [name]: "r-1" }), 1);
    assert.match(stderr, /作業役と評価役の中では読めません/);
  }
});

test("指標：一部の試行だけ読めない実行は、記録のある実行に数えて別の数でも示し、印の壊れで記録を読めないことにしない", () => {
  const partly = newDir();
  const run = runOf(record(partly, 1, { noticed: [item] }), record(partly, 2, { noticed: [item] }));
  writeFileSync(join(partly, "evaluator-2", NOTICED_FILE), "{");
  const marked = newDir();
  const markedRun = runOf(record(marked, 1, { noticed: [item] }));
  writeFileSync(join(marked, NOTICED_MARKS_FILE), "壊れた行\n");
  appendNoticedMarks(marked, [{ id: "1-1", mark: "hit" }], NOW);
  const metrics = tallyNoticed([readRunNoticed(run, partly), readRunNoticed(markedRun, marked)]);
  assert.deepEqual(metrics.runs, {
    recorded: 2,
    none: 0,
    unreadable: 0,
    notEvaluated: 0,
    partlyUnreadable: 1,
    marksUnreadable: 1,
  });
  assert.deepEqual(
    metrics.groups.slice(0, 3).map((g) => [g.passed, g.kind, g.items, g.hit]),
    [
      [true, "vulnerability", 1, 1],
      [true, "uncovered_bug", 0, 0],
      [false, "vulnerability", 1, 0],
    ],
  );
  const table = formatNoticedTable(metrics).join("\n");
  assert.match(table, /この版では読めない 0/);
  assert.match(table, /記録のある実行のうち 1 は、読めない試行/);
  assert.match(table, /読めない行がある実行 1/);
});
