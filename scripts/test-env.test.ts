/**
 * `scripts/test-env.ts` が、受け継いだランナーの内部の環境変数を消すことを確かめる（Issue #337）。Okloom 自身を
 * `okloom run` で処理したとき、作業役が動かすテストはこれらを受け継ぎ、テストが起動した CLI と hook が作業役の中だと
 * 見なして振る舞いを変えた。テストが作る git のリポジトリで、裏の自動の整理（auto gc・auto maintenance）を止めることも
 * 確かめる（Issue #369）。
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// --import には URL で渡す（Windows の絶対パスは読めない）
const testEnv = new URL("./test-env.ts", import.meta.url).href;

test("test-env：作業役・評価役・ゲートから受け継いだランナーの環境変数を消し、ほかの OKLOOM_ の変数は残す", () => {
  const inherited = {
    OKLOOM_RUN_ID: "20261220T073238Z-2d9968",
    OKLOOM_BASE_COMMIT: "bf88c88",
    OKLOOM_PROJECT_DIR: ".",
    OKLOOM_EVAL_ID: "eval-1",
    OKLOOM_HOOK_RECORDS: "hooks",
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

/** git の設定を、手元のリポジトリの中で git に読ませる（環境変数で渡した分も含めて、git が実際に見る値） */
function gitConfigIn(env: NodeJS.ProcessEnv, keys: readonly string[]): Record<string, string> {
  const repo = mkdtempSync(join(tmpdir(), "okloom-test-env-git-"));
  try {
    execFileSync("git", ["init", "--quiet", repo], { env, timeout: 60_000 });
    return Object.fromEntries(
      keys.map((key) => [
        key,
        execFileSync("git", ["config", "--get", key], {
          cwd: repo,
          env,
          encoding: "utf8",
          timeout: 60_000,
        }).trim(),
      ]),
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

test("test-env：テストが作る git のリポジトリで、裏の自動の整理（gc.auto・maintenance.auto）が止まっている（Issue #369）", () => {
  // このテストのファイルも test-env を読み込んで動いている。テストが起動する git は、この環境を受け継ぐ
  assert.deepEqual(gitConfigIn(process.env, ["gc.auto", "maintenance.auto"]), {
    "gc.auto": "0",
    "maintenance.auto": "false",
  });
});

test("test-env：元から渡された git の設定（GIT_CONFIG_COUNT）を残して後ろに足し、2 回読み込んでも同じ設定を足さない", () => {
  const inherited: NodeJS.ProcessEnv = { ...process.env };
  for (const name of Object.keys(inherited)) {
    if (name.startsWith("GIT_CONFIG_")) delete inherited[name];
  }
  // 作業役の封じた環境（security-fix.ts の sealedEnv）が足す push 先の設定の形
  inherited.GIT_CONFIG_COUNT = "1";
  inherited.GIT_CONFIG_KEY_0 = "remote.origin.pushurl";
  inherited.GIT_CONFIG_VALUE_0 = "okloom-no-push://";
  const printEnv =
    "process.stdout.write(JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([n]) => n.startsWith('GIT_CONFIG_')))))";
  const once = spawnSync(process.execPath, ["--import", testEnv, "-e", printEnv], {
    encoding: "utf8",
    env: inherited,
    timeout: 60_000,
  });
  assert.equal(once.status, 0, once.stderr);
  const seen = JSON.parse(once.stdout) as Record<string, string>;
  assert.deepEqual(seen, {
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_0: "remote.origin.pushurl",
    GIT_CONFIG_VALUE_0: "okloom-no-push://",
    GIT_CONFIG_KEY_1: "gc.auto",
    GIT_CONFIG_VALUE_1: "0",
    GIT_CONFIG_KEY_2: "maintenance.auto",
    GIT_CONFIG_VALUE_2: "false",
  });
  assert.deepEqual(gitConfigIn({ ...inherited, ...seen }, ["remote.origin.pushurl", "gc.auto"]), {
    "remote.origin.pushurl": "okloom-no-push://",
    "gc.auto": "0",
  });

  // テストが test-env を付けて起動した子のプロセス（受け継いだ環境でもう一度読み込む）
  const twice = spawnSync(process.execPath, ["--import", testEnv, "-e", printEnv], {
    encoding: "utf8",
    env: { ...inherited, ...seen },
    timeout: 60_000,
  });
  assert.equal(twice.status, 0, twice.stderr);
  assert.deepEqual(JSON.parse(twice.stdout), seen);
});
