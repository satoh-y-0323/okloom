// E2E 用の同期のサーバー。アプリが送る ToDo を覚え、Maestro のフローから通信が切れた状態を作る。
//
//   POST /todos            アプリが送る（id で上書き）。{"accepted": [id...]} を返す
//   GET  /control/state    覚えている ToDo・受けたリクエストの数・切れているか
//   POST /control/offline  これから来る接続を、応答を返さずに切る（通信が切れたとき）
//   POST /control/online   元に戻す
//   POST /control/reset    覚えたものを消し、つながった状態に戻す
//
// 単独でも動かせる：dart run e2e/sync_server.dart [ポート]
import 'dart:convert';
import 'dart:io';

class SyncServer {
  SyncServer._(this._server);

  final HttpServer _server;
  final Map<String, Map<String, Object?>> _todos = {};
  bool _offline = false;
  int _accepted = 0;
  int _dropped = 0;

  int get port => _server.port;

  /// 覚えている状態（E2E の証拠にも書く）
  Map<String, Object?> state() => {
    'offline': _offline,
    'acceptedRequests': _accepted,
    'droppedRequests': _dropped,
    'todos': _todos.values.toList(),
  };

  /// 手元のループバックだけで受ける。port が 0 なら空いているポートを使う
  static Future<SyncServer> start({int port = 0}) async {
    final server = SyncServer._(
      await HttpServer.bind(InternetAddress.loopbackIPv4, port),
    );
    server._server.listen(server._handle);
    return server;
  }

  Future<void> close() => _server.close(force: true);

  Future<void> _handle(HttpRequest request) async {
    final path = request.uri.path;
    if (path == '/todos' && request.method == 'POST') {
      if (_offline) {
        _dropped += 1;
        // 応答を返さずに切る。アプリからは、届かなかったのと同じに見える
        final socket = await request.response.detachSocket(writeHeaders: false);
        socket.destroy();
        return;
      }
      final body = jsonDecode(await utf8.decodeStream(request));
      final accepted = <String>[];
      if (body is List) {
        for (final item in body) {
          if (item is Map<String, Object?> && item['id'] is String) {
            _todos[item['id']! as String] = item;
            accepted.add(item['id']! as String);
          }
        }
      }
      _accepted += 1;
      return _json(request, {'accepted': accepted});
    }
    if (path == '/control/state' && request.method == 'GET') {
      return _json(request, state());
    }
    if (request.method == 'POST') {
      switch (path) {
        case '/control/offline':
          _offline = true;
          return _json(request, state());
        case '/control/online':
          _offline = false;
          return _json(request, state());
        case '/control/reset':
          _offline = false;
          _accepted = 0;
          _dropped = 0;
          _todos.clear();
          return _json(request, state());
      }
    }
    request.response.statusCode = HttpStatus.notFound;
    await request.response.close();
  }

  Future<void> _json(HttpRequest request, Object body) async {
    request.response.headers.contentType = ContentType.json;
    request.response.write(jsonEncode(body));
    await request.response.close();
  }
}

Future<void> main(List<String> args) async {
  final server = await SyncServer.start(
    port: args.isEmpty ? 8787 : int.parse(args.first),
  );
  stdout.writeln('同期のサーバー: http://127.0.0.1:${server.port}');
}
