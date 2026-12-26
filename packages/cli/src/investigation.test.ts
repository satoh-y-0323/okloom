import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { InvestigationSettings, InvestigationSource } from "./config.ts";
import {
  collectInvestigation,
  createInvestigationRedactor,
  expandPlaceholders,
  formatInvestigationSection,
  withoutCredentials,
  writeInvestigationFiles,
} from "./investigation.ts";
import { createRedactor } from "./redact.ts";

const dir = mkdtempSync(join(tmpdir(), "okloom-investigation-"));

const command = (
  id: string,
  code: string,
  change: Partial<Extract<InvestigationSource, { kind: "command" }>> = {},
): InvestigationSource => ({
  kind: "command",
  id,
  command: [process.execPath, "-e", code],
  credentials: [],
  sinceHours: 24,
  timeoutSeconds: 30,
  maxBytes: 65536,
  ...change,
});

const settingsOf = (
  sources: readonly InvestigationSource[],
  change: Partial<InvestigationSettings> = {},
): InvestigationSettings => ({ sources, redact: [], maxTotalBytes: 262144, ...change });

test("伏せる：個人情報と秘密の形を種類ごとに伏せて数える", () => {
  const redact = createInvestigationRedactor(
    settingsOf([command("a", "", { credentials: ["LOG_TOKEN"] })], {
      redact: [{ name: "order-id", pattern: "ORD-[0-9]{6}" }],
    }),
    { LOG_TOKEN: "abcd1234", PATH: "/usr/bin" },
  );
  const { text, counts } = redact(
    [
      "user alice.smith+x@example.co.jp logged in from 192.0.2.10 and fe80::1ff:fe23:4567:890a",
      "full 2001:0db8:85a3:0000:0000:8a2e:0370:7334",
      "tel +81 90-1234-5678 / 03-1234-5678 / 09012345678",
      "card 4111-1111-1111-1111 order ORD-123456",
      "token abcd1234 key ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "url https://admin:hunter22@db.example.com/x password=s3cretvalue",
    ].join("\n"),
  );
  assert.equal(
    text,
    [
      "user [REDACTED:email] logged in from [REDACTED:ipv4] and [REDACTED:ipv6]",
      "full [REDACTED:ipv6]",
      "tel [REDACTED:phone] / [REDACTED:phone] / [REDACTED:phone]",
      "card [REDACTED:card] order [REDACTED:order-id]",
      "token [REDACTED:credential] key [REDACTED:secret]",
      "url https://admin:[REDACTED:secret]@db.example.com/x password=[REDACTED:secret]",
    ].join("\n"),
  );
  assert.deepEqual(counts, {
    credential: 1,
    secret: 3,
    "order-id": 1,
    email: 1,
    card: 1,
    phone: 3,
    ipv6: 2,
    ipv4: 1,
  });
});

test("伏せる：時刻・日付・版・Luhn を通らない数字・C++ の名前は伏せない", () => {
  const redact = createInvestigationRedactor(settingsOf([]), {});
  const text = [
    "2026-12-14T10:30:00Z took 10:30:00 v1.2.3 build 1234567890123",
    "std::vector a::b order 4111-1111-1111-1112 port 8080",
  ].join("\n");
  assert.deepEqual(redact(text), { text, counts: {} });
});

// 作り物の値。見本の行に、伏せた跡と並んで残ってはいけないもの
const VALUES = {
  user: "app1user",
  token: "Tk5".repeat(6),
  first: "Zx9Kd83hfQ0z",
  second: "Qw7Lm2Rt5Yp8",
  jwt: ["eyJ", ".", "."].map((head) => head + "aB3x".repeat(4)).join(""),
};
const { user, token, first, second, jwt } = VALUES;
const pem = (edge: string): string => `-----${edge} PRIVATE KEY-----`;

test("ふつうの伏せ方と調査キットの伏せ方のどちらも、1 行に並んだ値を残さない（#460）", () => {
  const env = { PGUSER: user, LOG_TOKEN: token };
  const investigation = createInvestigationRedactor(
    settingsOf([command("a", "", { credentials: ["PGUSER", "LOG_TOKEN"] })]),
    env,
  );
  const redactors = {
    redact: createRedactor(env),
    investigation: (text: string) => investigation(text).text,
  };
  const lines = [
    `Cookie: sid=${first}; id_token=${jwt}`,
    `Cookie: id_token=${jwt}; sid=${first}`,
    `Set-Cookie: sid=${first}; next=https://e.example/?sig=${second}`,
    `Authorization: Digest response="${first}", nonce="${jwt}"`,
    `Authorization: Bearer ${jwt}, sig ${first}`,
    `Authorization: Bearer ${token} ${first}`,
    `curl -H 'Authorization: Digest a=${jwt}, b=${first}' x`,
    `{"cookie":"a=${jwt}; b=${first}","status":200}`,
    `{"name":"Cookie","value":"a=${jwt}; b=${first}"}`,
    `["Cookie","a=${jwt}; b=${first}"]`,
    `set-cookie: ["a=${jwt}","b=${first}"]`,
    `postgres://${user}:${first}@db.example/app`,
    `https://${token}:${first}@h.example/x https://u:${second}@h.example/`,
    `password="${jwt} ${first}"`,
    `password=${token}.${first} api_key=${second}`,
    `token: ${jwt}-${first}`,
    `--password ${token}${first}`,
    `DB_PASS=${first} STRIPE_KEY=${token}${second}`,
    `Bearer ${token}${first}`,
    // 伏せた跡の後ろに、値に使える文字や、違う種類の引用符が続く
    ...["!", ":", "#", "%2B", "$", "+", "/", "*"].map((c) => `password=${token}${c}${first}`),
    `"password": "${token}' ${first}"`,
    `password='${token}" ${first}'`,
    `https://${token}_ro:${first}@h.example/x`,
    `https://${token}${first}@h.example/x`,
    `https://u:${token}${first}@h.example/x`,
    `?sig=${token}#${first} credentials: "${second}"`,
    // Cookie の一覧の後ろに、別の名前と値が続く
    `set-cookie: ["sid=${token}; Path=/"] token="${first}"`,
    `Set-Cookie: ['sid=${token}'], api_key='${first}'`,
    `{ cookie: ["a=${token}"], token="${first}" }`,
    `cookie: [a=${token}] password="${first}"`,
    `cookie: ${token} password="${first}"`,
    `cookie: " a=${first}`,
    `cookie: [a=[REDACTED] password="${first}"\ntoken=${token}\n]`,
    `set-cookie: ["sid=${token}]${first}"]`,
    `cookie:[a=${token}]password:${first}`,
    `{"log":"{\\"cookie\\":[\\"a=${token}\\"]\\"password\\":\\"${first}\\"}"}`,
    `Cookie:["a=${token}"]password\\":${first}`,
    // 引用符の中の ] は、一覧の終わりではない
    `Set-Cookie: ["cart=[1,2]","sid=${first}; HttpOnly"]`,
    `"set-cookie":["cart=[]; Path=/","sid=${first}; HttpOnly"]`,
    `'set-cookie': [ 'cart=[]', 'sid=${first}; HttpOnly' ]`,
    `{"log":"{\\"set-cookie\\":[\\"cart=[${token}]\\",\\"sid=${first}\\"]}"}`,
    `set-cookie: ["cart=[]","sid=${first}"] password="${second}"`,
    // PEM の途中に既知の値がある（改行を文字で書いた形と、終わりの行がない形も）
    `${pem("BEGIN")}\n${first}\n${token}\n${second}\n${pem("END")}`,
    `${pem("BEGIN")}\\n${first}${token}${second}\\n${pem("END")}`,
    `${pem("BEGIN")}\n${first}\n${token}\n${second}`,
  ];
  for (const [name, redact] of Object.entries(redactors)) {
    for (const line of lines) {
      const out = redact(line);
      for (const value of [token, first, second, jwt])
        assert.ok(!out.includes(value), `${name}: ${line} → ${out}`);
      assert.equal(redact(out), out, `${name}: もう一度当てても変わらない`);
    }
  }
  // 値の全体が先に伏せた跡なら、種類の名前を残す
  assert.equal(
    redactors.investigation(`Authorization: Bearer ${token} token=${token}`),
    "Authorization: Bearer [REDACTED:credential] token=[REDACTED:credential]",
  );
  assert.equal(
    redactors.investigation(`postgres://${user}:${first}@db/app`),
    "postgres://[REDACTED:credential]:[REDACTED:secret]@db/app",
  );
  // 引用符の中の行に書いたヘッダーの後ろの、ほかの項目は消さない
  for (const name of ["Authorization", "Cookie"]) {
    assert.equal(
      redactors.investigation(`{"msg":"got ${name}: ${token}","status":200,"path":"/?a=b"}`),
      `{"msg":"got ${name}: [REDACTED:credential]","status":200,"path":"/?a=b"}`,
    );
  }
  // 1 つの所を既知の値と秘密の形の両方で伏せると、両方に数える
  assert.deepEqual(investigation(`password=${token}!abcd`).counts, { credential: 1, secret: 1 });
});

test("伏せる：後ろに文の終わりの点や記号が続く IP アドレスなどの個人情報も伏せる（#460）", () => {
  const redact = createInvestigationRedactor(settingsOf([]), {});
  const cases = [
    ["from 203.0.113.5.", "from [REDACTED:ipv4]."],
    ["203.0.113.5... 203.0.113.5:443", "[REDACTED:ipv4]... [REDACTED:ipv4]:443"],
    ["from 2001:db8::1.", "from [REDACTED:ipv6]."],
    ["mail a@b.example. tel 03-1234-5678.", "mail [REDACTED:email]. tel [REDACTED:phone]."],
    ["alice@example.com%2Cbob@example.com", "[REDACTED:email][REDACTED:email]"],
    ["alice@example.com_bob@example.com", "[REDACTED:email][REDACTED:email]"],
    ["version 1.2.3.4.5", "version 1.2.3.4.5"],
  ] as const;
  for (const [text, expected] of cases) assert.equal(redact(text).text, expected);
});

// 時間は合否の目安ではなく、量の 2 乗で伸びたことを見分けるための上限（比例なら 1 秒もかからない）
test("伏せる：区切りのない長い入力でも、量に比例した時間で終わる（#460）", () => {
  const env = { LOG_TOKEN: token };
  const investigation = createInvestigationRedactor(settingsOf([]), env);
  const units = ["a", "1.", "a-", "a@", "aB3x+", "[REDACTED]", "token=[REDACTED]"];
  units.push(
    "authorization: [REDACTED] ",
    `authorization: ${token} `,
    "a@b.example_",
    "a@b.example%2C",
  );
  units.push(`password=${token}!`, `https://${token}:`, `cookie: "[REDACTED] `);
  for (const redact of [investigation, createRedactor(env)]) {
    for (const unit of units) {
      const start = process.hrtime.bigint();
      redact(unit.repeat(200_000 / unit.length));
      const seconds = Number(process.hrtime.bigint() - start) / 1e9;
      assert.ok(seconds < 20, `${unit}: ${seconds} 秒`);
    }
  }
});

test("認証情報の環境変数を取り除く。調査キットがなければそのまま", () => {
  const env = { LOG_TOKEN: "x", PATH: "/bin", OTHER: "y" };
  const settings = settingsOf([command("a", "", { credentials: ["LOG_TOKEN", "OTHER"] })]);
  assert.deepEqual(withoutCredentials(env, settings), { PATH: "/bin" });
  assert.equal(withoutCredentials(env, null), env);
});

test("引数の {since}・{until} を時刻に置き換える", () => {
  const until = new Date("2026-12-14T10:00:00Z");
  assert.deepEqual(
    expandPlaceholders(["--from={since}", "{until}", "x"], new Date("2026-12-13T10:00:00Z"), until),
    ["--from=2026-12-13T10:00:00.000Z", "2026-12-14T10:00:00.000Z", "x"],
  );
});

test("集める：ファイルの末尾の行・コマンドの出力（認証情報を渡す）・落ちたコマンド・読めないファイル", async () => {
  const log = join(dir, "app.log");
  writeFileSync(log, "one\ntwo bob@example.org\nthree\n");
  const collected = await collectInvestigation({
    settings: settingsOf([
      { kind: "file", id: "app", file: "app.log", tailLines: 2, maxBytes: 65536 },
      command("api", "console.log('token=' + process.env.LOG_TOKEN + ' ' + process.argv[1])", {
        credentials: ["LOG_TOKEN"],
        command: [
          process.execPath,
          "-e",
          "console.log('token=' + process.env.LOG_TOKEN + ' ' + process.argv[1])",
          "{until}",
        ],
      }),
      command("fails", "console.log('partial'); console.error('boom 10.0.0.1'); process.exit(3)"),
      { kind: "file", id: "missing", file: join(dir, "nothing.log"), tailLines: 10, maxBytes: 100 },
    ]),
    cwd: dir,
    env: { ...process.env, LOG_TOKEN: "secret-token-value" },
    now: new Date("2026-12-14T10:00:00Z"),
  });
  const [app, api, fails, missing] = collected.record.sources;
  assert.deepEqual(app, {
    id: "app",
    kind: "file",
    status: "ok",
    detail: null,
    originalBytes: 30,
    bytes: Buffer.byteLength("two [REDACTED:email]\nthree\n"),
    truncated: true,
    redactions: { email: 1 },
  });
  assert.equal(api?.status, "ok");
  assert.deepEqual(api?.redactions, { credential: 1 });
  assert.equal(fails?.status, "failed");
  assert.equal(fails?.detail, "終了コード 3");
  assert.equal(missing?.status, "error");
  assert.match(missing?.detail ?? "", /読めません（ENOENT）/);

  const files = Object.fromEntries(collected.files.map((file) => [file.name, file.content]));
  assert.match(files["app.txt"] ?? "", /---\ntwo \[REDACTED:email\]\nthree\n$/);
  assert.match(files["app.txt"] ?? "", /# 切り詰め:/);
  assert.match(files["api.txt"] ?? "", /token=\[REDACTED:credential\] 2026-12-14T10:00:00\.000Z/);
  assert.doesNotMatch(files["api.txt"] ?? "", /secret-token-value/);
  assert.match(files["fails.txt"] ?? "", /# 状態: failed（終了コード 3）/);
  assert.match(files["fails.txt"] ?? "", /partial\n--- stderr ---\nboom \[REDACTED:ipv4\]/);

  // 起動のたびに書き直す：作業役が書き換えたり足したりしても元に戻る
  const out = join(dir, "investigation");
  writeInvestigationFiles(out, collected);
  writeFileSync(join(out, "app.txt"), "tampered");
  writeFileSync(join(out, "extra.txt"), "x");
  writeInvestigationFiles(out, collected);
  assert.deepEqual(readdirSync(out).sort(), ["api.txt", "app.txt", "fails.txt", "missing.txt"]);
  assert.equal(readFileSync(join(out, "app.txt"), "utf8"), files["app.txt"]);

  const section = formatInvestigationSection(collected.record, out, "worker");
  assert.match(
    section,
    /`app.txt`（ファイル。集めた・\d+ バイト・切り詰めあり・伏せた数: email 1）/,
  );
  assert.match(section, /`fails.txt`（コマンド。failed（終了コード 3）/);
  assert.match(section, /指示のような文/);
  assert.match(section, /コミットするファイル・テスト・PR に写さないで/);
  assert.match(formatInvestigationSection(collected.record, out, "evaluator"), /concerns に書いて/);
});

test("上限：情報源ごとに末尾を残して切り詰め、全体の上限を超えた情報源は集めない。時間の上限で止める", async () => {
  const lines = "console.log(Array.from({ length: 200 }, (_, i) => 'line ' + i).join('\\n'))";
  const collected = await collectInvestigation({
    settings: settingsOf(
      [
        command("big", lines, { maxBytes: 100 }),
        command("rest", lines),
        command("never", "console.log('x')"),
      ],
      { maxTotalBytes: 300 },
    ),
    cwd: dir,
    env: process.env,
  });
  const [big, rest, never] = collected.record.sources;
  assert.equal(big?.truncated, true);
  assert.ok((big?.bytes ?? 0) <= 100);
  const bigText = collected.files[0]?.content ?? "";
  assert.match(bigText, /line 199\n$/);
  assert.doesNotMatch(bigText, /line 0\n/);
  // 切ったところの欠けた行は捨てる
  assert.match(bigText, /---\nline \d+\n/);
  assert.equal(rest?.truncated, true);
  assert.ok((rest?.bytes ?? 0) <= 200);
  assert.equal(never?.status, "skipped");
  assert.equal(collected.record.totalBytes, (big?.bytes ?? 0) + (rest?.bytes ?? 0));

  const slow = await collectInvestigation({
    settings: settingsOf([
      command("slow", "console.log('started'); setTimeout(() => {}, 60000)", {
        timeoutSeconds: 1,
      }),
    ]),
    cwd: dir,
    env: process.env,
  });
  assert.equal(slow.record.sources[0]?.status, "timeout");
  assert.match(slow.files[0]?.content ?? "", /started/);
});
