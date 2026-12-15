import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
  exportFileName,
  exportText,
  importText,
  MAX_IMPORT_BYTES,
  MAX_TITLE_LENGTH,
  NoteStore,
  validate,
} from "./notes.ts";

describe("validate", () => {
  test("空白だけのタイトル・長すぎるタイトルを断る", () => {
    assert.equal(validate("  ", ""), "タイトルを入力してください");
    assert.equal(validate("a".repeat(MAX_TITLE_LENGTH + 1), ""), "タイトルは 100 文字までです");
    assert.equal(validate("買い物", ""), null);
  });
});

describe("NoteStore", () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "notes-test-"));
    file = join(dir, "data", "notes.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("作成・更新・削除をファイルに書き、読み直しても同じ", () => {
    const store = new NoteStore(file);
    const created = store.save({ id: null, title: " 買い物 ", body: "牛乳" });
    assert.deepEqual(created, { ok: true, value: { id: 1, title: "買い物", body: "牛乳" } });
    store.save({ id: null, title: "予定", body: "" });
    store.save({ id: 1, title: "買い物", body: "卵" });
    assert.equal(store.remove(2), true);
    assert.equal(store.remove(2), false);

    const reread = new NoteStore(file);
    assert.deepEqual(reread.list(), [{ id: 1, title: "買い物", body: "卵" }]);
    assert.equal(readFileSync(file, "utf8").endsWith("}\n"), true);
  });

  test("入力が誤っていれば保存しない。ないメモは更新しない", () => {
    const store = new NoteStore(file);
    assert.deepEqual(store.save({ id: null, title: "", body: "" }), {
      ok: false,
      error: "タイトルを入力してください",
    });
    assert.deepEqual(store.save({ id: 9, title: "x", body: "" }), {
      ok: false,
      error: "メモが見つかりません",
    });
    assert.deepEqual(store.list(), []);
  });

  test("保存ファイルの形が違えば、起動のときに知らせる", () => {
    const store = new NoteStore(file);
    store.save({ id: null, title: "x", body: "" });
    writeFileSync(file, '{"notes": 1}');
    assert.throws(() => new NoteStore(file), /メモの保存ファイルの形ではありません/);
  });
});

describe("書き出しと読み込み", () => {
  test("ファイル名はどの OS でも使えない文字を _ にし、末尾の点と空白を除く", () => {
    assert.equal(exportFileName('a/b\\c:d*e?f"g<h>i|j'), "a_b_c_d_e_f_g_h_i_j.txt");
    assert.equal(exportFileName("メモ. "), "メモ.txt");
    assert.equal(exportFileName("  "), "memo.txt");
  });

  test("本文を UTF-8 で書き出す", () => {
    assert.deepEqual(
      exportText({ id: 1, title: "t", body: "日本語\n" }),
      Buffer.from("日本語\n", "utf8"),
    );
  });

  test("ファイル名をタイトル、中身を本文にする。UTF-8 の BOM は本文に入れない", () => {
    const content = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("本文\n")]);
    assert.deepEqual(importText(join("dir", "旅行.txt"), content), {
      ok: true,
      value: { id: null, title: "旅行", body: "本文\n" },
    });
  });

  test("UTF-8 でないもの・大きすぎるものは断る", () => {
    assert.deepEqual(importText("a.txt", Buffer.from([0xff, 0xfe, 0x82])), {
      ok: false,
      error: "UTF-8 のテキストファイルではありません",
    });
    assert.deepEqual(importText("a.txt", Buffer.alloc(MAX_IMPORT_BYTES + 1, 0x61)), {
      ok: false,
      error: "ファイルが大きすぎます（1 MiB まで）",
    });
  });
});
