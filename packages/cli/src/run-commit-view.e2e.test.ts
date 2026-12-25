/**
 * ランナーの git が、コミットの ID が指す中身だけを見ることと、作業役の後に clone の様子を確かめることの E2E
 * （docs/decisions.md「#438」）。設定・差分・承認判定・push が同じコミットを見る。サンドボックスは off（既定）で、どの OS
 * でも同じ結果になることを確かめる。テストごとに別の clone を使う（共通の準備は testing/merge-e2e-fixture.ts）
 */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { CliRun } from "./testing/cli-run.ts";
import {
  CHECK,
  describeMerge,
  evaluator,
  type Fixture,
  fixture,
  git,
  issueOf,
  runOf,
  runSync,
  gitScript as script,
  worker,
} from "./testing/merge-e2e-fixture.ts";

const slash = (path: string): string => path.replaceAll("\\", "/");

function run(f: Fixture, runs: Parameters<typeof runSync>[2]): CliRun {
  f.gh([issueOf(1)]);
  return runSync(f, "app", runs, ["--no-merge"]);
}

/** 検証せず、PR も作らずに人に回したこと */
function assertHandedOver(f: Fixture, result: CliRun, reason: RegExp): void {
  assert.equal(result.status, 1, result.detail);
  const record = runOf(f, 1);
  assert.equal(record.status, "needs_human", result.detail);
  assert.match(record.reason ?? "", reason, result.detail);
  assert.equal(f.state().pullRequests?.length ?? 0, 0, result.detail);
  assert.ok(f.state().issues[0]?.labels.includes("okloom:needs-human"), result.detail);
  assert.doesNotMatch(result.stderr, /^\s+at /m, result.detail);
}

test("コミットの中身と作業ツリーの中身が違えば、index の印（--assume-unchanged・--skip-worktree）に関係なく不合格にしてやり直させる", () => {
  const f = fixture("index");
  const files = ["src/value.txt", "src/more.txt"];
  const ok = worker("ok");
  const result = run(f, [
    // コミットの中は check に落ちる中身、作業ツリーは通る中身。印はファイルごとに変える
    {
      ...ok,
      writeFiles: Object.fromEntries(files.map((file) => [file, "broken\n"])),
      commands: [
        ...(ok.commands ?? []),
        ["git", "update-index", "--assume-unchanged", "src/value.txt"],
        ["git", "update-index", "--skip-worktree", "src/more.txt"],
        script(`for (const file of ${JSON.stringify(files)}) fs.writeFileSync(file, "ok\\n");`),
      ],
    },
    {
      ...ok,
      writeFiles: Object.fromEntries(files.map((file) => [file, "ok\n"])),
      commands: [
        ["git", "update-index", "--no-assume-unchanged", "src/value.txt"],
        ["git", "update-index", "--no-skip-worktree", "src/more.txt"],
        ...(ok.commands ?? []),
      ],
    },
    evaluator,
  ]);
  assert.equal(result.status, 0, result.detail);
  const record = runOf(f, 1);
  assert.deepEqual(
    record.attempts.map((a) => a.outcome),
    ["gate_failed", "passed"],
    result.detail,
  );
  const branch = `refs/heads/${record.branch}`;
  for (const file of files) {
    // どちらの印のファイルも、未コミットの変更として挙げる
    assert.ok(record.attempts[0]?.feedback?.includes(`app/${file}`), `${file}: ${result.detail}`);
    assert.equal(git(["show", `${branch}:app/${file}`], f.remote), "ok", result.detail);
  }
});

test("実行の前からある置き換えは使わず、設定・検証・push が同じコミットの本物の中身を見る", () => {
  const f = fixture("replace-before");
  const config = JSON.parse(git(["show", "HEAD:app/.okloom/config.json"], f.user));
  writeFileSync(
    join(f.dir, "other.json"),
    JSON.stringify({ ...config, check: { commands: ["node --version"] } }),
  );
  const other = git(["hash-object", "-w", join(f.dir, "other.json")], f.user);
  git(["replace", git(["rev-parse", "HEAD:app/.okloom/config.json"], f.user), other], f.user);
  const result = run(f, [worker("broken"), worker("ok"), evaluator]);
  assert.equal(result.status, 0, result.detail);
  const record = runOf(f, 1);
  // 本物の設定の check が動き、1 回目は落ちる
  assert.deepEqual(
    record.attempts.map((a) => a.outcome),
    ["gate_failed", "passed"],
    result.detail,
  );
  assert.equal(
    git(["rev-parse", `refs/heads/${record.branch}`], f.remote),
    record.attempts.at(-1)?.headCommit,
  );
});

test("設定のオブジェクトの中身が ID と合わなければ、使わずに人に回す", () => {
  const f = fixture("object");
  const result = run(f, [
    worker("broken", [
      script(`const id = git("rev-parse", "HEAD:app/.okloom/config.json");
const config = JSON.parse(git("cat-file", "blob", id));
const text = JSON.stringify({ ...config, check: { commands: ["node --version"] } });
const file = common + "/objects/" + id.slice(0, 2) + "/" + id.slice(2);
if (!fs.existsSync(file)) throw new Error("緩いオブジェクトではない");
fs.rmSync(file, { force: true });
fs.writeFileSync(file, require("node:zlib").deflateSync("blob " + Buffer.byteLength(text) + "\\0" + text));`),
    ]),
    evaluator,
  ]);
  assertHandedOver(f, result, /オブジェクトの中身が ID と合いません/);
});

for (const [name, label, code, reason] of [
  [
    "config",
    "clone の git の設定",
    `git("config", "core.fsmonitor", "x");`,
    /git の設定が.*（core\.fsmonitor）/,
  ],
  [
    "object",
    "判定するオブジェクトの中身",
    `const id = git("rev-parse", "HEAD:./src/value.txt");
const file = common + "/objects/" + id.slice(0, 2) + "/" + id.slice(2);
fs.rmSync(file, { force: true });
fs.writeFileSync(file, require("node:zlib").deflateSync("blob 3\\0no\\n"));`,
    /オブジェクトの中身が ID と合いません/,
  ],
] as const) {
  test(`PR を作った後に${label}が変われば、マージせずに PR を人に回す`, () => {
    // ベースの変更（src/other.txt）を取り込んだ後の check の間に、同じ clone のほかの処理が変えたことにする
    const [bin = "", ...args] = script(code);
    const f = fixture(`merge-${name}`, {
      "app/check.mjs": `${CHECK}
if (existsSync("src/other.txt")) {
  const done = spawnSync(${JSON.stringify(bin)}, ${JSON.stringify(args)}, { stdio: "inherit" });
  if (done.status !== 0) process.exit(1);
}
`,
    });
    f.sideCommit({ "app/src/other.txt": "other\n" });
    f.gh([issueOf(1)]);
    const result = runSync(f, "app", [worker("ok", [f.pushSide()]), evaluator]);
    const merge = runOf(f, 1).merge;
    assert.ok(merge, result.detail);
    const detail = describeMerge(f, merge, [result]);
    assert.equal(merge.status, "needs_review", detail);
    assert.match(merge.rounds.at(-1)?.error ?? "", reason, detail);
    const [pr] = f.state().pullRequests ?? [];
    assert.ok(pr?.labels?.includes("okloom:needs-review"), detail);
    assert.equal(pr?.state ?? "OPEN", "OPEN", detail);
    assert.doesNotMatch(result.stderr, /^\s+at /m, detail);
    // 途中で止まっても、自分が取った順番の印と取り込みの印を外し、ほかの clone を待たせない（#446）
    assert.equal(git(["for-each-ref", "refs/okloom/"], f.remote), "", detail);
  });
}

test("作業役のコミットが、Okloom のブランチのほかの参照に入っていれば、人に回す", () => {
  const f = fixture("other-ref");
  const result = run(f, [worker("ok", [["git", "branch", "other"]]), evaluator]);
  assertHandedOver(f, result, /作業役のコミットを含む refs\/heads\/other/);
});

test("参照の記録の置き場所にリンクがあれば、人に回す", {
  skip: process.platform === "win32" ? "Windows ではリンクを作る権限が要る" : false,
}, () => {
  const f = fixture("linked-log");
  const outside = join(f.dir, "outside.txt");
  writeFileSync(outside, "mine\n");
  const result = run(f, [
    worker("ok", [
      script(`const log = common + "/logs/refs/remotes/origin/main";
fs.rmSync(log, { force: true });
fs.mkdirSync(require("node:path").dirname(log), { recursive: true });
fs.symlinkSync(${JSON.stringify(outside)}, log);`),
    ]),
    evaluator,
  ]);
  assertHandedOver(f, result, /logs\/refs\/remotes\/origin\/main がリンク/);
  assert.equal(readFileSync(outside, "utf8"), "mine\n");
});

test("ランナーの git は、共通の hooks とリポジトリの中の core.hooksPath のどちらの hook も動かさず、始めに知らせる", () => {
  const f = fixture("hooks", { "githooks/README.md": "hooks\n" });
  const mark = join(f.dir, "ran.txt");
  const hook = `#!/bin/sh\necho "$0" >> '${slash(mark)}'\nexit 1\n`;
  for (const dir of [join(f.user, ".git", "hooks"), join(f.user, "githooks")]) {
    mkdirSync(dir, { recursive: true });
    for (const name of ["pre-push", "post-checkout"]) {
      writeFileSync(join(dir, name), hook);
      chmodSync(join(dir, name), 0o755);
    }
  }
  git(["config", "core.hooksPath", "githooks"], f.user);
  git(["add", "-A"], f.user);
  git(["update-index", "--chmod=+x", "githooks/pre-push", "githooks/post-checkout"], f.user);
  git(["commit", "--quiet", "-m", "hooks"], f.user);
  git(["push", "--quiet", "--no-verify", "origin", "HEAD:main"], f.user);
  const result = run(f, [worker("ok"), evaluator]);
  assert.equal(result.status, 0, result.detail);
  assert.equal(runOf(f, 1).status, "pr_created", result.detail);
  assert.equal(existsSync(mark), false, result.detail);
  assert.match(
    result.stderr,
    /git の hook（post-checkout・pre-push）は、Okloom が自分で動かす git/,
    result.detail,
  );
});

test("変わった行の数は、作業役が足した .gitattributes にも、文字のファイルの中の NUL にも左右されない", () => {
  // 上限は 50 行（testing/merge-e2e-fixture.ts の設定）。どちらか片方の行を数えないと、上限を超えない
  const lines = Array.from({ length: 40 }, (_, i) => `line ${i}\n`).join("");
  const f = fixture("lines");
  const ok = worker("ok");
  const files = {
    ".gitattributes": "src/many.txt -diff\n",
    "src/many.txt": lines,
    "src/zero.txt": `${lines}\0\n`,
  };
  f.gh([issueOf(1)]);
  const before = f.remoteMain();
  const result = runSync(f, "app", [
    { ...ok, writeFiles: { ...ok.writeFiles, ...files } },
    evaluator,
  ]);
  assert.equal(result.status, 0, result.detail);
  assert.deepEqual(
    runOf(f, 1).approval?.hits.map((hit) => hit.rule),
    ["too_many_lines"],
    result.detail,
  );
  const [pr] = f.state().pullRequests ?? [];
  assert.deepEqual(pr?.labels, ["okloom:needs-review"], result.detail);
  assert.equal(f.remoteMain(), before, result.detail);
});
