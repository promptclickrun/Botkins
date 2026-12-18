// The Messages sheet's plain rules, its attachment staging and the life of one sheet. Foundation only
// (no UIKit, MessageUI or Expo), so tests/message-sheet.test.ts compiles this file with swiftc on a Mac
// and drives it. BotkinsMessagesModule.swift is the native half that shows the sheet.
import Foundation

enum MessageRules {
  // Keep these and `types` in step with MESSAGE_LIMITS and MESSAGE_TYPES in ../rules.ts.
  static let maxRecipients = 20
  static let maxBody = 10_000
  static let maxAttachments = 10
  static let maxAttachmentBytes = 25 * 1024 * 1024
  static let maxTotalBytes = 50 * 1024 * 1024
  static let maxName = 100
  static let stagedSeconds: TimeInterval = 600

  static let types: [(mime: String, uti: String, extensions: [String])] = [
    ("image/jpeg", "public.jpeg", ["jpg", "jpeg"]),
    ("image/png", "public.png", ["png"]),
    ("image/heic", "public.heic", ["heic"]),
    ("image/gif", "com.compuserve.gif", ["gif"]),
    ("video/mp4", "public.mpeg-4", ["mp4"]),
    ("video/quicktime", "com.apple.quicktime-movie", ["mov"]),
    ("audio/mp4", "public.mpeg-4-audio", ["m4a"]),
    ("audio/mpeg", "public.mp3", ["mp3"]),
    ("application/pdf", "com.adobe.pdf", ["pdf"]),
    ("text/plain", "public.plain-text", ["txt"]),
    ("text/vcard", "public.vcard", ["vcf"]),
  ]

  static func uti(mime: String) -> String? {
    types.first { $0.mime == mime }?.uti
  }

  /// A phone number as the TypeScript side sends it: an optional "+" and 3 to 15 ASCII digits.
  static func isNumber(_ value: String) -> Bool {
    var scalars = Substring(value).unicodeScalars[...]
    if scalars.first == "+" { scalars = scalars.dropFirst() }
    return (3...15).contains(scalars.count) && scalars.allSatisfy { $0.value >= 48 && $0.value <= 57 }
  }

  /// nil when the name suits the type, "type" for an unknown type or a mismatched extension, else "name".
  static func nameProblem(_ name: String, mime: String) -> String? {
    guard let type = types.first(where: { $0.mime == mime }) else { return "type" }
    let scalars = Array(name.unicodeScalars)
    guard (1...maxName).contains(name.utf16.count), scalars.first != ".",
          name.trimmingCharacters(in: .whitespacesAndNewlines) == name else { return "name" }
    for scalar in scalars {
      let v = scalar.value
      if v < 0x20 || (0x7f...0x9f).contains(v) || v == 0xfeff || scalar == "/" || scalar == "\\" || scalar == ":"
        || (0x202a...0x202e).contains(v) || (0x2066...0x2069).contains(v) {
        return "name"
      }
    }
    guard let dot = scalars.lastIndex(of: "."), dot > 0 else { return "type" }
    var ext = String.UnicodeScalarView()
    ext.append(contentsOf: scalars[(dot + 1)...])
    return type.extensions.contains(String(ext).lowercased()) ? nil : "type"
  }

  /// nil when the recipients and text can go to the sheet, else "recipient" or "body".
  static func requestProblem(recipients: [String], body: String) -> String? {
    guard recipients.count <= maxRecipients, Set(recipients).count == recipients.count,
          recipients.allSatisfy(isNumber) else { return "recipient" }
    guard body.utf16.count <= maxBody, !body.unicodeScalars.contains("\u{0}") else { return "body" }
    return nil
  }
}

/// What one request ends with. `record` is what JavaScript receives.
struct MessageOutcome: Error, Equatable {
  let status: String
  var reason: String? = nil
  var index: Int? = nil

  static let submitted = MessageOutcome(status: "submitted")
  static let cancelled = MessageOutcome(status: "cancelled")
  static let interrupted = MessageOutcome(status: "cancelled", reason: "interrupted")
  static func failed(_ reason: String) -> MessageOutcome { MessageOutcome(status: "failed", reason: reason) }
  static func busy(_ reason: String) -> MessageOutcome { MessageOutcome(status: "busy", reason: reason) }
  static func unavailable(_ reason: String) -> MessageOutcome { MessageOutcome(status: "unavailable", reason: reason) }
  static func invalid(_ reason: String, _ index: Int? = nil) -> MessageOutcome { MessageOutcome(status: "invalid", reason: reason, index: index) }

  var record: [String: Any] {
    var out: [String: Any] = ["status": status]
    if let reason { out["reason"] = reason }
    if let index { out["index"] = index }
    return out
  }
}

/// Calls its body the first time only, from any thread.
final class SettleOnce<Value> {
  private let lock = NSLock()
  private var done = false
  private let body: (Value) -> Void

  init(_ body: @escaping (Value) -> Void) { self.body = body }

  var isDone: Bool {
    lock.lock()
    defer { lock.unlock() }
    return done
  }

  @discardableResult
  func callAsFunction(_ value: Value) -> Bool {
    lock.lock()
    if done {
      lock.unlock()
      return false
    }
    done = true
    lock.unlock()
    body(value)
    return true
  }
}

/// One sheet from presentation to its single answer. The delegate's result decides the outcome; it is
/// delivered once the sheet is gone, so the next request can present. Anything that ends the sheet
/// without a result (its presenter went away, the module was destroyed) settles as interrupted.
final class ComposeLifecycle {
  private let settle: SettleOnce<MessageOutcome>
  private(set) var outcome: MessageOutcome?
  private var attemptedDismissal = false

  init(settle: @escaping (MessageOutcome) -> Void) { self.settle = SettleOnce(settle) }

  var isSettled: Bool { settle.isDone }

  /// The delegate's answer. Only the first one counts.
  func finished(_ outcome: MessageOutcome) {
    if self.outcome == nil, !settle.isDone { self.outcome = outcome }
  }

  /// The sheet left the screen: after the delegate's answer, or swiped away with none.
  func dismissed() { settle(outcome ?? .cancelled) }

  /// The sheet ended some other way. A result the delegate already gave still stands.
  func interrupted() { settle(outcome ?? .interrupted) }

  /// The sheet never reached the screen.
  func notPresented() { settle(.busy("presenter")) }

  /// UIKit may ignore a dismissal during a transition. Once Messages has a result,
  /// retry without animation if the sheet is still there on the next observation.
  /// An unfinished draft can stay open indefinitely. Never guess that it was sent.
  func check(stillThere: Bool, transitioning: Bool = false, dismiss: (Bool) -> Void = { _ in }) {
    guard !isSettled else { return }
    guard stillThere else { return interrupted() }
    guard outcome != nil, !transitioning else { return }
    let animate = !attemptedDismissal
    attemptedDismissal = true
    dismiss(animate)
  }
}

/// One view controller in the foreground window's modal chain, root first, as UIKit describes it.
struct PresenterLink: Equatable {
  /// Its class comes from the app (its own binary or a framework inside it), not from iOS.
  var appOwned: Bool
  /// It is on its way in or out, or a transition is running on it.
  var transitioning: Bool
  var isAlert: Bool = false
}

enum PresenterCheck {
  /// nil when the sheet may be presented from the last link, else why not. The root is the app's
  /// window and may be anything; every controller presented over it must be the app's own screen (an
  /// alert, a share sheet, a picker or another system sheet means the person is busy with it). Any
  /// visible window above the app's with something on it also counts as busy.
  static func problem(foreground: Bool, chain: [PresenterLink], overlayBusy: Bool) -> String? {
    guard foreground, !chain.isEmpty else { return "presenter" }
    if overlayBusy || chain.contains(where: { $0.transitioning || $0.isAlert }) { return "presenter" }
    if chain.dropFirst().contains(where: { !$0.appOwned }) { return "presenter" }
    return nil
  }
}

struct StagedMessage {
  let id: String
  let name: String
  let mime: String
  let uti: String
  let size: Int
  let url: URL
  let stagedAt: Date

  var record: [String: Any] { ["ok": true, "id": id, "name": name, "type": mime, "size": size] }
}

enum StageFailure: String, Error {
  case name, type, empty, tooLarge = "too-large", io

  var record: [String: Any] { ["ok": false, "reason": rawValue] }
}

/// Attachments for the sheet, kept in one folder the app owns. They arrive as bytes and leave as an
/// opaque id: no path from JavaScript is ever opened.
final class MessageStaging {
  private let root: URL
  private let options: Data.WritingOptions
  private let now: () -> Date
  private let lock = NSLock()
  private var items: [String: StagedMessage] = [:]
  private let files = FileManager.default

  init(root: URL, options: Data.WritingOptions = [.atomic], now: @escaping () -> Date = Date.init) {
    self.root = root
    self.options = options
    self.now = now
  }

  /// Everything staged goes, on disk too (a relaunch, a reload, the module going away).
  func purgeAll() {
    lock.lock()
    defer { lock.unlock() }
    items.removeAll()
    try? files.removeItem(at: root)
  }

  func stage(data: Data, name: String, mime: String) throws -> StagedMessage {
    let uti = try check(name: name, mime: mime, size: data.count)
    return try store(name: name, mime: mime, uti: uti, data: data)
  }

  /// Reads the named attachments for one sheet and removes them, whatever happens: each is used once.
  func take(ids: [String]) throws -> [(StagedMessage, Data)] {
    lock.lock()
    defer {
      for id in ids { removeLocked(id) }
      lock.unlock()
    }
    sweepLocked()
    guard ids.count <= MessageRules.maxAttachments, Set(ids).count == ids.count else { throw MessageOutcome.invalid("attachments") }
    var out: [(StagedMessage, Data)] = []
    var total = 0
    for (index, id) in ids.enumerated() {
      guard let item = items[id], let data = try? Data(contentsOf: item.url), data.count == item.size else {
        throw MessageOutcome.invalid("attachment-missing", index)
      }
      total += data.count
      guard total <= MessageRules.maxTotalBytes else { throw MessageOutcome.invalid("attachments") }
      out.append((item, data))
    }
    return out
  }

  func discard(_ ids: [String]) {
    lock.lock()
    defer { lock.unlock() }
    for id in ids { removeLocked(id) }
  }

  var count: Int {
    lock.lock()
    defer { lock.unlock() }
    return items.count
  }

  private func check(name: String, mime: String, size: Int) throws -> String {
    if let problem = MessageRules.nameProblem(name, mime: mime) { throw problem == "type" ? StageFailure.type : StageFailure.name }
    guard size > 0 else { throw StageFailure.empty }
    guard size <= MessageRules.maxAttachmentBytes else { throw StageFailure.tooLarge }
    guard let uti = MessageRules.uti(mime: mime) else { throw StageFailure.type }
    return uti
  }

  private func store(name: String, mime: String, uti: String, data: Data) throws -> StagedMessage {
    lock.lock()
    defer { lock.unlock() }
    sweepLocked()
    let id = UUID().uuidString.lowercased()
    let url = root.appendingPathComponent(id, isDirectory: false)
    do {
      try files.createDirectory(at: root, withIntermediateDirectories: true)
      try data.write(to: url, options: options)
    } catch {
      try? files.removeItem(at: url)
      throw StageFailure.io
    }
    let item = StagedMessage(id: id, name: name, mime: mime, uti: uti, size: data.count, url: url, stagedAt: now())
    items[id] = item
    return item
  }

  private func sweepLocked() {
    let cutoff = now().addingTimeInterval(-MessageRules.stagedSeconds)
    for (id, item) in items where item.stagedAt < cutoff { removeLocked(id) }
  }

  private func removeLocked(_ id: String) {
    guard let item = items.removeValue(forKey: id) else { return }
    try? files.removeItem(at: item.url)
  }
}
