import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createRedactor } from "./redact.ts";
import {
  formatTrace,
  MAX_TRACE_CALLS,
  omitHeredocBodies,
  readTraceFile,
  TraceCollector,
  type TraceToolEntry,
} from "./trace.ts";

const root = mkdtempSync(join(tmpdir(), "okloom-trace-"));
after(() => rmSync(root, { recursive: true, force: true }));

// 本物の claude 2.1.345 の `-p --output-format stream-json --verbose --include-hook-events` が出した行の形
// （パス・ID は置き換え、必要な項目だけ残したもの）
const toolUse = (id: string, name: string, input: unknown, parent: string | null = null): string =>
  JSON.stringify({
    type: "assistant",
    message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] },
    parent_tool_use_id: parent,
    session_id: "s",
  });
const toolResult = (
  id: string,
  content: unknown,
  extra: { isError?: boolean; refusedBy?: string } = {},
): string =>
  JSON.stringify({
    type: "user",
    message: {
      role: "user",
      content: [
        {
          tool_use_id: id,
          type: "tool_result",
          content,
          ...(extra.isError === undefined ? {} : { is_error: extra.isError }),
        },
      ],
    },
    parent_tool_use_id: null,
    session_id: "s",
    tool_result_meta: [
      {
        id,
        ...(extra.refusedBy === undefined ? {} : { refused_by: extra.refusedBy }),
      },
    ],
  });
const hookResponse = (event: string, output: string, exitCode = 0, stderr = ""): string =>
  JSON.stringify({
    type: "system",
    subtype: "hook_response",
    hook_name: event === "Stop" ? "Stop" : `${event}:Write`,
    hook_event: event,
    output,
    stdout: output,
    stderr,
    exit_code: exitCode,
    outcome: "success",
  });

const tools = (collector: TraceCollector): TraceToolEntry[] =>
  collector.finish().entries.filter((e): e is TraceToolEntry => e.kind === "tool");

test("シェルのコマンドはヒアドキュメントの中身を行数だけにし、長ければ先頭と末尾を残す（M4 #137）", () => {
  const body = Array.from(
    { length: 80 },
    (_, i) => `s = s.replace("line ${i}", "${"x".repeat(40)}")`,
  );
  const command = [
    "python - <<'EOF'",
    ...body,
    "EOF",
    "cat <<-END > out.txt",
    "\tsecret file contents",
    "\tEND",
    "uv run ruff check && uv run pytest tests/unit -q",
  ].join("\n");
  const collector = new TraceCollector({});
  collector.addLine(toolUse("t1", "Bash", { command }));
  collector.addLine(toolUse("t2", "Bash", { command: `echo ${"a".repeat(3000)}; npm run check` }));
  const [heredoc, long] = tools(collector);
  assert.equal(
    heredoc?.input.command,
    [
      "python - <<'EOF'",
      "…（ヒアドキュメントの中身 80 行を省いた）",
      "EOF",
      "cat <<-END > out.txt",
      "…（ヒアドキュメントの中身 1 行を省いた）",
      "\tEND",
      "uv run ruff check && uv run pytest tests/unit -q",
    ].join("\n"),
  );
  assert.match(
    String(long?.input.command),
    /^echo a+…（\d+ 文字のうち中ほどの \d+ 文字を省いた）…a+; npm run check$/,
  );
  assert.ok(String(long?.input.command).length < 2100);
});

test("omitHeredocBodies：<<< は除き、閉じていないヒアドキュメントは最後まで中身と見る", () => {
  assert.equal(omitHeredocBodies("cat <<< 'x'\nls"), "cat <<< 'x'\nls");
  assert.equal(
    omitHeredocBodies('cat << "A" > a; cat <<B > b\n1\nA\n2\n3\nB\nls'),
    'cat << "A" > a; cat <<B > b\n…（ヒアドキュメントの中身 1 行を省いた）\nA\n…（ヒアドキュメントの中身 2 行を省いた）\nB\nls',
  );
  assert.equal(
    omitHeredocBodies("python - <<EOF\nprint(1)\nprint(2)"),
    "python - <<EOF\n…（ヒアドキュメントの中身 2 行を省いた）",
  );
});

test("ツールの呼び出しと結果を組にし、ファイルの中身は残さず、シェルの結果は末尾を残す", () => {
  const collector = new TraceCollector({});
  for (const line of [
    JSON.stringify({ type: "system", subtype: "init", cwd: "/w", tools: ["Read"] }),
    toolUse("t1", "Read", { file_path: "/w/a.txt" }),
    toolResult("t1", "1\tsecret contents\n"),
    toolUse("t2", "Bash", { command: "npm run check", description: "check" }),
    toolResult("t2", `${"x".repeat(3000)}tests 10 pass`, { isError: false }),
    toolUse("t3", "Write", { file_path: "/w/b.txt", content: "y".repeat(50) }),
    toolResult("t3", "PreToolUse:Write hook error: protected", {
      isError: true,
      refusedBy: "hook",
    }),
    hookResponse(
      "PreToolUse",
      JSON.stringify({
        hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "protected" },
      }),
    ),
    toolUse("t4", "Edit", { file_path: "/w/c.txt", old_string: "a", new_string: "bb" }),
    hookResponse("Stop", JSON.stringify({ decision: "block", reason: "テストを動かしていません" })),
    hookResponse("Stop", ""),
    JSON.stringify({ type: "result", subtype: "success" }),
    "not json",
  ]) {
    collector.addLine(line);
  }
  const trace = collector.finish();
  assert.deepEqual(trace.header, {
    kind: "header",
    version: 1,
    toolCalls: 4,
    omittedCalls: 0,
    unreadableLines: 1,
  });
  const [read, bash, write, edit] = tools(collector);
  assert.deepEqual(read?.input, { file_path: "/w/a.txt" });
  assert.deepEqual(read?.result, { isError: false, refusedBy: null, chars: 18, text: null });
  assert.equal(bash?.input.command, "npm run check");
  assert.equal(bash?.result?.chars, 3013);
  assert.match(bash?.result?.text ?? "", /tests 10 pass$/);
  assert.ok((bash?.result?.text ?? "").length < 1100);
  assert.deepEqual(write?.input, { file_path: "/w/b.txt", contentChars: 50 });
  assert.equal(write?.result?.refusedBy, "hook");
  assert.equal(write?.result?.text, "PreToolUse:Write hook error: protected");
  assert.deepEqual(edit?.input, { file_path: "/w/c.txt", oldChars: 1, newChars: 2 });
  assert.equal(edit?.result, null);
  const hooks = trace.entries.filter((e) => e.kind === "hook");
  assert.deepEqual(hooks, [
    {
      kind: "hook",
      afterSeq: 3,
      event: "PreToolUse",
      name: "PreToolUse:Write",
      decision: "deny",
      reason: "protected",
    },
    {
      kind: "hook",
      afterSeq: 4,
      event: "Stop",
      name: "Stop",
      decision: "block",
      reason: "テストを動かしていません",
    },
  ]);
});

test("サブエージェントの中の呼び出しは親を残し、知らないツールは短い文字列と数だけを残す", () => {
  const collector = new TraceCollector({});
  collector.addLine(toolUse("p", "Task", { subagent_type: "x", description: "d", prompt: "長い" }));
  collector.addLine(toolUse("c", "Grep", { pattern: "foo", path: "src" }, "p"));
  collector.addLine(toolUse("u", "mcp__x__y", { text: "z".repeat(500), n: 3, nested: { a: 1 } }));
  collector.addLine(toolResult("u", [{ type: "text", text: "ok" }, { type: "image" }]));
  const [task, grep, unknown] = tools(collector);
  assert.deepEqual(task?.input, { subagent_type: "x", description: "d", promptChars: 2 });
  assert.equal(grep?.parent, "p");
  assert.equal(unknown?.input.n, 3);
  assert.equal(unknown?.input.nested, undefined);
  assert.ok(String(unknown?.input.text).length < 260);
  assert.equal(unknown?.result?.text, "ok\n[image]");
});

test("秘密は環境変数の値と形で伏せる", () => {
  const redact = createRedactor({
    GITHUB_TOKEN: "abcdefghij1234567890",
    MY_API_KEY: "zzzzzzzzzz",
    SHORT_TOKEN: "abc",
    PATH: "/usr/bin:/bin",
  });
  const text = [
    "token abcdefghij1234567890 and zzzzzzzzzz",
    "sk-ant-api03-AAAAAAAAAAAAAAAA",
    "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345",
    "github_pat_11ABCDEFGHIJKLMNOPQRSTUV_xyz",
    "AKIAABCDEFGHIJKLMNOP",
    "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk",
    "curl https://user:hunter2@example.com/x",
    "PASSWORD=hunter2hunter2 api_key: 'qwertyuiop'",
    "-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----",
    "abc /usr/bin:/bin",
  ].join("\n");
  const out = redact(text);
  for (const secret of [
    "abcdefghij1234567890",
    "zzzzzzzzzz",
    "sk-ant-api03",
    "ghp_ABC",
    "github_pat_11",
    "AKIAABCD",
    "eyJhbGci",
    "hunter2",
    "qwertyuiop",
    "MIIabc",
  ]) {
    assert.ok(!out.includes(secret), `${secret} が残っています:\n${out}`);
  }
  assert.match(out, /\[REDACTED:GITHUB_TOKEN\]/);
  // 短い値と、名前が秘密らしくない環境変数は伏せない
  assert.match(out, /abc \/usr\/bin:\/bin$/);
  assert.match(out, /PASSWORD=\[REDACTED\]/);
});

test("トレースの入力と結果は秘密を伏せてから残す。WebFetch はクエリを残さない", () => {
  const collector = new TraceCollector({ NPM_TOKEN: "npm_secret_value_123" });
  collector.addLine(toolUse("a", "Bash", { command: "echo npm_secret_value_123" }));
  collector.addLine(toolResult("a", "npm_secret_value_123"));
  collector.addLine(toolUse("b", "WebFetch", { url: "https://x.test/a?token=zzz", prompt: "p" }));
  const text = formatTrace(collector.finish());
  assert.ok(!text.includes("npm_secret_value_123"));
  assert.ok(!text.includes("token=zzz"));
  assert.match(text, /https:\/\/x\.test\/a/);
});

test("呼び出しは上限まで残し、超えた分は数だけ数える", () => {
  const collector = new TraceCollector({});
  for (let i = 0; i < MAX_TRACE_CALLS + 5; i++) {
    collector.addLine(toolUse(`t${i}`, "Bash", { command: "ls" }));
  }
  const { header } = collector.finish();
  assert.equal(header.toolCalls, MAX_TRACE_CALLS);
  assert.equal(header.omittedCalls, 5);
});

test("readTraceFile は formatTrace の書いたものを読み、形が違えば理由を返す", () => {
  const collector = new TraceCollector({});
  collector.addLine(toolUse("a", "Bash", { command: "ls" }));
  collector.addLine(toolResult("a", "x"));
  const trace = collector.finish();
  const file = join(root, "trace.jsonl");
  writeFileSync(file, formatTrace(trace));
  assert.deepEqual(readTraceFile(file), { ok: true, trace });
  writeFileSync(file, '{"kind":"header","version":99}\n');
  assert.equal(readTraceFile(file).ok, false);
  assert.equal(readTraceFile(join(root, "none.jsonl")).ok, false);
});

test("Claude Code が打ち切った hook（outcome が cancelled）を、判定のない cancelled として残す（#410）", () => {
  const collector = new TraceCollector({});
  collector.addLine(
    JSON.stringify({
      type: "system",
      subtype: "hook_response",
      hook_name: "Stop",
      hook_event: "Stop",
      output: "",
      stdout: "",
      stderr: "",
      outcome: "cancelled",
    }),
  );
  const [entry] = collector.finish().entries;
  assert.ok(entry?.kind === "hook");
  assert.equal(entry.decision, "cancelled");
  assert.equal(entry.event, "Stop");
});

test("最後の応答（StructuredOutput）の結果は、失敗しても文を残さず、長さと失敗したかだけを残す（#474）", () => {
  const collector = new TraceCollector({});
  collector.addLine(toolUse("t1", "StructuredOutput", { noticed: ["目印の中身"] }));
  collector.addLine(toolResult("t1", "形が違います: 目印の中身", { isError: true }));
  const trace = collector.finish();
  const [entry] = trace.entries as TraceToolEntry[];
  assert.deepEqual(entry?.result, { isError: true, refusedBy: null, chars: 13, text: null });
  assert.doesNotMatch(formatTrace(trace), /目印の中身/);
});
