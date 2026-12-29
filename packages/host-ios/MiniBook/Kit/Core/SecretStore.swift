import Foundation
import Security

/// Keychain / secret store error with explicit OSStatus inspection (e.g. `-34018`
/// `errSecMissingEntitlement` in hostless `simctl spawn xctest`).
public struct SecretStoreError: Error, Equatable, Sendable, CustomStringConvertible {
  public let status: OSStatus
  public let message: String

  public init(status: OSStatus, message: String) {
    self.status = status
    self.message = message
  }

  /// `true` when running inside a hostless simulator test binary without Keychain entitlements.
  public var isMissingEntitlement: Bool { status == errSecMissingEntitlement }

  public var description: String { "\(message) (OSStatus \(status))" }
}

/// Storage for sensitive API keys (e.g. OpenAI-compatible speech server keys).
/// Secrets are never readable back into JS; they are only substituted natively into outbound
/// HTTP / WebSocket request headers via `{{secret:<name>}}`.
public protocol SecretStore: Sendable {
  func get(_ name: String) -> String?
  func has(_ name: String) -> Bool
  func set(_ value: String, for name: String) throws
  func remove(_ name: String) throws
}

extension SecretStore {
  public func has(_ name: String) -> Bool {
    guard let value = get(name) else { return false }
    return !value.isEmpty
  }
}

/// iOS Keychain-backed secret store (`kSecClassGenericPassword`,
/// `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`).
public struct KeychainSecretStore: SecretStore {
  public static let defaultService = (Bundle.main.bundleIdentifier.flatMap { $0.isEmpty ? nil : $0 } ?? "dev.minibook.app") + ".secrets"
  public let service: String

  public init(service: String = KeychainSecretStore.defaultService) {
    self.service = service
  }

  private func baseQuery(_ name: String) -> [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: name,
    ]
  }

  public func get(_ name: String) -> String? {
    let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    var query = baseQuery(trimmed)
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var item: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
      let data = item as? Data
    else { return nil }
    return String(data: data, encoding: .utf8)
  }

  /// Probes whether Keychain access is permitted in the current process (`-34018` in hostless XCTest).
  public func probeEntitlement() -> OSStatus {
    var query = baseQuery("__minibook_entitlement_probe__")
    query[kSecReturnAttributes as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var item: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &item)
    return (status == errSecItemNotFound) ? errSecSuccess : status
  }

  public func set(_ value: String, for name: String) throws {
    let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
      throw CapacitorPluginError("Secret name is required", code: "invalid-argument")
    }
    if value.isEmpty {
      try remove(trimmed)
      return
    }
    let query = baseQuery(trimmed)
    let attributes: [String: Any] = [
      kSecValueData as String: Data(value.utf8),
      kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
    ]
    var status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
    if status == errSecItemNotFound {
      var add = query
      add.merge(attributes) { _, new in new }
      status = SecItemAdd(add as CFDictionary, nil)
    }
    guard status == errSecSuccess else {
      throw SecretStoreError(status: status, message: "Keychain write failed for \(trimmed)")
    }
  }

  public func remove(_ name: String) throws {
    let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
      throw CapacitorPluginError("Secret name is required", code: "invalid-argument")
    }
    let status = SecItemDelete(baseQuery(trimmed) as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else {
      throw SecretStoreError(status: status, message: "Keychain delete failed for \(trimmed)")
    }
  }
}

/// Thread-safe in-memory `SecretStore` double for unit tests (avoids `-34018` in hostless XCTest).
public final class InMemorySecretStore: SecretStore, @unchecked Sendable {
  private let lock = NSLock()
  private var values: [String: String] = [:]

  public init(initial: [String: String] = [:]) {
    self.values = initial.filter { !$0.value.isEmpty }
  }

  public func get(_ name: String) -> String? {
    let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    lock.lock()
    defer { lock.unlock() }
    return values[trimmed]
  }

  public func set(_ value: String, for name: String) throws {
    let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
      throw CapacitorPluginError("Secret name is required", code: "invalid-argument")
    }
    lock.lock()
    defer { lock.unlock() }
    values[trimmed] = value.isEmpty ? nil : value
  }

  public func remove(_ name: String) throws {
    let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
      throw CapacitorPluginError("Secret name is required", code: "invalid-argument")
    }
    lock.lock()
    defer { lock.unlock() }
    values.removeValue(forKey: trimmed)
  }
}

/// Substitutes `{{secret:<name>}}` placeholders in outbound request headers without ever exposing
/// secret values back to JavaScript.
public enum SecretTemplate {
  public static func containsSecretPlaceholder(_ headers: [String: String]) -> Bool {
    headers.values.contains { $0.contains("{{secret:") }
  }

  private static func normalizedOriginScheme(_ rawScheme: String?) -> String? {
    guard let scheme = rawScheme?.lowercased(), !scheme.isEmpty else { return nil }
    switch scheme {
    case "http", "ws": return "http"
    case "https", "wss": return "https"
    default: return scheme
    }
  }

  public static func sameOrigin(_ a: URL, _ b: URL) -> Bool {
    guard let sa = normalizedOriginScheme(a.scheme),
      let sb = normalizedOriginScheme(b.scheme),
      sa == sb
    else { return false }
    let ha = (a.host ?? "").lowercased()
    let hb = (b.host ?? "").lowercased()
    guard !ha.isEmpty, ha == hb else { return false }
    func effectivePort(_ u: URL, normalizedScheme: String) -> Int {
      if let p = u.port { return p }
      switch normalizedScheme {
      case "https": return 443
      case "http": return 80
      default: return -1
      }
    }
    return effectivePort(a, normalizedScheme: sa) == effectivePort(b, normalizedScheme: sb)
  }

  /// Lenient substitution (replaces missing secrets with `""`).
  public static func substitute(_ input: String, using store: SecretStore) -> String {
    (try? substituteStrict(input, using: store, allowMissing: true)) ?? input
  }

  public static func substituteHeaders(
    _ headers: [String: String], using store: SecretStore
  ) -> [String: String] {
    var out: [String: String] = [:]
    out.reserveCapacity(headers.count)
    for (k, v) in headers {
      out[k] = substitute(v, using: store)
    }
    return out
  }

  /// Strict substitution matching Android `MiniBookPlugin.substituteSecretHeaders`:
  /// - Enforces origin match against `allowedOrigins` when `enforceOrigin == true`
  /// - Rejects missing secrets with `speech-auth`
  public static func substituteHeadersChecked(
    _ headers: [String: String],
    targetURL: URL,
    using store: SecretStore,
    enforceOrigin: Bool,
    allowedOrigin: URL? = nil,
    allowedOrigins: [URL] = []
  ) throws -> [String: String] {
    guard containsSecretPlaceholder(headers) else { return headers }
    if enforceOrigin {
      var origins = allowedOrigins
      if let allowedOrigin { origins.append(allowedOrigin) }
      guard origins.contains(where: { sameOrigin(targetURL, $0) }) else {
        throw CapacitorPluginError(
          "Secret header substitution denied for unconfigured origin: \(targetURL.scheme ?? "")://\(targetURL.host ?? "")",
          code: "speech-auth")
      }
    }
    var out: [String: String] = [:]
    out.reserveCapacity(headers.count)
    for (k, v) in headers {
      out[k] = try substituteStrict(v, using: store, allowMissing: false)
    }
    return out
  }

  private static func substituteStrict(
    _ input: String, using store: SecretStore, allowMissing: Bool
  ) throws -> String {
    guard input.contains("{{secret:") else { return input }
    var out = ""
    var cursor = input.startIndex
    while let open = input.range(of: "{{secret:", range: cursor..<input.endIndex),
      let close = input.range(of: "}}", range: open.upperBound..<input.endIndex)
    {
      out += input[cursor..<open.lowerBound]
      let name = String(input[open.upperBound..<close.lowerBound]).trimmingCharacters(
        in: .whitespaces)
      if let secret = store.get(name), !secret.isEmpty {
        out += secret
      } else if !allowMissing {
        throw CapacitorPluginError("Missing secret: \(name)", code: "speech-auth")
      }
      cursor = close.upperBound
    }
    out += input[cursor..<input.endIndex]
    return out
  }
}
