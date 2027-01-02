import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { dataMark, hiddenMark, readDataMark } from "./hidden-marks.ts";
import { withoutCredentials } from "./investigation.ts";
import { createPathHider, HIDDEN_PATH } from "./local-paths.ts";
import { openForge } from "./open-forge.ts";
import { createOutgoing, FORGE_OPERATIONS, unsafeCommitMessages } from "./outgoing.ts";

const root = mkdtempSync(join(tmpdir(), "okloom-outgoing-"));
after(() => rmSync(root, { recursive: true, force: true }));
const repo = join(root, "app");
mkdirSync(repo);
execFileSync("git", ["init", "--quiet", repo], { windowsHide: true });

// 作り物の値。秘密の検査に当たる形はソースに書かず、ここで組み立てる
const SECRET = ["made", "up", "value", "0123456789"].join("-");
const token = (prefix: string, length = 40): string => prefix + "a1B2".repeat(length / 4);
const env = { APP_TOKEN: SECRET, OKLOOM_HOME: join(root, "home") };
const pass = createOutgoing({ cwd: repo, env });
const markdown = (text: string, closes?: number): string => pass(text, { markdown: true, closes });
const shown = (text: string): string => text.replaceAll("\u200b", "");

/** 書く操作をすべて呼び、置き場所に届いた文を返す */
const NASTY = `${SECRET} @octocat fixes #12 <!-- okloom:x --> ${join(repo, "src", "a.ts")}:3`;
function callWrites(forge: ReturnType<typeof openForge>, pr: string): void {
  forge.comment(1, `comment ${NASTY}`);
  forge.createIssue({ title: `it ${NASTY}`, body: `ib ${NASTY}` });
  forge.createPullRequest({
    base: "main",
    head: "b",
    title: `pt ${NASTY}`,
    body: `pb ${NASTY}\n\nCloses #1\n`,
    closes: 1,
  });
  forge.commentPullRequest(pr, `pc ${NASTY}`);
  forge.mergePullRequest(pr, { headCommit: "0".repeat(40), body: `mb ${NASTY}` });
}

/** 偽の gh の答え。どの読み書きの応答としても読める 1 つの JSON にする */
const GH_ANSWER = JSON.stringify({
  full_name: "example/repo",
  html_url: "https://github.com/example/repo/pull/1",
  number: 1,
  state: "open",
  labels: [],
});

/** 受け取った引数と標準入力を 1 行ずつ残し、決まった答え（Issue の一覧なら list）を返す偽のコマンド */
function recorder(name: string, answer: string, list = answer): { command: string; log: string } {
  const command = join(root, `${name}.mjs`);
  const log = join(root, `${name}.jsonl`);
  writeFileSync(
    command,
    `import { appendFileSync, readFileSync } from "node:fs";
let input = "";
try { input = readFileSync(0, "utf8"); } catch {}
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), input }) + "\\n");
process.stdout.write(process.argv[3]?.includes("/issues?") ? ${JSON.stringify(list)} : ${JSON.stringify(answer)});
`,
  );
  return { command, log };
}

function assertClean(log: string, writes: number): string {
  const sent = readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { args: string[]; input: string })
    .flatMap((call) => [...call.args, call.input])
    .filter((text) => text.includes("a.ts:3"));
  const all = sent.join("\n");
  for (const kind of ["comment", "it", "ib", "pt", "pb", "pc", "mb"]) {
    assert.ok(all.includes(`${kind} [REDACTED:APP_TOKEN]`), `${kind} が届いていない: ${all}`);
  }
  assert.ok(sent.length >= writes, all);
  assert.ok(!all.includes(SECRET), all);
  assert.ok(!all.includes("@octocat"), all);
  assert.doesNotMatch(all, /fixes #12/);
  assert.ok(!all.includes("<!--"), all);
  assert.ok(!shown(all).includes(root), all);
  assert.match(all, /(?:^|\\n)Closes #1(?:$|\\n)/m);
  return all;
}

test("GitHub に書く題名・本文・コメント・マージのメッセージは、すべて伏せる処理を通る（#440）", () => {
  const { command, log } = recorder("gh", GH_ANSWER);
  const forge = openForge({
    kind: "github",
    cwd: repo,
    env: { ...process.env, ...env, OKLOOM_GH: command },
  });
  callWrites(forge, "https://github.com/example/repo/pull/1");
  // 題名と本文は、1 回の本文の JSON で送る
  assertClean(log, 5);
});

test("GitLab に書く題名・本文・コメント・マージのメッセージは、すべて伏せる処理を通る（#440）", () => {
  const url = "https://gitlab.example.test/group/app/-/merge_requests/1";
  const { command, log } = recorder("glab", JSON.stringify({ web_url: url, title: "t", iid: 1 }));
  const forge = openForge({
    kind: "gitlab",
    cwd: repo,
    repo: "group/app",
    env: { ...process.env, ...env, OKLOOM_GLAB: command },
  });
  callWrites(forge, url);
  assertClean(log, 5);
});

test("手元の置き場所に書くコメントも、伏せる処理を通る（#440）", () => {
  const forge = openForge({ kind: "local", repoRoot: repo, projectDir: ".", issueLabels: [] });
  forge.comment(1, `@octocat ${token("ghp_")} ${join(repo, "src", "a.ts")}`);
  const report = join(repo, ".okloom", "outbox", "1.md");
  assert.ok(existsSync(report));
  const text = readFileSync(report, "utf8");
  assert.ok(!text.includes("@octocat") && !text.includes(token("ghp_")), text);
  assert.match(text, /src\/a\.ts|src\\a\.ts/);
});

test("調査キットの設定で認証情報と書いた環境変数の値は、口を開いた後に読んだ設定のものも伏せる", () => {
  const value = ["log", "in"].join("-x9-");
  const { command, log } = recorder("gh-credential", GH_ANSWER);
  const forge = openForge({
    kind: "github",
    cwd: repo,
    env: { ...process.env, LOG_LOGIN: value, OKLOOM_GH: command },
  });
  forge.comment(1, "前");
  const settings = { sources: [{ kind: "command", credentials: ["LOG_LOGIN"] }] };
  assert.equal(withoutCredentials({ LOG_LOGIN: value }, settings as never).LOG_LOGIN, undefined);
  forge.comment(1, `値 ${value}`);
  const text = readFileSync(log, "utf8");
  assert.ok(!text.includes(value) && text.includes("[REDACTED:LOG_LOGIN]"), text);
});

// 時間は、量の 2 乗で伸びたときに抜け出すための上限（比例なら 1 秒もかからない）
test("同じ書き方が続く長い本文でも、止まらない", { timeout: 60_000 }, () => {
  for (const unit of ["fix.", "fix https://a/", " \n", "> ", "/home/a b ", "@", "` "]) {
    const start = process.hrtime.bigint();
    markdown(unit.repeat(Math.floor(300_000 / unit.length)));
    const seconds = Number(process.hrtime.bigint() - start) / 1e9;
    assert.ok(seconds < 15, `${unit}: ${seconds} 秒`);
  }
});

test("口の操作のうち、文を書くものはこの 5 つ（足したら、伏せる処理に通すかを決める）", () => {
  assert.deepEqual(
    Object.entries(FORGE_OPERATIONS)
      .filter(([, kind]) => kind === "write")
      .map(([name]) => name),
    ["comment", "createIssue", "createPullRequest", "commentPullRequest", "mergePullRequest"],
  );
});

test("リポジトリの中のファイルは相対パス・行番号のまま読め、家と知らない利用者の場所は出ない", () => {
  const cases: [string, string][] = [
    [join(repo, "src", "a.ts"), join("src", "a.ts")],
    [`${join(repo, "src", "a.ts")}:12:3`, `${join("src", "a.ts")}:12:3`],
    [repo, "."],
    [join(root, "home", "repos", "app-1", "worktrees", "r1", "src", "a.ts"), join("src", "a.ts")],
    [join(homedir(), "x", "y.txt"), `~/${join("x", "y.txt")}`],
    [`${join(homedir(), "x")}の中`, "~/xの中"],
    [JSON.stringify(join(homedir(), "x")), '"~/x"'],
    ["C:\\Users\\Some One\\work\\a.ts:3", `${HIDDEN_PATH}/a.ts:3`],
    ["file:///C:/Users/someone/work/a.ts", `${HIDDEN_PATH}/a.ts`],
    ["/c/Users/someone/a.ts", `${HIDDEN_PATH}/a.ts`],
    ["/mnt/c/Users/someone/a.ts", `${HIDDEN_PATH}/a.ts`],
    ["at /home/someone/work/a.ts:3:1", `at ${HIDDEN_PATH}/a.ts:3:1`],
    ["cwd:/Users/someone", `cwd:${HIDDEN_PATH}`],
    ["PATH=/usr/bin:/home/someone/bin", `PATH=/usr/bin:${HIDDEN_PATH}/bin`],
    ["-I/home/someone/include", `-I${HIDDEN_PATH}/include`],
    ['{"e":"x\\nC:\\\\Users\\\\someone\\\\a.ts"}', `{"e":"x\\n${HIDDEN_PATH}/a.ts"}`],
    ["\\/home\\/someone\\/a.ts", `${HIDDEN_PATH}/a.ts`],
    ["/Volumes/Disk/work/a.ts", `${HIDDEN_PATH}/a.ts`],
    [
      "http://localhost:5173/@fs/home/someone/p/a.ts:3",
      `http://localhost:5173/@fs${HIDDEN_PATH}/a.ts:3`,
    ],
    ["/@fs/C:/Users/someone/p/a.ts", `/@fs/${HIDDEN_PATH}/a.ts`],
    ["webpack-internal:///home/someone/p/a.ts", `webpack-internal://${HIDDEN_PATH}/a.ts`],
    ["webpack:///C:/Users/someone/p/a.ts", `webpack:///${HIDDEN_PATH}/a.ts`],
    ["vscode://file/home/someone/a.ts", `vscode://file${HIDDEN_PATH}/a.ts`],
    ["/var/home/someone/a.ts", `${HIDDEN_PATH}/a.ts`],
    ["/export/home/someone/a.ts", `${HIDDEN_PATH}/a.ts`],
    ["/System/Volumes/Data/Users/someone/a.ts", `${HIDDEN_PATH}/a.ts`],
    ["\\\\wsl.localhost\\Ubuntu\\home\\someone\\a.ts", `${HIDDEN_PATH}/a.ts`],
    ["\\\\wsl$\\Ubuntu\\home\\someone", HIDDEN_PATH],
    ["//wsl.localhost/Ubuntu/home/someone/a.ts", `${HIDDEN_PATH}/a.ts`],
    ["\\\\localhost\\C$\\Users\\someone\\a.ts", `${HIDDEN_PATH}/a.ts`],
    ["f=C%3A%5CUsers%5Csomeone%5Ca.ts&x=1", `f=${HIDDEN_PATH}/a.ts&x=1`],
    ["f=file%3A%2F%2F%2Fhome%2Fsomeone%2Fp%2Fa.ts", `f=file%3A%2F%2F${HIDDEN_PATH}/a.ts`],
    ["/private/var/folders/ab/cd/T/a.ts", `${HIDDEN_PATH}/a.ts`],
  ];
  for (const [input, expected] of cases) {
    assert.equal(shown(markdown(input)), expected, input);
  }
});

test("同じ場所の書き方の違い（区切り・大文字と小文字・file:・WSL・/private）も、同じ相対パスになる", () => {
  const windows = process.platform === "win32";
  const hide = createPathHider({
    cwd: windows ? "C:\\zz-okloom\\App" : "/mnt/c/zz-okloom/App",
    env: {},
  });
  for (const text of [
    "C:\\zz-okloom\\App\\src\\a.ts:3",
    "c:\\ZZ-okloom\\app\\src\\a.ts:3",
    "C:/zz-okloom/App/src/a.ts:3",
    "file:///C:/zz-okloom/App/src/a.ts:3",
    "/mnt/c/zz-okloom/App/src/a.ts:3",
    "/mnt/c/ZZ-Okloom/app/src/a.ts:3",
    "/c/zz-okloom/App/src/a.ts:3",
  ]) {
    assert.equal(hide(text).replaceAll("\\", "/"), "src/a.ts:3", text);
  }
  if (windows) return;
  for (const cwd of ["/var/zz-okloom/app", "/private/var/zz-okloom/app"]) {
    const mac = createPathHider({ cwd, env: {} });
    for (const text of [
      "/var/zz-okloom/app/src/a.ts",
      "/private/var/zz-okloom/app/src/a.ts",
      "file:///private/var/zz-okloom/app/src/a.ts",
    ]) {
      assert.equal(mac(text), "src/a.ts", `${cwd}: ${text}`);
    }
  }
});

test("リポジトリのパスがとても短くても、関係のない所を置き換えない", () => {
  const windows = process.platform === "win32";
  const untouched = [
    "GET /a/users 200",
    "/a /c/a/items / c a",
    "https://example.com/a/b/x",
    "src/a/b/x.ts and/or a/b",
    "x = a / b",
    "s/a/b/",
  ];
  for (const cwd of windows ? ["C:\\", "C:\\a"] : ["/", "/a"]) {
    const hide = createPathHider({ cwd, env: {} });
    for (const text of untouched) assert.equal(hide(text), text, `${cwd}: ${text}`);
  }
  if (windows) {
    const hide = createPathHider({ cwd: "C:\\a", env: {} });
    assert.equal(hide("C:\\a\\src\\x.ts C:\\ab\\x.ts"), `src\\x.ts ${HIDDEN_PATH}/x.ts`);
  }
});

const unsafe = (message: string, more: NodeJS.ProcessEnv = {}) =>
  unsafeCommitMessages([{ id: "c1", message }], {
    cwd: repo,
    env: { ...env, ...more },
    issue: 12,
    repository: "o/r",
  });

test("コミットのメッセージの、確かに害のあるものだけを、どの行の何かと一緒に返す", () => {
  const file = join(homedir(), "work", "a.ts");
  const token = `glpat-${"aB3x".repeat(6)}`;
  const cases: [string, string, number, RegExp | null][] = [
    [`直す\n\n${file} を見た`, "手元の絶対パス", 3, null],
    [`直す\n鍵 ${SECRET}`, "秘密の値", 2, /^環境変数 \w+ の値$/],
    [`${token} を消す`, "秘密の値", 1, /^GitLab のトークン/],
    [`https://user:${"aB3x".repeat(3)}@example.com から取る`, "秘密の値", 1, /URL/],
    ["Fixes #13", "ほかの Issue を閉じる語", 1, /^#13$/],
    ["直す\n\nCloses example/repo#12", "ほかの Issue を閉じる語", 3, /^example\/repo#12$/],
    ["Closes GH-13", "ほかの Issue を閉じる語", 1, /^#13$/],
    ["Closes issue #13", "ほかの Issue を閉じる語", 1, /^#13$/],
    ["Closes #12, #13", "ほかの Issue を閉じる語", 1, /^#13$/],
    ["Closes #12 and #13", "ほかの Issue を閉じる語", 1, /^#13$/],
    ["Closes https://github.com/o/r/issues/13", "ほかの Issue を閉じる語", 1, /^o\/r#13$/],
    ["Closes https://github.com/o/x/issues/12", "ほかの Issue を閉じる語", 1, /^o\/x#12$/],
  ];
  for (const [message, reason, line, detail] of cases) {
    const [found, ...rest] = unsafe(message);
    assert.ok(found !== undefined && rest.length === 0, message);
    assert.deepEqual(
      found.problems.map((p) => [p.reason, p.line]),
      [[reason, line]],
      message,
    );
    if (detail === null) assert.equal(found.problems[0]?.detail, null);
    else assert.match(found.problems[0]?.detail ?? "", detail, message);
    const all = JSON.stringify(found);
    assert.ok(![SECRET, token, homedir()].some((value) => all.includes(value)), all);
  }
});

test("コミットのメッセージの、ふつうの文は落とさない", () => {
  for (const message of [
    "src/a.ts を直す（#12）\n\nCo-Authored-By: A <a@example.com>",
    "@Component の引数を直す",
    "@media print の余白、@deprecated、@types/node",
    "@octocat の案で直す",
    "fix(#12): 表示",
    "Fix (#12)",
    "Closes issue #12",
    "Closes GH-12",
    "Closes https://github.com/o/r/issues/12",
    "Closes https://gitlab.example.com/o/r/-/issues/12",
    "Closes O/R#12",
    "Closes #12 (see #13)",
    "Fix UTF-8 handling（#13 を参照）",
    "token: handle expiry",
    "secrets: rotate on boot",
    "password: require 12 characters",
    "--token-file option を足す",
    "sk-learn-compatible-estimators に合わせる",
    "glpat-your-token-goes-here の見本を足す",
    "/home/settings の画面",
    "/media/cover.png を足す",
  ]) {
    assert.deepEqual(unsafe(message), [], message);
  }
  const ordinary = {
    POSTGRES_PASSWORD: "postgres",
    DB_PASSWORD: "password123",
    SESSION_NAME: "my-app-session",
    AUTH_URL: "https://auth.example.com/login",
    SESSION_DATE: "2026-12-25",
  };
  for (const value of Object.values(ordinary))
    assert.deepEqual(unsafe(`${value} の接続を直す`, ordinary), [], value);
});

test("相対パス・コミットの ID・コマンドの結果・URL・経路・どの機械にもある場所は、そのまま残す", () => {
  for (const text of [
    "packages/cli/src/run.ts:120",
    "./home/user/a.ts ../Users/x",
    "9f64dfa1c0b2d3e4f5061728394a5b6c7d8e9f00",
    "✖ 1 failed, 12 passed (3.2s)",
    "https://github.com/example/repo/blob/main/src/a.ts#L3",
    "https://example.com/home/user/page",
    "GET /home/42 200",
    "/users/42 /api/v1/items",
    "https://example.com/login?next=%2Fhome%2Fdashboard",
    "/\\\\d+\\\\w+/ src\\\\lib",
    "webpack:///./src/a.ts",
    "/usr/bin/env node /etc/hosts /tmp/x",
    "C:\\Windows\\System32\\cmd.exe",
    "C:\\Program Files\\nodejs\\node.exe",
    "tokens: 1234, token: string, password: undefined",
    "a@example.com foo@1.2.3",
    "x < y && a & b; R&D",
    "fix the bug in #title",
    "Okloom-Verified-By: gate, evaluator",
    "Co-Authored-By: Someone <someone@example.com>",
  ]) {
    assert.equal(markdown(text), text);
  }
});

test("メンション・閉じる語・HTML のコメント・文字の参照・クイックアクションは、文字として表示されるだけになる", () => {
  for (const text of [
    "@octocat",
    "さん@octocat",
    "\\@octocat _@octocat_ **@org/team** @/ent:team",
    "&#64;octocat &commat;octocat &#x40;octocat",
    "Closes #12",
    "FIXES: #12",
    "fixed\n#12",
    "resolves example/repo#12",
    "Fixes example/repo#7",
    "Fixes https://github.com/example/repo/issues/7",
    "Closes: #7",
    "CLOSES: example/repo#7",
    "Fix #20, Fixes #21 and Closes group/otherproject#22",
    "fixes #18, #19 and https://gitlab.example.com/group/app/-/issues/23",
    "resolve GH-12",
    "close https://github.com/example/repo/issues/12",
    "fixes [#12](https://example.com)",
    "**fixes** #12",
    "Closing issues #1, #2 and #3",
    "Implements group/sub/app#4",
    "Resolves PROJ-123",
    "<!-- hidden -->",
    "/close",
    "text\n/label ~bug",
  ]) {
    const out = markdown(text);
    assert.notEqual(out, text, text);
    assert.equal(shown(out), text);
    assert.doesNotMatch(out, /(?<![A-Za-z0-9])@[A-Za-z0-9_/]/);
    assert.doesNotMatch(
      out,
      /\b(clos|fix|resolv|implement)\w*[\s:*[]+(issues? )?(\S*#\d|GH-|https|PROJ)/i,
    );
    assert.doesNotMatch(out, /<!--|^\/[a-z]|&(#|[a-z]+;)/m);
    assert.equal(markdown(out), out, "もう一度通しても変わらない");
  }
});

test("コードの中のパッケージの名前は写して使え、囲みを抜け出した文は直す", () => {
  const keep = [
    "`npm install @scope/pkg` を使う",
    "`@types/node` と ``@scope/a`b`` を足した",
    "- 依存：`@types/node`（`@scope/pkg` は外した）",
    "```sh\nnpx @scope/pkg\n```",
    "説明\n~~~\n@decorator\n~~~\n続き",
    "````text\n```\n@x\n```\n````",
  ];
  for (const text of keep) assert.equal(markdown(text), text);
  const changed = [
    "```\ncode\n```\n@octocat",
    "`a\n`@octocat`",
    "| `a | b` @octocat `c` |",
    "\\`@octocat`",
    '<a title="`">@octocat`</a>',
    "> ```\n> x\n@octocat",
    "<pre>\n```\n</pre>\n@octocat\n```",
    "- ```\n  x\n@octocat",
    "```a`b\n@octocat\n```",
    "``@octocat`",
    // 終わりのない囲み
    "```\n@octocat",
    "```sh\na\n```\n\n~~~\n@octocat\n```",
  ];
  for (const text of changed) assert.ok(!markdown(text).includes("@octocat"), text);
  // 閉じる語と Okloom の印の形は、コードの中でも直す
  assert.ok(!markdown("```\nfixes #12\n<!-- okloom:poc-data {} -->\n```").match(/fixes #|<!--/));
  assert.ok(markdown("```\n<!-- ここに書く -->\n```").includes("<!-- ここに書く -->"));
});

test("Okloom の隠し印と、渡した番号の Closes の行だけが、そのまま効く", () => {
  const mark = hiddenMark("okloom:test-mark fields=a,b");
  const body = `${mark}\nCloses #7\nCloses #8\n<!-- okloom:test-mark fields=c -->`;
  const out = markdown(body, 7);
  assert.ok(out.startsWith(`${mark}\nCloses #7\n`), out);
  assert.doesNotMatch(out, /Closes #8|fields=c -->$(?<=<!-- okloom:test-mark fields=c -->)/);
  assert.doesNotMatch(markdown("Closes #7"), /Closes #7/);
  // 決まった文の印でも、Okloom が書く所（文の頭と終わり）の外にあるものは効かない
  const copied = markdown(`${mark}\n本文\n${mark}\n続き`);
  assert.equal(copied.split(mark).length, 2, copied);
  assert.ok(copied.startsWith(`${mark}\n`));
  // 元の文にある私用の文字で、残すものと取り違えない
  assert.ok(!markdown(`${mark}\n\ue0000\ue001`).endsWith(mark));
});

test("埋めた JSON は、中の秘密とパスだけが伏せられ、形は崩れない", () => {
  const prefix = "<!-- okloom:test-data ";
  const data = { a: `x "${SECRET}" @octocat fixes #1 -->`, list: [join(repo, "b.ts")], n: 1 };
  const out = markdown(`text\n${dataMark(prefix, data)}`);
  assert.deepEqual(readDataMark(out, prefix, "last"), {
    a: 'x "[REDACTED:APP_TOKEN]" @octocat fixes #1 -->',
    list: ["b.ts"],
    n: 1,
  });
  assert.doesNotMatch(out, /@octocat|fixes #1/);
});

test("上限を超える本文は切り、隠し印は残す。終わりのない秘密鍵の後でも残る", () => {
  const mark = hiddenMark("okloom:test-tail");
  const long = markdown(`${"あ\n".repeat(60_000)}${mark}`);
  assert.ok(long.length < 65_536 && long.endsWith(mark));
  // 切って囲みが閉じなくなったら、囲みの中も直す
  const cut = markdown(`\`\`\`\n@octocat\n${"あ\n".repeat(60_000)}\`\`\`\n`);
  assert.ok(cut.length < 65_536 && !cut.includes("@octocat"));
  const key = `-----BEGIN ${"PRIVATE"} KEY-----\nabc\n${mark}`;
  const out = markdown(key);
  assert.ok(!out.includes("abc") && out.endsWith(mark), out);
});

test("Okloom が作った Issue を読むときは、入れた空白を除き、印の形は直したままにする", () => {
  const { command } = recorder(
    "gh-read",
    GH_ANSWER,
    JSON.stringify([
      {
        number: 1,
        title: markdown("@a/b"),
        body: markdown("@a/b <!-- okloom:x -->"),
        html_url: "u",
        labels: [],
      },
    ]),
  );
  const forge = openForge({
    kind: "github",
    cwd: repo,
    env: { ...process.env, OKLOOM_GH: command },
  });
  const [issue] = forge.listOpenIssues(["okloom"]);
  assert.equal(issue?.title, "@a/b");
  assert.equal(issue?.body, "@a/b <\u200b!-- okloom:x -->");
});
