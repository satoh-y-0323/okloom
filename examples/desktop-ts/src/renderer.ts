// 画面：メモの一覧・編集・保存・削除・書き出し・読み込みと、キーボードのショートカット
import type { MenuCommand, NotesApi } from "./api.ts";
import type { Note } from "./notes.ts";

declare global {
  interface Window {
    readonly notes: NotesApi;
  }
}

const api = window.notes;

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (found === null) throw new Error(`#${id} がありません`);
  return found as T;
}

const list = element<HTMLUListElement>("list");
const titleInput = element<HTMLInputElement>("title");
const bodyInput = element<HTMLTextAreaElement>("body");
const status = element<HTMLParagraphElement>("status");
const alertBox = element<HTMLParagraphElement>("error");

let notes: readonly Note[] = [];
let currentId: number | null = null;

function show(message: string): void {
  alertBox.textContent = "";
  status.textContent = message;
}

function fail(message: string): void {
  status.textContent = "";
  alertBox.textContent = message;
}

function render(): void {
  list.replaceChildren(
    ...notes.map((note) => {
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = note.title;
      button.dataset.testid = "note";
      if (note.id === currentId) button.setAttribute("aria-current", "true");
      button.addEventListener("click", () => select(note));
      item.append(button);
      return item;
    }),
  );
}

function select(note: Note | null): void {
  currentId = note?.id ?? null;
  titleInput.value = note?.title ?? "";
  bodyInput.value = note?.body ?? "";
  render();
}

async function refresh(): Promise<void> {
  notes = await api.list();
  render();
}

function newNote(): void {
  select(null);
  show("");
  titleInput.focus();
}

async function save(): Promise<void> {
  const result = await api.save({ id: currentId, title: titleInput.value, body: bodyInput.value });
  if (!result.ok) {
    fail(result.error);
    return;
  }
  currentId = result.value.id;
  await refresh();
  select(result.value);
  show("保存しました");
}

async function remove(): Promise<void> {
  if (currentId === null) {
    fail("削除するメモを選んでください");
    return;
  }
  await api.remove(currentId);
  select(null);
  await refresh();
  show("削除しました");
}

async function exportNote(): Promise<void> {
  if (currentId === null) {
    fail("先にメモを保存してください");
    return;
  }
  const result = await api.exportNote(currentId);
  if (result.ok) show(`書き出しました: ${result.value}`);
  else if ("error" in result) fail(result.error);
}

async function importNote(): Promise<void> {
  const result = await api.importNote();
  if (result.ok) {
    await refresh();
    select(result.value);
    show(`読み込みました: ${result.value.title}`);
  } else if ("error" in result) {
    fail(result.error);
  }
}

const commands: Record<MenuCommand, () => void | Promise<void>> = {
  new: newNote,
  save,
  delete: remove,
  export: exportNote,
  import: importNote,
};

element("new").addEventListener("click", newNote);
element("save").addEventListener("click", () => void save());
element("delete").addEventListener("click", () => void remove());
element("export").addEventListener("click", () => void exportNote());
element("import").addEventListener("click", () => void importNote());
api.onMenu((command) => void commands[command]());

// ショートカットの修飾キーは、macOS は Command、ほかは Ctrl
document.addEventListener("keydown", (event) => {
  const modifier = api.platform === "darwin" ? event.metaKey : event.ctrlKey;
  if (!modifier || event.altKey || event.shiftKey) return;
  const key = event.key.toLowerCase();
  if (key === "s") {
    event.preventDefault();
    void save();
  } else if (key === "n") {
    event.preventDefault();
    newNote();
  }
});

void refresh();
