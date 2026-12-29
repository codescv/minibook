import AVFoundation
import Foundation

// MARK: - Backend Protocols (Injectable for Deterministic Unit Tests)

@MainActor
public protocol SystemSpeechBackendProtocol: AnyObject {
  var onUtteranceStart: (@MainActor (String) -> Void)? { get set }
  var onUtteranceWord: (@MainActor (String, Int, Int) -> Void)? { get set }
  var onUtteranceFinish: (@MainActor (String) -> Void)? { get set }
  var onUtteranceError: (@MainActor (String, String) -> Void)? { get set }

  func availableVoices() -> [[String: Any]]
  func enqueue(_ item: SpeechUtteranceItem, voiceId: String?, rate: Double)
  func stopAll()
}

@MainActor
public protocol AudioFileSpeechBackendProtocol: AnyObject {
  var onPlaybackStart: (@MainActor (String) -> Void)? { get set }
  var onWordMark: (@MainActor (String, SpeechWordMark) -> Void)? { get set }
  var onPlaybackFinish: (@MainActor (String) -> Void)? { get set }
  var onPlaybackError: (@MainActor (String, String) -> Void)? { get set }

  func playFile(
    utteranceId: String, fileURL: URL, rate: Double, marks: [SpeechWordMark])
  func setRate(_ rate: Double)
  func pause()
  func stop()
  func startSilentKeepAlive()
  func stopSilentKeepAlive()
}

// MARK: - System TTS Backend (`AVSpeechSynthesizer`)

@MainActor
public final class AVSpeechSynthesizerBackend: NSObject, SystemSpeechBackendProtocol {
  public var onUtteranceStart: (@MainActor (String) -> Void)?
  public var onUtteranceWord: (@MainActor (String, Int, Int) -> Void)?
  public var onUtteranceFinish: (@MainActor (String) -> Void)?
  public var onUtteranceError: (@MainActor (String, String) -> Void)?

  private let synthesizer = AVSpeechSynthesizer()
  private var utteranceIds: [ObjectIdentifier: String] = [:]
  private var generation: UInt64 = 0
  private var utteranceGenerations: [ObjectIdentifier: UInt64] = [:]

  public override init() {
    super.init()
    synthesizer.delegate = self
  }

  /// Lightweight value descriptor mirroring `AVSpeechSynthesisVoice` metadata so filtering,
  /// deduplication, and Spoken Content fallback ranking can be unit-tested deterministically.
  public struct VoiceCandidate: Equatable, Sendable {
    public let identifier: String
    public let name: String
    public let language: String
    /// `3` = `.premium` (`neural`), `2` = `.enhanced` (`enhanced`), `1` = `.default` (`compact`).
    public let qualityRank: Int
    public let isNovelty: Bool
    public let isPersonal: Bool

    public init(
      identifier: String,
      name: String,
      language: String,
      qualityRank: Int,
      isNovelty: Bool = false,
      isPersonal: Bool = false
    ) {
      self.identifier = identifier
      self.name = name
      self.language = language
      self.qualityRank = qualityRank
      self.isNovelty = isNovelty
      self.isPersonal = isPersonal
    }

    public init(_ voice: AVSpeechSynthesisVoice) {
      self.identifier = voice.identifier
      self.name = voice.name
      self.language = voice.language
      self.qualityRank = AVSpeechSynthesizerBackend.qualityRank(voice)
      self.isNovelty = voice.voiceTraits.contains(.isNoveltyVoice)
      self.isPersonal = voice.voiceTraits.contains(.isPersonalVoice)
    }

    public var qualityLabel: String {
      switch qualityRank {
      case 3...:
        return "neural"
      case 2:
        return "enhanced"
      default:
        return "compact"
      }
    }

    fileprivate var hasModernAppleVoiceBundle: Bool {
      identifier.lowercased().contains(".voice.")
    }
  }

  /// Sound-effect novelty voice names shipped by Apple (`Zarvox`, `Boing`, `Trinoids`, etc.).
  private nonisolated static let soundEffectNoveltyNames: Set<String> = [
    "albert", "bad news", "bahh", "bells", "boing", "bubbles", "cellos",
    "good news", "jester", "organ", "superstar", "trinoids", "whisper",
    "wobble", "zarvox",
  ]

  /// Robotic DECTalk/Eloquence & classic 1980s MacInTalk speaker names.
  private nonisolated static let legacySyntheticNames: Set<String> = [
    "eddy", "flo", "grandma", "grandpa", "reed", "rocko", "sandy", "shelley",
    "fred", "junior", "kathy", "ralph",
  ]

  /// Returns `true` iff the voice is a natural human voice (or Apple Personal Voice), rejecting
  /// 1990s DECTalk/Eloquence (`com.apple.eloquence.*`), legacy MacInTalk (`com.apple.speech.synthesis.voice.*`),
  /// and `.isNoveltyVoice` sound-effect voices.
  public nonisolated static func isNaturalVoice(
    identifier: String,
    name: String = "",
    isNovelty: Bool = false,
    isPersonal: Bool = false
  ) -> Bool {
    if isPersonal { return true }
    if isNovelty { return false }
    let id = identifier.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if id.isEmpty { return false }
    if id.contains(".eloquence.") || id.contains(".speech.synthesis.voice.") {
      return false
    }

    let baseName = cleanBaseSpeakerName(name)
    if !baseName.isEmpty {
      if soundEffectNoveltyNames.contains(baseName) {
        return false
      }
      let isModernBundle =
        id.contains(".voice.compact.")
        || id.contains(".voice.enhanced.")
        || id.contains(".voice.premium.")
        || id.contains(".voice.super-compact.")
      if !isModernBundle && legacySyntheticNames.contains(baseName) {
        return false
      }
    }
    return true
  }

  public nonisolated static func isNaturalSystemVoice(_ voice: AVSpeechSynthesisVoice) -> Bool {
    isNaturalVoice(
      identifier: voice.identifier,
      name: voice.name,
      isNovelty: voice.voiceTraits.contains(.isNoveltyVoice),
      isPersonal: voice.voiceTraits.contains(.isPersonalVoice)
    )
  }

  public nonisolated static func qualityRank(_ voice: AVSpeechSynthesisVoice) -> Int {
    switch voice.quality {
    case .premium:
      return 3
    case .enhanced:
      return 2
    default:
      return 1
    }
  }

  /// Normalizes bare or script-qualified BCP-47 tags (`"zh"`, `"zh_Hans"`, `"yue"`, `"en"`, `"ja"`, `"ko"`)
  /// into canonical Apple `AVSpeechSynthesisVoice(language:)` regional tags (`"zh-CN"`, `"zh-TW"`, `"zh-HK"`, `"en-US"`, etc.).
  public nonisolated static func normalizeDefaultLanguageTag(_ raw: String) -> String {
    let cleaned =
      raw
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .replacingOccurrences(of: "_", with: "-")
    if cleaned.isEmpty { return "en-US" }
    let lower = cleaned.lowercased()
    switch lower {
    case "und", "mul", "zxx", "unknown":
      return "en-US"
    case "zh", "zh-cn", "zh-hans", "zh-hans-cn", "zh-sg", "zh-hans-sg",
      "cmn", "cmn-cn", "cmn-hans", "cmn-hans-cn":
      return "zh-CN"
    case "zh-tw", "zh-hant", "zh-hant-tw", "cmn-tw", "cmn-hant", "cmn-hant-tw":
      return "zh-TW"
    case "zh-hk", "zh-hant-hk", "zh-mo", "zh-hant-mo",
      "yue", "zh-yue", "yue-hk", "yue-hant", "yue-hant-hk":
      return "zh-HK"
    case "en":
      return "en-US"
    case "ja":
      return "ja-JP"
    case "ko":
      return "ko-KR"
    case "fr":
      return "fr-FR"
    case "de":
      return "de-DE"
    case "es":
      return "es-ES"
    case "ru":
      return "ru-RU"
    case "pt":
      return "pt-BR"
    case "it":
      return "it-IT"
    default:
      break
    }

    let parts = cleaned.split(separator: "-").map(String.init)
    guard let first = parts.first else { return "en-US" }
    var formatted: [String] = [first.lowercased()]
    for sub in parts.dropFirst() {
      if sub.count == 4 && sub.allSatisfy(\.isLetter) {
        formatted.append(sub.prefix(1).uppercased() + sub.dropFirst().lowercased())
      } else if sub.count == 2 && sub.allSatisfy(\.isLetter) {
        formatted.append(sub.uppercased())
      } else {
        formatted.append(sub.lowercased())
      }
    }
    return formatted.joined(separator: "-")
  }

  private nonisolated static func cleanBaseSpeakerName(_ rawName: String) -> String {
    var trimmed = rawName.trimmingCharacters(in: .whitespacesAndNewlines)
    if let parenIdx = trimmed.firstIndex(where: { $0 == "(" || $0 == "（" }) {
      trimmed = String(trimmed[..<parenIdx]).trimmingCharacters(in: .whitespacesAndNewlines)
    }
    return trimmed.lowercased()
  }

  /// Strips only quality-tier suffixes (`(Enhanced)`, `(Premium)`, `（增强型）`, `（高音质）`) so
  /// multi-tier installations of the same speaker collapse cleanly while preserving speaker identity.
  public nonisolated static func canonicalSpeakerDedupKey(
    language: String,
    name: String,
    identifier: String,
    isPersonal: Bool
  ) -> String {
    if isPersonal {
      return "personal:\(identifier)"
    }
    let normLang =
      language
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .replacingOccurrences(of: "_", with: "-")
      .lowercased()
    var cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
    let qualitySuffixPattern =
      #"(?:\s*[\(（](?:enhanced|premium|compact|default|增强型?|高音质|高品质|拡張|プレミアム)[\)）])+\s*$"#
    if let range = cleanName.range(
      of: qualitySuffixPattern, options: [.regularExpression, .caseInsensitive])
    {
      cleanName.removeSubrange(range)
    }
    let speaker = cleanName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return "\(normLang)|\(speaker.isEmpty ? identifier.lowercased() : speaker)"
  }

  private nonisolated static func isBetterCandidate(
    _ lhs: VoiceCandidate, than rhs: VoiceCandidate
  ) -> Bool {
    if lhs.qualityRank != rhs.qualityRank {
      return lhs.qualityRank > rhs.qualityRank
    }
    let lModern = lhs.hasModernAppleVoiceBundle ? 1 : 0
    let rModern = rhs.hasModernAppleVoiceBundle ? 1 : 0
    if lModern != rModern {
      return lModern > rModern
    }
    return false
  }

  private nonisolated static func bestCandidate(in list: [VoiceCandidate]) -> VoiceCandidate? {
    guard var best = list.first else { return nil }
    for item in list.dropFirst() where isBetterCandidate(item, than: best) {
      best = item
    }
    return best
  }

  /// Filters out Eloquence/novelty voices, collapses duplicate `(language, speaker)` quality tiers
  /// to the highest installed tier, and sorts by `(qualityRank desc, language asc, name asc)`.
  public nonisolated static func filterAndDeduplicateCandidates(
    _ candidates: [VoiceCandidate]
  ) -> [VoiceCandidate] {
    var byKey: [String: VoiceCandidate] = [:]
    for c in candidates {
      guard
        isNaturalVoice(
          identifier: c.identifier,
          name: c.name,
          isNovelty: c.isNovelty,
          isPersonal: c.isPersonal)
      else {
        continue
      }
      let key = canonicalSpeakerDedupKey(
        language: c.language,
        name: c.name,
        identifier: c.identifier,
        isPersonal: c.isPersonal
      )
      if let existing = byKey[key] {
        if isBetterCandidate(c, than: existing) {
          byKey[key] = c
        }
      } else {
        byKey[key] = c
      }
    }

    return byKey.values.sorted { a, b in
      if a.qualityRank != b.qualityRank {
        return a.qualityRank > b.qualityRank
      }
      let langCmp = a.language.caseInsensitiveCompare(b.language)
      if langCmp != .orderedSame {
        return langCmp == .orderedAscending
      }
      let nameCmp = a.name.localizedStandardCompare(b.name)
      if nameCmp != .orderedSame {
        return nameCmp == .orderedAscending
      }
      return a.identifier < b.identifier
    }
  }

  /// Pure Spoken-Content-aware default voice resolver for `voiceId == nil`:
  /// 1. Never returns Eloquence (`Eddy`, `Flo`, etc.) or `.isNoveltyVoice` unless zero other voices exist on OS.
  /// 2. Honors `systemDefault` 1:1 when the user explicitly selected a non-Siri `.enhanced`, `.premium`,
  ///    or `.isPersonalVoice` voice in iOS Settings -> Accessibility -> Spoken Content.
  /// 3. When `systemDefault` is `.default` compact (either fresh phone OR iOS degraded a third-party-locked
  ///    Siri selection back to compact), upgrades to the highest installed `.premium`/`.enhanced` natural
  ///    voice for that exact locale if available; otherwise returns `systemDefault` (`Tingting` / `Samantha`).
  public nonisolated static func resolveDefaultVoiceCandidate(
    lang: String,
    systemDefault: VoiceCandidate?,
    allVoices: [VoiceCandidate]
  ) -> VoiceCandidate? {
    let targetTag = normalizeDefaultLanguageTag(lang)
    let targetPrimary =
      targetTag.split(separator: "-").first.map { String($0).lowercased() } ?? "en"

    let naturalAll = allVoices.filter {
      isNaturalVoice(
        identifier: $0.identifier,
        name: $0.name,
        isNovelty: $0.isNovelty,
        isPersonal: $0.isPersonal)
    }
    let exactNatural = naturalAll.filter {
      $0.language.replacingOccurrences(of: "_", with: "-")
        .caseInsensitiveCompare(targetTag) == .orderedSame
    }
    let bestExactNatural = bestCandidate(in: exactNatural)

    if let sys = systemDefault,
      isNaturalVoice(
        identifier: sys.identifier,
        name: sys.name,
        isNovelty: sys.isNovelty,
        isPersonal: sys.isPersonal)
    {
      let sysPrimary =
        sys.language
        .replacingOccurrences(of: "_", with: "-")
        .split(separator: "-")
        .first
        .map { String($0).lowercased() } ?? ""

      if sysPrimary == targetPrimary {
        if sys.qualityRank >= 2 || sys.isPersonal {
          return sys
        }
        if let bestExactNatural, bestExactNatural.qualityRank > sys.qualityRank {
          return bestExactNatural
        }
        let sysNormLang = sys.language.replacingOccurrences(of: "_", with: "-")
        if sysNormLang.caseInsensitiveCompare(targetTag) != .orderedSame,
          let bestExactNatural
        {
          return bestExactNatural
        }
        return sys
      }
    }

    if let bestExactNatural {
      return bestExactNatural
    }

    let primaryNatural = naturalAll.filter {
      let p =
        $0.language
        .replacingOccurrences(of: "_", with: "-")
        .split(separator: "-")
        .first
        .map { String($0).lowercased() }
      return p == targetPrimary
    }
    if let bestPrimary = bestCandidate(in: primaryNatural) {
      return bestPrimary
    }

    let englishNatural = naturalAll.filter {
      $0.language.replacingOccurrences(of: "_", with: "-")
        .caseInsensitiveCompare("en-US") == .orderedSame
    }
    if let bestEn = bestCandidate(in: englishNatural) {
      return bestEn
    }

    return naturalAll.first ?? systemDefault ?? allVoices.first
  }

  public func availableVoices() -> [[String: Any]] {
    let candidates = AVSpeechSynthesisVoice.speechVoices().map(VoiceCandidate.init)
    return Self.filterAndDeduplicateCandidates(candidates).map { c in
      [
        "id": c.identifier,
        "provider": "system",
        "name": c.name,
        "lang": c.language,
        "quality": c.qualityLabel,
        "local": true,
      ]
    }
  }

  /// Maps user-facing rate (`0.5× ... 3.0×`, `1.0×` = default) onto `AVSpeechUtterance`'s
  /// non-linear rate scale (`AVSpeechUtteranceDefaultSpeechRate` ≈ `0.5`).
  public static func mapSpeechRate(_ userRate: Double) -> Float {
    let clamped = min(3.0, max(0.5, userRate))
    let def = Double(AVSpeechUtteranceDefaultSpeechRate)
    let minR = Double(AVSpeechUtteranceMinimumSpeechRate)
    let maxR = Double(AVSpeechUtteranceMaximumSpeechRate)
    if clamped <= 1.0 {
      let t = (clamped - 0.5) / 0.5  // 0...1
      return Float(minR + (def - minR) * (0.35 + 0.65 * t))
    }
    let t = (clamped - 1.0) / 2.0  // 0...1 for 1.0x...3.0x
    return Float(min(maxR, def + (maxR - def) * min(1.0, t * 0.85)))
  }

  public static func selectVoice(voiceId: String?, lang: String) -> AVSpeechSynthesisVoice? {
    let allVoices = AVSpeechSynthesisVoice.speechVoices()
    var byIdentifier: [String: AVSpeechSynthesisVoice] = [:]
    byIdentifier.reserveCapacity(allVoices.count)
    for v in allVoices {
      byIdentifier[v.identifier] = v
    }

    if let voiceId, !voiceId.isEmpty,
      isNaturalVoice(identifier: voiceId),
      let explicit = byIdentifier[voiceId] ?? AVSpeechSynthesisVoice(identifier: voiceId),
      isNaturalSystemVoice(explicit)
    {
      if !explicit.voiceTraits.contains(.isPersonalVoice) {
        let expKey = canonicalSpeakerDedupKey(
          language: explicit.language,
          name: explicit.name,
          identifier: explicit.identifier,
          isPersonal: false
        )
        var bestSameSpeaker = explicit
        for cand in allVoices
        where isNaturalSystemVoice(cand) && !cand.voiceTraits.contains(.isPersonalVoice) {
          let candKey = canonicalSpeakerDedupKey(
            language: cand.language,
            name: cand.name,
            identifier: cand.identifier,
            isPersonal: false
          )
          if candKey == expKey && qualityRank(cand) > qualityRank(bestSameSpeaker) {
            bestSameSpeaker = cand
          }
        }
        return bestSameSpeaker
      }
      return explicit
    }

    let targetTag = normalizeDefaultLanguageTag(lang)

    let sysDefault = AVSpeechSynthesisVoice(language: targetTag)
    let chosen = resolveDefaultVoiceCandidate(
      lang: targetTag,
      systemDefault: sysDefault.map(VoiceCandidate.init),
      allVoices: allVoices.map(VoiceCandidate.init)
    )

    if let chosen {
      if let sysDefault, sysDefault.identifier == chosen.identifier {
        return sysDefault
      }
      if let matched = byIdentifier[chosen.identifier] {
        return matched
      }
      if let constructed = AVSpeechSynthesisVoice(identifier: chosen.identifier) {
        return constructed
      }
    }
    if let sysDefault, isNaturalSystemVoice(sysDefault) {
      return sysDefault
    }
    return AVSpeechSynthesisVoice(language: "en-US") ?? sysDefault ?? allVoices.first
  }

  public func enqueue(_ item: SpeechUtteranceItem, voiceId: String?, rate: Double) {
    let avUtterance = AVSpeechUtterance(string: item.text)
    avUtterance.voice = Self.selectVoice(voiceId: voiceId, lang: item.lang)
    avUtterance.rate = Self.mapSpeechRate(rate)
    avUtterance.pitchMultiplier = 1.0
    let scaledPause = Double(item.pauseAfterMs) / 1000.0 / max(0.5, rate)
    avUtterance.postUtteranceDelay = max(0, scaledPause)

    let key = ObjectIdentifier(avUtterance)
    utteranceIds[key] = item.id
    utteranceGenerations[key] = generation
    synthesizer.speak(avUtterance)
  }

  public func stopAll() {
    generation &+= 1
    utteranceIds.removeAll()
    utteranceGenerations.removeAll()
    if synthesizer.isSpeaking || synthesizer.isPaused {
      synthesizer.stopSpeaking(at: .immediate)
    }
  }
}

extension AVSpeechSynthesizerBackend: AVSpeechSynthesizerDelegate {
  nonisolated public func speechSynthesizer(
    _ synthesizer: AVSpeechSynthesizer, didStart utterance: AVSpeechUtterance
  ) {
    let key = ObjectIdentifier(utterance)
    runOnMainActor { [weak self] in
      guard let self,
        self.utteranceGenerations[key] == self.generation,
        let id = self.utteranceIds[key]
      else { return }
      self.onUtteranceStart?(id)
    }
  }

  nonisolated public func speechSynthesizer(
    _ synthesizer: AVSpeechSynthesizer,
    willSpeakRangeOfSpeechString characterRange: NSRange,
    utterance: AVSpeechUtterance
  ) {
    let key = ObjectIdentifier(utterance)
    let start = characterRange.location
    let end = characterRange.location + characterRange.length
    guard characterRange.location != NSNotFound, characterRange.length > 0 else { return }
    runOnMainActor { [weak self] in
      guard let self,
        self.utteranceGenerations[key] == self.generation,
        let id = self.utteranceIds[key]
      else { return }
      self.onUtteranceWord?(id, start, end)
    }
  }

  nonisolated public func speechSynthesizer(
    _ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance
  ) {
    let key = ObjectIdentifier(utterance)
    runOnMainActor { [weak self] in
      guard let self else { return }
      let gen = self.utteranceGenerations.removeValue(forKey: key)
      guard let id = self.utteranceIds.removeValue(forKey: key), gen == self.generation else {
        return
      }
      self.onUtteranceFinish?(id)
    }
  }

  nonisolated public func speechSynthesizer(
    _ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance
  ) {
    let key = ObjectIdentifier(utterance)
    runOnMainActor { [weak self] in
      self?.utteranceGenerations.removeValue(forKey: key)
      self?.utteranceIds.removeValue(forKey: key)
    }
  }
}

// MARK: - Synthesized Audio File Backend (`AVQueuePlayer` + Silent Keep-Alive)

@MainActor
public final class AVQueuePlayerSpeechBackend: AudioFileSpeechBackendProtocol {
  public var onPlaybackStart: (@MainActor (String) -> Void)?
  public var onWordMark: (@MainActor (String, SpeechWordMark) -> Void)?
  public var onPlaybackFinish: (@MainActor (String) -> Void)?
  public var onPlaybackError: (@MainActor (String, String) -> Void)?

  private let player = AVQueuePlayer()
  private var keepAlivePlayer: AVAudioPlayer?
  private var activeUtteranceId: String?
  private var activeItemId: ObjectIdentifier?
  private var activeMarks: [SpeechWordMark] = []
  private var nextMarkIndex = 0
  private var rate: Double = 1.0
  private var startedCurrentItem = false
  private var itemObservations: [NSKeyValueObservation] = []
  private var notificationTokens: [NSObjectProtocol] = []
  private var wordTimer: Timer?

  public init() {
    player.automaticallyWaitsToMinimizeStalling = false
  }

  public func playFile(
    utteranceId: String, fileURL: URL, rate: Double, marks: [SpeechWordMark]
  ) {
    stopCurrentItemOnly()
    stopSilentKeepAlive()
    guard FileManager.default.fileExists(atPath: fileURL.path) else {
      onPlaybackError?(utteranceId, "Synthesized audio file missing: \(fileURL.lastPathComponent)")
      return
    }
    self.rate = max(0.5, min(3.0, rate))
    self.activeUtteranceId = utteranceId
    self.activeMarks = marks
    self.nextMarkIndex = 0
    self.startedCurrentItem = false

    let asset = AVURLAsset(url: fileURL)
    let item = AVPlayerItem(asset: asset)
    item.audioTimePitchAlgorithm = .timeDomain
    let itemID = ObjectIdentifier(item)
    self.activeItemId = itemID

    itemObservations = [
      item.observe(\.status, options: [.initial, .new]) { @Sendable [weak self] _, _ in
        runOnMainActor { [weak self] in self?.handleItemStatus(itemID) }
      }
    ]
    let center = NotificationCenter.default
    notificationTokens = [
      center.addObserver(
        forName: AVPlayerItem.didPlayToEndTimeNotification, object: item, queue: .main
      ) { @Sendable [weak self] _ in
        runOnMainActor { [weak self] in self?.handleItemEnded(itemID) }
      },
      center.addObserver(
        forName: AVPlayerItem.failedToPlayToEndTimeNotification, object: item, queue: .main
      ) { @Sendable [weak self] note in
        let msg =
          (note.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? NSError)?
          .localizedDescription ?? "Audio playback failed"
        runOnMainActor { [weak self] in self?.handleItemFailed(itemID, message: msg) }
      },
    ]

    player.removeAllItems()
    player.insert(item, after: nil)
    player.defaultRate = Float(self.rate)
    player.playImmediately(atRate: Float(self.rate))
    startWordMarkTimerIfNeeded()
  }

  public func setRate(_ newRate: Double) {
    rate = max(0.5, min(3.0, newRate))
    player.defaultRate = Float(rate)
    if player.rate != 0 {
      player.rate = Float(rate)
    }
  }

  public func pause() {
    stopWordMarkTimer()
    player.pause()
    stopSilentKeepAlive()
  }

  public func stop() {
    stopCurrentItemOnly()
    stopSilentKeepAlive()
  }

  /// Loops an in-memory 250 ms zero-PCM WAV so `AVAudioSession` and Bluetooth A2DP never drop
  /// across inter-sentence pauses (`200–1200 ms`) or `buffering` (`ARCHITECTURE.md` §8.3).
  public func startSilentKeepAlive() {
    if let kp = keepAlivePlayer, kp.isPlaying { return }
    if keepAlivePlayer == nil {
      keepAlivePlayer = try? AVAudioPlayer(
        data: Self.silentWAVData, fileTypeHint: AVFileType.wav.rawValue)
      keepAlivePlayer?.numberOfLoops = -1
      keepAlivePlayer?.volume = 0.0
      keepAlivePlayer?.prepareToPlay()
    }
    keepAlivePlayer?.play()
  }

  public func stopSilentKeepAlive() {
    keepAlivePlayer?.stop()
  }

  // MARK: - Private helpers

  private func stopCurrentItemOnly() {
    stopWordMarkTimer()
    itemObservations.forEach { $0.invalidate() }
    itemObservations.removeAll()
    notificationTokens.forEach { NotificationCenter.default.removeObserver($0) }
    notificationTokens.removeAll()
    activeUtteranceId = nil
    activeItemId = nil
    activeMarks = []
    nextMarkIndex = 0
    startedCurrentItem = false
    player.pause()
    player.removeAllItems()
  }

  private func handleItemStatus(_ itemID: ObjectIdentifier) {
    guard activeItemId == itemID, let item = player.currentItem, ObjectIdentifier(item) == itemID,
      let uttId = activeUtteranceId
    else { return }
    switch item.status {
    case .readyToPlay:
      if !startedCurrentItem {
        startedCurrentItem = true
        player.playImmediately(atRate: Float(rate))
        onPlaybackStart?(uttId)
      }
    case .failed:
      handleItemFailed(itemID, message: item.error?.localizedDescription ?? "Audio item failed")
    default:
      break
    }
  }

  private func handleItemEnded(_ itemID: ObjectIdentifier) {
    guard activeItemId == itemID, let uttId = activeUtteranceId else { return }
    // Flush any remaining word marks before finishing.
    while nextMarkIndex < activeMarks.count {
      let mark = activeMarks[nextMarkIndex]
      nextMarkIndex += 1
      onWordMark?(uttId, mark)
    }
    stopCurrentItemOnly()
    onPlaybackFinish?(uttId)
  }

  private func handleItemFailed(_ itemID: ObjectIdentifier, message: String) {
    guard activeItemId == itemID, let uttId = activeUtteranceId else { return }
    stopCurrentItemOnly()
    onPlaybackError?(uttId, message)
  }

  private func startWordMarkTimerIfNeeded() {
    stopWordMarkTimer()
    guard !activeMarks.isEmpty else { return }
    let timer = Timer(timeInterval: 0.05, repeats: true) { @Sendable [weak self] _ in
      runOnMainActor { [weak self] in self?.tickWordMarks() }
    }
    RunLoop.main.add(timer, forMode: .common)
    wordTimer = timer
  }

  private func stopWordMarkTimer() {
    wordTimer?.invalidate()
    wordTimer = nil
  }

  private func tickWordMarks() {
    guard let uttId = activeUtteranceId, let item = player.currentItem,
      item.status == .readyToPlay, nextMarkIndex < activeMarks.count
    else {
      if nextMarkIndex >= activeMarks.count { stopWordMarkTimer() }
      return
    }
    let sec = item.currentTime().seconds
    guard sec.isFinite, sec >= 0 else { return }
    let elapsedMs = Int((sec * 1000.0).rounded())
    while nextMarkIndex < activeMarks.count, activeMarks[nextMarkIndex].timeMs <= elapsedMs {
      let mark = activeMarks[nextMarkIndex]
      nextMarkIndex += 1
      onWordMark?(uttId, mark)
    }
  }

  /// Minimal valid 16-bit mono 8 kHz 250 ms silent RIFF/WAVE asset (4,044 bytes, zero external file needed).
  public nonisolated static let silentWAVData: Data = {
    let sampleRate: UInt32 = 8_000
    let numSamples: UInt32 = 2_000  // 250 ms
    let dataBytes: UInt32 = numSamples * 2
    var wav = Data(capacity: Int(44 + dataBytes))
    func appendASCII(_ s: String) { wav.append(contentsOf: s.utf8) }
    func appendLE32(_ v: UInt32) {
      var le = v.littleEndian
      withUnsafeBytes(of: &le) { wav.append(contentsOf: $0) }
    }
    func appendLE16(_ v: UInt16) {
      var le = v.littleEndian
      withUnsafeBytes(of: &le) { wav.append(contentsOf: $0) }
    }
    appendASCII("RIFF")
    appendLE32(36 + dataBytes)
    appendASCII("WAVE")
    appendASCII("fmt ")
    appendLE32(16)
    appendLE16(1)  // PCM
    appendLE16(1)  // mono
    appendLE32(sampleRate)
    appendLE32(sampleRate * 2)
    appendLE16(2)  // block align
    appendLE16(16)  // bits per sample
    appendASCII("data")
    appendLE32(dataBytes)
    wav.append(Data(repeating: 0, count: Int(dataBytes)))
    return wav
  }()
}
