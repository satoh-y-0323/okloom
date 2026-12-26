import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { hasLeftOpen } from "./left-open.ts";
import { openSandbox } from "./sandbox.ts";
import { fakeManager } from "./testing/fake-srt-manager.ts";

test("srt の片付けが例外で終わったら、処理が残っているとする（#461）", async () => {
  const { srt } = fakeManager({
    reset: async () => {
      throw new Error("片付けられない");
    },
  });
  const session = await openSandbox({
    ...srt,
    mode: "enforce",
    settings: { allow: [], deny: [], allowWrite: [], cacheEnv: [], outside: [] },
    worktreeDir: tmpdir(),
    projectAbs: tmpdir(),
    gitCommonDir: tmpdir(),
    packs: [],
    env: {},
  });
  assert.equal(session.status, "active", session.record().reason ?? "");
  assert.equal(hasLeftOpen(), false);
  assert.match((await session.close()) ?? "", /片付けに失敗しました/);
  assert.equal(hasLeftOpen(), true);
});

test("待つのをやめた処理が待ち受けを持っていても、決めた終了コードで、出力を書き終えてから終わる（#461）", () => {
  const module = new URL("./left-open.ts", import.meta.url).href;
  const script = `
    import { createServer } from "node:net";
    import { exitIfLeftOpen, markLeftOpen } from ${JSON.stringify(module)};
    await new Promise((done) => createServer().listen(0, "127.0.0.1", done));
    markLeftOpen();
    process.stdout.write("x".repeat(300_000) + "end");
    process.exitCode = 3;
    exitIfLeftOpen();
  `;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
  });
  assert.equal(run.status, 3, run.stderr);
  assert.ok(run.stdout.endsWith("end"));
});
