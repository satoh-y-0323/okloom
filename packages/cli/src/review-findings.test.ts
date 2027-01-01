import assert from "node:assert/strict";
import { test } from "node:test";
import { Budget } from "./budget.ts";
import {
  continuedCostUsd,
  enoughLeft,
  FINDINGS_SHOWN,
  findingsCountLine,
  findingsOutput,
  formatFindingsSection,
  parseFindings,
  type ReviewFindingsRecord,
  unavailable,
} from "./review-findings.ts";

const same = (text: string): string => text;
const finding = (change: Record<string, unknown> = {}) => ({
  what: "入力が消える",
  steps: ["開く", "閉じる"],
  code: ["src/a:1"],
  impact: "other",
  origin: "change",
  chosen: "",
  ...change,
});
const answer = (...findings: unknown[]): string => JSON.stringify({ findings, looked: "" });
const asked = (...findings: unknown[]): ReviewFindingsRecord => {
  const parsed = parseFindings(answer(...findings), same);
  assert.ok(parsed);
  return {
    status: "asked",
    kind: null,
    reason: null,
    attempt: 1,
    dir: "findings-1",
    durationMs: 1,
    costUsd: 1,
    ...parsed,
  };
};

test("応答は緩く読み、形が合わない指摘だけを捨てて数え、影響の重い順に並べる", () => {
  const parsed = parseFindings(
    `結果です。\n\`\`\`json\n${answer(
      finding({ what: "選んだ動き", chosen: ["docs/a.md:2"] }),
      finding({ code: "src/a:1", steps: "開く", origin: "不明" }),
      finding({ what: "守り", impact: "guard" }),
      finding({ impact: "大変" }),
      finding({ steps: [] }),
      finding({ what: 3 }),
      "文字列",
    )}\n\`\`\``,
    same,
  );
  assert.deepEqual(
    parsed?.findings.map((f) => [f.what, f.steps, f.code, f.origin, f.chosen]),
    [
      ["守り", ["開く", "閉じる"], ["src/a:1"], "change", null],
      ["入力が消える", ["開く"], ["src/a:1"], null, null],
      ["選んだ動き", ["開く", "閉じる"], ["src/a:1"], "change", "docs/a.md:2"],
    ],
  );
  assert.equal(parsed?.dropped, 4);
  for (const text of ["合格", null, undefined, "{", "[]", '{"findings":"なし"}']) {
    assert.equal(parseFindings(text, same), null, String(text));
  }
});

test("指摘の文は、直してから切り、改行と端末を操作する文字を除いて 1 行にする", () => {
  const [found] =
    parseFindings(
      answer(finding({ what: `# 見出し\n\u001b[2J${"あ".repeat(990)}秘密の値` })),
      (text) => text.replaceAll("秘密の値", "[REDACTED]"),
    )?.findings ?? [];
  assert.ok(found);
  assert.match(found.what, /^# 見出し \[2Jあ+\[R?…（以下省略）$/);
});

test("PR の節は最大の件数までを出して残りの件数を書き、守りの指摘は件数だけにする", () => {
  const record = asked(
    ...Array.from({ length: FINDINGS_SHOWN + 2 }, (_, i) => finding({ what: `指摘${i}` })),
    finding({ what: "守りの中身", impact: "guard" }),
  );
  const section = formatFindingsSection(record);
  assert.match(section, /合否には使っていません[\s\S]*人が読んで決めてください/);
  assert.equal(section.match(/指摘\d/g)?.length, FINDINGS_SHOWN);
  assert.match(section, /ほかに 2 件あります/);
  assert.match(section, /指摘が 1 件あります/);
  assert.doesNotMatch(section, /守りの中身/);
  assert.match(findingsOutput(record, false), /守りの中身/);
  for (const text of [findingsOutput(record, true), findingsCountLine(record)]) {
    assert.match(text, /8 件/);
    assert.doesNotMatch(text, /指摘\d|守りの中身/);
  }
  assert.match(formatFindingsSection(asked()), /指摘はありません/);
});

test("聞けなかったときは理由を書く。件数だけの行には理由も書かない", () => {
  const record = unavailable(1, "timeout", "時間の上限を超えた");
  assert.match(formatFindingsSection(record), /聞けませんでした（時間の上限を超えた）/);
  assert.match(findingsOutput(record, true), /合格のまま進みます/);
  assert.doesNotMatch(findingsCountLine(record), /時間/);
});

test("続きの費用は、合計から最初の分を引く。残りが最初の分より少なければ起動しない", () => {
  assert.equal(continuedCostUsd(3, 2), 1);
  assert.equal(continuedCostUsd(1, 2), 1);
  assert.equal(continuedCostUsd(1, null), 1);
  assert.equal(continuedCostUsd(null, 2), null);
  const left = (spent: number, elapsedMs: number) => {
    const budget = new Budget({ maxCostUsd: 5, maxMinutes: 10 }, 0, () => elapsedMs);
    budget.add(spent);
    return budget.status();
  };
  const first = { costUsd: 2, durationMs: 60_000 };
  assert.equal(enoughLeft(left(3, 0), first), true);
  assert.equal(enoughLeft(left(3.5, 0), first), false);
  assert.equal(enoughLeft(left(0, 9.5 * 60_000), first), false);
  assert.equal(enoughLeft(left(5, 0), { costUsd: null, durationMs: 0 }), false);
});
