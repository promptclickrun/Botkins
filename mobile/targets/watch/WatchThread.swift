import Foundation
import Observation

/// Keep the recipient fixed while the system text entry UI is up, even if iPhone changes chats.
@MainActor @Observable
final class WatchThread {
  let computerId: String
  let bot: WatchBot
  var chatId: String?
  var draft = "" { didSet { problem = nil } }
  var composing = false
  var sending = false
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
    dictating = dictation
    composing = !dictation
  }

  var text: String { draft.trimmingCharacters(in: .whitespacesAndNewlines) }
  var tooLong: Bool { text.utf16.count > 1500 }
  var canSend: Bool { !sending && !text.isEmpty && !tooLong }

  func beginSend() -> [String: Any]? {
    guard canSend else { return nil }
    sending = true
    problem = nil
    var request = target
    request["command"] = "sendMessage"
    request["requestId"] = UUID().uuidString
    request["text"] = text
    return request
  }

  func finishSend(_ reply: [String: Any]) {
    sending = false
    // A newly created thread can survive a failed send. Keep its ID for the retry.
    if let id = reply["chatId"] as? String { chatId = id }
    guard reply["sent"] as? Bool == true else {
      problem = reply["problem"] as? String ?? "Update Botkins on your iPhone."
      return
    }
    draft = ""
    composing = false
  }
}
