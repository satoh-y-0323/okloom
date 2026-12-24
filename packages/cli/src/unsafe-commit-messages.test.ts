/**
 * コミットのメッセージの確かめが、ベースから取り込んだコミットをどう見分け、作業役をどこまで戻らせるか
 * （docs/decisions.md「#440」）。本物の git のリポジトリで確かめる。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { type BaseLocation, unsafeCommitMessagesAt } from "./run.ts";

const root = mkdtempSync(join(tmpdir(), "okloom-messages-"));
after(() => rmSync(root, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): string {
  const identity = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
  const result = spawnSync("git", [...identity, ...args], { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}
const commit = (cwd: string, message: string): string => {
  git(cwd, "commit", "--quiet", "--allow-empty", "-m", message);
  return git(cwd, "rev-parse", "HEAD");
};

/** origin と、ほかの人の clone と、作業役のブランチにいる clone */
function repositories(name: string) {
  const remote = join(root, `${name}.git`);
  const other = join(root, `${name}-other`);
  const work = join(root, `${name}-work`);
  git(root, "init", "--quiet", "--bare", "-b", "main", remote);
  git(root, "init", "--quiet", "-b", "main", other);
  git(other, "remote", "add", "origin", remote);
  const first = commit(other, "最初");
  git(other, "push", "--quiet", "origin", "main");
  git(root, "clone", "--quiet", remote, work);
  git(work, "switch", "--quiet", "-c", "okloom/work");
  return { remote, other, work, first };
}
const check = (work: string, base: string, baseIn: BaseLocation | null) => {
  const found = unsafeCommitMessagesAt({
    worktree: work,
    base: { commit: base, branch: "main" },
    baseIn,
    head: git(work, "rev-parse", "HEAD"),
    env: {},
    issue: 12,
  });
  return {
    closes: found.messages.flatMap((m) => m.problems.map((p) => p.detail)),
    resetTo: found.resetTo,
  };
};

test("置き場所のベースにあるコミットは除き、取り込んだ所まで戻らせる", () => {
  const { other, work, first } = repositories("merged");
  commit(work, "Fixes #7");
  const merged = commit(other, "Fixes #99");
  git(other, "push", "--quiet", "origin", "main");
  git(work, "fetch", "--quiet", "origin", "main");
  git(work, "merge", "--quiet", "--no-edit", "origin/main");
  assert.deepEqual(check(work, first, "origin"), { closes: ["#7"], resetTo: merged });
  // 取り込んだ後に、ベースがさらに進んでも変わらない
  commit(other, "後から");
  git(other, "push", "--quiet", "origin", "main");
  assert.deepEqual(check(work, first, "origin"), { closes: ["#7"], resetTo: merged });
  // ベースのある所を渡さなければ、実行のベースのコミットだけを除く
  assert.deepEqual(check(work, first, null).closes.sort(), ["#7", "#99"]);
});

test("手元の追跡ブランチを動かしても、置き場所にないコミットは除かない", () => {
  const { work, first } = repositories("moved");
  const own = commit(work, "Fixes #7");
  git(work, "update-ref", "refs/remotes/origin/main", own);
  git(work, "update-ref", "refs/heads/main", own);
  assert.deepEqual(check(work, first, "origin"), { closes: ["#7"], resetTo: first });
});

test("置き場所に届かない・ベースのブランチがないときは、実行のベースのコミットだけを除く", () => {
  const { remote, work, first } = repositories("unreachable");
  const own = commit(work, "Fixes #7");
  git(work, "update-ref", "refs/remotes/origin/main", own);
  git(remote, "update-ref", "-d", "refs/heads/main");
  assert.deepEqual(check(work, first, "origin"), { closes: ["#7"], resetTo: first });
  git(work, "remote", "set-url", "origin", join(root, "missing.git"));
  assert.deepEqual(check(work, first, "origin"), { closes: ["#7"], resetTo: first });
});

test("お試しモードでは手元のベースのブランチで見て、実行のベースのコミットより前には戻らせない", () => {
  const { work, first } = repositories("local");
  // 手元の main が、origin より 1 つ進んでいる
  git(work, "switch", "--quiet", "main");
  const base = commit(work, "まだ push していない\n\nFixes #50");
  git(work, "switch", "--quiet", "-C", "okloom/work");
  commit(work, "Fixes #7");
  assert.deepEqual(check(work, base, "local"), { closes: ["#7"], resetTo: base });
  // 手元の main や origin がベースより前にあっても、ベースで止まる
  assert.deepEqual(check(work, base, "origin"), { closes: ["#7"], resetTo: base });
  git(work, "update-ref", "refs/heads/main", first);
  assert.deepEqual(check(work, base, "local"), { closes: ["#7"], resetTo: base });
  // 手元の main に入ったものを取り込めば、それも除く
  git(work, "update-ref", "refs/heads/main", base);
  git(work, "switch", "--quiet", "main");
  const later = commit(work, "Fixes #51");
  git(work, "switch", "--quiet", "okloom/work");
  git(work, "merge", "--quiet", "--no-edit", "main");
  assert.deepEqual(check(work, base, "local"), { closes: ["#7"], resetTo: later });
});
