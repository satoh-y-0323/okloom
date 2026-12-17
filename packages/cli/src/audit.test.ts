import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  type AuditEvent,
  type AuditFilter,
  type AuditLine,
  activityEvents,
  appendAuditEvents,
  auditFileOf,
  auditSecurity,
  canonicalJson,
  commitChanges,
  createAuditRedactor,
  displayPath,
  filterAudit,
  GENESIS_HASH,
  hashOf,
  pullRequestSettled,
  summaryOf,
  traceActivity,
  verifyAuditText,
} from "./audit.ts";
import { currentProcessMark } from "./liveness.ts";
import type { Trace } from "./trace.ts";

const dir = mkdtempSync(join(tmpdir(), "okloom-audit-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const event = (key: string, extra: Partial<AuditEvent> = {}): AuditEvent => ({
  key,
  type: "run_started",
  time: "2026-12-14T00:00:00.000Z",
  actor: { kind: "okloom" },
  runId: "r1",
  issue: 1,
  pr: null,
  ghsa: null,
  data: {},
  ...extra,
});

let fileNo = 0;
const newFile = (): string => join(dir, `audit-${++fileNo}`, "audit.jsonl");

test("canonicalJson はキーの順に依らず同じ文字列にする", () => {
  assert.equal(
    canonicalJson({ b: 1, a: [{ d: 2, c: 3 }] }),
    canonicalJson({ a: [{ c: 3, d: 2 }], b: 1 }),
  );
  assert.equal(canonicalJson({ b: 1, a: undefined }), '{"b":1}');
});

test("足した行は前の行のハッシュとつながり、同じ鍵は 2 度書かない", () => {
  const file = newFile();
  const first = appendAuditEvents(file, [event("a"), event("b"), event("a")]);
  assert.deepEqual(
    first.map((l) => [l.seq, l.event.key]),
    [
      [1, "a"],
      [2, "b"],
    ],
  );
  assert.equal(first[0]?.prev, GENESIS_HASH);
  assert.equal(first[1]?.prev, first[0]?.hash);
  assert.equal(first[0]?.hash, hashOf(first[0] as AuditLine));
  const second = appendAuditEvents(file, [event("b"), event("c")]);
  assert.deepEqual(
    second.map((l) => [l.seq, l.event.key, l.prev]),
    [[3, "c", first[1]?.hash]],
  );
  const read = verifyAuditText(readFileSync(file, "utf8"));
  assert.deepEqual(read.problems, []);
  assert.equal(read.lines.length, 3);
  // 改行は LF だけ（Windows でも同じ中身になる）
  assert.ok(!readFileSync(file, "utf8").includes("\r"));
});

test("つなぎの確かめは、書き換え・削除・入れ替え・書きかけの行を見つける", () => {
  const file = newFile();
  appendAuditEvents(file, [event("a"), event("b"), event("c"), event("d")]);
  const text = readFileSync(file, "utf8");
  const rows = text.split("\n").filter((r) => r !== "");
  const join2 = (items: readonly (string | undefined)[]): string => `${items.join("\n")}\n`;

  // 中身の書き換え
  const changed = JSON.parse(rows[1] ?? "") as AuditLine;
  const forged = { ...changed, event: { ...changed.event, issue: 99 } };
  let read = verifyAuditText(join2([rows[0], JSON.stringify(forged), rows[2], rows[3]]));
  assert.deepEqual(
    read.problems.map((p) => p.line),
    [2],
  );
  assert.match(read.problems[0]?.reason ?? "", /ハッシュと合いません/);

  // ハッシュを求め直した書き換えは、次の行のつなぎで見つかる
  const rehashed = { ...forged, hash: hashOf(forged) };
  read = verifyAuditText(join2([rows[0], JSON.stringify(rehashed), rows[2], rows[3]]));
  assert.deepEqual(
    read.problems.map((p) => p.line),
    [3],
  );
  assert.match(read.problems[0]?.reason ?? "", /つながっていません/);

  // 途中の削除
  read = verifyAuditText(join2([rows[0], rows[2], rows[3]]));
  assert.deepEqual(
    read.problems.map((p) => p.line),
    [2, 2],
  );

  // 入れ替え
  read = verifyAuditText(join2([rows[0], rows[2], rows[1], rows[3]]));
  assert.ok(read.problems.length > 0);

  // 書きかけの行（改行で終わらない）
  read = verifyAuditText(text.slice(0, -10));
  assert.ok(read.problems.some((p) => /改行で終わっていません/.test(p.reason)));

  // 末尾の削除は、つなぎだけでは見分けられない（控えたハッシュと比べる。okloom audit verify --expect）
  read = verifyAuditText(join2(rows.slice(0, 3)));
  assert.deepEqual(read.problems, []);
});

test("最後の行が書きかけか壊れていれば、足さずに止まる", () => {
  const file = newFile();
  appendAuditEvents(file, [event("a")]);
  appendFileSync(file, '{"v":1,"seq":2');
  assert.throws(() => appendAuditEvents(file, [event("b")]), /改行で終わっていない/);
  const text = readFileSync(file, "utf8");
  writeFileSync(file, `${text}}\n`);
  assert.throws(() => appendAuditEvents(file, [event("b")]), /最後の行を読めない/);
});

test("伏せる：秘密らしい環境変数の値・秘密の形・個人情報を伏せ、ログイン名・時刻・コミットは残す", () => {
  const redact = createAuditRedactor({ MY_SERVICE_TOKEN: "abcdefgh12345678", PATH: "/usr/bin" });
  const out = redact(
    event("x", {
      actor: { kind: "github", login: "alice", type: "User" },
      data: {
        command: `curl -H "Authorization: Bearer abcdefgh12345678" https://x.example/ && echo ghp_${"b".repeat(36)}`,
        title: "連絡先 someone@example.com・090-1234-5678・10.0.0.12",
        at: "2026-12-14T01:02:03.000Z",
        commit: "0123456789abcdef0123456789abcdef01234567",
        nested: [{ reason: "password=hunter22xx" }],
      },
    }),
  );
  const text = JSON.stringify(out);
  for (const leaked of [
    "abcdefgh12345678",
    `ghp_${"b".repeat(36)}`,
    "someone@example.com",
    "090-1234-5678",
    "10.0.0.12",
    "hunter22xx",
  ]) {
    assert.ok(!text.includes(leaked), `${leaked} が残っています: ${text}`);
  }
  assert.match(text, /\[REDACTED:email\]/);
  assert.match(text, /\[REDACTED:phone\]/);
  assert.match(text, /\[REDACTED:ipv4\]/);
  assert.equal(out.data.at, "2026-12-14T01:02:03.000Z");
  assert.equal(out.data.commit, "0123456789abcdef0123456789abcdef01234567");
  assert.deepEqual(out.actor, { kind: "github", login: "alice", type: "User" });
});

test("トレースから、読んだ・書いたファイルのパス（プロジェクトのディレクトリからの相対）とコマンドを集め、止められた呼び出しは別にする", () => {
  const worktree = join(dir, "wt");
  const tool = (
    seq: number,
    name: string,
    input: Record<string, string>,
    refusedBy: string | null = null,
  ) => ({
    kind: "tool" as const,
    seq,
    id: `t${seq}`,
    tool: name,
    parent: null,
    input,
    result: { isError: false, refusedBy, chars: 0, text: null },
  });
  const trace: Trace = {
    header: { kind: "header", version: 1, toolCalls: 7, omittedCalls: 2, unreadableLines: 0 },
    entries: [
      tool(1, "Read", { file_path: join(worktree, "app", "src", "a.ts") }),
      tool(2, "Read", { file_path: join(worktree, "app", "src", "a.ts") }),
      tool(3, "Edit", { file_path: join(worktree, "app", "src", "b.ts") }),
      tool(4, "Write", { file_path: join(worktree, "app", "check.mjs") }, "hook"),
      tool(5, "Bash", { command: "npm test" }),
      tool(6, "Read", { file_path: "/etc/hosts" }),
      // 相対パスはプロジェクトのディレクトリ（作業役の cwd）から読む
      tool(7, "Read", { file_path: "README.md" }),
      { kind: "hook", afterSeq: 7, event: "Stop", name: "stop", decision: "block", reason: "x" },
    ],
  };
  // 基準はプロジェクトのディレクトリ（hook の記録と同じ）
  const activity = traceActivity(trace, join(worktree, "app"));
  assert.deepEqual(activity.reads, ["src/a.ts", "/etc/hosts", "README.md"]);
  assert.deepEqual(activity.writes, ["src/b.ts"]);
  assert.deepEqual(activity.commands, ["npm test"]);
  assert.deepEqual(activity.refused, [{ tool: "Write", target: "check.mjs", by: "hook" }]);
  assert.equal((activity.omitted as Record<string, number>).calls, 2);
});

test("PR の操作は、マージしたか閉じたままなら読み終わり、開き直したら読み続ける", () => {
  const pr = "https://github.com/o/r/pull/3";
  const owner = { runId: "r1", issue: 1 };
  const at = (min: number) => `2026-12-14T00:0${min}:00Z`;
  const events = activityEvents(pr, owner, [
    {
      id: "1",
      kind: "ClosedEvent",
      at: at(1),
      actor: null,
      label: null,
      state: null,
      commit: null,
    },
  ]);
  assert.equal(events[0]?.type, "pr_closed");
  assert.deepEqual(events[0]?.actor, { kind: "github", login: null, type: "Unknown" });
  assert.equal(pullRequestSettled(events, pr), true);
  const reopened = [
    ...events,
    ...activityEvents(pr, owner, [
      {
        id: "2",
        kind: "ReopenedEvent",
        at: at(2),
        actor: { login: "bob", type: "User", role: "editor" },
        label: null,
        state: null,
        commit: null,
      },
    ]),
  ];
  assert.equal(pullRequestSettled(reopened, pr), false);
  assert.equal(pullRequestSettled([], pr), false);
});

test("期間・Issue・PR（番号か URL）・実行で絞る", () => {
  const line = (seq: number, e: AuditEvent): AuditLine => ({
    v: 1,
    seq,
    prev: GENESIS_HASH,
    event: e,
    hash: "",
  });
  const lines = [
    line(1, event("a", { time: "2026-12-01T00:00:00Z", issue: 1, runId: "r1" })),
    line(
      2,
      event("b", {
        time: "2026-12-10T00:00:00Z",
        issue: 2,
        runId: "r2",
        pr: "https://github.com/o/r/pull/12",
      }),
    ),
    line(
      3,
      event("c", {
        time: "2026-12-20T00:00:00Z",
        issue: 2,
        runId: "r2",
        pr: "https://github.com/o/r/pull/2",
      }),
    ),
  ];
  const none: AuditFilter = { since: null, until: null, issue: null, pr: null, runId: null };
  const keys = (filter: Partial<AuditFilter>) =>
    filterAudit(lines, { ...none, ...filter }).map((l) => l.event.key);
  assert.deepEqual(keys({ since: new Date("2026-12-05T00:00:00Z") }), ["b", "c"]);
  assert.deepEqual(keys({ until: new Date("2026-12-10T00:00:00Z") }), ["a"]);
  assert.deepEqual(keys({ issue: 2 }), ["b", "c"]);
  assert.deepEqual(keys({ pr: "2" }), ["c"]);
  assert.deepEqual(keys({ pr: "https://github.com/o/r/pull/12/" }), ["b"]);
  assert.deepEqual(keys({ runId: "r1" }), ["a"]);
});

test("セキュリティ事案は、中身を出さない印（種類・実行 ID・証拠の一覧の SHA-256 とファイルの数）だけを残す", async () => {
  const repo = join(dir, "security-repo");
  mkdirSync(repo, { recursive: true });
  assert.equal(spawnSync("git", ["init", "--quiet"], { cwd: repo }).status, 0);
  const ghsa = "GHSA-2c3f-4g5h-6j7m";
  const base = join(repo, ".git", "okloom", "security", ghsa);
  const output = { stdout: () => {}, stderr: (t: string) => assert.fail(t) };
  const secretContent = "attacker 203.0.113.7 stole token";

  // 計画を見せるだけ（--run なし）は残さない
  assert.equal(await auditSecurity([ghsa, "--root", repo], output, () => 0), 0);
  assert.equal(existsSync(auditFileOf(repo)), false);

  const manifest = `${JSON.stringify({ entries: [{ name: "a.log" }, { name: "b.log" }] })}\n`;
  const code = await auditSecurity([ghsa, "--preserve", "--run", "--root", repo], output, () => {
    mkdirSync(join(base, "evidence", "c1"), { recursive: true });
    writeFileSync(join(base, "evidence", "c1", "manifest.json"), manifest);
    writeFileSync(join(base, "evidence", "c1", "a.log"), secretContent);
    return 0;
  });
  assert.equal(code, 0);
  await auditSecurity([ghsa, "--run", "--root", repo], output, () => {
    mkdirSync(join(base, "20261214T000000Z-abcdef"), { recursive: true });
    writeFileSync(join(base, "20261214T000000Z-abcdef", "plan.md"), secretContent);
    return 1;
  });

  const text = readFileSync(auditFileOf(repo), "utf8");
  assert.ok(!text.includes("203.0.113.7") && !text.includes("a.log"), text);
  const lines = verifyAuditText(text).lines;
  assert.deepEqual(
    lines.map((l) => [l.event.type, l.event.ghsa, l.event.actor.kind]),
    [
      ["security", ghsa, "local"],
      ["security", ghsa, "local"],
    ],
  );
  assert.deepEqual(lines[0]?.event.data, {
    kind: "preserve",
    exitCode: 0,
    collectionId: "c1",
    manifestSha256: createHash("sha256").update(manifest).digest("hex"),
    files: 2,
  });
  assert.equal(lines[1]?.event.runId, "20261214T000000Z-abcdef");
  assert.deepEqual(lines[1]?.event.data, { kind: "draft", exitCode: 1 });
});

test("基準のディレクトリとパスの書き方が違っても（リンク・macOS の /private/var・Windows の短い名前）、基準からの相対パスにする", () => {
  const real = join(dir, "real-worktree");
  mkdirSync(join(real, "app"), { recursive: true });
  writeFileSync(join(real, "app", "check.mjs"), "");
  // 同じディレクトリを別の書き方で指す（Windows は管理者の権限の要らないジャンクション）
  const link = join(dir, "link-worktree");
  symlinkSync(real, link, process.platform === "win32" ? "junction" : "dir");
  // パスは実体の形、worktree はリンクの形（hook の記録と run.json の worktree が食い違う場面）
  assert.equal(
    displayPath(join(realpathSync.native(real), "app", "check.mjs"), link),
    "app/check.mjs",
  );
  // パスはリンクの形、worktree は実体の形
  assert.equal(displayPath(join(link, "app", "check.mjs"), real), "app/check.mjs");
  // 消えたファイルでも、親のディレクトリの実体の形で比べる
  assert.equal(displayPath(join(link, "app", "gone.txt"), real), "app/gone.txt");
  // 基準をプロジェクトのディレクトリにすれば、hook と同じくそこからの相対パス（基準とパスの書き方が違っても）
  assert.equal(
    displayPath(join(realpathSync.native(real), "app", "check.mjs"), join(link, "app")),
    "check.mjs",
  );
  assert.equal(displayPath(join(link, "app", "check.mjs"), join(real, "app")), "check.mjs");
  // hook がすでに相対で書いたパスは、基準から読んでそのまま
  assert.equal(displayPath("check.mjs", join(link, "app")), "check.mjs");
  // worktree の外はそのまま
  const outside = join(dir, "elsewhere.txt");
  assert.equal(displayPath(outside, link), outside);
});

test("Windows の短い名前（8.3 形式）のパスも、基準のディレクトリからの相対パスにする", {
  skip: process.platform !== "win32",
}, () => {
  const real = join(dir, "a-long-directory-name-for-short-path");
  mkdirSync(join(real, "app"), { recursive: true });
  writeFileSync(join(real, "app", "check.mjs"), "");
  // cmd の for の %~sI で短い名前を読む（引数は cmd の書き方のまま渡す）
  const result = spawnSync("cmd", ["/d", "/s", "/c", `"for %I in ("${real}") do @echo %~sI"`], {
    encoding: "utf8",
    windowsVerbatimArguments: true,
  });
  const short = result.stdout.trim();
  if (short === "" || short.toLowerCase() === real.toLowerCase()) {
    // 短い名前を作らないボリューム（8.3 の名前が無効）では確かめようがない
    return;
  }
  assert.equal(displayPath(join(short, "app", "check.mjs"), real), "app/check.mjs");
  assert.equal(displayPath(join(real, "app", "check.mjs"), short), "app/check.mjs");
  // CI の Windows の hook の記録（短い名前の絶対パス）と、長い名前のプロジェクトのディレクトリ
  assert.equal(displayPath(join(short, "app", "check.mjs"), join(real, "app")), "check.mjs");
  assert.equal(displayPath(join(real, "app", "check.mjs"), join(short, "app")), "check.mjs");
});

test("ロックは経った時間ではなく持ち主の状態で取り上げる：止まった持ち主のロックはすぐ消し、動いている持ち主・書きかけのロックは古くても待つ", () => {
  const audit = join(dir, "lock", "audit.jsonl");
  const lock = join(dir, "lock", "audit.lock");
  mkdirSync(join(dir, "lock"), { recursive: true });
  const old = new Date(Date.now() - 60 * 60 * 1000);

  // 止まったプロセス（終わった子のプロセス）のロックは、新しくても消して書く
  const child = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], {
    encoding: "utf8",
  });
  const stopped = { ...currentProcessMark(), pid: Number(child.stdout) };
  writeFileSync(lock, `${JSON.stringify(stopped)}\n`);
  assert.equal(appendAuditEvents(audit, [event("a")], { lockWaitMs: 5_000 }).length, 1);
  assert.equal(existsSync(lock), false);

  // 動いているプロセス（このテスト）のロックは、1 時間前のものでも取り上げない
  const alive = `${JSON.stringify(currentProcessMark())}\n`;
  writeFileSync(lock, alive);
  utimesSync(lock, old, old);
  assert.throws(
    () => appendAuditEvents(audit, [event("b")], { lockWaitMs: 200 }),
    /待っても取れません（プロセス（PID \d+）が動いています）/,
  );
  assert.equal(readFileSync(lock, "utf8"), alive);

  // 書きかけ（空）のロックも、古くても取り上げない
  writeFileSync(lock, "");
  utimesSync(lock, old, old);
  assert.throws(
    () => appendAuditEvents(audit, [event("b")], { lockWaitMs: 200 }),
    /待っても取れません/,
  );
  assert.equal(existsSync(lock), true);
  rmSync(lock);
  assert.equal(appendAuditEvents(audit, [event("b")]).length, 1);
});

test("試行のコミットで変わったファイルを、git の差分から追加・変更・削除で求め、読めなければ理由を残す", () => {
  const repo = join(dir, "changes");
  mkdirSync(join(repo, "src"), { recursive: true });
  const git = (...args: string[]): string => {
    const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git("init", "--quiet");
  git("config", "user.name", "t");
  git("config", "user.email", "t@example.invalid");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "a.txt"), "a\n");
  writeFileSync(join(repo, "src", "old name.txt"), "b\n");
  git("add", "-A");
  git("commit", "--quiet", "-m", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "a.txt"), "a2\n");
  git("mv", "src/old name.txt", "src/new name.txt");
  writeFileSync(join(repo, "c.txt"), "c\n");
  git("add", "-A");
  git("commit", "--quiet", "-m", "change");
  const head = git("rev-parse", "HEAD");

  // 名前の変更は削除と追加。空白を含むパスもそのまま
  assert.deepEqual(commitChanges(repo, base, head), {
    from: base,
    to: head,
    files: [
      { path: "a.txt", status: "modified" },
      { path: "c.txt", status: "added" },
      { path: "src/new name.txt", status: "added" },
      { path: "src/old name.txt", status: "deleted" },
    ],
    omitted: 0,
  });
  assert.deepEqual(commitChanges(repo, head, head), {
    from: head,
    to: head,
    files: [],
    omitted: 0,
  });
  const missing = "0123456789".repeat(4);
  const unreadable = commitChanges(repo, base, missing);
  assert.match(String(unreadable.unreadable), /を読めません/);
  assert.equal(unreadable.files, undefined);
});

test("試行の要約は変えたファイルの数を出し、この項目より前の行は「記録なし」と出す", () => {
  const attempt = (changes: unknown): AuditEvent =>
    event("a", {
      type: "attempt",
      data: {
        attempt: 1,
        outcome: "passed",
        worker: {
          activity: { reads: [], writes: [], commands: ["cat > a"] },
          ...(changes === undefined ? {} : { changes: changes as AuditEvent["data"] }),
        },
        gate: null,
        evaluator: null,
        hooks: [],
      },
    });
  const files = [
    { path: "a", status: "added" },
    { path: "b", status: "modified" },
    { path: "c", status: "modified" },
  ];
  assert.match(
    summaryOf(attempt({ from: "x", to: "y", files, omitted: 2 })),
    /書く 0・コマンド 1・変えたファイル 5（追加 1・変更 2・削除 0・ほか 2）/,
  );
  assert.match(
    summaryOf(attempt({ from: "x", to: "x", files: [], omitted: 0 })),
    /変えたファイル 0・/,
  );
  assert.match(
    summaryOf(attempt({ from: "x", to: "y", unreadable: "…" })),
    /変えたファイル 読めない/,
  );
  assert.match(summaryOf(attempt(undefined)), /変えたファイル 記録なし/);
});
