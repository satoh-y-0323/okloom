import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  envValue,
  gitHubTarget,
  requireNamedEnterpriseHost,
  sshHostNameOf,
} from "./github-host.ts";

const cwd = mkdtempSync(join(tmpdir(), "okloom-github-host-"));
after(() => rmSync(cwd, { recursive: true, force: true }));
const git = (...args: string[]) => execFileSync("git", args, { cwd, windowsHide: true });
git("init", "--quiet");
git("remote", "add", "origin", "x");
// 名指ししていない remote は使わない
git("remote", "add", "upstream", "https://github.com/up/stream.git");
git("config", "remote.upstream.gh-resolved", "base");

const GHE = "ghe.example.test";
/** ssh の設定の代わり */
const SSH: Record<string, string> = {
  "github-work": "ssh.github.com",
  my_ghe: GHE,
  [GHE]: GHE,
  unknown: "unknown",
  loop: "127.0.0.1",
};

type Given = { readonly repo?: string; readonly GH_REPO?: string; readonly GH_HOST?: string };

/** `<ホスト>/<OWNER/REPO>`。決められなければ、案内した環境変数（GH_HOST・GH_REPO） */
function target(origin: string | null, given: Given = {}, ssh = true): string {
  git("remote", "set-url", "origin", origin ?? "x");
  const { repo, ...names } = given;
  const env = { ...process.env, GH_HOST: undefined, GH_REPO: undefined, ...names };
  const asked: string[] = [];
  const resolveSsh = (name: string) => {
    asked.push(name);
    return ssh ? (SSH[name] ?? null) : undefined;
  };
  try {
    const found = gitHubTarget({ cwd, env, repo, resolveSsh });
    return `${found.host}/${found.repo}`;
  } catch (error) {
    assert.ok(asked.every((name) => !name.startsWith("-")));
    const message = error instanceof Error ? error.message : "";
    assert.ok(!message.includes("secret"), message);
    return `止まる ${["GH_HOST", "GH_REPO"].filter((name) => message.includes(name)).join("・")}`;
  }
}

const BOTH = "止まる GH_HOST・GH_REPO";

test("GitHub のホストとリポジトリは、どちらも origin の URL から決める（#493）", () => {
  const cases: readonly (readonly [string | null, string])[] = [
    ["https://github.com/o/r.git", "github.com/o/r"],
    ["https://github.com/o/r", "github.com/o/r"],
    ["https://github.com/o/r/", "github.com/o/r"],
    ["https://someone@GitHub.com/o/r", "github.com/o/r"],
    [`https://${GHE}:8443/o/r.git`, `${GHE}/o/r`],
    ["git@github.com:o/r.git", "github.com/o/r"],
    ["ssh://git@ssh.github.com:443/o/r.git", "github.com/o/r"],
    [`ssh://git@${GHE}:2222/o/r.git`, `${GHE}/o/r`],
    ["git@github-work:o/r.git", "github.com/o/r"],
    ["git@my_ghe:o/r.git", `${GHE}/o/r`],
    ["git@unknown:o/r.git", "止まる GH_HOST"],
    ["git@missing:o/r.git", "止まる GH_HOST"],
    ["git@-oProxyCommand=x:o/r.git", "止まる GH_HOST"],
    ["git@loop:o/r.git", BOTH],
    ["https://github.com/o", "止まる GH_REPO"],
    ["https://github.com/git/o/r.git", "止まる GH_REPO"],
    ["https://github.com/../r.git", "止まる GH_REPO"],
    ["http://127.0.0.1:8080/git/o/r.git", BOTH],
    ["http://localhost:8080/o/r.git", BOTH],
    ["http://[::1]:8080/o/r.git", BOTH],
    ["https://10.0.0.5/o/r.git", BOTH],
    ["../app.git", BOTH],
    ["C:\\repos\\app.git", BOTH],
    ["file:///srv/app.git", BOTH],
    [null, BOTH],
  ];
  for (const [origin, expected] of cases) assert.equal(target(origin), expected, String(origin));
});

test("名指し（--repo・GH_REPO）と GH_HOST：名前は名指しを使い、ホストが食い違えば止める（#493）", () => {
  const hub = "https://github.com/o/r";
  const proxy = "http://127.0.0.1:8080/o/r";
  const cases: readonly (readonly [string | null, Given, string])[] = [
    [hub, { GH_REPO: "a/b" }, "github.com/a/b"],
    [hub, { GH_REPO: "a/b", repo: "c/d" }, "github.com/c/d"],
    [hub, { repo: `${GHE}/a/b` }, `${GHE}/a/b`],
    [hub, { GH_REPO: `${GHE}/a/b`, GH_HOST: GHE }, `${GHE}/a/b`],
    [hub, { GH_REPO: `${GHE}/a/b`, GH_HOST: "github.com" }, BOTH],
    [hub, { GH_HOST: "github.com" }, "github.com/o/r"],
    [hub, { GH_HOST: GHE }, BOTH],
    [hub, { GH_REPO: "a/b", GH_HOST: GHE }, BOTH],
    [`https://${GHE}/o/r`, { GH_REPO: "a/b" }, `${GHE}/a/b`],
    ["git@unknown:o/r.git", { GH_REPO: "a/b" }, "止まる GH_HOST"],
    ["git@unknown:o/r.git", { GH_HOST: GHE }, `${GHE}/o/r`],
    [proxy, { GH_REPO: "a/b" }, "github.com/a/b"],
    [proxy, { GH_REPO: "a/b", GH_HOST: GHE }, `${GHE}/a/b`],
    [proxy, { GH_HOST: "github.com" }, BOTH],
    ["../app.git", { repo: "a/b" }, "github.com/a/b"],
    [null, { GH_REPO: "a/b" }, "github.com/a/b"],
    [hub, { GH_REPO: "a" }, "止まる GH_REPO"],
    [hub, { GH_REPO: "https://github.com/a/b" }, "github.com/a/b"],
    [hub, { repo: `https://${GHE}:8443/a/b.git` }, `${GHE}/a/b`],
    [hub, { GH_REPO: `https://${GHE}/a/b/`, GH_HOST: "github.com" }, BOTH],
    [hub, { GH_REPO: "https://github.com/a" }, "止まる GH_REPO"],
    [hub, { GH_REPO: "https://github.com/a/b/c" }, "止まる GH_REPO"],
    [hub, { GH_REPO: "https://me:secret@github.com/a/b" }, "止まる GH_REPO"],
    [hub, { GH_REPO: "https://github.com/a/b?token=secret" }, "止まる GH_REPO"],
    [hub, { repo: "https://secret@github.com/a/b" }, "止まる GH_REPO"],
    [hub, { GH_REPO: "../b" }, "止まる GH_REPO"],
  ];
  for (const [origin, given, expected] of cases) {
    assert.equal(target(origin, given), expected, `${origin} ${JSON.stringify(given)}`);
  }
});

test("ssh を起動できなければ、点のある名前はそのまま使い、別名なら GH_HOST を案内する（#493）", () => {
  assert.equal(target(`git@${GHE}:o/r.git`, {}, false), `${GHE}/o/r`);
  assert.equal(target("git@github-work:o/r.git", {}, false), "止まる GH_HOST");
  // ssh -G の出力の一部
  const output = ["host github-work", "user git", "hostname ssh.github.com", "port 443", ""];
  assert.equal(sshHostNameOf(output.join("\n")), "ssh.github.com");
  assert.equal(sshHostNameOf(output.join("\r\n")), "ssh.github.com");
  assert.equal(sshHostNameOf("host x\nhostkeyalias hostname y\n"), null);
});

test("環境変数の名前は、Windows では大文字小文字を区別せずに探す（#493）", () => {
  const env = { gh_host: GHE, Gh_Enterprise_Token: "t" };
  assert.equal(envValue(env, "GH_HOST", "win32"), GHE);
  assert.equal(envValue(env, "GH_HOST", "linux"), undefined);
  assert.equal(envValue({ gh_host: "b", GH_HOST: "a" }, "GH_HOST", "win32"), "a");
  assert.equal(envValue({ gh_host: "b", Gh_Host: "a" }, "GH_HOST", "win32"), "a");
  const ask = () => requireNamedEnterpriseHost("other.example.test", env);
  if (process.platform === "win32") assert.throws(ask, /GH_ENTERPRISE_TOKEN.*GH_HOST/);
  else assert.doesNotThrow(ask);
  assert.doesNotThrow(() => requireNamedEnterpriseHost(GHE, env));
});
