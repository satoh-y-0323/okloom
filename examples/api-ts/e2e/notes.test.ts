import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createRecorder } from "./har.ts";
import { type RunningServer, startServer } from "./server.ts";

// 本物のサーバーを起動してリクエストを送る。リクエストと応答は e2e-results/notes.har に残す（証拠）
const API_KEY = "e2e-key";
const recorder = createRecorder();
const dataDir = mkdtempSync(join(tmpdir(), "api-ts-e2e-"));
const dataFile = join(dataDir, "notes.json");
let server: RunningServer;

before(async () => {
  server = await startServer({ API_KEY, DATA_FILE: dataFile });
});

after(async () => {
  await server.stop();
  recorder.write("e2e-results/notes.har");
  rmSync(dataDir, { recursive: true, force: true });
});

function send(
  method: string,
  path: string,
  options: { body?: unknown; key?: string | null; headers?: Record<string, string> } = {},
): Promise<Response> {
  const headers: Record<string, string> = { ...options.headers };
  const key = options.key === undefined ? API_KEY : options.key;
  if (key !== null) headers.authorization = `Bearer ${key}`;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  return recorder.fetch(server.base + path, {
    method,
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
}

/** 保存先のファイル（DB）の中身 */
function stored(): { notes: unknown[] } {
  return JSON.parse(readFileSync(dataFile, "utf8"));
}

function assertError(body: unknown, code: string): void {
  assert.deepEqual(Object.keys(body as object), ["error"]);
  const error = (body as { error: { code: unknown; message: unknown } }).error;
  assert.equal(error.code, code);
  assert.equal(typeof error.message, "string");
}

test("起動して /health が 200 と status ok を返す", async () => {
  const res = await send("GET", "/health", { key: null });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /^application\/json/);
  assert.deepEqual(await res.json(), { status: "ok" });
});

test("メモを作って取得・一覧・削除でき、保存先の中身も変わる", async () => {
  const created = await send("POST", "/notes", { body: { title: "E2E のメモ", body: "本文" } });
  assert.equal(created.status, 201);
  const note = (await created.json()) as { id: number; title: string; body: string };
  assert.deepEqual(Object.keys(note).sort(), ["body", "id", "title"]);
  assert.equal(note.title, "E2E のメモ");
  assert.equal(created.headers.get("location"), `/notes/${note.id}`);
  assert.deepEqual(stored().notes, [note]);

  const got = await send("GET", `/notes/${note.id}`, { key: null });
  assert.equal(got.status, 200);
  assert.deepEqual(await got.json(), note);

  const list = await send("GET", "/notes", { key: null });
  assert.deepEqual(await list.json(), { notes: [note] });

  const removed = await send("DELETE", `/notes/${note.id}`);
  assert.equal(removed.status, 204);
  assert.deepEqual(stored().notes, []);
  assert.equal((await send("GET", `/notes/${note.id}`, { key: null })).status, 404);
});

test("書き換えは API キーが要り、ないと 401 で保存先は変わらない", async () => {
  const before = readFileSync(dataFile, "utf8");
  for (const key of [null, "wrong"]) {
    const res = await send("POST", "/notes", { body: { title: "x" }, key });
    assert.equal(res.status, 401);
    assert.equal(res.headers.get("www-authenticate"), "Bearer");
    assertError(await res.json(), "unauthorized");
  }
  assert.equal((await send("DELETE", "/notes/1", { key: null })).status, 401);
  assert.equal(readFileSync(dataFile, "utf8"), before);
});

test("間違った入力とないものは、決まった形のエラーを返す", async () => {
  for (const body of [{}, { title: "" }, { title: 1 }, { title: "a", extra: 1 }]) {
    const res = await send("POST", "/notes", { body });
    assert.equal(res.status, 400, JSON.stringify(body));
    assertError(await res.json(), "invalid_request");
  }
  const notJson = await recorder.fetch(`${server.base}/notes`, {
    method: "POST",
    headers: { authorization: `Bearer ${API_KEY}`, "content-type": "application/json" },
    body: "{",
  });
  assert.equal(notJson.status, 400);
  assertError(await notJson.json(), "invalid_request");
  for (const path of ["/notes/999", "/notes/abc", "/nothing"]) {
    const res = await send("GET", path, { key: null });
    assert.ok(res.status === 404 || res.status === 400, path);
    assertError(await res.json(), res.status === 404 ? "not_found" : "invalid_request");
  }
});

test("同じ Idempotency-Key で送り直しても 1 件だけ作り、内容が違えば 409", async () => {
  const count = stored().notes.length;
  const headers = { "idempotency-key": "e2e-once" };
  const first = await send("POST", "/notes", { body: { title: "一度だけ" }, headers });
  assert.equal(first.status, 201);
  const again = await send("POST", "/notes", { body: { title: "一度だけ" }, headers });
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), await first.json());
  assert.equal(stored().notes.length, count + 1);

  const other = await send("POST", "/notes", { body: { title: "違う" }, headers });
  assert.equal(other.status, 409);
  assertError(await other.json(), "idempotency_conflict");
  assert.equal(stored().notes.length, count + 1);
});

test("再起動しても保存したメモが残る", async () => {
  const created = await send("POST", "/notes", { body: { title: "残るメモ" } });
  const note = await created.json();
  await server.stop();
  server = await startServer({ API_KEY, DATA_FILE: dataFile });
  const got = await send("GET", `/notes/${(note as { id: number }).id}`, { key: null });
  assert.equal(got.status, 200);
  assert.deepEqual(await got.json(), note);
});
