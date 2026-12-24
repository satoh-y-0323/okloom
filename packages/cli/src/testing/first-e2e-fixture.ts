/**
 * 最初の E2E（`okloom init --first-e2e`）の E2E（init-first-e2e*.e2e.test.ts）の共通の準備。E2E のない小さなアプリ
 * （node だけで動く、メモの CLI）と、作業役が作る E2E・宣言、壊し方の案を用意する。リポジトリと CLI の起動は
 * scaffold-e2e-fixture.ts のものを使う。
 */
import { e2ePlatformOf } from "../e2e-methods.ts";
import type { FakeRun } from "./fake-claude.ts";
import { stackFile } from "./scaffold-e2e-fixture.ts";

export const APP = `import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
const dir = process.env.MEMO_DIR ?? join(homedir(), ".okloom-test-memo-app");
const file = join(dir, "memo.json");
const load = () => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : []);
const [command, text] = process.argv.slice(2);
if (command === "version") console.log("memo 1");
if (command === "add") {
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify([...load(), text]));
  console.log("added");
}
if (command === "count") console.log(String(load().length));
`;

/** 確定した構成。check は人が書いたコマンド */
export function appStack(options: {
  readonly desktop?: string;
  readonly commands: readonly { command: string; stage: string; evidence?: string[] }[];
}): string {
  const stack = JSON.parse(
    stackFile({
      ecosystem: "other",
      runtime: null,
      language: "memo-lang",
      languageVersion: "1",
      packageManager: "none",
    }),
  );
  const [project] = stack.projects;
  project.commands = options.commands;
  if (options.desktop !== undefined)
    project.desktop = [{ name: options.desktop, version: { status: "unknown" }, evidence: [] }];
  return `${JSON.stringify(stack, null, 2)}\n`;
}

/** 作業役が作る E2E。sham なら、アプリを動かすだけで結果を確かめない */
export function e2eScript(sham: boolean): string {
  return `import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const results = "first-e2e/results";
mkdirSync(results, { recursive: true });
const dir = mkdtempSync(join(tmpdir(), "memo-e2e-"));
const memo = (...args) => {
  const r = spawnSync(process.execPath, ["app.mjs", ...args], { encoding: "utf8", env: { ...process.env, MEMO_DIR: dir } });
  return r.status === 0 ? r.stdout.trim() : "exit " + r.status;
};
const check = (actual, expected) => { if (${sham ? "false" : "actual !== expected"}) throw new Error(actual); };
const cases = [
  ["starts", () => { if (memo("version") !== "memo 1") throw new Error("not started"); }],
  ["adds a memo", () => { check(memo("add", "a"), "added"); check(memo("count"), "1"); }],
];
let failed = 0;
const xml = cases.map(([name, run]) => {
  try { run(); return \`<testcase name="\${name}"/>\`; } catch (error) { failed++; return \`<testcase name="\${name}"><failure message="x"/></testcase>\`; }
});
writeFileSync(join(results, "junit.xml"), \`<testsuites><testsuite name="e2e">\${xml.join("")}</testsuite></testsuites>\`);
writeFileSync(join(results, "screen.png"), "evidence");
rmSync(dir, { recursive: true, force: true });
process.exit(failed === 0 ? 0 : 1);
`;
}

export function declaration(overrides: Readonly<Record<string, unknown>> = {}): string {
  return `${JSON.stringify(
    {
      version: 1,
      directory: "first-e2e/",
      setup: [],
      command: "node first-e2e/run.mjs",
      evidence: ["first-e2e/results/"],
      junit: "first-e2e/results/junit.xml",
      startup: "starts",
      behaviors: [{ behavior: "メモを足すと件数が増える", test: "adds a memo" }],
      notRunnable: null,
      data: { userPaths: ["~/.okloom-test-memo-app"], how: "MEMO_DIR を一時ディレクトリに向ける" },
      platforms: [e2ePlatformOf(process.platform) ?? "linux"],
      appChanges: [],
      dependencies: [],
      unverified: [],
      sources: [],
      ...overrides,
    },
    null,
    2,
  )}\n`;
}

/** E2E を作ってコミットする作業役 */
export function worker(options: {
  readonly sham?: boolean;
  readonly files?: Readonly<Record<string, string>>;
  readonly declaration?: Readonly<Record<string, unknown>>;
  readonly promptIncludes?: readonly string[];
}): FakeRun {
  return {
    expect: {
      agent: "okloom:worker",
      promptIncludes: ["okloom-first-e2e.json", ...(options.promptIncludes ?? [])],
    },
    writeFiles: {
      "first-e2e/run.mjs": e2eScript(options.sham === true),
      "first-e2e/.gitignore": "results/\n",
      "okloom-first-e2e.json": declaration(options.declaration),
      ...options.files,
    },
    commands: [
      ["git", "add", "-A"],
      ["git", "commit", "--quiet", "--allow-empty", "-m", "最初の E2E"],
    ],
    result: "E2E を作りました",
    costUsd: 0.5,
  };
}

export const BREAK_STARTUP = {
  test: "adds a memo",
  path: "app.mjs",
  original: "const load = ",
  replacement: "const load = = ",
  reason: "構文を壊す",
};
export const BREAK_ADD = {
  test: "adds a memo",
  path: "app.mjs",
  original: "[...load(), text]",
  replacement: "[...load()]",
  reason: "足したメモを保存しない",
};

/** 壊し方の案を出す、読むだけの claude */
export function breaker(
  breakages: readonly unknown[],
  promptIncludes: readonly string[] = [],
): FakeRun {
  return {
    expect: { promptIncludes: ["1 か所だけ書き換えて", ...promptIncludes] },
    structuredOutput: { breakages },
    costUsd: 0.1,
  };
}

export const evaluator: FakeRun = {
  expect: { agent: "okloom:evaluator" },
  structuredOutput: {
    criteria: Array.from({ length: 6 }, (_, i) => ({
      index: i + 1,
      result: "pass",
      reason: "満たしている",
      evidence: ["okloom-first-e2e-evidence/first-e2e/results/junit.xml"],
    })),
    concerns: [],
    summary: "本物の CLI を起動して、件数を確かめている",
  },
  result: "判定しました",
  costUsd: 0.25,
};
