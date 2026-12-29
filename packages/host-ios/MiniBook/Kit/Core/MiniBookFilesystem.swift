import CryptoKit
import Darwin
import Foundation

/// Canonicalized native filesystem for MiniBook (`<Application Support>/MiniBookData` + `<Caches>/speech`).
///
/// Enforces ARCHITECTURE.md §3.2, §3.3, §7.2, and §13:
/// - All paths are canonicalized (including symlink resolution) and jailed strictly inside
///   `MiniBookData/` or `speechCacheRoot/`. Any traversal (`..`, symlinks, null bytes, outside
///   sandbox paths) is rejected with `invalid-argument`.
/// - `read(path:offset:length:)` uses `FileHandle` (`seek` + `read(upToCount:)`) bounded strictly
///   to `<= 1 MiB` (`1_048_576` bytes) per call, transferring only the requested slice.
/// - `writeAtomic` writes to a sibling `.tmp` file, calls `fsync` (`FileHandle.synchronize()`), and
///   atomically replaces the target via POSIX `rename(2)`.
public final class MiniBookFilesystem: @unchecked Sendable {
  /// Hard per-call cap for `fs.read` (`1 MiB`, ARCHITECTURE.md §3.2).
  public static let maxReadLength = 1_048_576
  /// Default LRU cap for `<Caches>/speech` (`200 MB`, ARCHITECTURE.md §7.2).
  public static let defaultSpeechCacheMaxBytes: Int64 = 200 * 1024 * 1024
  /// Virtual path prefix mapping to `booksRoot` (`<Documents>/` visible in iOS Files app).
  public static let userBooksPrefix = "userbooks"

  public let dataRoot: URL
  public let booksRoot: URL
  public let speechCacheRoot: URL
  private let canonicalDataRootPath: String
  private let canonicalBooksRootPath: String
  private let canonicalCacheRootPath: String
  private let fm = FileManager.default
  private let pathLocksGuard = NSLock()
  private var pathLocks: [String: NSRecursiveLock] = [:]

  public static func defaultDataRoot() throws -> URL {
    let support = try FileManager.default.url(
      for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
    return support.appendingPathComponent(CapacitorPath.dataRootName, isDirectory: true)
  }

  public static func defaultBooksRoot() throws -> URL {
    return try FileManager.default.url(
      for: .documentDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
  }

  public static func defaultSpeechCacheRoot() throws -> URL {
    let caches = try FileManager.default.url(
      for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
    return caches.appendingPathComponent("speech", isDirectory: true)
  }

  public init(dataRoot: URL? = nil, speechCacheRoot: URL? = nil, booksRoot: URL? = nil) throws {
    let dRoot = try dataRoot ?? MiniBookFilesystem.defaultDataRoot()
    let bRoot: URL
    if let booksRoot {
      bRoot = booksRoot
    } else if dataRoot == nil {
      bRoot = try MiniBookFilesystem.defaultBooksRoot()
    } else {
      bRoot = dRoot.deletingLastPathComponent().appendingPathComponent(
        "Documents", isDirectory: true)
    }
    let cRoot = try speechCacheRoot ?? MiniBookFilesystem.defaultSpeechCacheRoot()
    try FileManager.default.createDirectory(at: dRoot, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(
      at: dRoot.appendingPathComponent("books", isDirectory: true),
      withIntermediateDirectories: true)
    try FileManager.default.createDirectory(
      at: dRoot.appendingPathComponent("tmp", isDirectory: true),
      withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: bRoot, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: cRoot, withIntermediateDirectories: true)

    var mutableData = dRoot
    var mutableBooks = bRoot
    var values = URLResourceValues()
    values.isExcludedFromBackup = false
    try? mutableData.setResourceValues(values)
    try? mutableBooks.setResourceValues(values)

    guard let canonData = MiniBookFilesystem.canonicalPath(of: dRoot),
      let canonBooks = MiniBookFilesystem.canonicalPath(of: bRoot),
      let canonCache = MiniBookFilesystem.canonicalPath(of: cRoot)
    else {
      throw CapacitorPluginError("Failed to canonicalize sandbox roots", code: "invalid-argument")
    }
    self.dataRoot = URL(fileURLWithPath: canonData, isDirectory: true)
    self.booksRoot = URL(fileURLWithPath: canonBooks, isDirectory: true)
    self.speechCacheRoot = URL(fileURLWithPath: canonCache, isDirectory: true)
    self.canonicalDataRootPath = canonData
    self.canonicalBooksRootPath = canonBooks
    self.canonicalCacheRootPath = canonCache
    CapacitorPath.registerRoots(
      dataRoot: self.dataRoot, cacheRoot: self.speechCacheRoot, booksRoot: self.booksRoot)
  }

  // MARK: - Canonical path jail

  /// Resolves symlinks via POSIX `Darwin.realpath` on the nearest existing ancestor (also following
  /// dangling symlinks via `lstat`/`readlink` up to 40 hops) and re-appends non-existent trailing
  /// path components. Returns `nil` if the path contains NUL bytes or exceeds 40 symlink hops.
  public static func canonicalPath(of url: URL) -> String? {
    let initial = url.standardizedFileURL
    guard !initial.path.contains("\0") else { return nil }
    let maxSymlinkHops = 40
    var current = initial
    var trailing: [String] = []
    var hops = 0

    while true {
      if let resolved = realPathString(current.path) {
        var result = URL(fileURLWithPath: resolved)
        for component in trailing.reversed() {
          result.appendPathComponent(component)
        }
        return normalizeTrailingSlash(result.standardizedFileURL.path)
      }
      if let linkDest = readSymlinkDestination(current.path) {
        hops += 1
        if hops > maxSymlinkHops || linkDest.isEmpty { return nil }
        let parentPath =
          realPathString(current.deletingLastPathComponent().path)
          ?? current.deletingLastPathComponent().path
        let parentDir = URL(fileURLWithPath: parentPath, isDirectory: true)
        var target =
          linkDest.hasPrefix("/")
          ? URL(fileURLWithPath: linkDest)
          : URL(fileURLWithPath: linkDest, relativeTo: parentDir)
        for component in trailing.reversed() {
          target.appendPathComponent(component)
        }
        current = target.standardizedFileURL
        trailing.removeAll()
        continue
      }
      let parent = current.deletingLastPathComponent()
      if parent.path == current.path {
        var result = current
        for component in trailing.reversed() {
          result.appendPathComponent(component)
        }
        return normalizeTrailingSlash(result.standardizedFileURL.path)
      }
      trailing.append(current.lastPathComponent)
      current = parent
    }
  }

  /// Resolves symlinks via POSIX `Darwin.realpath` + `lstat`/`readlink` (up to 40 hops). Returns an
  /// empty string on unresolvable symlink loops so containment checks fail closed.
  public static func canonicalizePath(_ url: URL) -> String {
    canonicalPath(of: url) ?? ""
  }

  private static func normalizeTrailingSlash(_ raw: String) -> String {
    var path = raw
    while path.count > 1, path.hasSuffix("/") { path.removeLast() }
    return path
  }

  private static func realPathString(_ path: String) -> String? {
    guard let resolved = path.withCString({ Darwin.realpath($0, nil) }) else {
      return nil
    }
    defer { Darwin.free(resolved) }
    return String(cString: resolved)
  }

  private static func readSymlinkDestination(_ path: String) -> String? {
    var st = Darwin.stat()
    let rc = path.withCString { Darwin.lstat($0, &st) }
    guard rc == 0, (st.st_mode & S_IFMT) == S_IFLNK else { return nil }
    var bufSize = max(Int(st.st_size) + 1, Int(PATH_MAX))
    for _ in 0..<4 {
      var buf = [CChar](repeating: 0, count: bufSize)
      let n = path.withCString { cPath in
        buf.withUnsafeMutableBufferPointer { ptr in
          Darwin.readlink(cPath, ptr.baseAddress, ptr.count - 1)
        }
      }
      if n < 0 { return nil }
      if n < bufSize - 1 {
        buf[n] = 0
        return String(cString: buf)
      }
      bufSize *= 2
    }
    return nil
  }

  /// Returns `true` if `raw` (or its percent-decoded / lenient-percent-decoded forms) contains NUL
  /// bytes, backslash separators, or `..` path segments.
  public static func hasUnsafePathSyntax(_ raw: String) -> Bool {
    if containsUnsafeSyntax(raw) { return true }
    if raw.contains("%") {
      if let decoded = raw.removingPercentEncoding, decoded != raw, containsUnsafeSyntax(decoded) {
        return true
      }
      let lenient = CapacitorPath.lenientPercentDecode(raw)
      if lenient != raw, containsUnsafeSyntax(lenient) {
        return true
      }
    }
    return false
  }

  private static func containsUnsafeSyntax(_ value: String) -> Bool {
    if value.contains("\0") || value.contains("\\") {
      return true
    }
    var inspect = value
    let lower = inspect.lowercased()
    if lower.hasPrefix("file://") {
      inspect = String(inspect.dropFirst("file://".count))
    } else if lower.hasPrefix("file:") {
      inspect = String(inspect.dropFirst("file:".count))
    }
    return inspect.split(separator: "/").contains("..")
  }

  public static func isEqualOrDescendant(
    _ path: String, of root: String, caseInsensitive: Bool
  ) -> Bool {
    var p = caseInsensitive ? path.lowercased() : path
    var r = caseInsensitive ? root.lowercased() : root
    while p.count > 1, p.hasSuffix("/") { p.removeLast() }
    while r.count > 1, r.hasSuffix("/") { r.removeLast() }
    if p == r { return true }
    if r == "/" { return p.hasPrefix("/") }
    return p.hasPrefix(r + "/")
  }

  /// Protected `VibeOTA` roots (`<dataRoot.parent>/VibeOTA` and `<Application Support>/VibeOTA`).
  public static func deniedOtaRoots(dataRoot: URL?) -> [URL] {
    let fm = FileManager.default
    var denied: [URL] = []
    if let dataRoot {
      denied.append(
        dataRoot.standardizedFileURL
          .deletingLastPathComponent()
          .appendingPathComponent("VibeOTA", isDirectory: true)
      )
    }
    if let defRoot = try? defaultDataRoot() {
      let sibling = defRoot.standardizedFileURL
        .deletingLastPathComponent()
        .appendingPathComponent("VibeOTA", isDirectory: true)
      if !denied.contains(sibling) { denied.append(sibling) }
    }
    if let appSupport = try? fm.url(
      for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: false)
    {
      let appSupportOta = appSupport.appendingPathComponent("VibeOTA", isDirectory: true)
      if !denied.contains(appSupportOta) { denied.append(appSupportOta) }
    }
    return denied
  }

  /// Returns `true` when `canonicalPath` equals or descends from a protected `VibeOTA` root or
  /// contains a `VibeOTA` path component (case-insensitive).
  public static func isInsideVibeOTA(_ canonicalPath: String, dataRoot: URL? = nil) -> Bool {
    if canonicalPath.split(separator: "/").contains(where: { $0.lowercased() == "vibeota" }) {
      return true
    }
    for deniedRoot in deniedOtaRoots(dataRoot: dataRoot) {
      guard let canonicalDenied = Self.canonicalPath(of: deniedRoot) else { continue }
      if isEqualOrDescendant(canonicalPath, of: canonicalDenied, caseInsensitive: true) {
        return true
      }
    }
    return false
  }

  /// Protected `Library/Preferences` roots.
  public static func deniedPreferencesRoots(dataRoot: URL?) -> [URL] {
    let fm = FileManager.default
    var denied: [URL] = []
    if let library = try? fm.url(
      for: .libraryDirectory, in: .userDomainMask, appropriateFor: nil, create: false)
    {
      denied.append(library.appendingPathComponent("Preferences", isDirectory: true))
    }
    let homePrefs = URL(fileURLWithPath: NSHomeDirectory(), isDirectory: true)
      .appendingPathComponent("Library/Preferences", isDirectory: true)
    if !denied.contains(homePrefs) { denied.append(homePrefs) }
    if let dataRoot {
      let parent = dataRoot.standardizedFileURL.deletingLastPathComponent()
      let grandParent = parent.deletingLastPathComponent()
      let siblingLibPrefs = grandParent.appendingPathComponent("Preferences", isDirectory: true)
      if grandParent.lastPathComponent.lowercased() == "library",
        !denied.contains(siblingLibPrefs)
      {
        denied.append(siblingLibPrefs)
      }
      let localLibPrefs = parent.appendingPathComponent("Library/Preferences", isDirectory: true)
      if !denied.contains(localLibPrefs) { denied.append(localLibPrefs) }
    }
    return denied
  }

  /// Returns `true` when `canonicalPath` equals or descends from `Library/Preferences`
  /// (case-insensitive).
  public static func isInsideLibraryPreferences(_ canonicalPath: String, dataRoot: URL? = nil)
    -> Bool
  {
    let parts = canonicalPath.split(separator: "/").map { $0.lowercased() }
    if parts.count >= 2 {
      for i in 0..<(parts.count - 1)
      where parts[i] == "library" && parts[i + 1] == "preferences" {
        return true
      }
    }
    for deniedRoot in deniedPreferencesRoots(dataRoot: dataRoot) {
      guard let canonicalDenied = Self.canonicalPath(of: deniedRoot) else { continue }
      if isEqualOrDescendant(canonicalPath, of: canonicalDenied, caseInsensitive: true) {
        return true
      }
    }
    return false
  }

  /// Resolves `rawPath` and asserts it stays inside `dataRoot`, `booksRoot`, or `speechCacheRoot`
  /// while unconditionally denying `VibeOTA`, `Library/Preferences`, unsafe path syntax, and
  /// dangling/escaping symlinks. When `allowRootItself` is `false`, roots themselves are rejected
  /// (e.g. for `writeAtomic` or `remove`).
  public func resolveJailed(_ rawPath: String, allowRootItself: Bool = false) throws -> URL {
    if rawPath.contains("\0") {
      throw CapacitorPluginError("Null byte in path", code: "invalid-argument")
    }
    let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty || trimmed == "." {
      if allowRootItself { return dataRoot }
      throw CapacitorPluginError("Path is required", code: "invalid-argument")
    }

    if Self.hasUnsafePathSyntax(rawPath) || Self.hasUnsafePathSyntax(trimmed) {
      throw CapacitorPluginError(
        "Path traversal is not allowed: \(rawPath)", code: "invalid-argument")
    }

    let candidateURL: URL
    if trimmed.hasPrefix("/") || trimmed.lowercased().hasPrefix("file:") {
      guard let local = CapacitorPath.localPath(trimmed, dataRoot: dataRoot) else {
        throw CapacitorPluginError("Invalid path: \(rawPath)", code: "invalid-argument")
      }
      if Self.hasUnsafePathSyntax(local) {
        throw CapacitorPluginError(
          "Path traversal is not allowed: \(rawPath)", code: "invalid-argument")
      }
      candidateURL = URL(fileURLWithPath: local)
    } else if trimmed.contains("://") {
      throw CapacitorPluginError("Unsupported URI scheme: \(rawPath)", code: "invalid-argument")
    } else {
      var rel = trimmed
      while rel.hasPrefix("./") { rel.removeFirst(2) }
      while rel.hasPrefix("/") { rel.removeFirst() }
      if rel.isEmpty {
        if allowRootItself { return dataRoot }
        throw CapacitorPluginError("Path is required", code: "invalid-argument")
      }
      if Self.hasUnsafePathSyntax(rel) {
        throw CapacitorPluginError(
          "Path traversal is not allowed: \(rawPath)", code: "invalid-argument")
      }
      if rel == Self.userBooksPrefix {
        if allowRootItself { return booksRoot }
        throw CapacitorPluginError(
          "Cannot target userbooks root directly: \(rawPath)", code: "invalid-argument")
      } else if rel.hasPrefix(Self.userBooksPrefix + "/") {
        let sub = String(rel.dropFirst((Self.userBooksPrefix + "/").count))
        if sub.isEmpty {
          if allowRootItself { return booksRoot }
          throw CapacitorPluginError(
            "Cannot target userbooks root directly: \(rawPath)", code: "invalid-argument")
        }
        candidateURL = booksRoot.appendingPathComponent(sub)
      } else {
        candidateURL = dataRoot.appendingPathComponent(rel)
      }
    }

    guard let canonical = MiniBookFilesystem.canonicalPath(of: candidateURL) else {
      throw CapacitorPluginError(
        "Path traversal is not allowed: \(rawPath)", code: "invalid-argument")
    }
    if Self.isInsideVibeOTA(canonical, dataRoot: dataRoot)
      || Self.isInsideLibraryPreferences(canonical, dataRoot: dataRoot)
    {
      throw CapacitorPluginError(
        "Access to protected directory is not allowed: \(rawPath)", code: "invalid-argument")
    }
    let inData =
      (allowRootItself && canonical == canonicalDataRootPath)
      || canonical.hasPrefix(canonicalDataRootPath + "/")
    let inBooks =
      (allowRootItself && canonical == canonicalBooksRootPath)
      || canonical.hasPrefix(canonicalBooksRootPath + "/")
    let inCache =
      (allowRootItself && canonical == canonicalCacheRootPath)
      || canonical.hasPrefix(canonicalCacheRootPath + "/")
    guard inData || inBooks || inCache else {
      throw CapacitorPluginError(
        "Path escapes MiniBook sandbox: \(rawPath)", code: "invalid-argument")
    }
    return URL(fileURLWithPath: canonical)
  }

  /// Validates and canonicalizes an absolute path (for `/_capacitor_file_`) against `dataRoot`,
  /// `booksRoot`, and `speechCacheRoot`, rejecting unsafe syntax, symlink escapes/loops, `VibeOTA`,
  /// and `Library/Preferences`. Returns the verified canonical path or `nil`.
  public func canonicalAllowedServedPath(_ path: String) -> String? {
    guard !path.isEmpty, path.hasPrefix("/"),
      !Self.hasUnsafePathSyntax(path)
    else {
      return nil
    }
    let rebased = CapacitorPath.resolveServedFilePath(path, dataRoot: dataRoot)
    guard rebased.hasPrefix("/"), !Self.hasUnsafePathSyntax(rebased) else {
      return nil
    }
    guard let canonical = MiniBookFilesystem.canonicalPath(of: URL(fileURLWithPath: rebased)) else {
      return nil
    }
    if Self.isInsideVibeOTA(canonical, dataRoot: dataRoot)
      || Self.isInsideLibraryPreferences(canonical, dataRoot: dataRoot)
    {
      return nil
    }
    let permitted =
      canonical.hasPrefix(canonicalDataRootPath + "/")
      || canonical.hasPrefix(canonicalBooksRootPath + "/")
      || canonical.hasPrefix(canonicalCacheRootPath + "/")
    return permitted ? canonical : nil
  }

  /// Checks whether an absolute path (for `/_capacitor_file_`) is inside `dataRoot`, `booksRoot`,
  /// or `speechCacheRoot`.
  public func isAllowedServedPath(_ path: String) -> Bool {
    canonicalAllowedServedPath(path) != nil
  }

  /// Relative path inside `dataRoot` (or `"userbooks/<subpath>"` inside `booksRoot`), else standardized absolute path.
  public func relativeOrAbsolutePath(_ url: URL) -> String {
    let canonical = MiniBookFilesystem.canonicalizePath(url)
    let dataPrefix = canonicalDataRootPath + "/"
    if canonical.hasPrefix(dataPrefix) {
      return String(canonical.dropFirst(dataPrefix.count))
    }
    let booksPrefix = canonicalBooksRootPath + "/"
    if canonical.hasPrefix(booksPrefix) {
      return Self.userBooksPrefix + "/" + String(canonical.dropFirst(booksPrefix.count))
    }
    return canonical
  }

  // MARK: - Per-path / per-book lock table

  private func lockKey(forCanonicalPath canonicalPath: String) -> String {
    let booksPrefix = canonicalDataRootPath + "/books/"
    if canonicalPath.hasPrefix(booksPrefix) {
      let rest = canonicalPath.dropFirst(booksPrefix.count)
      if let firstSlash = rest.firstIndex(of: "/") {
        let bookId = String(rest[..<firstSlash])
        if !bookId.isEmpty {
          return booksPrefix + bookId
        }
      } else if !rest.isEmpty {
        return booksPrefix + String(rest)
      }
    }
    return canonicalPath
  }

  private func pathLock(forCanonicalPath canonicalPath: String) -> NSRecursiveLock {
    let key = lockKey(forCanonicalPath: canonicalPath)
    pathLocksGuard.lock()
    defer { pathLocksGuard.unlock() }
    if let existing = pathLocks[key] {
      return existing
    }
    let created = NSRecursiveLock()
    pathLocks[key] = created
    return created
  }

  private func withCanonicalPathLock<T>(_ canonicalPath: String, _ body: () throws -> T) rethrows
    -> T
  {
    let lock = pathLock(forCanonicalPath: canonicalPath)
    lock.lock()
    defer { lock.unlock() }
    return try body()
  }

  /// Executes `body` while holding the shared reentrant lock for `path`. Paths at or beneath
  /// `books/<bookId>` share one per-book lock so recursive book removal (`books/<bookId>`) and
  /// `SpeechJournal` RMW on `books/<bookId>/state.json` serialize cleanly.
  public func withPathLock<T>(path: String, _ body: () throws -> T) throws -> T {
    let target = try resolveJailed(path, allowRootItself: true)
    return try withCanonicalPathLock(target.path, body)
  }

  // MARK: - Bounded FileHandle reads & atomic writes

  /// Bounded random-access read (`offset >= 0`, `0 <= length <= 1 MiB`) via `FileHandle`.
  public func readRange(path: String, offset: Int64, length: Int) throws -> Data {
    guard offset >= 0 else {
      throw CapacitorPluginError("Negative read offset: \(offset)", code: "invalid-argument")
    }
    guard length >= 0, length <= Self.maxReadLength else {
      throw CapacitorPluginError(
        "Read length \(length) out of bounds (0...\(Self.maxReadLength))",
        code: "invalid-argument")
    }
    let target = try resolveJailed(path, allowRootItself: false)
    return try withCanonicalPathLock(target.path) {
      var isDir: ObjCBool = false
      guard fm.fileExists(atPath: target.path, isDirectory: &isDir), !isDir.boolValue else {
        throw CapacitorPluginError("File not found: \(path)", code: "not-found")
      }
      if length == 0 { return Data() }
      let handle = try FileHandle(forReadingFrom: target)
      defer { try? handle.close() }
      let size = try handle.seekToEnd()
      let begin = UInt64(offset)
      if begin >= size { return Data() }
      try handle.seek(toOffset: begin)
      let toRead = Int(min(UInt64(length), size - begin))
      return try handle.read(upToCount: toRead) ?? Data()
    }
  }

  /// Full-file read inside the sandbox jail (for small JSON files like `state.json`).
  public func readAll(path: String) throws -> Data {
    let target = try resolveJailed(path, allowRootItself: false)
    return try withCanonicalPathLock(target.path) {
      var isDir: ObjCBool = false
      guard fm.fileExists(atPath: target.path, isDirectory: &isDir), !isDir.boolValue else {
        throw CapacitorPluginError("File not found: \(path)", code: "not-found")
      }
      return try Data(contentsOf: target)
    }
  }

  /// Atomic write: sibling `.tmp` -> write -> `fsync` (`synchronize()`) -> POSIX `rename(2)`.
  @discardableResult
  public func writeAtomic(path: String, data: Data) throws -> URL {
    let target = try resolveJailed(path, allowRootItself: false)
    return try withCanonicalPathLock(target.path) {
      let parent = target.deletingLastPathComponent()
      try fm.createDirectory(at: parent, withIntermediateDirectories: true)
      let tmpName = ".\(target.lastPathComponent).\(UUID().uuidString).tmp"
      let tmpURL = parent.appendingPathComponent(tmpName)
      guard fm.createFile(atPath: tmpURL.path, contents: nil) else {
        throw CapacitorPluginError(
          "Unable to create temporary file for \(path)", code: "invalid-argument")
      }
      do {
        let handle = try FileHandle(forWritingTo: tmpURL)
        do {
          if !data.isEmpty {
            try handle.write(contentsOf: data)
          }
          try handle.synchronize()
          try handle.close()
        } catch {
          try? handle.close()
          throw error
        }
        let rc = tmpURL.path.withCString { src in
          target.path.withCString { dst in
            Darwin.rename(src, dst)
          }
        }
        if rc != 0 {
          let code = errno
          throw CapacitorPluginError(
            "Atomic rename failed for \(path): \(String(cString: strerror(code)))",
            code: "invalid-argument")
        }
        return target
      } catch {
        try? fm.removeItem(at: tmpURL)
        throw error
      }
    }
  }

  /// Appends `data` to `path` (creates parent directories and the file if missing).
  @discardableResult
  public func append(path: String, data: Data) throws -> URL {
    let target = try resolveJailed(path, allowRootItself: false)
    return try withCanonicalPathLock(target.path) {
      let parent = target.deletingLastPathComponent()
      try fm.createDirectory(at: parent, withIntermediateDirectories: true)
      if !fm.fileExists(atPath: target.path) {
        guard fm.createFile(atPath: target.path, contents: data) else {
          throw CapacitorPluginError("Unable to create file \(path)", code: "invalid-argument")
        }
        return target
      }
      let handle = try FileHandle(forWritingTo: target)
      defer { try? handle.close() }
      try handle.seekToEnd()
      if !data.isEmpty {
        try handle.write(contentsOf: data)
      }
      return target
    }
  }

  public struct EntryInfo: Equatable, Sendable {
    public let name: String
    public let path: String
    public let isDirectory: Bool
    public let size: Int64
    public let mtimeMs: Int64

    public var jsonObject: [String: Any] {
      [
        "name": name,
        "path": path,
        "type": isDirectory ? "directory" : "file",
        "isDirectory": isDirectory,
        "size": size,
        "mtimeMs": mtimeMs,
      ]
    }
  }

  /// Lists direct children of `path` (missing directory returns empty list rather than failing).
  public func list(path: String) throws -> [EntryInfo] {
    let target = try resolveJailed(path, allowRootItself: true)
    var isDir: ObjCBool = false
    guard fm.fileExists(atPath: target.path, isDirectory: &isDir) else {
      return []
    }
    guard isDir.boolValue else {
      throw CapacitorPluginError("Not a directory: \(path)", code: "invalid-argument")
    }
    let keys: [URLResourceKey] = [
      .isDirectoryKey, .fileSizeKey, .contentModificationDateKey, .nameKey,
    ]
    let children = try fm.contentsOfDirectory(
      at: target, includingPropertiesForKeys: keys, options: [.skipsHiddenFiles])
    return children.sorted { $0.lastPathComponent < $1.lastPathComponent }.map { child in
      let values = try? child.resourceValues(forKeys: Set(keys))
      let dir = values?.isDirectory ?? false
      let name = values?.name ?? child.lastPathComponent
      let size = dir ? 0 : Int64(values?.fileSize ?? 0)
      let mtime = values?.contentModificationDate ?? Date(timeIntervalSince1970: 0)
      return EntryInfo(
        name: name,
        path: relativeOrAbsolutePath(child),
        isDirectory: dir,
        size: size,
        mtimeMs: Int64(mtime.timeIntervalSince1970 * 1000)
      )
    }
  }

  /// Removes a file or directory inside the sandbox (idempotent if already absent).
  public func remove(path: String) throws {
    let target = try resolveJailed(path, allowRootItself: false)
    try withCanonicalPathLock(target.path) {
      guard fm.fileExists(atPath: target.path) else { return }
      try fm.removeItem(at: target)
    }
  }

  /// File / directory metadata (`exists: false` when absent).
  public func stat(path: String) throws -> [String: Any] {
    let target = try resolveJailed(path, allowRootItself: true)
    return withCanonicalPathLock(target.path) {
      var isDir: ObjCBool = false
      guard fm.fileExists(atPath: target.path, isDirectory: &isDir),
        let attrs = try? fm.attributesOfItem(atPath: target.path)
      else {
        return ["exists": false, "size": 0, "isDirectory": false, "type": "missing", "mtimeMs": 0]
      }
      let size = isDir.boolValue ? 0 : ((attrs[.size] as? NSNumber)?.int64Value ?? 0)
      let mtime = (attrs[.modificationDate] as? Date) ?? Date(timeIntervalSince1970: 0)
      return [
        "exists": true,
        "size": size,
        "isDirectory": isDir.boolValue,
        "type": isDir.boolValue ? "directory" : "file",
        "mtimeMs": Int64(mtime.timeIntervalSince1970 * 1000),
      ]
    }
  }

  /// Whole-file `capacitor://localhost/_capacitor_file_...` URL for streamed `fetch(url)` (never Range).
  public func fileURLString(path: String) throws -> String {
    let target = try resolveJailed(path, allowRootItself: false)
    return CapacitorServer.convertFileSrc(target.path)
  }

  // MARK: - Import staging & adoption (`import.pick` / `import.adopt`)

  /// Copies an external / security-scoped URL into `MiniBookData/tmp/` and returns `(tempPath, name, size)`.
  public func stageImportedFile(from sourceURL: URL, preferredName: String? = nil) throws -> (
    tempPath: String, name: String, size: Int64
  ) {
    let rawName = preferredName ?? sourceURL.lastPathComponent
    let cleanName = Self.sanitizeFileName(rawName)
    let stagedName = "\(UUID().uuidString.lowercased())_\(cleanName)"
    let dest = dataRoot.appendingPathComponent("tmp", isDirectory: true)
      .appendingPathComponent(stagedName)
    try fm.createDirectory(at: dest.deletingLastPathComponent(), withIntermediateDirectories: true)

    let scoped = sourceURL.startAccessingSecurityScopedResource()
    defer { if scoped { sourceURL.stopAccessingSecurityScopedResource() } }

    var coordError: NSError?
    var copyResult: Result<Void, Error>?
    let coordinator = NSFileCoordinator(filePresenter: nil)
    coordinator.coordinate(readingItemAt: sourceURL, options: [], error: &coordError) { coordURL in
      copyResult = Result {
        if self.fm.fileExists(atPath: dest.path) {
          try self.fm.removeItem(at: dest)
        }
        try self.fm.copyItem(at: coordURL, to: dest)
      }
    }
    if let copyResult {
      try copyResult.get()
    } else if let coordError {
      throw CapacitorPluginError(coordError.localizedDescription, code: "not-found")
    }
    let attrs = try fm.attributesOfItem(atPath: dest.path)
    let size = (attrs[.size] as? NSNumber)?.int64Value ?? 0
    return (tempPath: relativeOrAbsolutePath(dest), name: cleanName, size: size)
  }

  /// Moves a staged `tempPath` (or legacy `books/<bookId>/book.<ext>`) into `booksRoot/<ReadableName>.<ext>`
  /// (`Files -> On My iPhone -> Books`) and returns `"userbooks/<ActualFileName>"`.
  public func adoptStagedBook(
    tempPath: String,
    bookId: String,
    ext: String,
    preferredFileName: String? = nil
  ) throws -> String {
    let cleanId = Self.validateSafeToken(bookId, label: "bookId")
    let cleanExt = Self.validateSafeExtension(ext)
    let staged = try resolveJailed(tempPath, allowRootItself: false)
    guard fm.fileExists(atPath: staged.path) else {
      throw CapacitorPluginError("Staged import file not found: \(tempPath)", code: "not-found")
    }
    try fm.createDirectory(at: booksRoot, withIntermediateDirectories: true)

    let stagedCanon = MiniBookFilesystem.canonicalizePath(staged)
    if stagedCanon.hasPrefix(canonicalBooksRootPath + "/") {
      // File already lives inside user-visible `booksRoot` (e.g. dropped into `Files -> On My iPhone -> Books`):
      // adopt it in place without renaming or duplicating it.
      return relativeOrAbsolutePath(staged)
    }

    let baseName = Self.buildReadableBookFileName(
      preferredName: preferredFileName, fallbackId: cleanId, ext: cleanExt)
    let suffix = cleanExt.isEmpty ? "" : ".\(cleanExt)"
    let stem =
      (!suffix.isEmpty && baseName.lowercased().hasSuffix(suffix.lowercased()))
      ? String(baseName.dropLast(suffix.count))
      : baseName

    var dest = booksRoot.appendingPathComponent(baseName)
    var counter = 2
    while fm.fileExists(atPath: dest.path),
      MiniBookFilesystem.canonicalizePath(dest) != stagedCanon
    {
      if Self.filesHaveIdenticalSHA256(staged, dest) {
        break
      }
      let candidateName = "\(stem) (\(counter))\(suffix)"
      dest = booksRoot.appendingPathComponent(candidateName)
      counter += 1
    }

    guard MiniBookFilesystem.canonicalizePath(dest).hasPrefix(canonicalBooksRootPath + "/") else {
      throw CapacitorPluginError("Adopted book path escapes booksRoot", code: "invalid-argument")
    }

    if MiniBookFilesystem.canonicalizePath(dest) != stagedCanon {
      if fm.fileExists(atPath: dest.path) {
        try fm.removeItem(at: dest)
      }
      try fm.moveItem(at: staged, to: dest)
    }
    return relativeOrAbsolutePath(dest)
  }

  /// Scans `booksRoot` (`<Documents>/`) for newly dropped-in ebook files that are not yet
  /// referenced in `library.json` or `books/*/index.json`, staging copies into `tmp/` for auto-import.
  public func scanUnadoptedUserBooks(
    seenSignatures: inout Set<String>
  ) -> [(tempPath: String, name: String, size: Int64)] {
    let keys: [URLResourceKey] = [
      .isRegularFileKey, .fileSizeKey, .contentModificationDateKey, .nameKey,
    ]
    guard
      let children = try? fm.contentsOfDirectory(
        at: booksRoot, includingPropertiesForKeys: keys, options: [.skipsHiddenFiles])
    else { return [] }

    let knownPaths = collectAdoptedUserBookPaths()
    var stagedOut: [(tempPath: String, name: String, size: Int64)] = []

    for child in children.sorted(by: { $0.lastPathComponent < $1.lastPathComponent }) {
      let vals = try? child.resourceValues(forKeys: Set(keys))
      guard vals?.isRegularFile == true else { continue }
      let name = vals?.name ?? child.lastPathComponent
      guard !name.hasPrefix("."), Self.isSupportedBookFileName(name) else { continue }
      let size = Int64(vals?.fileSize ?? 0)
      guard size > 0 else { continue }

      let virtualPath = Self.userBooksPrefix + "/" + name
      if knownPaths.contains(virtualPath) { continue }

      let mtimeMs = Int64(
        (vals?.contentModificationDate ?? .distantPast).timeIntervalSince1970 * 1000)
      let sig = "\(name):\(size):\(mtimeMs)"
      if !seenSignatures.insert(sig).inserted { continue }

      stagedOut.append((tempPath: virtualPath, name: name, size: size))
    }
    return stagedOut
  }

  private func collectAdoptedUserBookPaths() -> Set<String> {
    var known = Set<String>()
    let libURL = dataRoot.appendingPathComponent("library.json")
    if let data = try? Data(contentsOf: libURL),
      let arr = (try? JSONSerialization.jsonObject(with: data)) as? [[String: Any]]
    {
      for item in arr {
        if let bp = item["bookPath"] as? String, !bp.isEmpty {
          known.insert(bp)
        }
        if let aliases = item["aliasPaths"] as? [String] {
          for alias in aliases where !alias.isEmpty {
            known.insert(alias)
          }
        }
      }
    }
    let booksDir = dataRoot.appendingPathComponent("books", isDirectory: true)
    if let dirs = try? fm.contentsOfDirectory(
      at: booksDir, includingPropertiesForKeys: [.isDirectoryKey], options: [.skipsHiddenFiles])
    {
      for d in dirs {
        let idxURL = d.appendingPathComponent("index.json")
        if let data = try? Data(contentsOf: idxURL),
          let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        {
          if let bp = obj["bookPath"] as? String, !bp.isEmpty {
            known.insert(bp)
          }
          if let aliases = obj["aliasPaths"] as? [String] {
            for alias in aliases where !alias.isEmpty {
              known.insert(alias)
            }
          }
        }
      }
    }
    return known
  }

  private static func filesHaveIdenticalSHA256(_ a: URL, _ b: URL) -> Bool {
    guard
      let attrsA = try? FileManager.default.attributesOfItem(atPath: a.path),
      let attrsB = try? FileManager.default.attributesOfItem(atPath: b.path),
      let sizeA = (attrsA[.size] as? NSNumber)?.int64Value,
      let sizeB = (attrsB[.size] as? NSNumber)?.int64Value,
      sizeA == sizeB
    else { return false }
    guard let hashA = sha256File(a), let hashB = sha256File(b) else { return false }
    return hashA == hashB
  }

  private static func sha256File(_ url: URL) -> SHA256Digest? {
    guard let handle = try? FileHandle(forReadingFrom: url) else { return nil }
    defer { try? handle.close() }
    var hasher = SHA256()
    while let chunk = try? handle.read(upToCount: 65_536), !chunk.isEmpty {
      hasher.update(data: chunk)
    }
    return hasher.finalize()
  }

  public static func isSupportedBookFileName(_ name: String) -> Bool {
    let lower = name.lowercased()
    for suffix in [
      ".epub", ".azw3", ".azw", ".mobi", ".prc", ".fb2", ".fb2.zip", ".txt", ".md", ".markdown",
    ] {
      if lower.hasSuffix(suffix) { return true }
    }
    return false
  }

  public static func buildReadableBookFileName(
    preferredName: String?, fallbackId: String, ext: String
  ) -> String {
    let cleanExt = validateSafeExtension(ext)
    var raw = (preferredName ?? "").precomposedStringWithCanonicalMapping
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let lower = raw.lowercased()
    let suffix = cleanExt.isEmpty ? "" : ".\(cleanExt)"
    if !suffix.isEmpty, lower.hasSuffix(suffix) {
      raw = String(raw.dropLast(suffix.count))
    } else if lower.hasSuffix(".fb2.zip") {
      raw = String(raw.dropLast(8))
    } else if let dot = raw.lastIndex(of: "."), dot > raw.startIndex {
      let tail = raw[raw.index(after: dot)...].lowercased()
      if ["epub", "azw3", "azw", "mobi", "prc", "fb2", "txt", "md", "markdown"].contains(tail) {
        raw = String(raw[..<dot])
      }
    }

    let forbidden = Set<UnicodeScalar>("/\\:*?\"<>|\0".unicodeScalars)
    let allowedPunct = Set<UnicodeScalar>("._-()[]'’·—《》「」（），：、！!".unicodeScalars)
    var scalars: [UnicodeScalar] = []
    var lastWasSpace = false

    for sc in raw.unicodeScalars {
      if sc.value <= 0x1F || sc.value == 0x7F || forbidden.contains(sc) {
        if !lastWasSpace, !scalars.isEmpty {
          scalars.append(" ")
          lastWasSpace = true
        }
        continue
      }
      if CharacterSet.whitespacesAndNewlines.contains(sc) {
        if !lastWasSpace, !scalars.isEmpty {
          scalars.append(" ")
          lastWasSpace = true
        }
        continue
      }
      if CharacterSet.alphanumerics.contains(sc)
        || CharacterSet.nonBaseCharacters.contains(sc)
        || allowedPunct.contains(sc)
      {
        scalars.append(sc)
        lastWasSpace = false
      } else if !lastWasSpace, !scalars.isEmpty {
        scalars.append(" ")
        lastWasSpace = true
      }
    }

    var stem = String(String.UnicodeScalarView(scalars))
    while stem.contains("..") {
      stem = stem.replacingOccurrences(of: "..", with: ".")
    }
    stem = stem.trimmingCharacters(in: CharacterSet(charactersIn: ". "))
    if stem.count > 120 {
      stem = String(stem.prefix(120)).trimmingCharacters(in: CharacterSet(charactersIn: ". "))
    }
    if stem.isEmpty {
      stem = fallbackId.isEmpty ? "book" : fallbackId
    }
    return cleanExt.isEmpty ? stem : "\(stem).\(cleanExt)"
  }

  // MARK: - Speech cache (`<Caches>/speech/<key>.<ext>`, LRU cap 200 MB)

  /// Stores synthesized speech bytes in `<Caches>/speech/` and enforces the LRU byte budget.
  public func putSpeechCache(
    key: String, data: Data, ext: String = "mp3",
    maxBytes: Int64 = MiniBookFilesystem.defaultSpeechCacheMaxBytes
  ) throws -> URL {
    let safeKey = try Self.sanitizeCacheKey(key)
    let cleanExt = Self.validateSafeExtension(ext.isEmpty ? "mp3" : ext)
    let fileName = cleanExt.isEmpty ? safeKey : "\(safeKey).\(cleanExt)"
    let target = speechCacheRoot.appendingPathComponent(fileName)
    guard MiniBookFilesystem.canonicalizePath(target).hasPrefix(canonicalCacheRootPath + "/") else {
      throw CapacitorPluginError("Invalid speech cache key", code: "invalid-argument")
    }
    _ = try writeAtomic(path: target.path, data: data)
    pruneSpeechCache(maxBytes: maxBytes, preserving: target.lastPathComponent)
    return target
  }

  public func speechCacheSize() -> Int64 {
    guard
      let urls = try? fm.contentsOfDirectory(
        at: speechCacheRoot, includingPropertiesForKeys: [.fileSizeKey, .isRegularFileKey],
        options: [.skipsHiddenFiles])
    else { return 0 }
    return urls.reduce(Int64(0)) { acc, u in
      let vals = try? u.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
      guard vals?.isRegularFile == true else { return acc }
      return acc + Int64(vals?.fileSize ?? 0)
    }
  }

  public func clearSpeechCache() {
    guard
      let urls = try? fm.contentsOfDirectory(
        at: speechCacheRoot, includingPropertiesForKeys: nil, options: [])
    else { return }
    for u in urls { try? fm.removeItem(at: u) }
  }

  private func pruneSpeechCache(maxBytes: Int64, preserving keepName: String) {
    guard maxBytes > 0,
      let urls = try? fm.contentsOfDirectory(
        at: speechCacheRoot,
        includingPropertiesForKeys: [.fileSizeKey, .contentModificationDateKey, .isRegularFileKey],
        options: [.skipsHiddenFiles])
    else { return }
    struct Item {
      let url: URL
      let size: Int64
      let mtime: Date
    }
    var items: [Item] = []
    var total: Int64 = 0
    for u in urls {
      let vals = try? u.resourceValues(
        forKeys: [.fileSizeKey, .contentModificationDateKey, .isRegularFileKey])
      guard vals?.isRegularFile == true else { continue }
      let sz = Int64(vals?.fileSize ?? 0)
      total += sz
      items.append(Item(url: u, size: sz, mtime: vals?.contentModificationDate ?? .distantPast))
    }
    guard total > maxBytes else { return }
    items.sort { $0.mtime < $1.mtime }
    for item in items where total > maxBytes {
      if item.url.lastPathComponent == keepName { continue }
      if (try? fm.removeItem(at: item.url)) != nil {
        total -= item.size
      }
    }
  }

  // MARK: - Helpers

  public static func decodeBase64(_ raw: String) throws -> Data {
    var body = raw
    if body.hasPrefix("data:"), let comma = body.firstIndex(of: ",") {
      body = String(body[body.index(after: comma)...])
    }
    body = body.replacingOccurrences(of: "\n", with: "").replacingOccurrences(of: "\r", with: "")
    if body.isEmpty { return Data() }
    let padded =
      body.count % 4 == 0 ? body : body + String(repeating: "=", count: 4 - body.count % 4)
    guard let data = Data(base64Encoded: padded) else {
      throw CapacitorPluginError("Invalid base64 payload", code: "invalid-argument")
    }
    return data
  }

  static func sanitizeFileName(_ name: String) -> String {
    let base = (name as NSString).lastPathComponent
    let cleaned = base.replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "\\", with: "_")
      .replacingOccurrences(of: "\0", with: "")
      .trimmingCharacters(in: .whitespacesAndNewlines)
    if cleaned.isEmpty || cleaned == "." || cleaned == ".." { return "book.bin" }
    return cleaned
  }

  static func validateSafeToken(_ raw: String, label: String) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    let allowed = trimmed.unicodeScalars.filter {
      CharacterSet.alphanumerics.contains($0) || $0 == "_" || $0 == "-"
    }
    let clean = String(String.UnicodeScalarView(allowed))
    if !clean.isEmpty, clean == trimmed { return clean }
    let digest = Insecure.SHA1.hash(data: Data(trimmed.utf8))
    return "b_" + digest.map { String(format: "%02x", $0) }.joined()
  }

  static func validateSafeExtension(_ ext: String) -> String {
    var trimmed = ext.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    while trimmed.hasPrefix(".") { trimmed.removeFirst() }
    let scalars = trimmed.unicodeScalars.filter {
      CharacterSet.alphanumerics.contains($0) || $0 == "."
    }
    let clean = String(String.UnicodeScalarView(scalars))
    if clean.contains("..") { return "bin" }
    return String(clean.prefix(12))
  }

  static func sanitizeCacheKey(_ key: String) throws -> String {
    let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, !trimmed.contains("/"), !trimmed.contains("\\"), !trimmed.contains("..")
    else {
      throw CapacitorPluginError("Invalid cache key: \(key)", code: "invalid-argument")
    }
    let valid = trimmed.unicodeScalars.allSatisfy {
      CharacterSet.alphanumerics.contains($0) || $0 == "_" || $0 == "-" || $0 == "."
    }
    if valid, trimmed != ".", !trimmed.hasPrefix(".") { return trimmed }
    let digest = Insecure.SHA1.hash(data: Data(trimmed.utf8))
    return digest.map { String(format: "%02x", $0) }.joined()
  }
}
