/**
 * 検証から push までが、作業役の後に決めた 1 つのコミットだけを扱うことの E2E（docs/decisions.md「#446」）。`okloom run`・
 * お試しモード・PoC で、検証の間に HEAD が動けば人に回し、管理しているファイルの書き換えだけなら判定するコミットの中身に
 * 戻して進む。骨組みと最初の E2E は init-judged-commit.e2e.test.ts。共通の準備は testing/merge-e2e-fixture.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { LABEL_NEEDS_HUMAN, LABEL_POC } from "./forge.ts";
import { runCli } from "./testing/cli-run.ts";
import type { FakeRun } from "./testing/fake-claude.ts";
import {
  CHECK,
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

const MOVED = /検証の間に、worktree の HEAD が判定するコミット（[0-9a-f]{12}）から別のコミット/;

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

test("check が管理しているファイルを整形しても止めず、評価役と push は判定したコミットの中身を見る", () => {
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
  const result = runSync(
    f,
    "app",
    [unformatted, { ...evaluator, commands: [[process.execPath, "-e", seen]] }],
    ["--no-merge"],
  );
  assert.equal(result.status, 0, result.detail);
  const record = runOf(f, 1);
  assert.equal(record.status, "pr_created", result.detail);
  assert.match(result.stdout, /1 回目：検証ゲート/, result.detail);
  const branch = `refs/heads/${record.branch}`;
  assert.equal(git(["rev-parse", branch], f.remote), record.attempts[0]?.headCommit);
  assert.equal(git(["cat-file", "-s", `${branch}:app/src/value.txt`], f.remote), "2");
});
