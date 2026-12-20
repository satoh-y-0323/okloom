/**
 * `scripts/test-env.ts` が、受け継いだランナーの内部の環境変数を消すことを確かめる（Issue #337）。Okloom 自身を
 * `okloom run` で処理したとき、作業役が動かすテストはこれらを受け継ぎ、テストが起動した CLI と hook が作業役の中だと
 * 見なして振る舞いを変えた。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

// --import には URL で渡す（Windows の絶対パスは読めない）
const testEnv = new URL("./test-env.ts", import.meta.url).href;

test("test-env：作業役・評価役・ゲートから受け継いだランナーの環境変数を消し、ほかの OKLOOM_ の変数は残す", () => {
  const inherited = {
    OKLOOM_RUN_ID: "20261220T073238Z-2d9968",
    OKLOOM_BASE_COMMIT: "bf88c88",
    OKLOOM_PROJECT_DIR: ".",
    OKLOOM_EVAL_ID: "eval-1",
    OKLOOM_EVALUATOR_RUN_ID: "20261220T073238Z-2d9968",
    OKLOOM_SECURITY_ID: "GHSA-xxxx-xxxx-xxxx",
    OKLOOM_BASELINE_REPORT: "logs/check-1-baseline.json",
    CLAUDE_PROJECT_DIR: "/somewhere/else",
  };
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      testEnv,
      "-e",
      // 確かめる変数だけを出す（失敗の文にほかの環境変数を載せない）
      "const names = JSON.parse(process.argv[1]); process.stdout.write(JSON.stringify(Object.fromEntries(names.map((n) => [n, process.env[n]]))))",
      JSON.stringify([...Object.keys(inherited), "OKLOOM_GATE_SAMPLES"]),
    ],
    {
      encoding: "utf8",
      env: { ...process.env, ...inherited, OKLOOM_GATE_SAMPLES: "web-ts" },
      timeout: 60_000,
    },
  );
  assert.equal(result.status, 0, result.stderr);
  const seen = JSON.parse(result.stdout) as Record<string, string>;
  for (const name of Object.keys(inherited)) {
    assert.equal(seen[name], undefined, `${name} が残っている: ${result.stdout}`);
  }
  // 利用者が決めて渡す OKLOOM_ の変数（サンプルの E2E を回すかなど）は残す
  assert.equal(seen.OKLOOM_GATE_SAMPLES, "web-ts", result.stdout);
});
