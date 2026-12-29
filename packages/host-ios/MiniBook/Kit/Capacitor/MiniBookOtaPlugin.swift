import Foundation

/// MiniBook OTA constants matching `packages/host-android/ota-config.json` and Android
/// `MiniBookOtaConfig.java`. Increment `nativeBridgeVersion` whenever native plugin contracts
/// change in a way required by newer web bundles.
public enum MiniBookOtaConfig {
  public static let appId = "dev.minibook.app"
  public static let nativeBridgeVersion = 1
  public static let manifestUrl =
    "https://github.com/codescv/minibook/releases/download/ota-latest/ota-manifest.json"
  public static let publicKeySpkiBase64 =
    "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE5ImNaNhTvCvz8sW2zwOLJvT0/W/fRFtyt7tjXmsiOgt1mazZb4m1QwQkBWbllij4yR21FmMEEaNOot5jnmEqmA=="
  public static let allowedBundleHosts: [String] = VibeOtaHostHelpers.defaultGitHubReleaseHosts

  public static func defaultOtaRoot(dataRoot: URL? = nil) -> URL {
    VibeOtaHostHelpers.defaultOtaRoot(dataRoot: dataRoot)
  }

  @MainActor
  public static func makeManager(
    bundledVersion: String? = nil,
    otaRoot: URL? = nil,
    http: VibeOtaHttpClient = URLSessionVibeOtaHttpClient()
  ) -> VibeOtaManager {
    let resolvedBundled =
      bundledVersion
      ?? VibeOtaHostHelpers.resolveBundledWebVersion(
        fallback: (AppPlugin.info()["version"] as? String) ?? AppPlugin.fallbackVersion)
    let cfg = VibeOtaConfig(
      appId: appId,
      bundledWebVersion: resolvedBundled,
      nativeBridgeVersion: nativeBridgeVersion,
      manifestUrl: manifestUrl,
      publicKeySpkiBase64: publicKeySpkiBase64,
      allowedBundleHosts: allowedBundleHosts,
      otaRootDir: otaRoot ?? defaultOtaRoot()
    )
    return VibeOtaManager(
      config: cfg,
      http: http,
      logger: { msg in VibeDiagnosticLog.shared.log("OTA", msg) }
    )
  }
}

/// `MiniBookOta`: silent next-launch web bundle OTA Capacitor plugin (`notifyAppReady`, `sync`,
/// `getStatus`, `resetToBundled`).
@MainActor
public final class MiniBookOtaPlugin: CapacitorPlugin {
  public let manager: VibeOtaManager
  public var onAppReady: (() -> Void)?
  public var onDisarmWatchdog: (() -> Void)?

  public init(manager: VibeOtaManager) {
    self.manager = manager
    super.init(pluginId: "MiniBookOta")
    manager.setStatusListener(on: .main) { [weak self] status in
      MainActor.assumeIsolated {
        guard let self, self.hasListeners(VibeOtaHostHelpers.statusChangeEvent) else { return }
        self.notifyListeners(
          VibeOtaHostHelpers.statusChangeEvent,
          data: VibeOtaHostHelpers.statusPayload(status, includeManifestUrl: true))
      }
    }
  }

  public override var promiseMethods: [String] {
    VibeOtaHostHelpers.pluginPromiseMethods
  }

  public override func handle(_ call: CapacitorPluginCall) {
    switch call.methodName {
    case "notifyAppReady":
      let status = manager.notifyAppReady()
      onDisarmWatchdog?()
      onAppReady?()
      call.resolve(VibeOtaHostHelpers.statusPayload(status, confirmed: true))

    case "sync":
      let mgr = manager
      Task {
        let res = await mgr.sync()
        call.resolve(VibeOtaHostHelpers.syncPayload(res))
      }

    case "getStatus":
      call.resolve(
        VibeOtaHostHelpers.statusPayload(manager.getStatus(), includeManifestUrl: true))

    case "resetToBundled":
      manager.resetToBundled()
      onDisarmWatchdog?()
      call.resolve(["ok": true])

    default:
      call.unimplemented()
    }
  }
}
