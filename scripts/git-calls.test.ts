import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const src = fileURLToPath(new URL("../packages/cli/src/", import.meta.url));

/**
 * `worktreeGit`（packages/cli/src/worktree-guard.ts）を通さずに git を起動してよい所と、その理由。
 * 作業役の動いた worktree で git を動かすなら、ここに足さずに `worktreeGit(引数, cwd)` を通す。控えていない場所では
 * 引数を変えないので、どこで動くか分からないときも通してよい。
 */
const REPO = "使う人のチェックアウトか git の共通ディレクトリでだけ動かす";
const OWN = "Okloom が作り、作業役を動かさない worktree とチェックアウトでだけ動かす";
const UNGUARDED: Readonly<Record<string, readonly [count: number, reason: string]>> = {
  "audit.ts": [1, REPO],
  "base-branch.ts": [1, REPO],
  "compare.ts": [1, REPO],
  "config.ts": [4, "plugin と同じ写しで、ここを使えない。worktree を渡す側が checkedCwd を通す"],
  "dashboard-send.ts": [1, REPO],
  "harness.ts": [2, REPO],
  "impossible.ts": [1, REPO],
  "incident-cases.ts": [2, OWN],
  "init-project-layer.ts": [2, OWN],
  "local-forge.ts": [1, REPO],
  "metrics.ts": [1, REPO],
  "misses.ts": [1, OWN],
  "open-forge.ts": [1, REPO],
  "pack.ts": [3, "パックの clone と使う人のチェックアウト。worktree を渡す側が checkedCwd を通す"],
  "perf-propose.ts": [1, OWN],
  "prune.ts": [1, REPO],
  "records.ts": [1, REPO],
  "remote-lock.ts": [2, REPO],
  "repo-remote.ts": [1, REPO],
  "rule-checks.ts": [
    2,
    "okloom rules check の中。check のコマンドとして、検証ゲートの子のプロセスで動く",
  ],
  "rules.ts": [1, OWN],
  "security.ts": [1, REPO],
  "stack-pack.ts": [1, REPO],
  "stop.ts": [2, REPO],
  "summary-send.ts": [1, REPO],
  "tech-run.ts": [1, OWN],
  "unattended-git.ts": [1, "Okloom が作る専用の git のディレクトリだけを --git-dir で使う"],
};

const sources = readdirSync(src)
  .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
  .map((name) => ({ name, text: readFileSync(join(src, name), "utf8") }));

test("git の起動は、worktreeGit を通すか、通さない理由を一覧に書く", () => {
  const found: Record<string, number> = {};
  for (const { name, text } of sources) {
    const calls = [...text.matchAll(/\(\s*"git",\s*(worktreeGit\()?/g)].filter((m) => !m[1]).length;
    if (calls > 0) found[name] = calls;
  }
  const listed = Object.fromEntries(Object.entries(UNGUARDED).map(([name, [n]]) => [name, n]));
  assert.deepEqual(
    found,
    listed,
    "通さない起動の数が一覧と違う。作業役の動いた worktree で動くなら worktreeGit を通し、そうでなければ一覧を直す",
  );
});

test("コミットから設定やパックを読む処理に worktree を渡すときは、checkedCwd を通す", () => {
  const direct = sources.flatMap(({ name, text }) =>
    [...text.matchAll(/\brepoDir: ?([\w.]*worktree\w*)/gi)].map((m) => `${name}: ${m[1]}`),
  );
  // incident-cases は、作業役を動かさない自分の worktree を渡す
  assert.deepEqual(direct, ["incident-cases.ts: input.worktree"]);
});
