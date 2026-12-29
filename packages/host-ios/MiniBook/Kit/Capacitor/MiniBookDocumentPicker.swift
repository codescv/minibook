import Foundation
import UIKit
import UniformTypeIdentifiers

/// Copy-on-import `UIDocumentPickerViewController` front-end for `MiniBook.importPick`
/// (`ARCHITECTURE.md` §3.2, §7.3, §11).
///
/// Supports multi-selection of `.epub`, `.azw3`, `.azw`, `.mobi`, `.prc`, `.fb2`, `.fb2.zip`,
/// `.txt`, and `.md` files and stages copies into `MiniBookData/tmp/` off the main thread.
@MainActor
public final class MiniBookDocumentPicker: NSObject, UIDocumentPickerDelegate,
  UIAdaptivePresentationControllerDelegate
{
  private let filesystem: MiniBookFilesystem
  private var pending: (([[String: Any]]) -> Void)?

  public init(filesystem: MiniBookFilesystem) {
    self.filesystem = filesystem
    super.init()
  }

  /// Content types advertised to the Files app: explicit ebook UTTypes plus `.data` so `.azw3` /
  /// `.mobi` / `.fb2` downloads tagged with dynamic UTIs (`dyn.*`) are never greyed out.
  nonisolated public static func supportedContentTypes() -> [UTType] {
    var types: [UTType] = [.epub, .plainText, .xml, .zip]
    for ext in ["azw3", "azw", "mobi", "prc", "fb2", "md", "markdown"] {
      if let t = UTType(filenameExtension: ext), !types.contains(t) {
        types.append(t)
      }
    }
    if !types.contains(.data) {
      types.append(.data)
    }
    return types
  }

  public func present(
    multiple: Bool, from presenter: UIViewController?,
    completion: @escaping ([[String: Any]]) -> Void
  ) {
    guard pending == nil, let presenter else {
      completion([])
      return
    }
    let picker = UIDocumentPickerViewController(
      forOpeningContentTypes: Self.supportedContentTypes(), asCopy: false)
    picker.allowsMultipleSelection = multiple
    picker.shouldShowFileExtensions = true
    picker.delegate = self
    picker.presentationController?.delegate = self
    pending = completion
    presenter.present(picker, animated: true)
  }

  public func documentPicker(
    _ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]
  ) {
    guard !urls.isEmpty else {
      finish([])
      return
    }
    let fs = filesystem
    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      var staged: [[String: Any]] = []
      for url in urls {
        if let info = try? fs.stageImportedFile(from: url) {
          staged.append([
            "tempPath": info.tempPath,
            "name": info.name,
            "size": info.size,
          ])
        }
      }
      let box = UncheckedBox(staged)
      onMain { [weak self] in
        self?.finish(box.value)
      }
    }
  }

  public func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    finish([])
  }

  public func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    finish([])
  }

  private func finish(_ files: [[String: Any]]) {
    guard let cb = pending else { return }
    pending = nil
    cb(files)
  }
}
