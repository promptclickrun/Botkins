import Foundation

/// Keep a few final receipts for reconnection and retries. Neither drafts nor recipients are stored here.
struct WatchMessageResults {
  typealias Result = [String: Any]
  private var pending: [String: (Result) -> Void] = [:]
  private var completed: [Result] = []

  var ids: [String] { Array(pending.keys) }

  func status(_ id: String) -> Result? {
    if pending[id] != nil { return ["pending": id] }
    return completed.first { $0["requestId"] as? String == id }
  }

  mutating func begin(_ id: String, deliver: @escaping (Result) -> Void) -> Bool {
    guard pending.count < 4, status(id) == nil else { return false }
    pending[id] = deliver
    return true
  }

  mutating func finish(_ id: String, chatId: String?, problem: String?) {
    guard let deliver = pending.removeValue(forKey: id) else { return }
    var result: Result = ["kind": "messageResult", "requestId": id, "sent": problem == nil]
    result["chatId"] = chatId
    result["problem"] = problem
    if completed.count >= 4 { completed.removeFirst() }
    completed.append(result)
    deliver(result)
  }
}
