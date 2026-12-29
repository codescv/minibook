import Foundation
import Network
import UIKit

/// Host controller hooks invoked by `device.setImmersive` and `device.setKeepScreenOn`.
@MainActor
public protocol MiniBookDeviceHost: AnyObject {
  func setImmersive(_ enabled: Bool)
  func setKeepScreenOn(_ enabled: Bool)
}

/// `@CapacitorPlugin(name = "MiniBook")` on iOS (`ARCHITECTURE.md` §3.2, §11 & `TTS_V2_SPEC.md` §5.3).
///
/// Implements 100% 1-to-1 method, argument, return, and event parity with `MiniBookNativeBridge`
/// and `MiniBookPluginEventMap` in `packages/host-android/src/plugin-types.ts`.
@MainActor
public final class MiniBookPlugin: CapacitorPlugin {
  public let filesystem: MiniBookFilesystem
  public let secrets: SecretStore
  public let http: MiniBookHttpClient
  public let models: MiniBookModelManager
  public private(set) var kokoroBackend: KokoroCoreMLBackend!
  public private(set) var kokoroQueue: KokoroSynthQueue!
  public private(set) var sockets: MiniBookWebSocketManager!
  public private(set) var speech: MiniBookSpeechEngine!
  public weak var deviceHost: MiniBookDeviceHost?

  private let picker: MiniBookDocumentPicker
  private let ioQueue = DispatchQueue(
    label: "minibook.plugin.io", qos: .userInitiated, attributes: .concurrent)
  private let pathMonitor: NWPathMonitor?
  private let onlineFlag: OnlineFlag
  private var pendingIncomingFiles: [[String: Any]] = []
  private let dropInLock = NSLock()
  private var seenDropInSignatures = Set<String>()
  private var isSendingFeedback = false
  /// Overridable external URL launcher (tests capture instead of launching Safari).
  public var openExternalHandler: (URL) -> Void = { UIApplication.shared.open($0) }
  /// Optional overridable share sheet handler (tests capture instead of presenting modal UIActivityViewController).
  public var shareFileHandler: ((URL, String?) -> Void)?
  /// Feedback presenter (tests inject an isolated instance with mock hooks).
  public var feedbackPresenter: VibeFeedbackPresenter = .shared
  /// Diagnostic log ring buffer (tests inject an isolated instance).
  public var diagnosticLog: VibeDiagnosticLog = .shared
  /// Whether `sendFeedbackEmail` collects process `OSLogStore` lines (tests may toggle off).
  public var includeSystemOSLog: Bool = true

  /// All 46 promise methods declared in `MiniBookNativeBridge` (`plugin-types.ts` §7).
  public static let allPromiseMethods: [String] = [
    // fs (8)
    "fsRead", "fsWriteAtomic", "fsAppend", "fsList", "fsRemove", "fsStat", "fsFileUrl", "fsShare",
    // import (3)
    "importPick", "importAdopt", "importConsumePending",
    // http & socket (4)
    "httpRequest", "socketOpen", "socketSend", "socketClose",
    // speech (16)
    "speechVoices", "speechLoad", "speechEnqueue", "speechAttachAudio",
    "speechPlay", "speechPause", "speechStop", "speechSeekTo",
    "speechSetRate", "speechSetVoice", "speechSetSleepTimer",
    "speechGetState", "speechReadJournal",
    "speechCachePut", "speechCacheClear", "speechCacheSize",
    // models (4)
    "modelStatus", "modelDownload", "modelPause", "modelRemove",
    // device (5)
    "deviceInfo", "deviceSetImmersive", "deviceSetKeepScreenOn",
    "deviceFullRefresh", "deviceSetKeyPolicy",
    // secrets (3)
    "secretsSet", "secretsHas", "secretsRemove",
    // external URL, locale & feedback (3)
    "openExternal", "setUiLanguage", "sendFeedbackEmail",
  ]

  public init(
    filesystem: MiniBookFilesystem,
    secrets: SecretStore? = nil,
    http: MiniBookHttpClient? = nil,
    modelManager: MiniBookModelManager? = nil,
    kokoroStageRunner: KokoroStageRunner? = nil,
    socketFactory: WebSocketConnectionFactory? = nil,
    systemSpeechBackend: SystemSpeechBackendProtocol? = nil,
    fileSpeechBackend: AudioFileSpeechBackendProtocol? = nil,
    isOnlineOverride: (() -> Bool)? = nil,
    integratesWithSystem: Bool = true
  ) {
    self.filesystem = filesystem
    if let secrets {
      self.secrets = secrets
    } else if integratesWithSystem {
      let kc = KeychainSecretStore()
      self.secrets =
        (kc.probeEntitlement() == errSecMissingEntitlement)
        ? InMemorySecretStore() : kc
    } else {
      self.secrets = InMemorySecretStore()
    }
    self.http = http ?? MiniBookHttpClient()
    self.picker = MiniBookDocumentPicker(filesystem: filesystem)
    let online = OnlineFlag()
    self.onlineFlag = online
    if integratesWithSystem && isOnlineOverride == nil {
      let monitor = NWPathMonitor()
      self.pathMonitor = monitor
      monitor.pathUpdateHandler = { path in
        online.value = (path.status == .satisfied)
      }
      monitor.start(queue: DispatchQueue(label: "minibook.plugin.network"))
    } else {
      self.pathMonitor = nil
    }

    let emitRelay = WeakPluginEventRelay()
    let resolvedModels =
      modelManager
      ?? MiniBookModelManager(
        filesystem: filesystem,
        onStatusEvent: { snap in
          emitRelay.emit(eventName: "speech-model", payload: snap.jsonObject)
        }
      )
    self.models = resolvedModels

    super.init(pluginId: "MiniBook")
    emitRelay.plugin = self

    if integratesWithSystem && resolvedModels.beginBackgroundTask == nil {
      resolvedModels.beginBackgroundTask = { expirationHandler in
        final class BgBox: @unchecked Sendable {
          let lock = NSLock()
          var id: UIBackgroundTaskIdentifier = .invalid
        }
        let bg = BgBox()
        onMain {
          let taskId = UIApplication.shared.beginBackgroundTask(
            withName: "dev.minibook.model-download"
          ) {
            expirationHandler()
            bg.lock.lock()
            let current = bg.id
            bg.id = .invalid
            bg.lock.unlock()
            if current != .invalid {
              UIApplication.shared.endBackgroundTask(current)
            }
          }
          bg.lock.lock()
          bg.id = taskId
          bg.lock.unlock()
        }
        return {
          onMain {
            bg.lock.lock()
            let current = bg.id
            bg.id = .invalid
            bg.lock.unlock()
            if current != .invalid {
              UIApplication.shared.endBackgroundTask(current)
            }
          }
        }
      }
    }

    let hasCustomRunner = (kokoroStageRunner != nil)
    let backend = KokoroCoreMLBackend(
      modelManager: resolvedModels,
      runner: kokoroStageRunner ?? CoreMLKokoroStageRunner(),
      observeMemoryWarnings: integratesWithSystem
    )
    self.kokoroBackend = backend

    if resolvedModels.selfTestValidator == nil {
      resolvedModels.selfTestValidator = { [weak backend] modelDir in
        guard let backend else { return KokoroManifestCatalog.coreMLBackend }
        let stagesPresent = KokoroStageId.allCases.allSatisfy { stage in
          FileManager.default.fileExists(
            atPath: modelDir.appendingPathComponent("ANE-zh/\(stage.rawValue).mlmodelc/model.mil")
              .path)
            || FileManager.default.fileExists(
              atPath: modelDir.appendingPathComponent("ANE-zh/\(stage.rawValue).mlpackage").path)
        }
        if hasCustomRunner || stagesPresent {
          return try backend.ensureLoadedAndSelfTested(modelDir: modelDir)
        }
        return KokoroManifestCatalog.coreMLBackend
      }
    }

    self.sockets = MiniBookWebSocketManager(
      onEvent: { [weak self] event in
        let name = event.name
        let box = UncheckedBox(event.payload)
        onMain { [weak self] in
          self?.notifyListeners(name, data: box.value)
        }
      },
      factory: socketFactory
    )

    let checkOnline: () -> Bool = isOnlineOverride ?? { online.value }
    let engine = MiniBookSpeechEngine(
      filesystem: filesystem,
      systemBackend: systemSpeechBackend,
      fileBackend: fileSpeechBackend,
      emit: { [weak self] eventName, payload in
        self?.notifyListeners(eventName, data: payload)
      },
      isOnline: checkOnline,
      integratesWithSystem: integratesWithSystem
    )
    self.speech = engine

    let synthQueue = KokoroSynthQueue(
      filesystem: filesystem,
      backend: backend,
      deliverAudio: { [weak self] id, path, durationMs, marks, generation in
        self?.speech.attachLocalSynthAudio(
          id: id, path: path, durationMs: durationMs, marks: marks, generation: generation)
      },
      deliverFailure: { [weak self] id, reason, generation in
        self?.diagnosticLog.log("SPEECH", "kokoro synth failed id=\(id) reason=\(reason)")
        self?.speech.markLocalSynthFailed(id: id, reason: reason, generation: generation)
      },
      emitEngineSlow: { [weak self] rtf in
        self?.notifyListeners("engine-slow", data: ["rtf": rtf, "engine": "kokoro"])
      }
    )
    self.kokoroQueue = synthQueue
    engine.localSynth = synthQueue

    resolvedModels.onUnloadModel = { [weak self, weak backend] in
      onMain { [weak self] in
        self?.kokoroQueue?.cancelAll()
      }
      backend?.unloadModelsSync()
    }
  }

  deinit {
    pathMonitor?.cancel()
  }

  public func invalidate() {
    kokoroQueue?.cancelAll()
    kokoroBackend?.unloadModels()
    models.invalidate()
    speech.invalidate()
    sockets.closeAll()
    http.invalidate()
    pathMonitor?.cancel()
  }

  public override var promiseMethods: [String] { Self.allPromiseMethods }

  // MARK: - Method Dispatch

  public override func handle(_ call: CapacitorPluginCall) {
    switch call.methodName {
    // --- fs.* ---
    case "fsRead": handleFsRead(call)
    case "fsWriteAtomic": handleFsWriteAtomic(call)
    case "fsAppend": handleFsAppend(call)
    case "fsList": handleFsList(call)
    case "fsRemove": handleFsRemove(call)
    case "fsStat": handleFsStat(call)
    case "fsFileUrl": handleFsFileUrl(call)
    case "fsShare": handleFsShare(call)

    // --- import.* ---
    case "importPick": handleImportPick(call)
    case "importAdopt": handleImportAdopt(call)
    case "importConsumePending":
      let drained = pendingIncomingFiles
      pendingIncomingFiles.removeAll()
      call.resolve(["files": drained])

    // --- http.* & socket.* ---
    case "httpRequest": handleHttpRequest(call)
    case "socketOpen": handleSocketOpen(call)
    case "socketSend": handleSocketSend(call)
    case "socketClose": handleSocketClose(call)

    // --- speech.* ---
    case "speechVoices":
      call.resolve(["voices": speech.voices()])
    case "speechLoad":
      guard let spec = SpeechSessionSpec.parse(call.options) else {
        call.reject("Invalid SpeechSession payload", code: "invalid-argument")
        return
      }
      diagnosticLog.log("SPEECH", "speechLoad")
      speech.load(spec)
      call.resolve()
    case "speechEnqueue":
      let rawItems = call.array("items") ?? []
      let items = rawItems.compactMap { SpeechUtteranceItem.parse($0) }
      speech.enqueue(items: items, replaceFromId: call.string("replaceFromId"))
      call.resolve()
    case "speechAttachAudio":
      guard let id = call.string("id"), !id.isEmpty,
        let path = call.string("path"), !path.isEmpty
      else {
        call.reject("speechAttachAudio requires id and path", code: "invalid-argument")
        return
      }
      let marks = (call.array("marks") ?? []).compactMap { SpeechWordMark.parse($0) }
      speech.attachAudio(
        id: id, path: path, durationMs: call.int("durationMs"), marks: marks)
      call.resolve()
    case "speechPlay":
      speech.play()
      call.resolve()
    case "speechPause":
      speech.pause()
      call.resolve()
    case "speechStop":
      speech.stop()
      call.resolve()
    case "speechSeekTo":
      guard let id = call.string("id"), !id.isEmpty else {
        call.reject("speechSeekTo requires id", code: "invalid-argument")
        return
      }
      speech.seekTo(id: id)
      call.resolve()
    case "speechSetRate":
      speech.setRate(call.double("rate") ?? 1.0)
      call.resolve()
    case "speechSetVoice":
      guard let v = SpeechVoiceRef.parse(call.options["voice"]) else {
        call.reject("Invalid VoiceRef", code: "invalid-argument")
        return
      }
      speech.setVoice(v)
      call.resolve()
    case "speechSetSleepTimer":
      speech.setSleepTimer(
        mode: call.string("mode") ?? "off",
        minutes: call.int("minutes") ?? 0)
      call.resolve()
    case "speechGetState":
      call.resolve(speech.getState())
    case "speechReadJournal":
      let journal = speech.journal
      call.runAsync(on: ioQueue) {
        ["checkpoint": journal.readCheckpoint()?.jsonObject ?? NSNull()]
      }
    case "speechCachePut": handleSpeechCachePut(call)
    case "speechCacheClear":
      let fs = filesystem
      call.runAsync(on: ioQueue) {
        fs.clearSpeechCache()
        return [:]
      }
    case "speechCacheSize":
      let fs = filesystem
      call.runAsync(on: ioQueue) {
        ["bytes": fs.speechCacheSize()]
      }

    // --- models.* ---
    case "modelStatus": handleModelStatus(call)
    case "modelDownload": handleModelDownload(call)
    case "modelPause": handleModelPause(call)
    case "modelRemove": handleModelRemove(call)

    // --- device.* ---
    case "deviceInfo":
      call.resolve([
        "eink": false,
        "vendor": "apple",
        "model": UIDevice.current.model,
        "refresh": "software",
        "onDeviceNeuralSpeech": true,
      ])
    case "deviceSetImmersive":
      deviceHost?.setImmersive(call.bool("enabled") ?? false)
      call.resolve()
    case "deviceSetKeepScreenOn":
      deviceHost?.setKeepScreenOn(call.bool("enabled") ?? false)
      call.resolve()
    case "deviceFullRefresh":
      // iOS panels use the UI software flash (`ARCHITECTURE.md` §9.4).
      call.resolve(["done": false])
    case "deviceSetKeyPolicy":
      // Hardware volume-key paging is Android-only (`capabilities.volumeKeyPaging = false`).
      call.resolve()

    // --- secrets.* ---
    case "secretsSet":
      guard let name = call.string("name"), !name.trimmingCharacters(in: .whitespaces).isEmpty
      else {
        call.reject("Secret name is required", code: "invalid-argument")
        return
      }
      let value = call.string("value")
      let store = secrets
      call.runAsync(on: ioQueue) {
        if let value, !value.isEmpty {
          try store.set(value, for: name)
        } else {
          try store.remove(name)
        }
        return [:]
      }
    case "secretsHas":
      guard let name = call.string("name"), !name.trimmingCharacters(in: .whitespaces).isEmpty
      else {
        call.reject("Secret name is required", code: "invalid-argument")
        return
      }
      let store = secrets
      call.runAsync(on: ioQueue) {
        ["exists": store.has(name)]
      }
    case "secretsRemove":
      guard let name = call.string("name"), !name.trimmingCharacters(in: .whitespaces).isEmpty
      else {
        call.reject("Secret name is required", code: "invalid-argument")
        return
      }
      let store = secrets
      call.runAsync(on: ioQueue) {
        try store.remove(name)
        return [:]
      }

    // --- openExternal ---
    case "openExternal":
      guard let raw = call.string("url")?.trimmingCharacters(in: .whitespacesAndNewlines),
        !raw.isEmpty,
        let url = URL(string: raw)
          ?? raw.addingPercentEncoding(withAllowedCharacters: .urlFragmentAllowed)
          .flatMap(URL.init(string:)),
        let scheme = url.scheme?.lowercased(),
        ["http", "https", "mailto"].contains(scheme)
      else {
        call.reject("Invalid external URL", code: "invalid-argument")
        return
      }
      openExternalHandler(url)
      call.resolve()

    // --- setUiLanguage ---
    case "setUiLanguage":
      bridge?.setUiLanguage(call.string("lang") ?? "system")
      call.resolve()

    // --- sendFeedbackEmail ---
    case "sendFeedbackEmail":
      handleSendFeedbackEmail(call)

    default:
      call.unimplemented()
    }
  }

  // MARK: - Filesystem handlers

  private func handleFsRead(_ call: CapacitorPluginCall) {
    guard let path = call.string("path"), !path.isEmpty,
      let offset = call.int64("offset"),
      let length = call.int("length")
    else {
      call.reject("fsRead requires path, offset, and length", code: "invalid-argument")
      return
    }
    let fs = filesystem
    call.runAsync(on: ioQueue) {
      let slice = try fs.readRange(path: path, offset: offset, length: length)
      return [
        "base64": slice.base64EncodedString(),
        "bytesRead": slice.count,
      ]
    }
  }

  private func handleFsWriteAtomic(_ call: CapacitorPluginCall) {
    guard let path = call.string("path"), !path.isEmpty else {
      call.reject("fsWriteAtomic requires path", code: "invalid-argument")
      return
    }
    let text = call.string("text")
    let base64 = call.string("base64")
    if (text == nil && base64 == nil) || (text != nil && base64 != nil) {
      call.reject("Exactly one of text or base64 must be provided", code: "invalid-argument")
      return
    }
    let fs = filesystem
    call.runAsync(on: ioQueue) {
      let data: Data
      if let text {
        data = Data(text.utf8)
      } else {
        data = try MiniBookFilesystem.decodeBase64(base64 ?? "")
      }
      _ = try fs.writeAtomic(path: path, data: data)
      return [:]
    }
  }

  private func handleFsAppend(_ call: CapacitorPluginCall) {
    guard let path = call.string("path"), !path.isEmpty,
      let base64 = call.string("base64")
    else {
      call.reject("fsAppend requires path and base64", code: "invalid-argument")
      return
    }
    let fs = filesystem
    call.runAsync(on: ioQueue) {
      let data = try MiniBookFilesystem.decodeBase64(base64)
      _ = try fs.append(path: path, data: data)
      return [:]
    }
  }

  private func handleFsList(_ call: CapacitorPluginCall) {
    let path = call.string("path") ?? ""
    let fs = filesystem
    call.runAsync(on: ioQueue) {
      let entries = try fs.list(path: path).map { entry -> [String: Any] in
        [
          "name": entry.name,
          "path": entry.path,
          "size": entry.size,
          "mtimeMs": entry.mtimeMs,
          "isDirectory": entry.isDirectory,
        ]
      }
      return ["entries": entries]
    }
  }

  private func handleFsRemove(_ call: CapacitorPluginCall) {
    guard let path = call.string("path"), !path.isEmpty else {
      call.reject("fsRemove requires path", code: "invalid-argument")
      return
    }
    let fs = filesystem
    call.runAsync(on: ioQueue) {
      try fs.remove(path: path)
      return [:]
    }
  }

  private func handleFsStat(_ call: CapacitorPluginCall) {
    let path = call.string("path") ?? ""
    let fs = filesystem
    call.runAsync(on: ioQueue) {
      let st = try fs.stat(path: path)
      guard (st["exists"] as? Bool) == true else {
        return ["exists": false]
      }
      return [
        "exists": true,
        "size": st["size"] ?? 0,
        "mtimeMs": st["mtimeMs"] ?? 0,
        "isDirectory": st["isDirectory"] ?? false,
      ]
    }
  }

  private func handleFsFileUrl(_ call: CapacitorPluginCall) {
    guard let path = call.string("path"), !path.isEmpty else {
      call.reject("fsFileUrl requires path", code: "invalid-argument")
      return
    }
    let fs = filesystem
    call.runAsync(on: ioQueue) {
      ["url": try fs.fileURLString(path: path)]
    }
  }

  private func handleFsShare(_ call: CapacitorPluginCall) {
    guard let path = call.string("path"), !path.isEmpty else {
      call.reject("fsShare requires path", code: "invalid-argument")
      return
    }
    let title = call.string("title")
    let fs = filesystem
    ioQueue.async { [weak self] in
      do {
        let fileURL = try fs.resolveJailed(path, allowRootItself: false)
        var isDir: ObjCBool = false
        guard FileManager.default.fileExists(atPath: fileURL.path, isDirectory: &isDir),
          !isDir.boolValue
        else {
          onMain {
            call.reject("File not found: \(path)", code: "not-found")
          }
          return
        }
        onMain { [weak self] in
          guard let self else {
            call.resolve()
            return
          }
          if let customHandler = self.shareFileHandler {
            customHandler(fileURL, title)
            call.resolve()
            return
          }
          if let vc = self.bridge?.presentingViewController() {
            let activity = UIActivityViewController(
              activityItems: [fileURL], applicationActivities: nil)
            if let pop = activity.popoverPresentationController {
              pop.sourceView = vc.view
              pop.sourceRect = CGRect(
                x: vc.view.bounds.midX, y: vc.view.bounds.midY, width: 1, height: 1)
              pop.permittedArrowDirections = []
            }
            vc.present(activity, animated: true)
          }
          call.resolve()
        }
      } catch let err as CapacitorPluginError {
        onMain {
          call.reject(err.message, code: err.code ?? "invalid-argument")
        }
      } catch {
        onMain {
          call.reject(error.localizedDescription, code: "invalid-argument")
        }
      }
    }
  }

  // MARK: - Import & Open-With handlers

  private func handleImportPick(_ call: CapacitorPluginCall) {
    let multiple = call.bool("multiple") ?? true
    picker.present(multiple: multiple, from: bridge?.presentingViewController()) { files in
      call.resolve(["files": files])
    }
  }

  private func handleImportAdopt(_ call: CapacitorPluginCall) {
    guard let tempPath = call.string("tempPath"), !tempPath.isEmpty,
      let bookId = call.string("bookId"), !bookId.isEmpty
    else {
      call.reject("importAdopt requires tempPath and bookId", code: "invalid-argument")
      return
    }
    let ext = call.string("ext") ?? ""
    let preferredName = call.string("preferredName")
    let fs = filesystem
    diagnosticLog.log("IMPORT", "adopt bookId=\(bookId) ext=\(ext)")
    call.runAsync(on: ioQueue) {
      let adoptedPath = try fs.adoptStagedBook(
        tempPath: tempPath, bookId: bookId, ext: ext, preferredFileName: preferredName)
      let st = try fs.stat(path: adoptedPath)
      return [
        "path": adoptedPath,
        "size": st["size"] ?? 0,
      ]
    }
  }

  /// Scans `<Documents>/` (`booksRoot`) for ebook files dropped directly via the iOS Files app
  /// (`On My iPhone -> Books`) and delivers any unadopted files via `incoming-file` / `pendingIncomingFiles`.
  public func scanDroppedInUserBooks() {
    let fs = filesystem
    let lock = dropInLock
    ioQueue.async { [weak self] in
      guard let self else { return }
      lock.lock()
      var seen = self.seenDropInSignatures
      lock.unlock()

      let discovered = fs.scanUnadoptedUserBooks(seenSignatures: &seen)
      guard !discovered.isEmpty else { return }

      lock.lock()
      self.seenDropInSignatures.formUnion(seen)
      lock.unlock()

      let dicts: [[String: Any]] = discovered.map { item in
        [
          "tempPath": item.tempPath,
          "name": item.name,
          "size": item.size,
        ]
      }
      let box = UncheckedBox(dicts)
      onMain { [weak self] in
        guard let self else { return }
        if self.hasListeners("incoming-file") {
          self.notifyListeners("incoming-file", data: ["files": box.value])
        } else {
          self.pendingIncomingFiles.append(contentsOf: box.value)
        }
      }
    }
  }

  /// Copies an externally opened document (`Open in Books` / AirDrop / Files app) into `tmp/` and
  /// delivers it via `incoming-file` (or queues it for `importConsumePending` on cold launch).
  public func handleOpenURL(_ url: URL) {
    guard url.isFileURL else { return }
    diagnosticLog.log("IMPORT", "openURL ext=\(url.pathExtension)")
    let fs = filesystem
    ioQueue.async { [weak self] in
      guard let staged = try? fs.stageImportedFile(from: url) else { return }
      let fileDict: [String: Any] = [
        "tempPath": staged.tempPath,
        "name": staged.name,
        "size": staged.size,
      ]
      let box = UncheckedBox(fileDict)
      onMain { [weak self] in
        guard let self else { return }
        if self.hasListeners("incoming-file") {
          self.notifyListeners("incoming-file", data: ["files": [box.value]])
        } else {
          self.pendingIncomingFiles.append(box.value)
        }
      }
    }
  }

  // MARK: - On-Device Neural Model handlers (`modelStatus`, `modelDownload`, `modelPause`, `modelRemove`)

  private func handleModelStatus(_ call: CapacitorPluginCall) {
    let id = call.string("id") ?? KokoroManifestCatalog.supportedModelId
    let mgr = models
    call.runAsync(on: ioQueue) {
      try mgr.status(id: id).jsonObject
    }
  }

  private func handleModelDownload(_ call: CapacitorPluginCall) {
    let id = call.string("id") ?? KokoroManifestCatalog.supportedModelId
    if let variant = call.string("variant"), !variant.isEmpty,
      variant != KokoroManifestCatalog.coreMLVariant
    {
      call.reject(
        "Unsupported model variant on iOS: \(variant) (expected 'coreml')",
        code: "invalid-argument")
      return
    }

    let defaultRepo = call.string("repo") ?? KokoroManifestCatalog.coreMLRepo
    let defaultRev = call.string("revision") ?? KokoroManifestCatalog.coreMLRevision

    var explicitFiles: [ModelManifestFile]?
    if let rawFiles = call.array("files"), !rawFiles.isEmpty {
      var parsed: [ModelManifestFile] = []
      parsed.reserveCapacity(rawFiles.count)
      for rawFile in rawFiles {
        guard
          let mf = ModelManifestFile.parse(
            rawFile, defaultRepo: defaultRepo, defaultRevision: defaultRev)
        else {
          call.reject("Invalid manifest file entry in modelDownload", code: "invalid-argument")
          return
        }
        parsed.append(mf)
      }
      explicitFiles = parsed
    }

    let filesToDownload = explicitFiles
    let voices = call.array("voices")?.compactMap { MiniBookJSON.string($0) }
    let sources = call.array("sources")?.compactMap { MiniBookJSON.string($0) }
    let allowHosts = call.array("allowHosts")?.compactMap { MiniBookJSON.string($0) }
    let mgr = models
    let log = diagnosticLog
    log.log("MODEL", "download id=\(id)")

    call.runAsync(on: ioQueue) {
      do {
        return try mgr.download(
          id: id,
          voices: voices,
          explicitFiles: filesToDownload,
          explicitSources: sources,
          extraAllowHosts: allowHosts
        ).jsonObject
      } catch {
        log.log("MODEL", "download failed id=\(id): \(error.localizedDescription)")
        throw error
      }
    }
  }

  private func handleModelPause(_ call: CapacitorPluginCall) {
    let id = call.string("id") ?? KokoroManifestCatalog.supportedModelId
    let mgr = models
    call.runAsync(on: ioQueue) {
      try mgr.pause(id: id).jsonObject
    }
  }

  private func handleModelRemove(_ call: CapacitorPluginCall) {
    let id = call.string("id") ?? KokoroManifestCatalog.supportedModelId
    let mgr = models
    call.runAsync(on: ioQueue) {
      try mgr.remove(id: id)
      return [:]
    }
  }

  // MARK: - HTTP, WebSocket & Speech Cache handlers

  private func handleHttpRequest(_ call: CapacitorPluginCall) {
    let options = UncheckedBox(call.options)
    let client = http
    let store = secrets
    let fs = filesystem
    Task.detached(priority: .userInitiated) {
      do {
        let allowedOrigins = Self.readConfiguredSpeechOrigins(filesystem: fs)
        call.resolve(
          try await client.request(
            options.value,
            secrets: store,
            enforceSecretOrigin: true,
            allowedSecretOrigins: allowedOrigins))
      } catch {
        call.reject(error)
      }
    }
  }

  /// Reads `MiniBookData/settings.json -> {customSpeechServer, qwenServer}.baseUrl` so `{{secret:*}}`
  /// header substitution is strictly scoped to user-configured speech server origins (`TTS_V2_SPEC.md` §6.2).
  nonisolated public static func readConfiguredSpeechOrigins(
    filesystem: MiniBookFilesystem
  ) -> [URL] {
    guard let raw = try? filesystem.readAll(path: "settings.json"),
      let obj = (try? JSONSerialization.jsonObject(with: raw)) as? [String: Any]
    else { return [] }
    var urls: [URL] = []
    for key in ["customSpeechServer", "qwenServer"] {
      if let cfg = obj[key] as? [String: Any],
        let baseUrl = (cfg["baseUrl"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
        !baseUrl.isEmpty,
        let url = URL(string: baseUrl)
      {
        urls.append(url)
      }
    }
    return urls
  }

  private func handleSocketOpen(_ call: CapacitorPluginCall) {
    guard let id = call.string("id"), !id.isEmpty,
      let url = call.string("url"), !url.isEmpty
    else {
      call.reject("socketOpen requires id and url", code: "invalid-argument")
      return
    }
    guard let mgr = sockets else {
      call.reject("WebSocket manager unavailable", code: "network")
      return
    }
    var headers: [String: String] = [:]
    for (k, v) in call.object("headers") ?? [:] {
      if let s = MiniBookJSON.string(v) { headers[k] = s }
    }
    let resolvedHeaders = headers
    let store = secrets
    if SecretTemplate.containsSecretPlaceholder(resolvedHeaders) {
      let fs = filesystem
      call.runAsync(on: ioQueue) {
        let allowedOrigins = Self.readConfiguredSpeechOrigins(filesystem: fs)
        try mgr.open(
          id: id,
          url: url,
          headers: resolvedHeaders,
          secrets: store,
          enforceSecretOrigin: true,
          allowedSecretOrigins: allowedOrigins)
        return [:]
      }
      return
    }
    do {
      try mgr.open(
        id: id,
        url: url,
        headers: resolvedHeaders,
        secrets: store,
        enforceSecretOrigin: true,
        allowedSecretOrigins: [])
      call.resolve()
    } catch {
      call.reject(error)
    }
  }

  private func handleSocketSend(_ call: CapacitorPluginCall) {
    guard let id = call.string("id"), !id.isEmpty else {
      call.reject("socketSend requires id", code: "invalid-argument")
      return
    }
    let text = call.string("text")
    let base64 = call.string("base64")
    let mgr = sockets!
    Task.detached(priority: .userInitiated) {
      do {
        try await mgr.send(id: id, text: text, base64: base64)
        call.resolve()
      } catch {
        call.reject(error)
      }
    }
  }

  private func handleSocketClose(_ call: CapacitorPluginCall) {
    guard let id = call.string("id"), !id.isEmpty else {
      call.reject("socketClose requires id", code: "invalid-argument")
      return
    }
    let code = call.int("code") ?? 1000
    sockets.close(id: id, code: code)
    call.resolve()
  }

  private func handleSpeechCachePut(_ call: CapacitorPluginCall) {
    guard let key = call.string("key"), !key.isEmpty,
      let base64 = call.string("base64")
    else {
      call.reject("speechCachePut requires key and base64", code: "invalid-argument")
      return
    }
    let ext = call.string("ext") ?? "mp3"
    let fs = filesystem
    call.runAsync(on: ioQueue) {
      let data = try MiniBookFilesystem.decodeBase64(base64)
      let fileURL = try fs.putSpeechCache(key: key, data: data, ext: ext)
      return [
        "path": fileURL.path,
        "bytes": data.count,
      ]
    }
  }

  // MARK: - Agent Feedback (`sendFeedbackEmail`)

  private func handleSendFeedbackEmail(_ call: CapacitorPluginCall) {
    let email = VibeFeedbackPresenter.normalizeEmail(call.string("email") ?? "")
    let subject = call.string("subject") ?? ""
    let body = call.string("body") ?? ""
    let includeLogs = call.bool("includeLogs") ?? false
    let webLogText = call.string("webLogText")

    var imageAttachment: VibeFeedbackAttachment?
    if let rawBase64 = call.string("base64")?.trimmingCharacters(in: .whitespacesAndNewlines),
      !rawBase64.isEmpty
    {
      let decoded: Data
      do {
        decoded = try MiniBookFilesystem.decodeBase64(rawBase64)
      } catch {
        call.reject("Invalid feedback attachment: \(error)", code: "invalid-argument")
        return
      }
      guard decoded.count <= 10 * 1024 * 1024 else {
        call.reject("Attachment exceeds 10 MB", code: "invalid-argument")
        return
      }
      let mime = call.string("mimeType") ?? "image/png"
      let safeName = VibeDiagnosticLog.sanitizeAttachmentFileName(
        call.string("fileName"),
        fallback: "feedback.png"
      )
      imageAttachment = VibeFeedbackAttachment(data: decoded, mimeType: mime, fileName: safeName)
    }

    guard !isSendingFeedback else {
      call.reject("Feedback composer is already open", code: "busy")
      return
    }
    isSendingFeedback = true

    let presenter = feedbackPresenter
    let log = diagnosticLog
    let includeOSLog = includeSystemOSLog
    let info = AppPlugin.info()
    let appVersion = (info["version"] as? String) ?? AppPlugin.fallbackVersion
    let appBuild = (info["build"] as? String) ?? AppPlugin.fallbackBuild
    let isOnline = onlineFlag.value

    Task { @MainActor [weak self] in
      defer { self?.isSendingFeedback = false }
      var attachments: [VibeFeedbackAttachment] = []
      if let imageAttachment {
        attachments.append(imageAttachment)
      }
      if includeLogs {
        var extraSections: [VibeDiagnosticExtraSection] = []
        if let webLogText, !webLogText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
          let cappedWebLog = VibeDiagnosticLog.truncateNewestPreserving(
            webLogText, maxBytes: 64 * 1024)
          extraSections.append(
            VibeDiagnosticExtraSection(
              title: "WEB / JS RING BUFFER — last 10m",
              content: cappedWebLog
            ))
        }
        let context = VibeDiagnosticExportContext(
          appName: "MiniBook",
          appSlug: "minibook",
          projectAlias: "minibook",
          appVersion: appVersion,
          appBuild: appBuild,
          subject: subject,
          userDescription: body,
          stateLines: ["online=\(isOnline)"],
          extraSections: extraSections
        )
        let logText = await log.exportRecentLogAsync(
          context: context,
          includeOSLog: includeOSLog
        )
        let logFileName = VibeDiagnosticLog.makeLogFileName(appSlug: "minibook")
        attachments.append(
          VibeFeedbackAttachment(
            data: Data(logText.utf8),
            mimeType: "text/plain",
            fileName: logFileName
          ))
      }

      let hadAttachment = !attachments.isEmpty
      let payload = VibeFeedbackPayload(
        recipient: email,
        projectAlias: "minibook",
        subject: subject,
        body: body,
        attachments: attachments
      )
      let rootVC = self?.bridge?.presentingViewController()
      let result = await presenter.present(payload, from: rootVC)
      log.log("FEEDBACK", "dispatch result=\(result) attachments=\(attachments.count)")

      switch result {
      case .mailSent, .mailSavedDraft:
        call.resolve(["ok": true, "mode": "email"])
      case .mailCancelled:
        call.resolve(["ok": false, "mode": "cancelled"])
      case .mailFailed(let msg):
        call.reject(msg ?? "Failed to send feedback email", code: "mail-failed")
      case .sharedViaActivitySheet(let copiedRecipient):
        call.resolve(["ok": true, "mode": "share", "copiedRecipient": copiedRecipient])
      case .openedGmailCompose, .openedMailto:
        var out: [String: Any] = ["ok": true, "mode": "mailto"]
        if hadAttachment { out["attachmentDropped"] = true }
        call.resolve(out)
      case .noEmailAppAvailable:
        call.reject("No email app available", code: "unsupported")
      case .invalidRecipient:
        call.reject("Invalid feedback email", code: "invalid-argument")
      }
    }
  }
}

private final class WeakPluginEventRelay: @unchecked Sendable {
  private let lock = NSLock()
  private weak var _plugin: MiniBookPlugin?

  var plugin: MiniBookPlugin? {
    get {
      lock.lock()
      defer { lock.unlock() }
      return _plugin
    }
    set {
      lock.lock()
      _plugin = newValue
      lock.unlock()
    }
  }

  func emit(eventName: String, payload: [String: Any]) {
    let box = UncheckedBox(payload)
    onMain { [weak self] in
      self?.plugin?.notifyListeners(eventName, data: box.value)
    }
  }
}

private final class OnlineFlag: @unchecked Sendable {
  private let lock = NSLock()
  private var _value = true
  var value: Bool {
    get {
      lock.lock()
      defer { lock.unlock() }
      return _value
    }
    set {
      lock.lock()
      _value = newValue
      lock.unlock()
    }
  }
}
