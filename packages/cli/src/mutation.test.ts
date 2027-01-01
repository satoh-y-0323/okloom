import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  attributeMutants,
  EXCLUDE_LIMIT,
  fillTemplate,
  lineRanges,
  mutationCommandFromEnv,
  mutationNotes,
  parseMutationTestingReport,
  readMutmutResults,
  restoreWorktree,
  runMutation,
} from "./mutation.ts";
import type { SandboxSession } from "./sandbox.ts";
import { loadPacks, type StackPack } from "./stack-pack.ts";
import { failRecordWrites } from "./testing/fail-log-writes.ts";
import { LINK_KINDS, linkTarget, makeOutside } from "./testing/outside-link.ts";
import { guardWorktree, WorktreeChangedError } from "./worktree-guard.ts";

let dir: string;
before(() => {
  // 道具に渡るパスは実体になるので、比べる側もそろえる
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "okloom-mutation-unit-")));
});
after(() => {
  rmSync(dir, { recursive: true, force: true });
});

function git(args: readonly string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", timeout: 30_000 });
}

function repoWith(name: string, files: Record<string, string>): string {
  const repo = join(dir, name);
  mkdirSync(repo, { recursive: true });
  git(["init", "-q", "-b", "main"], repo);
  git(["config", "user.email", "test@example.com"], repo);
  git(["config", "user.name", "test"], repo);
  git(["config", "core.autocrlf", "false"], repo);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  git(["add", "-A"], repo);
  git(["commit", "-q", "-m", "c"], repo);
  return repo;
}

const toRepo = (path: string): string => `app/${path}`;

test("mutation-testing-report-schema を読む。状態は見つけた・生き残り・その他に分け、パスはリポジトリのルートからにする", () => {
  const parsed = parseMutationTestingReport(
    {
      schemaVersion: "1",
      files: {
        "src/a.ts": {
          mutants: [
            {
              id: "1",
              mutatorName: "ConditionalExpression",
              replacement: "true",
              status: "Killed",
              coveredBy: ["t1"],
              killedBy: ["t1"],
              location: { start: { line: 3, column: 1 }, end: { line: 4, column: 2 } },
            },
            {
              id: "2",
              mutatorName: "BlockStatement",
              status: "NoCoverage",
              location: { start: { line: 9, column: 1 }, end: { line: 9, column: 2 } },
            },
            { id: "3", status: "CompileError", location: { start: { line: 5 } } },
          ],
        },
      },
      testFiles: { "src/a.test.ts": { tests: [{ id: "t1", name: "a のテスト" }] } },
    },
    toRepo,
  );
  assert.ok(!("error" in parsed));
  assert.deepEqual(
    parsed.mutants.map((m) => [m.file, m.startLine, m.endLine, m.outcome, m.killedBy]),
    [
      ["app/src/a.ts", 3, 4, "detected", ["t1"]],
      ["app/src/a.ts", 9, 9, "survived", null],
      ["app/src/a.ts", 5, 5, "other", null],
    ],
  );
  assert.deepEqual(parsed.tests, [{ id: "t1", file: "app/src/a.test.ts", name: "a のテスト" }]);
  assert.ok("error" in parseMutationTestingReport({ schemaVersion: "1" }, toRepo));
});

test("mutmut 3 の .meta を読む。終了コードを状態に写し、見つけたテストは出さない", () => {
  const mutants = join(dir, "mutmut", "mutants");
  mkdirSync(join(mutants, "src", "pkg"), { recursive: true });
  writeFileSync(
    join(mutants, "src", "pkg", "mod.py.meta"),
    JSON.stringify({
      exit_code_by_key: {
        "pkg.mod.x_f__mutmut_1": 1,
        "pkg.mod.x_f__mutmut_2": 0,
        "pkg.mod.x_f__mutmut_3": 33,
        "pkg.mod.x_f__mutmut_4": null,
      },
      source_span_by_key: {
        "pkg.mod.x_f__mutmut_1": [3, 4, 3, 10],
        "pkg.mod.x_f__mutmut_2": [4, 4, 5, 10],
        "pkg.mod.x_f__mutmut_3": [6, 4, 6, 10],
        "pkg.mod.x_f__mutmut_4": [7, 4, 7, 10],
      },
    }),
  );
  const parsed = readMutmutResults(mutants, toRepo);
  assert.ok(!("error" in parsed));
  assert.deepEqual(
    parsed.mutants.map((m) => [m.file, m.startLine, m.endLine, m.outcome, m.rawStatus, m.killedBy]),
    [
      ["app/src/pkg/mod.py", 3, 3, "detected", "killed", null],
      ["app/src/pkg/mod.py", 4, 5, "survived", "survived", null],
      ["app/src/pkg/mod.py", 6, 6, "survived", "no tests", null],
      ["app/src/pkg/mod.py", 7, 7, "other", "not checked", null],
    ],
  );
  assert.deepEqual(parsed.tests, []);
  assert.ok("error" in readMutmutResults(join(dir, "mutmut", "none"), toRepo));
});

test("作業役が足した行の変異と作業役のテストだけを数える。通るのに見つけないテストは候補、通らないものは判定できない", () => {
  const added = new Map([["app/src/a.ts", new Set([10, 11])]]);
  const mutant = (
    startLine: number,
    outcome: "detected" | "survived",
    covered: string[],
    killed: string[],
  ) => ({
    file: "app/src/a.ts",
    startLine,
    endLine: startLine,
    mutator: "M",
    replacement: null,
    outcome,
    rawStatus: outcome,
    coveredBy: covered,
    killedBy: killed,
  });
  const result = attributeMutants(
    {
      mutants: [
        mutant(10, "detected", ["good", "lazy"], ["good"]),
        mutant(11, "survived", ["lazy"], []),
        // 作業役が触っていない行：数えない（既存のテストの "old" も判定しない）
        mutant(3, "survived", ["old"], []),
      ],
      tests: [
        { id: "good", file: "app/test/good.test.ts", name: "good" },
        { id: "lazy", file: "app/test/lazy.test.ts", name: "lazy" },
        { id: "other", file: "app/test/other.test.ts", name: "other" },
        { id: "old", file: "app/test/old.test.ts", name: "old" },
      ],
    },
    added,
    [
      "app/test/good.test.ts",
      "app/test/lazy.test.ts",
      "app/test/other.test.ts",
      "app/e2e/run.test.ts",
    ],
    true,
  );
  assert.deepEqual(result.counts, {
    total: 2,
    detected: 1,
    survived: 1,
    other: 0,
    statuses: { detected: 1, survived: 1 },
  });
  assert.deepEqual(
    result.survivors.map((m) => m.startLine),
    [11],
  );
  assert.deepEqual(
    result.tests.candidates.map((t) => [t.file, t.covered, t.killed]),
    [["app/test/lazy.test.ts", 2, 0]],
  );
  assert.deepEqual(
    result.tests.effective.map((t) => t.file),
    ["app/test/good.test.ts"],
  );
  assert.deepEqual(
    result.tests.undetermined.map((t) => t.file),
    [
      "app/test/other.test.ts",
      // 道具が動かさなかった作業役のテストのファイル
      "app/e2e/run.test.ts",
    ],
  );
});

test("雛形の印を埋め、{mutate} の要素を範囲の並びに広げる。行を続いた範囲にまとめる", () => {
  assert.deepEqual(lineRanges(new Set([5, 1, 2, 3, 9])), [
    { start: 1, end: 3 },
    { start: 5, end: 5 },
    { start: 9, end: 9 },
  ]);
  assert.deepEqual(
    fillTemplate(
      { mutate: ["{mutate}"], json: { fileName: "{reportFile}" }, tmp: "{tempDir}/x", n: 1 },
      {
        configFile: "/c.json",
        reportFile: "/r.json",
        tempDir: "/t",
        mutate: ["a.ts:1-3", "b.ts:5-5"],
        exclude: [],
      },
    ),
    { mutate: ["a.ts:1-3", "b.ts:5-5"], json: { fileName: "/r.json" }, tmp: "/t/x", n: 1 },
  );
  assert.deepEqual(mutationCommandFromEnv({ OKLOOM_MUTATION_COMMAND: '["node","x.ts"]' }), [
    "node",
    "x.ts",
  ]);
  assert.equal(mutationCommandFromEnv({ OKLOOM_MUTATION_COMMAND: "[]" }), null);
  assert.equal(mutationCommandFromEnv({}), null);
});

test("worktree が動かす前と違えば HEAD に戻し、動かす前からあった管理外のファイルは残す", () => {
  const repo = repoWith("restore", { "src/a.ts": "export const a = 1;\n" });
  mkdirSync(join(repo, "evidence"), { recursive: true });
  writeFileSync(join(repo, "evidence", "keep.txt"), "keep\n");
  const before = git(["status", "--porcelain=v1", "-z", "--untracked-files=all"], repo);
  writeFileSync(join(repo, "src", "a.ts"), "export const a = 2;\n");
  mkdirSync(join(repo, "stray"), { recursive: true });
  writeFileSync(join(repo, "stray", "left.txt"), "left\n");
  const restore = restoreWorktree(repo, before);
  assert.equal(restore.restored, true, JSON.stringify(restore));
  assert.deepEqual([...restore.changed].sort(), ["src/a.ts", "stray/left.txt"]);
  assert.equal(readFileSync(join(repo, "src", "a.ts"), "utf8"), "export const a = 1;\n");
  assert.ok(!existsSync(join(repo, "stray", "left.txt")));
  assert.ok(existsSync(join(repo, "evidence", "keep.txt")));
  // 変わっていなければ何もしない
  assert.deepEqual(restoreWorktree(repo, before), {
    changed: [],
    tracked: [],
    restored: true,
    error: null,
  });
});

test("道具がディレクトリをリンクに替えても HEAD に戻し、外のファイルは変えない", () => {
  const repo = repoWith("restore-link", { "src/a.ts": "export const a = 1;\n" });
  const outside = makeOutside(join(dir, "outside"), { "a.ts": "外\n", "keep.txt": "外\n" });
  const before = git(["status", "--porcelain=v1", "-z", "--untracked-files=all"], repo);
  execFileSync(process.execPath, ["-e", outside.linkCode("src")], { cwd: repo, timeout: 30_000 });
  execFileSync(process.execPath, ["-e", outside.linkCode("made")], { cwd: repo, timeout: 30_000 });
  const restore = restoreWorktree(repo, before);
  assert.equal(restore.restored, true, JSON.stringify(restore));
  outside.assertKept();
  assert.equal(readFileSync(join(repo, "src", "a.ts"), "utf8"), "export const a = 1;\n");
  assert.ok(!existsSync(join(repo, "made")));
});

test("worktree のディレクトリが別のチェックアウトへのリンクに替われば、戻さずに失敗にする", () => {
  for (const kind of LINK_KINDS) {
    const main = repoWith(`root-linked-main-${kind}`, { "app/src/a.txt": "a\n" });
    const worktree = join(dirname(main), `root-linked-${kind}`);
    git(["worktree", "add", "--quiet", "--detach", worktree], main);
    guardWorktree(worktree);
    const other = repoWith(`root-other-${kind}`, { "app/src/a.txt": "other\n" });
    writeFileSync(join(other, "app", "src", "a.txt"), "編集中\n");
    rmSync(worktree, { recursive: true, force: true });
    symlinkSync(linkTarget(other, kind), worktree, "junction");
    assert.throws(() => restoreWorktree(worktree, ""), WorktreeChangedError, kind);
    assert.equal(readFileSync(join(other, "app", "src", "a.txt"), "utf8"), "編集中\n");
  }
});

const FAKE = join(import.meta.dirname, "testing", "fake-mutation.ts");
const fakeEnv = {
  ...process.env,
  OKLOOM_MUTATION_COMMAND: JSON.stringify([process.execPath, FAKE]),
};

function mutationOf(repo: string, extra: Partial<Parameters<typeof runMutation>[0]> = {}) {
  const logDir = join(repo, "..", `${repo.split(/[\\/]/).at(-1)}-logs`);
  mkdirSync(logDir, { recursive: true });
  return runMutation({
    sandbox: null,
    worktreeDir: repo,
    project: "",
    codeFiles: ["src/a.ts"],
    addedLines: new Map([["src/a.ts", new Set([2])]]),
    workerTestFiles: ["test/a.test.ts"],
    packs: loadPacks(),
    env: fakeEnv,
    deadline: Date.now() + 60_000,
    logDir,
    deny: [],
    ...extra,
  });
}

test("偽の道具で動かし、何も見つけないテストのファイルを候補に出す。パックの設定の雛形を一時ディレクトリに書いて渡す", async () => {
  const repo = repoWith("fake-candidates", {
    "src/a.ts": "export function a(n: number) {\n  return n > 0;\n}\n",
    "test/a.test.ts": "test('a', () => {});\n",
    "okloom-fake-mutation.json": JSON.stringify({
      mutants: [{ file: "src/a.ts", line: 2, status: "Survived", coveredBy: ["test/a.test.ts"] }],
      tests: ["test/a.test.ts"],
    }),
  });
  const result = await mutationOf(repo);
  assert.equal(result.status, "measured", JSON.stringify(result, null, 2));
  assert.equal(result.tools[0]?.id, "stryker-mutation");
  assert.equal(result.tools[0]?.origin, "env");
  assert.equal(result.tests.unit, "file");
  assert.deepEqual(result.counts, {
    total: 1,
    detected: 0,
    survived: 1,
    other: 0,
    statuses: { Survived: 1 },
  });
  assert.deepEqual(
    result.tests.candidates.map((t) => t.file),
    ["test/a.test.ts"],
  );
  assert.equal(result.tests.unverified, null);
  assert.deepEqual(result.restore, { changed: [], tracked: [], restored: true, error: null });
});

test("道具が落ちたら failed で、足りないかもしれないプロジェクトの設定を理由に添える。本番に触れるコマンドなら動かさない", async () => {
  const repo = repoWith("fake-fails", {
    "src/a.ts": "export const a = 1;\n",
    "okloom-fake-mutation.json": JSON.stringify({ exit: 2, stderr: "initial test run failed" }),
  });
  const failed = await mutationOf(repo);
  assert.equal(failed.status, "failed");
  assert.match(failed.reason ?? "", /終了コード 2/);
  assert.match(failed.reason ?? "", /initial test run failed/);
  assert.match(failed.reason ?? "", /足りないかもしれないもの/);
  const refused = await mutationOf(repo, { deny: ["node"] });
  assert.equal(refused.status, "refused", JSON.stringify(refused));
});

test("道具が途中で止まって worktree を書き換えたままでも、HEAD に戻し、作ったファイルを消す", async () => {
  const repo = repoWith("fake-dirty", {
    "src/a.ts": "export const a = 1;\n",
    "okloom-fake-mutation.json": JSON.stringify({
      dirty: { write: ["src/a.ts"], create: ["stray/left.txt"] },
      hang: true,
    }),
  });
  const result = await mutationOf(repo, { deadline: Date.now() + 3_000 });
  assert.equal(result.status, "timeout", JSON.stringify(result, null, 2));
  assert.equal(result.restore?.restored, true, JSON.stringify(result.restore));
  assert.deepEqual([...(result.restore?.changed ?? [])].sort(), ["src/a.ts", "stray/left.txt"]);
  assert.equal(readFileSync(join(repo, "src", "a.ts"), "utf8"), "export const a = 1;\n");
  assert.ok(!existsSync(join(repo, "stray")));
  assert.equal(git(["status", "--porcelain"], repo), "");
});

test("見つけたテストを出さない道具（mutmut）のテストのファイルは、候補を出さずに未確認にする。合う道具のないコードは unavailable", async () => {
  const repo = repoWith("fake-python", {
    "src/a.py": "def a(n):\n    return n > 0\n",
    "tests/test_a.py": "def test_a():\n    pass\n",
  });
  const result = await mutationOf(repo, {
    codeFiles: ["src/a.py"],
    addedLines: new Map([["src/a.py", new Set([2])]]),
    workerTestFiles: ["tests/test_a.py", ...Array.from({ length: 22 }, (_, i) => `tests/t${i}.py`)],
  });
  assert.equal(result.status, "measured", JSON.stringify(result, null, 2));
  assert.equal(result.tools[0]?.id, "mutmut-mutation");
  assert.equal(result.tests.candidates.length, 0);
  assert.match(
    result.tests.unverified ?? "",
    /：`tests\/test_a\.py`（mutmut 3\.10\.0 は変異ごとに見つけたテストを出しません）、.* ほか 3 個$/,
  );
  // 道具の出力（mutants/）は消してある
  assert.ok(!existsSync(join(repo, "mutants")));

  const none = await mutationOf(repo, { codeFiles: ["src/a.go"], workerTestFiles: [] });
  assert.equal(none.status, "unavailable");
  assert.deepEqual(none.unmeasured, ["src/a.go"]);
});

/** 管理外のビルドの出力・証拠・秘密らしいファイル・依存のあるプロジェクト */
function repoWithOutputs(name: string, scenario: Record<string, unknown>) {
  const log = join(dir, `${name}.log`);
  const repo = repoWith(name, {
    ".gitignore": "target/\nout [x]/\nevidence/\n.env\nnode_modules/\n",
    "src/a.ts": "export const a = 1;\nexport const b = 2;\n",
    "okloom-fake-mutation.json": JSON.stringify({ log, ...scenario }),
  });
  for (const path of [
    "target/big.bin",
    "out [x]/a.js",
    "evidence/s.png",
    ".env",
    "node_modules/m/i.js",
  ]) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), "x".repeat(2048));
  }
  const calls = (): { cwd: string; config: { ignorePatterns: string[]; tempDirName: string } }[] =>
    existsSync(log)
      ? readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : [];
  const options = {
    isEvidence: (path: string) => path.startsWith("evidence"),
    isSecret: (path: string) => path === ".env",
  };
  return { repo, calls, options };
}

function caseSensitive(): boolean {
  const probe = mkdtempSync(join(tmpdir(), "okloom-case-"));
  try {
    writeFileSync(join(probe, "a"), "");
    return !existsSync(join(probe, "A"));
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

const noScratch = (repo: string): void =>
  assert.deepEqual(
    readdirSync(repo).filter((name) => name.startsWith(".okloom")),
    [],
  );

test("git の管理外のものを写させず、数と代表を添える。秘密らしい名前は出さず、作業用の場所は残さない（#486）", async () => {
  const { repo, calls, options } = repoWithOutputs("excluded", {});
  const result = await mutationOf(repo, options);
  assert.equal(result.status, "measured", JSON.stringify(result, null, 2));
  const [call, ...rest] = calls();
  assert.equal(rest.length, 0);
  const scratch = relative(repo, dirname(call?.config.tempDirName ?? "")).split(sep)[0] ?? "";
  assert.match(scratch, /^\.okloom-mutation-/);
  assert.deepEqual([...(call?.config.ignorePatterns ?? [])].sort(), [
    "/.env",
    `/${scratch}`,
    "/evidence",
    "/out \\[x\\]",
    "/target",
  ]);
  assert.deepEqual(result.excluded, {
    count: 4,
    examples: ["evidence", "out [x]", "target"],
    overLimit: 0,
    copiedOnRetry: false,
  });
  assert.match(mutationNotes(result).join(), /git の管理外の 4 件.*写さずに動かしました/);
  noScratch(repo);
});

test("外したせいで試し実行が落ちたら、証拠のほかを写して 1 回だけ動かし直す。それでも落ちたら failed（#486）", async () => {
  const { repo, calls, options } = repoWithOutputs("retry", { needs: ["target"] });
  const result = await mutationOf(repo, options);
  assert.equal(result.status, "measured", JSON.stringify(result, null, 2));
  assert.equal(result.excluded?.copiedOnRetry, true);
  assert.equal(calls().length, 2);
  assert.ok(calls()[1]?.config.ignorePatterns.includes("/evidence"));
  assert.ok(!calls()[1]?.config.ignorePatterns.includes("/target"));
  noScratch(repo);

  const other = repoWithOutputs("retry-fails", { needs: ["evidence"] });
  const failed = await mutationOf(other.repo, other.options);
  assert.equal(failed.status, "failed", JSON.stringify(failed, null, 2));
  assert.equal(failed.counts.total, 0);
  assert.equal(other.calls().length, 2);
  noScratch(other.repo);

  // テストの設定が読めずに落ちたときのように、道具の決まった文が出なくても動かし直す
  const settings = repoWithOutputs("retry-settings", {
    needs: ["target"],
    stderr: "Could not resolve ./target/big.bin",
  });
  const read = await mutationOf(settings.repo, settings.options);
  assert.equal(read.status, "measured", JSON.stringify(read, null, 2));
  assert.equal(settings.calls().length, 2);

  // 試し実行に合格した後の失敗では、動かし直さない
  const broken = repoWithOutputs("no-retry", { trialPassed: true, exit: 1, stderr: "crashed" });
  assert.equal((await mutationOf(broken.repo, broken.options)).status, "failed");
  assert.equal(broken.calls().length, 1);
});

test("証拠は管理外のディレクトリの中にあっても写さず、数が上限を超えたら大きいものから外す（#486）", async () => {
  const inside = repoWithOutputs("evidence-inside", { needs: ["target"] });
  await mutationOf(inside.repo, { ...inside.options, evidence: ["target/e2e"] });
  assert.deepEqual(
    inside.calls().map(({ config }) => config.ignorePatterns.includes("/target/e2e")),
    [true, true],
  );
  // 末尾に / があっても、管理しているファイルのある置き場所は外さない
  const kept = repoWithOutputs("evidence-tracked", {});
  mkdirSync(join(kept.repo, "shots"));
  writeFileSync(join(kept.repo, "shots", "keep.txt"), "x");
  git(["add", "shots"], kept.repo);
  git(["commit", "-q", "-m", "shots"], kept.repo);
  await mutationOf(kept.repo, { ...kept.options, evidence: ["shots/", "target/e2e/"] });
  const keptPatterns = kept.calls()[0]?.config.ignorePatterns ?? [];
  assert.ok(!keptPatterns.some((p) => p.startsWith("/shots")), keptPatterns.join());
  assert.ok(keptPatterns.includes("/target/e2e"), keptPatterns.join());

  const many = repoWithOutputs("many", {});
  for (let i = 0; i < EXCLUDE_LIMIT; i += 1) writeFileSync(join(many.repo, `s${i}.tmp`), "x");
  const result = await mutationOf(many.repo, many.options);
  assert.equal(result.excluded?.count, EXCLUDE_LIMIT, JSON.stringify(result.excluded));
  assert.equal(result.excluded?.overLimit, 4);
  // 大きいものから外す
  assert.ok(many.calls()[0]?.config.ignorePatterns.includes("/target"));
  assert.match(mutationNotes(result).join(), /残りの 4 件は写しました/);
});

test("リンクを通した worktree のパスでも、道具には実体のパスを渡し、結果を読んで片付ける（#486）", async () => {
  const { repo, calls, options } = repoWithOutputs("linked", {
    mutants: [{ file: "src/a.ts", line: 2, status: "Killed", coveredBy: ["t"], killedBy: ["t"] }],
    tests: ["t"],
  });
  const link = `${dir}-link`;
  symlinkSync(dir, link, "junction");
  try {
    const cwds: string[] = [];
    const sandbox = {
      wrapper: (_stage: string, cwd: string) => {
        cwds.push(cwd);
        return null;
      },
      failureNote: async () => null,
    } as unknown as SandboxSession;
    const result = await mutationOf(join(link, "linked"), { ...options, sandbox });
    assert.equal(result.status, "measured", JSON.stringify(result, null, 2));
    assert.equal(result.counts.detected, 1);
    const [call] = calls();
    assert.ok(call);
    assert.deepEqual(cwds, [repo]);
    assert.equal(call.cwd, repo);
    assert.ok(call.config.tempDirName.startsWith(`${repo}${sep}`), call.config.tempDirName);
    assert.ok(
      !JSON.stringify(call).includes(JSON.stringify(link).slice(1, -1)),
      JSON.stringify(call),
    );
    noScratch(repo);
  } finally {
    rmSync(link);
  }
});

test("大文字小文字だけが違う管理外のものは外さない（#486）", {
  skip: !caseSensitive(),
}, async () => {
  const { repo, calls, options } = repoWithOutputs("case", {});
  mkdirSync(join(repo, "SRC"));
  writeFileSync(join(repo, "SRC", "a.ts"), "x");
  await mutationOf(repo, options);
  assert.ok(!calls()[0]?.config.ignorePatterns.includes("/SRC"));
  assert.ok(calls()[0]?.config.ignorePatterns.includes("/target"));
});

test("パターンとして読まれるパスは「どの 1 文字にも当たる」印で範囲なしに書き、代表の名前は 1 行の短い形で出す（#486）", async () => {
  const log = join(dir, "special.log");
  const file = "app/[id]/(x)/page.ts";
  const repo = repoWith("special", {
    [file]: "export const p = 1;\n",
    "app/(x)/b.ts": "export const b = 1;\n",
    "okloom-fake-mutation.json": JSON.stringify({
      log,
      // 足していない行の変異は数えない
      mutants: [1, 2].map((line) => ({ file, line, status: "Killed" })),
    }),
  });
  const long = `a\u{200b}\u{200b}${"b".repeat(100)}`;
  writeFileSync(join(repo, long), "x");
  const result = await mutationOf(repo, {
    codeFiles: [file, "app/(x)/b.ts"],
    addedLines: new Map([file, "app/(x)/b.ts"].map((path) => [path, new Set([1])])),
    workerTestFiles: [],
  });
  assert.equal(result.counts.detected, 1, JSON.stringify(result, null, 2));
  assert.deepEqual(JSON.parse(readFileSync(log, "utf8")).config.mutate, [
    "app/?id?/?x?/page.ts",
    "app/(x)/b.ts:1-1",
  ]);
  const [name] = result.excluded?.examples ?? [];
  assert.match(name ?? "", /^a\[U\+200B.*…$/);
  assert.ok((name ?? "").length <= 81, name);
});

test("空きが足りなければ動かさず、途中で足りなくなったら道具の長い出力の代わりに短く知らせる（#486）", async () => {
  const before = repoWithOutputs("no-space-before", {});
  const short = await mutationOf(before.repo, { ...before.options, freeBytes: () => 10 });
  assert.equal(short.status, "failed", JSON.stringify(short, null, 2));
  assert.match(short.reason ?? "", /一時ディレクトリの容量が足りません.*空き 10 B、写すもの/);
  assert.equal(before.calls().length, 0);

  // 1 回目の分は入るが、外したものを写すと入らない
  const retry = repoWithOutputs("no-space-retry", { needs: ["target"] });
  const kept = await mutationOf(retry.repo, { ...retry.options, freeBytes: () => 3000 });
  assert.equal(kept.status, "failed", JSON.stringify(kept, null, 2));
  assert.match(kept.reason ?? "", /写していないせいかもしれませんが.*容量が足りません/);
  assert.equal(retry.calls().length, 1);

  const during = repoWithOutputs("no-space-during", {
    exit: 1,
    stderr: `Error: ENOSPC: no space left on device, write\n${"at frame\n".repeat(50)}`,
  });
  const full = await mutationOf(during.repo, during.options);
  assert.equal(full.status, "failed");
  assert.match(
    full.reason ?? "",
    /^一時ディレクトリの容量が足りません（worktree の \.okloom-mutation-/,
  );
  assert.doesNotMatch(full.reason ?? "", /at frame|足りないかもしれないもの/);
  noScratch(during.repo);

  // テストの出力にある文は、道具のエラーと読まない
  const byTest = repoWithOutputs("no-space-text", {
    exit: 1,
    stderr: "✖ ENOSPC を知らせる\nThere were failed tests in the initial test run",
  });
  const failed = await mutationOf(byTest.repo, byTest.options);
  assert.equal(failed.status, "failed");
  assert.doesNotMatch(failed.reason ?? "", /容量が足りません/);

  // 道具が使い切った後は、Okloom の側のログも書けない
  const logged = repoWithOutputs("no-space-log", {});
  const undo = failRecordWrites(/--- stderr ---/);
  try {
    const unwritten = await mutationOf(logged.repo, logged.options);
    assert.equal(unwritten.status, "failed", JSON.stringify(unwritten, null, 2));
    assert.match(unwritten.reason ?? "", /^一時ディレクトリの容量が足りません/);
  } finally {
    undo();
  }
  noScratch(logged.repo);
});

test("用意のある道具は、同梱のファイルを作業用の場所に写して入れてから起動する。入れられなければ unavailable（#486）", async () => {
  const [pack, ...others] = loadPacks();
  assert.ok(pack);
  const withPrepare = (script: string): StackPack[] => [
    {
      ...pack,
      tools: pack.tools.map((tool) =>
        tool.id === "stryker-mutation" && tool.prepare !== null
          ? {
              ...tool,
              command: ["node", "{toolDir}/run.mjs"],
              prepare: { ...tool.prepare, command: ["node", "-e", script] },
            }
          : tool,
      ),
    },
    ...others,
  ];
  const { OKLOOM_MUTATION_COMMAND: _, ...env } = fakeEnv;
  const fake = JSON.stringify(`await import(${JSON.stringify(pathToFileURL(FAKE).href)})`);
  const { repo, calls } = repoWithOutputs("prepare", {});
  const install = `const fs = require("node:fs"); fs.accessSync("package-lock.json"); fs.writeFileSync("run.mjs", ${fake});`;
  const result = await mutationOf(repo, {
    env,
    packs: withPrepare(install),
  });
  assert.equal(result.status, "measured", JSON.stringify(result, null, 2));
  assert.equal(result.tools[0]?.origin, "pack");
  assert.equal(calls().length, 1);

  // 起動の前の空きには、道具を入れる分も数える。レジストリには、入れるときだけつなぐ
  const short = await mutationOf(repo, { env, freeBytes: () => 50 * 1024 ** 2 });
  assert.match(short.reason ?? "", /容量が足りません.*写すものと道具 110\.0 MiB/);
  const hosts: unknown[] = [];
  const sandbox = {
    wrapper: (_stage: string, _cwd: string, extra: { hosts: readonly string[] }) => {
      hosts.push(extra.hosts);
      return null;
    },
    failureNote: async () => null,
  } as unknown as SandboxSession;
  await mutationOf(repo, { env, sandbox, packs: withPrepare(install) });
  assert.deepEqual(hosts, [["registry.npmjs.org"], []]);
  assert.equal(calls().length, 2);
  noScratch(repo);

  const failed = await mutationOf(repo, { env, packs: withPrepare("process.exit(3)") });
  assert.equal(failed.status, "unavailable", JSON.stringify(failed, null, 2));
  assert.match(failed.reason ?? "", /入れられませんでした.*終了コード 3/);
  assert.equal(calls().length, 2);
  noScratch(repo);
});

test("テストの道具の違うディレクトリは分けて動かし、動かせない所は理由を出して、ほかの所の結果は残す（#486）", async () => {
  const log = join(dir, "split.log");
  const scenario = (file: string): string =>
    JSON.stringify({
      log,
      mutants: [{ file, line: 1, status: "Killed", coveredBy: ["t"], killedBy: ["t"] }],
      tests: ["t"],
    });
  const repo = repoWith("split", {
    "web/package.json": JSON.stringify({ devDependencies: { vitest: "^5.0.0" } }),
    "web/node_modules/vitest/package.json": JSON.stringify({ version: "5.1.2" }),
    "web/src/w.ts": "export const w = 1;\n",
    "web/okloom-fake-mutation.json": scenario("src/w.ts"),
    "old/package.json": JSON.stringify({ devDependencies: { jest: "^30.0.0" } }),
    "old/o.ts": "export const o = 1;\n",
  });
  const files = ["web/src/w.ts", "old/o.ts"];
  const result = await mutationOf(repo, {
    codeFiles: files,
    addedLines: new Map(files.map((file) => [file, new Set([1])])),
    workerTestFiles: [],
  });
  assert.equal(result.status, "unavailable", JSON.stringify(result, null, 2));
  assert.match(result.reason ?? "", /^old：.*Jest/);
  assert.deepEqual(result.files, ["web/src/w.ts"]);
  assert.equal(result.counts.detected, 1);
  const calls = readFileSync(log, "utf8").trim().split("\n");
  assert.equal(calls.length, 1);
  assert.match(JSON.parse(calls[0] ?? "").cwd, /web$/);
});

test("宣言が上にあって node:test の道具に切り替えたら、テストの単位もその道具のものにする（#486）", async () => {
  const repo = repoWith("above", {
    "package.json": JSON.stringify({ devDependencies: { vitest: "^5.0.0" } }),
    "node_modules/vitest/package.json": JSON.stringify({ version: "5.1.2" }),
    "app/a.ts": "export const a = 1;\n",
    "app/a.test.ts": 'import { test } from "node:test";\n',
  });
  const result = await mutationOf(repo, {
    project: "app",
    codeFiles: ["app/a.ts"],
    addedLines: new Map([["app/a.ts", new Set([1])]]),
    workerTestFiles: ["app/a.test.ts"],
  });
  assert.equal(result.tools[0]?.id, "stryker-mutation", JSON.stringify(result, null, 2));
  assert.equal(result.tests.unit, "file");
});

test("作業役のテストが多くても、道具を決めるために読む回数は、テストの数に比例する（#486）", async () => {
  const tests = Array.from({ length: 12 }, (_, i) => `app/t${i}.test.ts`);
  const repo = repoWith("many-tests", {
    "package.json": JSON.stringify({ devDependencies: { vitest: "^5.0.0" } }),
    "app/a.ts": "export const a = 1;\n",
    ...Object.fromEntries(tests.map((path) => [path, 'import { test } from "node:test";\n'])),
  });
  const reads = new Map<string, number>();
  const original = fs.readFileSync;
  const counted = (...args: Parameters<typeof original>) => {
    const name = String(args[0]).split(/[\\/]/).at(-1) ?? "";
    reads.set(name, (reads.get(name) ?? 0) + 1);
    return original(...args);
  };
  Object.assign(fs, { readFileSync: counted });
  syncBuiltinESMExports();
  try {
    await mutationOf(repo, {
      project: "app",
      codeFiles: ["app/a.ts"],
      addedLines: new Map([["app/a.ts", new Set([1])]]),
      workerTestFiles: tests,
    });
  } finally {
    Object.assign(fs, { readFileSync: original });
    syncBuiltinESMExports();
  }
  // コードのファイルの道具を決めるときと、テストのファイルの道具を決めるときの 2 回
  const shown = JSON.stringify([...reads]);
  assert.deepEqual(
    tests.map((path) => reads.get(path.slice("app/".length))),
    tests.map(() => 2),
    shown,
  );
  // ファイルごとに 3 回（宣言を探す 2 つのディレクトリと、入っている版）。コードの 1 つと、テストを 2 度
  assert.equal(reads.get("package.json"), 3 * (1 + 2 * tests.length), shown);
});

test("サンドボックスの中で道具が落ちたとき、中では動かないと分かっているものなら、道具の設定ではなく原因と直し方を示す（#426）", async () => {
  const NOTE = "中では動きません。sandbox.outside に足す";
  for (const [name, inside, unsupported, known] of [
    ["known", true, true, true],
    // ほかの失敗と、外で動かしたものは、いまのまま
    ["other", true, false, false],
    ["outside", false, true, false],
  ] as const) {
    const repo = repoWith(`fake-sandbox-${name}`, {
      "src/a.ts": "export function a(n: number) {\n  return n > 0;\n}\n",
      "test/a.test.ts": "test('a', () => {});\n",
      "okloom-fake-mutation.json": JSON.stringify({ exit: 1, stderr: "道具の失敗" }),
    });
    const read: string[] = [];
    const sandbox: SandboxSession = {
      status: "active",
      wrapper: () => ({
        inside,
        // どの OS のシェルでも動く引用で、偽の道具を起動する
        wrap: async () => ({
          command: `"${process.execPath}" "${FAKE}"`,
          env: {},
          finish: () => {},
        }),
      }),
      scope: () => assert.fail("範囲は使わない"),
      failureNote: async (logPath) => {
        read.push(readFileSync(logPath, "utf8"));
        return { text: NOTE, unsupported, known: true, clues: [] };
      },
      workerNotes: () => [],
      outside: () => {},
      unrouted: () => {},
      record: () => assert.fail("記録は使わない"),
      settle: async () => {},
      decideLost: () => {},
      close: async () => null,
    };
    const result = await mutationOf(repo, { sandbox });
    const reason = result.reason ?? "";
    assert.equal(result.status, "failed", name);
    assert.match(reason, /道具の失敗/, name);
    assert.equal(reason.includes(NOTE), known, reason);
    assert.equal(reason.includes("足りないかもしれないもの"), !known, reason);
    // 渡すのは、落ちた道具の出力を残したログ
    assert.equal(read.length, inside ? 1 : 0, name);
    if (inside) assert.match(read[0] ?? "", /道具の失敗/, name);
  }
});
