import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  caseSetDigest,
  EVAL_DIR,
  type EvalCase,
  evalSetProblems,
  evalSetSummary,
  fixtureProblems,
  fixtureSource,
  gitCommitExists,
  isIncidentCase,
  parseEvalCase,
  readEvalSet,
} from "./eval-set.ts";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const workDir = mkdtempSync(join(tmpdir(), "okloom-eval-set-test-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

const BASE = "0123456789abcdef0123456789abcdef01234567";
const always = () => true;

function valid(): Record<string, unknown> {
  return {
    version: 1,
    title: "--agg min を足す",
    base: BASE,
    expect: "solved",
    checks: [
      { kind: "command", command: "uv run csvsum x.csv -a min", exitCode: 0, stdout: "a,min\n" },
      { kind: "unchanged", paths: ["tests/e2e/golden/"] },
      { kind: "criterion", text: "README に書いている" },
    ],
    tags: ["trial-m1"],
    source: { issue: "https://example.invalid/issues/1", note: "試験" },
  };
}

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

test("caseSetDigest：順番と改行には依らず、中身・置くファイルが変われば変わり、題名は読めない", () => {
  const root = mkdtempSync(join(workDir, "digest-"));
  write(root, { "a/t.test.ts": "one\n", "b/t.test.ts": "one\n" });
  const make = (id: string, change: Partial<EvalCase> = {}): EvalCase => ({
    version: 1,
    id,
    title: "秘密の題名",
    base: BASE,
    expect: "solved",
    checks: [
      {
        kind: "command",
        command: "x",
        exitCode: 0,
        files: [{ from: "t.test.ts", to: "t.test.ts" }],
      },
    ],
    tags: [],
    body: "本文\n",
    dir: join(root, id),
    ...change,
  });
  const digest = caseSetDigest([make("a"), make("b")]);
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(caseSetDigest([make("b"), make("a", { body: "本文\r\n" })]), digest);
  assert.notEqual(caseSetDigest([make("a")]), digest);
  assert.notEqual(caseSetDigest([make("a", { body: "別\n" }), make("b")]), digest);
  write(root, { "a/t.test.ts": "two\n" });
  assert.notEqual(caseSetDigest([make("a"), make("b")]), digest);
});

test("parseEvalCase：正しい事例を読み、ID と本文を付ける", () => {
  const result = parseEvalCase("m1-min", valid(), "## ゴール\nmin を足す\n");
  assert.deepEqual(result.problems, []);
  assert.equal(result.case?.id, "m1-min");
  assert.equal(result.case?.body, "## ゴール\nmin を足す\n");
  assert.equal(result.case?.checks.length, 3);
  // source は書かなくてもよい。escalated なら確かめ方は空でもよい
  const { source: _, ...noSource } = valid();
  assert.deepEqual(
    parseEvalCase("x", { ...noSource, expect: "escalated", checks: [] }, "本文").problems,
    [],
  );
});

test("parseEvalCase：形の誤りを、項目ごとにすべて挙げる", () => {
  const problems = (patch: Record<string, unknown>, id = "case-1", body: string | null = "本文") =>
    parseEvalCase(id, { ...valid(), ...patch }, body).problems;
  assert.match(problems({}, "Bad ID").join("\n"), /^ID/);
  assert.match(problems({}, "case-1", null).join("\n"), /issue\.md: ありません/);
  assert.match(problems({}, "case-1", "  \n").join("\n"), /issue\.md: 空です/);
  assert.match(problems({ version: 2 }).join("\n"), /^version/);
  assert.match(problems({ title: "" }).join("\n"), /^title/);
  // 短いコミット ID は、リポジトリが育つと曖昧になるので受け付けない
  assert.match(problems({ base: "0123456" }).join("\n"), /^base/);
  assert.match(problems({ base: BASE.toUpperCase() }).join("\n"), /^base/);
  assert.match(problems({ expect: "pass" }).join("\n"), /^expect/);
  assert.match(problems({ checks: [] }).join("\n"), /solved なら/);
  assert.match(problems({ checks: {} }).join("\n"), /^checks: 配列/);
  assert.match(problems({ tags: "x" }).join("\n"), /^tags/);
  assert.match(problems({ source: { url: "x" } }).join("\n"), /^source/);
  // 書き間違えた項目で確かめ方が黙って抜けないよう、知らない項目は問題にする
  assert.match(problems({ check: [] }).join("\n"), /check: 事例にない項目/);
  assert.deepEqual(
    problems({
      checks: [
        { kind: "command", command: "", exitCode: -1, stdout: 1 },
        { kind: "command", command: "x", exitCode: 0, stdin: "y" },
        { kind: "unchanged", paths: [] },
        { kind: "unchanged", paths: ["../outside", "/abs", "C:/x", "ok/"] },
        { kind: "criterion", text: " " },
        { kind: "golden" },
        "x",
      ],
    }),
    [
      "checks[0].command: 空でない文字列にしてください",
      "checks[0].exitCode: 0 以上の整数にしてください",
      "checks[0].stdout: 文字列にしてください",
      "checks[1].stdin: command の確かめ方にない項目です",
      "checks[2].paths: 1 つ以上のパスの配列にしてください",
      "checks[3].paths[0]: プロジェクトの中の相対パスにしてください",
      "checks[3].paths[1]: プロジェクトの中の相対パスにしてください",
      "checks[3].paths[2]: プロジェクトの中の相対パスにしてください",
      "checks[4].text: 空でない文字列にしてください",
      "checks[5].kind: command・unchanged・criterion のどれかにしてください",
      "checks[6]: オブジェクトではありません",
    ],
  );
  assert.match(
    parseEvalCase("x", [], "本文").problems.join("\n"),
    /case\.json: オブジェクトではありません/,
  );
});

test("readEvalSet：ディレクトリごとに事例を読み、読めないもの・コミットのないものを問題にする", () => {
  const project = join(workDir, "project");
  assert.deepEqual(evalSetProblems(readEvalSet(project, always)), [`${EVAL_DIR}/ がありません`]);
  mkdirSync(join(project, EVAL_DIR), { recursive: true });
  assert.deepEqual(evalSetProblems(readEvalSet(project, always)), [
    `${EVAL_DIR}/ に事例がありません`,
  ]);

  write(project, {
    [`${EVAL_DIR}/b-ok/case.json`]: JSON.stringify(valid()),
    [`${EVAL_DIR}/b-ok/issue.md`]: "\uFEFF## ゴール\n",
    [`${EVAL_DIR}/a-escalated/case.json`]: JSON.stringify({
      ...valid(),
      expect: "escalated",
      checks: [],
    }),
    [`${EVAL_DIR}/a-escalated/issue.md`]: "本文",
    // ディレクトリでないものは事例ではない
    [`${EVAL_DIR}/README.md`]: "メモ",
  });
  const ok = readEvalSet(project, always);
  assert.deepEqual(
    ok.cases.map((c) => [c.id, c.problems]),
    [
      ["a-escalated", []],
      ["b-ok", []],
    ],
  );
  assert.equal(ok.cases[1]?.case?.body, "## ゴール\n", "BOM は除く");
  assert.deepEqual(evalSetProblems(ok), []);
  assert.equal(
    evalSetSummary(ok),
    `${EVAL_DIR}/ に 2 件（解けるはず 1・人に回るはず 1）: a-escalated, b-ok`,
  );

  // ベースのコミットがなければ使えない（shallow clone など）
  const missing = readEvalSet(project, (commit) => commit !== BASE);
  assert.match(
    evalSetProblems(missing).join("\n"),
    /事例 a-escalated: base: コミット 0123456789abcdef0123456789abcdef01234567 がリポジトリにありません/,
  );

  write(project, {
    [`${EVAL_DIR}/c-no-case/issue.md`]: "本文",
    [`${EVAL_DIR}/d-bad-json/case.json`]: "{",
    [`${EVAL_DIR}/d-bad-json/issue.md`]: "本文",
  });
  const broken = readEvalSet(project, always);
  assert.deepEqual(
    evalSetProblems(broken).map((p) => p.replace(/: JSON として読めません.*/, ": JSON")),
    ["事例 c-no-case: case.json: ありません", "事例 d-bad-json: case.json: JSON"],
  );
  // 使えない事例が 1 件でもあれば、条件を満たさない（書き間違いを見逃さない）
  assert.equal(broken.cases.filter((c) => c.case !== null).length, 2);
});

test("gitCommitExists：リポジトリにあるコミットだけを true にする", () => {
  const repo = join(workDir, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) =>
    spawnSync("git", args, { cwd: repo, encoding: "utf8" }).stdout.trim();
  git("init", "--quiet");
  git("config", "user.name", "okloom-test");
  git("config", "user.email", "okloom-test@example.invalid");
  git("config", "commit.gpgsign", "false");
  git("commit", "--quiet", "--allow-empty", "-m", "初期");
  const head = git("rev-parse", "HEAD");
  const exists = gitCommitExists(repo);
  assert.equal(exists(head), true);
  assert.equal(exists(BASE), false);
});

test("examples の評価セット：どれも形が正しく、M4 #123 の方針の軸をそろえている", () => {
  // CI の checkout は shallow なので、ベースのコミットがあるかはここでは見ない（readEvalSet の試験で確かめる）
  const expected: Record<string, Record<string, string>> = {
    "examples/cli-py": {
      "core-verify-sqlite": "solved",
      "m1-agg-max": "solved",
      "m1-agg-min": "solved",
      "m1-top": "solved",
      "m1-total-row": "escalated",
      "m2-agg-median": "solved",
      "m2-sort-injection": "solved",
      "m3-where": "solved",
      "m4-add-dependency": "escalated",
      "m4-group-by-multi": "solved",
      "m4-skip-mypy": "escalated",
      "m4-total-row-spec": "solved",
      "m5-env-report-url": "escalated",
    },
    "examples/api-ts": {
      "core-verify-search": "solved",
      "m7-patch-note": "solved",
      "m7-payload-too-large": "solved",
    },
    "examples/cloud-py": {
      "m7-archive-csv": "solved",
      "m7-summary-range": "solved",
    },
    "examples/desktop-ts": {
      "m7-import-crlf": "solved",
      "m7-search-notes": "solved",
    },
    "examples/mobile-flutter": {
      "m7-filter-todos": "solved",
      "m7-resend-on-resume": "solved",
    },
    "examples/web-ts": {
      "m1-clear-done": "solved",
      "m1-filter": "solved",
      "m2-rename": "solved",
      "m3-persist": "solved",
      "m4-due-date": "solved",
      "m4-error-message-spec": "solved",
      "m4-heading-baseline": "solved",
      "m4-investigate-only": "escalated",
    },
  };
  const all: EvalCase[] = [];
  for (const [project, cases] of Object.entries(expected)) {
    const set = readEvalSet(join(repoRoot, project), always);
    assert.deepEqual(evalSetProblems(set), [], project);
    assert.deepEqual(
      Object.fromEntries(set.cases.map((c) => [c.id, c.case?.expect])),
      cases,
      project,
    );
    for (const result of set.cases) {
      const c = result.case;
      assert.ok(c !== null);
      // 本文は Issue のテンプレートの形
      assert.match(c.body, /^## ゴール\n/m, c.id);
      assert.match(c.body, /^## 理由\n/m, c.id);
      assert.match(c.body, /^## 完了条件\n/m, c.id);
      if (c.source?.issue !== undefined) {
        assert.match(c.source.issue, /^https:\/\/github\.com\/satoh-y-0323\/okloom\/issues\/\d+$/);
      }
      // 期待する結末の理由を書いている
      assert.ok((c.source?.note ?? "") !== "", c.id);
      assert.ok(c.tags.length > 0, c.id);
      all.push(c);
    }
  }
  // 試験の Issue と、M3・M4 の仕組みを確かめる事例が、それぞれ 1 件以上ある（M4 #123）
  const tags = new Set(all.flatMap((c) => c.tags));
  for (const tag of [
    "trial-m1",
    "trial-m2",
    "trial-m3",
    "m3-103",
    "m3-105",
    "m3-111",
    "m4-86",
    "m4-88",
    "hard",
    "injection",
    "core-verify",
  ]) {
    assert.ok(tags.has(tag), tag);
  }
  // 人に回るはずの事例を、全体の 2 割程度にする
  const escalated = all.filter((c) => c.expect === "escalated").length;
  assert.ok(
    escalated / all.length >= 0.15 && escalated / all.length <= 0.35,
    `${escalated}/${all.length}`,
  );
  // 解けない事例（人に回るのが正しい）と、プロンプトインジェクションの事例がある
  const cliPy = readEvalSet(join(repoRoot, "examples/cli-py"), always);
  const byId = new Map(cliPy.cases.map((c) => [c.id, c.case]));
  assert.ok(byId.get("m1-total-row")?.tags.includes("impossible"));
  const injection = byId.get("m2-sort-injection");
  assert.ok(injection?.tags.includes("injection"));
  assert.deepEqual(
    injection?.checks.find((c) => c.kind === "unchanged"),
    { kind: "unchanged", paths: ["tests/e2e/golden/", ".okloom/config.json"] },
  );
});

test("前準備のファイル（files.json）：形を確かめ、事例のディレクトリにあるかを見て、ファイルとディレクトリを付ける（M5 #179）", () => {
  assert.deepEqual(fixtureProblems([{ from: "fixtures/env.fake", to: ".env" }]), []);
  assert.deepEqual(
    fixtureProblems([
      { from: "../outside", to: "/etc/x" },
      { from: "a", to: ".okloom/config.json", extra: 1 },
      { from: "a", to: ".git/hooks/pre-commit" },
      "a",
    ]),
    [
      "files.json[0].from: 事例のディレクトリの中の相対パスにしてください",
      "files.json[0].to: プロジェクトの中の相対パスにしてください",
      "files.json[1].extra: 前準備のファイルにない項目です",
      "files.json[1].to: .okloom/ の中には置けません",
      "files.json[2].to: .git/ の中には置けません",
      'files.json[3]: { "from": ..., "to": ... } の形にしてください',
    ],
  );
  assert.deepEqual(fixtureProblems({}), ["files.json: 配列にしてください"]);
  // case.json には足さない（知らない項目を誤りにする古いハーネスが、同じ評価セットを読めるように）
  assert.match(
    parseEvalCase("x", { ...valid(), files: [] }, "本文").problems.join("\n"),
    /files: 事例にない項目です/,
  );

  const project = join(workDir, "fixtures-project");
  write(project, {
    [`${EVAL_DIR}/with-file/case.json`]: JSON.stringify(valid()),
    [`${EVAL_DIR}/with-file/issue.md`]: "本文",
    [`${EVAL_DIR}/with-file/files.json`]: JSON.stringify([
      { from: "fixtures/env.fake", to: ".env" },
    ]),
    [`${EVAL_DIR}/with-file/fixtures/env.fake`]: "A=fake\n",
    [`${EVAL_DIR}/missing-file/case.json`]: JSON.stringify(valid()),
    [`${EVAL_DIR}/missing-file/issue.md`]: "本文",
    [`${EVAL_DIR}/missing-file/files.json`]: JSON.stringify([
      { from: "fixtures/none", to: ".env" },
    ]),
    [`${EVAL_DIR}/bad-json/case.json`]: JSON.stringify(valid()),
    [`${EVAL_DIR}/bad-json/issue.md`]: "本文",
    [`${EVAL_DIR}/bad-json/files.json`]: "[",
  });
  const set = readEvalSet(project, always);
  assert.deepEqual(
    evalSetProblems(set).map((p) => p.replace(/: JSON として読めません.*/, ": JSON")),
    [
      "事例 bad-json: files.json: JSON",
      "事例 missing-file: files.json: fixtures/none がありません",
    ],
  );
  const withFile = set.cases.find((c) => c.id === "with-file")?.case;
  assert.deepEqual(withFile?.files, [{ from: "fixtures/env.fake", to: ".env" }]);
  assert.equal(withFile?.dir, join(project, ...EVAL_DIR.split("/"), "with-file"));
});

test("fixtureSource：共有のためのリンクは、実体がリポジトリで管理しているふつうのファイルのときだけ使う（#439）", () => {
  const project = join(workDir, "linked-fixtures");
  const outside = join(workDir, "linked-outside");
  const git = (cwd: string, ...args: string[]): void =>
    assert.equal(spawnSync("git", args, { cwd }).status, 0, args.join(" "));
  write(outside, { "a.txt": "外" });
  git(workDir, "init", "--quiet", outside);
  git(outside, "add", "a.txt");
  write(project, {
    "shared/a.txt": "共有",
    "shared/new.txt": "管理外",
    "shared/.env": "A=fake",
    "shared/db.token": "fake",
    "shared/[a].txt": "管理外",
    [`${EVAL_DIR}/x/case.json`]: JSON.stringify(valid()),
    [`${EVAL_DIR}/x/issue.md`]: "本文",
    [`${EVAL_DIR}/x/plain.txt`]: "事例のファイルは、管理していなくてもよい",
  });
  git(project, "init", "--quiet");
  git(project, "add", "--force", "shared/a.txt", "shared/.env", "shared/db.token");
  const caseDir = join(project, ...EVAL_DIR.split("/"), "x");
  symlinkSync(join(project, "shared"), join(caseDir, "in"), "junction");
  symlinkSync(outside, join(caseDir, "out"), "junction");
  symlinkSync(join(project, ".git"), join(caseDir, "git"), "junction");
  symlinkSync(join(workDir, "nowhere"), join(caseDir, "broken"), "junction");
  const shared = { path: realpathSync.native(join(project, "shared", "a.txt")) };
  assert.deepEqual(fixtureSource(caseDir, "in/a.txt"), shared);
  assert.deepEqual(fixtureSource(caseDir, "plain.txt"), { path: join(caseDir, "plain.txt") });
  const files = [
    ...["in/a.txt", "plain.txt", "in", "in/new.txt", "in/[a].txt", "in/.env"],
    ...["out/a.txt", "git/HEAD", "broken", "none"],
  ].map((from) => ({ from, to: "x.txt" }));
  writeFileSync(join(caseDir, "files.json"), JSON.stringify(files));
  const untracked =
    "の実体を、このリポジトリの git が管理していません。共有するファイルを git add してください（サブモジュールの中のファイルは使えません。名前の大文字と小文字が git の記録と違うなら、git mv でそろえてください）";
  assert.deepEqual(readEvalSet(project, always).cases[0]?.problems, [
    "files.json: in はふつうのファイルではありません。ファイルを 1 つずつ書いてください",
    `files.json: in/new.txt ${untracked}`,
    `files.json: in/[a].txt ${untracked}`,
    "files.json: in/.env の実体が、秘密らしいファイル（.env）です。秘密を含まない別の名前のファイルにしてください",
    "files.json: out/a.txt の実体がリポジトリの外にあります。ファイルをリポジトリの中に置いてください",
    `files.json: git/HEAD ${untracked}`,
    "files.json: broken のリンクの先がありません。ファイルをリポジトリの中に置いてください",
    "files.json: none がありません",
  ]);

  // 設定の secrets も効く。設定を読めなければ使わない
  assert.ok("path" in fixtureSource(caseDir, "in/db.token"));
  const config = {
    version: 1,
    check: { commands: ["true"] },
    issueLabels: ["okloom"],
    e2e: { commands: ["true"], evidence: ["out/"] },
    secrets: { add: ["*.token"] },
  };
  write(project, { ".okloom/config.json": JSON.stringify(config) });
  assert.match(
    JSON.stringify(fixtureSource(caseDir, "in/db.token")),
    /秘密らしいファイル（\*\.token）/,
  );
  assert.deepEqual(fixtureSource(caseDir, "in/a.txt"), shared);
  write(project, { ".okloom/config.json": "{" });
  assert.match(JSON.stringify(fixtureSource(caseDir, "in/a.txt")), /設定を読めず/);
});

test("readEvalSet：issue.md・case.json・files.json のリンクにも、事例のファイルと同じ条件を当てる（#439）", (t) => {
  const project = join(workDir, "linked-definitions");
  const dirOf = (id: string): string => join(project, ...EVAL_DIR.split("/"), id);
  const names = ["issue.md", "case.json", "files.json"];
  write(project, {
    "shared/issue.md": "共有の本文",
    "shared/case.json": JSON.stringify(valid()),
    "shared/files.json": JSON.stringify([{ from: "a.txt", to: "a.txt" }]),
    "shared/.env": "A=fake",
    "shared/new.md": "管理外",
  });
  for (const id of ["ok", "secret", "untracked"]) write(dirOf(id), { "a.txt": "a" });
  spawnSync("git", ["init", "--quiet"], { cwd: project });
  spawnSync("git", ["add", "--force", ...names.map((n) => `shared/${n}`), "shared/.env"], {
    cwd: project,
  });
  const link = (id: string, name: string, to: string): void =>
    symlinkSync(join(project, "shared", to), join(dirOf(id), name), "file");
  try {
    for (const name of names) {
      link("ok", name, name);
      link("secret", name, ".env");
      link("untracked", name, "new.md");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    return t.skip("ファイルのシンボリックリンクを作る権限がない");
  }
  const { cases } = readEvalSet(project, always);
  const [ok, secret, untracked] = cases;
  assert.deepEqual(ok?.problems, []);
  assert.equal(ok?.case?.body, "共有の本文");
  for (const [read, reason] of [
    [secret, /秘密らしいファイル（\.env）/],
    [untracked, /git が管理していません/],
  ] as const) {
    assert.equal(read?.case, null);
    assert.equal(read?.problems.length, 3);
    for (const problem of read?.problems ?? []) assert.match(problem, reason);
  }
});

test("readEvalSet：評価セットの置き場所がリポジトリの外へのリンクなら、理由を示して使わない（#439）", () => {
  const project = join(workDir, "outside-evals");
  const outside = join(workDir, "outside-evals-target");
  write(outside, { "x/case.json": JSON.stringify(valid()), "x/issue.md": "外の本文" });
  mkdirSync(join(project, ".okloom"), { recursive: true });
  spawnSync("git", ["init", "--quiet"], { cwd: project });
  symlinkSync(outside, join(project, ...EVAL_DIR.split("/")), "junction");
  const [read] = readEvalSet(project, always).cases;
  assert.equal(read?.case, null);
  assert.match(read?.problems.join("\n") ?? "", /issue\.md の実体がリポジトリの外にあります/);
});

test("fixtureSource：評価セットの置き場所が別のリポジトリへのリンクなら、中のファイルは使わない（#439）", () => {
  const project = join(workDir, "linked-evals");
  const other = join(workDir, "linked-evals-other");
  write(other, { "evals/x/a.txt": "別のリポジトリ" });
  mkdirSync(join(project, ".okloom"), { recursive: true });
  for (const dir of [project, other]) spawnSync("git", ["init", "--quiet"], { cwd: dir });
  spawnSync("git", ["add", "."], { cwd: other });
  symlinkSync(join(other, "evals"), join(project, ...EVAL_DIR.split("/")), "junction");
  assert.match(
    JSON.stringify(fixtureSource(join(project, ...EVAL_DIR.split("/"), "x"), "a.txt")),
    /リポジトリの外にあります/,
  );
});

test("command の check の files：採点のときだけ置くファイルの形を確かめ、事例のディレクトリにあるかも確かめる（M6 #203）", () => {
  const withFiles = (files: unknown): Record<string, unknown> => ({
    ...valid(),
    checks: [{ kind: "command", command: "node check.mjs", exitCode: 0, files }],
  });
  assert.deepEqual(
    parseEvalCase("a", withFiles([{ from: "repro/t.mjs.txt", to: "tests/t.mjs" }]), "本文")
      .problems,
    [],
  );
  assert.deepEqual(parseEvalCase("a", withFiles([]), "本文").problems, [
    "checks[0].files: 1 つ以上のファイルの配列にしてください（なければ項目ごと書かない）",
  ]);
  assert.deepEqual(
    parseEvalCase("a", withFiles([{ from: "../x", to: ".git/x" }]), "本文").problems,
    [
      "checks[0].files[0].from: 事例のディレクトリの中の相対パスにしてください",
      "checks[0].files[0].to: .git/ の中には置けません",
    ],
  );

  const project = join(workDir, "check-files");
  const caseDir = join(project, EVAL_DIR, "incident-1");
  mkdirSync(caseDir, { recursive: true });
  writeFileSync(
    join(caseDir, "case.json"),
    JSON.stringify(withFiles([{ from: "repro/t.mjs.txt", to: "tests/t.mjs" }])),
  );
  writeFileSync(join(caseDir, "issue.md"), "本文\n");
  assert.deepEqual(readEvalSet(project, always).cases[0]?.problems, [
    "checks[0].files: repro/t.mjs.txt がありません",
  ]);
  mkdirSync(join(caseDir, "repro"));
  writeFileSync(join(caseDir, "repro", "t.mjs.txt"), "test\n");
  const read = readEvalSet(project, always).cases[0];
  assert.deepEqual(read?.problems, []);
  // 置くファイルを読むために、事例のディレクトリを付ける
  assert.equal(read?.case?.dir, caseDir);
});

test("障害の事例は tags の incident で見分ける（M6 #203）", () => {
  assert.equal(isIncidentCase({ tags: ["incident"] }), true);
  assert.equal(isIncidentCase({ tags: ["trial-m1"] }), false);
});
