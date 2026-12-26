// コマンドの引数のうち、ファイルの名前として読まれない所（検索語・式・コミットのメッセージ・探す名前）を見分ける。
// PreToolUse hook とトレースの検査（どちらも shell-writes.ts を通す）が、秘密らしいファイルの読み取りと書き込み先の候補から
// 外すのに使う（docs/decisions.md「#462」）。
//
// 安全と分かる単純な形だけを外し、ほかはすべて外さない（呼ぶ側はいつもどおり判定する）。まず呼び出し全体の文字列が単純な文の
// 並びかを確かめ（callShape）、次に、コマンドごとのオプションの表で引数の位置を決める。表にないオプション、省略した長い名前、
// 1 語が複数の引数に割れうる語が前にあるとき、決めた形に当たらない式は外さない。

/** 展開できない部分（shell-writes.ts の ANY と同じ） */
const UNKNOWN = "\u0000";

/** 区切り delimiter までの正規表現か置き換える文字列。`[…]` は、区切りも `[` も `\` も含まないものだけ */
const section = (delimiter: string): string =>
  `(?:[^${delimiter}\\\\\\n[]|\\\\[^\\n\\0]|\\[[^${delimiter}[\\]\\\\\\n]+\\])*`;

/** awk の、正規表現だけのパターンと、欄を並べるだけの `{print …}` */
const AWK_SIMPLE = new RegExp(
  `^(?:!?/${section("/")}/)?\\s*(?:\\{\\s*print\\s*(?:(?:\\$\\d+|\\$?NF|NR|"[^"\\\\\\n]*"|,)\\s*)*\\})?$`,
);

/** sed の、番地（なくてもよい）と、`p`・`d`・`q`・`=` か、ファイルにもコマンドにも触れない `s` の 1 命令。番地の数は変数でもよい */
const SED_SIMPLE = (() => {
  const address = `(?:[\\d\\0]+|\\$|/${section("/")}/)`;
  const replace = [..."/|,#:@"].map(
    (c) => `s[${c}]${section(c)}[${c}]${section(c)}[${c}][gpI0-9]*`,
  );
  return new RegExp(`^(?:${address}(?:,${address})?)? *(?:[pdq=]|${replace.join("|")})$`);
})();
const isSimpleSed = (script: string): boolean => SED_SIMPLE.test(script.trim());

/**
 * 名前で始まる文があれば、呼び出しの中の何も外さないもの。ほかのコマンドを引数か標準入力に取るもの（シェルを含む）、
 * 制御構文、変数・コマンドの意味・引数を変えうるシェルの組み込み（bash・zsh・fish・ksh）。シェルの外のコマンドは、
 * 同じ呼び出しのほかのコマンドの読み方を変えない。
 * 出典：https://www.gnu.org/software/bash/manual/bash.html （Shell Builtin Commands・Reserved Words）・
 * https://zsh.sourceforge.io/Doc/Release/Shell-Builtin-Commands.html ・
 * https://fishshell.com/docs/current/commands.html （2026-12-26 に確かめた）
 */
const NOT_PLAIN = new Set(
  (
    "bash sh zsh dash ash ksh fish busybox pwsh powershell cmd eval source . exec command builtin env sudo doas xargs " +
    "parallel nohup nice ionice time timeout stdbuf xvfb-run setsid unbuffer flock script watch npx " +
    "if then elif else fi for while until do done case esac in select function coproc repeat foreach end switch begin " +
    "alias unalias hash rehash unhash enable disable functions declare typeset local export readonly unset read readarray " +
    "mapfile getopts let set shift printf wait trap bind bindkey complete compgen compopt caller fc r history shopt setopt " +
    "jobs unsetopt emulate autoload unfunction zmodload zle zcompile zformat zparseopts zregexparse zstyle zsocket ztie zuntie " +
    "zselect sched vared print getln integer float private nocorrect noglob - nameref abbr argparse funcsave string status"
  ).split(" "),
);

/** PowerShell の文の頭に書いてよいコマンド（COMMANDS のほか）。どれも、ほかのコマンドの意味も変数も変えない */
const POWERSHELL_PLAIN =
  /^(?:git|echo|cat|gc|type|ls|dir|gci|pwd|cd|sl|sls|(?:set|push|pop)-location|(?:get|select|sort|measure|format|write|test|join|split|convertto|convertfrom|compare|group)-[a-z]+)$/;

/** 代入しても、シェルとコマンドの読み方が変わらない変数の名前（環境変数の習慣の大文字の名前と、zsh の path を除く） */
const PLAIN_VARIABLE = /^(?!(?:f|cd|module_)?path$|_$)(?:[A-Z]|[a-z_]\w*)$/;

/**
 * 呼び出し全体の文字列の形。plain は、単純な文を `;`・改行・`&&`・`||`・`|` でつないだだけで、展開（変数・置き換え・波かっこ）も
 * 代入もないもの。scripts は、そのうち二重引用符の中の `$名前`・`${名前}` と、代入だけの文もあるもの。ほかは other。
 * 見るのは書いてある字だけで、読めない字が 1 つでもあれば other にする
 */
export function callShape(source: string, powershell: boolean): "plain" | "scripts" | "other" {
  // 制御文字と、PowerShell が引用符・`-` として読むほかの文字
  if (/[^\P{Cc}\t\n]/u.test(source) || (powershell && /[\u2010-\u201f]|--%/.test(source)))
    return "other";
  let shape: "plain" | "scripts" = "plain";
  // いまの語（引用符も含む、書いてあるまま）と、いまの文の語の数
  let word = "";
  let count = 0;
  let assigns = false;
  const endWord = (): boolean => {
    if (word === "") return true;
    const variable = powershell ? undefined : /^(\w+)=/.exec(word)?.[1];
    if (count === 0) assigns = variable !== undefined;
    if (assigns) {
      if (variable === undefined || !PLAIN_VARIABLE.test(variable)) return false;
      shape = "scripts";
    } else if (count === 0) {
      const name =
        word
          .split("/")
          .at(-1)
          ?.toLowerCase()
          .replace(/\.(?:exe|cmd|bat)$/, "") ?? "";
      if (!/^[\w./-]+$/.test(word) || NOT_PLAIN.has(name)) return false;
      if (
        powershell &&
        !POWERSHELL_PLAIN.test(name) &&
        !Object.hasOwn(COMMANDS, name) &&
        name !== "find"
      )
        return false;
    }
    count++;
    word = "";
    return true;
  };
  for (let i = 0; i < source.length; ) {
    const rest = source.slice(i, i + 4);
    const c = source[i] as string;
    if (c === "'" || c === '"') {
      let end = i + 1;
      while (end < source.length && source[end] !== c) {
        if (c === '"' && (source[end] === "$" || source[end] === "`")) {
          // 後ろの `[` は、zsh では添え字になる
          const variable = /^\$(?:[A-Za-z_]\w*(?![\w[])|\{[A-Za-z_]\w*\})/.exec(
            source.slice(end, end + 200),
          );
          if (powershell || variable === null || /^\$\{?_\}?$/.test(variable[0])) return "other";
          shape = "scripts";
          end += variable[0].length;
        } else end += c === '"' && source[end] === "\\" && !powershell ? 2 : 1;
      }
      if (end >= source.length) return "other";
      // PowerShell は、引用符の付いた `-名前`・つなげた引用符・終わりの `\` の読み方が、渡す先で変わる
      const glued = word !== "" || /[^\s;|]/.test(source[end + 1] ?? " ");
      if (powershell && (glued || source[i + 1] === "-" || source[end - 1] === "\\"))
        return "other";
      word += source.slice(i, end + 1);
      i = end + 1;
    } else if (/\s/.test(c) || c === ";" || c === "|" || rest.startsWith("&&")) {
      if (!endWord()) return "other";
      const ends = !/[ \t]/.test(c);
      const used = rest.startsWith("&&") || rest.startsWith("||") ? 2 : 1;
      // 空の文（`;;`・`|&` など）は、別の意味になる
      if (ends && c !== "\n" && (count === 0 || /[&|;]/.test(source[i + used] ?? "")))
        return "other";
      if (ends) count = 0;
      i += used;
    } else if (
      !powershell &&
      count > 0 &&
      /^(?:>|\d>|&>)/.test(rest) &&
      (c === ">" || word === "")
    ) {
      const op = /^(?:\d?>(?:&\d|>)?|&>>?)(?![>&|(])/.exec(rest)?.[0];
      if (op === undefined || !endWord()) return "other";
      i += op.length;
    } else if (c === "\\" && !powershell && i + 1 < source.length) {
      word += source.slice(i, i + 2);
      i += 2;
    } else if (
      /[$`{}()<>&]/.test(c) ||
      (c === "\\" && !powershell) ||
      (powershell && c === ",") ||
      (word === "" && (c === "#" || (powershell && c === "@")))
    ) {
      return "other";
    } else {
      word += c;
      i++;
    }
  }
  return endWord() ? shape : "other";
}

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
  /** 最初の引数が検索語か式か。式なら、外してよい単純な形かを確かめる */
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
  first: (program) => AWK_SIMPLE.test(program.trim()),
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
  first: (script) => isSimpleSed(script),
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

/** コマンドの引数の読み方 */
type Reading = {
  /** ファイルの名前として読まれない引数の位置 */
  readonly texts: ReadonlySet<number>;
  /** 式か検索語を値に取るオプションがなく、最初の引数がそれか（位置） */
  readonly first: number | null;
  /** オプションとその値でない引数の位置 */
  readonly operands: readonly number[];
};

const NOTHING: ReadonlySet<number> = new Set();
const words = (text: string | undefined): readonly string[] => text?.split(" ") ?? [];

/** 割れてできた語のどれかが、オプションになりうるか。`src/*.ts` のように頭が決まっていれば、ならない */
const mayAddOption = (arg: string): boolean => /^[*?[]/.test(arg);

/**
 * 表のとおりに引数を読む。読み切れなければ null。
 * ワイルドカードがオプションに展開されると、最初の引数はファイルに変わる（`grep x -e .` の x）。strict なら、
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
    operands,
    first:
      spec.first === undefined || named || first === undefined || !certain(first) ? null : first,
  };
}

/** find の、値が探す名前の式。出典：https://www.gnu.org/software/findutils/manual/html_mono/find.html （2026-12-26 に確かめた） */
const FIND_NAMES = /^-(?:i?name|i?path|i?wholename|i?regex|i?lname)$/;

/** 見つけた名前をほかのコマンドに渡すか、ファイルに書く find の式 */
const FIND_ACTIONS = /^-(?:exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls|files0-from)$/;

export type TextArgumentOptions = {
  /** その語が、複数の引数に割れうるか。args と同じ並び */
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
      args.some((arg) => FIND_ACTIONS.test(arg))
    )
      return NOTHING;
    return new Set(
      args.flatMap((arg, k) =>
        k >= from && FIND_NAMES.test(arg) && k + 1 < args.length ? [k + 1] : [],
      ),
    );
  }
  if (name === "select-string" || name === "sls") {
    // 名前付きの値は、前の引数にワイルドカードがあっても動かない
    const at = args.findIndex((arg) => /^-pattern$/i.test(arg));
    const named = at !== -1 && !args.slice(0, at).some((arg) => /^--$|,$/.test(arg));
    return named ? new Set([at + 1]) : NOTHING;
  }
  let spec = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
  let skipped = 0;
  if (name === "git") {
    while (/^-[cC]$/.test(args[skipped] ?? "")) skipped += 2;
    while (args[skipped] === "--no-pager") skipped++;
    const sub = args[skipped] ?? "";
    spec = Object.hasOwn(GIT, sub) ? GIT[sub] : undefined;
    skipped++;
  }
  if (spec === undefined || splits.slice(0, skipped).includes(true)) return NOTHING;
  const rest = args.slice(skipped);
  const read = readArguments(spec, rest, splits.slice(skipped), true);
  if (read === null) return NOTHING;
  // 式を 2 つ以上書いたときのつなぎ方は、コマンドによって違う
  if (typeof spec.first === "function" && read.texts.size > 1) return NOTHING;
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
 * sed の式は、全体が変数のものと、単純な形（SED_SIMPLE）のものだけ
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
  if (read === null) return NOTHING;
  // 式の全体が変数のものと、単純な形のもの。1 つでもほかの形があれば、どれも外さない
  const simple = (at: number): boolean => {
    const script = args[at] as string;
    return /^\0+$/.test(script) || isSimpleSed(script);
  };
  const found = new Set([...read.texts].every(simple) ? read.texts : []);
  if (read.first !== null) {
    if (args[read.first] !== "") {
      if (simple(read.first)) found.add(read.first);
    } else {
      // BSD の `-i ''` は、次の語が式でその後ろがファイル。GNU では次の語もファイルなので、s の式と分かるものだけを外す
      const [, at, file] = read.operands;
      if (at !== undefined && file !== undefined && !splits[at])
        if (/^s/.test(args[at] as string) && simple(at)) found.add(at);
    }
  }
  return found;
}
