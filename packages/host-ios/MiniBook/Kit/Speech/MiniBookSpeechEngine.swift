import AVFoundation
import Foundation
import MediaPlayer
import UIKit

/// Native `@MainActor` Read Aloud engine (`ARCHITECTURE.md` §8.3, §8.5, §8.6, §11).
///
/// Owns:
/// - Native utterance text queue (`enqueue` with `replaceFromId`, `queue-low` when `<= 20` remain,
///   `ended-of-buffer` when exhausted while JS is asleep)
/// - Dual playback backends (`SystemSpeechBackendProtocol` + `AudioFileSpeechBackendProtocol`)
/// - **8 s (`2 s` offline) paragraph-sticky fallback** to `session.systemFallback`: when a synth
///   utterance lacks attached audio past the timeout, switches to `systemFallback` for the rest of
///   `(section, blockIndex)` and returns to the synth voice at the next paragraph once ready
/// - Continuous `AVAudioSession(.playback, mode: .spokenAudio)` + silent keep-alive across pauses
///   and buffering so Bluetooth A2DP / Now Playing never drop
/// - `MPNowPlayingInfoCenter` + `MPRemoteCommandCenter` (play, pause, previous/next sentence)
/// - Native sleep timer (`off` | `minutes` | `endOfSection`, stopping cleanly after current sentence)
/// - `SpeechJournal` atomic position flush on every `utterance-start`
@MainActor
public final class MiniBookSpeechEngine {
  public typealias EventEmitter = @MainActor (_ eventName: String, _ payload: [String: Any]) -> Void

  public static let queueLowThreshold = 20
  public static let systemPrequeueDepth = 3

  public enum Status: String, Equatable, Sendable {
    case idle = "idle"
    case playing = "playing"
    case paused = "paused"
    case buffering = "buffering"
    case endedOfBuffer = "ended-of-buffer"
  }

  public let filesystem: MiniBookFilesystem
  public let journal: SpeechJournal
  public let systemBackend: SystemSpeechBackendProtocol
  public let fileBackend: AudioFileSpeechBackendProtocol
  public var localSynth: LocalSpeechSynthesizing?

  private let emitEvent: EventEmitter
  private let isOnline: () -> Bool
  private let nowUptime: () -> TimeInterval
  private let integratesWithSystem: Bool
  public var bufferingTimeoutOnline: TimeInterval
  public var bufferingTimeoutOffline: TimeInterval
  /// Local Kokoro synthesis fallback timeout (`8.0 s`, independent of `isOnline()`).
  public var localSynthFallbackTimeout: TimeInterval
  /// When `false` (unit tests), inter-sentence `pauseAfterMs` gaps execute with minimal/zero delay if desired.
  public var pauseScaleOverride: Double?

  private var session: SpeechSessionSpec?
  private var queue: [SpeechUtteranceItem] = []
  private var currentIndex: Int = 0
  private var attachedAudio: [String: AttachedUtteranceAudio] = [:]
  private var failedLocalSynthIds: Set<String> = []
  private var planGeneration: UInt64 = 0
  /// Utterance IDs currently handed to `systemBackend` (up to `systemPrequeueDepth`).
  private var systemPrequeuedIds: [String] = []

  private var status: Status = .idle
  private var playWhenReady = false
  private var usingFallback = false
  private var queueLowEmitted = false
  /// Paragraph `(section, blockIndex)` locked to `systemFallback` after a buffering timeout or file error.
  private var stickyFallbackParagraph: (section: Int, blockIndex: Int)?

  private var sleep = SpeechSleepTimer.off
  private var stopAfterCurrentUtterance = false
  private var sleepTimer: Timer?
  private var bufferingTimer: Timer?
  private var interUtterancePauseTimer: Timer?
  private var wasPlayingBeforeInterruption = false

  private var notificationTokens: [NSObjectProtocol] = []
  private var remoteTargets: [(MPRemoteCommand, Any)] = []
  private var artworkURLString: String?
  private var artworkImage: UIImage?
  private var artworkTask: URLSessionDataTask?
  private var invalidated = false

  public init(
    filesystem: MiniBookFilesystem,
    systemBackend: SystemSpeechBackendProtocol? = nil,
    fileBackend: AudioFileSpeechBackendProtocol? = nil,
    localSynth: LocalSpeechSynthesizing? = nil,
    emit: @escaping EventEmitter,
    isOnline: @escaping () -> Bool = { true },
    nowUptime: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
    bufferingTimeoutOnline: TimeInterval = 8.0,
    bufferingTimeoutOffline: TimeInterval = 2.0,
    localSynthFallbackTimeout: TimeInterval? = nil,
    integratesWithSystem: Bool = true
  ) {
    self.filesystem = filesystem
    self.journal = SpeechJournal(filesystem: filesystem)
    self.systemBackend = systemBackend ?? AVSpeechSynthesizerBackend()
    self.fileBackend = fileBackend ?? AVQueuePlayerSpeechBackend()
    self.localSynth = localSynth
    self.emitEvent = emit
    self.isOnline = isOnline
    self.nowUptime = nowUptime
    self.bufferingTimeoutOnline = bufferingTimeoutOnline
    self.bufferingTimeoutOffline = bufferingTimeoutOffline
    self.localSynthFallbackTimeout = localSynthFallbackTimeout ?? 20.0
    self.integratesWithSystem = integratesWithSystem

    wireBackendCallbacks()
    if integratesWithSystem {
      configureAudioSession()
      observeSystemNotifications()
      registerRemoteCommands()
    }
  }

  public func invalidate() {
    guard !invalidated else { return }
    invalidated = true
    planGeneration &+= 1
    localSynth?.cancelAll()
    cancelAllTimers()
    systemBackend.stopAll()
    fileBackend.stop()
    artworkTask?.cancel()
    notificationTokens.forEach { NotificationCenter.default.removeObserver($0) }
    notificationTokens.removeAll()
    for (cmd, target) in remoteTargets { cmd.removeTarget(target) }
    remoteTargets.removeAll()
    if integratesWithSystem {
      MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
    }
  }

  // MARK: - Public API (`MiniBookNativeBridge.speech*`)

  public func voices() -> [[String: Any]] {
    systemBackend.availableVoices()
  }

  public func load(_ newSession: SpeechSessionSpec) {
    planGeneration &+= 1
    localSynth?.cancelAll()
    cancelPlaybackPipelines()
    session = newSession
    queue.removeAll()
    currentIndex = 0
    attachedAudio.removeAll()
    failedLocalSynthIds.removeAll()
    usingFallback = false
    queueLowEmitted = false
    stickyFallbackParagraph = nil
    stopAfterCurrentUtterance = false
    playWhenReady = false
    status = .idle
    loadArtworkIfNeeded(newSession.coverUrl)
    emitCurrentState()
  }

  public func enqueue(items: [SpeechUtteranceItem], replaceFromId: String?) {
    var appendedCount = 0
    var upsertedCurrentWithoutAudio = false
    var replacedIdxAtOrBeforeCurrent: Int?
    let hasReplaceFrom = (replaceFromId?.isEmpty == false)
    if let replaceFromId, !replaceFromId.isEmpty,
      let idx = queue.firstIndex(where: { $0.id == replaceFromId })
    {
      queueLowEmitted = false
      if idx <= currentIndex, playWhenReady {
        // Replacing at or before the active playhead while playing restarts cleanly from `idx`.
        planGeneration &+= 1
        localSynth?.cancelAll()
        cancelPlaybackPipelines()
        queue.removeSubrange(idx..<queue.count)
        queue.append(contentsOf: items)
        currentIndex = min(idx, max(0, queue.count - 1))
        notifyLocalSynthPlanIfNeeded()
        advancePlayhead()
        return
      } else {
        if idx <= currentIndex {
          replacedIdxAtOrBeforeCurrent = idx
        }
        let removedIds = Set(queue[idx...].map(\.id))
        queue.removeSubrange(idx..<queue.count)
        if systemPrequeuedIds.contains(where: removedIds.contains) {
          systemPrequeuedIds.removeAll(where: removedIds.contains)
        }
      }
    }

    var indexById: [String: Int] = [:]
    indexById.reserveCapacity(queue.count)
    for (i, qItem) in queue.enumerated() { indexById[qItem.id] = i }

    for item in items {
      if let existingIdx = indexById[item.id] {
        // Upsert in-place (preserves `attachedAudio[item.id]` when JS re-enqueues with `phonemeIds`).
        let hadPhonemes = queue[existingIdx].phonemeIds?.isEmpty == false
        queue[existingIdx] = item
        if !hadPhonemes, item.phonemeIds?.isEmpty == false {
          failedLocalSynthIds.remove(item.id)
          if existingIdx == currentIndex, attachedAudio[item.id] == nil {
            upsertedCurrentWithoutAudio = true
          }
        }
      } else {
        indexById[item.id] = queue.count
        queue.append(item)
        appendedCount += 1
      }
    }
    if let replacedIdx = replacedIdxAtOrBeforeCurrent {
      currentIndex = min(replacedIdx, max(0, queue.count - 1))
    }
    if appendedCount > 0 {
      queueLowEmitted = false
    }

    notifyLocalSynthPlanIfNeeded(allowWhenPaused: hasReplaceFrom && status == .paused)

    if !hasReplaceFrom, status == .endedOfBuffer, currentIndex < queue.count {
      // Late top-up arrived after natural buffer exhaustion (not user-paused): auto-continue!
      activateAudioSession()
      playWhenReady = true
      notifyLocalSynthPlanIfNeeded()
      advancePlayhead()
    } else if upsertedCurrentWithoutAudio, playWhenReady, status == .buffering {
      advancePlayhead()
    } else if playWhenReady, status == .playing, !systemPrequeuedIds.isEmpty {
      topUpSystemPrequeueIfAllowed()
    }
  }

  public func attachAudio(
    id: String, path: String, durationMs: Int?, marks: [SpeechWordMark]
  ) {
    guard let resolved = try? filesystem.resolveJailed(path, allowRootItself: false) else {
      return
    }
    failedLocalSynthIds.remove(id)
    attachedAudio[id] = AttachedUtteranceAudio(
      path: resolved.path, durationMs: durationMs, marks: marks)

    // If currently buffering waiting for this exact utterance, start immediately!
    if playWhenReady, status == .buffering, let cur = currentUtterance, cur.id == id {
      bufferingTimer?.invalidate()
      bufferingTimer = nil
      advancePlayhead()
    }
  }

  /// Delivers audio synthesized natively by `KokoroSynthQueue` (drops stale generation results).
  public func attachLocalSynthAudio(
    id: String, path: String, durationMs: Int, marks: [SpeechWordMark], generation: UInt64
  ) {
    guard generation == planGeneration else { return }
    attachAudio(id: id, path: path, durationMs: durationMs, marks: marks)
  }

  /// Marks an utterance failed by `KokoroSynthQueue` (NaN, silent, model error) -> paragraph fallback.
  public func markLocalSynthFailed(id: String, reason: String, generation: UInt64) {
    guard generation == planGeneration else { return }
    failedLocalSynthIds.insert(id)
    if playWhenReady, status == .buffering, let cur = currentUtterance, cur.id == id {
      bufferingTimer?.invalidate()
      bufferingTimer = nil
      handleFilePlaybackFailure(id: id, reason: reason)
    }
  }

  public func play() {
    guard session != nil else { return }
    if status == .endedOfBuffer, currentIndex >= queue.count {
      if !queue.isEmpty { currentIndex = 0 }
    }
    guard !queue.isEmpty, currentIndex < queue.count else {
      status = queue.isEmpty ? .idle : .endedOfBuffer
      emitCurrentState()
      return
    }
    activateAudioSession()
    playWhenReady = true
    notifyLocalSynthPlanIfNeeded()
    if status == .playing && (!systemPrequeuedIds.isEmpty || interUtterancePauseTimer != nil) {
      emitCurrentState()
      return
    }
    advancePlayhead()
  }

  public func pause() {
    guard status != .idle else { return }
    playWhenReady = false
    planGeneration &+= 1
    localSynth?.cancelAll()
    cancelPlaybackPipelines()
    status = .paused
    emitCurrentState()
  }

  public func stop() {
    playWhenReady = false
    planGeneration &+= 1
    localSynth?.cancelAll()
    cancelAllTimers()
    cancelPlaybackPipelines()
    sleep = .off
    stopAfterCurrentUtterance = false
    stickyFallbackParagraph = nil
    usingFallback = false
    queue.removeAll()
    attachedAudio.removeAll()
    failedLocalSynthIds.removeAll()
    currentIndex = 0
    let hadSession = session != nil
    session = nil
    status = .idle
    if hadSession {
      emitEvent("speech-ended", ["reason": "stopped"])
    }
    emitCurrentState()
    if integratesWithSystem {
      MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
      try? AVAudioSession.sharedInstance().setActive(
        false, options: [.notifyOthersOnDeactivation])
    }
  }

  public func seekTo(id: String) {
    guard let idx = queue.firstIndex(where: { $0.id == id }) else { return }
    planGeneration &+= 1
    localSynth?.cancelAll()
    cancelPlaybackPipelines()
    stickyFallbackParagraph = nil
    usingFallback = false
    queueLowEmitted = false
    currentIndex = idx
    if playWhenReady {
      notifyLocalSynthPlanIfNeeded()
      advancePlayhead()
    } else {
      status = (session == nil) ? .idle : .paused
      emitCurrentState()
    }
  }

  /// Lock-screen / Control Center sentence skip (`previousTrackCommand` / `nextTrackCommand`).
  @discardableResult
  public func stepSentence(delta: Int) -> Bool {
    guard !queue.isEmpty else { return false }
    let nextIdx = max(0, min(queue.count - 1, currentIndex + delta))
    seekTo(id: queue[nextIdx].id)
    return true
  }

  public func setRate(_ newRate: Double) {
    let clamped = SpeechSessionSpec.clampRate(newRate)
    session?.rate = clamped
    fileBackend.setRate(clamped)
    if playWhenReady, !systemPrequeuedIds.isEmpty {
      // AVSpeechSynthesizer applies rate per utterance; restart current utterance at new rate.
      cancelPlaybackPipelines()
      advancePlayhead()
    } else {
      emitCurrentState()
    }
  }

  public func setVoice(_ newVoice: SpeechVoiceRef) {
    let voiceChanged = (session?.voice != newVoice)
    planGeneration &+= 1
    localSynth?.cancelAll()
    failedLocalSynthIds.removeAll()
    if voiceChanged {
      attachedAudio.removeAll()
    }
    session?.voice = newVoice
    stickyFallbackParagraph = nil
    usingFallback = false
    cancelPlaybackPipelines()
    if playWhenReady {
      notifyLocalSynthPlanIfNeeded()
      advancePlayhead()
    } else {
      notifyLocalSynthPlanIfNeeded(allowWhenPaused: status == .paused)
      emitCurrentState()
    }
  }

  public func setSleepTimer(mode: String?, minutes: Int) {
    sleepTimer?.invalidate()
    sleepTimer = nil
    stopAfterCurrentUtterance = false
    let now = nowUptime()
    sleep = SpeechSleepTimer.make(mode: mode, minutes: minutes, nowUptime: now)
    emitSleepTimerEvent(expired: false)
    emitCurrentState()

    if sleep.mode == .minutes {
      let timer = Timer(timeInterval: 0.5, repeats: true) { @Sendable [weak self] _ in
        runOnMainActor { [weak self] in self?.tickSleepTimer() }
      }
      RunLoop.main.add(timer, forMode: .common)
      sleepTimer = timer
    }
  }

  public func getState() -> [String: Any] {
    let cur = currentUtterance
    let now = nowUptime()
    return [
      "status": status.rawValue,
      "bookId": session?.bookId ?? NSNull(),
      "currentUtteranceId": cur?.id ?? NSNull(),
      "section": cur?.section ?? NSNull(),
      "offset": cur?.start ?? NSNull(),
      "rate": session?.rate ?? 1.0,
      "voice": session?.voice.jsonObject ?? NSNull(),
      "usingFallback": usingFallback,
      "sleepTimer": sleep.stateObject(nowUptime: now),
    ]
  }

  public func readJournal() -> [String: Any] {
    ["checkpoint": journal.readCheckpoint()?.jsonObject ?? NSNull()]
  }

  // MARK: - Core State Machine & 8s Paragraph-Sticky Fallback

  private var currentUtterance: SpeechUtteranceItem? {
    if currentIndex >= 0, currentIndex < queue.count {
      return queue[currentIndex]
    }
    if status == .endedOfBuffer, let last = queue.last {
      return last
    }
    return nil
  }

  private func notifyLocalSynthPlanIfNeeded(allowWhenPaused: Bool = false) {
    guard playWhenReady || allowWhenPaused,
      let session,
      case .kokoro(let voiceId) = session.voice,
      currentIndex >= 0, currentIndex < queue.count,
      let localSynth
    else { return }

    var durations: [String: Int] = [:]
    for (id, audio) in attachedAudio where FileManager.default.fileExists(atPath: audio.path) {
      durations[id] = max(1, audio.durationMs ?? 2_000)
    }
    localSynth.onPlan(
      queue: queue,
      currentIndex: currentIndex,
      voiceId: voiceId,
      attachedDurationsMs: durations,
      generation: planGeneration
    )
  }

  private func advancePlayhead() {
    guard playWhenReady, let session else { return }
    guard currentIndex < queue.count else {
      playWhenReady = false
      usingFallback = false
      fileBackend.stopSilentKeepAlive()
      status = .endedOfBuffer
      emitEvent("speech-ended", ["reason": "end-of-buffer"])
      emitCurrentState()
      return
    }

    let item = queue[currentIndex]

    // Clear paragraph-sticky fallback as soon as we enter a new paragraph `(section, blockIndex)`.
    if let sticky = stickyFallbackParagraph,
      sticky.section != item.section || sticky.blockIndex != item.blockIndex
    {
      stickyFallbackParagraph = nil
    }

    // Case 1: Session voice is a native system voice.
    if case .system(let voiceId, _) = session.voice {
      usingFallback = false
      speakWithSystem(from: currentIndex, voiceId: voiceId, allowPrequeue: true)
      return
    }

    // Case 2: Paragraph-sticky fallback is active for this paragraph.
    if stickyFallbackParagraph != nil, let fallback = session.systemFallback,
      case .system(let fbVoiceId, _) = fallback
    {
      usingFallback = true
      speakWithSystem(from: currentIndex, voiceId: fbVoiceId, allowPrequeue: false)
      return
    }

    // Case 3: Kokoro local neural voice (`TTS_V2_SPEC.md` §5.2 & §5.3).
    if case .kokoro = session.voice {
      // Missing `phonemeIds` (e.g. non-zh/en sentence) -> immediate non-sticky system fallback!
      if item.phonemeIds == nil || item.phonemeIds?.isEmpty == true {
        if let fallback = session.systemFallback, case .system(let fbVoiceId, _) = fallback {
          usingFallback = true
          speakWithSystem(from: currentIndex, voiceId: fbVoiceId, allowPrequeue: false)
        } else {
          currentIndex += 1
          advancePlayhead()
        }
        return
      }
      // Already-failed local synthesis for this utterance -> immediate paragraph-sticky fallback.
      if failedLocalSynthIds.contains(item.id) {
        handleFilePlaybackFailure(id: item.id, reason: "local-synth-error")
        return
      }
    }

    // Case 4: Synth voice (`edge` / `openai` / `qwen` / `kokoro`) with attached audio ready on disk.
    if let audio = attachedAudio[item.id],
      FileManager.default.fileExists(atPath: audio.path)
    {
      usingFallback = false
      status = .playing
      emitCurrentState()
      fileBackend.playFile(
        utteranceId: item.id,
        fileURL: URL(fileURLWithPath: audio.path),
        rate: session.rate,
        marks: audio.marks
      )
      return
    }

    // Case 5: Synth voice without attached audio -> enter `buffering` + silent keep-alive + timer.
    usingFallback = false
    status = .buffering
    fileBackend.startSilentKeepAlive()
    emitCurrentState()
    armBufferingFallbackTimer(for: item.id, isLocalKokoro: session.voice.isKokoro)
  }

  private func speakWithSystem(from index: Int, voiceId: String?, allowPrequeue: Bool) {
    guard let session, index < queue.count else { return }
    fileBackend.stopSilentKeepAlive()
    status = .playing
    emitCurrentState()
    if systemPrequeuedIds.isEmpty {
      let item = queue[index]
      systemPrequeuedIds.append(item.id)
      systemBackend.enqueue(item, voiceId: voiceId, rate: session.rate)
    }
    if allowPrequeue {
      topUpSystemPrequeueIfAllowed()
    }
  }

  private func topUpSystemPrequeueIfAllowed() {
    guard let session, case .system(let voiceId, _) = session.voice,
      !stopAfterCurrentUtterance, sleep.mode != .endOfSection
    else { return }
    while systemPrequeuedIds.count < Self.systemPrequeueDepth {
      guard let lastId = systemPrequeuedIds.last,
        let lastIdx = queue.firstIndex(where: { $0.id == lastId }),
        lastIdx + 1 < queue.count
      else { break }
      let nextItem = queue[lastIdx + 1]
      systemPrequeuedIds.append(nextItem.id)
      systemBackend.enqueue(nextItem, voiceId: voiceId, rate: session.rate)
    }
  }

  private func armBufferingFallbackTimer(for utteranceId: String, isLocalKokoro: Bool = false) {
    bufferingTimer?.invalidate()
    let online = isOnline()
    let timeout: TimeInterval
    if isLocalKokoro {
      timeout = max(0.01, localSynthFallbackTimeout)
    } else {
      timeout = max(0.01, online ? bufferingTimeoutOnline : bufferingTimeoutOffline)
    }
    let timer = Timer(timeInterval: timeout, repeats: false) { @Sendable [weak self] _ in
      runOnMainActor { [weak self] in
        self?.handleBufferingTimeout(
          utteranceId: utteranceId, wasOnline: online, isLocalKokoro: isLocalKokoro)
      }
    }
    RunLoop.main.add(timer, forMode: .common)
    bufferingTimer = timer
  }

  private func handleBufferingTimeout(
    utteranceId: String, wasOnline: Bool, isLocalKokoro: Bool = false
  ) {
    bufferingTimer = nil
    guard playWhenReady, status == .buffering, let session, let item = currentUtterance,
      item.id == utteranceId
    else { return }

    // Check if audio arrived just in time.
    if let audio = attachedAudio[item.id], FileManager.default.fileExists(atPath: audio.path) {
      advancePlayhead()
      return
    }

    // ARCHITECTURE.md §8.5 rule 2 & TTS_V2_SPEC.md §5.2: fall back to system voice for this paragraph.
    if let fallback = session.systemFallback, case .system(let fbVoiceId, _) = fallback {
      stickyFallbackParagraph = (section: item.section, blockIndex: item.blockIndex)
      usingFallback = true
      let reason = isLocalKokoro ? "local-synth-timeout" : (wasOnline ? "timeout" : "offline")
      emitEvent("speech-fallback", ["reason": reason, "utteranceId": item.id])
      speakWithSystem(from: currentIndex, voiceId: fbVoiceId, allowPrequeue: false)
    }
    // Rule 3: if fallback is off (`systemFallback == nil`), stay in `buffering` until audio arrives or user pauses.
  }

  // MARK: - Backend Event Handlers

  private func wireBackendCallbacks() {
    systemBackend.onUtteranceStart = { [weak self] id in
      self?.didStartUtterance(id: id)
    }
    systemBackend.onUtteranceWord = { [weak self] id, start, end in
      self?.emitEvent("utterance-word", ["id": id, "start": start, "end": end])
    }
    systemBackend.onUtteranceFinish = { [weak self] id in
      self?.didFinishSystemUtterance(id: id)
    }
    systemBackend.onUtteranceError = { [weak self] id, _ in
      self?.didFinishSystemUtterance(id: id)
    }

    fileBackend.onPlaybackStart = { [weak self] id in
      self?.didStartUtterance(id: id)
    }
    fileBackend.onWordMark = { [weak self] id, mark in
      var payload: [String: Any] = [
        "id": id,
        "start": mark.start,
        "end": mark.end,
        "timeMs": mark.timeMs,
      ]
      if let d = mark.durationMs { payload["durationMs"] = d }
      self?.emitEvent("utterance-word", payload)
    }
    fileBackend.onPlaybackFinish = { [weak self] id in
      self?.didFinishFileUtterance(id: id)
    }
    fileBackend.onPlaybackError = { [weak self] id, reason in
      self?.handleFilePlaybackFailure(id: id, reason: reason)
    }
  }

  private func didStartUtterance(id: String) {
    guard let session, let idx = queue.firstIndex(where: { $0.id == id }) else { return }
    currentIndex = idx
    let item = queue[idx]
    status = .playing

    // Persist checkpoint atomically on every utterance-start (`ARCHITECTURE.md` §8.6).
    journal.recordUtteranceStart(bookId: session.bookId, utterance: item)

    emitEvent(
      "utterance-start",
      [
        "id": item.id,
        "section": item.section,
        "start": item.start,
        "end": item.end,
        "usingFallback": usingFallback,
      ])
    emitCurrentState()

    let remaining = max(0, queue.count - idx - 1)
    if remaining <= Self.queueLowThreshold {
      if !queueLowEmitted {
        queueLowEmitted = true
        emitEvent("queue-low", ["remaining": remaining])
      }
    } else {
      queueLowEmitted = false
    }
  }

  private func didFinishSystemUtterance(id: String) {
    systemPrequeuedIds.removeAll { $0 == id }
    guard playWhenReady, let idx = queue.firstIndex(where: { $0.id == id }) else { return }
    let finished = queue[idx]
    emitEvent("utterance-done", ["id": finished.id])

    if checkSleepExpiryAfterFinishing(finished, at: idx) {
      return
    }

    currentIndex = idx + 1
    notifyLocalSynthPlanIfNeeded()
    if !systemPrequeuedIds.isEmpty {
      // Next utterance is already queued in `AVSpeechSynthesizer` (`postUtteranceDelay` handles pause).
      topUpSystemPrequeueIfAllowed()
    } else {
      advancePlayhead()
    }
  }

  private func didFinishFileUtterance(id: String) {
    guard playWhenReady, let session, let idx = queue.firstIndex(where: { $0.id == id }) else {
      return
    }
    let finished = queue[idx]
    emitEvent("utterance-done", ["id": finished.id])

    if checkSleepExpiryAfterFinishing(finished, at: idx) {
      return
    }

    currentIndex = idx + 1
    notifyLocalSynthPlanIfNeeded()
    guard currentIndex < queue.count else {
      advancePlayhead()
      return
    }

    // Hold audio continuity with silent keep-alive during inter-sentence `pauseAfterMs / rate`.
    let scale = pauseScaleOverride ?? (1.0 / max(0.5, session.rate))
    let pauseSec = max(0.0, (Double(finished.pauseAfterMs) / 1000.0) * scale)
    if pauseSec <= 0.005 {
      advancePlayhead()
      return
    }
    fileBackend.startSilentKeepAlive()
    interUtterancePauseTimer?.invalidate()
    let timer = Timer(timeInterval: pauseSec, repeats: false) { @Sendable [weak self] _ in
      runOnMainActor { [weak self] in
        self?.interUtterancePauseTimer = nil
        self?.advancePlayhead()
      }
    }
    RunLoop.main.add(timer, forMode: .common)
    interUtterancePauseTimer = timer
  }

  private func handleFilePlaybackFailure(id: String, reason: String) {
    guard playWhenReady, let session, let item = currentUtterance, item.id == id else { return }
    if let fallback = session.systemFallback, case .system(let fbVoiceId, _) = fallback {
      stickyFallbackParagraph = (section: item.section, blockIndex: item.blockIndex)
      usingFallback = true
      emitEvent("speech-fallback", ["reason": reason, "utteranceId": item.id])
      speakWithSystem(from: currentIndex, voiceId: fbVoiceId, allowPrequeue: false)
    } else {
      pause()
    }
  }

  // MARK: - Sleep Timer Expiry

  private func tickSleepTimer() {
    guard sleep.mode == .minutes else {
      sleepTimer?.invalidate()
      sleepTimer = nil
      return
    }
    let rem = sleep.remainingMs(nowUptime: nowUptime()) ?? 0
    if rem <= 0 {
      sleepTimer?.invalidate()
      sleepTimer = nil
      if status == .playing, currentUtterance != nil {
        // Finish the current sentence cleanly, then pause (`PRODUCT_DESIGN.md` §4.6).
        stopAfterCurrentUtterance = true
        // Cancel any pre-queued subsequent utterances beyond the currently speaking one.
        emitSleepTimerEvent(remainingOverride: 0, expired: false)
      } else {
        completeSleepTimerPause()
      }
      return
    }
    emitSleepTimerEvent(remainingOverride: rem, expired: false)
  }

  private func checkSleepExpiryAfterFinishing(_ finished: SpeechUtteranceItem, at index: Int)
    -> Bool
  {
    if stopAfterCurrentUtterance {
      currentIndex = min(index + 1, queue.count)
      completeSleepTimerPause()
      return true
    }
    if sleep.mode == .endOfSection {
      let nextIndex = index + 1
      let crossesSection =
        nextIndex >= queue.count || queue[nextIndex].section != finished.section
      if crossesSection {
        currentIndex = min(nextIndex, queue.count)
        completeSleepTimerPause()
        return true
      }
    }
    return false
  }

  private func completeSleepTimerPause() {
    stopAfterCurrentUtterance = false
    sleepTimer?.invalidate()
    sleepTimer = nil
    sleep = .off
    playWhenReady = false
    planGeneration &+= 1
    localSynth?.cancelAll()
    cancelPlaybackPipelines()
    status = .paused
    emitSleepTimerEvent(remainingOverride: 0, expired: true)
    emitEvent("speech-ended", ["reason": "sleep-timer"])
    emitCurrentState()
  }

  // MARK: - State, Now Playing & Audio Session

  private func emitCurrentState() {
    let state = getState()
    emitEvent("speech-state", state)
    updateNowPlaying()
  }

  private func emitSleepTimerEvent(remainingOverride: Int? = nil, expired: Bool) {
    var payload: [String: Any] = ["mode": sleep.mode.rawValue]
    if let rem = remainingOverride ?? sleep.remainingMs(nowUptime: nowUptime()) {
      payload["remainingMs"] = rem
    }
    if expired { payload["expired"] = true }
    emitEvent("sleep-timer", payload)
  }

  private func cancelPlaybackPipelines() {
    bufferingTimer?.invalidate()
    bufferingTimer = nil
    interUtterancePauseTimer?.invalidate()
    interUtterancePauseTimer = nil
    systemPrequeuedIds.removeAll()
    systemBackend.stopAll()
    fileBackend.stop()
  }

  private func cancelAllTimers() {
    sleepTimer?.invalidate()
    sleepTimer = nil
    bufferingTimer?.invalidate()
    bufferingTimer = nil
    interUtterancePauseTimer?.invalidate()
    interUtterancePauseTimer = nil
  }

  private func configureAudioSession() {
    try? AVAudioSession.sharedInstance().setCategory(
      .playback, mode: .spokenAudio, policy: .longFormAudio)
  }

  private func activateAudioSession() {
    guard integratesWithSystem else { return }
    configureAudioSession()
    try? AVAudioSession.sharedInstance().setActive(true)
  }

  private func observeSystemNotifications() {
    let center = NotificationCenter.default
    notificationTokens.append(
      center.addObserver(
        forName: AVAudioSession.interruptionNotification, object: nil, queue: .main
      ) { @Sendable [weak self] note in
        let typeRaw = (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? NSNumber)?.uintValue
        let optsRaw = (note.userInfo?[AVAudioSessionInterruptionOptionKey] as? NSNumber)?.uintValue
        runOnMainActor { [weak self] in
          self?.handleInterruption(typeRaw: typeRaw, optionsRaw: optsRaw)
        }
      })
    notificationTokens.append(
      center.addObserver(
        forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main
      ) { @Sendable [weak self] note in
        let reasonRaw = (note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? NSNumber)?.uintValue
        runOnMainActor { [weak self] in self?.handleRouteChange(reasonRaw: reasonRaw) }
      })
  }

  private func handleInterruption(typeRaw: UInt?, optionsRaw: UInt?) {
    guard let typeRaw, let type = AVAudioSession.InterruptionType(rawValue: typeRaw) else { return }
    switch type {
    case .began:
      wasPlayingBeforeInterruption = playWhenReady
      if playWhenReady { pause() }
    case .ended:
      let opts = AVAudioSession.InterruptionOptions(rawValue: optionsRaw ?? 0)
      if wasPlayingBeforeInterruption, opts.contains(.shouldResume) {
        play()
      }
      wasPlayingBeforeInterruption = false
    @unknown default:
      break
    }
  }

  private func handleRouteChange(reasonRaw: UInt?) {
    guard let reasonRaw, let reason = AVAudioSession.RouteChangeReason(rawValue: reasonRaw) else {
      return
    }
    if reason == .oldDeviceUnavailable, playWhenReady {
      pause()
    }
  }

  private func registerRemoteCommands() {
    let center = MPRemoteCommandCenter.shared()
    func add(
      _ command: MPRemoteCommand,
      _ handler: @escaping @MainActor (MPRemoteCommandEvent) -> MPRemoteCommandHandlerStatus
    ) {
      command.isEnabled = true
      let target = command.addTarget { @Sendable event in
        let box = UncheckedSendableBox(event)
        if Thread.isMainThread {
          return MainActor.assumeIsolated { handler(box.value) }
        }
        DispatchQueue.main.async { MainActor.assumeIsolated { _ = handler(box.value) } }
        return .success
      }
      remoteTargets.append((command, target))
    }

    add(center.playCommand) { [weak self] _ in
      guard let self, self.session != nil else { return .noActionableNowPlayingItem }
      self.play()
      return .success
    }
    add(center.pauseCommand) { [weak self] _ in
      guard let self, self.session != nil else { return .noActionableNowPlayingItem }
      self.pause()
      return .success
    }
    add(center.togglePlayPauseCommand) { [weak self] _ in
      guard let self, self.session != nil else { return .noActionableNowPlayingItem }
      if self.playWhenReady { self.pause() } else { self.play() }
      return .success
    }
    add(center.nextTrackCommand) { [weak self] _ in
      guard let self, self.stepSentence(delta: 1) else { return .noActionableNowPlayingItem }
      return .success
    }
    add(center.previousTrackCommand) { [weak self] _ in
      guard let self, self.stepSentence(delta: -1) else { return .noActionableNowPlayingItem }
      return .success
    }
    center.skipForwardCommand.isEnabled = false
    center.skipBackwardCommand.isEnabled = false
  }

  private func updateNowPlaying() {
    guard integratesWithSystem else { return }
    let center = MPNowPlayingInfoCenter.default()
    guard let session else {
      center.nowPlayingInfo = nil
      return
    }
    let activePlayback = (status == .playing || status == .buffering)
    var info: [String: Any] = [
      MPMediaItemPropertyTitle: session.chapterTitle.isEmpty ? session.title : session.chapterTitle,
      MPMediaItemPropertyArtist: session.title,
      MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.audio.rawValue,
      MPNowPlayingInfoPropertyPlaybackRate: activePlayback ? session.rate : 0.0,
      MPNowPlayingInfoPropertyDefaultPlaybackRate: session.rate,
    ]
    if !session.author.isEmpty {
      info[MPMediaItemPropertyAlbumTitle] = session.author
    }
    if !queue.isEmpty {
      info[MPNowPlayingInfoPropertyPlaybackQueueCount] = queue.count
      info[MPNowPlayingInfoPropertyPlaybackQueueIndex] = min(currentIndex, queue.count - 1)
    }
    if let image = artworkImage {
      let box = UncheckedSendableBox(image)
      info[MPMediaItemPropertyArtwork] = MPMediaItemArtwork(boundsSize: image.size) { @Sendable _ in
        box.value
      }
    }
    center.nowPlayingInfo = info
  }

  private func loadArtworkIfNeeded(_ rawURL: String?) {
    guard rawURL != artworkURLString else { return }
    artworkTask?.cancel()
    artworkTask = nil
    artworkURLString = rawURL
    artworkImage = nil
    guard let rawURL, !rawURL.isEmpty else { return }

    if rawURL.hasPrefix("data:"), let data = try? MiniBookFilesystem.decodeBase64(rawURL),
      let img = UIImage(data: data)
    {
      artworkImage = img
      updateNowPlaying()
      return
    }
    if rawURL.hasPrefix(CapacitorServer.serverURL + CapacitorServer.filePrefix) {
      let encoded = String(
        rawURL.dropFirst((CapacitorServer.serverURL + CapacitorServer.filePrefix).count))
      let path = CapacitorPath.lenientPercentDecode(encoded)
      if let canonicalPath = filesystem.canonicalAllowedServedPath(path),
        let data = try? Data(contentsOf: URL(fileURLWithPath: canonicalPath)),
        let img = UIImage(data: data)
      {
        artworkImage = img
        updateNowPlaying()
      }
      return
    }
    if let local = try? filesystem.resolveJailed(rawURL, allowRootItself: false),
      let data = try? Data(contentsOf: local),
      let img = UIImage(data: data)
    {
      artworkImage = img
      updateNowPlaying()
      return
    }
  }
}
