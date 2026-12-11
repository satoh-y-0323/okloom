/**
 * ルール変換の最初の形：利用者が自然言語で書いたルールを、機械で判定できるもの（自作のチェック・hook・
 * リンターの設定）と判断が要るもの（スキルの項目・信頼性チェックリストの項目）に振り分けた案を作る
 * （docs/decisions.md「M4 #122」、architecture.md 1 章「ルール変換」）。
 *
 * - 入力は `<プロジェクト>/.okloom/rules.md`（Markdown の箇条書き。行頭の項目 1 つが 1 つのルール）。
 *   `parseRules` が決定論で読み、ルールに `R1`・`R2`… の ID を振る
 * - 振り分けは claude に、決まった形の JSON（`RULES_SCHEMA`）で返させる。`parseRulesDraft` が形（ルールが
 *   ちょうど 1 回ずつ・種類ごとに要る項目・glob と正規表現）を確かめ、`verifyRule` が機械で判定できるものの
 *   例（通る例・落ちる例）を実際にチェックにかけて、例のとおりに効くかを確かめる（リンターの例は動かさない）
 * - 確かめたものから、承認された後に効くファイル（`.okloom/rule-checks.json`・スキル・設定に足すもの）と
 *   PR の本文を組み立てる
 *
 * ファイルを書く・コミットする・PR を作るのは rules.ts。ここは純粋な処理だけを置く。
 */
import { posix } from "node:path";
import {
  CONFIG_FILE,
  matchesAnyProtectedPattern,
  normalizeRelativePath,
  validateConfig,
} from "./config.ts";
import { cell, clip, fence, PR_BODY_MAX_CHARS } from "./report.ts";
import {
  checkContent,
  globProblem,
  isTarget,
  type PatternCheck,
  RULE_CHECKS_FILE,
  RULE_CHECKS_VERSION,
  RULES_CHECK_COMMAND,
  type RuleChecksFile,
  regExpProblem,
  type Violation,
} from "./rule-checks.ts";

/** 入力のルール（プロジェクトのディレクトリから） */
export const RULES_FILE = ".okloom/rules.md";
/** 判断が要るルールを書くスキル */
export const RULES_SKILL_NAME = "okloom-rules";
export const RULES_SKILL_FILE = `.claude/skills/${RULES_SKILL_NAME}/SKILL.md`;
/** 1 つのファイルに書けるルールの数の上限 */
export const MAX_RULES = 100;
const REASON_MAX = 300;
const TEXT_MAX = 500;
const EXAMPLES_MAX = 5;
const EXAMPLE_CONTENT_MAX = 2_000;

/** 振り分けの種類 */
export const RULE_KINDS = ["script", "hook", "linter", "skill", "checklist"] as const;
export type RuleKind = (typeof RULE_KINDS)[number];
/** 機械で判定できる種類 */
export const MACHINE_KINDS: readonly RuleKind[] = ["script", "hook", "linter"];
export const KIND_LABELS: Readonly<Record<RuleKind, string>> = {
  script: "機械：自作のチェック",
  hook: "機械：hook（保護されたパス）",
  linter: "機械：リンターの設定",
  skill: "判断：スキルの項目",
  checklist: "判断：信頼性チェックリストの項目",
};

/** 入力のルール 1 つ */
export type Rule = {
  readonly id: string;
  /** 直前の見出し（なければ null） */
  readonly section: string | null;
  /** 箇条書きの項目の文（続きの行を含む。行頭の記号は除く） */
  readonly text: string;
  /** ファイルの何行目から始まるか（1 始まり） */
  readonly line: number;
};

/**
 * `.okloom/rules.md` を読む。行頭（字下げなし）の箇条書きの項目（`-`・`*`・`+`・`1.`）1 つを 1 つのルールにし、
 * 字下げした続きの行（入れ子の箇条書きを含む）はそのルールに含める。見出しはルールの分類として残す。
 * それ以外の段落・コードブロック・HTML のコメントは読み飛ばす（説明を書いてよい）
 */
export function parseRules(
  text: string,
): { ok: true; rules: Rule[] } | { ok: false; problem: string } {
  const lines = text.replaceAll("\r\n", "\n").split("\n");
  const rules: { section: string | null; lines: string[]; line: number }[] = [];
  let section: string | null = null;
  let current: { section: string | null; lines: string[]; line: number } | null = null;
  let fenceMark: string | null = null;
  let inComment = false;
  lines.forEach((raw, index) => {
    const line = raw.replace(/\s+$/, "");
    if (inComment) {
      if (line.includes("-->")) inComment = false;
      return;
    }
    if (current === null || !/^\s/.test(line)) {
      // 字下げのない行：コードブロックとコメントは丸ごと飛ばす
      if (fenceMark !== null) {
        if (line.startsWith(fenceMark)) fenceMark = null;
        return;
      }
      const fenceOpen = /^(`{3,}|~{3,})/.exec(line);
      if (fenceOpen !== null) {
        fenceMark = fenceOpen[1] ?? "```";
        current = null;
        return;
      }
      if (line.startsWith("<!--")) {
        if (!line.includes("-->")) inComment = true;
        return;
      }
    }
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    if (heading !== null) {
      section = (heading[1] ?? "").replace(/\s+#+$/, "").trim() || null;
      current = null;
      return;
    }
    const item = /^(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (item !== null) {
      current = { section, lines: [item[1] ?? ""], line: index + 1 };
      rules.push(current);
      return;
    }
    if (line === "") {
      if (current !== null) current.lines.push("");
      return;
    }
    if (current !== null && /^\s/.test(line)) {
      current.lines.push(line);
      return;
    }
    // 字下げのない段落は説明として読み飛ばし、ルールを閉じる
    current = null;
  });
  const parsed = rules
    .map((r) => ({ ...r, text: dedent(r.lines).trim() }))
    .filter((r) => r.text !== "");
  if (parsed.length === 0) {
    return {
      ok: false,
      problem: `${RULES_FILE} にルールがありません。行頭の箇条書き（- ルール）で 1 つずつ書いてください`,
    };
  }
  if (parsed.length > MAX_RULES) {
    return {
      ok: false,
      problem: `${RULES_FILE} のルールが ${parsed.length} 件あります。${MAX_RULES} 件以内にしてください`,
    };
  }
  return {
    ok: true,
    rules: parsed.map((r, i) => ({
      id: `R${i + 1}`,
      section: r.section,
      text: r.text,
      line: r.line,
    })),
  };
}

function dedent(lines: readonly string[]): string {
  const [first = "", ...rest] = lines;
  const indents = rest.filter((l) => l.trim() !== "").map((l) => /^\s*/.exec(l)?.[0].length ?? 0);
  const cut = indents.length === 0 ? 0 : Math.min(...indents);
  return [first, ...rest.map((l) => l.slice(cut))].join("\n");
}

/** 例 1 つ。script ではファイルの場所と中身、hook ではファイルの場所だけ（中身は空）、linter はコード片 */
export type RuleExample = { readonly path: string; readonly content: string };
export type RuleExamples = {
  readonly pass: readonly RuleExample[];
  readonly fail: readonly RuleExample[];
};

export type ScriptProposal = {
  readonly files: readonly string[];
  readonly exclude: readonly string[];
  readonly forbid: string | null;
  readonly require: string | null;
  readonly message: string;
};
export type HookProposal = { readonly protectedPaths: readonly string[] };
export type LinterProposal = {
  /** 道具の名前（biome・eslint・ruff など） */
  readonly tool: string;
  /** 設定ファイル（プロジェクトのディレクトリから） */
  readonly file: string;
  /** 設定の場所（ドットでつないだキー） */
  readonly setting: string;
  /** 入れる値（JSON の書き方） */
  readonly value: string;
};
export type SkillProposal = { readonly instruction: string };
export type ChecklistProposal = {
  /** 差分のどのファイルに当たれば確かめるか（glob） */
  readonly triggers: readonly string[];
  /** 確かめる内容 */
  readonly check: string;
};

/** claude が返す、ルール 1 つの振り分け */
export type SortedRule = {
  readonly id: string;
  readonly kind: RuleKind;
  readonly reason: string;
  readonly script: ScriptProposal | null;
  readonly hook: HookProposal | null;
  readonly linter: LinterProposal | null;
  readonly examples: RuleExamples | null;
  readonly skill: SkillProposal | null;
  readonly checklist: ChecklistProposal | null;
};

const stringArray = { type: "array", items: { type: "string" } } as const;
const exampleList = {
  type: "array",
  minItems: 1,
  maxItems: EXAMPLES_MAX,
  items: {
    type: "object",
    additionalProperties: false,
    required: ["path", "content"],
    properties: {
      path: { type: "string" },
      content: { type: "string", maxLength: EXAMPLE_CONTENT_MAX },
    },
  },
} as const;

/** claude に返させる形（`--json-schema`） */
export const RULES_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["rules"],
  properties: {
    rules: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "kind", "reason"],
        properties: {
          id: { type: "string" },
          kind: { type: "string", enum: [...RULE_KINDS] },
          reason: { type: "string", maxLength: REASON_MAX },
          script: {
            type: "object",
            additionalProperties: false,
            required: ["files", "exclude", "message"],
            properties: {
              files: stringArray,
              exclude: stringArray,
              forbid: { type: "string" },
              require: { type: "string" },
              message: { type: "string", maxLength: TEXT_MAX },
            },
          },
          hook: {
            type: "object",
            additionalProperties: false,
            required: ["protectedPaths"],
            properties: { protectedPaths: stringArray },
          },
          linter: {
            type: "object",
            additionalProperties: false,
            required: ["tool", "file", "setting", "value"],
            properties: {
              tool: { type: "string" },
              file: { type: "string" },
              setting: { type: "string" },
              value: { type: "string" },
            },
          },
          examples: {
            type: "object",
            additionalProperties: false,
            required: ["pass", "fail"],
            properties: { pass: exampleList, fail: exampleList },
          },
          skill: {
            type: "object",
            additionalProperties: false,
            required: ["instruction"],
            properties: { instruction: { type: "string", maxLength: TEXT_MAX } },
          },
          checklist: {
            type: "object",
            additionalProperties: false,
            required: ["triggers", "check"],
            properties: {
              triggers: stringArray,
              check: { type: "string", maxLength: TEXT_MAX },
            },
          },
        },
      },
    },
  },
} as const;

/** 種類ごとに書く項目（ほかの項目は書かない） */
const KIND_FIELDS: Readonly<Record<RuleKind, readonly string[]>> = {
  script: ["script", "examples"],
  hook: ["hook", "examples"],
  linter: ["linter", "examples"],
  skill: ["skill"],
  checklist: ["checklist"],
};
const PROPOSAL_FIELDS = ["script", "hook", "linter", "examples", "skill", "checklist"];

export function buildRulesPrompt(
  rules: readonly Rule[],
  projectPath: string,
  e2eTests: readonly string[] = [],
): string {
  const where = projectPath === "." ? "このリポジトリ" : `このリポジトリの ${projectPath}`;
  return [
    `${where}のプロジェクトの利用者が、規約や業務ルールを自然言語で ${RULES_FILE} に書いた。ルールごとに、機械で判定できるものと判断が要るものに振り分けた案を、決まった形の JSON で返してほしい。`,
    "",
    "## 目的",
    "",
    "機械で判定できるルールまでエージェントの判断に任せると、守られたかを確かめられない。判断が要るルールを機械に任せると、誤検知が増える。硬いルールは決定論のチェックに寄せ、柔らかいルールはエージェントが読むスキルにする。案は人が PR で確かめて承認する。",
    "",
    "## 振り分けの種類（kind）",
    "",
    "機械で判定できる（ファイルの中身や場所だけで、誰がやっても同じ結果になる）:",
    "- `script`：自作のチェック。対象のファイル（glob）の中身を正規表現で調べる。`forbid`（当たれば違反。当たった行ごと）か `require`（当たらなければ違反。ファイルごと）のどちらか一方。正規表現は JavaScript の書き方で、`m` フラグ付き（`^`・`$` は行の頭と終わり）。中身の改行は LF にそろえてから調べる。glob はプロジェクトのディレクトリから `/` 区切りで書き、`**` は 0 個以上のディレクトリ、`*` は `/` を含まない文字、`/` を含まない glob はどのディレクトリのファイル名にも当たる。リンターの既存のルールで判定できるなら `linter` にする",
    `- \`hook\`：保護されたパス。作業するエージェントがそのファイルやディレクトリに書き込むのを止める（変えてはいけない場所のルール）。\`protectedPaths\` はプロジェクトのディレクトリからのパスで、\`/\` で終わるとそのディレクトリの中すべて、そうでなければそのファイルだけ（glob は使えない）${
      e2eTests.length === 0
        ? ""
        : `。ただし E2E のテストの置き場所（${e2eTests.map((p) => `\`${p}\``).join("・")}）の中は、作業するエージェントが変えてよく、変更は独立した評価役が判定するので、hook では止まらない。そこを守るルールは hook にしない`
    }`,
    "- `linter`：プロジェクトが使っている（設定ファイルがある）リンター・フォーマッターの設定で判定できるもの。どの設定ファイルのどの設定（ドットでつないだキー）に、どの値（JSON の書き方）を入れるか。案は人が見て入れる",
    "",
    "判断が要る（読み手の判断や文脈がないと決まらない）:",
    "- `skill`：コードを書く・変えるときにいつも守ること。`instruction` に、どう当てはめるかを 1〜3 文で書く",
    "- `checklist`：信頼性チェックリストの項目。特定の場所を変えたときだけ確かめること（障害や事故を防ぐための確認）。`triggers`（差分のファイルがどれに当たれば確かめるか。glob）と `check`（確かめる内容）を書く",
    "",
    "迷ったら判断が要る側にする（誤検知でエージェントを止めるより、判断に任せるほうが害が小さい）。1 つのルールに 1 つの種類だけを選ぶ。",
    "",
    "## 例（examples）",
    "",
    "機械で判定できる種類（script・hook・linter）には、チェックが正しく効くことを示す例を、通る例（`pass`）と落ちる例（`fail`）を 1 つ以上ずつ付ける。Okloom が例を実際にチェックにかけ、例のとおりにならなければ案を採用しない。",
    "- script：`path` はチェックの対象に当たるファイルの場所（実在しなくてよい）、`content` はファイルの中身。通る例は違反なし、落ちる例は違反ありになること",
    "- hook：`path` はファイルの場所、`content` は空。通る例は保護されない場所、落ちる例は保護される場所",
    "- linter：`path` はファイルの場所、`content` はコード片。通る例は設定を入れても通り、落ちる例は設定を入れると落ちること（Okloom は動かさず、人が確かめる）",
    "",
    "## 進め方",
    "",
    "Read・Grep・Glob でプロジェクトのファイル（ディレクトリの構成、リンターの設定ファイル、ルールが指す場所）を読んでから決める。glob やパスは、このプロジェクトに実際にある場所に合わせる。ファイルは書き換えない。",
    "",
    "## 返す形",
    "",
    "`rules` に、下のルールの `id` ごとにちょうど 1 つずつ、`id`・`kind`・`reason`（そう振り分けた理由。1〜2 文）と、種類ごとの項目だけを入れる。",
    "- script：`script`（`files`・`exclude`・`forbid` か `require`・`message`）と `examples`",
    "- hook：`hook`（`protectedPaths`）と `examples`",
    "- linter：`linter`（`tool`・`file`・`setting`・`value`）と `examples`",
    "- skill：`skill`（`instruction`）",
    "- checklist：`checklist`（`triggers`・`check`）",
    "",
    "## ルール",
    "",
    ...rules.flatMap((r) => [
      `### ${r.id}${r.section === null ? "" : `（${r.section}）`}`,
      "",
      r.text,
      "",
    ]),
  ].join("\n");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function oneLine(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (text === "" || text.length > max || /\n/.test(text)) return null;
  return text;
}

function unknownKeys(
  value: Record<string, unknown>,
  known: readonly string[],
  at: string,
): string[] {
  return Object.keys(value)
    .filter((k) => !known.includes(k))
    .map((k) => `${at}: 知らない項目 ${k} があります`);
}

function stringList(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((v) => typeof v === "string") ? value : null;
}

function parseExamples(value: unknown, at: string, problems: string[]): RuleExamples | null {
  if (!isRecord(value)) {
    problems.push(`${at}: examples（pass と fail）を書いてください`);
    return null;
  }
  problems.push(...unknownKeys(value, ["pass", "fail"], at));
  const lists: Record<"pass" | "fail", RuleExample[]> = { pass: [], fail: [] };
  for (const key of ["pass", "fail"] as const) {
    const list = value[key];
    if (!Array.isArray(list) || list.length === 0 || list.length > EXAMPLES_MAX) {
      problems.push(`${at}.${key}: 1〜${EXAMPLES_MAX} 件の配列にしてください`);
      continue;
    }
    list.forEach((raw: unknown, i: number) => {
      const where = `${at}.${key}[${i}]`;
      if (!isRecord(raw) || typeof raw.path !== "string" || typeof raw.content !== "string") {
        problems.push(`${where}: path と content の文字列にしてください`);
        return;
      }
      problems.push(...unknownKeys(raw, ["path", "content"], where));
      const problem =
        globProblem(raw.path) ??
        (/[*?]/.test(raw.path) ? "glob ではなくファイルの場所にしてください" : null);
      if (problem !== null) problems.push(`${where}.path: ${problem}`);
      if (raw.content.length > EXAMPLE_CONTENT_MAX) {
        problems.push(`${where}.content: ${EXAMPLE_CONTENT_MAX} 文字以内にしてください`);
      }
      lists[key].push({ path: raw.path, content: raw.content });
    });
  }
  return lists;
}

function parseScript(value: unknown, at: string, problems: string[]): ScriptProposal | null {
  if (!isRecord(value)) {
    problems.push(`${at}: script を書いてください`);
    return null;
  }
  problems.push(...unknownKeys(value, ["files", "exclude", "forbid", "require", "message"], at));
  const files = stringList(value.files);
  const exclude = stringList(value.exclude);
  if (files === null || files.length === 0)
    problems.push(`${at}.files: 1 つ以上の glob にしてください`);
  if (exclude === null) problems.push(`${at}.exclude: glob の配列にしてください（なければ []）`);
  for (const glob of [...(files ?? []), ...(exclude ?? [])]) {
    const problem = globProblem(glob);
    if (problem !== null) problems.push(`${at}: ${problem}`);
  }
  const forbid = value.forbid === undefined || value.forbid === null ? null : value.forbid;
  const require = value.require === undefined || value.require === null ? null : value.require;
  if ((forbid === null) === (require === null)) {
    problems.push(`${at}: forbid と require のどちらか一方だけを書いてください`);
  }
  for (const [key, source] of [
    ["forbid", forbid],
    ["require", require],
  ] as const) {
    if (source === null) continue;
    const problem = typeof source === "string" ? regExpProblem(source) : "文字列にしてください";
    if (problem !== null) problems.push(`${at}.${key}: ${problem}`);
  }
  const message = oneLine(value.message, TEXT_MAX);
  if (message === null) problems.push(`${at}.message: ${TEXT_MAX} 文字以内の 1 行にしてください`);
  return {
    files: files ?? [],
    exclude: exclude ?? [],
    forbid: typeof forbid === "string" ? forbid : null,
    require: typeof require === "string" ? require : null,
    message: message ?? "",
  };
}

/** 保護されたパスとして書ける形か。なければ null */
function protectedPathProblem(path: string): string | null {
  if (/[*?[\]{}]/.test(path)) return `glob は使えません: ${path}`;
  const problem = globProblem(path);
  if (problem !== null) return problem;
  const normalized = normalizeRelativePath(path);
  if (normalized === null || normalized === "") return `プロジェクト全体を指しています: ${path}`;
  return null;
}

function parseHook(value: unknown, at: string, problems: string[]): HookProposal | null {
  if (!isRecord(value)) {
    problems.push(`${at}: hook を書いてください`);
    return null;
  }
  problems.push(...unknownKeys(value, ["protectedPaths"], at));
  const paths = stringList(value.protectedPaths);
  if (paths === null || paths.length === 0) {
    problems.push(`${at}.protectedPaths: 1 つ以上のパスにしてください`);
    return null;
  }
  for (const path of paths) {
    const problem = protectedPathProblem(path);
    if (problem !== null) problems.push(`${at}.protectedPaths: ${problem}`);
  }
  return { protectedPaths: paths };
}

function parseLinter(value: unknown, at: string, problems: string[]): LinterProposal | null {
  if (!isRecord(value)) {
    problems.push(`${at}: linter を書いてください`);
    return null;
  }
  problems.push(...unknownKeys(value, ["tool", "file", "setting", "value"], at));
  const fields = ["tool", "file", "setting", "value"] as const;
  const out: Record<string, string> = {};
  for (const key of fields) {
    const text = oneLine(value[key], TEXT_MAX);
    if (text === null) problems.push(`${at}.${key}: 空でない 1 行にしてください`);
    out[key] = text ?? "";
  }
  const fileProblem = out.file === "" ? null : globProblem(out.file ?? "");
  if (fileProblem !== null) problems.push(`${at}.file: ${fileProblem}`);
  if (out.value !== "") {
    try {
      JSON.parse(out.value ?? "");
    } catch {
      problems.push(`${at}.value: JSON の値として読めません: ${out.value}`);
    }
  }
  return {
    tool: out.tool ?? "",
    file: out.file ?? "",
    setting: out.setting ?? "",
    value: out.value ?? "",
  };
}

/**
 * claude の応答の形を確かめる。ルールがちょうど 1 回ずつあること、種類ごとに要る項目があってほかの項目が
 * ないこと、glob・パス・正規表現・文の長さ。1 つでも外れれば使わない（例が効くかは verifyRule で別に見る）
 */
export function parseRulesDraft(
  value: unknown,
  ruleIds: readonly string[],
): { ok: true; value: SortedRule[] } | { ok: false; problems: string[] } {
  if (!isRecord(value) || !Array.isArray(value.rules)) {
    return { ok: false, problems: ["応答に rules の配列がありません"] };
  }
  const problems: string[] = [...unknownKeys(value, ["rules"], "応答")];
  const sorted: SortedRule[] = [];
  const seen = new Set<string>();
  value.rules.forEach((raw: unknown, index: number) => {
    const at = `rules[${index}]`;
    if (!isRecord(raw)) {
      problems.push(`${at}: オブジェクトにしてください`);
      return;
    }
    problems.push(...unknownKeys(raw, ["id", "kind", "reason", ...PROPOSAL_FIELDS], at));
    const id = typeof raw.id === "string" ? raw.id : "";
    if (!ruleIds.includes(id)) {
      problems.push(`${at}: id ${JSON.stringify(raw.id)} は入力のルールにありません`);
      return;
    }
    if (seen.has(id)) {
      problems.push(`${at}: ルール ${id} が 2 回あります`);
      return;
    }
    seen.add(id);
    const where = `ルール ${id}`;
    const kind = RULE_KINDS.find((k) => k === raw.kind);
    if (kind === undefined) {
      problems.push(`${where} の kind: ${RULE_KINDS.join("・")} のどれかにしてください`);
      return;
    }
    const reason = oneLine(raw.reason, REASON_MAX);
    if (reason === null)
      problems.push(`${where} の reason: ${REASON_MAX} 文字以内の 1 行にしてください`);
    for (const field of PROPOSAL_FIELDS) {
      const wanted = KIND_FIELDS[kind].includes(field);
      const present = raw[field] !== undefined && raw[field] !== null;
      if (!wanted && present) problems.push(`${where}: ${kind} には ${field} を書かないでください`);
    }
    const local: string[] = [];
    const entry: SortedRule = {
      id,
      kind,
      reason: reason ?? "",
      script: kind === "script" ? parseScript(raw.script, `${where} の script`, local) : null,
      hook: kind === "hook" ? parseHook(raw.hook, `${where} の hook`, local) : null,
      linter: kind === "linter" ? parseLinter(raw.linter, `${where} の linter`, local) : null,
      examples: MACHINE_KINDS.includes(kind)
        ? parseExamples(raw.examples, `${where} の examples`, local)
        : null,
      skill:
        kind === "skill"
          ? (() => {
              const instruction = isRecord(raw.skill)
                ? oneLine(raw.skill.instruction, TEXT_MAX)
                : null;
              if (instruction === null) {
                local.push(
                  `${where} の skill.instruction: ${TEXT_MAX} 文字以内の 1 行にしてください`,
                );
              }
              if (isRecord(raw.skill))
                local.push(...unknownKeys(raw.skill, ["instruction"], `${where} の skill`));
              return { instruction: instruction ?? "" };
            })()
          : null,
      checklist:
        kind === "checklist"
          ? (() => {
              const c = isRecord(raw.checklist) ? raw.checklist : {};
              if (isRecord(raw.checklist)) {
                local.push(
                  ...unknownKeys(raw.checklist, ["triggers", "check"], `${where} の checklist`),
                );
              }
              const triggers = stringList(c.triggers);
              if (triggers === null || triggers.length === 0) {
                local.push(`${where} の checklist.triggers: 1 つ以上の glob にしてください`);
              }
              for (const glob of triggers ?? []) {
                const problem = globProblem(glob);
                if (problem !== null) local.push(`${where} の checklist.triggers: ${problem}`);
              }
              const check = oneLine(c.check, TEXT_MAX);
              if (check === null)
                local.push(
                  `${where} の checklist.check: ${TEXT_MAX} 文字以内の 1 行にしてください`,
                );
              return { triggers: triggers ?? [], check: check ?? "" };
            })()
          : null,
    };
    problems.push(...local);
    sorted.push(entry);
  });
  for (const id of ruleIds) {
    if (!seen.has(id)) problems.push(`ルール ${id} の振り分けがありません`);
  }
  if (problems.length > 0) return { ok: false, problems };
  const order = new Map(ruleIds.map((id, i) => [id, i]));
  sorted.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  return { ok: true, value: sorted };
}

/** 振り分けのチェックを、自作のチェックの形にする */
export function toPatternCheck(rule: Rule, script: ScriptProposal): PatternCheck {
  return {
    id: rule.id,
    rule: rule.text,
    files: script.files,
    exclude: script.exclude,
    forbid: script.forbid,
    require: script.require,
    message: script.message,
  };
}

/** 例を確かめた結果 */
export type ExampleResult = {
  readonly expected: "pass" | "fail";
  readonly example: RuleExample;
  /** 例のとおりになったか */
  readonly ok: boolean;
  readonly detail: string;
};

export type RuleVerification = {
  /** verified = 例をすべて動かして例のとおり、failed = 例のとおりにならないものがある、not_run = 動かしていない（リンター・判断が要るもの） */
  readonly status: "verified" | "failed" | "not_run";
  readonly results: readonly ExampleResult[];
  /** 例ごとの結果のほかに、例として足りないこと */
  readonly problems: readonly string[];
};

function describeViolations(violations: readonly Violation[]): string {
  if (violations.length === 0) return "違反なし";
  return `違反 ${violations.length} 件（${violations
    .slice(0, 3)
    .map((v) => (v.line === null ? "ファイル" : `${v.line} 行目`))
    .join("、")}）`;
}

/**
 * 機械で判定できるルールの例を、実際にチェックにかける。script は自作のチェック（rule-checks.ts）、hook は
 * PreToolUse hook と同じパスの照らし合わせ（config.ts の matchesAnyProtectedPattern）を使う。
 * 例の場所がチェックの対象から外れていたら、例として効いていないので外れとする。
 * `e2eTests` は、評価役が判定するので hook が止めない E2E のテストの置き場所（設定の e2e.tests。評価役が
 * enforce のときだけ渡す。docs/decisions.md「M4 #88」）。保護されたパスに当たっても、ここに当たる例は止めない
 */
export function verifyRule(
  rule: Rule,
  sorted: SortedRule,
  e2eTests: readonly string[] = [],
): RuleVerification {
  const examples = sorted.examples;
  if (examples === null || (sorted.kind !== "script" && sorted.kind !== "hook")) {
    return { status: "not_run", results: [], problems: [] };
  }
  const all = [
    ...examples.pass.map((example) => ({ expected: "pass" as const, example })),
    ...examples.fail.map((example) => ({ expected: "fail" as const, example })),
  ];
  const results: ExampleResult[] = all.map(({ expected, example }) => {
    if (sorted.kind === "script" && sorted.script !== null) {
      const check = toPatternCheck(rule, sorted.script);
      if (!isTarget(check, example.path)) {
        // 対象から外れる通る例は、exclude などが効くことを示す。落ちる例は対象でなければ意味がない
        return {
          expected,
          example,
          ok: expected === "pass",
          detail: "チェックの対象（files・exclude）から外れる",
        };
      }
      const violations = checkContent(check, example.path, example.content);
      const failed = violations.length > 0;
      return {
        expected,
        example,
        ok: failed === (expected === "fail"),
        detail: describeViolations(violations),
      };
    }
    const matched = matchesAnyProtectedPattern(sorted.hook?.protectedPaths ?? [], example.path);
    const judged = matched && matchesAnyProtectedPattern(e2eTests, example.path);
    const blocked = matched && !judged;
    return {
      expected,
      example,
      ok: blocked === (expected === "fail"),
      detail: judged
        ? "E2E のテストの置き場所（e2e.tests）の中なので、書き込みを止めず評価役の判定に回す"
        : blocked
          ? "書き込みを止める"
          : "書き込みを止めない",
    };
  });
  const problems: string[] = [];
  if (sorted.kind === "script" && sorted.script !== null) {
    const check = toPatternCheck(rule, sorted.script);
    if (!examples.pass.some((e) => isTarget(check, e.path))) {
      problems.push("チェックの対象に当たる通る例がない（対象のファイルで通ることを示していない）");
    }
  }
  return {
    status: results.every((r) => r.ok) && problems.length === 0 ? "verified" : "failed",
    results,
    problems,
  };
}

/** 振り分けて確かめたルール 1 つ */
export type ProposedRule = {
  readonly rule: Rule;
  readonly sorted: SortedRule;
  readonly verification: RuleVerification;
};

/** 承認された後に効かせるもの */
export type RuleProposal = {
  readonly rules: readonly ProposedRule[];
  /** 例のとおりに効いた自作のチェック */
  readonly checks: readonly PatternCheck[];
  /** 例のとおりに効いた hook の保護されたパス（重なりを除く） */
  readonly protectedPaths: readonly string[];
  /** 例が合わないので採用しないルール */
  readonly rejected: readonly ProposedRule[];
};

/** `e2eTests` は verifyRule と同じ（評価役が判定する E2E のテストの置き場所） */
export function buildProposal(
  rules: readonly Rule[],
  sorted: readonly SortedRule[],
  e2eTests: readonly string[] = [],
): RuleProposal {
  const proposed: ProposedRule[] = sorted.flatMap((s) => {
    const rule = rules.find((r) => r.id === s.id);
    return rule === undefined
      ? []
      : [{ rule, sorted: s, verification: verifyRule(rule, s, e2eTests) }];
  });
  const adopted = proposed.filter((p) => p.verification.status !== "failed");
  const protectedPaths: string[] = [];
  for (const p of adopted) {
    for (const path of p.sorted.hook?.protectedPaths ?? []) {
      if (!protectedPaths.includes(path)) protectedPaths.push(path);
    }
  }
  return {
    rules: proposed,
    checks: adopted.flatMap((p) =>
      p.sorted.script === null ? [] : [toPatternCheck(p.rule, p.sorted.script)],
    ),
    protectedPaths,
    rejected: proposed.filter((p) => p.verification.status === "failed"),
  };
}

export function renderRuleChecksFile(proposal: RuleProposal): RuleChecksFile {
  return { version: RULE_CHECKS_VERSION, source: RULES_FILE, checks: proposal.checks };
}

function firstLine(text: string): string {
  const [first = ""] = text.split("\n");
  return first.length > 200 ? `${first.slice(0, 200)}…` : first;
}

/** 判断が要るルールのスキル。判断が要るルールがなければ null */
export function renderRulesSkill(proposal: RuleProposal, date: string): string | null {
  const skills = proposal.rules.filter((p) => p.sorted.kind === "skill");
  const checklist = proposal.rules.filter((p) => p.sorted.kind === "checklist");
  if (skills.length === 0 && checklist.length === 0) return null;
  const lines = [
    "---",
    `name: ${RULES_SKILL_NAME}`,
    "description: このプロジェクトの規約のうち、機械では判定できず判断が要るものと、特定の場所を変えたときの確認。コードを書く・変える・確かめるときに読む。",
    "---",
    "",
    `<!-- Okloom が ${RULES_FILE} から振り分けて作った（${date}）。直すときは ${RULES_FILE} を直して okloom rules --run で作り直す -->`,
    "",
    "# このプロジェクトの規約（判断が要るもの）",
    "",
    `機械で判定できる規約は、Okloom のチェック（\`${RULES_CHECK_COMMAND}\`）と保護されたパスが確かめる。ここにあるのは、読み手の判断が要るものだけ。`,
  ];
  if (skills.length > 0) {
    lines.push("", "## 守ること", "");
    for (const p of skills) {
      lines.push(`- **${p.rule.id}**：${firstLine(p.rule.text)}`);
      lines.push(`  - どう当てはめるか：${p.sorted.skill?.instruction ?? ""}`);
    }
  }
  if (checklist.length > 0) {
    lines.push(
      "",
      "## 信頼性チェックリスト",
      "",
      "差分のファイルが「きっかけ」に当たるときだけ確かめる。",
      "",
      "| きっかけ | 確かめる内容 | 元のルール |",
      "|---|---|---|",
    );
    for (const p of checklist) {
      const c = p.sorted.checklist;
      lines.push(
        `| ${(c?.triggers ?? []).map((t) => `\`${cell(t)}\``).join("・")} | ${cell(c?.check ?? "")} | ${p.rule.id}：${cell(firstLine(p.rule.text))} |`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

/** 設定に足したもの */
export type ConfigChange = {
  /** check に足したコマンド（足さなければ null） */
  readonly addedCheck: string | null;
  /** protectedPaths に足したパス */
  readonly addedProtectedPaths: readonly string[];
};

/**
 * 設定（`.okloom/config.json` の中身）に、自作のチェックのコマンドと hook の保護されたパスを足す。
 * すでにある値は変えず、足すだけ。足すものがなければ text は null。足した後の設定が検証に通らなければ理由
 */
export function updateConfigText(
  text: string,
  addCheck: boolean,
  protectedPaths: readonly string[],
): { ok: true; text: string | null; change: ConfigChange } | { ok: false; reason: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return {
      ok: false,
      reason: `${CONFIG_FILE} を JSON として読めません: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const before = validateConfig(raw);
  if (!before.ok || !isRecord(raw)) {
    return {
      ok: false,
      reason: `${CONFIG_FILE} が検証に通りません: ${before.ok ? "" : before.problems.join("。")}`,
    };
  }
  const check = isRecord(raw.check) ? raw.check : {};
  const commands = stringList(check.commands) ?? [];
  const addedCheck =
    addCheck && !commands.some((c) => c.trim() === RULES_CHECK_COMMAND)
      ? RULES_CHECK_COMMAND
      : null;
  const existing = stringList(raw.protectedPaths) ?? [];
  const addedProtectedPaths = protectedPaths.filter((path) => {
    const normalized = normalizeRelativePath(path);
    return !existing.some(
      (e) => normalizeRelativePath(e) === normalized && e.endsWith("/") === path.endsWith("/"),
    );
  });
  const change = { addedCheck, addedProtectedPaths };
  if (addedCheck === null && addedProtectedPaths.length === 0)
    return { ok: true, text: null, change };
  const next: Record<string, unknown> = { ...raw };
  if (addedCheck !== null) next.check = { ...check, commands: [...commands, addedCheck] };
  if (addedProtectedPaths.length > 0) next.protectedPaths = [...existing, ...addedProtectedPaths];
  const after = validateConfig(next);
  if (!after.ok) {
    return {
      ok: false,
      reason: `足した後の ${CONFIG_FILE} が検証に通りません: ${after.problems.join("。")}`,
    };
  }
  return { ok: true, text: `${JSON.stringify(next, null, 2)}\n`, change };
}

/** 事例の正しい振り分け（ルールの ID と種類） */
export type ExpectedSorting = { readonly id: string; readonly kind: RuleKind };

/** 振り分けを正しい振り分けと比べる。機械と判断の 2 つに分けた当たりと、種類まで合った当たりを数える */
export function scoreSorting(
  sorted: readonly SortedRule[],
  expected: readonly ExpectedSorting[],
): {
  readonly total: number;
  readonly sideMatched: number;
  readonly kindMatched: number;
  readonly misses: readonly { id: string; expected: RuleKind; actual: RuleKind | null }[];
} {
  let sideMatched = 0;
  let kindMatched = 0;
  const misses: { id: string; expected: RuleKind; actual: RuleKind | null }[] = [];
  for (const e of expected) {
    const actual = sorted.find((s) => s.id === e.id)?.kind ?? null;
    if (actual !== null && MACHINE_KINDS.includes(actual) === MACHINE_KINDS.includes(e.kind))
      sideMatched++;
    if (actual === e.kind) kindMatched++;
    else misses.push({ id: e.id, expected: e.kind, actual });
  }
  return { total: expected.length, sideMatched, kindMatched, misses };
}

/** PR に載せる、書いたファイル */
export type RulesFile = {
  readonly path: string;
  readonly placement: "create" | "updated" | "unchanged" | "removed";
};

export type RulesPullRequestInput = {
  readonly projectPath: string;
  readonly proposal: RuleProposal;
  readonly files: readonly RulesFile[];
  readonly configChange: ConfigChange;
  /** いまのコード（ベースのブランチ）で、採用したチェックに当たった違反 */
  readonly existingViolations: readonly Violation[];
  readonly base: { readonly branch: string; readonly commit: string };
  readonly claudeCostUsd: number;
  /** 整形の結果（なければ null） */
  readonly formatNote: string | null;
};

const PLACEMENT_LABELS: Readonly<Record<RulesFile["placement"], string>> = {
  create: "新しく置いた",
  updated: "作り直した",
  unchanged: "変わらない",
  removed: "消した（チェックがなくなった）",
};

function inProject(projectPath: string, file: string): string {
  return projectPath === "." ? file : posix.join(projectPath, file);
}

function exampleLines(p: ProposedRule): string[] {
  const examples = p.sorted.examples;
  if (examples === null) return [];
  const results = p.verification.results;
  const lines: string[] = [];
  for (const expected of ["pass", "fail"] as const) {
    for (const example of examples[expected]) {
      const result = results.find((r) => r.example === example);
      const mark =
        result === undefined
          ? "（動かしていない）"
          : result.ok
            ? `✅ ${result.detail}`
            : `❌ ${result.detail}`;
      lines.push(
        `- ${expected === "pass" ? "通る例" : "落ちる例"} \`${cell(example.path)}\` ${mark}`,
      );
      if (example.content !== "") lines.push("", fence(example.content), "");
    }
  }
  return lines;
}

function proposalLines(p: ProposedRule, projectPath: string): string[] {
  const s = p.sorted;
  if (s.script !== null) {
    return [
      `自作のチェック（\`${inProject(projectPath, RULE_CHECKS_FILE)}\`）: 対象 ${s.script.files.map((f) => `\`${cell(f)}\``).join("・")}${s.script.exclude.length === 0 ? "" : `、除く ${s.script.exclude.map((f) => `\`${cell(f)}\``).join("・")}`}、${s.script.forbid !== null ? `当たれば違反 \`${cell(s.script.forbid)}\`` : `当たらなければ違反 \`${cell(s.script.require ?? "")}\``}、説明「${cell(s.script.message)}」`,
    ];
  }
  if (s.hook !== null) {
    return [
      `保護されたパス（\`${inProject(projectPath, CONFIG_FILE)}\` の protectedPaths）: ${s.hook.protectedPaths.map((f) => `\`${cell(f)}\``).join("・")}`,
    ];
  }
  if (s.linter !== null) {
    return [
      `リンターの設定（**入れていない。人が確かめて入れる**）: ${cell(s.linter.tool)} の \`${cell(s.linter.file)}\` の \`${cell(s.linter.setting)}\` に \`${cell(s.linter.value)}\``,
    ];
  }
  if (s.skill !== null) return [`スキルの項目: ${cell(s.skill.instruction)}`];
  if (s.checklist !== null) {
    return [
      `信頼性チェックリスト: きっかけ ${s.checklist.triggers.map((t) => `\`${cell(t)}\``).join("・")}、確かめる内容「${cell(s.checklist.check)}」`,
    ];
  }
  return [];
}

const STATUS_LABELS: Readonly<Record<RuleVerification["status"], string>> = {
  verified: "例のとおりに効いた（採用）",
  failed: "例のとおりにならない（**採用しない**）",
  not_run: "例は動かしていない",
};

export function formatRulesPullRequestBody(input: RulesPullRequestInput): string {
  const { proposal, projectPath } = input;
  const machine = proposal.rules.filter((p) => MACHINE_KINDS.includes(p.sorted.kind));
  const judgment = proposal.rules.filter((p) => !MACHINE_KINDS.includes(p.sorted.kind));
  const sections = [
    "## Okloom のルール変換：機械で判定できるものと判断が要るものの振り分け",
    "",
    `\`okloom rules --run\` が \`${inProject(projectPath, RULES_FILE)}\` から作った PR です。**自動ではマージしません**。振り分けと理由、チェックと例を人が確かめて、マージするかを決めてください。マージするまで、チェック・hook・スキルは効きません。`,
    "",
    `ベース: \`${input.base.branch}\`（${input.base.commit.slice(0, 12)}）。claude の費用: $${input.claudeCostUsd.toFixed(2)}`,
    "",
  ];
  if (input.existingViolations.length > 0) {
    sections.push(
      "> [!WARNING]",
      `> **いまのコードに、採用したチェックの違反が ${input.existingViolations.length} 件あります**（下の「いまのコードの違反」）。このままマージすると check に落ちます。コードを直すか、チェックの対象を絞ってからマージしてください。`,
      "",
    );
  }
  sections.push(
    "### 振り分け",
    "",
    "| ルール | 振り分け | 理由 | 例 |",
    "|---|---|---|---|",
    ...proposal.rules.map(
      (p) =>
        `| ${p.rule.id}：${cell(firstLine(p.rule.text))} | ${KIND_LABELS[p.sorted.kind]} | ${cell(p.sorted.reason)} | ${MACHINE_KINDS.includes(p.sorted.kind) ? STATUS_LABELS[p.verification.status] : "—"} |`,
    ),
    "",
    `機械で判定できる ${machine.length} 件、判断が要る ${judgment.length} 件。`,
    "",
    "### 承認すると効くもの",
    "",
    "| ファイル | 置き方 |",
    "|---|---|",
    ...input.files.map(
      (f) => `| \`${cell(inProject(projectPath, f.path))}\` | ${PLACEMENT_LABELS[f.placement]} |`,
    ),
    "",
  );
  const config = input.configChange;
  if (config.addedCheck !== null || config.addedProtectedPaths.length > 0) {
    sections.push(
      `設定（\`${inProject(projectPath, CONFIG_FILE)}\`）に足したもの（すでにある値は変えていない）:`,
      ...(config.addedCheck === null ? [] : [`- check に \`${config.addedCheck}\``]),
      ...config.addedProtectedPaths.map((p) => `- protectedPaths に \`${cell(p)}\``),
      "",
    );
  }
  if (input.formatNote !== null) sections.push(input.formatNote, "");
  sections.push(
    "保護されたパスは足すだけで、ルールを消しても Okloom は消さない。要らなくなったら人が消す。",
    "",
    "### ルールごとの案と例",
    "",
  );
  for (const p of proposal.rules) {
    sections.push(
      `#### ${p.rule.id}（${KIND_LABELS[p.sorted.kind]}）`,
      "",
      fence(p.rule.text),
      "",
      `理由: ${p.sorted.reason}`,
      "",
      ...proposalLines(p, projectPath),
      "",
    );
    if (MACHINE_KINDS.includes(p.sorted.kind)) {
      sections.push(
        `例: ${STATUS_LABELS[p.verification.status]}`,
        "",
        ...p.verification.problems.map((problem) => `- ❌ ${problem}`),
        ...exampleLines(p),
        "",
      );
    }
  }
  if (input.existingViolations.length > 0) {
    sections.push(
      "### いまのコードの違反",
      "",
      fence(
        input.existingViolations
          .slice(0, 50)
          .map((v) => `${v.path}${v.line === null ? "" : `:${v.line}`}: [${v.id}] ${v.message}`)
          .join("\n") +
          (input.existingViolations.length > 50
            ? `\n…ほかに ${input.existingViolations.length - 50} 件`
            : ""),
      ),
      "",
    );
  }
  sections.push(
    "### 人が確かめるべき点",
    "",
    "- [ ] 振り分け（機械で判定できるか、判断が要るか）と理由が、ルールの意図に合っている",
    "- [ ] 自作のチェックの対象（glob）と正規表現が、広すぎず狭すぎない（例は Okloom が動かして確かめたが、例そのものが妥当かは人が見る）",
    "- [ ] 保護されたパスが、作業役に変えさせてはいけない場所だけを指している",
    "- [ ] リンターの設定の案（入れていない）を入れるか決め、入れるなら設定ファイルに足す",
    "- [ ] スキルと信頼性チェックリストの文が、ルールの意図を変えていない",
    ...(proposal.rejected.length > 0
      ? [
          `- [ ] 例のとおりにならず採用しなかったルール（${proposal.rejected.map((p) => p.rule.id).join("・")}）を、ルールの書き方を直して作り直すか決める`,
        ]
      : []),
    "",
    "🤖 Generated by Okloom（`okloom rules --run`）",
  );
  return clip(sections.join("\n"), PR_BODY_MAX_CHARS);
}
