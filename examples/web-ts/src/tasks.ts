export type Task = {
  id: number;
  title: string;
  done: boolean;
};

export const MAX_TITLE_LENGTH = 100;

export type AddResult = { ok: true; task: Task } | { ok: false; error: string };

export type RenameResult =
  | { ok: true; task: Task }
  | { ok: false; reason: "not-found" | "invalid"; error: string };

/** 題名の前後の空白を除き、規則（空でない・MAX_TITLE_LENGTH 文字まで）に合うかを確かめる。 */
function validateTitle(
  rawTitle: string,
): { ok: true; title: string } | { ok: false; error: string } {
  const title = rawTitle.trim();
  if (title === "") {
    return { ok: false, error: "タイトルを入力してください" };
  }
  if (title.length > MAX_TITLE_LENGTH) {
    return { ok: false, error: `タイトルは ${MAX_TITLE_LENGTH} 文字以内にしてください` };
  }
  return { ok: true, title };
}

/** タスクをメモリ上に持つ。プロセスを止めると消える。 */
export function createTaskStore() {
  const tasks: Task[] = [];
  let nextId = 1;

  return {
    list(): Task[] {
      return tasks.map((task) => ({ ...task }));
    },

    add(rawTitle: string): AddResult {
      const checked = validateTitle(rawTitle);
      if (!checked.ok) return checked;
      const task: Task = { id: nextId++, title: checked.title, done: false };
      tasks.push(task);
      return { ok: true, task: { ...task } };
    },

    /** 題名を変える。題名は add と同じ規則で確かめ、完了の状態は変えない。 */
    rename(id: number, rawTitle: string): RenameResult {
      const task = tasks.find((t) => t.id === id);
      if (task === undefined) {
        return { ok: false, reason: "not-found", error: "タスクが見つかりません" };
      }
      const checked = validateTitle(rawTitle);
      if (!checked.ok) return { ok: false, reason: "invalid", error: checked.error };
      task.title = checked.title;
      return { ok: true, task: { ...task } };
    },

    toggle(id: number): boolean {
      const task = tasks.find((t) => t.id === id);
      if (task === undefined) return false;
      task.done = !task.done;
      return true;
    },

    remove(id: number): boolean {
      const index = tasks.findIndex((t) => t.id === id);
      if (index === -1) return false;
      tasks.splice(index, 1);
      return true;
    },
  };
}

export type TaskStore = ReturnType<typeof createTaskStore>;
