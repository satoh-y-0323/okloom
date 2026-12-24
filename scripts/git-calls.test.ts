import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * git の起動は、引数と環境を決める git.ts（正本は plugin/lib/git.ts）だけを通す。CLI では、その手前で worktree と clone の
 * 設定を確かめる worktree-guard.ts の runGit・runGitRaw・mustRunGit を使う（docs/decisions.md「#438」）。
 */
const dirs = ["../packages/cli/src/", "../plugin/lib/", "../plugin/hooks/"].map((dir) =>
  fileURLToPath(new URL(dir, import.meta.url)),
);
const sources = dirs.flatMap((dir) =>
  readdirSync(dir)
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .map((name) => ({ name, text: readFileSync(join(dir, name), "utf8") })),
);

/** 直接の起動。シェルに渡す文（"git …"）と、変数に入れたプログラムの名前も含む */
const DIRECT =
  /\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync)\(\s*["'`]git(?:\.exe)?(?:["'`]| )/g;

/** git.ts の口を、worktree-guard.ts を通さずに使ってよいファイルと、その理由 */
const DIRECT_ENTRY: Readonly<Record<string, string>> = {
  "commit-view.ts":
    "worktree-guard で確かめた後に、ベースの .gitattributes だけを置いた一時的な作業ツリーで動かす",
  "config.ts":
    "plugin と同じ写しで、worktree-guard を使えない。worktree を渡す側が checkedCwd を通す",
  "hook-common.ts": "hook は CLI の部品を使えない",
  "incident-cases.ts": "readAtCommit。作業役を動かさない自分の worktree",
  "pack.ts": "readAtCommit。パックの clone と、使う人のチェックアウト",
  "stop-hook.ts": "hook は CLI の部品を使えない",
  "unattended-git.ts": "Okloom が作る専用の git のディレクトリだけを --git-dir で使う",
  "worktree-guard.ts": "確かめてから呼ぶ入り口そのもの",
};

test("git を直接起動するのは git.ts だけにする", () => {
  const found = sources.flatMap(({ name, text }) =>
    [...text.matchAll(DIRECT)].map((m) => `${name}: ${m[0]}`),
  );
  assert.deepEqual(found, [], "worktree-guard.ts の runGit・mustRunGit を使う");
});

test("git.ts の口を直接使う所は、理由を一覧に書く", () => {
  const entries =
    /\b(?:spawnGit|spawnGitRaw|execGit|gitInvocation|readObjects|readAtCommit|readFileAtCommit|listDirsAtCommit|contentStatus)\b/;
  const importers = sources
    .filter(({ text }) =>
      [...text.matchAll(/import \{([^}]*)\} from "\.\/git\.ts"/g)].some((m) =>
        entries.test(m[1] ?? ""),
      ),
    )
    .map(({ name }) => name);
  assert.deepEqual(
    [...new Set(importers)].sort(),
    Object.keys(DIRECT_ENTRY).sort(),
    "worktree-guard.ts の runGit・mustRunGit・readCommitFile を使う。使えないなら理由を一覧に書く",
  );
});

test("CLI と hook の入り口は、最初にプログラムの探し方を決める", () => {
  for (const name of ["okloom.ts", "baseline-rounds-child.ts", "stop.ts", "pre-tool-use.ts"]) {
    assert.ok(
      sources.some((s) => s.name === name && s.text.includes("searchProgramsInPathOnly();")),
      name,
    );
  }
});

test("コミットから設定やパックを読む処理に worktree を渡すときは、checkedCwd を通す", () => {
  const direct = sources.flatMap(({ name, text }) =>
    [...text.matchAll(/\brepoDir: ?([\w.]*worktree\w*)/gi)].map((m) => `${name}: ${m[1]}`),
  );
  // incident-cases は、作業役を動かさない自分の worktree を渡す
  assert.deepEqual(direct, ["incident-cases.ts: input.worktree"]);
});
