/**
 * `okloom run` の自動マージの間に clone の git の設定と hook が変わる場面の E2E（docs/decisions.md「#446」）。順番を待つ間に
 * 設定が変われば PR を人に回す。取り込んだベースの setup が hook を書き直すプロジェクトは、マージまで進み、次の実行も
 * 止まらない。ほかの設定に新しい値を書けば、人に回す。そのベースの setup が通らないときと、マージの後に設定が変わったときは、事実に合う文で人に知らせる。共通の準備は testing/merge-e2e-fixture.ts
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { runsDirOf } from "./records.ts";
import { MERGE_LOCK_NAME, originLocks } from "./remote-lock.ts";
import {
  CHECK,
  configOf,
  describeMerge,
  E2E,
  evaluator,
  fixture,
  git,
  issueOf,
  runAsync,
  runOf,
  runSync,
  worker,
} from "./testing/merge-e2e-fixture.ts";
import { waitUntil } from "./testing/wait.ts";

test("マージの順番を待つ間に clone の git の設定が変わったら、PR に印とコメントを付けて人に回す", async () => {
  const f = fixture("lock-config");
  f.gh([issueOf(1)]);
  // ほかの clone の実行が、順番を持っている
  const held = originLocks(f.side).tryTake(MERGE_LOCK_NAME, {
    runId: "other",
    takenAt: new Date().toISOString(),
    by: null,
  });
  assert.equal(held.kind, "taken");
  const pending = runAsync(f, "app", [worker("ok"), evaluator], "claude-script.json");
  await waitUntil(
    "順番待ちに入るの",
    () => /のマージが終わるのを待っています/.test(pending.stdout()),
    60_000,
    () => pending.stdout(),
  );
  git(["config", "alias.st", "status"], f.user);
  const result = await pending;
  const record = runOf(f, 1);
  assert.equal(record.status, "pr_created", result.detail);
  assert.ok(record.merge, result.detail);
  const detail = describeMerge(f, record.merge, [result]);
  assert.equal(record.merge.status, "needs_review", detail);
  const [pr] = f.state().pullRequests ?? [];
  assert.deepEqual(pr?.labels, ["okloom:needs-review"], detail);
  assert.equal(pr?.state ?? "OPEN", "OPEN", detail);
  assert.match(pr?.comments?.at(-1) ?? "", /git の設定が.*（alias\.st）/, detail);
  // PR があるので、Issue には「PR を作れなかった」とは書かない
  const [issue] = f.state().issues;
  assert.deepEqual(issue?.labels, issueOf(1).labels, detail);
  assert.doesNotMatch((issue?.comments ?? []).join("\n"), /人に回し/, detail);
  assert.equal(record.commits.length, 1, detail);
  // 自分の取り込みの印は外し、ほかの実行の順番の印は残す
  const refs = git(["for-each-ref", "--format=%(refname)", "refs/okloom/"], f.remote);
  assert.equal(refs, "refs/okloom/merge-lock", detail);
});

/** hook を tool.txt から、hook ではない設定を setting.txt から、clone に書く setup */
const SETUP = `import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const read = (name) => readFileSync(name, "utf8").trim();
const version = read("tool.txt");
const hooks = git("rev-parse", "--path-format=absolute", "--git-common-dir") + "/hooks";
mkdirSync(hooks, { recursive: true });
writeFileSync(hooks + "/pre-push", "#!/bin/sh\\n# " + version + " " + process.cwd() + "\\n", { mode: 0o755 });
git("config", "tool.setting", read("setting.txt"));
`;

const withSetup = {
  "app/.okloom/config.json": JSON.stringify({
    ...configOf("example:app"),
    setup: ["node setup.mjs"],
  }),
  "app/setup.mjs": SETUP,
  "app/tool.txt": "1\n",
  "app/setting.txt": "first\n",
};

test("実行の間にベースの hook が更新されても、取り込んでマージまで進み、次の実行も止まらない", () => {
  const f = fixture("setup-updated", withSetup);
  f.sideCommit({ "app/tool.txt": "2\n" });
  f.gh([issueOf(1)]);
  const first = runSync(f, "app", [worker("ok", [f.pushSide()]), evaluator]);
  assert.equal(first.status, 0, first.detail);
  const { merge } = runOf(f, 1);
  assert.ok(merge, first.detail);
  assert.equal(merge.status, "merged", describeMerge(f, merge, [first]));
  const hook = () => readFileSync(join(f.user, ".git", "hooks", "pre-push"), "utf8");
  assert.match(hook(), /# 2 /);

  // 前の実行の hook が残っている clone で、もう一度ベースが更新される
  git(["pull", "--quiet", "--rebase"], f.side);
  f.sideCommit({ "app/tool.txt": "3\n" });
  f.gh([issueOf(2)]);
  const next = worker("ok", [f.pushSide()]);
  const second = runSync(f, "app", [
    { ...next, writeFiles: { "src/next.txt": "next\n" } },
    evaluator,
  ]);
  assert.equal(second.status, 0, second.detail);
  const after = runOf(f, 2);
  assert.equal(after.merge?.status, "merged", second.detail);
  assert.match(hook(), /# 3 /);
  const logs = join(runsDirOf(f.user), after.runId, "merge-1", "logs");
  assert.ok(existsSync(join(logs, "base-setup-1.log")), second.detail);
  assert.equal(git(["for-each-ref", "refs/okloom/"], f.remote), "", second.detail);
});

test("実行の間に更新されたベースの setup が、hook ではない設定に新しい値を書いたら、git を動かさずに PR を人に回し、記録を消せば次の実行から進む", () => {
  const f = fixture("setting-updated", withSetup);
  f.sideCommit({ "app/setting.txt": "second\n" });
  f.gh([issueOf(1)]);
  const first = runSync(f, "app", [worker("ok", [f.pushSide()]), evaluator]);
  const { merge } = runOf(f, 1);
  assert.ok(merge, first.detail);
  const detail = describeMerge(f, merge, [first]);
  assert.equal(merge.status, "needs_review", detail);
  const [pr] = f.state().pullRequests ?? [];
  assert.deepEqual(pr?.labels, ["okloom:needs-review"], detail);
  assert.equal(pr?.state ?? "OPEN", "OPEN", detail);
  // 違った設定の名前と、次にすることを書く。値は出さない
  const comment = pr?.comments?.at(-1) ?? "";
  assert.match(comment, /git の設定が.*（tool\.setting）/, detail);
  assert.match(comment, /git config --list --show-origin/, detail);
  assert.match(comment, /clone-changed\.json/, detail);
  assert.doesNotMatch(`${comment}${first.stdout}${first.stderr}`, /second/, detail);

  f.gh([issueOf(2)]);
  const next = { ...worker("ok"), writeFiles: { "src/next.txt": "next\n" } };
  const stopped = runSync(f, "app", [next, evaluator], ["--no-merge"]);
  assert.notEqual(stopped.status, 0, stopped.detail);
  assert.match(stopped.stderr, /tool\.setting/, stopped.detail);
  rmSync(join(f.user, ".git", "okloom", "clone-changed.json"));
  const second = runSync(f, "app", [next, evaluator], ["--no-merge"]);
  assert.equal(second.status, 0, second.detail);
  assert.equal(runOf(f, 2).status, "pr_created", second.detail);
});

test("取り込んだベースの setup が通らなければ、作業役のせいにせず、環境の失敗として PR を人に回す", () => {
  const f = fixture("base-setup-fails", withSetup);
  f.sideCommit({ "app/setup.mjs": `${SETUP}process.exit(3);\n` });
  f.gh([issueOf(1)]);
  const result = runSync(f, "app", [worker("ok", [f.pushSide()]), evaluator]);
  const record = runOf(f, 1);
  assert.ok(record.merge, result.detail);
  const detail = describeMerge(f, record.merge, [result]);
  assert.equal(record.merge.status, "needs_review", detail);
  assert.equal(record.merge.rounds[0]?.gate?.kind, "base_setup_failed", detail);
  const [pr] = f.state().pullRequests ?? [];
  assert.deepEqual(pr?.labels, ["okloom:needs-review"], detail);
  const comment = pr?.comments?.at(-1) ?? "";
  assert.match(comment, /最新のベースブランチの setup が通らないので/, detail);
  assert.match(comment, /作業役の変更のためではありません/, detail);
  assert.doesNotMatch(comment, /検証ゲートで落ちました/, detail);
});

test("マージした後の検証の間に clone の設定が変わったら、検証で落ちたのではなく、確かめられなかったと知らせる", () => {
  // マージ後のベースブランチの先端（ブランチを取り出していない）でだけ、clone の設定を変える
  const changes = `
const git = (...args) => spawnSync("git", args, { encoding: "utf8" }).stdout.trim();
if (git("symbolic-ref", "--quiet", "HEAD") === "" && git("rev-parse", "HEAD") === git("ls-remote", "origin", "refs/heads/main").split(/\\s/)[0]) {
  git("config", "alias.st", "status");
}
`;
  const f = fixture("after-merge-config", { "app/check.mjs": `${CHECK}${changes}` });
  f.gh([issueOf(1)]);
  const result = runSync(f, "app", [worker("ok"), evaluator]);
  assert.equal(result.status, 1, result.detail);
  const { merge } = runOf(f, 1);
  assert.ok(merge, result.detail);
  const detail = describeMerge(f, merge, [result]);
  assert.equal(merge.status, "base_failed", detail);
  assert.match(merge.reason ?? "", /検証ゲートを動かせず、確かめられませんでした/, detail);
  const issue = f.state().issues.at(-1);
  assert.match(issue?.title ?? "", /検証できませんでした/, detail);
  assert.match(issue?.body ?? "", /git の設定が.*（alias\.st）/, detail);
  assert.doesNotMatch(`${issue?.title}${issue?.body}`, /検証で落ちました|リバート/, detail);
});

test("検証の間のベースの setup の間に、clone の hook ではない設定が変わったら、PR を作らずに人に回す", async () => {
  const marks = mkdtempSync(join(tmpdir(), "okloom-setup-marks-"));
  after(() => rmSync(marks, { recursive: true, force: true }));
  const mark = (name: string) => join(marks, name);
  const file = (name: string) => JSON.stringify(mark(name));
  const f = fixture("base-setup-config", {
    "app/.okloom/config.json": withSetup["app/.okloom/config.json"],
    // 判定するコミットの E2E の後の setup（ベースのコミットのもの）だけが、設定が変わるまで待つ
    "app/setup.mjs": `import { existsSync, writeFileSync } from "node:fs";
if (existsSync(${file("judged")}) && !existsSync("extra.json")) {
  writeFileSync(${file("started")}, "");
  const until = Date.now() + 60_000;
  while (!existsSync(${file("changed")}) && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
}
`,
    "app/gen.txt": "コミット\n",
    "app/e2e.mjs": `${E2E}import { existsSync } from "node:fs";
if (existsSync("extra.json")) writeFileSync(${file("judged")}, "");
writeFileSync("gen.txt", "e2e\\n");
`,
  });
  f.gh([issueOf(1)]);
  const change = worker("ok");
  const files = { ...change.writeFiles, "extra.json": "{}\n" };
  const runs = [{ ...change, writeFiles: files }, evaluator];
  const pending = runAsync(f, "app", runs, "claude-script.json");
  await waitUntil(
    "ベースの setup が始まるの",
    () => existsSync(mark("started")),
    60_000,
    () => pending.stdout(),
  );
  git(["config", "alias.st", "status"], f.user);
  writeFileSync(mark("changed"), "");
  const result = await pending;
  const record = runOf(f, 1);
  assert.equal(record.status, "needs_human", result.detail);
  assert.match(record.reason ?? "", /git の設定が.*（alias\.st）/, result.detail);
  assert.equal(f.state().pullRequests?.length ?? 0, 0, result.detail);
  // 記録が残り、次の実行も始めない
  const next = runSync(f, "app", [worker("ok"), evaluator]);
  assert.notEqual(next.status, 0, next.detail);
  assert.match(next.stderr, /alias\.st/, next.detail);
});
