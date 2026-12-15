// Electron の main プロセス：ウィンドウ・メニュー・保存・ファイルのダイアログ
import { readFile, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  type MenuItemConstructorOptions,
} from "electron";
import { CHANNELS, type FileResult, type MenuCommand } from "./api.ts";
import {
  exportFileName,
  exportText,
  importText,
  MAX_IMPORT_BYTES,
  type Note,
  type NoteInput,
  NoteStore,
} from "./notes.ts";

const root = join(import.meta.dirname, "..");

// 環境変数 NOTES_USER_DATA で、メモと Electron の設定・キャッシュの置き場所を変える（E2E はテストごとの一時ディレクトリにする）
const userData = process.env.NOTES_USER_DATA;
if (userData !== undefined && userData !== "") app.setPath("userData", userData);

let store: NoteStore;

function mainWindow(): BrowserWindow | undefined {
  return BrowserWindow.getAllWindows()[0];
}

function send(command: MenuCommand): void {
  mainWindow()?.webContents.send(CHANNELS.menu, command);
}

function buildMenu(): Menu {
  const isMac = process.platform === "darwin";
  // ショートカットは画面の側で受ける（メニューには表示だけ。registerAccelerator: false）
  const file: MenuItemConstructorOptions = {
    label: "ファイル",
    submenu: [
      {
        id: "new",
        label: "新しいメモ",
        accelerator: "CmdOrCtrl+N",
        registerAccelerator: false,
        click: () => send("new"),
      },
      {
        id: "save",
        label: "保存",
        accelerator: "CmdOrCtrl+S",
        registerAccelerator: false,
        click: () => send("save"),
      },
      { id: "delete", label: "削除", click: () => send("delete") },
      { type: "separator" },
      { id: "export", label: "書き出し…", click: () => send("export") },
      { id: "import", label: "読み込み…", click: () => send("import") },
      { type: "separator" },
      isMac ? { role: "close" } : { role: "quit", label: "終了" },
    ],
  };
  const template: MenuItemConstructorOptions[] = [
    // macOS はアプリの名前のメニューが先頭に来る
    ...(isMac ? [{ role: "appMenu" } as const] : []),
    file,
    { role: "editMenu" },
  ];
  return Menu.buildFromTemplate(template);
}

async function exportNote(id: number): Promise<FileResult<string>> {
  const note = store.get(id);
  if (note === undefined) return { ok: false, error: "先にメモを保存してください" };
  const window = mainWindow();
  const options = {
    title: "メモを書き出す",
    defaultPath: exportFileName(note.title),
    filters: [{ name: "テキスト", extensions: ["txt"] }],
  };
  const picked =
    window === undefined
      ? await dialog.showSaveDialog(options)
      : await dialog.showSaveDialog(window, options);
  if (picked.canceled || picked.filePath === undefined || picked.filePath === "") {
    return { ok: false, canceled: true };
  }
  try {
    await writeFile(picked.filePath, exportText(note));
  } catch {
    return { ok: false, error: "ファイルに書き込めませんでした" };
  }
  return { ok: true, value: basename(picked.filePath) };
}

async function importNote(): Promise<FileResult<Note>> {
  const window = mainWindow();
  const options = {
    title: "メモを読み込む",
    properties: ["openFile" as const],
    filters: [{ name: "テキスト", extensions: ["txt", "md"] }],
  };
  const picked =
    window === undefined
      ? await dialog.showOpenDialog(options)
      : await dialog.showOpenDialog(window, options);
  const [path] = picked.filePaths;
  if (picked.canceled || path === undefined) return { ok: false, canceled: true };
  let content: Buffer;
  try {
    // 大きすぎるファイルは中身を読まずに断る
    if ((await stat(path)).size > MAX_IMPORT_BYTES) {
      return { ok: false, error: "ファイルが大きすぎます（1 MiB まで）" };
    }
    content = await readFile(path);
  } catch {
    return { ok: false, error: "ファイルを読めませんでした" };
  }
  const input = importText(path, content);
  if (!input.ok) return input;
  return store.save(input.value);
}

function createWindow(): void {
  const window = new BrowserWindow({
    width: 900,
    height: 600,
    title: "メモ帳",
    // 最初の描画が済んでから出す（描かれていない白いウィンドウを見せない）
    show: false,
    webPreferences: {
      preload: join(root, "dist", "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  window.once("ready-to-show", () => window.show());
  void window.loadFile(join(root, "static", "index.html"));
}

app.whenReady().then(() => {
  store = new NoteStore(join(app.getPath("userData"), "notes.json"));
  ipcMain.handle(CHANNELS.list, () => store.list());
  ipcMain.handle(CHANNELS.save, (_event, input: NoteInput) => store.save(input));
  ipcMain.handle(CHANNELS.remove, (_event, id: number) => store.remove(id));
  ipcMain.handle(CHANNELS.exportNote, (_event, id: number) => exportNote(id));
  ipcMain.handle(CHANNELS.importNote, () => importNote());
  Menu.setApplicationMenu(buildMenu());
  createWindow();
});

// 最後のウィンドウを閉じたら、macOS でも終了する（メモ帳は 1 つのウィンドウだけで使う）
app.on("window-all-closed", () => app.quit());
