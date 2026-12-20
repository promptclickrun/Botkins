// swiftc targets/watch/{WatchIdentity,WatchProtocol,WatchThread}.swift tests/watch-model.swift -o /tmp/watch-model && /tmp/watch-model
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
    thread.finishSend(["sent": false, "problem": "Offline", "chatId": "new"])
    precondition(thread.problem == "Offline" && thread.composing && thread.draft == "  Hello  ")
    let retry = thread.beginSend()!
    precondition(retry["chatId"] as? String == "new")
    thread.finishSend(["accepted": true]) // Transport acknowledgement from an older iPhone.
    precondition(!thread.draft.isEmpty && thread.canSend)
    precondition(thread.beginSend() != nil)
    thread.finishSend(["sent": true, "chatId": "new"])
    precondition(!thread.sending && !thread.composing && thread.draft.isEmpty)
    print("Watch snapshot, identity and message checks passed.")
  }
}
