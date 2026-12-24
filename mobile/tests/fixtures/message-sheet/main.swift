// Drives MessageStaging.swift (rules, staging, one settle per sheet) without UIKit. Built by
// tests/message-sheet.test.ts with swiftc on a Mac; prints one JSON object with what it saw.
import Foundation

var out: [String: Any] = [:]
let root = FileManager.default.temporaryDirectory.appendingPathComponent("botkins-message-staging-\(UUID().uuidString)")
var clock = Date(timeIntervalSince1970: 1_800_000_000)
let staging = MessageStaging(root: root, now: { clock })

// Rules
out["numbers"] = ["+15551234567", "911", "12", "+1-555", "5551234567890123", "+", "555 123"].map(MessageRules.isNumber)
out["names"] = [
  ("photo.jpg", "image/jpeg"), ("photo.JPEG", "image/jpeg"), ("photo.png", "image/jpeg"), ("../x.jpg", "image/jpeg"),
  (".hidden.jpg", "image/jpeg"), ("a\u{202e}gpj.exe", "image/jpeg"), ("note.txt", "text/plain"), ("x.exe", "application/x-msdownload"),
  ("noext", "text/plain"), (String(repeating: "a", count: 101) + ".txt", "text/plain"), (" spaced.txt", "text/plain"),
].map { MessageRules.nameProblem($0.0, mime: $0.1) ?? "ok" }
out["requests"] = [
  MessageRules.requestProblem(recipients: ["+15551234567", "5551234"], body: "hi") ?? "ok",
  MessageRules.requestProblem(recipients: ["+15551234567", "+15551234567"], body: "") ?? "ok",
  MessageRules.requestProblem(recipients: ["me@example.com"], body: "") ?? "ok",
  MessageRules.requestProblem(recipients: Array(repeating: "5551234", count: 21).enumerated().map { "55512\($0.offset + 10)" }, body: "") ?? "ok",
  MessageRules.requestProblem(recipients: [], body: String(repeating: "a", count: 10_001)) ?? "ok",
]

// Staging
func stageReason(_ data: Data, _ name: String, _ mime: String) -> String {
  do { _ = try staging.stage(data: data, name: name, mime: mime); return "ok" } catch let f as StageFailure { return f.rawValue } catch { return "other" }
}
out["stageRefusals"] = [
  stageReason(Data(), "a.txt", "text/plain"),
  stageReason(Data(count: MessageRules.maxAttachmentBytes + 1), "a.txt", "text/plain"),
  stageReason(Data([1]), "a.exe", "application/octet-stream"),
  stageReason(Data([1]), "a/b.txt", "text/plain"),
]
let a = try staging.stage(data: Data("hello".utf8), name: "a.txt", mime: "text/plain")
let b = try staging.stage(data: Data([0xff, 0xd8]), name: "b.jpg", mime: "image/jpeg")
out["stagedInsideRoot"] = a.url.path.hasPrefix(root.path + "/") && a.url.lastPathComponent == a.id && !a.url.path.contains("a.txt")
out["stagedRecord"] = a.record["name"] as? String == "a.txt" && a.record["size"] as? Int == 5 && a.record["type"] as? String == "text/plain"
let taken = try staging.take(ids: [a.id, b.id])
out["taken"] = taken.map { $0.1.count }
out["takenUtis"] = taken.map { $0.0.uti }
out["filesAfterTake"] = (try? FileManager.default.contentsOfDirectory(atPath: root.path))?.count ?? 0
func takeOutcome(_ ids: [String]) -> [String: Any] {
  do { _ = try staging.take(ids: ids); return ["status": "ok"] } catch let o as MessageOutcome { return o.record } catch { return ["status": "other"] }
}
out["reuse"] = takeOutcome([a.id])
let c = try staging.stage(data: Data("c".utf8), name: "c.txt", mime: "text/plain")
let d = try staging.stage(data: Data("d".utf8), name: "d.txt", mime: "text/plain")
try FileManager.default.removeItem(at: d.url)
out["missingSecond"] = takeOutcome([c.id, d.id])
out["missingCleans"] = staging.count
let e = try staging.stage(data: Data("e".utf8), name: "e.txt", mime: "text/plain")
out["duplicate"] = takeOutcome([e.id, e.id])
out["arbitraryPath"] = takeOutcome(["/etc/passwd"])
let f = try staging.stage(data: Data("f".utf8), name: "f.txt", mime: "text/plain")
clock = clock.addingTimeInterval(MessageRules.stagedSeconds + 1)
out["expired"] = takeOutcome([f.id])
let big1 = try staging.stage(data: Data(count: MessageRules.maxAttachmentBytes), name: "1.mp4", mime: "video/mp4")
let big2 = try staging.stage(data: Data(count: MessageRules.maxAttachmentBytes), name: "2.mp4", mime: "video/mp4")
let big3 = try staging.stage(data: Data(count: 1), name: "3.mp4", mime: "video/mp4")
out["overTotal"] = takeOutcome([big1.id, big2.id, big3.id])
_ = try staging.stage(data: Data("g".utf8), name: "g.txt", mime: "text/plain")
staging.purgeAll()
out["purged"] = [staging.count, FileManager.default.fileExists(atPath: root.path) ? 1 : 0]

// One settle per sheet
var settled: [[String: Any]] = []
func lifecycle() -> ComposeLifecycle { ComposeLifecycle { settled.append($0.record) } }
let sent = lifecycle(); sent.finished(.submitted); sent.finished(.cancelled); sent.abandoned(); sent.dismissed(); sent.dismissed()
let swiped = lifecycle(); swiped.dismissed(); swiped.finished(.submitted); swiped.dismissed()
let failed = lifecycle(); failed.finished(.failed("compose-failed")); failed.dismissed()
let killed = lifecycle(); killed.abandoned(); killed.dismissed()
let lateResult = lifecycle(); lateResult.finished(.cancelled); lateResult.abandoned(); lateResult.dismissed()
out["settled"] = settled

// What the sheet does at each look, as "attached/moving@seconds" in and the step out. `x` is a result
// from the sheet's own X, `gone` the app giving the request up.
func story(_ looks: [String]) -> [String] {
  var answers: [String] = []
  let sheet = ComposeLifecycle { answers.append($0.status + ($0.reason.map { ":" + $0 } ?? "")) }
  var steps: [String] = []
  for look in looks {
    if look == "x" { sheet.finished(.cancelled); continue }
    if look == "sent" { sheet.finished(.submitted); continue }
    if look == "gone" { sheet.abandoned(); continue }
    let parts = look.split(separator: "@")
    switch sheet.look(attached: parts[0].hasPrefix("up"), moving: parts[0].hasSuffix("moving"), waited: TimeInterval(parts[1])!) {
    case .wait: steps.append("wait")
    case .done: steps.append("done")
    case .close(let animated): steps.append(animated ? "close" : "close now")
    }
  }
  return steps + answers
}
out["stories"] = [
  // Held back by iOS for four seconds, then open for a long time: no answer until the person's.
  "held": story(["down@0", "down@0.25", "down@4", "up moving@4.2", "up@5", "up@500"]),
  "heldThenX": story(["down@0", "down@4", "up@5", "x", "up@6", "down@7"]),
  "sent": story(["up@1", "sent", "x", "up@2", "down@3"]),
  // A dismissal UIKit dropped, and an X during a transition.
  "dropped": story(["up@1", "x", "up moving@1", "up@2", "up@3", "up@4", "down@5"]),
  "swiped": story(["up@1", "down@2"]),
  // MessageUI gives up before anything shows, iOS never says a word, and a sheet that comes too late.
  "gaveUp": story(["down@1", "x", "down@6"]),
  "silent": story(["down@1", "down@9.9", "down@10", "down@61"]),
  "tooLate": story(["down@1", "down@10", "up@12", "up@13", "down@14"]),
  "abandonedHeld": story(["down@1", "gone", "down@2", "up@4", "down@5"]),
]

// What is in the way
func way(_ chain: [PresenterLink], above: [PresenterLink]? = nil) -> String {
  guard let found = PresenterCheck.obstacle(chain: chain, above: above) else { return "free" }
  return [found.reason, found.detail ?? "", found.passing ? "passing" : "stays"].joined(separator: " ")
}
let page = PresenterLink(name: "Root", appOwned: true, transitioning: false)
let screen = PresenterLink(name: "RNSScreen", appOwned: true, transitioning: false)
let picker = PresenterLink(name: "PHPickerViewController", appOwned: false, transitioning: false)
let alert = PresenterLink(name: "UIAlertController", appOwned: false, transitioning: false, isAlert: true)
func changed(_ link: PresenterLink, moving: Bool = false, leaving: Bool = false) -> PresenterLink {
  var copy = link
  copy.transitioning = moving
  copy.leaving = leaving
  return copy
}
out["ways"] = [
  "chat": way([page]),
  "systemRoot": way([PresenterLink(name: "UIViewController", appOwned: false, transitioning: false)]),
  "ownSheet": way([page, screen]),
  "ownSheetComing": way([page, changed(screen, moving: true)]),
  "systemSheet": way([page, screen, picker]),
  "alert": way([page, alert]),
  "alertComing": way([changed(page, moving: true), changed(alert, moving: true)]),
  "alertLeaving": way([changed(page, moving: true), changed(alert, moving: true, leaving: true)]),
  "alertWindow": way([page], above: [page, alert]),
  "alertWindowLeaving": way([page], above: [page, changed(alert, leaving: true)]),
  "emptyWindow": way([page], above: [page]),
  "noScreen": way([]),
]

// From many threads at once, still one answer.
var raced = 0
let lock = NSLock()
let once = SettleOnce<Int> { _ in lock.lock(); raced += 1; lock.unlock() }
DispatchQueue.concurrentPerform(iterations: 64) { once($0) }
out["raced"] = raced

try? FileManager.default.removeItem(at: root)
let json = try JSONSerialization.data(withJSONObject: out, options: [.sortedKeys])
print(String(decoding: json, as: UTF8.self))
