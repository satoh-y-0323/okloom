/**
 * 作業役の後の段を包むサンドボックスの E2E（run-sandbox-stages*.e2e.test.ts。#372）の共通の準備。
 *
 * どの段のコマンドも、サンドボックスの中（srt が渡す環境変数 SANDBOX_RUNTIME=1）にいるときだけ、worktree の外（Okloom の
 * リポジトリ）への書き込みと、許していない接続先（example.com。srt のプロキシが断るので外のネットワークに出ない）への接続を
 * 試し、結果を一時ディレクトリの記録に足す。
 * Linux で srt に要る道具がない手元の機械では飛ばす（CI は道具を入れて必ず動かす）
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { LABEL_PERF } from "../forge.ts";
import type { RunRecord } from "../records.ts";
import type { FakeRun } from "./fake-claude.ts";
import {
  CHECK,
  configOf,
  type Fixture,
  fixture,
  issueOf,
  runSync,
  workDir,
  worker,
} from "./merge-e2e-fixture.ts";

/** srt が効く OS か */
export const sandboxed = process.platform === "linux" || process.platform === "darwin";
/**
 * 効かない OS（Windows のネイティブ）でテストを飛ばす、node:test の skip。どの場面でも包まずに同じ守りで進むので、
 * 効かないときの動き（理由が残る・外で動かしたことに数えない・srt の版を見ない・ログインを更新しない・自動マージまで
 * 進む）は、代表の run-sandbox.e2e.test.ts と run-sandbox-stages.e2e.test.ts だけで確かめる（#457）。
 * Linux で srt が動かないときに飛ばすかは、ここではなく skipUnlessActive が決める
 */
export const skipWhereUnsupported: string | false = sandboxed
  ? false
  : "この OS ではサンドボックスが効かない（効かないときの動きは run-sandbox と run-sandbox-stages の E2E で確かめる）";
/** サンドボックスの外の書き込み先。Okloom のリポジトリの直下 */
export const outsideFile = join(
  fileURLToPath(new URL("../../../..", import.meta.url)),
  `.okloom-sandbox-stages-e2e-${process.pid}`,
);
after(() => rmSync(outsideFile, { force: true }));

export type Probe = {
  readonly stage: string;
  readonly inside: boolean;
  readonly head: string;
  readonly cwd: string;
  /** 外への書き込みと許していない接続が通ったか。サンドボックスの外では試さない（null） */
  readonly wrote: boolean | null;
  readonly connected: boolean | null;
  /** 道具の置き場所の環境変数（段の道具だけ）。実行ごとの場所なら toolPlace で見分ける */
  readonly caches: readonly (string | null)[];
  /** コマンドに渡ってはいけない認証情報（SECRET_ENV）のうち、見えた環境変数の名前 */
  readonly secrets: readonly string[];
};

/** コマンドに渡ってはいけない認証情報：調査キットの情報源のもの（設定の credentials に書く）・クラウド・GitHub */
export const SECRET_ENV = {
  LOG_TOKEN: "log-token-value",
  AWS_SECRET_ACCESS_KEY: "aws-secret-value",
  GH_TOKEN: "gh-token-value",
};

const tools = join(workDir, "tools");
mkdirSync(tools, { recursive: true });
export const probeFile = join(tools, "probe.mjs");
writeFileSync(
  probeFile,
  `import { spawnSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
export function probe(stage, caches = [], connect = true) {
  const inside = process.env.SANDBOX_RUNTIME === "1";
  let wrote = null;
  let connected = null;
  if (inside) {
    try { writeFileSync(${JSON.stringify(outsideFile)}, "x"); wrote = true; } catch { wrote = false; }
    if (connect) connected = spawnSync("curl", ["-sS", "-f", "-o", "/dev/null", "--max-time", "60", "https://example.com/"]).status === 0;
  }
  const head = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
  appendFileSync(process.env.PROBE_LOG, JSON.stringify({ stage, inside, head, cwd: process.cwd(), wrote, connected, caches, secrets: ${JSON.stringify(Object.keys(SECRET_ENV))}.filter((name) => process.env[name] !== undefined) }) + "\\n");
  return { inside, wrote, connected };
}
`,
);
/** 記録を足してから、引数の偽の道具に渡す */
const toolCommand = (stage: string, fake: string): string => {
  const path = join(tools, `${stage}.mjs`);
  const fakePath = fileURLToPath(new URL(`./${fake}`, import.meta.url));
  writeFileSync(
    path,
    `import { spawnSync } from "node:child_process";
import { probe } from "./probe.mjs";
probe(${JSON.stringify(stage)}, ["UV_CACHE_DIR", "UV_TOOL_DIR", "npm_config_cache"].map((name) => process.env[name] ?? null));
process.exit(spawnSync(process.execPath, [${JSON.stringify(fakePath)}, ...process.argv.slice(2)], { stdio: "inherit" }).status ?? 1);
`,
  );
  return JSON.stringify([process.execPath, path]);
};
const toolEnv = {
  OKLOOM_COMPLEXITY_COMMAND: toolCommand("complexity", "fake-lizard.ts"),
  OKLOOM_MUTATION_COMMAND: toolCommand("mutation", "fake-mutation.ts"),
};

const probeImport = `const { probe } = await import(process.env.PROBE_MODULE);\n`;
/** プロジェクト（app/）の外でリポジトリの中にも書く。新旧のどちらかの worktree だけ書けなければ、測る前に落ちる */
const PERF = `import { readFileSync, rmSync, writeFileSync } from "node:fs";
writeFileSync("../.perf-cache", "x");
rmSync("../.perf-cache");
${probeImport}probe("perf");
const value = readFileSync("src/value.txt", "utf8").trim() === "ok" ? 1 : 100;
writeFileSync(process.env.OKLOOM_PERF_RESULT, JSON.stringify({ steps: value }));
`;

/** 道具を起動ごとに空から始める置き場所（sandbox-cache.ts の `<worktree>-cache/tool-<n>/`）か */
export const toolPlace = (path: string | null): path is string =>
  path !== null && /-cache[\\/]tool-\d+[\\/]/.test(path);

/** 記録（PROBE_LOG のファイル）を読む */
export const readProbes = (log: string): Probe[] =>
  existsSync(log)
    ? readFileSync(log, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Probe)
    : [];

/** check と perf に記録を足し、サンドボックスを enforce にしたプロジェクト */
export function project(name: string, sandbox: Record<string, unknown> = {}, check = CHECK) {
  const config = {
    ...configOf("example:app"),
    protectedPaths: ["check.mjs", "e2e.mjs", "perf.mjs"],
    maxFailures: 1,
    modes: { sandbox: "enforce", testQuality: "enforce" },
    sandbox,
    perf: {
      commands: ["node perf.mjs"],
      runs: 5,
      metrics: { steps: "lower" },
      target: { metric: "steps", minImprovementPercent: 10 },
    },
  };
  const f = fixture(name, {
    "app/.okloom/config.json": `${JSON.stringify(config, null, 2)}\n`,
    "app/check.mjs": `${check}\n${probeImport}probe("check");\n`,
    "app/perf.mjs": PERF,
  });
  const log = join(f.dir, "probe.jsonl");
  const run = (issue: number, runs: FakeRun[]) => {
    const target = issueOf(issue);
    f.gh([{ ...target, labels: [...(target.labels ?? []), LABEL_PERF] }]);
    return runSync(f, "app", runs, [], {
      ...toolEnv,
      PROBE_LOG: log,
      PROBE_MODULE: pathToFileURL(probeFile).href,
    });
  };
  return { f, run, probes: () => readProbes(log) };
}

/** コードも足す作業役（複雑さとミューテーションの道具が動く） */
export const codeWorker = (f: Fixture, push: boolean): FakeRun => {
  const base = worker("ok", push ? [f.pushSide()] : []);
  return {
    ...base,
    writeFiles: {
      ...base.writeFiles,
      "src/classify.js":
        "export function classify(n) {\n  if (n === 0) return 0;\n  return 1;\n}\n",
    },
  };
};

/** 効かない手元の機械では飛ばす。CI では飛ばさない */
export function skipUnlessActive(t: TestContext, run: RunRecord, detail: string): boolean {
  if (run.sandbox?.status === "unavailable" && process.env.CI === undefined) {
    t.skip(`この機械ではサンドボックスが効きません: ${run.sandbox.reason}`);
    return true;
  }
  assert.equal(run.sandbox?.status, "active", `${run.sandbox?.reason}\n${detail}`);
  return false;
}
