/**
 * テストの品質の硬いルールの段（test-quality.ts）の観点の 1 つ：同じ形のテスト（定数だけが違う）を、パラメータ化してまとめる
 * 候補として示す（docs/decisions.md「#347 の 3 つ目」）。
 *
 * 仕組みは言語に依らない。言語ごとの知識（テストの宣言の見分け方・本文の終わりの見つけ方・コメントと定数の書き方・まとめ方）は
 * スタックパックの testDeclarations（shape）に出典付きで置き、拡張子で選ぶ。パックにない言語のテストのファイルは断らず、
 * 「未確認」として記録する。
 *
 * 本文の切り出しは字下げによる近似なので、結果は候補として示すだけで、作業役には差し戻さない。数えるのは、
 * 作業役が足した・変えたテスト（本文が足した行に重なるもの）を 1 つ以上含むまとまりだけ。
 */
import { type StackPack, type TestShape, testDeclarationFor } from "./stack-pack.ts";

export const PARAMETERIZE_STATUSES = ["measured", "no_files", "disabled", "failed"] as const;
export type ParameterizeStatus = (typeof PARAMETERIZE_STATUSES)[number];

/** 切り出した 1 つのテスト */
export type ShapedTest = {
  /** 宣言の行（1 から） */
  readonly line: number;
  /** 本文の最後の行（1 から） */
  readonly endLine: number;
  /** 宣言の行（前後の空白を除き、長ければ切り詰める） */
  readonly name: string;
  /** コメントを消し、定数を印に置き換え、空白をつぶした本文（宣言の当たった部分の後ろから） */
  readonly shape: string;
  /** 宣言の行の後ろの本文の定数（ケースの違い） */
  readonly literals: readonly string[];
};

export type SameShapeTest = {
  readonly line: number;
  readonly name: string;
  readonly literals: readonly string[];
  /** 作業役が足した・変えたテストか */
  readonly worker: boolean;
};

/** 同じ形のテストのまとまり 1 つ */
export type SameShapeGroup = {
  readonly file: string;
  readonly tests: readonly SameShapeTest[];
  /** パックのまとめ方の説明 */
  readonly parameterize: string;
};

/** 定数まで同じ（宣言の行の名前だけが違う）テストのまとまり 1 つ */
export type DuplicateGroup = {
  readonly file: string;
  readonly tests: readonly {
    readonly line: number;
    readonly name: string;
    readonly worker: boolean;
  }[];
};

export type ParameterizeFile = {
  readonly path: string;
  /** 使ったパックの見分け方（`<パック>/<id>`）。なければ null */
  readonly declaration: string | null;
  /** 切り出したテストの数。確かめられなければ null */
  readonly tests: number | null;
};

export type ParameterizeResult = {
  readonly status: ParameterizeStatus;
  readonly reason: string | null;
  /** まとまりにする数の下限（設定の testQuality.minSameShapeTests） */
  readonly minSameShapeTests: number;
  readonly files: readonly ParameterizeFile[];
  readonly groups: readonly SameShapeGroup[];
  readonly duplicates: readonly DuplicateGroup[];
  /** 見分け方がパックになく、確かめていない作業役のテストのファイル */
  readonly unverified: readonly string[];
};

export function emptyParameterize(
  status: ParameterizeStatus,
  reason: string | null,
  minSameShapeTests: number,
): ParameterizeResult {
  return {
    status,
    reason,
    minSameShapeTests,
    files: [],
    groups: [],
    duplicates: [],
    unverified: [],
  };
}

const PLACEHOLDER = "\u0001";
const NAME_LIMIT = 80;

function indentOf(line: string): number {
  return (/^[ \t]*/.exec(line) as RegExpExecArray)[0].length;
}

type Token = {
  readonly kind: "comment" | "literal";
  readonly start: number;
  readonly text: string;
};

/**
 * コメントと定数を左から順に見つける。同じ位置で当たれば長いほう、同じ長さならパックに書いた順（コメントが先）。
 * 文字列の中のコメントの印や、コメントの中の引用符を取り違えない
 */
export function lexTokens(text: string, shape: TestShape): Token[] {
  const patterns = [
    ...shape.comments.map((p) => ({ kind: "comment" as const, re: new RegExp(p, "g") })),
    ...shape.literals.map((p) => ({ kind: "literal" as const, re: new RegExp(p, "g") })),
  ];
  const next: (RegExpExecArray | null | undefined)[] = patterns.map(() => undefined);
  const tokens: Token[] = [];
  let pos = 0;
  while (pos < text.length) {
    let best: { index: number; kind: Token["kind"]; match: RegExpExecArray } | null = null;
    for (const [k, { kind, re }] of patterns.entries()) {
      let m = next[k];
      if (m === undefined || (m !== null && m.index < pos)) {
        re.lastIndex = pos;
        m = re.exec(text);
        // 空に当たる位置は飛ばす（パックの検証は空の文字列だけを確かめる）
        while (m !== null && m[0] === "") {
          re.lastIndex = m.index + 1;
          m = re.exec(text);
        }
        next[k] = m;
      }
      if (m === null) continue;
      if (
        best === null ||
        m.index < best.index ||
        (m.index === best.index && m[0].length > best.match[0].length)
      ) {
        best = { index: m.index, kind, match: m };
      }
    }
    if (best === null) break;
    tokens.push({ kind: best.kind, start: best.index, text: best.match[0] });
    pos = best.index + best.match[0].length;
  }
  return tokens;
}

/**
 * テストを切り出す。宣言はパックの pattern で見つけ、本文は宣言の行から、宣言より深く字下げした行（空の行は飛ばす）が
 * 続くあいだとする。続かなくなった最初の行は、block が closing-line で深い行が 1 行以上あれば閉じの行として含める。
 * 深い行がない（1 行で書いた）テストは、oneLine が true のときだけ宣言の行だけを本文として返す（同じ形の比べ方には使わない）
 */
export function shapeTests(
  text: string,
  pattern: string,
  shape: TestShape,
  options: { readonly oneLine?: boolean } = {},
): ShapedTest[] {
  const normalized = text.replaceAll("\r\n", "\n");
  const lines = normalized.split("\n");
  const lineStarts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    lineStarts.push(offset);
    offset += line.length + 1;
  }
  const lineAt = (index: number): number => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((lineStarts[mid] as number) <= index) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  const tokens = lexTokens(normalized, shape);
  const inToken = (index: number): boolean =>
    tokens.some((t) => index >= t.start && index < t.start + t.text.length);

  const declarations: { line: number; end: number }[] = [];
  for (const m of normalized.matchAll(new RegExp(pattern, "gm"))) {
    // コメントや文字列の中の宣言らしい文字は数えない
    if (inToken(m.index)) continue;
    const line = lineAt(m.index);
    if (declarations.some((d) => d.line === line)) continue;
    declarations.push({ line, end: m.index + m[0].length });
  }

  const declarationLines = new Set(declarations.map((d) => d.line));
  const tests: ShapedTest[] = [];
  for (const { line, end: declEnd } of declarations) {
    const declLine = lines[line] as string;
    const declIndent = indentOf(declLine);
    let lastDeep = line;
    let j = line + 1;
    for (; j < lines.length; j++) {
      const current = lines[j] as string;
      if (current.trim() === "") continue;
      if (indentOf(current) > declIndent) lastDeep = j;
      else break;
    }
    if (lastDeep === line && options.oneLine !== true) continue;
    // 閉じの行が次のテストの宣言なら、閉じの行のない形（字下げした続きの行だけ）として含めない
    const closing =
      lastDeep !== line &&
      shape.block === "closing-line" &&
      j < lines.length &&
      !declarationLines.has(j);
    const endLine = closing ? j : lastDeep;
    const bodyEnd = (lineStarts[endLine] as number) + (lines[endLine] as string).length;
    const declLineEnd = (lineStarts[line] as number) + declLine.length;
    let shapeText = "";
    const literals: string[] = [];
    let pos = declEnd;
    for (const token of tokens) {
      if (token.start + token.text.length <= declEnd) continue;
      if (token.start >= bodyEnd) break;
      // 宣言の当たった部分にかかる字句は飛ばす
      if (token.start < declEnd) {
        pos = Math.max(pos, token.start + token.text.length);
        continue;
      }
      shapeText += normalized.slice(pos, token.start);
      if (token.kind === "literal") {
        shapeText += PLACEHOLDER;
        if (token.start >= declLineEnd) literals.push(token.text);
      } else shapeText += " ";
      pos = token.start + token.text.length;
    }
    if (pos < bodyEnd) shapeText += normalized.slice(pos, bodyEnd);
    const name = declLine.trim();
    tests.push({
      line: line + 1,
      endLine: endLine + 1,
      name: name.length > NAME_LIMIT ? `${name.slice(0, NAME_LIMIT - 1)}…` : name,
      shape: shapeText.replace(/\s+/g, " ").trim(),
      literals,
    });
  }
  return tests;
}

/**
 * 1 つのファイルのテストから、同じ形のまとまり（min 個以上で、定数の違うケースが 2 つ以上）と、定数まで同じまとまり
 * （2 個以上）を見つける。作業役のテスト（本文が added の行に重なる）を含むまとまりだけを返す
 */
export function sameShapeGroups(
  file: string,
  tests: readonly ShapedTest[],
  added: ReadonlySet<number>,
  min: number,
  parameterize: string,
): { groups: SameShapeGroup[]; duplicates: DuplicateGroup[] } {
  const isWorker = (t: ShapedTest): boolean => touchesAdded(t, added);
  const byShape = new Map<string, ShapedTest[]>();
  for (const t of tests) {
    const list = byShape.get(t.shape) ?? [];
    list.push(t);
    byShape.set(t.shape, list);
  }
  const groups: SameShapeGroup[] = [];
  const duplicates: DuplicateGroup[] = [];
  for (const members of byShape.values()) {
    if (members.length < 2) continue;
    const byLiterals = new Map<string, ShapedTest[]>();
    for (const t of members) {
      const key = JSON.stringify(t.literals);
      const list = byLiterals.get(key) ?? [];
      list.push(t);
      byLiterals.set(key, list);
    }
    for (const same of byLiterals.values()) {
      if (same.length >= 2 && same.some(isWorker)) {
        duplicates.push({
          file,
          tests: same.map((t) => ({ line: t.line, name: t.name, worker: isWorker(t) })),
        });
      }
    }
    if (members.length >= min && byLiterals.size >= 2 && members.some(isWorker)) {
      groups.push({
        file,
        tests: members.map((t) => ({
          line: t.line,
          name: t.name,
          literals: t.literals,
          worker: isWorker(t),
        })),
        parameterize,
      });
    }
  }
  return { groups, duplicates };
}

/** テストの本文（宣言の行から本文の最後の行まで）が、作業役の足した行に重なるか */
export function touchesAdded(
  t: Pick<ShapedTest, "line" | "endLine">,
  added: ReadonlySet<number>,
): boolean {
  for (let line = t.line; line <= t.endLine; line++) if (added.has(line)) return true;
  return false;
}

export type ParameterizeInput = {
  /** リポジトリの中のパス */
  readonly path: string;
  /** HEAD の中身 */
  readonly text: string;
  /** 作業役が足した行（1 から） */
  readonly added: ReadonlySet<number>;
};

/** 作業役が足した・変えたテストのファイルごとに、同じ形のテストを見つける */
export function findSameShapeTests(
  files: readonly ParameterizeInput[],
  packs: readonly StackPack[],
  min: number,
): ParameterizeResult {
  if (files.length === 0) return emptyParameterize("no_files", null, min);
  const resultFiles: ParameterizeFile[] = [];
  const groups: SameShapeGroup[] = [];
  const duplicates: DuplicateGroup[] = [];
  const unverified: string[] = [];
  for (const { path, text, added } of files) {
    const found = testDeclarationFor(path, packs);
    const shape = found?.declaration.shape ?? null;
    if (found === null || shape === null) {
      resultFiles.push({
        path,
        declaration: found === null ? null : `${found.packId}/${found.declaration.id}`,
        tests: null,
      });
      unverified.push(path);
      continue;
    }
    const tests = shapeTests(text, found.declaration.pattern, shape);
    resultFiles.push({
      path,
      declaration: `${found.packId}/${found.declaration.id}`,
      tests: tests.length,
    });
    const matched = sameShapeGroups(path, tests, added, min, shape.parameterize);
    groups.push(...matched.groups);
    duplicates.push(...matched.duplicates);
  }
  return {
    status: "measured",
    reason: null,
    minSameShapeTests: min,
    files: resultFiles,
    groups,
    duplicates,
    unverified,
  };
}

/** 1 行の要約 */
export function summarizeParameterize(result: ParameterizeResult): string {
  switch (result.status) {
    case "disabled":
      return "パラメータ化：止めています";
    case "no_files":
      return "パラメータ化：作業役のテストの変更なし";
    case "failed":
      return `パラメータ化：確かめられませんでした（${result.reason ?? result.status}）`;
    default: {
      const unverified =
        result.unverified.length === 0
          ? ""
          : `（見分け方のないファイル ${result.unverified.length} 個）`;
      return `パラメータ化の候補 ${result.groups.length} 組・重複したテスト ${result.duplicates.length} 組${unverified}`;
    }
  }
}

function shortLiterals(literals: readonly string[]): string {
  const text = literals.join(", ");
  return text.length > 60 ? `${text.slice(0, 59)}…` : text;
}

/** PR の本文と評価役に渡す行 */
export function formatParameterizeLines(result: ParameterizeResult): string[] {
  const lines = [`- ${summarizeParameterize(result)}`];
  if (result.status !== "measured") return lines;
  if (result.groups.length > 0 || result.duplicates.length > 0) {
    lines.push(
      "  - テストの本文を字下げで切り出し、定数を除いて比べた近似の候補です。まとめるかどうかは読みやすさで判断してください",
    );
  }
  for (const group of result.groups) {
    lines.push(
      `- 同じ形のテスト ${group.tests.length} 個（${group.file}。まとめ方：${group.parameterize}）：`,
    );
    for (const t of group.tests) {
      const mark = t.worker ? "" : "（既存）";
      lines.push(
        `  - ${group.file}:${t.line} ${t.name}${mark}${t.literals.length === 0 ? "" : ` — 定数：${shortLiterals(t.literals)}`}`,
      );
    }
  }
  for (const group of result.duplicates) {
    lines.push(`- 名前のほかは定数まで同じテスト ${group.tests.length} 個（${group.file}）：`);
    for (const t of group.tests) {
      lines.push(`  - ${group.file}:${t.line} ${t.name}${t.worker ? "" : "（既存）"}`);
    }
  }
  if (result.unverified.length > 0) {
    lines.push(
      `- 同じ形のテストの見分け方（字句）がスタックパックになく、確かめていないテストのファイル：${result.unverified.join("、")}`,
    );
  }
  return lines;
}
