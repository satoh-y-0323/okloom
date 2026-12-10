import type { Task } from "./tasks.ts";

export const FILTERS = ["all", "active", "done"] as const;

export type Filter = (typeof FILTERS)[number];

export const FILTER_LABELS: Record<Filter, string> = {
  all: "すべて",
  active: "未完了",
  done: "完了",
};

/** `?filter=` の値を読む。ないとき・知らない値のときは "all"。 */
export function parseFilter(value: string | null): Filter {
  return (FILTERS as readonly string[]).includes(value ?? "") ? (value as Filter) : "all";
}

export function applyFilter(tasks: Task[], filter: Filter): Task[] {
  if (filter === "active") return tasks.filter((t) => !t.done);
  if (filter === "done") return tasks.filter((t) => t.done);
  return tasks;
}

/** 絞り込みを保ったまま一覧に戻る URL。"all" は `/` にする。 */
export function homePath(filter: Filter): string {
  return filter === "all" ? "/" : `/?filter=${filter}`;
}

/** フォームの送り先に絞り込みを添える。"all" は何も添えない。 */
export function withFilter(path: string, filter: Filter): string {
  return filter === "all" ? path : `${path}?filter=${filter}`;
}
