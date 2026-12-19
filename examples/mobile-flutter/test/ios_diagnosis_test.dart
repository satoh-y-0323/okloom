// iOS の E2E が落ちたときの要約（e2e/ios_diagnosis.dart）の読み方。行は CI の記録（ルートの
// docs/decisions.md「M7 #262」の 2 つの失敗）から取った形
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';

import '../e2e/ios_diagnosis.dart';

void main() {
  group('shaderWaits', () {
    test('アプリの起動ごとに、コンパイラーを呼んでから応じられるまでの遅れを読む', () {
      final waits = shaderWaits([
        '2026-12-16 06:34:22.718841+0000  localhost Runner[27251]: (libxpc.dylib) [com.apple.xpc:connection] [0x1] activating connection: mach=false listener=false peer=false name=com.apple.MTLCompilerService',
        '2026-12-16 06:34:23.326000+0000  localhost MTLCompilerService[27255]: (libxpc.dylib) [com.apple.xpc:connection] [0x2] activating connection: mach=false listener=false peer=true name=com.apple.MTLCompilerService.peer[27251].0x2',
        '2026-12-16 06:34:45.765529+0000  localhost Runner[28042]: (libxpc.dylib) [com.apple.xpc:connection] [0x3] activating connection: mach=false listener=false peer=false name=com.apple.MTLCompilerService',
        '2026-12-16 06:34:45.883270+0000  localhost Runner[28042]: (libxpc.dylib) [com.apple.xpc:connection] [0x4] activating connection: mach=false listener=false peer=false name=com.apple.MTLCompilerService',
        '2026-12-16 06:37:13.690295+0000  localhost MTLCompilerService[28046]: (libxpc.dylib) [com.apple.xpc:connection] [0x5] activating connection: mach=false listener=true peer=false name=com.apple.MTLCompilerService',
        '2026-12-16 06:37:13.694400+0000  localhost MTLCompilerService[28046]: (libxpc.dylib) [com.apple.xpc:connection] [0x6] activating connection: mach=false listener=false peer=true name=com.apple.MTLCompilerService.peer[28042].0x6',
        '2026-12-16 06:37:13.695000+0000  localhost MTLCompilerService[28046]: (libxpc.dylib) [com.apple.xpc:connection] [0x8] activating connection: mach=false listener=false peer=true name=com.apple.MTLCompilerService.peer[28042].0x8',
        '2026-12-16 06:38:00.000000+0000  localhost Runner[29000]: (libxpc.dylib) [com.apple.xpc:connection] [0x7] activating connection: mach=false listener=false peer=false name=com.apple.MTLCompilerService',
      ]);
      expect(waits.map((w) => w.pid), ['27251', '28042', '29000']);
      expect(waits[0].delay!.inMilliseconds, closeTo(607, 1));
      // 最初につなぎに行った時刻から数える
      expect(waits[1].delay!.inMilliseconds, closeTo(147928, 1));
      // ログの終わりまで応じなかった
      expect(waits[2].delay, isNull);
    });

    test('すでに動いているコンパイラーが 1 本を受け、新しく起動するコンパイラーをもう 1 本が待った遅れを読む', () {
      // 2026-12-19 の「画面の回転」（実行 50485796389）。最初に受けた行だけを見ると 1.3 秒になる
      final wait = shaderWaits([
        '2026-12-19 12:25:33.942913+0000  localhost Runner[21110]: (libxpc.dylib) [com.apple.xpc:connection] [0x1059a5cc0] activating connection: mach=false listener=false peer=false name=com.apple.MTLCompilerService',
        '2026-12-19 12:25:34.339139+0000  localhost Runner[21110]: (libxpc.dylib) [com.apple.xpc:connection] [0x1059a5e00] activating connection: mach=false listener=false peer=false name=com.apple.MTLCompilerService',
        '2026-12-19 12:25:35.242287+0000  localhost MTLCompilerService[21131]: (libxpc.dylib) [com.apple.xpc:connection] [0x105399910] activating connection: mach=false listener=true peer=false name=com.apple.MTLCompilerService',
        '2026-12-19 12:25:35.242784+0000  localhost MTLCompilerService[21131]: (libxpc.dylib) [com.apple.xpc:connection] [0x10539a1e0] activating connection: mach=false listener=false peer=true name=com.apple.MTLCompilerService.peer[21110].0x10539a1e0',
        '2026-12-19 12:25:36.003233+0000  localhost Runner[21110]: (Metal) Created Activity ID: 0x5e3fa, Description: Metal Compiling Shader',
        '2026-12-19 12:28:00.031288+0000  localhost MTLCompilerService[21132]: (libxpc.dylib) [com.apple.xpc:connection] [0x101131910] activating connection: mach=false listener=true peer=false name=com.apple.MTLCompilerService',
        '2026-12-19 12:28:00.034778+0000  localhost MTLCompilerService[21132]: (libxpc.dylib) [com.apple.xpc:connection] [0x1011321e0] activating connection: mach=false listener=false peer=true name=com.apple.MTLCompilerService.peer[21110].0x1011321e0',
      ]).single;
      expect(wait.asked, DateTime.parse('2026-12-19T12:25:34.339139Z'));
      expect(wait.delay!.inMilliseconds, closeTo(145696, 1));
    });

    test('1 本は受けられ、もう 1 本がログの終わりまで受けられなければ、遅れは決まらない', () {
      final wait = shaderWaits([
        '2026-12-19 12:25:33.942913+0000  localhost Runner[21110]: activating connection: mach=false listener=false peer=false name=com.apple.MTLCompilerService',
        '2026-12-19 12:25:34.339139+0000  localhost Runner[21110]: activating connection: mach=false listener=false peer=false name=com.apple.MTLCompilerService',
        '2026-12-19 12:25:35.242784+0000  localhost MTLCompilerService[21131]: activating connection: mach=false listener=false peer=true name=com.apple.MTLCompilerService.peer[21110].0x1',
      ]).single;
      expect(wait.delay, isNull);
      expect(wait.asked, DateTime.parse('2026-12-19T12:25:34.339139Z'));
    });

    test('時刻の時間帯（手元の機械のもの）を読む', () {
      final waits = shaderWaits([
        '2026-12-17 22:46:29.411446+0900  localhost Runner[99415]: activating connection: mach=false listener=false peer=false name=com.apple.MTLCompilerService',
        '2026-12-17 13:46:30.411446+0000  localhost MTLCompilerService[99416]: activating connection: mach=false listener=false peer=true name=com.apple.MTLCompilerService.peer[99415].0x1',
      ]);
      expect(waits.single.delay!.inMilliseconds, closeTo(1000, 1));
    });

    test('ほかのプロセスの行と、形の違う行は読まない', () {
      expect(
        shaderWaits([
          '2026-12-16 06:34:45.765529+0000  localhost Safari[1]: activating connection: name=com.apple.MTLCompilerService',
          'getpwuid_r did not find a match for uid 501',
          'Timestamp                       (process)[PID]',
        ]),
        isEmpty,
      );
    });
  });

  group('driverReport', () {
    test('ドライバーのテストが失敗して止まり、起動し直しても戻らなかったことを読む', () {
      final report = driverReport([
        '2026-12-16 23:32:54.702931+0000 maestro-driver-iosUITests-Runner[14086:47504] [FlyingFox] <127.0.0.1> open connection',
        '2026-12-16 23:32:54.710495+0000 maestro-driver-iosUITests-Runner[14086:47509] [FlyingFox] <127.0.0.1> request: POST /deviceInfo',
        "<unknown>:0: error: -[maestro_driver_iosUITests.maestro_driver_iosUITests testHttpServer] : Failed to get list of active applications: Timed out while fetching attributes 'XC_kAXXCAttributeFocusedApplications' for AX element pid: 7867, elementOrHash.",
        '2026-12-16 23:34:22.730493+0000 maestro-driver-iosUITests-Runner[14086:46684] Device orientation is 1',
        "Test Case '-[maestro_driver_iosUITests.maestro_driver_iosUITests testHttpServer]' failed (89.488 seconds).",
        'Restarting after unexpected exit, crash, or test timeout; summary will include totals from previous launches.',
        '\t Executed 0 tests, with 0 failures (0 unexpected) in 0.000 (0.002) seconds',
      ]);
      expect(report.firstAnswerTime!.inMilliseconds, closeTo(88020, 1));
      expect(
        report.failure,
        startsWith('Failed to get list of active applications'),
      );
      expect(report.restartedWithoutServer, isTrue);
    });

    test('ふだんの起動では、最初の要求に応えた時間だけを読む', () {
      final report = driverReport([
        '2026-12-16 06:32:25.673212+0000 maestro-driver-iosUITests-Runner[24678:74889] [FlyingFox] <127.0.0.1> request: POST /deviceInfo',
        '2026-12-16 06:32:26.276305+0000 maestro-driver-iosUITests-Runner[24678:74607] Device orientation is 1',
        '2026-12-16 06:33:02.057478+0000 maestro-driver-iosUITests-Runner[24678:74890] [FlyingFox] <127.0.0.1> request: POST /deviceInfo',
        '\t Executed 6 tests, with 0 failures (0 unexpected) in 0.111 (0.119) seconds',
      ]);
      expect(report.firstAnswerTime!.inMilliseconds, closeTo(603, 1));
      expect(report.failure, isNull);
      expect(report.restartedWithoutServer, isFalse);
    });
  });

  test('summarizeIosRun は、フローごとの遅れとドライバーの様子をまとめる', () async {
    final dir = await Directory.systemTemp.createTemp('ios-diagnosis');
    addTearDown(() => dir.delete(recursive: true));
    final run = Directory('${dir.path}/2026-12-16_063100')..createSync();
    final logs = Directory('${run.path}/通知の権限/logs')
      ..createSync(recursive: true);
    File('${logs.path}/device-simulator.log').writeAsStringSync(
      '2026-12-16 06:34:45.765529+0000  localhost Runner[28042]: activating connection: mach=false listener=false peer=false name=com.apple.MTLCompilerService\n',
    );
    File('${run.path}/xctest_runner_2026-12-16_063134.log').writeAsStringSync(
      '2026-12-16 06:32:25.673212+0000 maestro-driver-iosUITests-Runner[1:2] [FlyingFox] <127.0.0.1> request: POST /deviceInfo\n'
      '2026-12-16 06:32:26.276305+0000 maestro-driver-iosUITests-Runner[1:3] Device orientation is 1\n',
    );
    final text = await summarizeIosRun(dir);
    expect(text, contains('通知の権限: アプリ 28042'));
    expect(text, contains('ログの終わりまで応じなかった'));
    expect(text, contains('0.6 秒で応えた'));
    expect(text, isNot(contains('止まった:')));
  });

  test('summarizeIosRun は、Maestro の記録がなければそう書く', () async {
    final text = await summarizeIosRun(
      Directory('${Directory.systemTemp.path}/no-such-maestro-dir'),
    );
    expect(text, contains('がありません'));
  });
}
