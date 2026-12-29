import UIKit

/// Window scene delegate for MiniBook ("Books"), adopting the `UIScene` lifecycle required by the
/// iOS 27 SDK (Xcode 27+) while remaining compatible with iOS 17+.
@MainActor
@objc(MiniBookSceneDelegate)
final class MiniBookSceneDelegate: UIResponder, UIWindowSceneDelegate {
  var window: UIWindow?
  private var controller: MiniBookWebViewController?

  func scene(
    _ scene: UIScene,
    willConnectTo session: UISceneSession,
    options connectionOptions: UIScene.ConnectionOptions
  ) {
    guard let windowScene = scene as? UIWindowScene else { return }
    VibeDiagnosticLog.shared.installCrashHandler(storageSubdir: "MiniBook")
    let appInfo = AppPlugin.info()
    let version = (appInfo["version"] as? String) ?? AppPlugin.fallbackVersion
    let build = (appInfo["build"] as? String) ?? AppPlugin.fallbackBuild
    VibeDiagnosticLog.shared.log("APP", "Scene willConnect v\(version) (\(build))")
    let controller = MiniBookWebViewController()
    #if targetEnvironment(simulator)
      if ProcessInfo.processInfo.environment["MINIBOOK_SEED_SAMPLE_BOOK"] == "1" {
        let sampleURL = controller.filesystem.booksRoot.appendingPathComponent("故乡-鲁迅.txt")
        if !FileManager.default.fileExists(atPath: sampleURL.path) {
          let sampleText = """
            第一章 故乡

            我冒了严寒，回到相隔二千余里，别了二十余年的故乡去。时候既然是深冬；渐近故乡时，天气又阴晦了，冷风吹进船舱中，呜呜的响。

            其实地上本没有路，走的人多了，也便成了路。我们在寂静里倾听窗外的风声，继续向前走去。
            """
          try? Data(sampleText.utf8).write(to: sampleURL, options: .atomic)
        }
      }
    #endif
    self.controller = controller
    if let url = connectionOptions.urlContexts.first?.url {
      controller.app.launchURL = url
    }
    let window = UIWindow(windowScene: windowScene)
    window.backgroundColor = MiniBookWebViewController.defaultBackgroundColor
    window.rootViewController = controller
    window.makeKeyAndVisible()
    self.window = window
    for context in connectionOptions.urlContexts {
      controller.open(url: context.url)
    }
  }

  func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
    for context in URLContexts {
      controller?.open(url: context.url)
    }
  }

  func sceneDidBecomeActive(_ scene: UIScene) {
    controller?.syncSafeArea(force: true)
    controller?.miniBook.scanDroppedInUserBooks()
  }
}
