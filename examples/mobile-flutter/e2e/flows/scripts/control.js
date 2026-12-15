// 同期のサーバーに頼む。ACTION は reset・offline・online（e2e/sync_server.dart）
const response = http.post(SERVER + '/control/' + ACTION, { body: '' })
if (!response.ok) throw new Error('同期のサーバーが ' + response.status + ' を返しました')
