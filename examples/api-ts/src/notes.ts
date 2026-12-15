import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type Note = {
  id: number;
  title: string;
  body: string;
};

export const MAX_TITLE_LENGTH = 100;
export const MAX_BODY_LENGTH = 2000;

/** 冪等キーで覚えておく、最初の作成の結果 */
type IdempotencyRecord = {
  /** 最初のリクエストの本文（同じキーで違う本文が来たら衝突にする） */
  request: string;
  noteId: number;
};

/** 保存するデータの全体。DATA_FILE を渡したときは、この形の JSON をファイルに書く */
export type NotesData = {
  nextId: number;
  notes: Note[];
  idempotency: Record<string, IdempotencyRecord>;
};

export type NoteInput = { title: string; body?: string | undefined };

export type CreateResult =
  | { kind: "created"; note: Note }
  | { kind: "replayed"; note: Note }
  | { kind: "invalid"; message: string }
  | { kind: "conflict"; message: string };

function emptyData(): NotesData {
  return { nextId: 1, notes: [], idempotency: {} };
}

function load(file: string | undefined): NotesData {
  if (file === undefined || !existsSync(file)) return emptyData();
  return JSON.parse(readFileSync(file, "utf8")) as NotesData;
}

/**
 * メモを持つ。file を渡せば JSON ファイルに保存し、再起動しても残る（書き込みは一時ファイルからの置き換え）。
 * 渡さなければメモリ上だけに持つ。
 */
export function createNoteStore(file?: string) {
  const data = load(file);

  const save = (): void => {
    if (file === undefined) return;
    mkdirSync(dirname(file), { recursive: true });
    const temp = `${file}.tmp`;
    writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`);
    renameSync(temp, file);
  };

  const copy = (note: Note): Note => ({ ...note });

  return {
    list(): Note[] {
      return data.notes.map(copy);
    },

    get(id: number): Note | undefined {
      const note = data.notes.find((n) => n.id === id);
      return note === undefined ? undefined : copy(note);
    },

    /** メモを作る。idempotencyKey を渡すと、同じキーの 2 回目以降は最初に作ったメモを返す */
    create(input: NoteInput, idempotencyKey?: string): CreateResult {
      const title = input.title.trim();
      const body = input.body ?? "";
      const request = JSON.stringify({ title: input.title, body });
      if (idempotencyKey !== undefined) {
        const record = data.idempotency[idempotencyKey];
        if (record !== undefined) {
          if (record.request !== request) {
            return {
              kind: "conflict",
              message: "同じ Idempotency-Key で、違う内容のリクエストが来ました",
            };
          }
          const note = data.notes.find((n) => n.id === record.noteId);
          if (note !== undefined) return { kind: "replayed", note: copy(note) };
        }
      }
      if (title === "") return { kind: "invalid", message: "title を入力してください" };
      if (title.length > MAX_TITLE_LENGTH) {
        return { kind: "invalid", message: `title は ${MAX_TITLE_LENGTH} 文字以内にしてください` };
      }
      if (body.length > MAX_BODY_LENGTH) {
        return { kind: "invalid", message: `body は ${MAX_BODY_LENGTH} 文字以内にしてください` };
      }
      const note: Note = { id: data.nextId++, title, body };
      data.notes.push(note);
      if (idempotencyKey !== undefined) {
        data.idempotency[idempotencyKey] = { request, noteId: note.id };
      }
      save();
      return { kind: "created", note: copy(note) };
    },

    remove(id: number): boolean {
      const index = data.notes.findIndex((n) => n.id === id);
      if (index === -1) return false;
      data.notes.splice(index, 1);
      save();
      return true;
    },
  };
}

export type NoteStore = ReturnType<typeof createNoteStore>;
