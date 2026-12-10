export type Task = {
  id: number;
  title: string;
  done: boolean;
};

export const MAX_TITLE_LENGTH = 100;

export type AddResult = { ok: true; task: Task } | { ok: false; error: string };

/** タスクをメモリ上に持つ。プロセスを止めると消える。 */
export function createTaskStore() {
  const tasks: Task[] = [];
  let nextId = 1;

  return {
    list(): Task[] {
      return tasks.map((task) => ({ ...task }));
    },

    add(rawTitle: string): AddResult {
      const title = rawTitle.trim();
      if (title === "") {
        return { ok: false, error: "タイトルを入力してください" };
      }
      if (title.length > MAX_TITLE_LENGTH) {
        return { ok: false, error: `タイトルは ${MAX_TITLE_LENGTH} 文字以内にしてください` };
      }
      const task: Task = { id: nextId++, title, done: false };
      tasks.push(task);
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

    /** 完了したタスクをすべて削除し、削除した件数を返す。 */
    removeCompleted(): number {
      const before = tasks.length;
      const kept = tasks.filter((t) => !t.done);
      tasks.splice(0, tasks.length, ...kept);
      return before - kept.length;
    },
  };
}

export type TaskStore = ReturnType<typeof createTaskStore>;
