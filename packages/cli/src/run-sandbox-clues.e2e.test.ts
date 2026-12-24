/**
 * サンドボックスの中で動かない E2E を、記録に残らない失敗の手がかり（sandbox-signs.ts）とベースのコミットとの比べで見分ける
 * `okloom run` の E2E（docs/decisions.md「#420」）。本物の srt の中から、このテストが外で待ち受ける UNIX ソケットと
 * localhost のポートに接続させる
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  configOf,
  E2E,
  evaluator,
  fixture,
  issueOf,
  runOf,
  runSync,
  worker,
} from "./testing/merge-e2e-fixture.ts";
import { sandboxed, skipUnlessActive } from "./testing/sandbox-stages-e2e-fixture.ts";

// UNIX ソケットのパスは短くないと作れない（macOS は 104 文字まで）
const place = mkdtempSync(join(tmpdir(), "okl-"));
const servers: { close(): void }[] = [];
after(() => {
  for (const server of servers) server.close();
  rmSync(place, { recursive: true, force: true });
});

/** 外で待ち受ける。CLI を同期で動かす間も、OS が接続を受け付ける */
async function listen(target: string | null): Promise<number | null> {
  const server = createServer((socket) => socket.on("error", () => {}).end());
  servers.push(server);
  await new Promise<void>((resolve) => {
    if (target === null) server.listen(0, "127.0.0.1", resolve);
    else server.listen(target, resolve);
  });
  const address = server.address();
  return typeof address === "object" && address !== null ? address.port : null;
}

/** 外のサービスに接続する E2E。always なら、作業役が変える前のベースでも接続する */
function project(name: string, target: string | number, always: boolean) {
  const e2e = `${E2E}
import { connect } from "node:net";
if (${always} || !values.includes("value.txt=base")) {
  const socket = connect(${JSON.stringify(target)});
  socket.on("connect", () => socket.destroy());
  socket.on("error", (error) => { console.error(error); process.exitCode = 1; });
}
`;
  const config = {
    ...configOf("example:app"),
    maxFailures: 2,
    modes: { sandbox: "enforce", testQuality: "off" },
  };
  return fixture(name, {
    "app/.okloom/config.json": `${JSON.stringify(config, null, 2)}\n`,
    "app/e2e.mjs": e2e,
  });
}

test("ベースの E2E も、外の UNIX ソケットに届かずに同じように落ちるなら、作業役にやり直させず、直し方を添えて人に回す（#420）", {
  skip: sandboxed ? false : "この OS ではサンドボックスが効かない",
}, async (t) => {
  const socket = join(place, "engine.sock");
  await listen(socket);
  const f = project("clue-socket", socket, true);
  f.gh([issueOf(1)]);
  const result = runSync(f, "app", [worker("ok"), evaluator]);
  const run = runOf(f, 1);
  const detail = `${JSON.stringify([run.attempts, run.sandboxProbe], null, 2)}\n${result.detail}`;
  if (skipUnlessActive(t, run, detail)) return;
  assert.equal(run.status, "needs_human", detail);
  assert.equal(run.attempts.length, 1, detail);
  assert.equal(run.attempts[0]?.outcome, "blocked", detail);
  assert.equal(run.attempts[0]?.gate?.kind, "sandbox_unsupported", detail);
  const clue = { kind: "unix_socket", target: "engine.sock" };
  assert.equal(run.sandboxProbe?.outcome, "same", detail);
  assert.deepEqual(run.sandboxProbe?.clues, [clue], detail);
  assert.deepEqual(run.sandboxProbe?.baseClues, [clue], detail);
  const comments = (f.state().issues.find((i) => i.number === 1)?.comments ?? []).join("\n");
  assert.match(comments, /UNIX ソケット（`engine\.sock`）/, detail);
  assert.match(comments, /ベースのコミットの E2E も.*同じ手がかりで落ちました/, detail);
  assert.match(comments, /sandbox\.outside に足して.*毎回人に回ります/, detail);
  // コメントにはコマンドの出力も載る（その中のパスはプロジェクトのもの）。Okloom が足した文には手元のパスを入れない
  assert.equal(run.attempts[0]?.gate?.reason?.includes(place), false, detail);
});

test("外の localhost に届かなくても、ベースの E2E が通るなら作業役にやり直させ、手がかりと比べた結果を渡す（#420）", {
  skip:
    process.platform !== "linux" &&
    "中の localhost が外と別なのは Linux だけ（macOS では外の localhost に届く）",
}, async (t) => {
  const port = await listen(null);
  const f = project("clue-localhost", port ?? 0, false);
  f.gh([issueOf(2)]);
  const result = runSync(f, "app", [worker("ok"), worker("again"), evaluator]);
  const run = runOf(f, 2);
  const detail = `${JSON.stringify([run.attempts, run.sandboxProbe], null, 2)}\n${result.detail}`;
  if (skipUnlessActive(t, run, detail)) return;
  assert.equal(run.attempts.length, 2, detail);
  for (const attempt of run.attempts) {
    assert.equal(attempt.gate?.kind, "command_failed", detail);
    assert.match(
      attempt.feedback ?? "",
      new RegExp(`localhost のポート \`${port}\`.*ベースのコミットの E2E は.*通りました`),
      detail,
    );
  }
  assert.equal(run.sandboxProbe?.outcome, "passed", detail);
  assert.deepEqual(run.sandboxProbe?.clues, [{ kind: "localhost", target: String(port) }], detail);
});
