import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ElectronApplication } from "@playwright/test";
import {
  expect,
  saveDialogDefaults,
  savedNotes,
  stubOpenDialog,
  stubSaveDialog,
  test,
} from "./app.ts";

/** アプリのメニューの項目を、利用者が選んだのと同じように動かす */
async function clickMenu(app: ElectronApplication, id: string): Promise<void> {
  await app.evaluate(({ Menu, BrowserWindow }, itemId) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById(itemId);
    if (!item) throw new Error(`メニューに ${itemId} がありません`);
    const window = BrowserWindow.getAllWindows()[0];
    item.click(undefined, window, window?.webContents);
  }, id);
}

test("メモを作って保存すると、一覧と保存先のファイルに出る。空のタイトルは保存しない", {
  tag: "@save",
}, async ({ launch, shot, workDir }) => {
  const { window } = await launch();
  await expect(window).toHaveTitle("メモ帳");
  await shot(window, "launched");

  await window.getByLabel("タイトル").fill("買い物");
  await window.getByLabel("本文").fill("牛乳\n卵");
  await window.getByRole("button", { name: "保存", exact: true }).click();

  await expect(window.getByRole("status")).toHaveText("保存しました");
  await expect(window.getByTestId("note")).toHaveText(["買い物"]);
  await shot(window, "saved");
  expect(await savedNotes(workDir)).toEqual({
    version: 1,
    notes: [{ id: 1, title: "買い物", body: "牛乳\n卵" }],
  });

  await window.getByRole("button", { name: "新しいメモ" }).click();
  await window.getByLabel("タイトル").fill("   ");
  await window.getByRole("button", { name: "保存", exact: true }).click();
  await expect(window.getByRole("alert")).toHaveText("タイトルを入力してください");
  await shot(window, "empty-title");
  await expect(window.getByTestId("note")).toHaveCount(1);
  expect(await savedNotes(workDir)).toEqual({
    version: 1,
    notes: [{ id: 1, title: "買い物", body: "牛乳\n卵" }],
  });
});

test("キーボードのショートカット（macOS は Command、ほかは Ctrl）で新しいメモと保存ができる", {
  tag: "@shortcut",
}, async ({ launch, shot, workDir }) => {
  const { window } = await launch();
  await window.getByLabel("タイトル").fill("一つ目");
  await window.keyboard.press("ControlOrMeta+s");
  await expect(window.getByRole("status")).toHaveText("保存しました");

  await window.keyboard.press("ControlOrMeta+n");
  await expect(window.getByLabel("タイトル")).toHaveValue("");
  await expect(window.getByLabel("タイトル")).toBeFocused();
  await window.keyboard.type("二つ目");
  await window.keyboard.press("ControlOrMeta+s");
  await expect(window.getByTestId("note")).toHaveText(["一つ目", "二つ目"]);
  await shot(window, "saved");

  const saved = (await savedNotes(workDir)) as { notes: { title: string }[] };
  expect(saved.notes.map((n) => n.title)).toEqual(["一つ目", "二つ目"]);
});

test("メニューの書き出しで、メモの本文を UTF-8 のテキストファイルに書く。ファイル名はどの OS でも使える", {
  tag: "@export",
}, async ({ launch, shot, workDir }) => {
  const { app, window } = await launch();
  await window.getByLabel("タイトル").fill('予定: 12/24 "会議"?');
  await window.getByLabel("本文").fill("一行目\n二行目\n");
  await window.getByRole("button", { name: "保存", exact: true }).click();
  await expect(window.getByRole("status")).toHaveText("保存しました");

  const target = join(workDir, "書き出し.txt");
  await stubSaveDialog(app, target);
  await clickMenu(app, "export");

  await expect(window.getByRole("status")).toHaveText("書き出しました: 書き出し.txt");
  await shot(window, "exported");
  expect(await saveDialogDefaults(app)).toEqual(["予定_ 12_24 _会議__.txt"]);
  expect(await readFile(target)).toEqual(Buffer.from("一行目\n二行目\n", "utf8"));
});

test("テキストファイルを読み込むと新しいメモになる。UTF-8 でないファイルは断り、メモは増えない", {
  tag: "@import",
}, async ({ launch, shot, workDir }) => {
  const { app, window } = await launch();
  const source = join(workDir, "旅行の持ち物.txt");
  await writeFile(source, "パスポート\n充電器\n");
  await stubOpenDialog(app, source);
  await window.getByRole("button", { name: "読み込み" }).click();

  await expect(window.getByRole("status")).toHaveText("読み込みました: 旅行の持ち物");
  await expect(window.getByTestId("note")).toHaveText(["旅行の持ち物"]);
  await expect(window.getByLabel("本文")).toHaveValue("パスポート\n充電器\n");
  await shot(window, "imported");

  const broken = join(workDir, "壊れた.txt");
  await writeFile(broken, Buffer.from([0x82, 0xa0, 0xff, 0xfe]));
  await stubOpenDialog(app, broken);
  await clickMenu(app, "import");
  await expect(window.getByRole("alert")).toHaveText("UTF-8 のテキストファイルではありません");
  await shot(window, "not-utf8");
  await expect(window.getByTestId("note")).toHaveCount(1);

  // ダイアログを閉じたときは何も変わらない
  await stubOpenDialog(app, null);
  await clickMenu(app, "import");
  await expect(window.getByTestId("note")).toHaveCount(1);
  expect(await savedNotes(workDir)).toEqual({
    version: 1,
    notes: [{ id: 1, title: "旅行の持ち物", body: "パスポート\n充電器\n" }],
  });
});

test("終了して起動し直しても、保存したメモが残る。削除したメモは消える", {
  tag: "@restart",
}, async ({ launch, shot }) => {
  const first = await launch();
  for (const title of ["残すメモ", "消すメモ"]) {
    await first.window.getByRole("button", { name: "新しいメモ" }).click();
    await first.window.getByLabel("タイトル").fill(title);
    await first.window.getByRole("button", { name: "保存", exact: true }).click();
    await expect(first.window.getByRole("status")).toHaveText("保存しました");
  }
  await first.window.getByTestId("note").filter({ hasText: "消すメモ" }).click();
  await first.window.getByRole("button", { name: "削除" }).click();
  await expect(first.window.getByTestId("note")).toHaveText(["残すメモ"]);
  await first.close();

  const second = await launch();
  await expect(second.window.getByTestId("note")).toHaveText(["残すメモ"]);
  await second.window.getByTestId("note").click();
  await expect(second.window.getByLabel("タイトル")).toHaveValue("残すメモ");
  await shot(second.window, "relaunched");
});
