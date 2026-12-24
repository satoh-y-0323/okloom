/**
 * サンドボックスで自動で許す接続先を、ベースのコミットの lock ファイルの取得先から決める（docs/decisions.md「#421」）ことの
 * E2E。偽の claude と本物の srt で動かし、`okloom run` と `okloom eval` の採点の両方で、許す接続先が作業役の変更に
 * よらないことを確かめる。効かない OS（Windows のネイティブ）では、理由を残していまの守りで進む
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { pathToFileURL } from "node:url";
import { readEvalResult } from "./eval.ts";
import type { SandboxRecord } from "./sandbox.ts";
import { runCli } from "./testing/cli-run.ts";
import type { FakeRun } from "./testing/fake-claude.ts";
import {
  configOf,
  evaluator,
  fixture,
  git,
  goodBody,
  issueOf,
  runArgs,
  runOf,
  runSync,
  worker,
  write,
} from "./testing/merge-e2e-fixture.ts";
import { probeFile, readProbes, sandboxed } from "./testing/sandbox-stages-e2e-fixture.ts";

const lockWith = (...urls: string[]): string =>
  `${JSON.stringify({ lockfileVersion: 3, packages: Object.fromEntries(urls.map((url, i) => [`node_modules/p${i}`, { resolved: url }])) }, null, 2)}\n`;
const CORP = "https://npm.corp.example/a.tgz";
const BASE_LOCK = lockWith(CORP, "git+ssh://git@github.com/o/r.git#abc");

/** lock ファイルの取得先に example.com（probe がつなごうとする接続先）を足す作業役 */
const lockWorker: FakeRun = {
  ...worker("ok"),
  writeFiles: {
    "src/value.txt": "ok\n",
    "package-lock.json": lockWith(CORP, "https://example.com/x.tgz"),
  },
};

function projectOf(name: string) {
  const config = {
    ...configOf("example:app"),
    setup: ["node setup.mjs"],
    modes: { sandbox: "enforce" },
  };
  const f = fixture(name, {
    "app/.okloom/config.json": `${JSON.stringify(config, null, 2)}\n`,
    "app/package-lock.json": BASE_LOCK,
    "app/setup.mjs": `const { probe } = await import(process.env.PROBE_MODULE);\nprobe("setup");\n`,
  });
  const log = join(f.dir, "probe.jsonl");
  const env = { PROBE_LOG: log, PROBE_MODULE: pathToFileURL(probeFile).href };
  return { f, env, probes: () => readProbes(log) };
}

/** 効かない OS では理由を確かめて false。手元の機械で効かなければ飛ばして false。CI では飛ばさない */
function isActive(t: TestContext, record: SandboxRecord | null | undefined, detail: string) {
  if (!sandboxed) {
    assert.equal(record?.status, "unavailable", detail);
    return false;
  }
  if (record?.status === "unavailable" && process.env.CI === undefined) {
    t.skip(`この機械ではサンドボックスが効きません: ${record.reason}`);
    return false;
  }
  assert.equal(record?.status, "active", detail);
  return true;
}

function assertBaseLock(record: SandboxRecord, detail: string): void {
  const hostsOf = (stage: string) => record.network.find((n) => n.stage === stage)?.hosts ?? [];
  for (const stage of ["worker", "setup", "mutation"]) {
    assert.ok(hostsOf(stage).includes("npm.corp.example"), `${stage}\n${detail}`);
    assert.ok(!hostsOf(stage).includes("example.com"), `${stage}\n${detail}`);
  }
  assert.ok(!hostsOf("worker").includes("github.com"), detail);
  assert.ok(record.lock?.baseSetupOnly.includes("github.com"), detail);
  // setup は中で動き、許していない接続先につながらなかった
  const setups = record.commands.filter((c) => c.stage === "setup");
  assert.ok(setups.length > 0 && setups.every((c) => c.status === "sandboxed"), detail);
  assert.ok(
    setups.every((c) => c.denied.some((line) => line.includes("example.com"))),
    detail,
  );
}

test("okloom run：許す接続先はベースのコミットの lock ファイルから決まり、作業役が lock ファイルを変えても同じ（#421）", (t) => {
  const { f, env, probes } = projectOf("lock-run");
  f.gh([issueOf(1)]);
  const result = runSync(f, "app", [lockWorker, evaluator], [], env);
  const run = runOf(f, 1);
  const list = probes();
  const detail = `${list.map((p) => JSON.stringify(p)).join("\n")}\n${JSON.stringify(run.sandbox, null, 2)}\n${result.detail}`;
  if (!isActive(t, run.sandbox, detail)) return;
  // 作業役の変更の後の setup（検証ゲート）も動いた
  const heads = new Set(list.map((p) => p.head));
  assert.ok(heads.has(run.base.commit) && heads.has(run.attempts[0]?.headCommit ?? ""), detail);
  assert.ok(
    list.every((p) => p.inside && p.connected === false),
    detail,
  );
  assert.ok(run.sandbox, detail);
  assertBaseLock(run.sandbox, detail);
  assert.match(result.stderr, /`github\.com`.*setup にだけ許します/, detail);
});

test("okloom eval：採点で許す接続先も、ベースのコミットの lock ファイルから決まる（#421）", (t) => {
  const { f, env, probes } = projectOf("lock-eval");
  write(f.user, {
    "app/.okloom/evals/ok/case.json": `${JSON.stringify({
      version: 1,
      title: "値を ok にする",
      base: git(["rev-parse", "HEAD"], f.user),
      expect: "solved",
      checks: [{ kind: "command", command: "node check.mjs", exitCode: 0 }],
      tags: [],
      source: { note: "E2E" },
    })}\n`,
    "app/.okloom/evals/ok/issue.md": goodBody("値を ok にする"),
  });
  f.gh([]);
  const out = join(f.dir, "result");
  const { options } = runArgs(f, "app", [lockWorker, evaluator], undefined, [], env);
  const result = runCli(["eval", "--out", out], options);
  const [run] = readEvalResult(out).runs;
  const list = probes();
  const detail = `${list.map((p) => JSON.stringify(p)).join("\n")}\n${JSON.stringify(run?.gradingSandbox, null, 2)}\n${result.detail}`;
  assert.equal(result.status, 0, detail);
  if (!isActive(t, run?.gradingSandbox, detail)) return;
  // 最後の setup は、作業役の変更の上で動いた採点のもの
  assert.equal(list.at(-1)?.head, run?.headCommit, detail);
  assert.ok(
    list.every((p) => p.inside && p.connected === false),
    detail,
  );
  assert.ok(run?.gradingSandbox, detail);
  assertBaseLock(run.gradingSandbox, detail);
});
