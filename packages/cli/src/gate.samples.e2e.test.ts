/**
 * ビルドした検証ゲート（dist/gate.js）を、本物のサンプルアプリ 2 つ（examples/web-ts・examples/cli-py）に
 * かけて、通る場合と落ちる場合（check の失敗、E2E の失敗、証拠がない、保護されたパスの変更、時間切れ）を
 * 確かめる。
 *
 * 依存のインストールと本物の check・E2E を毎回動かすので時間がかかり、Node だけでなく Playwright の
 * Chromium や uv・Python が要る。そのため環境変数 OKLOOM_GATE_SAMPLES にサンプルの名前（カンマ区切り）が
 * あるときだけ動かす。CI ではサンプルのジョブ（ci.yml）で動かす。
 *
 *   OKLOOM_GATE_SAMPLES=web-ts,cli-py node --test packages/cli/src/gate.samples.e2e.test.ts
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type * as Gate from "./gate.ts";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const built = join(repoRoot, "packages", "cli", "dist", "gate.js");
const selected = (process.env.OKLOOM_GATE_SAMPLES ?? "").split(",").map((name) => name.trim());

// node --test の子だと分かる環境変数を、サンプルのコマンド（node --test を含む）に渡さない
const { NODE_TEST_CONTEXT: _, ...env } = process.env;

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

type Change = (projectAbs: string) => void;

/** プロジェクトのファイルの中の文字列を置き換える。見つからなければテストの誤りなので止める */
function replaceIn(path: string, from: string, to: string): Change {
  return (projectAbs) => {
    const file = join(projectAbs, path);
    const text = readFileSync(file, "utf8");
    assert.ok(text.includes(from), `${path} に ${JSON.stringify(from)} がありません`);
    writeFileSync(file, text.replace(from, to));
  };
}

function appendTo(path: string, text: string): Change {
  return (projectAbs) => {
    const file = join(projectAbs, path);
    writeFileSync(file, readFileSync(file, "utf8") + text);
  };
}

type Sample = {
  readonly name: string;
  /** ベースで、証拠の置き場所をどこにも出力されない場所に変える（証拠がない場合） */
  readonly configFile: string;
  /** 型や lint で落ちる変更 */
  readonly breakCheck: Change;
  /** check は通り、E2E だけで落ちる変更 */
  readonly breakE2e: Change;
  /** E2E を終わらなくする変更 */
  readonly hangE2e: Change;
  /** 保護されたパス（E2E のテスト）の変更 */
  readonly touchProtected: Change;
};

const SAMPLES: readonly Sample[] = [
  {
    name: "web-ts",
    configFile: ".okloom/config.json",
    breakCheck: appendTo("src/tasks.ts", 'export const broken: number = "x";\n'),
    // POST を受け付けないサーバーにする（単体テストは server.ts を使わない）
    breakE2e: replaceIn(
      "src/server.ts",
      "createServer(createApp(createTaskStore())).listen(",
      [
        "const app = createApp(createTaskStore());",
        "",
        "createServer((req, res) => {",
        '  if (req.method === "POST") {',
        "    res.statusCode = 500;",
        "    res.end();",
        "    return;",
        "  }",
        "  app(req, res);",
        "}).listen(",
      ].join("\n"),
    ),
    // Playwright が待つポートと違うポートで待ち受け、E2E を終わらなくする
    hangE2e: replaceIn("src/server.ts", ".listen(port,", ".listen(port + 1,"),
    touchProtected: appendTo("e2e/tasks.spec.ts", "// 期待値を緩める\n"),
  },
  {
    name: "cli-py",
    configFile: ".okloom/config.json",
    breakCheck: appendTo("src/csvsum/aggregate.py", '\n\nBROKEN: int = "x"\n'),
    // 標準エラーに余計な行を出す（ゴールデンテストで落ちる）。単体テストも main を呼ぶことがあるので、
    // コマンドとして起動されたとき（argv が None）だけにする
    breakE2e: replaceIn(
      "src/csvsum/cli.py",
      "    args = build_parser().parse_args(argv)\n",
      '    if argv is None:\n        print("debug", file=sys.stderr)\n    args = build_parser().parse_args(argv)\n',
    ),
    hangE2e: replaceIn(
      "src/csvsum/cli.py",
      "    args = build_parser().parse_args(argv)\n",
      '    if argv is None:\n        __import__("time").sleep(120)\n    args = build_parser().parse_args(argv)\n',
    ),
    touchProtected: appendTo("tests/e2e/test_cli_golden.py", "# 期待値を緩める\n"),
  },
];

const workDir = mkdtempSync(join(tmpdir(), "okloom-gate-samples-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

let count = 0;

/**
 * サンプルの git 管理下のファイルを、新しいリポジトリの同じ場所に写してベースのコミットにする。
 * 作業役の変更（change）があれば、その上にコミットする。
 */
function prepare(
  sample: Sample,
  options: { change?: Change; evidenceOverride?: readonly string[] } = {},
): { repo: string; base: string; projectDir: string } {
  count += 1;
  const repo = join(workDir, `${sample.name}-${count}`);
  const projectDir = `examples/${sample.name}`;
  const projectAbs = join(repo, projectDir);
  mkdirSync(repo, { recursive: true });
  const files = git(["ls-files", "-z", "--", projectDir], repoRoot)
    .split("\0")
    .filter((path) => path !== "");
  for (const path of files) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    copyFileSync(join(repoRoot, path), join(repo, path));
  }
  if (options.evidenceOverride !== undefined) {
    const configPath = join(projectAbs, sample.configFile);
    // 整形を変えないよう（サンプルの lint は設定ファイルも見る）、証拠の置き場所の行だけを置き換える
    const text = readFileSync(configPath, "utf8");
    const replaced = text.replace(
      /"evidence": \[[^\]]*\]/,
      `"evidence": ${JSON.stringify(options.evidenceOverride)}`,
    );
    assert.notEqual(replaced, text, `${configPath} に evidence がありません`);
    writeFileSync(configPath, replaced);
  }
  git(["init", "--quiet", "--initial-branch=main"], repo);
  git(["config", "user.name", "okloom-test"], repo);
  git(["config", "user.email", "okloom-test@example.invalid"], repo);
  git(["config", "commit.gpgsign", "false"], repo);
  git(["config", "core.autocrlf", "false"], repo);
  git(["add", "-A"], repo);
  git(["commit", "--quiet", "-m", "base"], repo);
  const base = git(["rev-parse", "HEAD"], repo).trim();
  if (options.change !== undefined) {
    options.change(projectAbs);
    git(["add", "-A"], repo);
    git(["commit", "--quiet", "-m", "作業役の変更"], repo);
  }
  return { repo, base, projectDir };
}

async function gate(
  prepared: { repo: string; base: string; projectDir: string },
  timeoutMs?: Gate.GateOptions["timeoutMs"],
): Promise<Gate.GateResult> {
  const { runGate }: typeof Gate = await import(pathToFileURL(built).href);
  count += 1;
  return runGate({
    worktreeDir: prepared.repo,
    baseRef: prepared.base,
    projectDir: prepared.projectDir,
    outDir: join(workDir, "runs", `attempt-${count}`),
    env,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
}

function describeFailure(result: Gate.GateResult): string {
  return result.ok
    ? "合格"
    : `${result.failure.stage}/${result.failure.kind}: ${result.failure.reason}\n${result.failure.outputTail ?? ""}`;
}

for (const sample of SAMPLES) {
  const skip = selected.includes(sample.name)
    ? false
    : `OKLOOM_GATE_SAMPLES に ${sample.name} がないので飛ばす`;

  describe(`examples/${sample.name}`, { skip }, () => {
    test("変更が check と E2E を通れば合格し、E2E の証拠が集まる", async () => {
      const result = await gate(prepare(sample, { change: appendTo("README.md", "\n追記\n") }));
      assert.ok(result.ok, describeFailure(result));
      assert.ok(result.evidence.length > 0);
      assert.ok(result.commands.every((run) => run.exitCode === 0));
    });

    test("check で落ちる変更は、E2E を動かさずに不合格", async () => {
      const result = await gate(prepare(sample, { change: sample.breakCheck }));
      assert.equal(result.failure?.stage, "check", describeFailure(result));
      assert.equal(result.failure?.kind, "command_failed");
      assert.equal(
        result.commands.some((run) => run.stage === "e2e"),
        false,
      );
    });

    test("E2E で落ちる変更は、E2E の段で不合格", async () => {
      const result = await gate(prepare(sample, { change: sample.breakE2e }));
      assert.equal(result.failure?.stage, "e2e", describeFailure(result));
      assert.equal(result.failure?.kind, "command_failed");
    });

    test("E2E が通っても、証拠の置き場所に何も出なければ不合格", async () => {
      const result = await gate(prepare(sample, { evidenceOverride: ["no-such-output/"] }));
      assert.equal(result.failure?.stage, "evidence", describeFailure(result));
      assert.equal(result.failure?.kind, "evidence_missing");
    });

    test("保護されたパス（E2E のテスト）を変えたら、コマンドを動かす前に不合格", async () => {
      const result = await gate(prepare(sample, { change: sample.touchProtected }));
      assert.equal(result.failure?.stage, "protected", describeFailure(result));
      assert.equal(result.commands.length, 0);
    });

    test("E2E が時間の上限を超えたら不合格", async () => {
      const result = await gate(prepare(sample, { change: sample.hangE2e }), { e2e: 20_000 });
      assert.equal(result.failure?.stage, "e2e", describeFailure(result));
      assert.equal(result.failure?.kind, "timeout");
    });
  });
}
