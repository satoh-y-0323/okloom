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
  details.rename summary { cursor: pointer; color: #0969da; font-size: 0.9rem; }
  details.rename[open] form { display: flex; gap: 0.25rem; margin-top: 0.25rem; }
  details.rename input { padding: 0.3rem; font-size: 0.9rem; }
  .empty, .summary { color: #656d76; }
`;

function renderTask(task: Task, editing?: { id: number; title: string }): string {
  const title = escapeHtml(task.title);
  const isEditing = editing?.id === task.id;
  const editValue = escapeHtml(isEditing ? editing.title : task.title);
  return `<li class="${task.done ? "done" : ""}" data-testid="task">
      <form method="post" action="/tasks/${task.id}/toggle">
        <button type="submit" aria-label="${title} を${task.done ? "未完了に戻す" : "完了にする"}">${task.done ? "↺" : "✓"}</button>
      </form>
      <span class="title">${title}</span>
      <details class="rename"${isEditing ? " open" : ""}>
        <summary>編集</summary>
        <form method="post" action="/tasks/${task.id}/rename">
          <input name="title" aria-label="${title} の新しい題名" value="${editValue}">
          <button type="submit" aria-label="${title} の題名を変更">変更</button>
        </form>
      </details>
      <form method="post" action="/tasks/${task.id}/delete">
        <button type="submit" aria-label="${title} を削除">削除</button>
      </form>
    </li>`;
}

export function renderPage(
  tasks: Task[],
  options: { error?: string; title?: string; editing?: { id: number; title: string } } = {},
): string {
  const remaining = tasks.filter((t) => !t.done).length;
  const list =
    tasks.length === 0
      ? `<p class="empty">タスクはまだありません</p>`
      : `<ul>${tasks.map((task) => renderTask(task, options.editing)).join("")}</ul>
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
  <form class="add" method="post" action="/tasks">
    <input name="title" aria-label="新しいタスク" placeholder="やることを入力" value="${escapeHtml(options.title ?? "")}">
    <button type="submit">追加</button>
  </form>
  ${error}
  ${list}
</body>
</html>`;
}
