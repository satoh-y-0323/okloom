import assert from "node:assert/strict";
import { test } from "node:test";
import { formatHttpSummary, summarizeHar } from "./http-evidence.ts";

const entry = (method: string, status: number) => ({
  request: { method, url: "http://localhost/notes", headers: [] },
  response: { status, headers: [], content: { size: 0, mimeType: "" } },
});

test("HAR の応答の記録を、リクエストの数と状態コードの内訳にする", () => {
  const har = {
    log: {
      version: "1.2",
      entries: [entry("GET", 200), entry("POST", 201), entry("GET", 404), entry("GET", 200)],
    },
  };
  const summary = summarizeHar(JSON.stringify(har));
  assert.deepEqual(summary, { requests: 4, statuses: { "200": 2, "201": 1, "404": 1 } });
  assert.deepEqual(Object.keys(summary?.statuses ?? {}), ["200", "201", "404"]);
  assert.equal(
    formatHttpSummary(summary ?? { requests: 0, statuses: {} }),
    "リクエスト 4 件（200×2・201×1・404×1）",
  );
  // BOM 付きでも読む。記録が 0 件の HAR も応答の記録
  assert.deepEqual(summarizeHar(`\uFEFF${JSON.stringify({ log: { entries: [] } })}`), {
    requests: 0,
    statuses: {},
  });
  assert.equal(formatHttpSummary({ requests: 0, statuses: {} }), "リクエスト 0 件");
});

test("HAR の形でないものは応答の記録にしない", () => {
  for (const text of [
    "{",
    "[]",
    JSON.stringify({ log: {} }),
    JSON.stringify({
      log: { entries: [{ request: { method: "GET" }, response: { status: 200 } }] },
    }),
    JSON.stringify({ log: { entries: [{ request: { method: "GET", url: "/" }, response: {} }] } }),
    JSON.stringify({
      log: { entries: [{ request: { method: "GET", url: "/" }, response: { status: "200" } }] },
    }),
  ]) {
    assert.equal(summarizeHar(text), null, text);
  }
});
