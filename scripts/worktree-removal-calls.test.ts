import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * worktree の片付けは packages/cli/src/worktree-removal.ts を、worktree を git で戻す・書き換える前の確かめは
 * worktree-links.ts を通す（docs/decisions.md「#435」）。通さない所を足すと、ここの一覧と合わなくなって落ちる。
 */
const dirs = ["../packages/cli/src/", "../plugin/lib/"].map((dir) =>
  fileURLToPath(new URL(dir, import.meta.url)),
);
const sources = dirs.flatMap((dir) =>
  readdirSync(dir)
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .map((name) => ({ name, text: readFileSync(join(dir, name), "utf8") })),
);

type Listed = Readonly<Record<string, readonly [count: number, reason: string]>>;

function assertListed(pattern: RegExp, listed: Listed, message: string): void {
  const found: Record<string, number> = {};
  for (const { name, text } of sources) {
    const count = [...text.matchAll(pattern)].length;
    if (count > 0) found[name] = count;
  }
  const expected = Object.fromEntries(Object.entries(listed).map(([name, [n]]) => [name, n]));
  assert.deepEqual(found, expected, message);
}

test("worktree を消す git のコマンドを使わず、利用者にも案内しない", () => {
  assertListed(
    /"worktree",\s*"(remove|move)"|git worktree (remove|move)(?!` と同じ)/g,
    {},
    "worktree-removal.ts の removeWorktree・discardWorktree・discardScratchWorktree を使い、利用者には okloom clean --worktree を案内する",
  );
  assertListed(
    /"worktree",\s*"prune"/g,
    { "worktree-removal.ts": [1, "pruneWorktrees"] },
    "worktree-removal.ts の pruneWorktrees を使う",
  );
});

const SCRATCH = "自分が作った一時ディレクトリか、worktree を作れなかったときの一時ディレクトリ";
const OWN = "Okloom の置き場所の中の、自分が作ったディレクトリ";
const RECURSIVE: Listed = {
  "baseline.ts": [1, "コマンドが作って空になったディレクトリ。リンクはたどらずに見つけている"],
  "clean.ts": [1, "証拠の置き場所。worktree の中にあることを確かめてから消す"],
  "compare.ts": [1, OWN],
  "dashboard-send.ts": [1, SCRATCH],
  "first-e2e-check.ts": [1, "E2E のディレクトリ。worktree の中にあることを確かめてから消す"],
  "gate.ts": [2, "証拠の置き場所（worktree の中にあることを確かめてから消す）と、一時ディレクトリ"],
  "git.ts": [1, SCRATCH],
  "harness.ts": [2, OWN],
  "incident-cases.ts": [1, SCRATCH],
  "init-first-e2e.ts": [
    2,
    "証拠の写しの置き場所（worktree の中にあることを確かめてから消す）と、一時ディレクトリ",
  ],
  "init-project-layer.ts": [1, SCRATCH],
  "init-scaffold.ts": [2, SCRATCH],
  "investigation.ts": [1, OWN],
  "login-refresh.ts": [1, SCRATCH],
  "misses.ts": [1, SCRATCH],
  "mutation.ts": [3, "空になったディレクトリ・確かめた道具の出力の置き場所・一時ディレクトリ"],
  "pack.ts": [
    4,
    "パックの写し（途中にリンクがないことを確かめてから消す）と、空になったディレクトリ・一時ディレクトリ",
  ],
  "perf-propose.ts": [1, SCRATCH],
  "readiness.ts": [1, SCRATCH],
  "rules.ts": [1, SCRATCH],
  "safe-write.ts": [3, "決めた場所の中と確かめた、書く先のリンクと、作り直すログ・ディレクトリ"],
  "sandbox-cache.ts": [2, "removeTree"],
  "scratch-dir.ts": [2, SCRATCH],
  "stop-hook.ts": [1, SCRATCH],
  "summary-send.ts": [1, SCRATCH],
  "test-quality.ts": [1, SCRATCH],
  "worktree-links.ts": [3, "リンクと、コマンドが作ったパス"],
  "worktree-removal.ts": [1, SCRATCH],
};

test("ディレクトリごと消す所は、理由を一覧に書く", () => {
  assertListed(
    /\brm(Sync)?\((?:[^;]|;(?!\n))*?recursive: true/g,
    RECURSIVE,
    "worktree を消すなら worktree-removal.ts を通し、worktree の中を消すなら staysInside で確かめる。そうでなければ一覧を直す",
  );
});

const INDEX_ONLY = "一時的な index だけを使う read-tree。worktree のファイルは書かない";
const REWRITES: Listed = {
  "baseline-format.ts": [1, "dropLinks の後"],
  "commit-files.ts": [1, INDEX_ONLY],
  "commit-view.ts": [2, "dropLinks の後と、index だけを戻す reset"],
  "eval.ts": [3, "dropLinks の後の checkout・reset・clean"],
  "first-e2e-check.ts": [5, "dropLinks の後と、作ったばかりのまだ何も動かしていない worktree"],
  "gate.ts": [1, "作ったばかりの、まだ何も動かしていないベースの worktree"],
  "git.ts": [
    2,
    "一時的な index と、作ったばかりの一時的な場所への取り出し。worktree のファイルは書かない",
  ],
  "init-first-e2e.ts": [1, "dropLinks の後"],
  "init-project-layer.ts": [1, "dropLinks の後"],
  "merge.ts": [2, "assertNoLinkedDirs の後"],
  "mutation.ts": [1, "dropLinks の後"],
  "prune.ts": [1, INDEX_ONLY],
  "rules.ts": [1, "dropLinks の後"],
  "staging-cleanup.ts": [2, "dropLinks の後と、作ったばかりのまだ何も動かしていない worktree"],
};

test("worktree のファイルを git で戻す・書き換える所は、前にリンクを確かめる", () => {
  assertListed(
    /\[\s*(?:\.\.\.LONG_PATHS,\s*)?"(reset|checkout|clean|restore|switch|stash|read-tree|checkout-index)",/g,
    REWRITES,
    "作業役やプロジェクトのコマンドが動いた worktree なら、worktree-links.ts の dropLinks か assertNoLinkedDirs を先に通して一覧を直す",
  );
});
