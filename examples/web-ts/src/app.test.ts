import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { createApp } from "./app.ts";
import { createTaskStore, type Task } from "./tasks.ts";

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

async function listTasks(): Promise<Task[]> {
  return (await (await fetch(`${base}/api/tasks`)).json()) as Task[];
}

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

  const tasks = await listTasks();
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

test("大きすぎる本文は 413", async () => {
  const res = await postForm("/tasks", { title: "a".repeat(20_000) });
  assert.equal(res.status, 413);
});

test("題名を変えると / に戻り、完了の状態はそのまま新しい題名が出る", async () => {
  const created = await postForm("/tasks", { title: "名前をかえる前" });
  assert.equal(created.status, 303);
  const tasks = await listTasks();
  const task = tasks.find((t) => t.title === "名前をかえる前");
  assert.ok(task);
  assert.equal((await postForm(`/tasks/${task.id}/toggle`)).status, 303);

  const res = await postForm(`/tasks/${task.id}/rename`, { title: " 名前を変えた後 " });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), "/");

  const html = await (await fetch(`${base}/`)).text();
  assert.match(html, /名前を変えた後/);
  const after = await listTasks();
  assert.deepEqual(
    after.find((t) => t.id === task.id),
    { id: task.id, title: "名前を変えた後", done: true },
  );
});

test("規則に合わない題名への変更は 400 とエラーを返し、題名は変わらない", async () => {
  await postForm("/tasks", { title: "変えない題名" });
  const tasks = await listTasks();
  const task = tasks.find((t) => t.title === "変えない題名");
  assert.ok(task);

  const res = await postForm(`/tasks/${task.id}/rename`, { title: "  " });
  assert.equal(res.status, 400);
  assert.match(await res.text(), /role="alert">タイトルを入力してください/);

  const tooLong = await postForm(`/tasks/${task.id}/rename`, { title: "a".repeat(101) });
  assert.equal(tooLong.status, 400);
  assert.match(await tooLong.text(), /role="alert">タイトルは 100 文字以内にしてください/);

  const after = await listTasks();
  assert.equal(after.find((t) => t.id === task.id)?.title, "変えない題名");
});

test("存在しないタスクの題名の変更は 404", async () => {
  assert.equal((await postForm("/tasks/999/rename", { title: "B" })).status, 404);
});
