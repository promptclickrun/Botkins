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
let sent = lifecycle(); sent.finished(.submitted); sent.finished(.cancelled); sent.interrupted(); sent.dismissed(); sent.dismissed()
let swiped = lifecycle(); swiped.dismissed(); swiped.finished(.submitted); swiped.dismissed()
let failed = lifecycle(); failed.finished(.failed("compose-failed")); failed.dismissed()
let killed = lifecycle(); killed.interrupted(); killed.dismissed()
let lateResult = lifecycle(); lateResult.finished(.cancelled); lateResult.interrupted(); lateResult.dismissed()
let neverShown = lifecycle(); neverShown.notPresented(); neverShown.dismissed()
out["settled"] = settled
let rootController = PresenterLink(appOwned: true, transitioning: false)
let systemSheet = PresenterLink(appOwned: false, transitioning: false)
precondition(PresenterCheck.problem(foreground: true, chain: [rootController], overlayBusy: false) == nil)
precondition(PresenterCheck.problem(foreground: true, chain: [rootController, systemSheet], overlayBusy: false) != nil)
let lost = lifecycle()
lost.check(stillThere: true)
precondition(!lost.isSettled)
lost.check(stillThere: false)
precondition(lost.isSettled)

// X during presentation, followed by one dropped UIKit dismissal. A draft the
// person is still editing must never be dismissed by the presentation watch.
var closeAttempts: [Bool] = []
var closed: [MessageOutcome] = []
let draft = ComposeLifecycle { closed.append($0) }
func observe(_ attached: Bool, moving: Bool = false) {
  draft.check(stillThere: attached, transitioning: moving) { animated in closeAttempts.append(animated) }
}
observe(true)
precondition(closeAttempts.isEmpty)
draft.finished(.cancelled)
observe(true, moving: true)
precondition(closeAttempts.isEmpty)
observe(true)
precondition(closeAttempts == [true] && closed.isEmpty)
draft.finished(.submitted)
observe(true, moving: true)
observe(true)
precondition(closeAttempts == [true, false] && closed.isEmpty)
observe(false)
observe(true)
draft.dismissed()
precondition(closeAttempts == [true, false] && closed == [.cancelled])
let next = ComposeLifecycle { closed.append($0) }
next.finished(.submitted)
next.check(stillThere: true) { animate in precondition(animate); next.dismissed() }
precondition(closed == [.cancelled, .submitted])
out["closeAttempts"] = closeAttempts

// From many threads at once, still one answer.
var raced = 0
let lock = NSLock()
let once = SettleOnce<Int> { _ in lock.lock(); raced += 1; lock.unlock() }
DispatchQueue.concurrentPerform(iterations: 64) { once($0) }
out["raced"] = raced

try? FileManager.default.removeItem(at: root)
let json = try JSONSerialization.data(withJSONObject: out, options: [.sortedKeys])
print(String(decoding: json, as: UTF8.self))
