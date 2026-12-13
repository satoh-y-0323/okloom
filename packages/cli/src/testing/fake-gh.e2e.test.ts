/**
 * 偽の gh そのものの試験。失敗で終わっても状態の印（<状態>.lock）が残らないこと（#199 で見つかった、ないラベルを
 * 付けようとして失敗すると印が残り、次の gh が 30 秒待って止まる不具合）と、コメントの問い合わせ（M6 #201）
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { FakeGhState } from "./fake-gh.ts";

const fakeGh = fileURLToPath(new URL("./fake-gh.ts", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "okloom-fake-gh-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function gh(statePath: string, args: readonly string[], input = "") {
  return spawnSync(process.execPath, [fakeGh, ...args], {
    encoding: "utf8",
    input,
    env: { ...process.env, OKLOOM_FAKE_GH_STATE: statePath },
    timeout: 60_000,
  });
}

test("失敗で終わっても状態の印を残さない", () => {
  const statePath = join(dir, "lock.json");
  const state: FakeGhState = {
    labels: [],
    issues: [{ number: 1, title: "t", body: "", labels: [] }],
  };
  writeFileSync(statePath, JSON.stringify(state));
  const failed = gh(statePath, ["issue", "edit", "1", "--add-label", "okloom:missing"]);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /'okloom:missing' not found/);
  assert.equal(existsSync(`${statePath}.lock`), false);
  // 次の gh はすぐ動く
  const started = Date.now();
  const next = gh(statePath, ["issue", "view", "1", "--json", "labels"]);
  assert.equal(next.status, 0, next.stderr);
  assert.ok(Date.now() - started < 20_000);
});

test("コメントの問い合わせは、Okloom のコメントとほかの人のコメントを書いた時刻の順に返す", () => {
  const statePath = join(dir, "comments.json");
  const state: FakeGhState = {
    labels: [],
    viewer: "bot-operator",
    issues: [
      {
        number: 2,
        title: "t",
        body: "",
        labels: [],
        replies: [
          { author: "dev", editors: ["outsider"], body: "返事", createdAt: "2026-01-01T00:00:01Z" },
        ],
      },
    ],
  };
  writeFileSync(statePath, JSON.stringify(state));
  assert.equal(gh(statePath, ["issue", "comment", "2", "--body-file", "-"], "質問").status, 0);
  const result = gh(statePath, [
    "api",
    "graphql",
    "-f",
    "query=query { repository { issue { comments(first: 100) { nodes { id } } } } }",
    "-F",
    "number=2",
  ]);
  assert.equal(result.status, 0, result.stderr);
  const comments = JSON.parse(result.stdout).data.repository.issue.comments;
  assert.equal(comments.totalCount, 2);
  assert.deepEqual(
    comments.nodes.map((node: { id: string; body: string; author: { login: string } }) => [
      node.id,
      node.body,
      node.author.login,
    ]),
    [
      ["IC_reply_0", "返事", "dev"],
      ["IC_okloom_2_0", "質問", "bot-operator"],
    ],
  );
  assert.deepEqual(comments.nodes[0].userContentEdits, {
    totalCount: 1,
    nodes: [{ editor: { __typename: "User", login: "outsider" } }],
  });
  const saved = JSON.parse(readFileSync(statePath, "utf8")) as FakeGhState;
  assert.equal(saved.issues[0]?.commentedAt?.length, 1);
});
