#!/usr/bin/env node
/**
 * テスト用の偽の claude。本物の `claude -p --output-format json` の代わりに、台本どおりに
 * 作業ディレクトリのファイルを書き換え、決まった JSON を返す。ランナーのテストと E2E で使う。
 *
 * 使い方：
 *   OKLOOM_CLAUDE=<このファイルのパス>       ランナーが本物の代わりにこれを起動する
 *   OKLOOM_FAKE_CLAUDE_SCRIPT=<台本の JSON>  台本（形は下の FakeScript）
 *
 * 起動のたびに台本の runs を先頭から 1 つずつ使う。何回目かは、台本の隣に置く呼び出しの記録
 * （<台本>.calls.jsonl。1 回の起動につき 1 行）の行数で決める。テストはこの記録を読んで、
 * 渡された引数・作業ディレクトリ・プロンプト・OKLOOM_ で始まる環境変数を確かめられる。
 *
 * npm の依存を持たず、ビルドもしない（Node が型を取り除いてそのまま動かす）。公開する tarball には入れない。
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";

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
  readonly stderr?: string;
};

export type FakeScript = {
  /** `--version` に返す文字列。既定は "0.0.0 (fake claude)" */
  readonly version?: string;
  readonly runs: readonly FakeRun[];
};

export type FakeCall = {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly prompt: string;
  /** 渡された環境変数のうち、OKLOOM_ で始まるもの（OKLOOM_FAKE_ を除く） */
  readonly env: Readonly<Record<string, string>>;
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
    const result = spawnSync(command, rest, { cwd, stdio: ["ignore", "ignore", "inherit"] });
    if (result.status !== 0) {
      fail(`コマンドが失敗しました（${[command, ...rest].join(" ")}）: ${result.status}`);
    }
  }
}

function respond(run: FakeRun): void {
  if (run.stderr !== undefined) {
    process.stderr.write(run.stderr);
  }
  const subtype = run.subtype ?? "success";
  const isError = run.isError ?? subtype !== "success";
  if (run.rawStdout !== undefined) {
    process.stdout.write(run.rawStdout);
  } else {
    const common = {
      type: "result",
      subtype,
      is_error: isError,
      session_id: run.sessionId ?? randomUUID(),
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
    process.stdout.write(JSON.stringify(body));
  }
  process.exitCode = run.exitCode ?? (isError ? 1 : 0);
}

function main(): void {
  const args = process.argv.slice(2);
  const { script, path } = loadScript();
  if (args.includes("--version")) {
    process.stdout.write(`${script.version ?? "0.0.0 (fake claude)"}\n`);
    return;
  }
  if (!args.includes("-p") || optionValue(args, "--output-format") !== "json") {
    fail(`-p --output-format json で呼んでください: ${args.join(" ")}`);
  }
  const prompt = readStdin();
  const callsFile = `${path}.calls.jsonl`;
  const index = existsSync(callsFile)
    ? readFileSync(callsFile, "utf8").split("\n").filter(Boolean).length
    : 0;
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[0].startsWith("OKLOOM_") &&
        !entry[0].startsWith("OKLOOM_FAKE_") &&
        entry[1] !== undefined,
    ),
  );
  const call: FakeCall = { args, cwd: process.cwd(), prompt, env };
  appendFileSync(callsFile, `${JSON.stringify(call)}\n`);

  const run = script.runs[index];
  if (run === undefined) {
    fail(`台本の runs を使い切りました（${index + 1} 回目の起動）`);
  }
  checkExpect(run, args, prompt);
  act(run, process.cwd());
  setTimeout(() => respond(run), run.delayMs ?? 0);
}

main();
