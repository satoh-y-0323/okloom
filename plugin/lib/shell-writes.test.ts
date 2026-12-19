import assert from "node:assert/strict";
import { test } from "node:test";
import { ANY, analyzeBash, analyzePowerShell } from "./shell-writes.ts";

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
