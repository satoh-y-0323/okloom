import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "./app.ts";
import { createNoteStore } from "./notes.ts";

const KEY = "test-key";
const auth = { authorization: `Bearer ${KEY}` };

function app() {
  return createApp({ store: createNoteStore(), apiKey: KEY });
}

test("GET /health は 200 と status ok", async () => {
  const res = await app().inject({ method: "GET", url: "/health" });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { status: "ok" });
});

test("POST /notes で作ると 201 と Location、一覧と取得に出る", async () => {
  const a = app();
  const res = await a.inject({
    method: "POST",
    url: "/notes",
    headers: auth,
    payload: { title: "メモ", body: "本文" },
  });
  assert.equal(res.statusCode, 201);
  assert.equal(res.headers.location, "/notes/1");
  assert.deepEqual(res.json(), { id: 1, title: "メモ", body: "本文" });
  assert.deepEqual((await a.inject({ method: "GET", url: "/notes" })).json(), {
    notes: [{ id: 1, title: "メモ", body: "本文" }],
  });
  assert.deepEqual((await a.inject({ method: "GET", url: "/notes/1" })).json(), {
    id: 1,
    title: "メモ",
    body: "本文",
  });
});

test("API キーがない・違うと 401 で、何も作らない", async () => {
  const a = app();
  for (const headers of [{}, { authorization: "Bearer wrong" }, { authorization: KEY }]) {
    const res = await a.inject({ method: "POST", url: "/notes", headers, payload: { title: "x" } });
    assert.equal(res.statusCode, 401);
    assert.equal(res.headers["www-authenticate"], "Bearer");
    assert.equal(res.json().error.code, "unauthorized");
  }
  const noKey = createApp({ store: createNoteStore() });
  const res = await noKey.inject({
    method: "POST",
    url: "/notes",
    headers: auth,
    payload: { title: "x" },
  });
  assert.equal(res.statusCode, 401);
  assert.deepEqual((await a.inject({ method: "GET", url: "/notes" })).json(), { notes: [] });
});

test("形の違う入力は 400 で、エラーは決まった形", async () => {
  const a = app();
  for (const payload of [{}, { title: 1 }, { title: "a", extra: true }, { title: "  " }]) {
    const res = await a.inject({ method: "POST", url: "/notes", headers: auth, payload });
    assert.equal(res.statusCode, 400, JSON.stringify(payload));
    const body = res.json();
    assert.equal(body.error.code, "invalid_request");
    assert.equal(typeof body.error.message, "string");
  }
});

test("ないメモ・ない道は 404 で、エラーは決まった形", async () => {
  const a = app();
  for (const [method, url] of [
    ["GET", "/notes/9"],
    ["DELETE", "/notes/9"],
    ["GET", "/nothing"],
  ] as const) {
    const res = await a.inject({ method, url, headers: auth });
    assert.equal(res.statusCode, 404, `${method} ${url}`);
    assert.equal(res.json().error.code, "not_found");
  }
});

test("同じ Idempotency-Key は同じメモを 200 で返し、違う内容なら 409", async () => {
  const a = app();
  const headers = { ...auth, "idempotency-key": "k1" };
  const first = await a.inject({ method: "POST", url: "/notes", headers, payload: { title: "a" } });
  assert.equal(first.statusCode, 201);
  const again = await a.inject({ method: "POST", url: "/notes", headers, payload: { title: "a" } });
  assert.equal(again.statusCode, 200);
  assert.deepEqual(again.json(), first.json());
  const other = await a.inject({ method: "POST", url: "/notes", headers, payload: { title: "b" } });
  assert.equal(other.statusCode, 409);
  assert.equal(other.json().error.code, "idempotency_conflict");
  assert.equal((await a.inject({ method: "GET", url: "/notes" })).json().notes.length, 1);
});

test("DELETE /notes/:id は 204 で消す", async () => {
  const a = app();
  await a.inject({ method: "POST", url: "/notes", headers: auth, payload: { title: "a" } });
  const res = await a.inject({ method: "DELETE", url: "/notes/1", headers: auth });
  assert.equal(res.statusCode, 204);
  assert.equal(res.body, "");
  assert.equal((await a.inject({ method: "GET", url: "/notes/1" })).statusCode, 404);
});
