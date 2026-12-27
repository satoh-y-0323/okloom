import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { formatSecurityDeprecation } from "./deprecation.ts";
import {
  CACHE_TTL_MS,
  cacheDirFor,
  checkOwnVersion,
  classifyDeprecation,
  commandAccess,
  DEFAULT_REGISTRY,
  type Lookup,
  lookupVersion,
  registryFor,
} from "./version-check.ts";

const advisory = "https://github.com/satoh-y-0323/okloom/security/advisories/GHSA-2c8m-9qx4-wh3f";
const securityMessage = formatSecurityDeprecation({
  id: "GHSA-2c8m-9qx4-wh3f",
  fixed: "0.1.3",
  advisory,
});

const workDir = mkdtempSync(join(tmpdir(), "okloom-version-check-"));
after(() => rmSync(workDir, { recursive: true, force: true }));
let dirCount = 0;
function freshDir(): string {
  dirCount += 1;
  return join(workDir, `cache-${dirCount}`);
}

test("deprecate の文を、脆弱性・ほかの理由・付いていないに見分ける", () => {
  assert.deepEqual(classifyDeprecation(securityMessage), {
    kind: "vulnerable",
    message: securityMessage,
    id: "GHSA-2c8m-9qx4-wh3f",
    fixed: "0.1.3",
    advisory,
  });
  // 書き出しが脆弱性の文で、形が崩れていても脆弱性として扱う（文をそのまま見せる）
  assert.deepEqual(classifyDeprecation("Security vulnerability. Please upgrade."), {
    kind: "vulnerable",
    message: "Security vulnerability. Please upgrade.",
    id: null,
    fixed: null,
    advisory: null,
  });
  assert.deepEqual(classifyDeprecation("Renamed to something-else"), {
    kind: "deprecated",
    message: "Renamed to something-else",
  });
  assert.deepEqual(classifyDeprecation(""), { kind: "current" });
  assert.deepEqual(classifyDeprecation(undefined), { kind: "current" });
});

type Route = (url: string) => { status: number; body?: unknown } | "hang";

async function serve(route: Route): Promise<{ url: string; requests: string[]; server: Server }> {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url ?? "");
    const answer = route(request.url ?? "");
    if (answer === "hang") return;
    response.writeHead(answer.status, { "content-type": "application/json" });
    response.end(answer.body === undefined ? "" : JSON.stringify(answer.body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/`, requests, server };
}

test("レジストリの版の情報を問い合わせ、当たる・当たらない・未公開・届かないを見分ける", async () => {
  const { url, requests } = await serve((path) => {
    if (path === "/okloom/0.1.2")
      return { status: 200, body: { version: "0.1.2", deprecated: securityMessage } };
    if (path === "/okloom/0.1.3") return { status: 200, body: { version: "0.1.3" } };
    if (path === "/okloom/0.1.4") return { status: 500 };
    if (path === "/okloom/0.1.5") return { status: 200, body: "not an object" };
    if (path === "/okloom/0.1.6") return "hang";
    return { status: 404, body: { error: "Not found" } };
  });
  const vulnerable = await lookupVersion(url, "0.1.2", 2000);
  assert.ok(vulnerable.ok);
  assert.equal(vulnerable.status.kind, "vulnerable");
  assert.deepEqual(await lookupVersion(url.slice(0, -1), "0.1.3", 2000), {
    ok: true,
    status: { kind: "current" },
  });
  assert.deepEqual(await lookupVersion(url, "0.0.0", 2000), {
    ok: true,
    status: { kind: "unpublished" },
  });
  assert.deepEqual(await lookupVersion(url, "0.1.4", 2000), { ok: false, reason: "HTTP 500" });
  assert.equal((await lookupVersion(url, "0.1.5", 2000)).ok, false);

  const started = Date.now();
  assert.deepEqual(await lookupVersion(url, "0.1.6", 200), { ok: false, reason: "時間切れ" });
  assert.ok(Date.now() - started < 2000, "時間の上限で打ち切る");

  assert.deepEqual(requests.slice(0, 3), ["/okloom/0.1.2", "/okloom/0.1.3", "/okloom/0.0.0"]);
});

test("閉じたポートには届かないとして返す", async () => {
  const { url, server } = await serve(() => ({ status: 200, body: {} }));
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const result = await lookupVersion(url, "0.1.2", 2000);
  assert.equal(result.ok, false);
});

test("file: のレジストリはファイルを応答として読み、ないときは未公開とする", async () => {
  const registry = join(workDir, "registry");
  mkdirSync(join(registry, "okloom"), { recursive: true });
  writeFileSync(join(registry, "okloom", "0.1.2"), JSON.stringify({ deprecated: securityMessage }));
  const url = pathToFileURL(registry).href;
  const found = await lookupVersion(url, "0.1.2", 1000);
  assert.ok(found.ok && found.status.kind === "vulnerable");
  assert.deepEqual(await lookupVersion(url, "0.0.0", 1000), {
    ok: true,
    status: { kind: "unpublished" },
  });
  assert.equal((await lookupVersion("ftp://example.com/", "0.0.0", 1000)).ok, false);
});

/** 呼ばれた回数を数える偽の問い合わせ */
function fakeLookup(results: Lookup[]) {
  const calls: string[] = [];
  return {
    calls,
    lookup: async (_registry: string, version: string): Promise<Lookup> => {
      calls.push(version);
      const next = results.shift();
      assert.ok(next, "問い合わせが多すぎる");
      return next;
    },
  };
}

const vulnerableLookup: Lookup = { ok: true, status: classifyDeprecation(securityMessage) };
const currentLookup: Lookup = { ok: true, status: { kind: "current" } };
const unreachable: Lookup = { ok: false, reason: "時間切れ" };

test("当たったら書き換える操作を止め、理由・上げる先の版・URL を示す", async () => {
  const fake = fakeLookup([vulnerableLookup]);
  const result = await checkOwnVersion({
    version: "0.1.2",
    access: "write",
    registry: DEFAULT_REGISTRY,
    cacheDir: freshDir(),
    lookup: fake.lookup,
  });
  assert.equal(result.proceed, false);
  assert.match(result.message, /okloom 0\.1\.2）には脆弱性があります（GHSA-2c8m-9qx4-wh3f）/);
  assert.match(result.message, /上げる先: okloom 0\.1\.3 以降/);
  assert.match(result.message, /npm install -g okloom@latest/);
  assert.ok(result.message.includes(advisory));
  assert.match(result.message, /止めました/);
});

test("当たっても読むだけの操作は警告して続ける", async () => {
  const fake = fakeLookup([vulnerableLookup]);
  const result = await checkOwnVersion({
    version: "0.1.2",
    access: "read",
    registry: DEFAULT_REGISTRY,
    cacheDir: freshDir(),
    lookup: fake.lookup,
  });
  assert.equal(result.proceed, true);
  assert.match(result.message, /脆弱性があります/);
  assert.match(result.message, /読むだけの操作なので続けます/);
});

test("文の形が崩れていても止め、文をそのまま見せる", async () => {
  const fake = fakeLookup([
    { ok: true, status: classifyDeprecation("Security vulnerability. Please upgrade.") },
  ]);
  const result = await checkOwnVersion({
    version: "0.1.2",
    access: "write",
    registry: DEFAULT_REGISTRY,
    cacheDir: freshDir(),
    lookup: fake.lookup,
  });
  assert.equal(result.proceed, false);
  assert.match(result.message, /npm の deprecate の文: Security vulnerability\. Please upgrade\./);
});

test("当たらない・未公開・ほかの理由の deprecate は止めない", async () => {
  for (const [lookup, message] of [
    [currentLookup, ""],
    [{ ok: true, status: { kind: "unpublished" } }, ""],
    [{ ok: true, status: classifyDeprecation("Renamed") }, "非推奨になっています: Renamed"],
  ] as const) {
    const result = await checkOwnVersion({
      version: "0.1.3",
      access: "write",
      registry: DEFAULT_REGISTRY,
      cacheDir: freshDir(),
      lookup: fakeLookup([lookup]).lookup,
    });
    assert.equal(result.proceed, true);
    if (message === "") assert.equal(result.message, "");
    else assert.ok(result.message.includes(message));
  }
});

test("届かないときは止めずに続け、書き換える操作だけ一言出す", async () => {
  for (const access of ["write", "read"] as const) {
    const result = await checkOwnVersion({
      version: "0.1.2",
      access,
      registry: DEFAULT_REGISTRY,
      cacheDir: freshDir(),
      lookup: fakeLookup([unreachable]).lookup,
    });
    assert.equal(result.proceed, true);
    assert.equal(result.status, null);
    if (access === "write") assert.match(result.message, /確かめられませんでした（時間切れ）/);
    else assert.equal(result.message, "");
  }
});

test("結果を 1 日覚え、読むだけの操作はその間問い合わせない。書き換える操作は毎回問い合わせる", async () => {
  const cacheDir = freshDir();
  let now = Date.parse("2026-12-12T00:00:00Z");
  const fake = fakeLookup([currentLookup, currentLookup, vulnerableLookup, currentLookup]);
  const check = (access: "read" | "write", version = "0.1.2") =>
    checkOwnVersion({
      version,
      access,
      registry: DEFAULT_REGISTRY,
      cacheDir,
      now: () => now,
      lookup: fake.lookup,
    });

  assert.equal((await check("read")).queried, true);
  now += CACHE_TTL_MS - 1000;
  assert.equal((await check("read")).queried, false);
  assert.equal(fake.calls.length, 1);

  // 書き換える操作は覚えた結果があっても問い合わせ、新しい結果で止める
  const write = await check("write");
  assert.equal(write.queried, true);
  assert.equal(write.proceed, true);
  now += 1000;
  // 書き換える操作の結果も覚えるので、ここから 1 日は読むだけの操作で問い合わせない
  const third = await check("write");
  assert.equal(third.proceed, false);
  const read = await check("read");
  assert.equal(read.queried, false);
  assert.equal(read.proceed, true);
  assert.match(read.message, /脆弱性があります/);

  // 版が違えば覚えた結果を使わない
  assert.equal((await check("read", "0.1.3")).queried, true);
  assert.deepEqual(fake.calls, ["0.1.2", "0.1.2", "0.1.2", "0.1.3"]);

  const saved = JSON.parse(readFileSync(join(cacheDir, "version-check.json"), "utf8"));
  assert.equal(saved.version, "0.1.3");
  assert.equal(saved.registry, DEFAULT_REGISTRY);
});

test("1 日を過ぎた結果と、先の日付の結果は使わない", async () => {
  const cacheDir = freshDir();
  let now = Date.parse("2026-12-12T00:00:00Z");
  const fake = fakeLookup([currentLookup, currentLookup, currentLookup]);
  const check = () =>
    checkOwnVersion({
      version: "0.1.2",
      access: "read",
      registry: DEFAULT_REGISTRY,
      cacheDir,
      now: () => now,
      lookup: fake.lookup,
    });
  await check();
  now += CACHE_TTL_MS;
  assert.equal((await check()).queried, true);
  now -= 2 * CACHE_TTL_MS;
  assert.equal((await check()).queried, true);
  assert.equal(fake.calls.length, 3);
});

test("届かなくても、前に当たった結果を覚えていれば古くても止める", async () => {
  const cacheDir = freshDir();
  let now = Date.parse("2026-12-12T00:00:00Z");
  const fake = fakeLookup([vulnerableLookup, unreachable, unreachable]);
  const check = (access: "read" | "write") =>
    checkOwnVersion({
      version: "0.1.2",
      access,
      registry: DEFAULT_REGISTRY,
      cacheDir,
      now: () => now,
      lookup: fake.lookup,
    });
  assert.equal((await check("write")).proceed, false);
  now += 10 * CACHE_TTL_MS;
  const write = await check("write");
  assert.equal(write.proceed, false);
  assert.match(write.message, /GHSA-2c8m-9qx4-wh3f/);
  const read = await check("read");
  assert.equal(read.proceed, true);
  assert.match(read.message, /脆弱性があります/);
});

test("覚えた結果のファイルが壊れていても問い合わせ直す", async () => {
  const cacheDir = freshDir();
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(join(cacheDir, "version-check.json"), "{ not json");
  const fake = fakeLookup([currentLookup]);
  const result = await checkOwnVersion({
    version: "0.1.2",
    access: "read",
    registry: DEFAULT_REGISTRY,
    cacheDir,
    lookup: fake.lookup,
  });
  assert.equal(result.queried, true);
  assert.equal(result.proceed, true);
});

test("覚える場所に書けなくても続ける", async () => {
  const blocker = join(workDir, "not-a-dir");
  writeFileSync(blocker, "");
  const result = await checkOwnVersion({
    version: "0.1.2",
    access: "write",
    registry: DEFAULT_REGISTRY,
    cacheDir: join(blocker, "cache"),
    lookup: fakeLookup([currentLookup]).lookup,
  });
  assert.equal(result.proceed, true);
});

test("操作を、書き換える操作と読むだけの操作に分ける", () => {
  const write = [
    ["run"],
    ["run", "--issue", "3"],
    ["retry", "abc"],
    ["clean"],
    ["eval", "--set", "x"],
    ["compare", "a", "b"],
    ["impossible", "--eval", "x"],
    ["init"],
    ["init", "--force"],
    ["init", "--confirm"],
    ["init", "--commands", "--run"],
    ["init", "--baseline", "--run"],
    ["init", "--project-layer", "--run"],
    ["rules", "--run"],
    ["misses", "--run"],
    ["perf", "propose", "--run"],
    ["incident-cases", "--run"],
    ["security", "GHSA-2222-3333-4444", "--run"],
    ["resume"],
    ["dashboard", "send"],
    ["dashboard", "send", "--approve"],
    ["pack", "add", "../pack"],
    ["pack", "update", "team"],
    ["pack", "rollback", "team"],
    ["pack", "prune"],
    ["something-new"],
  ];
  const read = [
    [],
    ["--version"],
    ["-v"],
    ["--help"],
    ["run", "--help"],
    ["retry", "-h"],
    ["baseline"],
    ["ready"],
    ["metrics", "--json"],
    ["noticed", "run", "--hit", "1-1"],
    ["dashboard"],
    ["dashboard", "send", "--dry-run"],
    ["failures"],
    ["clean", "--dry-run"],
    ["init", "--dry-run"],
    ["init", "--packs"],
    ["init", "--commands"],
    ["init", "--baseline"],
    ["init", "--project-layer"],
    ["rules"],
    ["rules", "check"],
    ["misses"],
    ["perf", "propose"],
    ["incident-cases"],
    ["security", "GHSA-2222-3333-4444"],
    ["pack"],
    ["pack", "show"],
    ["pack", "validate", "../pack"],
    ["pack", "prune", "--help"],
    ["stop"],
    ["stop", "--local", "--reason", "x"],
  ];
  for (const args of write) assert.equal(commandAccess(args), "write", args.join(" "));
  for (const args of read) assert.equal(commandAccess(args), "read", args.join(" "));
});

test("問い合わせ先と覚える場所を環境変数から決める", () => {
  assert.equal(registryFor({}), DEFAULT_REGISTRY);
  assert.equal(registryFor({ OKLOOM_NPM_REGISTRY: "" }), DEFAULT_REGISTRY);
  assert.equal(registryFor({ OKLOOM_NPM_REGISTRY: "http://x/" }), "http://x/");
  assert.equal(cacheDirFor({}, join("h")), join("h", ".okloom", "cache"));
  assert.equal(cacheDirFor({ OKLOOM_HOME: join("o") }, join("h")), join("o", "cache"));
});
