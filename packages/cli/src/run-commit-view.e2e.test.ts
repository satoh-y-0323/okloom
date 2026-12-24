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
  worker,
} from "./testing/merge-e2e-fixture.ts";

/** 作業役の台本のコマンド。git(...) と common（git の共通ディレクトリ）を使える */
const script = (code: string): string[] => [
  process.execPath,
  "-e",
  `const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const common = git("rev-parse", "--path-format=absolute", "--git-common-dir");
${code}`,
];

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

for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
  test(`コミットの中身と作業ツリーの中身が違えば、index の印（${flag}）に関係なく不合格にしてやり直させる`, () => {
    const f = fixture(`index${flag}`);
    const result = run(f, [
      // コミットの中は check に落ちる中身、作業ツリーは通る中身
      worker("broken", [
        ["git", "update-index", flag, "src/value.txt"],
        script(`fs.writeFileSync("src/value.txt", "ok\\n");`),
      ]),
      {
        ...worker("ok"),
        commands: [
          ["git", "update-index", "--no-assume-unchanged", "src/value.txt"],
          ["git", "update-index", "--no-skip-worktree", "src/value.txt"],
          ...(worker("ok").commands ?? []),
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
    assert.equal(git(["show", `${branch}:app/src/value.txt`], f.remote), "ok", result.detail);
  });
}

test("作業役の後にオブジェクトの置き換えが増えていれば、人に回す", () => {
  const f = fixture("replace");
  const result = run(f, [
    worker("broken", [
      script(`const made = git("rev-parse", "HEAD");
fs.writeFileSync("src/value.txt", "ok\\n");
git("add", "-A");
git("replace", made, git("commit-tree", git("write-tree"), "-p", "HEAD~1", "-m", "x"));
git("reset", "--quiet", "--hard", "HEAD");`),
    ]),
    evaluator,
  ]);
  assertHandedOver(f, result, /オブジェクトの置き換え refs\/replace\//);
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

test("作業役の後に clone の git の設定が変わっていれば、git を動かさずに人に回す", () => {
  const f = fixture("clone-config");
  const mark = join(f.dir, "ran.txt");
  const result = run(f, [
    worker("ok", [
      script(`fs.writeFileSync(common + "/tool.sh", "#!/bin/sh\\necho ran >> '${slash(mark)}'\\n", { mode: 0o755 });
git("config", "core.fsmonitor", common.replaceAll("\\\\", "/") + "/tool.sh");`),
    ]),
    evaluator,
  ]);
  assertHandedOver(
    f,
    result,
    /clone の git の設定が、作業役を起動する前から変わっていました（core\.fsmonitor）/,
  );
  assert.equal(existsSync(mark), false, result.detail);
  // 設定を直すまでは origin にも触れないので、残った印の外し方を示す
  assert.match(result.stderr, /印を外せませんでした。.*okloom clean --claim 1 で/, result.detail);
});

test("作業役の後に clone の hook が増えていれば、名前と再開のしかたを示して人に回す", () => {
  const f = fixture("clone-hooks");
  const result = run(f, [
    worker("ok", [
      script(`fs.mkdirSync(common + "/hooks", { recursive: true });
fs.writeFileSync(common + "/hooks/post-commit", "#!/bin/sh\\n", { mode: 0o755 });`),
    ]),
    evaluator,
  ]);
  assertHandedOver(f, result, /（hooks\/post-commit）.*自分で変えたもの.*動かし直すと/);
  const comments = f.state().issues[0]?.comments ?? [];
  assert.match(comments.join("\n"), /okloom:needs-human` ラベルを外すと/, result.detail);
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

for (const place of ["共通の hooks", "リポジトリの中の core.hooksPath"]) {
  test(`ランナーの git は、${place} の hook を動かさず、始めに知らせる`, () => {
    const inside = place !== "共通の hooks";
    const f = fixture(
      inside ? "hooks-path" : "hooks-common",
      inside ? { "githooks/README.md": "hooks\n" } : {},
    );
    const mark = join(f.dir, "ran.txt");
    const hook = `#!/bin/sh\necho "$0" >> '${slash(mark)}'\nexit 1\n`;
    const dir = inside ? join(f.user, "githooks") : join(f.user, ".git", "hooks");
    mkdirSync(dir, { recursive: true });
    for (const name of ["pre-push", "post-checkout"]) {
      writeFileSync(join(dir, name), hook);
      chmodSync(join(dir, name), 0o755);
    }
    if (inside) {
      git(["config", "core.hooksPath", "githooks"], f.user);
      git(["add", "-A"], f.user);
      git(["update-index", "--chmod=+x", "githooks/pre-push", "githooks/post-checkout"], f.user);
      git(["commit", "--quiet", "-m", "hooks"], f.user);
      git(["push", "--quiet", "--no-verify", "origin", "HEAD:main"], f.user);
    }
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
}

// 上限は 50 行（testing/merge-e2e-fixture.ts の設定）
const MANY = Array.from({ length: 80 }, (_, i) => `line ${i}\n`).join("");
for (const [name, label, files] of [
  [
    "attributes",
    "作業役が足した .gitattributes",
    { ".gitattributes": "* -diff\n", "src/many.txt": MANY },
  ],
  ["nul", "文字のファイルの中の NUL", { "src/many.txt": `${MANY}\0\n` }],
] as const) {
  test(`変わった行の数は、${label} に左右されない`, () => {
    const f = fixture(`lines-${name}`);
    const ok = worker("ok");
    f.gh([issueOf(1)]);
    const before = f.remoteMain();
    const result = runSync(f, "app", [
      { ...ok, writeFiles: { ...ok.writeFiles, ...files } },
      evaluator,
    ]);
    assert.equal(result.status, 0, result.detail);
    const [pr] = f.state().pullRequests ?? [];
    assert.deepEqual(pr?.labels, ["okloom:needs-review"], result.detail);
    assert.equal(f.remoteMain(), before, result.detail);
  });
}
