/**
 * 利用者の clone の設定・参照と、判定するコミットを、`okloom run` のどこで確かめるかの E2E（docs/decisions.md「#438」）。
 * 作業役の前の setup の変更と、実行の間に進んだベースの取り込みでは止めず、検証の間に変わったコミットでは PR を作らない。
 * 見つけた設定の違いが残っている間は、次の実行を始めない。共通の準備は testing/merge-e2e-fixture.ts
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { INCIDENT_FIELDS } from "./incident.ts";
import {
  configOf,
  evaluator,
  fixture,
  git,
  gitScript,
  issueOf,
  runOf,
  runSync,
  worker,
} from "./testing/merge-e2e-fixture.ts";

test("検証の間にコミットの中身が変わっていれば、PR を作らずに人に回す", () => {
  const f = fixture("during-gate");
  // 作業役が足したテスト。検証ゲートの check の中で、変えたファイルの 1 つを見せないディレクトリに替える
  const code = `const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const common = git("rev-parse", "--path-format=absolute", "--git-common-dir");
const id = git("rev-parse", "HEAD:app/src");
const entries = git("ls-tree", "--full-tree", id).split("\\n").filter((line) => !line.includes("big.txt"));
const data = Buffer.concat(entries.map((line) => {
  const [mode, , oid, name] = line.split(/\\s+/);
  return Buffer.concat([Buffer.from(mode + " " + name + "\\0"), Buffer.from(oid, "hex")]);
}));
const file = common + "/objects/" + id.slice(0, 2) + "/" + id.slice(2);
fs.rmSync(file, { force: true });
fs.writeFileSync(file, require("node:zlib").deflateSync(Buffer.concat([Buffer.from("tree " + data.length + "\\0"), data])));
`;
  const ok = worker("ok");
  f.gh([issueOf(1)]);
  const result = runSync(
    f,
    "app",
    [
      {
        ...ok,
        writeFiles: { ...ok.writeFiles, "src/big.txt": "x\n".repeat(3000), "tests/t.cjs": code },
      },
      evaluator,
    ],
    ["--no-merge"],
  );
  assert.equal(result.status, 1, result.detail);
  const record = runOf(f, 1);
  assert.equal(record.status, "needs_human", result.detail);
  assert.match(record.reason ?? "", /オブジェクトの中身が ID と合いません/, result.detail);
  assert.equal(f.state().pullRequests?.length ?? 0, 0, result.detail);
  assert.equal(git(["for-each-ref", "refs/heads/okloom"], f.remote), "", result.detail);
});

/** reftable のリポジトリを作れない git なら、その理由（git 2.45 から） */
const noReftable = (): string | false => {
  const { status, stdout } = spawnSync("git", ["version"], { encoding: "utf8" });
  const [, major, minor] = /^git version (\d+)\.(\d+)/.exec(stdout) ?? [];
  const ok = status === 0 && Number(major) * 1000 + Number(minor) >= 2045;
  return ok ? false : "この git は reftable に対応していない";
};

test("参照を reftable で持つリポジトリでも、PR まで進む", { skip: noReftable() }, () => {
  process.env.GIT_DEFAULT_REF_FORMAT = "reftable";
  let f: ReturnType<typeof fixture>;
  try {
    f = fixture("reftable");
  } finally {
    delete process.env.GIT_DEFAULT_REF_FORMAT;
  }
  assert.equal(git(["rev-parse", "--show-ref-format"], f.user), "reftable");
  f.gh([issueOf(1)]);
  const result = runSync(f, "app", [worker("ok"), evaluator], ["--no-merge"]);
  assert.equal(result.status, 0, result.detail);
  assert.equal(runOf(f, 1).status, "pr_created", result.detail);
});

/** clone の git の設定と、worktree のパスを含む hook を書く setup（hook を入れる道具と同じ形）。hook は動けば失敗する */
const HOOK_SETUP = `import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
git("config", "core.hooksPath", ".husky/_");
git("config", "submodule.lib.url", "https://git.example.test/lib.git");
const hooks = git("rev-parse", "--path-format=absolute", "--git-common-dir") + "/hooks";
mkdirSync(hooks, { recursive: true });
writeFileSync(hooks + "/pre-push", "#!/bin/sh\\n# " + process.cwd() + "\\nexit 1\\n", { mode: 0o755 });
`;

test("setup が clone の git の設定と、worktree のパスを含む hook を書いても、再現テストとやり直しを通って PR まで進む", () => {
  const f = fixture("hook-path", {
    "app/.okloom/config.json": JSON.stringify({
      ...configOf("example:app"),
      setup: ["node setup.mjs"],
    }),
    "app/setup.mjs": HOOK_SETUP,
  });
  const body = INCIDENT_FIELDS.map(({ label }) => `### ${label}\n\n1. ${label}の中身`).join("\n\n");
  f.gh([{ ...issueOf(1), body, labels: ["okloom", "example:app", "incident"] }]);
  const ok = worker("ok");
  const test = `import { readFileSync } from "node:fs";
process.exit(readFileSync("src/value.txt", "utf8").trim() === "ok" ? 0 : 1);
`;
  const verdict = (result: "pass" | "fail") => ({
    ...evaluator,
    structuredOutput: {
      criteria: [1, 2, 3].map((index) => ({
        index,
        result,
        reason: "理由",
        evidence: ["src/value.txt"],
      })),
      concerns: [],
      summary: "まとめ",
    },
  });
  const result = runSync(
    f,
    "app",
    [
      { ...ok, writeFiles: { ...ok.writeFiles, "tests/value.mjs": test } },
      verdict("fail"),
      { ...ok, writeFiles: { "src/more.txt": "more\n" } },
      verdict("pass"),
    ],
    ["--no-merge"],
  );
  assert.equal(result.status, 0, result.detail);
  const record = runOf(f, 1);
  assert.equal(record.status, "pr_created", result.detail);
  assert.deepEqual(
    record.attempts.map((a) => a.outcome),
    ["evaluator_failed", "passed"],
    result.detail,
  );
  assert.equal(git(["config", "core.hooksPath"], f.user), ".husky/_");
});

test("実行権だけを変えたファイルと、コミットの中で改行の形がそろっていないファイルがあっても、未コミットの変更に数えず、PR まで進む", () => {
  const f = fixture("mode-crlf", { "app/run.sh": "#!/bin/sh\necho 1\n" });
  const blob = join(f.dir, "crlf.txt");
  writeFileSync(blob, "1\r\n2\r\n");
  const id = git(["hash-object", "-w", "--no-filters", blob], f.side);
  git(["update-index", "--add", "--cacheinfo", `100644,${id},app/old.txt`], f.side);
  git(["commit", "--quiet", "-m", "CRLF のまま"], f.side);
  writeFileSync(join(f.side, ".gitattributes"), "*.txt text\n");
  git(["add", ".gitattributes"], f.side);
  git(["commit", "--quiet", "-m", "属性"], f.side);
  git(["push", "--quiet", "origin", "HEAD:main"], f.side);
  f.gh([issueOf(1)]);
  const ok = worker("ok");
  const commands = [
    // 改行の形がそろっていないファイルを、作業役のコミットで直さないように、変えたものだけを足す
    ["git", "add", "src/value.txt"],
    ["git", "commit", "--quiet", "-m", "value を ok"],
    ["git", "update-index", "--chmod=+x", "run.sh"],
    ["git", "commit", "--quiet", "-m", "実行権"],
    ["git", "checkout", "--", "run.sh"],
  ];
  const result = runSync(f, "app", [{ ...ok, commands }, evaluator], ["--no-merge"]);
  assert.equal(result.status, 0, result.detail);
  const record = runOf(f, 1);
  assert.equal(record.status, "pr_created", result.detail);
  assert.deepEqual(
    record.attempts.map((a) => a.outcome),
    ["passed"],
    result.detail,
  );
  // 確かめたい形のまま push されている
  const tree = (path: string) => git(["ls-tree", record.branch ?? "", path], f.remote);
  assert.match(tree("app/run.sh"), /^100755 /, result.detail);
  assert.ok(tree("app/old.txt").includes(id), result.detail);
});

test("作業役の後に clone の git の設定と hook が変わっていれば、git を動かさず、名前と再開のしかたを示して人に回す。違いが残っている間は Issue を取り込まず、元に戻すか記録を消せば進む", () => {
  const f = fixture("unsettled");
  const file = join(f.user, ".git", "okloom", "clone-changed.json");
  const mark = join(f.dir, "ran.txt");
  const hook = join(f.user, ".git", "hooks", "post-commit");
  // 動けば mark に書くプログラムを指す設定と、hook
  const program = worker("ok", [
    gitScript(`fs.writeFileSync(common + "/secret-value.sh", ${JSON.stringify(`#!/bin/sh\necho ran >> '${mark.replaceAll("\\", "/")}'\n`)}, { mode: 0o755 });
fs.mkdirSync(common + "/hooks", { recursive: true });
fs.writeFileSync(common + "/hooks/post-commit", "#!/bin/sh\\n", { mode: 0o755 });
git("config", "core.fsmonitor", common.replaceAll("\\\\", "/") + "/secret-value.sh");`),
  ]);
  const change = worker("ok", [gitScript(`git("config", "core.fsmonitor", "secret-value");`)]);
  const next = (number: number) => {
    f.gh([issueOf(number)]);
    return runSync(f, "app", [worker("ok"), evaluator], ["--no-merge"]);
  };
  f.gh([issueOf(1)]);
  const first = runSync(f, "app", [program, evaluator], ["--no-merge"]);
  assert.equal(first.status, 1, first.detail);
  const record = runOf(f, 1);
  assert.equal(record.status, "needs_human", first.detail);
  assert.match(
    record.reason ?? "",
    /clone の git の設定が、作業役を起動する前から変わっていました（core\.fsmonitor、hooks\/post-commit）.*自分で変えたもの.*okloom\/clone-changed\.json/,
    first.detail,
  );
  assert.equal(existsSync(mark), false, first.detail);
  assert.equal(f.state().pullRequests?.length ?? 0, 0, first.detail);
  assert.ok(f.state().issues[0]?.labels.includes("okloom:needs-human"), first.detail);
  const comments = f.state().issues[0]?.comments ?? [];
  assert.match(comments.join("\n"), /okloom:needs-human` ラベルを外すと/, first.detail);
  assert.doesNotMatch(first.stderr, /^\s+at /m, first.detail);
  // 変わった設定は読まず、取り込んだときに控えた接続で、自分の印だけを外す（#446）
  assert.equal(git(["for-each-ref", "refs/okloom/"], f.remote), "", first.detail);
  assert.match(readFileSync(file, "utf8"), /core\.fsmonitor/);
  assert.doesNotMatch(readFileSync(file, "utf8"), /secret-value/);
  const stopped = next(2);
  assert.equal(stopped.status, 1, stopped.detail);
  assert.match(
    stopped.stderr,
    /そのまま残っています（core\.fsmonitor、hooks\/post-commit）.*okloom\/clone-changed\.json/,
    stopped.detail,
  );
  assert.doesNotMatch(stopped.stderr, /^\s+at /m, stopped.detail);
  assert.deepEqual(f.state().issues[0]?.labels, issueOf(2).labels, stopped.detail);
  assert.equal(existsSync(mark), false, stopped.detail);
  // 元に戻すと、記録も消える
  git(["config", "--unset", "core.fsmonitor"], f.user);
  rmSync(hook);
  const restored = next(2);
  assert.equal(restored.status, 0, restored.detail);
  assert.equal(existsSync(file), false);
  // 自分で変えたものなら、記録を消して続ける
  f.gh([issueOf(3)]);
  assert.equal(runSync(f, "app", [change, evaluator], ["--no-merge"]).status, 1);
  assert.equal(next(4).status, 1);
  rmSync(file);
  const accepted = next(4);
  assert.equal(accepted.status, 0, accepted.detail);
});
