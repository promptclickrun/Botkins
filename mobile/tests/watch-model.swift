// swiftc targets/watch/{WatchIdentity,WatchProtocol,WatchThread}.swift modules/botkins-watch/ios/WatchMessageResults.swift tests/watch-model.swift -o /tmp/watch-model && /tmp/watch-model
import Foundation

@main
enum WatchModelTests {
  @MainActor static func main() throws {
    let json = """
      {
        "protocol":1,"revision":4,"at":100,"computer":{"id":"host","name":"Computer","online":true},
        "bot":{"id":"b","name":"Brim","role":"","look":{"head":"brim","palette":"original"}},
        "primaryChatId":"chat","hydrating":false,
        "chat":{"id":"chat","botId":"b","title":"Private title","updatedAt":12,"activity":"",
          "messages":[{"id":"u","who":"you","text":"Private message","final":true}]},
        "voice":{"status":"listening","muted":false,"push":false,"level":0}
      }
      """
    let snapshot = try JSONDecoder().decode(WatchSnapshot.self, from: Data(json.utf8))
    let bot = snapshot.bot!
    let cached = snapshot.withIdleVoice(revision: 0)
    precondition(!cached.voice.active && cached.primaryChatId == "chat")
    let identity = WatchIdentity(name: bot.name, look: bot.look)
    let fields = try JSONSerialization.jsonObject(with: JSONEncoder().encode(identity)) as! [String: Any]
    precondition(Set(fields.keys) == ["name", "look"])

    func empty(_ hydrating: Bool, computer: String = "host") -> WatchSnapshot {
      WatchSnapshot(version: 1, revision: 8, at: 120, computer: WatchComputer(id: computer, name: "", online: true),
                    bot: nil, primaryChatId: nil, hydrating: hydrating, bots: nil, sessions: nil, chat: nil, voice: cached.voice)
        .mergingHydrated(from: cached)
    }
    precondition(empty(true).bot?.id == "b")
    precondition(empty(false).bot == nil)
    precondition(empty(true, computer: "other").bot == nil)

    let thread = WatchThread(computerId: "host", bot: bot, chatId: nil)
    thread.compose(dictation: false)
    thread.draft = "   "
    precondition(thread.beginSend() == nil)
    thread.draft = String(repeating: "🌱", count: 751)
    precondition(thread.tooLong && !thread.canSend)
    thread.draft = "  Hello  "
    let first = thread.beginSend()!
    precondition(first["text"] as? String == "Hello" && first["chatId"] == nil)
    precondition(first["botId"] as? String == bot.id && first["computerId"] as? String == "host")
    precondition(thread.beginSend() == nil)
    let firstId = thread.requestId!
    precondition(first["separateResult"] as? Bool == true)
    precondition(!thread.finishSend(["pending": firstId], for: firstId) && thread.sending)
    precondition(!thread.finishSend(["sent": true], for: "another") && thread.sending)
    precondition(!thread.finishSend(["sent": true, "requestId": "another"], for: firstId) && thread.sending)
    thread.finishSend(["sent": false, "problem": "Offline", "chatId": "new"], for: firstId)
    precondition(thread.problem == "Offline" && thread.composing && thread.draft == "  Hello  ")
    let retry = thread.beginSend()!
    precondition(retry["chatId"] as? String == "new")
    thread.finishSend(["accepted": true], for: thread.requestId!) // An older iPhone's transport ack.
    precondition(!thread.draft.isEmpty && thread.canSend)
    precondition(thread.beginSend() != nil)
    thread.finishSend(["sent": true, "chatId": "new"], for: thread.requestId!)
    precondition(!thread.sending && !thread.composing && thread.draft.isEmpty)

    precondition(!thread.acceptDictation(nil) && !thread.acceptDictation("  "))
    precondition(thread.draft.isEmpty && !thread.composing)
    thread.draft = "Unsent keyboard draft"
    precondition(thread.acceptDictation("  Just the transcript  ") && !thread.composing)
    let spoken = thread.beginSend()!
    precondition(spoken["text"] as? String == "Just the transcript")
    precondition(!thread.acceptDictation("second tap") && thread.beginSend() == nil)
    let id = thread.requestId!
    var phone = WatchMessageResults()
    var delivered = 0
    precondition(phone.begin(id) { _ in delivered += 1 })
    precondition(!phone.begin(id) { _ in fatalError("duplicate dispatch") })
    precondition(!thread.finishSend(phone.status(id)!, for: id) && thread.sending)
    // The wrist went down and the live receipt was lost. A status query recovers the result.
    phone.finish(id, chatId: "new", problem: nil)
    phone.finish(id, chatId: nil, problem: "late error")
    precondition(delivered == 1 && !phone.begin(id) { _ in fatalError("duplicate dispatch") })
    thread.unconfirmed(id)
    precondition(thread.composing && thread.beginSend()?["requestId"] as? String == id)
    precondition(thread.finishSend(phone.status(id)!, for: id))
    precondition(!thread.finishSend(phone.status(id)!, for: id))
    precondition(thread.draft == "Unsent keyboard draft" && !thread.composing)
    thread.draft = ""
    precondition(!thread.acceptDictation(String(repeating: "a", count: 1501)))
    precondition(thread.composing && thread.tooLong)
    thread.draft = ""
    precondition(thread.acceptDictation("Try again"))
    _ = thread.beginSend()
    let lost = thread.requestId!
    thread.unconfirmed(lost)
    thread.draft = "Edited"
    precondition(!thread.finishSend(["sent": true], for: lost) && thread.draft == "Edited")
    _ = thread.beginSend()
    precondition(thread.requestId != lost)
    thread.finishSend(["sent": false, "problem": "Offline"], for: thread.requestId!)
    precondition(thread.draft == "Edited" && thread.problem == "Offline" && thread.composing)
    // Re-dictating after a failure also submits in one step and never adds a prior draft.
    precondition(thread.acceptDictation("First try"))
    _ = thread.beginSend()
    thread.finishSend(["sent": false, "problem": "Offline"], for: thread.requestId!)
    precondition(thread.acceptDictation("Second try") && !thread.composing)
    precondition(thread.beginSend()?["text"] as? String == "Second try")
    thread.finishSend(["sent": true], for: thread.requestId!)
    precondition(thread.draft == "Edited")
    print("Watch snapshot, identity and message checks passed.")
  }
}
