// iOS の E2E が落ちたときに、Maestro が集めた記録から、Apple のシミュレーターの部品がどれだけ止まったかを
// 読み出す（ルートの docs/decisions.md「M7 #262」）。e2e/run.dart の diagnose から使う。
//
// - アプリの起動ごとに、Metal のシェーダーのコンパイラー（MTLCompilerService）が応じるまでの遅れ。
//   入れ直した直後のアプリは最初の画面を描く前にこの部品を呼び、応じるまで何も描けない
// - Maestro のドライバー（XCTest）の最初の要求（deviceInfo）に応えるまでの時間と、ドライバーが止まったか
import 'dart:convert';
import 'dart:io';

/// シミュレーターのログ（`log` の既定の形。時間帯は手元の機械のもの）の 1 行：`2026-12-16 06:34:45.765529+0000  localhost Runner[28042]: …`
final _simLine = RegExp(
  r'^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d+[+-]\d{4})\s+\S+\s+([^\[\s]+)\[(\d+)\]:\s(.*)$',
);

/// XCTest のドライバーのログの時刻：`2026-12-16 23:32:54.710495+0000 maestro-driver-…`
final _driverTime = RegExp(r'^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d+[+-]\d{4}) ');

/// 時刻は手元の機械の時間帯（`+0900` など）付きで書かれる
DateTime _time(String text) => DateTime.parse(text);

/// アプリの 1 回の起動が、シェーダーのコンパイラーを呼んでから応じられるまで。アプリは 1 回の起動でコンパイラーに
/// 何本かつなぎ、それぞれをコンパイラーのプロセス（すでに動いているものか、新しく起動するもの）が受ける。
/// つないだ順と受けた順を組にし、いちばん待ったつながりを、その起動の遅れとする（ルートの
/// docs/decisions.md「M7 #262」。2 本目だけが、新しく起動するプロセスを 146 秒待った回があった）
class ShaderWait {
  ShaderWait(this.pid);

  /// アプリのプロセス ID
  final String pid;

  /// アプリがコンパイラーにつなぎに行った時刻（つないだ順）
  final asks = <DateTime>[];

  /// コンパイラーがこのアプリとのつながりを受けた時刻（受けた順）
  final answers = <DateTime>[];

  /// いちばん待ったつながりの、つなぎに行った時刻。受けられていないつながりがあれば、その最初のもの
  DateTime get asked {
    if (answers.length < asks.length) return asks[answers.length];
    var worst = 0;
    for (var i = 1; i < asks.length; i++) {
      if (answers[i].difference(asks[i]) >
          answers[worst].difference(asks[worst])) {
        worst = i;
      }
    }
    return asks[worst];
  }

  /// いちばん待ったつながりの遅れ。ログの終わりまで受けられていないつながりがあれば null
  Duration? get delay {
    if (answers.length < asks.length) return null;
    final i = asks.indexOf(asked);
    return answers[i].difference(asks[i]);
  }
}

/// シミュレーターのログの行から、アプリ（プロセスの名前 [app]）の起動ごとのシェーダーのコンパイラーの遅れを読む。
/// 取り置き（Metal のキャッシュ）のある起動はコンパイラーを呼ばないので、出てこない
List<ShaderWait> shaderWaits(Iterable<String> lines, {String app = 'Runner'}) {
  final waits = <String, ShaderWait>{};
  for (final line in lines) {
    if (!line.contains('MTLCompilerService') ||
        !line.contains('activating connection')) {
      continue;
    }
    final match = _simLine.firstMatch(line);
    if (match == null) continue;
    final process = match.group(2)!;
    final message = match.group(4)!;
    final pid = match.group(3)!;
    final time = _time(match.group(1)!);
    if (process == app &&
        message.contains('peer=false name=com.apple.MTLCompilerService')) {
      waits.putIfAbsent(pid, () => ShaderWait(pid)).asks.add(time);
    } else if (process == 'MTLCompilerService' &&
        message.contains('peer=true')) {
      final peer = RegExp(r'peer\[(\d+)\]').firstMatch(message);
      waits[peer?.group(1)]?.answers.add(time);
    }
  }
  for (final wait in waits.values) {
    wait.asks.sort();
    wait.answers.sort();
  }
  return waits.values.toList();
}

/// Maestro のドライバー（XCTest）の様子
class DriverReport {
  /// 最初の deviceInfo の要求を受けた時刻
  DateTime? firstRequest;

  /// その要求に応えた（端末の向きを返した）時刻
  DateTime? firstAnswer;

  /// ドライバーのテスト（testHttpServer）が失敗したときの理由。失敗していなければ null
  String? failure;

  /// XCTest が起動し直したが、テストを 1 つも動かさなかった（要求を受ける部分が戻らなかった）
  bool restartedWithoutServer = false;

  Duration? get firstAnswerTime => firstRequest == null || firstAnswer == null
      ? null
      : firstAnswer!.difference(firstRequest!);
}

/// Maestro の XCTest のドライバーのログ（`xctest_runner_*.log`）を読む
DriverReport driverReport(Iterable<String> lines) {
  final report = DriverReport();
  var restarted = false;
  for (final line in lines) {
    final time = _driverTime.firstMatch(line);
    if (time != null) {
      if (report.firstRequest == null &&
          line.contains('request: POST /deviceInfo')) {
        report.firstRequest = _time(time.group(1)!);
      } else if (report.firstRequest != null &&
          report.firstAnswer == null &&
          line.contains('Device orientation is')) {
        report.firstAnswer = _time(time.group(1)!);
      }
    }
    final failed = RegExp(r'testHttpServer\] : (.*)$').firstMatch(line);
    if (failed != null && report.failure == null) {
      report.failure = failed.group(1)!.trim();
    }
    if (line.contains('Restarting after unexpected exit')) restarted = true;
    if (restarted && line.contains('Executed 0 tests')) {
      report.restartedWithoutServer = true;
    }
  }
  return report;
}

/// Maestro の記録（`--test-output-dir` の下。1 回の実行ごとの日時のディレクトリの中に、フローごとの
/// `logs/device-simulator.log` と、ドライバーの `xctest_runner_*.log` がある）から、落ちたときの要約を作る
Future<String> summarizeIosRun(Directory maestro) async {
  final text = StringBuffer();
  if (!maestro.existsSync()) return '（Maestro の記録 ${maestro.path} がありません）\n';
  final files = maestro.listSync(recursive: true).whereType<File>().toList()
    ..sort((a, b) => a.path.compareTo(b.path));
  text.writeln('シェーダーのコンパイラー（MTLCompilerService）が応じるまでの遅れ（起動ごと。ふだんは 2 秒未満）:');
  var launches = 0;
  for (final file in files.where(
    (f) => f.path.endsWith('device-simulator.log'),
  )) {
    final flow = file.parent.parent.path.split(RegExp(r'[/\\]')).last;
    for (final wait in shaderWaits(await _lines(file))) {
      launches++;
      final delay = wait.delay;
      text.writeln(
        '  $flow: アプリ ${wait.pid}、${wait.asked.toIso8601String()} に呼んで'
        '${delay == null ? '、ログの終わりまで応じなかった' : ' ${(delay.inMilliseconds / 1000).toStringAsFixed(1)} 秒'}',
      );
    }
  }
  if (launches == 0) text.writeln('  （コンパイラーを呼んだ起動がログにありません）');
  String name(File file) => file.path.split(RegExp(r'[/\\]')).last;
  final drivers = files.where((f) => name(f).startsWith('xctest_runner_'));
  for (final file in drivers) {
    final report = driverReport(await _lines(file));
    final answer = report.firstAnswerTime;
    text
      ..writeln('Maestro のドライバー（${name(file)}）:')
      ..writeln(
        report.firstRequest == null
            ? '  最初の要求（deviceInfo）を受けていない'
            : answer == null
            ? '  最初の要求（deviceInfo）に応えていない'
            : '  最初の要求（deviceInfo）に ${(answer.inMilliseconds / 1000).toStringAsFixed(1)} 秒で応えた（ふだんは 1 秒未満）',
      );
    if (report.failure != null) {
      text.writeln('  ドライバーのテストが失敗して止まった: ${report.failure}');
    }
    if (report.restartedWithoutServer) {
      text.writeln(
        '  XCTest は起動し直したが、テストを 1 つも動かさず、要求を受ける部分は戻らなかった'
        '（この後の Maestro の要求はすべてつながらない）',
      );
    }
  }
  if (drivers.isEmpty) text.writeln('（Maestro のドライバーのログがありません）');
  return '$text';
}

Future<List<String>> _lines(File file) => file
    .openRead()
    .transform(const Utf8Decoder(allowMalformed: true))
    .transform(const LineSplitter())
    .where((line) => line.contains('MTLCompilerService') || _driverLine(line))
    .toList();

bool _driverLine(String line) =>
    line.contains('/deviceInfo') ||
    line.contains('Device orientation is') ||
    line.contains('testHttpServer') ||
    line.contains('Restarting after unexpected exit') ||
    line.contains('Executed 0 tests');
