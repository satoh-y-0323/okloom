import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { WORKER_DEADLINE_ENV } from "./config.ts";
import {
  DEADLINE_MARGIN_MS,
  FALLBACK_HOOK_TIMEOUT_SECONDS,
  hookTimeoutSeconds,
  runStopHook,
  type StopHookEvent,
  stateDirOf,
} from "./stop-hook.ts";

const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=okloom-test", "-c", "user.email=test@example.com", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

/** check が「ok.txt があれば通る」設定を、projectDir に置いたリポジトリを作る。ベースのコミット ID を返す。 */
function makeRepo(
  projectDir = ".",
  extra: Record<string, unknown> = {},
): { repo: string; base: string } {
  const repo = mkdtempSync(join(tmpdir(), "okloom-stop-"));
  tempDirs.push(repo);
  git(repo, "init", "-q", "-b", "main");
  mkdirSync(join(repo, projectDir, ".okloom"), { recursive: true });
  writeFileSync(
    join(repo, projectDir, ".okloom", "config.json"),
    JSON.stringify({
      version: 1,
      check: { commands: [`node -e "require('fs').accessSync('ok.txt')"`] },
      e2e: { commands: ["echo e2e"], evidence: ["out/"] },
      issueLabels: ["okloom"],
      ...extra,
    }),
  );
  writeFileSync(join(repo, projectDir, "ok.txt"), "ok\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  return { repo, base: git(repo, "rev-parse", "HEAD") };
}

function envOf(base: string, extra: Record<string, string> = {}) {
  return {
    OKLOOM_RUN_ID: "run-1",
    OKLOOM_BASE_COMMIT: base,
    OKLOOM_HOOK_RECORDS: "hooks",
    ...extra,
  };
}

function input(cwd: string, sessionId = "session-1") {
  return {
    session_id: sessionId,
    transcript_path: join(cwd, "transcript.jsonl"),
    cwd,
    permission_mode: "default",
    hook_event_name: "Stop",
    stop_hook_active: false,
    last_assistant_message: "終わりました",
  };
}

function events(repo: string, runId = "run-1"): StopHookEvent[] {
  const file = join(stateDirOf(repo, runId), "stop-hook.jsonl");
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as StopHookEvent);
}

test("OKLOOM_RUN_ID がなければ何もしない（ふだんの Claude Code）", async () => {
  const { repo } = makeRepo();
  writeFileSync(join(repo, "dirty.txt"), "x");
  assert.deepEqual(await runStopHook(input(repo), { env: {} }), {});
  assert.deepEqual(await runStopHook(undefined, { env: { OKLOOM_RUN_ID: "" } }), {});
});

test("チェックが通り、未コミットの変更もなければ通す", async () => {
  const { repo, base } = makeRepo();
  assert.deepEqual(await runStopHook(input(repo), { env: envOf(base) }), {});
  assert.deepEqual(
    events(repo).map((e) => [e.decision, e.blocks]),
    [["pass", 0]],
  );
});

test("未コミットの変更があれば止め、ファイルを示す", async () => {
  const { repo, base } = makeRepo();
  writeFileSync(join(repo, "new.txt"), "x");
  const output = await runStopHook(input(repo), { env: envOf(base) });
  assert.ok("decision" in output);
  assert.equal(output.decision, "block");
  assert.match(output.reason, /コミットしていない変更/);
  assert.match(output.reason, /\?\? new\.txt/);
  assert.match(output.reason, /1 回目/);
});

test("中身のある $Id: … $ のあるファイルを、ident の属性のある所にコミットしても止めない（#446）", async () => {
  const { repo, base } = makeRepo();
  writeFileSync(join(repo, ".gitattributes"), "*.c ident\n");
  writeFileSync(join(repo, "id.c"), "// $Id: id.c,v 1.2 2001/02/03 someone Exp $\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "ident");
  assert.deepEqual(await runStopHook(input(repo), { env: envOf(base) }), {});
});

test("コミットと違う中身のファイルがあれば、index の印で git status に出なくても止める（#438）", async () => {
  const { repo, base } = makeRepo();
  git(repo, "update-index", "--assume-unchanged", "ok.txt");
  writeFileSync(join(repo, "ok.txt"), "変えた\n");
  assert.equal(git(repo, "status", "--porcelain"), "");
  const output = await runStopHook(input(repo), { env: envOf(base) });
  assert.ok("decision" in output);
  assert.match(output.reason, / M ok\.txt/);
});

test("証拠の置き場所の中の管理外のファイルは、.gitignore になくても未コミットに数えない（M3 #105）", async () => {
  const { repo, base } = makeRepo("app");
  mkdirSync(join(repo, "app", "out", "shots"), { recursive: true });
  writeFileSync(join(repo, "app", "out", "junit.xml"), "<testsuite/>");
  writeFileSync(join(repo, "app", "out", "shots", "home.png"), "png");
  const env = envOf(base, { OKLOOM_PROJECT_DIR: "app" });
  assert.deepEqual(await runStopHook(input(repo), { env }), {});

  // 置き場所の外（ルートの out/ や、名前の似たファイル）は止める
  mkdirSync(join(repo, "out"), { recursive: true });
  writeFileSync(join(repo, "out", "x.txt"), "x");
  writeFileSync(join(repo, "app", "out.txt"), "x");
  const output = await runStopHook(input(repo), { env });
  assert.ok("decision" in output);
  assert.match(output.reason, /\?\? app\/out\.txt/);
  assert.match(output.reason, /\?\? out\/x\.txt/);
  assert.doesNotMatch(output.reason, /junit\.xml|home\.png/);
});

test("名前を変えたファイルは「元 -> 先」で示す", async () => {
  const { repo, base } = makeRepo();
  git(repo, "mv", "ok.txt", "renamed.txt");
  writeFileSync(join(repo, "ok.txt"), "ok\n");
  const output = await runStopHook(input(repo), { env: envOf(base) });
  assert.ok("decision" in output);
  assert.match(output.reason, /R {2}ok\.txt -> renamed\.txt/);
});

test("チェックが通らなければ止め、コマンドと出力を示す", async () => {
  const { repo, base } = makeRepo();
  git(repo, "rm", "-q", "ok.txt");
  git(repo, "commit", "-q", "-m", "break");
  const output = await runStopHook(input(repo), { env: envOf(base) });
  assert.ok("decision" in output);
  assert.match(output.reason, /チェックが通っていません: `node -e/);
  assert.match(output.reason, /ENOENT/);
  assert.doesNotMatch(output.reason, /コミットしていない変更/);
});

test("check には、人が別名で置いた LLM の鍵だけを元の名前で渡し、値を伏せる（#460）", async () => {
  const names = ["ANTHROPIC_API_KEY", "GEMINI_API_KEY", "OPENAI_API_KEY"];
  const { repo, base } = makeRepo(".", {
    check: {
      commands: [
        `node -e "for (const n of ${JSON.stringify(names).replaceAll('"', "'")}) console.log(n + '=' + process.env[n]); process.exit(1)"`,
      ],
    },
  });
  writeFileSync(join(repo, "ok.txt"), "変えた\n");
  git(repo, "commit", "-q", "-am", "change");
  // 作業役の claude に渡る形：claude の認証の鍵、別名のままの鍵、元の名前に写した鍵
  const given: Record<string, string> = {
    ANTHROPIC_API_KEY: "own-anthropic-0123",
    GEMINI_API_KEY: "own-gemini-0123",
    OPENAI_API_KEY: "test-openai-0123",
    OKLOOM_TEST_ANTHROPIC_API_KEY: "test-anthropic-0123",
    OKLOOM_PASSED_TEST_KEYS: "OKLOOM_TEST_ANTHROPIC_API_KEY,OPENAI_API_KEY",
  };
  const before = Object.keys(given).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, given);
  try {
    const output = await runStopHook(input(repo), { env: envOf(base) });
    assert.ok("decision" in output);
    assert.match(output.reason, /ANTHROPIC_API_KEY=\[REDACTED:ANTHROPIC_API_KEY\]/);
    assert.match(output.reason, /GEMINI_API_KEY=undefined/);
    assert.match(output.reason, /OPENAI_API_KEY=\[REDACTED:OPENAI_API_KEY\]/);
  } finally {
    for (const [name, value] of before)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  }
});

test("何もコミットしておらず未コミットの変更もなければ、check が落ちる（依存がない）worktree でも動かさずに通す（M4 #135）", async () => {
  // ベースのままでは落ちる check（依存が入っていない worktree の tsc のように）
  const { repo, base } = makeRepo(".", {
    check: { commands: [`node -e "process.exit(1)"`] },
  });
  assert.deepEqual(await runStopHook(input(repo), { env: envOf(base) }), {});
  assert.deepEqual(
    events(repo).map((e) => [e.decision, e.problems]),
    [["pass", []]],
  );

  // 未コミットの変更があれば、check も動かして示す
  writeFileSync(join(repo, "new.txt"), "x");
  const dirty = await runStopHook(input(repo), { env: envOf(base) });
  assert.ok("decision" in dirty);
  assert.match(dirty.reason, /コミットしていない変更/);
  assert.match(dirty.reason, /チェックが通っていません/);

  // コミットがあれば、check を動かして止める
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "change");
  const committed = await runStopHook(input(repo), { env: envOf(base) });
  assert.ok("decision" in committed);
  assert.match(committed.reason, /チェックが通っていません: `node -e "process\.exit\(1\)"`/);
  assert.doesNotMatch(committed.reason, /コミットしていない変更/);
});

test("チェックの出力の UTF-8 として読めない行は、指定の文字コード（cp932 など）で読み直す（M4 #135）", async () => {
  // 「あいう」の cp932 のバイト列の行と、UTF-8 の行を出して落ちる
  const script = [
    "process.stdout.write(Buffer.from([0x82, 0xa0, 0x82, 0xa2, 0x82, 0xa4, 0x0a]));",
    "process.stdout.write('UTF-8 の行\\n');",
    "process.exit(1);",
  ].join(" ");
  const { repo, base } = makeRepo(".", { check: { commands: ["node cp932.mjs"] } });
  writeFileSync(join(repo, "cp932.mjs"), script);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "change");

  const sjis = await runStopHook(input(repo), { env: envOf(base), outputEncoding: "shift_jis" });
  assert.ok("decision" in sjis);
  assert.match(sjis.reason, /あいう\nUTF-8 の行/);
  // 記録にも読める形で残る
  assert.match(events(repo).at(-1)?.problems[0] ?? "", /あいう/);

  // 読み直さなければ（Windows 以外の既定）、UTF-8 として読む
  const utf8 = await runStopHook(input(repo, "session-2"), {
    env: envOf(base),
    outputEncoding: null,
  });
  assert.ok("decision" in utf8);
  assert.match(utf8.reason, /\uFFFD/);
  assert.match(utf8.reason, /UTF-8 の行/);
});

test("同じセッションで上限（既定 2）回止めたら、3 回目は通して記録する", async () => {
  const { repo, base } = makeRepo();
  writeFileSync(join(repo, "new.txt"), "x");
  const env = envOf(base);
  const decisions: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    const output = await runStopHook(input(repo), { env });
    decisions.push(
      "decision" in output ? output.decision : "systemMessage" in output ? "message" : "none",
    );
  }
  assert.deepEqual(decisions, ["block", "block", "message", "message"]);
  const recorded = events(repo);
  assert.deepEqual(
    recorded.map((e) => [e.decision, e.blocks]),
    [
      ["block", 1],
      ["block", 2],
      ["over_limit", 2],
      ["over_limit", 2],
    ],
  );
  assert.match(recorded[2]?.problems[0] ?? "", /new\.txt/);

  // 別のセッションと別の実行は、別に数える。
  const other = await runStopHook(input(repo, "session-2"), { env });
  assert.ok("decision" in other);
  const otherRun = await runStopHook(input(repo), { env: { ...env, OKLOOM_RUN_ID: "run-2" } });
  assert.ok("decision" in otherRun);
});

test("設定は作業中のファイルではなく、ベースのコミットから読む", async () => {
  const { repo, base } = makeRepo();
  // 作業役が設定を書き換えて check を素通りさせても、効かない。
  writeFileSync(
    join(repo, ".okloom", "config.json"),
    JSON.stringify({
      version: 1,
      check: { commands: ["node -e 0"] },
      e2e: { commands: ["echo e2e"], evidence: ["out/"] },
      issueLabels: ["okloom"],
    }),
  );
  git(repo, "rm", "-q", "ok.txt");
  git(repo, "commit", "-q", "-am", "weaken");
  const output = await runStopHook(input(repo), { env: envOf(base) });
  assert.ok("decision" in output);
  assert.match(output.reason, /accessSync/);
});

test("OKLOOM_PROJECT_DIR のディレクトリでチェックを動かす", async () => {
  const { repo, base } = makeRepo("apps/web");
  assert.deepEqual(
    await runStopHook(input(join(repo, "apps", "web")), {
      env: envOf(base, { OKLOOM_PROJECT_DIR: "apps/web" }),
    }),
    {},
  );
  rmSync(join(repo, "apps", "web", "ok.txt"));
  const output = await runStopHook(input(repo), {
    env: envOf(base, { OKLOOM_PROJECT_DIR: "apps/web" }),
  });
  assert.ok("decision" in output);
  assert.match(output.reason, /apps\/web で実行/);
  assert.match(output.reason, / D apps\/web\/ok\.txt/);
});

test("worktree から動かしても、回数は共通の場所に置く", async () => {
  const { repo, base } = makeRepo();
  const worktree = join(repo, "..", `${repo.split(/[\\/]/).pop()}-wt`);
  tempDirs.push(worktree);
  git(repo, "worktree", "add", "-q", worktree, "-b", "work");
  assert.equal(stateDirOf(worktree, "run-1"), stateDirOf(repo, "run-1"));
  // 評価セットの採点（OKLOOM_EVAL_ID）なら、採点の置き場所に書く（M4 #116）
  assert.equal(
    stateDirOf(worktree, "run-1", "e-1"),
    join(stateDirOf(repo, "run-1"), "..", "..", "..", "evals", "e-1", "runs", "run-1", "hooks"),
  );
  writeFileSync(join(worktree, "new.txt"), "x");
  const output = await runStopHook(input(worktree), { env: envOf(base) });
  assert.ok("decision" in output);
  assert.equal(events(repo).length, 1);
});

test("記録の置き場所を伝えない前の版のランナーでは、前の版と同じ、実行記録のすぐ下に書く（#439）", async () => {
  const { repo, base } = makeRepo();
  writeFileSync(join(repo, "new.txt"), "x");
  const { OKLOOM_HOOK_RECORDS: _, ...env } = envOf(base);
  assert.ok("decision" in (await runStopHook(input(repo), { env })));
  const runDir = join(stateDirOf(repo, "run-1"), "..");
  assert.equal(existsSync(join(runDir, "stop-hook.jsonl")), true);
  assert.equal(existsSync(join(runDir, "hooks")), false);
});

test("設定を読めないときは、止めずに理由を見せて記録する", async () => {
  const { repo } = makeRepo();
  const output = await runStopHook(input(repo), {
    env: envOf("0000000000000000000000000000000000000000"),
  });
  assert.ok("systemMessage" in output);
  assert.match(output.systemMessage, /判定できずに通しました/);
  assert.deepEqual(
    events(repo).map((e) => e.decision),
    ["error"],
  );

  const noBase = await runStopHook(input(repo), { env: { OKLOOM_RUN_ID: "run-3" } });
  assert.ok("systemMessage" in noBase);
  assert.match(noBase.systemMessage, /OKLOOM_BASE_COMMIT/);
});

test("評価セットの採点（OKLOOM_EVAL_ID）では、回数と記録を採点の置き場所に書き、okloom run の記録に混ぜない", async () => {
  const { repo, base } = makeRepo();
  writeFileSync(join(repo, "new.txt"), "x");
  const output = await runStopHook(input(repo), { env: envOf(base, { OKLOOM_EVAL_ID: "e-1" }) });
  assert.ok("decision" in output);
  const file = join(stateDirOf(repo, "run-1", "e-1"), "stop-hook.jsonl");
  assert.equal(readFileSync(file, "utf8").split("\n").filter(Boolean).length, 1);
  assert.equal(existsSync(stateDirOf(repo, "run-1")), false);
});

test("入力や ID が不正なら、止めずに理由を見せる", async () => {
  const { repo, base } = makeRepo();
  for (const [value, env] of [
    [undefined, envOf(base)],
    [{ ...input(repo), session_id: "../x" }, envOf(base)],
    [input(repo), envOf(base, { OKLOOM_RUN_ID: "../x" })],
    [input(repo), envOf(base, { OKLOOM_EVAL_ID: "../x" })],
  ] as const) {
    const output = await runStopHook(value, { env });
    assert.ok("systemMessage" in output);
    assert.match(output.systemMessage, /動けませんでした/);
  }
});

test("modes.stopHook が observe なら、満たしていなくても止めずに、止めていたはずの理由を記録する", async () => {
  const { repo, base } = makeRepo(".", { modes: { stopHook: "observe" } });
  writeFileSync(join(repo, "new.txt"), "x");
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(await runStopHook(input(repo), { env: envOf(base) }), {});
  }
  const lines = events(repo);
  assert.deepEqual(
    lines.map((e) => [e.decision, e.blocks]),
    [
      ["observe", 0],
      ["observe", 0],
      ["observe", 0],
    ],
  );
  assert.match(lines[0]?.problems[0] ?? "", /コミットしていない変更[\s\S]*new\.txt/);
  // 止めていないので、止めた回数は数えない
  assert.equal(existsSync(join(stateDirOf(repo, "run-1"), "stop-hook.json")), false);
  // 満たしていれば、observe でも pass を記録する
  rmSync(join(repo, "new.txt"));
  await runStopHook(input(repo), { env: envOf(base) });
  assert.equal(events(repo).at(-1)?.decision, "pass");
});

test("modes.stopHook が off なら、確かめず記録もしない", async () => {
  const { repo, base } = makeRepo(".", { modes: { stopHook: "off" } });
  writeFileSync(join(repo, "new.txt"), "x");
  assert.deepEqual(await runStopHook(input(repo), { env: envOf(base) }), {});
  assert.equal(existsSync(join(stateDirOf(repo, "run-1"), "stop-hook.jsonl")), false);
});

test("差分テスト（okloom baseline）が記録と違う入力があるだけなら止めない。評価役が判定する（M3 #103）", async () => {
  // 報告を書いて終了コード 1 で終わる偽の okloom を PATH の先頭に置く。報告の中身は status.txt で選ぶ
  const bin = mkdtempSync(join(tmpdir(), "okloom-stop-bin-"));
  tempDirs.push(bin);
  const script = join(bin, "fake-okloom.mjs");
  writeFileSync(
    script,
    `import { readFileSync, writeFileSync } from "node:fs";
const status = readFileSync("status.txt", "utf8").trim();
writeFileSync(process.env.OKLOOM_BASELINE_REPORT, JSON.stringify({ version: 1, ok: false, cases: [
  { id: "a", reason: "README", status: "same", diffs: [] },
  { id: "help", reason: "--help", status, diffs: ["違う"] },
] }));
console.log("1 件が記録と違います");
process.exit(1);
`,
  );
  writeFileSync(join(bin, "okloom.cmd"), `@"${process.execPath}" "${script}" %*\r\n`);
  writeFileSync(join(bin, "okloom"), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, {
    mode: 0o755,
  });
  const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  const savedPath = process.env[pathKey];
  process.env[pathKey] = `${bin}${process.platform === "win32" ? ";" : ":"}${savedPath ?? ""}`;
  try {
    const check = { commands: ["okloom baseline", `node -e "require('fs').accessSync('ok.txt')"`] };
    const judged = makeRepo(".", { check });
    writeFileSync(join(judged.repo, "status.txt"), "changed\n");
    git(judged.repo, "add", "-A");
    git(judged.repo, "commit", "-q", "-m", "changed");
    assert.deepEqual(await runStopHook(input(judged.repo), { env: envOf(judged.base) }), {});
    assert.equal(events(judged.repo).at(-1)?.decision, "pass");

    // 後ろのチェックは続けて動かす
    git(judged.repo, "rm", "-q", "ok.txt");
    git(judged.repo, "commit", "-q", "-m", "break");
    const after = await runStopHook(input(judged.repo), { env: envOf(judged.base) });
    assert.ok("decision" in after);
    assert.match(after.reason, /チェックが通っていません: `node -e/);

    // 動かせない入力がある・評価役が enforce でない（違いを判定する者がいない）なら止める
    const notRun = makeRepo(".", { check });
    writeFileSync(join(notRun.repo, "status.txt"), "not_run\n");
    git(notRun.repo, "add", "-A");
    git(notRun.repo, "commit", "-q", "-m", "not run");
    const blocked = await runStopHook(input(notRun.repo), { env: envOf(notRun.base) });
    assert.ok("decision" in blocked);
    assert.match(blocked.reason, /チェックが通っていません: `okloom baseline`/);

    const observe = makeRepo(".", { check, modes: { evaluator: "observe" } });
    writeFileSync(join(observe.repo, "status.txt"), "changed\n");
    git(observe.repo, "add", "-A");
    git(observe.repo, "commit", "-q", "-m", "changed");
    const unjudged = await runStopHook(input(observe.repo), { env: envOf(observe.base) });
    assert.ok("decision" in unjudged);
    assert.match(unjudged.reason, /チェックが通っていません: `okloom baseline`/);
  } finally {
    process.env[pathKey] = savedPath;
  }
});

test("PoC の試作（OKLOOM_POC）では check を動かさず、証拠の置き場所の poc/evidence/ を未コミットに数えない（#344）", async () => {
  const { repo, base } = makeRepo();
  git(repo, "rm", "-q", "ok.txt");
  git(repo, "commit", "-q", "-m", "break");
  mkdirSync(join(repo, "poc", "evidence"), { recursive: true });
  writeFileSync(join(repo, "poc", "evidence", "shot.png"), "png");
  const env = envOf(base, { OKLOOM_POC: "7" });
  assert.deepEqual(await runStopHook(input(repo), { env }), {});
  const file = join(stateDirOf(repo, "run-1", null, null, "7"), "stop-hook.jsonl");
  assert.equal(readFileSync(file, "utf8").split("\n").filter(Boolean).length, 1);
  assert.equal(existsSync(stateDirOf(repo, "run-1")), false);

  // 未コミットの変更は PoC でも止める
  writeFileSync(join(repo, "app.mjs"), "x");
  const output = await runStopHook(input(repo), { env });
  assert.ok("decision" in output);
  assert.match(output.reason, /\?\? app\.mjs/);
  assert.doesNotMatch(output.reason, /shot\.png|チェックが通っていません/);
});

test("新規アプリの骨組み（OKLOOM_SCAFFOLD）では、設定がなくても未コミットの変更だけを確かめ、記録を okloom/scaffold/ に書く（#346）", async () => {
  const repo = mkdtempSync(join(tmpdir(), "okloom-stop-"));
  tempDirs.push(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "x\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  const env = envOf(git(repo, "rev-parse", "HEAD"), { OKLOOM_SCAFFOLD: "1" });
  assert.deepEqual(await runStopHook(input(repo), { env }), {});
  const file = join(stateDirOf(repo, "run-1", null, null, null, true), "stop-hook.jsonl");
  assert.match(file.split("\\").join("/"), /okloom\/scaffold\/run-1\/hooks\/stop-hook\.jsonl$/);
  assert.equal(readFileSync(file, "utf8").split("\n").filter(Boolean).length, 1);
  assert.equal(existsSync(stateDirOf(repo, "run-1")), false);
  writeFileSync(join(repo, "package.json"), "{}");
  const output = await runStopHook(input(repo), { env });
  assert.ok("decision" in output);
  assert.match(output.reason, /\?\? package\.json/);
});

test("最初の E2E（OKLOOM_FIRST_E2E）では、設定の check を動かさずに未コミットの変更だけを確かめ、記録を okloom/first-e2e/ に書く（#432）", async () => {
  const repo = mkdtempSync(join(tmpdir(), "okloom-stop-"));
  tempDirs.push(repo);
  git(repo, "init", "-q", "-b", "main");
  mkdirSync(join(repo, ".okloom"));
  writeFileSync(
    join(repo, ".okloom", "config.json"),
    JSON.stringify({
      version: 1,
      check: { commands: ["exit 1"] },
      e2e: { commands: ["exit 1"], evidence: ["out/"] },
      issueLabels: ["okloom"],
    }),
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  const base = git(repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, "e2e.mjs"), "x");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "e2e");
  // 印がなければ、同じ変更は落ちる check で止まる
  assert.ok("decision" in (await runStopHook(input(repo), { env: envOf(base) })));
  const env = envOf(base, { OKLOOM_FIRST_E2E: "1" });
  assert.deepEqual(await runStopHook(input(repo), { env }), {});
  const file = join(stateDirOf(repo, "run-1", null, null, null, false, true), "stop-hook.jsonl");
  assert.match(file.split("\\").join("/"), /okloom\/first-e2e\/run-1\/hooks\/stop-hook\.jsonl$/);
  assert.ok(existsSync(file));
  writeFileSync(join(repo, "left.mjs"), "x");
  const output = await runStopHook(input(repo), { env });
  assert.ok("decision" in output);
  assert.match(output.reason, /\?\? left\.mjs/);
});

test("新規アプリの PoC で設定がなくても、未コミットの変更だけを確かめる（#344）", async () => {
  const repo = mkdtempSync(join(tmpdir(), "okloom-stop-"));
  tempDirs.push(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "x\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  const env = envOf(git(repo, "rev-parse", "HEAD"), { OKLOOM_POC: "7" });
  assert.deepEqual(await runStopHook(input(repo), { env }), {});
  writeFileSync(join(repo, "app.mjs"), "x");
  const output = await runStopHook(input(repo), { env });
  assert.ok("decision" in output);
  assert.match(output.reason, /\?\? app\.mjs/);
});

/** 自分では終わらない check（孫も起動し、孫の PID を書いてから待ち続ける）を持つ、作業役が 1 つコミットしたリポジトリ */
function makeEndlessRepo(extra: Record<string, unknown> = {}): {
  repo: string;
  base: string;
  pidFile: string;
} {
  const dir = mkdtempSync(join(tmpdir(), "okloom-stop-pid-"));
  tempDirs.push(dir);
  const pidFile = join(dir, "grandchild.pid");
  const { repo, base } = makeRepo(".", { check: { commands: ["node endless.mjs"] }, ...extra });
  writeFileSync(
    join(repo, "endless.mjs"),
    `import { spawn } from "node:child_process";
import { existsSync, renameSync, writeFileSync } from "node:fs";
const dir = ${JSON.stringify(dir)};
// 止められなかったときも、テストの後片付けで dir が消えたら終わる
const wait = "setInterval(() => { if (!require('fs').existsSync(process.argv[1])) process.exit(); }, 500)";
const child = spawn(process.execPath, ["-e", wait, dir], { stdio: "inherit" });
writeFileSync(${JSON.stringify(`${pidFile}.tmp`)}, String(child.pid));
renameSync(${JSON.stringify(`${pidFile}.tmp`)}, ${JSON.stringify(pidFile)});
console.log("check を始めました");
setInterval(() => { if (!existsSync(dir)) process.exit(); }, 500);
`,
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "work");
  return { repo, base, pidFile };
}

/** 孫のプロセスが終わるのを待つ。上限は、止まったときに抜け出すためだけのもの */
async function assertStopped(pidFile: string): Promise<void> {
  const pid = Number(readFileSync(pidFile, "utf8"));
  assert.ok(Number.isInteger(pid) && pid > 0);
  const giveUpAt = Date.now() + 60_000;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    assert.ok(Date.now() < giveUpAt, `孫のプロセス ${pid} が残っている`);
    await new Promise((wait) => setTimeout(wait, 50));
  }
}

test("check が上限（commandTimeoutSeconds）を超えたら、子孫ごと止めて、上限の値と変え方を示して止める。上限は作業役の書き換えた設定ではなく、ベースのコミットの値を使う（#410）", async () => {
  // 上限は、コマンドが孫の PID を書き終わるより長くする
  const { repo, base, pidFile } = makeEndlessRepo({ commandTimeoutSeconds: 5 });
  const file = join(repo, ".okloom", "config.json");
  const config = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  writeFileSync(file, JSON.stringify({ ...config, commandTimeoutSeconds: 86_400 }));
  git(repo, "commit", "-q", "-am", "raise the limit");
  const output = await runStopHook(input(repo), { env: envOf(base) });
  assert.ok("decision" in output);
  assert.match(output.reason, /時間の上限（5 秒）を超えたので止めました/);
  assert.match(output.reason, /commandTimeoutSeconds/);
  assert.match(output.reason, /check を始めました/);
  assert.deepEqual(
    events(repo).map((e) => e.decision),
    ["block"],
  );
  await assertStopped(pidFile);
});

test("作業役の締め切りが近ければ、check を動かさずに、確かめられなかったと記録して通す（#410）", async () => {
  const { repo, base, pidFile } = makeEndlessRepo();
  const env = envOf(base, { [WORKER_DEADLINE_ENV]: String(Date.now()) });
  const output = await runStopHook(input(repo), { env });
  assert.ok("systemMessage" in output);
  assert.match(String(output.systemMessage), /確かめられずに通しました.*作業役の時間の上限/);
  const [event] = events(repo);
  assert.equal(event?.decision, "unverified");
  assert.match(event?.problems[0] ?? "", /node endless\.mjs/);
  assert.equal(existsSync(pidFile), false);
});

test("check の途中で作業役の締め切りが来たら、子孫ごと止めて unverified にする（#410）", async () => {
  const { repo, base, pidFile } = makeEndlessRepo();
  const env = envOf(base, {
    [WORKER_DEADLINE_ENV]: String(Date.now() + DEADLINE_MARGIN_MS + 8_000),
  });
  const output = await runStopHook(input(repo), { env });
  assert.ok("systemMessage" in output);
  assert.equal(events(repo)[0]?.decision, "unverified");
  await assertStopped(pidFile);
});

test("時間が足りなくても、未コミットの変更があれば止める（#410）", async () => {
  const { repo, base } = makeEndlessRepo();
  writeFileSync(join(repo, "new.txt"), "x");
  const env = envOf(base, { [WORKER_DEADLINE_ENV]: String(Date.now()) });
  const output = await runStopHook(input(repo), { env });
  assert.ok("decision" in output);
  assert.match(output.reason, /コミットしていない変更/);
});

test("hook 自身の timeout の前にも切り上げる。締め切りの値が読めなければ timeout だけで決める（#410）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "okloom-stop-hooks-"));
  tempDirs.push(dir);
  const hooksFile = join(dir, "hooks.json");
  // 余裕より短い timeout なので、check を始める前に切り上げる
  writeFileSync(hooksFile, hooksJson(1));
  const { repo, base } = makeEndlessRepo();
  for (const worker of ["", "いつか"]) {
    const env = envOf(base, { [WORKER_DEADLINE_ENV]: worker });
    const output = await runStopHook(input(repo), { env, hooksFile });
    assert.ok("systemMessage" in output);
    assert.match(String(output.systemMessage), /Stop hook の時間の上限（1 秒）/);
  }
});

/** この hook の登録と同じ形の hooks.json */
function hooksJson(timeout: unknown): string {
  const args = ["$" + "{CLAUDE_PLUGIN_ROOT}/hooks/stop.ts"];
  return JSON.stringify({
    hooks: { Stop: [{ hooks: [{ type: "command", command: "node", args, timeout }] }] },
  });
}

test("hooks.json を読めないか値がおかしければ、短い既定の timeout に倒す（#410）", () => {
  const dir = mkdtempSync(join(tmpdir(), "okloom-stop-hooks-"));
  tempDirs.push(dir);
  const file = join(dir, "hooks.json");
  assert.equal(hookTimeoutSeconds(file), FALLBACK_HOOK_TIMEOUT_SECONDS);
  writeFileSync(file, hooksJson(900));
  assert.equal(hookTimeoutSeconds(file), 900);
  const broken = [
    "{",
    "[]",
    JSON.stringify({ hooks: { Stop: "x" } }),
    ...[undefined, null, "900", 0, -1, 86_401].map(hooksJson),
  ];
  for (const text of broken) {
    writeFileSync(file, text);
    assert.equal(hookTimeoutSeconds(file), FALLBACK_HOOK_TIMEOUT_SECONDS, text);
  }
});

test("同梱の hooks.json の Stop hook の timeout は、既定の作業役の上限（60 分）より長い（#410）", () => {
  // 既定の設定では、作業役の締め切りのほうが先に来る
  assert.ok(hookTimeoutSeconds() > 60 * 60);
});
