import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchHost, type LockFiles, lockFetchHosts, lockHosts, lockNotes } from "./lock-hosts.ts";
import { broadAllowed } from "./sandbox.ts";
import { loadPacks, type PackLockFetch } from "./stack-pack.ts";

const fetchOf = (file: string): PackLockFetch => {
  const found = loadPacks()
    .flatMap((pack) => pack.sandbox?.lockFetch ?? [])
    .find((item) => item.file === file);
  assert.ok(found, `${file} の読み方がありません`);
  return found;
};
const hostsIn = (file: string, text: string) => lockFetchHosts(text, fetchOf(file));
const npm = (packages: Record<string, unknown>): string =>
  JSON.stringify({ lockfileVersion: 3, packages });
const resolved = (...urls: string[]): string =>
  npm(Object.fromEntries(urls.map((url, i) => [`node_modules/p${i}`, { resolved: url }])));
const decide = (
  files: Record<string, string | null>,
  settings: { allow?: string[]; deny?: string[] } = {},
) =>
  lockHosts({
    locks: new Map(Object.entries(files)) satisfies LockFiles,
    packs: loadPacks(),
    broad: (host) => broadAllowed([host]).length > 0,
    settings: { allow: settings.allow ?? [], deny: settings.deny ?? [] },
  });

test("同梱のパックの lock ファイルには、すべて取得先の読み方がある", () => {
  for (const pack of loadPacks()) {
    assert.deepEqual(
      pack.sandbox?.lockFetch.map((item) => item.file),
      pack.sandbox?.lockFiles,
      pack.id,
    );
  }
});

test("package-lock.json：取得先の項目だけを読む", () => {
  const lock = npm({
    "": { name: "app", dependencies: { resolved: "https://name.example.com/x.tgz" } },
    "node_modules/a": {
      version: "1.0.0",
      resolved: "https://registry.npmjs.org/a/-/a-1.0.0.tgz",
      funding: { url: "https://fund.example.com/a" },
      dependencies: { resolved: "https://dep.example.com/x.tgz" },
    },
    "node_modules/b": { resolved: "https://npm.corp.example.com:8443/b/-/b-1.0.0.tgz" },
    "node_modules/c": { resolved: "git+ssh://git@git.corp.example.com/o/c.git#abc" },
    "node_modules/d": { resolved: "../d", link: true },
    "node_modules/e": { resolved: "file:vendor/e.tgz" },
  });
  assert.deepEqual(hostsIn("package-lock.json", lock), [
    "git.corp.example.com",
    "npm.corp.example.com:8443",
    "registry.npmjs.org",
  ]);
});

test("package-lock.json：lockfileVersion 1 の入れ子の依存も読む", () => {
  const lock = JSON.stringify({
    lockfileVersion: 1,
    dependencies: {
      a: {
        version: "1.0.0",
        resolved: "https://one.example.com/a.tgz",
        requires: { resolved: "https://requires.example.com/x.tgz" },
        dependencies: {
          b: {
            version: "https://two.example.com/b.tgz",
            dependencies: { c: { version: "git+https://three.example.com/c.git#abc" } },
          },
        },
      },
    },
  });
  assert.deepEqual(hostsIn("package-lock.json", lock), [
    "one.example.com",
    "three.example.com",
    "two.example.com",
  ]);
});

test("uv.lock：レジストリ・git・URL の依存と、配布物の URL を読む", () => {
  const lock = `version = 1

[[package]]
name = "a"
version = "1.0.0"
source = { registry = "https://pypi.corp.example.com/simple" }
sdist = { url = "https://files.example.com/a-1.0.0.tar.gz", hash = "sha256:x", upload-time = "2026-12-10T23:00:32.737Z" }
wheels = [
    { url = "https://wheels.example.com/a-1.0.0-py3-none-any.whl", hash = "sha256:y" },
]

[[package]]
name = "b"
source = { git = "https://git.example.com/o/b?tag=v2#abc" }

[[package]]
name = "c"
source = { url = "https://direct.example.com/c.whl" }

[[package]]
name = "app"
source = { virtual = "." }

[package.metadata]
requires-dist = [{ name = "b", git = "https://metadata.example.com/o/b" }]
`;
  assert.deepEqual(hostsIn("uv.lock", lock), [
    "direct.example.com",
    "files.example.com",
    "git.example.com",
    "pypi.corp.example.com",
    "wheels.example.com",
  ]);
});

test("fetchHost：URL の接続先をポート付きで返し、URL でないものとホストのないものは null", () => {
  assert.equal(fetchHost("https://Example.com/x"), "example.com");
  assert.equal(fetchHost("https://example.com:443/x"), "example.com");
  assert.equal(fetchHost("ssh://git@example.com:2222/x"), "example.com:2222");
  for (const value of ["1.2.3", "file:../x", "npm:other@1.0.0", "../x", 3, null]) {
    assert.equal(fetchHost(value), null, String(value));
  }
});

test("lockHosts：社内のレジストリは許し、公式のレジストリだけなら何も足さない", () => {
  const official = decide({ "package-lock.json": resolved("https://registry.npmjs.org/a.tgz") });
  assert.deepEqual(official.hosts, []);
  assert.deepEqual(lockNotes(official.record), []);
  const corp = decide({ "package-lock.json": resolved("https://npm.corp.internal/a.tgz") });
  assert.deepEqual(corp.hosts, ["npm.corp.internal"]);
  assert.deepEqual(corp.cachedEnv, []);
  assert.deepEqual(lockNotes(corp.record), []);
});

test("lockHosts：誰でも中身を置けるホストは転送先と一緒に作業役の前の setup だけ、キャッシュで動かす環境変数を渡す", () => {
  const git = decide({
    "package-lock.json": resolved("git+ssh://git@github.com/o/r.git#abc"),
  });
  assert.deepEqual(git.hosts, []);
  assert.deepEqual(git.record.baseSetupOnly, [
    "codeload.github.com",
    "github.com",
    "release-assets.githubusercontent.com",
  ]);
  assert.deepEqual(
    git.cachedEnv.map((item) => [item.name, item.value]),
    [["npm_config_prefer_offline", "true"]],
  );
  assert.match(lockNotes(git.record).join(), /`github\.com`.*setup にだけ.*sandbox\.allow/);
  // 転送先が直に書かれていても同じ
  const direct = decide({
    "package-lock.json": resolved("https://codeload.github.com/o/r/tar.gz/abc"),
  });
  assert.deepEqual([direct.hosts, direct.record.baseSetupOnly], [[], ["codeload.github.com"]]);
  // 人が設定で許したものは、設定のとおり
  const allowed = decide(
    { "package-lock.json": resolved("git+ssh://git@github.com/o/r.git#abc") },
    { allow: ["github.com"] },
  );
  assert.deepEqual([allowed.hosts, allowed.record.baseSetupOnly], [[], []]);
});

test("lockHosts：ネットワークの中に届きうるホストは許さず、理由を示す。設定が許していれば示さない", () => {
  const lock = {
    "package-lock.json": resolved(
      "http://localhost:4873/a.tgz",
      "http://169.254.169.254/a.tgz",
      "http://nexus:8081/a.tgz",
      "http://metadata.google.internal/a.tgz",
    ),
  };
  const found = decide(lock);
  assert.deepEqual(found.hosts, []);
  assert.deepEqual(found.record.notAllowed.map((item) => item.host).sort(), [
    "169.254.169.254",
    "localhost:4873",
    "metadata.google.internal",
    "nexus:8081",
  ]);
  const hosts = found.record.notAllowed.map((item) => item.host);
  assert.deepEqual(decide(lock, { allow: hosts }).record.notAllowed, []);
});

test("lockHosts：1 つのホストを指す名前だけを許し、ほかは理由を示す", () => {
  const urls = [
    "https://*.com/a.tgz",
    "https://*.amazonaws.com/a.tgz",
    "git+ssh://git@*.example.com:8443/o/r.git",
    "https://a_b.example.com/a.tgz",
    "git+ssh://git@日本.example.com/o/r.git",
    "http://[2001:db8::1]:8080/a.tgz",
    "https://a..example.com/a.tgz",
  ];
  const found = decide({
    "package-lock.json": resolved("https://npm.corp.example/a.tgz", ...urls),
  });
  assert.deepEqual(found.hosts, ["npm.corp.example"]);
  assert.deepEqual(found.record.baseSetupOnly, []);
  const reasons = new Map(found.record.notAllowed.map((item) => [item.host, item.reason]));
  assert.deepEqual([...reasons.keys()].sort(), urls.map((url) => fetchHost(url) ?? "").sort());
  for (const [host, reason] of reasons) {
    assert.match(
      reason,
      host.startsWith("[") ? /IP アドレス/ : /1 つのホストを指す名前ではない/,
      host,
    );
  }
  // 日本語の名前は、xn-- の形にそろえてから見る
  const idn = decide({ "package-lock.json": resolved("https://日本.example.com/a.tgz") });
  assert.deepEqual(idn.hosts, ["xn--wgv71a.example.com"]);
});

test("lockHosts：形を読めない・中身を読めない lock ファイルは、許すものを足さずに示す", () => {
  const found = decide({ "package-lock.json": "<<<<<<< HEAD", "uv.lock": null });
  assert.deepEqual(found.hosts, []);
  assert.deepEqual(found.record.unreadable, ["package-lock.json", "uv.lock"]);
  assert.match(lockNotes(found.record).join(), /`package-lock\.json`、`uv\.lock`.*読めなかった/);
});
