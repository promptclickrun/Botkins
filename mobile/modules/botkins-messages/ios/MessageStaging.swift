// The Messages sheet's plain rules, its attachment staging and the life of one sheet. Foundation only
// (no UIKit, MessageUI or Expo), so tests/message-sheet.test.ts compiles this file with swiftc on a Mac
// and drives it. ComposeSheet.swift shows the sheet and BotkinsMessagesModule.swift is its Expo module.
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
  /// The class of what is in the way, for a report. Never a title, a name or any text on the screen.
  var detail: String? = nil

  static let submitted = MessageOutcome(status: "submitted")
  static let cancelled = MessageOutcome(status: "cancelled")
  static let interrupted = MessageOutcome(status: "cancelled", reason: "interrupted")
  static func failed(_ reason: String) -> MessageOutcome { MessageOutcome(status: "failed", reason: reason) }
  /// The sheet was asked for and never came.
  static let notShown = MessageOutcome(status: "failed", reason: "not-shown")
  static func busy(_ reason: String, _ detail: String? = nil) -> MessageOutcome { MessageOutcome(status: "busy", reason: reason, detail: detail) }
  static func unavailable(_ reason: String) -> MessageOutcome { MessageOutcome(status: "unavailable", reason: reason) }
  static func invalid(_ reason: String, _ index: Int? = nil) -> MessageOutcome { MessageOutcome(status: "invalid", reason: reason, index: index) }

  var record: [String: Any] {
    var out: [String: Any] = ["status": status]
    if let reason { out["reason"] = reason }
    if let index { out["index"] = index }
    if let detail { out["detail"] = detail }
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

/// One sheet from the request to its single answer. ComposeSheet.swift says what UIKit shows; this
/// decides. iOS holds a Messages sheet back until its other process is ready, often for seconds, and
/// says nothing meanwhile. So a sheet that isn't there yet is on its way, never refused.
final class ComposeLifecycle {
  enum Step: Equatable { case wait, close(animated: Bool), done }

  /// How long a sheet may take to come. MessageUI itself gives up after about six seconds.
  static let comes: TimeInterval = 10
  /// How long a sheet that was answered as "not shown" is still looked out for.
  static let late: TimeInterval = 60

  private let settle: SettleOnce<MessageOutcome>
  private(set) var outcome: MessageOutcome?
  private(set) var shown = false
  private var attemptedDismissal = false

  init(settle: @escaping (MessageOutcome) -> Void) { self.settle = SettleOnce(settle) }

  var isSettled: Bool { settle.isDone }
  /// The person may still be editing it: nothing closes it but them.
  var isDraft: Bool { outcome == nil && !isSettled }

  /// The delegate's answer. Only the first one counts.
  func finished(_ outcome: MessageOutcome) {
    if self.outcome == nil, !settle.isDone { self.outcome = outcome }
  }

  /// The sheet left the screen: after the delegate's answer, or swiped away with none.
  func dismissed() { settle(outcome ?? .cancelled) }

  /// The app gave the request up (its module went away). The sheet closes, also one still on its way.
  func abandoned() {
    attemptedDismissal = true
    settle(outcome ?? .interrupted)
  }

  /// One look at the screen, and what to do next. A draft the person hasn't finished stays, however
  /// long. One with a result, or whose request already has its answer, closes: UIKit may ignore a
  /// dismissal during a transition, so it is tried again without animation until the sheet is gone.
  func look(attached: Bool, moving: Bool, waited: TimeInterval) -> Step {
    if attached {
      shown = true
      if isDraft || moving { return .wait }
      let animated = !attemptedDismissal
      attemptedDismissal = true
      return .close(animated: animated)
    }
    if moving { return .wait }
    if shown {
      // Gone without a word: its scene or presenter was torn down. A result already given still stands.
      settle(outcome ?? .interrupted)
      return .done
    }
    // "Cancelled" before anything showed is MessageUI giving up, not the person.
    if outcome != nil || waited >= Self.comes { settle(.notShown) }
    return isSettled && waited >= Self.late ? .done : .wait
  }
}

/// One view controller in the app window's modal chain, root first, as UIKit describes it.
struct PresenterLink: Equatable {
  /// Its class, for a report.
  var name = ""
  /// It comes from the app (its own binary or a framework inside it), not from iOS.
  var appOwned: Bool
  /// It is on its way in, or a transition is running on it.
  var transitioning: Bool
  /// It is on its way out, with everything over it.
  var leaving = false
  var isAlert = false
}

/// What keeps the sheet from opening.
struct Obstacle: Equatable {
  let reason: String
  var detail: String? = nil
  /// It goes away by itself, so it is worth a short wait.
  var passing = false
}

enum PresenterCheck {
  /// nil when the sheet may open from the last link, else what is in the way. The root is the app's
  /// window and may be anything; every controller over it must be the app's own screen (an alert, a
  /// share sheet, a picker or another system sheet means the person is busy with it). `above` is the
  /// modal chain of a window over the app's that has the keyboard: React Native shows its alerts there.
  static func obstacle(chain: [PresenterLink], above: [PresenterLink]? = nil) -> Obstacle? {
    if let above {
      if let link = above.dropFirst().first(where: { !$0.leaving }) {
        return Obstacle(reason: link.isAlert ? "alert" : "window", detail: link.name)
      }
      return Obstacle(reason: "window", detail: above.last?.name, passing: true)
    }
    guard !chain.isEmpty else { return Obstacle(reason: "no-screen", passing: true) }
    var moving: Obstacle?
    for (index, link) in chain.enumerated() {
      if link.leaving { return Obstacle(reason: "moving", detail: link.name, passing: true) }
      if index > 0, link.isAlert { return Obstacle(reason: "alert", detail: link.name) }
      if index > 0, !link.appOwned { return Obstacle(reason: "system-sheet", detail: link.name) }
      if link.transitioning, moving == nil { moving = Obstacle(reason: "moving", detail: link.name, passing: true) }
    }
    return moving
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
