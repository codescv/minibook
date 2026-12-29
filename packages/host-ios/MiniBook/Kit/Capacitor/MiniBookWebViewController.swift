import AVFoundation
import Foundation
import UIKit
import WebKit

/// Full-screen, edge-to-edge `WKWebView` controller running the shared `@minibook/ui` +
/// `@minibook/core` + `CapacitorPlatformHost` bundle (`Resources/www`) on `capacitor://localhost`
/// (`ARCHITECTURE.md` §11).
///
/// Enforces:
/// - `contentInsetAdjustmentBehavior = .never`, bounce/scrollbars/pinch-zoom disabled,
///   `allowsLinkPreview = false`
/// - Clamped hardware safe-area insets (`--m-safe-*`, `top <= 68pt`, `bottom <= 44pt`)
/// - `keyboardDidHide` outer `scrollView.contentOffset` reset to `.zero`
/// - `device.setImmersive` hiding status bar & home indicator without page reflow
/// - Left-edge swipe invoking `window.__minibookHandleBack()`
@MainActor
public final class MiniBookWebViewController: UIViewController, UIGestureRecognizerDelegate,
  UIScrollViewDelegate, MiniBookDeviceHost
{
  /// Warm paper background matching `Original` / icon plate (`#FFFFFF` / `#F5F3EE`) before CSS paint.
  public static let defaultBackgroundColor = UIColor(
    red: 0xF5 / 255.0, green: 0xF3 / 255.0, blue: 0xEE / 255.0, alpha: 1.0)

  public let bridge: CapacitorBridge
  public let schemeHandler: CapacitorSchemeHandler
  public let filesystem: MiniBookFilesystem
  public let bundledAssets: CapacitorWebAssetResolver
  public let otaManager: VibeOtaManager
  public let otaLaunch: VibeOtaLaunchDecision
  public let otaWatchdog: VibeOtaWatchdog
  public let miniBook: MiniBookPlugin
  public let ota: MiniBookOtaPlugin
  public let app: AppPlugin
  public private(set) var webView: WKWebView!
  public private(set) var backEdgeGesture: UIScreenEdgePanGestureRecognizer?
  public private(set) var isImmersive = false
  public private(set) var keepScreenOn = false

  private var observers: [NSObjectProtocol] = []
  private var lastInsets: UIEdgeInsets?

  public init(
    bundles: [Bundle]? = nil,
    dataRoot: URL? = nil,
    speechCacheRoot: URL? = nil,
    booksRoot: URL? = nil,
    secrets: SecretStore? = nil,
    defaults: UserDefaults = .standard,
    integratesWithSystem: Bool = true,
    otaManager: VibeOtaManager? = nil
  ) {
    var searchBundles = bundles ?? [Bundle.main, Bundle(for: CapacitorBridge.self)]
    if searchBundles.isEmpty { searchBundles = [Bundle.main] }
    let bundled = CapacitorWebAssetResolver(bundles: searchBundles)

    let fs: MiniBookFilesystem
    if let created = try? MiniBookFilesystem(
      dataRoot: dataRoot, speechCacheRoot: speechCacheRoot, booksRoot: booksRoot)
    {
      fs = created
    } else {
      let fallbackRoot = FileManager.default.temporaryDirectory.appendingPathComponent(
        "MiniBookData", isDirectory: true)
      let fallbackCache = FileManager.default.temporaryDirectory.appendingPathComponent(
        "MiniBookSpeechCache", isDirectory: true)
      let fallbackBooks = FileManager.default.temporaryDirectory.appendingPathComponent(
        "MiniBookDocuments", isDirectory: true)
      fs = try! MiniBookFilesystem(
        dataRoot: fallbackRoot, speechCacheRoot: fallbackCache, booksRoot: fallbackBooks)
    }

    let resolvedOtaManager =
      otaManager
      ?? MiniBookOtaConfig.makeManager(
        otaRoot: MiniBookOtaConfig.defaultOtaRoot(dataRoot: dataRoot))
    let launchDecision = resolvedOtaManager.prepareLaunch()
    // Keep `native-bridge.js` ALWAYS served from the signed App Bundle (`bundled`), while
    // isolating OTA web assets strictly to the verified OTA directory.
    let schemeAssets: CapacitorWebAssetResolver =
      launchDecision.otaDirectory.map {
        CapacitorWebAssetResolver(roots: [$0], flatFallbackBundles: [])
      } ?? bundled

    self.filesystem = fs
    self.bundledAssets = bundled
    self.otaManager = resolvedOtaManager
    self.otaLaunch = launchDecision
    self.otaWatchdog = VibeOtaWatchdog(
      needsConfirmation: launchDecision.needsConfirmation,
      timeoutSeconds: resolvedOtaManager.config.watchdogTimeoutSeconds)
    self.bridge = CapacitorBridge(assets: bundled, defaults: defaults)
    self.schemeHandler = CapacitorSchemeHandler(assets: schemeAssets, filesystem: fs)
    self.app = AppPlugin()
    self.miniBook = MiniBookPlugin(
      filesystem: fs, secrets: secrets, integratesWithSystem: integratesWithSystem)
    self.ota = MiniBookOtaPlugin(manager: resolvedOtaManager)

    super.init(nibName: nil, bundle: nil)

    self.ota.onDisarmWatchdog = { [weak self] in
      self?.otaWatchdog.disarm()
    }
    self.otaWatchdog.bindRollback(manager: resolvedOtaManager) { [weak self] rb in
      self?.applyOtaRollback(rb)
    }
    self.miniBook.deviceHost = self
    Self.registerPlugins(
      on: bridge, app: app, miniBook: miniBook, ota: ota, defaults: defaults)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) is not supported")
  }

  isolated deinit {
    otaWatchdog.disarm()
    observers.forEach { NotificationCenter.default.removeObserver($0) }
  }

  public func invalidate() {
    otaWatchdog.disarm()
    observers.forEach { NotificationCenter.default.removeObserver($0) }
    observers.removeAll()
    app.invalidate()
    miniBook.invalidate()
  }

  private func applyOtaRollback(_ rb: VibeOtaRollbackResult) {
    bridge.clearAllPluginListeners()
    schemeHandler.assets =
      rb.targetDirectory.map {
        CapacitorWebAssetResolver(roots: [$0], flatFallbackBundles: [])
      } ?? bundledAssets
    if let url = URL(string: CapacitorServer.serverURL + "/") {
      webView?.load(VibeOtaHostHelpers.makeNoCacheReloadRequest(url: url))
    }
  }

  public static func registerPlugins(
    on bridge: CapacitorBridge, app: AppPlugin, miniBook: MiniBookPlugin,
    ota: MiniBookOtaPlugin? = nil,
    defaults: UserDefaults = .standard
  ) {
    bridge.register(miniBook)
    if let ota { bridge.register(ota) }
    bridge.register(app)
    bridge.register(PreferencesPlugin(defaults: defaults))
  }

  public override func loadView() {
    let config = bridge.makeConfiguration(schemeHandler: schemeHandler)
    let webView = WKWebView(frame: .zero, configuration: config)
    webView.isOpaque = true
    webView.backgroundColor = Self.defaultBackgroundColor
    webView.scrollView.backgroundColor = Self.defaultBackgroundColor
    webView.scrollView.contentInsetAdjustmentBehavior = .never
    webView.scrollView.bounces = false
    webView.scrollView.alwaysBounceVertical = false
    webView.scrollView.alwaysBounceHorizontal = false
    webView.scrollView.bouncesZoom = false
    webView.scrollView.isScrollEnabled = false
    webView.scrollView.delaysContentTouches = false
    webView.scrollView.minimumZoomScale = 1.0
    webView.scrollView.maximumZoomScale = 1.0
    webView.scrollView.showsVerticalScrollIndicator = false
    webView.scrollView.showsHorizontalScrollIndicator = false
    webView.scrollView.pinchGestureRecognizer?.isEnabled = false
    webView.scrollView.delegate = self
    webView.allowsBackForwardNavigationGestures = false
    webView.allowsLinkPreview = false
    if #available(iOS 16.4, *) {
      webView.isInspectable = true
    }
    webView.uiDelegate = bridge
    webView.navigationDelegate = bridge
    bridge.webView = webView
    bridge.viewController = self
    self.webView = webView

    let container = UIView(frame: .zero)
    container.backgroundColor = Self.defaultBackgroundColor
    webView.frame = container.bounds
    webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    container.addSubview(webView)
    view = container
  }

  public override func viewDidLoad() {
    super.viewDidLoad()
    let center = NotificationCenter.default
    for name in [
      UIResponder.keyboardDidShowNotification,
      UIResponder.keyboardDidChangeFrameNotification,
    ] {
      observers.append(
        center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
          MainActor.assumeIsolated { self?.syncSafeArea() }
        })
    }
    observers.append(
      center.addObserver(
        forName: UIResponder.keyboardDidHideNotification, object: nil, queue: .main
      ) { [weak self] _ in
        MainActor.assumeIsolated { self?.keyboardDidHide() }
      })
    observers.append(
      center.addObserver(
        forName: UIApplication.willResignActiveNotification, object: nil, queue: .main
      ) { [weak self] _ in
        MainActor.assumeIsolated { self?.otaWatchdog.pause() }
      })
    observers.append(
      center.addObserver(
        forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main
      ) { [weak self] _ in
        MainActor.assumeIsolated { self?.otaWatchdog.pause() }
      })
    observers.append(
      center.addObserver(
        forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main
      ) { [weak self] _ in
        MainActor.assumeIsolated {
          self?.syncSafeArea(force: true)
          self?.miniBook.scanDroppedInUserBooks()
          self?.otaWatchdog.armIfNeeded()
        }
      })

    miniBook.scanDroppedInUserBooks()

    // Left-edge swipe -> `window.__minibookHandleBack()` (`ARCHITECTURE.md` §2 & §11).
    // Disabled while `isImmersive` (active Reader) so right-swiping from near the left edge turns
    // pages cleanly at 120Hz instead of conflicting with back-to-Library navigation.
    let edge = UIScreenEdgePanGestureRecognizer(
      target: self, action: #selector(handleBackSwipe(_:)))
    edge.edges = .left
    edge.delegate = self
    edge.isEnabled = !isImmersive
    backEdgeGesture = edge
    view.addGestureRecognizer(edge)

    otaWatchdog.armIfNeeded()
    webView.load(URLRequest(url: URL(string: CapacitorServer.serverURL + "/")!))
  }

  @objc private func handleBackSwipe(_ gesture: UIScreenEdgePanGestureRecognizer) {
    guard gesture.state == .ended else { return }
    webView.evaluateJavaScript(Self.backJS, completionHandler: nil)
  }

  public func gestureRecognizer(
    _ gestureRecognizer: UIGestureRecognizer,
    shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
  ) -> Bool {
    true
  }

  public nonisolated static let backJS =
    "(function(){try{return typeof window.__minibookHandleBack==='function'?Boolean(window.__minibookHandleBack()):false;}catch(e){return false;}})()"

  // MARK: - UIScrollViewDelegate (Pinch-Zoom Disable)

  public func viewForZooming(in scrollView: UIScrollView) -> UIView? {
    nil
  }

  public func scrollViewDidZoom(_ scrollView: UIScrollView) {
    if scrollView.zoomScale != 1.0 {
      scrollView.setZoomScale(1.0, animated: false)
    }
  }

  // MARK: - Clamped Safe Area & Keyboard Scroll Reset

  public override func viewSafeAreaInsetsDidChange() {
    super.viewSafeAreaInsetsDidChange()
    syncSafeArea()
  }

  public override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    syncSafeArea()
  }

  public override func viewWillTransition(
    to size: CGSize, with coordinator: any UIViewControllerTransitionCoordinator
  ) {
    super.viewWillTransition(to: size, with: coordinator)
    coordinator.animate(alongsideTransition: nil) { [weak self] _ in
      self?.syncSafeArea(force: true)
    }
  }

  /// Hardware-only safe-area insets read from the window and clamped (`top <= 68pt`, `bottom <= 44pt`).
  public var hardwareSafeAreaInsets: UIEdgeInsets {
    guard let webView else { return .zero }
    let raw = webView.window?.safeAreaInsets ?? view.safeAreaInsets
    let c = CapacitorBridgeScript.clampedSafeArea(
      top: Double(raw.top), right: Double(raw.right),
      bottom: Double(raw.bottom), left: Double(raw.left))
    return UIEdgeInsets(
      top: CGFloat(c.top), left: CGFloat(c.left),
      bottom: CGFloat(c.bottom), right: CGFloat(c.right))
  }

  public func syncSafeArea(force: Bool = false) {
    guard isViewLoaded, let webView else { return }
    let insets = hardwareSafeAreaInsets
    if !force, insets == lastInsets, !webView.isLoading { return }
    lastInsets = insets
    webView.evaluateJavaScript(
      CapacitorBridgeScript.safeAreaJS(
        top: Double(insets.top), right: Double(insets.right),
        bottom: Double(insets.bottom), left: Double(insets.left)),
      completionHandler: nil)
  }

  /// Resets outer `WKWebView.scrollView.contentOffset` after the software keyboard hides so sheets
  /// and constant-margin book pages never remain vertically shifted.
  public func keyboardDidHide() {
    guard isViewLoaded, let webView else { return }
    if webView.scrollView.contentOffset != .zero {
      webView.scrollView.setContentOffset(.zero, animated: false)
    }
    syncSafeArea(force: true)
  }

  // MARK: - MiniBookDeviceHost (`device.setImmersive`, `device.setKeepScreenOn`)

  public override var prefersStatusBarHidden: Bool { isImmersive }
  public override var prefersHomeIndicatorAutoHidden: Bool { isImmersive }
  public override var preferredScreenEdgesDeferringSystemGestures: UIRectEdge {
    isImmersive ? [.top, .bottom] : []
  }
  public override var preferredStatusBarStyle: UIStatusBarStyle { .default }

  public func setImmersive(_ enabled: Bool) {
    guard isImmersive != enabled else { return }
    isImmersive = enabled
    backEdgeGesture?.isEnabled = !enabled
    setNeedsStatusBarAppearanceUpdate()
    setNeedsUpdateOfHomeIndicatorAutoHidden()
    setNeedsUpdateOfScreenEdgesDeferringSystemGestures()
    syncSafeArea(force: true)
  }

  public func setKeepScreenOn(_ enabled: Bool) {
    keepScreenOn = enabled
    UIApplication.shared.isIdleTimerDisabled = enabled
  }

  // MARK: - Open-in-place / incoming ebook URLs

  public func open(url: URL) {
    miniBook.handleOpenURL(url)
  }
}
