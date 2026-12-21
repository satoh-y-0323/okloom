/**
 * 効かない指示を削る `okloom prune`（docs/decisions.md「#350」）の、削る候補の列挙と外し方（純粋な関数）。
 *
 * - 候補は Markdown の指示だけで、Markdown の構造（ファイル・見出し・箇条書き）だけを見る。言語やフレームワークの
 *   知識は使わない
 *   - プロジェクト：リポジトリのルートとプロジェクトのディレクトリの `CLAUDE.md`、`.claude/skills/<名前>/`
 *   - ハーネス（Okloom 自身のリポジトリのときだけ）：`plugin/agents/*.md`、`plugin/skills/<名前>/`
 * - 単位は、ファイル（スキルはディレクトリごと）・`##` の見出しの節・一番上の階層の箇条書きの項目。表の行・段落・
 *   深い階層の項目は単位にしない。コードブロックと先頭の frontmatter の中は見ない
 * - ID は、出どころ・パス・単位・見出しか項目の文・同じものが何番目か、から決める（中身で決まり、ほかの行を足し
 *   引きしても変わらない）。事例のベースのコミットでも、同じ見出し・同じ文の項目を探して外す
 */
import { createHash } from "node:crypto";

export const INSTRUCTION_ORIGINS = ["project", "harness"] as const;
export type InstructionOrigin = (typeof INSTRUCTION_ORIGINS)[number];
export const INSTRUCTION_UNITS = ["file", "skill", "section", "item"] as const;
export type InstructionUnit = (typeof INSTRUCTION_UNITS)[number];

export const UNIT_LABELS: Readonly<Record<InstructionUnit, string>> = {
  file: "ファイル",
  skill: "スキル",
  section: "節",
  item: "項目",
};
export const ORIGIN_LABELS: Readonly<Record<InstructionOrigin, string>> = {
  project: "プロジェクト",
  harness: "ハーネス",
};

/** 削る候補 1 つ */
export type InstructionCandidate = {
  /** 安定した ID（`p-` か `h-` と 8 桁の 16 進数） */
  readonly id: string;
  readonly origin: InstructionOrigin;
  readonly unit: InstructionUnit;
  /** リポジトリのルートからのパス（`/` 区切り）。スキルはディレクトリ */
  readonly path: string;
  /** 節は見出しの文、項目はいちばん近い上の見出しの文（なければ null）。ファイルとスキルは null */
  readonly heading: string | null;
  /** 項目の文（行をつないで空白をまとめたもの）。ほかは null */
  readonly text: string | null;
  /** 同じパスで、同じ見出しの節・同じ文の項目のうち何番目か（0 から） */
  readonly occurrence: number;
  /** 行の数（スキルは中の Markdown の合計） */
  readonly lines: number;
};

/** Markdown の中の、外せるまとまり（行の範囲は [start, end)） */
export type MarkdownBlock = {
  readonly unit: "section" | "item";
  readonly heading: string | null;
  readonly text: string | null;
  readonly occurrence: number;
  readonly start: number;
  readonly end: number;
};

const FENCE = /^ {0,3}(```|~~~)/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*#*[ \t]*$/;
const LIST_ITEM = /^(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/;
const strip = (line: string): string => line.replace(/\r$/, "");
const isBlank = (line: string): boolean => strip(line).trim() === "";
const isIndented = (line: string): boolean => /^[ \t]/.test(line) && !isBlank(line);
const headingOf = (line: string): { level: number; text: string } | null => {
  const match = HEADING.exec(strip(line));
  if (match === null) return null;
  return { level: (match[1] as string).length, text: (match[2] ?? "").trim() };
};
const normalize = (text: string): string => text.replace(/\s+/g, " ").trim();

/** 先頭の frontmatter（`---` で囲んだ行）の終わりの次の行。なければ 0 */
function frontmatterEnd(lines: readonly string[]): number {
  if (lines.length === 0 || strip(lines[0] as string) !== "---") return 0;
  for (let i = 1; i < lines.length; i++) {
    if (strip(lines[i] as string) === "---") return i + 1;
  }
  return 0;
}

/** 行ごとに、コードブロックの中か（開きと閉じの行も中に数える） */
function fencedLines(lines: readonly string[], from: number): boolean[] {
  const fenced = lines.map(() => false);
  let open: string | null = null;
  for (let i = from; i < lines.length; i++) {
    const match = FENCE.exec(strip(lines[i] as string));
    if (open !== null) {
      fenced[i] = true;
      if (match !== null && match[1] === open) open = null;
    } else if (match !== null) {
      fenced[i] = true;
      open = match[1] as string;
    }
  }
  return fenced;
}

/** Markdown の中の `##` の節と一番上の階層の箇条書きの項目（純粋な関数） */
export function markdownBlocks(content: string): MarkdownBlock[] {
  const lines = content.split("\n");
  // 末尾の改行の後の空の行は数えない
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const from = frontmatterEnd(lines);
  const fenced = fencedLines(lines, from);
  const headings: { index: number; level: number; text: string }[] = [];
  for (let i = from; i < lines.length; i++) {
    if (fenced[i]) continue;
    const heading = headingOf(lines[i] as string);
    if (heading !== null) headings.push({ index: i, ...heading });
  }
  const blocks: MarkdownBlock[] = [];
  const seen = new Map<string, number>();
  const occurrenceOf = (key: string): number => {
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    return n;
  };
  for (const [k, heading] of headings.entries()) {
    if (heading.level !== 2) continue;
    const next = headings.slice(k + 1).find((h) => h.level <= 2);
    blocks.push({
      unit: "section",
      heading: heading.text,
      text: null,
      occurrence: occurrenceOf(`section\0${heading.text}`),
      start: heading.index,
      end: next === undefined ? lines.length : next.index,
    });
  }
  let nearest: string | null = null;
  for (let i = from; i < lines.length; i++) {
    const line = strip(lines[i] as string);
    if (fenced[i]) continue;
    const heading = headingOf(line);
    if (heading !== null) {
      nearest = heading.text;
      continue;
    }
    if (!LIST_ITEM.test(line)) continue;
    // 項目の続き：字下げした行、空の行を挟んだ字下げした行、続けて書いた地の文の行
    let end = i + 1;
    while (end < lines.length) {
      const next = lines[end] as string;
      if (fenced[end]) {
        // 字下げしたコードブロックは項目の中
        if (/^[ \t]/.test(next)) {
          end++;
          continue;
        }
        break;
      }
      if (isIndented(next)) {
        end++;
        continue;
      }
      if (isBlank(next)) {
        let after = end + 1;
        while (after < lines.length && isBlank(lines[after] as string)) after++;
        if (after < lines.length && isIndented(lines[after] as string)) {
          end = after + 1;
          continue;
        }
        break;
      }
      const plain = strip(next);
      if (
        LIST_ITEM.test(plain) ||
        headingOf(plain) !== null ||
        FENCE.test(plain) ||
        plain.startsWith("|") ||
        plain.startsWith(">")
      ) {
        break;
      }
      end++;
    }
    const text = normalize(
      lines
        .slice(i, end)
        .map((l) => strip(l))
        .join(" ")
        .replace(LIST_ITEM, ""),
    );
    blocks.push({
      unit: "item",
      heading: nearest,
      text,
      occurrence: occurrenceOf(`item\0${text}`),
      start: i,
      end,
    });
    i = end - 1;
  }
  return blocks;
}

/** 候補の ID（中身で決まる） */
export function candidateId(c: Omit<InstructionCandidate, "id" | "lines">): string {
  const key = [
    c.origin,
    c.unit,
    c.path,
    c.unit === "section" ? (c.heading ?? "") : "",
    c.text ?? "",
    String(c.occurrence),
  ].join("\0");
  return `${c.origin === "project" ? "p" : "h"}-${createHash("sha256").update(key).digest("hex").slice(0, 8)}`;
}

function candidate(c: Omit<InstructionCandidate, "id">): InstructionCandidate {
  return { id: candidateId(c), ...c };
}

const lineCount = (content: string): number =>
  content === "" ? 0 : content.replace(/\n$/, "").split("\n").length;

/** 指示のファイルの置き場所。`prefix` はリポジトリのルートからのディレクトリ（ルートなら空） */
type InstructionRoot = {
  readonly origin: InstructionOrigin;
  /** 1 つのファイル（CLAUDE.md） */
  readonly files: readonly string[];
  /** 中の Markdown のファイル 1 つずつを候補にするディレクトリ（plugin/agents） */
  readonly fileDirs: readonly string[];
  /** `<名前>/SKILL.md` のあるディレクトリをスキルにするディレクトリ */
  readonly skillDirs: readonly string[];
};

/** プロジェクトとハーネスの、指示の置き場所 */
export function instructionRoots(input: {
  readonly projectDir: string;
  readonly harness: boolean;
}): InstructionRoot[] {
  const inProject = (path: string): string =>
    input.projectDir === "." ? path : `${input.projectDir}/${path}`;
  const roots: InstructionRoot[] = [
    {
      origin: "project",
      files: [...new Set(["CLAUDE.md", inProject("CLAUDE.md")])],
      fileDirs: [],
      skillDirs: [...new Set([".claude/skills", inProject(".claude/skills")])],
    },
  ];
  if (input.harness) {
    roots.push({
      origin: "harness",
      files: [],
      fileDirs: ["plugin/agents"],
      skillDirs: ["plugin/skills"],
    });
  }
  return roots;
}

/**
 * コミットのファイル（パスと中身。Markdown だけでよい）から、削る候補を並べる（純粋な関数）。
 * 並びは、出どころ・パス・ファイルの中の位置の順
 */
export function enumerateCandidates(input: {
  readonly files: ReadonlyMap<string, string>;
  readonly projectDir: string;
  readonly harness: boolean;
}): InstructionCandidate[] {
  const out: InstructionCandidate[] = [];
  const paths = [...input.files.keys()].filter((p) => p.endsWith(".md")).sort();
  const blocksOf = (origin: InstructionOrigin, path: string): void => {
    const content = input.files.get(path) ?? "";
    for (const block of markdownBlocks(content).sort((a, b) => a.start - b.start)) {
      out.push(
        candidate({
          origin,
          unit: block.unit,
          path,
          heading: block.heading,
          text: block.text,
          occurrence: block.occurrence,
          lines: block.end - block.start,
        }),
      );
    }
  };
  const done = new Set<string>();
  for (const root of instructionRoots(input)) {
    for (const path of root.files) {
      if (!input.files.has(path) || done.has(path)) continue;
      done.add(path);
      out.push(
        candidate({
          origin: root.origin,
          unit: "file",
          path,
          heading: null,
          text: null,
          occurrence: 0,
          lines: lineCount(input.files.get(path) ?? ""),
        }),
      );
      blocksOf(root.origin, path);
    }
    for (const dir of root.fileDirs) {
      for (const path of paths) {
        if (
          done.has(path) ||
          !path.startsWith(`${dir}/`) ||
          path.slice(dir.length + 1).includes("/")
        )
          continue;
        done.add(path);
        out.push(
          candidate({
            origin: root.origin,
            unit: "file",
            path,
            heading: null,
            text: null,
            occurrence: 0,
            lines: lineCount(input.files.get(path) ?? ""),
          }),
        );
        blocksOf(root.origin, path);
      }
    }
    for (const dir of root.skillDirs) {
      const skills = [
        ...new Set(
          paths
            .filter((p) => p.startsWith(`${dir}/`))
            .map((p) => p.slice(dir.length + 1).split("/"))
            .filter((parts) => parts.length === 2 && parts[1] === "SKILL.md")
            .map((parts) => parts[0] as string),
        ),
      ].sort();
      for (const name of skills) {
        const skillDir = `${dir}/${name}`;
        if (done.has(skillDir)) continue;
        done.add(skillDir);
        const inside = paths.filter((p) => p.startsWith(`${skillDir}/`));
        out.push(
          candidate({
            origin: root.origin,
            unit: "skill",
            path: skillDir,
            heading: null,
            text: null,
            occurrence: 0,
            lines: inside.reduce((n, p) => n + lineCount(input.files.get(p) ?? ""), 0),
          }),
        );
        for (const path of inside) {
          done.add(path);
          if (path !== `${skillDir}/SKILL.md`) {
            out.push(
              candidate({
                origin: root.origin,
                unit: "file",
                path,
                heading: null,
                text: null,
                occurrence: 0,
                lines: lineCount(input.files.get(path) ?? ""),
              }),
            );
          }
          blocksOf(root.origin, path);
        }
      }
    }
  }
  return out;
}

/** 候補が当たるファイルのパスか（ファイル・節・項目はそのパス、スキルは中のファイル） */
export function coversPath(c: InstructionCandidate, path: string): boolean {
  return c.unit === "skill" ? path.startsWith(`${c.path}/`) : path === c.path;
}

/**
 * 中身から、候補の節か項目を外した中身を返す（純粋な関数）。見つからなければ null。
 * 外した後に空の行が続けば 1 つにまとめる
 */
export function removeBlock(content: string, c: InstructionCandidate): string | null {
  if (c.unit !== "section" && c.unit !== "item") return null;
  const block = markdownBlocks(content).find(
    (b) =>
      b.unit === c.unit &&
      b.occurrence === c.occurrence &&
      (c.unit === "section" ? b.heading === c.heading : b.text === c.text),
  );
  if (block === undefined) return null;
  const lines = content.split("\n");
  const before = lines.slice(0, block.start);
  let after = lines.slice(block.end);
  if (before.length > 0 && isBlank(before[before.length - 1] as string)) {
    while (after.length > 1 && isBlank(after[0] as string)) after = after.slice(1);
  }
  return [...before, ...after].join("\n");
}

/** ファイルの変更（null は消す） */
export type FileChanges = Map<string, string | null>;

/**
 * ファイル（パスと中身）から候補を外す（純粋な関数）。返すのは変えたファイルと、外せた候補の ID。
 * 同じファイルの候補はまとめて外す（外す順は、ファイル・スキルが先、節・項目は後）
 */
export function applyRemovals(
  files: ReadonlyMap<string, string>,
  candidates: readonly InstructionCandidate[],
): { readonly changes: FileChanges; readonly applied: readonly string[] } {
  const current = new Map<string, string | null>(files);
  const applied: string[] = [];
  const order = [...candidates].sort(
    (a, b) =>
      Number(a.unit === "section" || a.unit === "item") -
      Number(b.unit === "section" || b.unit === "item"),
  );
  for (const c of order) {
    if (c.unit === "file" || c.unit === "skill") {
      const hit = [...current.entries()].filter(([path, v]) => v !== null && coversPath(c, path));
      if (hit.length === 0) continue;
      for (const [path] of hit) current.set(path, null);
      applied.push(c.id);
      continue;
    }
    const content = current.get(c.path);
    if (content === undefined || content === null) continue;
    const next = removeBlock(content, c);
    if (next === null) continue;
    current.set(c.path, next);
    applied.push(c.id);
  }
  const changes: FileChanges = new Map();
  for (const [path, value] of current) {
    if (value !== files.get(path)) changes.set(path, value);
  }
  return { changes, applied: candidates.filter((c) => applied.includes(c.id)).map((c) => c.id) };
}

/** 候補を 1 行で表す */
export function describeCandidate(c: InstructionCandidate): string {
  const head = `${c.id}  ${ORIGIN_LABELS[c.origin]}の${UNIT_LABELS[c.unit]}  ${c.path}`;
  if (c.unit === "file" || c.unit === "skill") return `${head}（${c.lines} 行）`;
  const short = (text: string): string => (text.length > 60 ? `${text.slice(0, 60)}…` : text);
  if (c.unit === "section") return `${head}  「## ${short(c.heading ?? "")}」（${c.lines} 行）`;
  if (c.unit === "item") {
    return `${head}  ${c.heading === null ? "" : `「${short(c.heading)}」の`}「${short(c.text ?? "")}」（${c.lines} 行）`;
  }
  return head;
}

/** 候補の形を確かめる（`--remove` のファイルを読むとき）。問題の一覧を返す */
export function candidateProblems(value: unknown, at: string): string[] {
  if (typeof value !== "object" || value === null) return [`${at}: オブジェクトにしてください`];
  const v = value as Record<string, unknown>;
  const problems: string[] = [];
  if (typeof v.id !== "string" || !/^[ph]-[0-9a-f]{8}$/.test(v.id)) problems.push(`${at}.id`);
  if (!(INSTRUCTION_ORIGINS as readonly unknown[]).includes(v.origin))
    problems.push(`${at}.origin`);
  if (!(INSTRUCTION_UNITS as readonly unknown[]).includes(v.unit)) problems.push(`${at}.unit`);
  if (
    typeof v.path !== "string" ||
    v.path === "" ||
    v.path.startsWith("/") ||
    v.path.split("/").includes("..")
  ) {
    problems.push(`${at}.path`);
  }
  if (!(v.heading === null || typeof v.heading === "string")) problems.push(`${at}.heading`);
  if (!(v.text === null || typeof v.text === "string")) problems.push(`${at}.text`);
  if (typeof v.occurrence !== "number" || !Number.isInteger(v.occurrence) || v.occurrence < 0) {
    problems.push(`${at}.occurrence`);
  }
  if (typeof v.lines !== "number") problems.push(`${at}.lines`);
  return problems.map((p) => `${p} の形が違います`);
}
