import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { executeCommand } from "./gate.ts";
import { runSourceCommand } from "./investigation.ts";
import { clipError, MERGE_ERROR_MAX_CHARS } from "./merge.ts";
import {
  createOutputRedactor,
  createRedactor,
  isSecretEnvName,
  SECRET_PATTERN_DATA,
  StreamRedactor,
  secretValueForms,
} from "./redact.ts";
import { clip } from "./report.ts";

const root = mkdtempSync(join(tmpdir(), "okloom-redact-"));
after(() => rmSync(root, { recursive: true, force: true }));

// 作り物の値。秘密の検査に当たる形はソースに書かず、ここで組み立てる
const VALUE = "Zx9".repeat(8);
const fill = (prefix: string, unit = "aB3x", count = 10): string => prefix + unit.repeat(count);
const redact = createRedactor({});

test("サービスのトークンの形を伏せる（#440）", () => {
  const tokens = [
    ...["glpat-", "gldt-", "glrt-", "glcbt-", "glptt-", "gloas-"].map((p) => fill(p)),
    ...["gho_", "ghs_", "npm_", "hf_"].map((p) => fill(p)),
    fill("pypi-"),
    fill(["sk", "ant", ""].join("-")),
    fill(["sk", "live", ""].join("_")),
    fill(["rk", "test", ""].join("_")),
    fill("whsec_"),
    fill(["xoxb", ""].join("-")),
    fill("xapp-"),
    `AKIA${"A2B3".repeat(4)}`,
    fill("AIza"),
    `SG.${"aB3x".repeat(5)}.${"aB3x".repeat(10)}`,
    fill("dop_v1_", "a1b2", 16),
    fill("shpat_", "a1b2", 8),
  ];
  for (const token of tokens) {
    assert.equal(redact(`前 ${token} 後`), "前 [REDACTED] 後", token.slice(0, 8));
  }
});

test("ヘッダー・Cookie・構造化ログ・引数の書き方で、値だけを伏せて名前を残す（#440）", () => {
  const nested = JSON.stringify(JSON.stringify({ password: VALUE, ok: 1 }));
  const cases: [string, RegExp][] = [
    [`Authorization: Basic ${VALUE}`, /^Authorization: Basic \[REDACTED\]$/],
    [`{"authorization":"Bearer ${VALUE}"}`, /^\{"authorization":"Bearer \[REDACTED\]"\}$/],
    [`Cookie: session=${VALUE}; theme=dark`, /^Cookie: \[REDACTED\]$/],
    [`set-cookie: sid=${VALUE}; HttpOnly`, /^set-cookie: \[REDACTED\]$/],
    [`{"cookie":"a=${VALUE}","status":200}`, /^\{"cookie":"\[REDACTED\]","status":200\}$/],
    [`{"password":"${VALUE}","user":"a"}`, /^\{"password":"\[REDACTED\]","user":"a"\}$/],
    [`{"db_password": "two words ${VALUE}"}`, /^\{"db_password": "\[REDACTED\]"\}$/],
    [nested, /password.*\[REDACTED\].*ok/],
    [`{"name":"Cookie","value":"sid=${VALUE}"}`, /^\{"name":"Cookie","value":"\[REDACTED\]"\}$/],
    [`{"name": "X-Api-Key", "value": "${VALUE}"}`, /"value": "\[REDACTED\]"\}$/],
    [
      `['Authorization', '${VALUE}', 'Host', 'a']`,
      /^\['Authorization', '\[REDACTED\]', 'Host', 'a'\]$/,
    ],
    [`tool --password ${VALUE} --verbose`, /^tool --password \[REDACTED\] --verbose$/],
    [`tool --api-key=${VALUE}`, /^tool --api-key=\[REDACTED\]$/],
    [`https://user:${VALUE}@example.com/x`, /^https:\/\/user:\[REDACTED\]@example\.com\/x$/],
    [`https://${VALUE}@example.com/x`, /^https:\/\/\[REDACTED\]@example\.com\/x$/],
  ];
  for (const [input, expected] of cases) {
    const out = redact(input);
    assert.ok(!out.includes(VALUE), out);
    assert.match(out, expected);
    assert.equal(redact(out), out, "もう一度当てても変わらない");
  }
});

test("秘密ではない書き方は、そのまま残す（#440）", () => {
  for (const text of [
    "export type Login = { password: string; token?: string };",
    '{"input_tokens":1200,"max_tokens":4096}',
    "tokens: 1234",
    "password: undefined",
    "✖ the cookie banner is shown (12ms)",
    "authorization の確かめ",
    "9f64dfa1c0b2d3e4f5061728394a5b6c7d8e9f00",
    "https://github.com/example/repo/pull/1",
    "the bearer of this message",
    "git commit --author someone",
    "src/auth/session.ts:12",
  ]) {
    assert.equal(redact(text), text);
  }
});

test("環境変数の値は、符号化した形と、複数行の値の 1 行ずつでも伏せる（#440）", () => {
  const value = 'p@ss/word+"1234"';
  const clean = createRedactor({ APP_SECRET: value, KEY_TOKEN: "line-one-1111\nline-two-2222" });
  const b64 = Buffer.from(`user:${value}`).toString("base64");
  for (const text of [value, encodeURIComponent(value), JSON.stringify(value), b64]) {
    const out = clean(`<${text}>`);
    assert.match(out, /\[REDACTED:APP_SECRET\]/, text);
  }
  assert.equal(clean("x line-two-2222 y"), "x [REDACTED:KEY_TOKEN] y");
  assert.ok(secretValueForms(value).length >= 4);
});

test("コミットの作者と画面の種類の環境変数は、秘密に数えない", () => {
  for (const name of ["GIT_AUTHOR_NAME", "XDG_SESSION_TYPE", "DESKTOP_SESSION", "HOME"])
    assert.equal(isSecretEnvName(name), false, name);
  for (const name of ["AUTH", "BASIC_AUTH", "AUTHORIZATION", "DB_PASSWORD", "SESSION_KEY"])
    assert.equal(isSecretEnvName(name), true, name);
});

test("秘密の形のデータには、すべて出典がある", () => {
  for (const { id, sources, pattern, flags } of SECRET_PATTERN_DATA) {
    assert.ok(sources.length > 0, id);
    for (const source of sources) {
      assert.match(source.url, /^https?:\/\//, id);
      assert.match(source.retrievedAt, /^\d{4}-\d{2}-\d{2}$/, id);
    }
    assert.ok(flags.includes("g") && new RegExp(pattern, flags), id);
  }
});

test("流れてくる出力は、どこで区切れても同じように伏せる（#440）", () => {
  const key = `-----BEGIN ${"PRIVATE"} KEY-----\n${VALUE}\n-----END ${"PRIVATE"} KEY-----`;
  const text = `one\npassword=${VALUE}\n${key}\n{\n  "name": "Cookie",\n  "value": "a=${VALUE}"\n}\nlast`;
  const whole = redact(text);
  assert.ok(!whole.includes(VALUE), whole);
  for (const size of [1, 7, 50, 1000]) {
    const stream = new StreamRedactor(redact);
    let out = "";
    for (let i = 0; i < text.length; i += size) out += stream.push(text.slice(i, i + size));
    assert.equal(out + stream.end(), whole, String(size));
  }
});

test("コマンドの出力は、末尾を切り出す前に伏せ、ログにも残さない（#440）", async () => {
  const script = join(root, "print.mjs");
  // 末尾の 4000 文字の境目が、値の途中に来る
  writeFileSync(
    script,
    `const v = "Zx9".repeat(8);\nprocess.stdout.write("password=" + v + "y".repeat(3988) + "\\n");\nprocess.stdout.write("password=" + v + "\\n" + "a b\\n".repeat(995) + "z\\n");`,
  );
  const log = join(root, "out.log");
  const exit = await executeCommand(`node "${script}"`, root, process.env, 60_000, log, null);
  assert.equal(exit.exitCode, 0);
  assert.doesNotMatch(exit.outputTail, /Zx9|x9Z/);
  assert.match(exit.outputTail, /a b\nz\n$/);
  assert.doesNotMatch(readFileSync(log, "utf8"), /Zx9/);
});

test("本文とエラーの文は、切る前に伏せる（#440）", () => {
  const line = `password=${VALUE}`;
  const cut = clip(`${"a ".repeat(50)}${line}`, 100 + "password=".length + 6);
  assert.doesNotMatch(cut, /Zx9/);
  const half = MERGE_ERROR_MAX_CHARS / 2;
  const error = clipError(`${"a ".repeat(2000)}${line}${" b".repeat((half - 6) / 2)}`);
  assert.doesNotMatch(error, /Zx9|x9Z/);
});

test("調査キットは、上限で切れて欠けた最初の行を捨てる（#440）", async () => {
  const script = join(root, "source.mjs");
  writeFileSync(
    script,
    `const v = "Zx9".repeat(8);
const out = (s, lines) => s.write("x".repeat(20000) + "\\npassword=" + v + "\\n" + "a b\\n".repeat(lines));
out(process.stdout, 200); out(process.stderr, 4093); process.exitCode = 1;`,
  );
  const now = new Date();
  const result = await runSourceCommand(
    {
      kind: "command",
      id: "s",
      command: ["node", script],
      timeoutSeconds: 60,
      credentials: [],
      maxBytes: 1000,
    } as never,
    root,
    process.env,
    { since: now, until: now, limit: 200 * 4 + 12 },
  );
  assert.doesNotMatch(JSON.stringify(result), /Zx9|x9Z/);
  assert.match(JSON.stringify(result), /a b/);
});

test("読み取り専用のトークンの値は渡した名前で伏せ、名前そのものは読めるままにする", () => {
  const value = ["read", "only", "0123456789"].join("-");
  const redact = createOutputRedactor({
    NPM_TOKEN: value,
    OKLOOM_PASSED_READ_TOKENS: "NPM_TOKEN",
  });
  assert.equal(
    redact(`NPM_TOKEN を使います: ${value}`),
    "NPM_TOKEN を使います: [REDACTED:NPM_TOKEN]",
  );
});
