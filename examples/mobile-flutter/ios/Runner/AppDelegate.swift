import Flutter
import UIKit
import UserNotifications

@main
@objc class AppDelegate: FlutterAppDelegate, FlutterImplicitEngineDelegate {
  override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }

  func didInitializeImplicitFlutterEngine(_ engineBridge: FlutterImplicitEngineBridge) {
    GeneratedPluginRegistrant.register(with: engineBridge.pluginRegistry)
    // Dart の lib/platform.dart から呼ばれる、OS に頼むこと（データの置き場所・通知の権限）。
    // プラグインを使わず、ここだけで受ける
    guard let registrar = engineBridge.pluginRegistry.registrar(forPlugin: "OkloomTodoPlatform")
    else { return }
    let channel = FlutterMethodChannel(
      name: "okloom_todo/platform", binaryMessenger: registrar.messenger())
    channel.setMethodCallHandler { call, result in
      switch call.method {
      case "dataDirectory":
        do {
          let url = try FileManager.default.url(
            for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil,
            create: true)
          result(url.path)
        } catch {
          result(
            FlutterError(code: "data_directory", message: error.localizedDescription, details: nil))
        }
      case "requestNotifications":
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) {
          granted, _ in
          DispatchQueue.main.async { result(granted) }
        }
      default:
        result(FlutterMethodNotImplemented)
      }
    }
  }
}
