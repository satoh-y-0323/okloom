import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { InvestigationSettings, InvestigationSource } from "./config.ts";
import {
  collectEvidence,
  EVIDENCE_MANIFEST,
  parseSince,
  verifyCollection,
  verifyEvidence,
  writeEvidence,
} from "./evidence.ts";

const dir = mkdtempSync(join(tmpdir(), "okloom-evidence-"));
/** 写しは読み取り専用なので、Windows でも消せるよう書き込みを戻してから消す */
function makeWritable(path: string): void {
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) makeWritable(child);
    else chmodSync(child, 0o644);
  }
}
after(() => {
  makeWritable(dir);
  rmSync(dir, { recursive: true, force: true });
});

const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

const settingsOf = (
  sources: readonly InvestigationSource[],
  change: Partial<InvestigationSettings> = {},
): InvestigationSettings => ({ sources, redact: [], maxTotalBytes: 262144, ...change });

const LOG = [
  "2026-12-10T01:00:00Z login user=attacker@example.net from 203.0.113.7 tel +81 90-1234-5678",
  "2026-12-10T01:00:05Z GET /admin/export from 2001:db8::7 order ORD-123456",
  "2026-12-10T01:00:06Z Authorization: Bearer abcdefghijklmnopqrstuvwx token=logtoken-value-1234",
  "2026-12-10T01:00:07Z key ghp_abcdefghijklmnopqrstuvwxyz0123456789",
].join("\n");

test("集める：伏せるのは認証情報の値と秘密の形だけで、攻撃の痕跡と設定の redact は伏せない。ファイルは全体を読む", async () => {
  const log = join(dir, "access.log");
  writeFileSync(log, `${LOG}\n`);
  const since = new Date("2026-12-07T00:00:00Z");
  const now = new Date("2026-12-14T00:00:00Z");
  const collected = await collectEvidence({
    settings: settingsOf(
      [
        // 調査キットでは末尾 1 行だけだが、証拠の保全では全体を読む
        { kind: "file", id: "access", file: log, tailLines: 1, maxBytes: 65536 },
        {
          kind: "command",
          id: "audit",
          command: [
            process.execPath,
            "-e",
            "console.log('since=' + process.argv[1] + ' until=' + process.argv[2] + ' cred=' + process.env.AUDIT_TOKEN)",
            "{since}",
            "{until}",
          ],
          credentials: ["AUDIT_TOKEN"],
          sinceHours: 24,
          timeoutSeconds: 30,
          maxBytes: 65536,
        },
      ],
      { redact: [{ name: "order-id", pattern: "ORD-[0-9]{6}" }] },
    ),
    cwd: dir,
    env: { ...process.env, AUDIT_TOKEN: "audit-secret-0001", LOG_TOKEN: "logtoken-value-1234" },
    since,
    now,
  });
  const [access, audit] = collected.files;
  assert.ok(access && audit);
  assert.equal(
    access.content,
    [
      "2026-12-10T01:00:00Z login user=attacker@example.net from 203.0.113.7 tel +81 90-1234-5678",
      "2026-12-10T01:00:05Z GET /admin/export from 2001:db8::7 order ORD-123456",
      "2026-12-10T01:00:06Z Authorization: Bearer [REDACTED:secret] token=[REDACTED:credential]",
      "2026-12-10T01:00:07Z key [REDACTED:secret]",
      "",
    ].join("\n"),
  );
  assert.equal(
    audit.content,
    `since=2026-12-07T00:00:00.000Z until=2026-12-14T00:00:00.000Z cred=[REDACTED:credential]\n`,
  );
  const [first, second] = collected.entries;
  assert.ok(first && second);
  assert.deepEqual(first.redactions, { credential: 1, secret: 2 });
  assert.equal(first.file, log);
  assert.equal(first.command, null);
  assert.equal(first.originalSha256, sha256(readFileSync(log)));
  assert.equal(first.sha256, sha256(access.content));
  assert.equal(first.truncated, false);
  assert.deepEqual(second.command?.slice(3), [
    "2026-12-07T00:00:00.000Z",
    "2026-12-14T00:00:00.000Z",
  ]);
  assert.equal(second.status, "ok");
  assert.equal(collected.since, since.toISOString());
});

test("上限：情報源ごとに新しい方を残し、全体の上限を超えた情報源は集めない。読めないファイルも記録する", async () => {
  const big = join(dir, "big.log");
  writeFileSync(
    big,
    Array.from({ length: 100 }, (_, i) => `line ${String(i).padStart(3, "0")}`).join("\n") + "\n",
  );
  const collected = await collectEvidence({
    settings: settingsOf([
      { kind: "file", id: "big", file: big, tailLines: 1000, maxBytes: 1 },
      { kind: "file", id: "missing", file: join(dir, "nope.log"), tailLines: 1000, maxBytes: 1 },
      { kind: "file", id: "rest", file: big, tailLines: 1000, maxBytes: 1 },
    ]),
    cwd: dir,
    env: {},
    since: new Date("2026-12-07T00:00:00Z"),
    maxBytes: 100,
    maxTotalBytes: 130,
  });
  const [bigEntry, missing, rest] = collected.entries;
  assert.ok(bigEntry && missing && rest);
  assert.equal(bigEntry.truncated, true);
  assert.ok(bigEntry.bytes <= 100);
  assert.match(collected.files[0]?.content ?? "", /line 099\n$/);
  assert.equal(bigEntry.originalSha256, sha256(readFileSync(big)));
  assert.equal(missing.status, "error");
  assert.match(missing.detail ?? "", /読めません/);
  assert.equal(missing.originalSha256, null);
  assert.equal(rest.status, "ok");
  assert.equal(rest.truncated, true);
  // 全体の上限に達した後の情報源は集めない
  const more = await collectEvidence({
    settings: settingsOf([
      { kind: "file", id: "a", file: big, tailLines: 1000, maxBytes: 1 },
      { kind: "file", id: "b", file: big, tailLines: 1000, maxBytes: 1 },
    ]),
    cwd: dir,
    env: {},
    since: new Date("2026-12-07T00:00:00Z"),
    maxBytes: 100,
    maxTotalBytes: 50,
  });
  assert.equal(more.entries[1]?.status, "skipped");
  assert.equal(more.entries[1]?.copy, null);
  assert.equal(more.files.length, 1);
});

test("書く・確かめる：写しと一覧を読み取り専用で書き、変わった・消えた・足したファイルを見分ける", async () => {
  const log = join(dir, "verify.log");
  writeFileSync(log, `${LOG}\n`);
  const collected = await collectEvidence({
    settings: settingsOf([{ kind: "file", id: "access", file: log, tailLines: 1, maxBytes: 1 }]),
    cwd: dir,
    env: {},
    since: new Date("2026-12-07T00:00:00Z"),
  });
  const securityDir = join(dir, "security", "GHSA-2222-3333-4444");
  const collectionDir = join(securityDir, "evidence", "c-1");
  const written = writeEvidence(collectionDir, collected, {
    ghsaId: "GHSA-2222-3333-4444",
    collectionId: "c-1",
    projectDir: dir,
    commit: "0".repeat(40),
  });
  const manifestText = readFileSync(join(collectionDir, EVIDENCE_MANIFEST), "utf8");
  assert.equal(written.manifestSha256, sha256(manifestText));
  assert.equal(
    JSON.parse(manifestText).entries[0].sha256,
    sha256(readFileSync(join(collectionDir, "access.txt"))),
  );
  // 読み取り専用（Windows も書き込みの印が落ちる）
  assert.equal(statSync(join(collectionDir, "access.txt")).mode & 0o222, 0);
  assert.equal(statSync(join(collectionDir, EVIDENCE_MANIFEST)).mode & 0o222, 0);
  // 同じ場所には上書きしない
  assert.throws(() =>
    writeEvidence(collectionDir, collected, {
      ghsaId: "GHSA-2222-3333-4444",
      collectionId: "c-1",
      projectDir: dir,
      commit: "0".repeat(40),
    }),
  );

  assert.deepEqual(verifyEvidence(securityDir), [
    { collectionId: "c-1", manifestSha256: written.manifestSha256, checked: 1, problems: [] },
  ]);

  // 書き換えた写し
  chmodSync(join(collectionDir, "access.txt"), 0o644);
  writeFileSync(join(collectionDir, "access.txt"), "tampered\n");
  writeFileSync(join(collectionDir, "extra.txt"), "x\n");
  const tampered = verifyCollection(collectionDir, "c-1");
  assert.equal(tampered.problems.length, 2);
  assert.match(tampered.problems[0] ?? "", /access\.txt の SHA-256 が一覧と違います/);
  assert.match(tampered.problems[1] ?? "", /一覧にないファイルがあります: extra\.txt/);
  rmSync(join(collectionDir, "access.txt"));
  assert.match(
    verifyCollection(collectionDir, "c-1").problems[0] ?? "",
    /access\.txt がありません/,
  );
  assert.deepEqual(verifyEvidence(join(dir, "security", "GHSA-none")), []);
});

test("--since：既定は 7 日前。読めない値と未来の時刻は断る", () => {
  const now = new Date("2026-12-14T00:00:00Z");
  const fallback = parseSince(undefined, now);
  assert.ok(fallback.ok);
  assert.equal(fallback.since.toISOString(), "2026-12-07T00:00:00.000Z");
  const given = parseSince("2026-12-01T00:00:00Z", now);
  assert.ok(given.ok);
  assert.equal(given.since.toISOString(), "2026-12-01T00:00:00.000Z");
  assert.equal(parseSince("yesterday", now).ok, false);
  assert.equal(parseSince("2026-12-15T00:00:00Z", now).ok, false);
});
