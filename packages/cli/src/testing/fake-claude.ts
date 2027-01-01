#!/usr/bin/env node
/**
 * テスト用の偽の claude。本物の `claude -p --output-format stream-json --verbose` の代わりに、台本どおりに
 * 作業ディレクトリのファイルを書き換え、台本のツールの呼び出し（trace）と決まった結果を 1 行ずつの JSON で返す。
 * `--output-format json` で呼ばれたら、結果の JSON 1 つだけを返す。ランナーのテストと E2E で使う。
 *
 * 使い方：
 *   OKLOOM_CLAUDE=<このファイルのパス>       ランナーが本物の代わりにこれを起動する
 *   OKLOOM_FAKE_CLAUDE_SCRIPT=<台本の JSON>  台本（形は下の FakeScript）
 *
 * 台本の run に `stopHook: true` があれば、本物の claude と同じく `--plugin-dir` のプラグインの Stop hook
 * （hooks.json）を終わる前に動かし、その判定を stream-json の hook_response の行で返す。hook が止めても続けない。
 * `preToolUseHook: true` があれば、trace のツールの呼び出しごとに、matcher に当たるプラグインの PreToolUse hook を
 * 本当に動かし、deny ならその呼び出しを hook に止められたもの（refused_by "hook"、結果は止めた理由）として返す。
 * `leaveProcesses` があれば、作業ディレクトリで終わらないプロセスを起動したまま終わる（作業役がテストで起動した
 * サーバーを残した場面。M5 #185）。`orphan: true` なら途中の親を挟み、その親を先に終わらせて孤児にする。
 *
 * 会話の続き（`--resume`）の起動は runs を使わず、台本の resume（なければ指摘のない応答）を返し、呼び出しは
 * <台本>.resumes.jsonl に残す（#487）。
 *
 * ほかの起動のたびに、台本の runs を先頭から 1 つずつ使う。何回目かは、台本の隣に置く呼び出しの記録
 * （<台本>.calls.jsonl。1 回の起動につき 1 行）の行数で決める。台本の byPrompt のキーのどれかがプロンプトに
 * 含まれる起動は、runs の代わりにそのキーの台本を、同じキーに当たった前の起動の数で使う（同時に動く起動の
 * 順番に左右されずに、Issue ごとの台本を決めるため）。選んだ run に `ifFile` があり、そのファイル（作業ディレクトリ
 * からの相対パス。`{{plugin-dir}}` は `--plugin-dir` のパス）が決まった文字列を含めば、代わりに `use` の run を使う
 * （指示を外した版では作業役の振る舞いが変わる場面。#350）。テストはこの記録を読んで、
 * 渡された引数・作業ディレクトリ・プロンプト・OKLOOM_ で始まる環境変数を確かめられる。
 * 台本の run の `tryCommands` は、失敗しても止めずに、終了コードと標準エラーの末尾を <台本>.tries.jsonl に 1 行ずつ
 * 残す（サンドボックスが外への書き込みと接続を止めたかを確かめる。#348）。
 * `--version` を含むすべての起動は、別に <台本>.launches.jsonl に 1 行ずつ残す（呼び出しの記録が 0 回のときに、
 * 起動されなかったのか、版の確かめで止まったのかを見分けるため。Issue #257）。
 *
 * `auth status` には、環境変数 OKLOOM_FAKE_CLAUDE_AUTH_METHOD の認証の種類（既定は "api_key"。ログインの更新が要らない）を
 * 返す。"claude.ai" なら、enforce のサンドボックスの起動の前のログインの更新（login-refresh.ts）も台本を 1 つ使う。
 *
 * npm の依存を持たず、ビルドもしない（Node が型を取り除いてそのまま動かす）。公開する tarball には入れない。
 */
import { type SpawnSyncReturns, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { leftProcessCode } from "./left-process.ts";

/**
 * stream-json に出すツールの呼び出し 1 回と、その結果。本物の claude 2.1.345 と同じ形の assistant（tool_use）と
 * user（tool_result）の行にする
 */
export type FakeToolUse = {
  readonly tool: string;
  readonly input: Readonly<Record<string, unknown>>;
  /** 結果の本文。既定は "ok" */
  readonly result?: string;
  readonly isError?: boolean;
  /** true なら PreToolUse hook に止められたものとして返す（tool_result_meta の refused_by が "hook"） */
  readonly refusedByHook?: boolean;
  /** サブエージェントの中の呼び出しなら、親の呼び出しの id */
  readonly parent?: string;
  /** 呼び出しの id。既定は toolu_fake_<番号> */
  readonly id?: string;
};

/** stream-json に出す hook の判定（system の hook_response の行） */
export type FakeHookResponse = {
  readonly hook: string;
  /** hook が標準出力に書いた JSON。例：{ decision: "block", reason: "..." } */
  readonly output: unknown;
  /** 本物の claude の outcome。cancelled は、時間切れなどで hook を打ち切った（#410）。省略時は success */
  readonly outcome?: "success" | "cancelled";
};

export type FakeTraceEvent = FakeToolUse | FakeHookResponse;

/**
 * trace の入力の文字列に書くと、最初の `--add-dir` の値に置き換わる（実行ごとに変わる、ランナーが読ませる置き場所を
 * 読む場面。M6 #202）。PreToolUse hook にも置き換えた後の入力を渡す
 */
export const ADD_DIR_PLACEHOLDER = "{{add-dir}}";

export type FakeRun = {
  /** 渡されるはずのもの。違えば終了コード 2 で止まり、テストが失敗に気づける */
  readonly expect?: {
    readonly agent?: string;
    readonly allowedTools?: string;
    readonly promptIncludes?: readonly string[];
  };
  /** 作業ディレクトリからの相対パスと、書き込む中身 */
  readonly writeFiles?: Readonly<Record<string, string>>;
  /** 作業ディレクトリからの相対パス。消す */
  readonly deleteFiles?: readonly string[];
  /** 作業ディレクトリで順に実行するコマンド（shell を通さない）。例：[["git", "add", "-A"]] */
  readonly commands?: readonly (readonly string[])[];
  /**
   * 作業ディレクトリで順に実行するコマンド（shell を通さない）。失敗しても続け、名前・終了コード・標準エラーの末尾を
   * <台本>.tries.jsonl に残す（#348）
   */
  readonly tryCommands?: readonly { readonly name: string; readonly command: readonly string[] }[];
  /** 応答の前に待つ時間（ミリ秒）。時間切れのテストに使う */
  readonly delayMs?: number;
  /** --json-schema を渡されたときの構造化された応答（structured_output）。success のときだけ返す */
  readonly structuredOutput?: unknown;
  /** 最後の応答。既定は "done" */
  readonly result?: string;
  /** 既定は "success" */
  readonly subtype?: string;
  /** 既定は subtype が "success" でなければ true */
  readonly isError?: boolean;
  readonly errors?: readonly string[];
  /** 未ログインなら "no_credential"（本物の claude 2.1.341 が返す値） */
  readonly apiError?: string;
  readonly costUsd?: number;
  readonly sessionId?: string;
  /** 既定は isError なら 1、そうでなければ 0 */
  readonly exitCode?: number;
  /** 指定すると、JSON の代わりにこれをそのまま標準出力に書く（壊れた出力のテスト） */
  readonly rawStdout?: string;
  /** stream-json で、結果の前に出すツールの呼び出しと hook の判定（順に出す） */
  readonly trace?: readonly FakeTraceEvent[];
  /**
   * true なら、作業のあと `--plugin-dir` のプラグインの Stop hook を本当に動かし、判定を trace の後ろに足す。
   * `--plugin-dir` がなければ終了コード 2 で止まる
   */
  readonly stopHook?: boolean;
  /**
   * true なら、trace のツールの呼び出しごとに `--plugin-dir` のプラグインの PreToolUse hook を本当に動かし、
   * deny ならその呼び出しを止められたものとして返す（M5 #179）。`--plugin-dir` がなければ終了コード 2 で止まる
   */
  readonly preToolUseHook?: boolean;
  /**
   * 作業ディレクトリで起動し、止めずに残すプロセス（M5 #185）。どれも `node -e "setInterval(...)"` で、
   * コマンドラインに作業ディレクトリのパスを含まない。PID は `pidFile`（絶対パス）に書く
   */
  readonly leaveProcesses?: readonly FakeLeftProcess[];
  readonly stderr?: string;
  /**
   * 作業ディレクトリからの相対パスのファイルが `includes` の文字列を含めば、この run の代わりに `then` を使う（指示の
   * あるなしで作業役の振る舞いを変える。起動の順番に左右されない。#350）。パスの `{{plugin-dir}}` は `--plugin-dir` の値
   */
  readonly ifFile?: { readonly path: string; readonly includes: string; readonly use: FakeRun };
};

export type FakeLeftProcess = {
  /** 残したプロセスの PID を書くファイル（絶対パス）。テストが止まったかを確かめ、後で必ず止めるのに使う */
  readonly pidFile: string;
  /** true なら、途中の親（node）が起動してから先に終わり、残ったプロセスは孤児になる */
  readonly orphan?: boolean;
};

export type FakeScript = {
  /** `--version` に返す文字列。既定は "0.0.0 (fake claude)" */
  readonly version?: string;
  readonly runs: readonly FakeRun[];
  /**
   * プロンプトに含まれる文字列ごとの台本。キーに当たった起動は runs ではなくこちらを先頭から使う（並べた Issue の
   * テスト用。例：キー「Issue #2 を」で Issue #2 の作業役と評価役の台本を分ける）
   */
  readonly byPrompt?: Readonly<Record<string, readonly FakeRun[]>>;
  /** 会話の続き（`--resume`。合格の後の指摘。#487）の起動に使う run。既定は、指摘のない応答 */
  readonly resume?: FakeRun;
};

export type FakeCall = {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly prompt: string;
  /** 渡された環境変数のうち、OKLOOM_ で始まるもの（OKLOOM_FAKE_ を除く） */
  readonly env: Readonly<Record<string, string>>;
  /**
   * 渡された環境変数のうち、GitHub と git の書き込みの道を確かめるもの（GH_ と GIT_ で始まるものと GITHUB_TOKEN）。
   * セキュリティ事案の修正の封じた環境（security-fix.ts の sealedEnv。M6 #218）を確かめる
   */
  readonly gitEnv: Readonly<Record<string, string>>;
  /** claude.ai のコネクタの環境変数 ENABLE_CLAUDEAI_MCP_SERVERS の値（#425）。なければ null */
  readonly connectorsEnv: string | null;
};

function fail(message: string): never {
  process.stderr.write(`fake-claude: ${message}\n`);
  process.exit(2);
}

function optionValue(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

function loadScript(): { script: FakeScript; path: string } {
  const path = process.env.OKLOOM_FAKE_CLAUDE_SCRIPT;
  if (!path) {
    fail("OKLOOM_FAKE_CLAUDE_SCRIPT に台本のパスを指定してください");
  }
  return { script: JSON.parse(readFileSync(path, "utf8")) as FakeScript, path };
}

function readStdin(): string {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function checkExpect(run: FakeRun, args: readonly string[], prompt: string): void {
  const expect = run.expect;
  if (expect === undefined) {
    return;
  }
  if (expect.agent !== undefined && optionValue(args, "--agent") !== expect.agent) {
    fail(`--agent が ${expect.agent} ではありません: ${optionValue(args, "--agent")}`);
  }
  const tools = optionValue(args, "--allowedTools");
  if (expect.allowedTools !== undefined && tools !== expect.allowedTools) {
    fail(`--allowedTools が ${expect.allowedTools} ではありません: ${tools}`);
  }
  for (const text of expect.promptIncludes ?? []) {
    if (!prompt.includes(text)) {
      fail(`プロンプトに「${text}」が含まれていません`);
    }
  }
}

/** 作業ディレクトリでプロセスを起動したまま残す。途中の親を挟むときは、親が PID を書いてから終わるのを待つ */
function leaveProcesses(items: readonly FakeLeftProcess[], cwd: string): void {
  for (const item of items) {
    if (item.orphan === true) {
      const code = `const c=require("node:child_process").spawn(process.execPath,["-e",${JSON.stringify(leftProcessCode(item.pidFile))}],{detached:true,stdio:"ignore",windowsHide:true});c.unref();require("node:fs").writeFileSync(${JSON.stringify(item.pidFile)},String(c.pid));`;
      const parent = spawnSync(process.execPath, ["-e", code], { cwd, stdio: "ignore" });
      if (parent.status !== 0) fail(`残すプロセスを起動できません（終了コード ${parent.status}）`);
      continue;
    }
    const child = spawn(process.execPath, ["-e", leftProcessCode(item.pidFile)], {
      cwd,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
    writeFileSync(item.pidFile, String(child.pid));
  }
}

/** tryCommands の 1 行 */
export type FakeTry = {
  readonly name: string;
  readonly status: number | null;
  readonly stderr: string;
};

function tryCommands(run: FakeRun, cwd: string, scriptPath: string): void {
  for (const { name, command } of run.tryCommands ?? []) {
    const [file, ...rest] = command;
    if (file === undefined) continue;
    const result = spawnSync(file, rest, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "ignore", "pipe"],
    });
    const line: FakeTry = {
      name,
      status: result.status,
      stderr: `${result.stderr ?? ""}${result.error?.message ?? ""}`.slice(-1_000),
    };
    appendFileSync(`${scriptPath}.tries.jsonl`, `${JSON.stringify(line)}\n`);
  }
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/**
 * コマンドを動かし、エラー出力を返す。パイプで受けると、残ったプロセスが口を持つ間は終わらないので、ファイルに受ける。
 * サンドボックスの中では、並んで動く起動の PID が同じになることがあるので、置き場所は動かすたびに作る
 */
function runCommand(command: string, args: readonly string[], cwd: string) {
  const dir = mkdtempSync(join(tmpdir(), "okloom-fake-claude-"));
  try {
    const log = join(dir, "stderr");
    const fd = openSync(log, "w");
    let result: SpawnSyncReturns<Buffer>;
    try {
      result = spawnSync(command, args, { cwd, stdio: ["ignore", "ignore", fd] });
    } finally {
      closeSync(fd);
    }
    return { result, stderr: readFileSync(log, "utf8") };
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 残ったプロセスがファイルを開いている間は、Windows では消せないことがある
    }
  }
}

function act(run: FakeRun, cwd: string): void {
  for (const [file, content] of Object.entries(run.writeFiles ?? {})) {
    const target = resolve(cwd, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  for (const file of run.deleteFiles ?? []) {
    rmSync(resolve(cwd, file), { force: true, recursive: true });
  }
  for (const [command, ...rest] of run.commands ?? []) {
    if (command === undefined) {
      continue;
    }
    // ランナーが見せるのは、エラー出力の最後の 1 行だけ。落ちたコマンドのエラー出力を、その行に入れる
    const { result, stderr } = runCommand(command, rest, cwd);
    process.stderr.write(stderr);
    if (result.status !== 0) {
      fail(
        `コマンドが失敗しました（${oneLine([command, ...rest].join(" "), 200)}）: ${result.status ?? result.signal ?? result.error?.message}: ${oneLine(stderr, 1_000)}`,
      );
    }
  }
}

type HookGroup = {
  readonly matcher?: string;
  readonly hooks?: readonly { type?: string; command?: string; args?: readonly string[] }[];
};

type HooksJson = {
  readonly hooks?: {
    readonly Stop?: readonly HookGroup[];
    readonly PreToolUse?: readonly HookGroup[];
  };
};

/**
 * hook に渡す環境。本物の Claude Code と同じく、CLAUDE_PLUGIN_ROOT にプラグインの置き場所を、CLAUDE_PROJECT_DIR に
 * 起動したディレクトリを入れる。受け継いだ CLAUDE_PROJECT_DIR（テストを動かした Claude Code のもの）は使わない（#337）
 */
function hookEnv(root: string): NodeJS.ProcessEnv {
  return { ...process.env, CLAUDE_PLUGIN_ROOT: root, CLAUDE_PROJECT_DIR: process.cwd() };
}

/** プラグインの hook の定義。hook を持たないプラグイン（組織パックのスキルだけのものなど）は空 */
function readHooks(root: string): HooksJson {
  const path = join(root, "hooks", "hooks.json");
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as HooksJson) : {};
}

/**
 * ツールの呼び出し 1 つに、`--plugin-dir` のプラグインの PreToolUse hook（matcher に当たるもの）を exec form で
 * 動かす。どれかが deny を返したら、その理由を返す。止めなければ null
 */
function preToolUseDenial(
  args: readonly string[],
  sessionId: string,
  event: FakeToolUse,
  id: string,
): string | null {
  const pluginDirs = args.flatMap((arg, i) => (arg === "--plugin-dir" ? [args[i + 1] ?? ""] : []));
  if (pluginDirs.length === 0) fail("preToolUseHook には --plugin-dir が要ります");
  const variable = ["$", "{CLAUDE_PLUGIN_ROOT}"].join("");
  for (const dir of pluginDirs) {
    const root = resolve(dir);
    const hooks = readHooks(root);
    for (const group of hooks.hooks?.PreToolUse ?? []) {
      if (group.matcher !== undefined && !new RegExp(`^(?:${group.matcher})$`).test(event.tool))
        continue;
      for (const hook of group.hooks ?? []) {
        if (hook.type !== "command" || hook.command === undefined) continue;
        const expand = (value: string) => value.replaceAll(variable, root);
        const result = spawnSync(expand(hook.command), (hook.args ?? []).map(expand), {
          input: JSON.stringify({
            session_id: sessionId,
            transcript_path: join(process.cwd(), "fake-transcript.jsonl"),
            cwd: process.cwd(),
            permission_mode: "acceptEdits",
            hook_event_name: "PreToolUse",
            tool_name: event.tool,
            tool_input: event.input,
            tool_use_id: id,
          }),
          encoding: "utf8",
          env: hookEnv(root),
        });
        if (result.status !== 0) fail(`PreToolUse hook が失敗しました: ${result.stderr}`);
        const stdout = result.stdout.trim();
        if (stdout === "") continue;
        const output = JSON.parse(stdout) as {
          hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
        };
        if (output.hookSpecificOutput?.permissionDecision === "deny") {
          return output.hookSpecificOutput.permissionDecisionReason ?? "denied";
        }
      }
    }
  }
  return null;
}

/**
 * `--plugin-dir` のプラグインの Stop hook を、Claude Code と同じく exec form で動かす（${CLAUDE_PLUGIN_ROOT} を
 * 置き換え、入力の JSON を標準入力に渡す）。hook が標準出力に書いた JSON を、hook の判定として返す
 */
function runStopHooks(args: readonly string[], sessionId: string): FakeHookResponse[] {
  const pluginDirs = args.flatMap((arg, i) => (arg === "--plugin-dir" ? [args[i + 1] ?? ""] : []));
  if (pluginDirs.length === 0) fail("stopHook には --plugin-dir が要ります");
  const responses: FakeHookResponse[] = [];
  const variable = ["$", "{CLAUDE_PLUGIN_ROOT}"].join("");
  for (const dir of pluginDirs) {
    const root = resolve(dir);
    const hooks = readHooks(root);
    for (const hook of (hooks.hooks?.Stop ?? []).flatMap((group) => group.hooks ?? [])) {
      if (hook.type !== "command" || hook.command === undefined) continue;
      const expand = (value: string) => value.replaceAll(variable, root);
      const result = spawnSync(expand(hook.command), (hook.args ?? []).map(expand), {
        input: JSON.stringify({
          session_id: sessionId,
          transcript_path: join(process.cwd(), "fake-transcript.jsonl"),
          cwd: process.cwd(),
          permission_mode: "acceptEdits",
          hook_event_name: "Stop",
          stop_hook_active: false,
          last_assistant_message: "done",
        }),
        encoding: "utf8",
        env: hookEnv(root),
      });
      if (result.status !== 0) fail(`Stop hook が失敗しました: ${result.stderr}`);
      const stdout = result.stdout.trim();
      responses.push({ hook: "Stop", output: stdout === "" ? {} : JSON.parse(stdout) });
    }
  }
  return responses;
}

/** trace の入力の文字列の中の ADD_DIR_PLACEHOLDER を、最初の `--add-dir` の値（区切りは `/`）に置き換える */
function expandTrace(trace: readonly FakeTraceEvent[], args: readonly string[]): FakeTraceEvent[] {
  const index = args.indexOf("--add-dir");
  const dir = index === -1 ? undefined : args[index + 1]?.replaceAll("\\", "/");
  if (dir === undefined) return [...trace];
  const expand = (value: unknown): unknown =>
    typeof value === "string" ? value.replaceAll(ADD_DIR_PLACEHOLDER, dir) : value;
  return trace.map((event) =>
    "hook" in event
      ? event
      : {
          ...event,
          input: Object.fromEntries(
            Object.entries(event.input).map(([key, value]) => [key, expand(value)]),
          ),
        },
  );
}

function loadedPlugin(path: string): { readonly name: string; readonly path: string } {
  const file = join(path, ".claude-plugin", "plugin.json");
  const value = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  return { name: String(value.name ?? basename(path)), path };
}

/** 最初の行。本物の claude（2.1.345 で確かめた）と同じく、読み込んだプラグインの名前と場所を、hook より先に返す */
function initLine(sessionId: string, args: readonly string[]): string {
  return JSON.stringify({
    type: "system",
    subtype: "init",
    cwd: process.cwd(),
    session_id: sessionId,
    tools: [],
    plugins: args.flatMap((arg, i) =>
      arg === "--plugin-dir" ? [loadedPlugin(resolve(args[i + 1] ?? ""))] : [],
    ),
  });
}

function traceLines(
  run: FakeRun,
  sessionId: string,
  hookResponses: readonly FakeHookResponse[],
  args: readonly string[],
): string[] {
  const lines: unknown[] = [];
  for (const [index, event] of [
    ...expandTrace(run.trace ?? [], args),
    ...hookResponses,
  ].entries()) {
    if ("hook" in event) {
      const output = JSON.stringify(event.output);
      lines.push({
        type: "system",
        subtype: "hook_response",
        hook_name: event.hook,
        hook_event: event.hook,
        output,
        stdout: output,
        stderr: "",
        exit_code: 0,
        outcome: event.outcome ?? "success",
        session_id: sessionId,
      });
      continue;
    }
    const id = event.id ?? `toolu_fake_${index + 1}`;
    const parent = event.parent ?? null;
    lines.push({
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id, name: event.tool, input: event.input }],
      },
      parent_tool_use_id: parent,
      session_id: sessionId,
    });
    const denial =
      run.preToolUseHook === true ? preToolUseDenial(args, sessionId, event, id) : null;
    const refused = event.refusedByHook === true || denial !== null;
    lines.push({
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: id,
            content:
              denial ??
              event.result ??
              (refused ? `PreToolUse:${event.tool} hook error: denied` : "ok"),
            is_error: refused || event.isError === true,
          },
        ],
      },
      parent_tool_use_id: parent,
      session_id: sessionId,
      tool_result_meta: refused ? [{ id, refused_by: "hook" }] : [{ id }],
    });
  }
  return lines.map((line) => JSON.stringify(line));
}

function respond(run: FakeRun, stream: boolean, args: readonly string[]): void {
  if (run.stderr !== undefined) {
    process.stderr.write(run.stderr);
  }
  const subtype = run.subtype ?? "success";
  const isError = run.isError ?? subtype !== "success";
  if (run.rawStdout !== undefined) {
    process.stdout.write(run.rawStdout);
  } else {
    const sessionId = run.sessionId ?? randomUUID();
    if (stream) process.stdout.write(`${initLine(sessionId, args)}\n`);
    const hookResponses = run.stopHook === true ? runStopHooks(args, sessionId) : [];
    const common = {
      type: "result",
      subtype,
      is_error: isError,
      session_id: sessionId,
      total_cost_usd: run.costUsd ?? 0,
      num_turns: 1,
      duration_ms: run.delayMs ?? 0,
      api_error_status: null,
      ...(run.apiError === undefined ? {} : { api_error: run.apiError }),
    };
    // 本物と同じく、success では result、それ以外では errors を返す
    const body =
      subtype === "success"
        ? {
            ...common,
            result: run.result ?? "done",
            ...(run.structuredOutput === undefined
              ? {}
              : { structured_output: run.structuredOutput }),
          }
        : { ...common, errors: run.errors ?? [] };
    if (stream) {
      process.stdout.write(
        `${[...traceLines(run, sessionId, hookResponses, args), JSON.stringify(body)].join("\n")}\n`,
      );
    } else {
      process.stdout.write(JSON.stringify(body));
    }
  }
  process.exitCode = run.exitCode ?? (isError ? 1 : 0);
}

/**
 * どの起動も、claude.ai のコネクタを読み込まない設定と環境変数の両方を渡していること（#425）。偽の claude を使う
 * すべての E2E で確かめるため、欠ければ失敗で終わる
 */
function checkConnectorsOff(args: readonly string[]): void {
  const raw = optionValue(args, "--settings");
  let settings: unknown;
  try {
    settings = JSON.parse(raw ?? "null");
  } catch {
    fail(`--settings を JSON として読めません: ${raw}`);
  }
  if (
    args.filter((arg) => arg === "--settings").length !== 1 ||
    (settings as { disableClaudeAiConnectors?: unknown } | null)?.disableClaudeAiConnectors !== true
  ) {
    fail(`--settings で disableClaudeAiConnectors: true を 1 回だけ渡してください: ${raw}`);
  }
  if (process.env.ENABLE_CLAUDEAI_MCP_SERVERS !== "false") {
    fail("環境変数 ENABLE_CLAUDEAI_MCP_SERVERS に false を渡してください");
  }
}

/** 会話の続きへの、指摘のない応答 */
const NO_FINDINGS: FakeRun = {
  structuredOutput: { summary: JSON.stringify({ findings: [], looked: "" }) },
};

function main(): void {
  const args = process.argv.slice(2);
  const { script, path } = loadScript();
  appendFileSync(
    `${path}.launches.jsonl`,
    `${JSON.stringify({ args, cwd: process.cwd(), pid: process.pid, at: new Date().toISOString() })}\n`,
  );
  if (args.includes("--version")) {
    process.stdout.write(`${script.version ?? "0.0.0 (fake claude)"}\n`);
    return;
  }
  if (args[0] === "auth" && args[1] === "status") {
    const authMethod = process.env.OKLOOM_FAKE_CLAUDE_AUTH_METHOD ?? "api_key";
    process.stdout.write(`${JSON.stringify({ loggedIn: authMethod !== "none", authMethod })}\n`);
    return;
  }
  const format = optionValue(args, "--output-format");
  const stream = format === "stream-json";
  if (!args.includes("-p") || !(format === "json" || (stream && args.includes("--verbose")))) {
    fail(
      `-p --output-format json か -p --output-format stream-json --verbose で呼んでください: ${args.join(" ")}`,
    );
  }
  checkConnectorsOff(args);
  const prompt = readStdin();
  const callsFile = `${path}.calls.jsonl`;
  const keys = Object.keys(script.byPrompt ?? {});
  const key = keys.find((k) => prompt.includes(k));
  const keyOf = (text: string): string | undefined => keys.find((k) => text.includes(k));
  // 前の起動のプロンプト。同時に動くほかの起動が書きかけの行は読めないので飛ばす（同じキーの起動は順に動く）
  const previous = (existsSync(callsFile) ? readFileSync(callsFile, "utf8").split("\n") : [])
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [(JSON.parse(line) as FakeCall).prompt];
      } catch {
        return [];
      }
    });
  const index = previous.filter((p) => keyOf(p) === key).length;
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[0].startsWith("OKLOOM_") &&
        !entry[0].startsWith("OKLOOM_FAKE_") &&
        entry[1] !== undefined,
    ),
  );
  const gitEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        (entry[0].startsWith("GH_") ||
          entry[0].startsWith("GIT_") ||
          entry[0] === "GITHUB_TOKEN") &&
        entry[1] !== undefined,
    ),
  );
  const connectorsEnv = process.env.ENABLE_CLAUDEAI_MCP_SERVERS ?? null;
  const call: FakeCall = { args, cwd: process.cwd(), prompt, env, gitEnv, connectorsEnv };
  const resumed = args.includes("--resume");
  appendFileSync(resumed ? `${path}.resumes.jsonl` : callsFile, `${JSON.stringify(call)}\n`);

  const runs = key === undefined ? script.runs : (script.byPrompt?.[key] ?? []);
  const run = resumed ? (script.resume ?? NO_FINDINGS) : runs[index];
  if (run === undefined) {
    fail(
      `台本の ${key === undefined ? "runs" : `byPrompt「${key}」`} を使い切りました（${index + 1} 回目の起動）`,
    );
  }
  const chosen = chooseRun(run, args);
  checkExpect(chosen, args, prompt);
  act(chosen, process.cwd());
  tryCommands(chosen, process.cwd(), path);
  leaveProcesses(chosen.leaveProcesses ?? [], process.cwd());
  setTimeout(() => respond(chosen, stream, args), chosen.delayMs ?? 0);
}

/** run の ifFile の条件に当たれば use を使う（入れ子も順にたどる） */
function chooseRun(run: FakeRun, args: readonly string[]): FakeRun {
  const condition = run.ifFile;
  if (condition === undefined) return run;
  const pluginDir = optionValue(args, "--plugin-dir") ?? "";
  const file = resolve(process.cwd(), condition.path.replaceAll("{{plugin-dir}}", pluginDir));
  const hit = existsSync(file) && readFileSync(file, "utf8").includes(condition.includes);
  return hit ? chooseRun(condition.use, args) : run;
}

// 例外で落ちたときも、ランナーが見せる最後の 1 行に原因を残す（Node.js は、最後に自分の版を出す）
process.on("uncaughtException", (error) => {
  process.stderr.write(
    `${error.stack ?? ""}\nfake-claude: 例外で落ちました: ${oneLine(error.message, 1_000)}\n`,
  );
  process.exit(1);
});
main();
