/**
 * 検証から push までが、作業役の後に決めた 1 つのコミットだけを扱うことの E2E（docs/decisions.md「#446」）。`okloom run`・
 * お試しモード・PoC で、検証の間に HEAD が動けば人に回し、管理しているファイルの書き換えだけなら判定するコミットの中身に
 * 戻して進む。setup の書き換えは、後の段のために残す。骨組みと最初の E2E は init-judged-commit.e2e.test.ts。共通の準備は testing/merge-e2e-fixture.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { LABEL_NEEDS_HUMAN, LABEL_POC } from "./forge.ts";
import { runsDirOf } from "./records.ts";
import { runCli } from "./testing/cli-run.ts";
import type { FakeRun } from "./testing/fake-claude.ts";
import {
  CHECK,
  configOf,
  E2E,
  evaluator,
  fixture,
  git,
  goodBody,
  issueOf,
  runArgs,
  runOf,
  runSync,
  worker,
  write,
} from "./testing/merge-e2e-fixture.ts";
import { MOVE_HEAD } from "./testing/move-head.ts";
import { callsOf, rewrittenItems } from "./testing/rewrites-e2e-fixture.ts";

const MOVED =
  /コマンドの後に、worktree の HEAD が、Okloom の決めたコミット（[0-9a-f]{12}）から別のコミット/;

/** check の中で HEAD を動かすテストを足す作業役 */
const mover = (): FakeRun => {
  const ok = worker("ok");
  return { ...ok, writeFiles: { ...ok.writeFiles, "tests/t.cjs": MOVE_HEAD } };
};

test("検証の間に HEAD が別のコミットに動いたら、PR を作らずに人に回し、判定したコミットを記録に残す", () => {
  const f = fixture("moved");
  f.gh([issueOf(1)]);
  const result = runSync(f, "app", [mover(), evaluator], ["--no-merge"]);
  assert.equal(result.status, 1, result.detail);
  const record = runOf(f, 1);
  assert.equal(record.status, "needs_human", result.detail);
  assert.match(record.reason ?? "", MOVED, result.detail);
  assert.equal(f.state().pullRequests?.length ?? 0, 0, result.detail);
  assert.equal(git(["for-each-ref", "refs/heads/okloom"], f.remote), "", result.detail);
  // 止まった実行の記録にも、作業役の費用と、判定するはずだったコミットが残る
  const [attempt] = record.attempts;
  assert.equal(record.attempts.length, 1, result.detail);
  assert.deepEqual(record.commits, [attempt?.headCommit], result.detail);
  const subject = git(["log", "-1", "--format=%s", record.commits[0] ?? ""], f.user);
  assert.equal(subject, "value を ok", result.detail);
});

test("お試しモードでも、検証の間に HEAD が動いたら合格にせずに人に回す", () => {
  const f = fixture("moved-local");
  write(join(f.user, "app"), {
    ".okloom/inbox/1-value.md": `# value を ok にする\n\n${goodBody("value を ok にする").replaceAll("### ", "## ")}`,
  });
  const result = runSync(f, "app", [mover(), evaluator], ["--local"]);
  assert.equal(result.status, 1, result.detail);
  const record = runOf(f, 1);
  assert.equal(record.status, "needs_human", result.detail);
  assert.match(record.reason ?? "", MOVED, result.detail);
  const outbox = readFileSync(join(f.user, "app", ".okloom", "outbox", "1.md"), "utf8");
  assert.match(outbox, MOVED, result.detail);
});

test("PoC でも、検証の間に HEAD が動いた試作は動いたことにせず、判定したコミットだけを push する", () => {
  const f = fixture("moved-poc");
  const body = `## ゴール\n作り方を決める\n\n## 理由\n速さが変わるため\n\n## 案\n### A：一つ目\n一つ目\n\n### B：二つ目\n二つ目\n
## 比べる観点と指標\n- 表示されること\n- \`startup_ms\`：起動の時間（小さいほうがよい）\n\n## 捨てる日\n2099-12-31\n\n## スモークテスト\n\`\`\`shell\nnode smoke.cjs\n\`\`\`\n`;
  f.gh([{ number: 7, title: "作り方", body, labels: [LABEL_POC, "example:app"] }]);
  const prototype: FakeRun = {
    expect: { agent: "okloom:worker" },
    writeFiles: {
      "smoke.cjs": `const fs = require("node:fs");
fs.mkdirSync("poc/evidence", { recursive: true });
fs.writeFileSync("poc/evidence/screen.png", "evidence");
${MOVE_HEAD}`,
    },
    commands: [
      ["git", "add", "-A"],
      ["git", "commit", "--quiet", "-m", "試作"],
    ],
    result: "作りました",
    costUsd: 0.5,
  };
  const { options } = runArgs(f, "app", [prototype, prototype]);
  const result = runCli(["poc", "--issue", "7"], options);
  const [issue] = f.state().issues;
  assert.ok(issue?.labels.includes(LABEL_NEEDS_HUMAN), result.detail);
  const refs = git(
    ["for-each-ref", "--format=%(refname) %(subject)", "refs/heads/okloom"],
    f.remote,
  );
  // 作れなかった試作のブランチは、判定したコミットのまま
  assert.deepEqual(
    refs.split("\n").map((line) => line.split(" ")[1]),
    ["試作", "試作"],
    result.detail,
  );
  assert.match(issue?.comments?.join("\n") ?? "", MOVED, result.detail);
});

test("check が、この変更に含まれるファイルを整形しても止めず、元に戻して知らせ、評価役と push は判定したコミットの中身を見る。評価役が check を動かし直しても戻して判定を使い、合格しても人に回す", () => {
  const f = fixture("formatter", {
    // 末尾の改行を足すフォーマッターと、管理外の出力
    "app/check.mjs": `${CHECK}
import { writeFileSync } from "node:fs";
const text = readFileSync("src/value.txt", "utf8");
if (!text.endsWith("\\n")) writeFileSync("src/value.txt", text + "\\n");
writeFileSync("evidence.log", "log\\n");
`,
  });
  f.gh([issueOf(1)]);
  const unformatted: FakeRun = { ...worker("ok"), writeFiles: { "src/value.txt": "ok" } };
  const seen = `const fs = require("node:fs");
if (fs.readFileSync("src/value.txt", "utf8") !== "ok") throw new Error("整形した中身のまま");
if (!fs.existsSync("evidence.log")) throw new Error("管理外の出力がない");`;
  const result = runSync(f, "app", [
    unformatted,
    {
      ...evaluator,
      commands: [
        [process.execPath, "-e", seen],
        [process.execPath, "check.mjs"],
      ],
    },
  ]);
  assert.equal(result.status, 0, result.detail);
  // 整形したのは変更に含まれるファイルなので、人に回す
  assert.deepEqual(rewrittenItems(f, result), [
    "check: app/src/value.txt（この変更に含まれるファイル）",
  ]);
  assert.match(
    result.stdout,
    /1 回目：check が書き換えたファイルを、元に戻しました（app\/src\/value\.txt）/,
  );
  // 評価役が動かし直した check の書き換え（#469）
  assert.match(
    f.state().pullRequests?.[0]?.body ?? "",
    /動かし直したテストが次のファイルを書き換えた[\s\S]*- この変更に含まれるファイル: `app\/src\/value\.txt`/,
    result.detail,
  );
  const [, judged] = callsOf(f);
  assert.match(judged?.prompt ?? "", /コミットの中身では満たされていない完了条件がないか/);
  assert.ok(judged?.prompt?.includes(JSON.stringify(["app/src/value.txt"])), result.detail);
  assert.doesNotMatch(judged?.prompt ?? "", /変更のせいにせず/);
  // 評価役の git にも、ランナーと同じコミットを見せる
  assert.equal(judged?.gitEnv?.GIT_NO_REPLACE_OBJECTS, "1", result.detail);
  assert.equal(judged?.gitEnv?.GIT_GRAFT_FILE, "/dev/null", result.detail);
  const record = runOf(f, 1);
  const branch = `refs/heads/${record.branch}`;
  assert.equal(git(["rev-parse", branch], f.remote), record.attempts[0]?.headCommit);
  assert.equal(git(["cat-file", "-s", `${branch}:app/src/value.txt`], f.remote), "2");
});

/** 管理しているファイルを書き換える setup。move.cjs があれば動かす */
const REWRITES = `import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
writeFileSync("gen.txt", "setup\\n");
if (existsSync("move.cjs")) execFileSync(process.execPath, ["move.cjs"]);
`;
const withSetup = {
  "app/.okloom/config.json": JSON.stringify({
    ...configOf("example:app"),
    setup: ["node setup.mjs"],
  }),
  "app/setup.mjs": REWRITES,
  "app/gen.txt": "コミット\n",
};
test("setup が管理しているファイルを書き換えるプロジェクトも、マージまで進む。check と E2E は書き換えのある状態で動かし、評価役と push はコミットの中身を見る", () => {
  const needsSetup = `
if (readFileSync("gen.txt", "utf8") !== "setup\\n") {
  console.error("setup の書き換えがない");
  process.exit(1);
}
`;
  const f = fixture("setup-rewrites", {
    ...withSetup,
    // 後の段の書き換えは戻る
    "app/check.mjs": `import { writeFileSync } from "node:fs";\n${CHECK}${needsSetup}writeFileSync("gen.txt", "check\\n");\n`,
    "app/e2e.mjs": `${E2E}${needsSetup}`,
  });
  f.sideCommit({ "app/src/other.txt": "other\n" });
  f.gh([issueOf(1)]);
  const seen = `const text = require("node:fs").readFileSync("gen.txt", "utf8").trim();
if (text !== "コミット") throw new Error("コミットの中身ではない: " + text);`;
  const result = runSync(f, "app", [
    // 作業役は、書き換えを戻さなくても、変更だけをコミットできる
    worker("ok", [[process.execPath, "-e", seen], f.pushSide()]),
    { ...evaluator, commands: [[process.execPath, "-e", seen]] },
  ]);
  assert.equal(result.status, 0, result.detail);
  const record = runOf(f, 1);
  assert.equal(record.merge?.status, "merged", result.detail);
  assert.deepEqual(
    record.attempts[0]?.gate?.rewrites?.map((r) => [r.stage, r.overlapping, r.others]),
    [
      ["setup", [], ["app/gen.txt"]],
      ["check", [], ["app/gen.txt"]],
    ],
    result.detail,
  );
  assert.deepEqual(record.baseRewrites, { setup: ["app/gen.txt"], check: ["app/gen.txt"] });
  assert.equal(git(["show", "main:app/gen.txt"], f.remote), "コミット", result.detail);
  const calls = readFileSync(join(f.dir, "claude-script.json.calls.jsonl"), "utf8");
  assert.match(
    calls,
    /setup・check が書き換えました。[^"]*変更の一部として判定しないでください/,
    result.detail,
  );
  assert.match(calls, /setup のコマンドを動かし直してください。.*app\/gen\.txt/, result.detail);
  // clone の設定を書かない setup は、ベースのコミットだけの worktree では動かさない
  const logs = join(runsDirOf(f.user), record.runId, "merge-1", "logs");
  assert.ok(existsSync(join(logs, "setup-1.log")), result.detail);
  assert.ok(!existsSync(join(logs, "base-setup-1.log")), result.detail);
});

test("作業役の前の setup の間に HEAD が動いたら、作業役を起動せずに人に回す", () => {
  const f = fixture("base-setup-moves", { ...withSetup, "app/move.cjs": MOVE_HEAD });
  f.gh([issueOf(1)]);
  const result = runSync(f, "app", [worker("ok"), evaluator], ["--no-merge"]);
  assert.equal(result.status, 1, result.detail);
  const record = runOf(f, 1);
  assert.equal(record.status, "needs_human", result.detail);
  assert.match(record.reason ?? "", MOVED, result.detail);
  assert.equal(record.attempts.length, 0, result.detail);
});
