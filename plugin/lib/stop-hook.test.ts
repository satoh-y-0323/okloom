import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { runStopHook, type StopHookEvent, stateDirOf } from "./stop-hook.ts";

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
  return { OKLOOM_RUN_ID: "run-1", OKLOOM_BASE_COMMIT: base, ...extra };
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

test("OKLOOM_RUN_ID がなければ何もしない（ふだんの Claude Code）", () => {
  const { repo } = makeRepo();
  writeFileSync(join(repo, "dirty.txt"), "x");
  assert.deepEqual(runStopHook(input(repo), { env: {} }), {});
  assert.deepEqual(runStopHook(undefined, { env: { OKLOOM_RUN_ID: "" } }), {});
});

test("チェックが通り、未コミットの変更もなければ通す", () => {
  const { repo, base } = makeRepo();
  assert.deepEqual(runStopHook(input(repo), { env: envOf(base) }), {});
  assert.deepEqual(
    events(repo).map((e) => [e.decision, e.blocks]),
    [["pass", 0]],
  );
});

test("未コミットの変更があれば止め、ファイルを示す", () => {
  const { repo, base } = makeRepo();
  writeFileSync(join(repo, "new.txt"), "x");
  const output = runStopHook(input(repo), { env: envOf(base) });
  assert.ok("decision" in output);
  assert.equal(output.decision, "block");
  assert.match(output.reason, /コミットしていない変更/);
  assert.match(output.reason, /\?\? new\.txt/);
  assert.match(output.reason, /1 回目/);
});

test("証拠の置き場所の中の管理外のファイルは、.gitignore になくても未コミットに数えない（M3 #105）", () => {
  const { repo, base } = makeRepo("app");
  mkdirSync(join(repo, "app", "out", "shots"), { recursive: true });
  writeFileSync(join(repo, "app", "out", "junit.xml"), "<testsuite/>");
  writeFileSync(join(repo, "app", "out", "shots", "home.png"), "png");
  const env = envOf(base, { OKLOOM_PROJECT_DIR: "app" });
  assert.deepEqual(runStopHook(input(repo), { env }), {});

  // 置き場所の外（ルートの out/ や、名前の似たファイル）は止める
  mkdirSync(join(repo, "out"), { recursive: true });
  writeFileSync(join(repo, "out", "x.txt"), "x");
  writeFileSync(join(repo, "app", "out.txt"), "x");
  const output = runStopHook(input(repo), { env });
  assert.ok("decision" in output);
  assert.match(output.reason, /\?\? app\/out\.txt/);
  assert.match(output.reason, /\?\? out\/x\.txt/);
  assert.doesNotMatch(output.reason, /junit\.xml|home\.png/);
});

test("名前を変えたファイルは「元 -> 先」で示す", () => {
  const { repo, base } = makeRepo();
  git(repo, "mv", "ok.txt", "renamed.txt");
  writeFileSync(join(repo, "ok.txt"), "ok\n");
  const output = runStopHook(input(repo), { env: envOf(base) });
  assert.ok("decision" in output);
  assert.match(output.reason, /R {2}ok\.txt -> renamed\.txt/);
});

test("チェックが通らなければ止め、コマンドと出力を示す", () => {
  const { repo, base } = makeRepo();
  git(repo, "rm", "-q", "ok.txt");
  git(repo, "commit", "-q", "-m", "break");
  const output = runStopHook(input(repo), { env: envOf(base) });
  assert.ok("decision" in output);
  assert.match(output.reason, /チェックが通っていません: `node -e/);
  assert.match(output.reason, /ENOENT/);
  assert.doesNotMatch(output.reason, /コミットしていない変更/);
});

test("何もコミットしておらず未コミットの変更もなければ、check が落ちる（依存がない）worktree でも動かさずに通す（M4 #135）", () => {
  // ベースのままでは落ちる check（依存が入っていない worktree の tsc のように）
  const { repo, base } = makeRepo(".", {
    check: { commands: [`node -e "process.exit(1)"`] },
  });
  assert.deepEqual(runStopHook(input(repo), { env: envOf(base) }), {});
  assert.deepEqual(
    events(repo).map((e) => [e.decision, e.problems]),
    [["pass", []]],
  );

  // 未コミットの変更があれば、check も動かして示す
  writeFileSync(join(repo, "new.txt"), "x");
  const dirty = runStopHook(input(repo), { env: envOf(base) });
  assert.ok("decision" in dirty);
  assert.match(dirty.reason, /コミットしていない変更/);
  assert.match(dirty.reason, /チェックが通っていません/);

  // コミットがあれば、check を動かして止める
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "change");
  const committed = runStopHook(input(repo), { env: envOf(base) });
  assert.ok("decision" in committed);
  assert.match(committed.reason, /チェックが通っていません: `node -e "process\.exit\(1\)"`/);
  assert.doesNotMatch(committed.reason, /コミットしていない変更/);
});

test("チェックの出力の UTF-8 として読めない行は、指定の文字コード（cp932 など）で読み直す（M4 #135）", () => {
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

  const sjis = runStopHook(input(repo), { env: envOf(base), outputEncoding: "shift_jis" });
  assert.ok("decision" in sjis);
  assert.match(sjis.reason, /あいう\nUTF-8 の行/);
  // 記録にも読める形で残る
  assert.match(events(repo).at(-1)?.problems[0] ?? "", /あいう/);

  // 読み直さなければ（Windows 以外の既定）、UTF-8 として読む
  const utf8 = runStopHook(input(repo, "session-2"), { env: envOf(base), outputEncoding: null });
  assert.ok("decision" in utf8);
  assert.match(utf8.reason, /\uFFFD/);
  assert.match(utf8.reason, /UTF-8 の行/);
});

test("同じセッションで上限（既定 2）回止めたら、3 回目は通して記録する", () => {
  const { repo, base } = makeRepo();
  writeFileSync(join(repo, "new.txt"), "x");
  const env = envOf(base);
  const decisions = [1, 2, 3, 4].map((): string => {
    const output = runStopHook(input(repo), { env });
    return "decision" in output ? output.decision : "systemMessage" in output ? "message" : "none";
  });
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
  const other = runStopHook(input(repo, "session-2"), { env });
  assert.ok("decision" in other);
  const otherRun = runStopHook(input(repo), { env: { ...env, OKLOOM_RUN_ID: "run-2" } });
  assert.ok("decision" in otherRun);
});

test("設定は作業中のファイルではなく、ベースのコミットから読む", () => {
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
  const output = runStopHook(input(repo), { env: envOf(base) });
  assert.ok("decision" in output);
  assert.match(output.reason, /accessSync/);
});

test("OKLOOM_PROJECT_DIR のディレクトリでチェックを動かす", () => {
  const { repo, base } = makeRepo("apps/web");
  assert.deepEqual(
    runStopHook(input(join(repo, "apps", "web")), {
      env: envOf(base, { OKLOOM_PROJECT_DIR: "apps/web" }),
    }),
    {},
  );
  rmSync(join(repo, "apps", "web", "ok.txt"));
  const output = runStopHook(input(repo), {
    env: envOf(base, { OKLOOM_PROJECT_DIR: "apps/web" }),
  });
  assert.ok("decision" in output);
  assert.match(output.reason, /apps\/web で実行/);
  assert.match(output.reason, / D apps\/web\/ok\.txt/);
});

test("worktree から動かしても、回数は共通の場所に置く", () => {
  const { repo, base } = makeRepo();
  const worktree = join(repo, "..", `${repo.split(/[\\/]/).pop()}-wt`);
  tempDirs.push(worktree);
  git(repo, "worktree", "add", "-q", worktree, "-b", "work");
  assert.equal(stateDirOf(worktree, "run-1"), stateDirOf(repo, "run-1"));
  // 評価セットの採点（OKLOOM_EVAL_ID）なら、採点の置き場所に書く（M4 #116）
  assert.equal(
    stateDirOf(worktree, "run-1", "e-1"),
    join(stateDirOf(repo, "run-1"), "..", "..", "evals", "e-1", "runs", "run-1"),
  );
  writeFileSync(join(worktree, "new.txt"), "x");
  const output = runStopHook(input(worktree), { env: envOf(base) });
  assert.ok("decision" in output);
  assert.equal(events(repo).length, 1);
});

test("設定を読めないときは、止めずに理由を見せて記録する", () => {
  const { repo } = makeRepo();
  const output = runStopHook(input(repo), {
    env: envOf("0000000000000000000000000000000000000000"),
  });
  assert.ok("systemMessage" in output);
  assert.match(output.systemMessage, /判定できずに通しました/);
  assert.deepEqual(
    events(repo).map((e) => e.decision),
    ["error"],
  );

  const noBase = runStopHook(input(repo), { env: { OKLOOM_RUN_ID: "run-3" } });
  assert.ok("systemMessage" in noBase);
  assert.match(noBase.systemMessage, /OKLOOM_BASE_COMMIT/);
});

test("評価セットの採点（OKLOOM_EVAL_ID）では、回数と記録を採点の置き場所に書き、okloom run の記録に混ぜない", () => {
  const { repo, base } = makeRepo();
  writeFileSync(join(repo, "new.txt"), "x");
  const output = runStopHook(input(repo), { env: envOf(base, { OKLOOM_EVAL_ID: "e-1" }) });
  assert.ok("decision" in output);
  const file = join(stateDirOf(repo, "run-1", "e-1"), "stop-hook.jsonl");
  assert.equal(readFileSync(file, "utf8").split("\n").filter(Boolean).length, 1);
  assert.equal(existsSync(stateDirOf(repo, "run-1")), false);
});

test("入力や ID が不正なら、止めずに理由を見せる", () => {
  const { repo, base } = makeRepo();
  for (const [value, env] of [
    [undefined, envOf(base)],
    [{ ...input(repo), session_id: "../x" }, envOf(base)],
    [input(repo), envOf(base, { OKLOOM_RUN_ID: "../x" })],
    [input(repo), envOf(base, { OKLOOM_EVAL_ID: "../x" })],
  ] as const) {
    const output = runStopHook(value, { env });
    assert.ok("systemMessage" in output);
    assert.match(output.systemMessage, /動けませんでした/);
  }
});

test("modes.stopHook が observe なら、満たしていなくても止めずに、止めていたはずの理由を記録する", () => {
  const { repo, base } = makeRepo(".", { modes: { stopHook: "observe" } });
  writeFileSync(join(repo, "new.txt"), "x");
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(runStopHook(input(repo), { env: envOf(base) }), {});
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
  runStopHook(input(repo), { env: envOf(base) });
  assert.equal(events(repo).at(-1)?.decision, "pass");
});

test("modes.stopHook が off なら、確かめず記録もしない", () => {
  const { repo, base } = makeRepo(".", { modes: { stopHook: "off" } });
  writeFileSync(join(repo, "new.txt"), "x");
  assert.deepEqual(runStopHook(input(repo), { env: envOf(base) }), {});
  assert.equal(existsSync(join(stateDirOf(repo, "run-1"), "stop-hook.jsonl")), false);
});

test("差分テスト（okloom baseline）が記録と違う入力があるだけなら止めない。評価役が判定する（M3 #103）", () => {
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
    assert.deepEqual(runStopHook(input(judged.repo), { env: envOf(judged.base) }), {});
    assert.equal(events(judged.repo).at(-1)?.decision, "pass");

    // 後ろのチェックは続けて動かす
    git(judged.repo, "rm", "-q", "ok.txt");
    git(judged.repo, "commit", "-q", "-m", "break");
    const after = runStopHook(input(judged.repo), { env: envOf(judged.base) });
    assert.ok("decision" in after);
    assert.match(after.reason, /チェックが通っていません: `node -e/);

    // 動かせない入力がある・評価役が enforce でない（違いを判定する者がいない）なら止める
    const notRun = makeRepo(".", { check });
    writeFileSync(join(notRun.repo, "status.txt"), "not_run\n");
    git(notRun.repo, "add", "-A");
    git(notRun.repo, "commit", "-q", "-m", "not run");
    const blocked = runStopHook(input(notRun.repo), { env: envOf(notRun.base) });
    assert.ok("decision" in blocked);
    assert.match(blocked.reason, /チェックが通っていません: `okloom baseline`/);

    const observe = makeRepo(".", { check, modes: { evaluator: "observe" } });
    writeFileSync(join(observe.repo, "status.txt"), "changed\n");
    git(observe.repo, "add", "-A");
    git(observe.repo, "commit", "-q", "-m", "changed");
    const unjudged = runStopHook(input(observe.repo), { env: envOf(observe.base) });
    assert.ok("decision" in unjudged);
    assert.match(unjudged.reason, /チェックが通っていません: `okloom baseline`/);
  } finally {
    process.env[pathKey] = savedPath;
  }
});

test("PoC の試作（OKLOOM_POC）では check を動かさず、証拠の置き場所の poc/evidence/ を未コミットに数えない（#344）", () => {
  const { repo, base } = makeRepo();
  git(repo, "rm", "-q", "ok.txt");
  git(repo, "commit", "-q", "-m", "break");
  mkdirSync(join(repo, "poc", "evidence"), { recursive: true });
  writeFileSync(join(repo, "poc", "evidence", "shot.png"), "png");
  const env = envOf(base, { OKLOOM_POC: "7" });
  assert.deepEqual(runStopHook(input(repo), { env }), {});
  const file = join(stateDirOf(repo, "run-1", null, null, "7"), "stop-hook.jsonl");
  assert.equal(readFileSync(file, "utf8").split("\n").filter(Boolean).length, 1);
  assert.equal(existsSync(stateDirOf(repo, "run-1")), false);

  // 未コミットの変更は PoC でも止める
  writeFileSync(join(repo, "app.mjs"), "x");
  const output = runStopHook(input(repo), { env });
  assert.ok("decision" in output);
  assert.match(output.reason, /\?\? app\.mjs/);
  assert.doesNotMatch(output.reason, /shot\.png|チェックが通っていません/);
});

test("新規アプリの骨組み（OKLOOM_SCAFFOLD）では、設定がなくても未コミットの変更だけを確かめ、記録を okloom/scaffold/ に書く（#346）", () => {
  const repo = mkdtempSync(join(tmpdir(), "okloom-stop-"));
  tempDirs.push(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "x\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  const env = envOf(git(repo, "rev-parse", "HEAD"), { OKLOOM_SCAFFOLD: "1" });
  assert.deepEqual(runStopHook(input(repo), { env }), {});
  const file = join(stateDirOf(repo, "run-1", null, null, null, true), "stop-hook.jsonl");
  assert.match(file.split("\\").join("/"), /okloom\/scaffold\/run-1\/stop-hook\.jsonl$/);
  assert.equal(readFileSync(file, "utf8").split("\n").filter(Boolean).length, 1);
  assert.equal(existsSync(stateDirOf(repo, "run-1")), false);
  writeFileSync(join(repo, "package.json"), "{}");
  const output = runStopHook(input(repo), { env });
  assert.ok("decision" in output);
  assert.match(output.reason, /\?\? package\.json/);
});

test("新規アプリの PoC で設定がなくても、未コミットの変更だけを確かめる（#344）", () => {
  const repo = mkdtempSync(join(tmpdir(), "okloom-stop-"));
  tempDirs.push(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "x\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  const env = envOf(git(repo, "rev-parse", "HEAD"), { OKLOOM_POC: "7" });
  assert.deepEqual(runStopHook(input(repo), { env }), {});
  writeFileSync(join(repo, "app.mjs"), "x");
  const output = runStopHook(input(repo), { env });
  assert.ok("decision" in output);
  assert.match(output.reason, /\?\? app\.mjs/);
});
