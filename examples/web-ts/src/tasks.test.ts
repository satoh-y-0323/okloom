import assert from "node:assert/strict";
import { test } from "node:test";
import { createTaskStore, MAX_TITLE_LENGTH } from "./tasks.ts";

test("追加したタスクは未完了で一覧に並ぶ", () => {
  const store = createTaskStore();
  store.add("牛乳を買う");
  store.add("  前後の空白は除く  ");
  assert.deepEqual(store.list(), [
    { id: 1, title: "牛乳を買う", done: false },
    { id: 2, title: "前後の空白は除く", done: false },
  ]);
});

test("空のタイトルと長すぎるタイトルは追加しない", () => {
  const store = createTaskStore();
  for (const title of ["", "   ", "a".repeat(MAX_TITLE_LENGTH + 1)]) {
    assert.equal(store.add(title).ok, false);
  }
  assert.equal(store.add("a".repeat(MAX_TITLE_LENGTH)).ok, true);
  assert.equal(store.list().length, 1);
});

test("完了の切り替えと削除", () => {
  const store = createTaskStore();
  store.add("A");
  store.add("B");
  assert.equal(store.toggle(1), true);
  assert.equal(store.list()[0]?.done, true);
  assert.equal(store.toggle(1), true);
  assert.equal(store.list()[0]?.done, false);
  assert.equal(store.remove(1), true);
  assert.deepEqual(
    store.list().map((t) => t.title),
    ["B"],
  );
  assert.equal(store.toggle(1), false);
  assert.equal(store.remove(1), false);
});

test("完了したタスクだけをまとめて削除する", () => {
  const store = createTaskStore();
  store.add("A");
  store.add("B");
  store.add("C");
  assert.equal(store.removeCompleted(), 0);
  assert.equal(store.list().length, 3);
  store.toggle(1);
  store.toggle(3);
  assert.equal(store.removeCompleted(), 2);
  assert.deepEqual(store.list(), [{ id: 2, title: "B", done: false }]);
  assert.equal(store.removeCompleted(), 0);
});

test("list の結果を書き換えてもストアは変わらない", () => {
  const store = createTaskStore();
  store.add("A");
  const [task] = store.list();
  assert.ok(task);
  task.done = true;
  assert.equal(store.list()[0]?.done, false);
});
