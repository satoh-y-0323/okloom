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
  MARKED_PATTERN_DATA,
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
    // 1 行に続くヘッダーは、引用符で囲まれていなければ行の終わりまで伏せる
    [
      `Authorization: AWS4-HMAC-SHA256 Credential=a/b, SignedHeaders=host, Signature=${VALUE}\n次の行`,
      /^Authorization: AWS4-HMAC-SHA256 \[REDACTED\]\n次の行$/,
    ],
    [
      `Authorization: Digest username="a", response="${VALUE}"`,
      /^Authorization: Digest \[REDACTED\]$/,
    ],
    [
      `curl -H 'Authorization: Digest username="a", response="${VALUE}"' https://example.com`,
      /^curl -H 'Authorization: Digest \[REDACTED\]' https:\/\/example\.com$/,
    ],
    [
      JSON.stringify({ authorization: `Digest username="a", response="${VALUE}"`, n: 1 }),
      /^\{"authorization":"Digest \[REDACTED\]","n":1\}$/,
    ],
    [`Cookie: a="${VALUE}"; b=${VALUE}`, /^Cookie: \[REDACTED\]$/],
    [`'set-cookie': [ 'a=${VALUE}', 'b=${VALUE}' ], x`, /^'set-cookie': \[REDACTED\], x$/],
    ...["DB_PASS=", "PGPASS: ", "pwd=", "RAILS_MASTER_KEY=", "ENCRYPTION_KEY=", "STRIPE_KEY: "].map(
      (name): [string, RegExp] => [`${name}${VALUE}`, new RegExp(`^${name}\\[REDACTED\\]$`)],
    ),
    [`password: correcthorse # ${"メモ"}`, /^password: \[REDACTED\] # メモ$/],
    [`db-pass: ${VALUE}`, /^db-pass: \[REDACTED\]$/],
    [`password: correcthorse`, /^password: \[REDACTED\]$/],
    [`https://${VALUE}@example.com/x`, /^https:\/\/\[REDACTED\]@example\.com\/x$/],
  ];
  for (const [input, expected] of cases) {
    const out = redact(input);
    assert.ok(!out.includes(VALUE) && !out.includes("horse"), out);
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
    "at Object.<anonymous> (src/token.test.ts:120:5)",
    "app/secrets.py:210: AssertionError",
    "src/auth/credentials.ts:42:13: error",
    "refresh-token.spec.ts:88:3 › logs in",
    "src/token.ts:120:5 - error TS2322",
    "tokenizer: BertTokenizer",
    "secretary: Johnson",
    "const token = await getToken()",
    "const token = createToken(user);",
    "token: 期限切れなら 401 を返す",
    "- password: 8文字以上",
    "PWD=/work/app OLDPWD=/work",
    "pwd=/work/app",
    "PUBLIC_KEY: abcdefgh1234",
    "Two-pass: compiling modules",
    "ALL_PASS: everything",
    "test-pass: 12345678 ms",
    "ARROW_KEY=ArrowDown",
    "UNIQUE_KEY=user_email",
    "ROUTING_KEY: order.created",
    "S3_OBJECT_KEY=images/a/b.png",
    "SORT_KEY=created_at",
    "Authorization: Bearer ${TOKEN}",
    "headers: { authorization: `Bearer ${token}` }",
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
  for (const name of [
    ...["PWD", "OLDPWD", "BYPASS", "STRIPE_PUBLIC_KEY"],
    ...["SORT_KEY", "CACHE_KEY", "PRIMARY_KEY", "S3_OBJECT_KEY", "ALL_PASS"],
  ])
    assert.equal(isSecretEnvName(name), false, name);
  for (const name of [
    ...["AUTH", "BASIC_AUTH", "AUTHORIZATION", "DB_PASSWORD", "SESSION_KEY"],
    ...["DB_PASS", "PGPASS", "MYSQL_PWD", "RAILS_MASTER_KEY", "ENCRYPTION_KEY", "STRIPE_KEY"],
    ...["SUPPLY_JSON_KEY_DATA", "GOOGLE_CLOUD_KEYFILE_JSON", "GOOGLE_PLAY_JSON_KEY"],
  ])
    assert.equal(isSecretEnvName(name), true, name);
});

test("秘密の形のデータには、すべて出典がある", () => {
  for (const { id, sources, pattern, flags } of [...SECRET_PATTERN_DATA, ...MARKED_PATTERN_DATA]) {
    assert.doesNotMatch(pattern, /\{\{/, id);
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

test("値が次の行に来る名前は、改行の形・行の前の部分・空行に関係なく待つ", () => {
  const starts = [
    '{\n  "name": "Cookie",\n',
    '"headers": [{ "name": "Cookie",\n',
    '[app] {"name":"Cookie",\n',
    '{ "name": "Cookie",\n\n\n',
    '{ "name": "Cookie"\n, "value":\n',
    `${"x ".repeat(5_000)}{ "name": "Cookie",\n`,
  ];
  const texts = [
    ...starts.map((start) => {
      const value = start.includes('"value"') ? "" : '  "value": ';
      return `${start}${value}"a=${VALUE}" }\nlast\n`;
    }),
    `[{ "name": "Cookie",\n  "value": "a=${VALUE}" }, { "name": "X-Token",\n  "value": "${VALUE}" }]\n`,
    `[{ "name": "Cookie",\n${`  "value": "a=${VALUE}" }, { "name": "X-Token",\n`.repeat(5)}  "value": "${VALUE}" }]\n`,
    `rawHeaders: [\n  'Cookie',\n  'a=${VALUE}',\n  'Host'\n]\n`,
    `'set-cookie': [\n  'a=${VALUE}',\n  'b=${"c".repeat(700)}',\n  'd=${VALUE}'\n],\nlast\n`,
    `'set-cookie': [\n  'cart=[]; Path=/',\n  'sid=${VALUE}; HttpOnly'\n]\nlast\n`,
  ];
  for (const text of [...texts, ...texts.map((t) => t.replaceAll("\n", "\r\n"))]) {
    const whole = redact(text);
    assert.ok(!whole.includes(VALUE), whole);
    const lines = text.split(/(?<=\n)/);
    for (const parts of [lines, [...text]]) {
      const stream = new StreamRedactor(redact);
      const out = parts.map((part) => stream.push(part)).join("") + stream.end();
      assert.equal(out, whole);
    }
  }
});

test("CRLF で 1 行ずつ出すコマンドの、次の行の値も伏せる", async () => {
  const script = join(root, "crlf.mjs");
  writeFileSync(
    script,
    `const write = (t) => new Promise((done) => process.stdout.write(t, done));
const lines = ['{', '  "name": "Cookie",', '  "value": "a=' + "Zx9".repeat(8) + '"', '}'];
for (const line of lines) { await write(line + "\\r\\n"); await new Promise((r) => setTimeout(r, 50)); }`,
  );
  const log = join(root, "crlf.log");
  const exit = await executeCommand(`node "${script}"`, root, process.env, 60_000, log, null);
  assert.match(exit.outputTail, /"value": "\[REDACTED\]"/);
  assert.doesNotMatch(exit.outputTail + readFileSync(log, "utf8"), /Zx9/);
});

test("流れてくる構造化ログは待たずに出し、値が次の行に来るヘッダーの名前だけを 1 行待つ", () => {
  const log = '{"level":30,"name":"api","msg":"x"}\n';
  const pretty = '  "name": "api",\n';
  for (const line of [log, pretty]) {
    const stream = new StreamRedactor(redact);
    for (let i = 0; i < 60; i++) assert.equal(stream.push(line), line);
  }
  const stream = new StreamRedactor(redact);
  assert.equal(stream.push('  "name": "Cookie",\n'), "");
  assert.equal(stream.push("  x\n"), '  "name": "Cookie",\n  x\n');
});

test("流れてくる出力は、量に比例した仕事で伏せる", () => {
  // 伏せる関数に渡した文字の合計で、仕事の量を数える
  const work = (chunks: Iterable<string>): { given: number; worked: number } => {
    let given = 0;
    let worked = 0;
    const stream = new StreamRedactor((text) => {
      worked += text.length;
      return text;
    });
    for (const chunk of chunks) {
      given += chunk.length;
      stream.push(chunk);
    }
    stream.end();
    return { given, worked };
  };
  const inputs = [
    Array.from({ length: 5_000 }, () => '{"name":"api","msg":"x"}\n'),
    Array.from({ length: 5_000 }, () => '"name": "token",\n'),
    Array.from({ length: 30_000 }, () => ".".repeat(100)),
    Array.from({ length: 30_000 }, () => "\r progress".padEnd(80, "=")),
  ];
  for (const chunks of inputs) {
    const { given, worked } = work(chunks);
    assert.ok(worked >= given && worked < given * 1.5, `${worked} / ${given}`);
  }
});

// 時間は合否の目安ではなく、量の 2 乗で伸びたときに抜け出すための上限（比例なら 1 秒もかからない）
test("記号だけが続く長い 1 行でも、止まらない", { timeout: 60_000 }, () => {
  for (const char of ["\\", '"', '\\"', "a", " ", "token-", "_KEY", "authorization:", "cookie:"]) {
    const line = `${char.repeat(Math.floor(400_000 / char.length))}\n`;
    const start = process.hrtime.bigint();
    const stream = new StreamRedactor(redact);
    stream.push(line);
    stream.end();
    const seconds = Number(process.hrtime.bigint() - start) / 1e9;
    assert.ok(seconds < 20, `${char}: ${seconds} 秒`);
  }
});

test("改行のない長い行を分けて伏せるときも、切れ目にかかった秘密の後ろを残さない", () => {
  const limit = 1024 * 1024;
  for (const before of [limit - 20, limit - 4096 - 20, limit - 4096 - 12]) {
    const stream = new StreamRedactor(redact);
    let out = stream.push(`${"x".repeat(before)}password=${VALUE.slice(0, 12)}`);
    out += stream.push(`${VALUE.slice(12)}${"y".repeat(5000)} `);
    out += stream.push(`${"z".repeat(limit)} TAIL\n`) + stream.end();
    assert.doesNotMatch(out, /Zx9|yy/, String(before));
    assert.match(out, /password=\[REDACTED\] z+ TAIL\n$/);
  }
});

test("標準出力の構造化ログの後の、標準エラーの失敗のまとめが末尾に残る", async () => {
  const script = join(root, "order.mjs");
  writeFileSync(
    script,
    `const write = (s, t) => new Promise((done) => s.write(t, done));
for (let i = 0; i < 200; i++) await write(process.stdout, '{"level":30,"name":"api","msg":"request ' + i + ' done"}\\n');
await write(process.stderr, "FAIL expected 200, got 500\\n");`,
  );
  const exit = await executeCommand(
    `node "${script}"`,
    root,
    process.env,
    60_000,
    join(root, "order.log"),
    null,
  );
  assert.match(exit.outputTail, /FAIL expected 200/);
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
