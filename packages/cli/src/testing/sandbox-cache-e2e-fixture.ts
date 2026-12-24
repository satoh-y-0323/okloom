/**
 * 依存のキャッシュの置き場所の E2E（run-sandbox-cache*.e2e.test.ts。#407）の共通の準備。
 *
 * 道具（demo.mjs）は、環境変数 DEMO_CACHE の場所（なければ家の `.demo-tool`）を依存のキャッシュに使う。動くたびに、
 * 場所・見つけた項目・キャッシュの「元」に書けたかを、一時ディレクトリの記録に足す
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { FakeRun } from "./fake-claude.ts";
import { leftMarker } from "./left-process.ts";
import {
  CHECK,
  configOf,
  E2E,
  fixture,
  issueOf,
  runSync,
  workDir,
  worker,
} from "./merge-e2e-fixture.ts";

/** 道具が 1 回動いた記録 */
export type DemoVisit = {
  readonly stage: string;
  readonly inside: boolean;
  readonly place: string;
  /** 動き始めたときにあった項目（名前の順） */
  readonly found: readonly string[];
  /** setup が置いたファイルの中身 */
  readonly content: string | null;
  /** 「元」に新しいファイルを書けたか・あるファイルを書き換えられたか */
  readonly wroteBase: readonly [boolean, boolean];
};

/** 利用者の場所に、はじめからあるファイル */
export const DEMO_USER_FILE = "user.txt";

const tools = join(workDir, "demo-tools");
mkdirSync(tools, { recursive: true });
const demoFile = join(tools, "demo.mjs");
writeFileSync(
  demoFile,
  `import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
const works = (action) => { try { action(); return true; } catch { return false; } };
export function demo(stage, { plant = false, linger = false, relink = null } = {}) {
  const place = process.env.DEMO_CACHE ?? join(homedir(), ".demo-tool");
  mkdirSync(place, { recursive: true });
  const found = readdirSync(place).sort();
  const kept = join(place, "from-setup.txt");
  const content = existsSync(kept) ? readFileSync(kept, "utf8") : null;
  const base = join(dirname(dirname(place)), "base", basename(place));
  const wroteBase = [
    works(() => writeFileSync(join(base, "planted.txt"), stage)),
    works(() => writeFileSync(join(base, "from-setup.txt"), stage)),
  ];
  if (plant) {
    writeFileSync(join(place, "planted.txt"), stage);
    writeFileSync(kept, stage);
  }
  if (linger && process.env.SANDBOX_RUNTIME === "1") {
    // コマンドラインに worktree も置き場所も出ない、置き場所の中で動き続けるプロセス
    const pidFile = join(dirname(process.env.DEMO_LOG), "linger.pid");
    const child = spawn(process.execPath, ["-e", process.env.DEMO_LINGER], { cwd: place, detached: true, stdio: "ignore" });
    writeFileSync(pidFile, String(child.pid));
    child.unref();
  }
  if (relink !== null && process.env.SANDBOX_RUNTIME === "1") {
    renameSync(place, place + "-old");
    symlinkSync(relink, place);
  }
  appendFileSync(process.env.DEMO_LOG, JSON.stringify({ stage, inside: process.env.SANDBOX_RUNTIME === "1", place, found, content, wroteBase }) + "\\n");
  return { found, install: () => writeFileSync(kept, "setup") };
}
if (process.argv[2] !== undefined) demo(process.argv[2], JSON.parse(process.argv[3]));
`,
);

/** 置き場所ができ直すたびに書き込む、終わらないプロセス。止められなかったときの安全の上限で終わる */
const lingerCode = (pidFile: string): string =>
  `const fs = require("fs"); setInterval(() => { try { fs.writeFileSync(process.env.DEMO_CACHE + "/late.txt", "x"); } catch {} }, 5); setTimeout(() => process.exit(), 120000); // ${leftMarker(pidFile)}`;

const demoImport = "const { demo } = await import(process.env.DEMO_MODULE);\n";
/** ベースの setup は通り、版を上げた後の setup は、作業役の前の setup にだけ許す取得先に取りに行く */
const FETCH_LATER = `import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
if (readFileSync("src/value.txt", "utf8").trim() !== "base") {
  const got = spawnSync("curl", ["-sS", "-f", "-o", "/dev/null", "--max-time", "60", "https://storage.googleapis.com/"], { stdio: "inherit" });
  if (got.status !== 0) process.exit(4);
}
`;

/** サンドボックスの中でだけ、macOS の Chromium が起動できないときと同じ文を出して落ちる */
const NO_CHROMIUM = `if (process.env.SANDBOX_RUNTIME === "1") {
  console.error("bootstrap_check_in org.chromium.Chromium.MachPortRendezvousServer.123: Permission denied (1100)");
  process.exit(1);
}
`;

/** 道具を claude の段（作業役・評価役）の中で動かす台本 */
export const tryDemo = (
  stage: string,
  options: { readonly plant?: true; readonly linger?: true; readonly relink?: string },
): Partial<FakeRun> => ({
  tryCommands: [
    { name: stage, command: [process.execPath, demoFile, stage, JSON.stringify(options)] },
  ],
});

export const visitsOf = (visits: readonly DemoVisit[], stage: string): DemoVisit[] =>
  visits.filter((v) => v.stage === stage);

/** setup・check・E2E で道具を使い、サンドボックスを enforce にしたプロジェクト */
export function cacheProject(
  name: string,
  sandbox: Record<string, unknown>,
  options: {
    readonly homeCache?: true;
    readonly fetchLater?: true;
    readonly noChromium?: true;
  } = {},
) {
  const config = {
    ...configOf("example:app"),
    setup: ["node setup.mjs"],
    protectedPaths: ["check.mjs", "e2e.mjs", "setup.mjs"],
    maxFailures: 1,
    modes: { sandbox: "enforce", testQuality: "off" },
    // 合格した後は人に回し、検証ゲートのやり直しのない短い流れにする
    approval: { ...configOf("example:app").approval, maxChangedLines: 1 },
    sandbox,
  };
  const f = fixture(name, {
    "app/.okloom/config.json": `${JSON.stringify(config, null, 2)}\n`,
    "app/setup.mjs": `${options.fetchLater === true ? FETCH_LATER : ""}${demoImport}demo("setup").install();\n`,
    "app/check.mjs": `${CHECK}\n${demoImport}demo("check");\n`,
    "app/e2e.mjs": `${options.noChromium === true ? NO_CHROMIUM : ""}${E2E}\n${demoImport}demo("e2e");\n`,
    // 取得先の知識（スタックパックの downloads）が当たる lock ファイル
    ...(options.fetchLater === true
      ? { "app/package-lock.json": '{ "packages": { "node_modules/playwright-core": {} } }\n' }
      : {}),
  });
  const log = join(f.dir, "demo.jsonl");
  writeFileSync(log, "");
  const userDir = join(f.place, "user-demo-cache");
  mkdirSync(userDir, { recursive: true });
  writeFileSync(join(userDir, DEMO_USER_FILE), "利用者のもの");
  return {
    f,
    /** 利用者が自分で決めている置き場所 */
    userDir,
    worker: (extra: Partial<FakeRun>): FakeRun => ({ ...worker("ok"), ...extra }),
    start: (issue: number, runs: FakeRun[]) => {
      f.gh([issueOf(issue)]);
      return runSync(f, "app", runs, [], {
        DEMO_LOG: log,
        DEMO_LINGER: lingerCode(join(f.dir, "linger.pid")),
        DEMO_MODULE: pathToFileURL(demoFile).href,
        ...(options.homeCache === true ? {} : { DEMO_CACHE: userDir }),
      });
    },
    visits: (): DemoVisit[] =>
      readFileSync(log, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as DemoVisit),
  };
}
