// 同期のサーバーが覚えている状態を、後の assertTrue で使えるように output に入れる
const state = json(http.get(SERVER + '/control/state').body)
output.todoCount = state.todos.length
output.titles = state.todos.map((t) => t.title).join(',')
output.dropped = state.droppedRequests
