import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fetchBranch } from "./repo-remote.ts";

const git = (args: readonly string[], cwd: string): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

test("ベースの fetch がほかの fetch と重なって落ちても、先端のコミットが手元にそろっていれば進む（#438）", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "okloom-repo-remote-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const [remote, writer, clone] = ["remote.git", "writer", "clone"].map((name) => join(dir, name));
  assert.ok(remote && writer && clone);
  const commit = (): string => {
    git(["commit", "--quiet", "--allow-empty", "-m", "x"], writer);
    git(["push", "--quiet", "origin", "HEAD:refs/heads/main"], writer);
    return git(["rev-parse", "HEAD"], writer);
  };
  git(["init", "--quiet", "--bare", "-b", "main", remote], dir);
  git(["init", "--quiet", "-b", "main", writer], dir);
  git(["remote", "add", "origin", remote], writer);
  commit();
  git(["clone", "--quiet", remote, clone], dir);

  const failed = new Error("incorrect old value provided");
  // ほかの fetch が先に同じブランチを進め、自分の fetch が落ちる
  const beaten = (args: readonly string[], cwd: string): string => {
    const out = git(args, cwd);
    if (args[0] === "fetch") throw failed;
    return out;
  };
  const second = commit();
  assert.equal(fetchBranch(beaten, "main", clone), second);

  // 先端のコミットが手元になければ、元の失敗のまま
  const broken = (args: readonly string[], cwd: string): string => {
    if (args[0] === "fetch") throw failed;
    return git(args, cwd);
  };
  const third = commit();
  assert.throws(() => fetchBranch(broken, "main", clone), failed);
  assert.throws(() => fetchBranch(broken, "missing", clone), failed);
  assert.equal(fetchBranch(git, "main", clone), third);
});
