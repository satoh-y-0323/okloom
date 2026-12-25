import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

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
