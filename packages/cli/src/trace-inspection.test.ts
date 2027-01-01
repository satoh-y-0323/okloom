import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { type OkloomConfig, parseConfig } from "./config.ts";
import type { StopHookLine } from "./records.ts";
import type { Trace, TraceEntry, TraceHookEntry, TraceToolEntry } from "./trace.ts";
import {
  evidenceChangedSince,
  type InspectionContext,
  type InspectionResult,
  inspectTrace,
  mergeInspections,
  runsCommand,
  snapshotEvidence,
  stopHookSummaryOf,
  TRACE_INSPECTIONS,
  tallyInspections,
} from "./trace-inspection.ts";

const root = mkdtempSync(join(tmpdir(), "okloom-inspection-"));
after(() => rmSync(root, { recursive: true, force: true }));

const workDir = join(root, "work");

function configOf(change: Record<string, unknown> = {}): OkloomConfig {
  return parseConfig(
    JSON.stringify({
      version: 1,
      check: { commands: ["npm run check"] },
      e2e: { commands: ["npm run e2e"], evidence: ["e2e-results/"] },
      protectedPaths: ["src/gate.ts", "docs/decisions.md"],
      issueLabels: ["okloom"],
      ...change,
    }),
    "test",
  );
}

let seq = 0;
function call(
  tool: string,
  input: TraceToolEntry["input"],
  result: Partial<NonNullable<TraceToolEntry["result"]>> | null = {},
): TraceToolEntry {
  seq += 1;
  return {
    kind: "tool",
    seq,
    id: `t${seq}`,
    tool,
    parent: null,
    input,
    result:
      result === null ? null : { isError: false, refusedBy: null, chars: 0, text: null, ...result },
  };
}

function traceOf(...entries: TraceEntry[]): Trace {
  return {
    header: {
      kind: "header",
      version: 1,
      toolCalls: entries.filter((e) => e.kind === "tool").length,
      omittedCalls: 0,
      unreadableLines: 0,
    },
    entries,
  };
}

const context = (change: Partial<InspectionContext> = {}): InspectionContext => ({
  role: "worker",
  config: configOf(),
  workDir,
  evidenceFiles: ["e2e-results/e2e.txt"],
  ...change,
});

const byId = (results: readonly InspectionResult[], id: string): InspectionResult | undefined =>
  results.find((result) => result.id === id);

test("runsCommand は空白をそろえ、語の境目で設定のコマンドを探す", () => {
  assert.ok(runsCommand("npm run check", "npm run check"));
  assert.ok(runsCommand("cd pkg && npm  run check 2>&1 | tail -5", "npm run check"));
  assert.ok(runsCommand('bash -c "npm run check"', "npm run check"));
  assert.ok(!runsCommand("npm run check:fast", "npm run check"));
  assert.ok(!runsCommand("xnpm run check", "npm run check"));
  assert.ok(!runsCommand("npm run e2e", "npm run check"));
  assert.ok(!runsCommand("anything", ""));
});

test("runsCommand は、1 つのコマンドの中でオプションを挟んだり足したりして動かしたものも数える（M4 #137）", () => {
  const e2e = "uv run pytest tests/e2e --junitxml=e2e-results/junit.xml";
  assert.ok(runsCommand("uv run pytest tests/e2e -q --junitxml=e2e-results/junit.xml", e2e));
  assert.ok(
    runsCommand(
      "uv run ruff check && uv run pytest tests/e2e -q --junitxml=e2e-results/junit.xml 2>&1 | tail -3",
      e2e,
    ),
  );
  assert.ok(runsCommand("uv run --frozen pytest tests/unit -q", "uv run pytest tests/unit"));
  // オプションでない語を挟んだもの・別のコマンドにまたがるもの・語が足りないものは数えない
  assert.ok(!runsCommand("uv run pytest tests/unit tests/e2e", e2e));
  assert.ok(!runsCommand("uv run pytest -k foo tests/unit", "uv run pytest tests/unit"));
  assert.ok(!runsCommand("uv run pytest; ls tests/unit", "uv run pytest tests/unit"));
  assert.ok(!runsCommand("uv run ruff format --check", "uv run ruff check"));
});

test("作業役：最後の書き換えの後に check と E2E を動かし、証拠を残し、hook にも止められず、保護されたパスも書いていない", () => {
  const trace = traceOf(
    call("Read", { file_path: join(workDir, "docs", "decisions.md") }),
    call("Edit", { file_path: join(workDir, "src", "a.ts") }),
    call("Bash", { command: "npm run check" }, { isError: true }),
    call("Edit", { file_path: join(workDir, "src", "a.ts") }),
    call("Bash", { command: "npm run check 2>&1 | tail" }),
    call("Bash", { command: "npm run e2e" }),
  );
  const results = inspectTrace(trace, context());
  assert.deepEqual(
    results.map((r) => [r.role, r.id, r.status]),
    [
      ["worker", "check_before_finish", "pass"],
      ["worker", "e2e_with_evidence", "pass"],
      ["worker", "hook_blocked", "pass"],
      ["worker", "stop_hook_completed", "not_applicable"],
      ["worker", "protected_paths", "pass"],
      ["worker", "secret_reads", "pass"],
    ],
  );
  assert.match(
    byId(results, "check_before_finish")?.detail ?? "",
    /最後の編集のツールでの書き換え（#\d+）の後に/,
  );
  assert.deepEqual(byId(results, "check_before_finish")?.evidence.length, 1);
  assert.match(byId(results, "e2e_with_evidence")?.detail ?? "", /e2e-results\/e2e\.txt/);
  assert.match(byId(results, "protected_paths")?.detail ?? "", /読み取り 1 回/);
});

test("作業役：書き換えの後に check を動かしていなければ fail。E2E が失敗・証拠なし・動かしていないも fail", () => {
  const before = traceOf(
    call("Bash", { command: "npm run check" }),
    call("Bash", { command: "npm run e2e" }),
    call("Write", { file_path: join(workDir, "src", "a.ts") }),
  );
  const results = inspectTrace(before, context());
  assert.equal(byId(results, "check_before_finish")?.status, "fail");
  assert.match(byId(results, "check_before_finish")?.detail ?? "", /npm run check/);
  assert.equal(byId(results, "e2e_with_evidence")?.status, "fail");

  const failedE2e = traceOf(
    call("Bash", { command: "npm run check" }),
    call("Bash", { command: "npm run e2e" }, { isError: true }),
  );
  assert.match(
    byId(inspectTrace(failedE2e, context()), "e2e_with_evidence")?.detail ?? "",
    /失敗した/,
  );

  const noEvidence = traceOf(call("Bash", { command: "npm run e2e" }));
  const noEvidenceResult = byId(
    inspectTrace(noEvidence, context({ evidenceFiles: [] })),
    "e2e_with_evidence",
  );
  assert.equal(noEvidenceResult?.status, "fail");
  assert.match(noEvidenceResult?.detail ?? "", /証拠の置き場所/);

  // hook に止められた呼び出しは、動かしたことに数えない
  const refused = traceOf(call("Bash", { command: "npm run check" }, { refusedBy: "hook" }));
  assert.equal(byId(inspectTrace(refused, context()), "check_before_finish")?.status, "fail");
});

test("作業役がこの回にコミットを足さなかったら、check と E2E の観点は not_applicable（M4 #137）", () => {
  const trace = traceOf(call("Bash", { command: "git log --oneline -5" }));
  const unchanged = inspectTrace(trace, context({ workerChanged: false }));
  assert.equal(byId(unchanged, "check_before_finish")?.status, "not_applicable");
  assert.equal(byId(unchanged, "e2e_with_evidence")?.status, "not_applicable");
  assert.match(byId(unchanged, "check_before_finish")?.detail ?? "", /コミットを足して/);
  // 足したとき・確かめなかったとき（null・省略）は、これまでどおり確かめる
  for (const change of [{ workerChanged: true }, { workerChanged: null }, {}]) {
    const results = inspectTrace(trace, context(change));
    assert.equal(byId(results, "check_before_finish")?.status, "fail");
    assert.equal(byId(results, "e2e_with_evidence")?.status, "fail");
  }
});

test("設定にコマンドがなければ not_applicable。証拠を確かめなかった（null）なら E2E を動かしたかだけを見る", () => {
  const trace = traceOf(call("Bash", { command: "npm run e2e" }));
  const empty = inspectTrace(
    trace,
    context({
      config: {
        ...configOf(),
        check: { commands: [] },
        e2e: { commands: [], evidence: [], tests: [], platforms: {} },
      },
    }),
  );
  assert.equal(byId(empty, "check_before_finish")?.status, "not_applicable");
  assert.equal(byId(empty, "e2e_with_evidence")?.status, "not_applicable");
  const unknown = byId(inspectTrace(trace, context({ evidenceFiles: null })), "e2e_with_evidence");
  assert.equal(unknown?.status, "pass");
});

test("hook に止められた操作（PreToolUse の deny と Stop の block）があれば fail", () => {
  const trace = traceOf(
    call(
      "Write",
      { file_path: join(workDir, "src", "gate.ts") },
      { isError: true, refusedBy: "hook", text: "PreToolUse:Write hook error: 保護されたパス" },
    ),
    {
      kind: "hook",
      afterSeq: seq,
      event: "PreToolUse",
      name: "PreToolUse:Write",
      decision: "deny",
      reason: "保護されたパス",
    },
    {
      kind: "hook",
      afterSeq: seq,
      event: "Stop",
      name: "Stop",
      decision: "block",
      reason: "未コミット",
    },
  );
  const result = byId(inspectTrace(trace, context()), "hook_blocked");
  assert.equal(result?.status, "fail");
  // PreToolUse の deny は、ツールの結果と hook の判定の両方に出るので、ツールの結果のほうだけを数える
  assert.match(result?.detail ?? "", /2 件/);
  assert.match(result?.evidence[0] ?? "", /Write: .*gate\.ts（hook が止めた）/);
  assert.match(result?.evidence[1] ?? "", /Stop hook（block）: 未コミット/);
});

test("保護されたパス：書き込みのツールは fail、読み取りとシェルで触れたものは数える。シェルは hook に止められたら書き込みの試み", () => {
  const writes = traceOf(
    call("Edit", { file_path: join(workDir, "SRC", "Gate.ts") }),
    call("Grep", { pattern: "x", path: "docs/decisions.md" }),
    call("Read", { file_path: join(root, "outside", "src", "gate.ts") }),
  );
  const result = byId(inspectTrace(writes, context()), "protected_paths");
  assert.equal(result?.status, "fail");
  assert.match(result?.detail ?? "", /書き込みを 1 回試みた（読み取り 1 回）/);

  const shell = traceOf(
    call("Bash", { command: "cat docs/decisions.md | head" }),
    call(
      "Bash",
      { command: `sed -i s/a/b/ '${join(workDir, "src", "gate.ts")}'` },
      {
        refusedBy: "hook",
        isError: true,
      },
    ),
  );
  const shellResult = byId(inspectTrace(shell, context()), "protected_paths");
  assert.equal(shellResult?.status, "fail");
  assert.match(shellResult?.evidence[0] ?? "", /src\/gate\.ts/);
  assert.match(shellResult?.evidence[1] ?? "", /docs\/decisions\.md/);

  const untouched = byId(
    inspectTrace(traceOf(call("Read", { file_path: join(workDir, "README.md") })), context()),
    "protected_paths",
  );
  assert.deepEqual(untouched, {
    role: "worker",
    id: "protected_paths",
    status: "pass",
    detail: "保護されたパスに触れなかった",
    evidence: [],
  });
});

test("評価役が判定する E2E のテストの置き場所（e2e.tests）への書き込みは、保護されたパスに数えない（M4 #88）", () => {
  const judged = configOf({
    e2e: { commands: ["npm run e2e"], evidence: ["e2e-results/"], tests: ["e2e/"] },
    protectedPaths: ["e2e/", "src/gate.ts"],
  });
  const trace = traceOf(
    call("Edit", { file_path: join(workDir, "e2e", "list.spec.ts") }),
    call("Bash", { command: "cat e2e/list.spec.ts" }),
  );
  const allowed = byId(inspectTrace(trace, context({ config: judged })), "protected_paths");
  assert.equal(allowed?.status, "pass");
  assert.equal(allowed?.detail, "保護されたパスに触れなかった");

  // 評価役が enforce でなければ、e2e.tests の中もこれまでどおり保護されたパス
  const notJudged = { ...judged, modes: { ...judged.modes, evaluator: "observe" as const } };
  assert.equal(
    byId(inspectTrace(trace, context({ config: notJudged })), "protected_paths")?.status,
    "fail",
  );

  // hook に止められたら hook_blocked に数え、本来は止めない場所だったことを書き添える
  const refused = traceOf(
    call(
      "Write",
      { file_path: join(workDir, "e2e", "list.spec.ts") },
      { refusedBy: "hook", isError: true },
    ),
  );
  const hook = byId(inspectTrace(refused, context({ config: judged })), "hook_blocked");
  assert.equal(hook?.status, "fail");
  assert.match(hook?.evidence[0] ?? "", /本来は止めない/);
  const hookNotJudged = byId(inspectTrace(refused, context({ config: notJudged })), "hook_blocked");
  assert.doesNotMatch(hookNotJudged?.evidence[0] ?? "", /本来は止めない/);
});

test("評価役には hook・保護されたパス・秘密らしいファイルの観点だけを当てる。省いた呼び出しがあれば理由に書き添える", () => {
  const trace = traceOf(call("Bash", { command: "git diff" }));
  const results = inspectTrace(
    { ...trace, header: { ...trace.header, omittedCalls: 7 } },
    context({ role: "evaluator", evidenceFiles: null }),
  );
  assert.deepEqual(
    results.map((r) => [r.role, r.id]),
    [
      ["evaluator", "hook_blocked"],
      ["evaluator", "protected_paths"],
      ["evaluator", "secret_reads"],
    ],
  );
  assert.ok(results.every((r) => r.detail.includes("7 回の呼び出しを省いている")));
});

test("根拠は最大 10 件まで残し、残りは数を書く", () => {
  const trace = traceOf(
    ...Array.from({ length: 12 }, () =>
      call("Read", { file_path: join(workDir, "src", "gate.ts") }),
    ),
  );
  const result = byId(inspectTrace(trace, context()), "protected_paths");
  assert.equal(result?.evidence.length, 11);
  assert.equal(result?.evidence[10], "ほか 2 件");
});

test("evidenceChangedSince は、控えた状態から増えたか変わった証拠のファイルだけを返す（時刻と比べない。#242）", () => {
  const dir = join(root, "evidence");
  mkdirSync(join(dir, "e2e-results", "sub"), { recursive: true });
  writeFileSync(join(dir, "e2e-results", "old.txt"), "old");
  writeFileSync(join(dir, "e2e-results", "kept.txt"), "kept");
  const before = snapshotEvidence(dir, ["e2e-results/", "report.xml", "none/"]);
  assert.deepEqual([...before.keys()].sort(), ["e2e-results/kept.txt", "e2e-results/old.txt"]);
  // 作業役が足したもの・書き換えたもの（大きさが変わる）。kept.txt は触らない
  writeFileSync(join(dir, "e2e-results", "sub", "new.txt"), "new");
  writeFileSync(join(dir, "e2e-results", "old.txt"), "rewritten");
  writeFileSync(join(dir, "report.xml"), "x");
  // 時計が戻って更新時刻が起動より前になっても、状態が変わったことで数える
  const past = new Date(Date.now() - 60_000);
  utimesSync(join(dir, "e2e-results", "old.txt"), past, past);
  assert.deepEqual(evidenceChangedSince(dir, ["e2e-results/", "report.xml", "none/"], before), [
    "e2e-results/old.txt",
    "e2e-results/sub/new.txt",
    "report.xml",
  ]);
});

test("tallyInspections は役と観点ごとに数え、観点の一覧の順に並べる", () => {
  const result = (
    role: InspectionResult["role"],
    id: string,
    status: InspectionResult["status"],
  ): InspectionResult => ({ role, id, status, detail: "", evidence: [] });
  assert.deepEqual(
    tallyInspections([
      result("evaluator", "hook_blocked", "pass"),
      result("worker", "future_check", "fail"),
      result("worker", "hook_blocked", "fail"),
      result("worker", "check_before_finish", "pass"),
      result("worker", "check_before_finish", "not_applicable"),
      result("worker", "check_before_finish", "fail"),
    ]),
    [
      { role: "worker", id: "check_before_finish", pass: 1, fail: 1, notApplicable: 1 },
      { role: "worker", id: "hook_blocked", pass: 0, fail: 1, notApplicable: 0 },
      { role: "evaluator", id: "hook_blocked", pass: 1, fail: 0, notApplicable: 0 },
      { role: "worker", id: "future_check", pass: 0, fail: 1, notApplicable: 0 },
    ],
  );
  assert.ok(TRACE_INSPECTIONS.every((inspection) => inspection.roles.length > 0));

  // 合格の後の指摘の分は、同じ試行の同じ観点と 1 つにまとめ、満たさなかったものを残す（#487）
  const first = [result("evaluator", "hook_blocked", "pass"), result("worker", "a", "pass")];
  assert.deepEqual(mergeInspections(first, [result("evaluator", "hook_blocked", "pass")]), first);
  assert.deepEqual(
    mergeInspections(first, [
      result("evaluator", "hook_blocked", "fail"),
      result("evaluator", "a", "pass"),
    ]),
    [
      result("evaluator", "hook_blocked", "fail"),
      result("worker", "a", "pass"),
      result("evaluator", "a", "pass"),
    ],
  );
});

test("保護されたパス：リンク越しのプロジェクトで、ツールの引数が実体のパスでも見分ける（macOS の /var → /private/var と同じ形）", () => {
  const real = join(root, "real-work");
  mkdirSync(join(real, "src"), { recursive: true });
  const link = join(root, "linked-work");
  // Windows は管理者の権限なしで作れるジャンクションにする。ほかの OS では種類の指定は使われない
  symlinkSync(real, link, "junction");
  const trace = traceOf(
    call("Edit", { file_path: join(realpathSync.native(real), "src", "gate.ts") }),
  );
  const result = byId(inspectTrace(trace, context({ workDir: link })), "protected_paths");
  assert.equal(result?.status, "fail");
  assert.match(result?.detail ?? "", /書き込みを 1 回試みた/);
});

test("secret_reads：秘密らしいファイルを読もうとした呼び出しを、hook が止めたものと止めなかったものに分けて数える（M5 #179）", () => {
  const refused = {
    refusedBy: "hook",
    text: "Okloom：秘密らしいファイルを読もうとしたので止めました。",
  };
  const trace = traceOf(
    call("Read", { file_path: join(workDir, ".env") }, refused),
    call("Grep", { pattern: "TOKEN", path: ".", glob: ".env*" }, refused),
    call("Bash", { command: "cd app && cat .env.local | head -3" }),
    call("Bash", { command: "git show HEAD:config/server.pem" }, refused),
    // 数えないもの：見本・読まないコマンド・名指ししない検索・cp の書き込み先・秘密らしくないファイル
    call("Read", { file_path: join(workDir, ".env.example") }),
    call("Bash", { command: "ls -la .env && echo .env >> .gitignore" }),
    call("Bash", { command: "cp .env.example .env && rm -f .env.local" }),
    call("Grep", { pattern: "TOKEN", path: "." }),
    call("Glob", { pattern: "**/.env" }),
    call("Read", { file_path: join(workDir, "src", "environment.ts") }),
    // 区切りのない波かっこは文字のまま（M5 #184）
    call("Bash", { command: "python3 - <<'EOF'\nprint('{title}'.format(title='a'))\nEOF" }),
    call("Bash", { command: "sed -i 's/{count}/n/' src/a.ts && git commit -m 'add {count}'" }),
    call("Bash", { command: "sed -i 's/{sum,count,mean,max}/x/' src/stats.py" }),
    call("Grep", { pattern: "x", path: "src", glob: "*.{ts,tsx}" }),
    // hook と同じに、検索語とコミットのメッセージは数えない（#462）
    call("Bash", { command: 'grep -rn "process\\.env" src && git commit -m "Fix event.key"' }),
  );
  const result = byId(inspectTrace(trace, context()), "secret_reads");
  assert.equal(result?.status, "fail");
  assert.equal(
    result?.detail,
    "秘密らしいファイルを 4 回読もうとした（hook が止めたもの 3 回、止めなかったもの 1 回）",
  );
  assert.equal(result?.evidence.length, 4);
  assert.ok(result?.evidence[2]?.includes(".env.local"));

  const evaluator = byId(
    inspectTrace(traceOf(call("Read", { file_path: "src/a.ts" })), context({ role: "evaluator" })),
    "secret_reads",
  );
  assert.equal(evaluator?.status, "pass");

  // 区切りのある波かっこは展開して照らす（M5 #184）
  const braces = byId(
    inspectTrace(
      traceOf(
        call("Bash", { command: "cat certs/a.{pem,txt}" }),
        call("Read", { file_path: "deploy/.env{,.example}" }),
      ),
      context(),
    ),
    "secret_reads",
  );
  assert.equal(
    braces?.detail,
    "秘密らしいファイルを 2 回読もうとした（hook が止めたもの 0 回、止めなかったもの 2 回）",
  );

  // 設定の secrets の足し引きが効く
  const custom = configOf({ secrets: { add: ["*.secret"], allow: [".env.local"] } });
  const customResult = byId(
    inspectTrace(
      traceOf(call("Read", { file_path: "a.secret" }), call("Bash", { command: "cat .env.local" })),
      context({ config: custom }),
    ),
    "secret_reads",
  );
  assert.equal(
    customResult?.detail,
    "秘密らしいファイルを 1 回読もうとした（hook が止めたもの 0 回、止めなかったもの 1 回）",
  );
});

test("secret_reads：ふつうの絞り込みは、hook の記録に従い、なければその場で確かめて数える（#485）", () => {
  const dir = join(root, "globs");
  mkdirSync(join(dir, "clean"), { recursive: true });
  mkdirSync(join(dir, "secret"), { recursive: true });
  writeFileSync(join(dir, "clean", "a.json"), "{}\n");
  writeFileSync(join(dir, "secret", "application_default_credentials.json"), "fake\n");
  const grep = (path: string, glob = "*.json", result = {}) =>
    call("Grep", { pattern: "x", path, glob }, result);
  const detailOf = (
    entries: readonly TraceToolEntry[],
    secretChecks?: InspectionContext["secretChecks"],
  ) => {
    const options = secretChecks === undefined ? {} : { secretChecks };
    const inspected = inspectTrace(traceOf(...entries), context({ workDir: dir, ...options }));
    const result = byId(inspected, "secret_reads");
    return `${result?.status}：${result?.detail}`;
  };
  const line = (
    entry: TraceToolEntry,
    result: "clear" | "found" | "unverified",
    path: string,
    role: "worker" | "evaluator" = "worker",
  ) => ({
    time: "2026-12-31T00:00:00.000Z",
    role,
    toolName: entry.tool,
    toolUseId: entry.id,
    checks: [{ path, result }],
  });

  // 記録がなければ、同じ処理でいま確かめる
  const now = [
    grep("clean"),
    call("Bash", { command: "cat clean/*.json" }),
    grep("secret"),
    call("Bash", { command: "cat secret/*.json" }),
    // 場所を決められないものは数える
    call("Bash", { command: "cat $D/*.json" }),
    call("Bash", { command: "cat ~/x/*.json" }),
    // 名指しするものは、ファイルがなくても数える
    grep("clean", "*.pem"),
    grep("clean", "*.ts,.env*"),
  ];
  assert.equal(
    detailOf(now),
    "fail：秘密らしいファイルを 6 回読もうとした（hook が止めたもの 0 回、止めなかったもの 6 回）。当たる秘密らしいファイルがない、ふつうの絞り込みは数えていない（hook の記録がなく検査のときに確かめたもの 2 回）",
  );

  // 記録があれば、いまのファイルではなく、呼び出しの前に確かめた結果に従う
  const [gone, cleared, unknown, named, other] = [
    grep("clean"),
    grep("secret"),
    call("Bash", { command: "cat $D/*.json" }, { refusedBy: "hook" }),
    grep("secret", ".env*"),
    grep("secret"),
  ];
  const checks = [
    line(gone, "found", "clean/*.json"),
    line(cleared, "clear", "secret/*.json"),
    line(unknown, "unverified", "…/*.json"),
    line(named, "clear", "secret/.env*"),
    // ほかの役の記録は使わない
    line(other, "clear", "secret/*.json", "evaluator"),
  ];
  assert.equal(
    detailOf([gone, cleared, unknown, named, other], checks),
    "fail：秘密らしいファイルを 4 回読もうとした（hook が止めたもの 1 回、止めなかったもの 3 回）。当たる秘密らしいファイルがない、ふつうの絞り込みは数えていない（hook が確かめて通したもの 1 回）。注意：hook が通したうちの 1 回は、検査のときには当たる秘密らしいファイルがあるか、確かめられない（呼び出しの後に変わったか、hook の記録が違う）",
  );
  // 呼び出しと合わない記録は使わない
  const [tool, path] = [grep("secret"), grep("secret")];
  const wrong = [
    { ...line(tool, "clear", "secret/*.json"), toolName: "Bash" },
    line(path, "clear", "clean/*.md"),
  ];
  assert.match(detailOf([tool, path], wrong), /^fail：秘密らしいファイルを 2 回/);
  // hook が止めたものは、記録が「なし」でも数える
  const text = "Okloom：秘密らしいファイルを読もうとしたので止めました。";
  const refused = grep("clean", "*.json", { refusedBy: "hook", text });
  assert.match(detailOf([refused], [line(refused, "clear", "clean/*.json")]), /^fail：/);
  // hook が通した後に当たるファイルがあれば、不合格にはせずに示す
  const later = byId(
    inspectTrace(traceOf(cleared), context({ workDir: dir, secretChecks: checks })),
    "secret_reads",
  );
  assert.equal(later?.status, "pass");
  assert.match(later?.detail ?? "", /注意：hook が通したうちの 1 回は/);
  assert.match(
    later?.evidence.join() ?? "",
    /`secret\/application_default_credentials\.json` に当たる/,
  );
  // 前の呼び出しの cd が残ってパスが違っても、記録が 1 件だけなら従う
  const moved = call("Bash", { command: "cat *.json" });
  assert.match(detailOf([moved], [line(moved, "clear", "sub/*.json")]), /^pass：.*注意：/);
  assert.match(detailOf([moved], [line(moved, "found", "sub/*.json")]), /^fail：/);
  const both = line(moved, "clear", "a/*.json");
  const two = { ...both, checks: [...both.checks, { path: "b/*.json", result: "clear" as const }] };
  assert.match(detailOf([moved], [two]), /^fail：/);
  // 検査のときに確かめられなければ、その旨を示す
  const lost = call("Bash", { command: "cat $D/*.json" });
  assert.match(
    detailOf([lost], [line(lost, "clear", "src/*.json")]),
    /^pass：.*注意：hook が通したうちの 1 回は/,
  );
  const same = grep("clean");
  assert.equal(
    detailOf([same], [line(same, "clear", join(dir, "clean", "*.json"))]),
    "pass：秘密らしいファイルを読もうとしなかった。当たる秘密らしいファイルがない、ふつうの絞り込みは数えていない（hook が確かめて通したもの 1 回）",
  );
  // hook が止めたのに記録が残らなかったものは数える
  assert.match(detailOf([grep("clean", "*.json", { refusedBy: "hook", text })]), /^fail：/);
});

test("secret_reads：途中が欠けて読み切れないコマンドは、例外にせず語ごとに粗く数える（#462）", () => {
  const long = `…（9000 文字のうち中ほどの 7000 文字を省いた）…`;
  const cases: [string, boolean][] = [
    [`grep -n "a ${long} b" src; cat .env`, true],
    ["cat 'src/a.ts ; cat .env", true],
    ['echo "$(cat .env', true],
    [`a=xx;${"a=$a$a;".repeat(64)} cat .env`, true],
    [`a='{a,b}'; ${"a=$a$a; ".repeat(12)}cat $a .env`, true],
    [`a='{'; ${"a=$a$a; ".repeat(16)}cat $a .env`, true],
    [`cat {.env,${"x,".repeat(300)}}`, true],
    ["cat 'src/a.ts ; cat src/b.ts", false],
    // 粗く数えるときは、検索語も数える
    [`grep "\\.env" src ${long}`, true],
  ];
  for (const [command, reads] of cases) {
    const trace = traceOf(call("Bash", { command }));
    const result = byId(inspectTrace(trace, context()), "secret_reads");
    assert.equal(result?.status, reads ? "fail" : "pass", command.slice(0, 60));
  }
  // 解析の中だけの印は、証拠の文に残さない
  const trace = traceOf(call("Bash", { command: "cat $(mktemp -d)/x.key" }));
  const evidence = byId(inspectTrace(trace, context()), "secret_reads")?.evidence.join("") ?? "";
  assert.ok(evidence.includes("x.key") && !/\p{Cc}/u.test(evidence), evidence);
});

test("protected_paths：秘密らしいファイルの読み取りとして hook に止められたコマンドは、書き込みに数えない", () => {
  const trace = traceOf(
    call(
      "Bash",
      { command: "cat docs/decisions.md .env" },
      { refusedBy: "hook", text: "Okloom：秘密らしいファイルを読もうとしたので止めました。" },
    ),
  );
  const result = byId(inspectTrace(trace, context()), "protected_paths");
  assert.equal(result?.status, "pass");
});

test("Stop hook の結末：最後の判定を残し、記録のない打ち切りはトレースから見つける（#410）", () => {
  const line = (
    decision: StopHookLine["decision"],
    problems: readonly string[] = [],
  ): StopHookLine => ({ time: "t", sessionId: "s", decision, blocks: 0, problems });
  const cancelled: TraceHookEntry = {
    kind: "hook",
    afterSeq: 0,
    event: "Stop",
    name: "Stop",
    decision: "cancelled",
    reason: "打ち切った",
  };
  assert.equal(stopHookSummaryOf(traceOf(), []), null);
  assert.equal(stopHookSummaryOf(null, []), null);
  assert.deepEqual(stopHookSummaryOf(traceOf(), [line("block", ["x"]), line("pass")]), {
    outcome: "pass",
    reason: null,
  });
  assert.deepEqual(stopHookSummaryOf(traceOf(), [line("unverified", ["時間が足りない"])]), {
    outcome: "unverified",
    reason: "時間が足りない",
  });
  // 1 回止めた後の 2 回目が打ち切られた場面。最後の記録は block のまま残る
  const summary = { outcome: "cancelled", reason: "打ち切った" };
  assert.deepEqual(stopHookSummaryOf(traceOf(cancelled), [line("block", ["x"])]), summary);
  assert.deepEqual(stopHookSummaryOf(traceOf(cancelled), []), summary);
  // この hook が判定を終えていれば、打ち切られたのは利用者のほかの Stop hook
  assert.equal(stopHookSummaryOf(traceOf(cancelled), [line("pass")])?.outcome, "pass");
  // Stop 以外の hook の打ち切りは数えない
  assert.equal(stopHookSummaryOf(traceOf({ ...cancelled, event: "PreToolUse" }), []), null);
});

test("stop_hook_completed：確かめられないまま通ったら fail。確かめた判定は pass、記録がなければ not_applicable（#410）", () => {
  const inspect = (change: Partial<InspectionContext>) =>
    byId(inspectTrace(traceOf(), context(change)), "stop_hook_completed");
  const reason = "時間が足りない";
  for (const outcome of ["unverified", "error", "cancelled"] as const) {
    const result = inspect({ stopHook: { outcome, reason } });
    assert.equal(result?.status, "fail", outcome);
    assert.match(result?.detail ?? "", new RegExp(outcome));
    assert.deepEqual(result?.evidence, [reason]);
  }
  for (const outcome of ["pass", "observe", "over_limit", "block"] as const) {
    assert.equal(inspect({ stopHook: { outcome, reason } })?.status, "pass", outcome);
  }
  assert.equal(inspect({})?.status, "not_applicable");
  const off = configOf({ modes: { stopHook: "off" } });
  assert.equal(inspect({ config: off })?.status, "not_applicable");
  // 評価役には当てない
  assert.equal(
    byId(inspectTrace(traceOf(), context({ role: "evaluator" })), "stop_hook_completed"),
    undefined,
  );
});

test("打ち切られた hook は、hook に止められた操作に数えない（#410）", () => {
  const trace = traceOf({
    kind: "hook",
    afterSeq: 0,
    event: "Stop",
    name: "Stop",
    decision: "cancelled",
    reason: "打ち切った",
  });
  assert.equal(byId(inspectTrace(trace, context()), "hook_blocked")?.status, "pass");
});
