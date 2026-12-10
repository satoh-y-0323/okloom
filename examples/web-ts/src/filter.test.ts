import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createApp } from "./app.ts";
import { createTaskStore } from "./tasks.ts";

// テストごとに新しいサーバーを立て、「買い物」(未完了)「掃除」(完了)「洗濯」(未完了) の 3 件を入れる
async function withServer(run: (base: string) => Promise<void>): Promise<void> {
  const store = createTaskStore();
  store.add("買い物");
  store.add("掃除");
  store.add("洗濯");
  store.toggle(2);
  const server = createServer(createApp(store));
  await new Promise<void>((resolve) => server.listen(0, resolve));
  try {
    await run(`http://localhost:${(server.address() as AddressInfo).port}`);
  } finally {
    server.close();
  }
}

function titles(html: string): string[] {
  return [...html.matchAll(/<span class="title">([^<]*)<\/span>/g)].map((m) => m[1] ?? "");
}

function currentLink(html: string): string | undefined {
  return /<a href="[^"]*" aria-current="page">([^<]*)<\/a>/.exec(html)?.[1];
}

function postForm(base: string, path: string, fields: Record<string, string> = {}) {
  return fetch(base + path, {
    method: "POST",
    body: new URLSearchParams(fields),
    redirect: "manual",
  });
}

test("filter ごとに一覧が切り替わり、選んだリンクに aria-current が付く", async () => {
  await withServer(async (base) => {
    const cases = [
      ["all", ["買い物", "掃除", "洗濯"], "すべて (3)"],
      ["active", ["買い物", "洗濯"], "未完了 (2)"],
      ["done", ["掃除"], "完了 (1)"],
    ] as const;
    for (const [filter, expected, current] of cases) {
      const html = await (await fetch(`${base}/?filter=${filter}`)).text();
      assert.deepEqual(titles(html), expected, filter);
      assert.equal(currentLink(html), current, filter);
      assert.equal(html.match(/<a [^>]*aria-current="page"/g)?.length, 1);
    }
  });
});

test("リンクは 3 つで、それぞれ件数を添える", async () => {
  await withServer(async (base) => {
    const html = await (await fetch(`${base}/`)).text();
    assert.match(html, /<a href="\/\?filter=all"[^>]*>すべて \(3\)<\/a>/);
    assert.match(html, /<a href="\/\?filter=active"[^>]*>未完了 \(2\)<\/a>/);
    assert.match(html, /<a href="\/\?filter=done"[^>]*>完了 \(1\)<\/a>/);
  });
});

test("filter がないとき・知らない値のときは「すべて」と同じ表示", async () => {
  await withServer(async (base) => {
    const all = await (await fetch(`${base}/?filter=all`)).text();
    for (const query of ["", "?filter=", "?filter=unknown", "?filter=ACTIVE"]) {
      const html = await (await fetch(`${base}/${query}`)).text();
      assert.equal(html, all, query);
    }
    assert.equal(currentLink(all), "すべて (3)");
  });
});

test("絞り込み中の追加・完了の切り替え・削除は、同じ絞り込みに戻る", async () => {
  await withServer(async (base) => {
    const page = await (await fetch(`${base}/?filter=active`)).text();
    assert.match(page, /<form class="add" method="post" action="\/tasks\?filter=active">/);
    assert.match(page, /action="\/tasks\/1\/toggle\?filter=active"/);
    assert.match(page, /action="\/tasks\/1\/delete\?filter=active"/);

    const added = await postForm(base, "/tasks?filter=active", { title: "料理" });
    assert.equal(added.status, 303);
    assert.equal(added.headers.get("location"), "/?filter=active");

    const toggled = await postForm(base, "/tasks/1/toggle?filter=done");
    assert.equal(toggled.status, 303);
    assert.equal(toggled.headers.get("location"), "/?filter=done");

    const deleted = await postForm(base, "/tasks/3/delete?filter=active");
    assert.equal(deleted.status, 303);
    assert.equal(deleted.headers.get("location"), "/?filter=active");

    const html = await (await fetch(`${base}/?filter=active`)).text();
    assert.deepEqual(titles(html), ["料理"]);
    assert.equal(currentLink(html), "未完了 (1)");
  });
});

test("絞り込みなしの操作は / に戻る", async () => {
  await withServer(async (base) => {
    for (const path of [
      "/tasks/1/toggle",
      "/tasks/1/toggle?filter=all",
      "/tasks/1/toggle?filter=x",
    ]) {
      const res = await postForm(base, path);
      assert.equal(res.headers.get("location"), "/", path);
    }
  });
});

test("絞り込み中に追加でエラーになっても、絞り込みの表示のまま", async () => {
  await withServer(async (base) => {
    const res = await postForm(base, "/tasks?filter=done", { title: " " });
    assert.equal(res.status, 400);
    const html = await res.text();
    assert.match(html, /role="alert">タイトルを入力してください/);
    assert.deepEqual(titles(html), ["掃除"]);
    assert.equal(currentLink(html), "完了 (1)");
  });
});

test("絞り込みに該当がないときは、その旨を出す", async () => {
  await withServer(async (base) => {
    await postForm(base, "/tasks/2/toggle");
    const html = await (await fetch(`${base}/?filter=done`)).text();
    assert.deepEqual(titles(html), []);
    assert.match(html, /該当するタスクはありません/);
    assert.equal(currentLink(html), "完了 (0)");
  });
});

test("/api/tasks は絞り込みに関係なく全件を返す", async () => {
  await withServer(async (base) => {
    const expected = [
      { id: 1, title: "買い物", done: false },
      { id: 2, title: "掃除", done: true },
      { id: 3, title: "洗濯", done: false },
    ];
    for (const query of ["", "?filter=active", "?filter=done"]) {
      const tasks = await (await fetch(`${base}/api/tasks${query}`)).json();
      assert.deepEqual(tasks, expected, query);
    }
  });
});
