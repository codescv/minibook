import Foundation

/// CORS-free native HTTP client (`MiniBook.httpRequest` / `http.request`) using `URLSession`
/// with native `{{secret:<name>}}` header substitution (`SecretStore`).
public final class MiniBookHttpClient: NSObject, URLSessionDataDelegate, @unchecked Sendable {
  public static let defaultTimeoutMs = 30_000
  public static let defaultMaxBodyBytes = 64 * 1024 * 1024

  private final class TaskState {
    var response: HTTPURLResponse?
    var body = Data()
    let maxBodyBytes: Int
    let allowRedirects: Bool
    var overflow: String?
    var redirectError: String?
    let completion: (Result<(HTTPURLResponse, Data), Error>) -> Void

    init(
      maxBodyBytes: Int,
      allowRedirects: Bool,
      completion: @escaping (Result<(HTTPURLResponse, Data), Error>) -> Void
    ) {
      self.maxBodyBytes = maxBodyBytes
      self.allowRedirects = allowRedirects
      self.completion = completion
    }
  }

  private static func isRedirectStatus(_ code: Int) -> Bool {
    switch code {
    case 301, 302, 303, 307, 308: return true
    default: return false
    }
  }

  private let lock = NSLock()
  private var states: [Int: TaskState] = [:]
  private var session: URLSession!

  public init(configuration: URLSessionConfiguration = .ephemeral) {
    super.init()
    let config = configuration
    config.httpCookieStorage = nil
    config.httpShouldSetCookies = false
    config.urlCredentialStorage = nil
    config.urlCache = nil
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
  }

  public func invalidate() {
    session.invalidateAndCancel()
  }

  /// Performs an HTTP request (`{ url, method?, headers?, bodyBase64?, timeoutMs? }`) and returns
  /// `{ status, headers, bodyBase64 }`.
  public func request(
    _ options: [String: Any],
    secrets: SecretStore,
    enforceSecretOrigin: Bool = false,
    allowedSecretOrigin: URL? = nil,
    allowedSecretOrigins: [URL] = []
  ) async throws -> [String: Any] {
    guard
      let rawURL = MiniBookJSON.string(options["url"])?.trimmingCharacters(
        in: .whitespacesAndNewlines),
      !rawURL.isEmpty,
      let url = URL(string: rawURL),
      let scheme = url.scheme?.lowercased(),
      scheme == "http" || scheme == "https",
      url.host?.isEmpty == false
    else {
      throw CapacitorPluginError("Invalid HTTP URL", code: "invalid-argument")
    }

    let method = (MiniBookJSON.string(options["method"]) ?? "GET").uppercased()
    let timeoutMs = MiniBookJSON.int(options["timeoutMs"]) ?? Self.defaultTimeoutMs
    let requestedMaxBodyBytes =
      MiniBookJSON.int(options["maxBodyBytes"]) ?? Self.defaultMaxBodyBytes
    let maxBodyBytes = min(max(requestedMaxBodyBytes, 1), Self.defaultMaxBodyBytes)

    var rawHeaders: [String: String] = [:]
    for (k, v) in MiniBookJSON.object(options["headers"]) ?? [:] {
      if let s = MiniBookJSON.string(v) {
        rawHeaders[k] = s
      }
    }
    let hasSecretHeaders = SecretTemplate.containsSecretPlaceholder(rawHeaders)
    let headers = try SecretTemplate.substituteHeadersChecked(
      rawHeaders,
      targetURL: url,
      using: secrets,
      enforceOrigin: enforceSecretOrigin,
      allowedOrigin: allowedSecretOrigin,
      allowedOrigins: allowedSecretOrigins)

    var bodyData: Data?
    if let b64 = MiniBookJSON.string(options["bodyBase64"]), !b64.isEmpty {
      bodyData = try MiniBookFilesystem.decodeBase64(b64)
    } else if let textBody = MiniBookJSON.string(options["body"]), !textBody.isEmpty {
      bodyData = Data(textBody.utf8)
    }

    let timeoutSec = max(1.0, Double(timeoutMs) / 1000.0)
    var req = URLRequest(url: url, timeoutInterval: timeoutSec)
    req.httpMethod = method
    req.httpShouldHandleCookies = false
    for (k, v) in headers {
      req.setValue(v, forHTTPHeaderField: k)
    }
    if method != "GET" && method != "HEAD", let bodyData {
      req.httpBody = bodyData
    }

    do {
      let (response, data) = try await execute(
        req,
        maxBodyBytes: method == "HEAD" ? 0 : maxBodyBytes,
        allowRedirects: !hasSecretHeaders)
      return [
        "status": response.statusCode,
        "headers": Self.lowercasedHeaders(response),
        "bodyBase64": data.base64EncodedString(),
      ]
    } catch let error as CapacitorPluginError {
      throw error
    } catch {
      let nsErr = error as NSError
      throw CapacitorPluginError(
        nsErr.localizedDescription.isEmpty ? "HTTP request failed" : nsErr.localizedDescription,
        code: "network")
    }
  }

  private func execute(
    _ request: URLRequest, maxBodyBytes: Int, allowRedirects: Bool
  ) async throws -> (HTTPURLResponse, Data) {
    try await withCheckedThrowingContinuation { continuation in
      let task = session.dataTask(with: request)
      let state = TaskState(
        maxBodyBytes: maxBodyBytes,
        allowRedirects: allowRedirects
      ) { continuation.resume(with: $0) }
      lock.lock()
      states[task.taskIdentifier] = state
      lock.unlock()
      task.resume()
    }
  }

  private func state(_ task: URLSessionTask) -> TaskState? {
    lock.lock()
    defer { lock.unlock() }
    return states[task.taskIdentifier]
  }

  public func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void
  ) {
    guard let state = state(task) else {
      completionHandler(nil)
      return
    }
    if state.allowRedirects {
      completionHandler(request)
      return
    }
    lock.lock()
    state.redirectError =
      "HTTP redirect (\(response.statusCode)) blocked for request carrying secret headers"
    lock.unlock()
    completionHandler(nil)
    task.cancel()
  }

  public func urlSession(
    _ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
  ) {
    guard let state = state(dataTask) else {
      completionHandler(.cancel)
      return
    }
    let http = response as? HTTPURLResponse
    lock.lock()
    state.response = http
    if !state.allowRedirects, let code = http?.statusCode, Self.isRedirectStatus(code) {
      if state.redirectError == nil {
        state.redirectError =
          "HTTP redirect (\(code)) blocked for request carrying secret headers"
      }
      lock.unlock()
      completionHandler(.cancel)
      return
    }
    lock.unlock()
    let declared = response.expectedContentLength
    if declared > Int64(state.maxBodyBytes), state.maxBodyBytes > 0 {
      lock.lock()
      state.overflow = "HTTP response exceeds maxBodyBytes (\(state.maxBodyBytes))"
      lock.unlock()
      completionHandler(.cancel)
      return
    }
    completionHandler(.allow)
  }

  public func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data)
  {
    guard let state = state(dataTask) else { return }
    lock.lock()
    if state.maxBodyBytes > 0, state.body.count + data.count > state.maxBodyBytes {
      state.overflow = "HTTP response exceeds maxBodyBytes (\(state.maxBodyBytes))"
      lock.unlock()
      dataTask.cancel()
      return
    }
    if state.maxBodyBytes > 0 {
      state.body.append(data)
    }
    lock.unlock()
  }

  public func urlSession(
    _ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?
  ) {
    lock.lock()
    let state = states.removeValue(forKey: task.taskIdentifier)
    let redirectError = state?.redirectError
    let overflow = state?.overflow
    let response = state?.response
    let body = state?.body ?? Data()
    lock.unlock()
    guard let state else { return }
    if let redirectError {
      state.completion(.failure(CapacitorPluginError(redirectError, code: "network")))
      return
    }
    if let overflow {
      state.completion(.failure(CapacitorPluginError(overflow, code: "too-large")))
      return
    }
    if let error {
      state.completion(.failure(error))
      return
    }
    guard let response else {
      state.completion(.failure(CapacitorPluginError("No HTTP response", code: "network")))
      return
    }
    state.completion(.success((response, body)))
  }

  static func lowercasedHeaders(_ response: HTTPURLResponse) -> [String: String] {
    var out: [String: String] = [:]
    for (k, v) in response.allHeaderFields {
      out[String(describing: k).lowercased()] = String(describing: v)
    }
    return out
  }
}

// MARK: - WebSocket transport (caller-supplied headers for Edge TTS + {{secret:name}})

/// Injectable connection handle so unit tests can drive WebSocket frames deterministically.
public protocol WebSocketConnection: Sendable {
  func start()
  func sendText(_ text: String) async throws
  func sendData(_ data: Data) async throws
  func close(code: Int, reason: String?)
}

/// Events emitted by `MiniBookWebSocketManager`:
/// - `socket-open`: `{ id }`
/// - `socket-message`: `{ id, text }` or `{ id, base64 }`
/// - `socket-error`: `{ id, message }`
/// - `socket-close`: `{ id, code, reason? }`
public enum WebSocketEvent: Sendable {
  case open(id: String)
  case text(id: String, text: String)
  case binary(id: String, data: Data)
  case error(id: String, message: String)
  case close(id: String, code: Int, reason: String?)

  public var name: String {
    switch self {
    case .open: return "socket-open"
    case .text, .binary: return "socket-message"
    case .error: return "socket-error"
    case .close: return "socket-close"
    }
  }

  public var payload: [String: Any] {
    switch self {
    case .open(let id):
      return ["id": id]
    case .text(let id, let text):
      return ["id": id, "text": text]
    case .binary(let id, let data):
      return ["id": id, "base64": data.base64EncodedString()]
    case .error(let id, let message):
      return ["id": id, "message": message]
    case .close(let id, let code, let reason):
      var p: [String: Any] = ["id": id, "code": code]
      if let reason, !reason.isEmpty { p["reason"] = reason }
      return p
    }
  }
}

public typealias WebSocketConnectionFactory =
  @Sendable (
    _ id: String,
    _ request: URLRequest,
    _ onEvent: @escaping @Sendable (WebSocketEvent) -> Void
  ) -> WebSocketConnection

/// Manages concurrent native WebSockets (`socket.open` / `socket.send` / `socket.close`) with
/// caller-supplied HTTP upgrade headers (`Origin`, `User-Agent`, etc. required by Edge TTS).
public final class MiniBookWebSocketManager: @unchecked Sendable {
  private let lock = NSLock()
  private var sockets: [String: (token: UUID, conn: WebSocketConnection)] = [:]
  private let factory: WebSocketConnectionFactory
  private let onEvent: @Sendable (WebSocketEvent) -> Void
  private let defaultSessionOwner: URLSessionWebSocketSession?

  public init(
    onEvent: @escaping @Sendable (WebSocketEvent) -> Void,
    factory: WebSocketConnectionFactory? = nil
  ) {
    self.onEvent = onEvent
    if let factory {
      self.factory = factory
      self.defaultSessionOwner = nil
    } else {
      let owner = URLSessionWebSocketSession()
      self.defaultSessionOwner = owner
      self.factory = { id, request, sink in
        owner.makeConnection(id: id, request: request, onEvent: sink)
      }
    }
  }

  public func closeAll() {
    lock.lock()
    let active = Array(sockets.values)
    sockets.removeAll()
    lock.unlock()
    for item in active {
      item.conn.close(code: 1000, reason: nil)
    }
    defaultSessionOwner?.invalidate()
  }

  public func open(
    id: String,
    url rawURL: String,
    headers rawHeaders: [String: String],
    secrets: SecretStore,
    enforceSecretOrigin: Bool = false,
    allowedSecretOrigin: URL? = nil,
    allowedSecretOrigins: [URL] = []
  ) throws {
    let trimmedId = id.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedId.isEmpty else {
      throw CapacitorPluginError("WebSocket id is required", code: "invalid-argument")
    }
    guard
      let url = URL(string: rawURL.trimmingCharacters(in: .whitespacesAndNewlines)),
      let scheme = url.scheme?.lowercased(),
      scheme == "ws" || scheme == "wss",
      url.host?.isEmpty == false
    else {
      throw CapacitorPluginError("Invalid WebSocket URL: \(rawURL)", code: "invalid-argument")
    }

    let resolvedHeaders = try SecretTemplate.substituteHeadersChecked(
      rawHeaders,
      targetURL: url,
      using: secrets,
      enforceOrigin: enforceSecretOrigin,
      allowedOrigin: allowedSecretOrigin,
      allowedOrigins: allowedSecretOrigins)
    var request = URLRequest(url: url, timeoutInterval: 30)
    request.httpShouldHandleCookies = false
    for (k, v) in resolvedHeaders {
      request.setValue(v, forHTTPHeaderField: k)
    }

    let token = UUID()
    let conn = factory(trimmedId, request) { [weak self] event in
      guard let self else { return }
      if case .close(let closedId, _, _) = event {
        self.lock.lock()
        let matches = self.sockets[closedId]?.token == token
        if matches { self.sockets.removeValue(forKey: closedId) }
        self.lock.unlock()
        if !matches { return }
      } else {
        self.lock.lock()
        let matches = self.sockets[trimmedId]?.token == token
        self.lock.unlock()
        if !matches { return }
      }
      self.onEvent(event)
    }

    lock.lock()
    let previous = sockets.updateValue((token: token, conn: conn), forKey: trimmedId)
    lock.unlock()
    previous?.conn.close(code: 1000, reason: "replaced")
    conn.start()
  }

  private func lookupConnection(_ id: String) -> WebSocketConnection? {
    lock.lock()
    defer { lock.unlock() }
    return sockets[id]?.conn
  }

  public func send(id: String, text: String?, base64: String?) async throws {
    let trimmedId = id.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let conn = lookupConnection(trimmedId) else {
      throw CapacitorPluginError("WebSocket not open: \(trimmedId)", code: "not-found")
    }
    if let text {
      try await conn.sendText(text)
    } else if let base64 {
      let data = try MiniBookFilesystem.decodeBase64(base64)
      try await conn.sendData(data)
    } else {
      throw CapacitorPluginError(
        "WebSocket send requires text or base64", code: "invalid-argument")
    }
  }

  public func close(id: String, code: Int = 1000, reason: String? = nil) {
    let trimmedId = id.trimmingCharacters(in: .whitespacesAndNewlines)
    lock.lock()
    let entry = sockets.removeValue(forKey: trimmedId)
    lock.unlock()
    guard let entry else { return }
    entry.conn.close(code: code, reason: reason)
    onEvent(.close(id: trimmedId, code: code, reason: reason))
  }
}

// MARK: - Live URLSessionWebSocketTask implementation

final class URLSessionWebSocketSession: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
  private final class Entry: @unchecked Sendable {
    let id: String
    let onEvent: @Sendable (WebSocketEvent) -> Void
    let lock = NSLock()
    var closed = false
    private var _opened = false
    private var _blockedRedirectStatus: Int?

    init(id: String, onEvent: @escaping @Sendable (WebSocketEvent) -> Void) {
      self.id = id
      self.onEvent = onEvent
    }

    var isOpened: Bool {
      lock.lock()
      defer { lock.unlock() }
      return _opened
    }

    var blockedRedirectStatus: Int? {
      lock.lock()
      defer { lock.unlock() }
      return _blockedRedirectStatus
    }

    func markOpened() {
      lock.lock()
      _opened = true
      lock.unlock()
    }

    func recordBlockedRedirect(statusCode: Int) {
      lock.lock()
      if _blockedRedirectStatus == nil {
        _blockedRedirectStatus = statusCode
      }
      lock.unlock()
    }

    func emitCloseOnce(code: Int, reason: String?) {
      lock.lock()
      if closed {
        lock.unlock()
        return
      }
      closed = true
      lock.unlock()
      onEvent(.close(id: id, code: code, reason: reason))
    }
  }

  private final class LiveConnection: WebSocketConnection, @unchecked Sendable {
    let task: URLSessionWebSocketTask
    let entry: Entry

    init(task: URLSessionWebSocketTask, entry: Entry) {
      self.task = task
      self.entry = entry
    }

    func start() {
      task.maximumMessageSize = 16 * 1024 * 1024
      task.resume()
      receiveNext()
    }

    private func receiveNext() {
      task.receive { [weak self] result in
        guard let self else { return }
        switch result {
        case .success(let message):
          switch message {
          case .string(let s):
            self.entry.onEvent(.text(id: self.entry.id, text: s))
          case .data(let d):
            self.entry.onEvent(.binary(id: self.entry.id, data: d))
          @unknown default:
            break
          }
          self.receiveNext()
        case .failure(let error):
          // Pre-open handshake failures are reported deterministically by
          // `urlSession(_:task:didCompleteWithError:)` so `socket-error` always precedes
          // `socket-close`.
          guard self.entry.isOpened else { return }
          let code = self.task.closeCode == .invalid ? 1006 : self.task.closeCode.rawValue
          self.entry.emitCloseOnce(code: code, reason: error.localizedDescription)
        }
      }
    }

    func sendText(_ text: String) async throws {
      try await task.send(.string(text))
    }

    func sendData(_ data: Data) async throws {
      try await task.send(.data(data))
    }

    func close(code: Int, reason: String?) {
      let wsCode = URLSessionWebSocketTask.CloseCode(rawValue: code) ?? .normalClosure
      task.cancel(with: wsCode, reason: reason.map { Data($0.utf8) })
    }
  }

  private let lock = NSLock()
  private var entries: [Int: Entry] = [:]
  private var session: URLSession!

  override init() {
    super.init()
    let config = URLSessionConfiguration.ephemeral
    config.httpCookieStorage = nil
    config.httpShouldSetCookies = false
    config.urlCache = nil
    session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
  }

  func invalidate() {
    session.invalidateAndCancel()
  }

  func makeConnection(
    id: String, request: URLRequest, onEvent: @escaping @Sendable (WebSocketEvent) -> Void
  ) -> WebSocketConnection {
    let task = session.webSocketTask(with: request)
    let entry = Entry(id: id, onEvent: onEvent)
    lock.lock()
    entries[task.taskIdentifier] = entry
    lock.unlock()
    return LiveConnection(task: task, entry: entry)
  }

  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void
  ) {
    lock.lock()
    let entry = entries[task.taskIdentifier]
    lock.unlock()
    entry?.recordBlockedRedirect(statusCode: response.statusCode)
    // Reject all WebSocket handshake redirects without cancelling the task so
    // `didCompleteWithError` still emits `socket-error` cleanly instead of swallowing
    // `NSURLErrorCancelled`.
    completionHandler(nil)
  }

  func urlSession(
    _ session: URLSession, webSocketTask: URLSessionWebSocketTask,
    didOpenWithProtocol protocolName: String?
  ) {
    lock.lock()
    let entry = entries[webSocketTask.taskIdentifier]
    lock.unlock()
    guard let entry else { return }
    entry.markOpened()
    entry.onEvent(.open(id: entry.id))
  }

  func urlSession(
    _ session: URLSession, webSocketTask: URLSessionWebSocketTask,
    didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?
  ) {
    lock.lock()
    let entry = entries.removeValue(forKey: webSocketTask.taskIdentifier)
    lock.unlock()
    let reasonStr = reason.flatMap { String(data: $0, encoding: .utf8) }
    entry?.emitCloseOnce(code: closeCode.rawValue, reason: reasonStr)
  }

  func urlSession(
    _ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?
  ) {
    lock.lock()
    let entry = entries.removeValue(forKey: task.taskIdentifier)
    lock.unlock()
    guard let entry else { return }
    if let blockedStatus = entry.blockedRedirectStatus {
      let message = "WebSocket redirect (HTTP \(blockedStatus)) blocked"
      entry.onEvent(.error(id: entry.id, message: message))
      entry.emitCloseOnce(code: 1006, reason: message)
      return
    }
    guard let error else { return }
    if (error as NSError).code != NSURLErrorCancelled {
      entry.onEvent(.error(id: entry.id, message: error.localizedDescription))
    }
    let httpStatus = (task.response as? HTTPURLResponse)?.statusCode
    let code = httpStatus == 403 ? 4403 : 1006
    entry.emitCloseOnce(code: code, reason: error.localizedDescription)
  }
}
