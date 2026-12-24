import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  clueNote,
  cluesOf,
  loopbackPortsIn,
  type OutsideProbe,
  readNetCounts,
  refusedPathsIn,
  SANDBOX_SIGNS,
  sharedClues,
  withNetCounts,
} from "./sandbox-signs.ts";

const dir = mkdtempSync(join(tmpdir(), "okloom-sandbox-signs-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const outside = (ports: readonly number[], sockets: readonly string[] = []): OutsideProbe => ({
  listening: async (port) => ports.includes(port),
  isSocket: (path) => sockets.includes(path),
});

test("手がかりの文のデータには、どれも読める正規表現と、https の出典と取得日がある（#420）", () => {
  assert.equal(new Set(SANDBOX_SIGNS.map((s) => s.id)).size, SANDBOX_SIGNS.length);
  for (const sign of SANDBOX_SIGNS) {
    assert.ok(sign.patterns.length > 0 && sign.sources.length > 0, sign.id);
    for (const pattern of sign.patterns) new RegExp(pattern, "i");
    for (const source of sign.sources) {
      assert.match(source.url, /^https:\/\//);
      assert.match(source.retrievedAt, /^\d{4}-\d{2}-\d{2}$/);
    }
  }
});

test("同じマシンのポートを、道具ごとに違う書き方から読む（#420）", () => {
  // サンドボックスの中で実際に出た文
  for (const line of [
    "Error: connect ECONNREFUSED 127.0.0.1:5432",
    "Error: connect ECONNREFUSED ::1:5432",
    "bash: connect: Connection refused\nbash: line 1: /dev/tcp/127.0.0.1/5432: Connection refused",
    "curl: (7) Failed to connect to localhost port 5432 after 0 ms: Could not connect to server",
    'connection to server at "127.0.0.1", port 5432 failed: Connection refused',
    "pymongo.errors.ServerSelectionTimeoutError: localhost:5432: [Errno 111] Connection refused",
    "dial tcp [::1]:5432: connect: connection refused",
    "GET http://localhost:5432/health failed",
  ]) {
    assert.deepEqual(loopbackPortsIn(line), [5432], line);
  }
  for (const line of [
    "connect ECONNREFUSED 203.0.113.9:5432",
    "example.localhost.test:5432",
    "localhost:99999",
    "at 10.127.0.0.1:80",
    "std::11:5",
  ]) {
    assert.deepEqual(loopbackPortsIn(line), [], line);
  }
});

test("localhost：断られた接続の数・出力のポート・外の待ち受けの 3 つがそろったときだけ手がかりにする（#420）", async () => {
  const output = "connect ECONNREFUSED 127.0.0.1:5432\nconnect ECONNREFUSED 127.0.0.1:6379";
  const refused = { refused: 1, unrouted: 0 };
  assert.deepEqual(await cluesOf(output, refused, outside([5432])), [
    { kind: "localhost", target: "5432" },
  ]);
  assert.deepEqual(await cluesOf(output, refused, outside([])), []);
  assert.deepEqual(await cluesOf(output, { refused: 0, unrouted: 0 }, outside([5432])), []);
  // 時間切れで数を控えられなかったときと、macOS
  assert.deepEqual(await cluesOf(output, null, outside([5432])), []);
});

test("UNIX ソケット：断られた文と同じ行のパスが、外ではソケットのときだけ手がかりにする。名前だけを書く（#420）", async () => {
  const socket = "/run/user/1000/demo/engine.sock";
  const lines = [
    `Error: connect EPERM ${socket}`,
    `dial unix ${socket}: connect: operation not permitted`,
    `failed to connect to unix://${socket}: Operation not permitted.`,
  ];
  for (const line of lines) {
    assert.deepEqual(refusedPathsIn(line), [socket], line);
    const clues = await cluesOf(line, null, outside([], [socket]));
    assert.deepEqual(clues, [{ kind: "unix_socket", target: "engine.sock" }]);
    assert.doesNotMatch(clueNote(clues), /\/run\/user/);
  }
  assert.deepEqual(await cluesOf(lines.join("\n"), null, outside([])), []);
  assert.deepEqual(await cluesOf(`connect ENOENT ${socket}`, null, outside([], [socket])), []);
});

test("プロキシを使わない接続：届かなかった送信の数と、名前か経路のエラーの文がそろったときだけ手がかりにする（#420）", async () => {
  const unrouted = { refused: 0, unrouted: 2 };
  for (const line of [
    "getaddrinfo EAI_AGAIN example.com",
    "socket.gaierror: [Errno -3] Temporary failure in name resolution",
    "curl: (6) Could not resolve host: example.com",
    "connect ENETUNREACH 203.0.113.9:443",
  ]) {
    assert.deepEqual(await cluesOf(line, unrouted, outside([])), [
      { kind: "unrouted", target: null },
    ]);
    assert.deepEqual(await cluesOf(line, { refused: 0, unrouted: 0 }, outside([])), []);
  }
  assert.deepEqual(await cluesOf("AssertionError: 1 !== 2", unrouted, outside([])), []);
});

test("同じ種類で同じ相手の手がかりだけを、同じとみなす。文には outside が毎回人に回ることを書く（#420）", () => {
  const a = { kind: "localhost", target: "5432" } as const;
  const b = { kind: "localhost", target: "6379" } as const;
  assert.deepEqual(sharedClues([a, b], [b]), [b]);
  assert.deepEqual(sharedClues([a], [b, { kind: "unrouted", target: null }]), []);
  assert.match(clueNote([a]), /ポート `5432`.*sandbox\.outside に足して.*毎回人に回ります/);
});

test("カーネルの数を読む。IPv6 を切った機械でも読め、ファイルがなければ null（#420）", () => {
  const file = join(dir, "net");
  const v4 = `Ip: Forwarding OutNoRoutes
Ip: 1 2
Tcp: ActiveOpens AttemptFails
Tcp: 5 3
Udp: InDatagrams NoPorts
Udp: 9 4
`;
  writeFileSync(file, v4);
  assert.deepEqual(readNetCounts(file), { refused: 3, unrouted: 6 });
  writeFileSync(
    file,
    `${v4}Ip6OutNoRoutes                  \t1\nUdp6NoPorts                     \t2\n`,
  );
  assert.deepEqual(readNetCounts(file), { refused: 3, unrouted: 9 });
  assert.equal(readNetCounts(join(dir, "missing")), null);
});

test("数を控えても、コマンドの終了コード・コメント・ヒアドキュメント・exit を変えない（#420）", {
  skip: process.platform !== "linux" && "数を控えるのは Linux だけ",
}, () => {
  const file = join(dir, "counts");
  const run = (command: string): { status: number; stdout: string } => {
    try {
      const stdout = execFileSync("bash", ["-c", withNetCounts(command, file)], {
        encoding: "utf8",
      });
      return { status: 0, stdout };
    } catch (error) {
      const failed = error as { status: number; stdout: string };
      return { status: failed.status, stdout: failed.stdout };
    }
  };
  assert.deepEqual(run("echo a # 終わり"), { status: 0, stdout: "a\n" });
  assert.deepEqual(run("cat <<'X'\n) b\nX"), { status: 0, stdout: ") b\n" });
  assert.deepEqual(run("echo c && exit 7"), { status: 7, stdout: "c\n" });
  assert.deepEqual(run("false; true; false"), { status: 1, stdout: "" });
  assert.match(readFileSync(file, "utf8"), /^Tcp: /m);
  assert.notEqual(readNetCounts(file)?.refused, null);
});
