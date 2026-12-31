import Foundation
import UIKit

/// `@capacitor/app`: app metadata (`Books`, `dev.minibook.app`, `0.2.24`) and
/// lifecycle events (`appStateChange`, `pause`, `resume`).
@MainActor
public final class AppPlugin: CapacitorPlugin {
  public static let appName = "Books"
  public static let defaultBundleId = "dev.minibook.app"
  public static let fallbackVersion = "0.2.25"
  public static let fallbackBuild = "27"
  public var launchURL: URL?
  private var observers: [NSObjectProtocol] = []

  public init() {
    super.init(pluginId: "App")
  }

  public func invalidate() {
    observers.forEach { NotificationCenter.default.removeObserver($0) }
    observers.removeAll()
  }

  public override var promiseMethods: [String] {
    ["exitApp", "getInfo", "getLaunchUrl", "getState", "minimizeApp", "toggleBackButtonHandler"]
  }

  public static func info(bundle: Bundle = .main) -> [String: Any] {
    let docTypes = bundle.infoDictionary?["CFBundleDocumentTypes"] as? [[String: Any]] ?? []
    let declaresEpub = docTypes.contains {
      ($0["LSItemContentTypes"] as? [String])?.contains("org.idpf.epub-container") == true
    }
    let isApp = declaresEpub || bundle.bundleIdentifier == defaultBundleId
    let dict = isApp ? (bundle.infoDictionary ?? [:]) : [:]
    func value(_ key: String, _ fallback: String) -> String {
      guard let v = dict[key] as? String, !v.isEmpty, !v.hasPrefix("$(") else { return fallback }
      return v
    }
    return [
      "name": value("CFBundleDisplayName", appName),
      "id": (isApp ? bundle.bundleIdentifier : nil) ?? defaultBundleId,
      "build": value("CFBundleVersion", fallbackBuild),
      "version": value("CFBundleShortVersionString", fallbackVersion),
    ]
  }

  public override func load() {
    let center = NotificationCenter.default
    observers.append(
      center.addObserver(
        forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main
      ) { [weak self] _ in
        self?.notifyListeners("appStateChange", data: ["isActive": true])
        self?.notifyListeners("resume", data: [:])
      })
    observers.append(
      center.addObserver(
        forName: UIApplication.willResignActiveNotification, object: nil, queue: .main
      ) { [weak self] _ in
        self?.notifyListeners("appStateChange", data: ["isActive": false])
        self?.notifyListeners("pause", data: [:])
      })
  }

  public override func handle(_ call: CapacitorPluginCall) {
    switch call.methodName {
    case "getInfo":
      call.resolve(AppPlugin.info())
    case "getState":
      call.resolve(["isActive": UIApplication.shared.applicationState == .active])
    case "getLaunchUrl":
      call.resolve(launchURL.map { ["url": $0.absoluteString] } ?? [:])
    case "minimizeApp", "exitApp", "toggleBackButtonHandler":
      call.resolve()
    default:
      call.unimplemented()
    }
  }
}

/// `@capacitor/preferences` compatibility plugin over `UserDefaults`.
@MainActor
public final class PreferencesPlugin: CapacitorPlugin {
  private var group = "CapacitorStorage"
  private let defaults: UserDefaults

  public init(defaults: UserDefaults = .standard) {
    self.defaults = defaults
    super.init(pluginId: "Preferences")
  }

  public override var promiseMethods: [String] {
    ["configure", "get", "set", "remove", "keys", "clear", "migrate", "removeOld"]
  }

  private var prefix: String { group == "NativeStorage" ? "" : group + "." }

  public override func handle(_ call: CapacitorPluginCall) {
    switch call.methodName {
    case "configure":
      if let g = call.string("group") { group = g }
      call.resolve()
    case "get":
      guard let key = call.string("key") else { return call.reject("Must provide a key") }
      call.resolve(["value": defaults.string(forKey: prefix + key) ?? NSNull()])
    case "set":
      guard let key = call.string("key") else { return call.reject("Must provide a key") }
      defaults.set(call.string("value") ?? "", forKey: prefix + key)
      call.resolve()
    case "remove":
      guard let key = call.string("key") else { return call.reject("Must provide a key") }
      defaults.removeObject(forKey: prefix + key)
      call.resolve()
    case "keys":
      call.resolve(["keys": ownKeys().map { String($0.dropFirst(prefix.count)) }])
    case "clear":
      ownKeys().forEach { defaults.removeObject(forKey: $0) }
      call.resolve()
    case "migrate":
      call.resolve(["migrated": [String](), "existing": [String]()])
    case "removeOld":
      call.resolve()
    default:
      call.unimplemented()
    }
  }

  private func ownKeys() -> [String] {
    defaults.dictionaryRepresentation().keys.filter { prefix.isEmpty || $0.hasPrefix(prefix) }
      .sorted()
  }
}
