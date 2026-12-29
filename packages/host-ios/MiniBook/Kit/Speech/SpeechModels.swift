import Foundation

/// Wraps a non-`Sendable` framework reference for hopping to `@MainActor`.
public final class UncheckedSendableBox<T>: @unchecked Sendable {
  public let value: T
  public init(_ value: T) { self.value = value }
}

/// Executes `body` on `@MainActor` (synchronously if already on the main thread).
public func runOnMainActor(_ body: @escaping @MainActor () -> Void) {
  if Thread.isMainThread {
    MainActor.assumeIsolated(body)
  } else {
    DispatchQueue.main.async { body() }
  }
}

// MARK: - Voice & Utterance Models (`types.ts` §4 & `plugin-types.ts` §4)

public enum SpeechVoiceRef: Equatable, Sendable {
  case system(voiceId: String?, engine: String?)
  case edge(voiceId: String)
  case openai(voiceId: String, model: String)
  case qwen(voiceId: String, model: String)
  case kokoro(voiceId: String)

  public var isSystem: Bool {
    if case .system = self { return true }
    return false
  }

  public var isKokoro: Bool {
    if case .kokoro = self { return true }
    return false
  }

  public static func parse(_ raw: Any?) -> SpeechVoiceRef? {
    guard let obj = MiniBookJSON.object(raw), let kind = MiniBookJSON.string(obj["kind"]) else {
      return nil
    }
    switch kind {
    case "system":
      let vid = MiniBookJSON.string(obj["voiceId"])
      let cleanVid = (vid?.isEmpty == true) ? nil : vid
      return .system(voiceId: cleanVid, engine: MiniBookJSON.string(obj["engine"]))
    case "edge":
      guard let vid = MiniBookJSON.string(obj["voiceId"]), !vid.isEmpty else { return nil }
      return .edge(voiceId: vid)
    case "openai":
      guard let vid = MiniBookJSON.string(obj["voiceId"]), !vid.isEmpty else { return nil }
      let model = MiniBookJSON.string(obj["model"]) ?? "tts-1"
      return .openai(voiceId: vid, model: model)
    case "qwen":
      guard let vid = MiniBookJSON.string(obj["voiceId"]), !vid.isEmpty else { return nil }
      let model = MiniBookJSON.string(obj["model"]) ?? ""
      return .qwen(voiceId: vid, model: model)
    case "kokoro":
      guard let vid = MiniBookJSON.string(obj["voiceId"]), !vid.isEmpty else { return nil }
      return .kokoro(voiceId: vid)
    default:
      return nil
    }
  }

  public var jsonObject: [String: Any] {
    switch self {
    case .system(let voiceId, let engine):
      var o: [String: Any] = ["kind": "system", "voiceId": voiceId ?? NSNull()]
      if let engine, !engine.isEmpty { o["engine"] = engine }
      return o
    case .edge(let voiceId):
      return ["kind": "edge", "voiceId": voiceId]
    case .openai(let voiceId, let model):
      return ["kind": "openai", "voiceId": voiceId, "model": model]
    case .qwen(let voiceId, let model):
      return ["kind": "qwen", "voiceId": voiceId, "model": model]
    case .kokoro(let voiceId):
      return ["kind": "kokoro", "voiceId": voiceId]
    }
  }
}

public struct KokoroWordSpan: Equatable, Sendable {
  /// Start token index in unpadded `phonemeIds[c]` (`0 <= t0 <= t1 <= ids.count`).
  public let t0: Int
  /// Exclusive end token index in unpadded `phonemeIds[c]`.
  public let t1: Int
  /// Start UTF-16 code-unit offset inside `Utterance.text`.
  public let c0: Int
  /// Exclusive end UTF-16 code-unit offset inside `Utterance.text`.
  public let c1: Int

  public init(t0: Int, t1: Int, c0: Int, c1: Int) {
    self.t0 = t0
    self.t1 = t1
    self.c0 = c0
    self.c1 = c1
  }

  public static func parse(_ raw: Any?) -> KokoroWordSpan? {
    guard let obj = MiniBookJSON.object(raw),
      let t0 = MiniBookJSON.int(obj["t0"]),
      let t1 = MiniBookJSON.int(obj["t1"]),
      let c0 = MiniBookJSON.int(obj["c0"]),
      let c1 = MiniBookJSON.int(obj["c1"])
    else { return nil }
    return KokoroWordSpan(t0: t0, t1: t1, c0: c0, c1: c1)
  }
}

public struct SpeechWordMark: Equatable, Sendable {
  public let start: Int
  public let end: Int
  public let timeMs: Int
  public let durationMs: Int?
  public let word: String?

  public init(start: Int, end: Int, timeMs: Int, durationMs: Int? = nil, word: String? = nil) {
    self.start = start
    self.end = end
    self.timeMs = timeMs
    self.durationMs = durationMs
    self.word = word
  }

  public static func parse(_ raw: Any?) -> SpeechWordMark? {
    guard let obj = MiniBookJSON.object(raw),
      let start = MiniBookJSON.int(obj["start"]),
      let end = MiniBookJSON.int(obj["end"]),
      let timeMs = MiniBookJSON.int(obj["timeMs"])
    else { return nil }
    return SpeechWordMark(
      start: start,
      end: end,
      timeMs: timeMs,
      durationMs: MiniBookJSON.int(obj["durationMs"]),
      word: MiniBookJSON.string(obj["word"])
    )
  }
}

public struct AttachedUtteranceAudio: Equatable, Sendable {
  public let path: String
  public let durationMs: Int?
  public let marks: [SpeechWordMark]

  public init(path: String, durationMs: Int? = nil, marks: [SpeechWordMark] = []) {
    self.path = path
    self.durationMs = durationMs
    self.marks = marks.sorted { $0.timeMs < $1.timeMs }
  }
}

public struct SpeechUtteranceItem: Equatable, Sendable {
  public let id: String
  public let section: Int
  public let start: Int
  public let end: Int
  public let blockIndex: Int
  public let text: String
  public let lang: String
  public let pauseAfterMs: Int
  /// Per-chunk Kokoro v1.1-zh token IDs WITHOUT leading/trailing pad `0`.
  public let phonemeIds: [[Int32]]?
  /// Per-chunk pacing speed (`speed_callable` from `@minibook/core`, default `1.0`).
  public let phonemeSpeeds: [Float]?
  /// Optional per-chunk token-to-UTF-16 word span skeleton (`25 ms` per acoustic frame).
  public let phonemeSpans: [[KokoroWordSpan]]?

  public init(
    id: String,
    section: Int,
    start: Int,
    end: Int,
    blockIndex: Int,
    text: String,
    lang: String,
    pauseAfterMs: Int,
    phonemeIds: [[Int32]]? = nil,
    phonemeSpeeds: [Float]? = nil,
    phonemeSpans: [[KokoroWordSpan]]? = nil
  ) {
    self.id = id
    self.section = section
    self.start = start
    self.end = end
    self.blockIndex = blockIndex
    self.text = text
    self.lang = lang
    self.pauseAfterMs = max(0, pauseAfterMs)
    self.phonemeIds = phonemeIds
    self.phonemeSpeeds = phonemeSpeeds
    self.phonemeSpans = phonemeSpans
  }

  public static func parse(_ raw: Any?) -> SpeechUtteranceItem? {
    guard let obj = MiniBookJSON.object(raw),
      let id = MiniBookJSON.string(obj["id"]), !id.isEmpty,
      let section = MiniBookJSON.int(obj["section"]),
      let start = MiniBookJSON.int(obj["start"]),
      let end = MiniBookJSON.int(obj["end"]),
      let text = MiniBookJSON.string(obj["text"])
    else { return nil }
    let blockIndex = MiniBookJSON.int(obj["blockIndex"]) ?? 0
    let lang = MiniBookJSON.string(obj["lang"]) ?? "en"
    let pauseAfterMs = MiniBookJSON.int(obj["pauseAfterMs"]) ?? 200

    var parsedChunks: [[Int32]]?
    if let rawChunks = MiniBookJSON.array(obj["phonemeIds"]) {
      var chunks: [[Int32]] = []
      chunks.reserveCapacity(rawChunks.count)
      for rawChunk in rawChunks {
        guard let arr = MiniBookJSON.array(rawChunk) else { continue }
        let ids: [Int32] = arr.compactMap { elem in
          guard let v = MiniBookJSON.int(elem), v >= Int(Int32.min), v <= Int(Int32.max) else {
            return nil
          }
          return Int32(v)
        }
        if !ids.isEmpty { chunks.append(ids) }
      }
      parsedChunks = chunks
    }

    var parsedSpeeds: [Float]?
    if let rawSpeeds = MiniBookJSON.array(obj["phonemeSpeeds"]) {
      parsedSpeeds = rawSpeeds.compactMap { elem in
        guard let d = MiniBookJSON.double(elem), d.isFinite, d > 0 else { return nil }
        return Float(d)
      }
    }

    var parsedSpans: [[KokoroWordSpan]]?
    if let rawSpanChunks = MiniBookJSON.array(obj["phonemeSpans"]) {
      parsedSpans = rawSpanChunks.map { rawChunk in
        (MiniBookJSON.array(rawChunk) ?? []).compactMap { KokoroWordSpan.parse($0) }
      }
    }

    return SpeechUtteranceItem(
      id: id,
      section: section,
      start: start,
      end: end,
      blockIndex: blockIndex,
      text: text,
      lang: lang,
      pauseAfterMs: pauseAfterMs,
      phonemeIds: parsedChunks,
      phonemeSpeeds: parsedSpeeds,
      phonemeSpans: parsedSpans
    )
  }
}

public struct SpeechSessionSpec: Equatable, Sendable {
  public var bookId: String
  public var title: String
  public var author: String
  public var chapterTitle: String
  public var coverUrl: String?
  public var voice: SpeechVoiceRef
  public var systemFallback: SpeechVoiceRef?
  public var rate: Double

  public init(
    bookId: String, title: String, author: String, chapterTitle: String, coverUrl: String? = nil,
    voice: SpeechVoiceRef, systemFallback: SpeechVoiceRef?, rate: Double
  ) {
    self.bookId = bookId
    self.title = title
    self.author = author
    self.chapterTitle = chapterTitle
    self.coverUrl = coverUrl
    self.voice = voice
    self.systemFallback = systemFallback
    self.rate = SpeechSessionSpec.clampRate(rate)
  }

  public static func clampRate(_ r: Double) -> Double {
    guard r.isFinite, r > 0 else { return 1.0 }
    return (min(3.0, max(0.5, r)) * 100).rounded() / 100
  }

  public static func parse(_ obj: [String: Any]) -> SpeechSessionSpec? {
    guard let bookId = MiniBookJSON.string(obj["bookId"]), !bookId.isEmpty,
      let voice = SpeechVoiceRef.parse(obj["voice"])
    else { return nil }
    let fallback: SpeechVoiceRef?
    if obj["systemFallback"] == nil || obj["systemFallback"] is NSNull {
      fallback = nil
    } else {
      fallback = SpeechVoiceRef.parse(obj["systemFallback"])
    }
    return SpeechSessionSpec(
      bookId: bookId,
      title: MiniBookJSON.string(obj["title"]) ?? "",
      author: MiniBookJSON.string(obj["author"]) ?? "",
      chapterTitle: MiniBookJSON.string(obj["chapterTitle"]) ?? "",
      coverUrl: MiniBookJSON.string(obj["coverUrl"]),
      voice: voice,
      systemFallback: fallback,
      rate: MiniBookJSON.double(obj["rate"]) ?? 1.0
    )
  }
}

// MARK: - Sleep Timer (`off` | `minutes` | `endOfSection`)

public struct SpeechSleepTimer: Equatable, Sendable {
  public enum Mode: String, Sendable {
    case off
    case minutes
    case endOfSection
  }

  public static let off = SpeechSleepTimer(mode: .off, minutes: 0, deadlineUptime: 0)

  public var mode: Mode
  public var minutes: Int
  public var deadlineUptime: TimeInterval

  public init(mode: Mode, minutes: Int, deadlineUptime: TimeInterval) {
    self.mode = mode
    self.minutes = minutes
    self.deadlineUptime = deadlineUptime
  }

  public static func make(mode rawMode: String?, minutes: Int, nowUptime: TimeInterval)
    -> SpeechSleepTimer
  {
    let m = Mode(rawValue: rawMode ?? "off") ?? .off
    switch m {
    case .off:
      return .off
    case .minutes:
      let mins = max(1, minutes)
      return SpeechSleepTimer(
        mode: .minutes, minutes: mins, deadlineUptime: nowUptime + Double(mins) * 60.0)
    case .endOfSection:
      return SpeechSleepTimer(mode: .endOfSection, minutes: 0, deadlineUptime: 0)
    }
  }

  public func remainingMs(nowUptime: TimeInterval) -> Int? {
    guard mode == .minutes else { return nil }
    return max(0, Int(((deadlineUptime - nowUptime) * 1000.0).rounded()))
  }

  public func stateObject(nowUptime: TimeInterval) -> [String: Any] {
    var o: [String: Any] = ["mode": mode.rawValue]
    if let rem = remainingMs(nowUptime: nowUptime) {
      o["remainingMs"] = rem
    }
    return o
  }
}

// MARK: - Atomic SpeechJournal (`ARCHITECTURE.md` §7.2, §8.6 & `plugin-types.ts` §4)

public struct SpeechJournalCheckpoint: Equatable, Sendable {
  public let bookId: String
  public let section: Int
  public let offset: Int
  public let utteranceId: String?
  public let wallMs: Int64

  public init(bookId: String, section: Int, offset: Int, utteranceId: String?, wallMs: Int64) {
    self.bookId = bookId
    self.section = section
    self.offset = offset
    self.utteranceId = utteranceId
    self.wallMs = wallMs
  }

  public var jsonObject: [String: Any] {
    var o: [String: Any] = [
      "bookId": bookId,
      "section": section,
      "offset": offset,
      "wallMs": wallMs,
    ]
    if let utteranceId, !utteranceId.isEmpty { o["utteranceId"] = utteranceId }
    return o
  }

  public static func parse(_ raw: Any?) -> SpeechJournalCheckpoint? {
    guard let o = MiniBookJSON.object(raw),
      let bookId = MiniBookJSON.string(o["bookId"]), !bookId.isEmpty,
      let section = MiniBookJSON.int(o["section"]),
      let offset = MiniBookJSON.int(o["offset"]),
      let wallMs = MiniBookJSON.int64(o["wallMs"])
    else { return nil }
    return SpeechJournalCheckpoint(
      bookId: bookId, section: section, offset: offset,
      utteranceId: MiniBookJSON.string(o["utteranceId"]), wallMs: wallMs)
  }
}

/// Atomically flushes the spoken reading position on every `utterance-start` to BOTH:
/// 1. `MiniBookData/speech-journal.json` (returned by `speech.readJournal()`), AND
/// 2. `MiniBookData/books/<bookId>/state.json` (`position` object shared with `FileLibraryStore`,
///    preserving `bookmarks[]` and `fraction`), so killing the app while JS is asleep loses at most
///    one sentence (`ARCHITECTURE.md` §7.2 & §8.6).
///
/// Disk fsync writes run off `@MainActor` on a dedicated serial background `DispatchQueue` and
/// acquire `MiniBookFilesystem.withPathLock` so `MiniBookPlugin` JS bridge filesystem operations
/// and native `SpeechJournal` never race or resurrect deleted books.
public final class SpeechJournal: @unchecked Sendable {
  public static let journalFileName = "speech-journal.json"
  private let filesystem: MiniBookFilesystem
  private let writeQueue = DispatchQueue(
    label: "dev.minibook.speech-journal", qos: .utility)

  public init(filesystem: MiniBookFilesystem) {
    self.filesystem = filesystem
  }

  public func recordUtteranceStart(
    bookId: String, utterance: SpeechUtteranceItem, wallMs: Int64 = SpeechJournal.nowWallMs()
  ) {
    let trimmedBookId = bookId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedBookId.isEmpty else { return }
    let fs = filesystem
    writeQueue.async {
      Self.writeUtteranceStartSync(
        filesystem: fs, bookId: trimmedBookId, utterance: utterance, wallMs: wallMs)
    }
  }

  /// Waits until all previously enqueued journal disk writes have finished flushing.
  public func flush() {
    writeQueue.sync {}
  }

  public func readCheckpoint() -> SpeechJournalCheckpoint? {
    flush()
    guard let data = try? filesystem.readAll(path: Self.journalFileName),
      let obj = try? JSONSerialization.jsonObject(with: data)
    else { return nil }
    return SpeechJournalCheckpoint.parse(obj)
  }

  private static func writeUtteranceStartSync(
    filesystem: MiniBookFilesystem,
    bookId: String,
    utterance: SpeechUtteranceItem,
    wallMs: Int64
  ) {
    let checkpoint = SpeechJournalCheckpoint(
      bookId: bookId, section: utterance.section, offset: utterance.start,
      utteranceId: utterance.id, wallMs: wallMs)

    if let journalData = try? JSONSerialization.data(
      withJSONObject: checkpoint.jsonObject, options: [.sortedKeys])
    {
      _ = try? filesystem.writeAtomic(path: Self.journalFileName, data: journalData)
    }

    // Update `books/<bookId>/state.json` atomically without clobbering `bookmarks[]` or `fraction`,
    // and skip writing if the book directory or `index.json` no longer exists (deleted-book guard).
    guard !bookId.contains("/"), !bookId.contains("..") else { return }
    let stateRelPath = "books/\(bookId)/state.json"
    _ = try? filesystem.withPathLock(path: stateRelPath) {
      let bookDir = try filesystem.resolveJailed("books/\(bookId)", allowRootItself: false)
      let indexURL = bookDir.appendingPathComponent("index.json")
      var bookIsDir: ObjCBool = false
      var indexIsDir: ObjCBool = false
      let fm = FileManager.default
      guard fm.fileExists(atPath: bookDir.path, isDirectory: &bookIsDir), bookIsDir.boolValue,
        fm.fileExists(atPath: indexURL.path, isDirectory: &indexIsDir), !indexIsDir.boolValue
      else {
        return
      }

      var stateDoc: [String: Any] = [:]
      if let existingData = try? filesystem.readAll(path: stateRelPath),
        let existingObj = (try? JSONSerialization.jsonObject(with: existingData)) as? [String: Any]
      {
        stateDoc = existingObj
      }
      if stateDoc["bookmarks"] == nil {
        stateDoc["bookmarks"] = [Any]()
      }
      let existingFraction =
        ((stateDoc["position"] as? [String: Any]).flatMap { MiniBookJSON.double($0["fraction"]) })
        ?? 0.0
      let snippet = String(utterance.text.prefix(32))
      stateDoc["position"] = [
        "section": utterance.section,
        "offset": utterance.start,
        "fraction": existingFraction,
        "snippet": snippet,
        "updatedAt": wallMs,
      ]
      if JSONSerialization.isValidJSONObject(stateDoc),
        let updatedData = try? JSONSerialization.data(
          withJSONObject: stateDoc, options: [.sortedKeys])
      {
        _ = try? filesystem.writeAtomic(path: stateRelPath, data: updatedData)
      }
    }
  }

  public static func nowWallMs() -> Int64 {
    Int64((Date().timeIntervalSince1970 * 1000.0).rounded())
  }
}
