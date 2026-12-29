import Foundation
import WebKit

/// `capacitor://localhost` handler serving bundled `Resources/www` assets and sandbox-jailed local
/// files (`/_capacitor_file_<path>`, used for whole-file streamed `fetch(fileUrl)` at import time
/// and cover images per `ARCHITECTURE.md` §3.2 & §3.3).
@MainActor
public final class CapacitorSchemeHandler: NSObject, WKURLSchemeHandler {
  public var assets: CapacitorWebAssetResolver
  public let filesystem: MiniBookFilesystem
  public private(set) var servedRequests: [String] = []
  private var active: Set<ObjectIdentifier> = []
  private let ioQueue = DispatchQueue(
    label: "minibook.capacitor.scheme.io", qos: .userInitiated, attributes: .concurrent)
  nonisolated static let chunkSize = 512 * 1024

  public init(assets: CapacitorWebAssetResolver, filesystem: MiniBookFilesystem) {
    self.assets = assets
    self.filesystem = filesystem
    super.init()
  }

  public func webView(_ webView: WKWebView, start urlSchemeTask: any WKURLSchemeTask) {
    let id = ObjectIdentifier(urlSchemeTask)
    active.insert(id)
    guard let url = urlSchemeTask.request.url else {
      respondError(urlSchemeTask, status: 400, message: "Bad Request")
      return
    }
    switch CapacitorRoute.resolve(url) {
    case .asset(let path):
      serveAsset(urlSchemeTask, url: url, path: path)
    case .file(let path):
      serveFile(urlSchemeTask, url: url, path: path)
    case .invalid(let reason):
      respondError(urlSchemeTask, status: 400, message: reason)
    }
  }

  public func webView(_ webView: WKWebView, stop urlSchemeTask: any WKURLSchemeTask) {
    active.remove(ObjectIdentifier(urlSchemeTask))
  }

  private func isActive(_ task: any WKURLSchemeTask) -> Bool {
    active.contains(ObjectIdentifier(task))
  }

  private func finish(_ task: any WKURLSchemeTask) {
    guard isActive(task) else { return }
    active.remove(ObjectIdentifier(task))
    task.didFinish()
  }

  private func send(
    _ task: any WKURLSchemeTask, url: URL, status: Int, headers: [String: String], body: Data?
  ) {
    guard isActive(task) else { return }
    var fields = headers
    // WebKit serializes custom non-standard `capacitor://` origins as `Origin: null` on Vite's
    // `<script type="module" crossorigin>` and `<link rel="stylesheet" crossorigin>` fetches, so
    // `Access-Control-Allow-Origin` must be `*` (matching `@capacitor/ios` `WebViewAssetHandler`).
    fields["Access-Control-Allow-Origin"] = "*"
    if let body, fields["Content-Length"] == nil {
      fields["Content-Length"] = String(body.count)
    }
    let response = HTTPURLResponse(
      url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: fields)!
    servedRequests.append("\(status) \(url.absoluteString)")
    task.didReceive(response)
    if let body, !body.isEmpty { task.didReceive(body) }
    finish(task)
  }

  private func respondError(_ task: any WKURLSchemeTask, status: Int, message: String) {
    let url = task.request.url ?? URL(string: CapacitorServer.serverURL)!
    send(
      task, url: url, status: status,
      headers: ["Content-Type": "text/plain; charset=utf-8"],
      body: Data(message.utf8))
  }

  private func serveAsset(_ task: any WKURLSchemeTask, url: URL, path: String) {
    // `native-bridge.js` is injected strictly from the signed App Bundle by `CapacitorBridge`
    // and must never be served as a web asset.
    if (path as NSString).lastPathComponent.lowercased() == "native-bridge.js"
      || CapacitorWebAssetResolver.isDeniedAssetPath(path)
    {
      respondError(task, status: 404, message: "Not Found: \(path)")
      return
    }
    guard let fileURL = assets.resolve(path),
      fileURL.lastPathComponent.lowercased() != "native-bridge.js"
    else {
      respondError(task, status: 404, message: "Not Found: \(path)")
      return
    }
    let box = UncheckedBox(task)
    ioQueue.async { [weak self] in
      let data = try? Data(contentsOf: fileURL, options: .mappedIfSafe)
      DispatchQueue.main.async {
        guard let self else { return }
        guard let data else {
          self.respondError(box.value, status: 500, message: "Unreadable asset: \(path)")
          return
        }
        self.send(
          box.value, url: url, status: 200,
          headers: [
            "Content-Type": CapacitorMIME.type(forPath: fileURL.path),
            "Cache-Control": "no-cache",
          ], body: data)
      }
    }
  }

  private func serveFile(_ task: any WKURLSchemeTask, url: URL, path: String) {
    guard let canonicalPath = filesystem.canonicalAllowedServedPath(path) else {
      respondError(task, status: 403, message: "Forbidden: outside sandbox")
      return
    }
    let fm = FileManager.default
    var isDir: ObjCBool = false
    guard fm.fileExists(atPath: canonicalPath, isDirectory: &isDir), !isDir.boolValue else {
      respondError(task, status: 404, message: "Not Found")
      return
    }
    streamFile(
      task, url: url, path: canonicalPath, mimeType: CapacitorMIME.type(forPath: canonicalPath))
  }

  private func streamFile(_ task: any WKURLSchemeTask, url: URL, path: String, mimeType: String) {
    guard isActive(task) else { return }
    let fm = FileManager.default
    let size = ((try? fm.attributesOfItem(atPath: path))?[.size] as? NSNumber)?.int64Value ?? 0
    let method = (task.request.httpMethod ?? "GET").uppercased()
    let rangeHeader = task.request.value(forHTTPHeaderField: "Range")
    var headers: [String: String] = [
      "Content-Type": mimeType,
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-cache",
      "Access-Control-Allow-Origin": "*",
    ]
    let start: Int64
    let length: Int64
    let status: Int
    switch CapacitorRangeRequest.parse(rangeHeader, fileSize: size) {
    case .full:
      start = 0
      length = size
      status = 200
    case .partial(let range):
      start = range.start
      length = range.length
      status = 206
      headers["Content-Range"] = "bytes \(range.start)-\(range.end)/\(size)"
    case .unsatisfiable:
      send(
        task, url: url, status: 416,
        headers: ["Content-Range": "bytes */\(size)", "Content-Length": "0"], body: nil)
      return
    }
    headers["Content-Length"] = String(length)
    guard let handle = FileHandle(forReadingAtPath: path) else {
      respondError(task, status: 403, message: "Forbidden")
      return
    }
    guard isActive(task) else {
      try? handle.close()
      return
    }
    task.didReceive(
      HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!
    )
    if method == "HEAD" || length == 0 {
      try? handle.close()
      finish(task)
      return
    }
    let box = UncheckedBox(task)
    let handleBox = UncheckedBox(handle)
    ioQueue.async { [weak self] in
      let handle = handleBox.value
      defer { try? handle.close() }
      do {
        try handle.seek(toOffset: UInt64(start))
      } catch {
        DispatchQueue.main.async { self?.finish(box.value) }
        return
      }
      var remaining = length
      while remaining > 0 {
        let count = Int(min(Int64(CapacitorSchemeHandler.chunkSize), remaining))
        let chunk = (try? handle.read(upToCount: count)) ?? nil
        guard let chunk, !chunk.isEmpty else { break }
        remaining -= Int64(chunk.count)
        var keepGoing = true
        DispatchQueue.main.sync {
          MainActor.assumeIsolated {
            guard let self, self.isActive(box.value) else {
              keepGoing = false
              return
            }
            box.value.didReceive(chunk)
          }
        }
        if !keepGoing { return }
      }
      DispatchQueue.main.async { self?.finish(box.value) }
    }
  }
}
