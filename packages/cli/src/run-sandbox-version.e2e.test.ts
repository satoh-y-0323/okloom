/**
 * 入っている sandbox-runtime（srt）の版が、Okloom の確かめた版と違うときの `okloom run` の E2E（docs/decisions.md「#382」）。
 *
 * ビルドした CLI の写しの隣に偽の srt のパッケージを置いて起動し、版の読み取り・警告・run.json・承認判定・PR の本文までを通す。
 * 偽の srt はコマンドを包まずに返すので、道具（bubblewrap など）がない Linux でも動く。守りそのものは確かめない
 * （本物の srt での確かめは run-sandbox*.e2e.test.ts）。Windows のネイティブでは srt を使おうとしないので、版が違っても
 * いままでどおり自動マージまで進むことを確かめる
 */
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { LABEL_NEEDS_REVIEW } from "./forge.ts";
import { SRT_PACKAGE, SRT_VERSION } from "./sandbox.ts";
import { cliEntry, runCli } from "./testing/cli-run.ts";
import {
  configOf,
  evaluator,
  fixture,
  issueOf,
  runArgs,
  runOf,
  workDir,
  worker,
} from "./testing/merge-e2e-fixture.ts";

const sandboxed = process.platform === "linux" || process.platform === "darwin";
const INSTALL = `npm install ${SRT_PACKAGE}@${SRT_VERSION}`;

/**
 * 偽の srt。broken なら、使い始めるところで例外になる。macOS の settle が待つ印（起こした書き込みの違反）は、すぐに届ける
 */
const fakeSrt = (broken: boolean): string => `
let listener = () => {};
let violations = [];
export const SandboxManager = {
  initialize: async () => {},
  isSupportedPlatform: () => true,
  checkDependencies: () => ({ warnings: [], errors: [] }),
  wrapWithSandbox: async (command, _shell, _config, _signal, options) => {
    if (${broken}) throw new Error("偽の srt は形が違う");
    if (options?.commandText === "okloom-sandbox-mark") {
      violations = [...violations, { line: "deny file-write-create /mark", encodedCommand: options.commandId }];
      listener(violations);
    }
    return command;
  },
  registerCommandNetworkLists: () => {},
  unregisterCommandNetworkLists: () => {},
  getSandboxViolationStore: () => ({
    getViolationsForCommand: (id) => violations.filter((v) => v.encodedCommand === id),
    subscribe: (next) => { listener = next; return () => {}; },
  }),
  getConfig: () => undefined,
  updateConfig: () => {},
  cleanupAfterCommand: () => {},
  reset: async () => {},
};
`;

/** CLI の写しと偽の srt を置き、1 件の Issue を動かす */
function start(name: string, version: string, broken: boolean) {
  assert.ok(
    existsSync(cliEntry),
    `${cliEntry} がありません。先に npm run build を実行してください`,
  );
  const cli = join(workDir, `${name}-cli`);
  const source = dirname(dirname(cliEntry));
  for (const part of ["dist", "packs", "package.json"]) {
    cpSync(join(source, part), join(cli, part), { recursive: true });
  }
  const srt = join(cli, "node_modules", ...SRT_PACKAGE.split("/"));
  mkdirSync(srt, { recursive: true });
  writeFileSync(
    join(srt, "package.json"),
    JSON.stringify({ name: SRT_PACKAGE, version, type: "module", main: "index.js" }),
  );
  writeFileSync(join(srt, "index.js"), fakeSrt(broken));
  const config = { ...configOf("example:app"), modes: { sandbox: "enforce" } };
  const f = fixture(name, { "app/.okloom/config.json": `${JSON.stringify(config, null, 2)}\n` });
  f.gh([issueOf(1)]);
  const { args, options } = runArgs(f, "app", [worker("ok"), evaluator]);
  const result = runCli(args, { ...options, entry: join(cli, "dist", "okloom.js") });
  const run = runOf(f, 1);
  const detail = `${JSON.stringify(run.sandbox, null, 2)}\n${result.detail}`;
  assert.equal(result.status, 0, detail);
  return { run, result, detail, pr: f.state().pullRequests?.[0] };
}

test("確かめた版と違う srt では、入れ直すコマンドを知らせ、合格しても人に回す（#382）", () => {
  const { run, result, detail, pr } = start("different", "0.0.99", false);
  if (!sandboxed) {
    assert.equal(run.sandbox?.status, "unavailable", detail);
    assert.equal(run.sandbox?.srt, undefined, detail);
    assert.ok(!result.stderr.includes("0.0.99"), detail);
    assert.equal(run.merge?.status, "merged", detail);
    return;
  }
  assert.equal(run.sandbox?.status, "active", detail);
  assert.deepEqual(run.sandbox?.srt, { version: "0.0.99", required: SRT_VERSION }, detail);
  assert.ok(result.stderr.includes("0.0.99") && result.stderr.includes(INSTALL), detail);
  assert.deepEqual(
    run.approval?.hits.map((hit) => hit.rule),
    ["sandbox_unverified"],
    detail,
  );
  assert.equal(run.merge ?? null, null, detail);
  assert.deepEqual(pr?.labels, [LABEL_NEEDS_REVIEW], detail);
  assert.ok(pr?.body.includes(INSTALL), detail);
});

test("違う版の srt が例外になったら、いまの守りで進み、合格しても人に回す（#382）", (t) => {
  if (!sandboxed) return t.skip("この OS では srt を使おうとしません");
  const { run, result, detail, pr } = start("broken", "0.0.99", true);
  assert.equal(run.sandbox?.status, "unavailable", detail);
  assert.match(run.sandbox?.reason ?? "", /偽の srt は形が違う/, detail);
  assert.ok(result.stderr.includes(INSTALL), detail);
  assert.deepEqual(
    run.approval?.hits.map((hit) => hit.rule),
    ["sandbox_unverified"],
    detail,
  );
  assert.deepEqual(pr?.labels, [LABEL_NEEDS_REVIEW], detail);
});

test("確かめた版の srt なら、版を残すだけで、自動マージまで進む（#382）", (t) => {
  if (!sandboxed) return t.skip("この OS では srt を使おうとしません");
  const { run, result, detail } = start("same", SRT_VERSION, false);
  assert.equal(run.sandbox?.status, "active", detail);
  assert.deepEqual(run.sandbox?.srt, { version: SRT_VERSION, required: SRT_VERSION }, detail);
  assert.ok(!result.stderr.includes("サンドボックスの警告"), detail);
  assert.equal(run.merge?.status, "merged", detail);
});
