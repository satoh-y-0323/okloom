import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * ランナーと hook がファイルを書く・写す所は、packages/cli/src/safe-write.ts を通す（docs/decisions.md「#439」）。
 * 通さない所を足すと、ここの一覧と合わなくなって落ちる。作業役やプロジェクトのコマンドが動いた場所と実行記録に書くなら、
 * safe-write.ts の writeInside・writeJsonInside・copyInside・makeDirInside・freshDirInside・openLog を使う。そうでなければ、
 * ディレクトリを作るだけの mkdir と、時刻・権限を変える所は数えない（中身を書かないため）。
 * 直接書いてよい理由（作業役やプロジェクトのコードが、なぜそこに書けないか）を添えて一覧を直す。
 */
type Listed = Readonly<
  Record<string, readonly [calls: Readonly<Record<string, number>>, reason: string]>
>;

const SCRATCH =
  "この起動が作ったばかりの、名前が乱数の一時ディレクトリ。場所をプロジェクトのコードに渡す前に書き終える";
const OUT =
  "使う人が --out で選んだ場所。作業役の worktree ではなく、使う人の決めた置き方（リンクも）に従う";
const NEW_LOCK =
  "git の共通ディレクトリの下に新しく作るだけ（前からあればリンクでも失敗する）のロック。サンドボックスの中から書けない";
const LISTED: Listed = {
  "packages/cli/src/audit.ts": [
    { openSync: 1, appendFileSync: 1 },
    "新しく作るだけのロックと、前の行につなぐ追記だけの監査ログ。git の共通ディレクトリの下の okloom/audit/ で、サンドボックスの中から書けない",
  ],
  "packages/cli/src/baseline-rounds-child.ts": [
    { writeFileSync: 1 },
    "記録し直しの子が、ランナーの用意した受け渡しの場所に結果を書く。ランナーではなく、サンドボックスの中で動く",
  ],
  "packages/cli/src/baseline.ts": [
    { writeFileSync: 1 },
    "差分テストのコマンドが、検証ゲートの用意した受け渡しの場所に報告を書く。ランナーではなく、プロジェクトのコマンドとして動く",
  ],
  "packages/cli/src/commit-view.ts": [{ writeFileSync: 5 }, SCRATCH],
  "packages/cli/src/compare.ts": [{ writeFileSync: 2 }, OUT],
  "packages/cli/src/dashboard-send.ts": [
    { writeFileSync: 1 },
    "新しく作るだけの、この clone の印。git の共通ディレクトリの下の okloom/dashboard/ で、サンドボックスの中から書けない",
  ],
  "packages/cli/src/dashboard-upper.ts": [
    { writeFileSync: 2 },
    `${OUT}。--out がなければ okloom/dashboard/ の、作業役が動いていない別の起動が作り直すページ`,
  ],
  "packages/cli/src/dashboard.ts": [
    { writeFileSync: 2 },
    `${OUT}。--out がなければ okloom/dashboard/ の、作業役が動いていない別の起動が作り直すページ`,
  ],
  "packages/cli/src/eval.ts": [{ writeFileSync: 2 }, OUT],
  "packages/cli/src/evidence.ts": [
    { openSync: 1, writeFileSync: 2 },
    "読むだけの open と、作ったばかりの場所に新しく作る（前からあれば失敗する）読み取り専用の写し。作業役を起動しないコマンドで、置き場所はサンドボックスの中から書けない",
  ],
  "packages/cli/src/harness.ts": [
    { writeFileSync: 2, renameSync: 1 },
    "採点を始める前に、git の共通ディレクトリの下に取り出し、できあがってから置き換える。作業役はまだ動いていない",
  ],
  "packages/cli/src/investigation.ts": [{ openSync: 1 }, "読むだけの open。何も書かない"],
  "packages/cli/src/merge.ts": [{ openSync: 1 }, NEW_LOCK],
  "packages/cli/src/mutation.ts": [{ writeFileSync: 1 }, SCRATCH],
  "packages/cli/src/remote-lock.ts": [{ openSync: 1 }, NEW_LOCK],
  "packages/cli/src/safe-write.ts": [
    {
      createWriteStream: 1,
      openSync: 2,
      copyFileSync: 2,
      renameSync: 1,
      symlinkSync: 1,
      writeFileSync: 3,
    },
    "共通の処理そのもの",
  ],
  "packages/cli/src/sandbox-cache.ts": [
    { symlinkSync: 2, linkSync: 1, copyFileSync: 1, renameSync: 2 },
    "依存のキャッシュの元と写し。リンクをリンクのまま写すので、この処理の中で場所を確かめる。元は作業役の前の setup の後は中から書けず、写しは段の間だけ書ける",
  ],
  "packages/cli/src/test-quality.ts": [
    { writeFileSync: 1 },
    "複雑さの道具に読ませる、名前が乱数の一時ディレクトリ。道具はコードを読むだけで、プロジェクトのコードは動かさない",
  ],
  "packages/cli/src/version-check.ts": [
    { writeFileSync: 1, renameSync: 1 },
    "使う人の設定の場所の、1 日だけ覚える確かめの結果。自分で一時ファイルから置き換える。サンドボックスの中から書けない",
  ],
  "packages/cli/src/worktree-guard.ts": [{ writeFileSync: 3 }, SCRATCH],
  "plugin/lib/hook-common.ts": [
    { appendFileSync: 1 },
    "hook の記録の追記。作業役と同じサンドボックスの中で動くので、作業役の書ける所より外には書けない。packages/cli のコードも使えない",
  ],
  "plugin/lib/stop-hook.ts": [
    { writeFileSync: 1 },
    "hook の数えた回数。作業役と同じサンドボックスの中で動くので、作業役の書ける所より外には書けない。packages/cli のコードも使えない",
  ],
};

/**
 * ファイルを 1 つ消す所。作業役やプロジェクトのコマンドが動いた場所と実行記録では、safe-write.ts の removeInside を使う。
 * ディレクトリごと消す所（recursive）は、worktree-removal-calls.test.ts の一覧で見る
 */
const REMOVES: Readonly<Record<string, readonly [count: number, reason: string]>> = {
  "packages/cli/src/audit.ts": [2, NEW_LOCK],
  "packages/cli/src/baseline-rounds-child.ts": [
    1,
    "記録し直しの子が、前の結果を消す。ランナーではなく、サンドボックスの中で動く",
  ],
  "packages/cli/src/merge.ts": [2, NEW_LOCK],
  "packages/cli/src/prune.ts": [1, "自分が作った、名前が乱数の一時的な index"],
  "packages/cli/src/remote-lock.ts": [2, NEW_LOCK],
  "packages/cli/src/safe-write.ts": [6, "共通の処理そのもの"],
  "packages/cli/src/sandbox.ts": [
    1,
    "ランナーが名前を乱数で決めた印。git の共通ディレクトリの下で、サンドボックスの中から書けない",
  ],
  "packages/cli/src/stop.ts": [
    1,
    "緊急停止のファイル。git の共通ディレクトリの下で、サンドボックスの中から書けない",
  ],
  "packages/cli/src/worktree-guard.ts": [
    1,
    "ランナーの覚え書き。git の共通ディレクトリの下で、サンドボックスの中から書けない",
  ],
};

test("ファイルを消す所は safe-write.ts の removeInside を通し、通さない所は理由を一覧に書く", () => {
  const found: Record<string, number> = {};
  for (const dir of ["packages/cli/src/", "plugin/lib/", "plugin/hooks/"]) {
    const abs = fileURLToPath(new URL(`../${dir}`, import.meta.url));
    for (const name of readdirSync(abs)) {
      if (!name.endsWith(".ts") || name.endsWith(".test.ts")) continue;
      const text = readFileSync(join(abs, name), "utf8");
      const count = [...text.matchAll(/\b(rmSync|unlinkSync|unlink|rm)\([\s\S]*?\);/g)].filter(
        ([call]) => !/recursive: true/.test(call),
      ).length;
      if (count > 0) found[`${dir}${name}`] = count;
    }
  }
  assert.deepEqual(
    found,
    Object.fromEntries(Object.entries(REMOVES).map(([name, [count]]) => [name, count])),
  );
});

/** node:fs の、ファイルを書く・作る・写す・移す呼び出し（同期・コールバック・promises のどれも） */
const CALLS =
  /\b(writeFile|appendFile|copyFile|cp|rename|open|link|symlink|truncate|writev|createWriteStream)(Sync)?\(/g;

/** node:fs か node:fs/promises から読み込んだ名前。同期でない open などのありふれた名前を、ほかの関数と見分ける */
function fsNamesOf(text: string): Set<string> {
  const lists = [...text.matchAll(/import\s*\{([^}]*)\}\s*from "node:fs(?:\/promises)?"/g)];
  return new Set(lists.flatMap(([, names = ""]) => names.split(",").map((name) => name.trim())));
}

test("ファイルを書く・写す所は safe-write.ts を通し、通さない所は理由を一覧に書く", () => {
  const found: Record<string, Record<string, number>> = {};
  for (const dir of ["packages/cli/src/", "plugin/lib/", "plugin/hooks/"]) {
    const abs = fileURLToPath(new URL(`../${dir}`, import.meta.url));
    for (const name of readdirSync(abs)) {
      if (!name.endsWith(".ts") || name.endsWith(".test.ts")) continue;
      const text = readFileSync(join(abs, name), "utf8");
      if (!/from "node:fs(\/promises)?"/.test(text)) continue;
      const imported = fsNamesOf(text);
      const calls: Record<string, number> = {};
      for (const [, call, sync = ""] of text.matchAll(CALLS)) {
        if (sync === "" && !imported.has(call ?? "")) continue;
        const key = `${call}${sync}`;
        calls[key] = (calls[key] ?? 0) + 1;
      }
      if (Object.keys(calls).length > 0) found[`${dir}${name}`] = calls;
    }
  }
  const expected = Object.fromEntries(
    Object.entries(LISTED).map(([name, [calls]]) => [name, calls]),
  );
  assert.deepEqual(found, expected);
});

test("node:fs をまとめて・動的に読み込む書き方と、名前を変えて読み込む書き方を使わない（上の数え方で見落とすため）", () => {
  const found: string[] = [];
  for (const dir of ["packages/cli/src/", "plugin/lib/", "plugin/hooks/"]) {
    const abs = fileURLToPath(new URL(`../${dir}`, import.meta.url));
    for (const name of readdirSync(abs)) {
      if (!name.endsWith(".ts") || name.endsWith(".test.ts")) continue;
      const text = readFileSync(join(abs, name), "utf8");
      if (
        /import (\* as )?\w+[^;{]* from "node:fs(\/promises)?"|\b(import|require)\(\s*"(node:)?fs(\/promises)?"|from "fs(\/promises)?"/.test(
          text,
        ) ||
        [...fsNamesOf(text)].some(
          (name) => / as |^promises$/.test(name) && !name.startsWith("type "),
        )
      )
        found.push(`${dir}${name}`);
    }
  }
  assert.deepEqual(found, []);
});
