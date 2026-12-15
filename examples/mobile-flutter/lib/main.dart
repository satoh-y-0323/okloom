import 'dart:io';

import 'package:material_ui/material_ui.dart';

import 'app.dart';
import 'platform.dart';
import 'todo.dart';

/// 同期のサーバー。ビルドのときに `--dart-define=SYNC_URL=...` で決める（E2E は手元のサーバーに向ける）
const syncUrl = String.fromEnvironment(
  'SYNC_URL',
  defaultValue: 'http://127.0.0.1:8787',
);

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  final platform = MethodChannelPlatform();
  final store = TodoStore(Directory(await platform.dataDirectory()));
  runApp(
    TodoApp(
      store: store,
      sync: SyncClient(Uri.parse(syncUrl)),
      platform: platform,
    ),
  );
}
