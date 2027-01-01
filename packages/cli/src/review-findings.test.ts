import assert from "node:assert/strict";
import { test } from "node:test";
import { Budget } from "./budget.ts";
import { createTextCleaner } from "./outgoing.ts";
import {
  askKeepingPass,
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

test("聞けなかったときの PR の文は、種類ごとに決めた文だけにする。理由は 1 行にして手元に残し、quiet なら端末にも出さない", () => {
  const secret = "守りの中身";
  const record = unavailable(
    1,
    "crashed",
    `異常終了: ${secret}\n\n## 見出し\u001b[2J${"あ".repeat(2000)}`,
  );
  assert.match(record.reason ?? "", /^異常終了: 守りの中身 ## 見出し \[2Jあ+…（以下省略）$/);
  assert.match(formatFindingsSection(record), /聞けませんでした（claude が異常終了しました）/);
  assert.match(findingsOutput(record, false), /守りの中身/);
  assert.match(findingsOutput(record, true), /合格のまま進みます/);
  assert.match(
    formatFindingsSection({ ...record, kind: "constructor" }),
    /聞けませんでした（理由は手元の/,
  );
  // 知らない種類（新しい版の記録）でも、理由も種類も書かない
  const unknown = { ...record, kind: secret };
  for (const text of [
    formatFindingsSection(record),
    formatFindingsSection(unknown),
    findingsOutput(record, true),
    findingsCountLine(record),
  ]) {
    assert.doesNotMatch(text, /守り|見出し/);
  }
});

test("PR の節では、指摘の文の HTML・画像・リンク・強調を文字にし、場所は囲みの壊れないコードにする", () => {
  const section = formatFindingsSection(
    asked(
      finding({
        what: "<details><img src=x> ![a](https://example.invalid/a) **強い** `対にならない @someone",
        steps: [
          "a_b_c | www.example.invalid",
          "fixes #3、o/r#4、GH-5、$x$、https://example.invalid/issues/6",
        ],
        code: ["src/`a`_b_*.ts:1", "<b>"],
        chosen: "docs/a_b.md:2",
      }),
    ),
  );
  const line = (label: string): string =>
    section.split("\n").find((text) => text.includes(label)) ?? "";
  assert.match(
    line("そのほか"),
    /：\\<details\\>\\<img src=x\\> !\\\[a\\\]\(https\\:\/\/example\.invalid\/a\) \\\*\\\*強い\\\*\\\* '対にならない @\S/,
  );
  assert.doesNotMatch(section, /@someone/);
  assert.match(line("起こし方"), /a\\_b\\_c \\\| www\\\.example/);
  // GitHub は \ で逃がした # と $ もリンクと数式にするので、幅のない空白で離す
  assert.match(
    line("起こし方"),
    /#\u200b3、o\/r#\u200b4、GH-\u200b5、\u200b\$\u200bx\u200b\$\u200b、https\\:\/\/example\.invalid\/issues\/\u200b6$/,
  );
  assert.match(line("コードの場所"), /：``src\/`a`_b_\*\.ts:1``、`<b>`$/);
  assert.match(line("選んだ動き"), /：`docs\/a_b\.md:2`$/);

  // 離すための空白が並んで、隠された文字とみなされない（置き場所に書く文を通した後の形で見る）
  const dollars = formatFindingsSection(asked(finding({ what: "PID は $$ と $$$、$HOME/$USER" })));
  const shown = createTextCleaner({ cwd: process.cwd() })(dollars);
  assert.doesNotMatch(shown, /見えない文字/, shown);
  assert.match(shown.replaceAll("\u200b", ""), /PID は \$\$ と \$\$\$、\$HOME\/\$USER/, shown);
});

test("聞く間の例外は、合格のまま「聞けなかった」にして、書き換えを戻す。先に進んではいけない例外は投げ直す", async () => {
  class Unsafe extends Error {}
  const run = async (error: Error, launch: boolean) => {
    let returned = 0;
    const result = await askKeepingPass({
      attempt: 2,
      ask: async (launching) => {
        if (launch) launching("findings-2");
        throw error;
      },
      // 聞く前は違いがなく、例外の後に書き換えが見つかる
      returnToJudged: async () => (++returned === 2 && launch ? ["src/a.txt"] : []),
      isSafetyError: (e) => e instanceof Unsafe,
      clean: (text) => text.replaceAll("秘密", "***"),
    });
    return { ...result, returned };
  };
  const before = await run(new Error("秘密を\n書けない"), false);
  assert.deepEqual(
    [before.record.kind, before.record.reason, before.record.dir, before.restored],
    ["exception", "***を 書けない", null, null],
  );
  // claude を動かした後：置き場所を残し、費用は分からないまま。戻した書き換えは人に回す側に入れる
  const after = await run(new Error("書けない"), true);
  assert.deepEqual([after.record.dir, after.record.costUsd], ["findings-2", null]);
  assert.deepEqual(after.restored, { overlapping: [], differed: ["src/a.txt"], others: [] });
  assert.equal(after.returned, 2);
  const unsafe = new Unsafe("設定が変わった");
  await assert.rejects(run(unsafe, true), (error) => error === unsafe);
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
