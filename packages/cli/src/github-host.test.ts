import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { gitHubHost } from "./github-host.ts";

const cwd = mkdtempSync(join(tmpdir(), "okloom-github-host-"));
after(() => rmSync(cwd, { recursive: true, force: true }));
const git = (...args: string[]) => execFileSync("git", args, { cwd, windowsHide: true });
git("init", "--quiet");
git("remote", "add", "origin", "x");

/** ssh の設定の代わり。github-work は github.com、ghe-work は GitHub Enterprise の別名 */
const SSH: Record<string, string> = {
  "github-work": "ssh.github.com",
  "ghe-work": "ghe.example.test",
  "ghe.example.test": "ghe.example.test",
  unknown: "unknown",
};

function host(origin: string, env: NodeJS.ProcessEnv = {}, repo?: string): string {
  git("remote", "set-url", "origin", origin);
  const base = { ...process.env, GH_HOST: undefined, GH_REPO: undefined };
  const resolveSsh = (name: string) => SSH[name] ?? null;
  return gitHubHost({ cwd, env: { ...base, ...env }, repo, resolveSsh });
}

test("GitHub のホストは、origin の URL から決める。ssh の別名は本当の名前にする（#493）", () => {
  const cases: readonly (readonly [string, string])[] = [
    ["https://github.com/o/r.git", "github.com"],
    ["https://github.com/o/r", "github.com"],
    ["https://someone@GitHub.com/o/r", "github.com"],
    ["https://ghe.example.test:8443/o/r.git", "ghe.example.test"],
    ["git@github.com:o/r.git", "github.com"],
    ["ssh://git@ssh.github.com:443/o/r.git", "github.com"],
    ["git@github-work:o/r.git", "github.com"],
    ["git@ghe-work:o/r.git", "ghe.example.test"],
    ["ssh://git@ghe.example.test/o/r.git", "ghe.example.test"],
  ];
  for (const [origin, expected] of cases) assert.equal(host(origin), expected, origin);
});

test("GH_HOST と GH_REPO のホストは origin より先に使い、食い違えば止める（#493）", () => {
  const origin = "https://github.com/o/r";
  const GH_HOST = "ghe.example.test";
  assert.equal(host(origin, { GH_HOST }), GH_HOST);
  assert.equal(host(origin, { GH_REPO: `${GH_HOST}/o/r` }), GH_HOST);
  assert.equal(host(origin, { GH_REPO: `https://${GH_HOST}/o/r` }), GH_HOST);
  assert.equal(host(origin, { GH_REPO: "other/app" }), "github.com");
  assert.equal(host(origin, { GH_REPO: `${GH_HOST}/o/r` }, "o/r"), "github.com");
  assert.throws(() => host(origin, { GH_HOST, GH_REPO: "github.com/o/r" }), /違います/);
});

test("origin からホストを決められなければ、リポジトリの名指しがあれば github.com、なければ GH_HOST を案内して止める（#493）", () => {
  for (const origin of [
    "../app.git",
    "/srv/app.git",
    "C:\\repos\\app.git",
    "file:///srv/app.git",
  ]) {
    assert.throws(() => host(origin), /GH_HOST/, origin);
    assert.equal(host(origin, {}, "o/r"), "github.com", origin);
    assert.equal(host(origin, { GH_REPO: "o/r" }), "github.com", origin);
  }
  for (const origin of ["git@unknown:o/r.git", "git@missing:o/r.git"]) {
    assert.throws(() => host(origin), /ssh -G.*GH_HOST/, origin);
  }
});
