import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:okloom_todo/todo.dart';

import '../e2e/sync_server.dart';

void main() {
  group('validateTitle', () {
    test('空白だけは断る', () {
      expect(validateTitle('   '), '題名を入れてください');
    });
    test('80 文字までは通し、81 文字は断る', () {
      expect(validateTitle('あ' * 80), isNull);
      expect(validateTitle('あ' * 81), '題名は 80 文字までです');
    });
  });

  group('TodoStore', () {
    late Directory dir;
    setUp(() => dir = Directory.systemTemp.createTempSync('okloom-todo-'));
    tearDown(() => dir.deleteSync(recursive: true));

    test('保存したものを読み直せる', () async {
      final store = TodoStore(dir);
      await store.save(const [
        Todo(id: 'a', title: 'x', done: true, synced: true),
      ]);
      final loaded = await TodoStore(dir).load();
      expect(loaded.single.toJson(), {
        'id': 'a',
        'title': 'x',
        'done': true,
        'synced': true,
      });
    });

    test('ファイルがない・壊れているときは空から始める', () async {
      expect(await TodoStore(dir).load(), isEmpty);
      File('${dir.path}/todos.json').writeAsStringSync('{not json');
      expect(await TodoStore(dir).load(), isEmpty);
    });
  });

  group('SyncClient と同期のサーバー', () {
    late SyncServer server;
    late SyncClient client;
    setUp(() async {
      server = await SyncServer.start();
      client = SyncClient(Uri.parse('http://127.0.0.1:${server.port}'));
    });
    tearDown(() => server.close());

    test('送ったものが届き、送り直しても 1 件のまま', () async {
      const todo = Todo(id: 'a', title: 'x');
      expect(await client.push(const [todo]), {'a'});
      expect(await client.push(const [todo]), {'a'});
      expect(server.state()['todos'], [
        {'id': 'a', 'title': 'x', 'done': false},
      ]);
    });

    test('通信が切れていると SyncUnavailable になり、何も届かない', () async {
      await HttpClient()
          .postUrl(Uri.parse('http://127.0.0.1:${server.port}/control/offline'))
          .then((r) => r.close());
      await expectLater(
        client.push(const [Todo(id: 'a', title: 'x')]),
        throwsA(isA<SyncUnavailable>()),
      );
      expect(server.state()['todos'], isEmpty);
      expect(server.state()['droppedRequests'], 1);
    });
  });
}
