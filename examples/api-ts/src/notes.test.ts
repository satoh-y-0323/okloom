import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createNoteStore, MAX_TITLE_LENGTH } from "./notes.ts";

test("作ったメモが一覧と取得に出る。タイトルの前後の空白は除く", () => {
  const store = createNoteStore();
  const result = store.create({ title: "  買い物  ", body: "牛乳" });
  assert.deepEqual(result, { kind: "created", note: { id: 1, title: "買い物", body: "牛乳" } });
  assert.deepEqual(store.list(), [{ id: 1, title: "買い物", body: "牛乳" }]);
  assert.deepEqual(store.get(1), { id: 1, title: "買い物", body: "牛乳" });
  assert.equal(store.get(2), undefined);
});

test("空や長すぎるタイトルは作らない", () => {
  const store = createNoteStore();
  assert.equal(store.create({ title: "   " }).kind, "invalid");
  assert.equal(store.create({ title: "あ".repeat(MAX_TITLE_LENGTH + 1) }).kind, "invalid");
  assert.deepEqual(store.list(), []);
});

test("同じ冪等キーの 2 回目は最初のメモを返し、違う内容なら衝突にする", () => {
  const store = createNoteStore();
  const first = store.create({ title: "a" }, "key-1");
  assert.equal(first.kind, "created");
  assert.deepEqual(store.create({ title: "a" }, "key-1"), {
    kind: "replayed",
    note: { id: 1, title: "a", body: "" },
  });
  assert.equal(store.create({ title: "b" }, "key-1").kind, "conflict");
  assert.equal(store.list().length, 1);
});

test("削除すると一覧から消え、2 回目は false", () => {
  const store = createNoteStore();
  store.create({ title: "a" });
  assert.equal(store.remove(1), true);
  assert.equal(store.remove(1), false);
  assert.deepEqual(store.list(), []);
});

test("ファイルに保存し、読み直しても残る", () => {
  const dir = mkdtempSync(join(tmpdir(), "notes-"));
  try {
    const file = join(dir, "data", "notes.json");
    createNoteStore(file).create({ title: "残る" }, "k");
    const saved = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual(saved.notes, [{ id: 1, title: "残る", body: "" }]);
    const reopened = createNoteStore(file);
    assert.deepEqual(reopened.list(), [{ id: 1, title: "残る", body: "" }]);
    assert.equal(reopened.create({ title: "残る" }, "k").kind, "replayed");
    assert.equal(reopened.create({ title: "次" }).kind, "created");
    assert.deepEqual(reopened.get(2), { id: 2, title: "次", body: "" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
