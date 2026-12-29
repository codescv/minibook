import CryptoKit
import Foundation

// MARK: - Local Synthesis Collaborator Protocol (`TTS_V2_SPEC.md` §5.2 & §5.3)

public protocol LocalSpeechSynthesizing: AnyObject, Sendable {
  @MainActor
  func onPlan(
    queue: [SpeechUtteranceItem],
    currentIndex: Int,
    voiceId: String,
    attachedDurationsMs: [String: Int],
    generation: UInt64
  )
  @MainActor
  func cancelAll()
}

// MARK: - `KokoroSynthQueue` (`45 s` / `12`-Utterance Lookahead Worker)

public final class KokoroSynthQueue: LocalSpeechSynthesizing, @unchecked Sendable {
  public static let targetLookaheadMs = 45_000
  public static let maxLookaheadItems = 12
  public static let g2pCacheVersion = 1
  public static let rtfSlowThreshold = 0.9
  public static let rtfMinSamplesForWarning = 3
  public static let rtfEmaWindow = 8.0

  public typealias DeliverAudioHandler =
    @MainActor (
      _ utteranceId: String,
      _ filePath: String,
      _ durationMs: Int,
      _ marks: [SpeechWordMark],
      _ generation: UInt64
    ) -> Void
  public typealias DeliverFailureHandler =
    @MainActor (_ utteranceId: String, _ reason: String, _ generation: UInt64) -> Void
  public typealias EngineSlowHandler = @MainActor (_ rtf: Double) -> Void

  public let filesystem: MiniBookFilesystem
  public let backend: KokoroCoreMLBackend

  private let workerQueue = DispatchQueue(
    label: "dev.minibook.kokoro.synthqueue", qos: .userInitiated)
  private let lock = NSLock()
  private var activeGeneration: UInt64 = 0
  private var planNonce: UInt64 = 0
  private var rtfEma: Double?
  private var rtfSampleCount = 0
  private var emittedSlowForGeneration: UInt64?
  private var inMemoryMarksCache: [String: (durationMs: Int, marks: [SpeechWordMark])] = [:]

  private let deliverAudio: DeliverAudioHandler
  private let deliverFailure: DeliverFailureHandler
  private let emitEngineSlow: EngineSlowHandler

  public init(
    filesystem: MiniBookFilesystem,
    backend: KokoroCoreMLBackend,
    deliverAudio: @escaping DeliverAudioHandler,
    deliverFailure: @escaping DeliverFailureHandler,
    emitEngineSlow: @escaping EngineSlowHandler
  ) {
    self.filesystem = filesystem
    self.backend = backend
    self.deliverAudio = deliverAudio
    self.deliverFailure = deliverFailure
    self.emitEngineSlow = emitEngineSlow
  }

  public var currentRtfEma: Double? {
    lock.lock()
    defer { lock.unlock() }
    return rtfEma
  }

  @MainActor
  public func onPlan(
    queue: [SpeechUtteranceItem],
    currentIndex: Int,
    voiceId: String,
    attachedDurationsMs: [String: Int],
    generation: UInt64
  ) {
    guard currentIndex >= 0, currentIndex < queue.count else { return }
    let upperBound = min(queue.count, currentIndex + Self.maxLookaheadItems)
    let window = Array(queue[currentIndex..<upperBound])

    lock.lock()
    activeGeneration = generation
    planNonce &+= 1
    let nonce = planNonce
    lock.unlock()

    workerQueue.async { [weak self] in
      self?.executeWindow(
        window: window,
        voiceId: voiceId,
        initialDurationsMs: attachedDurationsMs,
        generation: generation,
        nonce: nonce
      )
    }
  }

  @MainActor
  public func cancelAll() {
    lock.lock()
    activeGeneration &+= 1
    planNonce &+= 1
    lock.unlock()
  }

  // MARK: - Worker Execution

  private func isStale(generation: UInt64, nonce: UInt64) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return activeGeneration != generation || planNonce != nonce
  }

  private func isGenerationCancelled(_ generation: UInt64) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return activeGeneration != generation
  }

  private func executeWindow(
    window: [SpeechUtteranceItem],
    voiceId: String,
    initialDurationsMs: [String: Int],
    generation: UInt64,
    nonce: UInt64
  ) {
    var accumulatedReadyMs = 0
    var consecutiveFromStart = true

    for item in window {
      if isStale(generation: generation, nonce: nonce) { return }

      // Items without `phonemeIds` (e.g. non-zh/en sentence) are skipped without blocking lookahead.
      guard let chunks = item.phonemeIds, !chunks.isEmpty else {
        continue
      }

      if let alreadyMs = initialDurationsMs[item.id], alreadyMs > 0 {
        if consecutiveFromStart {
          accumulatedReadyMs += alreadyMs
          if accumulatedReadyMs >= Self.targetLookaheadMs { return }
        }
        continue
      }

      if consecutiveFromStart && accumulatedReadyMs >= Self.targetLookaheadMs {
        return
      }

      let cacheKey = Self.cacheKey(voiceId: voiceId, item: item)
      let cachedWAVURL = filesystem.speechCacheRoot.appendingPathComponent("\(cacheKey).wav")

      // 1. Speech cache hit check (zero Core ML inference!).
      if let data = try? Data(contentsOf: cachedWAVURL),
        let parsedDurationMs = KokoroWAV.parseWAVDurationMs(data)
      {
        lock.lock()
        let cachedMarks = inMemoryMarksCache[cacheKey]?.marks ?? []
        lock.unlock()
        if isGenerationCancelled(generation) { return }

        let path = cachedWAVURL.path
        runOnMainActor { [deliverAudio] in
          deliverAudio(item.id, path, parsedDurationMs, cachedMarks, generation)
        }
        if consecutiveFromStart {
          accumulatedReadyMs += parsedDurationMs
          if accumulatedReadyMs >= Self.targetLookaheadMs { return }
        }
        continue
      }

      // 2. Run native Core ML synthesis on `KokoroCoreMLBackend`.
      do {
        let output = try backend.synthesize(
          utterance: item,
          voiceId: voiceId,
          isCancelled: { [weak self] in
            self?.isGenerationCancelled(generation) ?? true
          }
        )
        if isGenerationCancelled(generation) { return }

        let savedURL = try filesystem.putSpeechCache(
          key: cacheKey, data: output.wavData, ext: "wav")

        lock.lock()
        inMemoryMarksCache[cacheKey] = (output.durationMs, output.marks)
        if inMemoryMarksCache.count > 256, let arbitrary = inMemoryMarksCache.keys.first {
          inMemoryMarksCache.removeValue(forKey: arbitrary)
        }
        lock.unlock()

        recordRtfSample(
          synthWallMs: output.synthWallMs,
          audioDurationMs: Double(output.durationMs),
          generation: generation
        )

        let path = savedURL.path
        let durMs = output.durationMs
        let marks = output.marks
        runOnMainActor { [deliverAudio] in
          deliverAudio(item.id, path, durMs, marks, generation)
        }

        if consecutiveFromStart {
          accumulatedReadyMs += durMs
          if accumulatedReadyMs >= Self.targetLookaheadMs { return }
        }
      } catch let err as CapacitorPluginError where err.code == "cancelled" {
        return
      } catch {
        consecutiveFromStart = false
        if isGenerationCancelled(generation) { return }
        let reason =
          (error as? CapacitorPluginError)?.code ?? "local-synth-error"
        runOnMainActor { [deliverFailure] in
          deliverFailure(item.id, reason, generation)
        }
      }
    }
  }

  private func recordRtfSample(synthWallMs: Double, audioDurationMs: Double, generation: UInt64) {
    guard audioDurationMs > 1.0, synthWallMs.isFinite, synthWallMs >= 0 else { return }
    let sample = synthWallMs / audioDurationMs
    guard sample.isFinite else { return }

    let alpha = 2.0 / (Self.rtfEmaWindow + 1.0)
    var shouldEmitSlow: Double?
    let updatedEma: Double

    lock.lock()
    rtfSampleCount += 1
    if let prev = rtfEma {
      updatedEma = alpha * sample + (1.0 - alpha) * prev
    } else {
      updatedEma = sample
    }
    rtfEma = updatedEma
    if rtfSampleCount >= Self.rtfMinSamplesForWarning,
      updatedEma >= Self.rtfSlowThreshold,
      emittedSlowForGeneration != generation
    {
      emittedSlowForGeneration = generation
      shouldEmitSlow = updatedEma
    }
    lock.unlock()

    backend.modelManager.recordRuntimeMetrics(
      backend: KokoroManifestCatalog.coreMLBackend, rtf: updatedEma)

    if let slow = shouldEmitSlow {
      runOnMainActor { [emitEngineSlow] in
        emitEngineSlow(slow)
      }
    }
  }

  /// Deterministic SHA-256 speech cache key: `kokoro-<sha256(variant|voiceId|g2pVersion|ids|speeds)>`.
  public static func cacheKey(voiceId: String, item: SpeechUtteranceItem) -> String {
    var payload = "coreml|\(voiceId)|g2p\(g2pCacheVersion)|"
    if let chunks = item.phonemeIds {
      for (cIdx, chunk) in chunks.enumerated() {
        if cIdx > 0 { payload.append(";") }
        payload.append(chunk.map(String.init).joined(separator: ","))
      }
    }
    payload.append("|")
    if let speeds = item.phonemeSpeeds {
      payload.append(
        speeds.map { String(format: "%.4f", locale: Locale(identifier: "en_US_POSIX"), $0) }
          .joined(separator: ","))
    }
    let digest = SHA256.hash(data: Data(payload.utf8))
    let hex = digest.map { String(format: "%02x", $0) }.joined()
    return "kokoro-\(hex)"
  }
}
