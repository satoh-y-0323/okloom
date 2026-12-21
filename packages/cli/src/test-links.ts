/**
 * テストの品質の硬いルールの段（test-quality.ts）の観点の 1 つ：何も確かめていないテストを示す（docs/decisions.md
 * 「#347 の 4 つ目」）。
 *
 * テストが何を確かめるか（完了条件・リポジトリの決まり・直したバグのどれに紐づくか）は意味の判断なので、決定論では決めない。
 * ここでは作業役が足した・変えたテスト（本文が作業役の足した行に重なるもの）を決定論で一覧にするだけで、紐づけは評価役が
 * テストごとに判定する（evaluator.ts の testLinks）。テストの切り出しは同じ形のテストと同じ（parameterize.ts の shapeTests）で、
 * 言語ごとの知識はスタックパックの testDeclarations（shape）にある。パックにない言語のテストのファイルは断らず、「未確認」として
 * 記録する。
 */
import { type ParameterizeInput, shapeTests, touchesAdded } from "./parameterize.ts";
import { type StackPack, testDeclarationFor } from "./stack-pack.ts";

export const TEST_LINK_STATUSES = ["listed", "no_files", "disabled", "failed"] as const;
export type TestLinkStatus = (typeof TEST_LINK_STATUSES)[number];

/** 評価役に判定させるテストの数の上限。超えた分は判定させず、「未確認」に数える */
export const MAX_LINK_TESTS = 100;

/** 評価役に判定させるテスト 1 つ */
export type LinkTest = {
  /** `<リポジトリの中のパス>:<宣言の行>`。評価役の判定の test に書かせる */
  readonly id: string;
  readonly file: string;
  /** 宣言の行（1 から） */
  readonly line: number;
  /** 宣言の行（前後の空白を除き、長ければ切り詰める） */
  readonly name: string;
};

export type TestLinksResult = {
  readonly status: TestLinkStatus;
  readonly reason: string | null;
  /** 評価役に判定させるテスト（上限まで） */
  readonly tests: readonly LinkTest[];
  /** 上限を超えて判定させなかったテストの数 */
  readonly omitted: number;
  /** 見分け方（宣言と字句）がスタックパックになく、テストを切り出していない作業役のテストのファイル */
  readonly unverified: readonly string[];
};

export function emptyTestLinks(status: TestLinkStatus, reason: string | null): TestLinksResult {
  return { status, reason, tests: [], omitted: 0, unverified: [] };
}

/** 作業役が足した・変えたテストのファイルから、作業役が足した・変えたテストを一覧にする */
export function listWorkerTests(
  files: readonly ParameterizeInput[],
  packs: readonly StackPack[],
  max: number = MAX_LINK_TESTS,
): TestLinksResult {
  if (files.length === 0) return emptyTestLinks("no_files", null);
  const all: LinkTest[] = [];
  const unverified: string[] = [];
  for (const { path, text, added } of files) {
    const found = testDeclarationFor(path, packs);
    const shape = found?.declaration.shape ?? null;
    if (found === null || shape === null) {
      unverified.push(path);
      continue;
    }
    for (const t of shapeTests(text, found.declaration.pattern, shape, { oneLine: true })) {
      if (!touchesAdded(t, added)) continue;
      all.push({ id: `${path}:${t.line}`, file: path, line: t.line, name: t.name });
    }
  }
  return {
    status: "listed",
    reason: null,
    tests: all.slice(0, max),
    omitted: Math.max(0, all.length - max),
    unverified,
  };
}

/** 1 行の要約 */
export function summarizeTestLinks(result: TestLinksResult): string {
  switch (result.status) {
    case "disabled":
      return "テストの紐づけ：止めています";
    case "no_files":
      return "テストの紐づけ：作業役のテストの変更なし";
    case "failed":
      return `テストの紐づけ：確かめられませんでした（${result.reason ?? result.status}）`;
    default: {
      const notes = [
        ...(result.omitted === 0 ? [] : [`上限を超えて判定させないテスト ${result.omitted} 個`]),
        ...(result.unverified.length === 0
          ? []
          : [`見分け方のないファイル ${result.unverified.length} 個`]),
      ];
      return `テストの紐づけ：評価役が判定する作業役のテスト ${result.tests.length} 個${notes.length === 0 ? "" : `（${notes.join("・")}）`}`;
    }
  }
}

/** PR の本文と評価役に渡すテストの品質の節の行。テストの一覧は評価役のプロンプトに別に渡す */
export function formatTestLinksLines(result: TestLinksResult): string[] {
  const lines = [`- ${summarizeTestLinks(result)}`];
  if (result.status !== "listed") return lines;
  if (result.omitted > 0) {
    lines.push(
      `- 上限（${MAX_LINK_TESTS} 個）を超えて評価役に判定させていないテストが ${result.omitted} 個あります`,
    );
  }
  if (result.unverified.length > 0) {
    lines.push(
      `- テストの見分け方（宣言と字句）がスタックパックになく、紐づけを確かめていないテストのファイル：${result.unverified.join("、")}`,
    );
  }
  return lines;
}
