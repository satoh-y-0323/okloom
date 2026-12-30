/**
 * 画面に表示されない文字の並びと、文字の向きを変えて見た目をごまかす文字を見つける（docs/decisions.md「#481」）。
 *
 * 範囲と例外は、出典付きのデータ `packages/cli/packs/common/hidden-characters.json` に置く。ここは、文の中の並びから止めるものを
 * 決めるだけで、ファイルの種類や言語では分けない。止めるもの（1 行の中で見る）：
 * - 表示されない文字が 2 つ以上続く。種類が混ざっても、間に空白だけがあっても、続いているとみなす。空白をはさむときの数え方は
 *   データの exceptions.spaced
 * - 1 つだけでも、タグ文字・文字の向きを変える文字
 * - 1 つだけでも、行の先頭・空白・ASCII の文字のすぐ後にある、異体字セレクターとハングルの埋め草の文字
 *
 * 公式の表にある並び（絵文字・数字のキー・旗など）と、ファイルの先頭の BOM は止めない
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const HIDDEN_CHARACTERS_FILE = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "packs",
  "common",
  "hidden-characters.json",
);

export type HiddenCharacterData = {
  readonly groups: readonly {
    readonly id: string;
    readonly name: string;
    readonly ranges: readonly string[];
    readonly single: "always" | "unattached" | "allowed";
  }[];
  readonly blanks: readonly string[];
  readonly exceptions: {
    readonly attached: readonly {
      readonly bases: readonly string[];
      readonly marks: readonly string[];
    }[];
    readonly pairs: readonly {
      readonly first: readonly string[];
      readonly second: readonly string[];
    }[];
    readonly flags: readonly string[];
    readonly spaced: {
      readonly attached: readonly string[];
      readonly marks: readonly string[];
      readonly min: number;
    };
  };
  readonly sources: readonly {
    readonly url: string;
    readonly title: string;
    readonly retrievedAt: string;
  }[];
};

export const HIDDEN_CHARACTER_DATA = JSON.parse(
  readFileSync(HIDDEN_CHARACTERS_FILE, "utf8"),
) as HiddenCharacterData;

/** 範囲（`FE00-FE0F`・`3164`）を、正規表現の文字の集まりの中身にする */
const classOf = (ranges: readonly string[]): string =>
  ranges.map((range) => range.replace(/[0-9A-F]+/g, (hex) => `\\u{${hex}}`)).join("");
const oneOf = (ranges: readonly string[]): RegExp => new RegExp(`^[${classOf(ranges)}]$`, "u");

const { groups, blanks, exceptions } = HIDDEN_CHARACTER_DATA;
const INVISIBLE = classOf(groups.flatMap((group) => group.ranges));
const BLANK = `\\s${classOf(blanks)}`;
const GROUPS = groups.map((group) => ({ ...group, has: oneOf(group.ranges) }));
const ATTACHED = exceptions.attached.map(({ bases, marks }) => ({
  bases: oneOf(bases),
  marks: oneOf(marks),
}));
const PAIRS = exceptions.pairs.map(({ first, second }) => ({
  first: oneOf(first),
  second: oneOf(second),
}));
const SPACED = {
  attached: oneOf(exceptions.spaced.attached),
  marks: oneOf(exceptions.spaced.marks),
  min: exceptions.spaced.min,
};
const FLAGS = exceptions.flags.map((codes) =>
  codes.replace(/[0-9A-F]+ ?/g, (c) => `\\u{${c.trim()}}`),
);
/** 旗の絵文字か、表示されない文字 1 つ */
const TOKEN = new RegExp([...FLAGS, `[${INVISIBLE}]`].join("|"), "gu");
const HAS_INVISIBLE = new RegExp(`[${INVISIBLE}]`, "u");
const ONLY_BLANK = new RegExp(`^[${BLANK}]*$`, "u");
/** 表示されない文字が付く相手にならないもの：空白と ASCII の文字 */
const NOT_A_BASE = new RegExp(`^[${BLANK}\\u{0}-\\u{7F}]$`, "u");

/** 見つけた並び 1 つ。見えない文字そのものは持たない */
export type HiddenRun = {
  /** 種類の名前（混ざっていれば、出てきた順） */
  readonly kinds: readonly string[];
  /** 文字の番号（`U+FE01` の形。重ねずに、出てきた順に MAX_CODES まで） */
  readonly codes: readonly string[];
  /** 続いている数（間の空白は数えない） */
  readonly count: number;
};

/** 1 つの並びについて示す、文字の番号の数の上限 */
const MAX_CODES = 5;
/** 1 つの文かファイルについて示す、並びの数の上限 */
export const MAX_FOUND = 20;

type Token = { readonly char: string; readonly at: number };

/** 続いている並び。長くても場所を取らないよう、頭の 2 つと集計だけを持つ */
type Run = {
  readonly first: Token;
  second: Token | null;
  end: number;
  count: number;
  /** 間に何もはさまずに続く所があるか */
  adjacent: boolean;
  /** 1 つだけでも止めるものがあるか */
  forced: boolean;
  /** 空白をはさむ並びとして数えるもの（データの exceptions.spaced） */
  spaced: number;
  onlyMarks: boolean;
  readonly chars: Set<string>;
  readonly kinds: Set<string>;
};

const codeOf = (char: string): string =>
  `U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}`;

/** at の直前の 1 文字。行の先頭なら空文字 */
function before(line: string, at: number): string {
  const low = line.charCodeAt(at - 1);
  const pair = at >= 2 && low >= 0xdc00 && low <= 0xdfff;
  return line.slice(Math.max(0, at - (pair ? 2 : 1)), at);
}

/** 付く相手の文字がない所にあるか */
function unattached(line: string, { char, at }: Token): boolean {
  const base = before(line, at);
  if (base !== "" && !NOT_A_BASE.test(base)) return false;
  return !ATTACHED.some(({ bases, marks }) => bases.test(base) && marks.test(char));
}

const groupOf = (char: string) => GROUPS.find((group) => group.has.test(char));

/** 続いている並びを止めるか。runsOnly なら、1 つだけのものは止めない */
function stops(line: string, run: Run, runsOnly: boolean): boolean {
  const { first, second, count, end } = run;
  if (run.forced && !runsOnly) return true;
  if (second === null) return false;
  if (!run.adjacent) return run.spaced >= (run.onlyMarks ? SPACED.min : 2);
  // 公式の並びは、間に何もはさまず、後ろに見える文字がある
  return !(
    count === 2 &&
    first.at + first.char.length === second.at &&
    end < line.length &&
    !NOT_A_BASE.test(String.fromCodePoint(line.codePointAt(end) ?? 0)) &&
    PAIRS.some((pair) => pair.first.test(first.char) && pair.second.test(second.char))
  );
}

/** 1 行の中の、止める並び */
function* runsIn(line: string, runsOnly = false): Generator<Run> {
  if (!HAS_INVISIBLE.test(line)) return;
  let run: Run | null = null;
  for (const { 0: char, index: at } of line.matchAll(TOKEN)) {
    // 旗の絵文字は、見える文字
    const visible = char.length > 2;
    if (run !== null && (visible || !ONLY_BLANK.test(line.slice(run.end, at)))) {
      if (stops(line, run, runsOnly)) yield run;
      run = null;
    }
    if (visible) continue;
    const token = { char, at };
    const adjacent = run !== null && run.end === at;
    run ??= {
      first: token,
      second: null,
      end: at,
      count: 0,
      adjacent: false,
      forced: false,
      spaced: 0,
      onlyMarks: true,
      chars: new Set(),
      kinds: new Set(),
    };
    const group = groupOf(char);
    const loose = !adjacent && unattached(line, token);
    run.adjacent ||= adjacent;
    run.forced ||= group?.single === "always" || (group?.single === "unattached" && loose);
    if (adjacent || loose || !SPACED.attached.test(char)) {
      run.spaced++;
      run.onlyMarks &&= SPACED.marks.test(char);
    }
    if (run.count === 1) run.second = token;
    run.count++;
    run.end = at + char.length;
    if (run.chars.size < MAX_CODES) run.chars.add(char);
    run.kinds.add(group?.name ?? "");
  }
  if (run !== null && stops(line, run, runsOnly)) yield run;
}

/** 1 行の中の、止めるもの。頭から max 個まで。runsOnly なら、続いている並びだけ */
export function hiddenInLine(line: string, max: number, runsOnly = false): HiddenRun[] {
  const found: HiddenRun[] = [];
  if (max <= 0) return found;
  for (const run of runsIn(line, runsOnly)) {
    found.push({ kinds: [...run.kinds], codes: [...run.chars].map(codeOf), count: run.count });
    if (found.length >= max) break;
  }
  return found;
}

/** 文を行に分ける。先頭の BOM と、行の終わりの CR は除く */
export const linesOf = (text: string): string[] =>
  (text.startsWith("\ufeff") ? text.slice(1) : text)
    .split("\n")
    .map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));

/** 文の中の、止めるものと行（1 から）。頭から max 個まで */
export function hiddenInText(
  text: string,
  max = MAX_FOUND,
): (HiddenRun & { readonly line: number })[] {
  const found: (HiddenRun & { readonly line: number })[] = [];
  if (!HAS_INVISIBLE.test(text)) return found;
  for (const [index, line] of linesOf(text).entries()) {
    for (const run of hiddenInLine(line, max - found.length)) {
      found.push({ line: index + 1, ...run });
    }
    if (found.length >= max) break;
  }
  return found;
}

/** `異体字セレクター（U+FE01・U+FE02 ほか）が 12 個` の形 */
export function formatHiddenRun({ kinds, codes, count }: HiddenRun): string {
  const more = codes.length === MAX_CODES && count > MAX_CODES ? " ほか" : "";
  return `${kinds.join("・")}（${codes.join("・")}${more}）が ${count} 個`;
}

/** 止めるものだけを、文字の番号の表記に置き換えた文。1 つずつ使う、ふつうの使い方はそのまま残す */
export function showHidden(text: string): string {
  if (!HAS_INVISIBLE.test(text)) return text;
  return text
    .split("\n")
    .map((line) => {
      let out = "";
      let at = 0;
      for (const run of runsIn(line)) {
        const codes = [...run.chars].map(codeOf).join("・");
        out += `${line.slice(at, run.first.at)}[${codes}${run.count === 1 ? "" : ` など、見えない文字 ${run.count} 個`}]`;
        at = run.end;
      }
      return out + line.slice(at);
    })
    .join("\n");
}

/** 幅のない空白のうち、隣に表示されない文字のないものを除く（outgoing.ts が入れたもの。`<` の後は残す） */
const LONE_SPACE = new RegExp(`(?<![<${INVISIBLE}])\\u{200B}(?![${INVISIBLE}])`, "gu");
export const withoutLoneSpaces = (text: string): string => text.replace(LONE_SPACE, "");

/** 要るときの書き方と、直し方の案内 */
export const HIDDEN_CHARACTERS_ADVICE =
  "画面にも差分にも空白としてしか見えない所に、プログラムや指示を隠せます。要らなければ消してください。テストなどで本当に要るときは、文字をそのまま置かず、`\\u202e` のようなエスケープで書けば止まりません";

/** 取り込む文（Issue の題名・本文・答えのコメント） */
export type IncomingText = { readonly where: string; readonly text: string };

/** 取り込む文にある、止めるもの。1 つずつの行にする。なければ空 */
export const hiddenInIncoming = (texts: readonly IncomingText[]): string[] =>
  texts.flatMap(({ where, text }) =>
    hiddenInText(text).map((run) => `${where}の ${run.line} 行目：${formatHiddenRun(run)}`),
  );

/** 見えない文字のある Issue を取り込まないときのコメント */
export function hiddenIssueComment(found: readonly string[], label: string): string {
  return `Okloom はこの Issue を取り込まず、人に回しました（\`${label}\`）。取り込む文に、画面に表示されない文字の並びか、文字の向きを変える文字があります。

${found.map((line) => `- ${line}`).join("\n")}

ほかの文書から貼った文に混ざることもあります。何が入っているかを確かめ、その文字を消して書き直してから、\`${label}\` を外してください。コメントにあるなら、新しく書き足すだけでは進まないので、元のコメントを編集するか消してください。文字のことを説明するときは、\`U+202E\` のように番号で書けば止まりません。`;
}
