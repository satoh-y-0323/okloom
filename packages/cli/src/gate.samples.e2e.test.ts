/**
 * ビルドした検証ゲート（dist/gate.js）を、本物のサンプルアプリ 6 つ（examples/web-ts・examples/cli-py・examples/api-ts・examples/cloud-py・
 * examples/desktop-ts・examples/mobile-flutter）に
 * かけて、通る場合と落ちる場合（check の失敗、E2E の失敗、証拠がない、保護されたパスの変更、時間切れ）を
 * 確かめる。障害の Issue の再現テスト（decisions.md「M6 #200」）は、ベースに障害を仕込み、作業役の修正と再現テストを
 * その上にコミットして確かめる。
 *
 * 依存のインストールと本物の check・E2E を毎回動かすので時間がかかり、Node だけでなく Playwright の
 * Chromium や uv・Python・Electron（画面のない Linux では xvfb-run の中で動かす）が要る。そのため環境変数 OKLOOM_GATE_SAMPLES にサンプルの名前（カンマ区切り）が
 * あるときだけ動かす。CI ではサンプルのジョブ（ci.yml）で動かす。
 *
 *   OKLOOM_GATE_SAMPLES=web-ts,cli-py,api-ts,cloud-py,desktop-ts,mobile-flutter node --test packages/cli/src/gate.samples.e2e.test.ts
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

function writeTo(path: string, text: string): Change {
  return (projectAbs) => {
    mkdirSync(dirname(join(projectAbs, path)), { recursive: true });
    writeFileSync(join(projectAbs, path), text);
  };
}

function both(...changes: Change[]): Change {
  return (projectAbs) => {
    for (const change of changes) change(projectAbs);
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
  /** E2E が API の応答の記録（HAR）を証拠に残すか（M7 #232） */
  readonly httpEvidence?: boolean;
  /** E2E が処理の後のエミュレーターの状態（JSON）を証拠に残すか（M7 #233） */
  readonly stateEvidence?: boolean;
  /** E2E がスクリーンショットと操作の記録（Playwright のトレース）を証拠に残すか（M7 #234） */
  readonly screenEvidence?: boolean;
  /**
   * スマホのアプリか（M7 #235）。E2E は設定の e2e.platforms に OS ごとにあり、ゲートはこの機械で動かせる OS のもの
   * だけを動かして、スクリーンショットと結果を e2e-results/<OS>/ に残す
   */
  readonly mobile?: boolean;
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
  /** 障害の Issue（M6 #200）。ベースに仕込む障害・作業役の修正・再現テスト */
  readonly incident: {
    readonly plantBug: Change;
    readonly fix: Change;
    readonly reproTest: Change;
    /** 再現テストのパス（リポジトリのルートから） */
    readonly testPath: string;
    /** ベースで再現テストが落ちる段 */
    readonly failsAt: "check" | "e2e";
  };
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
    // 残りの件数に、完了したタスクを数えてしまう障害。単体テストと既存の E2E は残りの件数を見ていない
    incident: {
      plantBug: replaceIn(
        "src/views.ts",
        "tasks.filter((t) => !t.done)",
        "tasks.filter((t) => t.done)",
      ),
      fix: replaceIn("src/views.ts", "tasks.filter((t) => t.done)", "tasks.filter((t) => !t.done)"),
      reproTest: writeTo(
        "e2e/summary.spec.ts",
        `import { expect, test } from "@playwright/test";

// 障害の再現：残りの件数が、未完了のタスクの数にならない
test("残りの件数は、未完了のタスクの数になる", async ({ page }) => {
  const title = \`残りを数える \${Date.now()}-\${Math.random().toString(36).slice(2, 8)}\`;
  await page.goto("/");
  await page.getByLabel("新しいタスク").fill(title);
  await page.getByRole("button", { name: "追加" }).click();
  await expect(page.getByTestId("task").filter({ hasText: title })).toBeVisible();

  const total = await page.getByTestId("task").count();
  const done = await page.locator('[data-testid="task"].done').count();
  await expect(page.getByTestId("summary")).toHaveText(\`残り \${total - done} 件 / 全 \${total} 件\`);
});
`,
      ),
      testPath: "examples/web-ts/e2e/summary.spec.ts",
      failsAt: "e2e",
    },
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
    // 負の値（返品）を数値でないとして断る障害。既存の単体テストとゴールデンは負の値を使っていない
    incident: {
      plantBug: replaceIn(
        "src/csvsum/aggregate.py",
        "        if not number.is_finite():",
        "        if not number.is_finite() or number < 0:",
      ),
      fix: replaceIn(
        "src/csvsum/aggregate.py",
        "        if not number.is_finite() or number < 0:",
        "        if not number.is_finite():",
      ),
      reproTest: writeTo(
        "tests/unit/test_negative_value.py",
        `from decimal import Decimal

from csvsum.aggregate import Row, read_rows


def test_read_rows_accepts_negative_value() -> None:
    # 障害の再現：返品の負の値が「有限の数値ではありません」で断られる
    rows = read_rows(["region,amount\\n", "東京,-30\\n"], "region", "amount")
    assert rows == [Row("東京", Decimal("-30"))]
`,
      ),
      testPath: "examples/cli-py/tests/unit/test_negative_value.py",
      failsAt: "check",
    },
  },
  {
    name: "api-ts",
    httpEvidence: true,
    configFile: ".okloom/config.json",
    breakCheck: appendTo("src/notes.ts", 'export const broken: number = "x";\n'),
    // 保存先（DATA_FILE）を読まないサーバーにする。単体テストは server.ts を使わない
    breakE2e: replaceIn(
      "src/server.ts",
      "createNoteStore(process.env.DATA_FILE || undefined)",
      "createNoteStore()",
    ),
    // 起動の印の行を出さず、E2E がサーバーを待ち続けるようにする
    hangE2e: replaceIn("src/server.ts", "console.log(`メモの API: ${address}`);", "void address;"),
    touchProtected: appendTo("e2e/notes.test.ts", "// 期待値を緩める\n"),
    // 長すぎる本文を断らない障害。既存の単体テストと E2E は本文の長さを見ていない
    incident: {
      plantBug: replaceIn(
        "src/notes.ts",
        "if (body.length > MAX_BODY_LENGTH) {",
        "if (body.length > MAX_BODY_LENGTH * 10) {",
      ),
      fix: replaceIn(
        "src/notes.ts",
        "if (body.length > MAX_BODY_LENGTH * 10) {",
        "if (body.length > MAX_BODY_LENGTH) {",
      ),
      reproTest: writeTo(
        "src/body-limit.test.ts",
        `import assert from "node:assert/strict";
import { test } from "node:test";
import { createNoteStore, MAX_BODY_LENGTH } from "./notes.ts";

// 障害の再現：上限を超える本文のメモが作られてしまう
test("上限を超える本文のメモは作らない", () => {
  const store = createNoteStore();
  const result = store.create({ title: "a", body: "x".repeat(MAX_BODY_LENGTH + 1) });
  assert.equal(result.kind, "invalid");
  assert.deepEqual(store.list(), []);
});
`,
      ),
      testPath: "examples/api-ts/src/body-limit.test.ts",
      failsAt: "check",
    },
  },
  {
    // クラウドのジョブとサービス（M7 #233）。E2E は AWS のエミュレーター（moto）の上で動く
    name: "cloud-py",
    stateEvidence: true,
    configFile: ".okloom/config.json",
    breakCheck: appendTo("src/dailysales/aggregate.py", '\n\nBROKEN: int = "x"\n'),
    // 集計のない日のエラーの文を変える。単体テストはエラーのコードだけを見る
    breakE2e: replaceIn("src/dailysales/service.py", 'f"{day} の集計はありません"', '"ありません"'),
    // 手動起動のコマンドとして起動されたとき（argv が None）だけ止まる。単体テストは main を呼ばない
    hangE2e: replaceIn(
      "src/dailysales/invoke.py",
      "    args = parser.parse_args(argv)\n",
      '    if argv is None:\n        __import__("time").sleep(120)\n    args = parser.parse_args(argv)\n',
    ),
    touchProtected: appendTo("tests/e2e/test_job_and_service.py", "# 期待値を緩める\n"),
    // 店舗の名前の前後の空白を落とさない障害（同じ店舗が別に数えられる）。既存のテストは空白を含む名前を使わない
    incident: {
      plantBug: replaceIn(
        "src/dailysales/aggregate.py",
        'store = (row["store"] or "").strip()',
        'store = row["store"] or ""',
      ),
      fix: replaceIn(
        "src/dailysales/aggregate.py",
        'store = row["store"] or ""',
        'store = (row["store"] or "").strip()',
      ),
      reproTest: writeTo(
        "tests/unit/test_store_spaces.py",
        `from decimal import Decimal

from dailysales.aggregate import parse_sales


def test_store_name_is_trimmed() -> None:
    # 障害の再現：前後に空白のある店舗の名前が、別の店舗として数えられる
    assert parse_sales("a.csv", "store,amount\\n 東京 ,1\\n") == [("東京", Decimal(1))]
`,
      ),
      testPath: "examples/cloud-py/tests/unit/test_store_spaces.py",
      failsAt: "check",
    },
  },
  {
    // デスクトップアプリ（M7 #234）。E2E は Playwright で本物の Electron のアプリを起動して画面を操作する
    name: "desktop-ts",
    screenEvidence: true,
    configFile: ".okloom/config.json",
    breakCheck: appendTo("src/notes.ts", 'export const broken: number = "x";\n'),
    // 保存の後の知らせを変える。単体テストは画面を見ない
    breakE2e: replaceIn("src/renderer.ts", 'show("保存しました")', 'show("保存済み")'),
    // ウィンドウを開かないアプリにする。最後のウィンドウが閉じることもないので、終わらない
    hangE2e: replaceIn("src/main.ts", "  createWindow();\n", ""),
    touchProtected: appendTo("e2e/notes.spec.ts", "// 期待値を緩める\n"),
    // 削除した後も、消したメモが編集欄に残る障害。既存の E2E は削除の後の一覧だけを見ている
    incident: {
      plantBug: replaceIn(
        "src/renderer.ts",
        "  await api.remove(currentId);\n  select(null);\n",
        "  await api.remove(currentId);\n",
      ),
      fix: replaceIn(
        "src/renderer.ts",
        "  await api.remove(currentId);\n",
        "  await api.remove(currentId);\n  select(null);\n",
      ),
      reproTest: writeTo(
        "e2e/delete.spec.ts",
        `import { expect, test } from "./app.ts";

// 障害の再現：削除したメモが編集欄に残る
test("削除すると、編集欄が空になる", { tag: "@delete" }, async ({ launch }) => {
  const { window } = await launch();
  await window.getByLabel("タイトル").fill("消すメモ");
  await window.getByRole("button", { name: "保存", exact: true }).click();
  await expect(window.getByRole("status")).toHaveText("保存しました");
  await window.getByRole("button", { name: "削除" }).click();
  await expect(window.getByRole("status")).toHaveText("削除しました");
  await expect(window.getByLabel("タイトル")).toHaveValue("");
});
`,
      ),
      testPath: "examples/desktop-ts/e2e/delete.spec.ts",
      failsAt: "e2e",
    },
  },
  {
    // スマホのアプリ（M7 #235）。E2E はエミュレーター（Android）かシミュレーター（iOS）を起動し、Maestro で画面を操作する
    name: "mobile-flutter",
    mobile: true,
    configFile: ".okloom/config.json",
    breakCheck: appendTo("lib/todo.dart", "final int broken = 'x';\n"),
    // Android の通知の権限を、許可されても拒否されたと返す（単体テストは OS を通らない）
    breakE2e: replaceIn(
      "android/app/src/main/kotlin/dev/okloom/okloom_todo/MainActivity.kt",
      '"requestNotifications" -> requestNotifications(result)',
      '"requestNotifications" -> result.success(false)',
    ),
    // 起動の途中で止まり、画面を出さないアプリにする
    hangE2e: replaceIn(
      "lib/main.dart",
      "  WidgetsFlutterBinding.ensureInitialized();\n",
      "  WidgetsFlutterBinding.ensureInitialized();\n  await Future<void>.delayed(const Duration(days: 1));\n",
    ),
    touchProtected: appendTo("e2e/flows/01_add_and_sync.yaml", "# 期待値を緩める\n"),
    // 81 文字の題名を断らない障害。既存のテストは 80 文字の境目を見ていない前提で、再現テストを足す
    incident: {
      plantBug: replaceIn(
        "lib/todo.dart",
        "trimmed.runes.length > 80",
        "trimmed.runes.length > 800",
      ),
      fix: replaceIn("lib/todo.dart", "trimmed.runes.length > 800", "trimmed.runes.length > 80"),
      reproTest: writeTo(
        "test/title_limit_test.dart",
        `import 'package:flutter_test/flutter_test.dart';
import 'package:okloom_todo/todo.dart';

// 障害の再現：81 文字の題名を断らない
void main() {
  test('81 文字の題名は断る', () {
    expect(validateTitle('a' * 81), '題名は 80 文字までです');
  });
}
`,
      ),
      testPath: "examples/mobile-flutter/test/title_limit_test.dart",
      failsAt: "check",
    },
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
  options: { change?: Change; evidenceOverride?: readonly string[]; baseChange?: Change } = {},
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
  options.baseChange?.(projectAbs);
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
  incident = false,
): Promise<Gate.GateResult> {
  const { runGate }: typeof Gate = await import(pathToFileURL(built).href);
  count += 1;
  return runGate({
    sandbox: null,
    worktreeDir: prepared.repo,
    baseRef: prepared.base,
    projectDir: prepared.projectDir,
    outDir: join(workDir, "runs", `attempt-${count}`),
    env,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    // 障害の Issue：評価役が enforce の okloom run と同じく、E2E のテストの変更は評価役の判定に回す
    ...(incident ? { reproduction: true, e2eTestChanges: "allow" as const } : {}),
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
      if (sample.httpEvidence === true) {
        // API の E2E の応答の記録を、リクエストの数と状態コードの内訳つきで見分ける
        const http = result.evidence.filter((file) => file.kind === "http");
        assert.deepEqual(
          http.map((file) => file.path),
          ["e2e-results/notes.har"],
        );
        assert.ok((http[0]?.http?.requests ?? 0) > 0);
        assert.ok(Object.keys(http[0]?.http?.statuses ?? {}).length > 1);
      }
      if (sample.screenEvidence === true) {
        // 操作の区切りごとのスクリーンショットは画像（PR に添えられる）、操作の記録はトレース
        const shots = result.evidence.filter((file) => file.kind === "image");
        assert.ok(
          shots.length > 0 && shots.every((f) => f.path.startsWith("e2e-results/screenshots/")),
          result.evidence.map((file) => file.path).join(", "),
        );
        assert.ok(
          result.evidence.some(
            (file) => file.path.startsWith("e2e-results/traces/") && file.path.endsWith(".zip"),
          ),
          result.evidence.map((file) => file.path).join(", "),
        );
      }
      if (sample.mobile === true) {
        // 動かせた OS ごとに、フローが撮ったスクリーンショット（画像）と結果（JUnit XML）を残す。
        // iOS は macOS でしか動かないので、ほかの OS では未確認として理由と一緒に残す
        const verified = result.mobilePlatforms?.verified ?? [];
        assert.ok(verified.length > 0, JSON.stringify(result.mobilePlatforms));
        for (const os of verified) {
          const paths = result.evidence.map((file) => file.path);
          assert.ok(paths.includes(`e2e-results/${os}/junit.xml`), paths.join(", "));
          assert.ok(
            result.evidence.some(
              (file) => file.kind === "image" && file.path.startsWith(`e2e-results/${os}/maestro/`),
            ),
            paths.join(", "),
          );
        }
        if (process.platform !== "darwin") {
          assert.deepEqual(
            result.mobilePlatforms?.unverified.map((p) => p.platform),
            ["ios"],
          );
        }
      }
      if (sample.stateEvidence === true) {
        // 処理の後のエミュレーターの状態を、テストごとの JSON で残す
        const states = result.evidence.filter((file) => file.path.startsWith("e2e-results/state/"));
        assert.ok(states.length > 0, result.evidence.map((file) => file.path).join(", "));
        assert.ok(states.every((file) => file.path.endsWith(".json")));
      }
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

    const { incident } = sample;
    test("障害：再現テストがベース（障害あり）で落ち、修正の後に通れば合格し、出力を残す", async () => {
      const result = await gate(
        prepare(sample, {
          baseChange: incident.plantBug,
          change: both(incident.fix, incident.reproTest),
        }),
        undefined,
        true,
      );
      assert.ok(result.ok, describeFailure(result));
      const r = result.reproduction;
      assert.equal(r?.confirmed, true);
      assert.deepEqual(r?.tests, [{ path: incident.testPath, status: "added" }]);
      assert.equal(r?.baseFailure?.stage, incident.failsAt);
      assert.equal(r?.afterFix?.exitCode, 0);
    });

    test("障害：修正だけで再現テストがなければ不合格", async () => {
      const result = await gate(
        prepare(sample, { baseChange: incident.plantBug, change: incident.fix }),
        undefined,
        true,
      );
      assert.equal(result.failure?.stage, "reproduce", describeFailure(result));
      assert.equal(result.failure?.kind, "reproduction_missing");
    });

    test("障害：直さずに再現テストだけを足すと、修正の後も落ちるので不合格", async () => {
      const result = await gate(
        prepare(sample, { baseChange: incident.plantBug, change: incident.reproTest }),
        undefined,
        true,
      );
      assert.equal(result.failure?.stage, incident.failsAt, describeFailure(result));
      assert.equal(result.reproduction, null);
    });
  });
}
