import Foundation

/// The origin the bundled `@minibook/ui` WebView app is served from (same as Capacitor iOS).
public enum CapacitorServer {
  public static let scheme = "capacitor"
  public static let host = "localhost"
  public static let serverURL = "capacitor://localhost"
  public static let filePrefix = "/_capacitor_file_"
  public static let contentPrefix = "/_capacitor_content_"

  /// Builds a `capacitor://localhost/_capacitor_file_<encoded-abs-path>` URL for whole-file `fetch`.
  public static func convertFileSrc(_ absolutePath: String) -> String {
    var allowed = CharacterSet.urlPathAllowed
    allowed.remove(charactersIn: "?#%")
    let segments = absolutePath.split(separator: "/", omittingEmptySubsequences: false).map { seg in
      String(seg).addingPercentEncoding(withAllowedCharacters: allowed) ?? String(seg)
    }
    let encodedPath = segments.joined(separator: "/")
    let suffix = encodedPath.hasPrefix("/") ? encodedPath : "/" + encodedPath
    return serverURL + filePrefix + suffix
  }
}

/// MIME types for bundled web assets, ebook formats, fonts, images, and synthesized speech audio.
public enum CapacitorMIME {
  private static let table: [String: String] = [
    "html": "text/html; charset=utf-8",
    "htm": "text/html; charset=utf-8",
    "xhtml": "application/xhtml+xml",
    "js": "application/javascript; charset=utf-8",
    "mjs": "application/javascript; charset=utf-8",
    "css": "text/css; charset=utf-8",
    "json": "application/json",
    "map": "application/json",
    "txt": "text/plain; charset=utf-8",
    "md": "text/markdown; charset=utf-8",
    "markdown": "text/markdown; charset=utf-8",
    "xml": "application/xml",
    "fb2": "application/x-fictionbook+xml",
    "epub": "application/epub+zip",
    "azw3": "application/vnd.amazon.mobi8-ebook",
    "azw": "application/vnd.amazon.mobi8-ebook",
    "mobi": "application/x-mobipocket-ebook",
    "prc": "application/x-mobipocket-ebook",
    "zip": "application/zip",
    "svg": "image/svg+xml",
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "gif": "image/gif",
    "webp": "image/webp",
    "avif": "image/avif",
    "bmp": "image/bmp",
    "ico": "image/x-icon",
    "woff": "font/woff",
    "woff2": "font/woff2",
    "ttf": "font/ttf",
    "otf": "font/otf",
    "wasm": "application/wasm",
    "gz": "application/octet-stream",
    "bin": "application/octet-stream",
    "onnx": "application/octet-stream",
    "mp3": "audio/mpeg",
    "m4a": "audio/mp4",
    "aac": "audio/aac",
    "wav": "audio/wav",
    "ogg": "audio/ogg",
    "opus": "audio/ogg",
    "flac": "audio/flac",
  ]

  /// MIME type for a file path or name (by extension, case-insensitive).
  public static func type(forPath path: String) -> String {
    let ext = (path as NSString).pathExtension.lowercased()
    return table[ext] ?? "application/octet-stream"
  }
}

/// A satisfiable inclusive byte range `start...end` of a file.
public struct CapacitorByteRange: Equatable, Sendable {
  public let start: Int64
  public let end: Int64
  public var length: Int64 { end - start + 1 }

  public init(start: Int64, end: Int64) {
    self.start = start
    self.end = end
  }
}

/// Parsed HTTP `Range` request header (RFC 9110 §14.2, first range only).
public enum CapacitorRangeRequest: Equatable, Sendable {
  case full
  case partial(CapacitorByteRange)
  case unsatisfiable

  public static func parse(_ header: String?, fileSize: Int64) -> CapacitorRangeRequest {
    guard let header = header?.trimmingCharacters(in: .whitespaces), !header.isEmpty else {
      return .full
    }
    guard header.lowercased().hasPrefix("bytes=") else { return .full }
    let spec =
      header.dropFirst("bytes=".count).split(separator: ",").first.map(String.init)?
      .trimmingCharacters(in: .whitespaces) ?? ""
    guard let dash = spec.firstIndex(of: "-") else { return .full }
    let startText = spec[spec.startIndex..<dash].trimmingCharacters(in: .whitespaces)
    let endText = spec[spec.index(after: dash)...].trimmingCharacters(in: .whitespaces)
    if startText.isEmpty {
      guard let suffix = Int64(endText), suffix > 0 else {
        return endText.isEmpty ? .full : .unsatisfiable
      }
      guard fileSize > 0 else { return .unsatisfiable }
      let start = max(0, fileSize - suffix)
      return .partial(CapacitorByteRange(start: start, end: fileSize - 1))
    }
    guard let start = Int64(startText), start >= 0 else { return .full }
    guard start < fileSize else { return .unsatisfiable }
    var end = fileSize - 1
    if !endText.isEmpty {
      guard let requested = Int64(endText) else { return .full }
      guard requested >= start else { return .unsatisfiable }
      end = min(requested, fileSize - 1)
    }
    return .partial(CapacitorByteRange(start: start, end: end))
  }
}

/// What a `capacitor://localhost/...` request refers to.
public enum CapacitorRoute: Equatable, Sendable {
  /// A bundled web asset path relative to the `www` root (e.g. `index.html`, `assets/index.js`).
  case asset(String)
  /// An absolute local sandbox path (`/_capacitor_file_<path>`).
  case file(String)
  /// Unsupported / malformed / path-traversal request.
  case invalid(String)

  public static func resolve(_ url: URL) -> CapacitorRoute {
    let rawPath = rawPercentEncodedPath(url)
    if rawPath.hasPrefix(CapacitorServer.filePrefix) {
      let encoded = String(rawPath.dropFirst(CapacitorServer.filePrefix.count))
      let decoded = CapacitorPath.lenientPercentDecode(encoded)
      guard decoded.hasPrefix("/"),
        !encoded.contains("\0"),
        !encoded.contains("\\"),
        !decoded.contains("\0"),
        !decoded.contains("\\"),
        !decoded.split(separator: "/").contains("..")
      else { return .invalid("path traversal") }
      return .file(CapacitorPath.resolveServedFilePath(decoded))
    }
    if rawPath.hasPrefix(CapacitorServer.contentPrefix) {
      return .invalid("content:// URIs are Android-only")
    }
    var relative = CapacitorPath.lenientPercentDecode(rawPath)
    while relative.hasPrefix("/") { relative.removeFirst() }
    if relative.isEmpty { relative = "index.html" }
    if rawPath.contains("\0") || rawPath.contains("\\")
      || relative.contains("\0") || relative.contains("\\")
      || relative.split(separator: "/").contains(where: { $0 == ".." })
    {
      return .invalid("path traversal")
    }
    return .asset(relative)
  }

  static func rawPercentEncodedPath(_ url: URL) -> String {
    if let components = URLComponents(url: url, resolvingAgainstBaseURL: false) {
      return components.percentEncodedPath
    }
    var rest = url.absoluteString
    if let schemeEnd = rest.range(of: "://") {
      rest = String(rest[schemeEnd.upperBound...])
      rest = rest.firstIndex(of: "/").map { String(rest[$0...]) } ?? "/"
    }
    if let hash = rest.firstIndex(of: "#") { rest = String(rest[..<hash]) }
    if let q = rest.firstIndex(of: "?") { rest = String(rest[..<q]) }
    return rest
  }
}

/// Finds bundled `www` assets regardless of how the app bundle structures its resources.
public struct CapacitorWebAssetResolver: Sendable {
  public let roots: [URL]
  private let flatFallbackBundles: [URL]

  public init(roots: [URL], flatFallbackBundles: [URL] = []) {
    self.roots = roots
    self.flatFallbackBundles = flatFallbackBundles
  }

  public init(bundles: [Bundle]) {
    var roots: [URL] = []
    var flat: [URL] = []
    let fm = FileManager.default
    for bundle in bundles {
      guard let base = bundle.resourceURL else { continue }
      for sub in ["www", "Resources/www", "public"] {
        let dir = base.appendingPathComponent(sub, isDirectory: true)
        if fm.fileExists(atPath: dir.appendingPathComponent("index.html").path),
          !roots.contains(dir)
        {
          roots.append(dir)
        }
      }
      if !flat.contains(base) { flat.append(base) }
    }
    self.init(roots: roots, flatFallbackBundles: flat)
  }

  /// Unconditionally denies sensitive app-bundle metadata and the injected native bridge script
  /// from being resolved as a web asset (by basename or path segment, case-insensitive).
  public static func isDeniedAssetPath(_ relativePath: String) -> Bool {
    if relativePath.contains("\0") || relativePath.contains("\\") {
      return true
    }
    let segments = relativePath.split(separator: "/").map { $0.lowercased() }
    if segments.contains("..") { return true }
    for seg in segments {
      if seg == "native-bridge.js"
        || seg == "pkginfo"
        || seg == "_codesignature"
        || seg == "embedded.mobileprovision"
        || seg.hasSuffix(".plist")
      {
        return true
      }
    }
    let name = (relativePath as NSString).lastPathComponent.lowercased()
    return name == "native-bridge.js"
      || name == "pkginfo"
      || name == "_codesignature"
      || name == "embedded.mobileprovision"
      || name.hasSuffix(".plist")
  }

  public func url(for relativePath: String) -> URL? {
    guard !relativePath.isEmpty, !Self.isDeniedAssetPath(relativePath) else { return nil }
    let fm = FileManager.default
    var isDir: ObjCBool = false
    if !roots.isEmpty {
      for root in roots {
        let candidate = root.appendingPathComponent(relativePath)
        if fm.fileExists(atPath: candidate.path, isDirectory: &isDir), !isDir.boolValue {
          guard let canonicalRoot = MiniBookFilesystem.canonicalPath(of: root),
            let canonicalCandidate = MiniBookFilesystem.canonicalPath(of: candidate),
            MiniBookFilesystem.isEqualOrDescendant(
              canonicalCandidate, of: canonicalRoot, caseInsensitive: false),
            !Self.isDeniedAssetPath((canonicalCandidate as NSString).lastPathComponent),
            !Self.isDeniedAssetPath(String(canonicalCandidate.dropFirst(canonicalRoot.count)))
          else {
            continue
          }
          return URL(fileURLWithPath: canonicalCandidate)
        }
      }
      return nil
    }
    // Flat bundle fallback is restricted strictly to test/bundle layouts with no structured `www`
    // root.
    let name = (relativePath as NSString).lastPathComponent
    guard !Self.isDeniedAssetPath(name) else { return nil }
    for base in flatFallbackBundles {
      for candidate in [
        base.appendingPathComponent(relativePath), base.appendingPathComponent(name),
      ] {
        if fm.fileExists(atPath: candidate.path, isDirectory: &isDir), !isDir.boolValue {
          guard let canonicalBase = MiniBookFilesystem.canonicalPath(of: base),
            let canonicalCandidate = MiniBookFilesystem.canonicalPath(of: candidate),
            MiniBookFilesystem.isEqualOrDescendant(
              canonicalCandidate, of: canonicalBase, caseInsensitive: false),
            !Self.isDeniedAssetPath((canonicalCandidate as NSString).lastPathComponent)
          else {
            continue
          }
          let relInsideBase = String(canonicalCandidate.dropFirst(canonicalBase.count))
          if Self.isDeniedAssetPath(relInsideBase) { continue }
          return URL(fileURLWithPath: canonicalCandidate)
        }
      }
    }
    return nil
  }

  /// Resolves an asset with SPA fallback: extension-less unknown routes serve `index.html`.
  public func resolve(_ relativePath: String) -> URL? {
    if Self.isDeniedAssetPath(relativePath) { return nil }
    if let url = url(for: relativePath) { return url }
    if (relativePath as NSString).pathExtension.isEmpty { return url(for: "index.html") }
    return nil
  }

  /// `native-bridge.js` shipped next to (or inside) the `www` root.
  public func nativeBridgeURL() -> URL? {
    let fm = FileManager.default
    var candidates: [URL] = []
    for root in roots {
      candidates.append(root.deletingLastPathComponent().appendingPathComponent("native-bridge.js"))
      candidates.append(root.appendingPathComponent("native-bridge.js"))
    }
    for base in flatFallbackBundles {
      candidates.append(base.appendingPathComponent("native-bridge.js"))
      candidates.append(base.appendingPathComponent("Resources/native-bridge.js"))
    }
    return candidates.first { fm.fileExists(atPath: $0.path) }
  }
}

/// Converts between JS-facing `file://` URIs / absolute paths and local file URLs, rebasing stale
/// iOS app-container UUIDs onto the active `MiniBookData` / `Caches` roots.
public enum CapacitorPath {
  public static let dataRootName = "MiniBookData"
  static let containerMarker = "/Containers/Data/Application/"

  private final class RootRegistry: @unchecked Sendable {
    let lock = NSLock()
    var dataRoots: [String] = []
    var cacheRoots: [String] = []
    var booksRoots: [String] = []
  }
  private static let registry = RootRegistry()

  public static func registerRoots(dataRoot: URL, cacheRoot: URL? = nil, booksRoot: URL? = nil) {
    let dPath = dataRoot.standardizedFileURL.path
    let cPath = cacheRoot?.standardizedFileURL.path
    let bPath = booksRoot?.standardizedFileURL.path
    registry.lock.lock()
    defer { registry.lock.unlock() }
    registry.dataRoots.removeAll { $0 == dPath }
    registry.dataRoots.insert(dPath, at: 0)
    if registry.dataRoots.count > 8 { registry.dataRoots.removeLast() }
    if let cPath {
      registry.cacheRoots.removeAll { $0 == cPath }
      registry.cacheRoots.insert(cPath, at: 0)
      if registry.cacheRoots.count > 8 { registry.cacheRoots.removeLast() }
    }
    if let bPath {
      registry.booksRoots.removeAll { $0 == bPath }
      registry.booksRoots.insert(bPath, at: 0)
      if registry.booksRoots.count > 8 { registry.booksRoots.removeLast() }
    }
  }

  public static var registeredAllowedRoots: [String] {
    registry.lock.lock()
    defer { registry.lock.unlock() }
    return registry.dataRoots + registry.booksRoots + registry.cacheRoots
  }

  static var registeredDataRoots: [String] {
    registry.lock.lock()
    defer { registry.lock.unlock() }
    return registry.dataRoots
  }

  public static func lenientPercentDecode(_ s: String) -> String {
    guard s.contains("%") else { return s }
    let bytes = Array(s.utf8)
    var out: [UInt8] = []
    out.reserveCapacity(bytes.count)
    func hex(_ b: UInt8) -> UInt8? {
      switch b {
      case 0x30...0x39: return b - 0x30
      case 0x41...0x46: return b - 0x41 + 10
      case 0x61...0x66: return b - 0x61 + 10
      default: return nil
      }
    }
    var i = 0
    while i < bytes.count {
      if bytes[i] == 0x25, i + 2 < bytes.count, let hi = hex(bytes[i + 1]),
        let lo = hex(bytes[i + 2])
      {
        out.append(hi << 4 | lo)
        i += 3
      } else {
        out.append(bytes[i])
        i += 1
      }
    }
    return String(decoding: out, as: UTF8.self)
  }

  public static func fileURI(_ url: URL) -> String {
    "file://" + url.standardizedFileURL.path
  }

  public static func rebaseSandboxPath(_ path: String, dataRoot: URL? = nil) -> String {
    let fm = FileManager.default
    guard path.hasPrefix("/"), !fm.fileExists(atPath: path) else { return path }
    var candidates: [(String, String)] = []
    func appendCandidate(_ root: String, _ suffix: Substring, staleRoot: String) {
      var base = root
      while base.count > 1, base.hasSuffix("/") { base.removeLast() }
      let candidate = base + suffix
      guard candidate != path, base != staleRoot, !fm.fileExists(atPath: staleRoot),
        !candidates.contains(where: { $0.0 == candidate })
      else { return }
      candidates.append((candidate, base))
    }
    let marker = "/" + dataRootName
    var searchStart = path.startIndex
    while let r = path.range(of: marker, range: searchStart..<path.endIndex) {
      let suffix = path[r.upperBound...]
      if suffix.isEmpty || suffix.hasPrefix("/") {
        let staleRoot = String(path[..<r.upperBound])
        var roots: [String] = []
        if let dataRoot { roots.append(dataRoot.standardizedFileURL.path) }
        roots += registeredDataRoots
        if let def = try? MiniBookFilesystem.defaultDataRoot() {
          roots.append(def.standardizedFileURL.path)
        }
        for root in roots { appendCandidate(root, suffix, staleRoot: staleRoot) }
        break
      }
      searchStart = r.upperBound
    }
    if let r = path.range(of: containerMarker) {
      let afterUUID = path[r.upperBound...]
      if let slash = afterUUID.firstIndex(of: "/") {
        let staleRoot = String(path[..<slash])
        let home = (NSHomeDirectory() as NSString).standardizingPath
        if home.contains(containerMarker) || fm.fileExists(atPath: home) {
          appendCandidate(home, afterUUID[slash...], staleRoot: staleRoot)
        }
      }
    }
    for (candidate, _) in candidates where fm.fileExists(atPath: candidate) {
      return candidate
    }
    for (candidate, currentRoot) in candidates where fm.fileExists(atPath: currentRoot) {
      return candidate
    }
    return path
  }

  public static func localPath(_ raw: String, dataRoot: URL? = nil) -> String? {
    var path = raw
    if path.lowercased().hasPrefix("file://") {
      path = String(path.dropFirst("file://".count))
      if !path.hasPrefix("/"), let slash = path.firstIndex(of: "/") {
        path = String(path[slash...])
      }
    } else if path.lowercased().hasPrefix("file:/") {
      path = String(path.dropFirst("file:".count))
    }
    guard path.hasPrefix("/") else { return nil }
    let fm = FileManager.default
    if fm.fileExists(atPath: path) { return path }
    if path.contains("%"), let decoded = path.removingPercentEncoding, decoded != path {
      func parent(_ p: String) -> String { (p as NSString).deletingLastPathComponent }
      let decodedExists = fm.fileExists(atPath: decoded)
      let onlyDecodedParentExists =
        !fm.fileExists(atPath: parent(path)) && fm.fileExists(atPath: parent(decoded))
      if decodedExists || onlyDecodedParentExists {
        return decoded
      }
      let rebasedDecoded = rebaseSandboxPath(decoded, dataRoot: dataRoot)
      if rebasedDecoded != decoded, fm.fileExists(atPath: rebasedDecoded) {
        return rebasedDecoded
      }
    }
    return rebaseSandboxPath(path, dataRoot: dataRoot)
  }

  public static func resolveServedFilePath(_ decoded: String, dataRoot: URL? = nil) -> String {
    let fm = FileManager.default
    if fm.fileExists(atPath: decoded) { return decoded }
    return rebaseSandboxPath(decoded, dataRoot: dataRoot)
  }
}
