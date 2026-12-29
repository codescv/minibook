import Accelerate
@preconcurrency import CoreML
import CryptoKit
import Darwin
import Foundation
import UIKit

// MARK: - 16 KB Tail-Slack Page-Padded `MLMultiArray` Allocator (`TTS_V2_SPEC.md` §5.3)

public enum KokoroMultiArrayAllocator {
  /// Minimum 16 KB page alignment & zeroed tail-slack page (`KokoroAne.md` BNNS Vocoder over-read fix).
  public static let slackPageBytes: Int = max(Int(Darwin.getpagesize()), 16_384)

  private static let counterLock = NSLock()
  private nonisolated(unsafe) static var _liveAllocations: Int = 0

  /// Live `posix_memalign` tensor buffers currently owned by `MLMultiArray` instances (for leak audits).
  public static var liveAllocationCount: Int {
    counterLock.lock()
    defer { counterLock.unlock() }
    return _liveAllocations
  }

  public static func elementByteSize(_ dataType: MLMultiArrayDataType) throws -> Int {
    switch dataType {
    case .float16: return 2
    case .float32, .int32: return 4
    case .double: return 8
    @unknown default:
      throw CapacitorPluginError(
        "Unsupported MLMultiArrayDataType \(dataType.rawValue)", code: "unsupported")
    }
  }

  public static func rowMajorStrides(for shape: [Int]) -> [Int] {
    guard !shape.isEmpty else { return [] }
    var strides = [Int](repeating: 1, count: shape.count)
    if shape.count >= 2 {
      for i in stride(from: shape.count - 2, through: 0, by: -1) {
        strides[i] = strides[i + 1] * max(1, shape[i + 1])
      }
    }
    return strides
  }

  /// Checks whether `array`'s memory layout is dense row-major over `0..<count` elements.
  public static func isContiguousRowMajor(_ array: MLMultiArray) -> Bool {
    let shape = array.shape.map(\.intValue)
    let strides = array.strides.map(\.intValue)
    guard shape.count == strides.count else { return false }
    let expected = rowMajorStrides(for: shape)
    for i in 0..<shape.count where shape[i] > 1 {
      if strides[i] != expected[i] { return false }
    }
    return true
  }

  /// Allocates a page-aligned, zero-filled buffer rounded up to a full page PLUS one extra 16 KB+
  /// zeroed tail page so BNNS vector over-reads never touch an unmapped VM page.
  public static func makePaddedArray(
    shape: [Int],
    dataType: MLMultiArrayDataType
  ) throws -> (array: MLMultiArray, pointer: UnsafeMutableRawPointer, allocatedBytes: Int) {
    guard !shape.isEmpty, shape.allSatisfy({ $0 > 0 }) else {
      throw CapacitorPluginError("Invalid MLMultiArray shape: \(shape)", code: "invalid-argument")
    }
    let elemSize = try elementByteSize(dataType)
    let elemCount = shape.reduce(1, *)
    let payloadBytes = max(elemSize, elemCount * elemSize)
    let page = slackPageBytes
    let roundedPayload = ((payloadBytes + page - 1) / page) * page
    let allocBytes = roundedPayload + page

    var rawPtr: UnsafeMutableRawPointer?
    let rc = Darwin.posix_memalign(&rawPtr, page, allocBytes)
    guard rc == 0, let ptr = rawPtr else {
      throw CapacitorPluginError(
        "posix_memalign(\(allocBytes)) failed with code \(rc)", code: "speech-unavailable")
    }
    Darwin.memset(ptr, 0, allocBytes)

    counterLock.lock()
    _liveAllocations += 1
    counterLock.unlock()

    let strides = rowMajorStrides(for: shape)
    do {
      let arr = try MLMultiArray(
        dataPointer: ptr,
        shape: shape.map(NSNumber.init(value:)),
        dataType: dataType,
        strides: strides.map(NSNumber.init(value:)),
        deallocator: { p in
          Darwin.free(p)
          KokoroMultiArrayAllocator.counterLock.lock()
          KokoroMultiArrayAllocator._liveAllocations -= 1
          KokoroMultiArrayAllocator.counterLock.unlock()
        }
      )
      return (arr, ptr, allocBytes)
    } catch {
      Darwin.free(ptr)
      counterLock.lock()
      _liveAllocations -= 1
      counterLock.unlock()
      throw error
    }
  }

  public static func makeInt32Array(shape: [Int], values: [Int32]) throws -> MLMultiArray {
    let expected = shape.reduce(1, *)
    guard values.count == expected else {
      throw CapacitorPluginError(
        "Int32 value count \(values.count) != shape \(shape)", code: "invalid-argument")
    }
    let (arr, ptr, _) = try makePaddedArray(shape: shape, dataType: .int32)
    values.withUnsafeBytes { src in
      if let base = src.baseAddress {
        Darwin.memcpy(ptr, base, values.count * MemoryLayout<Int32>.stride)
      }
    }
    return arr
  }

  public static func makeFloat32Array(shape: [Int], values: [Float]) throws -> MLMultiArray {
    let expected = shape.reduce(1, *)
    guard values.count == expected else {
      throw CapacitorPluginError(
        "Float32 value count \(values.count) != shape \(shape)", code: "invalid-argument")
    }
    let (arr, ptr, _) = try makePaddedArray(shape: shape, dataType: .float32)
    values.withUnsafeBytes { src in
      if let base = src.baseAddress {
        Darwin.memcpy(ptr, base, values.count * MemoryLayout<Float>.stride)
      }
    }
    return arr
  }

  public static func makeFloat16Array(shape: [Int], float32Values values: [Float]) throws
    -> MLMultiArray
  {
    let expected = shape.reduce(1, *)
    guard values.count == expected else {
      throw CapacitorPluginError(
        "Float16 source count \(values.count) != shape \(shape)", code: "invalid-argument")
    }
    let (arr, dstPtr, _) = try makePaddedArray(shape: shape, dataType: .float16)
    try values.withUnsafeBufferPointer { src in
      guard let srcBase = src.baseAddress else { return }
      try convertFloat32ToFloat16(
        src: UnsafeRawPointer(srcBase), dst: dstPtr, count: values.count)
    }
    return arr
  }

  // MARK: - `Accelerate` `vImage` Float16 <-> Float32 & Stride-Safe Copy

  public static func convertFloat16ToFloat32(
    src: UnsafeRawPointer, dst: UnsafeMutableRawPointer, count: Int
  ) throws {
    guard count > 0 else { return }
    let srcBuf = vImage_Buffer(
      data: UnsafeMutableRawPointer(mutating: src),
      height: 1,
      width: vImagePixelCount(count),
      rowBytes: count * MemoryLayout<UInt16>.stride
    )
    let dstBuf = vImage_Buffer(
      data: dst,
      height: 1,
      width: vImagePixelCount(count),
      rowBytes: count * MemoryLayout<Float>.stride
    )
    let err = withUnsafePointer(to: srcBuf) { sPtr in
      withUnsafePointer(to: dstBuf) { dPtr in
        vImageConvert_Planar16FtoPlanarF(sPtr, dPtr, vImage_Flags(kvImageNoFlags))
      }
    }
    guard err == kvImageNoError else {
      throw CapacitorPluginError(
        "vImageConvert_Planar16FtoPlanarF failed (\(err))", code: "speech-unavailable")
    }
  }

  public static func convertFloat32ToFloat16(
    src: UnsafeRawPointer, dst: UnsafeMutableRawPointer, count: Int
  ) throws {
    guard count > 0 else { return }
    let srcBuf = vImage_Buffer(
      data: UnsafeMutableRawPointer(mutating: src),
      height: 1,
      width: vImagePixelCount(count),
      rowBytes: count * MemoryLayout<Float>.stride
    )
    let dstBuf = vImage_Buffer(
      data: dst,
      height: 1,
      width: vImagePixelCount(count),
      rowBytes: count * MemoryLayout<UInt16>.stride
    )
    let err = withUnsafePointer(to: srcBuf) { sPtr in
      withUnsafePointer(to: dstBuf) { dPtr in
        vImageConvert_PlanarFtoPlanar16F(sPtr, dPtr, vImage_Flags(kvImageNoFlags))
      }
    }
    guard err == kvImageNoError else {
      throw CapacitorPluginError(
        "vImageConvert_PlanarFtoPlanar16F failed (\(err))", code: "speech-unavailable")
    }
  }

  /// Copies an `MLMultiArray` (even with non-contiguous ANE/CPU strides) into a fresh 16 KB
  /// page-padded `MLMultiArray` of `targetType`, converting F16 <-> F32 via `Accelerate` if needed.
  public static func copyToPaddedArray(
    _ src: MLMultiArray, targetType: MLMultiArrayDataType
  ) throws -> MLMultiArray {
    let shape = src.shape.map(\.intValue)
    let count = shape.reduce(1, *)
    let (dst, dstPtr, _) = try makePaddedArray(shape: shape, dataType: targetType)
    guard count > 0 else { return dst }

    let srcElemSize = try elementByteSize(src.dataType)
    let contiguousRaw: Data?
    if isContiguousRowMajor(src) {
      contiguousRaw = nil
    } else {
      contiguousRaw = gatherContiguousBytes(src, elemSize: srcElemSize, count: count)
    }

    func withContiguousSource<R>(_ body: (UnsafeRawPointer) throws -> R) throws -> R {
      if let raw = contiguousRaw {
        return try raw.withUnsafeBytes { buf in
          try body(buf.baseAddress!)
        }
      } else {
        return try body(UnsafeRawPointer(src.dataPointer))
      }
    }

    try withContiguousSource { srcPtr in
      switch (src.dataType, targetType) {
      case (.float16, .float16), (.float32, .float32), (.int32, .int32):
        Darwin.memcpy(dstPtr, srcPtr, count * srcElemSize)
      case (.float16, .float32):
        try convertFloat16ToFloat32(src: srcPtr, dst: dstPtr, count: count)
      case (.float32, .float16):
        try convertFloat32ToFloat16(src: srcPtr, dst: dstPtr, count: count)
      default:
        throw CapacitorPluginError(
          "Unsupported tensor dtype conversion \(src.dataType.rawValue) -> \(targetType.rawValue)",
          code: "unsupported")
      }
    }
    return dst
  }

  /// Reads all elements of `src` (`Float16` or `Float32`) as a dense Swift `[Float]` array.
  public static func extractFloats(_ src: MLMultiArray) throws -> [Float] {
    let shape = src.shape.map(\.intValue)
    let count = shape.reduce(1, *)
    guard count > 0 else { return [] }
    var out = [Float](repeating: 0, count: count)
    let srcElemSize = try elementByteSize(src.dataType)

    if isContiguousRowMajor(src) {
      let srcPtr = UnsafeRawPointer(src.dataPointer)
      switch src.dataType {
      case .float32:
        out.withUnsafeMutableBytes { dst in
          Darwin.memcpy(dst.baseAddress!, srcPtr, count * 4)
        }
      case .float16:
        try out.withUnsafeMutableBufferPointer { dst in
          try convertFloat16ToFloat32(
            src: srcPtr, dst: UnsafeMutableRawPointer(dst.baseAddress!), count: count)
        }
      default:
        throw CapacitorPluginError(
          "Expected float16/float32 tensor, got \(src.dataType.rawValue)", code: "unsupported")
      }
      return out
    }

    let gathered = gatherContiguousBytes(src, elemSize: srcElemSize, count: count)
    try gathered.withUnsafeBytes { rawBuf in
      let srcPtr = rawBuf.baseAddress!
      switch src.dataType {
      case .float32:
        out.withUnsafeMutableBytes { dst in
          Darwin.memcpy(dst.baseAddress!, srcPtr, count * 4)
        }
      case .float16:
        try out.withUnsafeMutableBufferPointer { dst in
          try convertFloat16ToFloat32(
            src: srcPtr, dst: UnsafeMutableRawPointer(dst.baseAddress!), count: count)
        }
      default:
        throw CapacitorPluginError(
          "Expected float16/float32 tensor, got \(src.dataType.rawValue)", code: "unsupported")
      }
    }
    return out
  }

  private static func gatherContiguousBytes(
    _ src: MLMultiArray, elemSize: Int, count: Int
  ) -> Data {
    let shape = src.shape.map(\.intValue)
    let strides = src.strides.map(\.intValue)
    var out = Data(count: count * elemSize)
    let base = UnsafeRawPointer(src.dataPointer)
    let rank = shape.count

    out.withUnsafeMutableBytes { dstRaw in
      guard let dstBase = dstRaw.baseAddress else { return }
      // Fast row copy when innermost dimension has unit stride (`strides.last == 1`).
      if rank >= 1, strides[rank - 1] == 1 {
        let rowLen = shape[rank - 1]
        let rowBytes = rowLen * elemSize
        let outerCount = count / max(1, rowLen)
        var coords = [Int](repeating: 0, count: max(0, rank - 1))
        for r in 0..<outerCount {
          var elemOffset = 0
          for axis in 0..<(rank - 1) {
            elemOffset += coords[axis] * strides[axis]
          }
          Darwin.memcpy(
            dstBase.advanced(by: r * rowBytes),
            base.advanced(by: elemOffset * elemSize),
            rowBytes)
          for axis in stride(from: rank - 2, through: 0, by: -1) {
            coords[axis] += 1
            if coords[axis] < shape[axis] { break }
            coords[axis] = 0
          }
        }
      } else {
        var coords = [Int](repeating: 0, count: rank)
        for idx in 0..<count {
          var elemOffset = 0
          for axis in 0..<rank {
            elemOffset += coords[axis] * strides[axis]
          }
          Darwin.memcpy(
            dstBase.advanced(by: idx * elemSize),
            base.advanced(by: elemOffset * elemSize),
            elemSize)
          for axis in stride(from: rank - 1, through: 0, by: -1) {
            coords[axis] += 1
            if coords[axis] < shape[axis] { break }
            coords[axis] = 0
          }
        }
      }
    }
    return out
  }
}

// MARK: - 24 kHz Mono PCM16 WAV Encoder & Validator (`TTS_V2_SPEC.md` §5)

public enum KokoroWAV {
  public static let sampleRate: UInt32 = 24_000
  public static let samplesPerFrame = 600  // 25 ms @ 24 kHz
  public static let msPerFrame = 25

  public static func encodePCM16Mono(
    samples: [Float],
    sampleRate: UInt32 = KokoroWAV.sampleRate,
    minPeakAbs: Float = 1e-3
  ) throws -> (wavData: Data, durationMs: Int, peakAbs: Float) {
    guard !samples.isEmpty else {
      throw CapacitorPluginError("Kokoro produced empty waveform", code: "speech-unavailable")
    }
    var peak: Float = 0
    for s in samples {
      guard s.isFinite else {
        throw CapacitorPluginError("Kokoro produced NaN/Inf sample", code: "speech-unavailable")
      }
      let a = abs(s)
      if a > peak { peak = a }
    }
    guard peak >= minPeakAbs else {
      throw CapacitorPluginError(
        "Kokoro produced silent waveform (peak=\(peak) < \(minPeakAbs))",
        code: "speech-unavailable")
    }

    let dataBytes = samples.count * 2
    guard dataBytes <= Int(UInt32.max) - 36 else {
      throw CapacitorPluginError("WAV buffer exceeds RIFF limit", code: "too-large")
    }
    var wav = Data(capacity: 44 + dataBytes)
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
    appendLE32(UInt32(36 + dataBytes))
    appendASCII("WAVE")
    appendASCII("fmt ")
    appendLE32(16)
    appendLE16(1)  // PCM
    appendLE16(1)  // mono
    appendLE32(sampleRate)
    appendLE32(sampleRate * 2)  // byte rate
    appendLE16(2)  // block align
    appendLE16(16)  // bits per sample
    appendASCII("data")
    appendLE32(UInt32(dataBytes))

    var pcmBytes = [Int16](repeating: 0, count: samples.count)
    for i in 0..<samples.count {
      let clamped = min(1.0, max(-1.0, samples[i]))
      let scaled = Int((clamped * 32767.0).rounded())
      pcmBytes[i] = Int16(clamping: scaled).littleEndian
    }
    pcmBytes.withUnsafeBytes { raw in
      wav.append(contentsOf: raw)
    }

    let durationMs = Int((Double(samples.count) * 1000.0 / Double(sampleRate)).rounded())
    return (wav, max(1, durationMs), peak)
  }

  /// Parses duration in ms from a valid 44-byte PCM16 RIFF/WAVE header (returns `nil` if invalid).
  public static func parseWAVDurationMs(_ data: Data) -> Int? {
    guard data.count > 44 else { return nil }
    let header = [UInt8](data.prefix(44))
    guard String(bytes: header[0..<4], encoding: .ascii) == "RIFF",
      String(bytes: header[8..<12], encoding: .ascii) == "WAVE",
      String(bytes: header[12..<16], encoding: .ascii) == "fmt ",
      String(bytes: header[36..<40], encoding: .ascii) == "data"
    else { return nil }
    func le32(_ o: Int) -> UInt32 {
      UInt32(header[o])
        | (UInt32(header[o + 1]) << 8)
        | (UInt32(header[o + 2]) << 16)
        | (UInt32(header[o + 3]) << 24)
    }
    let byteRate = le32(28)
    let dataSize = le32(40)
    guard byteRate > 0, dataSize > 0, data.count >= 44 + Int(dataSize) else { return nil }
    return max(1, Int((Double(dataSize) * 1000.0 / Double(byteRate)).rounded()))
  }
}

// MARK: - 7-Stage Core ML Runner Protocol & Live `.cpuOnly` Implementation

public enum KokoroStageId: String, CaseIterable, Sendable {
  case albert = "KokoroAlbert"
  case postAlbert = "KokoroPostAlbert"
  case alignment = "KokoroAlignment"
  case prosody = "KokoroProsody_v2"
  case noise = "KokoroNoise_v2"
  case vocoder = "KokoroVocoder_v2"
  case tail = "KokoroTail_v2"
}

public protocol KokoroStageRunner: Sendable {
  var isLoaded: Bool { get }
  func loadIfNeeded(modelDir: URL) throws
  func predict(stage: KokoroStageId, inputs: [String: MLMultiArray]) throws -> [String:
    MLMultiArray]
  func unload()
}

public final class CoreMLKokoroStageRunner: KokoroStageRunner, @unchecked Sendable {
  private let lock = NSLock()
  private var models: [KokoroStageId: MLModel] = [:]

  public init() {}

  public var isLoaded: Bool {
    lock.lock()
    defer { lock.unlock() }
    return models.count == KokoroStageId.allCases.count
  }

  public func loadIfNeeded(modelDir: URL) throws {
    lock.lock()
    if models.count == KokoroStageId.allCases.count {
      lock.unlock()
      return
    }
    lock.unlock()

    let fm = FileManager.default
    let aneZhDir = modelDir.appendingPathComponent("ANE-zh", isDirectory: true)
    var loaded: [KokoroStageId: MLModel] = [:]

    for stage in KokoroStageId.allCases {
      let compiledURL = aneZhDir.appendingPathComponent(
        "\(stage.rawValue).mlmodelc", isDirectory: true)
      let packageURL = aneZhDir.appendingPathComponent(
        "\(stage.rawValue).mlpackage", isDirectory: true)

      let targetURL: URL
      if fm.fileExists(atPath: compiledURL.appendingPathComponent("model.mil").path) {
        targetURL = compiledURL
      } else if fm.fileExists(atPath: packageURL.path) {
        let tempCompiled = try MLModel.compileModel(at: packageURL)
        try? fm.removeItem(at: compiledURL)
        try fm.moveItem(at: tempCompiled, to: compiledURL)
        MiniBookModelManager.excludeFromBackup(compiledURL)
        targetURL = compiledURL
      } else {
        throw CapacitorPluginError(
          "Missing Kokoro Core ML stage bundle: \(stage.rawValue).mlmodelc",
          code: "not-found")
      }

      let config = MLModelConfiguration()
      config.computeUnits = .cpuOnly
      loaded[stage] = try MLModel(contentsOf: targetURL, configuration: config)
    }

    lock.lock()
    models = loaded
    lock.unlock()
  }

  public func predict(
    stage: KokoroStageId, inputs: [String: MLMultiArray]
  ) throws -> [String: MLMultiArray] {
    lock.lock()
    let model = models[stage]
    lock.unlock()
    guard let model else {
      throw CapacitorPluginError(
        "Kokoro Core ML stage \(stage.rawValue) is not loaded", code: "speech-unavailable")
    }
    var dict: [String: Any] = [:]
    dict.reserveCapacity(inputs.count)
    for (k, v) in inputs {
      dict[k] = MLFeatureValue(multiArray: v)
    }
    let provider = try MLDictionaryFeatureProvider(dictionary: dict)
    let outFeatures = try model.prediction(from: provider)
    var outputs: [String: MLMultiArray] = [:]
    for name in outFeatures.featureNames {
      if let arr = outFeatures.featureValue(for: name)?.multiArrayValue {
        outputs[name] = arr
      }
    }
    return outputs
  }

  public func unload() {
    lock.lock()
    models.removeAll()
    lock.unlock()
  }
}

// MARK: - `KokoroCoreMLBackend` (`TTS_V2_SPEC.md` §5 & §5.3)

public struct KokoroSynthesisOutput: Equatable, Sendable {
  public let wavData: Data
  public let durationMs: Int
  public let marks: [SpeechWordMark]
  public let synthWallMs: Double

  public init(wavData: Data, durationMs: Int, marks: [SpeechWordMark], synthWallMs: Double) {
    self.wavData = wavData
    self.durationMs = durationMs
    self.marks = marks
    self.synthWallMs = synthWallMs
  }
}

public final class KokoroCoreMLBackend: @unchecked Sendable {
  /// Self-test token IDs for `"ㄋㄧ2ㄏㄠ3."` (`TTS_V2_SPEC.md` §5 line 411).
  public static let selfTestTokenIds: [Int32] = [73, 127, 172, 88, 108, 169, 4]
  public static let maxVocabTokenId: Int32 = 177
  public static let maxChunkTokens = 510
  public static let maxFramesBeforeSplit = 1_000
  public static let hardMaxModelFrames = 2_000
  public static let defaultIdleUnloadSeconds: TimeInterval = 300.0

  /// Word-boundary & punctuation token IDs in Kokoro v1.1-zh `tokenizer.json` for >1000-frame splits.
  private static let splitBoundaryTokenIds: Set<Int32> = [
    1, 2, 3, 4, 5, 6, 7, 16,  // ; : , . ! ? / ' '
  ]
  /// Tone digits `1..5` + erhua `R` (`34`) must never start a split half.
  private static let nonInitialTokenIds: Set<Int32> = [
    34, 169, 170, 171, 172, 173,
  ]

  public let modelManager: MiniBookModelManager
  public let runner: KokoroStageRunner
  public let serialQueue = DispatchQueue(
    label: "dev.minibook.kokoro.coreml", qos: .userInitiated)
  public let idleUnloadSeconds: TimeInterval

  private let timerLock = NSLock()
  private var idleWorkItem: DispatchWorkItem?
  private var memoryWarningToken: NSObjectProtocol?

  public init(
    modelManager: MiniBookModelManager,
    runner: KokoroStageRunner = CoreMLKokoroStageRunner(),
    idleUnloadSeconds: TimeInterval = KokoroCoreMLBackend.defaultIdleUnloadSeconds,
    observeMemoryWarnings: Bool = true
  ) {
    self.modelManager = modelManager
    self.runner = runner
    self.idleUnloadSeconds = idleUnloadSeconds

    if observeMemoryWarnings {
      self.memoryWarningToken = NotificationCenter.default.addObserver(
        forName: UIApplication.didReceiveMemoryWarningNotification,
        object: nil,
        queue: nil
      ) { [weak self] _ in
        self?.unloadModels()
      }
    }
  }

  deinit {
    if let token = memoryWarningToken {
      NotificationCenter.default.removeObserver(token)
    }
    timerLock.lock()
    idleWorkItem?.cancel()
    timerLock.unlock()
  }

  public func unloadModels() {
    timerLock.lock()
    idleWorkItem?.cancel()
    idleWorkItem = nil
    timerLock.unlock()
    serialQueue.async { [runner] in
      runner.unload()
    }
  }

  public func unloadModelsSync() {
    timerLock.lock()
    idleWorkItem?.cancel()
    idleWorkItem = nil
    timerLock.unlock()
    serialQueue.sync {
      runner.unload()
    }
  }

  /// Runs the mandatory load-time self-test (`ㄋㄧ2ㄏㄠ3.`) on `serialQueue` if not yet cached for this OS build.
  public func ensureLoadedAndSelfTested(modelDir: URL? = nil) throws -> String {
    try serialQueue.sync {
      try ensureLoadedAndSelfTestedOnQueue(
        modelDir: try modelDir ?? modelManager.modelDirectory())
    }
  }

  /// Synthesizes a multi-chunk `SpeechUtteranceItem` synchronously on `serialQueue`.
  public func synthesize(
    utterance: SpeechUtteranceItem,
    voiceId: String,
    isCancelled: (() -> Bool)? = nil
  ) throws -> KokoroSynthesisOutput {
    try serialQueue.sync {
      try synthesizeOnQueue(utterance: utterance, voiceId: voiceId, isCancelled: isCancelled)
    }
  }

  // MARK: - Serial Queue Implementation

  private func scheduleIdleUnload() {
    guard idleUnloadSeconds > 0 else { return }
    timerLock.lock()
    idleWorkItem?.cancel()
    let work = DispatchWorkItem { [weak self] in
      self?.runner.unload()
    }
    idleWorkItem = work
    timerLock.unlock()
    serialQueue.asyncAfter(deadline: .now() + idleUnloadSeconds, execute: work)
  }

  private func ensureLoadedAndSelfTestedOnQueue(modelDir: URL) throws -> String {
    let health = modelManager.health
    if health.isUnstable {
      throw CapacitorPluginError(
        "Kokoro Core ML backend disabled after repeated crashes on this iOS build",
        code: "model-unstable")
    }

    if !runner.isLoaded {
      health.arm(phase: "load")
      defer { health.disarm() }
      try runner.loadIfNeeded(modelDir: modelDir)
    }

    if !health.hasPassedSelfTest(variant: KokoroManifestCatalog.coreMLVariant) {
      let testVoice = resolveSelfTestVoiceId(in: modelDir)
      let voiceRow = try modelManager.styleRow(
        voiceId: testVoice, tokenCount: Self.selfTestTokenIds.count)

      health.arm(phase: "selftest")
      let chunkResult: (samples: [Float], bosFrames: Int, tokenFrames: [Int])
      do {
        chunkResult = try autoreleasepool {
          try runSevenStageChunk(
            ids: Self.selfTestTokenIds,
            voiceStyle: voiceRow,
            speed: 1.0
          )
        }
        health.disarm()
      } catch {
        health.disarm()
        runner.unload()
        throw CapacitorPluginError(
          "Kokoro Core ML self-test failed: \(error.localizedDescription)",
          code: "model-selftest")
      }

      let samples = chunkResult.samples
      let durationSec = Double(samples.count) / Double(KokoroWAV.sampleRate)
      let allFinite = samples.allSatisfy(\.isFinite)
      let maxAbs = samples.reduce(Float(0)) { max($0, abs($1)) }
      guard allFinite, maxAbs >= 0.01, durationSec >= 0.5, durationSec <= 4.0 else {
        runner.unload()
        throw CapacitorPluginError(
          "Kokoro Core ML self-test output out of bounds (finite=\(allFinite), peak=\(maxAbs), dur=\(durationSec)s)",
          code: "model-selftest")
      }
      health.recordSelfTestPassed(variant: KokoroManifestCatalog.coreMLVariant)
    }

    scheduleIdleUnload()
    return KokoroManifestCatalog.coreMLBackend
  }

  private func synthesizeOnQueue(
    utterance: SpeechUtteranceItem,
    voiceId: String,
    isCancelled: (() -> Bool)?
  ) throws -> KokoroSynthesisOutput {
    guard let chunks = utterance.phonemeIds, !chunks.isEmpty else {
      throw CapacitorPluginError("Utterance lacks Kokoro phonemeIds", code: "invalid-argument")
    }
    if isCancelled?() == true {
      throw CapacitorPluginError("Cancelled", code: "cancelled")
    }

    let modelDir = try modelManager.modelDirectory()
    _ = try ensureLoadedAndSelfTestedOnQueue(modelDir: modelDir)

    let t0 = ProcessInfo.processInfo.systemUptime
    var allSamples: [Float] = []
    var allMarks: [SpeechWordMark] = []
    var tOffsetMs = 0
    let textUTF16Count = utterance.text.utf16.count

    for (chunkIdx, rawIds) in chunks.enumerated() {
      if isCancelled?() == true {
        throw CapacitorPluginError("Cancelled", code: "cancelled")
      }
      let cleanIds = rawIds.filter { $0 > 0 && $0 <= Self.maxVocabTokenId }
      guard !cleanIds.isEmpty else { continue }
      let boundedIds =
        cleanIds.count <= Self.maxChunkTokens
        ? cleanIds : Array(cleanIds.prefix(Self.maxChunkTokens))

      let speed: Float = {
        if let speeds = utterance.phonemeSpeeds, chunkIdx < speeds.count {
          let s = speeds[chunkIdx]
          if s.isFinite, s >= 0.25, s <= 4.0 { return s }
        }
        return 1.0
      }()

      let voiceStyle = try modelManager.styleRow(
        voiceId: voiceId, tokenCount: boundedIds.count)

      modelManager.health.arm(phase: "synth")
      let chunkOut: (samples: [Float], bosFrames: Int, tokenFrames: [Int])
      do {
        chunkOut = try autoreleasepool {
          try runSevenStageChunk(
            ids: boundedIds, voiceId: voiceId, voiceStyle: voiceStyle, speed: speed)
        }
        modelManager.health.disarm()
      } catch {
        modelManager.health.disarm()
        throw error
      }

      if let spanChunks = utterance.phonemeSpans, chunkIdx < spanChunks.count {
        let spans = spanChunks[chunkIdx]
        if !spans.isEmpty {
          allMarks.append(
            contentsOf: Self.computeWordMarks(
              spans: spans,
              bosFrames: chunkOut.bosFrames,
              tokenFrames: chunkOut.tokenFrames,
              tOffsetMs: tOffsetMs,
              textUTF16Count: textUTF16Count
            ))
        }
      }

      allSamples.append(contentsOf: chunkOut.samples)
      tOffsetMs += Int(
        (Double(chunkOut.samples.count) * 1000.0 / Double(KokoroWAV.sampleRate)).rounded())
    }

    let (wavData, durationMs, _) = try KokoroWAV.encodePCM16Mono(samples: allSamples)
    let synthWallMs = max(0.1, (ProcessInfo.processInfo.systemUptime - t0) * 1000.0)
    scheduleIdleUnload()
    return KokoroSynthesisOutput(
      wavData: wavData,
      durationMs: durationMs,
      marks: allMarks,
      synthWallMs: synthWallMs
    )
  }

  /// Runs the 7-stage Core ML chain on a single chunk (`ids` unpadded, `1...510`).
  /// Automatically splits at the nearest word boundary if `Σ pred_dur > 1000` (`TTS_V2_SPEC.md` §5.3).
  private func runSevenStageChunk(
    ids: [Int32],
    voiceId: String? = nil,
    voiceStyle: KokoroVoiceStyle,
    speed: Float
  ) throws -> (samples: [Float], bosFrames: Int, tokenFrames: [Int]) {
    let paddedIds: [Int32] = [0] + ids + [0]
    let seqLen = paddedIds.count  // T = len(ids) + 2, in 3...512

    let inputIdsArr = try KokoroMultiArrayAllocator.makeInt32Array(
      shape: [1, seqLen], values: paddedIds)
    let attentionMaskArr = try KokoroMultiArrayAllocator.makeInt32Array(
      shape: [1, seqLen], values: [Int32](repeating: 1, count: seqLen))
    let styleSArr = try KokoroMultiArrayAllocator.makeFloat16Array(
      shape: [1, 128], float32Values: voiceStyle.style)
    let speedArr = try KokoroMultiArrayAllocator.makeFloat16Array(
      shape: [1], float32Values: [speed])

    // Stage 1: KokoroAlbert(input_ids Int32 [1,T], attention_mask Int32 [1,T]) -> bert_dur F16 [1,T,768]
    let albertOut = try runner.predict(
      stage: .albert,
      inputs: [
        "input_ids": inputIdsArr,
        "attention_mask": attentionMaskArr,
      ])
    guard let rawBertDur = albertOut["bert_dur"] else {
      throw CapacitorPluginError(
        "KokoroAlbert missing output 'bert_dur'", code: "speech-unavailable")
    }
    let bertDurArr = try KokoroMultiArrayAllocator.copyToPaddedArray(
      rawBertDur, targetType: .float16)

    // Stage 2: KokoroPostAlbert -> duration F16 [1,T], d F16 [1,T,640], t_en F16 [1,512,T]
    let postAlbertOut = try runner.predict(
      stage: .postAlbert,
      inputs: [
        "bert_dur": bertDurArr,
        "input_ids": inputIdsArr,
        "style_s": styleSArr,
        "speed": speedArr,
        "attention_mask": attentionMaskArr,
      ])
    guard let rawDuration = postAlbertOut["duration"],
      let rawD = postAlbertOut["d"],
      let rawTEn = postAlbertOut["t_en"]
    else {
      throw CapacitorPluginError(
        "KokoroPostAlbert missing duration/d/t_en outputs", code: "speech-unavailable")
    }

    let durationFloats = try KokoroMultiArrayAllocator.extractFloats(rawDuration)
    guard durationFloats.count == seqLen, durationFloats.allSatisfy(\.isFinite) else {
      throw CapacitorPluginError(
        "KokoroPostAlbert produced invalid/non-finite durations", code: "speech-unavailable")
    }

    var predDur = [Int32](repeating: 1, count: seqLen)
    var totalFrames = 0
    for i in 0..<seqLen {
      let clamped = min(Self.hardMaxModelFrames, max(1, Int(durationFloats[i].rounded())))
      predDur[i] = Int32(clamped)
      totalFrames += clamped
    }

    // Bounds peak Vocoder/Noise memory by splitting > 1,000 acoustic frames (`TTS_V2_SPEC.md` §5.3).
    if totalFrames > Self.maxFramesBeforeSplit && ids.count >= 2 {
      let (leftIds, rightIds) = Self.splitIdsNearMiddle(ids)
      let leftStyle =
        (voiceId.flatMap { try? modelManager.styleRow(voiceId: $0, tokenCount: leftIds.count) })
        ?? KokoroVoiceStyle(
          row: KokoroVoicePack.rowIndex(forTokenCount: leftIds.count),
          timbre: voiceStyle.timbre,
          style: voiceStyle.style)
      let rightStyle =
        (voiceId.flatMap { try? modelManager.styleRow(voiceId: $0, tokenCount: rightIds.count) })
        ?? KokoroVoiceStyle(
          row: KokoroVoicePack.rowIndex(forTokenCount: rightIds.count),
          timbre: voiceStyle.timbre,
          style: voiceStyle.style)
      let leftRes = try runSevenStageChunk(
        ids: leftIds, voiceId: voiceId, voiceStyle: leftStyle, speed: speed)
      let rightRes = try runSevenStageChunk(
        ids: rightIds, voiceId: voiceId, voiceStyle: rightStyle, speed: speed)

      // Account for the right-half BOS pad frames on the first right-half token so word marks stay exact.
      var mergedTokenFrames = leftRes.tokenFrames
      var rightTokensAdjusted = rightRes.tokenFrames
      if !rightTokensAdjusted.isEmpty {
        rightTokensAdjusted[0] += rightRes.bosFrames
      }
      mergedTokenFrames.append(contentsOf: rightTokensAdjusted)
      return (
        samples: leftRes.samples + rightRes.samples,
        bosFrames: leftRes.bosFrames,
        tokenFrames: mergedTokenFrames
      )
    }

    // Clamp single-token pathology to model's compile-time RangeDim max (2,000 frames).
    if totalFrames > Self.hardMaxModelFrames {
      let scale = Double(Self.hardMaxModelFrames) / Double(totalFrames)
      totalFrames = 0
      for i in 0..<seqLen {
        let scaled = max(1, Int((Double(predDur[i]) * scale).rounded(.down)))
        predDur[i] = Int32(scaled)
        totalFrames += scaled
      }
    }

    let predDurArr = try KokoroMultiArrayAllocator.makeInt32Array(
      shape: [1, seqLen], values: predDur)
    let dArr = try KokoroMultiArrayAllocator.copyToPaddedArray(rawD, targetType: .float16)
    let tEnArr = try KokoroMultiArrayAllocator.copyToPaddedArray(rawTEn, targetType: .float16)

    // Stage 3: KokoroAlignment(pred_dur Int32 [1,T], d F16 [1,T,640], t_en F16 [1,512,T]) -> en, asr
    let alignOut = try runner.predict(
      stage: .alignment,
      inputs: [
        "pred_dur": predDurArr,
        "d": dArr,
        "t_en": tEnArr,
      ])
    guard let rawEn = alignOut["en"], let rawAsr = alignOut["asr"] else {
      throw CapacitorPluginError(
        "KokoroAlignment missing en/asr outputs", code: "speech-unavailable")
    }
    let enArr = try KokoroMultiArrayAllocator.copyToPaddedArray(rawEn, targetType: .float16)
    let asrArr = try KokoroMultiArrayAllocator.copyToPaddedArray(rawAsr, targetType: .float16)

    // Stage 4: KokoroProsody_v2(en F16 [1,640,F], style_s F16 [1,128]) -> F0 [1,2F], N [1,2F]
    let prosodyOut = try runner.predict(
      stage: .prosody,
      inputs: [
        "en": enArr,
        "style_s": styleSArr,
      ])
    guard let rawF0 = prosodyOut["F0"], let rawN = prosodyOut["N"] else {
      throw CapacitorPluginError(
        "KokoroProsody_v2 missing F0/N outputs", code: "speech-unavailable")
    }

    // Stage 5: KokoroNoise_v2(F0_curve F32 [1,2F], style_timbre F32 [1,128]) -> x_source_0, x_source_1 (F32)
    let f0F32Arr = try KokoroMultiArrayAllocator.copyToPaddedArray(rawF0, targetType: .float32)
    let timbreF32Arr = try KokoroMultiArrayAllocator.makeFloat32Array(
      shape: [1, 128], values: voiceStyle.timbre)

    let noiseOut = try runner.predict(
      stage: .noise,
      inputs: [
        "F0_curve": f0F32Arr,
        "style_timbre": timbreF32Arr,
      ])
    guard let rawXSource0 = noiseOut["x_source_0"],
      let rawXSource1 = noiseOut["x_source_1"]
    else {
      throw CapacitorPluginError(
        "KokoroNoise_v2 missing x_source_0/x_source_1 outputs", code: "speech-unavailable")
    }

    // Stage 6: KokoroVocoder_v2(asr F16, F0_curve F16, N_pred F16, x_source_0 F16, x_source_1 F16, style_timbre F16) -> x_pre F32
    let f0F16Arr = try KokoroMultiArrayAllocator.copyToPaddedArray(rawF0, targetType: .float16)
    let nPredF16Arr = try KokoroMultiArrayAllocator.copyToPaddedArray(rawN, targetType: .float16)
    let xSrc0F16Arr = try KokoroMultiArrayAllocator.copyToPaddedArray(
      rawXSource0, targetType: .float16)
    let xSrc1F16Arr = try KokoroMultiArrayAllocator.copyToPaddedArray(
      rawXSource1, targetType: .float16)
    let timbreF16Arr = try KokoroMultiArrayAllocator.makeFloat16Array(
      shape: [1, 128], float32Values: voiceStyle.timbre)

    let vocoderOut = try runner.predict(
      stage: .vocoder,
      inputs: [
        "asr": asrArr,
        "F0_curve": f0F16Arr,
        "N_pred": nPredF16Arr,
        "x_source_0": xSrc0F16Arr,
        "x_source_1": xSrc1F16Arr,
        "style_timbre": timbreF16Arr,
      ])
    guard let rawXPre = vocoderOut["x_pre"] else {
      throw CapacitorPluginError(
        "KokoroVocoder_v2 missing x_pre output", code: "speech-unavailable")
    }
    let xPreF32Arr = try KokoroMultiArrayAllocator.copyToPaddedArray(
      rawXPre, targetType: .float32)

    // Stage 7: KokoroTail_v2(x_pre F32 [1,128,·]) -> audio F32 [1,1,600*F]
    let tailOut = try runner.predict(
      stage: .tail,
      inputs: ["x_pre": xPreF32Arr]
    )
    guard let rawAudio = tailOut["audio"] else {
      throw CapacitorPluginError("KokoroTail_v2 missing audio output", code: "speech-unavailable")
    }
    let audioSamples = try KokoroMultiArrayAllocator.extractFloats(rawAudio)

    let bosFrames = Int(predDur[0])
    let tokenFrames = (0..<ids.count).map { Int(predDur[1 + $0]) }
    return (samples: audioSamples, bosFrames: bosFrames, tokenFrames: tokenFrames)
  }

  // MARK: - Helpers

  public static func splitIdsNearMiddle(_ ids: [Int32]) -> ([Int32], [Int32]) {
    guard ids.count >= 2 else { return (ids, []) }
    let mid = ids.count / 2
    var bestSplitAfter: Int?
    var bestDist = Int.max
    for i in 0..<(ids.count - 1) where splitBoundaryTokenIds.contains(ids[i]) {
      let nextStart = i + 1
      if nonInitialTokenIds.contains(ids[nextStart]) { continue }
      let dist = abs(nextStart - mid)
      if dist < bestDist {
        bestDist = dist
        bestSplitAfter = i
      }
    }
    if let splitAfter = bestSplitAfter {
      return (Array(ids[0...splitAfter]), Array(ids[(splitAfter + 1)...]))
    }
    var cut = max(1, min(ids.count - 1, mid))
    while cut < ids.count - 1, nonInitialTokenIds.contains(ids[cut]) {
      cut += 1
    }
    return (Array(ids[0..<cut]), Array(ids[cut...]))
  }

  public static func computeWordMarks(
    spans: [KokoroWordSpan],
    bosFrames: Int,
    tokenFrames: [Int],
    tOffsetMs: Int,
    textUTF16Count: Int
  ) -> [SpeechWordMark] {
    var prefixFrames = [Int](repeating: 0, count: tokenFrames.count + 1)
    for i in 0..<tokenFrames.count {
      prefixFrames[i + 1] = prefixFrames[i] + max(0, tokenFrames[i])
    }
    var marks: [SpeechWordMark] = []
    marks.reserveCapacity(spans.count)
    for span in spans {
      let c0 = max(0, min(textUTF16Count, span.c0))
      let c1 = max(c0, min(textUTF16Count, span.c1))
      guard c1 > c0 else { continue }
      let t0 = max(0, min(tokenFrames.count, span.t0))
      let t1 = max(t0, min(tokenFrames.count, span.t1))
      let startFrames = bosFrames + prefixFrames[t0]
      let endFrames = bosFrames + prefixFrames[t1]
      let timeMs = tOffsetMs + startFrames * KokoroWAV.msPerFrame
      let durMs = max(0, (endFrames - startFrames) * KokoroWAV.msPerFrame)
      marks.append(SpeechWordMark(start: c0, end: c1, timeMs: timeMs, durationMs: durMs))
    }
    return marks
  }

  private func resolveSelfTestVoiceId(in modelDir: URL) -> String {
    let preferred = modelDir.appendingPathComponent("voices/zf_001.bin")
    if FileManager.default.fileExists(atPath: preferred.path) {
      return "zf_001"
    }
    let voicesDir = modelDir.appendingPathComponent("voices", isDirectory: true)
    if let urls = try? FileManager.default.contentsOfDirectory(
      at: voicesDir, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles]),
      let firstBin = urls.sorted(by: { $0.lastPathComponent < $1.lastPathComponent }).first(
        where: { $0.pathExtension == "bin" })
    {
      return firstBin.deletingPathExtension().lastPathComponent
    }
    return "zf_001"
  }
}
