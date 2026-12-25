/**
 * macOS のサンドボックスの中では Python の ProcessPoolExecutor を作れないこと（docs/decisions.md「#426」）を、本物の srt と
 * 本物の python3 で確かめる E2E。落ちた文は作らず、Python が出したものを見分けさせる。
 * 中で落ちるのは macOS だけで、Linux では同じプロジェクトが中で通ることを確かめる。
 * srt の版（SRT_VERSION）を上げて macOS で落ちなくなれば、このテストが落ちる。そのときはスタックパックの項目を消す
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { runsDirOf } from "./records.ts";
import { TEST_QUALITY_RESULT_FILE, type TestQualityResult } from "./test-quality.ts";
import {
  CHECK,
  configOf,
  E2E,
  evaluator,
  fixture,
  issueOf,
  runOf,
  runSync,
  workDir,
} from "./testing/merge-e2e-fixture.ts";
import { missingPython3, POOL_PY } from "./testing/process-pool.ts";
import {
  codeWorker,
  skipUnlessActive,
  skipWhereUnsupported,
} from "./testing/sandbox-stages-e2e-fixture.ts";

const mac = process.platform === "darwin";
const skip = skipWhereUnsupported || missingPython3();
const CAUSE = /ProcessPoolExecutor.*sandbox\.outside/;

/** python3 で ProcessPoolExecutor を使い、落ちたら同じく落ちる */
const POOL = `{
  const { spawnSync } = await import("node:child_process");
  if (spawnSync("python3", ["pool.py"], { stdio: "inherit" }).status !== 0) process.exit(1);
}
`;

const toolDir = join(workDir, "pool-tool");
mkdirSync(toolDir, { recursive: true });
const toolFile = join(toolDir, "tool.mjs");
writeFileSync(join(toolDir, "pool.py"), POOL_PY);
// ProcessPoolExecutor を使ってから、偽のミューテーションの道具に渡す
writeFileSync(
  toolFile,
  `import { spawnSync } from "node:child_process";
const run = (command, args) => { const { status } = spawnSync(command, args, { stdio: "inherit" }); if (status !== 0) process.exit(status ?? 1); };
run("python3", [${JSON.stringify(join(toolDir, "pool.py"))}]);
run(process.execPath, [${JSON.stringify(fileURLToPath(new URL("./testing/fake-mutation.ts", import.meta.url)))}, ...process.argv.slice(2)]);
`,
);

/** stages で ProcessPoolExecutor を使うプロジェクトを okloom run にかける。効かない手元の機械なら null */
function runPool(
  t: TestContext,
  issue: number,
  stages: readonly ("check" | "e2e" | "mutation")[],
  outside: readonly string[],
) {
  const config = {
    ...configOf("example:app"),
    modes: { sandbox: "enforce", testQuality: "enforce" },
    sandbox: { outside },
    // 合格した後は人に回し、自動マージのない短い流れにする
    approval: { ...configOf("example:app").approval, maxChangedLines: 1 },
  };
  const f = fixture(`pool-${issue}`, {
    "app/.okloom/config.json": `${JSON.stringify(config, null, 2)}\n`,
    "app/pool.py": POOL_PY,
    "app/check.mjs": `${CHECK}${stages.includes("check") ? POOL : ""}`,
    "app/e2e.mjs": `${E2E}${stages.includes("e2e") ? POOL : ""}`,
  });
  f.gh([issueOf(issue)]);
  const result = runSync(
    f,
    "app",
    [codeWorker(f, false), evaluator],
    [],
    stages.includes("mutation")
      ? { OKLOOM_MUTATION_COMMAND: JSON.stringify([process.execPath, toolFile]) }
      : {},
  );
  const run = runOf(f, issue);
  if (skipUnlessActive(t, run, result.detail)) return null;
  const detail = `${JSON.stringify(run.attempts, null, 2)}\n${result.detail}`;
  const comments = (f.state().issues.find((i) => i.number === issue)?.comments ?? []).join("\n");
  const quality = join(runsDirOf(f.user), run.runId, "test-quality-1", TEST_QUALITY_RESULT_FILE);
  const mutation = existsSync(quality)
    ? (JSON.parse(readFileSync(quality, "utf8")) as TestQualityResult).mutation
    : null;
  return { run, detail, comments, mutation };
}

test("E2E が ProcessPoolExecutor で落ちたら、macOS では作業役にやり直させずに、原因と直し方を添えて人に回す。Linux では通る（#426）", {
  skip,
}, (t) => {
  const ran = runPool(t, 1, ["e2e"], []);
  if (ran === null) return;
  const { run, detail, comments } = ran;
  const gate = run.attempts[0]?.gate;
  assert.equal(run.attempts.length, 1, detail);
  if (!mac) {
    assert.equal(gate?.ok, true, detail);
    return;
  }
  assert.equal(run.status, "needs_human", detail);
  assert.equal(run.attempts[0]?.outcome, "blocked", detail);
  assert.equal(gate?.kind, "sandbox_unsupported", detail);
  assert.match(gate?.reason ?? "", CAUSE, detail);
  assert.match(comments, CAUSE, detail);
});

test("ベースの check が ProcessPoolExecutor で落ちたら、macOS では作業役を起動せずに原因を示す。Linux では通る（#426）", {
  skip,
}, (t) => {
  const ran = runPool(t, 2, ["check"], []);
  if (ran === null) return;
  const { run, detail } = ran;
  if (!mac) {
    assert.equal(run.attempts[0]?.gate?.ok, true, detail);
    return;
  }
  assert.equal(run.status, "needs_human", detail);
  assert.deepEqual(run.attempts, [], detail);
  assert.match(run.baseCheck?.reason ?? "", CAUSE, detail);
});

test("ミューテーションの道具が ProcessPoolExecutor で落ちたら、macOS では道具の設定ではなく原因を示す。Linux では測れる（#426）", {
  skip,
}, (t) => {
  const ran = runPool(t, 3, ["mutation"], []);
  if (ran === null) return;
  const { run, detail, mutation } = ran;
  assert.equal(run.attempts.length, 1, detail);
  assert.equal(mutation?.status, mac ? "failed" : "measured", detail);
  if (!mac) return;
  assert.match(mutation?.reason ?? "", CAUSE, detail);
  assert.doesNotMatch(mutation?.reason ?? "", /足りないかもしれないもの/, detail);
  assert.ok(
    run.approval?.hits.some((hit) => hit.rule === "test_quality_unverified"),
    detail,
  );
});

test("sandbox.outside に書いた段は、ProcessPoolExecutor を使っても外で通り、人に回る（#426）", {
  skip,
}, (t) => {
  const ran = runPool(t, 4, ["check", "e2e", "mutation"], ["check", "e2e", "mutation"]);
  if (ran === null) return;
  const { run, detail, mutation } = ran;
  assert.equal(run.attempts[0]?.gate?.ok, true, detail);
  assert.equal(mutation?.status, "measured", detail);
  assert.ok(
    run.approval?.hits.some((hit) => hit.rule === "sandbox_outside"),
    detail,
  );
});
