import 'dart:convert';
import 'dart:io';

/// ToDo の 1 件。synced は、同期のサーバーに送り終えたか。
class Todo {
  const Todo({
    required this.id,
    required this.title,
    this.done = false,
    this.synced = false,
  });

  final String id;
  final String title;
  final bool done;
  final bool synced;

  Todo copyWith({bool? done, bool? synced}) => Todo(
    id: id,
    title: title,
    done: done ?? this.done,
    synced: synced ?? this.synced,
  );

  Map<String, Object> toJson() => {
    'id': id,
    'title': title,
    'done': done,
    'synced': synced,
  };

  /// サーバーに送る形（synced は手元だけのもの）
  Map<String, Object> toWire() => {'id': id, 'title': title, 'done': done};

  static Todo fromJson(Map<String, Object?> json) => Todo(
    id: json['id']! as String,
    title: json['title']! as String,
    done: json['done'] as bool? ?? false,
    synced: json['synced'] as bool? ?? false,
  );
}

/// 題名を確かめる。空白だけと 80 文字を超えるものは断る。問題がなければ null。
String? validateTitle(String title) {
  final trimmed = title.trim();
  if (trimmed.isEmpty) return '題名を入れてください';
  if (trimmed.runes.length > 80) return '題名は 80 文字までです';
  return null;
}

/// 手元の保存先（アプリのデータのディレクトリの todos.json）。
class TodoStore {
  TodoStore(this.directory);

  final Directory directory;

  File get _file =>
      File('${directory.path}${Platform.pathSeparator}todos.json');

  Future<List<Todo>> load() async {
    if (!await _file.exists()) return [];
    try {
      final decoded = jsonDecode(await _file.readAsString());
      if (decoded is! List) return [];
      return [
        for (final item in decoded)
          if (item is Map<String, Object?>) Todo.fromJson(item),
      ];
    } on FormatException {
      // 壊れたファイルは読まずに空から始める（上書きは次の保存で起きる）
      return [];
    }
  }

  /// 書きかけを残さないよう、一時ファイルに書いてから置き換える
  Future<void> save(List<Todo> todos) async {
    await directory.create(recursive: true);
    final temp = File('${_file.path}.tmp');
    await temp.writeAsString(jsonEncode([for (final t in todos) t.toJson()]));
    await temp.rename(_file.path);
  }
}

/// 同期のサーバーに送る。届かない・エラーを返す・上限（timeout）までに答えがないときは SyncUnavailable を投げる。
class SyncClient {
  SyncClient(
    this.baseUrl, {
    HttpClient? client,
    this.timeout = const Duration(seconds: 10),
  }) : _client = client ?? (HttpClient()..connectionTimeout = timeout);

  final Uri baseUrl;
  final HttpClient _client;

  /// つなぐ・応答を待つ上限
  final Duration timeout;

  /// 送れたものの id を返す。サーバーは id で上書きするので、送り直しても 1 件のまま
  Future<Set<String>> push(List<Todo> todos) async {
    if (todos.isEmpty) return {};
    try {
      final request = await _client
          .postUrl(baseUrl.resolve('/todos'))
          .timeout(timeout);
      request.headers.contentType = ContentType.json;
      request.write(jsonEncode([for (final t in todos) t.toWire()]));
      final response = await request.close().timeout(timeout);
      final body = await utf8.decodeStream(response);
      if (response.statusCode != 200) {
        throw SyncUnavailable('サーバーが ${response.statusCode} を返しました');
      }
      final accepted = jsonDecode(body);
      return {
        if (accepted is Map && accepted['accepted'] is List)
          for (final id in accepted['accepted'] as List) id as String,
      };
    } on SyncUnavailable {
      rethrow;
    } on Exception catch (error) {
      throw SyncUnavailable('サーバーに届きません: $error');
    }
  }
}

class SyncUnavailable implements Exception {
  SyncUnavailable(this.message);

  final String message;

  @override
  String toString() => message;
}
