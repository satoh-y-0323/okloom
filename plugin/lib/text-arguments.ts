// コマンドの引数のうち、ファイルの名前として読まれない所（検索語・式・コミットのメッセージ・探す名前）を見分ける。
// PreToolUse hook とトレースの検査（どちらも shell-writes.ts を通す）が、秘密らしいファイルの読み取りと書き込み先の候補から
// 外すのに使う（docs/decisions.md「#462」）。
//
// 外してよいと言い切れるときだけ外す。表にないオプション、省略した長い名前、1 語が複数の引数に割れうる語が前にあるとき、
// ファイルを読み書きできる命令のある式は、位置を読み切れないものとして外さない（呼ぶ側はいつもどおり判定する）。

/** コマンドのオプション。文字の並びは 1 文字のオプション */
type Spec = {
  /** 値を取らない */
  readonly flags: string;
  /** 次の語か、くっつけた残りを値に取る */
  readonly values: string;
  /** 値を取るならくっつけた残りだけ（`-S<keyid>` など） */
  readonly attached?: string;
  /** 長いオプション（空白区切り）。値を取らないか、`=` のときだけ値を取る */
  readonly longFlags: string;
  /** 長いオプション（空白区切り）。次の語か `=` の後を値に取る */
  readonly longValues: string;
  /** 値を 2 つ取る長いオプション（空白区切り） */
  readonly longPairs?: string;
  /** 値がファイルの名前でないオプション（空白区切り） */
  readonly texts?: string;
  /** 最初の引数がファイルの名前でないコマンドで、それをファイルの名前に変えるオプション（空白区切り） */
  readonly fileFirst?: string;
  /** 最初の引数が検索語か式か。式なら、ファイルを読み書きする命令がないかを確かめる */
  readonly first?: true | ((program: string) => boolean);
  /** 引数の後ろに書いたオプションも、どの環境でもオプションとして読むか */
  readonly permutes?: true;
};

/**
 * 出典：https://www.gnu.org/software/grep/manual/grep.html ・
 * https://github.com/freebsd/freebsd-src/blob/main/usr.bin/grep/grep.c ・
 * https://github.com/apple-oss-distributions/text_cmds/blob/main/grep/grep.c （2026-12-26 に確かめた）。
 * `--context` が次の語を値に取るかは grep によって違うので、取らないものとして読む（取る grep では、値だけを外す）
 */
const GREP: Spec = {
  flags: "EFGPivywxcLloqsbHhnTUzaIrRu0123456789",
  values: "efmABCdD",
  longFlags:
    "extended-regexp fixed-strings basic-regexp perl-regexp ignore-case no-ignore-case invert-match word-regexp line-regexp count color colour files-without-match files-with-matches only-matching quiet silent no-messages byte-offset with-filename no-filename line-number initial-tab null text recursive dereference-recursive line-buffered binary null-data context",
  longValues:
    "regexp file max-count after-context before-context directories devices include exclude exclude-dir exclude-from label binary-files",
  texts: "e regexp",
  fileFirst: "e f regexp file",
  first: true,
};

/** 出典：https://github.com/BurntSushi/ripgrep/blob/master/crates/core/flags/defs.rs （2026-12-26 に確かめた） */
const RIPGREP: Spec = {
  flags: "sFLwxiSclnNoqpPUabvz0.uHIhV",
  values: "efgtTABCmMrEjd",
  longFlags:
    "case-sensitive ignore-case smart-case fixed-strings follow word-regexp line-regexp count count-matches files-with-matches files-without-match line-number no-line-number only-matching quiet pretty pcre2 multiline multiline-dotall text invert-match null hidden no-ignore no-ignore-vcs no-heading heading with-filename no-filename column json stats trim vimgrep unrestricted no-messages no-config passthru",
  longValues:
    "regexp file glob iglob type type-not after-context before-context context max-count max-columns replace encoding threads max-depth max-filesize sort sortr color colors engine context-separator pre pre-glob ignore-file",
  texts: "e regexp",
  fileFirst: "e f regexp file",
  first: true,
  permutes: true,
};

/** 出典：https://jqlang.org/manual/ ・https://github.com/jqlang/jq/blob/master/src/main.c （2026-12-26 に確かめた）。`-f` は最初の引数をファイルにする版があるので、あれば外さない */
const JQ: Spec = {
  flags: "nrjaCMSces",
  values: "L",
  longFlags:
    "null-input raw-input raw-output raw-output0 join-output ascii-output color-output monochrome-output sort-keys compact-output exit-status slurp seq stream stream-errors tab unbuffered args jsonargs",
  longValues: "indent library-path",
  longPairs: "arg argjson slurpfile rawfile argfile",
  // モジュールは、ファイルから読む
  first: (program) => !/\b(?:import|include|modulemeta)\b|\0/.test(program),
};

/** 出典：https://pubs.opengroup.org/onlinepubs/9799919799/utilities/awk.html ・https://www.gnu.org/software/gawk/manual/gawk.html （2026-12-26 に確かめた） */
const AWK: Spec = {
  flags: "",
  values: "Fv",
  longFlags: "",
  longValues: "",
  // ファイル・コマンド・引数の一覧に触れうる書き方（比較の `>` も含む）
  first: (program) => !/getline|system|ARGV|ARGC|[|>@\0]/.test(program),
};

/**
 * 出典：https://www.gnu.org/software/sed/manual/sed.html ・
 * https://github.com/freebsd/freebsd-src/blob/main/usr.bin/sed/main.c （2026-12-26 に確かめた）。
 * `-l` と `-I` は、値を取るかが sed によって違うので載せない
 */
const SED: Spec = {
  flags: "nErsuzba",
  values: "ef",
  attached: "i",
  longFlags:
    "quiet silent debug follow-symlinks in-place posix regexp-extended separate sandbox unbuffered null-data zero-terminated binary",
  longValues: "expression file",
  texts: "e expression",
  fileFirst: "e f expression file",
  first: (script) => sedCommands(script) === "plain",
};

/** git のサブコマンド。出典：https://git-scm.com/docs の git-<名前> ・https://github.com/git/git の builtin/<名前>.c （2026-12-26 に確かめた） */
const GIT: Readonly<Record<string, Spec>> = {
  grep: {
    flags: "aIirwvhHEGPFnlLzocpWq0123456789",
    values: "efABCm",
    longFlags:
      "cached untracked no-index text ignore-case word-regexp invert-match full-name extended-regexp basic-regexp perl-regexp fixed-strings line-number column files-with-matches name-only files-without-match null only-matching count color no-color break heading show-function function-context quiet recurse-submodules",
    longValues: "after-context before-context context max-count max-depth threads",
    texts: "e",
    fileFirst: "e f",
    first: true,
  },
  commit: {
    flags: "apsvqneoiz",
    values: "mFcCt",
    attached: "Su",
    longFlags:
      "all patch signoff no-signoff verbose quiet no-verify verify edit no-edit amend allow-empty allow-empty-message only include dry-run short branch porcelain long null reset-author status no-status no-post-rewrite no-gpg-sign gpg-sign untracked-files",
    longValues:
      "message file author date template cleanup trailer reuse-message reedit-message fixup squash pathspec-from-file",
    texts: "m message",
    permutes: true,
  },
  tag: {
    flags: "asfdlvie",
    values: "mFu",
    attached: "n",
    longFlags: "annotate sign no-sign force delete list verify ignore-case edit create-reflog",
    longValues: "message file local-user cleanup sort format points-at trailer",
    texts: "m message",
    permutes: true,
  },
  merge: {
    flags: "nqve",
    values: "mFsX",
    attached: "S",
    longFlags:
      "no-ff ff ff-only no-commit commit squash no-squash edit no-edit stat no-stat quiet verbose no-verify signoff allow-unrelated-histories abort continue quit gpg-sign no-gpg-sign log no-log",
    longValues: "message file strategy strategy-option cleanup into-name",
    texts: "m message",
    permutes: true,
  },
  log: {
    flags: "puzsmcgiEFPRarwbt0123456789",
    values: "nSGLOlI",
    attached: "MCBUX",
    longFlags:
      "oneline all graph stat shortstat numstat patch no-patch name-only name-status reverse no-merges merges follow first-parent branches tags remotes decorate no-decorate abbrev-commit regexp-ignore-case extended-regexp fixed-strings perl-regexp basic-regexp invert-grep all-match pickaxe-regex pickaxe-all color no-color format pretty",
    longValues: "grep author committer since until after before max-count skip date",
    texts: "S G grep",
    permutes: true,
  },
};

const COMMANDS: Readonly<Record<string, Spec>> = {
  grep: GREP,
  egrep: GREP,
  fgrep: GREP,
  rg: RIPGREP,
  jq: JQ,
  awk: AWK,
  gawk: AWK,
  mawk: AWK,
  sed: SED,
  gsed: SED,
};

/** 展開できない部分（shell-writes.ts の ANY と同じ） */
const UNKNOWN = "\u0000";

/**
 * sed の式の命令。plain はファイルにもコマンドにも触れない。variable は、命令かフラグが展開できない部分（変数など）で
 * 決まり、ほかは plain。other は、ファイルを読み書きする命令（r・R・w・W と、s の w）・コマンドを動かす命令（e と、s の e）が
 * あるか、読み切れない。区切りの中の `[…]` に区切りの文字があると、読み方が sed によって違うので other にする
 */
export function sedCommands(script: string): "plain" | "variable" | "other" {
  let i = 0;
  let variable = false;
  /** ここまでの `[` は、閉じる `]` までに区切りの文字がないと分かっている */
  let checked = 0;
  /** 区切り delimiter までを読み飛ばす。読めなければ false */
  const section = (delimiter: string): boolean => {
    checked = i;
    for (; i < script.length; i++) {
      const c = script[i];
      if (c === "\\") i++;
      else if (c === "\n") return false;
      else if (c === delimiter) {
        i++;
        return true;
      } else if (c === "[" && i >= checked) {
        const from = i + (script[i + 1] === "^" ? 2 : 1);
        const end = script.indexOf("]", from + 1);
        if (end !== -1 && script.slice(from, end).includes(delimiter)) return false;
        checked = end === -1 ? script.length : end - 2;
      }
    }
    return false;
  };
  const skip = (pattern: RegExp): string => {
    const found = new RegExp(pattern.source, "y");
    found.lastIndex = i;
    const text = found.exec(script)?.[0] ?? "";
    i += text.length;
    return text;
  };
  /** 番地 1 つ。読めなければ false、なければ何もしない */
  const address = (): boolean => {
    if (skip(/[0-9~+$\0]+/) !== "") return true;
    const c = script[i];
    if (c !== "/" && c !== "\\") return true;
    i += c === "/" ? 1 : 2;
    const delimiter = script[i - 1];
    if (delimiter === undefined || !section(delimiter)) return false;
    skip(/[IM]*/);
    return true;
  };
  for (;;) {
    skip(/[\s;{}]+/);
    if (i >= script.length) return variable ? "variable" : "plain";
    const start = i;
    if (!address()) return "other";
    skip(/\s*/);
    if (script[i] === ",") {
      i++;
      skip(/\s*/);
      if (!address()) return "other";
    }
    const addressed = script.slice(start, i);
    skip(/[\s!]*/);
    const command = script[i++];
    if (command === undefined || command === ";" || command === "}" || command === "\n") {
      // 番地だけで終わるのは、命令が展開できない部分の中にあるとき
      if (!addressed.includes(UNKNOWN)) return "other";
      variable = true;
      i--;
      continue;
    }
    if (command === "{") continue;
    if (command === "#" || "aic:".includes(command)) {
      while (i < script.length && script[i] !== "\n") i += script[i] === "\\" ? 2 : 1;
      continue;
    }
    if ("btT".includes(command)) skip(/[^;}\n]*/);
    else if (command === "s" || command === "y") {
      const delimiter = script[i++];
      if (delimiter === undefined || /[\\\n\0]/.test(delimiter)) return "other";
      if (!section(delimiter) || !section(delimiter)) return "other";
      if (command === "s" && skip(/[gpiIMm0-9\0]*/).includes(UNKNOWN)) variable = true;
    } else if ("qQlL".includes(command)) skip(/\s*[0-9]*/);
    else if (!"dDpPhHgGxnNzF=".includes(command)) return "other";
    if (!/^\s*(?:$|[;}#\n])/.test(script.slice(i))) return "other";
  }
}

/** コマンドの引数の読み方。files は、オプションとその値でない引数 */
type Reading = {
  /** ファイルの名前として読まれない引数の位置 */
  readonly texts: ReadonlySet<number>;
  /** 式か検索語を値に取るオプションがなく、最初の引数がそれか（位置） */
  readonly first: number | null;
};

const NOTHING: Reading = { texts: new Set(), first: null };
const words = (text: string | undefined): readonly string[] => text?.split(" ") ?? [];

/** 割れてできた語のどれかが、オプションになりうるか。`src/*.ts` のように頭が決まっていれば、ならない */
function mayAddOption(arg: string): boolean {
  return arg.includes(UNKNOWN) || /^[*?[{]|\s/.test(arg);
}

/**
 * 表のとおりに引数を読む。読み切れなければ null。
 * 変数などがオプションに展開されると、最初の引数はファイルに変わる（`grep x -e .` の x）。strict なら、
 * その形も読み切れないとする
 */
function readArguments(
  spec: Spec,
  args: readonly string[],
  splits: readonly boolean[],
  strict: boolean,
): Reading | null {
  const texts = new Set<number>();
  const operands: number[] = [];
  const used = new Set<string>();
  // ここより後ろは、前の語が複数の引数に割れて、位置がずれうる
  const firstSplit = splits.indexOf(true);
  const end = args.indexOf("--");
  const options = end === -1 ? args : args.slice(0, end);
  if (strict && options.some((arg, k) => splits[k] && mayAddOption(arg))) return null;
  const certain = (at: number): boolean => firstSplit === -1 || at < firstSplit;
  const take = (name: string, at: number): void => {
    used.add(name);
    if (!words(spec.texts).includes(name) || !certain(at)) return;
    if (operands.length === 0 || spec.permutes === true) texts.add(at);
  };
  for (let k = 0; k < args.length; k++) {
    const arg = args[k] as string;
    if (strict && arg.startsWith(UNKNOWN)) return null;
    if (arg === "--") {
      for (let j = k + 1; j < args.length; j++) operands.push(j);
      break;
    }
    if (!arg.startsWith("-") || arg === "-") {
      operands.push(k);
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = arg.slice(2, eq === -1 ? undefined : eq);
      if (words(spec.longPairs).includes(name) && eq === -1) k += 2;
      else if (words(spec.longValues).includes(name)) take(name, eq === -1 ? ++k : k);
      else if (!words(spec.longFlags).includes(name)) return null;
      continue;
    }
    for (let c = 1; c < arg.length; c++) {
      const letter = arg[c] as string;
      if (spec.attached?.includes(letter)) break;
      if (spec.values.includes(letter)) {
        take(letter, c + 1 < arg.length ? k : ++k);
        break;
      }
      if (!spec.flags.includes(letter)) return null;
    }
  }
  const first = operands[0];
  const named = words(spec.fileFirst).some((name) => used.has(name));
  return {
    texts,
    first:
      spec.first === undefined || named || first === undefined || !certain(first) ? null : first,
  };
}

/** find の、値が探す名前の式。出典：https://www.gnu.org/software/findutils/manual/html_mono/find.html （2026-12-26 に確かめた） */
const FIND_NAMES = /^-(?:i?name|i?path|i?wholename|i?regex|i?lname)$/;

/** 見つけた名前をほかのコマンドに渡すか、ファイルに書く find の式 */
const FIND_ACTIONS = /^-(?:exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls|files0-from)$/;

export type TextArgumentOptions = {
  /** その語が、複数の引数に割れうるか（引用符の外の変数・置き換え・ワイルドカード・波かっこ）。args と同じ並び */
  readonly splits: readonly boolean[];
  /** 出力（名前の一覧）を、ほかのコマンドかファイルに渡しうるか */
  readonly outputUsed: boolean;
};

/** 秘密らしいファイルの読み取りに数えない引数（検索語・式・コミットのメッセージ・探す名前）の位置 */
export function textArguments(
  name: string,
  args: readonly string[],
  options: TextArgumentOptions,
): ReadonlySet<number> {
  const { splits } = options;
  if (name === "find") {
    const from = args.findIndex((arg) => /^[-(!]/.test(arg));
    if (
      options.outputUsed ||
      from === -1 ||
      splits.includes(true) ||
      args.some((arg, k) => FIND_ACTIONS.test(arg) || (k > 0 && arg.startsWith(UNKNOWN)))
    )
      return NOTHING.texts;
    return new Set(
      args.flatMap((arg, k) =>
        k >= from && FIND_NAMES.test(arg) && k + 1 < args.length ? [k + 1] : [],
      ),
    );
  }
  if (name === "select-string" || name === "sls") {
    const at = args.findIndex((arg) => /^-pattern$/i.test(arg)) + 1;
    return at === 0 || splits.slice(0, at + 1).includes(true) ? NOTHING.texts : new Set([at]);
  }
  let spec = COMMANDS[name];
  let skipped = 0;
  if (name === "git") {
    while (/^-[cC]$/.test(args[skipped] ?? "")) skipped += 2;
    while (args[skipped] === "--no-pager") skipped++;
    spec = GIT[args[skipped] ?? ""];
    skipped++;
  }
  if (spec === undefined || splits.slice(0, skipped).includes(true)) return NOTHING.texts;
  const rest = args.slice(skipped);
  const read = readArguments(spec, rest, splits.slice(skipped), true);
  if (read === null) return NOTHING.texts;
  const harmless = (at: number): boolean =>
    typeof spec.first !== "function" || spec.first(rest[at] as string);
  const found = [...read.texts, ...(read.first === null ? [] : [read.first])].filter((at) =>
    // 値をくっつけた `-e<式>`・`--expression=<式>` は、そのままでは式として読めないので外さない
    (rest[at] as string).startsWith("-") && typeof spec.first === "function" ? false : harmless(at),
  );
  return new Set(found.map((at) => at + skipped));
}

/** perl と ruby の、次の語がコードになるオプション。出典：https://perldoc.perl.org/perlrun ・https://docs.ruby-lang.org/en/master/ruby/options_md.html （2026-12-26 に確かめた） */
const CODE_OPTION: Readonly<Record<string, RegExp>> = {
  perl: /^-[acnplsStTuUwWX0-7]*[eE]$/,
  ruby: /^-[anplsSwW0-7]*e$/,
};

/**
 * ファイルを直接書き換える形（`sed -i`・`perl -i`・`ruby -i`）の引数のうち、式の位置。式の中身が変数で決まるときも含む。
 * ファイルに書く命令がそのまま書いてある sed の式は含まない
 */
export function inPlaceScripts(
  name: string,
  args: readonly string[],
  splits: readonly boolean[],
): ReadonlySet<number> {
  const code = CODE_OPTION[name];
  if (code !== undefined) {
    const found = new Set<number>();
    for (let k = 0; k + 1 < args.length && args[k] !== "--" && !splits[k]; k++) {
      if (!code.test(args[k] as string)) {
        // 最初の引数の後ろは、スクリプトかファイル
        if (!(args[k] as string).startsWith("-")) break;
      } else if (!splits[++k]) found.add(k);
    }
    return found;
  }
  const read = readArguments(SED, args, splits, false);
  if (read === null) return NOTHING.texts;
  const writesNothing = (at: number): boolean => sedCommands(args[at] as string) !== "other";
  const found = new Set([...read.texts].filter(writesNothing));
  if (read.first !== null) {
    // BSD の `-i ''` は、次の語を写しの名前に使う。式はその次
    const at = read.first + (args[read.first] === "" ? 1 : 0);
    const script = args[at];
    if (script !== undefined && !splits[at] && writesNothing(at)) found.add(at);
  }
  return found;
}
