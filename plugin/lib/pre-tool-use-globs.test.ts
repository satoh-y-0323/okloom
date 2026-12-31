/**
 * PreToolUse hook が、当たりうるだけのふつうの絞り込み（`*.json` など）を実際のファイルで確かめて決めること（#485）。
 * 場所の決め方の細かい場面は secret-files.test.ts、名指しのものは pre-tool-use-hook.test.ts で確かめる
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { stateDirOf } from "./hook-common.ts";
import { type PreToolUseEvent, RECORD_FILE, runPreToolUseHook } from "./pre-tool-use-hook.ts";
import { SECRET_CHECK_FILE, type SecretCheckLine } from "./secret-files.ts";

const top = realpathSync.native(mkdtempSync(join(tmpdir(), "okloom-pre-globs-")));
after(() => rmSync(top, { recursive: true, force: true }));

const SECRET = "application_default_credentials.json";

type Fixture = { readonly repo: string; readonly env: Record<string, string> };

/** 隣に other/ のあるリポジトリ。withSecret なら、どちらにも偽物の認証情報のファイルを置く */
function makeRepo(name: string, withSecret: boolean, extra: Record<string, unknown> = {}): Fixture {
  const repo = join(top, name, "repo");
  const write = (path: string, text: string): void => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  };
  const git = (...args: string[]): string =>
    execFileSync(
      "git",
      ["-c", "user.name=okloom-test", "-c", "user.email=test@example.com", ...args],
      { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
  const config = {
    version: 1,
    check: { commands: ["echo check"] },
    e2e: { commands: ["echo e2e"], evidence: ["out/"] },
    issueLabels: ["okloom"],
    ...extra,
  };
  write(".okloom/config.json", JSON.stringify(config));
  for (const path of ["src/a.ts", "src/a.json", "results/r.json", "../other/z.json"])
    write(path, "{}\n");
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  if (withSecret)
    for (const dir of ["src/app", "results", "../other"]) write(`${dir}/${SECRET}`, "fake\n");
  return {
    repo,
    env: {
      OKLOOM_RUN_ID: "run-1",
      OKLOOM_BASE_COMMIT: git("rev-parse", "HEAD"),
      OKLOOM_PROJECT_DIR: ".",
      OKLOOM_HOOK_RECORDS: "hooks",
    },
  };
}

const clean = makeRepo("clean", false);
const secret = makeRepo("secret", true);

type Call = readonly [tool: string, input: Record<string, unknown>];
const bash = (command: string): Call => ["Bash", { command }];
const grep = (glob: string, path?: string): Call => [
  "Grep",
  { pattern: "x", glob, ...(path === undefined ? {} : { path }) },
];

/** 止めた理由。止めなければ null */
function decide({ repo, env }: Fixture, [tool, input]: Call, id = "toolu_1"): string | null {
  const output = runPreToolUseHook(
    { session_id: "s", cwd: repo, tool_name: tool, tool_input: input, tool_use_id: id },
    { env, home: join(top, "home") },
  );
  return "hookSpecificOutput" in output ? output.hookSpecificOutput.permissionDecisionReason : null;
}

function linesOf<T>({ repo }: Fixture, file: string): T[] {
  const path = join(stateDirOf(repo, "run-1"), file);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as T);
}

test("ふつうの絞り込みは、秘密らしいファイルがない場所では止めず、あれば、そのファイルの名前を示して止める", () => {
  const calls: Call[] = [
    grep("*.json"),
    grep("*.{ts,json}"),
    grep("src/*.json"),
    grep("*.json", "src"),
    grep("*.ts,*.json"),
    grep("*.ts *.json"),
    bash("grep -rn x --include=*.json ."),
    bash("cat results/*.json"),
    bash("grep -r --include=*.json x {src,../other}"),
    bash("find {../other,src} -name '*.json' -exec cat {} +"),
    bash("pushd ../other; cat *.json; popd"),
    bash("for f in a b; do echo $f; done; cd ../other; cat *.json"),
    bash("timeout 10 cat results/*.json"),
    bash("git grep -n x '*.json'"),
    bash("git grep x -- '*.json' ':!docs' ':(exclude)out'"),
    bash("curl -s http://localhost:1/x; cat results/*.json"),
    // 検索語の中の `()`・変数の名前・`:`
    bash("cd ../other && grep -rn 'foo()' --include=*.json ."),
    bash("cd ../other && grep -rn HOME --include=*.json ."),
    bash("git grep -n GIT_DIR -- '*.json'"),
    ["PowerShell", { command: "Select-String -Path src\\*\\*.json -Pattern '\"name\":'" }],
    ["PowerShell", { command: "Select-String -Pattern 'name:' -Path results\\*.json" }],
    // ファイルを増やさない形
    ...[
      "git stash list",
      "git worktree list",
      "git submodule status",
      "git checkout -b x",
      "git switch -c x",
      "git restore --staged a",
      "tar tf a.tar",
      "tar czf o.tgz src",
      "gzip -c a > b",
      "unzip -l a.zip",
      "curl -s -o /dev/null http://localhost:1/x",
      "wget -qO- http://localhost:1/x",
      "docker ps",
      "svn status",
    ].map((command) => bash(`${command}; cat results/*.json`)),
    bash("tar czf o.tgz results/*.json"),
    bash("a=(); cd ../other; cat *.json"),
    bash("timeout 5 bash -c 'cat results/*.json'"),
    bash("env -u X bash -c 'cat results/*.json'"),
    // ビルドなどの、任意のプログラムの後
    bash("npm run build && cat results/*.json"),
    bash("cat src/*.*"),
    bash("git grep -n x -- '*.json'"),
    bash("cd ../other && cat *.json"),
    bash("env -C ../other cat *.json"),
    bash("find . -name '*.json' -exec cat {} +"),
    bash("bash -c 'cat results/*.json'"),
    // 同じ呼び出しで、ほかの場所のものを持ってくる
    bash("ln -s ../other linked; cat linked/*.json"),
    bash("cp -r ../other copied && cat copied/*.json"),
    ["PowerShell", { command: "Get-Content results\\*.json" }],
    ["PowerShell", { command: "Set-Location ../other; Get-Content *.json" }],
  ];
  for (const call of calls) {
    assert.equal(decide(clean, call), null, JSON.stringify(call));
    const reason = decide(secret, call);
    assert.match(
      reason ?? "",
      new RegExp(`→ 秘密らしいファイル \`[^\`]*${SECRET}\``),
      `${call[1].command ?? call[1].glob}: ${reason}`,
    );
  }
  // 当たるものがない場所に絞れば通る
  assert.equal(decide(secret, grep("*.json", "missing")), null);
  assert.equal(decide(secret, grep("*.ts")), null);
  // OS の形の絶対パスでも同じ
  assert.equal(decide(clean, grep("*.json", join(clean.repo, "src"))), null);
  assert.match(decide(secret, grep("*.json", join(secret.repo, "src"))) ?? "", /→ 秘密らしい/);
});

test("場所を決められない絞り込みは、ファイルがなくても止め、確かめられない理由を示す", () => {
  const calls: Call[] = [
    "cat $D/*.json",
    "D=src; cat $D/*.json",
    "d=$(mktemp -d); cat $d/*.json",
    "cd $D; cat *.json",
    "cd -P src; cat *.json",
    "CDPATH=../other; cd src; cat *.json",
    ". ./env.sh; cat *.json",
    "echo src | xargs grep -r --include=*.json x",
    "cat list | grep -r --include=*.json x",
    "rsync --files-from=list --include=*.json . copied",
    "grep -r --include=*.json x $(cat list)",
    "node -e \"glob('*.json')\"",
    // ディスクにない中身も出しうる git
    "git grep x HEAD -- '*.json'",
    "git grep --cached x -- '*.json'",
    "git grep x -- ':/*.json'",
    "git log -p -- '*.json'",
    "git diff main -- '*.json'",
    "git grep x main '*.json'",
    "GIT_WORK_TREE=../other git grep x -- '*.json'",
    "export GIT_DIR=../other/.git; git grep x -- '*.json'",
    // 行き先を決められない移動
    "cd -; cat *.json",
    "cd ~-; cat *.json",
    "cd ../oth*; cat *.json",
    "cd src results; cat *.json",
    "pushd -; cat *.json",
    "pushd +1; cat *.json",
    "popd; cat *.json",
    "pushd src; popd; popd; cat *.json",
    "for i in 1 2 3; do cd ..; done; cat *.json",
    "while true; do cd ..; cat *.json; done",
    "while\n true; do cd ..; done; cat *.json",
    "up() { cd ..; }; up; up; cat *.json",
    "HOME=/x; cd; cat *.json",
    "export HOME=/x; cat ~/a/*.json",
    'eval "$X"; cat *.json',
    "env -C ../other -S 'cat *.json'",
    // シェルに渡した文字列を動かす場所を、外側で移す
    "env -C ../other sh -c 'cat *.json'",
    "env --chdir=../other sh -c 'cat *.json'",
    "timeout 5 env -C ../other bash -c 'cat *.json'",
    "env -iC ../other sh <<'E'\ncat *.json\nE",
    "env -C ../other flock l -c 'cat *.json'",
    "env -C ../other npx -c 'cat *.json'",
    "pwsh -WorkingDirectory ../other -c 'Get-Content *.json'",
    "pwsh -wd ../other -c 'Get-Content *.json'",
    // 関数と、変数を変える形
    "function up { cd ..; }; up; up; cat *.json",
    "up ( ) { cd ..; }; up; up; cat *.json",
    "cat ~/a/*.json; read -r HOME < f",
    "for HOME in /x; do cat ~/a/*.json; done",
    'export "$KV"; cd src; cat *.json',
    "unset HOME; cd src; cat *.json",
    "env GIT_DIR=../other/.git git grep x -- '*.json'",
    "export GIT_WORK_TREE; git grep x -- '*.json'",
    "tar cf o.tar -T list 'src/*.json'",
    "tar cTf list o.tar 'src/*.json'",
    // ほかの利用者・機械・コンテナで読む
    "sudo -D ../other cat *.json",
    "docker exec c cat /x/*.json",
    "ssh host cat 'src/*.json'",
    "wsl cat src/*.json",
    // 一覧から読む
    "find -files0-from list -name '*.json' -exec cat {} +",
    "ls ../other/* | xargs -I{} cp {} copied; cat copied/*.json",
    "find ../other -exec cp {} copied ';'; cat copied/*.json",
    // `..` にもなるワイルドカード
    "cat .?/*.json",
    "cat */../../other/*.json",
    // 番号を回すだけの形のほかは、いつもどおり照らす
    "cat /proc/[0-9]*",
    "grep -ra . /proc/[0-9]*",
    "rg x -g '*.json' /proc/self",
    "rg x -g '*.json' /proc/..",
  ].map(bash);
  calls.push(
    ...[
      "'src' | Get-Content -Path *.json",
      "Set-Location -; Get-Content *.json",
      "Pop-Location; Get-Content *.json",
      "1..3 | % { cd .. }; Get-Content *.json",
      "foreach ($i in 1..3) { cd .. }; Get-Content *.json",
      "foreach($i in 1..3){cd ..}; Get-Content *.json",
      "for($i=0;$i -lt 3;$i++){cd ..}; Get-Content *.json",
      "while($i++ -lt 3){cd ..}; Get-Content *.json",
      "do { cd .. } until ($i++ -gt 3); Get-Content *.json",
      "do{cd ..}while($i++ -lt 3); Get-Content *.json",
      "1..3|%{cd ..}; Get-Content *.json",
      "(1..3).ForEach({cd ..}); Get-Content *.json",
      "function up{cd ..}; up; up; Get-Content *.json",
      "Start-Job -WorkingDirectory ../other { Get-Content *.json }",
      "$env:HOME = '/x'; Set-Location ~; Get-Content *.json",
      "Select-String -Pattern x -Path Env:*.json",
      "Set-Location Env:; Get-Content *.json",
      "Get-Content -Path Env:*.json,src/*.json",
    ].map((command): Call => ["PowerShell", { command }]),
  );
  for (const call of calls)
    assert.match(
      decide(clean, call) ?? "",
      /当たるファイルがないことを確かめられない/,
      JSON.stringify(call),
    );
});

test("同じ呼び出しでファイルを増やすか入れ替えるコマンドがあれば止め、2 回に分けるよう示す", () => {
  const calls: [string, string][] = [
    ["tar xf a.tar; cat out/*.json", "tar"],
    ["unzip a.zip && cat out/*.json", "unzip"],
    ["git checkout main && cat src/*.json", "git checkout"],
    ["git -C ../other pull; cat ../other/*.json", "git pull"],
    ["git clone x y && grep -r --include=*.json x y", "git clone"],
    ["curl -sO http://localhost:1/a.json; cat *.json", "curl"],
    ["find . -name '*.tar' -exec tar xf {} ';'; cat *.json", "tar"],
    ["tar -f a.tar -x; cat *.json", "tar"],
    ["tar xzf a.tgz -C out; cat out/*.json", "tar"],
    ["gunzip a.json.gz; cat *.json", "gunzip"],
    ["gzip -dk a.json.gz; cat *.json", "gzip"],
    ["git stash pop; cat *.json", "git stash"],
    ["git checkout -b x main; cat *.json", "git checkout"],
    ["git switch -c x main; cat *.json", "git switch"],
    ["git restore --staged --worktree a; cat *.json", "git restore"],
    ["curl -o a.json http://localhost:1/x; cat *.json", "curl"],
    ["wget http://localhost:1/a.json; cat *.json", "wget"],
    ["docker cp c:/x out; cat out/*.json", "docker"],
    ["svn update; cat *.json", "svn"],
    ["nice --adjustment 5 tar xf a.tar; cat *.json", "tar"],
  ];
  for (const [command, name] of calls) {
    const reason = decide(clean, bash(command)) ?? "";
    assert.ok(reason.includes(`同じ呼び出しの \`${name}\` が`), `${command}: ${reason}`);
    assert.match(reason, /2 回の呼び出しに分け/);
  }
  const expand = "Expand-Archive a.zip out; Get-Content out/*.json";
  assert.match(decide(clean, ["PowerShell", { command: expand }]) ?? "", /expand-archive/);
  // 絞り込みがなければ止めない
  assert.equal(decide(clean, bash("tar xf a.tar; cat out/a.json")), null);
});

test("git の見る場所を変える環境変数があれば、git の絞り込みは止める", () => {
  const command = "git grep x -- '*.json'";
  assert.equal(decide(clean, bash(command)), null);
  const env = { ...clean.env, GIT_WORK_TREE: join(top, "clean", "other") };
  assert.match(decide({ ...clean, env }, bash(command)) ?? "", /確かめられない/);
});

test("名指しする絞り込みは、ファイルがなくても止める", () => {
  const calls: Call[] = [
    ...[".env*", "id_rsa*", "application_default*.json", "*.pem", "a*.json", "*json"].flatMap(
      (glob) => [grep(glob), grep(`*.ts,${glob}`), grep(`*.ts ${glob}`), bash(`cat ${glob}`)],
    ),
    grep("*.{json,pem}"),
    bash("cat *.{json,pem}"),
  ];
  for (const call of calls)
    assert.match(
      decide(clean, call) ?? "",
      /秘密らしいファイルのパターン `[^`]+`$/m,
      JSON.stringify(call),
    );
});

test("繰り返しの中の検索語は、ファイルの名前と読まない。読むファイルはいつもどおり照らす", () => {
  const passes = [
    'for p in /proc/[0-9]*; do cat "$p/comm"; done',
    "for f in src/a.ts src/b.ts; do grep -o 'settings\\.[a-z]*' $f; done",
    "for f in src/*.ts; do grep -o 'settings\\.[a-z]*' \"$f\"; done",
    "for f in src/a.ts; do git show HEAD:$f | grep -n 'process\\.env'; done",
    "for a in src; do\n  for b in a.ts b.ts; do\n    grep -c '\\.env' $a/$b\n  done\ndone",
  ];
  for (const command of passes) assert.equal(decide(clean, bash(command)), null, command);
  const stops = [
    "for f in .env a; do cat $f; done",
    "for f in src/a.ts; do grep x .env; done",
    "for f in src/a.ts; do grep -f .env $f; done",
    "for f in src/a.ts; do grep -o '\\.env' $f; done | xargs cat",
    "for f in src/a.ts; do grep -o '\\.env' $f > list; done",
    "for f in src/a.ts; do cat $(grep -o '\\.env' $f); done",
  ];
  for (const command of stops)
    assert.match(decide(clean, bash(command)) ?? "", /秘密らしいファイル/, command);
});

test("確かめた結果を、止めたときも通したときも secret-checks.jsonl に残す", () => {
  const fixture = makeRepo("records", true);
  assert.ok(decide(fixture, grep("*.json"), "toolu_found"));
  assert.equal(decide(fixture, grep("*.json", "missing"), "toolu_clear"), null);
  assert.ok(decide(fixture, bash("cat $D/*.json"), "toolu_unknown"));
  // 絞り込みを確かめない呼び出しでは、書かない
  assert.ok(decide(fixture, bash("cat .env*"), "toolu_named"));
  assert.deepEqual(
    linesOf<SecretCheckLine>(fixture, SECRET_CHECK_FILE).map((line) => [
      line.role,
      line.toolName,
      line.toolUseId,
      line.checks.map((c) => [c.path, c.result]),
    ]),
    [
      ["worker", "Grep", "toolu_found", [["*.json", "found"]]],
      ["worker", "Grep", "toolu_clear", [["missing/*.json", "clear"]]],
      ["worker", "Bash", "toolu_unknown", [["…/*.json", "unverified"]]],
    ],
  );
  const [found, unknown] = linesOf<PreToolUseEvent>(fixture, RECORD_FILE);
  assert.match(found?.secrets[0]?.file ?? "", new RegExp(`${SECRET}$`));
  assert.equal(unknown?.secrets[0]?.unverified, "読む場所を決められない");
});

test("調査キットの情報源のファイルに当たる、ふつうの絞り込みも止める", () => {
  const fixture = makeRepo("sources", false, {
    investigation: { sources: [{ id: "app", file: "logs/app.json" }] },
  });
  assert.match(decide(fixture, grep("*.json", "logs")) ?? "", /調査キットの情報源/);
  // 上のディレクトリから探すときは、実際にあれば止める
  assert.equal(decide(fixture, grep("*.json")), null);
  mkdirSync(join(fixture.repo, "logs"));
  writeFileSync(join(fixture.repo, "logs", "app.json"), "fake\n");
  assert.match(decide(fixture, grep("*.json")) ?? "", /investigation\.sources/);
});
