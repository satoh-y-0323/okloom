// Bash と PowerShell のコマンドの文字列から、ファイルを書き換えうるパス（書き込み先）と、動かすコマンドの名前と引数を
// 取り出す。PreToolUse hook と、トレースの検査（packages/cli/src/ の写し）が使う（コマンドは、作業役に許さないコマンドの判定に使う。docs/decisions.md の M2 #58）。
//
// シェルを動かさずに字句だけを見るので、判定できる範囲には限りがある（docs/decisions.md の M1 #27）。
// 見るもの：リダイレクト、ファイルを書き換える代表的なコマンド（rm・mv・cp・sed -i・tee・git rm など）、
// cd による作業ディレクトリの移動、bash -c・eval・$(...)・バッククォートの中身、heredoc、
// node -e などのインラインのコードの中の文字列。
// 迷うときは広く取る：展開できない変数やコマンドの置き換えは「どんな文字列にもなりうる」として、
// ワイルドカード（ANY）で表す。書き込み先の照合（pre-tool-use-hook.ts）は、ワイルドカードが当たりうるなら止める。
// ただし同じ呼び出しの `$(mktemp ...)` の値は、一時ディレクトリの下の新しい場所として読む（M3 #106）。
// hook の環境で展開できない一時ディレクトリの変数（`$TMPDIR/…`・`$env:TEMP\…` など）も、パスの先頭にあれば
// 同じ一時ディレクトリの下として読む（#268）。
// あわせて、中身を読みうるパス（中身を読まないコマンドを除く引数・入力のリダイレクト・インラインのコードの文字列）も
// 取り出す。PreToolUse hook が秘密らしいファイルの読み取りを止めるのに使う（M5 #179）。

import { isAbsolute } from "node:path";
import {
  ANY_NAMES,
  braceFormCount,
  braceListOverflows,
  expandBraces,
  isSecretSafeCommand,
  secretPathCandidates,
  withoutBraces,
} from "./config.ts";
import { npxCall } from "./production-commands.ts";
import type { ReadPlaces } from "./secret-files.ts";
import { callShape, inPlaceScripts, searchesWorkTree, textArguments } from "./text-arguments.ts";

/** 展開できない部分。`/` を含むどんな文字列にもなりうる。 */
export const ANY = "\u0000";

/**
 * mktemp が使う一時ディレクトリ（環境変数 TMPDIR か /tmp）。同じ呼び出しで TMPDIR を書き換えうるかは
 * コマンドをすべて読んでからわかるので、解析の後で決める（settleMktemp）。
 */
const TMPDIR_BASE = "\u0001";
/** `$(mktemp ...)` の値の始まりと終わり。mktemp が失敗して空の文字列になったときも考えるために印を付ける。 */
const MKTEMP_START = "\u0002";
const MKTEMP_END = "\u0003";
/**
 * hook の環境に値のない一時ディレクトリの変数（TEMP_VARIABLES）の値（#268）。語の終わりで、パスの先頭にあって
 * すぐ後に `/` か `\` が続くなら一時ディレクトリ（mktemp の値と同じ印）に、ほかは ANY に直す（settleTempVariable）。
 */
const TEMP_VARIABLE = "\u0004";
/** 一時ディレクトリの変数の名前（#268）。PowerShell の `$env:` は大文字小文字を区別しない。 */
const TEMP_VARIABLES = ["TMPDIR", "TEMP", "TMP"];
/** 解析の中で使う印。コマンドの文字列にこれらが入っていたら、印と見分けられないので何にでもなりうるとする。 */
function hasMark(text: string): boolean {
  return [ANY, TMPDIR_BASE, MKTEMP_START, MKTEMP_END, TEMP_VARIABLE].some((mark) =>
    text.includes(mark),
  );
}

/**
 * 語の中の一時ディレクトリの変数の値を直す（#268）。語の先頭にあり、すぐ後に `/` か `\` が続く 1 つだけなら、
 * mktemp の値と同じ「一時ディレクトリ（空のときも考える）」の印にする。ほかは何にでもなりうるとする。
 */
function settleTempVariable(text: string): string {
  if (!text.includes(TEMP_VARIABLE)) return text;
  const rest = text.slice(TEMP_VARIABLE.length);
  if (text.startsWith(TEMP_VARIABLE) && /^[\\/]/.test(rest) && !rest.includes(TEMP_VARIABLE)) {
    return MKTEMP_START + TMPDIR_BASE + MKTEMP_END + rest;
  }
  return text.replaceAll(TEMP_VARIABLE, ANY);
}

/** 解析の中だけで使う印を、人に見せる文のために `…` にする */
export function withoutMarks(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: 印は制御文字
  return text.replace(/[\u0000-\u0004]+/g, "…");
}

export type WriteTarget = {
  /** 書き換えうるパス。`*`・`?`・`[` はグロブ、ANY は何にでもなりうる部分。 */
  readonly path: string;
  /** 相対パスの基準のディレクトリ（cd を反映したもの）。 */
  readonly cwd: string;
  /** どこで見つけたか（止める理由に載せる）。 */
  readonly source: string;
  /**
   * インラインのコードの文字列リテラルのように、書き込み先かどうかわからない候補。
   * 守る場所の中を指すときだけ止め、守る場所を含むディレクトリ（`"/"`・`"."` など）では止めない。
   */
  readonly candidate?: true;
};

/**
 * 中身を読みうるパス（M5 #179。秘密らしいファイルの読み取りを止めるのに使う）。コマンドの引数（中身を読まないコマンド
 * を除く）・入力のリダイレクト（`<`）・インラインのコードの文字列。パスかどうかは見分けない
 */
export type ReadTarget = {
  readonly path: string;
  /** 相対パスの基準のディレクトリ（cd を反映したもの）。 */
  readonly cwd: string;
  /** どこで見つけたか（コマンドの名前・入力のリダイレクトなど）。 */
  readonly source: string;
  /**
   * 絞り込み（`*.json` など）が読みうる場所の材料（#485）。コマンドの引数だけに付ける。場所を決められないもの（コードの中の
   * 文字列・標準入力から場所を受け取るコマンド・ディスクにない中身も出す git のコマンドなど）には付けない
   */
  readonly places?: ReadPlaces;
};

/** 動かすコマンド 1 つ（前に付くラッパーを外したもの）。名前は小文字で、パスと `.exe` などを落とす。 */
export type CommandUse = {
  readonly name: string;
  readonly args: readonly string[];
  /** 動かすディレクトリ（cd を追ったもの）。どの git のリポジトリの設定を変えるかの判定に使う（#349） */
  readonly cwd: string;
};

export type AnalyzeOptions = {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly home: string;
  /** win32 なら Git Bash の `/c/...` を `C:/...` に読み替える。 */
  readonly platform: string;
};

type Token =
  | {
      readonly kind: "word";
      readonly text: string;
      readonly splits: boolean;
      readonly braces: boolean;
      readonly expands: boolean;
    }
  | { readonly kind: "sep"; readonly pipe?: true }
  | { readonly kind: "redirect"; readonly target: string; readonly op: string }
  | { readonly kind: "heredoc"; readonly doc: { body: string } };

type SimpleCommand = {
  readonly words: string[];
  /** words と同じ並びで、その語が複数の引数に割れうるか。PowerShell では空（#462） */
  readonly splits: boolean[];
  /** words と同じ並びで、シェルが展開する波かっこ（引用符の外のもの）があるか。PowerShell では空（#462） */
  readonly braces: boolean[];
  /** 値の分かる変数で展開した語があるか。値は、同じ呼び出しの中で変わりうる（#485） */
  expands: boolean;
  readonly redirects: { readonly target: string; readonly op: string }[];
  /** 入力のリダイレクト（`<`）のファイル */
  readonly inputs: string[];
  readonly heredocs: { body: string }[];
  /** 前のコマンドの出力を受け取るか（`|` の後ろ）。PowerShell ではいつも false */
  readonly piped: boolean;
  /** PowerShell の `|` の後ろか。読む場所を、前のコマンドの出力から受け取れる（#485） */
  readonly pipeline?: true;
};

/** 何回まで入れ子（bash -c の中の bash -c など）を読むか。超えたら中身を ANY として扱う。 */
const MAX_DEPTH = 8;

/** `*`・`?`・`[` か ANY を含むか。 */
function hasWildcardChar(text: string): boolean {
  return /[*?[]/.test(text) || text.includes(ANY);
}

// ---------------------------------------------------------------------------------------------
// Bash の字句解析

type BashLexed = {
  readonly commands: SimpleCommand[];
  readonly substitutions: string[];
  /** 引用符とかっこがすべて閉じているか */
  readonly complete: boolean;
};

/** 1 つの呼び出しで、変数を展開してよい文字数の合計（入れ子の中も合わせる）。超えたら例外にする（hook は止め、トレースの検査は粗く数える） */
const MAX_EXPANDED = 100_000;

/**
 * 1 つの呼び出しで照らす、波かっこを展開した語の大きさの合計（1 語は、文字数に 100 を足して数える）。超えたら、シェルが展開する
 * ものは例外にし、引用符の中のものは展開せずに照らす（settleBraces）
 */
const MAX_BRACE_FORMS_SIZE = 1_000_000;

/**
 * 呼び出し全体で展開した、変数の文字数（MAX_EXPANDED）と、シェルが展開する波かっこの大きさ（MAX_BRACE_FORMS_SIZE）。repeats は、
 * 同じ cd を何回も動かしうる所（繰り返しと関数）の深さ
 */
type Expansion = { expanded: number; braces: number; repeats: number };

/** 波かっこを展開した語の大きさ */
const braceSize = (word: string): number => {
  const forms = braceFormCount(word);
  return forms > 1 ? forms * (word.length + 100) : 0;
};

/** シェルが展開する波かっこの大きさを足す */
function countShellBraces(state: Expansion, word: string): void {
  state.braces += braceSize(word);
  if (state.braces > MAX_BRACE_FORMS_SIZE)
    throw new Error("波かっこの展開が多すぎて、コマンドを読めません");
}

function lexBash(
  src: string,
  lookup: (name: string) => string | undefined,
  state: Expansion,
): BashLexed {
  const tokens: Token[] = [];
  const substitutions: string[] = [];
  const vars = new Map<string, string>();
  const pendingHeredocs: { delimiter: string; strip: boolean; doc: { body: string } }[] = [];
  let word: string | null = null;
  // 引用符の外にワイルドカードがある語は、複数の引数に割れうる（変数などの展開は callShape が見る）
  let splits = false;
  let braces = false;
  let expands = false;
  // 語が `--名前=` で始まるか（最初の `=` で決める）
  let named: boolean | undefined;
  let complete = true;
  let atCommandStart = true;
  let pendingRedirect: string | null = null;
  let pendingHeredoc: { strip: boolean } | null = null;
  let i = 0;

  const expandVar = (name: string): string => {
    const value =
      vars.get(name) ?? lookup(name) ?? (TEMP_VARIABLES.includes(name) ? TEMP_VARIABLE : ANY);
    if (value !== ANY) expands = true;
    state.expanded += value.length;
    if (state.expanded > MAX_EXPANDED)
      throw new Error("変数の展開が大きすぎて、コマンドを読めません");
    return value;
  };

  /** コマンドの置き換え `$(...)`・バッククォートの値。mktemp だけを動かす形なら作る場所、ほかは ANY。 */
  const substitutionValue = (inner: string): string => {
    // 中にさらに置き換えがあれば読まない（読んでも ANY になる）
    if (!/^\s*mktemp(\s|$)/.test(inner) || /\$\(|`|[<>]\(/.test(inner)) return ANY;
    const lexed = lexBash(inner, (name) => vars.get(name) ?? lookup(name), state);
    const command = lexed.commands[0];
    if (
      lexed.commands.length !== 1 ||
      lexed.substitutions.length > 0 ||
      command === undefined ||
      command.heredocs.length > 0 ||
      command.redirects.some((redirect) => redirect.target !== "/dev/null") ||
      command.words[0] !== "mktemp"
    )
      return ANY;
    const place = mktempPlace(command.words.slice(1));
    // 相対パスのテンプレートは、置き換えを読んだ時点の作業ディレクトリ（cd の後かもしれない）がわからない
    if (place === undefined || place.relative) return ANY;
    return MKTEMP_START + place.path + MKTEMP_END;
  };

  const endWord = () => {
    if (word === null) return;
    const text = settleTempVariable(word);
    const [wordSplits, wordBraces, wordExpands] = [splits, braces, expands];
    word = null;
    splits = false;
    braces = false;
    expands = false;
    named = undefined;
    if (pendingHeredoc !== null) {
      const doc = { body: "" };
      pendingHeredocs.push({ delimiter: text, strip: pendingHeredoc.strip, doc });
      tokens.push({ kind: "heredoc", doc });
      pendingHeredoc = null;
      return;
    }
    if (pendingRedirect !== null) {
      tokens.push({ kind: "redirect", target: text, op: pendingRedirect });
      pendingRedirect = null;
      return;
    }
    const assignment = /^([A-Za-z_][A-Za-z0-9_]*)\+?=(.*)$/s.exec(text);
    if (atCommandStart && assignment?.[1] !== undefined) {
      vars.set(assignment[1], assignment[2] ?? "");
    } else {
      atCommandStart = false;
    }
    tokens.push({
      kind: "word",
      text,
      splits: wordSplits,
      braces: wordBraces,
      expands: wordExpands,
    });
  };
  const append = (text: string) => {
    word = (word ?? "") + text;
  };
  const separator = (pipe = false) => {
    endWord();
    pendingRedirect = null;
    tokens.push(pipe ? { kind: "sep", pipe } : { kind: "sep" });
    atCommandStart = true;
  };

  /** src[start] が開きかっこのとき、対応する閉じかっこの位置。見つからなければ末尾。 */
  const matchParen = (start: number): number => {
    let depth = 0;
    for (let j = start; j < src.length; j++) {
      const c = src[j];
      if (c === "\\") {
        j++;
      } else if (c === "'") {
        const end = src.indexOf("'", j + 1);
        j = end === -1 ? src.length : end;
      } else if (c === '"') {
        j = matchDoubleQuote(j);
      } else if (c === "(") {
        depth++;
      } else if (c === ")") {
        depth--;
        if (depth === 0) return j;
      }
    }
    return src.length;
  };
  const matchDoubleQuote = (start: number): number => {
    for (let j = start + 1; j < src.length; j++) {
      if (src[j] === "\\") j++;
      else if (src[j] === '"') return j;
    }
    return src.length;
  };
  const matchBacktick = (start: number): number => {
    for (let j = start + 1; j < src.length; j++) {
      if (src[j] === "\\") j++;
      else if (src[j] === "`") return j;
    }
    return src.length;
  };

  /** `$` で始まる展開を読み、展開した文字列と次の位置を返す。 */
  const readDollar = (start: number): [string, number] => {
    const next = src[start + 1];
    if (next === "(") {
      const end = matchParen(start + 1);
      if (end === src.length) complete = false;
      const inner = src.slice(start + 2, end);
      // $(( 算術 )) は数になるだけ。$( コマンド ) は中身もコマンドとして読む。
      if (inner.startsWith("(")) return [ANY, end + 1];
      substitutions.push(inner);
      return [substitutionValue(inner), end + 1];
    }
    if (next === "{") {
      const end = src.indexOf("}", start + 2);
      if (end === -1) complete = false;
      const inner = src.slice(start + 2, end === -1 ? src.length : end);
      const name = /^[A-Za-z_][A-Za-z0-9_]*$/.test(inner) ? inner : null;
      return [name === null ? ANY : expandVar(name), end === -1 ? src.length : end + 1];
    }
    if (next === "'") {
      const end = src.indexOf("'", start + 2);
      if (end === -1) complete = false;
      return [
        src.slice(start + 2, end === -1 ? src.length : end),
        end === -1 ? src.length : end + 1,
      ];
    }
    const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(start + 1))?.[0];
    if (name !== undefined) return [expandVar(name), start + 1 + name.length];
    if (next !== undefined && /[0-9@*#?$!-]/.test(next)) return [ANY, start + 2];
    return ["$", start + 1];
  };

  /** 改行の後に、待っている heredoc の本文を読み飛ばす。i は改行の次を指す。 */
  const readHeredocBodies = () => {
    for (const heredoc of pendingHeredocs.splice(0)) {
      const lines: string[] = [];
      while (i < src.length) {
        const end = src.indexOf("\n", i);
        const line = src.slice(i, end === -1 ? src.length : end);
        i = end === -1 ? src.length : end + 1;
        const compared = heredoc.strip ? line.replace(/^\t+/, "") : line;
        if (compared.replace(/\r$/, "") === heredoc.delimiter) break;
        lines.push(line);
      }
      heredoc.doc.body = lines.join("\n");
    }
  };

  while (i < src.length) {
    const c = src[i] as string;
    if (c === " " || c === "\t" || c === "\r") {
      endWord();
      i++;
    } else if (c === "\n") {
      separator();
      i++;
      readHeredocBodies();
    } else if (c === "#" && word === null) {
      const end = src.indexOf("\n", i);
      i = end === -1 ? src.length : end;
    } else if (c === "\\") {
      if (src[i + 1] === "\n") i += 2;
      else {
        append(src[i + 1] ?? "");
        i += 2;
      }
    } else if (c === "'") {
      const end = src.indexOf("'", i + 1);
      if (end === -1) complete = false;
      append(src.slice(i + 1, end === -1 ? src.length : end));
      i = end === -1 ? src.length : end + 1;
    } else if (c === '"') {
      const end = matchDoubleQuote(i);
      if (end === src.length) complete = false;
      let j = i + 1;
      let text = "";
      while (j < end) {
        const d = src[j] as string;
        if (d === "\\" && /[$`"\\\n]/.test(src[j + 1] ?? "")) {
          if (src[j + 1] !== "\n") text += src[j + 1];
          j += 2;
        } else if (d === "$") {
          const [value, next] = readDollar(j);
          text += value;
          j = next;
        } else if (d === "`") {
          const close = Math.min(matchBacktick(j), end);
          substitutions.push(src.slice(j + 1, close));
          text += substitutionValue(src.slice(j + 1, close));
          j = close + 1;
        } else {
          text += d;
          j++;
        }
      }
      append(text);
      i = end + 1;
    } else if (c === "$") {
      const [value, next] = readDollar(i);
      append(value);
      i = next;
    } else if (c === "`") {
      const end = matchBacktick(i);
      if (end === src.length) complete = false;
      substitutions.push(src.slice(i + 1, end));
      append(substitutionValue(src.slice(i + 1, end)));
      i = end + 1;
    } else if (c === "~" && word === null && /^(\/|$|[\s;|&)])/.test(src.slice(i + 1, i + 2))) {
      append(lookup("HOME") ?? ANY);
      i++;
    } else if (c === ">" || c === "<" || (c === "&" && src[i + 1] === ">")) {
      // 直前の数字だけの語はファイル記述子の番号
      if (word !== null && /^[0-9]+$/.test(word)) word = null;
      endWord();
      const op = /^(&>>|&>|>>|>\||>&|>\(|<<<|<<-|<<|<>|<&|<\(|>|<)/.exec(src.slice(i))?.[0] ?? c;
      i += op.length;
      if (op === ">(" || op === "<(") {
        // プロセス置換。中身はコマンドとして読む。
        const end = matchParen(i - 1);
        if (end === src.length) complete = false;
        substitutions.push(src.slice(i, end));
        append(ANY);
        i = end + 1;
      } else if (op === "<<" || op === "<<-") {
        pendingHeredoc = { strip: op === "<<-" };
      } else if (op === ">&" || op === "<&") {
        // 2>&1 や >&- はファイル記述子の複製。>&file は stdout と stderr をファイルへ。
        const fd = /^\s*(?:[0-9]+|-)(?=$|[\s;|&)<>])/.exec(src.slice(i));
        if (fd !== null) i += fd[0].length;
        else if (op === ">&") pendingRedirect = op;
      } else if (op === "<" || op === "<<<") {
        pendingRedirect = op;
      } else {
        pendingRedirect = op;
      }
    } else if (c === "|" && src[i + 1] !== "|" && src[i - 1] !== "|") {
      separator(true);
      i += src[i + 1] === "&" ? 2 : 1;
    } else if (c === ";" || c === "|" || c === "&" || c === "(" || c === ")") {
      // 引用符の外の `名前()` は関数の定義（`a=()` は空の配列）
      if (
        c === "(" &&
        !(word as string | null)?.endsWith("=") &&
        /^\(\s*\)/.test(src.slice(i, i + 200))
      )
        state.repeats++;
      separator();
      i++;
    } else {
      // `--名前=` の後ろなら、割れたどの語も同じオプションのまま
      if (c === "=" && named === undefined) named = /^--[\w-]+$/.test(word ?? "");
      if (/[*?[]/.test(c) && named !== true) splits = true;
      if (c === "{") braces = true;
      append(c);
      i++;
    }
  }
  separator();

  const commands: SimpleCommand[] = [];
  const empty = (piped: boolean): SimpleCommand => ({
    words: [],
    splits: [],
    braces: [],
    expands: false,
    redirects: [],
    inputs: [],
    heredocs: [],
    piped,
  });
  let current = empty(false);
  for (const token of tokens) {
    if (token.kind === "sep") {
      const { words, redirects, inputs, heredocs } = current;
      if (words.length + redirects.length + inputs.length + heredocs.length > 0) {
        commands.push(current);
        current = empty(token.pipe === true);
      } else current = empty(token.pipe === true || current.piped);
    } else if (token.kind === "word") {
      // コマンドの名前の波かっこは、名前と引数に分かれる
      const names =
        token.braces &&
        /^$|^\w+=/.test(current.words.at(-1) ?? "") &&
        !braceListOverflows(token.text);
      if (names) countShellBraces(state, token.text);
      for (const form of names ? expandBraces(token.text) : [token.text]) {
        current.words.push(form);
        current.splits.push(token.splits);
        current.braces.push(token.braces);
      }
      if (token.expands) current.expands = true;
    } else if (token.kind === "redirect") {
      if (token.op === "<") current.inputs.push(token.target);
      // `<<<` の文字列は、heredoc の本文と同じく標準入力になる
      else if (token.op === "<<<") current.heredocs.push({ body: token.target });
      else current.redirects.push({ target: token.target, op: token.op });
    } else current.heredocs.push(token.doc);
  }
  return { commands, substitutions, complete };
}

// ---------------------------------------------------------------------------------------------
// PowerShell の字句解析（よく使う形だけ）

function lexPowerShell(src: string, lookup: (name: string) => string | undefined): BashLexed {
  const commands: SimpleCommand[] = [];
  const substitutions: string[] = [];
  const empty = (piped: boolean): SimpleCommand => ({
    words: [],
    splits: [],
    braces: [],
    expands: false,
    redirects: [],
    inputs: [],
    heredocs: [],
    piped,
  });
  let current = empty(false);
  let word: string | null = null;
  let pendingRedirect: string | null = null;
  let complete = true;
  let i = 0;

  const endWord = () => {
    if (word === null) return;
    const text = settleTempVariable(word);
    if (pendingRedirect !== null) {
      current.redirects.push({ target: text, op: pendingRedirect });
      pendingRedirect = null;
    } else {
      current.words.push(text);
    }
    word = null;
  };
  const separator = (pipeline = false) => {
    endWord();
    pendingRedirect = null;
    if (current.words.length + current.redirects.length > 0) commands.push(current);
    current = { ...empty(false), ...(pipeline ? { pipeline } : {}) };
  };
  const append = (text: string) => {
    word = (word ?? "") + text;
  };
  const matchParen = (start: number): number => {
    let depth = 0;
    for (let j = start; j < src.length; j++) {
      const c = src[j];
      if (c === "`") j++;
      else if (c === "'") {
        const end = src.indexOf("'", j + 1);
        j = end === -1 ? src.length : end;
      } else if (c === "(") depth++;
      else if (c === ")") {
        depth--;
        if (depth === 0) return j;
      }
    }
    return src.length;
  };
  const readVariable = (start: number): [string, number] => {
    if (src[start + 1] === "(") {
      const end = matchParen(start + 1);
      if (end === src.length) complete = false;
      substitutions.push(src.slice(start + 2, end));
      return [ANY, end + 1];
    }
    if (src[start + 1] === "{") {
      const end = src.indexOf("}", start + 2);
      return [ANY, end === -1 ? src.length : end + 1];
    }
    const name = /^(?:env:)?[A-Za-z_][A-Za-z0-9_]*/i.exec(src.slice(start + 1))?.[0];
    if (name === undefined) return ["$", start + 1];
    const lower = name.toLowerCase();
    const value = lower.startsWith("env:")
      ? lookup(name.slice(4))
      : lower === "home"
        ? lookup("HOME")
        : undefined;
    if (value !== undefined) current.expands = true;
    const temp = lower.startsWith("env:") && TEMP_VARIABLES.includes(name.slice(4).toUpperCase());
    return [value ?? (temp ? TEMP_VARIABLE : ANY), start + 1 + name.length];
  };

  while (i < src.length) {
    const c = src[i] as string;
    if (c === " " || c === "\t" || c === "\r") {
      endWord();
      i++;
    } else if (c === "\n" || c === ";" || c === "|" || c === "{" || c === "}") {
      separator(c === "|" && src[i - 1] !== "|" && src[i + 1] !== "|");
      i++;
    } else if (c === "&" && src[i + 1] === "&") {
      separator();
      i += 2;
    } else if (c === "<" && src[i + 1] === "#") {
      const end = src.indexOf("#>", i + 2);
      i = end === -1 ? src.length : end + 2;
    } else if (c === "#" && word === null) {
      const end = src.indexOf("\n", i);
      i = end === -1 ? src.length : end;
    } else if (c === "`") {
      append(src[i + 1] ?? "");
      i += 2;
    } else if (c === "'") {
      let j = i + 1;
      let text = "";
      while (j < src.length) {
        if (src[j] === "'" && src[j + 1] === "'") {
          text += "'";
          j += 2;
        } else if (src[j] === "'") break;
        else text += src[j++];
      }
      append(text);
      if (j >= src.length) complete = false;
      i = j + 1;
    } else if (c === '"') {
      let j = i + 1;
      let text = "";
      while (j < src.length && src[j] !== '"') {
        if (src[j] === "`") {
          text += src[j + 1] ?? "";
          j += 2;
        } else if (src[j] === "$") {
          const [value, next] = readVariable(j);
          text += value;
          j = next;
        } else text += src[j++];
      }
      append(text);
      if (j >= src.length) complete = false;
      i = j + 1;
    } else if (c === "$") {
      const [value, next] = readVariable(i);
      append(value);
      i = next;
    } else if (c === "(") {
      // (Join-Path a b) のような部分式。値は展開できないものとし、中身も別のコマンドとして読む。
      const end = matchParen(i);
      if (end === src.length) complete = false;
      substitutions.push(src.slice(i + 1, end));
      append(ANY);
      i = end + 1;
    } else if (c === ")") {
      separator();
      i++;
    } else if (c === ">" || (/[0-9*]/.test(c) && word === null && /^[0-9*]>/.test(src.slice(i)))) {
      endWord();
      const op = /^[0-9*]?>>?(&[0-9])?/.exec(src.slice(i))?.[0] ?? ">";
      i += op.length;
      if (!/&[0-9]$/.test(op)) pendingRedirect = op;
    } else {
      append(c);
      i++;
    }
  }
  separator();
  return { commands, substitutions, complete };
}

// ---------------------------------------------------------------------------------------------
// コマンドごとの書き込み先

/** 引数をすべて書き込み先とみなすコマンド（オプションは除く）。 */
const WRITE_ALL_OPERANDS = new Set([
  "rm",
  "rmdir",
  "unlink",
  "shred",
  "truncate",
  "touch",
  "tee",
  "mv",
  "chmod",
  "chown",
  "chgrp",
  "chattr",
  "setfacl",
  // PowerShell（小文字で比べる）
  "remove-item",
  "del",
  "erase",
  "rd",
  "ri",
  "set-content",
  "sc",
  "add-content",
  "ac",
  "clear-content",
  "clc",
  "clear-item",
  "cli",
  "out-file",
  "new-item",
  "ni",
  "rename-item",
  "ren",
  "rni",
  "move-item",
  "move",
  "mi",
  "tee-object",
  "set-itemproperty",
  "sp",
]);

/** 移す・名前を変えるコマンド。書き込み先は WRITE_ALL_OPERANDS のとおりすべての引数だが、移すもとは読み取りにも数える（M5 #179） */
const MOVES = new Set(["mv", "move-item", "move", "mi", "rename-item", "ren", "rni"]);

/** WRITE_DESTINATION のほかの、別の場所を指す名前を作るコマンド（リンク・ジャンクション・ドライブ） */
const LINKERS = new Set(["mklink", "new-item", "ni", "new-psdrive", "subst", "mount"]);

/** 最後の引数（または -t・--target-directory・-Destination の値）だけが書き込み先のコマンド。 */
const WRITE_DESTINATION = new Set(["cp", "install", "ln", "rsync", "copy-item", "copy", "cpi"]);

/** PowerShell で、値がパスではない引数。 */
const POWERSHELL_VALUE_PARAMS = new Set([
  "-value",
  "-encoding",
  "-itemtype",
  "-type",
  "-inputobject",
  "-filter",
  "-include",
  "-exclude",
  "-name",
  "-propertytype",
  "-stream",
]);

/** 前に付いても、後ろのコマンドを動かすだけのコマンド。 */
const WRAPPERS = new Set([
  "sudo",
  "doas",
  "env",
  "command",
  "builtin",
  "exec",
  "nohup",
  "nice",
  "ionice",
  "time",
  "timeout",
  "stdbuf",
  "xargs",
  "xvfb-run",
  "setsid",
  "unbuffer",
  "then",
  "do",
  "else",
  "elif",
  "if",
  "while",
  "until",
  "!",
  "{",
  "}",
  "&",
]);

/** 次の語が値になる xvfb-run のオプション（Ubuntu の xvfb 21.1.22 の xvfb-run の getopt の指定。#431） */
const XVFB_RUN_VALUE_OPTION =
  /^(?:-a?[efnpsw]|--(?:error-file|auth-file|server-num|xauth-protocol|server-args|wait))$/;

/** -e・-c などでコードを文字列で受け取るインタープリター。 */
export const INTERPRETERS: ReadonlySet<string> = new Set([
  "node",
  "nodejs",
  "deno",
  "bun",
  "python",
  "python3",
  "py",
  "perl",
  "ruby",
  "php",
  "osascript",
]);

export const SHELLS: ReadonlySet<string> = new Set([
  "bash",
  "sh",
  "zsh",
  "dash",
  "ash",
  "ksh",
  "fish",
  "busybox",
]);
export const POWERSHELLS: ReadonlySet<string> = new Set(["pwsh", "powershell"]);

function commandName(word: string): string {
  const base = word.replaceAll("\\", "/").split("/").pop() ?? word;
  return base.toLowerCase().replace(/\.(exe|cmd|bat)$/, "");
}

/** オプションでない引数。`--` の後はすべて引数。`--opt=value` は値を引数として返す。 */
function operandsOf(args: readonly string[], powershell: boolean): string[] {
  const operands: string[] = [];
  let endOfOptions = false;
  for (let k = 0; k < args.length; k++) {
    const arg = args[k] as string;
    if (endOfOptions) operands.push(arg);
    else if (arg === "--") endOfOptions = true;
    else if (powershell && /^\/[a-z?]$/i.test(arg)) {
      // cmd のスイッチ（/q など）
    } else if (powershell && arg.startsWith("-") && arg.length > 1) {
      const colon = arg.indexOf(":");
      if (colon !== -1) operands.push(arg.slice(colon + 1));
      else if (POWERSHELL_VALUE_PARAMS.has(arg.toLowerCase())) k++;
    } else if (arg.startsWith("--") && arg.includes("="))
      operands.push(arg.slice(arg.indexOf("=") + 1));
    else if (!arg.startsWith("-") || arg === "-") operands.push(arg);
  }
  return operands;
}

/**
 * 見つけたパス。text は、ファイルの名前として読まれない引数。呼び出し全体が単純な形なら外す（dropTexts）。braces は、
 * 波かっこを展開するのがシェルか、受け取ったコマンドか
 */
type Found<T> = T & {
  readonly text?: true;
  readonly braces?: "shell" | "tool";
  readonly command?: CommandWords;
};

/** コマンド 1 つの語。text は、ファイルの名前として読まれない引数（Found と同じ） */
type CommandWords = readonly { readonly text: string; readonly notFile: boolean }[];

type Context = {
  cwd: string;
  readonly options: AnalyzeOptions;
  readonly targets: Found<WriteTarget>[];
  readonly reads: Found<ReadTarget>[];
  readonly commands: CommandUse[];
  /**
   * 読み切れなかった所があれば complete を false に、ほかのシェルかコマンドの中を読んだら nested を true にする
   * 入れ子の中も同じ物を使う
   */
  readonly state: {
    complete: boolean;
    nested: boolean;
    /** 呼び出しの中の cd が、成功したときと失敗したときに動かしうるディレクトリ。多すぎれば null（#485） */
    cwds: Set<string> | null;
    /** ほかの場所にあるものを、写す・移す・リンクするコマンドの引数。読むときには、別の名前でも読める（#485） */
    readonly brought: string[];
    /** `cd` と `~` の指す場所を変える変数（MOVE_VARIABLES）を、呼び出しのどこかで変えうるか */
    homeChanges: boolean;
    /** git の見る場所を変える変数（GIT_VARIABLES）を、呼び出しか環境で変えうるか */
    gitChanges: boolean;
    /** ディレクトリを移すコマンドか `~` があるか */
    usesHome: boolean;
    /** 作業ツリーのファイルを検索する git の語 */
    readonly gitReads: Set<CommandWords>;
    /** pushd で積んだ数 */
    pushed: number;
    /** 読む場所のファイルを増やすか入れ替えうるコマンド（FILE_BRINGERS）の名前。なければ null */
    brings: string | null;
  } & Expansion;
  readonly depth: number;
};

/** 動かしうるディレクトリの数の上限（Context の state.cwds） */
const MAX_CWDS = 64;

/** 動かすディレクトリを、読めない所で変えうるコマンド（ほかの所に書いたコマンドを、いまのシェルで動かすもの） */
const SOURCES = new Set(
  "source . trap alias new-alias nal set-alias sal iex invoke-expression import-module ipmo icm invoke-command function repeat".split(
    " ",
  ),
);

/** いまのシェルのディレクトリを移すコマンド */
const MOVE_COMMANDS = new Set("cd chdir pushd set-location sl push-location".split(" "));
const PUSHES = new Set(["pushd", "push-location"]);
const POPS = new Set(["popd", "pop-location"]);
/** 移すコマンドの、行き先の決め方を変えないオプション（`/d` は cmd の cd） */
const MOVE_OPTIONS = /^(?:--|-L|-path|-literalpath|\/d)$/i;

/** `cd` の行き先の決まり方を変える変数 */
const MOVE_VARIABLES = "HOME|CDPATH|cdpath";
/** git の見る場所を変える変数 */
const GIT_VARIABLES = "GIT_(?:WORK_TREE|DIR|COMMON_DIR|INDEX|CONFIG)\\w*";

/** 後ろに書いた名前の変数を変えうるコマンドと語 */
const NAME_SETTERS = new Set(
  (
    "export declare typeset local readonly read mapfile readarray getopts let unset printf set setenv env " +
    "for select"
  ).split(" "),
);
/** NAME_SETTERS のうち、`$x` の値が `名前=値` になりうるもの */
const PAIR_SETTERS = new Set("export declare typeset local readonly read env".split(" "));

/** 変数を変える文字列の形（`${HOME:=…}`・`$env:HOME = …`・`Set-Item env:HOME …`・`Set-Variable HOME …` など） */
const changesInText = (names: string): RegExp =>
  new RegExp(
    [
      `\\$\\{(?:${names}):?=`,
      `\\$\\{?(?:\\w+:)?(?:${names})\\}?\\s*[-+]?=`,
      `(?<![\\w$\\{])env:[\\\\/]?(?:${names})`,
      `(?:set-variable|new-variable|clear-variable|remove-variable|\\bsv|\\bnv|setenvironmentvariable)\\b[^\\n]*(?:${names})`,
    ].join("|"),
    "i",
  );
const MOVE_CHANGES = changesInText(MOVE_VARIABLES);
const GIT_CHANGES = changesInText(GIT_VARIABLES);

/** コマンドの語が、名前の変数を変えうるか（`HOME=…`・`export HOME`・`env -u HOME` など） */
function changesVariable(words: readonly string[], names: string): boolean {
  const assigned = new RegExp(
    `^(?:${names})(?:\\[[^\\]]*\\])?\\+?=`,
    names === GIT_VARIABLES ? "i" : "",
  );
  const named = new RegExp(`^(?:${names})$`);
  const setter = words.findIndex((word) => NAME_SETTERS.has(commandName(word)));
  const pairs = words.findIndex((word) => PAIR_SETTERS.has(commandName(word)));
  return words.some(
    (word, at) =>
      assigned.test(word) ||
      (setter !== -1 && at > setter && named.test(word)) ||
      (pairs !== -1 && at > pairs && word.startsWith(ANY)),
  );
}

/** 繰り返しを始める語 */
const LOOP_STARTS = new Set(
  "for while until select foreach foreach-object % where-object where ?".split(" "),
);
/** PowerShell の、中のコマンドを何回も動かしうる書き方。空白がなくても書ける */
const POWERSHELL_REPEATS =
  /\b(?:for|foreach|while|until|do|where)(?:-object)?[\s`]*[({]|[%?][\s`]*\{|(?<![-\w])(?:switch|function|filter)\b/i;

const TARS = new Set("tar bsdtar gtar".split(" "));
/** 展開の向きにだけ動くコマンド。標準出力に出す・一覧・確かめるだけなら、ファイルは増えない */
const DECOMPRESSORS = new Set("gunzip bunzip2 unxz unlzma unzstd uncompress".split(" "));
/** 圧縮と展開のどちらもするコマンド */
const COMPRESSORS = new Set("gzip bzip2 xz lzma zstd lz4".split(" "));
/**
 * 展開・取得で、読む場所のファイルを増やすか入れ替えうるコマンド。何を置くかは動かす前には分からない。ここと BRINGS に
 * ないものは、任意のプログラムとして扱う
 */
const FILE_BRINGERS = new Set(
  "cpio pax unar unrar expand expand-archive robocopy xcopy aria2c scp sftp ftp rclone start-bitstransfer patch hub".split(
    " ",
  ),
);
/** 作業ツリーのファイルを増やすか入れ替える git のサブコマンド */
const GIT_BRINGERS = new Set(
  (
    "checkout switch restore stash clone worktree pull merge rebase reset cherry-pick revert am apply bisect " +
    "submodule subtree lfs read-tree checkout-index sparse-checkout"
  ).split(" "),
);
/** GIT_BRINGERS のうち、ファイルを増やさない形（サブコマンドの後ろの引数） */
const GIT_KEEPS: Readonly<Record<string, (args: readonly string[]) => boolean>> = {
  // 始めるコミットを書かない、新しいブランチ
  checkout: (args) => args.length === 2 && /^-[bB]$/.test(args[0] ?? "") && isName(args[1]),
  switch: (args) => args.length === 2 && /^-[cC]$/.test(args[0] ?? "") && isName(args[1]),
  stash: ([action = ""]) => /^(?:list|show|drop|clear)$/.test(action),
  worktree: ([action = ""]) => /^(?:list|remove|prune|lock|unlock)$/.test(action),
  submodule: ([action = ""]) => /^(?:status|summary)$/.test(action),
  lfs: ([action = ""]) => /^(?:ls-files|status|env|track|untrack|version)$/.test(action),
  "sparse-checkout": ([action = ""]) => action === "list",
  restore: (args) =>
    args[0] === "--staged" && !args.some((arg) => /^(?:--w|-[A-Za-z]*W)/.test(arg)),
};
const isName = (arg = ""): boolean => /^[^-]/.test(arg);

/** 短いオプションのまとまりに、letters のどれかがあるか（`-S` の後ろは値） */
const hasLetter = (args: readonly string[], letters: string): boolean =>
  args.some((arg) => new RegExp(`^-[A-RT-Za-z0-9]*[${letters}]`).test(arg));

/** ダウンロードした中身を、すべて捨てるか標準出力に出すか */
function discards(args: readonly string[], option: RegExp): boolean {
  const thrown = /^(?:-|\/dev\/null|\/dev\/stdout|nul)$/i;
  return args.every((arg, at) => {
    const value = option.exec(arg)?.[1];
    return value === undefined || thrown.test(value === "" ? (args[at + 1] ?? "") : value);
  });
}

/** 決まった形のときだけ、ファイルを増やすコマンド */
const BRINGS: Readonly<Record<string, (args: readonly string[]) => boolean>> = {
  unzip: ([first = ""]) => !/^-[qv]*[lvtZpc][qv]*$/.test(first),
  ar: ([first = ""]) => !/^-?[a-wyzA-Z]+$/.test(first),
  jar: ([first = ""]) => !/^-?[a-wyzA-Z]+$/.test(first),
  // ファイルに書くオプションがあるとき
  curl: (args) =>
    args.some((arg) => /^(?:-[A-WYZa-z#]*[OJK]|--(?:rem|conf|output-dir))/.test(arg)) ||
    !discards(args, /^(?:-[A-Za-np-z#]*o|--out\w*(?:=|$))(.*)$/s),
  wget: (args) =>
    !args.includes("--spider") &&
    !(hasLetter(args, "O") && discards(args, /^-[A-NP-Za-z]*O(.*)$/s)),
  gh: (args) => args.some(isFetch),
  glab: (args) => args.some(isFetch),
  docker: (args) => args.includes("cp"),
  podman: (args) => args.includes("cp"),
  hg: ([first = ""]) => !SCM_READS.test(first),
  svn: ([first = ""]) => !SCM_READS.test(first),
};
/** gh と glab の、ファイルを取ってくるか切り替える副コマンド */
const isFetch = (arg: string): boolean =>
  arg.includes(ANY) ||
  /^(?:checkout|co|clone|fork|sync|download|artifact|archive|develop|cp|switch)$/.test(arg);
const SCM_READS = /^(?:status|st|log|diff|info|list|ls|cat|blame|annotate)$/;

/** 書き出すか一覧にするだけの tar か（最初の引数が `czf`・`-tf` などで、展開の指定がない） */
function tarKeeps(args: readonly string[]): boolean {
  const extracts = args.some((arg, at) =>
    arg.startsWith("--")
      ? /^--(?:ex(?!cl)|g|to-)/.test(arg)
      : (at === 0 || arg.startsWith("-")) && arg.includes("x"),
  );
  return !extracts && /^-?[A-Za-z]*[ct]/.test(args[0] ?? "");
}

/** 引数のコマンドを、ほかの機械・コンテナ・利用者・ルートで動かすコマンド。手元のファイルでは確かめられない */
const ELSEWHERE = new Set(
  (
    "ssh docker docker-compose podman podman-compose nerdctl kubectl oc wsl su runuser chroot nsenter unshare lxc " +
    "lxc-attach incus machinectl systemd-run systemd-nspawn sshpass minikube vagrant multipass limactl colima orb adb flatpak-spawn " +
    "distrobox toolbox devcontainer bwrap firejail invoke-command icm enter-pssession"
  ).split(" "),
);

/** コマンド 1 つが、読む場所のファイルを増やすか入れ替えうるなら、その名前。見分けに迷う形は、増やすものとする */
function bringerOf(name: string, args: readonly string[]): string | null {
  const unclear = args.some((arg) => arg.includes(ANY));
  if (name === "git") {
    const at = gitSubcommandIndex(args);
    const sub = args[at] ?? "";
    if (!GIT_BRINGERS.has(sub)) return null;
    const keeps = Object.hasOwn(GIT_KEEPS, sub) && GIT_KEEPS[sub]?.(args.slice(at + 1));
    return keeps && !unclear ? null : `git ${sub}`;
  }
  // ほかの機械から写す形（`host:path`）
  if (name === "rsync") return args.some((arg) => /^[^/\\-][^/\\]+:/.test(arg)) ? name : null;
  if (name === "busybox") return bringerOf(args[0] ?? "", args.slice(1));
  if (/^(?:iwr|irm|invoke-webrequest|invoke-restmethod)$/.test(name))
    return args.some((arg) => /^-outf/i.test(arg)) ? name : null;
  if (/^7z[azr]?$|^7zz$/.test(name)) return /^[alt]$/.test(args[0] ?? "") ? null : name;
  if (TARS.has(name)) return tarKeeps(args) && !unclear ? null : name;
  const shows = hasLetter(args, "clt") || args.some((arg) => /^--(?:stdout|list|test)$/.test(arg));
  if (DECOMPRESSORS.has(name)) return shows && !unclear ? null : name;
  if (COMPRESSORS.has(name)) {
    const expands = hasLetter(args, "d") || args.some((arg) => /^--(?:d|unc)/.test(arg));
    return unclear || (expands && !shows) ? name : null;
  }
  const brings = Object.hasOwn(BRINGS, name) ? BRINGS[name]?.(args) : FILE_BRINGERS.has(name);
  return brings ? name : null;
}

/** 前に付くコマンドのオプションの値を、動かすコマンドと読み違えたときに、後ろの語を見る数 */
const MAX_MISREAD = 20;

/** 動かすディレクトリと、読む場所にあるファイルを変えうるコマンドを、state に控える */
function noteMoves(
  command: SimpleCommand,
  name: string,
  args: readonly string[],
  context: Context,
  powershell: boolean,
): void {
  const { state, options } = context;
  // `& $x`・`$x` のように、何を動かすか分からない。PowerShell では、語の頭の `$x`・`(…)` は値になる
  const from = command.words.length - args.length;
  const called = /^[&.]/.test(command.words[from - 1] ?? "") || command.words[from - 2] === "&";
  if (SOURCES.has(name) || (name.includes(ANY) && (!powershell || called))) state.cwds = null;
  if (name === "done" && state.repeats > 0) state.repeats--;

  // 動かすコマンドと、その引数。find の -exec の中と、前に付くコマンドのオプションの値を名前と読み違えたときの後ろも見る
  const ran: (readonly [string, readonly string[]])[] = [[name, args]];
  const misread = command.words.slice(0, Math.max(from - 1, 0)).some((w) => w.startsWith("-"));
  for (const [at, arg] of args.entries()) {
    if (misread && at < MAX_MISREAD) ran.push([commandName(arg), args.slice(at + 1)]);
    if (name === "find" && /^-(?:exec|ok)(?:dir)?$/.test(args[at - 1] ?? "")) {
      const end = args.findIndex((later, k) => k > at && /^[;+]$/.test(later));
      ran.push([commandName(arg), args.slice(at + 1, end === -1 ? undefined : end)]);
    }
  }
  for (const [at, [inner, given]] of ran.entries()) {
    state.brings ??= bringerOf(inner, given);
    if (WRITE_DESTINATION.has(inner) || MOVES.has(inner) || LINKERS.has(inner))
      state.brought.push(
        ...(command.expands || at > 0 || takesList(command) ? [ANY] : []),
        ...given.map((arg) => localPath(arg, options)),
      );
  }

  if (POPS.has(name)) {
    if (state.pushed === 0 || args.length > 0 || state.repeats > 0) state.cwds = null;
    else state.pushed--;
    return;
  }
  // 中のコマンドを、ほかのディレクトリで動かすジョブ
  if (/^(?:start-job|sajb|start-threadjob)$/.test(name)) state.cwds = null;
  if (!MOVE_COMMANDS.has(name)) return;
  state.usesHome = true;
  if (PUSHES.has(name)) state.pushed++;
  const places = args.filter((arg) => !MOVE_OPTIONS.test(arg));
  const written = places[0] ?? "~";
  const dir = powershell && options.platform !== "win32" ? written.replaceAll("\\", "/") : written;
  const to = localPath(dir, options);
  if (
    command.expands ||
    options.env.CDPATH ||
    places.length > 1 ||
    (places.length === 0 && PUSHES.has(name)) ||
    // `cd -`・`+N`・ほかのオプション・ほかの利用者のホーム・ワイルドカード・ドライブだけの形
    /^(?:[-+]|~)|[*?[{]/.test(to) ||
    [ANY, MKTEMP_START, TMPDIR_BASE].some((mark) => to.includes(mark)) ||
    /^(?![A-Za-z]:[\\/])[^\\/]*:/.test(to) ||
    (state.repeats > 0 && !isAbsolutePath(to))
  )
    state.cwds = null;
  if (state.cwds === null) return;
  for (const cwd of [...state.cwds]) state.cwds.add(resolveLike(cwd, to));
  if (state.cwds.size > MAX_CWDS) state.cwds = null;
}

function addRead(
  context: Context,
  path: string,
  source: string,
  text = false,
  braces?: "shell" | "tool",
  command?: CommandWords,
): void {
  if (path === "" || path === "-") return;
  const read = { path: localPath(path, context.options), cwd: context.cwd, source };
  context.reads.push({
    ...read,
    ...(text ? { text } : {}),
    ...(braces ? { braces } : {}),
    ...(command ? { command } : {}),
  });
}

/** 標準入力から受け取った語を、引数にするコマンド */
const STDIN_ARGUMENTS = new Set(["xargs", "parallel"]);

/** 読むものの一覧を、ファイルから受け取るオプション（`--files-from`・`--files0-from` など） */
const FROM_FILE = /^--?[\w-]*[\w]-from(?:=|$)/;

/** 一覧から読むものを受け取る tar の `-T`（`tar cTf …` の形も） */
const listsForTar = (name: string, args: readonly string[]): boolean =>
  TARS.has(name) && args.some((arg, at) => (at === 0 ? /^-?[A-Za-z]*T/ : /^-[A-Za-z]*T/).test(arg));

/**
 * 前に付くコマンドが、シェルに渡した文字列を動かすディレクトリを変えうるか（`env -C`・`sudo -D` など）。文字列の中からは見えない
 */
const movesBefore = (leads: readonly string[]): boolean =>
  leads.some((word) => /^-[A-Za-z]*[CD]|^--c/.test(word)) ||
  (leads.some((word) => /^(?:sudo|doas)$/.test(commandName(word))) &&
    leads.some((word) => word.startsWith("-")));

/** 引数を、標準入力かファイルの一覧から受け取りうるか */
const takesList = (command: SimpleCommand): boolean =>
  command.piped ||
  command.pipeline === true ||
  command.words.some((word) => STDIN_ARGUMENTS.has(commandName(word)) || FROM_FILE.test(word));

/** コマンドの前に書いても、オプションを取らずに、そのまま動かすだけの語 */
const PLAIN_LEADS = new Set(
  "then do else elif if while until ! { } & command builtin nohup".split(" "),
);

/** PowerShell の、ファイルではないものも指すドライブの付いた語（`Env:` など） */
const NAMED_DRIVE = /::|(?:^|[,;=:])[\p{L}\p{N}_][\p{L}\p{N}_ .-]+:/u;

/** PowerShell の語 at が、ファイルではないドライブを指しうるか。`Select-String -Pattern` の値は検索語 */
function namesDrive(name: string, words: readonly string[], at: number): boolean {
  const word = words[at] ?? "";
  const pattern = /^(?:select-string|sls)$/.test(name) && /^-patt/i.test(words[at - 1] ?? "");
  return NAMED_DRIVE.test(word) && (!pattern || /[*?[]/.test(word));
}

/** 引数の絞り込みが読みうる場所を決める語。決められないコマンドなら undefined（ReadTarget の places） */
function commandWords(
  command: SimpleCommand,
  name: string,
  args: readonly string[],
  texts: ReadonlySet<number>,
  powershell: boolean,
): CommandWords | undefined {
  if (
    command.expands ||
    takesList(command) ||
    command.inputs.length + command.heredocs.length > 0 ||
    ELSEWHERE.has(name) ||
    listsForTar(name, args) ||
    // 自分で増やすコマンドの絞り込みは、いまのファイルに当てるものではない
    (name !== "git" && bringerOf(name, args) !== null) ||
    (powershell && command.words.some((_, at) => namesDrive(name, command.words, at)))
  )
    return undefined;
  const from = command.words.length - args.length;
  const leads = command.words.slice(0, from - 1);
  const optioned = leads.some((word) => word.startsWith("-"));
  // 前に付くコマンドのオプションの値を、動かすコマンドと読み違えうる。sudo などのオプションは、ディレクトリや利用者も変える
  if (
    optioned &&
    (leads.some((word) => /^(?:sudo|doas)$/.test(commandName(word))) ||
      (name !== "git" && args.some((arg) => commandName(arg) === "git")))
  )
    return undefined;
  if (name === "git") {
    const splits = command.splits.slice(from);
    // `:/` と `:(top)` は、リポジトリのルートから探す。除くもの（`:!src`・`:(exclude)src`）は、探す場所を増やさない
    const magic = args.some((arg) => arg.startsWith(":") && !/^:(?:[!^]|\(exclude\))/.test(arg));
    if (powershell || magic || !searchesWorkTree(args, splits)) return undefined;
  }
  // コマンドの名前は、場所にならない
  const plain = leads.every((word) => PLAIN_LEADS.has(word) || /^\w+\+?=/.test(word));
  return command.words.flatMap((text, at) =>
    at === from - 1 && plain ? [] : [{ text, notFile: texts.has(at - from) }],
  );
}

function add(
  context: Context,
  path: string,
  source: string,
  cwd = context.cwd,
  candidate = false,
  text = false,
): void {
  if (path === "" || path === "-") return;
  if (/^\/dev\/(null|stdout|stderr|tty|fd\/[0-9]+)$/.test(path) || /^(nul|\$null)$/i.test(path)) {
    return;
  }
  const target = { path: localPath(path, context.options), cwd, source };
  context.targets.push({
    ...target,
    ...(candidate ? { candidate } : {}),
    ...(text ? { text } : {}),
  });
}

/** Git Bash の `/c/x` と `~` を、Node のパスに直す。 */
function localPath(path: string, options: AnalyzeOptions): string {
  let result = path;
  if (result === "~" || result.startsWith("~/") || result.startsWith("~\\")) {
    result = options.home + result.slice(1);
  }
  if (options.platform === "win32") {
    const drive = /^\/([A-Za-z])(\/|$)/.exec(result);
    if (drive !== null) result = `${drive[1]}:/${result.slice(drive[0].length)}`;
  }
  return result;
}

/** インラインのコードの中の、文字列リテラルを書き込み先の候補にする（どう使うかは読まない）。 */
function addCodeStrings(context: Context, code: string, source: string): void {
  for (const match of code.matchAll(/'([^'\n]{1,500})'|"([^"\n]{1,500})"|`([^`\n]{1,500})`/g)) {
    const literal = match[1] ?? match[2] ?? match[3] ?? "";
    // 空白を含まないものだけ（パスかどうかは見分けない。保護されたパスに当たらなければ通る）
    if (!/\s/.test(literal.trim()) && literal.trim() !== "") {
      const path = literal.trim().replace(/\\\\/g, "\\");
      add(context, path, source, context.cwd, true);
      addRead(context, path, source);
    }
  }
}

/** 文字列かファイルの名前の後ろに、動かすコマンドを受け取るコマンド */
type GivenCommand = {
  /** そのまま続くコマンド */
  readonly words: readonly string[];
  /** シェルに渡す文字列 */
  readonly script?: string;
  /** 書き込むファイル */
  readonly file?: string;
};

/** コマンドのオプションのうち、次の語か、くっつけた残りを値に取るもの */
export type OptionSpec = {
  /** 1 文字のオプション */
  readonly short: string;
  /** 長いオプション。短くした名前（区別の付く頭）でも受け取る */
  readonly long: readonly string[];
};

/**
 * getopt と同じ決まりで、オプションを 1 つ読む：`-c 値`・`-c値`・`-qc値`・`--command 値`・`--command=値`・`--comm=値`。
 * 値を取るオプションがなければ name は null。used は使った語の数
 */
function readOption(
  args: readonly string[],
  at: number,
  spec: OptionSpec,
): { readonly name: string | null; readonly value: string; readonly used: number } {
  const arg = args[at] as string;
  const next = args[at + 1] ?? "";
  if (arg.startsWith("--")) {
    const eq = arg.indexOf("=");
    const given = arg.slice(2, eq === -1 ? undefined : eq);
    const name =
      spec.long.find((long) => long === given) ??
      (given === "" ? undefined : spec.long.find((long) => long.startsWith(given)));
    if (name === undefined) return { name: null, value: "", used: 1 };
    return eq === -1 ? { name, value: next, used: 2 } : { name, value: arg.slice(eq + 1), used: 1 };
  }
  for (let k = 1; k < arg.length; k++) {
    if (!spec.short.includes(arg[k] as string)) continue;
    const name = arg[k] as string;
    return k + 1 < arg.length
      ? { name, value: arg.slice(k + 1), used: 1 }
      : { name, value: next, used: 2 };
  }
  return { name: null, value: "", used: 1 };
}

/** オプションとその値を除いた語 */
export function withoutOptions(args: readonly string[], spec: OptionSpec): string[] {
  const operands: string[] = [];
  for (let k = 0; k < args.length; ) {
    const arg = args[k] as string;
    if (arg === "--") return [...operands, ...args.slice(k + 1)];
    if (arg.startsWith("-") && arg !== "-") k += readOption(args, k, spec).used;
    else {
      operands.push(arg);
      k++;
    }
  }
  return operands;
}

/** 出典：https://www.gnu.org/software/coreutils/manual/html_node/env-invocation.html （-P は BSD）。2026-12-25 に確かめた */
const ENV_OPTIONS: OptionSpec = {
  short: "uCSaP",
  long: ["unset", "chdir", "split-string", "argv0"],
};
const FLOCK_OPTIONS: OptionSpec = {
  short: "wEc",
  long: ["wait", "timeout", "conflict-exit-code", "command"],
};
const SCRIPT_OPTIONS: OptionSpec = {
  short: "BEIOTmotc",
  long: [
    "command",
    "echo",
    "log-in",
    "log-out",
    "log-io",
    "log-timing",
    "logging-format",
    "output-limit",
  ],
};

/**
 * `flock <ロック> <コマンド>`・`flock <ロック> -c "<文字列>"`・`script -c "<文字列>" <記録>`・`script <記録> <コマンド>`
 * （BSD の形）・`env <代入> <コマンド>`・`env -S "<文字列>"` が動かすコマンド。どれでもなければ null（#441）。
 * 出典：https://man7.org/linux/man-pages/man1/flock.1.html ・
 * https://man7.org/linux/man-pages/man1/script.1.html ・
 * https://man.freebsd.org/cgi/man.cgi?query=script&sektion=1 ・
 * https://man7.org/linux/man-pages/man1/env.1.html （2026-12-25 に確かめた）
 */
function commandGivenTo(name: string, args: readonly string[]): GivenCommand | null {
  let k = 0;
  if (name === "env") {
    while (k < args.length) {
      const arg = args[k] as string;
      if (arg === "--") k++;
      else if (arg.startsWith("-")) {
        const option = readOption(args, k, ENV_OPTIONS);
        k += option.used;
        // 文字列は、env の引数の続きとして読まれる（中にオプションや代入も書ける）
        if (option.name === "S" || option.name === "split-string")
          return { words: [], script: ["env", option.value, ...args.slice(k)].join(" ") };
      } else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) k++;
      else break;
    }
    return { words: args.slice(k) };
  }
  if (name !== "flock" && name !== "script") return null;
  const spec = name === "flock" ? FLOCK_OPTIONS : SCRIPT_OPTIONS;
  let file: string | undefined;
  let script: string | undefined;
  while (k < args.length) {
    const arg = args[k] as string;
    if (arg.startsWith("-") && arg !== "-") {
      const option = readOption(args, k, spec);
      if (option.name === "c" || option.name === "command") script = option.value;
      k += option.used;
    } else if (file === undefined) {
      file = arg;
      k++;
    } else break;
  }
  return {
    words: args.slice(k),
    ...(script === undefined ? {} : { script }),
    // script は記録をファイルに書く
    ...(name === "script" ? { file: file ?? "typescript" } : {}),
  };
}

/** echo -e と printf の書き方の文字（`\n`・`\x67`・`\147` など） */
function unescapeText(text: string): string {
  const named: Record<string, string> = { n: "\n", t: "\t", r: "\r", "\\": "\\" };
  return text.replace(
    /\\(?:x([0-9A-Fa-f]{1,2})|0?([0-7]{1,3})|(.))/gs,
    (whole, hex: string | undefined, octal: string | undefined, other: string | undefined) => {
      if (hex !== undefined) return String.fromCharCode(Number.parseInt(hex, 16));
      if (octal !== undefined) return String.fromCharCode(Number.parseInt(octal, 8) & 0xff);
      return named[other ?? ""] ?? whole;
    },
  );
}

/** printf の出力。書式の `%s` などを引数で埋め、引数が残れば書式を繰り返す */
function printfText(args: readonly string[]): string {
  const [format = "", ...values] = args[0] === "--" ? args.slice(1) : args;
  let used = 0;
  let out = "";
  do {
    const before = used;
    out += unescapeText(format).replace(/%(?:%|[-+ #0]*[\d*]*(?:\.[\d*]+)?[a-zA-Z])/g, (spec) =>
      spec === "%%" ? "%" : unescapeText(values[used++] ?? ""),
    );
    if (used === before) break;
  } while (used < values.length);
  return out;
}

/** `echo …`・`printf …`・`cat <<EOF` の出力になる文字列。ほかのコマンドなら undefined */
function printedText(command: SimpleCommand | undefined): string | undefined {
  const name = commandName(command?.words[0] ?? "");
  const args = command?.words.slice(1) ?? [];
  if (name === "echo") {
    const from = args.findIndex((arg) => !/^-[neE]+$/.test(arg));
    return from === -1 ? "" : unescapeText(args.slice(from).join(" "));
  }
  if (name === "printf") return printfText(args);
  if (name === "cat") return command?.heredocs.map((doc) => doc.body).join("\n");
  return undefined;
}

/**
 * シェルの引数から、`-c` の文字列と、標準入力をスクリプトとして読むかを決める。
 * 出典：https://www.gnu.org/software/bash/manual/html_node/Invoking-Bash.html ・
 * https://zsh.sourceforge.io/Doc/Release/Invocation.html （--emulate）・
 * https://fishshell.com/docs/current/cmds/fish.html （2026-12-25 に確かめた）
 */
function shellInput(
  name: string,
  given: readonly string[],
): { readonly script: string | undefined; readonly stdin: boolean } {
  // busybox は、最初の語が動かす道具の名前
  const args = name === "busybox" ? given.slice(1) : given;
  if (name === "busybox" && !/^(?:a|ba|hu)?sh$/.test(given[0] ?? ""))
    return { script: undefined, stdin: false };
  if (name === "fish") {
    const scripts: string[] = [];
    let inline = false;
    let at = 0;
    while (at < args.length && /^-./.test(args[at] as string) && args[at] !== "--") {
      const option = readOption(args, at, FISH_OPTIONS);
      if (option.name === "c" || option.name === "command") inline = true;
      if (/^(?:c|command|C|init-command)$/.test(option.name ?? "")) scripts.push(option.value);
      at += option.used;
    }
    const file = args[args[at] === "--" ? at + 1 : at];
    return {
      script: scripts.length === 0 ? undefined : scripts.join("\n"),
      stdin: !inline && (file === undefined || STDIN_FILES.test(file)),
    };
  }
  let inline = false;
  let fromStdin = false;
  let k = 0;
  for (; k < args.length; k++) {
    const arg = args[k] as string;
    if (arg === "--" || arg === "-") {
      k++;
      break;
    }
    if (/^--(?:rcfile|init-file|emulate)$/.test(arg)) k++;
    else if (/^[-+][A-Za-z]/.test(arg)) {
      if (arg.startsWith("-") && arg.includes("c")) inline = true;
      if (arg.startsWith("-") && arg.includes("s")) fromStdin = true;
      // -o と -O の値は、いつも次の語
      k += arg.replace(/[^oO]/g, "").length;
    } else if (!arg.startsWith("--")) break;
  }
  const operand = args[k];
  if (inline) return { script: operand, stdin: false };
  // 変数などは、空かオプションに展開されることがある。後ろの -c も読む
  if (operand === "" || operand?.includes(ANY)) {
    const at = args.findIndex((arg, index) => index > k && /^-[A-Za-z]*c[A-Za-z]*$/.test(arg));
    if (at !== -1) return { script: args[at + 1], stdin: false };
  }
  return {
    script: undefined,
    stdin: fromStdin || operand === undefined || STDIN_FILES.test(operand),
  };
}
/** fish の、値を取るオプション */
const FISH_OPTIONS: OptionSpec = {
  short: "cCdDfop",
  long: [
    "command",
    "init-command",
    "debug",
    "debug-output",
    "features",
    "profile",
    "profile-startup",
  ],
};
const STDIN_FILES = /^\/(?:dev\/stdin|dev\/fd\/0|proc\/self\/fd\/0)$/;

function analyzeCommand(
  command: SimpleCommand,
  context: Context,
  powershell: boolean,
  outputUsed: boolean,
  before?: SimpleCommand,
): void {
  for (const redirect of command.redirects) {
    add(context, redirect.target, `リダイレクト（${redirect.op}）`);
  }
  for (const input of command.inputs) addRead(context, input, "入力のリダイレクト（<）");

  const { state } = context;
  state.homeChanges ||= changesVariable(command.words, MOVE_VARIABLES);
  state.gitChanges ||= changesVariable(command.words, GIT_VARIABLES);
  // `while` などは、後ろのコマンドに付くことも、単独の行に書くこともある
  for (const word of command.words) {
    if (LOOP_STARTS.has(commandName(word))) state.repeats++;
    else if (!WRAPPERS.has(commandName(word))) break;
  }

  // 先頭の代入とラッパーを飛ばす
  let k = 0;
  let words: readonly string[] = command.words;
  while (k < words.length) {
    const word = words[k] as string;
    if (/^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(word)) {
      k++;
      continue;
    }
    const name = commandName(word);
    const given = commandGivenTo(name, words.slice(k + 1));
    if (given !== null) {
      if (given.file !== undefined) add(context, given.file, name);
      if (given.script !== undefined) {
        // 文字列の前のオプション（`env -C <ディレクトリ> -S …`）は、中のコマンドに見えない
        if (
          name === "env" ||
          movesBefore(command.words.slice(0, command.words.length - words.length + k))
        )
          state.cwds = null;
        nested(given.script, context, powershell, `${name} の中`);
        return;
      }
      words = given.words;
      k = 0;
      continue;
    }
    if (!WRAPPERS.has(name)) break;
    k++;
    // ラッパーのオプションと、その値らしいもの（timeout 10、nice -n 5 など）
    while (k < words.length) {
      const next = words[k] as string;
      if (next.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(next)) {
        k++;
        const takesValue =
          name === "xvfb-run"
            ? XVFB_RUN_VALUE_OPTION.test(next)
            : /^-(n|u|g|s|k|I|L|P|d|E|C)$/.test(next);
        if (takesValue && k < words.length) k++;
      } else if ((name === "timeout" || name === "nice") && /^[0-9.]+[smhd]?$/.test(next)) k++;
      else break;
    }
  }
  if (k >= words.length) {
    for (const heredoc of command.heredocs) addCodeStrings(context, heredoc.body, "heredoc");
    return;
  }
  const name = commandName(words[k] as string);
  const args = words.slice(k + 1);
  context.commands.push({ name, args, cwd: context.cwd });
  noteMoves(command, name, args, context, powershell);
  const runsText =
    SHELLS.has(name) || POWERSHELLS.has(name) || name === "cmd" || npxCall(name, args);
  if (runsText && movesBefore(command.words.slice(0, command.words.length - args.length - 1)))
    state.cwds = null;
  // `pwsh -WorkingDirectory <ディレクトリ> -c …`
  if (POWERSHELLS.has(name) && args.some((arg) => /^[-/]+w(?:d|o)/i.test(arg))) state.cwds = null;
  // 前に何も付かない（ループの do だけは付いてよい）コマンドで、名前の決まった置き場所のものだけ、引数の読み方を決められる
  const lead = command.words[0] === "do" ? 2 : 1;
  const splits =
    !powershell &&
    args.length + lead === command.words.length &&
    /^(?:(?:\/usr(?:\/local)?)?\/bin\/)?[^\\/]+$/.test(words[k] as string)
      ? command.splits.slice(lead)
      : null;
  // 中身を読みうるパス。書き込むだけのコマンド（rm・tee・Set-Content など）と、cp・mv などの書き込み先は除く。
  // mv などは移した先で読めるので、移すもとを読み取りに数える
  if (
    (!WRITE_ALL_OPERANDS.has(name) || MOVES.has(name)) &&
    !isSecretSafeCommand(name, name === "git" ? args[gitSubcommandIndex(args)] : undefined)
  ) {
    const destination =
      WRITE_DESTINATION.has(name) || MOVES.has(name)
        ? destinationOf(args, powershell || name.includes("-"))
        : undefined;
    // 検索語・式・コミットのメッセージのように、ファイルの名前として読まれない引数は除く（#462）
    const texts =
      splits === null ? new Set<number>() : textArguments(name, args, { splits, outputUsed });
    const words = commandWords(command, name, args, texts, powershell);
    if (name === "git" && words !== undefined) context.state.gitReads.add(words);
    const braces = command.braces.slice(command.words.length - args.length);
    // rg はグロブの波かっこを自分で展開し、PowerShell の外のコマンドは引用符の付かない語として受け取ることがある
    const tool = name === "rg" || (powershell && !name.includes("-")) ? "tool" : undefined;
    for (const [at, arg] of args.entries()) {
      if (arg === destination) continue;
      // プロセスの番号を回すだけの `for p in /proc/[0-9]*` は、何も読まない。名前はカーネルが決める
      if (!powershell && name === "for" && at >= 2 && /^\/proc\/(?:\[0-9\])+\*?$/.test(arg))
        continue;
      for (const candidate of secretPathCandidates(arg))
        addRead(context, candidate, name, texts.has(at), braces[at] ? "shell" : tool, words);
    }
    // 何になるかを決められないので、どの名前にも当たりうるパスとして読む
    if (
      command.words.some((word, at) => command.braces[at] && braceListOverflows(word)) ||
      (name === "rg" && ripgrepGlobs(args).some(braceListOverflows))
    )
      for (const path of ANY_NAMES) addRead(context, path, `${name}（大きすぎる波かっこ）`);
  }
  const called = npxCall(name, args);
  if (called !== null) nested(called, context, false, `${name} の中`);
  const isPowerShellCmd = powershell || name.includes("-");
  const operands = () => operandsOf(args, isPowerShellCmd);

  if (MOVE_COMMANDS.has(name)) {
    const dir = operands()[0];
    if (dir === undefined) context.cwd = context.options.home;
    else if (dir !== "-") context.cwd = resolveLike(context.cwd, localPath(dir, context.options));
    return;
  }
  if (WRITE_ALL_OPERANDS.has(name)) {
    for (const operand of operands()) add(context, operand, name);
    return;
  }
  if (WRITE_DESTINATION.has(name)) {
    const target = destinationOf(args, isPowerShellCmd);
    if (target !== undefined) add(context, target, name);
    return;
  }
  if (name === "sed" || name === "perl" || name === "ruby") {
    const inPlace = args.some((arg) => arg.startsWith("--in-place") || /^-[A-Za-z]*i/.test(arg));
    if (inPlace) {
      const scripts = splits === null ? new Set() : inPlaceScripts(name, args, splits);
      const files = operandsOf(
        args.filter((_, at) => !scripts.has(at)),
        isPowerShellCmd,
      );
      for (const operand of operands())
        add(context, operand, `${name} -i`, context.cwd, false, !files.includes(operand));
    }
    if (name !== "sed") analyzeInterpreter(name, args, command, context);
    return;
  }
  if (name === "mktemp") {
    // 作るファイル・ディレクトリそのものも書き込み先
    add(context, mktempPlace(args)?.path ?? ANY, "mktemp");
    return;
  }
  if (name === "dd") {
    for (const arg of args) if (arg.startsWith("of=")) add(context, arg.slice(3), "dd of=");
    return;
  }
  if (name === "git") {
    analyzeGit(args, context);
    return;
  }
  if (name === "find") {
    analyzeFind(args, context);
    return;
  }
  if (SHELLS.has(name) || name === "eval" || name === "source" || name === ".") {
    const input = SHELLS.has(name)
      ? shellInput(name, args)
      : { script: undefined, stdin: STDIN_FILES.test(args[0] ?? "") };
    const script = name === "eval" ? args.join(" ") : input.script;
    if (script !== undefined) nested(script, context, false, `${name} の中`);
    for (const heredoc of command.heredocs)
      nested(heredoc.body, context, false, `${name} の heredoc`);
    if (command.piped && input.stdin) {
      const printed = printedText(before);
      if (printed !== undefined) nested(printed, context, false, `${name} の標準入力`);
    }
    return;
  }
  if (POWERSHELLS.has(name)) {
    const index = args.findIndex((arg) => /^-(c|command|encodedcommand|e|ec)$/i.test(arg));
    const script = index === -1 ? undefined : args.slice(index + 1).join(" ");
    if (script !== undefined) {
      if (/^-(encodedcommand|e|ec)$/i.test(args[index] ?? ""))
        add(context, ANY, `${name} -EncodedCommand`);
      else nested(script, context, true, `${name} の中`);
    }
    return;
  }
  if (name === "cmd") {
    const index = args.findIndex((arg) => /^\/[ck]$/i.test(arg));
    if (index !== -1) nested(args.slice(index + 1).join(" "), context, true, "cmd /c の中");
    return;
  }
  if (INTERPRETERS.has(name)) {
    analyzeInterpreter(name, args, command, context);
    return;
  }
}

function destinationOf(args: readonly string[], powershell: boolean): string | undefined {
  for (let k = 0; k < args.length; k++) {
    const arg = args[k] as string;
    if (arg === "-t" || arg === "--target-directory" || /^-destination$/i.test(arg))
      return args[k + 1];
    if (arg.startsWith("--target-directory=")) return arg.slice("--target-directory=".length);
    if (/^-destination:/i.test(arg)) return arg.slice(arg.indexOf(":") + 1);
    if (/^-t./.test(arg) && !powershell) return arg.slice(2);
  }
  const operands = operandsOf(args, powershell);
  return operands.length >= 2 ? operands[operands.length - 1] : undefined;
}

function analyzeInterpreter(
  name: string,
  args: readonly string[],
  command: SimpleCommand,
  context: Context,
): void {
  for (let k = 0; k < args.length; k++) {
    const arg = args[k] as string;
    if (
      /^(-e|-c|-p|-E|-r|--eval|--print|-pe|-ne|-ie|-pie|-lne)$/.test(arg) ||
      /^-[A-Za-z]*e$/.test(arg)
    ) {
      const code = args[k + 1];
      if (code !== undefined) addCodeStrings(context, code, `${name} のインラインのコード`);
      k++;
    } else if (name === "deno" && arg === "eval") {
      addCodeStrings(context, args.slice(k + 1).join(" "), "deno eval");
    }
  }
  for (const heredoc of command.heredocs)
    addCodeStrings(context, heredoc.body, `${name} の heredoc`);
}

/** git のサブコマンドの位置（前に付くオプション `-C <dir>`・`-c <設定>` などを飛ばす）。 */
export function gitSubcommandIndex(args: readonly string[]): number {
  let k = 0;
  while (k < args.length && (args[k] as string).startsWith("-")) {
    const arg = args[k] as string;
    if (
      arg === "-C" ||
      arg === "-c" ||
      arg === "--git-dir" ||
      arg === "--work-tree" ||
      arg === "--namespace"
    )
      k += 2;
    else k++;
  }
  return k;
}

/** git のサブコマンドの前の -C を反映したディレクトリ */
export function gitCwd(cwd: string, args: readonly string[], options: AnalyzeOptions): string {
  const k = gitSubcommandIndex(args);
  let dir = cwd;
  for (let j = 0; j < k; j++) {
    if (args[j] === "-C") dir = resolveLike(dir, localPath(args[j + 1] ?? "", options));
  }
  return dir;
}

/** git config の、値を取るオプション（値を書き換えの引数に数えない） */
const GIT_CONFIG_VALUE_OPTIONS = new Set([
  "-f",
  "--file",
  "--blob",
  "--type",
  "--default",
  "--comment",
  "--value",
  "--url",
]);

/** git の設定の書き換え 1 つ */
export type GitConfigWrite = {
  /** 変える設定の名前（節の操作は節の名前）。エディターで開くなら null */
  readonly names: readonly string[] | null;
  /** user は利用者かシステムの全体、repository は動かすリポジトリ、file は --file のファイル */
  readonly scope: "user" | "repository" | { readonly file: string };
};

/** `git config` と `git remote` が設定を書き換えるなら、その中身。値を読むだけなら null */
export function gitConfigWriteOf(args: readonly string[]): GitConfigWrite | null {
  const k = gitSubcommandIndex(args);
  const sub = args[k];
  const rest = args.slice(k + 1);
  if (sub === "remote") {
    const [action, name] = rest.filter((arg) => !arg.startsWith("-"));
    return ["add", "set-url", "rename", "rm", "remove"].includes(action ?? "")
      ? { names: [`remote.${name ?? ""}.url`], scope: "repository" }
      : null;
  }
  if (sub !== "config") return null;
  const flags: string[] = [];
  const words: string[] = [];
  let file: string | undefined;
  for (let j = 0; j < rest.length; j++) {
    const arg = rest[j] as string;
    const [flag = "", inline] = arg.split(/=(.*)/s);
    if (words.length === 0 && arg.startsWith("-") && arg !== "-") {
      const value = GIT_CONFIG_VALUE_OPTIONS.has(flag) ? (inline ?? rest[++j]) : undefined;
      if (flag === "-f" || flag === "--file") file = value;
      flags.push(flag);
    } else words.push(arg);
  }
  const scope =
    file !== undefined
      ? { file }
      : flags.includes("--global") || flags.includes("--system")
        ? "user"
        : "repository";
  const has = (...names: string[]) => names.some((name) => flags.includes(name));
  if (has("-e", "--edit")) return { names: null, scope };
  if (has("--rename-section", "--remove-section")) return { names: words, scope };
  if (has("--unset", "--unset-all", "--add", "--replace-all"))
    return { names: words.slice(0, 1), scope };
  if (flags.some((flag) => /^(?:--get|--list|-l$|--name-only)/.test(flag))) return null;
  // git 2.46 からのサブコマンドの形。オプションはサブコマンドの後ろにも書ける
  const action = words[0] ?? "";
  if (/^(?:set|unset|edit|rename-section|remove-section)$/.test(action)) {
    const inner = gitConfigWriteOf([
      "config",
      ...flags.filter((flag) => /^--(?:global|system)$/.test(flag)),
      ...(file === undefined ? [] : ["--file", file]),
      ...(action === "set" ? ["--add"] : [`--${action}`]),
      ...words.slice(1),
    ]);
    return inner;
  }
  if (action === "get" || action === "list") return null;
  return words.length >= 2 ? { names: words.slice(0, 1), scope } : null;
}

function analyzeGit(args: readonly string[], context: Context): void {
  const cwd = gitCwd(context.cwd, args, context.options);
  const k = gitSubcommandIndex(args);
  const sub = args[k];
  const configWrite = gitConfigWriteOf(args);
  if (configWrite !== null && typeof configWrite.scope === "object") {
    add(context, configWrite.scope.file, "git config --file", cwd);
  }
  const rest = args.slice(k + 1);
  const dashdash = rest.indexOf("--");
  const operands = operandsOf(rest, false);
  if (sub === "rm" || sub === "mv") {
    for (const operand of operands) add(context, operand, `git ${sub}`, cwd);
  } else if (sub === "checkout") {
    // ほかのコミットから取り出す形（git checkout <コミット> -- <パス>）だけ。HEAD や index に戻すのは書き換えにならない。
    const before = operandsOf(dashdash === -1 ? rest : rest.slice(0, dashdash), false);
    const paths = dashdash === -1 ? before.slice(1) : rest.slice(dashdash + 1);
    const source = before[0];
    if (source !== undefined && paths.length > 0) {
      for (const path of paths) add(context, path, "git checkout <コミット> --", cwd);
    }
  } else if (sub === "restore") {
    const hasSource = rest.some(
      (arg) => arg === "-s" || arg.startsWith("--source") || /^-s./.test(arg),
    );
    if (hasSource) {
      const filtered = rest.filter(
        (_arg, index) => !(rest[index - 1] === "-s" || rest[index - 1] === "--source"),
      );
      for (const operand of operandsOf(filtered, false))
        add(context, operand, "git restore --source", cwd);
    }
  }
}

/** find の -delete・-exec <書き換えるコマンド> は、探し始める場所を書き込み先とする。 */
function analyzeFind(args: readonly string[], context: Context): void {
  const starts: string[] = [];
  let k = 0;
  while (k < args.length && !/^[-(!]/.test(args[k] as string)) starts.push(args[k++] as string);
  const rest = args.slice(k);
  let writes = rest.includes("-delete");
  for (let j = 0; j < rest.length; j++) {
    if (/^-(exec|execdir|ok|okdir)$/.test(rest[j] as string)) {
      const name = commandName(rest[j + 1] ?? "");
      if (
        WRITE_ALL_OPERANDS.has(name) ||
        WRITE_DESTINATION.has(name) ||
        name === "sed" ||
        name === "perl"
      )
        writes = true;
    }
  }
  if (writes)
    for (const start of starts.length === 0 ? ["."] : starts)
      add(context, start, "find -delete・-exec");
}

/** rg が自分で波かっこを展開する、絞り込むグロブ（`-g`・`--glob`・`--iglob` の値。除く `!` のものは読まない） */
function ripgrepGlobs(args: readonly string[]): string[] {
  return args.flatMap((arg, at) => {
    const glob = /^(?:-\w*g|--i?glob)$/.test(args[at - 1] ?? "")
      ? arg
      : /^(?:-\w*?g|--i?glob=)(.+)$/s.exec(arg)?.[1];
    return glob === undefined || glob.startsWith("!") ? [] : [glob];
  });
}

/** 受け取った名前を並べるか数えるだけで、ほかに渡さない後ろのコマンド */
function onlyShows(command: SimpleCommand): boolean {
  const [name = "", ...args] = command.words;
  const options = new Map([
    ["head", /^(?:-[nc]?\d*|\d+)$/],
    ["tail", /^(?:-[nc]?\d*|\d+)$/],
    ["wc", /^-[lwcmL]+$/],
    ["sort", /^-[bdfghnruV]+$/],
    ["uniq", /^-[cdiu]+$/],
  ]).get(name);
  return options !== undefined && args.every((arg) => options.test(arg));
}

/** 絶対パスか（一時ディレクトリと `$(mktemp ...)` の値も、絶対パスとして扱う）。 */
function isAbsolutePath(path: string): boolean {
  return (
    isAbsolute(path) ||
    /^[A-Za-z]:[\\/]/.test(path) ||
    path.startsWith(TMPDIR_BASE) ||
    path.startsWith(MKTEMP_START)
  );
}

/** path.resolve と同じだが、ANY で始まるパスは（どこを指すかわからないので）そのまま返す。 */
function resolveLike(cwd: string, path: string): string {
  if (path.startsWith(ANY) || isAbsolutePath(path)) return path;
  return `${cwd.replace(/[\\/]+$/, "")}/${path}`;
}

function nested(script: string, context: Context, powershell: boolean, source: string): void {
  context.state.nested = true;
  if (context.depth >= MAX_DEPTH) {
    add(context, ANY, `${source}（入れ子が深すぎる）`);
    context.state.complete = false;
    return;
  }
  const inner: Context = { ...context, depth: context.depth + 1 };
  analyzeScript(script, inner, powershell);
}

function analyzeScript(script: string, context: Context, powershell: boolean): void {
  const lookup = (name: string): string | undefined => {
    if (name === "HOME") return context.options.env.HOME ?? context.options.home;
    return context.options.env[name];
  };
  if (powershell && /\[(system\.)?io\./i.test(script)) {
    // .NET を直接呼ぶ（[System.IO.File]::WriteAllText など）。引数の文字列を書き込み先の候補にする。
    addCodeStrings(context, script, ".NET の呼び出し");
  }
  if (powershell && POWERSHELL_REPEATS.test(script)) context.state.repeats++;
  const lexed = powershell ? lexPowerShell(script, lookup) : lexBash(script, lookup, context.state);
  if (!lexed.complete) context.state.complete = false;
  // それぞれのコマンドの出力が、ほかのコマンドかファイルに渡りうるか。パイプの後ろから見る
  const { commands } = lexed;
  const used: boolean[] = [];
  for (let at = commands.length - 1; at >= 0; at--) {
    const next = commands[at + 1];
    used[at] =
      (commands[at] as SimpleCommand).redirects.some(({ target }) => target !== "/dev/null") ||
      (next?.piped === true && (!onlyShows(next) || used[at + 1] === true));
  }
  // ループの出力が渡るなら、中のコマンドの出力も渡る
  const loopUsed = commands.some(({ words }, at) => words[0] === "done" && used[at]);
  for (const [index, command] of commands.entries()) {
    const outputUsed = loopUsed || used[index] === true;
    analyzeCommand(command, context, powershell, outputUsed, commands[index - 1]);
  }
  for (const substitution of lexed.substitutions) {
    nested(substitution, context, powershell, "コマンドの置き換えの中");
  }
}

// ---------------------------------------------------------------------------------------------
// mktemp（docs/decisions.md の M3 #106）

type MktempPlace = {
  /** 作る場所。乱数に置き換わる部分は `*`、一時ディレクトリは TMPDIR_BASE。 */
  readonly path: string;
  /** 作業ディレクトリから見た相対パスか。 */
  readonly relative: boolean;
};

/**
 * mktemp（GNU coreutils と BSD の共通の形）の引数から、作る場所を読む。読めない形なら undefined。
 * テンプレートがなければ、一時ディレクトリ（-p・--tmpdir の値か TMPDIR か /tmp）の下の `tmp.*`。
 */
function mktempPlace(args: readonly string[]): MktempPlace | undefined {
  let dir: string | undefined;
  let useDir = false;
  let deprecatedT = false;
  let suffix = "";
  const operands: string[] = [];
  for (let k = 0; k < args.length; k++) {
    const arg = args[k] as string;
    if (hasMark(arg)) return undefined;
    if (arg === "--") {
      operands.push(...args.slice(k + 1));
      break;
    }
    if (arg === "--directory" || arg === "--quiet" || arg === "--dry-run") continue;
    if (arg === "--tmpdir") useDir = true;
    else if (arg.startsWith("--tmpdir=")) {
      useDir = true;
      dir = arg.slice("--tmpdir=".length);
    } else if (arg.startsWith("--suffix=")) suffix = arg.slice("--suffix=".length);
    else if (arg.startsWith("-") && arg.length > 1) {
      for (let c = 1; c < arg.length; c++) {
        const flag = arg[c] as string;
        if (flag === "t") deprecatedT = true;
        else if (flag === "p") {
          useDir = true;
          dir = c + 1 < arg.length ? arg.slice(c + 1) : args[++k];
          break;
        } else if (!"dqu".includes(flag)) return undefined;
      }
    } else operands.push(arg);
  }
  if (operands.length > 1 || /[\\/]/.test(suffix)) return undefined;
  const template = operands[0] ?? "tmp.XXXXXXXXXX";
  if (operands.length === 0) useDir = true;
  const xs = /X{3,}$/.exec(template);
  if (xs === null) return undefined;
  const pattern = `${template.slice(0, xs.index)}*${suffix}`;
  if (!useDir && !deprecatedT) return { path: pattern, relative: !isAbsolutePath(template) };
  if (/[\\/]/.test(template)) return undefined;
  // GNU の -t は、TMPDIR があれば -p より先に使う。どちらになるかわからないので読まない。
  if (deprecatedT && dir !== undefined && dir !== "") return undefined;
  const base = dir === undefined || dir === "" ? TMPDIR_BASE : dir;
  if (!isAbsolutePath(base)) return undefined;
  return { path: `${base.replace(/[\\/]+$/, "")}/${pattern}`, relative: false };
}

/** 環境変数の値を変えうるコマンド。名前を組み立てて TMPDIR を変えられるので、名前に関係なく見る。 */
const VARIABLE_SETTERS = new Set([
  "export",
  "declare",
  "typeset",
  "local",
  "readonly",
  "read",
  "mapfile",
  "readarray",
  "getopts",
  "let",
  "eval",
  "source",
  ".",
]);

/** パスの先頭で一時ディレクトリの変数を読む形（#268）。値を変えないので、書き換えの見分けでは除く。 */
const TEMP_VARIABLE_READ = {
  bash: /\$(?:\{(?:TMPDIR|TEMP|TMP)\}|(?:TMPDIR|TEMP|TMP)(?![A-Za-z0-9_]))(?=["']?[\\/])/g,
  powershell: /\$env:(?:TMPDIR|TEMP|TMP)(?![A-Za-z0-9_])(?=["']?[\\/])/gi,
};

/**
 * 同じ呼び出しの中で、一時ディレクトリ（mktemp が使う TMPDIR と、TEMP_VARIABLES）を変えうるか。
 * パスの先頭で読む形を除いても、どこかに変数の名前があるか、変数を変えうるコマンドがあれば変えうるとする（#268）。
 */
function mayChangeTmpdir(
  script: string,
  commands: readonly CommandUse[],
  powershell: boolean,
): boolean {
  // Bash の変数名は大文字小文字を区別する（--tmpdir は変数ではない）。PowerShell の $env: は区別しない。
  const rest = script.replace(
    powershell ? TEMP_VARIABLE_READ.powershell : TEMP_VARIABLE_READ.bash,
    "",
  );
  const names = /(?<![A-Za-z0-9_])(?:TMPDIR|TEMP|TMP)(?![A-Za-z0-9_])/;
  return (
    (powershell ? new RegExp(names.source, "i") : names).test(rest) ||
    // PowerShell は、env: ドライブ（名前を組み立てられる）と .NET からも環境変数を変えられる
    (powershell && (/(?<!\$)env:/i.test(rest) || /SetEnvironmentVariable/i.test(rest))) ||
    commands.some(
      (command) =>
        VARIABLE_SETTERS.has(command.name) ||
        command.name.includes(ANY) ||
        (command.name === "printf" && command.args.some((arg) => /^-[A-Za-z]*v/.test(arg))),
    )
  );
}

const MKTEMP_VALUE = new RegExp(
  `${MKTEMP_START}([^${MKTEMP_START}${MKTEMP_END}]*)${MKTEMP_END}`,
  "g",
);

/**
 * `$(mktemp ...)` の値を含む文字列の、ありうる値。mktemp が作った場所と、失敗して空になったとき。
 * 1 つの文字列に 2 つ以上あれば、何にでもなりうるとする。
 */
function mktempAlternatives(text: string, whenEmpty: readonly string[]): string[] {
  const count = text.match(MKTEMP_VALUE)?.length ?? 0;
  if (count === 0) return [text];
  if (count > 1) return [text.replace(MKTEMP_VALUE, ANY)];
  const empty = text.replace(MKTEMP_VALUE, "");
  return [text.replace(MKTEMP_VALUE, "$1"), ...(empty === "" ? whenEmpty : [empty])];
}

/** 解析の後で、一時ディレクトリと `$(mktemp ...)` の値を、照合できる形に直す。 */
function settleMktemp(context: Context, script: string, powershell: boolean): void {
  const { options } = context;
  const env = options.env.TMPDIR;
  const base = mayChangeTmpdir(script, context.commands, powershell)
    ? ANY
    : env === undefined || env === ""
      ? "/tmp"
      : isAbsolute(env) || /^[A-Za-z]:[\\/]/.test(env)
        ? env
        : ANY;
  const settle = (text: string) => localPath(text.replaceAll(TMPDIR_BASE, base), options);
  const targets = context.targets.splice(0);
  const seen = new Set<string>();
  for (const target of targets) {
    // 失敗して cd "" なら元の場所に、cd だけなら HOME に留まる
    const cwds = mktempAlternatives(target.cwd, [options.cwd, options.home]);
    for (const path of mktempAlternatives(target.path, [])) {
      for (const cwd of cwds) {
        const settled = { ...target, path: settle(path), cwd: settle(cwd) };
        const key = `${settled.path}\n${settled.cwd}`;
        if (settled.path === "" || seen.has(key)) continue;
        seen.add(key);
        context.targets.push(settled);
      }
    }
  }
  const commands = context.commands.splice(0);
  for (const command of commands) {
    const strip = (text: string) => settle(text.replace(MKTEMP_VALUE, "$1"));
    context.commands.push({
      name: strip(command.name),
      args: command.args.map(strip),
      cwd: strip(command.cwd),
    });
  }
}

export type ShellAnalysis = {
  readonly targets: WriteTarget[];
  /** 中身を読みうるパス（M5 #179） */
  readonly reads: ReadTarget[];
  /** 動かすコマンド（入れ子の bash -c・$(...)・pwsh -c などの中も含む） */
  readonly commands: CommandUse[];
  /** 引用符やかっこの閉じ忘れと、深すぎる入れ子がなく、すべて読めたか（#462） */
  readonly complete: boolean;
};

/** ファイルの名前として読まれない引数を、drop のときだけ外す */
function dropTexts<T extends object>(found: Found<T>[], drop: boolean): void {
  for (const item of found.splice(0)) {
    const { text, ...kept } = item;
    if (text !== true || !drop) found.push(kept as Found<T>);
  }
}

/** 引用符の中の波かっこのうち、合計に関係なく、いつも展開して照らす数 */
const SMALL_BRACES = 16;

/**
 * 波かっこを展開した語の大きさの合計を、上限までにする（MAX_BRACE_FORMS_SIZE）。引用符の中の大きなものは、合計か 1 語の上限を超えたら、受け取った
 * コマンドが展開しうるものと、残りが名前だけのものを何にでもなりうるとし、空白か `"` のあるもの（コードや JSON のことが多い）は
 * `*` にして照らす。全体が 1 つの波かっこなら、中の項目も 1 つずつ照らす
 */
function settleBraces(reads: readonly Found<ReadTarget>[], state: Expansion): Found<ReadTarget>[] {
  let quoted = 0;
  return reads.flatMap(({ braces, ...read }) => {
    if (braces === "shell") countShellBraces(state, read.path);
    else {
      const overflows = braceListOverflows(read.path);
      if (braceFormCount(read.path) > SMALL_BRACES) quoted += braceSize(read.path);
      else if (!overflows) return [read];
      if (overflows || quoted > MAX_BRACE_FORMS_SIZE) {
        const rest = withoutBraces(read.path);
        const code =
          braces !== "tool" &&
          /[\s"]/.test(read.path) &&
          (rest === "*" || !/^[\w./\\*~:@-]*$/.test(rest));
        const items = code && rest === "*" ? new Set(read.path.split(/[{},]/)) : [];
        const paths = code ? [rest, ...items] : ANY_NAMES;
        return paths.map((path) => ({ ...read, path }));
      }
    }
    return [read];
  });
}

/** 引数の絞り込みが読みうる場所の材料を付ける（ReadTarget の places）。同じコマンドの引数は、同じ物を分け合う */
function settlePlaces(
  reads: readonly Found<ReadTarget>[],
  { state, options }: Context,
  textsDropped: boolean,
): ReadTarget[] {
  const made = new Map<CommandWords, ReadPlaces>();
  const undecided: ReadPlaces | undefined =
    state.brings === null
      ? undefined
      : {
          cwds: [],
          words: [],
          undecided: `同じ呼び出しの \`${state.brings}\` が、読む場所のファイルを増やすか入れ替えうる。2 回の呼び出しに分け、\`${state.brings}\` が終わってから読む`,
        };
  return reads.map(({ command, ...read }) => {
    if (command === undefined) return read;
    if (undecided !== undefined) return { ...read, places: undecided };
    if (state.cwds === null || (state.homeChanges && state.usesHome)) return read;
    if (state.gitChanges && state.gitReads.has(command)) return read;
    let places = made.get(command);
    if (places === undefined) {
      const words = command
        .filter(({ notFile }) => !(notFile && textsDropped))
        .map(({ text }) => localPath(text, options));
      places = { cwds: [...state.cwds], words: [...new Set([...words, ...state.brought])] };
      made.set(command, places);
    }
    return { ...read, places };
  });
}

/** シェルのコマンドの文字列から、書き込み先と動かすコマンドを取り出す。 */
export function analyzeShell(
  command: string,
  options: AnalyzeOptions,
  powershell: boolean,
): ShellAnalysis {
  const context: Context = {
    cwd: options.cwd,
    options,
    targets: [],
    reads: [],
    commands: [],
    state: {
      complete: true,
      nested: false,
      cwds: new Set([options.cwd]),
      brought: [],
      homeChanges: MOVE_CHANGES.test(command),
      gitChanges:
        GIT_CHANGES.test(command) || Boolean(options.env.GIT_DIR || options.env.GIT_WORK_TREE),
      usesHome: command.includes("~"),
      gitReads: new Set(),
      repeats: 0,
      pushed: 0,
      brings: null,
      expanded: 0,
      braces: 0,
    },
    depth: 0,
  };
  if (hasMark(command)) add(context, ANY, "制御文字を含むコマンド");
  analyzeScript(command, context, powershell);
  const shape = powershell || context.state.nested ? "other" : callShape(command);
  const textsDropped = shape === "plain" || shape === "loop";
  dropTexts(context.reads, textsDropped);
  dropTexts(context.targets, shape === "plain" || shape === "scripts");
  const reads = settlePlaces(settleBraces(context.reads, context.state), context, textsDropped);
  settleMktemp(context, command, powershell);
  return {
    targets: context.targets,
    reads,
    commands: context.commands,
    complete: context.state.complete,
  };
}

/** Bash のコマンドの文字列から、書き込み先を取り出す。 */
export function analyzeBash(command: string, options: AnalyzeOptions): WriteTarget[] {
  return analyzeShell(command, options, false).targets;
}

/** PowerShell のコマンドの文字列から、書き込み先を取り出す。 */
export function analyzePowerShell(command: string, options: AnalyzeOptions): WriteTarget[] {
  return analyzeShell(command, options, true).targets;
}

/** パスにワイルドカードか、展開できない部分があるか。 */
export function hasWildcard(path: string): boolean {
  return hasWildcardChar(path);
}
