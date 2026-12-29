import CryptoKit
import Darwin
import Foundation

// MARK: - Pinned Kokoro-82M v1.1-zh Manifest (`TTS_V2_SPEC.md` §3.1 & `kokoro-manifest.json`)

public struct ModelManifestFile: Equatable, Sendable {
  public let repo: String
  public let revision: String
  public let path: String
  public let size: Int64
  public let sha256: String

  public init(repo: String, revision: String, path: String, size: Int64, sha256: String) {
    self.repo = repo
    self.revision = revision
    self.path = path
    self.size = size
    self.sha256 = sha256.lowercased()
  }

  public static func parse(
    _ raw: Any?,
    defaultRepo: String = KokoroManifestCatalog.coreMLRepo,
    defaultRevision: String = KokoroManifestCatalog.coreMLRevision
  ) -> ModelManifestFile? {
    guard let obj = MiniBookJSON.object(raw),
      let path = MiniBookJSON.string(obj["path"])?.trimmingCharacters(in: .whitespacesAndNewlines),
      let size = MiniBookJSON.int64(obj["size"]), size > 0,
      let sha = MiniBookJSON.string(obj["sha256"])?.trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased(),
      Self.isValidSHA256Hex(sha),
      Self.isSafeRelativeModelPath(path)
    else { return nil }

    let inferredVoice = path.hasPrefix("voices/")
    let fallbackRepo =
      inferredVoice ? KokoroManifestCatalog.onnxRepo : defaultRepo
    let fallbackRev =
      inferredVoice ? KokoroManifestCatalog.onnxRevision : defaultRevision
    let repo =
      MiniBookJSON.string(obj["repo"])?.trimmingCharacters(in: .whitespacesAndNewlines)
      .nonEmpty ?? fallbackRepo
    let rev =
      MiniBookJSON.string(obj["revision"])?.trimmingCharacters(in: .whitespacesAndNewlines)
      .nonEmpty ?? fallbackRev
    return ModelManifestFile(repo: repo, revision: rev, path: path, size: size, sha256: sha)
  }

  public static func isValidSHA256Hex(_ s: String) -> Bool {
    guard s.utf8.count == 64 else { return false }
    return s.utf8.allSatisfy {
      ($0 >= 0x30 && $0 <= 0x39) || ($0 >= 0x61 && $0 <= 0x66) || ($0 >= 0x41 && $0 <= 0x46)
    }
  }

  /// Strict relative model path validation (`^[A-Za-z0-9._/-]+$`, no leading `/`, `..`, or `//`).
  public static func isSafeRelativeModelPath(_ path: String) -> Bool {
    guard !path.isEmpty,
      !path.hasPrefix("/"),
      !path.hasSuffix("/"),
      !path.contains(".."),
      !path.contains("//"),
      !path.contains("\\"),
      !path.contains("\0")
    else { return false }
    let segments = path.split(separator: "/", omittingEmptySubsequences: false)
    guard !segments.isEmpty,
      segments.allSatisfy({ !$0.isEmpty && $0 != "." && $0 != ".." })
    else { return false }
    return path.utf8.allSatisfy { b in
      (b >= 0x41 && b <= 0x5A)  // A-Z
        || (b >= 0x61 && b <= 0x7A)  // a-z
        || (b >= 0x30 && b <= 0x39)  // 0-9
        || b == 0x2E || b == 0x5F || b == 0x2D || b == 0x2F  // . _ - /
    }
  }
}

public enum KokoroManifestCatalog {
  public static let supportedModelId = "kokoro-v1.1-zh"
  public static let coreMLVariant = "coreml"
  public static let coreMLBackend = "coreml-cpu"

  public static let coreMLRepo = "FluidInference/kokoro-82m-coreml"
  public static let coreMLRevision = "51c072023b254cd02368102ab88bcfbff6cad4cd"

  public static let onnxRepo = "onnx-community/Kokoro-82M-v1.1-zh-ONNX"
  public static let onnxRevision = "6cc0f0d2ebe369a68b0df87c2b65c1af8c0ac3e3"

  public static let voiceFileSize: Int64 = 522_240
  public static let defaultVoices: [String] = [
    "zf_018", "zf_004", "zf_028", "zf_001", "zm_010", "zm_029", "af_maple", "af_sol", "bf_vale",
  ]

  public static let stageNames: [String] = [
    "KokoroAlbert",
    "KokoroPostAlbert",
    "KokoroAlignment",
    "KokoroProsody_v2",
    "KokoroNoise_v2",
    "KokoroVocoder_v2",
    "KokoroTail_v2",
  ]

  public static let coreMLStageFiles: [ModelManifestFile] = {
    let raw: [(String, Int64, String)] = [
      (
        "ANE-zh/KokoroAlbert.mlmodelc/analytics/coremldata.bin", 243,
        "e3b66851b7a61e9b2f2fb17a5050a46f5d98acaec46b3822b65c3e509c15c94e"
      ),
      (
        "ANE-zh/KokoroAlbert.mlmodelc/coremldata.bin", 433,
        "bae8190320b079bc995d69b19c2247c2e66faf5ebefe0cfb99bddf4efa98a86c"
      ),
      (
        "ANE-zh/KokoroAlbert.mlmodelc/metadata.json", 2480,
        "d5fbc004f1b6eb8e15efe4392e702b7d064e704536e1b585e7cd910a62680fd2"
      ),
      (
        "ANE-zh/KokoroAlbert.mlmodelc/model.mil", 101485,
        "3af07f753779fdd7d81cf482098a2a94feda50f677b8ce606c14596c2f44e732"
      ),
      (
        "ANE-zh/KokoroAlbert.mlmodelc/weights/weight.bin", 5_718_848,
        "8c3d8458f357f2e60380de284139af566c6c22e3719bb985524616d0a4f57e5b"
      ),
      (
        "ANE-zh/KokoroAlignment.mlmodelc/analytics/coremldata.bin", 243,
        "7c84c8820e2e6f1b27229db6ce4ec2cc2817c546aa31d2d2f677d35be5445443"
      ),
      (
        "ANE-zh/KokoroAlignment.mlmodelc/coremldata.bin", 484,
        "8bede89325746a1b540c3350a473ceeaea39a5cea7a641c340e9013655865936"
      ),
      (
        "ANE-zh/KokoroAlignment.mlmodelc/metadata.json", 3021,
        "a1e61d00267f01da2ea32fea44a2c1c04e1a04533b1464bdbc48de03f69e3099"
      ),
      (
        "ANE-zh/KokoroAlignment.mlmodelc/model.mil", 8194,
        "107daf70364aab37665fd29509c3be81a1b046c04a368d780ec43b0afe5b5064"
      ),
      (
        "ANE-zh/KokoroAlignment.mlmodelc/weights/weight.bin", 4128,
        "2e7d69128b59d615fc3d3cf85637a687235fc086b1eb136359adb11a61615f6b"
      ),
      (
        "ANE-zh/KokoroNoise_v2.mlmodelc/analytics/coremldata.bin", 243,
        "7eacfc0eb5b0f576ccc38e6ac8c1746e740dab1459cb9a3408542576723cc012"
      ),
      (
        "ANE-zh/KokoroNoise_v2.mlmodelc/coremldata.bin", 440,
        "3d8f933a62fc1d0b08f97bd776afa61d887bca7c3f93a21b5ff3d92cb88099ee"
      ),
      (
        "ANE-zh/KokoroNoise_v2.mlmodelc/metadata.json", 3091,
        "44e7cab52849d84da4b603e17b2b6ab61ee31f5ea5645b4765b5160942b63afa"
      ),
      (
        "ANE-zh/KokoroNoise_v2.mlmodelc/model.mil", 93152,
        "58b78ba89d89e1e3aacecabd2ad5f504f6eae5ae1796b11b819598452afb1dc3"
      ),
      (
        "ANE-zh/KokoroNoise_v2.mlmodelc/weights/weight.bin", 4_580_160,
        "2bf3f47ba8851668634ae7e28e0df8854c0f56add4177ca38054036a846de24a"
      ),
      (
        "ANE-zh/KokoroPostAlbert.mlmodelc/analytics/coremldata.bin", 243,
        "9ac50dad158a0dc349a240675d84ad920ae3202f282fc70fb2b833d78eb6829f"
      ),
      (
        "ANE-zh/KokoroPostAlbert.mlmodelc/coremldata.bin", 556,
        "c9246412170c6118149ccf412efafbb76db5bd47946776a1897b046ca2576f95"
      ),
      (
        "ANE-zh/KokoroPostAlbert.mlmodelc/metadata.json", 4171,
        "fdc356568fef6d2a7a88a31d1934498c9466da48e95822e7176d9ec055b8be5c"
      ),
      (
        "ANE-zh/KokoroPostAlbert.mlmodelc/model.mil", 60047,
        "325c79e75c3f883b575dbef00efd22a9cee523bdd6a556efe5506c505c2a624d"
      ),
      (
        "ANE-zh/KokoroPostAlbert.mlmodelc/weights/weight.bin", 13_806_464,
        "bca73c9f402ccd18052fe8cc418741caa196c3caceeb3637187cdc5d67d8daf7"
      ),
      (
        "ANE-zh/KokoroProsody_v2.mlmodelc/analytics/coremldata.bin", 243,
        "623c7ad069ba684c8d58d545de23e72456d66deeb5ce84c59ae2f70ccbaa37a2"
      ),
      (
        "ANE-zh/KokoroProsody_v2.mlmodelc/coremldata.bin", 422,
        "ae6eb6035b2e24124753a6fe42a66972723da55630d966def4dc3fc655f3e1ff"
      ),
      (
        "ANE-zh/KokoroProsody_v2.mlmodelc/model.mil", 73353,
        "b44105f7428f17dcb8f0b1544f08b3ce038927610180ad726c3ff5aec693fa7e"
      ),
      (
        "ANE-zh/KokoroProsody_v2.mlmodelc/weights/weight.bin", 8_513_664,
        "9835a7d16162985bbac5cde1ad206b1092e935ffc958146a4d137ab83eeae82f"
      ),
      (
        "ANE-zh/KokoroTail_v2.mlmodelc/analytics/coremldata.bin", 243,
        "cbffea509dfcba72fae7a9dc7ae424e19f8af08eabc70360fe30fd7c1de09151"
      ),
      (
        "ANE-zh/KokoroTail_v2.mlmodelc/coremldata.bin", 392,
        "94e611a84f91c7b135b031a0f978cc47b0edab42912e68a86c3f3e78f9edf6a0"
      ),
      (
        "ANE-zh/KokoroTail_v2.mlmodelc/metadata.json", 1872,
        "d3c8a18ae48455281d614c098658c606174c2f02f594022232d427ac7070c899"
      ),
      (
        "ANE-zh/KokoroTail_v2.mlmodelc/model.mil", 7014,
        "05abf10a8c6fdc77a614948a1d2a8b2374ac71daf2b24aaee077044067fde15f"
      ),
      (
        "ANE-zh/KokoroTail_v2.mlmodelc/weights/weight.bin", 81088,
        "242d455874b12c81bd09919d22cbd3d863242dc7a19b726dfff08142d59f2971"
      ),
      (
        "ANE-zh/KokoroVocoder_v2.mlmodelc/analytics/coremldata.bin", 243,
        "6e71e554b33c99af3c5751b0f37275e5fe824bf255c14c984db4b65882f34d60"
      ),
      (
        "ANE-zh/KokoroVocoder_v2.mlmodelc/coremldata.bin", 628,
        "b37798b3b5336325c7d4170fcd1b03a652513124a394cd0ed05105f5ba56b2ff"
      ),
      (
        "ANE-zh/KokoroVocoder_v2.mlmodelc/metadata.json", 4416,
        "2e7a96ceb2ed6c639117972069a6cca3bc09580de6dfad23e001cc03f2a63913"
      ),
      (
        "ANE-zh/KokoroVocoder_v2.mlmodelc/model.mil", 277_523,
        "693d8ef9b8032c91ed0108b8208dd1bed117f6e7d14712b0c5f6e5158006fa05"
      ),
      (
        "ANE-zh/KokoroVocoder_v2.mlmodelc/weights/weight.bin", 49_084_224,
        "cfbf00f898a9bcb71863f5b4ad264b2483ec3757b401722c2d20e2e7e946e983"
      ),
    ]
    return raw.map {
      ModelManifestFile(
        repo: coreMLRepo, revision: coreMLRevision, path: $0.0, size: $0.1, sha256: $0.2)
    }
  }()

  public static let coreMLTotalBytes: Int64 = 82_433_451

  public static let voiceSHA256: [String: String] = [
    "af_maple": "bd5b230b916ea98c67a3a7a833a3ce43e535ce56a81503f4166ee9390b9ddeeb",
    "af_sol": "87c1d6d6a3f13f89ed54a6a67cc1ff75b926aebc3a2aac3086e6dd109a8147e6",
    "bf_vale": "2536f7922d31d96e994135ac2bb73f5a3c01326476200513c57d988822c6ca4d",
    "zf_001": "0a89ec12bb93fb9c74077924daf02568baad64e1f869389f5aaee01a386035f8",
    "zf_002": "452f96e1e3c20b14b228b5336a8d7e833b105f837d98ef53b4ddfce18eed39bf",
    "zf_003": "a70654663d013a700f8afe42d57d1ce03ff49af8bdedbbb56c7e3da6e820b788",
    "zf_004": "81fe28be1c496ccffa73078d5c2e6d9cc5e5f91e354d6ae0f494a9c28a42064d",
    "zf_005": "a91d2c2adecbb7c191dac4fa35e213e8d370e0c733a9bf36797f513924dcb84c",
    "zf_006": "52dee405a0e609d6d2869eef05984745db435a73aea49db7418494d5cb53bf9d",
    "zf_007": "23b6c4312208de7f195e4e78eef0ec9e498cd52907b1678ecb7a0a1996a51573",
    "zf_008": "23e20843a71fb8c5f6b984c8d4e74dd590251aeb8f620cb07a57e1485d726b0c",
    "zf_017": "9c6513e77a8efb7172a4e4ebeb48b3b010152d8cd6a0f2fa1adb353248fd91ed",
    "zf_018": "a9ee6566c7500ce90cbd177f1d6f6cae533356e5f0e37edf3adbd0a8f2d44020",
    "zf_019": "ab5906846335ac1227c47fd04be8b7b10a47c3ee77729296cc4c0f3f8fe79073",
    "zf_021": "c16f939c566f786150be3e3cb6a61f7fd8d4214a26a46d3e80e1d61de06d54ec",
    "zf_022": "c1cde40b2fd522355d2ae152d06d1033b04ad3528b7273cf25dd68f28a5563db",
    "zf_023": "d02846dc3b8a89b4f81634b407ce8dd30d80db40fc952d54f05853a8e26a2190",
    "zf_024": "2d0f2df7b25482f6870cfbe8e83c7d1e74ed8ef8ae72df749207ea9cec7c9102",
    "zf_026": "2a2434fed129796276c61947fc65bf7dadd569468ea4edaca81f3d59802bdc32",
    "zf_027": "9301e7a0b80eedff7f314076e07f9eb74b687afb7fcb2c64ca94168469858aae",
    "zf_028": "8d15e55ad315708010c1528c633828e3179d5cbf0bfcd2db0fec27f63001eaec",
    "zf_032": "2ab0b9b1fe2f1e4cfa08b0126581df3316c12aadeadc51136c826255debd2058",
    "zf_036": "b72873066ef9d57d4ea0605d32a82b2655010af51edbaecd6f926250d84efa4e",
    "zf_038": "569bb54ebf05c00c89eaf56218992474a8a0494d8f94a14e933ae6a5ea9f7e31",
    "zf_039": "92ad68f36d16860dcf125fdf87a4572c7ab6d7efbe6a7197d6772242a2cbbb56",
    "zf_040": "bae25bd2c4dd717ce65effa2350b28a55a73f53a0bcc2cca5876a15e984eaa2d",
    "zf_042": "713160091b44d962ab73e3bf66f0c2f0b9677aaf0c2f0e62faa94ed451540d1e",
    "zf_043": "7d257954b651436e354712738b22e8365ed908923a5d0f154690188b2c73ea78",
    "zf_044": "e166c8b2a680d3f51f1765cedc4ed7a29308ea40081b03347d5cd95f52119cc0",
    "zf_046": "73e8881e76670cfe803c8ab0ccc6b5daae22efdc3a67f8e0e80658a4be21d3af",
    "zf_047": "620f92a680c5a28bd8eb601738721047b73008bdf5b880f34075181afbfdcb62",
    "zf_048": "24e0aa66d1cb264e86adac5ea143f7fb0a9672a8b237ba1ad017aacc1fb0290a",
    "zf_049": "4808ba6dfc1c13af9921bb5072faf875b69bc54777281eb549592b1aa7e8a4bc",
    "zf_051": "64df55d707d3c28dec15c5c9051653b6a6cbbbf85c52e56183d3922e53415e76",
    "zf_059": "f12fd6e34f602445173f930c4f41b4d064e1a981b39b664591ad2476fb7425cc",
    "zf_060": "429ad8ffb6fc8b68d3b77f2ccafba5be50e4ec31d25f890d739a16449ca01748",
    "zf_067": "5669caef309a3746a47588d893d58fa61c721a94ca07e431c732ea9a2b4abc6a",
    "zf_070": "f225305611865b09dc8cb36439143c02a404299b00508e00676655bb117342e2",
    "zf_071": "454cd5aaa9458f3b028e973d19902a002eb59fc743eb94fb3c7c9d5d7a190a07",
    "zf_072": "2274b572b44723e80eee422a914c96b37ee42bf9b5ca60e7f656bede7860a1d3",
    "zf_073": "b8ecf6945ae7bb2a0353422b7af32d3b928c5fdccf3ea553bc61227a57bf4a2c",
    "zf_074": "8e6726977c7494dfd567c580963630834c0971f66111e06c9467e6f7d912ea1e",
    "zf_075": "84e70ca9aac5178ceaeb1eae95dd77278d71e60cfacaf9af99852922b4355560",
    "zf_076": "58351a1be5aa04f874bea0e5228fc0e0047dc2ee801e915d4f59513ca60a3194",
    "zf_077": "e2fd07f3b62e204cd6632696e2a975678e7e6aa5a9b2cb4927f94d875c113625",
    "zf_078": "82d591700a9ecb3cb14d3d05ec5aab18bd7a482d677bf6522cf96ed4c064b23b",
    "zf_079": "2df9a9fbbd39a54077a2c5073c04c7e685ce0342b34f22fc85c25a1f7a3954c7",
    "zf_083": "5557cbc381e0f2cd2a29759fdda25eca664492f1cfa3fcc241e7adeaf4164661",
    "zf_084": "2b2d4fdefa9a6c3d9f472d91600308be8b827a929955ec66afe81aca50c99968",
    "zf_085": "2451d63f576c9ffbe91acd11f2720b6e76dc75b293d7350a9620a28c23da9ef8",
    "zf_086": "c228ba018bf56d5de1339bde10dcbea7700797b85351e4d57ee5307ac7d3ee99",
    "zf_087": "e0347f1430b80781d910bf1499cf64d231c34b70d6e46f30f3598254d5114d44",
    "zf_088": "ee1e80cdeaffb55e1f6c41005c4966b8979b16bb808fa451739e06953d343c13",
    "zf_090": "fe90b3e651c3741edf6bc08a543c531c798ec53fab1fd944ab537e9257270c68",
    "zf_092": "ffd200defd2867f79886eb0e45540d53ed0dc00ceb222c5fa692f004958d3e11",
    "zf_093": "d736ac1738c5ba567f8e5e9bfac8d9a774e9e3a3d001b5976a5d005c9179f811",
    "zf_094": "b37b96e3c51d12f152c9476cae42396ac38cdab76f09cc935f2fbcd8fa012f42",
    "zf_099": "9582b2ffb5027c695f6775161a8856108fa68530c6c1e29d2354d455d9eaa937",
    "zm_009": "7b74d6ed22f201e2fa28758e78ce6197082779f2b80e69ea1bf877908609514a",
    "zm_010": "73b088f7e0dc47adca4d6a642ee68843df90ff56ec2800c29d96609989d6de0a",
    "zm_011": "ec4d7d934b9aa47e0e98e6ec802bb7b0a221be6f1b67d923d33b7082d9bbfe9f",
    "zm_012": "50d1986f71ea1a2b3ab1bfc0c95bedc59e8de45e650bc5bde87fd99ceb83cdfb",
    "zm_013": "2caa23e98910fb232a2bf6aab563666588a82bc37c99b67963ab304c5be66dff",
    "zm_014": "565aa48a99d8a196ebdd1c72f4a0e5760fed65aa95992c887385d3aad9e1d2f8",
    "zm_015": "e695c8d72b3eb4a864f4735db7f4f93de100ff62704e619edfddbebfafb07312",
    "zm_016": "4dc408a11f1e8925ff8bca40c885e7596d08be63c2c61571234b96170f8e6d1b",
    "zm_020": "2a25ca83ddfd003c0b82d97899ff38734db8faf48e5e4076d68c69aea17705c8",
    "zm_025": "cbb4cd1df85b5dde4cf742c61d9b93e179574935c1162d06604bc4be6a8e990d",
    "zm_029": "ff78cb9f64d43fe6179c9479257775bea94dc31eade9362b0c630749025d8ecd",
    "zm_030": "32f8fe4d5f626dfb67adb73499690fd4f5952763746efbcadcf2daad4a3560a6",
    "zm_031": "a5974232ed634be2ae40526101ee7c653120fdb354b1584f2bb38ed4fae4a39e",
    "zm_033": "758e64c15efad492beebf575eb96951e0500da980bf5e8a3850d078d0430dda1",
    "zm_034": "b371bef26b75c826de15c836103da3e037a44f605ffe744d68ad485d17e370ab",
    "zm_035": "8b1c603f6e1eae300ac1a6f1199a5bb1ce9814d3e1e61f7536d21b564d680476",
    "zm_037": "535ec47cb6ed66c203f61ace51eddbc7a13ecaca2458c1d8d5a928fb3db4b315",
    "zm_041": "8b7bd5649a00c62e87a6099eb31d683664bfb0fd55bcd5211da62e95b3b78ffc",
    "zm_045": "68d5e7f3415811a076326178c2d9f5d3aa168cf27deb6ae3f0395ab97ad45225",
    "zm_050": "7869f25a5e71ea9b67a1893777e375ac411bdbfb75feff5efe25fad2fc766c8d",
    "zm_052": "e775a71cd74c5462d5a6c3f0ff7681f04419053043ad2dcbabaa13d0c6de0b08",
    "zm_053": "a549dcf0456b2ba1515455e0a30d111b00d24e748880e03da1965cd4ff10baf7",
    "zm_054": "4f7aeb1627fa1d406bcc1a83e4eeb8b014509dca492dec0ae7dd4d0d1cdbe8b3",
    "zm_055": "3cf77a37899053b5a7c224f51a22371dc37d30667d87e1b481e760ac0f8f0da8",
    "zm_056": "d5f48143152f376a940182741589fb1f588387e09f1a9263760981f8702af816",
    "zm_057": "29cb23f82add956f25c7b663db2027d5a50abb7035c7cb15ee608e193a412f51",
    "zm_058": "0cafc2ef83710c4ce55b384107426cfdcb23aabf5699e106ff392f9571b4d4f3",
    "zm_061": "d57141bd480e7a4f1a3b5d3365ce53ac04cfe6dd9d0f2d3a052213f80657046d",
    "zm_062": "171d8811bfeb198714b0d3733ed740eb56be0aa3e6d2bd7b127904116a199f93",
    "zm_063": "6fbe326e5852cd9dbac7eb7e9c9989a604e51074d251a8ff8365e050c83b2a6e",
    "zm_064": "6e712d18758f2d8654c97fb274c23b5148dbafc1027ee6539446d4c8aff308cd",
    "zm_065": "77918a32b75bf7902a6cee310cd22fb16de7ecbb9aa438a05039ebec73f9e0e8",
    "zm_066": "fcdd1d4c8b2808c4456418c76ed2321910b3f1b5c2646365af4ee0e8c6c53c4d",
    "zm_068": "ae265665e29656ea0d151f3315c649d892ecf053391c3c3bec5f10bf18531a58",
    "zm_069": "54ac2dc25ee5d1dfa72f777ff538faf69033705019a9e15f3138deb79a965774",
    "zm_080": "cbbcae6bfd6c2f3875b2163fffc8851aeae1b8bad2f1006a94ea4e6f9b44ae9e",
    "zm_081": "ffc1341f044c95ad8ef598079df9e3a85d81d093268ae8422848a9b81d386fd2",
    "zm_082": "7351d7652d97ec5fcb7632b317d7c4e062fff3cf4ed0246167d3d15e97046c01",
    "zm_089": "f4315ceab376b4082cc9cdd8028d37f9aa7d43ad67ddb85902a247df0913ca89",
    "zm_091": "6ab4a21b702ec57161f48e350de3fa0b0bd1d13a890657398cfa21452d85a9b3",
    "zm_095": "4d4dac7245ea4c4c4740137fca229932055e376aed2b1ad7cd0e3e3859a13b75",
    "zm_096": "e6b76d86ca459d8ce87d2a41c812319b11e9563ecf1ba80a4e86a368d6c02fbc",
    "zm_097": "e60ec05738261c2eb13c43f7429ece6b32e0992223b0a6336a9fcdec90fb8da4",
    "zm_098": "7dd142334e863af31c7e0d0fbe491b8d54083ff5322441d550fcfc5e4111480d",
    "zm_100": "112de52f1aab3b370fd01f4e2e1d8bb37fee2725e77e14b81c802d50687e0e6e",
  ]

  public static func voiceManifestFile(voiceId: String) -> ModelManifestFile? {
    let clean = voiceId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let sha = voiceSHA256[clean] else { return nil }
    return ModelManifestFile(
      repo: onnxRepo,
      revision: onnxRevision,
      path: "voices/\(clean).bin",
      size: voiceFileSize,
      sha256: sha
    )
  }

  public static func defaultDownloadPlan(voices: [String]? = nil) throws -> [ModelManifestFile] {
    let requested = (voices?.isEmpty == false) ? voices! : defaultVoices
    var seenVoices = Set<String>()
    var voiceFiles: [ModelManifestFile] = []
    for raw in requested {
      let v = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !v.isEmpty else { continue }
      if seenVoices.insert(v).inserted {
        guard let vf = voiceManifestFile(voiceId: v) else {
          throw CapacitorPluginError("Unknown Kokoro voice id: \(v)", code: "invalid-argument")
        }
        voiceFiles.append(vf)
      }
    }
    return coreMLStageFiles + voiceFiles
  }
}

// MARK: - Voice `.bin` `(510, 1, 256)` Slicer (`TTS_V2_SPEC.md` §1 E4 & §5.3)

public struct KokoroVoiceStyle: Equatable, Sendable {
  /// Clamped length bucket `clamp(tokenCount - 1, 0, 509)`.
  public let row: Int
  /// Columns `[0..<128)`: decoder timbre (`style_timbre` -> `KokoroNoise_v2` & `KokoroVocoder_v2`).
  public let timbre: [Float]
  /// Columns `[128..<256)`: prosody style (`style_s` -> `KokoroPostAlbert` & `KokoroProsody_v2`).
  public let style: [Float]

  public init(row: Int, timbre: [Float], style: [Float]) {
    self.row = row
    self.timbre = timbre
    self.style = style
  }
}

public enum KokoroVoicePack {
  public static let rowCount = 510
  public static let rowWidth = 256
  public static let halfWidth = 128
  public static let rowByteSize = rowWidth * MemoryLayout<UInt32>.size  // 1,024 B
  public static let expectedFileByteSize = rowCount * rowByteSize  // 522,240 B

  /// Python / FluidAudio reference bucket: `clamp(len(ids) - 1, 0, 509)`.
  public static func rowIndex(forTokenCount tokenCount: Int) -> Int {
    min(max(tokenCount - 1, 0), rowCount - 1)
  }

  /// Slices a single `(timbre[128], style[128])` row from a `522,240`-byte little-endian float32 `.bin`.
  public static func sliceRow(from fileURL: URL, tokenCount: Int) throws -> KokoroVoiceStyle {
    let handle = try FileHandle(forReadingFrom: fileURL)
    defer { try? handle.close() }
    let fileSize = try handle.seekToEnd()
    guard fileSize == UInt64(expectedFileByteSize) else {
      throw CapacitorPluginError(
        "Corrupt Kokoro voice pack \(fileURL.lastPathComponent): expected \(expectedFileByteSize) bytes, got \(fileSize)",
        code: "model-integrity")
    }
    let row = rowIndex(forTokenCount: tokenCount)
    let offset = UInt64(row * rowByteSize)
    try handle.seek(toOffset: offset)
    guard let raw = try handle.read(upToCount: rowByteSize), raw.count == rowByteSize else {
      throw CapacitorPluginError(
        "Short read in voice pack \(fileURL.lastPathComponent) at row \(row)",
        code: "model-integrity")
    }
    return try decodeRowBytes(raw, row: row)
  }

  public static func decodeRowBytes(_ raw: Data, row: Int) throws -> KokoroVoiceStyle {
    guard raw.count == rowByteSize else {
      throw CapacitorPluginError(
        "Expected \(rowByteSize) row bytes, got \(raw.count)", code: "model-integrity")
    }
    var floats = [Float](repeating: 0, count: rowWidth)
    raw.withUnsafeBytes { buf in
      for i in 0..<rowWidth {
        var bits: UInt32 = 0
        _ = withUnsafeMutableBytes(of: &bits) { dst in
          buf.copyBytes(to: dst, from: (i * 4)..<((i + 1) * 4))
        }
        floats[i] = Float(bitPattern: UInt32(littleEndian: bits))
      }
    }
    guard floats.allSatisfy(\.isFinite) else {
      throw CapacitorPluginError(
        "Non-finite float in voice pack row \(row)", code: "model-integrity")
    }
    return KokoroVoiceStyle(
      row: row,
      timbre: Array(floats[0..<halfWidth]),
      style: Array(floats[halfWidth..<rowWidth])
    )
  }
}

// MARK: - `KokoroHealth` Crash Sentinel & Self-Test Cache (`TTS_V2_SPEC.md` §5 & §5.3)

public final class KokoroHealth: @unchecked Sendable {
  public static let inflightFileName = "inflight.json"
  public static let healthFileName = "health.json"

  public let modelDir: URL
  public let currentOsBuild: String
  public let crashThreshold: Int

  private let lock = NSLock()
  private var crashesByBuild: [String: Int] = [:]
  private var selfTestPassedBuild: String?
  private var selfTestVariant: String?

  public init(
    modelDir: URL,
    osBuild: String = ProcessInfo.processInfo.operatingSystemVersionString,
    crashThreshold: Int = 2
  ) {
    self.modelDir = modelDir
    self.currentOsBuild = osBuild
    self.crashThreshold = max(1, crashThreshold)
    loadAndReconcileAtLaunch()
  }

  /// Number of un-disarmed process terminations recorded on `currentOsBuild`.
  public var crashCount: Int {
    lock.lock()
    defer { lock.unlock() }
    return crashesByBuild[currentOsBuild] ?? 0
  }

  /// `true` once `crashCount >= crashThreshold` on `currentOsBuild` until OS changes or user retries.
  public var isUnstable: Bool {
    crashCount >= crashThreshold
  }

  /// `true` when load-time self-test already passed for `(variant, currentOsBuild)`.
  public func hasPassedSelfTest(variant: String = KokoroManifestCatalog.coreMLVariant) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return selfTestPassedBuild == currentOsBuild && selfTestVariant == variant
  }

  public func recordSelfTestPassed(variant: String = KokoroManifestCatalog.coreMLVariant) {
    lock.lock()
    selfTestPassedBuild = currentOsBuild
    selfTestVariant = variant
    persistLocked()
    lock.unlock()
  }

  public func invalidateSelfTest() {
    lock.lock()
    selfTestPassedBuild = nil
    selfTestVariant = nil
    persistLocked()
    lock.unlock()
  }

  /// Resets crash counter for `currentOsBuild` when the user explicitly taps Retry / Try again.
  public func resetForRetry() {
    lock.lock()
    crashesByBuild.removeValue(forKey: currentOsBuild)
    let inflightURL = modelDir.appendingPathComponent(Self.inflightFileName)
    try? FileManager.default.removeItem(at: inflightURL)
    persistLocked()
    lock.unlock()
  }

  /// Clears in-memory health state when the model directory is removed (never recreates `modelDir`).
  public func resetOnModelRemoved() {
    lock.lock()
    crashesByBuild.removeAll()
    selfTestPassedBuild = nil
    selfTestVariant = nil
    lock.unlock()
  }

  /// Synchronously writes + `fsync`s `inflight.json` before Core ML load or synthesis.
  public func arm(phase: String = "synth") {
    lock.lock()
    defer { lock.unlock() }
    ensureModelDirExcludedFromBackup()
    let inflightURL = modelDir.appendingPathComponent(Self.inflightFileName)
    let doc: [String: Any] = [
      "osBuild": currentOsBuild,
      "phase": phase,
      "wallMs": Int64((Date().timeIntervalSince1970 * 1000.0).rounded()),
    ]
    if let data = try? JSONSerialization.data(withJSONObject: doc, options: [.sortedKeys]) {
      _ = try? MiniBookModelManager.writeAtomicRaw(to: inflightURL, data: data)
    }
  }

  /// Deletes `inflight.json` after Core ML load / self-test / synthesis returns cleanly.
  public func disarm() {
    lock.lock()
    defer { lock.unlock() }
    let inflightURL = modelDir.appendingPathComponent(Self.inflightFileName)
    try? FileManager.default.removeItem(at: inflightURL)
  }

  private func loadAndReconcileAtLaunch() {
    lock.lock()
    defer { lock.unlock() }
    let fm = FileManager.default
    let healthURL = modelDir.appendingPathComponent(Self.healthFileName)
    if let data = try? Data(contentsOf: healthURL),
      let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    {
      if let rawCrashes = obj["crashes"] as? [String: Any] {
        for (k, v) in rawCrashes {
          if let n = MiniBookJSON.int(v), n > 0 { crashesByBuild[k] = n }
        }
      }
      selfTestPassedBuild = MiniBookJSON.string(obj["selfTestPassedOsBuild"])
      selfTestVariant = MiniBookJSON.string(obj["selfTestVariant"])
    }

    let inflightURL = modelDir.appendingPathComponent(Self.inflightFileName)
    if fm.fileExists(atPath: inflightURL.path) {
      var crashedBuild = currentOsBuild
      if let data = try? Data(contentsOf: inflightURL),
        let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
        let recorded = MiniBookJSON.string(obj["osBuild"]), !recorded.isEmpty
      {
        crashedBuild = recorded
      }
      try? fm.removeItem(at: inflightURL)
      crashesByBuild[crashedBuild, default: 0] += 1
      persistLocked()
    }
  }

  private func ensureModelDirExcludedFromBackup() {
    try? FileManager.default.createDirectory(at: modelDir, withIntermediateDirectories: true)
    MiniBookModelManager.excludeFromBackup(modelDir.deletingLastPathComponent())
    MiniBookModelManager.excludeFromBackup(modelDir)
  }

  private func persistLocked() {
    guard
      FileManager.default.fileExists(atPath: modelDir.path) || !crashesByBuild.isEmpty
        || selfTestPassedBuild != nil
    else { return }
    ensureModelDirExcludedFromBackup()
    var doc: [String: Any] = ["crashes": crashesByBuild]
    if let b = selfTestPassedBuild { doc["selfTestPassedOsBuild"] = b }
    if let v = selfTestVariant { doc["selfTestVariant"] = v }
    if let data = try? JSONSerialization.data(withJSONObject: doc, options: [.sortedKeys]) {
      let healthURL = modelDir.appendingPathComponent(Self.healthFileName)
      _ = try? MiniBookModelManager.writeAtomicRaw(to: healthURL, data: data)
    }
  }
}

// MARK: - Model Status Snapshot (`SpeechModelStatus` in `TTS_V2_SPEC.md` §2)

public struct SpeechModelStatusSnapshot: Equatable, Sendable {
  public var id: String
  public var state: String
  public var variant: String
  public var bytesDone: Int64
  public var bytesTotal: Int64
  public var installedBytes: Int64
  public var installedVoices: [String]
  public var source: String?
  public var backend: String?
  public var rtf: Double?
  public var errorCode: String?
  public var errorMessage: String?

  public init(
    id: String = KokoroManifestCatalog.supportedModelId,
    state: String,
    variant: String = KokoroManifestCatalog.coreMLVariant,
    bytesDone: Int64,
    bytesTotal: Int64,
    installedBytes: Int64,
    installedVoices: [String],
    source: String? = nil,
    backend: String? = nil,
    rtf: Double? = nil,
    errorCode: String? = nil,
    errorMessage: String? = nil
  ) {
    self.id = id
    self.state = state
    self.variant = variant
    self.bytesDone = bytesDone
    self.bytesTotal = bytesTotal
    self.installedBytes = installedBytes
    self.installedVoices = installedVoices
    self.source = source
    self.backend = backend
    self.rtf = rtf
    self.errorCode = errorCode
    self.errorMessage = errorMessage
  }

  public var jsonObject: [String: Any] {
    var out: [String: Any] = [
      "id": id,
      "state": state,
      "variant": variant,
      "bytesDone": bytesDone,
      "bytesTotal": bytesTotal,
      "installedBytes": installedBytes,
      "installedVoices": installedVoices,
    ]
    if let source, !source.isEmpty { out["source"] = source }
    if let backend, !backend.isEmpty { out["backend"] = backend }
    if let rtf, rtf.isFinite, rtf > 0 { out["rtf"] = rtf }
    if let errorCode, !errorCode.isEmpty {
      out["error"] = [
        "code": errorCode,
        "message": errorMessage ?? errorCode,
      ]
    }
    return out
  }
}

// MARK: - Mirror Resolution & Redirect Host-Suffix Allow-List (`TTS_V2_SPEC.md` §3.2)

public enum ModelSourceResolver {
  public static let huggingFaceBase = "https://huggingface.co"
  public static let hfMirrorBase = "https://hf-mirror.com"

  public static let chinaTimeZones: Set<String> = [
    "Asia/Shanghai", "Asia/Chongqing", "Asia/Harbin", "Asia/Urumqi",
  ]

  public static func resolveSources(
    mode: String?,
    customMirrorBaseUrl: String?,
    timeZoneIdentifier: String = TimeZone.current.identifier,
    preferredLanguage: String = Locale.preferredLanguages.first ?? "en"
  ) -> [String] {
    let normalizedMode = (mode ?? "auto").trimmingCharacters(in: .whitespacesAndNewlines)
      .lowercased()
    switch normalizedMode {
    case "huggingface":
      return [huggingFaceBase]
    case "hf-mirror":
      return [hfMirrorBase]
    case "custom":
      var list: [String] = []
      if let raw = customMirrorBaseUrl?.trimmingCharacters(in: .whitespacesAndNewlines),
        let clean = normalizeBaseURL(raw)
      {
        list.append(clean)
      }
      list.append(hfMirrorBase)
      list.append(huggingFaceBase)
      return dedupePreservingOrder(list)
    default:  // "auto"
      let langLower = preferredLanguage.lowercased()
      let isCN =
        chinaTimeZones.contains(timeZoneIdentifier)
        || langLower.hasPrefix("zh-cn")
        || langLower.hasPrefix("zh-hans")
      return isCN ? [hfMirrorBase, huggingFaceBase] : [huggingFaceBase, hfMirrorBase]
    }
  }

  public static func normalizeBaseURL(_ raw: String, allowLoopbackHTTP: Bool = false) -> String? {
    var trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    while trimmed.hasSuffix("/") { trimmed.removeLast() }
    guard let url = URL(string: trimmed),
      let scheme = url.scheme?.lowercased(),
      let host = url.host?.lowercased(), !host.isEmpty
    else { return nil }
    if scheme == "https" { return trimmed }
    if allowLoopbackHTTP && scheme == "http" && (host == "127.0.0.1" || host == "localhost") {
      return trimmed
    }
    return nil
  }

  /// Strict host-suffix check (`huggingface.co`, `hf-mirror.com`, `*.hf.co`, `*.huggingface.co`,
  /// `*.hf-mirror.com`, plus caller-configured custom mirror host).
  public static func isAllowedHost(_ rawHost: String?, extraAllowedHosts: Set<String> = []) -> Bool
  {
    guard var host = rawHost?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
      !host.isEmpty
    else { return false }
    while host.hasSuffix(".") { host.removeLast() }
    if host == "huggingface.co" || host == "hf-mirror.com" { return true }
    if (host.count > 6 && host.hasSuffix(".hf.co"))
      || (host.count > 15 && host.hasSuffix(".huggingface.co"))
      || (host.count > 14 && host.hasSuffix(".hf-mirror.com"))
    {
      return true
    }
    for allowed in extraAllowedHosts {
      let clean = allowed.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      guard !clean.isEmpty else { continue }
      if clean.hasPrefix("*.") {
        let suffix = String(clean.dropFirst(1))  // keeps leading "."
        if host.count > suffix.count && host.hasSuffix(suffix) { return true }
      } else if clean.hasPrefix(".") {
        if host.count > clean.count && host.hasSuffix(clean) { return true }
      } else if host == clean {
        return true
      }
    }
    return false
  }

  static func dedupePreservingOrder(_ items: [String]) -> [String] {
    var seen = Set<String>()
    var out: [String] = []
    for item in items where seen.insert(item).inserted {
      out.append(item)
    }
    return out
  }
}

// MARK: - `MiniBookModelManager` (`TTS_V2_SPEC.md` §3.3)

public final class MiniBookModelManager: NSObject, URLSessionDataDelegate, URLSessionTaskDelegate,
  @unchecked Sendable
{
  public static let freeSpaceHeadroomBytes: Int64 = 64 * 1024 * 1024
  public static let fsyncIntervalBytes: Int64 = 8 * 1024 * 1024
  public static let sha256ChunkSize = 256 * 1024
  public static let maxRedirectHops = 5
  public static let installedFileName = "installed.json"

  public typealias StatusEventSink = @Sendable (_ status: SpeechModelStatusSnapshot) -> Void
  public typealias SelfTestValidator = @Sendable (_ modelDir: URL) throws -> String
  public typealias UnloadHook = @Sendable () -> Void
  public typealias BackgroundTaskHook =
    @Sendable (_ expirationHandler: @escaping @Sendable () -> Void) -> (@Sendable () -> Void)

  private enum TransferOutcome {
    case completed(finalSize: Int64)
    case paused
    case rangeNotSatisfiable
    case retryableFailure(String)
  }

  private final class ActiveTaskContext: @unchecked Sendable {
    let lock = NSLock()
    let partURL: URL
    let expectedTotalSize: Int64
    let initialOffset: Int64
    let extraAllowedHosts: Set<String>
    let allowLoopbackHTTP: Bool
    let onChunkProgress: @Sendable (Int64) -> Void
    let completion: @Sendable (TransferOutcome) -> Void

    var redirectHops = 0
    var fileHandle: FileHandle?
    var currentFileSize: Int64 = 0
    var unflushedBytes: Int64 = 0
    var terminalOutcome: TransferOutcome?
    var finished = false

    init(
      partURL: URL,
      expectedTotalSize: Int64,
      initialOffset: Int64,
      extraAllowedHosts: Set<String>,
      allowLoopbackHTTP: Bool,
      onChunkProgress: @escaping @Sendable (Int64) -> Void,
      completion: @escaping @Sendable (TransferOutcome) -> Void
    ) {
      self.partURL = partURL
      self.expectedTotalSize = expectedTotalSize
      self.initialOffset = initialOffset
      self.currentFileSize = initialOffset
      self.extraAllowedHosts = extraAllowedHosts
      self.allowLoopbackHTTP = allowLoopbackHTTP
      self.onChunkProgress = onChunkProgress
      self.completion = completion
    }

    func finishOnce(_ outcome: TransferOutcome) {
      lock.lock()
      if finished {
        lock.unlock()
        return
      }
      finished = true
      let handle = fileHandle
      fileHandle = nil
      lock.unlock()
      if let handle {
        try? handle.synchronize()
        try? handle.close()
      }
      completion(outcome)
    }
  }

  public let filesystem: MiniBookFilesystem
  public let modelsRoot: URL
  public let health: KokoroHealth

  private let stateLock = NSLock()
  private let workerQueue = DispatchQueue(
    label: "dev.minibook.models.downloader", qos: .utility)
  private var session: URLSession!
  private var activeTasks: [Int: ActiveTaskContext] = [:]
  private weak var currentDataTask: URLSessionDataTask?

  private var isDownloading = false
  private var pauseRequested = false
  private var cancelForRemoveRequested = false
  private var downloadGeneration: UInt64 = 0
  private var activeSources: [String] = []
  private var backoffSleepSemaphore: DispatchSemaphore?

  private var currentStatus: SpeechModelStatusSnapshot
  private var lastProgressEmitUptime: TimeInterval = 0
  private var lastGoodSource: String?
  private var cachedVoiceId: String?
  private var cachedVoiceData: Data?

  private let onStatusEvent: StatusEventSink?
  public var selfTestValidator: SelfTestValidator?
  public var onUnloadModel: UnloadHook?
  public var beginBackgroundTask: BackgroundTaskHook?
  public var availableDiskBytesProvider: (@Sendable (URL) -> Int64?)?
  public var retryBackoffSeconds: [Double] = [0.0, 1.0, 2.0, 4.0, 8.0]
  public let allowLoopbackHTTP: Bool

  public init(
    filesystem: MiniBookFilesystem,
    osBuild: String = ProcessInfo.processInfo.operatingSystemVersionString,
    crashThreshold: Int = 2,
    sessionConfiguration: URLSessionConfiguration? = nil,
    requestTimeoutSec: TimeInterval = 20.0,
    allowLoopbackHTTP: Bool = false,
    onStatusEvent: StatusEventSink? = nil
  ) {
    self.filesystem = filesystem
    let mRoot = filesystem.dataRoot.appendingPathComponent("models", isDirectory: true)
    try? FileManager.default.createDirectory(at: mRoot, withIntermediateDirectories: true)
    Self.excludeFromBackup(mRoot)
    self.modelsRoot = URL(
      fileURLWithPath: MiniBookFilesystem.canonicalizePath(mRoot), isDirectory: true)
    Self.excludeFromBackup(self.modelsRoot)

    let kokoroDir = self.modelsRoot.appendingPathComponent(
      KokoroManifestCatalog.supportedModelId, isDirectory: true)
    self.health = KokoroHealth(
      modelDir: kokoroDir, osBuild: osBuild, crashThreshold: crashThreshold)
    self.allowLoopbackHTTP = allowLoopbackHTTP
    self.onStatusEvent = onStatusEvent

    self.currentStatus = SpeechModelStatusSnapshot(
      id: KokoroManifestCatalog.supportedModelId,
      state: "absent",
      variant: KokoroManifestCatalog.coreMLVariant,
      bytesDone: 0,
      bytesTotal: KokoroManifestCatalog.coreMLTotalBytes
        + Int64(KokoroManifestCatalog.defaultVoices.count) * KokoroManifestCatalog.voiceFileSize,
      installedBytes: 0,
      installedVoices: []
    )

    super.init()

    let config = sessionConfiguration ?? URLSessionConfiguration.ephemeral
    config.httpCookieStorage = nil
    config.httpShouldSetCookies = false
    config.urlCredentialStorage = nil
    config.urlCache = nil
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    config.timeoutIntervalForRequest = max(1.0, requestTimeoutSec)
    config.timeoutIntervalForResource = max(60.0, requestTimeoutSec * 180.0)
    self.session = URLSession(configuration: config, delegate: self, delegateQueue: nil)

    let reconciled = computeDiskReconciledStatus(modelId: KokoroManifestCatalog.supportedModelId)
    stateLock.lock()
    self.currentStatus = reconciled
    stateLock.unlock()
  }

  public func invalidate() {
    stateLock.lock()
    pauseRequested = true
    isDownloading = false
    activeSources = []
    downloadGeneration &+= 1
    let task = currentDataTask
    currentDataTask = nil
    let sleepSema = backoffSleepSemaphore
    backoffSleepSemaphore = nil
    stateLock.unlock()
    task?.cancel()
    sleepSema?.signal()
    session.invalidateAndCancel()
  }

  // MARK: - Public Model Management API (`status`, `download`, `pause`, `remove`)

  public func modelDirectory(for modelId: String = KokoroManifestCatalog.supportedModelId) throws
    -> URL
  {
    let clean = modelId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard clean == KokoroManifestCatalog.supportedModelId else {
      throw CapacitorPluginError(
        "Unsupported speech model id: \(modelId)", code: "invalid-argument")
    }
    return modelsRoot.appendingPathComponent(clean, isDirectory: true)
  }

  public func status(id: String = KokoroManifestCatalog.supportedModelId) throws
    -> SpeechModelStatusSnapshot
  {
    _ = try modelDirectory(for: id)
    stateLock.lock()
    if isDownloading {
      let snap = currentStatus
      stateLock.unlock()
      return snap
    }
    let prevSource = currentStatus.source
    let prevBackend = currentStatus.backend
    let prevRtf = currentStatus.rtf
    let prevErrCode = currentStatus.errorCode
    let prevErrMsg = currentStatus.errorMessage
    let prevState = currentStatus.state
    stateLock.unlock()

    var snap = computeDiskReconciledStatus(modelId: id)
    // Preserve transient runtime/network error until user retries, unless model is absent/unstable.
    if snap.state != "error", prevState == "error", let prevErrCode, prevErrCode != "model-unstable"
    {
      snap.state = "error"
      snap.errorCode = prevErrCode
      snap.errorMessage = prevErrMsg
    }
    if snap.source == nil { snap.source = prevSource }
    if snap.backend == nil { snap.backend = prevBackend }
    if snap.rtf == nil { snap.rtf = prevRtf }

    stateLock.lock()
    if !isDownloading { currentStatus = snap }
    stateLock.unlock()
    return snap
  }

  public func recordRuntimeMetrics(backend: String, rtf: Double?) {
    stateLock.lock()
    currentStatus.backend = backend
    if let rtf, rtf.isFinite, rtf > 0 {
      currentStatus.rtf = rtf
    }
    let snap = currentStatus
    stateLock.unlock()
    onStatusEvent?(snap)
  }

  /// Resolves a voice `.bin` row (`timbre[128]` + `style[128]`) with an in-memory voice-file cache.
  public func styleRow(voiceId: String, tokenCount: Int) throws -> KokoroVoiceStyle {
    let cleanVoice = voiceId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard ModelManifestFile.isSafeRelativeModelPath("voices/\(cleanVoice).bin"),
      !cleanVoice.contains("/")
    else {
      throw CapacitorPluginError("Invalid Kokoro voice id: \(voiceId)", code: "invalid-argument")
    }
    let dir = try modelDirectory()
    let voiceURL = dir.appendingPathComponent("voices/\(cleanVoice).bin")

    stateLock.lock()
    if cachedVoiceId == cleanVoice, let data = cachedVoiceData,
      data.count == KokoroVoicePack.expectedFileByteSize
    {
      stateLock.unlock()
      let row = KokoroVoicePack.rowIndex(forTokenCount: tokenCount)
      let start = row * KokoroVoicePack.rowByteSize
      return try KokoroVoicePack.decodeRowBytes(
        data.subdata(in: start..<(start + KokoroVoicePack.rowByteSize)), row: row)
    }
    stateLock.unlock()

    guard FileManager.default.fileExists(atPath: voiceURL.path) else {
      throw CapacitorPluginError(
        "Kokoro voice not installed: \(cleanVoice)", code: "not-found")
    }
    let fullData = try Data(contentsOf: voiceURL)
    guard fullData.count == KokoroVoicePack.expectedFileByteSize else {
      throw CapacitorPluginError(
        "Corrupt Kokoro voice pack \(cleanVoice).bin (\(fullData.count) B)",
        code: "model-integrity")
    }
    stateLock.lock()
    cachedVoiceId = cleanVoice
    cachedVoiceData = fullData
    stateLock.unlock()

    let row = KokoroVoicePack.rowIndex(forTokenCount: tokenCount)
    let start = row * KokoroVoicePack.rowByteSize
    return try KokoroVoicePack.decodeRowBytes(
      fullData.subdata(in: start..<(start + KokoroVoicePack.rowByteSize)), row: row)
  }

  /// Total bytes on disk across `<dataRoot>/models/**` (for `StorageUsage.modelsBytes`).
  public func modelsStorageBytes() -> Int64 {
    Self.directoryRegularBytes(at: modelsRoot)
  }

  /// Starts or resumes a download (`idempotent` if already downloading).
  @discardableResult
  public func download(
    id: String = KokoroManifestCatalog.supportedModelId,
    voices: [String]? = nil,
    explicitFiles: [ModelManifestFile]? = nil,
    explicitSources: [String]? = nil,
    extraAllowHosts: [String]? = nil
  ) throws -> SpeechModelStatusSnapshot {
    let modelDir = try modelDirectory(for: id)
    try FileManager.default.createDirectory(at: modelDir, withIntermediateDirectories: true)
    Self.excludeFromBackup(modelsRoot)
    Self.excludeFromBackup(modelDir)

    // User-initiated download / retry clears any prior OS crash lockout.
    health.resetForRetry()

    let planFiles: [ModelManifestFile]
    if let explicitFiles, !explicitFiles.isEmpty {
      for f in explicitFiles {
        _ = try resolveInModelJail(modelDir: modelDir, relativePath: f.path)
      }
      var byPath: [String: ModelManifestFile] = [:]
      var orderedPaths: [String] = []
      for f in explicitFiles {
        if byPath[f.path] == nil { orderedPaths.append(f.path) }
        byPath[f.path] = f
      }
      // Preserve any already-installed valid voice `.bin` packs on disk when fetching a single extra voice.
      let existingVoices = scanInstalledVoices(in: modelDir)
      for voiceId in existingVoices {
        if let vf = KokoroManifestCatalog.voiceManifestFile(voiceId: voiceId),
          byPath[vf.path] == nil
        {
          orderedPaths.append(vf.path)
          byPath[vf.path] = vf
        }
      }
      planFiles = orderedPaths.compactMap { byPath[$0] }
    } else {
      // Include already-installed voices so incremental `download(id, {voices:[v]})` preserves them.
      let existingVoices = scanInstalledVoices(in: modelDir)
      let requestedVoices: [String]
      if let voices, !voices.isEmpty {
        requestedVoices = ModelSourceResolver.dedupePreservingOrder(existingVoices + voices)
      } else if !existingVoices.isEmpty {
        requestedVoices = ModelSourceResolver.dedupePreservingOrder(
          KokoroManifestCatalog.defaultVoices + existingVoices)
      } else {
        requestedVoices = KokoroManifestCatalog.defaultVoices
      }
      planFiles = try KokoroManifestCatalog.defaultDownloadPlan(voices: requestedVoices)
    }

    let sources = resolveEffectiveSources(explicitSources: explicitSources)
    guard !sources.isEmpty else {
      throw CapacitorPluginError(
        "No valid model download sources configured", code: "invalid-argument")
    }
    var allowedHosts = Set<String>(extraAllowHosts ?? [])
    for base in sources {
      if let host = URL(string: base)?.host?.lowercased(), !host.isEmpty {
        allowedHosts.insert(host)
      }
    }
    if let customHost = readSettingsCustomMirrorHost() {
      allowedHosts.insert(customHost)
    }

    stateLock.lock()
    let sourcesChanged = sources != activeSources
    if isDownloading {
      if !sourcesChanged {
        // Already downloading from the exact same ordered sources: return current status idempotently.
        let snap = currentStatus
        stateLock.unlock()
        return snap
      }
      // Sources changed mid-download: cancel current HTTP transfer, wake any retry backoff sleep,
      // clear incompatible `lastGoodSource`, and launch a new generation from `sources[0]`.
      let oldTask = currentDataTask
      currentDataTask = nil
      let oldSleep = backoffSleepSemaphore
      backoffSleepSemaphore = nil
      downloadGeneration &+= 1
      let switchGen = downloadGeneration
      pauseRequested = false
      cancelForRemoveRequested = false
      stateLock.unlock()

      oldTask?.cancel()
      oldSleep?.signal()

      stateLock.lock()
      guard downloadGeneration == switchGen else {
        let snap = currentStatus
        stateLock.unlock()
        return snap
      }
    }

    if let good = lastGoodSource, sourcesChanged || !sources.contains(good) {
      lastGoodSource = nil
    }
    let preferredSource: String? =
      (lastGoodSource.flatMap { sources.contains($0) ? $0 : nil }) ?? sources.first
    let startingSourceHost = preferredSource.flatMap { URL(string: $0)?.host }

    let (initialDone, totalBytes) = Self.planProgressBytes(modelDir: modelDir, files: planFiles)
    let remainingBytes = max(0, totalBytes - initialDone)

    if remainingBytes > 0,
      let avail = queryAvailableBytes(at: modelDir),
      avail < remainingBytes + Self.freeSpaceHeadroomBytes
    {
      isDownloading = false
      activeSources = []
      let errSnap = SpeechModelStatusSnapshot(
        id: id,
        state: "error",
        variant: KokoroManifestCatalog.coreMLVariant,
        bytesDone: initialDone,
        bytesTotal: totalBytes,
        installedBytes: Self.directoryRegularBytes(at: modelDir),
        installedVoices: scanInstalledVoices(in: modelDir),
        source: startingSourceHost,
        errorCode: "storage-full",
        errorMessage: "Not enough storage space to download Kokoro voice model"
      )
      currentStatus = errSnap
      stateLock.unlock()
      onStatusEvent?(errSnap)
      return errSnap
    }

    isDownloading = true
    pauseRequested = false
    cancelForRemoveRequested = false
    activeSources = sources
    downloadGeneration &+= 1
    let generation = downloadGeneration

    let startingSnap = SpeechModelStatusSnapshot(
      id: id,
      state: "downloading",
      variant: KokoroManifestCatalog.coreMLVariant,
      bytesDone: initialDone,
      bytesTotal: totalBytes,
      installedBytes: Self.directoryRegularBytes(at: modelDir),
      installedVoices: scanInstalledVoices(in: modelDir),
      source: startingSourceHost,
      backend: currentStatus.backend,
      rtf: currentStatus.rtf
    )
    currentStatus = startingSnap
    lastProgressEmitUptime = 0
    stateLock.unlock()

    onStatusEvent?(startingSnap)

    workerQueue.async { [weak self] in
      self?.runDownloadPlan(
        modelId: id,
        modelDir: modelDir,
        files: planFiles,
        sources: sources,
        extraAllowedHosts: allowedHosts,
        generation: generation
      )
    }
    return startingSnap
  }

  /// Aborts any in-flight HTTP transfer, keeps `.part` files intact, transitions to `paused`.
  @discardableResult
  public func pause(id: String = KokoroManifestCatalog.supportedModelId) throws
    -> SpeechModelStatusSnapshot
  {
    let modelDir = try modelDirectory(for: id)
    stateLock.lock()
    let wasDownloading = isDownloading
    pauseRequested = true
    isDownloading = false
    activeSources = []
    downloadGeneration &+= 1
    let task = currentDataTask
    currentDataTask = nil
    let sleepSema = backoffSleepSemaphore
    backoffSleepSemaphore = nil
    stateLock.unlock()

    task?.cancel()
    sleepSema?.signal()

    let snap: SpeechModelStatusSnapshot
    if wasDownloading {
      stateLock.lock()
      var paused = currentStatus
      paused.state = "paused"
      paused.errorCode = nil
      paused.errorMessage = nil
      paused.installedBytes = Self.directoryRegularBytes(at: modelDir)
      paused.installedVoices = scanInstalledVoices(in: modelDir)
      currentStatus = paused
      snap = paused
      stateLock.unlock()
      onStatusEvent?(snap)
    } else {
      snap = computeDiskReconciledStatus(modelId: id)
      stateLock.lock()
      currentStatus = snap
      stateLock.unlock()
    }
    return snap
  }

  /// Unloads the Core ML runtime, cancels any active transfer, and deletes `models/<id>/` recursively.
  public func remove(id: String = KokoroManifestCatalog.supportedModelId) throws {
    let modelDir = try modelDirectory(for: id)
    stateLock.lock()
    pauseRequested = true
    cancelForRemoveRequested = true
    isDownloading = false
    activeSources = []
    lastGoodSource = nil
    downloadGeneration &+= 1
    cachedVoiceId = nil
    cachedVoiceData = nil
    let task = currentDataTask
    currentDataTask = nil
    let sleepSema = backoffSleepSemaphore
    backoffSleepSemaphore = nil
    stateLock.unlock()

    task?.cancel()
    sleepSema?.signal()
    onUnloadModel?()

    if FileManager.default.fileExists(atPath: modelDir.path) {
      try FileManager.default.removeItem(at: modelDir)
    }
    health.resetOnModelRemoved()

    let defaultTotal =
      KokoroManifestCatalog.coreMLTotalBytes
      + Int64(KokoroManifestCatalog.defaultVoices.count) * KokoroManifestCatalog.voiceFileSize
    let absentSnap = SpeechModelStatusSnapshot(
      id: id,
      state: "absent",
      variant: KokoroManifestCatalog.coreMLVariant,
      bytesDone: 0,
      bytesTotal: defaultTotal,
      installedBytes: 0,
      installedVoices: []
    )
    stateLock.lock()
    currentStatus = absentSnap
    stateLock.unlock()
    onStatusEvent?(absentSnap)
  }

  // MARK: - Background Worker (`TTS_V2_SPEC.md` §3.3 Algorithm)

  private func runDownloadPlan(
    modelId: String,
    modelDir: URL,
    files: [ModelManifestFile],
    sources: [String],
    extraAllowedHosts: Set<String>,
    generation: UInt64
  ) {
    let endBgTask = beginBackgroundTask? { [weak self] in
      _ = try? self?.pause(id: modelId)
    }
    defer { endBgTask?() }

    let fm = FileManager.default
    let totalBytes = files.reduce(Int64(0)) { $0 + $1.size }
    var completedBytes: Int64 = 0

    func isCancelledOrStale() -> Bool {
      stateLock.lock()
      defer { stateLock.unlock() }
      return pauseRequested || cancelForRemoveRequested || downloadGeneration != generation
    }

    for file in files {
      if isCancelledOrStale() { return }

      let finalURL: URL
      do {
        finalURL = try resolveInModelJail(modelDir: modelDir, relativePath: file.path)
      } catch {
        failDownload(
          modelId: modelId, modelDir: modelDir, generation: generation,
          bytesDone: completedBytes, bytesTotal: totalBytes,
          code: "invalid-argument", message: "Invalid model file path: \(file.path)")
        return
      }

      if let existingSize = Self.regularFileSize(at: finalURL), existingSize == file.size {
        completedBytes += file.size
        emitProgress(
          modelId: modelId, modelDir: modelDir, generation: generation,
          state: "downloading", bytesDone: completedBytes, bytesTotal: totalBytes,
          sourceHost: nil, force: false)
        continue
      }

      let partURL = URL(fileURLWithPath: finalURL.path + ".part")
      let parentDir = finalURL.deletingLastPathComponent()
      do {
        try fm.createDirectory(at: parentDir, withIntermediateDirectories: true)
        Self.excludeFromBackup(modelDir)
      } catch {
        failDownload(
          modelId: modelId, modelDir: modelDir, generation: generation,
          bytesDone: completedBytes, bytesTotal: totalBytes,
          code: "storage-full", message: error.localizedDescription)
        return
      }

      var integrityFailureCount = 0
      var preferredFirstSourceOverride: String?
      var fileVerifiedAndRenamed = false
      var lastTransferError = "Failed to download \(file.path)"

      integrityRetryLoop: while integrityFailureCount < 2 {
        if isCancelledOrStale() { return }

        var offset = Self.regularFileSize(at: partURL) ?? 0
        if offset > file.size {
          try? fm.removeItem(at: partURL)
          offset = 0
        }

        let orderedSources = orderedBases(
          sources: sources, preferredFirst: preferredFirstSourceOverride)

        let backoffs = retryBackoffSeconds.isEmpty ? [0.0] : retryBackoffSeconds
        for (roundIdx, delaySec) in backoffs.enumerated() {
          if offset == file.size { break }
          if isCancelledOrStale() { return }
          if roundIdx > 0, delaySec > 0 {
            let sleepSema = DispatchSemaphore(value: 0)
            stateLock.lock()
            backoffSleepSemaphore = sleepSema
            stateLock.unlock()
            _ = sleepSema.wait(timeout: .now() + delaySec)
            stateLock.lock()
            if backoffSleepSemaphore === sleepSema { backoffSleepSemaphore = nil }
            stateLock.unlock()
            if isCancelledOrStale() { return }
          }

          for base in orderedSources {
            if offset == file.size { break }
            if isCancelledOrStale() { return }

            let baseHost = URL(string: base)?.host
            var sameBaseRetries = 0
            while sameBaseRetries < 2 {
              sameBaseRetries += 1
              guard
                let reqURL = URL(
                  string: "\(base)/\(file.repo)/resolve/\(file.revision)/\(file.path)")
              else {
                lastTransferError = "Malformed model URL for \(file.path)"
                break
              }

              emitProgress(
                modelId: modelId, modelDir: modelDir, generation: generation,
                state: "downloading", bytesDone: completedBytes + offset, bytesTotal: totalBytes,
                sourceHost: baseHost, force: false)

              let baseCompleted = completedBytes
              let outcome = performSingleRangeTransfer(
                url: reqURL,
                partURL: partURL,
                offset: offset,
                expectedSize: file.size,
                extraAllowedHosts: extraAllowedHosts,
                generation: generation
              ) { [weak self] currentPartSize in
                self?.emitProgress(
                  modelId: modelId, modelDir: modelDir, generation: generation,
                  state: "downloading", bytesDone: baseCompleted + currentPartSize,
                  bytesTotal: totalBytes, sourceHost: baseHost, force: false)
              }

              if isCancelledOrStale() { return }

              switch outcome {
              case .paused:
                return
              case .rangeNotSatisfiable:
                try? fm.removeItem(at: partURL)
                offset = 0
                // Retry the same base once from offset 0 per §3.3 (`416 -> delete part, offset = 0, retry same base`).
                continue
              case .completed(let finalSize):
                offset = finalSize
                if offset == file.size {
                  stateLock.lock()
                  if downloadGeneration == generation {
                    lastGoodSource = base
                  }
                  stateLock.unlock()
                } else {
                  lastTransferError =
                    "Incomplete stream from \(baseHost ?? base) (\(offset)/\(file.size) B)"
                }
                sameBaseRetries = 2
              case .retryableFailure(let msg):
                lastTransferError = msg
                offset = Self.regularFileSize(at: partURL) ?? 0
                if offset > file.size {
                  try? fm.removeItem(at: partURL)
                  offset = 0
                }
                sameBaseRetries = 2
              }
            }
          }
        }

        if isCancelledOrStale() { return }

        let finalPartSize = Self.regularFileSize(at: partURL) ?? 0
        guard finalPartSize == file.size else {
          failDownload(
            modelId: modelId, modelDir: modelDir, generation: generation,
            bytesDone: completedBytes + min(finalPartSize, file.size), bytesTotal: totalBytes,
            code: "network", message: lastTransferError)
          return
        }

        // Streaming SHA-256 verification over the `.part` file while keeping `state = "downloading"`
        // continuously across the multi-file loop so UI never flickers `downloading <-> verifying`.
        emitProgress(
          modelId: modelId, modelDir: modelDir, generation: generation,
          state: "downloading", bytesDone: completedBytes + file.size, bytesTotal: totalBytes,
          sourceHost: nil, force: false)

        let actualHash: String
        do {
          actualHash = try Self.streamSHA256Hex(of: partURL)
        } catch {
          failDownload(
            modelId: modelId, modelDir: modelDir, generation: generation,
            bytesDone: completedBytes, bytesTotal: totalBytes,
            code: "model-integrity",
            message: "Unable to hash \(file.path): \(error.localizedDescription)")
          return
        }

        if actualHash == file.sha256 {
          do {
            try Self.atomicRenameFile(from: partURL, to: finalURL)
            Self.excludeFromBackup(finalURL)
            fileVerifiedAndRenamed = true
            break integrityRetryLoop
          } catch {
            failDownload(
              modelId: modelId, modelDir: modelDir, generation: generation,
              bytesDone: completedBytes, bytesTotal: totalBytes,
              code: "storage-full", message: "Atomic rename failed for \(file.path)")
            return
          }
        } else {
          try? fm.removeItem(at: partURL)
          integrityFailureCount += 1
          if integrityFailureCount == 1, sources.count > 1 {
            // Restart from 0 trying a different mirror first (`TTS_V2_SPEC.md` §3.3 line 244).
            stateLock.lock()
            let lastGood = lastGoodSource
            lastGoodSource = nil
            stateLock.unlock()
            preferredFirstSourceOverride = sources.first { $0 != lastGood } ?? sources.last
            continue integrityRetryLoop
          } else {
            failDownload(
              modelId: modelId, modelDir: modelDir, generation: generation,
              bytesDone: completedBytes, bytesTotal: totalBytes,
              code: "model-integrity",
              message:
                "SHA-256 mismatch for \(file.path) (expected \(file.sha256.prefix(12))…, got \(actualHash.prefix(12))…)"
            )
            return
          }
        }
      }

      guard fileVerifiedAndRenamed else { return }
      completedBytes += file.size
    }

    if isCancelledOrStale() { return }

    // Emit `verifying` ONCE after all manifest files finish downloading, right before
    // final load-time self-test and `installed.json` commit -> `ready`.
    emitProgress(
      modelId: modelId, modelDir: modelDir, generation: generation,
      state: "verifying", bytesDone: totalBytes, bytesTotal: totalBytes,
      sourceHost: nil, force: true)

    // Optional load-time self-test hook (`TTS_V2_SPEC.md` §5 & §5.3).
    var verifiedBackend = KokoroManifestCatalog.coreMLBackend
    if let validator = selfTestValidator {
      do {
        verifiedBackend = try validator(modelDir)
      } catch let err as CapacitorPluginError {
        failDownload(
          modelId: modelId, modelDir: modelDir, generation: generation,
          bytesDone: completedBytes, bytesTotal: totalBytes,
          code: err.code ?? "model-selftest", message: err.message)
        return
      } catch {
        failDownload(
          modelId: modelId, modelDir: modelDir, generation: generation,
          bytesDone: completedBytes, bytesTotal: totalBytes,
          code: "model-selftest", message: error.localizedDescription)
        return
      }
    }

    // Write `installed.json` atomically -> state `'ready'`.
    let installedVoices = scanInstalledVoices(in: modelDir)
    let installedFileSpecs: [[String: Any]] = files.map {
      ["path": $0.path, "size": $0.size]
    }
    let installedDoc: [String: Any] = [
      "schema": 1,
      "modelId": modelId,
      "revision": KokoroManifestCatalog.coreMLRevision,
      "voicesRevision": KokoroManifestCatalog.onnxRevision,
      "variant": KokoroManifestCatalog.coreMLVariant,
      "files": files.map(\.path),
      "fileSpecs": installedFileSpecs,
      "voices": installedVoices,
      "backend": verifiedBackend,
      "installedAt": Int64((Date().timeIntervalSince1970 * 1000.0).rounded()),
    ]
    do {
      let jsonData = try JSONSerialization.data(
        withJSONObject: installedDoc, options: [.sortedKeys])
      let installedURL = modelDir.appendingPathComponent(Self.installedFileName)
      try Self.writeAtomicRaw(to: installedURL, data: jsonData)
      Self.excludeFromBackup(installedURL)
    } catch {
      failDownload(
        modelId: modelId, modelDir: modelDir, generation: generation,
        bytesDone: completedBytes, bytesTotal: totalBytes,
        code: "storage-full",
        message: "Failed to persist installed.json: \(error.localizedDescription)")
      return
    }

    let installedBytes = Self.directoryRegularBytes(at: modelDir)
    stateLock.lock()
    guard downloadGeneration == generation, !pauseRequested, !cancelForRemoveRequested else {
      stateLock.unlock()
      return
    }
    isDownloading = false
    activeSources = []
    let readySnap = SpeechModelStatusSnapshot(
      id: modelId,
      state: "ready",
      variant: KokoroManifestCatalog.coreMLVariant,
      bytesDone: totalBytes,
      bytesTotal: totalBytes,
      installedBytes: installedBytes,
      installedVoices: installedVoices,
      source: currentStatus.source,
      backend: verifiedBackend,
      rtf: currentStatus.rtf
    )
    currentStatus = readySnap
    stateLock.unlock()
    onStatusEvent?(readySnap)
  }

  private func performSingleRangeTransfer(
    url: URL,
    partURL: URL,
    offset: Int64,
    expectedSize: Int64,
    extraAllowedHosts: Set<String>,
    generation: UInt64,
    onProgress: @escaping @Sendable (Int64) -> Void
  ) -> TransferOutcome {
    guard
      Self.isPermittedRequestURL(
        url, extraAllowedHosts: extraAllowedHosts, allowLoopbackHTTP: allowLoopbackHTTP)
    else {
      return .retryableFailure(
        "Disallowed download URL host or scheme: \(url.host ?? url.absoluteString)")
    }

    var req = URLRequest(url: url)
    req.httpMethod = "GET"
    req.httpShouldHandleCookies = false
    req.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
    req.setValue("MiniBook/0.2.7", forHTTPHeaderField: "User-Agent")
    if offset > 0 {
      req.setValue("bytes=\(offset)-", forHTTPHeaderField: "Range")
    }

    let sema = DispatchSemaphore(value: 0)
    final class Box: @unchecked Sendable {
      var value: TransferOutcome = .retryableFailure("Transfer did not complete")
    }
    let box = Box()

    let task = session.dataTask(with: req)
    let ctx = ActiveTaskContext(
      partURL: partURL,
      expectedTotalSize: expectedSize,
      initialOffset: offset,
      extraAllowedHosts: extraAllowedHosts,
      allowLoopbackHTTP: allowLoopbackHTTP,
      onChunkProgress: onProgress
    ) { outcome in
      box.value = outcome
      sema.signal()
    }

    stateLock.lock()
    if pauseRequested || cancelForRemoveRequested || downloadGeneration != generation {
      stateLock.unlock()
      return .paused
    }
    activeTasks[task.taskIdentifier] = ctx
    currentDataTask = task
    stateLock.unlock()

    task.resume()
    sema.wait()

    stateLock.lock()
    activeTasks.removeValue(forKey: task.taskIdentifier)
    if currentDataTask?.taskIdentifier == task.taskIdentifier {
      currentDataTask = nil
    }
    let wasPaused = pauseRequested || cancelForRemoveRequested
    stateLock.unlock()

    if wasPaused { return .paused }
    return box.value
  }

  // MARK: - `URLSessionTaskDelegate` & `URLSessionDataDelegate`

  public func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void
  ) {
    stateLock.lock()
    let ctx = activeTasks[task.taskIdentifier]
    stateLock.unlock()
    guard let ctx else {
      completionHandler(nil)
      return
    }

    ctx.lock.lock()
    ctx.redirectHops += 1
    let hops = ctx.redirectHops
    ctx.lock.unlock()

    guard hops <= Self.maxRedirectHops else {
      ctx.lock.lock()
      ctx.terminalOutcome = .retryableFailure(
        "Exceeded maximum redirect hops (\(Self.maxRedirectHops))")
      ctx.lock.unlock()
      completionHandler(nil)
      return
    }

    guard let targetURL = request.url,
      Self.isPermittedRequestURL(
        targetURL, extraAllowedHosts: ctx.extraAllowedHosts,
        allowLoopbackHTTP: ctx.allowLoopbackHTTP)
    else {
      ctx.lock.lock()
      ctx.terminalOutcome = .retryableFailure(
        "Disallowed redirect host or scheme: \(request.url?.absoluteString ?? "nil")")
      ctx.lock.unlock()
      completionHandler(nil)
      return
    }

    var forwarded = request
    forwarded.httpShouldHandleCookies = false
    if response.url?.host?.lowercased() != targetURL.host?.lowercased() {
      forwarded.setValue(nil, forHTTPHeaderField: "Authorization")
      forwarded.setValue(nil, forHTTPHeaderField: "Cookie")
    }
    completionHandler(forwarded)
  }

  public func urlSession(
    _ session: URLSession,
    dataTask: URLSessionDataTask,
    didReceive response: URLResponse,
    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
  ) {
    stateLock.lock()
    let ctx = activeTasks[dataTask.taskIdentifier]
    stateLock.unlock()
    guard let ctx else {
      completionHandler(.cancel)
      return
    }
    guard let http = response as? HTTPURLResponse else {
      ctx.lock.lock()
      ctx.terminalOutcome = .retryableFailure("Non-HTTP response")
      ctx.lock.unlock()
      completionHandler(.cancel)
      return
    }
    if let finalURL = http.url,
      !Self.isPermittedRequestURL(
        finalURL, extraAllowedHosts: ctx.extraAllowedHosts, allowLoopbackHTTP: ctx.allowLoopbackHTTP
      )
    {
      ctx.lock.lock()
      ctx.terminalOutcome = .retryableFailure(
        "Disallowed response host or scheme: \(finalURL.absoluteString)")
      ctx.lock.unlock()
      completionHandler(.cancel)
      return
    }

    let code = http.statusCode
    let fm = FileManager.default

    if code == 416 {
      ctx.lock.lock()
      ctx.terminalOutcome = .rangeNotSatisfiable
      ctx.lock.unlock()
      completionHandler(.cancel)
      return
    }

    if ctx.initialOffset > 0 && code == 206 {
      let contentRange = Self.headerValue("content-range", in: http)
      guard let parsed = Self.parseContentRange(contentRange),
        parsed.start == ctx.initialOffset,
        parsed.total == ctx.expectedTotalSize
      else {
        ctx.lock.lock()
        ctx.terminalOutcome = .retryableFailure(
          "Invalid 206 Content-Range '\(contentRange ?? "nil")' for offset \(ctx.initialOffset)")
        ctx.lock.unlock()
        completionHandler(.cancel)
        return
      }
      do {
        if !fm.fileExists(atPath: ctx.partURL.path) {
          _ = fm.createFile(atPath: ctx.partURL.path, contents: nil)
        }
        let handle = try FileHandle(forWritingTo: ctx.partURL)
        try handle.seek(toOffset: UInt64(ctx.initialOffset))
        ctx.lock.lock()
        ctx.fileHandle = handle
        ctx.currentFileSize = ctx.initialOffset
        ctx.lock.unlock()
        completionHandler(.allow)
        return
      } catch {
        ctx.lock.lock()
        ctx.terminalOutcome = .retryableFailure(
          "Cannot open .part for resume: \(error.localizedDescription)")
        ctx.lock.unlock()
        completionHandler(.cancel)
        return
      }
    }

    if code == 200 {
      // Either fresh download (`initialOffset == 0`) or server ignored `Range` (`initialOffset > 0` -> truncate to 0).
      do {
        _ = fm.createFile(atPath: ctx.partURL.path, contents: nil)
        let handle = try FileHandle(forWritingTo: ctx.partURL)
        try handle.truncate(atOffset: 0)
        try handle.seek(toOffset: 0)
        ctx.lock.lock()
        ctx.fileHandle = handle
        ctx.currentFileSize = 0
        ctx.unflushedBytes = 0
        ctx.lock.unlock()
        completionHandler(.allow)
        return
      } catch {
        ctx.lock.lock()
        ctx.terminalOutcome = .retryableFailure(
          "Cannot create .part file: \(error.localizedDescription)")
        ctx.lock.unlock()
        completionHandler(.cancel)
        return
      }
    }

    ctx.lock.lock()
    ctx.terminalOutcome = .retryableFailure("HTTP \(code)")
    ctx.lock.unlock()
    completionHandler(.cancel)
  }

  public func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data)
  {
    guard !data.isEmpty else { return }
    stateLock.lock()
    let ctx = activeTasks[dataTask.taskIdentifier]
    stateLock.unlock()
    guard let ctx else { return }

    ctx.lock.lock()
    guard let handle = ctx.fileHandle, ctx.terminalOutcome == nil else {
      ctx.lock.unlock()
      return
    }
    let nextSize = ctx.currentFileSize + Int64(data.count)
    if nextSize > ctx.expectedTotalSize {
      ctx.terminalOutcome = .retryableFailure(
        "Response exceeded declared manifest size (\(nextSize) > \(ctx.expectedTotalSize))")
      ctx.lock.unlock()
      try? FileManager.default.removeItem(at: ctx.partURL)
      dataTask.cancel()
      return
    }
    do {
      try handle.write(contentsOf: data)
      ctx.currentFileSize = nextSize
      ctx.unflushedBytes += Int64(data.count)
      if ctx.unflushedBytes >= Self.fsyncIntervalBytes {
        try? handle.synchronize()
        ctx.unflushedBytes = 0
      }
      ctx.lock.unlock()
      ctx.onChunkProgress(nextSize)
    } catch {
      ctx.terminalOutcome = .retryableFailure("Disk write failed: \(error.localizedDescription)")
      ctx.lock.unlock()
      dataTask.cancel()
    }
  }

  public func urlSession(
    _ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?
  ) {
    stateLock.lock()
    let ctx = activeTasks.removeValue(forKey: task.taskIdentifier)
    let wasPaused = pauseRequested || cancelForRemoveRequested
    stateLock.unlock()
    guard let ctx else { return }

    ctx.lock.lock()
    let recordedOutcome = ctx.terminalOutcome
    let writtenSize = ctx.currentFileSize
    ctx.lock.unlock()

    if let recordedOutcome {
      ctx.finishOnce(recordedOutcome)
      return
    }
    if wasPaused {
      ctx.finishOnce(.paused)
      return
    }
    if let error {
      let nsErr = error as NSError
      if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled {
        ctx.finishOnce(.paused)
      } else {
        ctx.finishOnce(.retryableFailure(nsErr.localizedDescription))
      }
      return
    }
    ctx.finishOnce(.completed(finalSize: writtenSize))
  }

  // MARK: - Reconciliation, Validation & Atomic Helpers

  private func computeDiskReconciledStatus(modelId: String) -> SpeechModelStatusSnapshot {
    let modelDir = modelsRoot.appendingPathComponent(modelId, isDirectory: true)
    let defaultPlan =
      (try? KokoroManifestCatalog.defaultDownloadPlan()) ?? KokoroManifestCatalog.coreMLStageFiles
    let defaultTotal = defaultPlan.reduce(Int64(0)) { $0 + $1.size }
    let installedVoices = scanInstalledVoices(in: modelDir)
    let installedBytes = Self.directoryRegularBytes(at: modelDir)
    let (doneBytes, _) = Self.planProgressBytes(modelDir: modelDir, files: defaultPlan)

    if health.isUnstable {
      return SpeechModelStatusSnapshot(
        id: modelId,
        state: "error",
        variant: KokoroManifestCatalog.coreMLVariant,
        bytesDone: doneBytes,
        bytesTotal: defaultTotal,
        installedBytes: installedBytes,
        installedVoices: installedVoices,
        errorCode: "model-unstable",
        errorMessage: "Turned off after a crash on this iOS build"
      )
    }

    let installedURL = modelDir.appendingPathComponent(Self.installedFileName)
    var installedMetaComplete = false
    var persistedBackend: String?
    if let data = try? Data(contentsOf: installedURL),
      let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      MiniBookJSON.string(obj["variant"]) == KokoroManifestCatalog.coreMLVariant
    {
      persistedBackend = MiniBookJSON.string(obj["backend"])
      if let specs = obj["fileSpecs"] as? [[String: Any]], !specs.isEmpty {
        installedMetaComplete = specs.allSatisfy { spec in
          guard let p = MiniBookJSON.string(spec["path"]),
            ModelManifestFile.isSafeRelativeModelPath(p),
            let sz = MiniBookJSON.int64(spec["size"]), sz > 0
          else { return false }
          return Self.regularFileSize(at: modelDir.appendingPathComponent(p)) == sz
        }
      } else {
        let coreMLComplete = KokoroManifestCatalog.coreMLStageFiles.allSatisfy { f in
          Self.regularFileSize(at: modelDir.appendingPathComponent(f.path)) == f.size
        }
        installedMetaComplete = coreMLComplete && !installedVoices.isEmpty
      }
    }

    if installedMetaComplete {
      return SpeechModelStatusSnapshot(
        id: modelId,
        state: "ready",
        variant: KokoroManifestCatalog.coreMLVariant,
        bytesDone: installedBytes,
        bytesTotal: installedBytes,
        installedBytes: installedBytes,
        installedVoices: installedVoices,
        backend: persistedBackend ?? KokoroManifestCatalog.coreMLBackend
      )
    }

    if installedBytes > 0 || Self.hasAnyModelOrPartFiles(in: modelDir) {
      return SpeechModelStatusSnapshot(
        id: modelId,
        state: "paused",
        variant: KokoroManifestCatalog.coreMLVariant,
        bytesDone: doneBytes,
        bytesTotal: defaultTotal,
        installedBytes: installedBytes,
        installedVoices: installedVoices
      )
    }

    return SpeechModelStatusSnapshot(
      id: modelId,
      state: "absent",
      variant: KokoroManifestCatalog.coreMLVariant,
      bytesDone: 0,
      bytesTotal: defaultTotal,
      installedBytes: 0,
      installedVoices: []
    )
  }

  private func scanInstalledVoices(in modelDir: URL) -> [String] {
    let voicesDir = modelDir.appendingPathComponent("voices", isDirectory: true)
    guard
      let urls = try? FileManager.default.contentsOfDirectory(
        at: voicesDir, includingPropertiesForKeys: [.fileSizeKey, .isRegularFileKey],
        options: [.skipsHiddenFiles])
    else { return [] }
    var out: [String] = []
    for u in urls where u.pathExtension == "bin" {
      let name = u.deletingPathExtension().lastPathComponent
      guard KokoroManifestCatalog.voiceSHA256[name] != nil,
        Self.regularFileSize(at: u) == KokoroManifestCatalog.voiceFileSize
      else { continue }
      out.append(name)
    }
    return out.sorted()
  }

  private func emitProgress(
    modelId: String,
    modelDir: URL,
    generation: UInt64,
    state: String,
    bytesDone: Int64,
    bytesTotal: Int64,
    sourceHost: String?,
    force: Bool
  ) {
    let now = ProcessInfo.processInfo.systemUptime
    stateLock.lock()
    guard downloadGeneration == generation, !pauseRequested, !cancelForRemoveRequested else {
      stateLock.unlock()
      return
    }
    let stateChanged = currentStatus.state != state
    let nextSource = (sourceHost?.isEmpty == false) ? sourceHost : currentStatus.source
    let sourceChanged = currentStatus.source != nextSource
    if !force && !stateChanged && !sourceChanged && (now - lastProgressEmitUptime) < 1.0 {
      currentStatus.bytesDone = min(bytesDone, bytesTotal)
      currentStatus.bytesTotal = bytesTotal
      if let sourceHost, !sourceHost.isEmpty { currentStatus.source = sourceHost }
      stateLock.unlock()
      return
    }
    lastProgressEmitUptime = now
    currentStatus.state = state
    currentStatus.bytesDone = min(bytesDone, bytesTotal)
    currentStatus.bytesTotal = bytesTotal
    if let sourceHost, !sourceHost.isEmpty { currentStatus.source = sourceHost }
    currentStatus.errorCode = nil
    currentStatus.errorMessage = nil
    if stateChanged {
      currentStatus.installedBytes = Self.directoryRegularBytes(at: modelDir)
      currentStatus.installedVoices = scanInstalledVoices(in: modelDir)
    }
    let snap = currentStatus
    stateLock.unlock()
    onStatusEvent?(snap)
  }

  private func failDownload(
    modelId: String,
    modelDir: URL,
    generation: UInt64,
    bytesDone: Int64,
    bytesTotal: Int64,
    code: String,
    message: String
  ) {
    let installedBytes = Self.directoryRegularBytes(at: modelDir)
    let installedVoices = scanInstalledVoices(in: modelDir)
    stateLock.lock()
    guard downloadGeneration == generation, !pauseRequested, !cancelForRemoveRequested else {
      stateLock.unlock()
      return
    }
    isDownloading = false
    activeSources = []
    let errSnap = SpeechModelStatusSnapshot(
      id: modelId,
      state: "error",
      variant: KokoroManifestCatalog.coreMLVariant,
      bytesDone: min(bytesDone, bytesTotal),
      bytesTotal: bytesTotal,
      installedBytes: installedBytes,
      installedVoices: installedVoices,
      source: currentStatus.source,
      backend: currentStatus.backend,
      rtf: currentStatus.rtf,
      errorCode: code,
      errorMessage: message
    )
    currentStatus = errSnap
    stateLock.unlock()
    onStatusEvent?(errSnap)
  }

  private func orderedBases(sources: [String], preferredFirst: String?) -> [String] {
    stateLock.lock()
    let good = lastGoodSource
    if let good, !sources.contains(good) {
      lastGoodSource = nil
    }
    let validatedGood = lastGoodSource
    stateLock.unlock()
    let target = preferredFirst ?? validatedGood
    guard let target, let idx = sources.firstIndex(of: target), idx > 0 else {
      return sources
    }
    return Array(sources[idx...]) + Array(sources[..<idx])
  }

  private func resolveEffectiveSources(explicitSources: [String]?) -> [String] {
    if let explicitSources, !explicitSources.isEmpty {
      let cleaned = explicitSources.compactMap {
        ModelSourceResolver.normalizeBaseURL($0, allowLoopbackHTTP: allowLoopbackHTTP)
      }
      if !cleaned.isEmpty {
        return ModelSourceResolver.dedupePreservingOrder(cleaned)
      }
    }
    var mode: String?
    var customBase: String?
    if let raw = try? filesystem.readAll(path: "settings.json"),
      let obj = (try? JSONSerialization.jsonObject(with: raw)) as? [String: Any]
    {
      mode = MiniBookJSON.string(obj["modelDownloadSource"])
      customBase = MiniBookJSON.string(obj["modelMirrorBaseUrl"])
    }
    return ModelSourceResolver.resolveSources(mode: mode, customMirrorBaseUrl: customBase)
  }

  private func readSettingsCustomMirrorHost() -> String? {
    guard let raw = try? filesystem.readAll(path: "settings.json"),
      let obj = (try? JSONSerialization.jsonObject(with: raw)) as? [String: Any],
      let customBase = MiniBookJSON.string(obj["modelMirrorBaseUrl"]),
      let normalized = ModelSourceResolver.normalizeBaseURL(
        customBase, allowLoopbackHTTP: allowLoopbackHTTP)
    else { return nil }
    return URL(string: normalized)?.host?.lowercased()
  }

  private func queryAvailableBytes(at dir: URL) -> Int64? {
    if let provider = availableDiskBytesProvider {
      return provider(dir)
    }
    if let vals = try? dir.resourceValues(forKeys: [
      .volumeAvailableCapacityForImportantUsageKey, .volumeAvailableCapacityKey,
    ]) {
      if let imp = vals.volumeAvailableCapacityForImportantUsage, imp > 0 { return imp }
      if let std = vals.volumeAvailableCapacity, std > 0 { return Int64(std) }
    }
    return nil
  }

  public func resolveInModelJail(modelDir: URL, relativePath: String) throws -> URL {
    guard ModelManifestFile.isSafeRelativeModelPath(relativePath) else {
      throw CapacitorPluginError(
        "Disallowed model relative path: \(relativePath)", code: "invalid-argument")
    }
    let canonModelDir = MiniBookFilesystem.canonicalizePath(modelDir)
    let candidate = modelDir.appendingPathComponent(relativePath)
    let canonCandidate = MiniBookFilesystem.canonicalizePath(candidate)
    guard canonCandidate.hasPrefix(canonModelDir + "/") else {
      throw CapacitorPluginError(
        "Model path escapes model sandbox: \(relativePath)", code: "invalid-argument")
    }
    return URL(fileURLWithPath: canonCandidate)
  }

  // MARK: - Static Utilities

  public static func excludeFromBackup(_ url: URL) {
    var mutable = url
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try? mutable.setResourceValues(values)
    try? (url as NSURL).setResourceValue(true, forKey: .isExcludedFromBackupKey)
  }

  public static func isExcludedFromBackup(_ url: URL) -> Bool {
    if let v = (try? url.resourceValues(forKeys: [.isExcludedFromBackupKey]))?.isExcludedFromBackup
    {
      return v
    }
    var raw: AnyObject?
    try? (url as NSURL).getResourceValue(&raw, forKey: .isExcludedFromBackupKey)
    return (raw as? NSNumber)?.boolValue ?? false
  }

  public static func streamSHA256Hex(of fileURL: URL) throws -> String {
    let handle = try FileHandle(forReadingFrom: fileURL)
    defer { try? handle.close() }
    var hasher = SHA256()
    while true {
      var done = false
      var readErr: Error?
      autoreleasepool {
        do {
          if let chunk = try handle.read(upToCount: sha256ChunkSize), !chunk.isEmpty {
            hasher.update(data: chunk)
          } else {
            done = true
          }
        } catch {
          readErr = error
          done = true
        }
      }
      if let readErr { throw readErr }
      if done { break }
    }
    let digest = hasher.finalize()
    return digest.map { String(format: "%02x", $0) }.joined()
  }

  public static func atomicRenameFile(from srcURL: URL, to dstURL: URL) throws {
    try FileManager.default.createDirectory(
      at: dstURL.deletingLastPathComponent(), withIntermediateDirectories: true)
    if let handle = try? FileHandle(forUpdating: srcURL) {
      try? handle.synchronize()
      try? handle.close()
    }
    let rc = srcURL.path.withCString { src in
      dstURL.path.withCString { dst in
        Darwin.rename(src, dst)
      }
    }
    if rc != 0 {
      let code = errno
      throw CapacitorPluginError(
        "Atomic rename failed: \(String(cString: strerror(code)))", code: "storage-full")
    }
  }

  @discardableResult
  public static func writeAtomicRaw(to targetURL: URL, data: Data) throws -> URL {
    let fm = FileManager.default
    let parent = targetURL.deletingLastPathComponent()
    try fm.createDirectory(at: parent, withIntermediateDirectories: true)
    let tmpURL = parent.appendingPathComponent(
      ".\(targetURL.lastPathComponent).\(UUID().uuidString).tmp")
    guard fm.createFile(atPath: tmpURL.path, contents: nil) else {
      throw CapacitorPluginError("Unable to create temp file", code: "storage-full")
    }
    do {
      let handle = try FileHandle(forWritingTo: tmpURL)
      do {
        if !data.isEmpty { try handle.write(contentsOf: data) }
        try handle.synchronize()
        try handle.close()
      } catch {
        try? handle.close()
        throw error
      }
      try atomicRenameFile(from: tmpURL, to: targetURL)
      return targetURL
    } catch {
      try? fm.removeItem(at: tmpURL)
      throw error
    }
  }

  static func isPermittedRequestURL(
    _ url: URL, extraAllowedHosts: Set<String>, allowLoopbackHTTP: Bool
  ) -> Bool {
    guard let scheme = url.scheme?.lowercased(),
      let host = url.host?.lowercased(), !host.isEmpty
    else { return false }
    let schemeOK =
      scheme == "https"
      || (allowLoopbackHTTP && scheme == "http" && (host == "127.0.0.1" || host == "localhost"))
    guard schemeOK else { return false }
    return ModelSourceResolver.isAllowedHost(host, extraAllowedHosts: extraAllowedHosts)
  }

  static func headerValue(_ lowerKey: String, in response: HTTPURLResponse) -> String? {
    for (k, v) in response.allHeaderFields {
      if String(describing: k).lowercased() == lowerKey {
        return String(describing: v)
      }
    }
    return nil
  }

  /// Parses `bytes <start>-<end>/<total>` from an HTTP 206 `Content-Range` header.
  public static func parseContentRange(_ header: String?) -> (
    start: Int64, end: Int64, total: Int64
  )? {
    guard let raw = header?.trimmingCharacters(in: .whitespacesAndNewlines) else { return nil }
    guard raw.lowercased().hasPrefix("bytes ") else { return nil }
    let rest = raw.dropFirst("bytes ".count).trimmingCharacters(in: .whitespaces)
    let slashParts = rest.split(separator: "/", omittingEmptySubsequences: false)
    guard slashParts.count == 2, let total = Int64(slashParts[1]), total > 0 else { return nil }
    let dashParts = slashParts[0].split(separator: "-", omittingEmptySubsequences: false)
    guard dashParts.count == 2,
      let start = Int64(dashParts[0]),
      let end = Int64(dashParts[1]),
      start >= 0, end >= start, end < total
    else { return nil }
    return (start, end, total)
  }

  static func regularFileSize(at url: URL) -> Int64? {
    var isDir: ObjCBool = false
    guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir), !isDir.boolValue,
      let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
      let n = attrs[.size] as? NSNumber
    else { return nil }
    return n.int64Value
  }

  static func planProgressBytes(modelDir: URL, files: [ModelManifestFile]) -> (Int64, Int64) {
    var done: Int64 = 0
    var total: Int64 = 0
    for f in files {
      total += f.size
      let finalURL = modelDir.appendingPathComponent(f.path)
      if regularFileSize(at: finalURL) == f.size {
        done += f.size
        continue
      }
      let partURL = URL(fileURLWithPath: finalURL.path + ".part")
      if let partSize = regularFileSize(at: partURL), partSize > 0, partSize <= f.size {
        done += partSize
      }
    }
    return (done, total)
  }

  static func directoryRegularBytes(at root: URL) -> Int64 {
    guard FileManager.default.fileExists(atPath: root.path),
      let enumerator = FileManager.default.enumerator(
        at: root, includingPropertiesForKeys: [.fileSizeKey, .isRegularFileKey], options: [])
    else { return 0 }
    var sum: Int64 = 0
    for case let fileURL as URL in enumerator {
      let name = fileURL.lastPathComponent
      if name == installedFileName
        || name == KokoroHealth.healthFileName
        || name == KokoroHealth.inflightFileName
        || name.hasSuffix(".tmp")
      {
        continue
      }
      let vals = try? fileURL.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
      if vals?.isRegularFile == true {
        sum += Int64(vals?.fileSize ?? 0)
      }
    }
    return sum
  }

  static func hasAnyModelOrPartFiles(in root: URL) -> Bool {
    guard FileManager.default.fileExists(atPath: root.path),
      let enumerator = FileManager.default.enumerator(
        at: root, includingPropertiesForKeys: [.isRegularFileKey], options: [])
    else { return false }
    for case let fileURL as URL in enumerator {
      let name = fileURL.lastPathComponent
      if name == KokoroHealth.healthFileName
        || name == KokoroHealth.inflightFileName
        || name.hasSuffix(".tmp")
      {
        continue
      }
      if (try? fileURL.resourceValues(forKeys: [.isRegularFileKey]))?.isRegularFile == true {
        return true
      }
    }
    return false
  }
}

extension String {
  fileprivate var nonEmpty: String? { isEmpty ? nil : self }
}
