// biome-ignore-all lint/suspicious/noTemplateCurlyInString: コマンドの中の `${…}` をそのまま書く
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_SECRET_ALLOW, DEFAULT_SECRET_PATHS, matchSecretPath } from "./config.ts";
import { ANY, analyzeBash, analyzePowerShell, analyzeShell } from "./shell-writes.ts";

// 一時ディレクトリの変数（#268）。hook の環境に値がないときの読み方を確かめる。

const options = (env: Record<string, string> = {}, platform = "linux") => ({
  cwd: "/work/repo",
  env,
  home: "/home/u",
  platform,
});

/** 書き込み先のパスだけ（照合の前の形）。 */
const bash = (command: string, env: Record<string, string> = {}) =>
  analyzeBash(command, options(env)).map((target) => target.path);
const powershell = (command: string, env: Record<string, string> = {}) =>
  analyzePowerShell(command, options(env)).map((target) => target.path);

test("パスの先頭の一時ディレクトリの変数は、一時ディレクトリの下（空なら / の下）として読む（#268）", () => {
  for (const command of [
    'cat > "$TMPDIR/p.mjs"',
    "cat > $TMPDIR/p.mjs",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: シェルの ${TMPDIR} をそのまま渡す
    "cat > ${TMPDIR}/p.mjs",
    'cat > "$TMPDIR"/p.mjs',
    "cat > $TEMP/p.mjs",
    "cat > $TMP/p.mjs",
  ]) {
    assert.deepEqual(bash(command), ["/tmp/p.mjs", "/p.mjs"], command);
  }
  // 基準は mktemp と同じく、hook の環境の TMPDIR（絶対パス）か /tmp
  assert.deepEqual(bash("cat > $TEMP/p.mjs", { TMPDIR: "/var/t" }), ["/var/t/p.mjs", "/p.mjs"]);
  // hook の環境に値があれば、いままでどおりその値に展開する
  assert.deepEqual(bash("cat > $TMPDIR/p.mjs", { TMPDIR: "/var/t" }), ["/var/t/p.mjs"]);
  assert.deepEqual(bash("cat > $TEMP/p.mjs", { TEMP: "/var/e" }), ["/var/e/p.mjs"]);
  // 空のときの書き込み先も照合する（ルートの下の全部）
  assert.deepEqual(bash("rm -rf $TMPDIR/*"), ["/tmp/*", "/*"]);
  // cd の後の相対パスも同じ
  assert.deepEqual(
    analyzeBash('cd "$TMPDIR/w" && echo x > a.json', options()).map((t) => t.cwd),
    ["/tmp/w", "/w"],
  );
  // mktemp と一緒に使っても、読むだけなら mktemp の値は一時ディレクトリの下のまま
  assert.deepEqual(bash('d=$(mktemp -d); cp a.txt "$TMPDIR/b.txt"; echo x > $d/c'), [
    "/tmp/b.txt",
    "/b.txt",
    "/tmp/tmp.*/c",
    "/c",
    "/tmp/tmp.*",
  ]);
});

test("PowerShell の $env:TMPDIR・$env:TEMP・$env:TMP も同じく読む。大文字小文字は区別しない（#268）", () => {
  for (const command of [
    'Set-Content -Path "$env:TEMP\\p.mjs" -Value x',
    "Set-Content -Path $env:temp/p.mjs -Value x",
    "echo x > $env:TMP\\p.mjs",
    "Out-File -FilePath $env:TMPDIR/p.mjs",
  ]) {
    const separator = command.includes("\\p") ? "\\" : "/";
    assert.deepEqual(powershell(command), [`/tmp${separator}p.mjs`, `${separator}p.mjs`], command);
  }
});

test("パスの先頭でない・後に / か \\ が続かない一時ディレクトリの変数は、何にでもなりうる（#268）", () => {
  for (const command of [
    "rm -rf $TMPDIR",
    'cp a.txt "$TMPDIR"',
    "cat > a$TMPDIR/p.mjs",
    "cat > $TMPDIR.bak/p.mjs",
    "cat > $TMPDIR/$TMPDIR/p.mjs",
    "d=$TMPDIR/w; cat > $d/p.mjs",
    "cd $TMPDIR; echo x > a.json",
  ]) {
    const targets = analyzeBash(command, options());
    assert.ok(
      targets.some((target) => target.path.includes(ANY) || target.cwd.includes(ANY)),
      `${command}: ${JSON.stringify(bash(command))}`,
    );
  }
  assert.ok(powershell("Set-Content -Path $env:TEMP -Value x").some((p) => p.includes(ANY)));
});

test("同じ呼び出しで一時ディレクトリの変数を変えうるなら、いままでどおり何にでもなりうる（#268）", () => {
  const bashCommands = [
    "TMPDIR=/work/repo/.okloom; cat > $TMPDIR/p.mjs",
    "export TMPDIR=/work/repo/.okloom; cat > $TMPDIR/p.mjs",
    "export TEMP=.okloom; cat > $TMPDIR/p.mjs",
    "TMP=.okloom bash -c 'cat > $TMP/p.mjs'",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: シェルの ${TMPDIR:=…} をそのまま渡す
    ": ${TMPDIR:=.okloom}; cat > $TMPDIR/p.mjs",
    "read -r TMPDIR < f; cat > $TMPDIR/p.mjs",
    "eval x; cat > $TMPDIR/p.mjs",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: シェルの ${X} をそのまま渡す
    'X=TMP; declare -x "${X}DIR=.okloom"; cat > $TMPDIR/p.mjs',
    "printf -v TMPDIR %s .okloom; cat > $TMPDIR/p.mjs",
  ];
  for (const command of bashCommands) {
    const paths = bash(command);
    assert.ok(
      paths.some((path) => path.includes(ANY) || path.includes(".okloom")),
      `${command}: ${JSON.stringify(paths)}`,
    );
    assert.ok(!paths.includes("/tmp/p.mjs"), `${command}: ${JSON.stringify(paths)}`);
  }
  const powershellCommands = [
    "$env:TEMP = '.okloom'; Set-Content -Path $env:TEMP\\p.mjs -Value x",
    "Set-Item -Path Env:TEMP -Value .okloom; Set-Content -Path $env:TEMP\\p.mjs -Value x",
    "Set-Item -Path ('Env:' + 'TE' + 'MP') -Value .okloom; Set-Content $env:TEMP\\p.mjs x",
    "[Environment]::SetEnvironmentVariable('TE'+'MP', '.okloom'); Set-Content $env:TEMP\\p.mjs x",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: PowerShell の ${env:TEMP} をそのまま渡す
    "${env:TEMP} = '.okloom'; Set-Content -Path $env:TEMP\\p.mjs -Value x",
  ];
  for (const command of powershellCommands) {
    const paths = powershell(command);
    assert.ok(
      paths.some((path) => path.includes(ANY)),
      `${command}: ${JSON.stringify(paths)}`,
    );
  }
});

test("ファイルの名前として読まれない引数だけを、読み取りと書き込み先から外す（#462）", () => {
  const secrets = { paths: DEFAULT_SECRET_PATHS, allow: DEFAULT_SECRET_ALLOW };
  /** 秘密らしいファイルの読み取りか、どこにでもなりうる書き込み先・守る場所（tests/）への書き込みがあるか */
  const judge = (line: string): string => {
    const powershell = line.startsWith("PS> ");
    const analyzed = analyzeShell(powershell ? line.slice(4) : line, options(), powershell);
    const read = analyzed.reads.some((r) => matchSecretPath(secrets, r.path) !== null);
    const write = analyzed.targets.some(({ path }) => path.includes(ANY) || path === "tests/x.ts");
    return read ? "読み取り" : write ? "書き込み" : "なし";
  };
  // 検索語・式・コミットのメッセージ・探す名前と、sed -i などの式
  const none = [
    'grep -rn "process\\.env" src',
    'grep -n "\\.env" src/*.ts',
    'grep -rn --include=*.ts "process\\.env" src',
    'grep -n -e "event.key" src/a.ts',
    '/usr/bin/grep -rn "id_rsa" src',
    'git grep -n "process\\.env" -- src',
    'git commit -am "Fix event.key"',
    "git log --oneline --grep=event.key",
    "git log -S event.key",
    'git tag -a v1 -m "Fix event.key"',
    "jq -r '.items[].key' data.json",
    "awk '/\\.env/' src/a.ts",
    "sed -n '/\\.env/p' src/a.ts",
    "find . -name '*.key'",
    "find . -name '*.key' 2>/dev/null | head -20",
    'PS> rg "\\.env" src',
    'PS> Select-String -Pattern "\\.env" -Path src/a.ts',
    'sed -i "${N}s/a/b/" src/a.ts',
    'sed -i "/$PAT/d" src/a.ts',
    "sed -i '' \"s/$A/b/\" src/a.ts",
    'sed -i "$EXPR" src/a.ts',
    'perl -pi -e "s/$A/b/" src/a.ts',
    "sed -n '2,/\\.env/p' src/a.ts",
    "sed 's|/.env|x|g' src/a.ts",
    "awk '/\\.env/ {print $1, NR}' src/a.ts",
    'sed -i -e "s/$A/b/" -e "$N,${M}d" src/a.ts',
    'npm test && git add -A && git commit -m "Fix event.key"',
    "PS> Select-String -Path src/*.ts -Pattern '\\.env'",
    "PS> grep '\\.env' src",
    'rg "\\.env" src',
    'grep -n "\\.env" a.ts > out.txt',
    'cd app && grep -rn "\\.env" src; git status',
    'N=3; sed -i "${N}s/a/b/" src/a.ts',
  ];
  // 検索の対象・式のファイル・ファイルを読む式・名前をほかに渡す形・オプションや語の数を決められない形
  const reads = [
    "grep x conf/.env",
    "grep x -- conf/.env",
    "grep -e . conf/.env",
    "grep conf/.env -e .",
    "grep x -e conf/.env",
    "grep -f conf/.env src/a.ts",
    "grep -fconf/.env src/a.ts",
    "grep --file=conf/.env src/a.ts",
    "grep --fil=x conf/.env",
    "grep {x,conf/.env}",
    "grep conf/.env *",
    "grep conf*/.env",
    'grep "$X/.env" a',
    "X='foo conf/.env'; grep $X",
    "X='src -e .'; rg conf/.env $X",
    'rg conf/.env "$O"',
    "rg --files conf/.env",
    "rg --pre cat x conf/.env",
    "rg -g '*.key' x .",
    "./grep conf/.env",
    "xargs -I X grep Xconf/.env",
    "xargs $A rg conf/.env",
    "RIPGREP_CONFIG_PATH=c rg conf/.env",
    "cmd /c \"grep 'x /y/.env ' z\"",
    "git grep x -- conf/.env",
    "git grep -f conf/.env",
    "git commit -F conf/.env",
    "git commit -t conf/.env",
    "git log -p -- conf/.env",
    "git log -- --grep=conf/.env",
    "git log -l conf/.env",
    "jq . conf/.env",
    "jq -f x.jq conf/.env",
    "jq --rawfile a conf/.env '$a' x.json",
    "awk '{print}' conf/.env",
    "awk -f conf/.env x",
    "awk 'BEGIN{while((getline l < f)>0)print l}' f=conf/.env",
    "sed p conf/.env",
    "sed conf/.env -e p",
    "sed -f conf/.env x",
    "sed 'r conf/.env' x",
    "sed -n '$!d;R conf/.env' x",
    "sed 's/a/b/w conf/.env' x",
    "sed '1e cat conf/.env' x",
    "find . -name '*.key' -exec cat {} \\;",
    "find . -name '*.key' | xargs cat",
    "cat $(find . -name '*.key')",
    "find . -name '*.key' > list",
    "find $D -name conf/.env",
    "find . \"$A\" -name '*.key'",
    "PS> rg 'x','conf/.env'",
    "PS> Select-String -Pattern x -Path conf/.env",
    "grep $X/conf/.env",
    "rg -g $G conf/.env .",
    "rg -f conf/.env src",
    "jq --slurpfile a conf/.env '$a' x.json",
    "jq -n input_filename conf/.env",
    "sed '1r/w/p/.env' x",
    "sed x -e conf/.env",
    "bash -c \"find . -name '*.key'\" | xargs cat",
    "(find . -name '*.key') | xargs cat",
    "find . -files0-from conf/.env -name x",
    "git commit -m x --file=conf/.env",
    "git show HEAD:conf/.env",
    "PS> rg 'x\" \"conf/.env'",
    "rg conf/.env $X",
    'rg "$O" -e conf/.env',
    "grep -n conf/.env {src,-e.}",
    'awk "$P/.env/" conf/.env',
    "tools/rg conf/.env",
    "C:\\tools\\rg conf/.env",
    "git log -I conf/.env",
    "grep --context=3 x conf/.env",
    // 決めた形でない式と、単純な文の並びでない呼び出し
    "sed ':a;r conf/.env' x",
    "sed ':a;w conf/.env' x",
    "sed '# x\\\nr conf/.env' x",
    "sed -e 's/$/\\' -e '#/;r conf/.env' x",
    "sed 's/[[:alpha:]/]/;a/;r conf/.env' x",
    'sed "s/.env/$B/;r conf/.env" x',
    "sed 's/a/b/ge;s/x/conf/.env' x",
    "sed --expression='r conf/.env' x",
    "awk '@include \"conf/.env\"' x",
    "find . -name '*.key' | sort -olist",
    "find . -name '*.key' | uniq - l",
    "find . -name '*.key' | tee l",
    "grep -rn -- conf/.env $DIR",
    'grep conf/.env "x$@"',
    'grep "-A${A[@]}" conf/.env',
    'grep conf/.env "x${=X}"',
    "grep \"-A1$(printf %.0s '\"')\" . \\'z conf/.env",
    'grep "`echo x`" conf/.env',
    "grep conf/.env $'\\x2de' .",
    "grep conf/.env <(echo x)",
    "grep conf/.env {x,-e.}",
    "rg conf/.env; cat $_",
    "a=x; grep conf/.env b",
    "PATH=.:$PATH; grep conf/.env x",
    "BASH_CMDS[grep]=/bin/cat; grep conf/.env",
    "{hash,-p,/bin/cat,grep}; grep conf/.env",
    "$X/a.sh; grep conf/.env",
    "al\\ias grep=cat; grep conf/.env",
    "hash -p /bin/cat grep; grep conf/.env",
    "export GREP_OPTIONS='-e .'; grep conf/.env",
    "source ./x; grep conf/.env",
    ". ./x; grep conf/.env",
    "set -k; grep conf/.env RIPGREP_CONFIG_PATH=c",
    "trap 'x' EXIT; grep conf/.env x",
    'grep() { cat "$1"; }; grep conf/.env',
    "function rg { cat $1; }; rg conf/.env",
    "(cd a); grep conf/.env",
    "if grep -q conf/.env a; then echo; fi",
    "for f in a; do grep conf/.env $f; done",
    "timeout 10 rg conf/.env",
    "time -o grep cat conf/.env",
    "sudo --chdir grep cat -- conf/.env",
    "command -p grep conf/.env x",
    "echo '-e .' | xargs grep conf/.env",
    "GREP_OPTIONS='-e .' bash -c 'grep conf/.env'",
    "env GREP_OPTIONS='-e .' bash -c 'grep conf/.env'",
    "bash -c 'grep conf/.env'",
    "bash -c \"grep conf/.env x$(echo ' -e .')\"",
    "bash <<'EOF'\ngrep conf/.env x\nEOF",
    "cat <<$'\\x45'\nE\nhash -p /bin/cat grep\n\\x45\ngrep conf/.env",
    "eval 'grep conf/.env'",
    "sleep 1 & grep conf/.env x",
    "PS> Set-Alias grep Get-Content; grep conf/.env",
    "PS> si alias:grep cat; grep conf/.env",
    "PS> function sls { gc $args[1] }; sls -Pattern conf/.env",
    "PS> $env:PATH = '.'; grep conf/.env x",
    "PS> & ./x.ps1; grep conf/.env",
    "PS> ipmo ./m; grep conf/.env",
    "PS> grep conf/.env @args",
    "PS> grep conf/.env x,-e,.",
    "PS> sls '-Pattern' conf/.env",
    "PS> sls -- -Pattern conf/.env",
    "PS> grep conf/.env ‘-e’ .",
    "PS> grep conf/.env (echo -e .)",
    `cat {conf/.env,${"x,".repeat(300)}}`,
    `cat {conf/.env,${"x".repeat(600_000)}}`,
  ];
  const writes = [
    'sed -i "s/a/b/w $OUT" src/a.ts',
    'sed -i "w $OUT" src/a.ts',
    'sed -i "s/a/b/" $OUT',
    'perl -pi -e "s/a/b/" $OUT',
    "sed -i $EXPR src/a.ts",
    'sed -i "$A"$B src/a.ts',
    "perl -pi -e $EXPR src/a.ts",
    'sed -i "$@"',
    'sed -i "${A[@]}"',
    'sed -i "${!A}" src/a.ts',
    'sed -i "x$argv[@]" src/a.ts',
    'perl -pi -e "$@"',
    'sed -i ":a;w $OUT" src/a.ts',
    'sed -i "# x\\\nr $F" src/a.ts',
    'sed -i "s/a/b/;w $OUT" src/a.ts',
    'sed -i "s/a/b/$FLAGS" src/a.ts',
    'sed -i -e "$E" -e "a;w $OUT" src/a.ts',
    "sed -n -i '' tests/x.ts",
    "sed -i.bak '' tests/x.ts",
    "sed -n -i '' \"$F\"",
    "sed -i '' \"$F\" README.md",
    "echo '-e d' | xargs sed -i \"$F\"",
    'sed() { rm "$2"; }; sed -i "$F" x',
    "bash -c \"sed -i '$X' src/a.ts\"",
    'PATH=.; sed -i "$E" src/a.ts',
  ];
  const expected = { なし: none, 読み取り: reads, 書き込み: writes };
  for (const [kind, lines] of Object.entries(expected))
    for (const line of lines) assert.equal(judge(line), kind, line);
});

test("長いコマンドと閉じていないコマンドでも解析が終わり、読み切れたかを返す（#462）", () => {
  const n = 5000;
  // 取り出すものの数が入力の長さに見合うことも見る（入れ子のたびに倍に増えない）
  const cases: [string, boolean][] = [
    [`python - <<'EOF'\n${"print('a')\n".repeat(n)}EOF`, true],
    [`cat ${"a ".repeat(n)}`, true],
    ["eval ".repeat(n), false],
    [`bash -c "bash -c 'bash -c x'"`, true],
    [`${"bash -c ".repeat(n)}x`, true],
    [`${"$(".repeat(n)}x${")".repeat(n)}`, false],
    ["$(mktemp ".repeat(n), false],
    ["$(".repeat(n), false],
    [`cat '${"a ".repeat(n)}`, false],
    [`cat "${"$(a ".repeat(n)}`, false],
    [`cat \`${"a ".repeat(n)}`, false],
    [`python - <<'EOF'\n${"'".repeat(n)}`, true],
    [`sed 's/${"[".repeat(n)}`, false],
    [`ls --a${"=*".repeat(n)}`, true],
  ];
  for (const [command, complete] of cases) {
    const analyzed = analyzeShell(command, options(), false);
    const label = command.slice(0, 40);
    assert.equal(analyzed.complete, complete, label);
    const found = analyzed.reads.length + analyzed.targets.length + analyzed.commands.length;
    assert.ok(found <= command.length * 9, `${label} ${found}`);
  }
  // 倍々に延びる変数は、メモリーを使い切る前に読むのをやめる（hook は止める）
  assert.throws(() => analyzeShell(`a=xx;${"a=$a$a;".repeat(64)}`, options(), false), /大きすぎて/);
});
