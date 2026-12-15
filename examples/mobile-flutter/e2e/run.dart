// スマホの E2E：dart run e2e/run.dart <android|ios>
//
// 1 回の中で、同期のサーバーを起動し、エミュレーター（Android）かシミュレーター（iOS）を
// 新しく起動して起動しきるのを待ち、アプリをビルドして入れ、Maestro のフロー（e2e/flows/）を動かし、
// 最後に端末を止める。証拠は e2e-results/<OS>/ に書く：
//   junit.xml           Maestro の結果
//   maestro/            フローが撮ったスクリーンショットと、Maestro の操作の記録
//   server-state.json   終わったときの同期のサーバーの状態
//   device.log          端末の起動の出力（Android）
//
// 端末を起動したままにしないのは、検証ゲートがコマンドの終わりと出力の閉じで次へ進み、
// 残ったプロセスを片付けるため（ルートの docs/decisions.md「M7 #235」）。
//
// 環境変数：
//   OKLOOM_ANDROID_AVD            使う AVD（既定 okloom-mobile）
//   OKLOOM_ANDROID_EMULATOR_PORT  エミュレーターのポート（既定は空いているもの）
//   OKLOOM_IOS_DEVICE_TYPE        シミュレーターの機種の識別子（既定はいちばん新しい iPhone）
//   OKLOOM_IOS_RUNTIME            iOS のランタイムの識別子（既定はいちばん新しいもの）
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'sync_server.dart';

const appId = 'dev.okloom.okloomTodo';

/// 端末が起動しきるのを待つ上限。止まったときに抜け出すためだけのもの
const bootLimit = Duration(minutes: 10);

Future<void> main(List<String> args) async {
  if (args.length != 1 || !const {'android', 'ios'}.contains(args.first)) {
    stderr.writeln('使い方: dart run e2e/run.dart <android|ios>');
    exit(2);
  }
  final os = args.first;
  final results = Directory('e2e-results/$os');
  if (results.existsSync()) results.deleteSync(recursive: true);
  results.createSync(recursive: true);

  final server = await SyncServer.start();
  final Device device = os == 'android' ? AndroidDevice(results) : IosDevice();
  var code = 1;
  try {
    // ビルドは端末が要らないので先にする（ビルドと端末を同時に動かさず、メモリの少ない機械でも動かす）
    await device.build(server.port);
    await device.start();
    await device.install();
    code = await run(
      'maestro',
      [
        '--device',
        device.id,
        'test',
        'e2e/flows',
        '--format',
        'junit',
        '--output',
        '${results.path}/junit.xml',
        '--test-output-dir',
        '${results.path}/maestro',
        '--debug-output',
        '${results.path}/maestro/debug',
        '-e',
        'SERVER=http://127.0.0.1:${server.port}',
        '-e',
        'APP_ID=$appId',
      ],
      environment: const {
        'MAESTRO_CLI_NO_ANALYTICS': '1',
        'MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED': 'true',
        'MAESTRO_DISABLE_UPDATE_CHECK': 'true',
      },
    );
  } on E2eFailure catch (failure) {
    stderr.writeln('E2E を動かせませんでした: ${failure.message}');
    code = 1;
  } finally {
    File('${results.path}/server-state.json').writeAsStringSync(
      '${const JsonEncoder.withIndent('  ').convert(server.state())}\n',
    );
    await device.stop();
    await server.close();
  }
  exit(code);
}

class E2eFailure implements Exception {
  E2eFailure(this.message);
  final String message;
}

abstract class Device {
  /// Maestro の --device に渡す識別子
  String get id;
  Future<void> build(int serverPort);
  Future<void> start();
  Future<void> install();
  Future<void> stop();
}

class AndroidDevice implements Device {
  AndroidDevice(this.results);

  final Directory results;
  final avd = Platform.environment['OKLOOM_ANDROID_AVD'] ?? 'okloom-mobile';
  int? _port;
  Process? _emulator;

  @override
  String get id => 'emulator-$_port';

  @override
  Future<void> build(int serverPort) async {
    // エミュレーターからは、手元の機械のループバックが 10.0.2.2 に見える
    await mustRun('flutter', [
      'build',
      'apk',
      '--debug',
      '--dart-define=SYNC_URL=http://10.0.2.2:$serverPort',
    ]);
  }

  @override
  Future<void> start() async {
    _port = await _freePort();
    // 毎回まっさらな端末にする。-read-only は、AVD に書かず（前の回の権限やデータを持ち越さない）、
    // 同じ AVD のエミュレーターをほかの E2E と同時に動かせる
    final emulator = await Process.start('emulator', [
      '-avd',
      avd,
      '-port',
      '$_port',
      '-read-only',
      '-no-snapshot',
      '-no-window',
      '-no-audio',
      '-no-boot-anim',
      '-gpu',
      'swiftshader_indirect',
    ], runInShell: Platform.isWindows);
    _emulator = emulator;
    int? exited;
    unawaited(emulator.exitCode.then((code) => exited = code));
    final log = File('${results.path}/device.log').openWrite();
    unawaited(emulator.stdout.pipe(log));
    unawaited(emulator.stderr.drain<void>());
    stdout.writeln('エミュレーター $avd を $id で起動しました。起動しきるのを待ちます');

    final booted = await waitFor(() async {
      if (exited != null) {
        throw E2eFailure(
          'エミュレーターが終了コード $exited で終わりました（${results.path}/device.log）',
        );
      }
      final result = await Process.run('adb', [
        '-s',
        id,
        'shell',
        'getprop',
        'sys.boot_completed',
      ], runInShell: Platform.isWindows);
      return result.exitCode == 0 && '${result.stdout}'.trim() == '1';
    });
    if (!booted) {
      throw E2eFailure('エミュレーターが ${bootLimit.inMinutes} 分で起動しきりませんでした');
    }
    // 画面の動きを止め、操作と待ちを安定させる
    for (final key in [
      'window_animation_scale',
      'transition_animation_scale',
      'animator_duration_scale',
    ]) {
      await capture('adb', [
        '-s',
        id,
        'shell',
        'settings',
        'put',
        'global',
        key,
        '0',
      ]);
    }
  }

  @override
  Future<void> install() async {
    await mustRun('adb', [
      '-s',
      id,
      'install',
      '-r',
      'build/app/outputs/flutter-apk/app-debug.apk',
    ]);
  }

  @override
  Future<void> stop() async {
    final emulator = _emulator;
    if (emulator == null) return;
    await Process.run('adb', [
      '-s',
      id,
      'emu',
      'kill',
    ], runInShell: Platform.isWindows);
    final code = await emulator.exitCode
        .then<int?>((code) => code)
        .timeout(const Duration(minutes: 1), onTimeout: () => null);
    if (code == null) emulator.kill(ProcessSignal.sigkill);
  }

  /// adb に見えていないエミュレーターのポート（5554 から 5682 の偶数）。同時に動く E2E とぶつかりにくいよう、
  /// プロセス ID で始める場所をずらす。OKLOOM_ANDROID_EMULATOR_PORT があればそれを使う
  Future<int> _freePort() async {
    final fixed = Platform.environment['OKLOOM_ANDROID_EMULATOR_PORT'];
    if (fixed != null) return int.parse(fixed);
    final devices = await capture('adb', ['devices']);
    const count = 64;
    for (var i = 0; i < count; i++) {
      final port = 5554 + 2 * ((pid + i) % count);
      if (!devices.contains('emulator-$port')) return port;
    }
    throw E2eFailure('空いているエミュレーターのポートがありません');
  }
}

class IosDevice implements Device {
  String? _udid;

  @override
  String get id => _udid!;

  @override
  Future<void> start() async {
    final runtime =
        Platform.environment['OKLOOM_IOS_RUNTIME'] ??
        await _latest(
          'runtimes',
          (item) => item['platform'] == 'iOS' && item['isAvailable'] == true,
        );
    final deviceType =
        Platform.environment['OKLOOM_IOS_DEVICE_TYPE'] ??
        await _latest(
          'devicetypes',
          (item) => item['productFamily'] == 'iPhone',
        );
    final udid = (await capture('xcrun', [
      'simctl',
      'create',
      'okloom-e2e-$pid',
      deviceType,
      runtime,
    ])).trim();
    _udid = udid;
    stdout.writeln('シミュレーター $udid（$deviceType・$runtime）を作りました。起動しきるのを待ちます');
    // bootstatus -b は、起動してから起動しきるまで待って終わる
    final code = await run('xcrun', [
      'simctl',
      'bootstatus',
      udid,
      '-b',
    ]).timeout(bootLimit, onTimeout: () => -1);
    if (code != 0) throw E2eFailure('シミュレーターが起動しきりませんでした（終了コード $code）');
  }

  @override
  Future<void> build(int serverPort) async {
    // シミュレーターは、手元の機械のループバックをそのまま使う
    await mustRun('flutter', [
      'build',
      'ios',
      '--simulator',
      '--debug',
      '--dart-define=SYNC_URL=http://127.0.0.1:$serverPort',
    ]);
  }

  @override
  Future<void> install() async {
    await mustRun('xcrun', [
      'simctl',
      'install',
      id,
      'build/ios/iphonesimulator/Runner.app',
    ]);
  }

  @override
  Future<void> stop() async {
    final udid = _udid;
    if (udid == null) return;
    await Process.run('xcrun', ['simctl', 'shutdown', udid]);
    await Process.run('xcrun', ['simctl', 'delete', udid]);
  }

  /// simctl の一覧のうち、条件に合う最後のもの（一覧は古い順に並ぶ）の識別子
  Future<String> _latest(
    String kind,
    bool Function(Map<String, Object?>) test,
  ) async {
    final decoded = jsonDecode(
      await capture('xcrun', ['simctl', 'list', kind, '-j']),
    );
    final items = [
      for (final item in (decoded as Map<String, Object?>)[kind]! as List)
        if (item is Map<String, Object?> && test(item)) item,
    ];
    if (items.isEmpty) throw E2eFailure('simctl の $kind に使えるものがありません');
    return items.last['identifier']! as String;
  }
}

/// 出力をそのまま流して動かし、終了コードを返す
Future<int> run(
  String command,
  List<String> args, {
  Map<String, String>? environment,
}) async {
  stdout.writeln('\$ $command ${args.join(' ')}');
  final process = await Process.start(
    command,
    args,
    environment: environment,
    mode: ProcessStartMode.inheritStdio,
    runInShell: Platform.isWindows,
  );
  return process.exitCode;
}

Future<void> mustRun(String command, List<String> args) async {
  final code = await run(command, args);
  if (code != 0) {
    throw E2eFailure('$command ${args.first} が終了コード $code で終わりました');
  }
}

/// 動かして標準出力を返す。落ちたら E2eFailure
Future<String> capture(String command, List<String> args) async {
  final result = await Process.run(
    command,
    args,
    runInShell: Platform.isWindows,
  );
  if (result.exitCode != 0) {
    throw E2eFailure(
      '$command ${args.join(' ')} が終了コード ${result.exitCode} で終わりました: ${result.stderr}',
    );
  }
  return '${result.stdout}';
}

/// 状態が整うまで確かめ直す。上限を過ぎたら false
Future<bool> waitFor(Future<bool> Function() ready) async {
  final deadline = DateTime.now().add(bootLimit);
  while (DateTime.now().isBefore(deadline)) {
    if (await ready()) return true;
    await Future<void>.delayed(const Duration(seconds: 2));
  }
  return false;
}
