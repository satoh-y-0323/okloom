/**
 * ビルドした CLI（dist/okloom.js）で、監査ログ（audit.ts。decisions.md「M7 #228」）を通す。`okloom run` の終わりに、
 * 取り込んだ Issue と書き手・作業役と評価役が読んだ・書いたファイル（パスだけ）とコマンド・hook が止めた操作・
 * ゲートと評価役の判定・PR・自動マージ・GitHub でマージした人が残ること、人の承認（レビュー・マージ）を
 * `okloom audit sync` が GitHub から拾うこと、緊急停止と再開が残ること、秘密と個人情報が伏せてあること、
 * `okloom audit verify` が途中の書き換え・削除と（控えたハッシュがあれば）末尾の削除を見つけること、
 * `okloom audit show` が期間・Issue・PR で絞れることを確かめる。やり直しのある実行では、作業役のトレースの検査
 * （M4 #117）が試行ごとの変更の有無で決まることも、同じ実行の記録で確かめる。
 * GitHub は偽の gh、claude は偽の claude（PreToolUse hook は本物のプラグインを動かす）、リモートは一時ディレクトリの
 * bare リポジトリ。本物の GitHub と claude には触れない。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { type AuditLine, auditFileOf, hashOf } from "./audit.ts";
import { readRunRecords, runsDirOf } from "./records.ts";
import { describeRun, cliEntry as entry, fakeLogs, runCli } from "./testing/cli-run.ts";
import type { FakeRun } from "./testing/fake-claude.ts";
import type { FakeGhIssue, FakeGhState } from "./testing/fake-gh.ts";
import { MERGE_SAFETY_TIMEOUT_MS } from "./testing/merge-timing.ts";
import { readTraceFile } from "./trace.ts";

const fakeClaude = fileURLToPath(new URL("./testing/fake-claude.ts", import.meta.url));
const fakeGh = fileURLToPath(new URL("./testing/fake-gh.ts", import.meta.url));
const pluginDir = fileURLToPath(new URL("../../../plugin", import.meta.url));
const workDir = mkdtempSync(join(tmpdir(), "okloom-audit-e2e-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

const { NODE_TEST_CONTEXT: _, ...baseEnv } = process.env;

/** 名前が秘密らしい環境変数の値。監査ログに出てはいけない */
const ENV_SECRET = "s3cr3t-value-for-audit-e2e";
/** 形で見分ける秘密（GitHub のトークンの形） */
const TOKEN = `ghp_${"a".repeat(36)}`;

/**
 * 前準備の git。失敗したら、終了コード・シグナル・標準出力・エラー出力（`GIT_TRACE` の行を含む）と作業ディレクトリの
 * 中身を失敗の文に載せる（Issue #301）。git は失敗の理由を必ずエラー出力に書くので、Windows で終了コード 1 なのに
 * 理由がないときは、外から止められた（TerminateProcess は終了コード 1 を付け、シグナルを残さない）見込みが高い
 */
function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TRACE: "1" },
  });
  if (result.status !== 0) {
    const reasons = result.stderr
      .split("\n")
      .filter((line) => /^(fatal|error|warning):/.test(line));
    const note =
      process.platform === "win32" && result.status === 1 && reasons.length === 0
        ? {
            見込み:
              "git は理由を書かずに終了コード 1 で終わった。Windows では、ほかのプロセスに止められたときの終わり方（TerminateProcess）と同じ。test-results/process-log/ の kill の行で、この時刻にこの PID を止めたテストがないかを確かめる",
          }
        : {};
    assert.fail(
      describeRun({
        command: `git ${args.join(" ")}（PID ${result.pid}）`,
        result,
        extra: { 作業ディレクトリ: describeDir(cwd), ...note },
      }),
    );
  }
  return result.stdout.trim();
}

function describeDir(dir: string): string {
  if (!existsSync(dir)) return `${dir}: ない`;
  return `${dir}: ${readdirSync(dir).join(", ") || "（空）"}`;
}

function identity(repo: string): void {
  git(["config", "user.name", "okloom-test"], repo);
  git(["config", "user.email", "okloom-test@example.invalid"], repo);
  git(["config", "commit.gpgsign", "false"], repo);
}

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

const config = {
  version: 1,
  check: { commands: ["node check.mjs"] },
  e2e: { commands: ["node e2e.mjs"], evidence: ["evidence/"] },
  protectedPaths: ["check.mjs", "e2e.mjs"],
  issueLabels: ["okloom", "example:app"],
  approval: { maxChangedFiles: 5, maxChangedLines: 50, escalateLabels: ["security"] },
};

const CHECK = `import { readFileSync } from "node:fs";
console.log("check: " + readFileSync("src/value.txt", "utf8").trim());
`;
const E2E = `import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
mkdirSync("evidence", { recursive: true });
writeFileSync("evidence/result.txt", readFileSync("src/value.txt", "utf8"));
`;

const BODY =
  "### ゴール\n\nvalue を ok にする\n\n### 理由\n\n使う人がいるため\n\n### 完了条件\n\n- src/value.txt が ok になっている\n";

const issue = (number: number): FakeGhIssue => ({
  number,
  // 題名の個人情報（メールアドレス）は監査ログで伏せる
  title: `value を ok にする（連絡先 reporter@example.com）`,
  body: BODY,
  labels: ["okloom", "example:app"],
  bodyEditors: ["alice"],
});

function fixture(name: string, { e2e = "node e2e.mjs" }: { readonly e2e?: string } = {}) {
  const dir = join(workDir, name);
  const seed = join(dir, "seed");
  const remote = join(dir, "remote.git");
  const user = join(dir, "user");
  mkdirSync(seed, { recursive: true });
  git(["init", "--quiet", "--initial-branch=main"], seed);
  identity(seed);
  write(seed, {
    "README.md": "# repo\n",
    "app/.okloom/config.json": `${JSON.stringify({ ...config, e2e: { ...config.e2e, commands: [e2e] } }, null, 2)}\n`,
    "app/.gitignore": "evidence/\n",
    "app/check.mjs": CHECK,
    "app/e2e.mjs": E2E,
    "app/src/value.txt": "base\n",
    "app/src/old.txt": "old\n",
  });
  git(["add", "-A"], seed);
  git(["commit", "--quiet", "-m", "init"], seed);
  git(["clone", "--quiet", "--bare", seed, remote], dir);
  git(["clone", "--quiet", remote, user], dir);
  identity(user);
  const ghState = join(dir, "gh-state.json");
  const scriptPath = join(dir, "claude-script.json");
  const env = {
    ...baseEnv,
    OKLOOM_HOME: join(dir, "home"),
    OKLOOM_GH: fakeGh,
    OKLOOM_FAKE_GH_STATE: ghState,
    OKLOOM_CLAUDE: fakeClaude,
    OKLOOM_FAKE_CLAUDE_SCRIPT: scriptPath,
    OKLOOM_PLUGIN_DIR: pluginDir,
    OKLOOM_MERGE_POLL_MS: "20",
    OKLOOM_MERGE_TIMEOUT_MS: MERGE_SAFETY_TIMEOUT_MS,
    OKLOOM_AUDIT_TEST_API_TOKEN: ENV_SECRET,
  };
  return {
    user,
    gh(state: Omit<FakeGhState, "labels">): void {
      const labels = ["okloom", "example:app", "security"].map((n) => ({ name: n }));
      writeFileSync(ghState, JSON.stringify({ labels, ...state }));
    },
    state: (): FakeGhState => JSON.parse(readFileSync(ghState, "utf8")) as FakeGhState,
    setState: (state: FakeGhState): void => writeFileSync(ghState, JSON.stringify(state)),
    okloom(args: readonly string[], runs: FakeRun[] = []) {
      writeFileSync(scriptPath, JSON.stringify({ runs }));
      rmSync(`${scriptPath}.calls.jsonl`, { force: true });
      return runCli(args, {
        cwd: join(user, "app"),
        logs: fakeLogs({ ghState, script: scriptPath }),
        env,
      });
    },
    auditFile: (): string => auditFileOf(user),
    lines: (): AuditLine[] =>
      readFileSync(auditFileOf(user), "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as AuditLine),
  };
}

const worker: FakeRun = {
  expect: { agent: "okloom:worker" },
  preToolUseHook: true,
  trace: [
    { tool: "Read", input: { file_path: "src/value.txt" } },
    { tool: "Grep", input: { pattern: "value", path: "src" } },
    { tool: "Write", input: { file_path: "src/value.txt", content: "ok\n" } },
    // 保護されたパスの書き換えは PreToolUse hook が止める
    { tool: "Edit", input: { file_path: "check.mjs", old_string: "a", new_string: "b" } },
    { tool: "Bash", input: { command: `node check.mjs && echo ${TOKEN}` } },
    { tool: "Bash", input: { command: `echo ${ENV_SECRET} owner@example.com` } },
    // Write・Edit を使わずに書く・消す（監査ログの「書く」には入らないが、変えたファイルには入る。M7 #269）
    { tool: "Bash", input: { command: "cat > src/extra.txt <<'EOF'\nextra\nEOF" } },
    { tool: "Bash", input: { command: "git rm --quiet src/old.txt" } },
  ],
  writeFiles: { "src/value.txt": "ok\n", "src/extra.txt": "extra\n" },
  commands: [
    ["git", "rm", "--quiet", "src/old.txt"],
    ["git", "add", "-A"],
    ["git", "commit", "--quiet", "-m", "value を ok"],
  ],
  result: "value を ok にしました",
  costUsd: 0.5,
};

const evaluator: FakeRun = {
  expect: { agent: "okloom:evaluator" },
  preToolUseHook: true,
  trace: [
    { tool: "Read", input: { file_path: "src/value.txt" } },
    { tool: "Bash", input: { command: "git diff HEAD~1" } },
  ],
  structuredOutput: {
    criteria: [{ index: 1, result: "pass", reason: "ok", evidence: ["src/value.txt"] }],
    concerns: [],
    summary: "完了条件を満たしている",
  },
  result: "判定しました",
  costUsd: 0.25,
};

type Data = Record<string, unknown>;
const data = (line: AuditLine | undefined): Data => (line?.event.data ?? {}) as Data;

test("okloom run の終わりに、取り込み・試行・結末・自動マージ・GitHub のマージを残し、秘密と個人情報を伏せる。okloom audit verify が途中の書き換え・削除と、控えたハッシュより後の末尾の削除を見つける", () => {
  assert.ok(existsSync(entry), `${entry} がありません。先に npm run build を実行してください`);
  const f = fixture("run");
  f.gh({ issues: [issue(1)], permissions: { alice: "write" } });

  const run = f.okloom(["run"], [worker, evaluator]);
  assert.equal(run.status, 0, run.detail);
  assert.match(run.stdout, /PR をマージしました/, run.detail);
  assert.doesNotMatch(run.stderr, /監査ログ/, run.detail);

  const lines = f.lines();
  const types = lines.map((l) => l.event.type);
  for (const type of ["run_started", "attempt", "run_finished", "merge", "pr_merged"]) {
    assert.ok(types.includes(type as AuditLine["event"]["type"]), `${type} がありません: ${types}`);
  }
  const byType = (type: string) => lines.find((l) => l.event.type === type);

  // 取り込んだ Issue と書き手
  const started = byType("run_started");
  assert.equal(started?.event.issue, 1);
  assert.deepEqual(started?.event.actor, { kind: "okloom" });
  assert.deepEqual(data(started).writers, { author: "maintainer", editors: ["alice"] });

  // 作業役と評価役が読んだ・書いたファイル（パスだけ）とコマンド、hook が止めた操作、ゲートと評価役の判定
  const attempt = data(byType("attempt"));
  const workerActivity = (attempt.worker as Data).activity as Data;
  assert.deepEqual(workerActivity.reads, ["src/value.txt"]);
  assert.deepEqual(workerActivity.writes, ["src/value.txt"]);
  assert.deepEqual(workerActivity.searches, ["value（src）"]);
  assert.equal((workerActivity.commands as string[]).length, 4);
  assert.match((workerActivity.commands as string[])[0] ?? "", /^node check\.mjs/);
  assert.deepEqual(workerActivity.refused, [{ tool: "Edit", target: "check.mjs", by: "hook" }]);
  const hooks = attempt.hooks as Data[];
  assert.ok(
    hooks.some(
      (h) =>
        h.hook === "PreToolUse" &&
        h.decision === "deny" &&
        h.role === "worker" &&
        (h.paths as string[]).includes("check.mjs"),
    ),
    JSON.stringify(hooks),
  );
  assert.equal((attempt.gate as Data).ok, true);
  const evaluated = attempt.evaluator as Data;
  assert.equal(evaluated.status, "pass");
  assert.deepEqual((evaluated.activity as Data).reads, ["src/value.txt"]);
  assert.deepEqual((evaluated.activity as Data).commands, ["git diff HEAD~1"]);
  // 試行のコミットで変わったファイル（ツールに関係なく、git の差分から。パスはリポジトリのルートから）
  const changes = (attempt.worker as Data).changes as Data;
  assert.equal(changes.from, (data(started).base as Data).commit);
  assert.deepEqual(changes.files, [
    { path: "app/src/extra.txt", status: "added" },
    { path: "app/src/old.txt", status: "deleted" },
    { path: "app/src/value.txt", status: "modified" },
  ]);
  assert.equal(changes.omitted, 0);
  assert.equal(changes.to, (attempt.worker as Data).commit);
  // ファイルの中身（Write の content）は載せない
  assert.doesNotMatch(JSON.stringify(attempt), /"content"/);

  // 結末・承認判定・自動マージ・GitHub でマージした人
  const finished = byType("run_finished");
  assert.equal(data(finished).status, "pr_created");
  assert.equal((data(finished).approval as Data).autoMerge, true);
  const pr = finished?.event.pr ?? "";
  assert.match(pr, /\/pull\/\d+$/);
  assert.equal(data(byType("merge")).status, "merged");
  const merged = byType("pr_merged");
  assert.equal(merged?.event.pr, pr);
  assert.deepEqual(merged?.event.actor, { kind: "github", login: "maintainer", type: "User" });

  // 秘密と個人情報は伏せる
  const text = readFileSync(f.auditFile(), "utf8");
  for (const leaked of [ENV_SECRET, TOKEN, "owner@example.com", "reporter@example.com"]) {
    assert.ok(!text.includes(leaked), `${leaked} が監査ログに残っています`);
  }
  // 秘密はトレースを作るときにも伏せてあり、個人情報（メールアドレス）は監査ログに書くときに伏せる
  assert.match(text, /\[REDACTED:OKLOOM_AUDIT_TEST_API_TOKEN\]/);
  assert.match(text, /echo \[REDACTED\]/);
  assert.match(text, /連絡先 \[REDACTED:email\]/);

  const verify = f.okloom(["audit", "verify"]);
  assert.equal(verify.status, 0, verify.detail);
  assert.match(verify.stdout, new RegExp(`行の数: ${lines.length}`), verify.detail);
  assert.match(verify.stdout, new RegExp(`最後のハッシュ: ${lines.at(-1)?.hash}`), verify.detail);

  // もう一度同期しても、同じ出来事は足さない
  const sync = f.okloom(["audit", "sync"]);
  assert.equal(sync.status, 0, sync.detail);
  assert.match(sync.stdout, /0 件を足しました/, sync.detail);
  assert.equal(f.lines().length, lines.length);

  // 表示の要約にも、変えたファイルの数を出す
  const table = f.okloom(["audit", "show", "--issue", "1"]);
  assert.equal(table.status, 0, table.detail);
  assert.match(
    table.stdout,
    /作業役 読む 1・書く 1・コマンド 4・変えたファイル 3（追加 1・変更 1・削除 1）/,
    table.detail,
  );

  // ここから：okloom audit verify が、書き換えと削除を見つける
  const file = f.auditFile();
  const original = readFileSync(file, "utf8");
  const rows = original.split("\n").filter((r) => r !== "");
  assert.ok(rows.length >= 4);
  const head = (JSON.parse(rows.at(-1) ?? "") as AuditLine).hash;

  // 途中の行の中身を書き換える
  const edited = JSON.parse(rows[1] ?? "") as AuditLine;
  const forged = { ...edited, event: { ...edited.event, time: "2000-01-01T00:00:00.000Z" } };
  writeFileSync(file, `${[rows[0], JSON.stringify(forged), ...rows.slice(2)].join("\n")}\n`);
  let checked = f.okloom(["audit", "verify"]);
  assert.equal(checked.status, 1, checked.detail);
  assert.match(checked.stdout, /2 行目: 中身から求めたハッシュと合いません/, checked.detail);

  // ハッシュも求め直して書き換えても、次の行とのつなぎが切れる
  const rehashed = { ...forged, hash: hashOf(forged) };
  writeFileSync(file, `${[rows[0], JSON.stringify(rehashed), ...rows.slice(2)].join("\n")}\n`);
  checked = f.okloom(["audit", "verify"]);
  assert.equal(checked.status, 1, checked.detail);
  assert.match(checked.stdout, /3 行目: 前の行のハッシュとつながっていません/, checked.detail);

  // 途中の行を消す
  writeFileSync(file, `${[rows[0], ...rows.slice(2)].join("\n")}\n`);
  checked = f.okloom(["audit", "verify"]);
  assert.equal(checked.status, 1, checked.detail);
  assert.match(checked.stdout, /2 行目: 番号が続いていません/, checked.detail);
  assert.match(checked.stdout, /前の行のハッシュとつながっていません/, checked.detail);

  // 末尾を消すと、つなぎだけでは見分けられないが、控えたハッシュと比べれば見つかる
  writeFileSync(file, `${rows.slice(0, -1).join("\n")}\n`);
  checked = f.okloom(["audit", "verify"]);
  assert.equal(checked.status, 0, checked.detail);
  checked = f.okloom(["audit", "verify", "--expect", head]);
  assert.equal(checked.status, 1, checked.detail);
  assert.match(checked.stdout, /控えたハッシュ .* が記録にありません/, checked.detail);

  // 元に戻せば、控えたハッシュも見つかる
  writeFileSync(file, original);
  checked = f.okloom(["audit", "verify", "--expect", head.slice(0, 16)]);
  assert.equal(checked.status, 0, checked.detail);
});

/** 本物の採点で見た形：長いヒアドキュメントで書き換え、同じコマンドの末尾で check と E2E を動かす（M4 #137） */
const heredocCommand = [
  "python - <<'EOF'",
  ...Array.from(
    { length: 100 },
    (_, i) => `s = s.replace("before ${i}", "after ${i} ${"x".repeat(30)}")`,
  ),
  "EOF",
  "node check.mjs && node e2e.mjs --quiet --report=evidence/result.txt 2>&1 | tail -3",
].join("\n");

test("やり直した試行：変えたファイルは前の試行の終わりからの差分だけを残す。トレースの検査は、ヒアドキュメントで書き換えて末尾で check と E2E を動かした回は pass、何も変えなかった回は not_applicable（M4 #137）", () => {
  const f = fixture("retry", { e2e: "node e2e.mjs --report=evidence/result.txt" });
  f.gh({ issues: [issue(4)], permissions: { alice: "write" } });
  const first: FakeRun = {
    expect: { agent: "okloom:worker" },
    trace: [
      { tool: "Bash", input: { command: heredocCommand }, result: "check: ok\n1 passed" },
      { tool: "Bash", input: { command: "git add -A && git commit -m '1 回目'" } },
    ],
    writeFiles: {
      "src/value.txt": "ok\n",
      "src/draft.txt": "draft\n",
      "evidence/result.txt": "ok\n",
    },
    commands: [
      ["git", "add", "-A"],
      ["git", "commit", "--quiet", "-m", "1 回目"],
    ],
    result: "1 回目",
    costUsd: 0.5,
  };
  const failing: FakeRun = {
    ...evaluator,
    structuredOutput: {
      criteria: [{ index: 1, result: "fail", reason: "下書きが残っている", evidence: [] }],
      concerns: [],
      summary: "下書きを消す",
    },
  };
  const second: FakeRun = {
    expect: { agent: "okloom:worker" },
    trace: [{ tool: "Bash", input: { command: "git rm --quiet src/draft.txt" } }],
    commands: [
      ["git", "rm", "--quiet", "src/draft.txt"],
      ["git", "commit", "--quiet", "-m", "2 回目"],
    ],
    result: "2 回目",
    costUsd: 0.5,
  };
  const unchanged: FakeRun = {
    expect: { agent: "okloom:worker" },
    trace: [{ tool: "Bash", input: { command: "git log --oneline -3" }, result: "" }],
    result: "直すところはありません",
    costUsd: 0.1,
  };
  const run = f.okloom(
    ["run", "--no-merge"],
    [first, failing, second, failing, unchanged, evaluator],
  );
  assert.equal(run.status, 0, run.detail);
  assert.match(run.stdout, /PR を作りました/, run.detail);

  // 監査ログ：試行ごとに変えたファイル
  const attempts = f.lines().filter((l) => l.event.type === "attempt");
  assert.equal(attempts.length, 3, JSON.stringify(attempts));
  const changesOf = (line: AuditLine | undefined): Data =>
    (data(line).worker as Data).changes as Data;
  const [one, two, three] = attempts.map(changesOf);
  assert.deepEqual(one?.files, [
    { path: "app/src/draft.txt", status: "added" },
    { path: "app/src/value.txt", status: "modified" },
  ]);
  // 2 回目は 1 回目の終わりの HEAD からの差分だけ（1 回目の変更は入らない）
  assert.equal(two?.from, one?.to);
  assert.deepEqual(two?.files, [{ path: "app/src/draft.txt", status: "deleted" }]);
  // 何も変えなかった 3 回目に、前の 2 回の変更は入らない
  assert.equal(three?.from, two?.to);
  assert.deepEqual(three?.files, []);

  // 実行記録：試行ごとのトレースの検査。確かめる変更がない回は not_applicable
  const { runs, skipped } = readRunRecords(runsDirOf(f.user));
  assert.deepEqual(skipped, []);
  const [loaded] = runs;
  assert.ok(loaded, run.detail);
  const inspected = ["check_before_finish", "e2e_with_evidence"];
  const statusOf = (attempt: number) =>
    loaded.run.attempts[attempt - 1]?.inspections
      .filter((i) => i.role === "worker" && inspected.includes(i.id))
      .map((i) => [i.id, i.status]);
  assert.deepEqual(
    statusOf(1),
    inspected.map((id) => [id, "pass"]),
    "ヒアドキュメントで書き換え、末尾で check と E2E を動かした回",
  );
  assert.deepEqual(
    statusOf(3),
    inspected.map((id) => [id, "not_applicable"]),
    "何も変えなかった回",
  );

  // トレースはヒアドキュメントの中身を残さず、末尾の check と E2E を残す
  const trace = readTraceFile(join(loaded.dir, "worker-1.trace.jsonl"));
  assert.ok(trace.ok, trace.ok ? "" : trace.reason);
  const call = trace.trace.entries.find((e) => e.kind === "tool");
  const command = call?.kind === "tool" ? String(call.input.command) : "";
  assert.match(command, /ヒアドキュメントの中身 100 行を省いた/);
  assert.match(command, /node check\.mjs && node e2e\.mjs --quiet/);
  assert.doesNotMatch(command, /before 0/);
});

test("人の承認（レビュー・ラベル・マージ）を okloom audit sync が拾い、緊急停止と再開も残り、show で絞れる", () => {
  const f = fixture("human");
  f.gh({ issues: [issue(2)], permissions: { alice: "write" } });

  const run = f.okloom(["run", "--no-merge"], [worker, evaluator]);
  assert.equal(run.status, 0, run.detail);
  const before = f.lines();
  assert.ok(!before.some((l) => l.event.type === "pr_merged"));

  // 人が GitHub でレビューして承認し、マージした
  const state = f.state();
  const [pr] = state.pullRequests ?? [];
  assert.ok(pr !== undefined);
  pr.activity = [
    ...(pr.activity ?? []),
    { kind: "PullRequestReview", actor: "bob", at: "2030-01-02T00:00:00Z", state: "APPROVED" },
    { kind: "LabeledEvent", actor: "bob", at: "2030-01-02T00:01:00Z", label: "okloom" },
    { kind: "MergedEvent", actor: "bob", at: "2030-01-02T00:02:00Z", commit: "abc123" },
  ];
  pr.state = "MERGED";
  f.setState(state);

  const sync = f.okloom(["audit", "sync"]);
  assert.equal(sync.status, 0, sync.detail);
  assert.match(sync.stdout, /3 件を足しました/, sync.detail);
  const lines = f.lines();
  const human = lines.filter((l) => l.event.actor.kind === "github");
  assert.deepEqual(
    human.map((l) => [l.event.type, (l.event.actor as { login: string }).login]),
    [
      ["pr_reviewed", "bob"],
      ["pr_labeled", "bob"],
      ["pr_merged", "bob"],
    ],
  );
  assert.equal(data(human[0]).state, "APPROVED");
  assert.equal(human[0]?.event.issue, 2);
  assert.equal(human[0]?.event.pr, pr.url);

  // 緊急停止と再開は、動かした人と一緒に残る
  const stopped = f.okloom(["stop", "--local", "--reason", "見直す"]);
  assert.equal(stopped.status, 0, stopped.detail);
  const resumed = f.okloom(["resume", "--local"]);
  assert.equal(resumed.status, 0, resumed.detail);
  const all = f.lines();
  const stop = all.find((l) => l.event.type === "stop");
  assert.equal(stop?.event.actor.kind, "local");
  assert.match(JSON.stringify(stop?.event.actor), /okloom-test/);
  assert.deepEqual(stop?.event.data, { scope: "local", reason: "見直す" });
  assert.ok(all.some((l) => l.event.type === "resume"));

  // 期間・Issue・PR で絞る
  const byPr = f.okloom(["audit", "show", "--pr", String(pr.number), "--json"]);
  assert.equal(byPr.status, 0, byPr.detail);
  const prLines = JSON.parse(byPr.stdout) as AuditLine[];
  assert.ok(prLines.length >= 4);
  assert.ok(prLines.every((l) => l.event.pr === pr.url));
  const byIssue = JSON.parse(f.okloom(["audit", "show", "--issue", "2", "--json"]).stdout);
  assert.ok((byIssue as AuditLine[]).every((l) => l.event.issue === 2));
  assert.ok((byIssue as AuditLine[]).some((l) => l.event.type === "run_started"));
  const since = JSON.parse(
    f.okloom(["audit", "show", "--since", "2030-01-02T00:01:00Z", "--json"]).stdout,
  ) as AuditLine[];
  assert.deepEqual(
    since.map((l) => l.event.type),
    ["pr_labeled", "pr_merged"],
  );
  const table = f.okloom(["audit", "show", "--issue", "2"]);
  assert.match(table.stdout, /pr_merged @bob/, table.detail);
  assert.match(table.stdout, /レビュー APPROVED/, table.detail);
  const verified = f.okloom(["audit", "verify"]);
  assert.equal(verified.status, 0, verified.detail);
});
