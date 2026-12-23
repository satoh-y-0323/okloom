/**
 * enforce のサンドボックスの中で作業役と評価役を起動する直前に、外でログインを更新する段（login-refresh.ts）の E2E。
 * 呼び出しの順・費用と予算・途中で認証が切れた場面と、observe・off で呼び出しが増えないことを確かめる。
 * 渡す引数と環境は login-refresh.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { totalCostUsd } from "./records.ts";
import type { FakeCall, FakeRun } from "./testing/fake-claude.ts";
import {
  configOf,
  evaluator,
  fixture,
  issueOf,
  runOf,
  runSync,
  worker,
} from "./testing/merge-e2e-fixture.ts";
import { sandboxed, skipUnlessActive } from "./testing/sandbox-stages-e2e-fixture.ts";

const refresh: FakeRun = { result: "ok", costUsd: 0.01 };
const expired: FakeRun = {
  isError: true,
  apiError: "authentication_failed",
  result: "OAuth token has expired",
};

function start(
  name: string,
  issue: number,
  sandbox: string,
  runs: FakeRun[],
  extra: Record<string, unknown> = {},
) {
  const config = { ...configOf("example:app"), modes: { sandbox }, ...extra };
  const f = fixture(name, { "app/.okloom/config.json": `${JSON.stringify(config, null, 2)}\n` });
  f.gh([issueOf(issue)]);
  const result = runSync(f, "app", runs, ["--no-merge"], {
    OKLOOM_FAKE_CLAUDE_AUTH_METHOD: "claude.ai",
  });
  const lines = <T>(suffix: string): T[] =>
    readFileSync(join(f.dir, `claude-script.json.${suffix}.jsonl`), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as T);
  const roles = lines<FakeCall>("calls").map((call) =>
    call.args.includes("--safe-mode") ? "refresh" : call.args[call.args.indexOf("--agent") + 1],
  );
  const asked = lines<{ args: string[] }>("launches").filter((l) => l.args[0] === "auth").length;
  const run = runOf(f, issue);
  return { run, result, roles, asked, detail: `${JSON.stringify(run, null, 2)}\n${result.detail}` };
}

test("enforce：作業役と評価役の起動の直前に 1 回ずつ外で更新し、費用を数えて記録する", (t) => {
  if (!sandboxed) return t.skip("この OS ではサンドボックスが効かない");
  const { run, roles, detail } = start("enforce", 1, "enforce", [
    refresh,
    worker("ok"),
    refresh,
    evaluator,
  ]);
  if (skipUnlessActive(t, run, detail)) return;
  assert.deepEqual(roles, ["refresh", "okloom:worker", "refresh", "okloom:evaluator"], detail);
  assert.equal(run.status, "pr_created", detail);
  assert.deepEqual(
    run.loginRefreshes?.map((r) => [r.before, r.attempt, r.status, r.costUsd]),
    [
      ["worker", 1, "ok", 0.01],
      ["evaluator", 1, "ok", 0.01],
    ],
    detail,
  );
  assert.ok(Math.abs(totalCostUsd(run) - 0.77) < 1e-9, detail);
});

test("enforce：実行の途中で認証が切れたら、環境の失敗として Issue を戻し、もう一度動かすよう案内する", (t) => {
  if (!sandboxed) return t.skip("この OS ではサンドボックスが効かない");
  const { run, roles, detail } = start("expired", 2, "enforce", [refresh, expired]);
  if (skipUnlessActive(t, run, detail)) return;
  assert.deepEqual(roles, ["refresh", "okloom:worker"], detail);
  assert.equal(run.status, "returned", detail);
  assert.equal(run.environmentFailure?.kind, "not_logged_in", detail);
  assert.match(run.reason ?? "", /もう一度動かせば、起動の前に外で更新します/, detail);
  assert.equal(run.quarantined, false, detail);
});

test("enforce：更新してもログインしていなければ、起動せずに Issue を戻す", (t) => {
  if (!sandboxed) return t.skip("この OS ではサンドボックスが効かない");
  const before = start("none-worker", 3, "enforce", [expired]);
  if (skipUnlessActive(t, before.run, before.detail)) return;
  assert.deepEqual(before.roles, ["refresh"], before.detail);
  assert.equal(before.run.status, "returned", before.detail);
  assert.deepEqual(before.run.attempts, [], before.detail);
  assert.equal(before.run.environmentFailure?.role, "worker", before.detail);

  const later = start("none-evaluator", 4, "enforce", [refresh, worker("ok"), expired]);
  assert.deepEqual(later.roles, ["refresh", "okloom:worker", "refresh"], later.detail);
  assert.equal(later.run.status, "returned", later.detail);
  assert.equal(later.run.environmentFailure?.role, "evaluator", later.detail);
});

test("enforce：更新の費用で上限に達したら、作業役を起動せずに人に回す", (t) => {
  if (!sandboxed) return t.skip("この OS ではサンドボックスが効かない");
  const { run, roles, detail } = start("budget", 5, "enforce", [{ ...refresh, costUsd: 1 }], {
    budget: { maxCostUsd: 0.5 },
  });
  if (skipUnlessActive(t, run, detail)) return;
  assert.deepEqual(roles, ["refresh"], detail);
  assert.equal(run.status, "needs_human", detail);
  assert.equal(run.budget?.exceeded, "cost", detail);
});

test("observe と off では更新せず、claude の呼び出しは増えない", () => {
  for (const [index, mode] of ["observe", "off"].entries()) {
    const { run, roles, asked, detail } = start(mode, 6 + index, mode, [worker("ok"), evaluator]);
    assert.equal(run.status, "pr_created", detail);
    assert.deepEqual(roles, ["okloom:worker", "okloom:evaluator"], detail);
    assert.equal(asked, 0, detail);
    assert.equal(run.loginRefreshes, undefined, detail);
  }
});
