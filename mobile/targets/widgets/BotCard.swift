// A Botkin's Live Activity ("activity-bots-v1"; docs/live-cards.md; the mockups in
// design/mockups/widgets-live-activities.html): on the Lock Screen and in the Dynamic Island.
//
// One chat: the Botkin, the model and the chat, how long it has been at it, the last steps as they
// run and the latest sentence of thinking; once done, the reply's first line. A chat that needs the
// person: what it asks, with buttons. Two or three chats: one row each. The words come from the
// sealed part (Sealed.swift); without it (previews off, or no key yet) the card shows what Apple may
// see: phases, counts and times.
import ActivityKit
import AppIntents
import SwiftUI
import WidgetKit

enum Tone {
  static let amber = Color(hex: "#F2BA4B")
  static let ok = Color(hex: "#9AD58A")
  static let bad = Color(hex: "#FF9C8A")
  static let risky = Color(hex: "#FF8C78")
  static let muted = Color.white.opacity(0.64)
  static let faint = Color.white.opacity(0.40)
  static let pill = Color.white.opacity(0.15)
}

/// The eyes for a chat's phase: a state's own expression, else the Botkin's own eyes.
func expression(_ phase: String?, own: String) -> String {
  switch phase {
  case "done": return "smile"
  case "needs-you", "thinking": return "curious"
  case "waiting": return "sleepy"
  default: return own.isEmpty ? "oval" : own
  }
}

/// SF Symbols for a step's kind (link-host/cards.mjs, stepKind).
func stepSymbol(_ kind: String) -> String {
  switch kind {
  case "run": return "apple.terminal"
  case "read": return "doc.text"
  case "edit": return "pencil"
  case "search": return "magnifyingglass"
  case "web": return "globe"
  case "helper": return "person.2"
  default: return "wrench.and.screwdriver"
  }
}

/// How long a finished turn took: "42s", "3m 12s", "1h 4m".
func tookWords(_ start: Double, _ end: Double?) -> String? {
  guard let end, end >= start else { return nil }
  let seconds = Int((end - start).rounded())
  if seconds < 60 { return "\(max(1, seconds))s" }
  if seconds < 3600 { return "\(seconds / 60)m \(seconds % 60)s" }
  return "\(seconds / 3600)h \((seconds % 3600) / 60)m"
}

/// A count that runs by itself from `start`, with no updates.
struct Running: View {
  let since: Double
  var alignment: TextAlignment = .trailing
  var body: some View {
    Text(timerInterval: Date(timeIntervalSince1970: since)...Date.distantFuture, countsDown: false)
      .monospacedDigit()
      .multilineTextAlignment(alignment)
  }
}

/// A model provider's mark (assets/provider-<id>.png). Claude's and Antigravity's keep their colors; the others take the text's.
struct ProviderMark: View {
  let id: String?
  var size: CGFloat = 12
  var body: some View {
    if let id, let picture = UIImage(named: "provider-\(id).png") {
      if id == "claude" || id == "antigravity" {
        Image(uiImage: picture).resizable().interpolation(.high).scaledToFit().frame(width: size, height: size).accessibilityHidden(true)
      } else {
        Image(uiImage: picture).renderingMode(.template).resizable().interpolation(.high).scaledToFit().frame(width: size, height: size).accessibilityHidden(true)
      }
    }
  }
}

/// One of a card's buttons: an answer (an App Intent, iOS 17), or a link into the app.
struct CardButton: View {
  enum Kind { case plain, primary, risky }
  let words: String
  var symbol: String?
  var kind: Kind = .plain
  var fit = false
  var intent: AnswerIntentBox?
  var link: URL?

  var body: some View {
    let label = HStack(spacing: 5) {
      if let symbol { Image(systemName: symbol).font(.system(size: 12, weight: .semibold)) }
      Text(words).lineLimit(1).minimumScaleFactor(0.8)
    }
    .font(.system(size: 13.5, weight: .semibold))
    .foregroundStyle(kind == .plain ? Color.white : kind == .primary ? Color.black : Color(hex: "#2A0D08"))
    .padding(.horizontal, 12)
    .frame(height: 34)
    .frame(maxWidth: fit ? nil : .infinity)
    .background(Capsule().fill(kind == .plain ? Tone.pill : kind == .primary ? Color.white : Tone.risky))

    if #available(iOS 17.0, *) {
      if let intent {
        Button(intent: intent.make()) { label }.buttonStyle(.plain)
      } else if let link {
        Link(destination: link) { label }
      } else {
        label
      }
    } else if let link {
      Link(destination: link) { label }
    } else {
      label
    }
  }
}

/// An answer, made into an App Intent only on a system that has them.
struct AnswerIntentBox {
  let request: String
  let chat: String
  let card: String
  let action: String
  var value = ""
  let words: String
  let host: String?

  @available(iOS 17.0, *)
  func make() -> AnswerIntent {
    AnswerIntent(request: request, chat: chat, card: card, action: action, value: value, words: words, host: host)
  }
}

/// Everything a card's views read, worked out once.
struct CardModel {
  let about: BotkinActivityAttributes
  let state: BotkinActivityAttributes.ContentState
  let detail: CardDetail?
  let host: String?
  let models: [String: String]
  /// The preferred computer's Botkins by raw id, with fallbacks from other snapshot computers.
  let bots: [String: Snapshot.Bot]
  /// Every snapshot computer's Botkins by computer id then raw bot id (for `rh~host~id` lookups).
  private let botsByHost: [String: [String: Snapshot.Bot]]
  let stale: Bool

  /// From what a card would hold, for previews.
  init(about: BotkinActivityAttributes, state: BotkinActivityAttributes.ContentState, detail: CardDetail?, host: String? = nil, models: [String: String] = [:], bots: [String: Snapshot.Bot] = [:], botsByHost: [String: [String: Snapshot.Bot]] = [:], stale: Bool = false) {
    self.about = about
    self.state = state
    self.detail = detail
    self.host = host
    self.models = models
    self.bots = bots
    self.botsByHost = botsByHost
    self.stale = stale
  }

  /// Indexes a snapshot's computers with `primaryHost` prioritized first, then `snapshot.inUse`, then the rest.
  static func indexSnapshot(_ snapshot: Snapshot?, primaryHost: String?) -> (models: [String: String], bots: [String: Snapshot.Bot], botsByHost: [String: [String: Snapshot.Bot]]) {
    guard let snapshot else { return ([:], [:], [:]) }
    let ordered = snapshot.computers.map { ($0.key, $0.value) }.sorted { a, b in
      if let primaryHost, a.0 != b.0 {
        if a.0 == primaryHost { return true }
        if b.0 == primaryHost { return false }
      }
      if let inUse = snapshot.inUse, a.0 != b.0 {
        if a.0 == inUse { return true }
        if b.0 == inUse { return false }
      }
      return a.1.name != b.1.name ? a.1.name < b.1.name : a.0 < b.0
    }
    var mergedModels: [String: String] = [:]
    var flatBots: [String: Snapshot.Bot] = [:]
    var byHost: [String: [String: Snapshot.Bot]] = [:]
    for (hostId, comp) in ordered {
      for (modelId, modelName) in comp.models where mergedModels[modelId] == nil {
        mergedModels[modelId] = modelName
      }
      let map = Dictionary(comp.bots.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
      byHost[hostId] = map
      for (botId, bot) in map where flatBots[botId] == nil {
        flatBots[botId] = bot
      }
    }
    return (mergedModels, flatBots, byHost)
  }

  init(_ context: ActivityViewContext<BotkinActivityAttributes>) {
    about = context.attributes
    state = context.state
    let opened = Sealed.open(state.previewsOff == true ? nil : state.sealed, folder: Snapshot.appGroupFolder(), chatIds: (state.chats ?? []).map(\.id))
    detail = opened?.detail
    host = opened?.host
    let indexed = CardModel.indexSnapshot(Snapshot.load(), primaryHost: opened?.host)
    models = indexed.models
    bots = indexed.bots
    botsByHost = indexed.botsByHost
    stale = context.isStale
  }

  /// Resolves a row's bot id (raw id or unified `rh~<host>~<rawId>`) against snapshot computers.
  func snapshotBot(_ id: String?) -> Snapshot.Bot? {
    guard let id, !id.isEmpty else { return nil }
    if let direct = bots[id] { return direct }
    if id.hasPrefix("rh~") {
      let rest = id.dropFirst(3)
      if let sep = rest.firstIndex(of: "~") {
        let encodedHost = String(rest[..<sep])
        let rawId = String(rest[rest.index(after: sep)...])
        if !rawId.isEmpty {
          let hostId = encodedHost.removingPercentEncoding ?? encodedHost
          if !hostId.isEmpty, let matched = botsByHost[hostId]?[rawId] { return matched }
          if let fallback = bots[rawId] { return fallback }
        }
      }
    }
    return nil
  }

  var chats: [BotkinActivityAttributes.ContentState.Chat] { state.chats ?? [] }
  var first: BotkinActivityAttributes.ContentState.Chat? { chats.first }
  /// The card shows one chat in full: it has one, or the first needs the person.
  var single: Bool { chats.count == 1 || first?.phase == "needs-you" }
  /// The chats at work or waiting for the person on the whole card (the ones in `more` too); an older computer sends no counts, so the rows count.
  var working: Int {
    if let busy = state.working { return busy + (state.asking ?? 0) }
    return chats.filter { $0.phase == "working" || $0.phase == "thinking" || $0.phase == "needs-you" }.count
  }
  var others: Int { max(0, chats.count - 1) + (state.more ?? 0) }

  func words(_ chat: BotkinActivityAttributes.ContentState.Chat) -> CardDetail.Chat? { detail?.chat(chat.id) }
  /// "Fable 5.2 · Fix login refresh", from what the phone can see. A card led by a request names how many other chats it has.
  func subtitle(_ chat: BotkinActivityAttributes.ContentState.Chat) -> String {
    let model = words(chat)?.m.flatMap { models[$0] }
    let more = chat.phase == "needs-you" && others > 0 ? "+\(others) more" : nil
    return [chat.phase == "needs-you" ? nil : model, words(chat)?.t, more].compactMap { $0 }.joined(separator: " · ")
  }
  func steps(_ chat: BotkinActivityAttributes.ContentState.Chat) -> String { chat.steps == 1 ? "1 step" : "\(chat.steps) steps" }
  /// What a chat is doing, in a few words: its own when the phone can read them, else the phase's.
  func label(_ chat: BotkinActivityAttributes.ContentState.Chat) -> String {
    if let words = words(chat)?.l { return words }
    switch chat.phase {
    case "needs-you": return "Needs you"
    case "thinking": return "Thinking…"
    case "done": return "Done"
    case "failed": return "Stopped"
    default: return "Working…"
    }
  }
}

// ── The Lock Screen ─────────────────────────────────────────────────────────────────────────

struct BotCardLock: View {
  let model: CardModel

  var body: some View {
    Group {
      if model.single, let first = model.first {
        SingleChat(model: model, chat: first, island: false)
      } else {
        ManyChats(model: model, island: false)
      }
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 12)
    .environment(\.colorScheme, .dark)
  }
}

@available(iOS 18.0, *)
struct BotCardAdaptive: View {
  @Environment(\.activityFamily) private var family
  let model: CardModel

  var body: some View {
    if family == .small {
      BotCardSmall(model: model)
    } else {
      BotCardLock(model: model)
    }
  }
}

/// The ActivityFamily.small presentation used in CarPlay and the Watch Smart Stack. It is glance
/// only: one chat, one status, and the existing URL to open the full conversation on iPhone.
struct BotCardSmall: View {
  let model: CardModel

  var body: some View {
    let chat = model.first
    HStack(spacing: 10) {
      BotkinFace(
        look: Look(model.about),
        expression: expression(chat?.phase, own: model.about.eyes),
        size: 38
      )
      VStack(alignment: .leading, spacing: 2) {
        Text(model.about.botName)
          .font(.system(size: 15, weight: .semibold))
          .lineLimit(1)
        Text(model.stale ? "Open Botkins for the latest" : (chat.flatMap { compactLine($0) } ?? "Open Botkins"))
          .font(.system(size: 12.5, weight: .medium))
          .foregroundStyle(chat?.phase == "needs-you" ? Tone.amber : Color.white.opacity(0.72))
          .lineLimit(1)
      }
      Spacer(minLength: 4)
      if let chat {
        SmallCardState(model: model, chat: chat)
      }
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 12)
    .environment(\.colorScheme, .dark)
  }

  private func compactLine(_ chat: BotkinActivityAttributes.ContentState.Chat) -> String {
    let title = model.words(chat)?.t
    let label = model.label(chat)
    return [title, chat.phase == "needs-you" ? "Needs you" : label].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
  }
}

private struct SmallCardState: View {
  let model: CardModel
  let chat: BotkinActivityAttributes.ContentState.Chat

  var body: some View {
    VStack(alignment: .trailing, spacing: 2) {
      switch chat.phase {
      case "needs-you":
        Image(systemName: "questionmark.circle.fill")
          .foregroundStyle(Tone.amber)
        Text("Needs you").font(.system(size: 10, weight: .semibold)).foregroundStyle(Tone.amber)
      case "done":
        Image(systemName: "checkmark.circle.fill").foregroundStyle(Tone.ok)
        Text(tookWords(chat.startedAt, chat.finishedAt) ?? "Done")
          .font(.system(size: 10, weight: .semibold))
          .foregroundStyle(Tone.ok)
      case "failed":
        Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(Tone.bad)
        Text("Stopped").font(.system(size: 10, weight: .semibold)).foregroundStyle(Tone.bad)
      default:
        Running(since: chat.startedAt)
          .font(.system(size: 12, weight: .semibold))
          .monospacedDigit()
        Text(model.steps(chat)).font(.system(size: 10)).foregroundStyle(Tone.muted)
      }
    }
    .frame(width: 56)
  }
}

/// The header: the Botkin, its name, the model and the chat, and the time.
struct CardHeader: View {
  let model: CardModel
  let chat: BotkinActivityAttributes.ContentState.Chat
  var size: CGFloat = 44

  var body: some View {
    HStack(spacing: 11) {
      BotkinFace(look: Look(model.about), expression: expression(chat.phase, own: model.about.eyes), size: size)
        .padding(.leading, -4)
      VStack(alignment: .leading, spacing: 2) {
        Text(model.about.botName).font(.system(size: 16, weight: .semibold)).lineLimit(1)
        HStack(spacing: 5) {
          ProviderMark(id: chat.provider)
          let subtitle = model.subtitle(chat)
          if !subtitle.isEmpty { Text(subtitle).lineLimit(1) }
        }
        .font(.system(size: 12.5))
        .foregroundStyle(Tone.muted)
      }
      Spacer(minLength: 6)
      CardTime(model: model, chat: chat)
    }
  }
}

/// The time on the right: a running count, or how long it took; with the step count or the state under it.
struct CardTime: View {
  let model: CardModel
  let chat: BotkinActivityAttributes.ContentState.Chat

  var body: some View {
    VStack(alignment: .trailing, spacing: 1) {
      switch chat.phase {
      case "needs-you":
        if chat.ask == "risky" {
          Label("Can't be undone", systemImage: "exclamationmark.triangle").font(.system(size: 12, weight: .semibold)).foregroundStyle(Tone.bad)
        } else {
          Text("Needs you").font(.system(size: 13, weight: .semibold)).foregroundStyle(Tone.amber)
        }
      case "done", "failed":
        HStack(spacing: 4) {
          if chat.phase == "done" { Image(systemName: "checkmark").font(.system(size: 13, weight: .bold)).foregroundStyle(Tone.ok) }
          if let took = tookWords(chat.startedAt, chat.finishedAt) {
            Text(took).font(.system(size: 16, weight: .semibold)).monospacedDigit().foregroundStyle(chat.phase == "failed" ? Tone.bad : Color.white)
          }
        }
        Text((chat.phase == "done" ? "Done" : model.label(chat)) + " · " + model.steps(chat)).font(.system(size: 11)).foregroundStyle(Tone.faint)
      default:
        Running(since: chat.startedAt).font(.system(size: 16, weight: .semibold)).frame(maxWidth: 64, alignment: .trailing)
        Text(chat.phase == "thinking" && chat.steps == 0 ? "Thinking…" : model.steps(chat)).font(.system(size: 11)).foregroundStyle(chat.phase == "thinking" ? Tone.amber : Tone.faint)
      }
    }
  }
}

/// One chat in full.
struct SingleChat: View {
  let model: CardModel
  let chat: BotkinActivityAttributes.ContentState.Chat
  let island: Bool

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      if !island { CardHeader(model: model, chat: chat) }
      let words = model.words(chat)
      switch chat.phase {
      case "needs-you":
        AskBlock(model: model, chat: chat).padding(.top, island ? 4 : 9)
      case "done":
        if let reply = words?.r {
          Text(reply).font(.system(size: 13)).foregroundStyle(Color.white.opacity(0.9)).lineLimit(2).padding(.top, 9)
        }
      case "failed":
        HStack(spacing: 8) {
          CardButton(words: "Open chat", symbol: "bubble.left", link: Links.chat(chat.id, host: model.host))
          CardButton(words: "Try again", symbol: "arrow.counterclockwise", kind: .primary, intent: AnswerIntentBox(request: "", chat: chat.id, card: model.about.key, action: "retry", words: "Trying again", host: model.host), link: Links.chat(chat.id, host: model.host))
        }
        .padding(.top, 10)
      default:
        Stream(model: model, chat: chat, island: island)
      }
      if model.stale && chat.phase != "done" && chat.phase != "failed" {
        Text("Open Botkins for the latest").font(.system(size: 11)).foregroundStyle(Tone.faint).padding(.top, 6)
      }
    }
  }
}

/// The last steps as they run, and the latest sentence of thinking.
struct Stream: View {
  let model: CardModel
  let chat: BotkinActivityAttributes.ContentState.Chat
  let island: Bool

  var body: some View {
    let words = model.words(chat)
    let steps = Array((words?.s ?? []).suffix(island ? 1 : 3))
    VStack(alignment: .leading, spacing: 2) {
      if steps.isEmpty {
        if words == nil || chat.phase != "thinking" {
          // Without the words: what Apple may see.
          Text(model.label(chat)).font(.system(size: 13, weight: .semibold)).lineLimit(1)
        }
      }
      ForEach(steps, id: \.self) { step in
        HStack(spacing: 8) {
          Image(systemName: stepSymbol(step.k)).font(.system(size: 11)).frame(width: 14)
          Text(step.l).lineLimit(1)
          Spacer(minLength: 4)
          if step.d == 1 {
            Image(systemName: "checkmark").font(.system(size: 11, weight: .bold)).foregroundStyle(Tone.ok)
          } else if step.d == 2 {
            Image(systemName: "xmark").font(.system(size: 11, weight: .bold)).foregroundStyle(Tone.bad)
          } else if let at = step.at {
            Running(since: at).font(.system(size: 12)).foregroundStyle(Tone.muted).frame(maxWidth: 44, alignment: .trailing)
          }
        }
        .font(.system(size: 13, weight: step.d == 0 ? .semibold : .regular))
        .foregroundStyle(step.d == 0 ? Color.white : Tone.muted)
        .frame(height: 18)
      }
      if let thought = words?.th {
        HStack(alignment: .firstTextBaseline, spacing: 7) {
          Image(systemName: "sparkle").font(.system(size: 10)).foregroundStyle(Tone.amber)
          Text(thought).italic().lineLimit(steps.isEmpty && !island ? 3 : 1)
        }
        .font(.system(size: 12.5))
        .foregroundStyle(Tone.muted)
        .padding(.top, steps.isEmpty ? 0 : 5)
      }
    }
    .padding(.top, island ? 6 : 10)
  }
}

/// What a chat asks the person, and the buttons that answer it (docs/live-cards.md, section 4: `ask`).
struct AskBlock: View {
  let model: CardModel
  let chat: BotkinActivityAttributes.ContentState.Chat

  var body: some View {
    let ask = model.words(chat)?.q
    VStack(alignment: .leading, spacing: 8) {
      // A command says what is asked by itself ("Run a command" would only take a line).
      if ask?.p == nil {
        Text(ask?.t ?? "Open Botkins to answer").font(.system(size: 14, weight: .semibold)).lineLimit(2)
      }
      if let preview = ask?.p {
        Text(preview)
          .font(.system(size: 12, design: .monospaced))
          .lineLimit(1)
          .padding(.horizontal, 10)
          .padding(.vertical, 7)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(RoundedRectangle(cornerRadius: 10).fill(Color.white.opacity(0.08)))
          .overlay(RoundedRectangle(cornerRadius: 10).stroke(chat.ask == "risky" ? Tone.bad.opacity(0.45) : Color.clear, lineWidth: 1))
      }
      if let sent = model.state.sent {
        Label("Sent: " + sent, systemImage: "checkmark").font(.system(size: 13, weight: .semibold)).foregroundStyle(Tone.ok).frame(height: 34)
      } else {
        AskButtons(model: model, chat: chat, ask: ask)
      }
    }
  }
}

struct AskButtons: View {
  let model: CardModel
  let chat: BotkinActivityAttributes.ContentState.Chat
  let ask: CardDetail.Ask?

  private func answer(_ action: String, _ words: String, value: String = "") -> AnswerIntentBox? {
    guard let ask else { return nil }
    return AnswerIntentBox(request: ask.id, chat: chat.id, card: model.about.key, action: action, value: value, words: words, host: model.host)
  }

  var body: some View {
    let open = model.host.flatMap { host in ask.map { Links.request($0.id, host: host) } } ?? Links.chat(chat.id, host: model.host)
    if let ask, chat.ask == "approve", ask.k != "open" {
      HStack(spacing: 8) {
        CardButton(words: "Deny", fit: true, intent: answer("deny", "Deny"), link: open)
        CardButton(words: "Allow once", kind: .primary, intent: answer("approve", "Allow once"), link: open)
        if ask.rm == true { CardButton(words: "Allow for this chat", intent: answer("remember", "Allow for this chat"), link: open) }
      }
    } else if let ask, chat.ask == "risky", ask.k != "open" {
      HStack(spacing: 8) {
        CardButton(words: "Deny", intent: answer("deny", "Deny"), link: open)
        // Never answered from here: the app asks for Face ID first.
        CardButton(words: "Allow once", symbol: "lock.fill", kind: .risky, link: Links.answer(request: ask.id, chat: chat.id, host: model.host))
      }
    } else if let ask, chat.ask == "question", ask.k != "open", (!(ask.ch ?? []).isEmpty || ask.free == true) {
      // A question whose choices didn't fit the sealed part comes with none and `k` "open": it
      // falls to "Open to answer" below, since a button may only ever send a choice word for word.
      let choices = ask.ch ?? []
      // One row always: with three choices, Reply… is its symbol alone.
      HStack(spacing: 8) {
        ForEach(choices, id: \.self) { choice in CardButton(words: choice, intent: answer("answer", choice, value: choice), link: open) }
        if ask.free == true {
          if choices.count >= 3 {
            Link(destination: open) {
              Image(systemName: "arrowshape.turn.up.left").font(.system(size: 13, weight: .semibold)).foregroundStyle(.white)
                .frame(width: 40, height: 34).background(Capsule().fill(Tone.pill))
            }
            .accessibilityLabel("Reply")
          } else {
            CardButton(words: "Reply…", symbol: "arrowshape.turn.up.left", fit: true, link: open)
          }
        }
      }
    } else {
      HStack {
        CardButton(words: "Open to answer", symbol: chat.ask == "open" ? "lock.fill" : nil, kind: .primary, fit: true, link: open)
        Spacer(minLength: 0)
      }
    }
  }
}

/// Two or three chats: one row each. A tap on a row opens that chat.
struct ManyChats: View {
  let model: CardModel
  let island: Bool

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      if !island {
        HStack(spacing: 11) {
          BotkinFace(look: Look(model.about), expression: expression(model.first?.phase, own: model.about.eyes), size: 40).padding(.leading, -4)
          VStack(alignment: .leading, spacing: 2) {
            Text(model.about.botName).font(.system(size: 16, weight: .semibold)).lineLimit(1)
            Text(chatsLine(model)).font(.system(size: 12.5)).foregroundStyle(Tone.muted)
          }
          Spacer(minLength: 0)
        }
      }
      VStack(spacing: 2) {
        ForEach(model.chats, id: \.id) { chat in
          Link(destination: Links.chat(chat.id, host: model.host)) { ChatRow(model: model, chat: chat) }
        }
      }
      .padding(.top, island ? 4 : 9)
    }
  }
}

func chatsLine(_ model: CardModel) -> String {
  let total = model.chats.count + (model.state.more ?? 0)
  return model.working > 0 ? "\(total) chats · \(model.working) working" : "\(total) chats"
}

struct ChatRow: View {
  let model: CardModel
  let chat: BotkinActivityAttributes.ContentState.Chat

  var body: some View {
    let over = chat.phase == "done" || chat.phase == "failed"
    HStack(spacing: 8) {
      ProviderMark(id: chat.provider).foregroundStyle(Tone.muted)
      Text(model.words(chat)?.t ?? (model.about.botName.isEmpty ? "Botkins" : model.about.botName)).font(.system(size: 13, weight: .semibold)).foregroundStyle(over ? Tone.muted : Color.white).lineLimit(1).layoutPriority(1)
      Text(chat.phase == "done" ? "" : model.label(chat)).font(.system(size: 13)).foregroundStyle(chat.phase == "needs-you" ? Tone.amber : Tone.muted).lineLimit(1)
      Spacer(minLength: 4)
      if chat.phase == "done" {
        HStack(spacing: 3) {
          Image(systemName: "checkmark").font(.system(size: 10, weight: .bold))
          Text(tookWords(chat.startedAt, chat.finishedAt) ?? "Done").monospacedDigit()
        }
        .font(.system(size: 12.5)).foregroundStyle(Tone.ok)
      } else if chat.phase == "failed" {
        Text(tookWords(chat.startedAt, chat.finishedAt) ?? "").font(.system(size: 12.5)).monospacedDigit().foregroundStyle(Tone.bad)
      } else {
        Running(since: chat.startedAt).font(.system(size: 12.5)).foregroundStyle(Tone.muted).frame(maxWidth: 44, alignment: .trailing)
      }
    }
    .frame(height: 22)
  }
}

// ── The Dynamic Island ─────────────────────────────────────────────────────────────────────────

/// The Botkin with a small badge: the provider's mark, or a question mark when it needs the person.
struct IslandFace: View {
  let model: CardModel
  let size: CGFloat

  var body: some View {
    let first = model.first
    BotkinFace(look: Look(model.about), expression: expression(first?.phase, own: model.about.eyes), size: size)
      .overlay(alignment: .bottomTrailing) {
        if first?.phase == "needs-you" {
          Text("?").font(.system(size: size * 0.36, weight: .heavy)).foregroundStyle(.black)
            .frame(width: size * 0.5, height: size * 0.5).background(Circle().fill(Tone.amber)).offset(x: 3, y: 2)
        } else if let provider = first?.provider {
          ProviderMark(id: provider, size: size * 0.34).foregroundStyle(.white)
            .frame(width: size * 0.5, height: size * 0.5).background(Circle().fill(.black)).offset(x: 3, y: 2)
        }
      }
  }
}

struct IslandTrailing: View {
  let model: CardModel
  var body: some View {
    if let first = model.first {
      switch first.phase {
      case "needs-you": Image(systemName: "questionmark.circle.fill").foregroundStyle(Tone.amber)
      case "done": Image(systemName: "checkmark.circle.fill").foregroundStyle(Tone.ok)
      case "failed": Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(Tone.bad)
      default: Running(since: first.startedAt).font(.system(size: 14, weight: .semibold)).frame(maxWidth: 46)
      }
    }
  }
}

/// The expanded island's bottom: the same as the Lock Screen, without the header the island draws in its own regions.
struct IslandBottom: View {
  let model: CardModel
  var body: some View {
    Group {
      if model.single, let first = model.first {
        VStack(alignment: .leading, spacing: 0) {
          SingleChat(model: model, chat: first, island: true)
          if first.phase == "working" || first.phase == "thinking" {
            HStack(spacing: 8) {
              CardButton(words: "Stop", symbol: "stop.fill", intent: AnswerIntentBox(request: "", chat: first.id, card: model.about.key, action: "stop", words: "Stopping", host: model.host), link: Links.chat(first.id, host: model.host))
              CardButton(words: "Open chat", kind: .primary, link: Links.chat(first.id, host: model.host))
            }
            .padding(.top, 10)
          }
        }
      } else {
        ManyChats(model: model, island: true)
      }
    }
    .padding(.horizontal, 4)
    .environment(\.colorScheme, .dark)
  }
}

/// The expanded island's middle: the name, and the chat or how many.
struct IslandCenter: View {
  let model: CardModel
  var body: some View {
    VStack(alignment: .leading, spacing: 2) {
      HStack(spacing: 6) {
        Text(model.about.botName).font(.system(size: 16, weight: .semibold)).lineLimit(1)
        if model.first?.phase == "needs-you" { Text("Needs you").font(.system(size: 13, weight: .semibold)).foregroundStyle(Tone.amber) }
      }
      Text(model.single ? (model.first.flatMap { model.words($0)?.t } ?? "") : chatsLine(model)).font(.system(size: 12.5)).foregroundStyle(Tone.muted).lineLimit(1)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }
}

struct IslandTime: View {
  let model: CardModel
  var body: some View {
    if model.single, let first = model.first {
      VStack(alignment: .trailing, spacing: 1) {
        HStack(spacing: 4) {
          ProviderMark(id: first.provider)
          if let name = model.words(first)?.m.flatMap({ model.models[$0] }) { Text(name).lineLimit(1) }
        }
        .font(.system(size: 12)).foregroundStyle(Tone.muted)
        if first.phase == "working" || first.phase == "thinking" {
          Running(since: first.startedAt).font(.system(size: 20, weight: .semibold)).frame(maxWidth: 72, alignment: .trailing)
        } else if let took = tookWords(first.startedAt, first.finishedAt) {
          Text(took).font(.system(size: 17, weight: .semibold)).monospacedDigit()
        }
      }
    }
  }
}
