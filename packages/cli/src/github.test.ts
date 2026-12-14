import assert from "node:assert/strict";
import { test } from "node:test";
import { GitHub, GitHubError, isNotLaunchable, isReadOnlyGhCall } from "./github.ts";

function errorWith(code: string): Error {
  return Object.assign(new Error(`spawnSync gh ${code}`), { code });
}

test("見つからない・起動できない失敗は、ENOENT のほか EACCES（Linux で PATH に入れない場所があるとき）なども含める", () => {
  for (const code of ["ENOENT", "EACCES", "EPERM", "ENOTDIR"]) {
    assert.equal(isNotLaunchable(errorWith(code)), true, code);
  }
  for (const code of ["ETIMEDOUT", "ENOBUFS"]) {
    assert.equal(isNotLaunchable(errorWith(code)), false, code);
  }
  assert.equal(isNotLaunchable(new Error("no code")), false);
});

test("読むだけの gh は、gh repo view と、メソッドも本文の欄も渡さない gh api のパスだけ（M6 #205）", () => {
  const allowed = [
    ["repo", "view", "--json", "nameWithOwner"],
    ["api", "repos/o/r/security-advisories/GHSA-2222-3333-4444"],
    ["api", "repos/o/r/collaborators/someone/permission"],
  ];
  const refused = [
    ["api", "graphql", "-f", "query=query { viewer { login } }"],
    ["api", "repos/o/r/security-advisories/GHSA-2222-3333-4444", "-X", "PATCH"],
    ["api", "repos/o/r/security-advisories/GHSA-2222-3333-4444", "--method=PATCH"],
    ["api", "repos/o/r/security-advisories/GHSA-2222-3333-4444/forks", "--method", "POST"],
    ["api", "repos/o/r/issues", "-f", "title=x"],
    ["api", "repos/o/r/issues", "--raw-field=title=x"],
    ["api", "repos/o/r/issues", "--input", "body.json"],
    ["api", "--method", "POST", "repos/o/r/issues"],
    ["api", "repos/o/r/issues", "-XPOST"],
    ["api", "repos/o/r/issues", "-ftitle=x"],
    ["api", "repos/o/r/issues", "-Fbody=@secret.md"],
    ["issue", "comment", "1", "--body-file", "-"],
    ["issue", "create", "--title", "x"],
    ["pr", "create", "--title", "x"],
    ["label", "create", "x"],
    [],
  ];
  for (const args of allowed) assert.equal(isReadOnlyGhCall(args), true, args.join(" "));
  for (const args of refused) assert.equal(isReadOnlyGhCall(args), false, args.join(" "));
});

test("readOnly の GitHub は、書き換えうる gh を起動せずに止める", () => {
  const github = new GitHub({
    cwd: process.cwd(),
    repo: "o/r",
    readOnly: true,
    env: { ...process.env, OKLOOM_GH: "this-command-does-not-exist-okloom" },
  });
  assert.throws(
    () => github.comment(1, "secret"),
    (error: unknown) => error instanceof GitHubError && error.message.includes("書き換えうる gh"),
  );
});
