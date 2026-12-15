// メモの中身の検証・保存・テキストファイルとの読み書き。Electron に頼らないので、単体テストで確かめられる
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, extname } from "node:path";

export type Note = { readonly id: number; readonly title: string; readonly body: string };

/** 画面から送るメモ。id がなければ新しいメモ */
export type NoteInput = {
  readonly id: number | null;
  readonly title: string;
  readonly body: string;
};

export type Result<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string };

export const MAX_TITLE_LENGTH = 100;
export const MAX_BODY_LENGTH = 100_000;
/** 読み込めるテキストファイルの大きさの上限 */
export const MAX_IMPORT_BYTES = 1024 * 1024;

type NotesFile = { version: 1; notes: Note[] };

/** タイトルと本文を確かめる。問題がなければ null、あれば画面に出す文 */
export function validate(title: string, body: string): string | null {
  if (title.trim() === "") return "タイトルを入力してください";
  if (title.length > MAX_TITLE_LENGTH) return `タイトルは ${MAX_TITLE_LENGTH} 文字までです`;
  if (body.length > MAX_BODY_LENGTH) return `本文は ${MAX_BODY_LENGTH} 文字までです`;
  return null;
}

/** メモを JSON ファイルに保存する入れ物。書くたびにファイル全体を置き換える */
export class NoteStore {
  readonly #file: string;
  #notes: Note[];

  constructor(file: string) {
    this.#file = file;
    this.#notes = load(file);
  }

  list(): readonly Note[] {
    return this.#notes;
  }

  get(id: number): Note | undefined {
    return this.#notes.find((n) => n.id === id);
  }

  save(input: NoteInput): Result<Note> {
    const problem = validate(input.title, input.body);
    if (problem !== null) return { ok: false, error: problem };
    const title = input.title.trim();
    if (input.id === null) {
      const id = this.#notes.reduce((max, n) => Math.max(max, n.id), 0) + 1;
      const note = { id, title, body: input.body };
      this.#write([...this.#notes, note]);
      return { ok: true, value: note };
    }
    const id = input.id;
    if (this.get(id) === undefined) return { ok: false, error: "メモが見つかりません" };
    const note = { id, title, body: input.body };
    this.#write(this.#notes.map((n) => (n.id === id ? note : n)));
    return { ok: true, value: note };
  }

  remove(id: number): boolean {
    if (this.get(id) === undefined) return false;
    this.#write(this.#notes.filter((n) => n.id !== id));
    return true;
  }

  #write(notes: Note[]): void {
    const data: NotesFile = { version: 1, notes };
    mkdirSync(dirname(this.#file), { recursive: true });
    // 書きかけで終わっても元のファイルを壊さないよう、別のファイルに書いてから置き換える
    const temp = `${this.#file}.tmp`;
    writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`);
    renameSync(temp, this.#file);
    this.#notes = notes;
  }
}

function load(file: string): Note[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const data = JSON.parse(text) as Partial<NotesFile>;
  if (data.version !== 1 || !Array.isArray(data.notes)) {
    throw new Error(`${file} はメモの保存ファイルの形ではありません`);
  }
  return data.notes;
}

/** 書き出すときのファイル名。どの OS でも使えない文字を _ にする */
export function exportFileName(title: string): string {
  const safe = title
    .trim()
    .replace(/[\\/:*?"<>|\p{Cc}]/gu, "_")
    .replace(/[. ]+$/, "");
  return `${safe === "" ? "memo" : safe}.txt`;
}

/** メモをテキストファイルの中身（UTF-8）にする */
export function exportText(note: Note): Buffer {
  return Buffer.from(note.body, "utf8");
}

/** テキストファイルを新しいメモの入力にする。タイトルはファイル名（拡張子を除く） */
export function importText(path: string, content: Buffer): Result<NoteInput> {
  if (content.length > MAX_IMPORT_BYTES) {
    return { ok: false, error: "ファイルが大きすぎます（1 MiB まで）" };
  }
  let body: string;
  try {
    body = new TextDecoder("utf-8", { fatal: true }).decode(content);
  } catch {
    return { ok: false, error: "UTF-8 のテキストファイルではありません" };
  }
  const name = basename(path, extname(path)).slice(0, MAX_TITLE_LENGTH);
  const title = name.trim() === "" ? "読み込んだメモ" : name;
  const problem = validate(title, body);
  if (problem !== null) return { ok: false, error: problem };
  return { ok: true, value: { id: null, title, body } };
}
