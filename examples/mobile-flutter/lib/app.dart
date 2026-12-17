import 'package:flutter/scheduler.dart';
import 'package:material_ui/material_ui.dart';

import 'platform.dart';
import 'todo.dart';

/// 画面の状態。変えるたびに手元に保存し、送っていないものを同期のサーバーに送る。
class TodoController extends ChangeNotifier {
  TodoController({
    required this.store,
    required this.sync,
    required this.platform,
  });

  final TodoStore store;
  final SyncClient sync;
  final DevicePlatform platform;

  List<Todo> todos = [];
  String? selectedId;

  /// 最後の送信が届かなかったか
  bool offline = false;

  /// リマインダーの状態：null は使っていない、true は通知が許可された、false は拒否された
  bool? reminder;

  int _sequence = 0;
  bool _syncing = false;

  int get unsynced => todos.where((t) => !t.synced).length;

  Todo? get selected {
    for (final todo in todos) {
      if (todo.id == selectedId) return todo;
    }
    return null;
  }

  Future<void> load() async {
    todos = await store.load();
    notifyListeners();
    await _push();
  }

  /// 足す。題名が不正なら理由を返して何も変えない
  Future<String?> add(String title) async {
    final problem = validateTitle(title);
    if (problem != null) return problem;
    _sequence += 1;
    final id = '${DateTime.now().microsecondsSinceEpoch}-$_sequence';
    todos = [...todos, Todo(id: id, title: title.trim())];
    await _changed();
    return null;
  }

  Future<void> toggle(String id) async {
    todos = [
      for (final t in todos)
        t.id == id ? t.copyWith(done: !t.done, synced: false) : t,
    ];
    await _changed();
  }

  void select(String id) {
    selectedId = id;
    notifyListeners();
  }

  Future<void> retry() => _push();

  Future<void> enableReminder(bool on) async {
    reminder = on ? await platform.requestNotifications() : null;
    notifyListeners();
  }

  Future<void> _changed() async {
    notifyListeners();
    await store.save(todos);
    await _push();
  }

  /// 送っていないものを送る。同時に 2 回は送らない
  Future<void> _push() async {
    if (_syncing) return;
    _syncing = true;
    try {
      final pending = todos.where((t) => !t.synced).toList();
      final accepted = await sync.push(pending);
      todos = [
        for (final t in todos)
          accepted.contains(t.id) ? t.copyWith(synced: true) : t,
      ];
      offline = false;
      await store.save(todos);
    } on SyncUnavailable catch (error) {
      // 理由（届かない・エラー・上限）は画面に出さず、端末のログに残す
      debugPrint('同期できません: $error');
      offline = true;
    } finally {
      _syncing = false;
    }
    notifyListeners();
  }
}

class TodoApp extends StatefulWidget {
  const TodoApp({
    super.key,
    required this.store,
    required this.sync,
    required this.platform,
  });

  final TodoStore store;
  final SyncClient sync;
  final DevicePlatform platform;

  @override
  State<TodoApp> createState() => _TodoAppState();
}

class _TodoAppState extends State<TodoApp> {
  late final TodoController controller = TodoController(
    store: widget.store,
    sync: widget.sync,
    platform: widget.platform,
  );

  @override
  void initState() {
    super.initState();
    controller.load();
  }

  @override
  void dispose() {
    controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'ToDo',
      home: ListenableBuilder(
        listenable: controller,
        builder: (context, _) => TodoHome(controller: controller),
      ),
    );
  }
}

/// 縦向き（幅が狭い）は一覧だけ、横向き（幅が 600 以上）は一覧と詳細を左右に並べる
class TodoHome extends StatefulWidget {
  const TodoHome({super.key, required this.controller});

  final TodoController controller;

  @override
  State<TodoHome> createState() => _TodoHomeState();
}

class _TodoHomeState extends State<TodoHome> {
  // 入力中の値は画面の向きを変えても消えないよう、ここで持つ
  final input = TextEditingController();
  String? error;
  // 最初の画面を描き終えた（ラスタライズまで終わった）か。E2E はこの印（first-frame）が
  // 出るまで待ってから操作する。描画のシェーダーのコンパイルが遅い端末では、画面の木が
  // できても描けておらず、その間の状態の変化が画面に出ない
  bool firstFrame = false;

  TodoController get c => widget.controller;

  @override
  void initState() {
    super.initState();
    SchedulerBinding.instance.addTimingsCallback(_onTimings);
  }

  void _onTimings(List<FrameTiming> timings) {
    SchedulerBinding.instance.removeTimingsCallback(_onTimings);
    if (mounted) setState(() => firstFrame = true);
  }

  @override
  void dispose() {
    SchedulerBinding.instance.removeTimingsCallback(_onTimings);
    input.dispose();
    super.dispose();
  }

  // 受け付けたらすぐ入力欄を空にし、保存と同期はその後で待つ。同期の後で空にすると、同期が遅い間に
  // 打った次の文字まで消える（ルートの docs/decisions.md「M7 #282」）
  Future<void> _add() async {
    final title = input.text;
    final problem = validateTitle(title);
    setState(() => error = problem);
    if (problem != null) return;
    input.clear();
    await c.add(title);
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(
        title: Semantics(
          identifier: firstFrame ? 'first-frame' : null,
          child: const Text('ToDo'),
        ),
      ),
      body: SafeArea(
        child: LayoutBuilder(
          builder: (context, constraints) {
            final list = _listPane(wide: constraints.maxWidth >= 600);
            if (constraints.maxWidth < 600) return list;
            return Row(
              children: [
                Expanded(child: list),
                const VerticalDivider(width: 1),
                Expanded(
                  child: Semantics(
                    identifier: 'detail-pane',
                    container: true,
                    child: TodoDetail(todo: c.selected),
                  ),
                ),
              ],
            );
          },
        ),
      ),
    );
  }

  Widget _listPane({required bool wide}) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (c.offline)
          Semantics(
            identifier: 'offline-banner',
            container: true,
            child: Container(
              color: Colors.amber.shade100,
              padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
              child: Row(
                children: [
                  Expanded(
                    child: Text('オフライン：送れなかった ${c.unsynced} 件は、つながったら送ります'),
                  ),
                  Semantics(
                    identifier: 'retry',
                    child: TextButton(
                      onPressed: c.retry,
                      child: const Text('再送'),
                    ),
                  ),
                ],
              ),
            ),
          ),
        Padding(
          padding: const EdgeInsets.all(16),
          child: Row(
            children: [
              Expanded(
                child: Semantics(
                  identifier: 'new-title',
                  child: TextField(
                    controller: input,
                    decoration: InputDecoration(
                      hintText: '新しい ToDo',
                      errorText: error,
                    ),
                    onSubmitted: (_) => _add(),
                  ),
                ),
              ),
              const SizedBox(width: 8),
              Semantics(
                identifier: 'add',
                child: FilledButton(onPressed: _add, child: const Text('追加')),
              ),
            ],
          ),
        ),
        Semantics(
          identifier: 'reminder',
          child: SwitchListTile(
            title: const Text('期限のリマインダー'),
            value: c.reminder == true,
            onChanged: c.enableReminder,
          ),
        ),
        if (c.reminder != null)
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 16),
            child: Semantics(
              identifier: 'reminder-status',
              child: Text(
                c.reminder!
                    ? 'リマインダーをオンにしました'
                    : '通知が許可されていません。OS の設定から許可すると使えます',
              ),
            ),
          ),
        Expanded(
          child: ListView(
            children: [
              for (final (index, todo) in c.todos.indexed)
                Semantics(
                  identifier: 'todo-$index',
                  child: ListTile(
                    leading: Semantics(
                      identifier: 'done-$index',
                      child: Checkbox(
                        value: todo.done,
                        onChanged: (_) => c.toggle(todo.id),
                      ),
                    ),
                    title: Text(todo.title),
                    subtitle: Text(todo.synced ? '同期済み' : '未送信'),
                    selected: todo.id == c.selectedId,
                    onTap: () {
                      c.select(todo.id);
                      if (!wide) {
                        Navigator.of(context).push(
                          MaterialPageRoute<void>(
                            builder: (_) => Scaffold(
                              appBar: AppBar(title: const Text('詳細')),
                              body: TodoDetail(todo: todo),
                            ),
                          ),
                        );
                      }
                    },
                  ),
                ),
            ],
          ),
        ),
      ],
    );
  }
}

class TodoDetail extends StatelessWidget {
  const TodoDetail({super.key, required this.todo});

  final Todo? todo;

  @override
  Widget build(BuildContext context) {
    final t = todo;
    if (t == null) {
      return const Center(child: Text('一覧から選ぶと、ここに詳細が出ます'));
    }
    return Padding(
      padding: const EdgeInsets.all(16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Semantics(
            identifier: 'detail-title',
            child: Text(
              t.title,
              style: Theme.of(context).textTheme.headlineSmall,
            ),
          ),
          const SizedBox(height: 8),
          Text(t.done ? '完了' : '未完了'),
          Text(t.synced ? '同期済み' : '未送信'),
        ],
      ),
    );
  }
}
