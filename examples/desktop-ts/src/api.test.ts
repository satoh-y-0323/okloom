import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CHANNELS } from "./api.ts";

test("preload が使うチャンネルの名前が api.ts と同じ", () => {
  // sandbox の preload は api.ts を読み込めず、名前を書き写しているので、食い違いをここで見つける
  const preload = readFileSync(new URL("./preload.cts", import.meta.url), "utf8");
  for (const channel of Object.values(CHANNELS)) {
    assert.ok(preload.includes(`"${channel}"`), `preload.cts に ${channel} がありません`);
  }
});
