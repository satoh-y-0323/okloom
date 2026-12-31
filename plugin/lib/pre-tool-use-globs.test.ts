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
  ].map(bash);
  calls.push(["PowerShell", { command: "'src' | Get-Content -Path *.json" }]);
  for (const call of calls)
    assert.match(
      decide(clean, call) ?? "",
      /当たるファイルがないことを確かめられない/,
      JSON.stringify(call),
    );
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
