// main プロセスと画面の間でやり取りする形。preload が window.notes に、この形の関数を置く
import type { Note, NoteInput } from "./notes.ts";

/** 書き出し・読み込みの結果。ダイアログを閉じたら canceled */
export type FileResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string }
  | { readonly ok: false; readonly canceled: true };

/** メニューから画面に送る操作 */
export type MenuCommand = "new" | "save" | "delete" | "export" | "import";

export type NotesApi = {
  readonly platform: string;
  list(): Promise<readonly Note[]>;
  save(input: NoteInput): Promise<{ ok: true; value: Note } | { ok: false; error: string }>;
  remove(id: number): Promise<boolean>;
  /** 保存したメモをテキストファイルに書き出す。値は書いたファイル名 */
  exportNote(id: number): Promise<FileResult<string>>;
  /** テキストファイルを読み込んで新しいメモにする */
  importNote(): Promise<FileResult<Note>>;
  onMenu(listener: (command: MenuCommand) => void): void;
};

/** IPC のチャンネルの名前 */
export const CHANNELS = {
  list: "notes:list",
  save: "notes:save",
  remove: "notes:remove",
  exportNote: "notes:export",
  importNote: "notes:import",
  menu: "menu:command",
} as const;
