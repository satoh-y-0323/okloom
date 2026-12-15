// 画面に window.notes を置く。sandbox の preload は CommonJS で、electron のほかは読み込めないので、
// チャンネルの名前は api.ts と同じものをここにも書く（api.test.ts が食い違いを見つける）
import type { NotesApi } from "./api.ts";

const { contextBridge, ipcRenderer } = require("electron") as typeof import("electron");

const api: NotesApi = {
  platform: process.platform,
  list: () => ipcRenderer.invoke("notes:list"),
  save: (input) => ipcRenderer.invoke("notes:save", input),
  remove: (id) => ipcRenderer.invoke("notes:remove", id),
  exportNote: (id) => ipcRenderer.invoke("notes:export", id),
  importNote: () => ipcRenderer.invoke("notes:import"),
  onMenu: (listener) => {
    ipcRenderer.on("menu:command", (_event, command) => listener(command));
  },
};

contextBridge.exposeInMainWorld("notes", api);
