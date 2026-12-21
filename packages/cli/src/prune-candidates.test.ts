import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyRemovals,
  candidateProblems,
  enumerateCandidates,
  type InstructionCandidate,
  markdownBlocks,
  removeBlock,
} from "./prune-candidates.ts";

const claudeMd = `# プロジェクト

概要の段落。

## 決まり

- 値は ok にする
- 古い決まり。
  続きの行
- 3 つ目

| 表 | 説明 |
|---|---|
| a | 表の行は単位にしない |

## コード

\`\`\`sh
- コードブロックの中は項目にしない
## 見出しでもない
\`\`\`

1. 番号の項目
   - 深い項目は単位にしない
2. 番号の 2 つ目

### 小見出し

- 小見出しの下の項目
`;

test("## の節と、一番上の階層の箇条書きの項目を見分ける（コードブロック・表・深い項目は単位にしない）", () => {
  const blocks = markdownBlocks(claudeMd);
  assert.deepEqual(
    blocks.filter((b) => b.unit === "section").map((b) => [b.heading, b.start, b.end]),
    [
      ["決まり", 4, 15],
      ["コード", 15, 29],
    ],
  );
  assert.deepEqual(
    blocks.filter((b) => b.unit === "item").map((b) => [b.heading, b.text, b.start, b.end]),
    [
      ["決まり", "値は ok にする", 6, 7],
      ["決まり", "古い決まり。 続きの行", 7, 9],
      ["決まり", "3 つ目", 9, 10],
      ["コード", "番号の項目 - 深い項目は単位にしない", 22, 24],
      ["コード", "番号の 2 つ目", 24, 25],
      ["小見出し", "小見出しの下の項目", 28, 29],
    ],
  );
});

test("frontmatter の中は見ない。同じ文の項目は何番目かで分ける", () => {
  const blocks = markdownBlocks("---\nname: x\n- 項目ではない\n---\n\n- 同じ\n- 同じ\n");
  assert.deepEqual(
    blocks.map((b) => [b.text, b.occurrence, b.start]),
    [
      ["同じ", 0, 5],
      ["同じ", 1, 6],
    ],
  );
});

test("節と項目を外し、空の行が続かないようにまとめる。見つからなければ null", () => {
  const [item, section] = enumerateCandidates({
    files: new Map([["CLAUDE.md", claudeMd]]),
    projectDir: ".",
    harness: false,
  }).filter(
    (c) =>
      (c.unit === "section" && c.heading === "コード") ||
      (c.unit === "item" && c.text === "古い決まり。 続きの行"),
  ) as [InstructionCandidate, InstructionCandidate];
  assert.equal(item.unit, "item");
  assert.equal(section.unit, "section");
  const withoutItem = removeBlock(claudeMd, item);
  assert.ok(withoutItem !== null);
  assert.doesNotMatch(withoutItem, /古い決まり|続きの行/);
  assert.match(withoutItem, /- 値は ok にする\n- 3 つ目\n/);
  const withoutSection = removeBlock(claudeMd, section);
  assert.ok(withoutSection !== null);
  // 下の階層の見出し（###）は節の中
  assert.doesNotMatch(withoutSection, /番号の項目|```|小見出し/);
  assert.match(withoutSection, /\| a \| 表の行は単位にしない \|\n\n$/);
  assert.equal(removeBlock("# 別のファイル\n", section), null);
});

test("候補を並べる：プロジェクトの CLAUDE.md とスキル。ハーネスは Okloom 自身のときだけ。ID は中身で決まる", () => {
  const files = new Map([
    ["CLAUDE.md", "## 決まり\n\n- 値は ok にする\n"],
    ["app/CLAUDE.md", "- アプリの決まり\n"],
    ["app/.claude/skills/verify/SKILL.md", "---\nname: verify\n---\n\n- 確かめる\n"],
    ["app/.claude/skills/verify/web.md", "- 画面\n"],
    ["app/README.md", "- 指示ではない\n"],
    ["plugin/agents/worker.md", "---\nname: worker\n---\n\n- 作業役の項目\n"],
    ["plugin/skills/verify/SKILL.md", "- コアの項目\n"],
  ]);
  const project = enumerateCandidates({ files, projectDir: "app", harness: false });
  assert.deepEqual(
    project.map((c) => [c.origin, c.unit, c.path, c.heading, c.text]),
    [
      ["project", "file", "CLAUDE.md", null, null],
      ["project", "section", "CLAUDE.md", "決まり", null],
      ["project", "item", "CLAUDE.md", "決まり", "値は ok にする"],
      ["project", "file", "app/CLAUDE.md", null, null],
      ["project", "item", "app/CLAUDE.md", null, "アプリの決まり"],
      ["project", "skill", "app/.claude/skills/verify", null, null],
      ["project", "item", "app/.claude/skills/verify/SKILL.md", null, "確かめる"],
      ["project", "file", "app/.claude/skills/verify/web.md", null, null],
      ["project", "item", "app/.claude/skills/verify/web.md", null, "画面"],
    ],
  );
  for (const c of project) assert.match(c.id, /^p-[0-9a-f]{8}$/);
  const withHarness = enumerateCandidates({ files, projectDir: "app", harness: true });
  assert.deepEqual(
    withHarness.filter((c) => c.origin === "harness").map((c) => [c.unit, c.path, c.text]),
    [
      ["file", "plugin/agents/worker.md", null],
      ["item", "plugin/agents/worker.md", "作業役の項目"],
      ["skill", "plugin/skills/verify", null],
      ["item", "plugin/skills/verify/SKILL.md", "コアの項目"],
    ],
  );
  // ほかの行を足しても、ID は変わらない
  const moved = enumerateCandidates({
    files: new Map([
      ...files,
      ["CLAUDE.md", "# 足した見出し\n\n段落\n\n## 決まり\n\n- 値は ok にする\n"],
    ]),
    projectDir: "app",
    harness: false,
  });
  const idOf = (list: InstructionCandidate[]) => list.find((c) => c.text === "値は ok にする")?.id;
  assert.equal(idOf(moved), idOf(project));
});

test("ファイルとスキルを外すと消し、節と項目は同じファイルでまとめて外す", () => {
  const files = new Map([
    ["CLAUDE.md", "## 決まり\n\n- 1 つ目\n- 2 つ目\n"],
    [".claude/skills/old/SKILL.md", "- 古いスキル\n"],
    [".claude/skills/old/run.sh", "echo\n"],
  ]);
  const all = enumerateCandidates({ files, projectDir: ".", harness: false });
  const pick = (f: (c: InstructionCandidate) => boolean) => all.filter(f);
  const { changes, applied } = applyRemovals(files, [
    ...pick((c) => c.unit === "skill"),
    ...pick((c) => c.unit === "item" && c.path === "CLAUDE.md"),
  ]);
  assert.equal(applied.length, 3);
  assert.deepEqual([...changes.entries()].sort(), [
    [".claude/skills/old/SKILL.md", null],
    [".claude/skills/old/run.sh", null],
    ["CLAUDE.md", "## 決まり\n\n"],
  ]);
  // 見つからない候補は外せない
  const missing = applyRemovals(
    new Map([["CLAUDE.md", "なし\n"]]),
    pick((c) => c.unit === "section"),
  );
  assert.deepEqual(missing.applied, []);
  assert.equal(missing.changes.size, 0);
});

test("--remove のファイルの候補の形を確かめる", () => {
  const [c] = enumerateCandidates({
    files: new Map([["CLAUDE.md", "- a\n"]]),
    projectDir: ".",
    harness: false,
  });
  assert.deepEqual(candidateProblems(c, "c[0]"), []);
  assert.deepEqual(candidateProblems({ ...c, path: "../x", unit: "row" }, "c[0]"), [
    "c[0].unit の形が違います",
    "c[0].path の形が違います",
  ]);
});
