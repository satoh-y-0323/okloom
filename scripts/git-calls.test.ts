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

/** 子のプロセスを起動する Node.js の関数 */
const LAUNCHERS = new Set([
  "spawn",
  "spawnSync",
  "exec",
  "execSync",
  "execFile",
  "execFileSync",
  "fork",
]);

/** プログラムを変数で渡して起動する所と、そのプログラム。git を起動するなら、ここに足さずに runGit を使う */
const VARIABLE_PROGRAMS: Readonly<Record<string, string>> = {
  "claude.ts: invocation.file": "claude",
  "claude.ts: wrapped === null ? invocation.file : wrapped.command":
    "claude（サンドボックスで包んだもの）",
  "compare.ts: process.execPath": "比べるハーネスの okloom",
  "git.ts: call.file": "git の起動の入り口",
  "github.ts: file": "gh",
  "gitlab.ts: file": "glab",
  "investigation.ts: program as string": "調査キットの情報源のコマンド（設定）",
  "leftover-processes.ts: command":
    "設定のコマンド・記録の対象・事例の check・ステージングのコマンド",
  "limited-command.ts: command": "設定の check",
  "mobile-platforms.ts: command": "simctl・adb・emulator",
  "poc-run.ts: command": "片付けのコマンド（設定）",
  'quality-tool-run.ts: launched ?? (viaShell ? [program, ...args].map(quoteForCmd).join(" ") : program)':
    "テストの品質の道具",
  "sandbox.ts: command": "srt で包んだ確かめのコマンド",
  "unattended-git.ts: call.file": "git.ts の gitInvocation で決めた git",
  "windows-powershell.ts: call.file": "Windows に入っている PowerShell",
};

/** 注釈を除いた中身 */
const codeOf = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|\s)\/\/.*$/gm, "$1");

/**
 * module を読み込んでいる所。import の名前（元の名前と、このファイルでの名前）と、名前を見失う書き方（モジュールごとの
 * import・動的な読み込み・再 export）
 */
function importsOf(
  code: string,
  module: RegExp,
): { readonly names: readonly (readonly [string, string])[]; readonly opaque: string[] } {
  const names: [string, string][] = [];
  const opaque: string[] = [];
  const statement = /\b(import|export)\s+((?:type\s+)?(?:\{[^}]*\}|[^;"'`{}]*))\s*from\s*$/;
  for (const match of code.matchAll(/["'`]([^"'`\n]*)["'`]/g)) {
    if (!module.test(match[1] ?? "")) continue;
    const [, kind, clause = ""] = statement.exec(code.slice(0, match.index)) ?? [];
    const list = /^(?:type\s+)?\{([^}]*)\}$/.exec(clause.trim())?.[1];
    if (kind !== "import" || list === undefined) {
      opaque.push(`${kind ?? "動的な読み込み"} ${clause.trim()}`.trim());
      continue;
    }
    for (const item of list.split(",")) {
      const [name, alias] = item.trim().split(/\s+as\s+/);
      if (name) names.push([name, alias ?? name]);
    }
  }
  return { names, opaque };
}

/** 呼び出しの最初の引数。at は開き括弧の次の位置 */
function firstArgument(code: string, at: number): string {
  let depth = 0;
  let quote = "";
  for (let i = at; i < code.length; i++) {
    const c = code[i] as string;
    if (quote !== "") {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
    } else if (/["'`]/.test(c)) quote = c;
    else if (/[([{]/.test(c)) depth++;
    else if (depth === 0 && /[,)]/.test(c)) return code.slice(at, i).trim();
    else if (/[)\]}]/.test(c)) depth--;
  }
  return code.slice(at).trim();
}

/**
 * 1 つのファイルの中の、git.ts を通さない起動。git の名前を直接渡すもの・一覧にない変数で渡すもの・起動の関数を見失う
 * 書き方を挙げる
 */
function launchProblems(name: string, text: string): string[] {
  const code = codeOf(text);
  const { names, opaque } = importsOf(code, /^(?:node:)?child_process$/);
  const problems = opaque.map((how) => `${name}: child_process を ${how}`);
  for (const [, alias] of names.filter(([original]) => LAUNCHERS.has(original))) {
    for (const match of code.matchAll(new RegExp(`(?<![\\w$.#])${alias}\\b(?!\\s*:)`, "g"))) {
      const before = code.slice(0, match.index);
      if (/\b(?:typeof|as)\s+$/.test(before)) continue;
      const after = code.slice(match.index + alias.length);
      if (/^[^;]*\bfrom\s*["'](?:node:)?child_process["']/.test(after)) continue;
      const open = /^\s*\(/.exec(after);
      if (open === null) {
        problems.push(`${name}: ${alias} を変数に入れるか渡している`);
        continue;
      }
      const program = firstArgument(code, match.index + alias.length + open[0].length);
      if (!/^(["'`])[^$]/.test(program)) {
        if (VARIABLE_PROGRAMS[`${name}: ${program}`] === undefined) {
          problems.push(`${name}: ${program} を起動`);
        }
      } else if (/["'`\s/\\;&|(]git(?:\.exe)?["'`\s]/.test(program)) {
        problems.push(`${name}: ${program} を起動`);
      }
    }
  }
  return problems;
}

/** git.ts の口を、worktree-guard.ts を通さずに使ってよいファイルと、その理由 */
const DIRECT_ENTRY: Readonly<Record<string, string>> = {
  "commit-files.ts":
    "書いたオブジェクトを、ハッシュを照らして読む。worktree は checkedCwd で確かめてから渡す",
  "commit-view.ts":
    "worktree-guard で確かめた後に、ハッシュを確かめたコミットだけを写した一時的なリポジトリで動かす",
  "config.ts":
    "plugin と同じ写しで、worktree-guard を使えない。worktree を渡す側が checkedCwd を通す",
  "hook-common.ts": "hook は CLI の部品を使えない",
  "incident-cases.ts": "readAtCommit。作業役を動かさない自分の worktree",
  "pack.ts": "readAtCommit。パックの clone と、使う人のチェックアウト",
  "publishable-evidence.ts": "checkedCwd を通した worktree で、コミットのファイルを ID で読む",
  "stop-hook.ts": "hook は CLI の部品を使えない",
  "submodules.ts":
    "サブモジュールの git の設定にあるプログラムを動かさないよう、cat-file でオブジェクトだけを読む",
  "unattended-git.ts": "Okloom が作る専用の git のディレクトリだけを --git-dir で使う",
  "worktree-guard.ts": "確かめてから呼ぶ入り口そのもの",
};

test("git を直接起動するのは git.ts だけにする", () => {
  assert.deepEqual(
    sources.flatMap(({ name, text }) => launchProblems(name, text)),
    [],
    "git なら worktree-guard.ts の runGit・mustRunGit を使う。ほかのプログラムなら VARIABLE_PROGRAMS に足す",
  );
});

test("git の起動の確かめは、書き方を変えた起動も見つける", () => {
  const named = 'import { spawnSync } from "node:child_process";\n';
  for (const [text, what] of [
    [`${named}spawnSync("git", []);`, "名前"],
    [`${named}spawnSync(\n  "git",\n  [],\n);`, "改行"],
    [`${named}spawnSync(\`git status\`, { shell: true });`, "シェルの文"],
    [`${named}spawnSync("cd x && git status", { shell: true });`, "シェルの文の途中"],
    [`${named}const program = "git";\nspawnSync(program, []);`, "変数"],
    [`${named}const run = spawnSync;\nrun("git", []);`, "別の名前に入れる"],
    [`import { spawnSync as run } from "child_process";\nrun("git", []);`, "別名の import"],
    [`import * as cp from "node:child_process";\ncp.spawnSync("git", []);`, "モジュールごと"],
    [`import cp from "node:child_process";\ncp.spawnSync("git", []);`, "既定の import"],
    [`const cp = await import("node:child_process");\ncp.spawnSync("git", []);`, "動的な import"],
    [`export { spawnSync } from "node:child_process";`, "再 export"],
  ] as const) {
    assert.equal(launchProblems("new.ts", text).length > 0, true, what);
  }
  assert.deepEqual(launchProblems("new.ts", `${named}spawnSync("ps", []);`), []);
});

/** git.ts の、git を起動する口 */
const ENTRIES = new Set([
  "spawnGit",
  "spawnGitRaw",
  "execGit",
  "gitInvocation",
  "readObjects",
  "readAtCommit",
  "readFileAtCommit",
  "listDirsAtCommit",
  "contentStatus",
]);

/** git.ts の口を import しているか。名前を見失う書き方も数える */
function usesEntries(text: string): boolean {
  const { names, opaque } = importsOf(codeOf(text), /(?:^|\/)git\.ts$/);
  return opaque.length > 0 || names.some(([original]) => ENTRIES.has(original));
}

test("git.ts の口を直接使う所は、理由を一覧に書く", () => {
  const importers = sources.filter(({ text }) => usesEntries(text)).map(({ name }) => name);
  assert.deepEqual(
    [...new Set(importers)].sort(),
    Object.keys(DIRECT_ENTRY).sort(),
    "worktree-guard.ts の runGit・mustRunGit・readCommitFile を使う。使えないなら理由を一覧に書く",
  );
  assert.equal(usesEntries('import { spawnGit as run } from "./git.ts";'), true);
  assert.equal(usesEntries('import * as git from "./git.ts";'), true);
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
