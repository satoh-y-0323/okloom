import { applyFilter, FILTER_LABELS, FILTERS, type Filter, withFilter } from "./filter.ts";
import type { Task } from "./tasks.ts";

export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const style = `
  body { font-family: system-ui, sans-serif; max-width: 36rem; margin: 2rem auto; padding: 0 1rem; color: #1f2328; }
  h1 { font-size: 1.5rem; }
  form.add { display: flex; gap: 0.5rem; }
  form.add input { flex: 1; padding: 0.4rem; font-size: 1rem; }
  button { padding: 0.4rem 0.8rem; font-size: 0.9rem; cursor: pointer; }
  .error { color: #cf222e; }
  ul { list-style: none; padding: 0; }
  li { display: flex; align-items: center; gap: 0.5rem; padding: 0.5rem 0; border-bottom: 1px solid #d0d7de; }
  li .title { flex: 1; }
  li.done .title { text-decoration: line-through; color: #656d76; }
  li form { margin: 0; }
  .empty, .summary { color: #656d76; }
  nav.filters { display: flex; gap: 1rem; margin: 1rem 0 0; }
  nav.filters a { color: #0969da; }
  nav.filters a[aria-current="page"] { color: #1f2328; font-weight: bold; text-decoration: none; }
`;

function renderTask(task: Task, filter: Filter): string {
  const title = escapeHtml(task.title);
  return `<li class="${task.done ? "done" : ""}" data-testid="task">
      <form method="post" action="${withFilter(`/tasks/${task.id}/toggle`, filter)}">
        <button type="submit" aria-label="${title} を${task.done ? "未完了に戻す" : "完了にする"}">${task.done ? "↺" : "✓"}</button>
      </form>
      <span class="title">${title}</span>
      <form method="post" action="${withFilter(`/tasks/${task.id}/delete`, filter)}">
        <button type="submit" aria-label="${title} を削除">削除</button>
      </form>
    </li>`;
}

function renderFilters(tasks: Task[], current: Filter): string {
  const links = FILTERS.map((filter) => {
    const count = applyFilter(tasks, filter).length;
    const ariaCurrent = filter === current ? ' aria-current="page"' : "";
    return `<a href="/?filter=${filter}"${ariaCurrent}>${FILTER_LABELS[filter]} (${count})</a>`;
  }).join("\n    ");
  return `<nav class="filters" aria-label="絞り込み">
    ${links}
  </nav>`;
}

export function renderPage(
  tasks: Task[],
  options: { error?: string; title?: string; filter?: Filter } = {},
): string {
  const filter = options.filter ?? "all";
  const remaining = tasks.filter((t) => !t.done).length;
  const shown = applyFilter(tasks, filter);
  const items =
    shown.length === 0
      ? `<p class="empty">該当するタスクはありません</p>`
      : `<ul>${shown.map((task) => renderTask(task, filter)).join("")}</ul>`;
  const list =
    tasks.length === 0
      ? `<p class="empty">タスクはまだありません</p>`
      : `${items}
    <p class="summary" data-testid="summary">残り ${remaining} 件 / 全 ${tasks.length} 件</p>`;
  const error =
    options.error === undefined
      ? ""
      : `<p class="error" role="alert">${escapeHtml(options.error)}</p>`;

  return `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>タスク一覧</title>
  <style>${style}</style>
</head>
<body>
  <h1>タスク一覧</h1>
  <form class="add" method="post" action="${withFilter("/tasks", filter)}">
    <input name="title" aria-label="新しいタスク" placeholder="やることを入力" value="${escapeHtml(options.title ?? "")}">
    <button type="submit">追加</button>
  </form>
  ${error}
  ${renderFilters(tasks, filter)}
  ${list}
</body>
</html>`;
}
