/**
 * シェルのスクリプト（CI の定義の `run:` のかたまり・README のシェルのコードブロック）を、1 つずつ動かせるコマンドと、
 * シェルの断片に分ける（docs/decisions.md「#409」）。bash と PowerShell のどちらでも読む。シェルを完全に読み解く
 * ものではなく、代入・制御の語・画面への表示などを候補に入れないための見分け。
 *
 * - fragment：それだけでは確かめにならない行（代入・`if`・`fi`・`}`・`echo`・`cd` など）。数だけを示す
 * - blocked：コマンドだが、そのままでは手元で同じ意味にならないもの（`if` の中・スクリプトの変数や CI の変数を使うもの）。
 *   黙って捨てず、理由と一緒に人に示す
 */

export type ScriptLine = { readonly text: string; readonly line: number };

export type ScriptStatement = ScriptLine & {
  readonly fragment: boolean;
  /** そのままでは動かせない理由。動かせるなら null */
  readonly blocked: string | null;
  /** このコマンドの前にある `cd` の行き先（かたまりの最初の場所からの相対パス）。なければ null */
  readonly dir: string | null;
};

/** 引用符とエスケープを読み、引用符が閉じているかと、引用符の外の文字だけの文を返す。`#` の後は読まない */
function scan(text: string): { readonly closed: boolean; readonly bare: string } {
  let quote: string | null = null;
  let bare = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (quote !== null) {
      if (c === "\\" && quote === '"') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === "\\") {
      i++;
      continue;
    }
    if (c === "#" && (i === 0 || /\s/.test(text[i - 1] as string))) break;
    if (c === '"' || c === "'") {
      quote = c;
      bare += " ";
      continue;
    }
    bare += c;
  }
  return { closed: quote === null, bare };
}

/** 続きの行（行末の `\`・PowerShell の `` ` ``・`&&`・`|`、閉じていない引用符）をつなぎ、ヒアドキュメントの中身を除く */
function joinLines(lines: readonly ScriptLine[]): ScriptLine[] {
  const out: ScriptLine[] = [];
  for (let i = 0; i < lines.length; i++) {
    const first = lines[i] as ScriptLine;
    let text = first.text.trim();
    if (text === "" || text.startsWith("#")) continue;
    for (;;) {
      const next = lines[i + 1];
      if (next === undefined) break;
      const state = scan(text);
      if (/(^|\s)[\\`]$/.test(text) || (text.endsWith("\\") && state.closed)) {
        text = `${text.slice(0, -1).trim()} ${next.text.trim()}`.trim();
      } else if (
        state.closed &&
        (/(&&|\|)\s*$/.test(state.bare) || /^(&&|\|)/.test(next.text.trim()))
      ) {
        text = `${text} ${next.text.trim()}`;
      } else if (!state.closed && closesLater(text, lines.slice(i + 1))) {
        text = `${text}\n${next.text}`;
      } else {
        break;
      }
      i++;
    }
    const heredoc = /<<-?\s*(["']?)([A-Za-z_]\w*)\1/.exec(text);
    if (heredoc !== null) {
      const end = lines.findIndex((l, j) => j > i && l.text.trim() === heredoc[2]);
      if (end !== -1) i = end;
    }
    out.push({ text, line: first.line });
  }
  return out;
}

/** 閉じていない引用符が、後の行で閉じるか（閉じなければ、つながずにその行だけを読む） */
function closesLater(text: string, rest: readonly ScriptLine[]): boolean {
  let joined = text;
  for (const line of rest) {
    joined += `\n${line.text}`;
    if (scan(joined).closed) return true;
  }
  return false;
}

/** 制御の語・まとまりの終わり・シェルの設定・画面への表示と読むだけのコマンド */
const FRAGMENT_WORDS = new Set(
  (
    "if then else elif elseif fi for foreach while until select do done case esac function switch try catch finally " +
    "param begin process end break continue return exit throw set shopt trap unset export local readonly declare typeset " +
    "setlocal endlocal echo printf cd pushd popd true false : . source sleep wait read umask ulimit test [ [[ ( ) { } ;; " +
    "ls dir cat type head tail pwd whoami env printenv"
  ).split(" "),
);

/** PowerShell の、確かめにならないコマンドレットの動詞 */
const FRAGMENT_CMDLET =
  /^(Write|New|Set|Get|Join|Split|Remove|Copy|Move|Rename|Test|Out|Add|Import|Select|ForEach|Where|Sort|Measure|Resolve|Convert|ConvertTo|ConvertFrom|Start|Stop|Wait|Push|Pop|Clear)-[A-Z]\w*$/;

/** 代入なら、その変数の名前。違えば null */
function assignedName(text: string): string | null {
  const shell =
    /^(?:export\s+|local\s+|readonly\s+|declare\s+(?:-\w+\s+)*)?([A-Za-z_]\w*)\+?=(.*)$/s.exec(
      text,
    );
  if (shell !== null) {
    const value = shell[2] as string;
    // `NAME=value command` は環境変数を付けたコマンドで、代入ではない
    if (/^(export|local|readonly|declare)\s/.test(text)) return shell[1] as string;
    if (/^\s*(\$\(|`|\()/.test(value) || !/\s/.test(value.replace(/"[^"]*"|'[^']*'/g, "").trim()))
      return shell[1] as string;
    return null;
  }
  const powershell =
    /^(?:\[[\w.[\]]+\]\s*)?\$(?:env:|script:|global:)?(\w+)(?:[.[][^=]*)?\s*[-+]?=/i.exec(text);
  return powershell === null ? null : (powershell[1] as string);
}

const isBlockWord = (word: string): boolean =>
  /^(if|for|foreach|while|until|case|select|function|switch|try|elif|elseif|else|catch|finally|do)$/i.test(
    word,
  );

/** 開いたままになるまとまりの数の変化（引用符の外の波かっこと、bash の then・do・case … fi・done・esac） */
function depthChange(bare: string): number {
  const words = bare.split(/[\s;]+/).filter((w) => w !== "");
  let change = 0;
  const first = words[0] ?? "";
  if (/^(then|do)$/.test(words.at(-1) ?? "") && first !== "elif" && first !== "else") change++;
  if (first === "case" && !words.includes("esac")) change++;
  // 1 行で閉じるもの（`if …; then …; fi`）は差し引き 0
  if (/^(fi|done|esac)\b/.test(first)) change--;
  const braces = bare.replace(/\$\{[^}]*\}/g, "");
  for (const c of braces) {
    if (c === "{") change++;
    if (c === "}") change--;
  }
  return change;
}

/** 使っている変数のうち、手元では同じ値にならないもの */
function unavailableVariable(text: string, assigned: ReadonlySet<string>): string | null {
  const single = text.replace(/'[^']*'/g, "");
  for (const match of single.matchAll(/\$\{?(?:env:|script:|global:)?([A-Za-z_]\w*)/gi)) {
    const name = match[1] as string;
    if (assigned.has(name) || /^(RUNNER|GITHUB|CI)_/.test(name)) return name;
  }
  return null;
}

/** スクリプトの行を文に分け、1 つずつ見分ける */
export function parseScript(lines: readonly ScriptLine[]): ScriptStatement[] {
  const out: ScriptStatement[] = [];
  const assigned = new Set<string>();
  let depth = 0;
  let dir: string | null = null;
  let lostDir: string | null = null;
  for (const { text, line } of joinLines(lines)) {
    const { closed, bare } = scan(text);
    const word = bare.trim().split(/[\s;]+/)[0] ?? "";
    const fragment = { text, line, fragment: true, blocked: null, dir };
    const name = assignedName(text);
    if (name !== null) {
      assigned.add(name);
      // 値の中の波かっこ（`$x = @{` など）が開いたままなら、閉じるまでを中とみなす
      depth = Math.max(0, depth + depthChange(bare));
      out.push(fragment);
      continue;
    }
    // PowerShell のハッシュテーブルの中身（`Name = "x"`）
    if (depth > 0 && /^["']?[\w.-]+["']?\s+=\s/.test(text)) {
      depth = Math.max(0, depth + depthChange(bare));
      out.push(fragment);
      continue;
    }
    const inside = depth > 0;
    depth = Math.max(0, depth + depthChange(bare));
    const cd = /^(?:cd|pushd|Set-Location|Push-Location)\s+(?:--\s+)?(["']?)([^"'&|;]+)\1$/i.exec(
      text.trim(),
    );
    if (cd !== null) {
      const to = (cd[2] as string).trim().replace(/\\/g, "/");
      if (inside || !/^[\w./-]+$/.test(to) || to.startsWith("/") || to === "-") lostDir = text;
      else dir = dir === null ? to : `${dir}/${to}`;
      out.push(fragment);
      continue;
    }
    if (word === "" || !closed) {
      out.push(fragment);
      continue;
    }
    // 1 行の中で条件や繰り返しからコマンドを動かすもの（`if …; then cmd; fi`・`if (…) { cmd }`）は、中のコマンドを捨てない
    if (isBlockWord(word) && /\b(then|do)\s+[^\s;]+.*\b(fi|done)\b|\{[^{}]*\w[^{}]*\}/.test(bare)) {
      out.push({
        text,
        line,
        fragment: false,
        blocked: "条件や繰り返しの文なので、そのままでは候補にしない",
        dir,
      });
      continue;
    }
    // `echo … && cmd` のように、つないだ先にコマンドがあるものは断片にしない
    const chained = /&&|\|\||;\s*\S/.test(bare) && !isBlockWord(word);
    if (
      /^[(){}[\]]/.test(word) ||
      ((FRAGMENT_WORDS.has(word) || FRAGMENT_CMDLET.test(word)) && !chained)
    ) {
      out.push(fragment);
      continue;
    }
    const variable = unavailableVariable(text, assigned);
    const blocked = inside
      ? "条件や繰り返しの中で動くので、そのままでは候補にしない"
      : variable !== null
        ? `スクリプトか CI の変数 ${variable} を使うので、手元では同じ意味にならない`
        : text.includes("\n")
          ? "複数の行にまたがる文字列を含むので、1 行のコマンドとして動かせない"
          : lostDir !== null
            ? `前の行の \`${lostDir}\` の後で動くので、動かす場所が決まらない`
            : null;
    out.push({ text: text.replace(/\s*\n\s*/g, "\n"), line, fragment: false, blocked, dir });
  }
  return out;
}
