import ExpoModulesCore
import Foundation
import UIKit
import UniformTypeIdentifiers

// The agent inbox, on a phone.
//
// On the Mac the app reads proposals from the DayFlow folder in Google Drive
// for desktop (desktop/agentFolder.js). A phone had no way to reach that
// folder, so a phone showed only what a Mac had already collected — and a Mac
// left shut for four days meant four days of proposals nobody saw.
//
// This is the same narrow thing for iOS, through the Files app rather than a
// Google login. The person picks the DayFlow folder once; iOS hands back a
// permission for that folder and nothing else, kept here as a bookmark so it
// survives the app being closed. With it the app can list the .json files
// waiting in agent-inbox/, read them up to a size limit, and move one it has
// read to processed/ or rejected/. A file is only ever named by a name this
// module listed itself, and that name is checked again before every move.
//
// It decides nothing. What a file says is checked in JavaScript, by the same
// code that checks it on the Mac, and nothing in a file reaches the task list
// without a tap.

private let bookmarkKey = "dayflow.agentInbox.folderBookmark"
private let maxFileBytes = 256 * 1024
private let maxFilesPerCheck = 50
private let maxReason = 4000

public class DayflowInboxModule: Module {
  // The picker's delegate is not retained by the picker; without this it is
  // gone before the person has chosen anything.
  private var picking: FolderPick?

  public func definition() -> ModuleDefinition {
    Name("DayflowInbox")

    AsyncFunction("pickFolder") { (promise: Promise) in
      guard let screen = self.appContext?.utilities?.currentViewController() else {
        let refused: [String: Any] = ["ok": false, "error": "There is no screen to show the folder picker on."]
        promise.resolve(refused)
        return
      }
      let picker = UIDocumentPickerViewController(forOpeningContentTypes: [UTType.folder], asCopy: false)
      let pick = FolderPick { [weak self] url in
        self?.picking = nil
        guard let url = url else {
          let cancelled: [String: Any] = ["ok": false, "cancelled": true]
          promise.resolve(cancelled)
          return
        }
        let remembered: [String: Any] = remember(url)
        promise.resolve(remembered)
      }
      self.picking = pick
      picker.delegate = pick
      picker.presentationController?.delegate = pick
      screen.present(picker, animated: true)
    }.runOnQueue(.main)

    AsyncFunction("status") { () -> [String: Any] in
      guard let root = chosenFolder() else {
        return ["ok": true, "available": false]
      }
      return ["ok": true, "available": true, "folder": root.lastPathComponent]
    }

    AsyncFunction("list") { () throws -> [[String: String]] in
      return try withFolder { root in
        try listInbox(root)
      }
    }

    AsyncFunction("settle") { (name: String, outcome: String, reason: String) -> [String: Any] in
      do {
        return try withFolder { root in
          try settleFile(root, name: name, outcome: outcome, reason: reason)
        }
      } catch {
        return ["ok": false, "error": describe(error)]
      }
    }

    AsyncFunction("forget") { () -> [String: Any] in
      UserDefaults.standard.removeObject(forKey: bookmarkKey)
      return ["ok": true]
    }
  }
}

// ── Choosing ────────────────────────────────────────────────────────────────

private final class FolderPick: NSObject, UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate {
  private let done: (URL?) -> Void
  // The picker reports a swipe-away twice on some versions of iOS, once as a
  // cancel and once as a dismissal. A promise answered twice is a crash.
  private var answered = false

  init(done: @escaping (URL?) -> Void) {
    self.done = done
  }

  private func answer(_ url: URL?) {
    if answered { return }
    answered = true
    done(url)
  }

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    answer(urls.first)
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    answer(nil)
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    answer(nil)
  }
}

// Keeps the permission iOS gave for this folder. Said plainly when it cannot,
// because some file providers hand over a folder that cannot be kept, and "the
// button did nothing" is the report that would otherwise come back.
private func remember(_ url: URL) -> [String: Any] {
  let accessed = url.startAccessingSecurityScopedResource()
  defer { if accessed { url.stopAccessingSecurityScopedResource() } }
  if !accessed {
    return ["ok": false, "error": "iOS did not give access to that folder."]
  }
  do {
    let data = try url.bookmarkData(options: [], includingResourceValuesForKeys: nil, relativeTo: nil)
    UserDefaults.standard.set(data, forKey: bookmarkKey)
    return ["ok": true, "folder": url.lastPathComponent]
  } catch {
    return ["ok": false, "error": "That folder could not be remembered: \(describe(error))"]
  }
}

private func chosenFolder() -> URL? {
  guard let data = UserDefaults.standard.data(forKey: bookmarkKey) else { return nil }
  var stale = false
  guard let url = try? URL(resolvingBookmarkData: data, options: [], relativeTo: nil, bookmarkDataIsStale: &stale) else {
    return nil
  }
  if stale {
    // Still usable this once; renewed so that it is usable next time too.
    let accessed = url.startAccessingSecurityScopedResource()
    if let fresh = try? url.bookmarkData(options: [], includingResourceValuesForKeys: nil, relativeTo: nil) {
      UserDefaults.standard.set(fresh, forKey: bookmarkKey)
    }
    if accessed { url.stopAccessingSecurityScopedResource() }
  }
  return url
}

private func withFolder<T>(_ work: (URL) throws -> T) throws -> T {
  guard let root = chosenFolder() else {
    throw InboxException("no DayFlow folder chosen")
  }
  let accessed = root.startAccessingSecurityScopedResource()
  defer { if accessed { root.stopAccessingSecurityScopedResource() } }
  return try work(root)
}

// ── The folder ──────────────────────────────────────────────────────────────

// The Mac is given the DayFlow folder and looks in agent-inbox/ inside it. A
// person pointing a phone at the folder may reasonably pick agent-inbox
// itself; both are taken to mean the same place.
private func inboxDirectory(_ root: URL) -> URL {
  if root.lastPathComponent == "agent-inbox" { return root }
  return root.appendingPathComponent("agent-inbox", isDirectory: true)
}

private func ensureDirectories(_ root: URL) throws {
  let inbox = inboxDirectory(root)
  let manager = FileManager.default
  try manager.createDirectory(at: inbox.appendingPathComponent("processed", isDirectory: true), withIntermediateDirectories: true)
  try manager.createDirectory(at: inbox.appendingPathComponent("rejected", isDirectory: true), withIntermediateDirectories: true)
}

// A file's name, as this module will accept one: no path in it, not hidden,
// ending .json. The same rule as the Mac's.
private func acceptable(_ name: String) -> Bool {
  if name.isEmpty || name.count > 155 { return false }
  if name.hasPrefix(".") || name.hasPrefix("~") { return false }
  if !name.lowercased().hasSuffix(".json") { return false }
  for scalar in name.unicodeScalars {
    if scalar == "/" || scalar == "\\" || scalar == ":" || scalar.value == 0 { return false }
  }
  return (name as NSString).lastPathComponent == name
}

// A cloud folder's files are not all on the device. Reading through a
// coordinator is what asks the file's provider to fetch one before it is read.
private func coordinatedRead<T>(_ url: URL, _ work: (URL) throws -> T) throws -> T {
  var coordinationError: NSError?
  var outcome: Result<T, Error>?
  NSFileCoordinator(filePresenter: nil).coordinate(readingItemAt: url, options: [], error: &coordinationError) { actual in
    outcome = Result(catching: { try work(actual) })
  }
  if let coordinationError = coordinationError { throw coordinationError }
  guard let outcome = outcome else {
    throw InboxException("the folder did not answer")
  }
  return try outcome.get()
}

private func listInbox(_ root: URL) throws -> [[String: String]] {
  try ensureDirectories(root)
  let inbox = inboxDirectory(root)
  let entries = try coordinatedRead(inbox) { actual in
    try FileManager.default.contentsOfDirectory(
      at: actual,
      includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey],
      options: [.skipsHiddenFiles]
    )
  }

  var files: [[String: String]] = []
  for entry in entries {
    if files.count >= maxFilesPerCheck { break }
    let name = entry.lastPathComponent
    if !acceptable(name) { continue }
    let values = try? entry.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
    if values?.isRegularFile != true { continue }
    if let size = values?.fileSize, size > maxFileBytes {
      let kilobytes = (size + 1023) / 1024
      _ = try? settleFile(root, name: name, outcome: "rejected",
                          reason: "The file is \(kilobytes) KB; the limit is \(maxFileBytes / 1024) KB.")
      continue
    }
    // A file that cannot be read yet — still arriving from the cloud — is left
    // where it is and tried again at the next check, not rejected.
    guard let text = try? coordinatedRead(entry, { actual in try String(contentsOf: actual, encoding: .utf8) }) else {
      continue
    }
    if text.utf8.count > maxFileBytes {
      _ = try? settleFile(root, name: name, outcome: "rejected",
                          reason: "The file is larger than \(maxFileBytes / 1024) KB.")
      continue
    }
    files.append(["name": name, "text": text])
  }
  return files
}

private func freeName(_ directory: URL, _ name: String, _ stamp: String) -> String {
  let manager = FileManager.default
  if !manager.fileExists(atPath: directory.appendingPathComponent(name).path) { return name }
  let base = String(name.dropLast(5))
  var candidate = "\(base)-\(stamp).json"
  var n = 2
  while manager.fileExists(atPath: directory.appendingPathComponent(candidate).path) {
    candidate = "\(base)-\(stamp)-\(n).json"
    n += 1
  }
  return candidate
}

private func settleFile(_ root: URL, name: String, outcome: String, reason: String) throws -> [String: Any] {
  guard acceptable(name) else {
    return ["ok": false, "error": "not an inbox file name"]
  }
  guard outcome == "processed" || outcome == "rejected" else {
    return ["ok": false, "error": "outcome must be processed or rejected"]
  }
  let inbox = inboxDirectory(root)
  let from = inbox.appendingPathComponent(name, isDirectory: false)
  var isDirectory: ObjCBool = false
  guard FileManager.default.fileExists(atPath: from.path, isDirectory: &isDirectory), !isDirectory.boolValue else {
    return ["ok": false, "error": "no such file in the inbox"]
  }

  try ensureDirectories(root)
  let directory = inbox.appendingPathComponent(outcome, isDirectory: true)
  let now = Date()
  let formatter = ISO8601DateFormatter()
  formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  let iso = formatter.string(from: now)
  let stamp = iso.replacingOccurrences(of: ":", with: "-").replacingOccurrences(of: ".", with: "-")
  let movedTo = freeName(directory, name, stamp)
  try FileManager.default.moveItem(at: from, to: directory.appendingPathComponent(movedTo, isDirectory: false))

  if outcome == "rejected" {
    let why = reason.isEmpty ? "No reason given." : String(reason.prefix(maxReason))
    let note = "Rejected by DayFlow on \(iso)\n\n\(why)\n"
    try? note.write(to: directory.appendingPathComponent("\(movedTo).reason.txt", isDirectory: false),
                    atomically: true, encoding: .utf8)
  }
  return ["ok": true, "movedTo": movedTo]
}

private func describe(_ error: Error) -> String {
  return String((error as NSError).localizedDescription.prefix(300))
}

private final class InboxException: GenericException<String> {
  override var reason: String { "The agent inbox could not be read: \(param)" }
}
