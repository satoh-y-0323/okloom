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
