/**
 * `okloom eval` の採点（setup・command の確かめ方・criterion を判定する評価役）を、作業役のサンドボックスで包む
 * （docs/decisions.md「#383」）ことの E2E。偽の claude と、本物の srt で動かす。
 *
 * - 採点のコマンドと評価役に、調査キット・クラウド・GitHub の認証情報を渡さない（サンドボックスが off でも）
 * - enforce では中で動き、外への書き込みと許していない接続先への接続が止まる。中で動いたことを結果の JSON と表に残す
 * - 設定の sandbox.outside の段は外で動かし、点数には入れて印を付ける
 * 効かない OS（Windows のネイティブ）では、理由を残していまの守りで動く
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { pathToFileURL } from "node:url";
import { EVAL_TABLE_FILE, readEvalResult } from "./eval.ts";
import { runCli } from "./testing/cli-run.ts";
import type { FakeRun } from "./testing/fake-claude.ts";
import {
  configOf,
  evaluator,
  fixture,
  git,
  goodBody,
  runArgs,
  worker,
  write,
} from "./testing/merge-e2e-fixture.ts";
import {
  probeFile,
  readProbes,
  SECRET_ENV,
  sandboxed,
} from "./testing/sandbox-stages-e2e-fixture.ts";

const PROBE = `const { probe } = await import(process.env.PROBE_MODULE);\n`;
const SHOW = `${PROBE}import { readFileSync } from "node:fs";
probe("show");
process.stdout.write(readFileSync("src/value.txt", "utf8"));
`;

/** 事例 1 件を解かせて採点する */
function grade(
  name: string,
  options: { mode?: string; sandbox?: Record<string, unknown>; stdout?: string } = {},
) {
  const config = {
    ...configOf("example:app"),
    setup: ["node setup.mjs"],
    modes: { sandbox: options.mode ?? "off" },
    sandbox: options.sandbox ?? {},
    investigation: {
      sources: [{ id: "log", command: ["node", "--version"], credentials: ["LOG_TOKEN"] }],
    },
  };
  const f = fixture(name, {
    "app/.okloom/config.json": `${JSON.stringify(config, null, 2)}\n`,
    "app/setup.mjs": `${PROBE}probe("setup");\n`,
    "app/show.mjs": SHOW,
    "app/judge.mjs": `${PROBE}probe("judge");\n`,
  });
  write(f.user, {
    "app/.okloom/evals/ok/case.json": `${JSON.stringify({
      version: 1,
      title: "値を ok にする",
      base: git(["rev-parse", "HEAD"], f.user),
      expect: "solved",
      checks: [
        {
          kind: "command",
          command: "node show.mjs",
          exitCode: 0,
          stdout: options.stdout ?? "ok\n",
        },
        { kind: "criterion", text: "src/value.txt の中身が ok の 1 行だけ" },
      ],
      tags: [],
      source: { note: "E2E" },
    })}\n`,
    "app/.okloom/evals/ok/issue.md": goodBody("値を ok にする"),
  });
  f.gh([]);
  const log = join(f.dir, "probe.jsonl");
  // criterion を判定する評価役の claude は、道具で動かすコマンドから見える環境を記録する
  const judge: FakeRun = {
    ...evaluator,
    tryCommands: [{ name: "judge", command: ["node", "judge.mjs"] }],
  };
  const out = join(f.dir, "result");
  const { options: cli } = runArgs(f, "app", [worker("ok"), evaluator, judge], undefined, [], {
    PROBE_LOG: log,
    PROBE_MODULE: pathToFileURL(probeFile).href,
    ...SECRET_ENV,
  });
  const result = runCli(["eval", "--out", out], cli);
  const probes = readProbes(log);
  const detail = `${probes.map((p) => JSON.stringify(p)).join("\n")}\n${result.detail}`;
  assert.equal(result.status, 0, detail);
  const read = readEvalResult(out);
  const run = read.runs[0];
  assert.ok(run, detail);
  return { result, run, probes, detail, table: readFileSync(join(out, EVAL_TABLE_FILE), "utf8") };
}

test("採点の setup・command・評価役に、調査キット・クラウド・GitHub の認証情報を渡さない（off でも）", () => {
  const { run, probes, detail } = grade("eval-env");
  assert.equal(run.matched, true, detail);
  for (const stage of ["setup", "show", "judge"]) {
    assert.ok(
      probes.some((p) => p.stage === stage),
      detail,
    );
  }
  assert.deepEqual(
    probes.filter((p) => p.secrets.length > 0),
    [],
    detail,
  );
});

/** 効かない手元の機械では飛ばす。CI では飛ばさない */
function skipUnlessGraded(t: TestContext, graded: ReturnType<typeof grade>): boolean {
  const record = graded.run.gradingSandbox;
  if (record?.status === "unavailable" && process.env.CI === undefined) {
    t.skip(`この機械ではサンドボックスが効きません: ${record.reason}`);
    return true;
  }
  assert.equal(record?.status, "active", `${record?.reason}\n${graded.detail}`);
  return false;
}
/** 採点で動いた記録（setup は試行のループでも動くので、最後のものだけ） */
const gradingProbes = (graded: ReturnType<typeof grade>) =>
  ["setup", "show", "judge"].map((stage) => {
    const probe = graded.probes.filter((p) => p.stage === stage).at(-1);
    assert.ok(probe, graded.detail);
    return probe;
  });

test("採点の setup・command・評価役を enforce の中で動かし、記録を結果と表に残す", (t) => {
  const graded = grade("eval-on", { mode: "enforce" });
  const { run, table, detail } = graded;
  assert.equal(run.matched, true, detail);
  if (!sandboxed) {
    assert.equal(run.gradingSandbox?.status, "unavailable", detail);
    assert.match(run.gradingSandbox?.reason ?? "", /Windows/);
    assert.match(table, /採点のサンドボックス: enforce：効かないので外/);
    return;
  }
  if (skipUnlessGraded(t, graded)) return;
  for (const probe of gradingProbes(graded)) {
    assert.deepEqual([probe.inside, probe.wrote, probe.connected], [true, false, false], detail);
  }
  assert.deepEqual(
    run.gradingSandbox?.commands.map((c) => [c.stage, c.status]),
    [
      ["evaluator", "sandboxed"],
      ["setup", "sandboxed"],
      ["check", "sandboxed"],
    ],
    detail,
  );
  assert.match(table, /採点のサンドボックス: enforce：中。止めた接続先 example\.com/);
});

test("サンドボックスの中で落ちた command は失敗のまま数え、止めた数を理由に添える", {
  skip: sandboxed ? false : "この OS ではサンドボックスが効かない",
}, (t) => {
  const graded = grade("eval-failed", { mode: "enforce", stdout: "ng\n" });
  if (skipUnlessGraded(t, graded)) return;
  assert.equal(graded.run.matched, false, graded.detail);
  assert.equal(graded.run.checks[0]?.status, "failed", graded.detail);
  assert.match(
    graded.run.checks[0]?.detail ?? "",
    /接続先 example\.com.* と書き込み [1-9]\d* 件を止めた/,
    graded.detail,
  );
});

test("設定の sandbox.outside の段は外で動かし、点数に入れて印を付ける", {
  skip: sandboxed ? false : "この OS ではサンドボックスが効かない",
}, (t) => {
  const graded = grade("eval-outside", {
    mode: "enforce",
    sandbox: { outside: ["setup", "check"] },
  });
  if (skipUnlessGraded(t, graded)) return;
  assert.equal(graded.run.matched, true, graded.detail);
  const [setup, show, judge] = gradingProbes(graded);
  assert.deepEqual([setup?.inside, show?.inside, judge?.inside], [false, false, true]);
  assert.match(graded.table, /採点のサンドボックス: enforce：setup・check は外/);
});
