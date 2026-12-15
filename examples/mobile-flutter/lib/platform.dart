import 'package:flutter/services.dart';

/// OS に頼むこと（データの置き場所・通知の権限）。プラグインを使わず、Android は
/// MainActivity.kt、iOS は AppDelegate.swift の数十行で受ける。
abstract class DevicePlatform {
  /// アプリのデータを置くディレクトリ（アプリを消すと一緒に消える場所）
  Future<String> dataDirectory();

  /// 通知の権限を求める。許可されていれば true（もう決まっていれば、ダイアログを出さずにそれを返す）
  Future<bool> requestNotifications();
}

class MethodChannelPlatform implements DevicePlatform {
  static const _channel = MethodChannel('okloom_todo/platform');

  @override
  Future<String> dataDirectory() async =>
      (await _channel.invokeMethod<String>('dataDirectory'))!;

  @override
  Future<bool> requestNotifications() async =>
      await _channel.invokeMethod<bool>('requestNotifications') ?? false;
}
