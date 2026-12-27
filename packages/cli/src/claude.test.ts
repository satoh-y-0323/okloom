/**
 * claude の起動部分を、偽の claude（src/testing/fake-claude.ts）で確かめる。
 * 本物の claude は呼ばない。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildArgs, type ClaudeOptions, parseOutput, runClaude } from "./claude.ts";
import { outdatedPluginReason } from "./plugin-interface.ts";
import type { CommandWrapper } from "./sandbox.ts";
import type { FakeCall, FakeRun, FakeScript } from "./testing/fake-claude.ts";

const fakeClaude = fileURLToPath(new URL("./testing/fake-claude.ts", import.meta.url));
// 子プロセスの cwd は実体のパスで返るので、実体のパスにしておく（macOS の /var → /private/var、Windows の短い名前）
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "okloom-claude-")));
after(() => rmSync(root, { recursive: true, force: true }));

let counter = 0;

/** 台本を書いた一時ディレクトリを作り、偽の claude を使う起動オプションを返す */
function setup(script: FakeScript, options: Partial<ClaudeOptions> = {}) {
  counter += 1;
  const dir = join(root, String(counter));
  const work = join(dir, "work");
  const scriptFile = join(dir, "script.json");
  const recordFile = join(dir, "runs", "worker.json");
  mkdirSync(work, { recursive: true });
  writeFileSync(scriptFile, JSON.stringify(script));
  const run: ClaudeOptions = {
    cwd: work,
    prompt: "テスト用のプロンプト",
    timeoutMs: 30_000,
    command: fakeClaude,
    env: { ...process.env, OKLOOM_FAKE_CLAUDE_SCRIPT: scriptFile },
    recordFile,
    ...options,
  };
  const calls = (): FakeCall[] =>
    readFileSync(`${scriptFile}.calls.jsonl`, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as FakeCall);
  return { work, recordFile, run, calls };
}

test("引数を組み立てる。プロンプトは引数に入れない", () => {
  assert.deepEqual(
    buildArgs({
      cwd: ".",
      prompt: "秘密のプロンプト",
      timeoutMs: 1000,
      agent: "okloom:worker",
      allowedTools: ["Read", "Bash(git diff *)"],
      permissionMode: "acceptEdits",
      maxBudgetUsd: 1.5,
      effort: "xhigh",
    }),
    [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-hook-events",
      "--settings",
      '{"disableClaudeAiConnectors":true}',
      "--agent",
      "okloom:worker",
      "--allowedTools",
      "Read,Bash(git diff *)",
      "--permission-mode",
      "acceptEdits",
      "--max-budget-usd",
      "1.5",
      "--effort",
      "xhigh",
    ],
  );
  assert.deepEqual(
    buildArgs({
      cwd: ".",
      prompt: "",
      timeoutMs: 1,
      tools: ["Read", "Bash"],
      addDirs: ["/a", "/b"],
      jsonSchema: { type: "object" },
      settingSources: ["user"],
      strictMcpConfig: true,
      pluginDirs: ["/p"],
    }),
    [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-hook-events",
      "--settings",
      '{"disableClaudeAiConnectors":true}',
      "--tools",
      "Read,Bash",
      "--add-dir",
      "/a",
      "--add-dir",
      "/b",
      "--json-schema",
      '{"type":"object"}',
      "--setting-sources",
      "user",
      "--strict-mcp-config",
      "--plugin-dir",
      "/p",
    ],
  );
  assert.deepEqual(buildArgs({ cwd: ".", prompt: "", timeoutMs: 1 }), [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-hook-events",
    "--settings",
    '{"disableClaudeAiConnectors":true}',
  ]);
});

test("本物の claude 2.1.341 が未ログインで返した JSON を読める", () => {
  const stdout =
    '{"duration_api_ms":0,"stop_reason":"stop_sequence","session_id":"3c595ae0-2e4e-4e39-888b-aca1ea08c6a3","total_cost_usd":0,"usage":{},"modelUsage":{},"permission_denials":[],"terminal_reason":"api_error","is_error":true,"num_turns":1,"subtype":"success","api_error_status":null,"api_error":"no_credential","result":"Not logged in · Please run /login","type":"result","duration_ms":347}';
  assert.deepEqual(parseOutput(stdout)?.output, {
    subtype: "success",
    isError: true,
    result: "Not logged in · Please run /login",
    errors: [],
    sessionId: "3c595ae0-2e4e-4e39-888b-aca1ea08c6a3",
    costUsd: 0,
    numTurns: 1,
    durationMs: 347,
    apiError: "no_credential",
    apiErrorStatus: undefined,
    structuredOutput: undefined,
  });
});

test("--json-schema の応答（structured_output）を読む", () => {
  const stdout =
    '{"type":"result","subtype":"success","is_error":false,"session_id":"s","total_cost_usd":0.01,"result":"{}","structured_output":{"criteria":[]}}';
  assert.deepEqual(parseOutput(stdout)?.output.structuredOutput, { criteria: [] });
});

test("形の違う出力は読まない", () => {
  for (const stdout of ["", "not json", "[]", '{"type":"assistant"}', '{"type":"result"}']) {
    assert.equal(parseOutput(stdout), undefined, stdout);
  }
});

test("成功：作業ディレクトリでファイルを書き換え、結果を型付きで受け取る", async () => {
  const { work, recordFile, run, calls } = setup({
    version: "2.1.341 (Claude Code)",
    runs: [
      {
        expect: {
          agent: "okloom:worker",
          allowedTools: "Read,Edit",
          promptIncludes: ["プロンプト"],
        },
        writeFiles: { "src/hello.txt": "hello\n" },
        result: "hello.txt を作りました",
        costUsd: 0.0123,
        sessionId: "11111111-2222-3333-4444-555555555555",
      },
    ],
  });
  const result = await runClaude({
    ...run,
    agent: "okloom:worker",
    allowedTools: ["Read", "Edit"],
  });

  assert.ok(result.ok, result.ok ? "" : result.reason);
  assert.equal(result.exitCode, 0);
  assert.equal(result.output.result, "hello.txt を作りました");
  assert.equal(result.output.costUsd, 0.0123);
  assert.equal(result.output.sessionId, "11111111-2222-3333-4444-555555555555");
  assert.equal(readFileSync(join(work, "src", "hello.txt"), "utf8"), "hello\n");

  const [call] = calls();
  assert.equal(call?.prompt, "テスト用のプロンプト");
  assert.equal(call?.cwd, work);

  // 実行記録に、起動のオプションと claude の版が残る
  const record = JSON.parse(readFileSync(recordFile, "utf8"));
  assert.deepEqual(record, result.record);
  assert.equal(record.claudeVersion, "2.1.341 (Claude Code)");
  assert.deepEqual(record.args, [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-hook-events",
    "--settings",
    '{"disableClaudeAiConnectors":true}',
    "--agent",
    "okloom:worker",
    "--allowedTools",
    "Read,Edit",
  ]);
  assert.equal(record.outcome, "ok");
  assert.equal(record.prompt, "テスト用のプロンプト");
  assert.match(readFileSync(recordFile, "utf8"), /"session_id": "11111111-2222/);
});

test("サンドボックスの中で起動したら、起動の ID を決めて渡し、会話の記録が残ったかを記録する（#441）", async () => {
  for (const saved of [true, false]) {
    const { run } = setup({ runs: [{ result: "できた" }] });
    const home = join(run.cwd, "claude-home");
    let given: string | undefined;
    const result = await runClaude({
      ...run,
      env: { ...run.env, CLAUDE_CONFIG_DIR: home },
      sandbox: {
        inside: true,
        wrap: async (command, launch) => {
          given = launch?.sessionId;
          if (saved) {
            mkdirSync(join(home, "projects", "p"), { recursive: true });
            writeFileSync(join(home, "projects", "p", `${given}.jsonl`), "{}\n");
          }
          // srt の 1 行は sh の書き方。Windows の cmd.exe でも同じ流れを確かめるので、引用だけを直す
          const shown =
            process.platform === "win32"
              ? command.replaceAll('"', '\\"').replaceAll("'", '"')
              : command;
          return { command: shown, env: {}, finish: () => {} };
        },
      },
    });
    assert.ok(result.ok, result.ok ? "" : result.reason);
    assert.ok(given !== undefined);
    assert.deepEqual(result.record.args.slice(-2), ["--session-id", given]);
    assert.equal(result.record.transcriptSaved, saved);
  }
  // サンドボックスで包まない起動では確かめない
  const { run } = setup({ runs: [{ result: "できた" }] });
  assert.equal((await runClaude(run)).record.transcriptSaved, null);
});

test("台本の runs を起動ごとに順に使う", async () => {
  const { run } = setup({ runs: [{ result: "1 回目" }, { result: "2 回目" }] });
  const first = await runClaude(run);
  const second = await runClaude(run);
  assert.ok(first.ok && second.ok);
  assert.equal(first.output.result, "1 回目");
  assert.equal(second.output.result, "2 回目");
  const third = await runClaude(run);
  assert.equal(third.ok, false);
  assert.match(third.ok ? "" : third.reason, /台本の runs を使い切りました/);
});

test("claude が見つからなければ理由を示して止まる", async () => {
  const { run, recordFile } = setup({ runs: [] });
  const result = await runClaude({ ...run, command: join(root, "no-such-claude") });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.kind, "not_found");
  assert.match(result.reason, /claude を起動できません/);
  assert.match(result.reason, /OKLOOM_CLAUDE/);
  assert.equal(JSON.parse(readFileSync(recordFile, "utf8")).outcome, "not_found");
});

test("ログインしていなければ理由を示して止まる", async () => {
  const { run } = setup({
    runs: [
      { isError: true, apiError: "no_credential", result: "Not logged in · Please run /login" },
    ],
  });
  const result = await runClaude(run);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.kind, "not_logged_in");
  assert.equal(result.exitCode, 1);
  assert.match(result.reason, /ログインしていない/);
  assert.match(result.reason, /\/login/);
});

test("時間の上限を超えたら止めて、理由を示す", async () => {
  const { run } = setup({ runs: [{ delayMs: 60_000, result: "遅すぎる" }] });
  const started = Date.now();
  const result = await runClaude({ ...run, timeoutMs: 1_500 });
  assert.ok(Date.now() - started < 30_000, "止めるまでに時間がかかりすぎている");
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.kind, "timeout");
  assert.match(result.reason, /時間の上限（2 秒）/);
});

test("JSON を返さずに異常終了したら、標準エラーを添えて止まる", async () => {
  const { run } = setup({
    runs: [{ rawStdout: "", stderr: "panic: something broke\n", exitCode: 3 }],
  });
  const result = await runClaude(run);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.kind, "crashed");
  assert.match(result.reason, /終了コード 3/);
  assert.match(result.reason, /panic: something broke/);
  assert.match(result.record.stderrTail, /panic/);
});

test("結果の前に終わったら、最後の行の中身を理由に写さず、行の種類だけを記録に残す（#474）", async () => {
  const assistant = JSON.stringify({
    type: "assistant",
    message: {
      content: [{ type: "tool_use", name: "StructuredOutput", input: { noticed: "目印の中身" } }],
    },
  });
  const system = JSON.stringify({ type: "system", subtype: "api_retry", error: "overloaded" });
  const cases = [
    { line: assistant, type: "assistant", text: null, reason: /結果を返す前に出力が終わりました/ },
    { line: assistant.slice(0, -5), type: null, text: null, reason: /結果を返す前に/ },
    // 記録の末尾の上限（4000 文字）より長く、途中で切れた行
    {
      line: `${assistant.slice(0, -5)} ${"目印の中身 ".repeat(1000)}`,
      type: null,
      text: null,
      reason: /結果を返す前に/,
    },
    { line: system, type: "system", text: system, reason: /結果を返す前に/ },
    {
      line: "Segmentation fault",
      type: null,
      text: "Segmentation fault",
      reason: /Segmentation fault/,
    },
    // 種類の欄に文が入っていても写さない
    {
      line: JSON.stringify({ type: "目印の中身", subtype: "目印の中身" }),
      type: null,
      text: null,
      reason: /最後の行の種類: 不明/,
    },
  ];
  for (const { line, type, text, reason } of cases) {
    const { run } = setup({ runs: [{ rawStdout: `{"type":"system"}\n${line}`, exitCode: 3 }] });
    const result = await runClaude(run);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.kind, "crashed");
    assert.match(result.reason, reason);
    assert.equal(result.record.outputEnd?.type, type);
    assert.equal(result.record.outputEnd?.text, text);
    assert.doesNotMatch(JSON.stringify(result.record), /目印の中身/);
  }
  // 記録を残さない起動では、記録を案内しない
  const { run } = setup({ runs: [{ rawStdout: system, exitCode: 3 }] });
  const { recordFile: _, ...unrecorded } = run;
  const result = await runClaude(unrecorded);
  assert.ok(!result.ok);
  assert.match(result.reason, /最後の行の種類: system\/api_retry）/);
  assert.doesNotMatch(result.reason, /outputEnd/);
});

test("recordOutput を渡した起動が失敗したら、応答がどんな形でも、理由に文を写さず決まった値だけを書く（#474）", async () => {
  const hide = (raw: unknown): unknown => ({
    ...(raw as object),
    result: "除いた",
    errors: "除いた",
  });
  const secret = "目印の中身";
  const results = [
    secret,
    JSON.stringify({ noticed: [{ when: secret }] }),
    JSON.stringify({ verdict: { noticed: [{ when: secret }] } }),
    JSON.stringify([{ when: secret }]),
    JSON.stringify(JSON.stringify({ noticed: [{ when: secret }] })),
    JSON.stringify({ Noticed: [{ when: secret }] }),
  ];
  const runs: FakeRun[] = [
    ...results.flatMap((result): FakeRun[] => [
      { result, exitCode: 1 },
      { result, subtype: "error_during_execution", errors: [result] },
    ]),
    { result: "", structuredOutput: JSON.stringify({ noticed: secret }), exitCode: 1 },
    { subtype: secret, errors: [] },
    // 結果の行がない起動の、JSON ではない最後の行
    { rawStdout: `${secret}\n`, exitCode: 1 },
    { rawStdout: `${secret}\n`, exitCode: 0 },
  ];
  for (const fake of runs) {
    const { run } = setup({ runs: [fake] });
    const result = await runClaude({ ...run, recordOutput: hide });
    const label = JSON.stringify(fake);
    assert.ok(!result.ok, label);
    assert.ok(!result.reason.includes(secret), `${label}: ${result.reason}`);
    assert.match(result.reason, /終了コード|結果の JSON として読み取れません/, label);
  }
  // 応答に決まった値があれば書く。渡さない起動は、いままでどおり文を書く
  const failed = { subtype: "error_during_execution", errors: [secret], apiErrorStatus: 429 };
  const limited = await runClaude({ ...setup({ runs: [failed] }).run, recordOutput: hide });
  assert.ok(!limited.ok);
  assert.equal(limited.kind, "error");
  assert.match(limited.reason, /error_during_execution、終了コード \d+）: 状態コード 429$/);
  const shown = await runClaude(setup({ runs: [failed] }).run);
  assert.ok(!shown.ok && shown.reason.includes(secret));
  // 成功した起動でも、記録には変えた後の中身を残し、呼び出し側には元の応答を返す
  const { run, recordFile } = setup({ runs: [{ result: secret }] });
  const ok = await runClaude({ ...run, recordOutput: hide });
  assert.ok(ok.ok);
  assert.equal(ok.output.result, secret);
  assert.doesNotMatch(readFileSync(recordFile, "utf8"), new RegExp(secret));
});

test("終了コード 0 でも結果の JSON が壊れていれば止まる", async () => {
  const { run } = setup({ runs: [{ rawStdout: "{broken", exitCode: 0 }] });
  const result = await runClaude(run);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.kind, "invalid_output");
});

test("claude が失敗を返したら、種類と理由を示す", async () => {
  const { run } = setup({
    runs: [{ subtype: "error_max_turns", errors: ["Reached maximum number of turns (3)"] }],
  });
  const result = await runClaude(run);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.kind, "error");
  assert.equal(result.output?.subtype, "error_max_turns");
  assert.match(result.reason, /error_max_turns/);
  assert.match(result.reason, /Reached maximum number of turns/);
});

test("環境変数 OKLOOM_CLAUDE で偽の claude に差し替えられる", async () => {
  const { run } = setup({ runs: [{ result: "差し替え" }] });
  const { command: _, ...rest } = run;
  const result = await runClaude({
    ...rest,
    env: { ...run.env, OKLOOM_CLAUDE: fakeClaude },
  });
  assert.ok(result.ok);
  assert.equal(result.output.result, "差し替え");
  assert.equal(result.record.command, fakeClaude);
});

test("どの起動にも claude.ai のコネクタを読み込まない設定と環境変数が渡り、利用者の環境の反対の値より優先する", async () => {
  const shapes: Partial<ClaudeOptions>[] = [
    {},
    { strictMcpConfig: true, settingSources: ["user"] },
    { sealed: { systemPrompt: "決まった文" } },
  ];
  for (const shape of shapes) {
    const { run, calls } = setup({ runs: [{ result: "ok" }] }, shape);
    const result = await runClaude({
      ...run,
      env: { ...run.env, ENABLE_CLAUDEAI_MCP_SERVERS: "true" },
    });
    assert.ok(result.ok, result.ok ? "" : result.reason);
    const [call] = calls() as [FakeCall];
    // JSON の引用符が、起動の途中で崩れずに届く
    assert.equal(
      call.args[call.args.indexOf("--settings") + 1],
      '{"disableClaudeAiConnectors":true}',
    );
    assert.equal(call.connectorsEnv, "false");
  }
});

test("traceFile を指定すると、stream-json の行からトレースを組み立てて書く。秘密は伏せる", async () => {
  const { run, recordFile } = setup({
    runs: [
      {
        trace: [
          { tool: "Bash", input: { command: "npm run check" }, result: "token=supersecretvalue1" },
          { tool: "Write", input: { file_path: "src/gate.ts", content: "x" }, refusedByHook: true },
          { hook: "Stop", output: { decision: "block", reason: "未コミット" } },
        ],
        result: "終わりました",
      },
    ],
  });
  const traceFile = join(recordFile, "..", "worker.trace.jsonl");
  const result = await runClaude({
    ...run,
    env: { ...run.env, DEPLOY_TOKEN: "supersecretvalue1" },
    traceFile,
  });
  assert.ok(result.ok, result.ok ? "" : result.reason);
  assert.equal(result.output.result, "終わりました");
  assert.deepEqual(result.trace?.header, {
    kind: "header",
    version: 1,
    toolCalls: 2,
    omittedCalls: 0,
    unreadableLines: 0,
  });
  const text = readFileSync(traceFile, "utf8");
  assert.ok(!text.includes("supersecretvalue1"), text);
  assert.match(text, /\[REDACTED:DEPLOY_TOKEN\]/);
  assert.match(text, /"refusedBy":"hook"/);
  assert.match(text, /"decision":"block"/);
  // 実行記録の output は最後の結果の行だけ
  assert.equal(JSON.parse(readFileSync(recordFile, "utf8")).output.result, "終わりました");
});

test("traceFile を指定しなければトレースを組み立てない。起動できなければ空のトレースを書く", async () => {
  const { run, recordFile } = setup({ runs: [{ trace: [{ tool: "Bash", input: {} }] }] });
  const plain = await runClaude(run);
  assert.equal(plain.trace, null);
  const traceFile = join(recordFile, "..", "missing.trace.jsonl");
  const missing = await runClaude({ ...run, command: join(root, "no-such-claude"), traceFile });
  assert.equal(missing.ok, false);
  assert.equal(missing.trace?.header.toolCalls, 0);
  assert.match(readFileSync(traceFile, "utf8"), /"kind":"header"/);
});

const launcher = join(root, "launcher.mjs");
/** サンドボックスの代わりに、偽の claude を同じ引数で起動する口 */
const passthrough = (limitsWrites: boolean): CommandWrapper => ({
  inside: true,
  limitsWrites,
  wrap: async () => ({
    // 渡される 1 行は POSIX のシェルの書き方なので、どの OS でも同じ形になるよう、引数をファイルで渡して起動する
    command: `"${process.execPath}" "${launcher}"`,
    env: {},
    finish: () => {},
  }),
});

test("書ける場所を絞るサンドボックスでは、hook の取り決めを知らない前の版のプラグインを、起動の直後に見分けて止める（#439）", async () => {
  const plugin = fileURLToPath(new URL("../../../plugin", import.meta.url));
  const old = join(root, "old-plugin");
  mkdirSync(join(old, ".claude-plugin"), { recursive: true });
  writeFileSync(
    join(old, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: "okloom", version: "0.4.1" }),
  );
  const warnings: string[] = [];
  const launch = async (dir: string, limitsWrites: boolean) => {
    const { run, calls } = setup({ runs: [{ result: "できた" }] }, { pluginDirs: [dir] });
    writeFileSync(
      launcher,
      `import { spawnSync } from "node:child_process";
process.exit(spawnSync(process.execPath, ${JSON.stringify([fakeClaude, ...buildArgs(run)])}, { stdio: "inherit" }).status);
`,
    );
    warnings.length = 0;
    const result = await runClaude({
      ...run,
      sandbox: passthrough(limitsWrites),
      onOutdatedPlugin: (warning) => warnings.push(warning),
    });
    if (result.ok) assert.equal(calls()[0]?.env.OKLOOM_HOOK_RECORDS, "hooks");
    return result;
  };
  const refused = await launch(old, true);
  assert.equal(refused.ok, false);
  assert.ok(!refused.ok);
  assert.equal(refused.kind, "plugin_outdated");
  assert.match(
    refused.reason,
    /claude plugin marketplace update okloom と claude plugin update okloom@okloom/,
  );
  // 見るのは最初の init の行だけ
  const init = (dir: string): string =>
    JSON.stringify({ type: "system", subtype: "init", plugins: [{ name: "okloom", path: dir }] });
  assert.equal(outdatedPluginReason('{"type":"assistant","message":"init"}'), undefined);
  assert.equal(outdatedPluginReason(init(plugin)), null);
  assert.match(outdatedPluginReason(init(old)) ?? "", /plugin update/);
  const { run } = setup({ runs: [{ result: "できた" }] });
  writeFileSync(
    launcher,
    `process.stdin.resume().on("end", () => process.stdout.write(${JSON.stringify(
      `${init(plugin)}\n${init(old)}\n`,
    )}));\n`,
  );
  const later = await runClaude({ ...run, sandbox: passthrough(true) });
  assert.ok(!later.ok);
  assert.notEqual(later.kind, "plugin_outdated");
  // 書ける場所を絞らないなら、前の版の hook も記録を書けるので止めず、上げ方を 1 回だけ知らせる（#460）
  for (const [dir, limits] of [
    [old, false],
    [plugin, true],
  ] as const) {
    const result = await launch(dir, limits);
    assert.ok(result.ok, JSON.stringify(result));
    assert.equal(warnings.length, dir === old ? 1 : 0);
    for (const warning of warnings)
      assert.match(warning, /古い版です。.*claude plugin update okloom@okloom/);
  }
});
