/**
 * 人が別名で置いたトークンと鍵の E2E（run-read-token・run-test-key）の確かめの部品と、偽の値。`okloom run` の E2E の
 * 共通の準備（run-e2e-fixture.ts）と分けておく（docs/decisions.md「#460」）。
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CliRun } from "./cli-run.ts";
import type { FakeGhState } from "./fake-gh.ts";

/** 読み取り専用のトークンとして置く偽の値（#418） */
export const NPM_READ_TOKEN = "fake-read-0123456789abcdef";
/** テスト用として置く偽の LLM の鍵（#460） */
export const LLM_TEST_KEYS = {
  OPENAI_API_KEY: "fake-test-openai-0123456789",
  ANTHROPIC_API_KEY: "fake-test-anthropic-0123456789",
};

/** 環境変数が決めた値（undefined なら、ない）かを確かめるコマンド（偽の claude の台本の tryCommands に渡す） */
export const expectEnv = (
  name: string,
  expected: Readonly<Record<string, string | undefined>>,
) => ({
  name,
  command: [
    process.execPath,
    "-e",
    `const wrong = ${JSON.stringify(Object.entries(expected).map(([k, v]) => [k, v ?? null]))}.filter(([k, v]) => (process.env[k] ?? null) !== v); if (wrong.length > 0) { console.error(wrong.map(([k]) => k).join(",")); process.exit(1); }`,
  ],
});

/** 秘密の値が、実行記録のファイル・偽の gh の状態（Issue と PR）・端末の出力のどこにも残っていないことを確かめる */
export function assertNotLeaked(
  values: readonly string[],
  { dir, state, result }: { dir: string; state: FakeGhState; result: CliRun },
): void {
  const files = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
  for (const value of values) {
    const found = files.filter((path) => readFileSync(path).includes(value));
    assert.deepEqual(found, [], result.detail);
    assert.ok(!JSON.stringify(state).includes(value), result.detail);
    // 失敗の文に、残った値を含む出力そのものは出さない
    const printed = `${result.stdout}${result.stderr}`.includes(value);
    assert.ok(!printed, "伏せるはずの値が、端末の出力に残っています");
  }
}
