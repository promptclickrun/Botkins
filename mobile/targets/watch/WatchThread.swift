import Foundation
import Observation

/// Keep the recipient fixed while the system text entry UI is up, even if iPhone changes chats.
@MainActor @Observable
final class WatchThread {
  let computerId: String
  let bot: WatchBot
  var chatId: String?
  var draft = "" {
    didSet {
      problem = nil
      if !sending && oldValue != draft { requestId = nil }
    }
  }
  var composing = false
  private(set) var sending = false
  private(set) var requestId: String?
  private var priorDraft: String?
  var problem: String?
  var dictating = false

  init(computerId: String, bot: WatchBot, chatId: String?) {
    self.computerId = computerId
    self.bot = bot
    self.chatId = chatId
  }

  var target: [String: Any] {
    var value = ["computerId": computerId, "botId": bot.id]
    value["chatId"] = chatId
    return value
  }

  func compose(dictation: Bool) {
    guard !sending else { return }
    dictating = dictation
    composing = !dictation
  }

  var text: String { draft.trimmingCharacters(in: .whitespacesAndNewlines) }
  var tooLong: Bool { text.utf16.count > 1500 }
  var canSend: Bool { !sending && !text.isEmpty && !tooLong }

  /// The system Send button approves only what the user saw in dictation.
  func acceptDictation(_ result: String?) -> Bool {
    guard !sending, let words = result?.trimmingCharacters(in: .whitespacesAndNewlines), !words.isEmpty else { return false }
    // A new dictation can replace a failed transcript without adding the user's
    // keyboard draft to either send. An unchanged retry keeps its request ID.
    if text != words {
      if !text.isEmpty && priorDraft == nil { priorDraft = draft }
      draft = words
    }
    composing = tooLong
    return canSend
  }

  func beginSend() -> [String: Any]? {
    guard canSend else { return nil }
    sending = true
    problem = nil
    // Reuse the ID only for an unresolved send of the very same draft.
    if requestId == nil { requestId = UUID().uuidString }
    var request = target
    request["command"] = "sendMessage"
    request["requestId"] = requestId
    request["separateResult"] = true
    request["text"] = text
    return request
  }

  func unconfirmed(_ id: String) {
    guard requestId == id, sending else { return }
    sending = false
    composing = true
    problem = "Check the chat before trying again."
  }

  @discardableResult
  func finishSend(_ reply: [String: Any], for id: String) -> Bool {
    guard requestId == id, reply["pending"] == nil else { return false }
    if let receiptId = reply["requestId"] as? String, receiptId != id { return false }
    sending = false
    requestId = nil
    // A newly created thread can survive a failed send. Keep its ID for the retry.
    if let id = reply["chatId"] as? String { chatId = id }
    if reply["sent"] as? Bool == true {
      draft = priorDraft ?? ""
      priorDraft = nil
      composing = false
    } else {
      problem = reply["problem"] as? String ?? "Update Botkins on your iPhone."
      composing = true
    }
    return true
  }
}
