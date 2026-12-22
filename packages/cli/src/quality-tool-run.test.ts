import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { runQualityTool } from "./quality-tool-run.ts";
import type { CommandWrapper } from "./sandbox.ts";

const dir = mkdtempSync(join(tmpdir(), "okloom-quality-tool-"));
after(() => rmSync(dir, { recursive: true, force: true }));

// 置き場所の環境変数の値を seen.json に書き、そこへファイルを置いてから、引数の振る舞いで終わる道具
const tool = join(dir, "tool.mjs");
writeFileSync(
  tool,
  `import { writeFileSync } from "node:fs";
import { join } from "node:path";
const cache = process.env.OKLOOM_TEST_CACHE ?? null;
writeFileSync(${JSON.stringify(join(dir, "seen.json"))}, JSON.stringify({ cache }));
if (cache !== null) writeFileSync(join(cache, "package.bin"), "x");
const mode = process.argv[2];
if (mode === "hang") { setInterval(() => {}, 1000); await new Promise(() => {}); }
console.log("ran " + mode);
process.exit(Number(mode));
`,
);
const node = JSON.stringify(process.execPath);
const seen = (): string | null => JSON.parse(readFileSync(join(dir, "seen.json"), "utf8")).cache;

/** srt の代わりに、渡された 1 行を決まったコマンドに置き換える口。呼ばれた 1 行と finish の数を残す */
function fakeWrapper(inside: boolean, launched: string) {
  const calls = { commands: [] as string[], finished: 0 };
  const wrapper: CommandWrapper = {
    inside,
    wrap: async (command) => {
      calls.commands.push(command);
      return { command: launched, finish: () => calls.finished++ };
    },
  };
  return { wrapper, calls };
}
const options = {
  cwd: dir,
  env: process.env,
  timeoutMs: 60_000,
  logPath: join(dir, "tool.log"),
  cacheEnv: ["OKLOOM_TEST_CACHE"],
};

test("包むと、道具の置き場所を起動ごとの一時ディレクトリに移し、成功・失敗・時間切れのどれでも消す（#372）", async () => {
  for (const [mode, kind, timeoutMs] of [
    ["0", "ok", 60_000],
    ["3", "failed", 60_000],
    ["hang", "timeout", 10_000],
  ] as const) {
    rmSync(join(dir, "seen.json"), { force: true });
    const { wrapper, calls } = fakeWrapper(true, `${node} ${JSON.stringify(tool)} ${mode}`);
    const run = await runQualityTool(["the-tool", "a b"], {
      ...options,
      timeoutMs,
      sandbox: wrapper,
    });
    assert.equal(run.kind, kind, JSON.stringify(run));
    assert.deepEqual(calls.commands, ["the-tool 'a b'"]);
    assert.equal(calls.finished, 1);
    const cache = seen();
    if (!cache?.includes("okloom-tool-cache-")) assert.fail(`${mode}: ${cache}`);
    assert.equal(existsSync(join(cache, "..")), false, `${mode}: ${cache} が残っています`);
  }
});

test("外で動かす段（sandbox.outside）は、記録だけして、置き場所を移さずにそのまま起動する（#372）", async () => {
  const { wrapper, calls } = fakeWrapper(false, "never-launched");
  const run = await runQualityTool([process.execPath, tool, "0"], { ...options, sandbox: wrapper });
  assert.equal(run.kind, "ok", JSON.stringify(run));
  assert.equal(calls.commands.length, 1);
  assert.equal(seen(), null);
});

test("包んだシェルが、道具が見つからない終了コード 127 を返したら、失敗ではなく unavailable にする（#372）", async () => {
  const { wrapper } = fakeWrapper(true, `${node} -e "process.exit(127)"`);
  const run = await runQualityTool(["the-tool"], { ...options, sandbox: wrapper });
  assert.equal(run.kind, "unavailable", JSON.stringify(run));
});
