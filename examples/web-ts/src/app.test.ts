import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { createApp } from "./app.ts";
import { createTaskStore } from "./tasks.ts";

let server: Server;
let base: string;

before(async () => {
  server = createServer(createApp(createTaskStore()));
  await new Promise<void>((resolve) => server.listen(0, resolve));
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.close();
});

function postForm(path: string, fields: Record<string, string> = {}): Promise<Response> {
  return fetch(base + path, {
    method: "POST",
    body: new URLSearchParams(fields),
    redirect: "manual",
  });
}

test("タスクを追加すると / に戻り、HTML と API に出る", async () => {
  const res = await postForm("/tasks", { title: "<b>エスケープ</b>" });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), "/");

  const html = await (await fetch(`${base}/`)).text();
  assert.match(html, /&lt;b&gt;エスケープ&lt;\/b&gt;/);
  assert.doesNotMatch(html, /<b>エスケープ/);

  const tasks = await (await fetch(`${base}/api/tasks`)).json();
  assert.deepEqual(tasks, [{ id: 1, title: "<b>エスケープ</b>", done: false }]);
});

test("空のタイトルは 400 とエラーメッセージを返す", async () => {
  const res = await postForm("/tasks", { title: " " });
  assert.equal(res.status, 400);
  assert.match(await res.text(), /role="alert">タイトルを入力してください/);
});

test("存在しないタスクの操作と未知のパスは 404", async () => {
  assert.equal((await postForm("/tasks/999/toggle")).status, 404);
  assert.equal((await postForm("/tasks/999/delete")).status, 404);
  assert.equal((await fetch(`${base}/nowhere`)).status, 404);
});

test("完了したタスクがあるときだけ一括削除のボタンが出て、押すと完了だけが消える", async () => {
  const own = createServer(createApp(createTaskStore()));
  await new Promise<void>((resolve) => own.listen(0, resolve));
  const ownBase = `http://localhost:${(own.address() as AddressInfo).port}`;
  const post = (path: string, fields: Record<string, string> = {}) =>
    fetch(ownBase + path, {
      method: "POST",
      body: new URLSearchParams(fields),
      redirect: "manual",
    });
  const button = /完了したタスクを削除<\/button>/;
  const page = async () => (await fetch(`${ownBase}/`)).text();
  try {
    assert.doesNotMatch(await page(), button);

    await post("/tasks", { title: "A" });
    await post("/tasks", { title: "B" });
    await post("/tasks", { title: "C" });
    assert.doesNotMatch(await page(), button);

    await post("/tasks/1/toggle");
    await post("/tasks/3/toggle");
    const html = await page();
    assert.match(html, button);
    assert.match(html, /action="\/tasks\/clear-completed"/);

    const res = await post("/tasks/clear-completed");
    assert.equal(res.status, 303);
    assert.equal(res.headers.get("location"), "/");

    const tasks = await (await fetch(`${ownBase}/api/tasks`)).json();
    assert.deepEqual(tasks, [{ id: 2, title: "B", done: false }]);
    assert.doesNotMatch(await page(), button);
  } finally {
    own.close();
  }
});

test("大きすぎる本文は 413", async () => {
  const res = await postForm("/tasks", { title: "a".repeat(20_000) });
  assert.equal(res.status, 413);
});
