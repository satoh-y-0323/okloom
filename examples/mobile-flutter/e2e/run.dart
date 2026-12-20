// スマホの E2E：dart run e2e/run.dart <android|ios>
//
// 1 回の中で、同期のサーバーを起動し、エミュレーター（Android）かシミュレーター（iOS）を
// 新しく起動して起動しきるのを待ち、アプリをビルドして入れ、Maestro のフロー（e2e/flows/）を動かし、
// 最後に端末を止める。証拠は e2e-results/<OS>/ に書く：
//   junit.xml           Maestro の結果
//   maestro/            フローが撮ったスクリーンショットと、Maestro の操作の記録
//   server-state.json   終わったときの同期のサーバーの状態
//   maestro-output.txt  Maestro の出力
//   adb-disconnect.txt  Maestro の間に adb のつながりが切れて、落ちたフローだけを動かし直したとき（Android）の、
//                       切断の行と動かし直した結果。動かし直した回の記録は junit-rerun.xml・maestro-rerun/・
//                       maestro-output-rerun.txt（ルートの docs/decisions.md「M7 #313」）
//   driver-startup-timeout.txt  Maestro のドライバーの準備が上限に当たって止まったときの、上限と経った時間
//   device.log          端末の起動の出力（Android。標準エラーは device-stderr.log）
//   logcat.txt          起動から止めるまでの端末のログ（Android。エミュレーターが adb を通さずに書くので、
//                       adb のつながりが切れても残る。カーネルの出力は device.log に出る）
//   host-load.txt       手元の機械の負荷（Android は 1 秒ごと。Linux は vmstat、macOS は vm_stat。
//                       iOS は 10 秒ごとの top。CPU・メモリと CPU を多く使うプロセス）
//   host-log.txt        手元の macOS のログのうち、シミュレーターの描画（SimMetalHost）・プロセスの起動と
//                       コード署名の確かめ・カーネルのもの（iOS。落ちたときだけ、シミュレーターを作ってから
//                       の分を読み出す。ルートの docs/decisions.md「M7 #262」）
//   apsd.txt            シミュレーターの中のプッシュの部品（apsd）を止めた結果（iOS）
//   diagnosis.txt       落ちたときの端末の状態（Android はプロセス・adb の見え方・各ログの末尾。iOS は起動ごとの
//                       シェーダーのコンパイラーの遅れ・Maestro のドライバーの応答と止まったか・手元の機械の
//                       状態・各ログの末尾）。同じ内容を標準エラーにも出す（一時的な場所で動かす検証ゲートの
//                       失敗の文にも残るように）
//
// 端末を起動したままにしないのは、検証ゲートがコマンドの終わりと出力の閉じで次へ進み、
// 残ったプロセスを片付けるため（ルートの docs/decisions.md「M7 #235」）。
//
// 環境変数：
//   OKLOOM_ANDROID_AVD            使う AVD（既定 okloom-mobile）
//   OKLOOM_ANDROID_EMULATOR_PORT  エミュレーターのポート（既定は空いているもの）
//   OKLOOM_IOS_DEVICE_TYPE        シミュレーターの機種の識別子（既定はランタイムで動かせるいちばん新しい iPhone）
//   OKLOOM_IOS_RUNTIME            iOS のランタイムの識別子（既定はいちばん新しく、動かせる機種がいちばん多いもの）
//   MAESTRO_DRIVER_STARTUP_TIMEOUT  Maestro がドライバーの準備を待つ上限（ミリ秒。既定 600000）
//   OKLOOM_MOBILE_E2E_KEEP        あれば、終わったときに証拠（e2e-results/<OS>/）と adb のサーバーのログを
//                                 このディレクトリの下の 1 回ごとのディレクトリに写す。一時的な場所で動かす
//                                 検証ゲートと init の E2E の記録を CI に残すため（ルートの docs/decisions.md「M7 #259」）
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'ios_diagnosis.dart';
import 'sync_server.dart';

const appId = 'dev.okloom.okloomTodo';

/// 端末が起動しきるのを待つ上限。止まったときに抜け出すためだけのもの
const bootLimit = Duration(minutes: 10);

/// アプリが同期のサーバーにつなぐ・応答を待つ上限（秒）。アプリの既定（10 秒）は、遅い機械（CI の macOS）が
/// 止まりがちな間に来て、届いたはずの送信を「未送信」と判定した。E2E の「通信が切れたとき」はサーバーが
/// すぐにつながりを切るのでこの上限を待たず、ここでは止まったときに抜け出すためだけに使う
/// （ルートの docs/decisions.md「M7 #235」）
const syncTimeoutSeconds = 120;

/// Maestro が端末の中のドライバー（iOS は XCTest）の準備を待つ上限（ミリ秒）。準備ができればその時点で進む。
/// Maestro の既定の値は、遅い機械（CI の macOS）の普通の遅さで落ちるので、止まったときに抜け出すための安全の
/// 上限として渡す。環境変数 MAESTRO_DRIVER_STARTUP_TIMEOUT で上書きできる（ルートの docs/decisions.md「M7 #235」）
const driverStartupLimitMs = 600000;

/// Maestro が、ドライバーの準備が上限までに終わらなかったときに出す文
final driverTimeoutPattern = RegExp(
  r'driver not ready in time',
  caseSensitive: false,
);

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
  final Device device = os == 'android'
      ? AndroidDevice(results)
      : IosDevice(results);
  var code = 1;
  try {
    // ビルドは端末が要らないので先にする（ビルドと端末を同時に動かさず、メモリの少ない機械でも動かす）
    await device.build(server.port);
    await device.start();
    await device.install();
    List<String> maestroArgs(List<String> flows, String suffix) => [
      '--device',
      device.id,
      'test',
      ...flows,
      '--format',
      'junit',
      '--output',
      '${results.path}/junit$suffix.xml',
      '--test-output-dir',
      '${results.path}/maestro$suffix',
      '--debug-output',
      '${results.path}/maestro$suffix/debug',
      '-e',
      'SERVER=http://127.0.0.1:${server.port}',
      '-e',
      'APP_ID=$appId',
    ];
    final mark = device.connectionMark();
    code = await runMaestro(results, maestroArgs(['e2e/flows'], ''));
    if (code != 0) {
      code = await rerunAfterConnectionLoss(
        results,
        device,
        mark,
        code,
        (flows) => runMaestro(
          results,
          maestroArgs(flows, '-rerun'),
          output: 'maestro-output-rerun.txt',
        ),
      );
    }
  } on E2eFailure catch (failure) {
    stderr.writeln('E2E を動かせませんでした: ${failure.message}');
    code = 1;
  } finally {
    if (code != 0) await device.diagnose();
    File('${results.path}/server-state.json').writeAsStringSync(
      '${const JsonEncoder.withIndent('  ').convert(server.state())}\n',
    );
    await device.stop();
    await server.close();
  }
  await keepResults(results, code);
  exit(code);
}

/// OKLOOM_MOBILE_E2E_KEEP があれば、証拠と adb のサーバーのログを、その下の 1 回ごとのディレクトリ
/// （`<OS>-<時刻>-<プロセス ID>-<成否>`）に写す。写せなくても E2E の結果は変えない
Future<void> keepResults(Directory results, int code) async {
  final keep = Platform.environment['OKLOOM_MOBILE_E2E_KEEP'];
  if (keep == null || keep.isEmpty) return;
  final stamp = DateTime.now().toUtc().toIso8601String().replaceAll(
    RegExp(r'[:.]'),
    '-',
  );
  final name = results.uri.pathSegments.where((s) => s.isNotEmpty).last;
  final target = Directory(
    '$keep/$name-$stamp-$pid-${code == 0 ? 'pass' : 'fail'}',
  );
  try {
    copyDirectory(results, target);
    if (!Platform.isWindows) {
      final uid = '${(await Process.run('id', ['-u'])).stdout}'.trim();
      final tmp = Platform.environment['TMPDIR'] ?? '/tmp';
      final log = File('$tmp/adb.$uid.log');
      if (log.existsSync()) log.copySync('${target.path}/adb-server.log');
    }
    File('${target.path}/where.txt')
        .writeAsStringSync('動かした場所: ${Directory.current.path}\n終了コード: $code\n');
    stdout.writeln('証拠を ${target.path} に写しました');
  } on FileSystemException catch (error) {
    stderr.writeln('証拠を ${target.path} に写せませんでした: ${error.message}');
  }
}

void copyDirectory(Directory from, Directory to) {
  to.createSync(recursive: true);
  for (final entity in from.listSync(followLinks: false)) {
    final name = entity.uri.pathSegments.where((s) => s.isNotEmpty).last;
    if (entity is Directory) {
      copyDirectory(entity, Directory('${to.path}/$name'));
    } else if (entity is File) {
      entity.copySync('${to.path}/$name');
    }
  }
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

  /// 落ちたときの端末の状態を、証拠と標準エラーに残す（止める前に呼ぶ）
  Future<void> diagnose();

  /// Maestro を動かす前の印。この後に端末とのつながりが切れたかを connectionLosses で確かめる
  int connectionMark();

  /// 印の後に、端末とのつながりが切れた出来事（端末のログの行）。数えない OS は空
  List<String> connectionLosses(int mark);

  /// つながりが戻り、端末が使える状態になるのを待つ。上限を過ぎたら E2eFailure
  Future<void> waitConnected();
}

/// Maestro が落ちたとき、Maestro の間に端末とのつながり（adb）が切れていたら、つながりが戻るのを
/// 待って、落ちたフローだけを 1 回動かし直す。切れていなければ（アプリの不具合・わざと壊した変更）
/// 動かし直さず、落ちたままにする。CI のエミュレーターは、画面を撮る・アプリのデータを消す操作の
/// 途中で、まれ（起動の約 0.7%）に adb のつながりを切り、約 0.6 秒でつなぎ直す。その間の Maestro の
/// 呼び出しが device offline で落ちる。エミュレーターの中の理由は決められなかったので、切断という
/// 環境の出来事で決める（ルートの docs/decisions.md「M7 #313」）。
/// 動かし直したことと切断の行は adb-disconnect.txt と出力に残す
Future<int> rerunAfterConnectionLoss(
  Directory results,
  Device device,
  int mark,
  int code,
  Future<int> Function(List<String> flows) rerun,
) async {
  final losses = device.connectionLosses(mark);
  if (losses.isEmpty) return code;
  final flows = failedFlows(File('${results.path}/junit.xml'));
  final report = StringBuffer()
    ..writeln('Maestro の間に、端末（${device.id}）とのつながりが切れました（端末のログ）:')
    ..writeln(losses.join('\n'));
  void write() {
    File('${results.path}/adb-disconnect.txt').writeAsStringSync('$report');
    stderr.write(report);
  }

  if (flows.isEmpty) {
    report.writeln('落ちたフローを junit.xml から読めないので、動かし直しません');
    write();
    return code;
  }
  report
    ..writeln('つながりが戻るのを待って、落ちたフローだけを 1 回動かし直します: ${flows.join(' ')}')
    ..writeln('（結果は junit-rerun.xml・maestro-rerun/・maestro-output-rerun.txt）');
  write();
  await device.waitConnected();
  final rerunCode = await rerun(flows);
  report.writeln('動かし直した結果: 終了コード $rerunCode');
  write();
  return rerunCode;
}

/// junit.xml の中の、通らなかったフローのファイル。読めなければ空
List<String> failedFlows(File junit) {
  if (!junit.existsSync()) return const [];
  final text = junit.readAsStringSync();
  final files = <String>[];
  for (final tag in RegExp(r'<testcase\b[^>]*>').allMatches(text)) {
    final attrs = <String, String>{};
    for (final attr in RegExp(r'(\w+)="([^"]*)"').allMatches(tag.group(0)!)) {
      attrs[attr.group(1)!] = attr.group(2)!;
    }
    final file = attrs['file'];
    if (file != null && attrs['status'] != 'SUCCESS') files.add(file);
  }
  return files;
}

/// 端末の adbd がホストとのつながりを失った行（例：`adbd    : host-17: connection terminated: write failed`）
final adbdConnectionLost = RegExp(r'adbd\s*: host-\d+: connection terminated');

class AndroidDevice implements Device {
  AndroidDevice(this.results);

  final Directory results;
  final avd = Platform.environment['OKLOOM_ANDROID_AVD'] ?? 'okloom-mobile';
  int? _port;
  Process? _emulator;
  int? _emulatorExit;
  Recorder? _loadRecorder;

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
      '--dart-define=SYNC_TIMEOUT_SECONDS=$syncTimeoutSeconds',
    ]);
  }

  @override
  Future<void> start() async {
    _port = await _freePort();
    // 毎回まっさらな端末にする。-read-only は、AVD に書かず（前の回の権限やデータを持ち越さない）、
    // 同じ AVD のエミュレーターをほかの E2E と同時に動かせる。
    // 端末のログ（-logcat-output。重さはすべて）とカーネルの出力（-show-kernel）は、エミュレーターが
    // adb を通さずに書く。adb で端末のログを流さないのは、起動しきった直後に起動からたまったログを
    // adb で流し始めると、その直後に adb のつながりが切れることがあるため（ルートの docs/decisions.md「M7 #259」）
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
      '-logcat',
      '*:v',
      '-logcat-output',
      '${results.path}/logcat.txt',
      '-show-kernel',
    ], runInShell: Platform.isWindows);
    _emulator = emulator;
    // 負荷の記録は、止める処理（stop）が必ず止められるよう、エミュレーターを起動できた後に始める。
    // adb のつながりが切れた時刻と負荷を突き合わせるため（ルートの docs/decisions.md「M7 #259」）
    _loadRecorder = await Recorder.start(
      Platform.isLinux
          ? ['vmstat', '-n', '-t', '1']
          : Platform.isMacOS
          ? ['vm_stat', '1']
          : null,
      File('${results.path}/host-load.txt'),
    );
    unawaited(emulator.exitCode.then((code) => _emulatorExit = code));
    final log = File('${results.path}/device.log').openWrite();
    unawaited(emulator.stdout.pipe(log));
    // 標準エラーも、落ちたときの原因を調べる証拠に残す
    unawaited(
      emulator.stderr.pipe(
        File('${results.path}/device-stderr.log').openWrite(),
      ),
    );
    stdout.writeln('エミュレーター $avd を $id で起動しました。起動しきるのを待ちます');

    final booted = await waitFor(() async {
      final exited = _emulatorExit;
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
    // OS の画面（権限のダイアログなど）の言語は、手元の機械によらず英語（en-US）でなければならない。
    // エミュレーターの -change-locale は、起動しきった後に Android の実行環境を起動し直し、その間の
    // インストールが落ちる（docs/decisions.md「M7 #235」）ので使わず、端末の言語を確かめる
    final locale = await _locale();
    if (locale != 'en-US') {
      throw E2eFailure(
        'エミュレーターの言語が en-US ではありません（$locale）。AVD $avd の言語を en-US にするか、'
        'e2e/setup.sh で作り直してください',
      );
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

  /// 端末の言語。利用者が決めた言語（persist.sys.locale）がなければ、システムイメージの既定
  Future<String> _locale() async {
    for (final key in ['persist.sys.locale', 'ro.product.locale']) {
      final value = (await capture('adb', [
        '-s',
        id,
        'shell',
        'getprop',
        key,
      ])).trim();
      if (value.isNotEmpty) return value;
    }
    return '';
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

  /// 端末のログ（logcat.txt）の長さ。エミュレーターが adb を通さずに書くので、adb のつながりが切れた
  /// 出来事も残る
  File get _logcat => File('${results.path}/logcat.txt');

  @override
  int connectionMark() => _logcat.existsSync() ? _logcat.lengthSync() : 0;

  @override
  List<String> connectionLosses(int mark) {
    if (!_logcat.existsSync()) return const [];
    final bytes = _logcat.readAsBytesSync();
    if (bytes.length <= mark) return const [];
    final text = utf8.decode(bytes.sublist(mark), allowMalformed: true);
    return [
      for (final line in const LineSplitter().convert(text))
        if (adbdConnectionLost.hasMatch(line)) line,
    ];
  }

  @override
  Future<void> waitConnected() async {
    final back = await waitFor(() async {
      final exited = _emulatorExit;
      if (exited != null) {
        throw E2eFailure(
          'エミュレーターが終了コード $exited で終わりました（${results.path}/device.log）',
        );
      }
      final state = await Process.run('adb', [
        '-s',
        id,
        'get-state',
      ], runInShell: Platform.isWindows);
      if (state.exitCode != 0 || '${state.stdout}'.trim() != 'device') {
        return false;
      }
      final booted = await Process.run('adb', [
        '-s',
        id,
        'shell',
        'getprop',
        'sys.boot_completed',
      ], runInShell: Platform.isWindows);
      return booted.exitCode == 0 && '${booted.stdout}'.trim() == '1';
    });
    if (!back) {
      throw E2eFailure('adb のつながりが ${bootLimit.inMinutes} 分で戻りませんでした');
    }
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
    // 負荷の記録は自分では終わらないので止める
    await _loadRecorder?.stop();
  }

  @override
  Future<void> diagnose() async {
    if (_emulator == null) return;
    final exited = _emulatorExit;
    final adbDevices = await Process.run('adb', [
      'devices',
      '-l',
    ], runInShell: Platform.isWindows);
    // adb のサーバーのログ（Linux・macOS は一時ディレクトリの adb.<ユーザー ID>.log）
    final uid = Platform.isWindows
        ? ''
        : '${(await Process.run('id', ['-u'])).stdout}'.trim();
    final tmp = Platform.environment['TMPDIR'] ?? '/tmp';
    final host = await hostLoad();
    final text = StringBuffer()
      ..writeln('--- 落ちたときの端末の状態（$id）---')
      ..writeln(
        exited == null
            ? 'エミュレーターのプロセス: 動いている'
            : 'エミュレーターのプロセス: 終了コード $exited で終わっていた',
      )
      ..writeln('adb devices -l:')
      ..write(adbDevices.stdout)
      ..write(adbDevices.stderr);
    text
      ..writeln('手元の機械の負荷（CPU とメモリ・CPU を多く使うプロセス）:')
      ..writeln(host);
    for (final (name, path) in [
      ('エミュレーターの標準エラー', '${results.path}/device-stderr.log'),
      ('エミュレーターの出力', '${results.path}/device.log'),
      ('端末のログ（エミュレーターが書く。adb を通らない）', '${results.path}/logcat.txt'),
      ('手元の機械の負荷（1 秒ごと）', '${results.path}/host-load.txt'),
      if (uid.isNotEmpty) ('adb のサーバーのログ', '$tmp/adb.$uid.log'),
    ]) {
      text.writeln('$name の末尾（$path）:');
      text.writeln(tail(File(path), 30));
    }
    File('${results.path}/diagnosis.txt').writeAsStringSync('$text');
    stderr.write(text);
  }

  /// adb に見えていないエミュレーターのポート（5554 から 5584 の偶数）。同時に動く E2E とぶつかりにくいよう、
  /// プロセス ID で始める場所をずらす。OKLOOM_ANDROID_EMULATOR_PORT があればそれを使う。
  /// 5584 より上は、エミュレーター自身が「adb のポートが推奨の範囲 [5555,5586] の外で、ADB が正しく
  /// 動かないことがある」と警告し、CI で途中から adb に端末が見えなくなった（docs/decisions.md「M7 #235」）
  Future<int> _freePort() async {
    final fixed = Platform.environment['OKLOOM_ANDROID_EMULATOR_PORT'];
    if (fixed != null) return int.parse(fixed);
    final devices = await capture('adb', ['devices']);
    const count = 16;
    for (var i = 0; i < count; i++) {
      final port = 5554 + 2 * ((pid + i) % count);
      if (!devices.contains('emulator-$port')) return port;
    }
    throw E2eFailure('空いているエミュレーターのポートがありません');
  }
}

class IosDevice implements Device {
  IosDevice(this.results);

  final Directory results;
  String? _udid;
  final _recorders = <Recorder>[];

  /// 記録を始めた時刻。落ちたときに手元の macOS のログをここから読み出す
  DateTime? _started;

  /// 手元の macOS のログのうち、残すもの。シミュレーターの中のプロセスのログは Maestro の記録（maestro/ の
  /// logs/）に残るので除き、描画を受け持つ SimMetalHost・CoreSimulator・プロセスの起動（launchd）・コード署名の
  /// 確かめ（taskgated・amfid・syspolicyd）・クラッシュの記録・カーネル（通信の行を除く）を残す。
  /// シミュレーターの部品が止まった間に手元で何が起きていたかを、次に落ちたときに決めるため
  /// （ルートの docs/decisions.md「M7 #262」）
  static const hostLogPredicate =
      'process IN {"SimMetalHost", "com.apple.CoreSimulator.CoreSimulatorService", '
      '"launchd", "taskgated", "amfid", "syspolicyd", "XprotectService", '
      '"ReportCrashService"} OR (process == "kernel" AND NOT eventMessage CONTAINS "tcp")';

  // シミュレーターは adb のようなつながりを持たないので、切断を数えず、動かし直さない
  @override
  int connectionMark() => 0;

  @override
  List<String> connectionLosses(int mark) => const [];

  @override
  Future<void> waitConnected() async {}

  @override
  Future<void> diagnose() async {
    await _saveHostLog();
    final text = StringBuffer()
      ..writeln('--- 落ちたときの端末と手元の機械の状態（${_udid ?? 'シミュレーターなし'}）---')
      ..write(await summarizeIosRun(Directory('${results.path}/maestro')))
      ..writeln('手元の機械の負荷（CPU とメモリ・CPU を多く使うプロセス）:')
      ..writeln(await hostLoad());
    // シミュレーターの部品が残っているか・止まっているか（STAT の U は待ちで止まっている）
    try {
      final ps = await Process.run('ps', ['-Ao', 'pid,stat,etime,pcpu,comm']);
      // comm は実行ファイルの場所の全体なので、名前だけにする
      final parts = const LineSplitter()
          .convert('${ps.stdout}')
          .map((line) => line.replaceFirst(RegExp(r'/.*/'), ''))
          .where(
            (line) => RegExp(
              r'MTLCompilerService|SimMetalHost|SpringBoard|testmanagerd|launchd_sim|maestro-driver',
            ).hasMatch(line),
          );
      text
        ..writeln('シミュレーターの部品のプロセス（pid stat etime pcpu comm）:')
        ..writeln(parts.isEmpty ? '（ありません）' : parts.join('\n'));
    } on ProcessException catch (error) {
      text.writeln('（ps を動かせません: ${error.message}）');
    }
    for (final (name, path) in [
      ('手元の機械の負荷（2 秒ごと）', '${results.path}/host-load.txt'),
      ('手元の macOS のログ', '${results.path}/host-log.txt'),
    ]) {
      text.writeln('$name の末尾（$path）:');
      text.writeln(tail(File(path), 30));
    }
    File('${results.path}/diagnosis.txt').writeAsStringSync('$text');
    stderr.write(text);
  }

  /// 手元の macOS のログのうち残すもの（[hostLogPredicate]）を、記録を始めた時刻から読み出して
  /// host-log.txt に書く。流し続ける（log stream）と、ログを配る処理が CPU を使い続けるので、落ちたときだけ
  /// 保存されたログから読む（ルートの docs/decisions.md「M7 #262」）
  Future<void> _saveHostLog() async {
    final started = _started;
    if (!Platform.isMacOS || started == null) return;
    final file = File('${results.path}/host-log.txt');
    final args = [
      'show',
      '--style',
      'compact',
      '--start',
      _logTime(started),
      '--predicate',
      hostLogPredicate,
    ];
    const encoding = Utf8Codec(allowMalformed: true);
    try {
      final result = await Process.run(
        '/usr/bin/log',
        args,
        stdoutEncoding: encoding,
      );
      file.writeAsStringSync('${result.stdout}${result.stderr}');
    } on ProcessException catch (error) {
      file.writeAsStringSync('（log を動かせません: ${error.message}）\n');
    }
  }

  /// `log show --start` の時刻（手元の時間帯の `YYYY-MM-DD HH:MM:SS`）
  static String _logTime(DateTime time) {
    final local = time.toLocal();
    String two(int n) => n.toString().padLeft(2, '0');
    return '${local.year}-${two(local.month)}-${two(local.day)} '
        '${two(local.hour)}:${two(local.minute)}:${two(local.second)}';
  }

  @override
  String get id => _udid!;

  @override
  Future<void> start() async {
    // 手元の機械の負荷を、シミュレーターを起動する前から止めるまで 10 秒ごとに書き続ける。手元の macOS の
    // ログは、落ちたときだけ、この時刻から読み出す（ルートの docs/decisions.md「M7 #262」）
    _started = DateTime.now();
    final recorder = await Recorder.start(
      Platform.isMacOS
          ? [
              'top',
              '-l',
              '0',
              '-s',
              '10',
              '-n',
              '10',
              '-o',
              'cpu',
              '-stats',
              'pid,command,cpu,state,time',
            ]
          : null,
      File('${results.path}/host-load.txt'),
    );
    if (recorder != null) _recorders.add(recorder);
    final (runtime, deviceType) = await _pickDevice();
    final udid = (await capture('xcrun', [
      'simctl',
      'create',
      'okloom-e2e-$pid',
      deviceType,
      runtime,
    ])).trim();
    _udid = udid;
    // OS の画面（権限のダイアログなど）の言語と地域を、手元の機械によらず英語（en_US）にする。
    // 起動の前に、端末のデータの置き場所の全体の設定に書く。作った直後の書き込みは、端末の
    // データの用意と重なって残らないことがあるので、起動の後に実際の値を確かめ、違えば端末の
    // 中で書き直して起動し直す
    final preferences =
        '${Platform.environment['HOME']}/Library/Developer/CoreSimulator/Devices/$udid'
        '/data/Library/Preferences/.GlobalPreferences';
    Directory(File(preferences).parent.path).createSync(recursive: true);
    for (final args in _localeSettings) {
      await capture('defaults', ['write', preferences, ...args]);
    }
    stdout.writeln('シミュレーター $udid（$deviceType・$runtime）を作りました。起動しきるのを待ちます');
    await _boot(udid);
    if (!await _hasLocale(udid)) await _resetLocale(udid);
    await _stopPush(udid);
  }

  /// 端末の中で言語と地域を書き直して起動し直す
  Future<void> _resetLocale(String udid) async {
    stdout.writeln('端末の言語が en_US になっていないので、書き直して起動し直します');
    for (final args in _localeSettings) {
      await capture('xcrun', [
        'simctl',
        'spawn',
        udid,
        'defaults',
        'write',
        '-g',
        ...args,
      ]);
    }
    await capture('xcrun', ['simctl', 'shutdown', udid]);
    await _boot(udid);
    if (!await _hasLocale(udid)) {
      throw E2eFailure('シミュレーターの言語を en_US にできませんでした');
    }
  }

  /// シミュレーターの中のプッシュの部品（apsd）を止める。CI の macOS のランナー（仮想機械）では端末の身元が
  /// 取れず、apsd は Apple のプッシュのサーバーに 1 秒に何回もつないでは切られるのをジョブの間ずっと繰り返し、
  /// TLS の握手と大量のログ（それを配る diagnosticd と Maestro の log stream）で、CPU 3 個のランナーを混ませて
  /// いた。混んだランナーでは、シェーダーのコンパイラーのプロセスが 2 分以上起動しない（ルートの
  /// docs/decisions.md「M7 #262」）。フローは端末の中だけの通知を使い、apsd は要らない。止められなくても
  /// E2E は続け、結果を apsd.txt と標準出力に残す
  Future<void> _stopPush(String udid) async {
    const label = 'com.apple.apsd';
    final text = StringBuffer();
    for (final args in [
      ['disable', 'system/$label'],
      ['bootout', 'system/$label'],
      ['list'],
    ]) {
      final result = await Process.run('xcrun', [
        'simctl',
        'spawn',
        udid,
        'launchctl',
        ...args,
      ]);
      // 一覧は apsd の行（PID・終わり方・名前。動いていなければ PID は -）だけを残す
      final lines = const LineSplitter().convert(
        '${result.stdout}${result.stderr}',
      );
      final out = args.first == 'list'
          ? lines.where((line) => line.endsWith(label))
          : lines;
      text.writeln('\$ launchctl ${args.join(' ')}（終了コード ${result.exitCode}）');
      for (final line in out) {
        text.writeln(line);
      }
    }
    final listed = text.toString().split('launchctl list').last;
    final running = RegExp(r'^\d+\s', multiLine: true).hasMatch(listed);
    text.writeln(running ? 'apsd は動いたままです' : 'apsd は動いていません（止めました）');
    File('${results.path}/apsd.txt').writeAsStringSync('$text');
    stdout.write(text);
  }

  static const _localeSettings = [
    ['AppleLanguages', '-array', 'en'],
    ['AppleLocale', '-string', 'en_US'],
  ];

  /// 起動して、起動しきるまで待つ（bootstatus -b は、起動してから起動しきるまで待って終わる）
  Future<void> _boot(String udid) async {
    final code = await run('xcrun', [
      'simctl',
      'bootstatus',
      udid,
      '-b',
    ]).timeout(bootLimit, onTimeout: () => -1);
    if (code != 0) throw E2eFailure('シミュレーターが起動しきりませんでした（終了コード $code）');
  }

  /// 起動した端末の全体の設定の言語と地域が、英語（en_US）か
  Future<bool> _hasLocale(String udid) async {
    // まだ書かれていないキーは、読むと落ちる。そのときは空とする
    Future<String> read(String key) async {
      final result = await Process.run('xcrun', [
        'simctl',
        'spawn',
        udid,
        'defaults',
        'read',
        '-g',
        key,
      ]);
      return result.exitCode == 0 ? '${result.stdout}'.trim() : '';
    }

    final locale = await read('AppleLocale');
    final languages = await read('AppleLanguages');
    stdout.writeln(
      '端末の地域：$locale、言語：${languages.replaceAll(RegExp(r'\s+'), ' ')}',
    );
    // 最初の言語が英語（en か en-US などの地域付き）なら、OS の画面は英語で出る
    return locale == 'en_US' &&
        RegExp(r'^\(\s*"?en(-[A-Za-z]+)?"?\s*[,)]').hasMatch(languages);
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
      '--dart-define=SYNC_TIMEOUT_SECONDS=$syncTimeoutSeconds',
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
    if (udid != null) {
      await Process.run('xcrun', ['simctl', 'shutdown', udid]);
      await Process.run('xcrun', ['simctl', 'delete', udid]);
    }
    // 記録は自分では終わらないので止める
    for (final recorder in _recorders) {
      await recorder.stop();
    }
  }

  /// 使う iOS のランタイムと機種。ランタイムは、使える iOS のうち版がいちばん新しく、動かせる機種がいちばん多いもの
  /// （特定の機種だけのランタイムを避ける）。機種は、そのランタイムで動かせる iPhone のうち、simctl の機種の一覧で
  /// いちばん後ろ（新しい）もの。環境変数で決め打ちもできる
  Future<(String, String)> _pickDevice() async {
    final runtimes = [
      for (final item in await _list('runtimes'))
        if (item['platform'] == 'iOS' && item['isAvailable'] == true) item,
    ];
    final fixedRuntime = Platform.environment['OKLOOM_IOS_RUNTIME'];
    Map<String, Object?>? runtime;
    for (final item in runtimes) {
      if (fixedRuntime != null) {
        if (item['identifier'] == fixedRuntime) runtime = item;
        continue;
      }
      if (runtime == null || _better(item, runtime)) runtime = item;
    }
    if (runtime == null) throw E2eFailure('使える iOS のシミュレーターのランタイムがありません');
    final fixedType = Platform.environment['OKLOOM_IOS_DEVICE_TYPE'];
    if (fixedType != null) return (runtime['identifier']! as String, fixedType);
    final supported = {
      for (final type in runtime['supportedDeviceTypes'] as List? ?? const [])
        if (type is Map && '${type['name']}'.startsWith('iPhone'))
          type['identifier'],
    };
    String? deviceType;
    for (final type in await _list('devicetypes')) {
      if (supported.contains(type['identifier'])) {
        deviceType = type['identifier']! as String;
      }
    }
    if (deviceType == null) {
      throw E2eFailure('${runtime['identifier']} で動かせる iPhone がありません');
    }
    return (runtime['identifier']! as String, deviceType);
  }

  static bool _better(Map<String, Object?> a, Map<String, Object?> b) {
    final version = _compareVersions('${a['version']}', '${b['version']}');
    if (version != 0) return version > 0;
    return ((a['supportedDeviceTypes'] as List?)?.length ?? 0) >
        ((b['supportedDeviceTypes'] as List?)?.length ?? 0);
  }

  static int _compareVersions(String a, String b) {
    final x = a.split('.').map(int.tryParse).toList();
    final y = b.split('.').map(int.tryParse).toList();
    for (var i = 0; i < x.length || i < y.length; i++) {
      final d = (i < x.length ? x[i] ?? 0 : 0) - (i < y.length ? y[i] ?? 0 : 0);
      if (d != 0) return d;
    }
    return 0;
  }

  Future<List<Map<String, Object?>>> _list(String kind) async {
    final decoded = jsonDecode(
      await capture('xcrun', ['simctl', 'list', kind, '-j']),
    );
    return [
      for (final item in (decoded as Map<String, Object?>)[kind]! as List)
        if (item is Map<String, Object?>) item,
    ];
  }
}

/// 手元の機械の負荷。エミュレーター（qemu）やシミュレーターの部品が CPU とメモリをどれだけ使っていたかも、
/// CPU を多く使う順のプロセスの一覧に出る。道具がなければ、そのことを返す
Future<String> hostLoad() async {
  final commands = Platform.isLinux
      ? [
          ['uptime'],
          ['nproc'],
          ['free', '-m'],
          ['ps', '-eo', 'pid,pcpu,pmem,etime,comm', '--sort=-pcpu'],
        ]
      : Platform.isMacOS
      ? [
          ['uptime'],
          ['sysctl', '-n', 'hw.ncpu'],
          ['vm_stat'],
          ['ps', '-Ao', 'pid,pcpu,pmem,etime,comm', '-r'],
        ]
      : <List<String>>[];
  final text = StringBuffer();
  for (final command in commands) {
    try {
      final result = await Process.run(command.first, command.sublist(1));
      final lines = const LineSplitter().convert('${result.stdout}');
      text
        ..writeln('\$ ${command.join(' ')}')
        ..writeln(lines.take(15).join('\n'));
    } on ProcessException catch (error) {
      text.writeln('（${command.first} を動かせません: ${error.message}）');
    }
  }
  return text.isEmpty ? '（この OS では集めません）' : '$text';
}

/// 自分では終わらないコマンド（負荷やログの記録）を動かし、標準出力をファイルに書き続ける。
/// コマンドがなければ（[command] が null か、動かせなければ）そのことをファイルに書いて null
class Recorder {
  Recorder._(this._process, this._done);

  final Process _process;
  final Future<void> _done;

  static Future<Recorder?> start(List<String>? command, File output) async {
    if (command == null) return null;
    try {
      final process = await Process.start(command.first, command.sublist(1));
      final done = process.stdout.pipe(output.openWrite());
      unawaited(process.stderr.drain<void>());
      return Recorder._(process, done);
    } on ProcessException catch (error) {
      output.writeAsStringSync(
        '（${command.first} を動かせません: ${error.message}）\n',
      );
      return null;
    }
  }

  Future<void> stop() async {
    _process.kill();
    await _process.exitCode;
    await _done;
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

/// Maestro を動かす。出力は画面と証拠（maestro-output.txt）の両方に出す。ドライバーの準備が上限に当たって
/// 止まったら、そのことと上限・経った時間を出力と証拠（driver-startup-timeout.txt）に残す
Future<int> runMaestro(
  Directory results,
  List<String> args, {
  String output = 'maestro-output.txt',
}) async {
  final limit =
      Platform.environment['MAESTRO_DRIVER_STARTUP_TIMEOUT'] ??
      '$driverStartupLimitMs';
  stdout.writeln('\$ maestro ${args.join(' ')}');
  stdout.writeln('（ドライバーの準備を待つ上限 MAESTRO_DRIVER_STARTUP_TIMEOUT=$limit ミリ秒）');
  final clock = Stopwatch()..start();
  final process = await Process.start(
    'maestro',
    args,
    environment: {
      'MAESTRO_CLI_NO_ANALYTICS': '1',
      'MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED': 'true',
      'MAESTRO_DISABLE_UPDATE_CHECK': 'true',
      'MAESTRO_DRIVER_STARTUP_TIMEOUT': limit,
    },
    runInShell: Platform.isWindows,
  );
  final sink = File('${results.path}/$output').openWrite();
  Duration? timedOutAt;
  Future<void> forward(Stream<List<int>> stream, IOSink screen) => stream
      .transform(utf8.decoder)
      .transform(const LineSplitter())
      .forEach((line) {
        screen.writeln(line);
        sink.writeln(line);
        if (timedOutAt == null && driverTimeoutPattern.hasMatch(line)) {
          timedOutAt = clock.elapsed;
        }
      });
  await Future.wait([
    forward(process.stdout, stdout),
    forward(process.stderr, stderr),
  ]);
  final code = await process.exitCode;
  await sink.close();
  final at = timedOutAt;
  if (at != null) {
    final message =
        'Maestro のドライバーの準備が上限（MAESTRO_DRIVER_STARTUP_TIMEOUT=$limit ミリ秒）までに終わらず、'
        'Maestro を起動してから ${at.inSeconds} 秒で止まりました';
    stderr.writeln(message);
    File('${results.path}/driver-startup-timeout.txt')
        .writeAsStringSync('$message\n');
  }
  return code;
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

/// ファイルの末尾の行。ないか読めなければ、そのことを返す
String tail(File file, int lines) {
  if (!file.existsSync()) return '（ありません）';
  try {
    final all = const LineSplitter().convert(
      utf8.decode(file.readAsBytesSync(), allowMalformed: true),
    );
    return all.skip(all.length > lines ? all.length - lines : 0).join('\n');
  } on FileSystemException catch (error) {
    return '（読めません: ${error.message}）';
  }
}
