import UIKit

/// MiniBook ("Books") iOS entry point (`dev.minibook.app`). Hosts the shared
/// `@minibook/ui` + `@minibook/core` web bundle over `capacitor://localhost` with native
/// `FileHandle` bounded book I/O, Keychain secrets, and `MiniBookSpeechEngine` via `UIScene`
/// (`MiniBookSceneDelegate`).
@main
final class MiniBookAppDelegate: UIResponder, UIApplicationDelegate {
  func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    application.beginReceivingRemoteControlEvents()
    return true
  }

  func application(
    _ application: UIApplication,
    configurationForConnecting connectingSceneSession: UISceneSession,
    options: UIScene.ConnectionOptions
  ) -> UISceneConfiguration {
    let config = UISceneConfiguration(
      name: "Default Configuration", sessionRole: connectingSceneSession.role)
    config.delegateClass = MiniBookSceneDelegate.self
    return config
  }
}
