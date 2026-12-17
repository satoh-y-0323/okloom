import 'dart:async';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:okloom_todo/app.dart';
import 'package:okloom_todo/platform.dart';
import 'package:okloom_todo/todo.dart';

/// 手元のファイルの代わりに覚えておくだけの保存先
class MemoryStore extends TodoStore {
  MemoryStore() : super(Directory.systemTemp);
  List<Todo> saved = [];

  @override
  Future<List<Todo>> load() async => saved;

  @override
  Future<void> save(List<Todo> todos) async => saved = todos;
}

/// online が false の間は送れない同期。hold があれば、それが終わるまで応答しない
class FakeSync extends SyncClient {
  FakeSync() : super(Uri.parse('http://127.0.0.1'));
  bool online = true;
  Completer<void>? hold;
  final received = <String>[];

  @override
  Future<Set<String>> push(List<Todo> todos) async {
    if (!online) throw SyncUnavailable('切れています');
    await hold?.future;
    received.addAll(todos.map((t) => t.title));
    return {for (final t in todos) t.id};
  }
}

class FakePlatform implements DevicePlatform {
  FakePlatform({required this.granted});
  final bool granted;

  @override
  Future<String> dataDirectory() async => Directory.systemTemp.path;

  @override
  Future<bool> requestNotifications() async => granted;
}

void main() {
  late MemoryStore store;
  late FakeSync sync;

  setUp(() {
    store = MemoryStore();
    sync = FakeSync();
  });

  Future<void> pumpApp(WidgetTester tester, {bool granted = true}) async {
    await tester.pumpWidget(
      TodoApp(
        store: store,
        sync: sync,
        platform: FakePlatform(granted: granted),
      ),
    );
    await tester.pumpAndSettle();
  }

  testWidgets('足したものは保存され、同期済みになる', (tester) async {
    await pumpApp(tester);
    await tester.enterText(find.byType(TextField), '牛乳を買う');
    await tester.tap(find.text('追加'));
    await tester.pumpAndSettle();
    expect(find.text('牛乳を買う'), findsOneWidget);
    expect(find.text('同期済み'), findsOneWidget);
    expect(store.saved.single.synced, isTrue);
    expect(sync.received, ['牛乳を買う']);
  });

  testWidgets('同期の応答を待たずに入力欄を空にし、待つ間に打った文字は消さない', (tester) async {
    await pumpApp(tester);
    sync.hold = Completer<void>();
    await tester.enterText(find.byType(TextField), '牛乳を買う');
    await tester.tap(find.text('追加'));
    await tester.pump();
    expect(find.text('未送信'), findsOneWidget);
    expect(
      tester.widget<TextField>(find.byType(TextField)).controller!.text,
      '',
    );

    await tester.enterText(find.byType(TextField), 'draft');
    sync.hold!.complete();
    await tester.pumpAndSettle();
    expect(find.text('同期済み'), findsOneWidget);
    expect(
      tester.widget<TextField>(find.byType(TextField)).controller!.text,
      'draft',
    );
  });

  testWidgets('空の題名は断る', (tester) async {
    await pumpApp(tester);
    await tester.tap(find.text('追加'));
    await tester.pumpAndSettle();
    expect(find.text('題名を入れてください'), findsOneWidget);
    expect(store.saved, isEmpty);
  });

  testWidgets('送れないときは知らせ、再送で届く', (tester) async {
    sync.online = false;
    await pumpApp(tester);
    await tester.enterText(find.byType(TextField), 'a');
    await tester.tap(find.text('追加'));
    await tester.pumpAndSettle();
    expect(find.text('オフライン：送れなかった 1 件は、つながったら送ります'), findsOneWidget);
    expect(find.text('未送信'), findsOneWidget);

    sync.online = true;
    await tester.tap(find.text('再送'));
    await tester.pumpAndSettle();
    expect(find.textContaining('オフライン'), findsNothing);
    expect(find.text('同期済み'), findsOneWidget);
  });

  testWidgets('通知を拒否されたら理由を出す', (tester) async {
    await pumpApp(tester, granted: false);
    await tester.tap(find.text('期限のリマインダー'));
    await tester.pumpAndSettle();
    expect(find.text('通知が許可されていません。OS の設定から許可すると使えます'), findsOneWidget);
  });

  testWidgets('幅が広いと一覧と詳細を並べ、狭いと詳細を別の画面で開く', (tester) async {
    store.saved = const [Todo(id: 'a', title: 'x', synced: true)];
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);

    tester.view.physicalSize = const Size(900, 500);
    await pumpApp(tester);
    expect(find.text('一覧から選ぶと、ここに詳細が出ます'), findsOneWidget);
    await tester.tap(find.text('x'));
    await tester.pumpAndSettle();
    expect(find.text('詳細'), findsNothing);
    expect(find.text('未完了'), findsOneWidget);

    tester.view.physicalSize = const Size(400, 800);
    await tester.pumpAndSettle();
    expect(find.text('一覧から選ぶと、ここに詳細が出ます'), findsNothing);
    await tester.tap(find.text('x'));
    await tester.pumpAndSettle();
    expect(find.text('詳細'), findsOneWidget);
  });
}
