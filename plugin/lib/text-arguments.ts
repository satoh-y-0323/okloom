// コマンドの引数のうち、ファイルの名前として読まれない所（検索語・式・コミットのメッセージ・探す名前）を見分ける。
// PreToolUse hook とトレースの検査（どちらも shell-writes.ts を通す）が、秘密らしいファイルの読み取りと書き込み先の候補から
// 外すのに使う（docs/decisions.md「#462」）。
//
// 安全と分かる単純な形だけを外し、ほかはすべて外さない（呼ぶ側はいつもどおり判定する）。まず呼び出し全体の文字列が単純な文の
// 並びかを確かめ（callShape）、次に、コマンドごとのオプションの表で引数の位置を決める。表にないオプション、省略した長い名前、
// 1 語が複数の引数に割れうる語が前にあるとき、決めた形に当たらない式は外さない。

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
    "if then elif else fi for while until do done case esac in select function not and or coproc repeat foreach end switch begin " +
    "alias unalias hash rehash unhash enable disable functions declare typeset local export readonly unset read readarray " +
    "mapfile getopts let set shift printf wait trap bind bindkey complete compgen compopt caller fc r history shopt setopt " +
    "jobs unsetopt emulate autoload unfunction zmodload zle zcompile zformat zparseopts zregexparse zstyle zsocket ztie zuntie " +
    "zselect sched vared print getln integer float private nocorrect noglob - nameref abbr argparse funcsave string status"
  ).split(" "),
);

/** 代入しても、シェルとコマンドの読み方が変わらない変数の名前（環境変数の習慣の大文字の名前と、zsh の path を除く） */
const PLAIN_VARIABLE = /^(?!(?:f|cd|module_)?path$|_$)(?:[A-Z]|[a-z_]\w*)$/;

// 書いてよい形。bash・zsh のどの読み方でも、同じ引数になるものだけを並べる。
// 語の後ろは、空白か文のつなぎに限る（`1>x` のように語に付いたリダイレクトは、番号か引数かが書き方で変わる）
const WORD_END = "(?=[\\s;|&]|$)";
const BASH_BARE = "[\\p{L}\\w./:=,@%+~^!*?\\[\\]\\-]";
/** 引用符の中。`\` の後ろの字は、どの字でもよい */
const BASH_FIXED = "'[^']*'|\"(?:[^\"\\\\$`]|\\\\[^])*\"";
/** 二重引用符の中の `$名前`・`${名前}` も認める。`$_` は前のコマンドの引数で、`$名前[` は zsh では添え字になる */
const BASH_QUOTED =
  "'[^']*'|\"(?:[^\"\\\\$`]|\\\\[^]|\\$(?!_(?!\\w)|\\{_\\})(?:[A-Za-z_]\\w*(?![\\w[])|\\{[A-Za-z_]\\w*\\}))*\"";
const BASH_FIXED_WORD = new RegExp(`^(?:${BASH_BARE}|${BASH_FIXED}|\\\\[()])+$`, "u");
/** 決まった値だけを取るループの変数（LOOP_WORD）。`$f[`・`$f:h` は、zsh では別の意味になる */
const BASH_LOOP_VARIABLE = "\\$(?:[A-Za-z_]\\w*(?![\\w[:])|\\{[A-Za-z_]\\w*\\})";
const BARE_VARIABLE = new RegExp(BASH_LOOP_VARIABLE);
const QUOTED_PARTS = new RegExp(BASH_QUOTED, "g");
const BASH_TOKEN = new RegExp(
  [
    "(?<blank>[ \\t]+)|(?<end>&&|\\|\\||[;|\\n])",
    // 行の頭のコメント。引用符があると、コメントと読まない読み方と食い違う
    "(?<comment>(?<=(?:^|\\n)[ \\t]*)#[^\\n'\"\\\\`]*(?=\\n|$))",
    `(?<redirect>(?<=[ \\t])(?:(?:2>&1|>&2)${WORD_END}|(?:&>|2?>>?)[ \\t]*(?=[\\p{L}\\w./~'"])))`,
    `(?<word>(?:(?:${BASH_BARE}|${BASH_QUOTED}|${BASH_LOOP_VARIABLE})+|(?<=[ \\t])\\\\[()])${WORD_END})`,
  ].join("|"),
  "uy",
);
/**
 * ループで回してよい値。どのシェルでも、オプションにならないもの。ワイルドカードのあるものは、空白のある名前にもなるので、
 * 変数を引用符の中で使うときだけ 1 語と決まる
 */
const LOOP_WORD = /^[\w./][\w./@%+:,*?[\]-]*$/;
/** 語の部分：一重引用符の中・二重引用符の中・引用符の外 */
const WORD_PARTS = /'[^']*'|"((?:[^"\\]|\\[\s\S])*)"|((?:[^'"\\]|\\[\s\S])+)/g;
/** 二重引用符の中か外の、変数の名前と、すぐ後の `[`・`:` */
const VARIABLES = /\\[\s\S]|\$\{?([A-Za-z_]\w*)\}?([[:]?)/g;

/**
 * Bash の呼び出し全体の文字列の形。plain は、単純な文を `;`・改行・`&&`・`||`・`|` でつないだだけで、展開（変数・置き換え・波かっこ）も
 * 代入もないもの。scripts は、そのうち二重引用符の中の `$名前`・`${名前}` と、代入だけの文もあるもの。ほかは other。
 * 書いてよい形（BASH_TOKEN）だけでできているかを見て、読めない所が 1 つでもあれば other にする。
 * loop は、plain の文に、決まった語だけを回す `for 名前 in 語…; do …; done` と、その変数の展開を足したもの
 */
export function callShape(source: string): "plain" | "scripts" | "loop" | "other" {
  // 制御文字
  if (/[^\P{Cc}\t\n]/u.test(source)) return "other";
  let shape: "plain" | "scripts" = "plain";
  // いまの文の語の数と、代入だけの文か
  let count = 0;
  let assigns = false;
  // ループの変数・閉じていない do の数と、いまの文の役割（header は `for 名前 in 語…`、doNext は do を待つ所）
  const variables = new Set<string>();
  const unquotable = new Set<string>();
  let variable = "";
  let open = 0;
  let header = false;
  let doNext = false;
  let closed = false;
  let unquoted = false;
  BASH_TOKEN.lastIndex = 0;
  while (BASH_TOKEN.lastIndex < source.length) {
    const found = BASH_TOKEN.exec(source)?.groups;
    if (found === undefined) return "other";
    const { end, redirect, word } = found;
    // 空の文（`;;`・`|&` など）と、コマンドのないリダイレクト
    if (count === 0 && ((end !== undefined && end !== "\n") || redirect !== undefined))
      return "other";
    // ループの頭と終わりには、リダイレクトを書けない。頭の後ろは、`;` か改行に限る
    if ((header || closed) && redirect !== undefined) return "other";
    if (end !== undefined) {
      if (header) {
        if (count < 4 || (end !== ";" && end !== "\n")) return "other";
        header = false;
        doNext = true;
      } else if (doNext && end !== "\n") return "other";
      closed = false;
      count = 0;
    }
    if (word === undefined) continue;
    if (closed) return "other";
    if (doNext) {
      if (word !== "do") return "other";
      doNext = false;
      open++;
      continue;
    }
    if (count === 0 && word === "for") {
      header = true;
      count = 1;
      continue;
    }
    if (header) {
      if (count === 1) {
        if (!PLAIN_VARIABLE.test(word) || !/^[a-z]/i.test(word)) return "other";
        variable = word;
        variables.add(word);
      } else if (count === 2 ? word !== "in" : !LOOP_WORD.test(word)) return "other";
      else if (/[*?[]/.test(word)) unquotable.add(variable);
      count++;
      continue;
    }
    if (count === 0 && word === "done") {
      if (open === 0) return "other";
      open--;
      closed = true;
      count = 1;
      continue;
    }
    const assigned = /^(\w+)=/.exec(word)?.[1];
    if (count === 0) assigns = assigned !== undefined;
    if (assigns) {
      if (assigned === undefined || !PLAIN_VARIABLE.test(assigned)) return "other";
      shape = "scripts";
    } else if (count === 0 && !isPlainName(word)) return "other";
    if (!BASH_FIXED_WORD.test(word)) {
      if (variables.size === 0 || !onlyVariables(word, variables, unquotable)) {
        // 引用符の外の変数は、ループの変数だけ
        if (BARE_VARIABLE.test(word.replace(QUOTED_PARTS, ""))) unquoted = true;
        shape = "scripts";
      }
    }
    count++;
  }
  if (open > 0 || header || doNext || unquoted) return "other";
  if (variables.size === 0) return shape;
  return shape === "plain" ? "loop" : "other";
}

/** 語の中の変数が、どれもループの変数か。unquotable のものは、二重引用符の中だけ */
function onlyVariables(
  word: string,
  variables: ReadonlySet<string>,
  unquotable: ReadonlySet<string>,
): boolean {
  return [...word.matchAll(WORD_PARTS)].every(([, quoted, bare]) =>
    [...(quoted ?? bare ?? "").matchAll(VARIABLES)].every(
      ([, name, after]) =>
        name === undefined ||
        (variables.has(name) && after === "" && (quoted !== undefined || !unquotable.has(name))),
    ),
  );
}

/** 文の頭に書いてよいコマンドの名前か */
function isPlainName(word: string): boolean {
  if (!/^[\w./-]+$/.test(word)) return false;
  const file = word.slice(word.lastIndexOf("/") + 1).toLowerCase();
  return !NOT_PLAIN.has(file.replace(/\.(?:exe|cmd|bat)$/, ""));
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
  first: (program) => !/\b(?:import|include|modulemeta)\b/.test(program),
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
  /** 当たった所だけを出すオプション（`-o`）があるか */
  readonly onlyMatching: boolean;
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
    // 値を書かずに終わったオプションもある
    if (at >= args.length || !words(spec.texts).includes(name) || !certain(at)) return;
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
      used.add(name);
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
      used.add(letter);
    }
  }
  const first = operands[0];
  const named = words(spec.fileFirst).some((name) => used.has(name));
  return {
    texts,
    operands,
    onlyMatching: used.has("o") || used.has("only-matching"),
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

/**
 * `git grep` の引数が、作業ツリーのファイルだけを検索する形か。コミットを指定したものと `--cached` は、ディスクにない中身も
 * 出すので当てない。`--` の前の、検索語でない引数は、コミットかもしれないので当てない。ワイルドカードはコミットの名前に
 * 使えない（https://git-scm.com/docs/git-check-ref-format 。2026-12-31 に確かめた）ので、それと、その後ろはファイル
 */
export function searchesWorkTree(args: readonly string[], splits: readonly boolean[]): boolean {
  let at = 0;
  while (/^-[cC]$/.test(args[at] ?? "")) at += 2;
  while (args[at] === "--no-pager") at++;
  if (args[at] !== "grep") return false;
  const rest = args.slice(at + 1);
  const read = readArguments(GIT.grep as Spec, rest, splits.slice(at + 1), true);
  if (read === null || rest.includes("--cached")) return false;
  const end = rest.indexOf("--");
  const [next] = read.operands.filter(
    (operand) => operand !== read.first && (end === -1 || operand < end),
  );
  return (
    next === undefined || (end === -1 && /^[\w./-]*[*?][\w./*?-]*$/.test(rest[next] as string))
  );
}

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
  // 検索語に当たった所だけの出力は、ファイルの名前としてほかに渡せる
  if (read === null || (spec.first === true && read.onlyMatching && options.outputUsed))
    return NOTHING;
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
